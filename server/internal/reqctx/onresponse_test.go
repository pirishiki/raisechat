package reqctx_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// OnResponse（人ごとの枠を返す所。docs/matrix-slow-and-heavy.md の K3・P3）：
// どの書き方でも書き始めた時に、書かなければ終わる時に、ちょうど 1 回だけ呼ぶ。
func TestOnResponse(t *testing.T) {
	for _, tt := range []struct {
		name   string
		write  func(w http.ResponseWriter)
		during int // 受け口の中で、書いたあとに見える回数
		panics bool
	}{
		{"番号を書く", func(w http.ResponseWriter) { w.WriteHeader(204) }, 1, false},
		{"断りを書く", func(w http.ResponseWriter) { w.WriteHeader(404) }, 1, false},
		{"本文だけを書く", func(w http.ResponseWriter) { _, _ = w.Write([]byte("a")) }, 1, false},
		{"流しこむ", func(w http.ResponseWriter) { _, _ = io.Copy(w, strings.NewReader("a")) }, 1, false},
		{"流し出す", func(w http.ResponseWriter) { _ = http.NewResponseController(w).Flush() }, 1, false},
		{"何回も書く", func(w http.ResponseWriter) { w.WriteHeader(200); w.WriteHeader(500); _, _ = w.Write([]byte("a")) }, 1, false},
		{"103 は、まだ返事ではない", func(w http.ResponseWriter) { w.WriteHeader(103) }, 0, false},
		{"何も書かない", func(http.ResponseWriter) {}, 0, false},
		{"書く前に panic", func(http.ResponseWriter) { panic("テスト") }, 0, true},
		{"P3 書いたあとに panic", func(w http.ResponseWriter) { w.WriteHeader(200); panic("テスト") }, 0, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			calls := 0
			func() {
				defer func() {
					if got := recover() != nil; got != tt.panics {
						t.Errorf("panic = %v", got)
					}
				}()
				reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					reqctx.OnResponse(r.Context(), func() { calls++ })
					before := 0
					reqctx.BeforeWrite(r.Context(), func() { before++ })
					defer func() { // 書いた時だけ、1 回
						if wrote := tt.during > 0 || strings.HasPrefix(tt.name, "P3"); before != map[bool]int{true: 1}[wrote] {
							t.Errorf("BeforeWrite = %d 回", before)
						}
					}()
					tt.write(w)
					if calls != tt.during {
						t.Errorf("書いた直後 = %d 回、ほしいのは %d 回", calls, tt.during)
					}
				})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", strings.NewReader("")))
			}()
			if calls != 1 {
				t.Errorf("終わったあと = %d 回、ほしいのは 1 回", calls)
			}
		})
	}
}

// 2 回決める・見張りの外で決めるのは作りの誤り。黙って通すと、枠が返らない。
func TestOnResponseMisuse(t *testing.T) {
	mustPanic := func(name string, f func()) {
		defer func() {
			if recover() == nil {
				t.Errorf("%s：panic にならない", name)
			}
		}()
		f()
	}
	mustPanic("見張りの外", func() { reqctx.OnResponse(t.Context(), func() {}) })
	reqctx.Watch(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		reqctx.OnResponse(r.Context(), func() {})
		mustPanic("2 回目", func() { reqctx.OnResponse(r.Context(), func() {}) })
		reqctx.BeforeWrite(r.Context(), func() {})
		mustPanic("BeforeWrite の 2 回目", func() { reqctx.BeforeWrite(r.Context(), func() {}) })
	})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
}
