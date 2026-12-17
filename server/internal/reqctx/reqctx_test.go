package reqctx_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47・Q-283：呼び出しが途中で打ち切られたときの、見張り（Watch）・判定（ClientGone）・重い記録の口（LogFailure）の単体テスト。
// 決まりの本体は、機能定義書の「2.5 呼び出しが途中で打ち切られたとき」（表の名前は、その節の表の名前）。
// 記録は slog の既定の書き先を差しかえて取り出すので、ここのテストは t.Parallel にしない（testlog）。
//
// 表のマスの一覧（1 マス 1 本。名前の頭が表・マスの印）：
//   - 見張り（元の返事 × 札の状態）：TestWatchTable。行（200・201・204／206・304／400〜499／500／503／何も書かない／乗っ取り／書けない／JSON にできない）
//     × 列（生きている／書く前／書いたあと）。「500 × 書く前」は原因が打ち切りか、ほかかで 2 マス。
//     「JSON にできなかった（作りの誤り）」は、返事を書く側（httpapi の writeJSON）の記録なので、Watch の単体では起きない
//     （起きない：Watch は本文を作らない。返事を書く側の記録の水準は、機械の検査 ③＝db の no_direct_commit_test.go が守る）。
//   - どの札が切れたか（相手の札 × サーバーの期限）：TestWhichContextExpired。なし・検索 5 秒・Redis 5 秒・確定 15 秒・DB の確かめ × 生きている・切れた。
//   - ClientGone：TestClientGone。
//   - LogFailure：TestLogFailure。
//   - 返事を包むものが、乗っ取り・流し出し・ReaderFrom・Unwrap を通す：TestWrappedWriterPassesThrough。
//   - 記録の文と属性：TestWatchInfoRecordShape。

const (
	msgCancelled = "呼び出しが途中で打ち切られました"
	msgWriteFail = "返事を書き終える前に相手がいなくなりました"
)

// phase は、札の状態。生きている／書く前に打ち切られた／書いたあとに打ち切られた。
type phase int

const (
	alive phase = iota
	beforeWrite
	afterWrite
)

func (p phase) String() string {
	return [...]string{"札が生きている", "書く前に打ち切られた", "書いたあとに打ち切られた"}[p]
}

// serve は、Watch を一番外側に置いた受け口 h を、呼び出しの札 ctx つきで 1 回呼ぶ。
func serve(h http.Handler, ctx context.Context, method, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequestWithContext(ctx, method, path, nil))
	return rec
}

// writerOf は、状態 p のとき、元の返事 status を書く受け口を作る（status が 0 なら何も書かない）。
// 書く前に打ち切る・書いたあとに打ち切る、を handler の中で起こす。extra は、書く前（返事を書く直前）に呼ぶ追加の動き。
func writerOf(p phase, status int, cancel context.CancelFunc, extra func(ctx context.Context)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p == beforeWrite {
			cancel()
		}
		if extra != nil {
			extra(r.Context())
		}
		if status != 0 {
			w.WriteHeader(status)
			_, _ = w.Write([]byte("body-" + strconv.Itoa(status)))
		}
		if p == afterWrite {
			cancel()
		}
	})
}

// run は、状態 p・元の返事 status の呼び出しを、Watch を通して 1 回流す。
func run(t *testing.T, p phase, status int, extra func(ctx context.Context)) (*httptest.ResponseRecorder, *testlog.Log) {
	t.Helper()
	lg := testlog.Capture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := serve(reqctx.Watch(writerOf(p, status, cancel, extra)), ctx, http.MethodPost, "/api/x")
	return rec, lg
}

// wantNoFailureLog は、Warn・Error の記録がないことを確かめる。
func wantNoFailureLog(t *testing.T, label string, lg *testlog.Log) {
	t.Helper()
	if n := len(lg.AtLevel(slog.LevelError)) + len(lg.AtLevel(slog.LevelWarn)); n != 0 {
		t.Errorf("%s：Warn・Error が %d 件書かれました\n%s", label, n, lg.Dump())
	}
}

// ---------------------------------------------------------------------------------------------
// 見張り：元の返事 × 札の状態
// ---------------------------------------------------------------------------------------------

