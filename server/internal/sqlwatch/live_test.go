package sqlwatch_test

import (
	"context"
	"github.com/pirishiki/raisechat/server/internal/db"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
)

// 見張り② を、本物のつなぎに付けて最後まで通す。一覧にない製品の関数が送ると見つかり、許されたものは見つからない。
// 部品ごとの確かめ（sqlwatch_test.go）だけでは、つなぎ方がずれて何も見ていない状態に気づけなかった
// （2026-12-19〜23 のあいだ、全部の SQL を黙って通していた）。
func TestTracerCatchesForReal(t *testing.T) {
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 1
	sqlwatch.Attach(cfg)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	const watched = `SELECT count(*) FROM workspace_members WHERE user_id = 0`
	one := func(sql string, args ...any) func(context.Context, *pgxpool.Pool) error {
		return func(ctx context.Context, pool *pgxpool.Pool) error { return unlistedSend(ctx, pool, sql, args...) }
	}
	for _, c := range []struct {
		name string
		run  func(context.Context, *pgxpool.Pool) error
		want string // 見つけた知らせに入る、送った関数の名前（空なら見つけない）
	}{
		{"一覧にない関数が 1 文を送る", one(watched), "workspace/unlisted.go:unlistedSend"},
		{"一覧にない関数が Batch で送る", func(ctx context.Context, pool *pgxpool.Pool) error { return unlistedBatch(ctx, pool, watched) }, "workspace/unlisted.go:unlistedBatch"},
		{"確定の入り口（db.ExecToEnd）を通す", func(ctx context.Context, pool *pgxpool.Pool) error { return unlistedToEnd(ctx, pool, watched) }, "workspace/unlisted.go:unlistedToEnd"},
		{"先に準備する", func(ctx context.Context, pool *pgxpool.Pool) error { return unlistedPrepare(ctx, pool, watched) }, "workspace/unlisted.go:unlistedPrepare"},
		{"COPY で入れる（0 行）", unlistedCopy, "workspace/unlisted.go:unlistedCopy"},
		{"見張る語のない文", one(`SELECT 1`), ""},
		{"部品の SQL をそのまま使う", one(`WITH me AS (`+membership.SeatSQL+`) SELECT seat_status FROM me`, 0, 0), ""},
		{"部品の SQL のうしろに条件を足す", one(`WITH me AS (`+membership.SeatSQL+` OR true LIMIT 1) SELECT seat_status FROM me`, 0, 0), "workspace/unlisted.go:unlistedSend"},
		{"部品の SQL のうしろに鍵を足す", one(membership.SeatSQL+` FOR UPDATE OF wm`, 0, 0), "workspace/unlisted.go:unlistedSend"},
		{"部品の SQL を、条件の中で使う", one(`SELECT 1 WHERE EXISTS (`+membership.SeatSQL+`)`, 0, 0), "workspace/unlisted.go:unlistedSend"},
		{"部品の SQL のほかにも、メンバーの行を読む", one(`WITH me AS (`+membership.SeatSQL+`) SELECT seat_status FROM me, workspace_members`, 0, 0), "workspace/unlisted.go:unlistedSend"},
	} {
		t.Run(c.name, func(t *testing.T) {
			// 見つけたとき、テストのプログラムを止めずに、ここへ書かせる。
			path := filepath.Join(t.TempDir(), "found.txt")
			t.Setenv("RAISECHAT_SQLWATCH_LOG", path)
			if err := c.run(context.Background(), pool); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(path)
			if err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			if c.want == "" && len(got) > 0 {
				t.Errorf("許されたものを見つけた: %s", got)
			}
			if c.want != "" && !strings.HasPrefix(string(got), "sqlwatch: "+c.want+" ") {
				t.Errorf("見つけた知らせ = %q、ほしいのは %s", got, c.want)
			}
		})
	}
}
