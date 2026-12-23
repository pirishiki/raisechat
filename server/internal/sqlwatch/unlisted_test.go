package sqlwatch_test

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
)

// ここから下は、見張り② から見て「一覧にない製品の関数」になる（TestTracerCatchesForReal が使う）。
// 見張りは、テストのファイルから送った SQL を見ないので、//line で、製品のファイルに書いてあることにする。

//line /server/internal/workspace/unlisted.go:1
func unlistedSend(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) error {
	_, err := pool.Exec(ctx, sql, args...)
	return err
}

func unlistedToEnd(ctx context.Context, pool *pgxpool.Pool, sql string) error {
	_, err := db.ExecToEnd(ctx, pool, sql)
	return err
}

func unlistedPrepare(ctx context.Context, pool *pgxpool.Pool, sql string) error {
	return pool.AcquireFunc(ctx, func(c *pgxpool.Conn) error {
		_, err := c.Conn().Prepare(ctx, "unlisted", sql)
		return err
	})
}

func unlistedCopy(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.CopyFrom(ctx, pgx.Identifier{"workspace_members"}, []string{"user_id"}, pgx.CopyFromRows(nil))
	return err
}

func unlistedBatch(ctx context.Context, pool *pgxpool.Pool, sql string) error {
	b := &pgx.Batch{}
	b.Queue("SELECT 1")
	b.Queue(sql)
	return pool.SendBatch(ctx, b).Close()
}
