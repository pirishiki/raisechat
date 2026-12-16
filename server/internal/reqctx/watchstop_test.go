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
	t.Run("止める合図のあと・DeadlineExceeded を含む err → 書く（Q-288：時間切れは打ち切りに数えない）", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := stopCtx(t)
		cancel()
		reqctx.LogFailure(ctx, slog.LevelWarn, "片づけに失敗", deadline)
		if n := len(lg.Find(slog.LevelWarn, "片づけに失敗")); n != 1 {
			t.Errorf("Warn = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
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

// TestLogFailureDeadlineQ288 は、Q-288（機能定義書 2.5 の名前の表の LogFailure の行）：
// 「原因が打ち切り」として書かないのは、エラーに context.Canceled が含まれ、相手がいなくなった（定期的な処理では止める合図が来た）ときだけ。
// context.DeadlineExceeded（サーバーが自分で決めた期限の時間切れ）は数えない。
// 札は 2 種類（WatchStop の札・Watch の札）、合図の前後、エラーは 3 種類（Deadline だけ・Canceled だけ・両方を含む）の全マス。
//
//	合図の前（相手がいる）：どのエラーでも書く（まだ打ち切りが原因ではない）
//	合図のあと：Deadline だけ → 書く／Canceled を含む（Canceled だけ・両方）→ 書かない
func TestLogFailureDeadlineQ288(t *testing.T) {
	// 札の作り方。どちらも「あとから合図（cancel）を出せる札」を返す。
	kinds := []struct {
		name string
		mk   func(t *testing.T) (ctx context.Context, cancel context.CancelFunc)
	}{
		{"WatchStop の札", stopCtx},
		{"Watch の札", func(t *testing.T) (context.Context, context.CancelFunc) {
			parent, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)
			var inner context.Context
			h := reqctx.Watch(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { inner = r.Context() }))
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(parent, http.MethodGet, "/api/x", nil))
			return inner, cancel
		}},
	}
	errs := []struct {
		name         string
		err          error
		writtenAfter bool // 合図（相手が去った）のあとに書くか
	}{
		{"DeadlineExceeded だけ", fmt.Errorf("頼みの期限: %w", context.DeadlineExceeded), true},
		{"Canceled だけ", fmt.Errorf("頼み: %w", context.Canceled), false},
		{"DeadlineExceeded と Canceled の両方（errors.Join）", errors.Join(context.DeadlineExceeded, context.Canceled), false},
	}
	for _, k := range kinds {
		for _, e := range errs {
			for _, lv := range []slog.Level{slog.LevelWarn, slog.LevelError} {
				t.Run(k.name+"・合図のあと・"+e.name+"・"+lv.String(), func(t *testing.T) {
					lg := testlog.Capture(t)
					ctx, cancel := k.mk(t)
					cancel()
					if !reqctx.ClientGone(ctx) {
						t.Fatal("前提：合図のあとなのに ClientGone が false")
					}
					reqctx.LogFailure(ctx, lv, "失敗", e.err)
					want := 0
					if e.writtenAfter {
						want = 1
					}
					if n := len(lg.Find(lv, "失敗")); n != want {
						t.Errorf("書いた数 = %d、ほしいのは %d\n%s", n, want, lg.Dump())
					}
				})
				t.Run(k.name+"・合図の前・"+e.name+"・"+lv.String(), func(t *testing.T) {
					lg := testlog.Capture(t)
					ctx, _ := k.mk(t)
					reqctx.LogFailure(ctx, lv, "失敗", e.err)
					if n := len(lg.Find(lv, "失敗")); n != 1 {
						t.Errorf("書いた数 = %d、ほしいのは 1（相手がいるので、原因は打ち切りではない）\n%s", n, lg.Dump())
					}
				})
			}
		}
	}
}