// TestWatchTable は、機能定義書 2.5「見張り：元の返事 × 札の状態」の行ごとに、3 つの列（生きている・書く前・書いたあと）を確かめる。
// 「書いたあと」の Info は、表が「そのまま・Info」と書く 400〜499 だけ必ず 1 件を求める（2xx・500・503 は、表に Info の指定がないので求めない）。
func TestWatchTable(t *testing.T) {
	type row struct {
		name   string
		status int
		// 書く前に打ち切られたときの番号（499 か、そのまま）
		before int
		// 書いたあとに打ち切られたとき、Info を求めるか
		afterInfo bool
	}
	rows := []row{
		{"200", 200, 200, false},
		{"201", 201, 201, false},
		{"204", 204, 204, false},
		{"206（添付・アバターの画像）", 206, 206, false},
		{"304（添付・アバターの画像）", 304, 304, false},
		{"400", 400, 499, true},
		{"401", 401, 499, true},
		{"403", 403, 499, true},
		{"404", 404, 499, true},
		{"405", 405, 499, true},
		{"409", 409, 499, true},
		{"410", 410, 499, true},
		{"413", 413, 499, true},
		{"416", 416, 499, true},
		{"422", 422, 499, true},
		{"429", 429, 499, true},
		{"500（原因なし：書く側が何も記録しない）", 500, 499, false},
		{"503", 503, 499, false},
	}
	for _, r := range rows {
		t.Run(r.name+"・札が生きている", func(t *testing.T) {
			rec, lg := run(t, alive, r.status, nil)
			if rec.Code != r.status || rec.Body.String() != "body-"+strconv.Itoa(r.status) {
				t.Errorf("生きている札の返事 = %d %q、そのまま %d のはず", rec.Code, rec.Body.String(), r.status)
			}
			if got := lg.Find(slog.LevelInfo, msgCancelled); len(got) != 0 {
				t.Errorf("生きている札なのに、打ち切りの Info が書かれました: %v", got)
			}
		})
		t.Run(r.name+"・書く前に打ち切られた", func(t *testing.T) {
			rec, lg := run(t, beforeWrite, r.status, nil)
			if rec.Code != r.before {
				t.Fatalf("書く前に打ち切られた返事 = %d、ほしいのは %d", rec.Code, r.before)
			}
			if r.before == 499 {
				// 499 は「中身なし」（元の本文は捨てる）。
				if rec.Body.Len() != 0 {
					t.Errorf("499 の本文 = %q、中身なしのはず", rec.Body.String())
				}
				got := lg.Find(slog.LevelInfo, msgCancelled)
				if len(got) != 1 {
					t.Fatalf("打ち切りの Info = %d 件、ほしいのは 1 件\n%s", len(got), lg.Dump())
				}
				// 元の番号を属性に残す（記録の文と属性の確かめは TestWatchInfoRecordShape が詳しく見る）。
				if got[0].Attrs["status"] != strconv.Itoa(r.status) {
					t.Errorf("Info の status = %q、元の番号 %d のはず", got[0].Attrs["status"], r.status)
				}
			} else if rec.Body.String() != "body-"+strconv.Itoa(r.status) {
				t.Errorf("成功は打ち切られていても変えない：本文 = %q", rec.Body.String())
			}
			wantNoFailureLog(t, "書く前の打ち切り", lg)
		})
		t.Run(r.name+"・書いたあとに打ち切られた", func(t *testing.T) {
			rec, lg := run(t, afterWrite, r.status, nil)
			if rec.Code != r.status || rec.Body.String() != "body-"+strconv.Itoa(r.status) {
				t.Errorf("書いたあとに打ち切られた返事 = %d %q、そのまま %d のはず", rec.Code, rec.Body.String(), r.status)
			}
			if got := lg.Find(slog.LevelInfo, msgCancelled); r.afterInfo && len(got) != 1 {
				t.Errorf("400〜499 の「そのまま・Info」：Info = %d 件、ほしいのは 1 件\n%s", len(got), lg.Dump())
			}
			wantNoFailureLog(t, "書いたあとの打ち切り", lg)
		})
	}

	// 500 の「書く前」は、原因で分かれる（表：原因が打ち切りのとき 499・Info。原因がほかなら 499 と Error）。
	t.Run("500・書く前に打ち切られた・原因が打ち切り", func(t *testing.T) {
		rec, lg := run(t, beforeWrite, 500, func(ctx context.Context) {
			reqctx.LogFailure(ctx, slog.LevelError, "取れませんでした", fmt.Errorf("読む: %w", context.Canceled))
		})
		if rec.Code != 499 || rec.Body.Len() != 0 {
			t.Errorf("返事 = %d %q、ほしいのは 499（中身なし）", rec.Code, rec.Body.String())
		}
		if len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
			t.Errorf("Info が 1 件ほしい\n%s", lg.Dump())
		}
		wantNoFailureLog(t, "原因が打ち切りの 500", lg)
	})
	t.Run("500・書く前に打ち切られた・原因がほか", func(t *testing.T) {
		rec, lg := run(t, beforeWrite, 500, func(ctx context.Context) {
			reqctx.LogFailure(ctx, slog.LevelError, "確定に失敗しました", errors.New("本当の失敗"))
		})
		if rec.Code != 499 {
			t.Errorf("返事 = %d、ほしいのは 499", rec.Code)
		}
		if len(lg.Find(slog.LevelError, "確定に失敗しました")) != 1 {
			t.Errorf("原因がほかなら、相手がいなくても Error が 1 件ほしい\n%s", lg.Dump())
		}
		if len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
			t.Errorf("499 の Info も 1 件ほしい\n%s", lg.Dump())
		}
	})
	t.Run("500・札が生きている・Error", func(t *testing.T) {
		rec, lg := run(t, alive, 500, func(ctx context.Context) {
			reqctx.LogFailure(ctx, slog.LevelError, "失敗しました", errors.New("DB"))
		})
		if rec.Code != 500 || len(lg.Find(slog.LevelError, "失敗しました")) != 1 {
			t.Errorf("返事 = %d、Error = %d 件（そのまま・Error）\n%s", rec.Code, len(lg.Find(slog.LevelError, "失敗しました")), lg.Dump())
		}
	})
	t.Run("503・札が生きている・Warn など", func(t *testing.T) {
		rec, lg := run(t, alive, 503, func(ctx context.Context) {
			reqctx.LogFailure(ctx, slog.LevelWarn, "Redis に届きません", errors.New("redis"))
		})
		if rec.Code != 503 || len(lg.Find(slog.LevelWarn, "Redis に届きません")) != 1 {
			t.Errorf("返事 = %d、Warn = %d 件\n%s", rec.Code, len(lg.Find(slog.LevelWarn, "Redis に届きません")), lg.Dump())
		}
	})

	// 何も書かずに終わった：生きている → 200（Go の決まり）。書く前に打ち切り → 499・Info。「書いたあと」は表の「—」（起きない：書いていないので、書いたあとがない）。
	t.Run("何も書かない・札が生きている", func(t *testing.T) {
		rec, lg := run(t, alive, 0, nil)
		if rec.Code != 200 {
			t.Errorf("返事 = %d、ほしいのは 200", rec.Code)
		}
		if len(lg.Find(slog.LevelInfo, msgCancelled)) != 0 {
			t.Errorf("打ち切りの Info が出ています\n%s", lg.Dump())
		}
	})
	t.Run("何も書かない・書く前に打ち切られた", func(t *testing.T) {
		rec, lg := run(t, beforeWrite, 0, nil)
		if rec.Code != 499 || rec.Body.Len() != 0 {
			t.Errorf("返事 = %d %q、ほしいのは 499（中身なし）", rec.Code, rec.Body.String())
		}
		got := lg.Find(slog.LevelInfo, msgCancelled)
		if len(got) != 1 || got[0].Attrs["status"] != "0" {
			t.Errorf("Info = %v、1 件・status=0 がほしい", got)
		}
	})
	// 書いたあと × 何も書かない：起きない（書いていないので「書いたあと」がない）。
}

