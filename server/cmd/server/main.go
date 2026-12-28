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

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/config"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/httpapi"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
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

// 起動のときに待つ長さ（届かなくても起動は続けるので、長く待たない）。main_test.go が数を確かめる（要件定義書の Q-274）。
const (
	// Redis が返事をするかを、起動のときに 1 回確かめる長さ。
	redisPingWait = 5 * time.Second
	// 置き場の入れ物（バケット）を確かめる・作る長さ。
	bucketCheckWait = 10 * time.Second
	// 呼び出しの頭（ヘッダー）を読み終えるまでの長さ（ゆっくり送り続けて接続をふさぐ相手を切る）。
	readHeaderWait = 10 * time.Second
)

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

	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	// 表を作る・直す作業は、呼び出しを受け始める前に終わらせる。
	// 失敗したら起動しない（表が古いまま動いて、あとで分かりにくいエラーになるのを防ぐ）。
	if err := db.Migrate(ctx, pool); err != nil {
		return err
	}

	// Redis（ログインを間違えた回数の置き場）。つなぎ先が読めない形なら、起動しない。
	rdb, err := redisconn.Open(cfg.RedisURL)
	if err != nil {
		return err
	}
	defer func() { _ = rdb.Close() }()
	// 起動のときに 1 回、返事をするかを確かめる。返事がなくても起動は続ける（機能定義書の F-02「Redis に届かなくても変わらないもの」）。
	// 止めてしまうと、Redis が落ちている間はサーバーも立ち上がらず、ログイン済みの人まで使えなくなる。
	pingCtx, cancelPing := context.WithTimeout(ctx, redisPingWait)
	if err := rdb.Ping(pingCtx).Err(); err != nil {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "Redis に届きません。届くようになるまで、新しいログインはできません", err)
	}
	cancelPing()

	failures := auth.NewFailureStore(rdb, auth.DefaultRedisPrefix)
	authService, err := auth.NewService(pool, failures, auth.DefaultHashParams, time.Now)
	if err != nil {
		return err
	}
	// 期限の切れた札の片づけ（DB 設計書の sessions）を、後ろで動かす。ctx が終わると止まる。
	go authService.RunCleanupLoop(ctx)

	// 画像・動画の置き場（F-16。Q-180）。設定がなければ起動しない（間違った置き場に黙ってつながらない）。
	storageCfg, err := storage.ConfigFromEnv()
	if err != nil {
		return err
	}
	store, err := storage.Open(storageCfg)
	if err != nil {
		return err
	}
	// 入れ物（バケット）がなければ作る。置き場が止まっていても起動は続ける（アップロードと見るだけが失敗する。Redis と同じ考え方）。
	bucketCtx, cancelBucket := context.WithTimeout(ctx, bucketCheckWait)
	if err := store.EnsureBucket(bucketCtx); err != nil {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "置き場に届きません。届くようになるまで、アップロードと添付の表示はできません", err)
	}
	cancelBucket()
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
		// 合図の受け取りをやめる。止まるのを待っている間（最大 25 秒ほど）に、もう一度 Ctrl+C を押したら、
		// 待たずにすぐ止められるようにする（受け取ったままだと、2 回目は何も起きない）。
		stop()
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
