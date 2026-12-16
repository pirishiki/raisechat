package reqctx_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// 機能定義書 2.5 の見張りの表の「流している途中で、元（置き場）を読めなくなった」の行：
//   - 相手がいる → Error（置き場の故障）。
//   - 相手が去って読みが打ち切られた（元の失敗が context.Canceled を含む）→ Error は書かない。
//   - 書く側の失敗（相手に届かない）→ Info（返事を書き終える前に相手がいなくなりました）。
// 元の返事が io.ReaderFrom を持つとき（fullWriter）と持たないとき（httptest.ResponseRecorder）の両方で確かめる。

// failingSource は、先に少し読ませて、そのあと err で失敗する元。onFail が nil でなければ、失敗する直前に呼ぶ。
type failingSource struct {
	sent   bool
	err    error
	onFail func()
}

func (s *failingSource) Read(p []byte) (int, error) {
	if !s.sent {
		s.sent = true
		return copy(p, "abc"), nil
	}
	if s.onFail != nil {
		s.onFail()
	}
	return 0, s.err
}

// brokenBodyWriter は、本文を書こうとすると失敗する返事（相手に届かない）。
type brokenBodyWriter struct{ http.ResponseWriter }

func (brokenBodyWriter) Write([]byte) (int, error) { return 0, errors.New("write: broken pipe") }

func TestWatchReadFromSource(t *testing.T) {
	kinds := []struct {
		name string
		mk   func(broken bool) http.ResponseWriter
	}{
		{"元の返事が ReaderFrom を持たない", func(broken bool) http.ResponseWriter {
			var w http.ResponseWriter = httptest.NewRecorder()
			if broken {
				w = brokenBodyWriter{w}
			}
			return w
		}},
		{"元の返事が ReaderFrom を持つ", func(broken bool) http.ResponseWriter {
			var w http.ResponseWriter = httptest.NewRecorder()
			if broken {
				w = brokenBodyWriter{w}
			}
			return &fullWriter{ResponseWriter: w}
		}},
	}
	run := func(t *testing.T, w http.ResponseWriter, ctx context.Context, src io.Reader) {
		t.Helper()
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			rf, ok := w.(io.ReaderFrom)
			if !ok {
				t.Error("包んだ返事が io.ReaderFrom を通しません")
				return
			}
			_, _ = rf.ReadFrom(src)
		}))
		h.ServeHTTP(w, httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/x", nil))
	}
	for _, k := range kinds {
		t.Run(k.name, func(t *testing.T) {
			t.Run("相手がいて、元が失敗した → Error 1 つ", func(t *testing.T) {
				lg := testlog.Capture(t)
				run(t, k.mk(false), context.Background(), &failingSource{err: errors.New("置き場が壊れた")})
				if n := len(lg.AtLevel(slog.LevelError)); n != 1 {
					t.Errorf("Error = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
			// 起きない：「置き場の読みが打ち切られた（Canceled を含む）× 相手がいる」。
			// 設計書（D6 の表）が「相手がいれば読みは打ち切られない」とするので、テストにしない。
			t.Run("相手が去って、元の失敗が context.Canceled を含む → Info 1 つ・Error なし", func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: fmt.Errorf("置き場を読めません: %w", context.Canceled), onFail: cancel}
				run(t, k.mk(false), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("相手が去っただけなのに Error が %d 件\n%s", n, lg.Dump())
				}
				if n := len(lg.Find(slog.LevelInfo, msgWriteFail)); n != 1 {
					t.Errorf("Info「%s」= %d 件、ほしいのは 1 件\n%s", msgWriteFail, n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 1 {
					t.Errorf("Info の総数 = %d 件、ほしいのは 1 件（二重に書かない）\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelWarn)); n != 0 {
					t.Errorf("Warn が %d 件\n%s", n, lg.Dump())
				}
			})
			t.Run("相手が去って、元の失敗が context.DeadlineExceeded を含む（置き場自身の時間切れ）→ Error 1 つ・Info なし", func(t *testing.T) {
				// D6 の表の 1 行目（Q-288）：置き場自身の時間切れは打ち切りに数えない＝故障。相手が去っていても Error を 1 つ書く。
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: fmt.Errorf("置き場を読めません: %w", context.DeadlineExceeded), onFail: cancel}
				run(t, k.mk(false), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 1 {
					t.Errorf("Error = %d 件、ほしいのは 1 件（時間切れは故障。相手が去っていても消さない）\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 0 {
					t.Errorf("Info の総数 = %d 件、ほしいのは 0 件（記録は呼び出し 1 つにつき 1 つ）\n%s", n, lg.Dump())
				}
			})
			t.Run("相手がいて、元の失敗が context.DeadlineExceeded を含む（置き場自身の時間切れ）→ Error 1 つ・Info なし", func(t *testing.T) {
				lg := testlog.Capture(t)
				src := &failingSource{err: fmt.Errorf("置き場を読めません: %w", context.DeadlineExceeded)}
				run(t, k.mk(false), context.Background(), src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 1 {
					t.Errorf("Error = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 0 {
					t.Errorf("Info が %d 件、ほしいのは 0 件\n%s", n, lg.Dump())
				}
			})
			t.Run("相手が去って、元の失敗が DeadlineExceeded と Canceled の両方を含む（errors.Join）→ 打ち切りを含むので Error なし・Info 1 つ", func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: errors.Join(context.DeadlineExceeded, context.Canceled), onFail: cancel}
				run(t, k.mk(false), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("Error が %d 件\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 1 {
					t.Errorf("Info の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
			t.Run("相手が去っていて、元の失敗が打ち切りを含まない故障 → Error 1 つ（故障を隠さない）", func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: errors.New("置き場が壊れた"), onFail: cancel}
				run(t, k.mk(false), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 1 {
					t.Errorf("Error = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
			t.Run("相手が去っていて、元の失敗が打ち切りと別の故障の両方を含む（errors.Join）→ 打ち切りを含むので Error なし・Info 1 つ", func(t *testing.T) {
				// 決まりの文は「エラーに打ち切りが含まれ、かつ相手が去った」だけを書かない側にする。両方を含むときも「含む」。
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: errors.Join(errors.New("置き場が壊れた"), context.Canceled), onFail: cancel}
				run(t, k.mk(false), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("Error が %d 件\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 1 {
					t.Errorf("Info の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
			t.Run("相手が去って、相手へ書けない → Info 1 つ・Error なし", func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				src := &failingSource{err: io.EOF, onFail: cancel}
				run(t, k.mk(true), ctx, src)
				if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("Error が %d 件\n%s", n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelInfo)); n != 1 {
					t.Errorf("Info の総数 = %d 件、ほしいのは 1 件\n%s", n, lg.Dump())
				}
			})
			// 起きない：「相手へ書けない × 相手がいる」。書けないのは相手がいなくなった印なので、設計書（D6 の表）が「起きない」とする。
			t.Run("書く側の失敗 → Info（Error なし）", func(t *testing.T) {
				lg := testlog.Capture(t)
				run(t, k.mk(true), context.Background(), &failingSource{err: io.EOF})
				if n := len(lg.Find(slog.LevelInfo, msgWriteFail)); n != 1 {
					t.Errorf("Info「%s」= %d 件、ほしいのは 1 件\n%s", msgWriteFail, n, lg.Dump())
				}
				if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("書く側の失敗なのに Error が %d 件\n%s", n, lg.Dump())
				}
			})
		})
	}
}
