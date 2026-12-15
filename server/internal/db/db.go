// Package db は、DB へのつなぎと、表を作る・直す作業（マイグレーション）を受け持つ。
package db

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

// migrations フォルダーの SQL を、できあがったプログラムの中に埋め込む。
// こうすると、プログラム 1 つを置くだけで表を作れる（SQL のファイルを別に運ばなくてよい）。
//
//go:embed migrations/*.sql
var migrationFiles embed.FS

// Open は DB につなぎ、本当につながるかを 1 回確かめてから返す。
func Open(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("DB のつなぎ先を読めません: %w", err)
	}
	// テストのときだけ、メンバーの行・オーナーを部品の外で読み書きする SQL を見張る（Q-273 の②。本番では何も付けない）。
	sqlwatch.Attach(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("DB のつなぎ先を読めません: %w", err)
	}
	// pgxpool.NewWithConfig は、つなぎ先の形を見るだけで、まだつながない。
	// ここで確かめないと、最初の利用者が来たときに初めて失敗が分かる。
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("DB につながりません: %w", err)
	}
	return pool, nil
}

// Migrate は、まだ当てていない SQL を番号の順に当てる。
// どこまで当てたかは DB の中の表（goose_db_version）が覚えているので、何回動かしても同じ結果になる。
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	files, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		return fmt.Errorf("マイグレーションのファイルを開けません: %w", err)
	}
	// goose は Go の標準の DB の口（database/sql）を使うので、pgx のつなぎをその形に包む。
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer closeQuietly(sqlDB)

	// サーバーが 2 つ同時に起動しても、表を直す作業は 1 つずつ順番に動くようにする。
	// DB の鍵（アドバイザリーロック）を取ってから始め、もう片方は終わるまで待つ。
	// これがないと、同じ SQL が同時に当たって片方が失敗し、起動できなくなる。
	locker, err := lock.NewPostgresSessionLocker()
	if err != nil {
		return fmt.Errorf("マイグレーションの鍵の準備に失敗しました: %w", err)
	}

	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, files, goose.WithSessionLocker(locker))
	if err != nil {
		return fmt.Errorf("マイグレーションの準備に失敗しました: %w", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		return fmt.Errorf("マイグレーションに失敗しました: %w", err)
	}
	return nil
}

// closeQuietly は包んだ口を閉じる。元のつなぎ（pool）は閉じない。
// ここでの失敗は、マイグレーションの結果を変えないので、返さない。
func closeQuietly(sqlDB *sql.DB) {
	_ = sqlDB.Close()
}