// TestWatchRouterOwn404And405And403 は、表の「400〜499（ルーター自身の 404・405 と、よそのサイトを断る 403 も）」。
// Watch が受け口の一番外側にあるので、ルーターが自分で書く 404・405 と、CSRF の守りの 403 も、書く前に打ち切られていれば 499 になる。
func TestWatchRouterOwn404And405And403(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/ok", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	protection := http.NewCrossOriginProtection()
	protection.SetDenyHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "forbidden", http.StatusForbidden)
	}))
	h := reqctx.Watch(protection.Handler(mux))

	cases := []struct {
		name, method, path string
		origin             string
		wantAlive          int
	}{
		{"ルーター自身の 404", http.MethodGet, "/api/nothing", "", 404},
		{"ルーター自身の 405", http.MethodPost, "/api/ok", "", 405},
		{"よそのサイトを断る 403", http.MethodPost, "/api/ok", "https://evil.example", 403},
	}
	for _, c := range cases {
		for _, p := range []phase{alive, beforeWrite} {
			t.Run(c.name+"・"+p.String(), func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if p == beforeWrite {
					cancel() // 相手が先に去っている（返事を書く前）
				}
				req := httptest.NewRequestWithContext(ctx, c.method, c.path, nil)
				if c.origin != "" {
					req.Header.Set("Origin", c.origin)
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				want := c.wantAlive
				if p == beforeWrite {
					want = 499
				}
				if rec.Code != want {
					t.Errorf("返事 = %d、ほしいのは %d", rec.Code, want)
				}
				if p == beforeWrite && len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
					t.Errorf("Info が 1 件ほしい\n%s", lg.Dump())
				}
			})
		}
	}
}

// failingWriter は、本文を書こうとすると失敗する返事（ネットワークが切れた相手）。
type failingWriter struct {
	http.ResponseWriter
}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("write: broken pipe") }

// TestWatchBodyWriteFailure は、表の「本文を書けなかった（ネットワーク）：Info（相手がいなくなった印。札が切れるより先に出ることがある）」。
// 3 つの列（生きている・書く前・書いたあと）のどれでも Info で、Warn・Error にはしない。
func TestWatchBodyWriteFailure(t *testing.T) {
	for _, p := range []phase{alive, beforeWrite, afterWrite} {
		t.Run(p.String(), func(t *testing.T) {
			lg := testlog.Capture(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var writeErr error
			h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if p == beforeWrite {
					cancel()
				}
				w.WriteHeader(http.StatusOK)
				_, writeErr = w.Write([]byte("x"))
				if p == afterWrite {
					cancel()
				}
			}))
			req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/x", nil)
			h.ServeHTTP(failingWriter{httptest.NewRecorder()}, req)
			if writeErr == nil {
				t.Fatal("本文を書けなかったのに、Write が成功を返しました（失敗を握りつぶさない）")
			}
			if len(lg.Find(slog.LevelInfo, msgWriteFail)) < 1 {
				t.Errorf("「%s」の Info がありません\n%s", msgWriteFail, lg.Dump())
			}
			wantNoFailureLog(t, "本文を書けなかったとき", lg)
		})
	}
}

