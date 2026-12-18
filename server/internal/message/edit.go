package message

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
)

// メッセージの編集・削除と、変わったものを読む処理（機能定義書の F-13・A-01、2.1 の message_changed。Q-93〜Q-99）。

// ChangePageSize は、変わったものを 1 回に読む数（新しい分の取り直しと同じ 50 件）。
const ChangePageSize = PageSize

// EditConflictError は、編集を始めたあとに、ほかの画面で直されていたとき（Q-94）。
// Current は、今のメッセージ（画面は、その本文を見せて、次の保存では、その版で送る）。
type EditConflictError struct {
	Current Message
}

func (e *EditConflictError) Error() string {
	return fmt.Sprintf("ほかの画面で直されています（今の版 %d）", e.Current.ChangeSeq)
}

// Edited は、編集の結果。
type Edited struct {
	// Message は、編集したあとの（何も変えなかったときは、今の）メッセージ。
	Message Message
	// Changed は、本当に書き換えたか。本文が同じで何も変えなかったときは false（知らせを送らない。Q-99）。
	Changed bool
	// Change は、書き換えたときの、会話の「変わった回数」の番号（知らせに付ける）。
	Change int64
	// Notify は、編集で新しく宛先になった人への、ブラウザの通知の相手（F-18「編集で足したとき」）。
	Notify Notify
}

// Deleted は、削除の結果。
type Deleted struct {
	// Changed は、本当に消したか。もう消えていて何もしなかったときは false（2 回押し。C-04）。
	Changed bool
	// Change は、消したときの、会話の「変わった回数」の番号（知らせに付ける）。
	Change int64
}

// ChangePage は、変わったものを読んだひとまとまり。
type ChangePage struct {
	// Messages は、変わった回数の番号（ChangeSeq）の小さい順。消されたものは Deleted が true で、本文は空。
	Messages []Message
	// HasMore は、まだ先があるか。返った一番大きい ChangeSeq から、もう一度聞く。
	HasMore bool
	// LastChange は、読んだ瞬間の、会話の「変わった回数」の番号。
	LastChange int64
	// LastSeq は、読んだ瞬間の、会話の一番新しい通し番号（Q-153）。
	LastSeq int64
}

// lockedTarget は、編集・削除で、鍵を取ったあとに読んだもの。
type lockedTarget struct {
	// change は、会話の「変わった回数」を 1 進めた数（このまとまりを確定したときだけ使われる）。
	change int64
	// kind は、会話の種類（channel か dm）。DM のメッセージは、オーナーも消せない（F-13）。
	kind string
	// 書いた人・今の本文・本文の版・消されているか・スレッドの親（本流は 0）。
	authorID int64
	body     string
	// bodyChangeSeq は、本文を最後に直したときの「変わった回数」の番号（Q-123）。
	// 編集の「版が違えば断る」（Q-94）は、これと比べる（change_seq は、返信が入るだけでも進むため）。
	bodyChangeSeq int64
	// changeSeq は、今の版（返信の出入りでも進む）。
	changeSeq int64
	deleted   bool
	parentID  int64
	// joined は、会話に入っているか（リアクションの「書けるか」。入っていないパブリックは読めるが書けない。Q-148）。
	joined bool
	// mentionsChannel・seq は、メッセージの @channel の印と通し番号、channelName はチャンネルの名前（DM は nil）。
	// 編集で宛先を入れ替えるときに使う（もう一度読みに行かない。Q-391）。
	mentionsChannel bool
	seq             int64
	channelName     *string
}

// lockTarget は、編集・削除の鍵を、決まった順に取る（DB 設計書の「5. 同時に起きたときの決まり」）。
//
//	② 自分の workspace_members の行に FOR SHARE（キック・やめると順に並ぶ）
//	③ 会話の行の last_change を 1 進める（会話の行に鍵。送信・チャンネルの削除・抜けると順に並ぶ）
//	④ 鍵を取ったあとに、読めるかを確かめる
//	⑤ メッセージの行に FOR NO KEY UPDATE
//
// ①（workspaces の行。削除でオーナーかを見るとき）は、呼ぶ側が先に取る。
func lockTarget(ctx context.Context, tx pgx.Tx, userID, workspaceID, conversationID, messageID int64) (lockedTarget, error) {
	t, err := lockConversation(ctx, tx, userID, workspaceID, conversationID)
	if err != nil {
		return t, err
	}
	err = scanTarget(tx.QueryRow(ctx, targetSQL, messageID, conversationID, userID), &t)
	return t, err
}

