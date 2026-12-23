package message

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
)

// UnreadCountLimit は、会話ごとに未読を数える上限（Q-158）。これに届いたら数えるのをやめる（画面は「99+」と出す）。
// 未読がたまった人ほど数え切るのが重くなるのを止めるため。
const UnreadCountLimit = 100

// UnreadConversation は、会話 1 つの未読（F-41）。
type UnreadConversation struct {
	ConversationID int64
	// Kind は、会話の種類（"channel" か "dm"）。画面は、DM の数だけを印の数字・タブのタイトルに足す（Q-160）。
	Kind string
	// Count は、未読の数（UnreadCountLimit で止まる）。0 なら未読なし。
	Count int
	// MentionCount は、自分宛てのメンションの数（UnreadCountLimit で止まる。F-42「数え方」）。
	// DM では、Count に入らないもの（関わっていないスレッドの返信のメンション）だけを数える（Q-176）。
	// 関わっていないスレッドの返信のメンションも入るので、Count が 0 でも 1 以上のことがある（Q-167）。
	MentionCount int
	// ReadSeq は、自分の「どこまで読んだか」。
	ReadSeq int64
	// LastSeq は、読んだ瞬間の、会話の一番新しい通し番号。
	LastSeq int64
}

// UnreadWorkspace は、ワークスペース 1 つの未読。Conversations は、未読のある会話だけ。
type UnreadWorkspace struct {
	WorkspaceID   int64
	Conversations []UnreadConversation
}

