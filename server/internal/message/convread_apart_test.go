package message

// 会話の列を開く読みを 1 つの文にする前の読み方（DB 設計書の 5.5・Q-593。くらべるための手本）。
// 1 つのまとまりの中で、読めるか・メッセージ・付ける情報・番号・どこまで読んだか・DM の相手を、別々の文で読む。
// 直す前のコードをそのまま写した。変えたのは 1 か所だけ：変わった分の同じ番号の 2 行（返信と親）の順を、メッセージの番号の順に決めた（R14）。
// 製品のコードを直しても、ここは合わせて直さない。並び・読める決まりを変えるときだけ、両方を直す。

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// apartFrom は、まわりの「seq 以上」の側だけを読む読み方（手本の中だけで使う）。
const apartFrom readKind = 100

func apartCollect(rows pgx.Rows) ([]Message, error) {
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Message, error) {
		var m Message
		err := row.Scan(messageDest(&m)...)
		return m, err
	})
}

// apartCanRead は、読めるか（直す前の AccessOf と canRead を、部品を使わずに書いたもの）。
func apartCanRead(ctx context.Context, tx pgx.Tx, userID, workspaceID, conversationID int64) error {
	var deleted, public, member bool
	err := tx.QueryRow(ctx,
		`SELECT c.deleted_at IS NOT NULL, c.kind = 'channel' AND NOT c.is_private,
		        EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = c.id AND cm.user_id = $1)
		   FROM conversations c
		   JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $1 AND wm.status = 'active'
		  WHERE c.id = $3 AND c.workspace_id = $2`, userID, workspaceID, conversationID).Scan(&deleted, &public, &member)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return ErrNotFound
	case err != nil:
		return err
	case deleted:
		return ErrDeleted
	case member, public:
		return nil
	default:
		return ErrNotFound
	}
}

func apartOne(ctx context.Context, tx pgx.Tx, viewerID, conversationID, messageID int64) (Message, error) {
	rows, err := tx.Query(ctx, selectOne+` WHERE m.id = $1 AND m.conversation_id = $2`, messageID, conversationID)
	if err != nil {
		return Message{}, err
	}
	list, err := apartCollect(rows)
	if err != nil {
		return Message{}, err
	}
	if len(list) == 0 {
		return Message{}, ErrMessageNotFound
	}
	err = apartDetails(ctx, tx, viewerID, list)
	return list[0], err
}

func apartDetails(ctx context.Context, tx pgx.Tx, viewerID int64, msgs []Message) error {
	if len(msgs) == 0 {
		return nil
	}
	ids, index := prepareReactions(msgs)
	rows, err := tx.Query(ctx, apartReactionSQL, ids, viewerID, MaxReactionNames)
	if err != nil {
		return err
	}
	if err := applyReactionRows(rows, msgs, index); err != nil {
		return err
	}
	_, rootIDs, _ := prepareMentions(msgs)
	if rows, err = tx.Query(ctx, apartMentionSQL, ids); err != nil {
		return err
	}
	if err := applyMentionRows(rows, msgs, index); err != nil {
		return err
	}
	if rows, err = tx.Query(ctx, apartReplySQL, rootIDs, viewerID); err != nil {
		return err
	}
	if err := applyReplyMentionRows(rows, msgs, index, rootIDs); err != nil {
		return err
	}
	if rows, err = tx.Query(ctx, apartAttachmentSQL, ids); err != nil {
		return err
	}
	return applyAttachmentRows(rows, msgs)
}

