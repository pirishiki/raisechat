package workspace

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// w-b3：10 分の境目（L-105・U-08。表は docs/matrix-create-again.md）。「今」を渡して、本物の「調べる」処理で確かめる。
// ちょうど 10 分前は「少し前」に入り、100 万分の 1 秒でもこえたら入らない。
func TestCreateDuplicateEdge(t *testing.T) {
	t.Run("w-b3", func(t *testing.T) {
		svc, pool := newTestService(t)
		ctx := context.Background()
		uid := newUser(t, pool)
		made := mustCreate(t, svc, uid, "境目")
		var createdAt time.Time
		if err := pool.QueryRow(ctx, `SELECT created_at FROM workspaces WHERE id = $1`, made.Workspace.ID).Scan(&createdAt); err != nil {
			t.Fatal(err)
		}

		// 読むだけなので、どちらも同じまとまりの中で調べて、最後に取り消す。
		tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		var same *RecentSameError
		err = findRecentSame(ctx, tx, uid, "境目", 0, createdAt.Add(10*time.Minute))
		if !errors.As(err, &same) || same.Existing.ID != made.Workspace.ID || same.GeneralConversationID != made.GeneralConversationID {
			t.Errorf("ちょうど 10 分 = %v、ほしいのは番号 %d", err, made.Workspace.ID)
		}
		if err := findRecentSame(ctx, tx, uid, "境目", 0, createdAt.Add(10*time.Minute+time.Microsecond)); err != nil {
			t.Errorf("10 分と 100 万分の 1 秒 = %v、ほしいのは「ない」", err)
		}
	})
}