// fullWriter は、乗っ取り・流し出し・ReaderFrom・Unwrap を全部持つ返事。包んだものが、これらを元のまま通すかを見る。
type fullWriter struct {
	http.ResponseWriter
	hijacked    bool
	flushed     bool
	readFrom    int64
	writeHeader int
	conn        net.Conn
}

func (f *fullWriter) WriteHeader(code int) {
	f.writeHeader++
	f.ResponseWriter.WriteHeader(code)
}

func (f *fullWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	f.hijacked = true
	a, b := net.Pipe()
	_ = b.Close()
	f.conn = a
	return a, nil, nil
}

func (f *fullWriter) Flush() { f.flushed = true }

func (f *fullWriter) ReadFrom(r io.Reader) (int64, error) {
	n, err := io.Copy(f.ResponseWriter, r)
	f.readFrom += n
	return n, err
}

func (f *fullWriter) Unwrap() http.ResponseWriter { return f.ResponseWriter }

// TestWrappedWriterPassesThrough は、「返事を包むものは、乗っ取り（Hijacker）・流し出し（Flusher）・io.ReaderFrom・Unwrap() を元のまま通す」。
// 乗っ取り（WebSocket）では、乗っ取ったあとに札が切れても、見張りは何もしない（番号も記録も）。
func TestWrappedWriterPassesThrough(t *testing.T) {
	t.Run("乗っ取り・乗っ取ったあとに去っても何もしない", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fw := &fullWriter{ResponseWriter: httptest.NewRecorder()}
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				t.Error("包んだ返事が http.Hijacker を通しません")
				return
			}
			if _, _, err := hj.Hijack(); err != nil {
				t.Errorf("Hijack = %v", err)
			}
			cancel() // 乗っ取ったあとに相手が去る
		}))
		h.ServeHTTP(fw, httptest.NewRequestWithContext(ctx, http.MethodGet, "/ws", nil))
		if !fw.hijacked {
			t.Error("元の返事の Hijack が呼ばれていません")
		}
		if fw.writeHeader != 0 {
			t.Errorf("乗っ取ったあとに、見張りが番号を書きました（WriteHeader %d 回）", fw.writeHeader)
		}
		if len(lg.Records()) != 0 {
			t.Errorf("乗っ取ったあとに、見張りが記録を書きました\n%s", lg.Dump())
		}
		if fw.conn != nil {
			_ = fw.conn.Close()
		}
	})
	t.Run("乗っ取る前に去った・499 と Info", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		rec := httptest.NewRecorder()
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			// 札を確かめて、去っていたら乗っ取らずに、断りを書く（機能定義書 2.5「WebSocket（/ws）」）。
			w.WriteHeader(http.StatusUnauthorized)
		}))
		h.ServeHTTP(rec, httptest.NewRequestWithContext(ctx, http.MethodGet, "/ws", nil))
		if rec.Code != 499 || len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
			t.Errorf("返事 = %d、Info = %d 件\n%s", rec.Code, len(lg.Find(slog.LevelInfo, msgCancelled)), lg.Dump())
		}
	})
	t.Run("流し出し（Flusher）", func(t *testing.T) {
		fw := &fullWriter{ResponseWriter: httptest.NewRecorder()}
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			f, ok := w.(http.Flusher)
			if !ok {
				t.Error("包んだ返事が http.Flusher を通しません")
				return
			}
			f.Flush()
			// ResponseController 経由でも、流し出せること。
			if err := http.NewResponseController(w).Flush(); err != nil {
				t.Errorf("ResponseController.Flush = %v", err)
			}
		}))
		h.ServeHTTP(fw, httptest.NewRequest(http.MethodGet, "/api/x", nil))
		if !fw.flushed {
			t.Error("元の返事の Flush が呼ばれていません")
		}
	})
	t.Run("io.ReaderFrom", func(t *testing.T) {
		fw := &fullWriter{ResponseWriter: httptest.NewRecorder()}
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			rf, ok := w.(io.ReaderFrom)
			if !ok {
				t.Error("包んだ返事が io.ReaderFrom を通しません")
				return
			}
			if _, err := rf.ReadFrom(strings.NewReader("0123456789")); err != nil {
				t.Errorf("ReadFrom = %v", err)
			}
		}))
		h.ServeHTTP(fw, httptest.NewRequest(http.MethodGet, "/api/x", nil))
		if fw.readFrom != 10 {
			t.Errorf("元の返事の ReadFrom に届いた長さ = %d、ほしいのは 10", fw.readFrom)
		}
	})
	t.Run("Unwrap", func(t *testing.T) {
		fw := &fullWriter{ResponseWriter: httptest.NewRecorder()}
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			u, ok := w.(interface{ Unwrap() http.ResponseWriter })
			if !ok {
				t.Error("包んだ返事に Unwrap() がありません")
				return
			}
			if u.Unwrap() != http.ResponseWriter(fw) {
				t.Error("Unwrap() が元の返事を返しません")
			}
		}))
		h.ServeHTTP(fw, httptest.NewRequest(http.MethodGet, "/api/x", nil))
	})
	t.Run("本文を書いたあとの ReadFrom の失敗も Info", func(t *testing.T) {
		// 流す返事（添付・アバターの画像）：流している途中で去ったら、200 のまま、書けなかったことは Info（機能定義書 2.5）。
		lg := testlog.Capture(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = io.Copy(w, strings.NewReader("abc"))
			cancel()
		}))
		rec := httptest.NewRecorder()
		h.ServeHTTP(failingWriter{rec}, httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/attachments/1", nil))
		if len(lg.Find(slog.LevelInfo, msgWriteFail)) < 1 {
			t.Errorf("流している途中で書けなかったとき、Info がありません\n%s", lg.Dump())
		}
		wantNoFailureLog(t, "流している途中", lg)
	})
}

