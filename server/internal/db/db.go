// Package db は、DB へのつなぎと、表を作る・直す作業（マイグレーション）を受け持つ。
package db

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"io/fs"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pirishiki/raisechat/server/internal/connurl"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/lock"
)

// migrations フォルダーの SQL を、できあがったプログラムの中に埋め込む。
// こうすると、プログラム 1 つを置くだけで表を作れる（SQL のファイルを別に運ばなくてよい）。
//
//go:embed migrations/*.sql
var migrationFiles embed.FS

// DefaultMaxConns は、つなぎ先に pool_max_conns がないときの、DB の接続の数（DB 設計書の 5.2・Q-389）。
// pgx の既定（CPU の数か 4 の大きいほう）に任せると、公開先の機械の CPU の数しだいで本数が変わるため、はっきり決める。
const DefaultMaxConns = 10

// connectTimeout は、つなぎ先に connect_timeout がないときの、接続を 1 本作るのを待つ長さ（DB の住所が複数あれば、1 つごと）。
// 起動の時は、つないで 1 回答えるまでの全部を、この長さで切る（Open）。
// 部品の決まりは 2 分で、答えない DB だと、起動の時に 2 分のあいだ何も書かずに待つ。動いている間も、
// 答えを待つつなぎかけが裏に残り、接続の数の枠をふさぐ（docs/matrix-patrol.md の K10）。
const connectTimeout = 10 * time.Second

// HasPoolMaxConns は、つなぎ先に pool_max_conns が「名前として」書いてあるかを返す（DB 設計書の 5.2）。
// 読んだあとの MaxConns では、書いた 4 と CPU から決まった 4 を見分けられないので、つなぎ先そのものを見る。
// 文字を自分で探さず、pgx 自身の読み取り（pgconn.ParseConfig）に任せる。pgxpool も同じ読み取りの結果
// （サーバーへ渡す設定 RuntimeParams）から pool_max_conns を見つけるので、引用・逃がし・空白の扱いが食いちがわない。
// 読めないつなぎ先は false（本当のエラーは、続く pgxpool.ParseConfig が返す）。
func HasPoolMaxConns(databaseURL string) bool {
	cfg, err := pgconn.ParseConfig(databaseURL)
	if err != nil {
		return false
	}
	_, ok := cfg.RuntimeParams["pool_max_conns"]
	return ok
}

// LeaveGrace は、呼び出しの札が終わっても（相手が去った・期限が切れた）、DB に頼んだ 1 文の答えを待つ長さ（機能定義書の 2.6）。
//
// pgx は、札が終わるとその場で接続を捨てる。短い文の途中で去る人が続くと、接続の作り直しで全員が待たされる。
// 短い文はこの間に終わるので、接続を使い続けられる。終わらない重い文は、このあと今までどおり接続ごと切る。
const LeaveGrace = 100 * time.Millisecond

// graceHandler は、札が終わってから grace だけ待って、接続を切る見張りを作る。
func graceHandler(grace time.Duration) func(*pgconn.PgConn) ctxwatch.Handler {
	return func(c *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.DeadlineContextWatcherHandler{Conn: c.Conn(), DeadlineDelay: grace}
	}
}

// UseLeaveGrace は、接続の設定に LeaveGrace を付ける。自分で接続を作るテストも、本番と同じ動きになるようにこれを呼ぶ。
func UseLeaveGrace(cfg *pgxpool.Config) {
	cfg.ConnConfig.BuildContextWatcherHandler = graceHandler(LeaveGrace)
}

// CloseWait は、DB の接続を閉じるのを待つ長さ。DB が黙っていると、部品は 20 秒ほど待つ（docs/matrix-patrol.md の K6）。
const CloseWait = 5 * time.Second

// CloseWithin は、DB の接続を閉じるのを、最大 wait だけ待つ。閉じ終わらない接続は、待たずに置いていく。
// サーバーでは、pool.Close を直接呼ばずにこれを使う（close_within_test.go が確かめる）。
func CloseWithin(closePool func(), wait time.Duration) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		closePool()
	}()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
}

// Open は DB につなぎ、本当につながるかを 1 回確かめてから返す。
func Open(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil || connurl.Ambiguous(databaseURL) {
		return nil, connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前（pool_max_conns は 1 以上の数、connect_timeout は秒の数）")
	}
	// 書いていなければ、既定の本数にする（書いてあれば、0・負・文字は上の ParseConfig がもう断っている）。
	if !HasPoolMaxConns(databaseURL) {
		cfg.MaxConns = DefaultMaxConns
	}
	if cfg.ConnConfig.ConnectTimeout <= 0 {
		cfg.ConnConfig.ConnectTimeout = connectTimeout
	}
	UseLeaveGrace(cfg)
	// テストのときだけ、メンバーの行・オーナーを部品の外で読み書きする SQL を見張る（Q-273 の②。本番では何も付けない）。
	sqlwatch.Attach(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("DB のつなぎ先を読めません: %w", err)
	}
	// pgxpool.NewWithConfig は、つなぎ先の形を見るだけで、まだつながない。
	// ここで確かめないと、最初の利用者が来たときに初めて失敗が分かる。
	// 期限は、全部を合わせた長さにする。接続を作る期限だけだと、つながるのに問い合わせに答えない DB で、
	// 何も書かずに待ち続け、住所が複数ある DB では、住所の数だけ延びる。
	pingCtx, cancel := context.WithTimeout(ctx, cfg.ConnConfig.ConnectTimeout)
	defer cancel()
	if err := pool.Ping(pingCtx); err != nil {
		CloseWithin(pool.Close, CloseWait)
		return nil, fmt.Errorf("DB につながりません（環境変数 DATABASE_URL と、DB が動いているかを見てください）: %w", connurl.Failure(err))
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
