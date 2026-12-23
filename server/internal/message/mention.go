package message

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/names"
)

// メンション（機能定義書の F-18・F-42、要件定義書の Q-165〜Q-170）。
//
// 誰宛てかは、画面が本文をマークダウンとして読み取った形から見つけて、本文と一緒に送る（Q-168）。
// サーバーは、マークダウンを読み取り直さず、次の 2 つだけを確かめて、合うものを使う：
//   - 本文に「@その ID」が、メンションの書き方（前後が ID の文字でない）で書いてあるか
//   - そのとき、会話に入っているワークスペースのメンバーか
// 合わないものは、黙って使わない（画面の作りの違いで、書いていない人に通知が飛ばないように）。

// MentionLimit は、1 つのメッセージで宛先にできる人の数の上限（Q-168）。これより多い分は使わない。
const MentionLimit = 50

// MentionChannelWord は、チャンネルの全員宛ての書き方 @channel の、@ のあとの言葉（A-04）。
const MentionChannelWord = "channel"

// NotifyTextMaxChars は、ブラウザの通知に出す本文の始めの、文字の数の上限（F-42。Q-165）。
const NotifyTextMaxChars = 100

// 通知の理由（知らせ notify に付ける。F-42）。
const (
	NotifyReasonMention = "mention"
	NotifyReasonChannel = "channel"
	NotifyReasonDM      = "dm"
)

// MentionInput は、画面が本文と一緒に送る、宛先の一覧。
type MentionInput struct {
	// IDs は、メンションのユーザー ID（@ のあとの言葉）。
	IDs []string
	// Channel は、@channel を書いたか。
	Channel bool
}

// MentionUser は、メッセージの宛先 1 人。Active は、今そのワークスペースのメンバーか
// （いなくなった人への @ は、画面がただの文字に戻す。F-18「見え方」）。
type MentionUser struct {
	ID          int64
	LoginID     string
	DisplayName string
	Active      bool
}

// NotifyTarget は、ブラウザの通知を送る相手 1 人と、その理由。
type NotifyTarget struct {
	UserID int64
	Reason string
}

// Notify は、送る・編集のあとで、知らせ notify を送るのに要るもの（F-42。Q-165）。
// 相手がいなければ、Targets は空。
type Notify struct {
	Targets []NotifyTarget
	// ChannelName は、チャンネルの名前（DM では空。DM の会話の名前は、相手から見た名前＝書いた人の表示名）。
	ChannelName string
	// Kind は、会話の種類（channel か dm）。
	Kind string
}

// isMentionIDByte は、ユーザー ID に使える文字か（英字・数字・_）。英大文字も入れる（@Raise も 1 つの言葉として読むため）。
func isMentionIDByte(c byte) bool {
	return c == '_' || ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z') || ('0' <= c && c <= '9')
}

// lowerASCII は、英大文字だけを小文字にした形を返す（ユーザー ID の比べ方と同じ。auth.NormalizeLoginID）。
func lowerASCII(c byte) byte {
	if 'A' <= c && c <= 'Z' {
		return c + ('a' - 'A')
	}
	return c
}

// hasMentionText は、本文に「@id」が、メンションの書き方で書いてあるかを返す（F-18「メンションとみなす書き方」）。
//   - @ の前が ID の文字（英字・数字・_）なら、メンションではない（a@raise.com）
//   - @ のあとに id が続き、その次が ID の文字なら、別の ID（@raise_2x は raise ではない）
//   - 英字の大文字と小文字は区別しない（@Raise は raise）
//
// id は、小文字にそろえたもの。バイトで比べる（ID の文字は全部 1 バイトなので、ほかの文字とは一致しない）。
func hasMentionText(body, id string) bool {
	for i := 0; i < len(body); i++ {
		if body[i] != '@' {
			continue
		}
		if i > 0 && isMentionIDByte(body[i-1]) {
			continue
		}
		end := i + 1 + len(id)
		if end > len(body) {
			// これより後ろには、もう入りきらない。
			return false
		}
		match := true
		for j := 0; j < len(id); j++ {
			if lowerASCII(body[i+1+j]) != id[j] {
				match = false
				break
			}
		}
		if !match {
			continue
		}
		if end < len(body) && isMentionIDByte(body[end]) {
			continue
		}
		return true
	}
	return false
}

