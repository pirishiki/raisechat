package reqctx_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// 機能定義書 2.5 の「定期的な処理（片づけのループ）も同じ入り口」と、名前の表の `WatchStop`・`LogFailure` の行。
//   - 止める合図で打ち切られた失敗（err が context.Canceled を含む）は Warn・Error を書かない。
//   - 止める合図と重なっても、原因がほかにある失敗（Canceled を含まない。置き場の故障など）は書く。
//   - WatchStop を 2 回通しても同じ。WatchStop を通っていない札では、今までどおり書く。
// 片づけのループ（message）側の確かめは message/cleanup_stop_scene_test.go。

func stopCtx(t *testing.T) (context.Context, context.CancelFunc) {
	t.Helper()
	parent, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return reqctx.WatchStop(parent), cancel
}

func TestWatchStopLogFailure(t *testing.T) {
	canceled := fmt.Errorf("片づけの SQL: %w", context.Canceled)
	deadline := fmt.Errorf("片づけの SQL: %w", context.DeadlineExceeded)
	other := errors.New("置き場が壊れた")

	t.Run("止める合図のあと・Canceled を含む err → 何も書かない（Warn・Error とも）", func(t *testing.T) {
		for _, lv := range []slog.Level{slog.LevelWarn, slog.LevelError} {
			lg := testlog.Capture(t)
			ctx, cancel := stopCtx(t)
			cancel()
			reqctx.LogFailure(ctx, lv, "片づけに失敗", canceled)
			if n := len(lg.Records()); n != 0 {
				t.Errorf("%s: 止める合図で打ち切られたのに %d 件書いた\n%s", lv, n, lg.Dump())
			}
		}
	})
	t.Run("止める合図のあと・DeadlineExceeded を含む err → 何も書かない", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := stopCtx(t)
		cancel()
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", deadline)
		if n := len(lg.Records()); n != 0 {
			t.Errorf("%d 件書いた\n%s", n, lg.Dump())
		}
	})
	t.Run("止める合図のあと・Canceled を含まない err（置き場の故障）→ 書く", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := stopCtx(t)
		cancel()
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", other)
		if n := len(lg.Find(slog.LevelWarn, "片づけに失敗")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
	})
	t.Run("止める合図のあと・err が nil → 書く（原因が打ち切りではない）", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := stopCtx(t)
		cancel()
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", nil)
		if n := len(lg.Find(slog.LevelWarn, "片づけに失敗")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
	})
	t.Run("止める合図の前・Canceled を含む err → 書く（まだ止める合図が来ていないので原因は打ち切りではない）", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, _ := stopCtx(t)
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", canceled)
		if n := len(lg.Find(slog.LevelWarn, "片づけに失敗")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
	})
	t.Run("止める合図の前・ほかの失敗 → 書く", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, _ := stopCtx(t)
		reqctx.LogFailure(ctx, slog.LevelError, "片づけに失敗", other)
		if n := len(lg.Find(slog.LevelError, "片づけに失敗")); n != 1 {
			t.Errorf("Error = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
	})
	t.Run("WatchStop を 2 回通しても同じ札・同じ結果", func(t *testing.T) {
		lg := testlog.Capture(t)
		once, cancel := stopCtx(t)
		twice := reqctx.WatchStop(once)
		if twice != once {
			t.Error("WatchStop を 2 回通したら、同じ札を返すはず（すでに入っていれば、そのまま返す）")
		}
		cancel()
		if !reqctx.ClientGone(twice) {
			t.Error("止める合図のあと、ClientGone が false")
		}
		reqctx.LogFailure(twice, slog.LevelWarn, "片づけに失敗", canceled)
		reqctx.LogFailure(twice, slog.LevelWarn, "ほかの失敗", other)
		if n := len(lg.Records()); n != 1 || len(lg.Find(slog.LevelWarn, "ほかの失敗")) != 1 {
			t.Errorf("書くのは「ほかの失敗」の 1 件だけのはず\n%s", lg.Dump())
		}
	})
	t.Run("WatchStop を通っていない札 → 打ち切られた札でも書く（今までどおり）", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", canceled)
		if n := len(lg.Find(slog.LevelWarn, "片づけに失敗")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
		}
		if reqctx.ClientGone(ctx) {
			t.Error("WatchStop を通っていない札なのに ClientGone が true")
		}
	})
	t.Run("WatchStop の札から作った子の札（期限つき）でも、止める合図のあとは書かない", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := stopCtx(t)
		// 子の札（検索 5 秒などの期限つきの札と同じく、元の札から作る）。期限の長さは確かめに関係ないので、WithCancel で作る。
		child, cancelChild := context.WithCancel(ctx)
		defer cancelChild()
		cancel()
		reqctx.LogFailure(child, slog.LevelWarn, "片づけに失敗", canceled)
		if n := len(lg.Records()); n != 0 {
			t.Errorf("%d 件書いた\n%s", n, lg.Dump())
		}
	})
	t.Run("すでに Watch を通った札に WatchStop を通しても、そのまま（呼び出しの札を見続ける）", func(t *testing.T) {
		reqCtx, cancelReq := context.WithCancel(context.Background())
		defer cancelReq()
		stopParent, cancelStop := context.WithCancel(context.Background())
		defer cancelStop()
		var inner context.Context
		h := reqctx.Watch(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			inner = r.Context()
			// WatchStop に別の止める合図の札を渡しても、すでに入っている呼び出しの札を返す。
			if got := reqctx.WatchStop(inner); got != inner {
				t.Error("Watch を通った札に WatchStop を通したら、そのまま返すはず")
			}
		}))
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(reqCtx, http.MethodGet, "/api/x", nil))
		cancelStop()
		if reqctx.ClientGone(inner) {
			t.Error("呼び出しの札は生きているのに ClientGone が true")
		}
		_ = stopParent
	})
	t.Run("止める合図が来るまでは ClientGone は false", func(t *testing.T) {
		ctx, cancel := stopCtx(t)
		if reqctx.ClientGone(ctx) {
			t.Error("合図の前なのに true")
		}
		cancel()
		if !reqctx.ClientGone(ctx) {
			t.Error("合図のあとなのに false")
		}
	})
}