// lockConversation は、lockTarget の ②・③（メンバーの行の FOR SHARE と、会話の行の鍵）だけを行う。
// ④・⑤（targetSQL）は、呼ぶ側が続けて送る。リアクションは、targetSQL を、付ける・取り消すの文や読み込みと
// まとめて 1 回で送る（鍵を持つ間の往復を減らす。L-65・Q-397）。
func lockConversation(ctx context.Context, tx pgx.Tx, userID, workspaceID, conversationID int64) (lockedTarget, error) {
	var t lockedTarget
	active, err := membership.IsActive(ctx, tx, workspaceID, userID, membership.ForShare)
	if err != nil {
		return t, err
	}
	if !active {
		return t, ErrNotFound
	}

	// 変わった回数を 1 進める。断る・何も変えないときは、まとまりごと取り消すので、進んだ数は残らない。
	// 削除されたチャンネルは、1 行も当たらない（下の確かめで「削除されました」と分ける）。
	err = tx.QueryRow(ctx,
		`UPDATE conversations SET last_change = last_change + 1
		  WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL
		  RETURNING last_change, kind`,
		conversationID, workspaceID).Scan(&t.change, &t.kind)
	if errors.Is(err, pgx.ErrNoRows) {
		if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
			return t, err
		}
		return t, ErrNotFound
	}
	if err != nil {
		return t, fmt.Errorf("会話の変わった回数を進められません: %w", err)
	}
	return t, nil
}

// targetSQL は、lockTarget の ④・⑤：鍵を取ったあとの、正しい確かめ（④）と、メッセージの行の鍵（⑤）を、1 つの文で行う
// （Q-391。前は 2 つの文）。$1 はメッセージ、$2 は会話、$3 は人。
// この文は、会話の行の鍵を取ったあとに始めるので、鍵を待つ間に確定した「抜ける・外す」のあとの中身を読む
// （確かめを上の UPDATE の条件に入れると、待つ前の中身を読んでしまう。DB 設計書の「送信と、チャンネルから抜ける・外すが同時」）。
// まとめて送るとき（pgx の Batch）も、文は 1 つずつ順に始まるので、鍵の UPDATE が終わってから始まる（同じ決まりが守られる）。
// 削除されていないことは上の UPDATE が、今のメンバーであることは ② の鍵が確かめてあるので、
// ここで見るのは「パブリックか・入っているか」だけ（canRead・canWrite と同じ決まり：channel.AccessOf）。
// メッセージがなくても読めるかは決めたいので、会話の行にメッセージを外側でつなぐ（LEFT JOIN）。
var targetSQL = `WITH m AS (
   SELECT user_id, body, body_change_seq, change_seq, deleted_at IS NOT NULL AS deleted,
          COALESCE(parent_id, 0) AS parent_id, mentions_channel, seq
     FROM messages
    WHERE id = $1 AND conversation_id = $2
      FOR NO KEY UPDATE
 )
 SELECT ` + channel.PublicChannelSQL("c") + `, ` + channel.JoinedSQL("c", "$3") + `, c.name,
        m.user_id, m.body, m.body_change_seq, m.change_seq, m.deleted, m.parent_id, m.mentions_channel, m.seq
   FROM conversations c
   LEFT JOIN m ON true
  WHERE c.id = $2`

// scanTarget は、targetSQL の答えを t に入れ、読めない・メッセージがないを断る。
func scanTarget(row pgx.Row, t *lockedTarget) error {
	var public bool
	var authorID, bodyChangeSeq, changeSeq, parentID, seq *int64
	var body *string
	var deleted, mentionsChannel *bool
	err := row.Scan(&public, &t.joined, &t.channelName,
		&authorID, &body, &bodyChangeSeq, &changeSeq, &deleted, &parentID, &mentionsChannel, &seq)
	if err != nil {
		return fmt.Errorf("メッセージを読めません: %w", err)
	}
	// 読める間は、抜けたパブリックチャンネルの自分のメッセージも直せる（Q-96）。読めなければ「見つかりません」（canRead と同じ）。
	if !public && !t.joined {
		return ErrNotFound
	}
	if authorID == nil {
		return ErrMessageNotFound
	}
	t.authorID, t.body, t.bodyChangeSeq, t.changeSeq = *authorID, *body, *bodyChangeSeq, *changeSeq
	t.deleted, t.parentID, t.mentionsChannel, t.seq = *deleted, *parentID, *mentionsChannel, *seq
	return nil
}