func apartSQL(conversationID, parentID int64, kind readKind, seq int64, limit int) (string, []any, error) {
	where := ` WHERE m.conversation_id = $1 AND m.parent_id IS NULL AND (m.deleted_at IS NULL OR rc.n > 0)`
	args := []any{conversationID, limit}
	if parentID != 0 {
		where = ` WHERE m.conversation_id = $1 AND m.parent_id = $3 AND m.deleted_at IS NULL`
		args = append(args, parentID)
	}
	base := `SELECT ` + messageColumns + ` ` + messageFrom + where
	// 通し番号の値は、いつも最後の番号（$3 か $4）。
	seqArg := fmt.Sprintf("$%d", len(args)+1)
	switch kind {
	case readLatest:
		return base + ` ORDER BY m.seq DESC LIMIT $2`, args, nil
	case readBefore:
		return base + ` AND m.seq < ` + seqArg + ` ORDER BY m.seq DESC LIMIT $2`, append(args, seq), nil
	case apartFrom:
		return base + ` AND m.seq >= ` + seqArg + ` ORDER BY m.seq ASC LIMIT $2`, append(args, seq), nil
	case readAfter:
		return base + ` AND m.seq > ` + seqArg + ` ORDER BY m.seq ASC LIMIT $2`, append(args, seq), nil
	default:
		// readAround は 2 回に分けて readBefore・apartFrom で読むので、ここには来ない。来たら呼ぶ側の誤り
		// （サーバーごと止めず、その呼び出しだけを「サーバーの中の失敗」にする）。
		return "", nil, fmt.Errorf("readSQL: 読み方 %d は、ここでは使えません", kind)
	}
}

func apartQuery(ctx context.Context, tx pgx.Tx, conversationID, parentID int64, kind readKind, seq int64, limit int) ([]Message, error) {
	query, args, err := apartSQL(conversationID, parentID, kind, seq, limit)
	if err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	list, err := apartCollect(rows)
	if err != nil {
		return nil, fmt.Errorf("メッセージを読めません: %w", err)
	}
	return list, nil
}

func apartWindow(ctx context.Context, tx pgx.Tx, conversationID, parentID int64, kind readKind, seq int64) (list []Message, hasOlder, hasNewer bool, err error) {
	if kind == readAround {
		// seq より小さい側（新しい順に読む）と、seq 以上の側（古い順に読む）を、同じまとまりの中で読む。
		// 同じ瞬間の DB の中身なので、2 回の間に発言が来ても、前後がずれない（Q-214）。
		older, err := apartQuery(ctx, tx, conversationID, parentID, readBefore, seq, AroundHalf+1)
		if err != nil {
			return nil, false, false, err
		}
		newer, err := apartQuery(ctx, tx, conversationID, parentID, apartFrom, seq, AroundHalf+1)
		if err != nil {
			return nil, false, false, err
		}
		// 多い 1 件は、それぞれの並びの最後にある（older は一番古い、newer は一番新しい）。
		if len(older) > AroundHalf {
			older, hasOlder = older[:AroundHalf], true
		}
		if len(newer) > AroundHalf {
			newer, hasNewer = newer[:AroundHalf], true
		}
		slices.Reverse(older)
		return append(older, newer...), hasOlder, hasNewer, nil
	}

	list, err = apartQuery(ctx, tx, conversationID, parentID, kind, seq, PageSize+1)
	if err != nil {
		return nil, false, false, err
	}
	// 1 件多く読めたら、まだ先がある。多い 1 件は、返さない
	// （どの読み方でも、多い 1 件は並びの最後にある：新しい順なら「一番古い」、古い順なら「一番新しい」）。
	more := len(list) > PageSize
	if more {
		list = list[:PageSize]
	}
	if kind == readAfter {
		return list, false, more, nil
	}
	// 新しい順に読んだので、古い順に並べ直す。
	slices.Reverse(list)
	return list, more, false, nil
}

func apartReadThread(ctx context.Context, pool *pgxpool.Pool, userID, workspaceID, conversationID, parentID int64, kind readKind, seq int64) (ThreadPage, error) {
	if parentID <= 0 {
		return ThreadPage{}, ErrMessageNotFound
	}
	var parent Message
	page, err := apartReadIn(ctx, pool, userID, workspaceID, conversationID, parentID, kind, seq, func(tx pgx.Tx) error {
		// 親も、返信と同じ瞬間の DB の中身で読む（返信の数と、読んだ返信が食いちがわないように）。
		p, err := apartOne(ctx, tx, userID, conversationID, parentID)
		if err != nil {
			return err
		}
		if p.ParentID != 0 {
			// 返信を親にしたスレッドはない（F-14「返信先が見つからない」）。
			return ErrMessageNotFound
		}
		parent = p
		return nil
	})
	if err != nil {
		return ThreadPage{}, err
	}
	return ThreadPage{Parent: parent, Page: page}, nil
}