// TestWatchInfoRecordShape は、記録の文と属性：見張りの Info は「呼び出しが途中で打ち切られました」（method・path・元の番号 status）。
func TestWatchInfoRecordShape(t *testing.T) {
	cases := []struct {
		name, method, path string
		status             int
	}{
		{"POST・500 のはずだったもの", http.MethodPost, "/api/workspaces/3/conversations/9/messages", 500},
		{"GET・404 のはずだったもの", http.MethodGet, "/api/unread", 404},
		{"何も書かずに終わった（status は 0）", http.MethodPost, "/api/logout", 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			lg := testlog.Capture(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			// 本物と同じく行き先の表（ServeMux）を通す（記録の道は、表が入れる呼び出しの形で合言葉を伏せるため。Q-367）。
			// 形は道そのもの（変わる値がない）なので、道はそのまま記録に出る。
			mux := http.NewServeMux()
			mux.Handle(c.method+" "+c.path, writerOf(beforeWrite, c.status, cancel, nil))
			rec := serve(reqctx.Watch(mux), ctx, c.method, c.path)
			if rec.Code != 499 {
				t.Fatalf("返事 = %d", rec.Code)
			}
			got := lg.Find(slog.LevelInfo, msgCancelled)
			if len(got) != 1 {
				t.Fatalf("Info = %d 件\n%s", len(got), lg.Dump())
			}
			a := got[0].Attrs
			if a["method"] != c.method || a["path"] != c.path || a["status"] != strconv.Itoa(c.status) {
				t.Errorf("属性 = %v、method=%s path=%s status=%d がほしい", a, c.method, c.path, c.status)
			}
		})
	}
}

// ---------------------------------------------------------------------------------------------
// どの札が切れたか：相手の札 × サーバーの期限
// ---------------------------------------------------------------------------------------------

// keepGoing は、打ち切られない札を 1 つ作る（db.KeepGoing。確定の期限のつもり）。長さは見切りと同じ。
// 長さをほかのパッケージへ渡す形なので、timing_allowed_test.go に理由つきで置いてある。
func keepGoing(ctx context.Context) (context.Context, context.CancelFunc) {
	return db.KeepGoing(ctx, testwait.GiveUp)
}

