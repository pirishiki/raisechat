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
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

func main() {
	if err := run(); err != nil {
		slog.Error("サーバーを止めます", "error", err)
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
	pingCtx, cancelPing := context.WithTimeout(ctx, 5*time.Second)
	if err := rdb.Ping(pingCtx).Err(); err != nil {
		slog.Warn("Redis に届きません。届くようになるまで、新しいログインはできません", "error", err)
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
	bucketCtx, cancelBucket := context.WithTimeout(ctx, 10*time.Second)
	if err := store.EnsureBucket(bucketCtx); err != nil {
		slog.Warn("置き場に届きません。届くようになるまで、アップロードと添付の表示はできません", "error", err)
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

	srv := &http.Server{
		Addr:    cfg.ListenAddr,
		Handler: httpapi.NewHandler(pool, authService, workspace.NewService(pool), messageService, invite.NewService(pool), channel.NewService(pool), hub, httpapi.Options{CookieSecure: cfg.CookieSecure}),
		// 相手がヘッダーをいつまでも送り終えないとき、つなぎを持ち続けないようにする。
		ReadHeaderTimeout: 10 * time.Second,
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
		// 合図の受け取りをやめる。止まるのを待っている間（最大 15 秒ほど）に、もう一度 Ctrl+C を押したら、
		// 待たずにすぐ止められるようにする（受け取ったままだと、2 回目は何も起きない）。
		stop()
		slog.Info("止める合図を受けました。処理中の呼び出しが終わるのを待ちます")
	}

	// 同じ ID の順番を待っているログインに、待つのをやめさせる（待たずに「今はログインできません」）。
	// 待ったまま下の Shutdown の 10 秒に間に合わないと、Redis が先に閉じて、あとで取った札が期限まで残る
	// （DB 設計書「3.1 Redis に置くもの」）。
	failures.StopWaiting()

	// つなぎっぱなしの線を、先に全部閉じる。下の Shutdown は、普通の呼び出しが終わるのは待つが、
	// つなぎっぱなしの線は待たないし、閉じもしない。閉じられた画面は、自分でつなぎ直す（機能定義書の 2.1）。
	hub.Shutdown()

	// 処理中の呼び出しを最大 10 秒待ってから止める（途中で切って、書きかけを作らないため）。
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	shutdownErr := srv.Shutdown(shutdownCtx)

	// ログインの順番の札の返し直し（裏で動いているもの）を、すぐ起こして最後に 1 回返させ、最大 5 秒待つ。
	// 待たずに Redis を閉じると、返せなかった札が期限（30 秒）まで残り、入れかえで動いているほかのサーバーで、
	// その ID のログインが「今はログインできません」になる（DB 設計書「3.1 Redis に置くもの」）。
	// 1 回返すのは 2 秒までなので、5 秒あれば足りる。上の Shutdown のあとに呼ぶのは、新しいログインがもう来ないため。
	// 下の「線が閉じ終わるのを待つ」（これも最大 5 秒）と同時に待つ（止めるのにかかる時間を、のばさないため）。
	releaseDone := make(chan struct{})
	go func() {
		defer close(releaseDone)
		releaseCtx, cancelRelease := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancelRelease()
		if !failures.Shutdown(releaseCtx) {
			slog.Warn("ログインの順番の札の返し直しが終わりません。待たずに止めます")
		}
	}()

	// つなぎっぱなしの線が、閉じる番号（1001）を書き終えるのを、最大 5 秒待つ。
	// 待たずにプログラムを終えると、画面には番号が届かず、「急に切れた」としか見えない。
	// 上の Shutdown のあとに待つのは、待ち受けを止めてからなら、新しい線がもう来ないため。
	// 5 秒は、部品が相手の「閉じます」の返事を待つ長さと同じ。返事をしない相手は、待たずに切る。
	waitCtx, cancelWait := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelWait()
	if !hub.Wait(waitCtx) {
		slog.Warn("閉じ終わらない線が残っています。待たずに止めます")
	}
	// 札の返し直しの待ち（最大 5 秒。上と同時に始めた）が終わってから、先へ進む（このあと、Redis を閉じるため）。
	<-releaseDone

	// 添付の片づけが終わるのを、最大 25 秒待つ（置き場の呼び出しは止める合図で切れる。そのあとの後始末の文は、
	// 1 つ 10 秒まで）。待ちきれなくても、取った行は期限（1 時間）のあとに、次の起動の片づけが取り直す。
	select {
	case <-cleanupDone:
	case <-time.After(25 * time.Second):
		slog.Warn("添付の片づけが終わりません。待たずに止めます")
	}

	if shutdownErr != nil {
		return shutdownErr
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