// mentionExamineLimit は、画面が送った ID の一覧のうち、確かめる件数の上限。
// 画面は MentionLimit 人までしか送らないので、これをこえる分は見ない（大きな一覧で、鍵を持ったまま時間を使わないため）。
const mentionExamineLimit = MentionLimit * 4

// mentionWordsInBody は、本文にメンションの書き方で書いてある「@言葉」を、小文字にそろえて集める
// （hasMentionText と同じ読み方。@ の前が ID の文字なら外し、言葉は @ のあとに続く ID の文字の全部）。
// 本文を 1 回だけ読むので、ID の一覧が長くても、ID ごとに本文を読み直さない。
func mentionWordsInBody(body string) map[string]bool {
	words := make(map[string]bool)
	for i := 0; i < len(body); i++ {
		if body[i] != '@' || (i > 0 && isMentionIDByte(body[i-1])) {
			continue
		}
		end := i + 1
		for end < len(body) && isMentionIDByte(body[end]) {
			end++
		}
		// ユーザー ID は 3〜20 文字。それ以外の長さの言葉は、どの ID とも一致しない。
		if n := end - (i + 1); n >= 3 && n <= 20 {
			b := []byte(body[i+1 : end])
			for k := range b {
				b[k] = lowerASCII(b[k])
			}
			words[string(b)] = true
		}
		// 言葉の終わりまで飛ばす（言葉の中に @ はない）。
		i = end - 1
	}
	return words
}

// cleanMentionIDs は、画面が送った ID の一覧を、比べる形に直す。
// 小文字にそろえ、ID の形（英小文字・数字・_ で 3〜20 文字）でないもの・channel・重なりを外し、
// 本文に書いてあるものだけを、MentionLimit 人まで残す（送られた順のまま）。見るのは先頭の mentionExamineLimit 件まで。
func cleanMentionIDs(body string, ids []string) []string {
	out := make([]string, 0, min(len(ids), MentionLimit))
	var words map[string]bool
	for n, raw := range ids {
		if len(out) >= MentionLimit || n >= mentionExamineLimit {
			break
		}
		if len(raw) < 3 || len(raw) > 20 {
			continue
		}
		b := []byte(raw)
		ok := true
		for i, c := range b {
			if !isMentionIDByte(c) {
				ok = false
				break
			}
			b[i] = lowerASCII(c)
		}
		id := string(b)
		// @channel は、全員宛ての書き方（ID が channel の人がいても、全員宛てとして読む。Q-172）。
		if !ok || id == MentionChannelWord || slices.Contains(out, id) {
			continue
		}
		if words == nil {
			words = mentionWordsInBody(body)
		}
		if !words[id] {
			continue
		}
		out = append(out, id)
	}
	return out
}

// resolveMentions は、宛先を決める（Q-168）。会話の行の鍵を取ったあとの、送信・編集のまとまりの中で呼ぶ。
// 返すのは、宛先の人（ID の順）と、@channel を使うか。
//   - 人：本文にあり、今その会話に入っていて（行がある）、ワークスペースのメンバー（active）の人。書いた本人も入る（色をつけるため）。
//   - @channel：画面が書いたと言い、本文にあり、チャンネル（DM でない）の本流のメッセージのとき（Q-170）。
func resolveMentions(ctx context.Context, tx pgx.Tx, workspaceID, conversationID int64, kind string, parentID int64,
	body string, in MentionInput) ([]MentionUser, bool, error) {
	channel := in.Channel && kind == "channel" && parentID == 0 && hasMentionText(body, MentionChannelWord)
	ids := cleanMentionIDs(body, in.IDs)
	if len(ids) == 0 {
		return []MentionUser{}, channel, nil
	}
	rows, err := tx.Query(ctx,
		`SELECT u.id, u.login_id, u.display_name
		   FROM users u
		   JOIN conversation_members cm ON cm.user_id = u.id AND cm.conversation_id = $1
		   JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = $2 AND wm.status = 'active'
		  WHERE u.login_id = ANY($3)
		  ORDER BY u.id`,
		conversationID, workspaceID, ids)
	if err != nil {
		return nil, false, fmt.Errorf("メンションの宛先を確かめられません: %w", err)
	}
	users, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (MentionUser, error) {
		u := MentionUser{Active: true}
		err := r.Scan(&u.ID, &u.LoginID, &u.DisplayName)
		return u, err
	})
	if err != nil {
		return nil, false, fmt.Errorf("メンションの宛先を確かめられません: %w", err)
	}
	return users, channel, nil
}