// TestWhichContextExpired は、機能定義書 2.5「どの札が切れたか」の 10 マス（5 つの期限 × 相手の札が生きている・切れた）。
// 期限の切れ方は、本物の時間ではなく、期限が切れたときのエラー（DeadlineExceeded や ErrCommitWindow）を、書く側が受け取った形で作る。
func TestWhichContextExpired(t *testing.T) {
	type tc struct {
		name string
		// handler の中で、期限が切れたあとの動き（記録と番号）を再現する。ctx は、呼び出しの札（切れた列では、もう打ち切られている）。
		// err は、頼みが失敗したときに書く側が受け取るエラー。生きている・サーバーの期限が先に切れた列では期限の時間切れ（DeadlineExceeded）、
		// 相手が先に去った列では打ち切り（Canceled）を渡す（相手が去ったとき Go が頼みに入れるのは Canceled）。
		act func(ctx context.Context, w http.ResponseWriter, err error)
		// 札が生きているときの番号と、記録（水準。空は記録なし）
		aliveCode  int
		aliveLevel slog.Level
		aliveLog   bool
		// 札が切れたときの番号と、記録（499 の Info のほかに Error が要るか）
		goneErrorToo bool
		// 相手が去ったあとで、サーバーの期限が先に切れていた列（Q-288）の、Info のほかに要る記録の水準（hasLate が false なら、その列はない）
		hasLate   bool
		lateLevel slog.Level
		lateLog   bool
	}
	cases := []tc{
		{
			name: "期限なし",
			act: func(ctx context.Context, w http.ResponseWriter, _ error) {
				// 札が切れていれば、DB の頼みが打ち切りで失敗して 500 を書く形（切れていなければ、ふつうに 200）。
				if ctx.Err() != nil {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				w.WriteHeader(http.StatusOK)
			},
			// 生きている：ふつう（200）。切れた：499・Info。
			// 「サーバーの期限が先に切れていた」列は、期限がないので起こりえない（表の「—」）。
			aliveCode: 200,
		},
		{
			name: "検索 5 秒",
			act: func(_ context.Context, w http.ResponseWriter, _ error) {
				// 検索の 5 秒は、書く側が 503 `search_timeout` を書く。記録なし。
				w.WriteHeader(http.StatusServiceUnavailable)
			},
			aliveCode: 503,
			// 期限が先に切れていて相手も去った：検索が打ち切りとして返す → 499・Info。Warn・Error は書かない（Q-278・Q-288）。
			hasLate: true,
		},
		{
			name: "Redis 5 秒",
			act: func(ctx context.Context, w http.ResponseWriter, err error) {
				reqctx.LogFailure(ctx, slog.LevelWarn, "Redis の期限が切れました", err)
				w.WriteHeader(http.StatusServiceUnavailable)
			},
			aliveCode: 503, aliveLevel: slog.LevelWarn, aliveLog: true,
			// 期限が先に切れていて相手も去った：499・Warn（Redis が 5 秒答えなかった故障を消さない。Q-288）。
			hasLate: true, lateLevel: slog.LevelWarn, lateLog: true,
		},
		{
			name: "確定 15 秒",
			act: func(ctx context.Context, w http.ResponseWriter, _ error) {
				// 確定の期限は、打ち切りではない（db.ErrCommitWindow）。打ち切られない札の中で起きたエラーとして書く。
				kctx, cancel := keepGoing(ctx)
				defer cancel()
				reqctx.LogFailure(kctx, slog.LevelError, "確定が期限に終わりませんでした", db.ErrCommitWindow)
				w.WriteHeader(http.StatusInternalServerError)
			},
			aliveCode: 500, aliveLevel: slog.LevelError, aliveLog: true, goneErrorToo: true,
			// 期限が先に切れていて相手も去った：499 と Error（確定の失敗は打ち切りが原因ではない）。
			hasLate: true, lateLevel: slog.LevelError, lateLog: true,
		},
		{
			name: "DB の確かめ",
			act: func(ctx context.Context, w http.ResponseWriter, err error) {
				// /api/health：DB が本当に落ちている → 503・Error（今のまま）。入り口が待ちきれずに去った → 499・Info（記録は見張りの Info だけ）。
				// DB が答えなかった（時間切れ）のに相手も去った → 499・Error（Q-288）。
				reqctx.LogFailure(ctx, slog.LevelError, "DB の確かめに失敗しました", fmt.Errorf("ping: %w", err))
				w.WriteHeader(http.StatusServiceUnavailable)
			},
			aliveCode: 503, aliveLevel: slog.LevelError, aliveLog: true,
			hasLate: true, lateLevel: slog.LevelError, lateLog: true,
		},
	}
	for _, c := range cases {
		t.Run(c.name+"・相手の札が生きている", func(t *testing.T) {
			lg := testlog.Capture(t)
			rec := serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { c.act(r.Context(), w, context.DeadlineExceeded) })), context.Background(), http.MethodPost, "/api/x")
			if rec.Code != c.aliveCode {
				t.Errorf("返事 = %d、ほしいのは %d", rec.Code, c.aliveCode)
			}
			if got := len(lg.AtLevel(c.aliveLevel)); c.aliveLog && got != 1 {
				t.Errorf("水準 %v の記録 = %d 件、ほしいのは 1 件\n%s", c.aliveLevel, got, lg.Dump())
			}
			if !c.aliveLog {
				wantNoFailureLog(t, "記録なしのはず", lg)
			}
			if len(lg.Find(slog.LevelInfo, msgCancelled)) != 0 {
				t.Errorf("生きている札なのに打ち切りの Info\n%s", lg.Dump())
			}
		})
		// 相手の札が、サーバーの期限より先に切れた（相手が先に去った）。頼みは Canceled で失敗する。
		t.Run(c.name+"・相手の札が切れた（サーバーの期限より先）", func(t *testing.T) {
			lg := testlog.Capture(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			cancel()
			rec := serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { c.act(r.Context(), w, context.Canceled) })), ctx, http.MethodPost, "/api/x")
			if rec.Code != 499 {
				t.Errorf("返事 = %d、ほしいのは 499", rec.Code)
			}
			if len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
				t.Errorf("Info が 1 件ほしい\n%s", lg.Dump())
			}
			errN := len(lg.AtLevel(slog.LevelError))
			if c.goneErrorToo && errN != 1 {
				t.Errorf("確定の期限は打ち切りが原因ではないので、499 でも Error が 1 件ほしい（%d 件）\n%s", errN, lg.Dump())
			}
			if !c.goneErrorToo && errN+len(lg.AtLevel(slog.LevelWarn)) != 0 {
				t.Errorf("切れた相手には Warn・Error を書かない\n%s", lg.Dump())
			}
		})
		// 機能定義書 2.5「どの札が切れたか」の 3 行目（Q-288）：サーバーの期限が先に切れていて、そのあとに相手も去った。
		// 頼みは DeadlineExceeded で失敗する（相手の札は、頼みが失敗するときにはもう切れている形で作る）。
		if c.hasLate {
			t.Run(c.name+"・相手の札が切れた（サーバーの期限が先に切れていた。Q-288）", func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				cancel()
				rec := serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { c.act(r.Context(), w, context.DeadlineExceeded) })), ctx, http.MethodPost, "/api/x")
				if rec.Code != 499 {
					t.Errorf("返事 = %d、ほしいのは 499", rec.Code)
				}
				if len(lg.Find(slog.LevelInfo, msgCancelled)) != 1 {
					t.Errorf("Info が 1 件ほしい\n%s", lg.Dump())
				}
				if c.lateLog {
					if got := len(lg.AtLevel(c.lateLevel)); got != 1 {
						t.Errorf("水準 %v の記録 = %d 件、ほしいのは 1 件（期限の故障を消さない）\n%s", c.lateLevel, got, lg.Dump())
					}
				} else if n := len(lg.AtLevel(slog.LevelError)) + len(lg.AtLevel(slog.LevelWarn)); n != 0 {
					t.Errorf("検索の枠の時間切れは故障ではないので、Warn・Error を書かない（%d 件）\n%s", n, lg.Dump())
				}
			})
		}
	}
}