// Unread は、入っているワークスペース全部の、入っている会話の未読を返す（F-41「数え方」。Q-155）。
// 1 つの SQL 文で読む（まとまりを始めない・確定もしない。DB 設計書の「未読の出し方」・L-65 の ②）。
// 1 つの文の中は同じ瞬間の中身なので、ワークスペースの印・一覧・タブのタイトルが食いちがわない。
// 前は読むだけのまとまりの中で 2 つの文にしていたが、未読の波（1 通ごとに読める人全員が読み直す）で
// DB との往復が重かったので、始め・ワークスペースの一覧・確定の往復をなくした。
// 未読のない会話・ワークスペースも、入っていればワークスペースは返す（Conversations が空）。
func (s *Service) Unread(ctx context.Context, userID int64) ([]UnreadWorkspace, error) {
	// 入っているワークスペース（ws）を左に置き、未読のある会話（unread）を外側でつなぐ（LEFT JOIN）。
	// 未読のないワークスペースは、会話の列が空（NULL）の 1 行になる。
	//
	// 未読の数え方（unread の中）：
	//   - 自分の行がある会話（入っていないパブリックは行がないので数えない）・削除されていない会話・入っているワークスペースだけ
	//   - last_read_seq より後・自分が書いたものでない・消されていない
	//   - 返信は、親を自分が書いた（親が消されていても）か、そのスレッドに自分が返信したことがある（消した返信も）ときだけ
	//   - 数は UnreadCountLimit で止める（LIMIT の中で数える。(conversation_id, seq) の索引で、last_read_seq より後だけを読む）
	// メンションの数（mc）（F-42「数え方」）：
	//   - last_read_seq より後・自分が書いたものでない・消されていない・自分の mentions の行がある
	//     （@channel で届いた分も行がある。Q-175）
	//   - チャンネルの返信は、関わっているかによらず数える（Q-167）
	//   - DM は、未読（u）に入らないもの＝自分が関わっていないスレッドの返信だけを数える（二重に足さない。Q-176）。
	//     未読に入るもの（本流・関わっているスレッドの返信）は、未読の数でもう分かるため
	// mentions の (user_id, conversation_id, seq) の索引で、自分宛ての・読んだ所より後の行だけを読み、
	// メッセージは主キーで引く（メンションの少ない会話で、未読のメッセージを全部読まないため。PR 前のレビューで見つかった）。
	// 未読もメンションも 0 の会話は返さない（返す量を、未読のある会話の分だけにする）。
	// 「自分が返信したことのあるスレッドの親」は、自分の返信から 1 回だけ集める（replied）。
	// 返信 1 件ごとに「そのスレッドに自分の返信があるか」を調べると、関わっていない大きなスレッドで、
	// 返信の数の 2 乗の重さになる（PR 前のレビューで見つかった）。replied は会話によらない 1 つの表なので、
	// MATERIALIZED と書いて、DB に 1 回だけ作らせて全部の会話で使い回す（2 か所から使うので、書かなくても
	// 今の DB は 1 回だけ作るが、DB の版で決め方が変わっても、使う所ごとに作り直さないよう、はっきり書く）。
	//
	// DB が選ぶ進め方（計画）をそろえるための書き方（L-91。DB 設計書の「未読の出し方」）：
	//   - unread も MATERIALIZED にする。書かないと、DB は unread をワークスペースとのつなぎの中へ移すことがあり、
	//     入っているワークスペースの数だけ、全部の会話の未読を数え直す
	//   - 見る人は (SELECT $1::bigint) と書く。$1 のままだと、DB は値を見た見積もりのほうが安いと考えて、
	//     読むたびに計画を立て直す
	//   - 上限は、引数でなく定数を文に書く（予防。会話の列の読みと同じ書き方にそろえる）
	//   - 会話を、入っているワークスペースのものだけにしぼるのは、ws とのつなぎ（JOIN）でなく = ANY (ARRAY(…)) で書く。
	//     つなぎだと、ワークスペースごとに会話を探し直す計画を、DB が選べてしまう
	// 変えるときは unread_plan_test.go（計算が 1 回だけか・計画を使い回すか・文の形）を通す。
	rows, err := s.pool.Query(ctx,
		fmt.Sprintf(`WITH replied AS MATERIALIZED (
		   SELECT DISTINCT parent_id FROM messages WHERE user_id = (SELECT $1::bigint) AND parent_id IS NOT NULL
		 ),
		 ws AS (
		   SELECT workspace_id FROM workspace_members WHERE user_id = (SELECT $1::bigint) AND status = 'active'
		 ),
		 unread AS MATERIALIZED (
		   SELECT c.workspace_id, cm.conversation_id, c.kind, cm.last_read_seq, c.last_seq, u.n AS un, mc.n AS mn
		     FROM conversation_members cm
		     JOIN conversations c ON c.id = cm.conversation_id AND c.deleted_at IS NULL
		     CROSS JOIN LATERAL (
		       SELECT count(*)::int AS n FROM (
		         SELECT 1 FROM messages m
		          WHERE m.conversation_id = cm.conversation_id
		            AND m.seq > cm.last_read_seq
		            AND m.user_id <> (SELECT $1::bigint)
		            AND m.deleted_at IS NULL
		            AND (m.parent_id IS NULL
		                 OR EXISTS (SELECT 1 FROM messages p WHERE p.id = m.parent_id AND p.user_id = (SELECT $1::bigint))
		                 OR m.parent_id IN (SELECT parent_id FROM replied))
		          LIMIT %[1]d
		       ) x
		     ) u
		     CROSS JOIN LATERAL (
		       SELECT count(*)::int AS n FROM (
		         SELECT 1 FROM mentions mn
		           JOIN messages m ON m.id = mn.message_id
		          WHERE mn.user_id = (SELECT $1::bigint)
		            AND (c.kind = 'channel'
		                 OR (m.parent_id IS NOT NULL
		                     AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.id = m.parent_id AND p.user_id = (SELECT $1::bigint))
		                     AND m.parent_id NOT IN (SELECT parent_id FROM replied)))
		            AND mn.conversation_id = cm.conversation_id
		            AND mn.seq > cm.last_read_seq
		            AND m.user_id <> (SELECT $1::bigint)
		            AND m.deleted_at IS NULL
		          LIMIT %[1]d
		       ) x
		     ) mc
		    WHERE c.workspace_id = ANY (ARRAY(SELECT workspace_id FROM ws))
		      AND cm.user_id = (SELECT $1::bigint) AND c.last_seq > cm.last_read_seq AND (u.n > 0 OR mc.n > 0)
		 )
		 SELECT ws.workspace_id, unread.conversation_id, unread.kind, unread.last_read_seq, unread.last_seq, unread.un, unread.mn
		   FROM ws
		   LEFT JOIN unread ON unread.workspace_id = ws.workspace_id
		  ORDER BY ws.workspace_id, unread.conversation_id`, UnreadCountLimit),
		userID)
	if err != nil {
		return nil, fmt.Errorf("未読を数えられません: %w", err)
	}
	type row struct {
		workspaceID int64
		// 未読のないワークスペースの行では、会話の列が空（NULL）。
		conversationID      *int64
		kind                *string
		readSeq, lastSeq    *int64
		count, mentionCount *int
	}
	list, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (row, error) {
		var v row
		err := r.Scan(&v.workspaceID, &v.conversationID, &v.kind, &v.readSeq, &v.lastSeq, &v.count, &v.mentionCount)
		return v, err
	})
	if err != nil {
		return nil, fmt.Errorf("未読を数えられません: %w", err)
	}
	// 行はワークスペースの番号 → 会話の番号の順に並んでいる。同じワークスペースの行は続けて来るので、
	// 前の行と番号が変わったときだけ、新しいワークスペースを足す。
	result := []UnreadWorkspace{}
	for _, v := range list {
		if len(result) == 0 || result[len(result)-1].WorkspaceID != v.workspaceID {
			result = append(result, UnreadWorkspace{WorkspaceID: v.workspaceID, Conversations: []UnreadConversation{}})
		}
		if v.conversationID == nil {
			continue
		}
		last := &result[len(result)-1]
		last.Conversations = append(last.Conversations, UnreadConversation{
			ConversationID: *v.conversationID, Kind: *v.kind, ReadSeq: *v.readSeq, LastSeq: *v.lastSeq,
			Count: *v.count, MentionCount: *v.mentionCount,
		})
	}
	return result, nil
}

