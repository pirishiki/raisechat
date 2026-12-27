package invite

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// i-b3：10 分の境目（L-105・U-08。表は docs/matrix-create-again.md）。「今」を渡して、本物の「調べる」処理で確かめる。
// ちょうど 10 分前は「少し前」に入り、100 万分の 1 秒でもこえたら入らない。
func TestCreateDuplicateEdge(t *testing.T) {
	t.Run("i-b3", func(t *testing.T) {
		ctx := context.Background()
		pool, err := db.Open(ctx, testdb.URL(t))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(pool.Close)
		if err := db.Migrate(ctx, pool); err != nil {
			t.Fatal(err)
		}
		var uid int64
		if err := pool.QueryRow(ctx,
			`INSERT INTO users (login_id, password_hash, display_name) VALUES ($1, 'dummy-hash', '太郎') RETURNING id`,
			"edge"+strings.ToLower(rand.Text()[:12])).Scan(&uid); err != nil {
			t.Fatal(err)
		}
		ws, err := workspace.NewService(pool).Create(ctx, uid, "境目", rand.Text())
		if err != nil {
			t.Fatal(err)
		}
		made, err := NewService(pool).Create(ctx, uid, ws.Workspace.ID, rand.Text())
		if err != nil {
			t.Fatal(err)
		}
		var createdAt time.Time
		if err := pool.QueryRow(ctx, `SELECT created_at FROM invites WHERE id = $1`, made.Invite.ID).Scan(&createdAt); err != nil {
			t.Fatal(err)
		}

		tx, err := pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()

		var same *RecentSameError
		err = findRecentSame(ctx, tx, uid, ws.Workspace.ID, 0, createdAt.Add(10*time.Minute))
		if !errors.As(err, &same) || same.ExistingID != made.Invite.ID {
			t.Errorf("ちょうど 10 分 = %v、ほしいのは番号 %d", err, made.Invite.ID)
		}
		if err := findRecentSame(ctx, tx, uid, ws.Workspace.ID, 0, createdAt.Add(10*time.Minute+time.Microsecond)); err != nil {
			t.Errorf("10 分と 100 万分の 1 秒 = %v、ほしいのは「ない」", err)
		}
	})
}