func apartReadIn(ctx context.Context, pool *pgxpool.Pool, userID, workspaceID, conversationID, parentID int64, kind readKind, seq int64,
	before func(pgx.Tx) error) (Page, error) {
	// 「入っているか」の確かめと、メッセージの読み込みを、同じ瞬間の DB の中身で行う。
	// 別々に読むと、間に外されたときに、外されたあとのメッセージまで返すことがある。
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Page{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if err := apartCanRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return Page{}, err
	}
	if before != nil {
		if err := before(tx); err != nil {
			return Page{}, err
		}
	}

	list, hasOlder, hasNewer, err := apartWindow(ctx, tx, conversationID, parentID, kind, seq)
	if err != nil {
		return Page{}, err
	}
	// リアクションも、同じ瞬間の DB の中身で読む（F-17）。
	if err := apartDetails(ctx, tx, userID, list); err != nil {
		return Page{}, err
	}
	// 同じ瞬間の DB の中身で、会話の「変わった回数」の番号を読む（Q-93）。
	// 画面は、この数より後の変化を聞けば、ここで読んだメッセージを最新に保てる。
	// 一番新しい通し番号（last_seq）も同じ瞬間に読む。画面は、これを「ここまでは出し終えた」番号として既読に使う（Q-153）。
	var lastChange, lastSeq int64
	if err := tx.QueryRow(ctx, `SELECT last_change, last_seq FROM conversations WHERE id = $1`, conversationID).
		Scan(&lastChange, &lastSeq); err != nil {
		return Page{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
	}
	// 本流を開いたときの読み込み（検索から移ったときのまわりの読み込みも、開くのと同じ。Q-214）では、
	// 自分の「どこまで読んだか」も同じ瞬間に読む（「ここから未読」の線。Q-159）。
	// 行がない（入っていないパブリックチャンネル）ときは nil（未読を数えない会話なので、線を引かない）。
	var readSeq *int64
	opening := kind == readLatest || kind == readAround
	if opening && parentID == 0 {
		var v int64
		err := tx.QueryRow(ctx,
			`SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`,
			conversationID, userID).Scan(&v)
		switch {
		case err == nil:
			readSeq = &v
		case !errors.Is(err, pgx.ErrNoRows):
			return Page{}, fmt.Errorf("どこまで読んだかを読めません: %w", err)
		}
	}
	// 開いたときの読み込みでは、DM なら相手も読む（同じ瞬間の DB の中身で）。
	var partner *DMPartner
	if opening {
		var p DMPartner
		err := tx.QueryRow(ctx,
			`SELECT u.id, u.login_id, u.display_name, COALESCE(wm.status = 'active', false)
			   FROM conversations c
			   JOIN users u ON u.id = CASE WHEN c.dm_user_a = $1 THEN c.dm_user_b ELSE c.dm_user_a END
			   LEFT JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
			  WHERE c.id = $2 AND c.kind = 'dm' AND $1 IN (c.dm_user_a, c.dm_user_b)`,
			userID, conversationID).Scan(&p.ID, &p.LoginID, &p.DisplayName, &p.Active)
		switch {
		case err == nil:
			partner = &p
		case !errors.Is(err, pgx.ErrNoRows):
			return Page{}, fmt.Errorf("DM の相手を読めません: %w", err)
		}
	}
	// 読むだけなので、確定するものはない。まとまりを閉じる。
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := tx.Commit(ctx); err != nil {
		return Page{}, fmt.Errorf("読み込みを終えられません: %w", err)
	}

	page := Page{Messages: list, HasOlder: hasOlder, HasNewer: hasNewer, LastChange: lastChange, LastSeq: lastSeq,
		ReadSeq: readSeq, DMPartner: partner}
	if page.Messages == nil {
		page.Messages = []Message{}
	}
	return page, nil
}

func apartChanges(ctx context.Context, pool *pgxpool.Pool, userID, workspaceID, conversationID, after int64) (ChangePage, error) {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return ChangePage{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := apartCanRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return ChangePage{}, err
	}

	// スレッドの返信も、ここに入る（ParentID つき）。返信が入った・消えた親も、版が進むので入る（Q-114）。
	// 「change_seq > 0」は、結果を変えない（$2 は 0 以上）。部分索引 messages_change_idx（WHERE change_seq > 0）を
	// 使えるようにするための条件。同じ文を何度も使うと、$2 の値を見ない計画になり、$2 からは索引の条件を証明できないため。
	rows, err := tx.Query(ctx,
		selectOne+` WHERE m.conversation_id = $1 AND m.change_seq > $2 AND m.change_seq > 0 ORDER BY m.change_seq ASC, m.id LIMIT $3`,
		conversationID, after, ChangePageSize+1)
	if err != nil {
		return ChangePage{}, fmt.Errorf("変わったメッセージを読めません: %w", err)
	}
	list, err := apartCollect(rows)
	if err != nil {
		return ChangePage{}, fmt.Errorf("変わったメッセージを読めません: %w", err)
	}
	// 区切りで外す 1 件にも付くが、数は 51 件までなので、そのままにする。
	if err := apartDetails(ctx, tx, userID, list); err != nil {
		return ChangePage{}, err
	}
	// 一番新しい通し番号も同じ瞬間に読む（画面が既読にする範囲を決めるのに使う。Q-153）。
	var lastChange, lastSeq int64
	if err := tx.QueryRow(ctx, `SELECT last_change, last_seq FROM conversations WHERE id = $1`, conversationID).
		Scan(&lastChange, &lastSeq); err != nil {
		return ChangePage{}, fmt.Errorf("会話の変わった回数を読めません: %w", err)
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := tx.Commit(ctx); err != nil {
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

const apartReactionSQL = `SELECT message_id, emoji, n, mine, user_id, display_name
   FROM (
     SELECT r.message_id, r.emoji, r.user_id, u.display_name, r.created_at,
            count(*) OVER w AS n,
            min(r.created_at) OVER w AS first_at,
            bool_or(r.user_id = $2) OVER w AS mine,
            row_number() OVER (PARTITION BY r.message_id, r.emoji ORDER BY r.created_at, r.user_id) AS rn
       FROM reactions r
       JOIN users u ON u.id = r.user_id
      WHERE r.message_id = ANY($1)
     WINDOW w AS (PARTITION BY r.message_id, r.emoji)
   ) x
  WHERE rn <= $3
  ORDER BY message_id, first_at, emoji, rn`

const apartMentionSQL = `SELECT mn.message_id, u.id, u.login_id, u.display_name, COALESCE(wm.status = 'active', false)
   FROM mentions mn
   JOIN users u ON u.id = mn.user_id
   JOIN messages m ON m.id = mn.message_id
   JOIN conversations c ON c.id = m.conversation_id
   LEFT JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = u.id
  WHERE mn.message_id = ANY($1) AND mn.by_name
  ORDER BY mn.message_id, u.id`

const apartReplySQL = `SELECT DISTINCT r.parent_id
   FROM messages r
   JOIN mentions mn ON mn.message_id = r.id AND mn.user_id = $2
  WHERE r.parent_id = ANY($1) AND r.deleted_at IS NULL AND r.user_id <> $2`

const apartAttachmentSQL = `SELECT a.message_id, ` + attachmentColumns + `
   FROM attachments a
  WHERE a.message_id = ANY($1)
  ORDER BY a.message_id, a.position, a.id`
