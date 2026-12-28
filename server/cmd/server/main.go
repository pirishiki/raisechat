// RaiseChat のサーバーの入り口。
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/config"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/httpapi"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/patrol"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// サーバーを止めるときに待つ長さ（DB 設計書「3.1 Redis に置くもの」の「サーバーを止めるときの順番」・
// 「添付の片づけ」、機能定義書の 2.1「サーバーを止めるとき」）。main_test.go が、決まりの数と同じかを確かめる。
const (
	// 処理中の呼び出しが終わるのを待つ長さ（Q-284）。最後までやる確定（db.CommitWindow の 15 秒）より長くし、
	// 止めている途中に確定しても、知らせを出し終えてから止まる。線を閉じる 5 秒と合わせて 25 秒で、Render の 30 秒に収まる。
	shutdownWait = 20 * time.Second
	// ログインの札の返し直しを起こして、最後に 1 回返し終えるのを待つ長さ。
	turnReleaseWait = 5 * time.Second
	// つなぎっぱなしの線が、閉じる番号（1001）を書き終えるのを待つ長さ。
	closeWriteWait = 5 * time.Second
	// 添付の片づけが終わるのを待つ長さ。
	cleanupWait = 25 * time.Second
)

// readHeaderWait は、呼び出しの頭（ヘッダー）を読み終えるまでの長さ（ゆっくり送り続けて接続をふさぐ相手を切る）。
const readHeaderWait = 10 * time.Second

// patrolEvery は、見回りの声かけの間（docs/matrix-patrol.md の K2）。
type patrolEvery struct{ db, redis, storage time.Duration }

// 置き場だけ長いのは、公開先の無料の枠（頼みの回数）を使いすぎないため。main_test.go が数を確かめる。
var defaultPatrolEvery = patrolEvery{db: time.Minute, redis: time.Minute, storage: 5 * time.Minute}

// handlerOptions は、読んだ設定のうち、受け口に渡すもの。
func handlerOptions(cfg config.Config) httpapi.Options {
	return httpapi.Options{CookieSecure: cfg.CookieSecure, UserLimitsOff: cfg.UserLimitsOff}
}

