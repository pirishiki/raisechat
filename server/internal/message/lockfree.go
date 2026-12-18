package message

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
)

// このファイルは、編集・削除・リアクションの「入り口の確かめ」と、何も変えない操作を会話の行の鍵を取らずに済ませる道
// （DB 設計書の「鍵を取らずに済ませる、何も変えない操作」・Q-391）。
//
// 流れ：
//  1. 入り口の確かめ（entryCheck。1 つの文）で、書けるか・読めるかと、メッセージの今の状態を読む。
//     書けない・読めないなら、ここで断る（前の canWrite・canRead の入り口の軽い確かめと同じ答え）。
//  2. 何も変えないと見えたら、読むだけのまとまり（同じ瞬間の中身。RepeatableRead）で同じ文をもう一度読み、
//     まだ何も変えないなら、今のメッセージを読んで返す（鍵を取らない。知らせない）。
//  3. 1 か 2 で「変わる」と分かったら、今までどおり鍵の道に進む（鍵のあとに確かめ直すので、間に変わっても正しく決まる）。
// 断る場面（消された・書いた人でない など）は、2 では決めず、鍵の道で今までどおり決める（断る順を変えないため）。

// entryState は、入り口の確かめで読んだもの。
type entryState struct {
	access channel.Access
	// exists は、その会話にそのメッセージがあるか。
	exists   bool
	deleted  bool
	authorID int64
	body     string
	// attachmentIDs は、今付いている添付の番号（小さい順。ないときは空）。
	attachmentIDs []int64
	// mine は、見ている人が、その絵文字をもう付けているか（絵文字を渡さないときは false）。
	mine bool
}

// entryCheck は、書けるか・読めるか（channel.AccessOf と同じ決まり）と、メッセージの状態を、1 つの文で読む。
// q は、つなぎの集まりでも、読むだけのまとまりでもよい（鍵はかけない）。
// 決まりを AccessOf と同じにするため、使う式（削除・パブリック・入っているか・今のメンバーの JOIN）も同じにする。
func entryCheck(ctx context.Context, q querier, userID, workspaceID, conversationID, messageID int64, emoji string) (entryState, error) {
	var st entryState
	var deleted, public, member bool
	var authorID *int64
	var body *string
	var msgDeleted *bool
	err := q.QueryRow(ctx,
		`SELECT c.deleted_at IS NOT NULL,
		        `+channel.PublicChannelSQL("c")+`,
		        `+channel.JoinedSQL("c", "$1")+`,
		        m.user_id, m.body, m.deleted_at IS NOT NULL,
		        COALESCE((SELECT array_agg(a.id ORDER BY a.id) FROM attachments a WHERE a.message_id = m.id), '{}'::bigint[]),
		        EXISTS (SELECT 1 FROM reactions r WHERE r.message_id = m.id AND r.user_id = $1 AND r.emoji = $5)
		   FROM conversations c
		   JOIN workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $1 AND wm.status = 'active'
		   LEFT JOIN messages m ON m.id = $4 AND m.conversation_id = c.id
		  WHERE c.id = $3 AND c.workspace_id = $2`,
		userID, workspaceID, conversationID, messageID, emoji).Scan(&deleted, &public, &member,
		&authorID, &body, &msgDeleted, &st.attachmentIDs, &st.mine)
	if errors.Is(err, pgx.ErrNoRows) {
		st.access = channel.AccessNone
		return st, nil
	}
	if err != nil {
		return st, fmt.Errorf("会話とメッセージを確かめられません: %w", err)
	}
	// AccessOf と同じ順で決める（削除 → 入っている → パブリック）。
	switch {
	case deleted:
		st.access = channel.AccessDeleted
	case member:
		st.access = channel.AccessMember
	case public:
		st.access = channel.AccessReader
	default:
		st.access = channel.AccessNone
	}
	if authorID != nil {
		st.exists, st.authorID, st.body, st.deleted = true, *authorID, *body, *msgDeleted
	}
	return st, nil
}

// writeErr は、書けないときのエラー（canWrite と同じ）。書けるなら nil。
func (st entryState) writeErr() error {
	return accessWriteErr(st.access)
}

// readErr は、読めないときのエラー（canRead と同じ）。読めるなら nil。
func (st entryState) readErr() error {
	err := accessWriteErr(st.access)
	if errors.Is(err, ErrNotJoined) {
		return nil
	}
	return err
}

// reactIsNoop は、リアクションを付ける（add）・取り消すが、何も変えないか（付いているものを付ける・付いていないものを取り消す）。
func (st entryState) reactIsNoop(add bool) bool {
	return st.writeErr() == nil && st.exists && !st.deleted && st.mine == add
}

// editIsNoop は、編集が何も変えないか（書いた本人の、消されていないメッセージで、本文が同じ・添付の組も同じ）。
// want は保存したあとの添付の組（小さい順。nil なら添付を変えない）。本文も添付もない形は、断る場面なので何も変えないに入れない。
func (st entryState) editIsNoop(userID int64, body string, want []int64) bool {
	if st.readErr() != nil || !st.exists || st.deleted || st.authorID != userID || st.body != body {
		return false
	}
	if want == nil {
		want = st.attachmentIDs
	}
	if body == "" && len(want) == 0 {
		return false
	}
	return slices.Equal(want, st.attachmentIDs)
}

// deleteIsNoop は、削除が何も変えないか（読める会話で、もう消えている）。
func (st entryState) deleteIsNoop() bool {
	return st.readErr() == nil && st.exists && st.deleted
}

// readIfStillNoop は、読むだけのまとまり（同じ瞬間の中身）で入り口の確かめをもう一度読み、still がまだ「何も変えない」と
// 言うなら、今のメッセージを読んで返す（ok が true）。変わっていたら ok が false（呼ぶ側は鍵の道に進む）。
// 読めない・メッセージがない（間に変わった）ときも ok を false にして、鍵の道で今までどおりに断る。
func (s *Service) readIfStillNoop(ctx context.Context, userID, workspaceID, conversationID, messageID int64, emoji string,
	still func(entryState) bool) (Message, bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Message{}, false, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()
	st, err := entryCheck(ctx, tx, userID, workspaceID, conversationID, messageID, emoji)
	if err != nil {
		return Message{}, false, err
	}
	if !still(st) {
		return Message{}, false, nil
	}
	m, err := s.readOne(ctx, tx, userID, conversationID, messageID)
	if err != nil {
		return Message{}, false, err
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return Message{}, false, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	return m, true, nil
}