// mentionMarks は、mentions の 1 行の 2 つの印（名前で呼ばれたか・@channel で届いたか）。
type mentionMarks struct {
	byName    bool
	byChannel bool
}

// applyMentions は、メッセージの mentions の行を、新しい宛先に合わせて書き換え、新しく届いた人（通知の相手）を返す。
// 送るとき（oldChannel は false、行はまだない）と、編集のとき（Q-166・Q-175）の両方で、会話の行の鍵の中で呼ぶ。
//
// 行の決め方（1 行＝「このメッセージがこの人に届いた」。DB 設計書の mentions）：
//   - 名前で呼ばれた人（named）は、by_name を「はい」
//   - @channel があるとき、by_channel を「はい」にする人：
//   - 前から @channel があった（編集で残した）→ 前に @channel で届いた人（by_channel が「はい」の行）だけ
//     （あとからチャンネルに入った人には、新しく届けない。@channel は足されていないため。名前だけで届いていた人も入れない）
//   - 今回 @channel を足した（送るとき・編集で足した）→ 今入っている人（書いた本人を除く）全員
//   - 2 つの印のどちらも「いいえ」になった行は消す（宛先から外れた。数からも消える。出た通知は取り消さない）。
//     名前だけで届いていた人は、@channel を残しても、名前を消せば外れる（Q-166。PR のレビューで見つかった）
//
// 通知の相手は、前に行がなかった人だけ（F-18「編集で足したとき」）。理由は、名前で呼ばれたら mention、そのほかは channel。
// 書いた本人は、名前で呼んでも通知しない（行は、色をつけるために入れる）。
// namedChanged は、名前で呼ばれた人の顔ぶれが変わったか（返信の親の読み直しに使う。Q-167）。
//
// fresh は、今入れたばかりの新しいメッセージか（送るとき）。新しいメッセージには行がまだないので、
// 今ある行を読まない（会話の行の鍵を持っている間の往復を 1 つ減らす。Q-390）。編集は false で、今までどおり読む。
func applyMentions(ctx context.Context, tx pgx.Tx, authorID, workspaceID, conversationID, messageID int64,
	named []MentionUser, oldChannel, newChannel, fresh bool) (targets []NotifyTarget, namedChanged bool, err error) {
	type oldRow struct {
		userID int64
		marks  mentionMarks
	}
	var oldList []oldRow
	if !fresh {
		// 今ある行（編集のとき）。
		rows, err := tx.Query(ctx, `SELECT user_id, by_name, by_channel FROM mentions WHERE message_id = $1`, messageID)
		if err != nil {
			return nil, false, fmt.Errorf("メッセージの宛先を読めません: %w", err)
		}
		oldList, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (oldRow, error) {
			var v oldRow
			err := r.Scan(&v.userID, &v.marks.byName, &v.marks.byChannel)
			return v, err
		})
		if err != nil {
			return nil, false, fmt.Errorf("メッセージの宛先を読めません: %w", err)
		}
	}
	old := make(map[int64]mentionMarks, len(oldList))
	for _, v := range oldList {
		old[v.userID] = v.marks
	}

	// 新しい行（人 → 2 つの印）。
	want := make(map[int64]mentionMarks, len(named))
	switch {
	case newChannel && oldChannel:
		// @channel を残した：前に @channel で届いた人だけ（名前だけで届いていた人は入れない）。
		for id, m := range old {
			if m.byChannel {
				want[id] = mentionMarks{byChannel: true}
			}
		}
	case newChannel:
		members, err := channelMemberIDs(ctx, tx, workspaceID, conversationID)
		if err != nil {
			return nil, false, err
		}
		for _, id := range members {
			if id != authorID {
				want[id] = mentionMarks{byChannel: true}
			}
		}
	}
	for _, u := range named {
		m := want[u.ID]
		m.byName = true
		want[u.ID] = m
	}

	// 名前で呼ばれた人の顔ぶれが変わったか。
	for id, m := range old {
		if m.byName && !want[id].byName {
			namedChanged = true
		}
	}
	for id, m := range want {
		if m.byName && !old[id].byName {
			namedChanged = true
		}
	}

	// 消える行と、入れる・書き換える行（want に入っているのは、どちらかの印が「はい」の人だけ）。
	keep := make([]int64, 0, len(want))
	upsertIDs := make([]int64, 0, len(want))
	upsertByName := make([]bool, 0, len(want))
	upsertByChannel := make([]bool, 0, len(want))
	targets = []NotifyTarget{}
	for id, m := range want {
		keep = append(keep, id)
		prev, had := old[id]
		if !had || prev != m {
			upsertIDs = append(upsertIDs, id)
			upsertByName = append(upsertByName, m.byName)
			upsertByChannel = append(upsertByChannel, m.byChannel)
		}
		if !had && id != authorID {
			reason := NotifyReasonChannel
			if m.byName {
				reason = NotifyReasonMention
			}
			targets = append(targets, NotifyTarget{UserID: id, Reason: reason})
		}
	}
	// 通知の順を毎回同じにする（テストと、知らせを出す順のため）。
	slices.SortFunc(targets, func(a, b NotifyTarget) int { return cmp.Compare(a.UserID, b.UserID) })

	if len(oldList) > 0 {
		if _, err := tx.Exec(ctx,
			`DELETE FROM mentions WHERE message_id = $1 AND NOT (user_id = ANY($2))`, messageID, keep); err != nil {
			return nil, false, fmt.Errorf("メッセージの宛先を外せません: %w", err)
		}
	}
	if len(upsertIDs) > 0 {
		if _, err := tx.Exec(ctx,
			// 会話の番号と通し番号は、メッセージの行から写す（メンションの数を索引で数えるため。DB 設計書の mentions）。
			`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
			 SELECT $1, x.u, x.b, x.c, m.conversation_id, m.seq
			   FROM unnest($2::bigint[], $3::boolean[], $4::boolean[]) AS x(u, b, c)
			   JOIN messages m ON m.id = $1
			 ON CONFLICT (message_id, user_id) DO UPDATE SET by_name = EXCLUDED.by_name, by_channel = EXCLUDED.by_channel`,
			messageID, upsertIDs, upsertByName, upsertByChannel); err != nil {
			return nil, false, fmt.Errorf("メンションを入れられません: %w", err)
		}
	}
	return targets, namedChanged, nil
}

