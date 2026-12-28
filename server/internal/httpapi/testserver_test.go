package httpapi

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// テストのための「本物の部品をつないだ受け口」の組み立ては、ここの 2 つにまとめる。
// 前は、同じ組み立てが 5 か所に写してあり、部品を足すたびに全部を直す必要があった。

// newTestPool は、テスト用の DB につなぐ。テストが終わると閉じる（先に自分で閉じてもよい）。
func newTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// newTracedTestPool は、QueryTracer つきで、テスト用の DB につなぐ（打ち切りのテストが、送る SQL の文を見て、狙った瞬間に打ち切るため）。
// つなぎは pgxpool.ParseConfig → Tracer → sqlwatch.Attach（先に付いた Tracer を残す）→ pgxpool.NewWithConfig の順で作る。
func newTracedTestPool(t *testing.T, tracer pgx.QueryTracer) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	// 接続の数は、本番（db.Open）と同じにする。決めないと、CPU の数と 4 の大きいほうになり、
	// CPU が 4 つ以下の機械（CI）では、読み込みを 5 つ同時に止めるテストが、接続を待ったまま進まなくなる。
	if !db.HasPoolMaxConns(testdb.URL(t)) {
		cfg.MaxConns = db.DefaultMaxConns
	}
	cfg.ConnConfig.Tracer = tracer
	sqlwatch.Attach(cfg)
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// testServer は、組み立てた受け口と、テストが直接さわる部品。
type testServer struct {
	h     http.Handler
	pool  *pgxpool.Pool
	hub   *realtime.Hub
	store *storage.Memory
}

// testServerConfig は、組み立ての違い。書かないものは、ふつうの値を使う。
type testServerConfig struct {
	opts Options
	// now は、ログインの札の期限を決める時計。nil なら time.Now。
	now func() time.Time
	// failures は、ログインの失敗を数える場所。nil なら、テスト用の Redis（newFailureStore）。
	failures *auth.FailureStore
	// tracer は、DB へ送る SQL を見る QueryTracer。nil なら付けない（L-47 の打ち切りのテストが使う）。
	tracer pgx.QueryTracer
	// realLimitClock が true なら、操作の回数の時計を差し替えない（本番と同じ時計で動かす）。
	realLimitClock bool
}

// newTestServer は、テスト用の DB・置き場（メモリー）・Hub をつないだ受け口を作る。
// Hub の後片づけ（Shutdown）は、順番に意味がある場所があるので、呼ぶ側で登録する。
func newTestServer(t *testing.T, cfg testServerConfig) testServer {
	t.Helper()
	var pool *pgxpool.Pool
	if cfg.tracer != nil {
		pool = newTracedTestPool(t, cfg.tracer)
	} else {
		pool = newTestPool(t)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	now := cfg.now
	if now == nil {
		now = time.Now
	}
	failures := cfg.failures
	if failures == nil {
		failures = newFailureStore(t)
	}
	// パスワードの計算は軽くする（本番の重さだと、テストが遅くなる）。
	authSvc, err := auth.NewService(pool, failures, auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, now)
	if err != nil {
		t.Fatal(err)
	}
	// 置き場は、添付・アバターと同じ message.Service.SetStore で渡す（作る側が別の形にするなら、ここだけ直す）。
	store := storage.NewMemory()
	msg := message.NewService(pool)
	msg.SetStore(store)
	hub := realtime.NewHub()
	// 回数の時計は、ふだんは止めておく。動かすと、上限の近くまで打つテストが、PC の速さで通ったり落ちたりする。
	// 上限より多く打つテストは、UserLimitsOff で上限を外す（newMemEnvNoLimits など）。
	if cfg.opts.userLimitClockForTest == nil && !cfg.realLimitClock {
		cfg.opts.userLimitClockForTest = func() time.Duration { return 0 }
	}
	h := NewHandler(pool, authSvc, workspace.NewService(pool), msg, invite.NewService(pool), channel.NewService(pool), hub, cfg.opts)
	return testServer{h: h, pool: pool, hub: hub, store: store}
}