// ReadResult は、既読にした結果。
type ReadResult struct {
	// Joined は、会話に入っているか（入っていなければ、何もしていない。Q-162）。
	Joined bool
	// ReadSeq は、書き換えたあとの「どこまで読んだか」。
	ReadSeq int64
	// Changed は、「どこまで読んだか」が進んだか。
	Changed bool
}

// Read は、会話を通し番号 seq まで既読にする（F-41「既読にする範囲」。Q-153）。
// 「どこまで読んだか」は戻さず、会話の一番新しい通し番号より先へも進めない。
// 読めない会話・ない会話・自分がいないワークスペースは、メッセージの読み込みと同じエラーを返す。
// 読めるが入っていない会話（入っていないパブリックチャンネル）は、何もせず Joined が false の結果を返す（Q-162）。
func (s *Service) Read(ctx context.Context, userID, workspaceID, conversationID, seq int64) (ReadResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return ReadResult{}, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()
	if err := canRead(ctx, tx, userID, workspaceID, conversationID); err != nil {
		return ReadResult{}, err
	}
	// ① 自分の行に鍵をかけて、今の「どこまで読んだか」を読む。同じ人の既読が同時に 2 つ届いても、ここで 1 つずつ並ぶ
	//   （あとのほうは、先のほうが確定したあとの値を読む）。前の値は、変わったかを見分けるのに使う
	//   （変わらないときは、ほかのタブへの知らせを送らない）。
	var before int64
	err = tx.QueryRow(ctx,
		`SELECT last_read_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE`,
		conversationID, userID).Scan(&before)
	if errors.Is(err, pgx.ErrNoRows) {
		// 行がない（入っていないパブリックチャンネル）。未読を数えない会話なので、変えるものがない。
		return ReadResult{}, nil
	}
	if err != nil {
		return ReadResult{}, fmt.Errorf("既読にできません: %w", err)
	}
	// ② 戻さない（GREATEST）・会話の一番新しい通し番号より先へ進めない（LEAST）。
	var after int64
	err = tx.QueryRow(ctx,
		`UPDATE conversation_members cm
		    SET last_read_seq = GREATEST(cm.last_read_seq, LEAST($3::bigint, c.last_seq))
		   FROM conversations c
		  WHERE cm.conversation_id = $1 AND cm.user_id = $2 AND c.id = cm.conversation_id
		  RETURNING cm.last_read_seq`,
		conversationID, userID, seq).Scan(&after)
	if err != nil {
		return ReadResult{}, fmt.Errorf("既読にできません: %w", err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		return ReadResult{}, fmt.Errorf("既読にできません: %w", err)
	}
	return ReadResult{Joined: true, ReadSeq: after, Changed: after != before}, nil
}
