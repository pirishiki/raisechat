package message

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// SearchRefreshMax は、検索の結果の読み直しで、1 回に送れるメッセージの番号の数（F-19「結果の読み直し」・Q-252）。
const SearchRefreshMax = 100

// SearchRefreshInput は、検索の結果の読み直しの条件。
type SearchRefreshInput struct {
	// IDs は、読み直すメッセージの番号（1〜SearchRefreshMax 個、重なりなし。確かめるのは呼び出し元）。
	IDs []int64
	// Timeout は、読み直し 1 回の全体を打ち切るまでの長さ（検索と同じ。Q-221）。
	Timeout time.Duration
	// PauseForTest は、テストだけで使う。検索と同じく、読む SQL の前（step 1）・添付などを読む前（step 2）・確定の前（step 3）に呼ぶ（SearchPause）。
	PauseForTest SearchPause
	// WindowForTest は、テストだけで使う。検索と同じく、時間の枠を context.WithTimeout の代わりに作る（SearchWindow）。
	WindowForTest SearchWindow
}

// RefreshSearch は、画面が出している検索の結果を、今の中身で読み直す（F-19「結果の読み直し」・Q-252）。
//   - 返すのは、そのワークスペースの、今の自分が読める会話のメッセージだけ。並びは in.IDs の順。
//   - 消されたメッセージも返す（Deleted が true・本文は空）。
//   - 読めない会話・削除されたチャンネル・ほかのワークスペース・ない番号の分は、返事に入れない（どれも同じ扱い。C-02）。
//   - ワークスペースのメンバーでない → ErrNotFound。
//   - 決めた時間をこえた → ErrSearchTimeout。
func (s *Service) RefreshSearch(ctx context.Context, userID, workspaceID int64, in SearchRefreshInput) ([]SearchHit, error) {
	// 打ち切りの数え方は Search と同じ（1 回の全体で数え、呼び出し元が先にやめたときは打ち切りと見ない）。
	sctx, cancel := searchWindow(ctx, in.Timeout, in.WindowForTest)
	defer cancel()
	hits, err := s.refreshSearch(sctx, userID, workspaceID, in)
	if err != nil && !errors.Is(err, ErrNotFound) && errors.Is(sctx.Err(), context.DeadlineExceeded) {
		// 枠が切れたのと呼び出し元がやめたのが重なったら、やめた人には打ち切りとして返す（Q-278）。検索の枠の時間切れは
		// 故障の印ではない（相手がいても記録しない）ので、時間切れのまま返して Error にせず、打ち切り（Canceled）にそろえる（Q-288）。
		if reqctx.ClientGone(ctx) {
			return nil, ctx.Err()
		}
		return nil, ErrSearchTimeout
	}
	return hits, err
}

// refreshSearch は、RefreshSearch の中身。ctx は、RefreshSearch が作った時間の枠。
func (s *Service) refreshSearch(ctx context.Context, userID, workspaceID int64, in SearchRefreshInput) ([]SearchHit, error) {
	// メンバーかの確かめ・読める会話の決まり・メッセージの読み込みを、全部同じ瞬間の DB の中身で行う
	// （読む間に消された・抜けた、が半分だけ混ざらないように。F-19「結果の読み直し」）。
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("トランザクションを始められません: %w", err)
	}
	defer func() { _ = db.Rollback(ctx, tx) }()

	active, err := membership.IsActive(ctx, tx, workspaceID, userID, membership.NoLock)
	if err != nil {
		return nil, searchError(err)
	}
	if !active {
		return nil, ErrNotFound
	}

	if err := pauseForTest(ctx, in.PauseForTest, 1); err != nil {
		return nil, searchError(err)
	}

	// 送られた番号の並び（WITH ORDINALITY の順番）で返す。読める会話は、検索・会話を開くときと同じ 1 つの部品で決める
	// （channel.ReadableSQL。Q-218）。検索と違って、消されたメッセージ（m.deleted_at）も外さない（画面が「削除されました」に替えるため）。
	rows, err := tx.Query(ctx, `SELECT `+messageColumns+`,
	         c.id, c.kind,
	         CASE WHEN c.kind = 'dm'
	              THEN (SELECT p.display_name FROM users p
	                     WHERE p.id = CASE WHEN c.dm_user_a = $2 THEN c.dm_user_b ELSE c.dm_user_a END)
	              ELSE c.name END,
	         c.kind = 'channel' AND c.is_private
	  `+messageFrom+`
	  JOIN unnest($3::bigint[]) WITH ORDINALITY AS want(id, ord) ON want.id = m.id
	  JOIN conversations c ON c.id = m.conversation_id
	 WHERE c.workspace_id = $1 AND `+channel.ReadableSQL("c", "$2")+`
	 ORDER BY want.ord`,
		workspaceID, userID, in.IDs)
	if err != nil {
		return nil, searchError(err)
	}
	hits, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (SearchHit, error) {
		var h SearchHit
		dest := append(messageDest(&h.Message), &h.Conversation.ID, &h.Conversation.Kind, &h.Conversation.Name, &h.Conversation.IsPrivate)
		err := row.Scan(dest...)
		return h, err
	})
	if err != nil {
		return nil, searchError(err)
	}

	// リアクション・添付・メンションも、会話を読むときと同じに、同じ瞬間の DB の中身で付ける（Q-217）。
	list := make([]Message, len(hits))
	for i := range hits {
		list[i] = hits[i].Message
	}
	if err := pauseForTest(ctx, in.PauseForTest, 2); err != nil {
		return nil, searchError(err)
	}
	if err := attachDetails(ctx, tx, userID, list); err != nil {
		return nil, searchError(err)
	}
	for i := range hits {
		hits[i].Message = list[i]
	}
	if err := pauseForTest(ctx, in.PauseForTest, 3); err != nil {
		return nil, searchError(err)
	}
	// 読むだけのまとまり：やめてよい（確定しても何も変わらない。去った相手のために接続を持たない。DB 設計書 5.1）。
	if err := db.CommitOrStop(ctx, tx); err != nil {
		return nil, fmt.Errorf("読み込みを終えられません: %w", err)
	}
	if hits == nil {
		hits = []SearchHit{}
	}
	return hits, nil
}