// ---------------------------------------------------------------------------------------------
// ClientGone
// ---------------------------------------------------------------------------------------------

// TestClientGone は、「Watch が入れた呼び出しの札が打ち切られたか」。子の札・打ち切られない札・Watch を通っていない札の扱いを確かめる。
func TestClientGone(t *testing.T) {
	// probe は、Watch を通した受け口の中で fn を呼び、その結果を返す。cancelFirst が true なら、呼ぶ前に相手を去らせる。
	probe := func(t *testing.T, cancelFirst bool, fn func(ctx context.Context) bool) bool {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		if cancelFirst {
			cancel()
		}
		var got bool
		serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got = fn(r.Context())
			w.WriteHeader(http.StatusNoContent)
		})), ctx, http.MethodPost, "/api/x")
		return got
	}
	t.Run("生きている札は false", func(t *testing.T) {
		if probe(t, false, reqctx.ClientGone) {
			t.Error("生きている札で ClientGone が true")
		}
	})
	t.Run("打ち切られた札は true", func(t *testing.T) {
		if !probe(t, true, reqctx.ClientGone) {
			t.Error("打ち切られた札で ClientGone が false")
		}
	})
	t.Run("途中で打ち切られたら true（呼ぶ時点の札で決める）", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var before, after bool
		serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			before = reqctx.ClientGone(r.Context())
			cancel()
			after = reqctx.ClientGone(r.Context())
		})), ctx, http.MethodPost, "/api/x")
		if before || !after {
			t.Errorf("打ち切る前 = %v、あと = %v（false → true がほしい）", before, after)
		}
	})
	t.Run("子の札（検索 5 秒など）：親が生きていて子の期限だけ切れても false", func(t *testing.T) {
		got := probe(t, false, func(ctx context.Context) bool {
			child, cancel := context.WithCancelCause(ctx)
			defer cancel(nil)
			cancel(context.DeadlineExceeded) // 子だけ切る（サーバーが自分で決めた期限が切れた形）
			if child.Err() == nil {
				t.Error("前提：子の札が切れていません")
			}
			return reqctx.ClientGone(child)
		})
		if got {
			t.Error("サーバーの期限は、打ち切りに数えない（false のはず）")
		}
	})
	t.Run("子の札：親が切れていれば true", func(t *testing.T) {
		got := probe(t, true, func(ctx context.Context) bool {
			child, cancel := context.WithCancel(ctx)
			defer cancel()
			return reqctx.ClientGone(child)
		})
		if !got {
			t.Error("親が切れた子の札で false")
		}
	})
	t.Run("打ち切られない札（context.WithoutCancel）でも、元の呼び出しの札を見る", func(t *testing.T) {
		if !probe(t, true, func(ctx context.Context) bool { return reqctx.ClientGone(context.WithoutCancel(ctx)) }) {
			t.Error("打ち切られない札を渡したら false（元の札を見るはず）")
		}
		if probe(t, false, func(ctx context.Context) bool { return reqctx.ClientGone(context.WithoutCancel(ctx)) }) {
			t.Error("生きている呼び出しの、打ち切られない札で true")
		}
	})
	t.Run("db.KeepGoing の札でも、元の呼び出しの札を見る", func(t *testing.T) {
		if !probe(t, true, func(ctx context.Context) bool {
			k, cancel := keepGoing(ctx)
			defer cancel()
			return reqctx.ClientGone(k)
		}) {
			t.Error("KeepGoing の札で false")
		}
	})
	t.Run("db.AfterCommit の札でも、元の呼び出しの札を見る", func(t *testing.T) {
		if !probe(t, true, func(ctx context.Context) bool {
			k, cancel := db.AfterCommit(ctx)
			defer cancel()
			return reqctx.ClientGone(k)
		}) {
			t.Error("AfterCommit の札で false")
		}
	})
	t.Run("Watch を通っていない札（定期的な片づけ）は false", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel() // 切れていても、呼び出しの札ではないので false
		if reqctx.ClientGone(ctx) {
			t.Error("Watch を通っていない札で true")
		}
		if reqctx.ClientGone(context.Background()) {
			t.Error("context.Background で true")
		}
	})
}

// ---------------------------------------------------------------------------------------------
// LogFailure
// ---------------------------------------------------------------------------------------------

