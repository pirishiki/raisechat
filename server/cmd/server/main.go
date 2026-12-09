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
	"github.com/pirishiki/raisechat/server/internal/config"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/httpapi"
	"github.com/pirishiki/raisechat/server/internal/message"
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

	authService, err := auth.NewService(pool, auth.DefaultHashParams, time.Now)
	if err != nil {
		return err
	}
	// 期限の切れた札などの片づけ（DB 設計書の sessions・login_failures）を、うしろで動かす。ctx が終わると止まる。
	go authService.RunCleanupLoop(ctx)

	srv := &http.Server{
		Addr:    cfg.ListenAddr,
		Handler: httpapi.NewHandler(pool, authService, workspace.NewService(pool), message.NewService(pool), httpapi.Options{CookieSecure: cfg.CookieSecure}),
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
		slog.Info("止める合図を受けました。処理中の呼び出しが終わるのを待ちます")
	}

	// 処理中の呼び出しを最大 10 秒待ってから止める（途中で切って、書きかけを作らないため）。
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		return err
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