// channelMemberIDs は、@channel で知らせる相手（そのとき会話に入っている、ワークスペースのメンバー）の番号を返す。
func channelMemberIDs(ctx context.Context, tx pgx.Tx, workspaceID, conversationID int64) ([]int64, error) {
	rows, err := tx.Query(ctx,
		`SELECT cm.user_id
		   FROM conversation_members cm
		   JOIN workspace_members wm ON wm.user_id = cm.user_id AND wm.workspace_id = $2 AND wm.status = 'active'
		  WHERE cm.conversation_id = $1
		  ORDER BY cm.user_id`,
		conversationID, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("チャンネルのメンバーを読めません: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("チャンネルのメンバーを読めません: %w", err)
	}
	return ids, nil
}

// NotifyText は、ブラウザの通知に出す本文の始め（F-42。Q-165）。
// メンションの「@ユーザー ID」は「@表示名」に直し（今いる宛先だけ）、NotifyTextMaxChars 文字までにする（絵文字の途中では切らない）。
// マークダウンの記号はそのまま出す。
// 本文がなく添付だけのとき（F-16 の添付だけのメッセージ）は、空の通知にならないよう「（画像 1 件・動画 1 件）」を返す。
func NotifyText(m Message) string {
	if strings.TrimSpace(m.Body) == "" && len(m.Attachments) > 0 {
		return attachmentNotifyText(m.Attachments)
	}
	body := m.Body
	if len(m.Mentions) > 0 {
		displayNames := make(map[string]string, len(m.Mentions))
		for _, u := range m.Mentions {
			if u.Active {
				displayNames[u.LoginID] = u.DisplayName
			}
		}
		var b strings.Builder
		i := 0
		for i < len(body) {
			if body[i] == '@' && (i == 0 || !isMentionIDByte(body[i-1])) {
				end := i + 1
				for end < len(body) && isMentionIDByte(body[end]) {
					end++
				}
				word := []byte(body[i+1 : end])
				for k, c := range word {
					word[k] = lowerASCII(c)
				}
				if name, ok := displayNames[string(word)]; ok {
					b.WriteString("@")
					b.WriteString(name)
					i = end
					continue
				}
			}
			b.WriteByte(body[i])
			i++
		}
		body = b.String()
	}
	text, cut := names.CutRunes(body, NotifyTextMaxChars)
	if cut {
		return text + "…"
	}
	return text
}

// attachmentNotifyText は、添付だけのメッセージの通知の本文（「（画像 2 件）」「（画像 1 件・動画 1 件）」）。
// 種類ごとの数を、画像・動画の順に並べる。0 件の種類は書かない。
func attachmentNotifyText(as []Attachment) string {
	images, videos := 0, 0
	for _, a := range as {
		if a.Kind == media.KindVideo {
			videos++
		} else {
			images++
		}
	}
	var parts []string
	if images > 0 {
		parts = append(parts, fmt.Sprintf("画像 %d 件", images))
	}
	if videos > 0 {
		parts = append(parts, fmt.Sprintf("動画 %d 件", videos))
	}
	return "（" + strings.Join(parts, "・") + "）"
}

// mentionPartSQL は、メッセージ（ids の並び）の宛先と、その人が今ワークスペースのメンバーかを、順を決めずに読む
// （名前で付けたものだけ。@channel で宛先になった人は入れない）。並びは mentionOrder（1 つのメッセージに、同じ人は 1 回だけ）。
func mentionPartSQL(ids string) string {
	return `SELECT mn.message_id, u.id AS user_id, u.login_id, u.display_name, COALESCE(wm.status = 'active', false) AS active
   FROM mentions mn
   JOIN users u ON u.id = mn.user_id
   JOIN messages m ON m.id = mn.message_id
   JOIN conversations c ON c.id = m.conversation_id
   LEFT JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
  WHERE mn.message_id = ANY(` + ids + `) AND mn.by_name`
}

// mentionOrder は、1 つのメッセージの中の宛先の並び（人の番号の順）。
const mentionOrder = `user_id`

// mentionRowsOrder は、宛先を 1 行ずつ読む文にするとき、mentionPartSQL のうしろに付ける並び。
// ここまで含めた関数にしないのは、送る関数が mentionPartSQL を直接使う形にして、見張り（sqlwatch の Via）で確かめられるようにするため。
const mentionRowsOrder = ` ORDER BY message_id, ` + mentionOrder

// replyMentionsSQL は、消されていない返信（見ている人＝viewer が書いたものは除く）に、見ている人宛てのメンションがある
// スレッドの親（ids の並びのうち）を読む（Q-167）。親 1 つに 1 行。
func replyMentionsSQL(ids, viewer string) string {
	return `SELECT DISTINCT r.parent_id
   FROM messages r
   JOIN mentions mn ON mn.message_id = r.id AND mn.user_id = ` + viewer + `
  WHERE r.parent_id = ANY(` + ids + `) AND r.deleted_at IS NULL AND r.user_id <> ` + viewer
}

// prepareMentions は、メンションを付ける前に、並びの全部を「宛先なし・返信のメンションなし」にし、
// 番号 → 並びの位置の地図と、返信のメンションを調べる親（本流で返信があるもの）の番号を返す。
func prepareMentions(msgs []Message) (ids, rootIDs []int64, index map[int64]int) {
	ids = make([]int64, 0, len(msgs))
	rootIDs = make([]int64, 0, len(msgs))
	index = make(map[int64]int, len(msgs))
	for i := range msgs {
		ids = append(ids, msgs[i].ID)
		index[msgs[i].ID] = i
		msgs[i].Mentions = []MentionUser{}
		msgs[i].ReplyMentionsMe = false
		if msgs[i].ParentID == 0 && msgs[i].ReplyCount > 0 {
			rootIDs = append(rootIDs, msgs[i].ID)
		}
	}
	return ids, rootIDs, index
}

// applyMentionRows は、宛先を 1 行ずつ読む文（mentionPartSQL＋mentionRowsOrder）の答えを並びに入れる。
func applyMentionRows(rows pgx.Rows, msgs []Message, index map[int64]int) error {
	type row struct {
		messageID int64
		user      MentionUser
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var v row
		err := r.Scan(&v.messageID, &v.user.ID, &v.user.LoginID, &v.user.DisplayName, &v.user.Active)
		return v, err
	})
	if err != nil {
		return fmt.Errorf("メンションを読めません: %w", err)
	}
	for _, v := range list {
		if i, ok := index[v.messageID]; ok {
			msgs[i].Mentions = append(msgs[i].Mentions, v.user)
		}
	}
	return nil
}