// Edit は、自分のメッセージの本文を直す（F-13）。
//
// base は、画面が編集を始めたときのメッセージの版（ChangeSeq）。今の版が違えば、保存せずに *EditConflictError を返す（Q-94）。
// ただし、今の本文が直したあとの本文と同じなら、何も変えずに成功を返す（「保存」の 2 回押し・押し直し。C-04。Q-99）。
//
// 確かめる順は、本文 → 鍵を取って会話を読めるか → メッセージがあるか → 消されていないか → 書いた本人か → 本文が同じか → 版。
func (s *Service) Edit(ctx context.Context, userID, workspaceID, conversationID, messageID int64, rawBody string, base int64) (Edited, error) {
	return s.edit(ctx, userID, workspaceID, conversationID, messageID, rawBody, base, nil, MentionInput{})
}

// EditWith は、Edit に、画面が見つけたメンションの宛先（Q-168）を付けて直す。
// 宛先は、今の本文の分に入れ替える（消えた人は外し、数からも消える。Q-166）。新しく足された人にだけ通知する。
func (s *Service) EditWith(ctx context.Context, userID, workspaceID, conversationID, messageID int64, rawBody string, base int64,
	mentions MentionInput) (Edited, error) {
	return s.edit(ctx, userID, workspaceID, conversationID, messageID, rawBody, base, nil, mentions)
}

// EditWithAttachments は、本文と添付を直す（F-13「添付の編集の送り方」。Q-187）。メンションの宛先も EditWith と同じに扱う。
// attachmentIDs は「保存したあとの添付の組」（残すものと足すもの。並びは表示の順）。nil や空なら、添付を全部外す
// （添付を変えないときは Edit・EditWith を呼ぶ）。
// 今の組と比べて、外すものの行を消し（ファイルは消す待ち行列へ）、足すものを付ける。
// 添付が変わったときも、本文の版（body_change_seq）を進める（ほかの画面の古い組で、黙って上書きしないため）。
func (s *Service) EditWithAttachments(ctx context.Context, userID, workspaceID, conversationID, messageID int64, rawBody string, base int64,
	attachmentIDs []int64, mentions MentionInput) (Edited, error) {
	if attachmentIDs == nil {
		attachmentIDs = []int64{}
	}
	return s.edit(ctx, userID, workspaceID, conversationID, messageID, rawBody, base, attachmentIDs, mentions)
}