// TestLogFailure は、「書かないのは、ctx が打ち切られない札でなく、ClientGone(ctx) で、err が Canceled を含むときだけ（DeadlineExceeded だけなら書く。Q-288）」。
// 3 つの条件（打ち切られない札か・ClientGone か・err が打ち切りを含むか）の全部の組み合わせ（8 通り）と、水準（Warn・Error）を確かめる。
func TestLogFailure(t *testing.T) {
	plain := errors.New("本当の失敗")
	cases := []struct {
		name        string
		unstoppable bool // 打ち切られない札（db.KeepGoing）を渡すか
		gone        bool // 呼び出しの札が打ち切られているか
		err         error
		wantWritten bool
	}{
		{"生きている・打ち切りでないエラー", false, false, plain, true},
		{"生きている・Canceled を含む", false, false, context.Canceled, true},
		{"生きている・DeadlineExceeded を含む", false, false, context.DeadlineExceeded, true},
		{"打ち切られた・打ち切りでないエラー", false, true, plain, true},
		{"打ち切られた・Canceled", false, true, context.Canceled, false},
		// Q-288：時間切れ（サーバーが決めた期限）は打ち切りに数えない。相手が去っていても書く。
		{"打ち切られた・DeadlineExceeded（Q-288：書く）", false, true, context.DeadlineExceeded, true},
		{"打ち切られた・DeadlineExceeded と Canceled の両方（errors.Join。Canceled を含むので書かない）", false, true, errors.Join(context.DeadlineExceeded, context.Canceled), false},
		{"打ち切られた・Canceled を %w で包んだもの", false, true, fmt.Errorf("確定: %w", context.Canceled), false},
		{"打ち切られた・errors.Join の中に Canceled", false, true, errors.Join(plain, context.Canceled), false},
		{"打ち切られない札・生きている・Canceled", true, false, context.Canceled, true},
		{"打ち切られない札・打ち切られた・打ち切りでないエラー", true, true, plain, true},
		{"打ち切られない札・打ち切られた・Canceled（サーバーの期限が原因）", true, true, context.Canceled, true},
		{"打ち切られない札・打ち切られた・DeadlineExceeded（サーバーの期限が原因）", true, true, context.DeadlineExceeded, true},
		{"打ち切られない札・打ち切られた・db.ErrCommitWindow", true, true, db.ErrCommitWindow, true},
	}
	for _, level := range []slog.Level{slog.LevelError, slog.LevelWarn} {
		for _, c := range cases {
			t.Run(level.String()+"・"+c.name, func(t *testing.T) {
				lg := testlog.Capture(t)
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					rc := r.Context()
					if c.gone {
						cancel()
					}
					if c.unstoppable {
						k, kcancel := keepGoing(rc)
						defer kcancel()
						rc = k
					}
					reqctx.LogFailure(rc, level, "テストの失敗", c.err, "conversation_id", 7)
					w.WriteHeader(http.StatusNoContent)
				})), ctx, http.MethodPost, "/api/x")
				got := lg.Find(level, "テストの失敗")
				if c.wantWritten {
					if len(got) != 1 {
						t.Fatalf("書かれるはずが %d 件\n%s", len(got), lg.Dump())
					}
					if got[0].Attrs["conversation_id"] != "7" {
						t.Errorf("args の属性が付いていません: %v", got[0].Attrs)
					}
					// エラーの文が、どれかの属性に入っていること（キーの名前は決まっていないので、値で見る）。
					found := false
					for _, v := range got[0].Attrs {
						if strings.Contains(v, c.err.Error()) {
							found = true
						}
					}
					if !found {
						t.Errorf("エラーの文 %q がどの属性にもありません: %v", c.err.Error(), got[0].Attrs)
					}
				} else if len(got) != 0 {
					t.Errorf("書かないはずが %d 件\n%s", len(got), lg.Dump())
				}
			})
		}
	}
	t.Run("Watch を通っていない札（定期的な片づけ）は、打ち切りに見えるエラーでも書く", func(t *testing.T) {
		lg := testlog.Capture(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		reqctx.LogFailure(ctx, slog.LevelError, "片づけの失敗", context.Canceled)
		if len(lg.Find(slog.LevelError, "片づけの失敗")) != 1 {
			t.Errorf("Watch を通っていない札では書くはず\n%s", lg.Dump())
		}
	})
	t.Run("子の札の期限（検索 5 秒）が原因のエラーは、親が生きていれば書く", func(t *testing.T) {
		lg := testlog.Capture(t)
		serve(reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			child, cancel := context.WithCancelCause(r.Context())
			defer cancel(nil)
			cancel(context.DeadlineExceeded)
			reqctx.LogFailure(child, slog.LevelWarn, "検索の期限", context.DeadlineExceeded)
			w.WriteHeader(http.StatusServiceUnavailable)
		})), context.Background(), http.MethodGet, "/api/x")
		if len(lg.Find(slog.LevelWarn, "検索の期限")) != 1 {
			t.Errorf("相手がいる（札が生きている）ときは書くはず\n%s", lg.Dump())
		}
	})
	// err が nil のとき：表に決まりがない（報告の「あいまいな所」）。テストは書かない。
}