// applyReplyMentionRows は、replyMentionsSQL の答えを並びに入れる。
// 返信のメンションを調べてよい親（rootIDs にあるもの）だけに付ける（まとめて送るときは、調べる要らない番号も聞くため）。
func applyReplyMentionRows(rows pgx.Rows, msgs []Message, index map[int64]int, rootIDs []int64) error {
	parents, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("返信のメンションを読めません: %w", err)
	}
	for _, id := range parents {
		if i, ok := index[id]; ok && slices.Contains(rootIDs, id) {
			msgs[i].ReplyMentionsMe = true
		}
	}
	return nil
}

// attachMentions は、メッセージの並びに、宛先（Mentions）と、返信に自分宛てのメンションがあるか（ReplyMentionsMe）を付ける。
// viewerID は、見ている人。メッセージを読んだのと同じまとまり（同じ瞬間の DB の中身）で呼ぶ。
func attachMentions(ctx context.Context, q rowsQuerier, viewerID int64, msgs []Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids, rootIDs, index := prepareMentions(msgs)
	rows, err := q.Query(ctx, mentionPartSQL("$1")+mentionRowsOrder, ids)
	if err != nil {
		return fmt.Errorf("メンションを読めません: %w", err)
	}
	if err := applyMentionRows(rows, msgs, index); err != nil {
		return err
	}
	if len(rootIDs) == 0 {
		return nil
	}
	rows, err = q.Query(ctx, replyMentionsSQL("$1", "$2"), rootIDs, viewerID)
	if err != nil {
		return fmt.Errorf("返信のメンションを読めません: %w", err)
	}
	return applyReplyMentionRows(rows, msgs, index, rootIDs)
}

// attachDetails は、メッセージの並びに、リアクション・メンション・添付を付ける（読む処理は、どれもこれを通す）。
func attachDetails(ctx context.Context, q rowsQuerier, viewerID int64, msgs []Message) error {
	if err := attachReactions(ctx, q, viewerID, msgs); err != nil {
		return err
	}
	if err := attachMentions(ctx, q, viewerID, msgs); err != nil {
		return err
	}
	return attachAttachments(ctx, q, msgs)
}