// edit は、Edit・EditWith・EditWithAttachments の中身。attachmentIDs が nil なら、添付は変えない。
func (s *Service) edit(ctx context.Context, userID, workspaceID, conversationID, messageID int64, rawBody string, base int64,
	attachmentIDs []int64, mentions MentionInput) (Edited, error) {
	var want []int64
	if attachmentIDs != nil {
		var err error
		if want, err = normalizeAttachmentIDs(attachmentIDs); err != nil {
			return Edited{}, err
		}
	}
	// 本文の決まりは、送るときと同じ（F-13「編集の本文の決まり」）。
	if !utf8.ValidString(rawBody) {
		return Edited{}, &ValidationError{Fields: map[string]string{FieldBody: msgBodyInvalid}}
	}
	body := CleanBody(rawBody)
	// 本文が空でよいか（添付が残るか）は、今の添付を読んでから決める。ここでは、空のほかの決まりだけを見る。
	if msg := checkBody(body); msg != "" && msg != msgBodyEmpty {
		return Edited{}, &ValidationError{Fields: map[string]string{FieldBody: msg}}
	}

	// 入り口の軽い確かめ（鍵なし・1 つの文）。読めない人の呼び出しで、会話の行に鍵をかけない。正しい確かめは、鍵のあと。
	// 同じ文で、メッセージの今の状態（書いた人・本文・添付の組）も読む（Q-391）。
	st, err := entryCheck(ctx, s.pool, userID, workspaceID, conversationID, messageID, "")
	if err != nil {
		return Edited{}, err
	}
	if err := st.readErr(); err != nil {
		return Edited{}, err
	}
	// 本文も添付の組も今と同じ（何も変えない）と見えたら、鍵を取らずに済ませる（「保存」の 2 回押し・押し直し。C-04・Q-99）。
	// 同じ瞬間の中身でもう一度確かめて、まだ同じときだけ（間に直されていたら、鍵の道で版を見て決める）。
	if st.editIsNoop(userID, body, want) {
		m, ok, err := s.readIfStillNoop(ctx, userID, workspaceID, conversationID, messageID, "",
			func(st entryState) bool { return st.editIsNoop(userID, body, want) })
		if err != nil {
			return Edited{}, err
		}
		if ok {
			return Edited{Message: m}, nil
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Edited{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	t, err := lockTarget(ctx, tx, userID, workspaceID, conversationID, messageID)
	if err != nil {
		return Edited{}, err
	}
	if t.deleted {
		return Edited{}, ErrMessageDeleted
	}
	if t.authorID != userID {
		return Edited{}, ErrNotAllowed
	}

	// 今付いている添付と、足す添付の行に、番号の小さい順で鍵をかけて読む（DB 設計書「編集で添付を足す・外す」）。
	current, err := lockMessageAttachments(ctx, tx, messageID, want)
	if err != nil {
		return Edited{}, err
	}
	if want == nil {
		// 添付を変えない編集。
		want = current
	}
	var removed, added []int64
	for _, id := range current {
		if !slices.Contains(want, id) {
			removed = append(removed, id)
		}
	}
	for _, id := range want {
		if !slices.Contains(current, id) {
			added = append(added, id)
		}
	}
	// 本文も添付もない形にはできない（F-13「編集できるもの」）。
	if body == "" && len(want) == 0 {
		return Edited{}, &ValidationError{Fields: map[string]string{FieldBody: msgBodyEmpty}}
	}

	if t.body == body && len(removed) == 0 && len(added) == 0 {
		// 本文も添付の組も今と同じ。何も変えない（「（編集済み）」を付けない。版が違っても、同じ形なので成功）。
		// まとまりは確定せずに閉じる（進めた変わった回数を残さない）。
		current, err := s.readOne(ctx, tx, userID, conversationID, messageID)
		if err != nil {
			return Edited{}, err
		}
		return Edited{Message: current}, nil
	}
	// 画面が編集を始めたあとに、本文が直されていたら断る。base は、画面が編集を始めたときの change_seq。
	//   - 本文を最後に直した番号が base より大きい → その後に誰かが直した（Q-94）
	//   - base が今の change_seq より大きい → ありえない版（でたらめな版）
	// 返信が入って change_seq だけが進んだ親は、本文の番号が base 以下・base が今の版以下のままなので断らない（Q-123）。
	if t.bodyChangeSeq > base || base > t.changeSeq {
		current, err := s.readOne(ctx, tx, userID, conversationID, messageID)
		if err != nil {
			return Edited{}, err
		}
		return Edited{}, &EditConflictError{Current: current}
	}

	// 足す添付を確かめて付ける（使えないものが 1 つでもあれば、まとまりごと取り消す）。
	if _, err := claimAttachments(ctx, tx, userID, conversationID, messageID, added, attachmentIDs); err != nil {
		return Edited{}, err
	}
	// 外す添付の行を消す。置き場のファイルは、DB の決まり（トリガー）で消す待ち行列に入る（F-13「外した添付」）。
	if len(removed) > 0 {
		if _, err := tx.Exec(ctx, `DELETE FROM attachments WHERE id = ANY($1) AND message_id = $2`, removed, messageID); err != nil {
			return Edited{}, fmt.Errorf("外した添付を消せません: %w", err)
		}
	}
	// 添付の組を送ってきたときは、残したものも含めて、送られた順に何番目かを振り直す（残した元の添付のあとに足した分、など）。
	if attachmentIDs != nil && len(attachmentIDs) > 0 {
		if _, err := tx.Exec(ctx,
			`UPDATE attachments SET position = array_position($2::bigint[], id) WHERE message_id = $1 AND id = ANY($2)`,
			messageID, attachmentIDs); err != nil {
			return Edited{}, fmt.Errorf("添付の順を直せません: %w", err)
		}
	}
	// 宛先を、今の本文の分に決め直す（送るときと同じ確かめ。Q-168）。
	newUsers, newChannel, err := resolveMentions(ctx, tx, workspaceID, conversationID, t.kind, t.parentID, body, mentions)
	if err != nil {
		return Edited{}, err
	}
	notify, mentionsChanged, err := replaceMentions(ctx, tx, userID, workspaceID, conversationID, messageID, t, newUsers, newChannel)
	if err != nil {
		return Edited{}, err
	}

	// edited_at は DB の時計の「今」（clock_timestamp。まとまりの始まりの時刻ではなく、書いた瞬間）。
	// 添付だけが変わったときも、本文の版を進める（Q-187）。
	if _, err := tx.Exec(ctx,
		`UPDATE messages SET body = $2, edited_at = clock_timestamp(), change_seq = $3, body_change_seq = $3, mentions_channel = $4
		  WHERE id = $1`,
		messageID, body, t.change, newChannel); err != nil {
		return Edited{}, fmt.Errorf("メッセージを直せません: %w", err)
	}
	if t.parentID != 0 && mentionsChanged {
		// 返信の宛先が変わると、親の「返信に自分宛てのメンションがあるか」（Q-167）が変わる人がいる。
		// 親の版も同じ番号にして、変わったものの読み込みで、親も読み直させる（削除・返信の追加と同じ。Q-114）。
		if _, err := tx.Exec(ctx, `UPDATE messages SET change_seq = $2 WHERE id = $1`, t.parentID, t.change); err != nil {
			return Edited{}, fmt.Errorf("親のメッセージの版を進められません: %w", err)
		}
	}
	edited, err := s.readOne(ctx, tx, userID, conversationID, messageID)
	if err != nil {
		return Edited{}, err
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Edited{}, fmt.Errorf("編集を確定できません: %w", err)
	}
	return Edited{Message: edited, Changed: true, Change: t.change, Notify: notify}, nil
}

// replaceMentions は、編集で、メッセージの宛先を新しい本文の分に入れ替え、新しく届いた人への通知の相手を返す（Q-166・Q-175）。
// 行の決め方は applyMentions。2 つ目の戻り値は、名前で呼ばれた人の顔ぶれが変わったか（返信の親の読み直しに使う）。
func replaceMentions(ctx context.Context, tx pgx.Tx, authorID, workspaceID, conversationID, messageID int64, t lockedTarget,
	newUsers []MentionUser, newChannel bool) (Notify, bool, error) {
	// 前の @channel の印・チャンネルの名前・通し番号は、鍵を取ったときに読んである（lockTarget。もう一度読まない。Q-391）。
	oldChannel, channelName, seq, parentID, kind := t.mentionsChannel, t.channelName, t.seq, t.parentID, t.kind
	targets, changed, err := applyMentions(ctx, tx, authorID, workspaceID, conversationID, messageID, newUsers, oldChannel, newChannel, false)
	if err != nil {
		return Notify{}, false, err
	}
	if kind == "dm" && len(targets) > 0 {
		// DM の相手が、送ったときにもう「dm」で通知を受けていれば、名前を足しても 2 回目は出さない。
		partnerID, err := dmPartner(ctx, tx, authorID, workspaceID, conversationID)
		if err != nil {
			return Notify{}, false, err
		}
		// 送った時点（このメッセージの通し番号より前）の相手の返信で決める。
		counted, err := dmCountedForPartner(ctx, tx, parentID, partnerID, seq)
		if err != nil {
			return Notify{}, false, err
		}
		if counted {
			targets = slices.DeleteFunc(targets, func(t NotifyTarget) bool { return t.UserID == partnerID })
		}
	}
	notify := Notify{Kind: kind, Targets: targets}
	if channelName != nil {
		notify.ChannelName = *channelName
	}
	return notify, changed, nil
}

// Delete は、メッセージを消す（F-13・A-01）。
// 消せるのは、書いた本人と、チャンネルのメッセージならオーナー（DM は本人だけ）。どちらも、その会話を読める間（Q-96）。
// もう消えていれば、何も変えずに成功を返す（2 回押し。C-04）。
//
// 消すときは、行を残して本文を空にし、消した日時を入れ、リアクションとメンションを全部消す（D-02・F-17「メッセージの削除」・L-16）。
// 添付の行も消す（ファイルは消す待ち行列へ。F-16）。
func (s *Service) Delete(ctx context.Context, userID, workspaceID, conversationID, messageID int64) (Deleted, error) {
	// 入り口の軽い確かめ（鍵なし・1 つの文）。同じ文で、メッセージがもう消えているかも読む（Q-391）。
	st, err := entryCheck(ctx, s.pool, userID, workspaceID, conversationID, messageID, "")
	if err != nil {
		return Deleted{}, err
	}
	if err := st.readErr(); err != nil {
		return Deleted{}, err
	}
	// もう消えている（2 回押し・押し直し）と見えたら、鍵を取らずに済ませる（同じ瞬間の中身でもう一度確かめる）。
	// 消したメッセージは元に戻らないので、確かめ直しでも消えたまま。読めなくなっていたら、鍵の道で今までどおり断る。
	if st.deleteIsNoop() {
		_, ok, err := s.readIfStillNoop(ctx, userID, workspaceID, conversationID, messageID, "",
			func(st entryState) bool { return st.deleteIsNoop() })
		if err != nil {
			return Deleted{}, err
		}
		if ok {
			return Deleted{}, nil
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Deleted{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	// ① workspaces の行に FOR SHARE をかけて、オーナーの番号を読む。オーナーを譲る処理（FOR NO KEY UPDATE）と順に並ぶので、
	// 譲ったあとの前のオーナーが、オーナーとして消すことはない。
	ownerID, err := membership.OwnerID(ctx, tx, workspaceID, membership.ForShare)
	if errors.Is(err, membership.ErrNoWorkspace) {
		return Deleted{}, ErrNotFound
	}
	if err != nil {
		return Deleted{}, err
	}

	t, err := lockTarget(ctx, tx, userID, workspaceID, conversationID, messageID)
	if err != nil {
		return Deleted{}, err
	}
	if t.deleted {
		// もう消えている。何も変えずに、済んだものとして扱う（まとまりは確定しない）。
		return Deleted{}, nil
	}
	if t.authorID != userID && !(ownerID == userID && t.kind == "channel") {
		return Deleted{}, ErrNotAllowed
	}
	// 書きこみの文は、pgx の Batch で 1 回の往復で送る（鍵を持つ間の往復を減らす。Q-391）。
	// 送る順は前と同じ（メッセージ → リアクション → 添付 → メンション → 親）なので、鍵を取る順も変わらない。
	b := &pgx.Batch{}
	// 最初に送った本文の指紋も消す（短い本文は指紋から当てられるため。Q-370。DB の決まりが消し忘れを断る）。
	b.Queue(`UPDATE messages SET body = '', sent_body_sha256 = NULL, deleted_at = clock_timestamp(), change_seq = $2, mentions_channel = false WHERE id = $1`,
		messageID, t.change)
	// リアクションも消す（消したメッセージには付けられないので、あとから増えることはない。F-17）。
	b.Queue(`DELETE FROM reactions WHERE message_id = $1`, messageID)
	// 添付の行も消す。置き場のファイルは、DB の決まり（トリガー）で消す待ち行列に入る（F-13「削除のあと」・F-16「片づけ」）。
	// メッセージの行の鍵のあとに、添付の行の鍵を取る（鍵の順）。
	b.Queue(`DELETE FROM attachments WHERE message_id = $1`, messageID)
	// メンションも消す（消したメッセージは、数にも入れない。F-18「消したとき」）。
	b.Queue(`DELETE FROM mentions WHERE message_id = $1`, messageID)
	if t.parentID != 0 {
		// 返信を消したら、親の「返信 n 件」が変わる。親の版も同じ番号にして、変わったものの読み込みで届ける（Q-114）。
		// 親の行は、返信の行のあとに書き換える（返信を入れる処理は、会話の行の鍵のあとに親だけを書き換えるので、
		// 2 つの処理が、親と返信の行の鍵を逆の順で待ち合うことはない。どちらも先に会話の行の鍵で並ぶ）。
		b.Queue(`UPDATE messages SET change_seq = $2 WHERE id = $1`, t.parentID, t.change)
	}
	// 1 つでも失敗したら、そこで止める（あとの文は DB が流さない。まとまりは確定しない）。
	if err := tx.SendBatch(ctx, b).Close(); err != nil {
		return Deleted{}, fmt.Errorf("メッセージを消せません: %w", err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return Deleted{}, fmt.Errorf("削除を確定できません: %w", err)
	}
	return Deleted{Changed: true, Change: t.change}, nil
}

// selectOne は、メッセージを、消されたものも含めて読む SQL（返信の数・最後の返信の時刻つき）。
const selectOne = `SELECT ` + messageColumns + ` ` + messageFrom

func scanOne(row pgx.Row, m *Message) error {
	return row.Scan(messageDest(m)...)
}

// readOne は、まとまりの中で、メッセージ 1 つを、リアクションつきで読む。viewerID は、見ている人（F-17 の「自分が付けたか」）。
//
// メッセージ・リアクション・メンション・返信のメンション・添付の 5 つの文を、pgx の Batch で 1 回で送る（L-65・Q-391）。
// 編集・リアクションでは会話の行の鍵を持ったまま呼ぶので、DB との往復を 5 回から 1 回にして、同じ会話のほかの送信を待たせない。
// 文は別々なので、読む決まりは 1 つずつ送るとき（attachDetails）と同じ（読むだけのまとまりなら同じ瞬間、
// そうでなければ文ごとの瞬間。どちらも鍵の中では、ほかの書きこみが割りこまない）。
// 返信のメンションは、本流で返信があるメッセージにだけ付く。まとめて送るために先に聞いておき、そうでなければ答えを使わない。
func (s *Service) readOne(ctx context.Context, tx pgx.Tx, viewerID, conversationID, messageID int64) (Message, error) {
	return readOneWith(ctx, tx, viewerID, conversationID, messageID, nil, nil)
}

// readOneWith は、readOne の 5 つの文の前に、呼ぶ側の文（before が b に足す）を置いて、全部を 1 回で送る（pgx の Batch）。
// 答えは、送った順に読む：まず first が、before で足した文の答えを読み、そのあとこの関数が 5 つの文の答えを読む。
// first がエラーを返したら、そこでやめてそのエラーを返す（残りの答えは読み捨てる）。リアクションが、鍵を取ったあとの文を
// 返事の読み込みと 1 回で送るのに使う（会話の行の鍵を持つ間の往復を減らす。L-65・Q-397）。before・first は nil でよい。
// 5 つの文を足すのと読むのを同じ関数にしているのは、メンションの表示の文（mentionRowsSQL）を「送ってよい関数」（sqlwatch の Via）を
// 1 つに決めるため（Batch の文は、答えを読む関数が送った関数として確かめられる）。
func readOneWith(ctx context.Context, tx pgx.Tx, viewerID, conversationID, messageID int64,
	before func(b *pgx.Batch), first func(br pgx.BatchResults) error) (Message, error) {
	ids := []int64{messageID}
	b := &pgx.Batch{}
	if before != nil {
		before(b)
	}
	b.Queue(selectOne+` WHERE m.id = $1 AND m.conversation_id = $2`, messageID, conversationID)
	b.Queue(reactionRowsSQL, ids, viewerID, MaxReactionNames)
	b.Queue(mentionRowsSQL, ids)
	b.Queue(replyMentionsSQL, ids, viewerID)
	b.Queue(attachmentRowsSQL, ids)
	br := tx.SendBatch(ctx, b)
	// 途中で返っても、残りの答えを読み捨てて接続を次に使える形にする（Close のエラーは、下で読んだときのエラーと同じ）。
	defer func() { _ = br.Close() }()

	if first != nil {
		if err := first(br); err != nil {
			return Message{}, err
		}
	}

	var m Message
	err := scanOne(br.QueryRow(), &m)
	if errors.Is(err, pgx.ErrNoRows) {
		return Message{}, ErrMessageNotFound
	}
	if err != nil {
		return Message{}, fmt.Errorf("メッセージを読めません: %w", err)
	}
	one := []Message{m}

	_, index := prepareReactions(one)
	rows, err := br.Query()
	if err != nil {
		return Message{}, fmt.Errorf("リアクションを読めません: %w", err)
	}
	if err := applyReactionRows(rows, one, index); err != nil {
		return Message{}, err
	}

	_, rootIDs, mindex := prepareMentions(one)
	if rows, err = br.Query(); err != nil {
		return Message{}, fmt.Errorf("メンションを読めません: %w", err)
	}
	if err := applyMentionRows(rows, one, mindex); err != nil {
		return Message{}, err
	}
	if rows, err = br.Query(); err != nil {
		return Message{}, fmt.Errorf("返信のメンションを読めません: %w", err)
	}
	if err := applyReplyMentionRows(rows, one, mindex, rootIDs); err != nil {
		return Message{}, err
	}

	if rows, err = br.Query(); err != nil {
		return Message{}, fmt.Errorf("添付を読めません: %w", err)
	}
	if err := applyAttachmentRows(rows, one); err != nil {
		return Message{}, err
	}
	if err := br.Close(); err != nil {
		return Message{}, fmt.Errorf("メッセージを読めません: %w", err)
	}
	return one[0], nil
}

// Get は、会話のメッセージ 1 つを返す。消されたものも、Deleted を true にして返す（本文は空）。
// 画面が、覚えてある編集中の文のメッセージが、今もあるかを確かめるのに使う（画面設計書 S-05「編集中の文が覚えてある会話を開いた」）。
func (s *Service) Get(ctx context.Context, userID, workspaceID, conversationID, messageID int64) (Message, error) {
	// 「読めるか」の確かめと、メッセージの読み込みを、同じ瞬間の DB の中身で行う。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Message{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()
	if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Message{}, err
	}
	m, err := s.readOne(ctx, tx, userID, conversationID, messageID)
	if err != nil {
		return Message{}, err
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return Message{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return m, nil
}

// Changes は、会話の「変わった回数」の番号 after より後に編集・削除されたメッセージを、番号の小さい順に 50 件まで返す（Q-93）。
// 消されたものも返す（Deleted が true。本文は空）。画面は、それを一覧から外す。
func (s *Service) Changes(ctx context.Context, userID, workspaceID, conversationID, after int64) (ChangePage, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return ChangePage{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()
	if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return ChangePage{}, err
	}

	// スレッドの返信も、ここに入る（ParentID つき）。返信が入った・消えた親も、版が進むので入る（Q-114）。
	// 「change_seq > 0」は、結果を変えない（$2 は 0 以上）。部分索引 messages_change_idx（WHERE change_seq > 0）を
	// 使えるようにするための条件。同じ文を何度も使うと、$2 の値を見ない計画になり、$2 からは索引の条件を証明できないため。
	rows, err := tx.Query(ctx,
		selectOne+` WHERE m.conversation_id = $1 AND m.change_seq > $2 AND m.change_seq > 0 ORDER BY m.change_seq ASC LIMIT $3`,
		conversationID, after, ChangePageSize+1)
	if err != nil {
		return ChangePage{}, fmt.Errorf("変わったメッセージを読めません: %w", err)
	}
	list, err := collectMessages(rows)
	if err != nil {
		return ChangePage{}, fmt.Errorf("変わったメッセージを読めません: %w", err)
	}
	// 区切りで外す 1 件にも付くが、数は 51 件までなので、そのままにする。
	if err := attachDetails(ctx, tx, userID, list); err != nil {
		return ChangePage{}, err
	}
	// 一番新しい通し番号も同じ瞬間に読む（画面が既読にする範囲を決めるのに使う。Q-153）。
	var lastChange, lastSeq int64
	if err := tx.QueryRow(ctx, `SELECT last_change, last_seq FROM conversations WHERE id = $1`, conversationID).
		Scan(&lastChange, &lastSeq); err != nil {
		return ChangePage{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return ChangePage{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}

	page := ChangePage{Messages: list, LastChange: lastChange, LastSeq: lastSeq}
	if len(list) > ChangePageSize {
		// 返信を消すと、返信と親の 2 行が同じ番号になる（Q-114）。区切りがその 2 行の間に来ると、画面は
		// 「返った一番大きい番号より後」を聞き直すので、もう片方を取りこぼす。区切りの次の行（多く読んだ 1 件）と
		// 同じ番号の行は、このひとまとまりに入れず、次に回す（同じ番号の行は 2 つまでなので、必ず 1 行以上残る）。
		cut := list[ChangePageSize].ChangeSeq
		n := ChangePageSize
		for n > 0 && list[n-1].ChangeSeq == cut {
			n--
		}
		page.Messages = list[:n]
		page.HasMore = true
	}
	if page.Messages == nil {
		page.Messages = []Message{}
	}
	return page, nil
}

// lockMessageAttachments は、メッセージに今付いている添付と、足すつもりの添付（want のうち付いていないもの）の行に、
// 番号の小さい順で FOR UPDATE の鍵をかけ、今付いている添付の番号（小さい順）を返す。
// 足すつもりの行の確かめは、このあとの claimAttachments が行う（ここでは、鍵の順をそろえるためにだけ取る）。
func lockMessageAttachments(ctx context.Context, tx pgx.Tx, messageID int64, want []int64) ([]int64, error) {
	if want == nil {
		want = []int64{}
	}
	rows, err := tx.Query(ctx,
		`SELECT id, message_id IS NOT DISTINCT FROM $1 FROM attachments
		  WHERE message_id = $1 OR id = ANY($2)
		  ORDER BY id
		    FOR UPDATE`,
		messageID, want)
	if err != nil {
		return nil, fmt.Errorf("添付を読めません: %w", err)
	}
	current := []int64{}
	for rows.Next() {
		var id int64
		var mine bool
		if err := rows.Scan(&id, &mine); err != nil {
			rows.Close()
			return nil, fmt.Errorf("添付を読めません: %w", err)
		}
		if mine {
			current = append(current, id)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("添付を読めません: %w", err)
	}
	return current, nil
}