func main() {
	if err := run(); err != nil {
		reqctx.LogFailure(context.Background(), slog.LevelError, "サーバーを止めます", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	// Ctrl+C や、止める合図（SIGTERM）が来たら ctx が終わる。
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// 1 回目の合図が来たら、受け取るのをやめる。起動の途中でも、止まるのを待っている間（最大 25 秒ほど）でも、
	// もう一度 Ctrl+C を押したら、待たずにすぐ止められるようにする（受け取ったままだと、2 回目は何も起きない）。
	context.AfterFunc(ctx, stop)
	return serve(ctx, cfg, defaultPatrolEvery)
}

// stoppedEarly は、起動の途中（DB につなぐ・表を直す）の失敗を見る。止める合図が来ていれば、止めたための失敗とみなし、
// Info を書いて nil を返す（故障として書かない）。失敗の種類では見分けない：表を直す確定の直前で切られると、
// 「打ち切られた」の印が付かないため。見るのは合図の札だけ。
func stoppedEarly(ctx context.Context, err error) error {
	if ctx.Err() == nil {
		return err
	}
	slog.Info("起動の途中で、止める合図を受けました", "error", err)
	return nil
}

// patrolTargets は、見回りの相手 3 つ。
func patrolTargets(pool *pgxpool.Pool, rdb *redis.Client, store *storage.S3, every patrolEvery) []patrol.Target {
	return []patrol.Target{
		{
			Down:  "DB から返事がありません。戻るまで、ほとんどの操作ができません",
			Up:    "DB が戻りました",
			Every: every.db,
			Check: pool.Ping,
			// 接続が全部使用中で答えられないのか、DB が止まったのかを、あとから見分けるため。
			Detail: func() []any {
				s := pool.Stat()
				return []any{"conns_in_use", s.AcquiredConns(), "conns_max", s.MaxConns()}
			},
		},
		{
			Down:  "Redis に届きません。届くようになるまで、新しいログインはできません",
			Up:    "Redis が戻りました",
			Every: every.redis,
			Check: func(ctx context.Context) error { return rdb.Ping(ctx).Err() },
		},
		{
			Down:  "置き場を使えません。使えるようになるまで、アップロードと添付の表示はできません。置き場が動いているのに続くなら、入れ物（バケット）がありません。サーバーを起動し直すと作ります",
			Up:    "置き場が戻りました",
			Every: every.storage,
			Check: store.CheckBucket,
			// 入れ物を作るのは、起動の時だけ。動いている間に消えた入れ物を黙って作り直すと、
			// ファイルが全部なくなったことを隠してしまう。
			First: func(ctx context.Context) error {
				created, err := store.EnsureBucket(ctx)
				if created {
					// 起きたことなので、止める合図と重なっても書く。
					reqctx.LogFailure(context.Background(), slog.LevelWarn, "置き場に入れ物（バケット）がなかったので、作りました。はじめての起動でなければ、前のファイルがなくなっています", nil)
				}
				return err
			},
		},
	}
}

// serve は、サーバーを動かし、ctx（止める合図）が切れたら止める。
func serve(ctx context.Context, cfg config.Config, every patrolEvery) error {
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return stoppedEarly(ctx, err)
	}
	// まだ終わらない呼び出しが残っていれば、ここで切れる（途中の書きこみは、DB が取り消す）。
	defer db.CloseWithin(pool.Close, db.CloseWait)

	// 表を作る・直す作業は、呼び出しを受け始める前に終わらせる。
	// 失敗したら起動しない（表が古いまま動いて、あとで分かりにくいエラーになるのを防ぐ）。
	if err := db.Migrate(ctx, pool); err != nil {
		return stoppedEarly(ctx, err)
	}

	// Redis（ログインを間違えた回数の置き場）。つなぎ先が読めない形なら、起動しない。
	rdb, err := redisconn.Open(cfg.RedisURL)
	if err != nil {
		return err
	}
	defer func() { _ = rdb.Close() }()

	failures := auth.NewFailureStore(rdb, auth.DefaultRedisPrefix)
	authService, err := auth.NewService(pool, failures, auth.DefaultHashParams, time.Now)
	if err != nil {
		return err
	}

	// 画像・動画の置き場（F-16。Q-180）。設定がなければ起動しない（間違った置き場に黙ってつながらない）。
	storageCfg, err := storage.ConfigFromEnv()
	if err != nil {
		return err
	}
	store, err := storage.Open(storageCfg)
	if err != nil {
		return err
	}

	// DB・Redis・置き場の見回り（docs/matrix-patrol.md）。1 回目は、待ち受けを始める前に終わらせる。どれが止まっていても
	// 起動は続ける（機能定義書の F-02「Redis に届かなくても変わらないもの」）。止めてしまうと、Redis が落ちている間は
	// サーバーも立ち上がらず、ログイン済みの人まで使えなくなる。
	// 見回りの札は、上の Redis・DB の接続を閉じる defer よりあとに用意する（defer は逆の順に動くので、どの終わり方でも、
	// 先に見回りが切れる。先に接続を閉じると、「閉じています」が偽の故障として書かれる）。
	patrolCtx, cancelPatrol := context.WithCancel(ctx)
	defer cancelPatrol()
	watcher := patrol.New(patrolTargets(pool, rdb, store, every)...)
	watcher.First(patrolCtx)
	go watcher.Run(patrolCtx)

	// 期限の切れた札の片づけ（DB 設計書の sessions）を、後ろで動かす。ctx が終わると止まる。
	go authService.RunCleanupLoop(ctx)
	messageService := message.NewService(pool)
	messageService.SetStore(store)
	// 添付の片づけ（置き場から消す 1 分ごと・送らなかった添付 1 時間ごと）を、後ろで動かす。ctx が終わると止まる。
	// 止めるときは、片づけが終わるのを待ってから DB を閉じる（片づけの最後の後始末を、途中で切らないため）。
	cleanupDone := make(chan struct{})
	go func() {
		defer close(cleanupDone)
		messageService.RunCleanupLoop(ctx)
	}()

	// つなぎっぱなしの線（WebSocket）の集まり。知らせは、このサーバー 1 台の中で配る（Q-37）。
	hub := realtime.NewHub()
	if cfg.UserLimitsOff {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "人ごとの上限（操作の回数・線の本数・同時に進める数）を外して動かします", errors.New("USER_LIMITS=off"))
	}

	srv := &http.Server{
		Addr:    cfg.ListenAddr,
		Handler: httpapi.NewHandler(pool, authService, workspace.NewService(pool), messageService, invite.NewService(pool), channel.NewService(pool), hub, handlerOptions(cfg)),
		// 相手がヘッダーをいつまでも送り終えないとき、つなぎを持ち続けないようにする。
		ReadHeaderTimeout: readHeaderWait,
		// net/http が自分で書く記録（パニック・接続の失敗）から、相手の IP アドレスを伏せる（Q-375）。
		ErrorLog: reqctx.NewServerErrorLog(),
	}

	// 待ち受けは別の流れで動かし、こちらは「止める合図」と「待ち受けの失敗」のどちらかを待つ。
	serveErr := make(chan error, 1)
	go func() {
		slog.Info("待ち受けを始めます", "addr", cfg.ListenAddr)
		serveErr <- srv.ListenAndServe()
	}()

	select {
	case err := <-serveErr:
		// ポートがもう使われている、など。
		return err
	case <-ctx.Done():
		slog.Info("止める合図を受けました。処理中の呼び出しが終わるのを待ちます")
	}

	// 順番を待っているログインに、待つのをやめさせる（DB 設計書「3.1 Redis に置くもの」の
	// 「サーバーを止めるときの順番」の 1。順番と理由は、そちらだけに書く）。
	failures.StopWaiting()

	// つなぎっぱなしの線を、先に全部閉じる。下の Shutdown は、普通の呼び出しが終わるのは待つが、
	// つなぎっぱなしの線は待たないし、閉じもしない。閉じられた画面は、自分でつなぎ直す（機能定義書の 2.1）。
	hub.Shutdown()

	// 処理中の呼び出しを最大 20 秒（shutdownWait。Q-284）待ってから止める（途中で切って、書きかけを作らないため）。
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownWait)
	defer cancel()
	shutdownErr := srv.Shutdown(shutdownCtx)

	// ログインの札の返し直しを起こして最後に 1 回返させ、最大 5 秒待つ（同じく「サーバーを止めるときの順番」の 3）。
	// 下の「線が閉じ終わるのを待つ」と同時に待つため、別の流れで動かす。
	releaseDone := make(chan struct{})
	go func() {
		defer close(releaseDone)
		releaseCtx, cancelRelease := context.WithTimeout(context.Background(), turnReleaseWait)
		defer cancelRelease()
		if !failures.Shutdown(releaseCtx) {
			reqctx.LogFailure(context.Background(), slog.LevelWarn, "ログインの順番の札の返し直しが終わりません。待たずに止めます", nil)
		}
	}()

	// つなぎっぱなしの線が、閉じる番号（1001）を書き終えるのを、最大 5 秒待つ。
	// 待たずにプログラムを終えると、画面には番号が届かず、「急に切れた」としか見えない。
	// 上の Shutdown のあとに待つのは、待ち受けを止めてからなら、新しい線がもう来ないため。
	// 番号を書き始めるまでは、長くて、書いている途中の 1 つ（4 秒。httpapi の wsWriteTimeout）なので、5 秒に収まる。
	// 番号を書いたあと返事をしない相手の線は、ここの 5 秒をこえることがある。番号はもう書いたので、待たずに止める。
	waitCtx, cancelWait := context.WithTimeout(context.Background(), closeWriteWait)
	defer cancelWait()
	if !hub.Wait(waitCtx) {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "閉じ終わらない線が残っています。待たずに止めます", nil)
	}
	// 札の返し直しの待ちが終わってから先へ進む（このあと Redis を閉じる。「サーバーを止めるときの順番」の 4）。
	<-releaseDone

	// 添付の片づけが終わるのを、最大 25 秒待つ（置き場の呼び出しは止める合図で切れる。そのあとの後始末の文は、
	// 1 つ 10 秒まで）。待ちきれなくても、取った行は期限（1 時間）のあとに、次の起動の片づけが取り直す。
	if !waitDone(cleanupDone, cleanupWait) {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "添付の片づけが終わりません。待たずに止めます", nil)
	}

	if shutdownErr != nil {
		return shutdownErr
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// waitDone は、done が閉じるのを最大 wait だけ待つ。終わっていれば true。
// 終わりと期限が同時に来て、期限が選ばれたときは、もう一度だけ見る（終わっているのに「終わりません」と知らせない）。
func waitDone(done <-chan struct{}, wait time.Duration) bool {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		select {
		case <-done:
			return true
		default:
			return false
		}
	}
}
