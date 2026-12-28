package httpapi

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
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// 本文を待つ時間の上限（docs/matrix-slow-and-heavy.md の表「本文の待ち」。b1〜b9 と H11・H15〜H19・H27〜H29）。
// synctest（中だけで進む時計）の中で、本物の http.Server を、メモリーの中のつなぎ（net.Pipe）で動かす。
// 30 秒の場面も、本物の時間は待たない。DB を使う受け口を通した確かめは、user_slots_matrix_test.go と upload_turn_matrix_test.go にある。

// bwListener は、メモリーの中のつなぎを受ける待ち受け。
type bwListener struct {
	conns chan net.Conn
	once  sync.Once
	done  chan struct{}
}

func (l *bwListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *bwListener) Close() error   { l.once.Do(func() { close(l.done) }); return nil }
func (l *bwListener) Addr() net.Addr { return bwAddr{} }

type bwAddr struct{}

func (bwAddr) Network() string { return "pipe" }
func (bwAddr) String() string  { return "pipe" }

// bwConn は、画面の側。送るのと、返事を受け取るのは、別の流れで行う（ブラウザと同じ）。
type bwConn struct {
	c     net.Conn
	r     *bufio.Reader
	start time.Time
}

// bwRes は、返事と、つなぎ始めてから届くまでの長さ。err があれば、返事の前に切られた。
type bwRes struct {
	code  int
	body  string
	close bool
	at    time.Duration
	err   error
}

// bwSeen は、受け口から見えたもの。
type bwSeen struct {
	n       int64
	err     error
	at      time.Duration
	ctxErr  error
	again   error // もう一度読んだときの失敗
	againAt time.Duration
}

// bwRun は、時計の中でサーバーを動かして test を呼ぶ。終わりにサーバーを止める。
func bwRun(t *testing.T, h http.HandlerFunc, test func(t *testing.T, dial func() *bwConn, srv *http.Server)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		l := &bwListener{conns: make(chan net.Conn), done: make(chan struct{})}
		srv := &http.Server{Handler: reqctx.Watch(limitBodyWait(h, bodyWaitTime)), ErrorLog: slog.NewLogLogger(slog.DiscardHandler, 0)}
		defer func() {
			_ = srv.Close()
			time.Sleep(time.Hour) // 残りの流れが終わるまで進める（中の時計だけ。本物の時間は待たない）
		}()
		go func() { _ = srv.Serve(l) }()
		test(t, func() *bwConn {
			c, s := net.Pipe()
			l.conns <- s
			return &bwConn{c: c, r: bufio.NewReader(c), start: time.Now()}
		}, srv)
	})
}

// drip は、head を送ってから、n バイトを step ごとに total まで送る。送れなくなったら（切られたら）やめる。
func (c *bwConn) drip(head string, n, total int, step time.Duration) {
	go func() {
		if _, err := io.WriteString(c.c, head); err != nil {
			return
		}
		for sent := 0; sent < total; sent += n {
			if _, err := c.c.Write(make([]byte, min(n, total-sent))); err != nil {
				return
			}
			time.Sleep(step)
		}
	}()
}

func (c *bwConn) response() bwRes {
	res, err := http.ReadResponse(c.r, nil)
	if err != nil {
		return bwRes{at: time.Since(c.start), err: err}
	}
	b, _ := io.ReadAll(res.Body)
	return bwRes{code: res.StatusCode, body: string(b), close: res.Close, at: time.Since(c.start)}
}

// closed は、サーバーがつなぎを切るまで待つ。
func (c *bwConn) closed(t *testing.T) {
	t.Helper()
	if _, err := c.r.ReadByte(); err == nil {
		t.Fatal("返事のあとに、まだ何か届いた")
	}
}

func bwHead(length int) string {
	return fmt.Sprintf("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: %d\r\n\r\n", length)
}

const bwChunkedHead = "POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n"

// bwRead は、本文を最後まで読む受け口。読めなければ 400（JSON の受け口と同じ）。
func bwRead(seen *bwSeen) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		seen.n, seen.err = io.Copy(io.Discard, r.Body)
		seen.at = time.Since(start)
		start = time.Now()
		_, seen.again = r.Body.Read(make([]byte, 1))
		seen.againAt = time.Since(start)
		seen.ctxErr = r.Context().Err()
		if seen.err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, "ok")
	}
}

// bwIgnore は、本文を読まずに断る受け口（ログインしていない、など）。
func bwIgnore(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusUnauthorized)
	_, _ = io.WriteString(w, "no")
}

func wantRes(t *testing.T, res bwRes, code int, at time.Duration) {
	t.Helper()
	if res.err != nil || res.code != code || res.at != at {
		t.Fatalf("返事 = %+v、ほしいのは %d（%v）", res, code, at)
	}
}

// b2・b3・H17・H19：黙る・遅すぎる相手は、残りが尽きた所で見切る。返事は 499 で、つなぎは切れる。
func TestBodyWaitGivesUp(t *testing.T) {
	for _, c := range []struct {
		name string
		send func(c *bwConn)
		at   time.Duration
	}{
		{"b2/B1 1 バイトも来ない", func(c *bwConn) { c.drip(bwHead(10), 1, 0, 0) }, 30 * time.Second},
		{"b2/B2 途中で黙る", func(c *bwConn) { c.drip(bwHead(10), 1, 1, 0) }, 30 * time.Second},
		{"b2/B2 1 バイト足りない", func(c *bwConn) { c.drip(bwHead(2001), 2000, 2000, 0) }, 30 * time.Second},
		{"H19 はじめに 1MB 速く送ってから黙る（ためられない）", func(c *bwConn) { c.drip(bwHead(2<<20), 1<<20, 1<<20, 0) }, 30 * time.Second},
		// 10 秒ごとに 1KB：10 秒で 10 秒減って 1 秒増える。30→21→12→3 と減り、33 秒で尽きる。
		{"b3/B2・b2/B3 1 秒 0.1KB", func(c *bwConn) { c.drip(bwHead(1<<20), 1024, 1<<20, 10*time.Second) }, 33 * time.Second},
		{"H17 分けて送る形で黙る", func(c *bwConn) { c.drip(bwChunkedHead+"5\r\nab", 1, 0, 0) }, 30 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			var seen bwSeen
			logs := testlog.Capture(t)
			bwRun(t, bwRead(&seen), func(t *testing.T, dial func() *bwConn, _ *http.Server) {
				conn := dial()
				c.send(conn)
				res := conn.response()
				if res.err != nil || res.code != reqctx.StatusClientClosed || res.at != c.at || !res.close {
					t.Fatalf("返事 = %+v、ほしいのは 499（%v・つなぎを切る）", res, c.at)
				}
				conn.closed(t)
				// b7/B5：見切ったあとの読み取りは、待たずに同じ失敗。
				if !errors.Is(seen.again, seen.err) || seen.againAt != 0 {
					t.Errorf("もう一度読むと %v（%v 待った）", seen.again, seen.againAt)
				}
			})
			// H15：Info だけ。
			if n := len(logs.AtLevel(slog.LevelError)) + len(logs.AtLevel(slog.LevelWarn)); n != 0 || len(logs.AtLevel(slog.LevelInfo)) != 1 {
				t.Errorf("記録 = %s", logs.Dump())
			}
		})
	}
}

// b1・b4・b6・H11・境目：1 秒 1KB か、それより速ければ、どれだけ長くても切れない。
func TestBodyWaitKeepsSlowPeople(t *testing.T) {
	for _, c := range []struct {
		name     string
		n, total int
		step     time.Duration
	}{
		{"b1・b4 1 秒 2KB", 2048, 200 << 10, time.Second},
		{"H11 1 秒 1.6KB", 1639, 300 << 10, time.Second},
		{"境目：ちょうど 1 秒 1KB", 1024, 100 << 10, time.Second},
		{"境目：25 秒止まっては 25KB 届く", 25 << 10, 250 << 10, 25 * time.Second},
		{"境目：1 回に 1MB", 1 << 20, 3 << 20, 29 * time.Second},
		{"境目：1 バイトずつ、1 秒に 2KB", 1, 100 << 10, time.Second / 2048},
	} {
		t.Run(c.name, func(t *testing.T) {
			var seen bwSeen
			bwRun(t, bwRead(&seen), func(t *testing.T, dial func() *bwConn, _ *http.Server) {
				conn := dial()
				conn.drip(bwHead(c.total), c.n, c.total, c.step)
				res := conn.response()
				if res.err != nil || res.code != http.StatusOK || seen.n != int64(c.total) {
					t.Fatalf("返事 = %+v・読めた %d（%v）", res, seen.n, seen.err)
				}
				if !errors.Is(seen.again, io.EOF) || seen.ctxErr != nil {
					t.Errorf("読み終えたあと：もう一度読むと %v・札 = %v", seen.again, seen.ctxErr)
				}
			})
		})
	}
}

// b1/B3・b4/B3：残りがわずかになっても、速く届けば残りが戻る。
func TestBodyWaitRecovers(t *testing.T) {
	var seen bwSeen
	bwRun(t, bwRead(&seen), func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		go func() {
			_, _ = io.WriteString(conn.c, bwHead(30<<10+1+2))
			time.Sleep(29 * time.Second) // 残り 1 秒
			_, _ = conn.c.Write(make([]byte, 30<<10))
			time.Sleep(29 * time.Second) // 戻っていなければ、ここで切れる
			_, _ = conn.c.Write(make([]byte, 1))
			time.Sleep(900 * time.Millisecond) // 残りは 1 秒と少し
			_, _ = conn.c.Write(make([]byte, 2))
		}()
		wantRes(t, conn.response(), http.StatusOK, 58*time.Second+900*time.Millisecond)
	})
}

// b2/B0・b2/B4・b7・H27：本文のない呼び出し・読み終えたあとの長い処理は、打ち切られない。
func TestBodyWaitDoesNotCutLongWork(t *testing.T) {
	for _, c := range []struct{ name, head, body string }{
		{"B0 本文のない GET", "GET / HTTP/1.1\r\nHost: x\r\n\r\n", ""},
		{"B0 本文のない POST", "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n", ""},
		{"B4 本文を読み終えた POST", bwHead(3), "abc"},
		{"B4 分けて送る形", bwChunkedHead, "3\r\nabc\r\n0\r\n\r\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			var ctxErr, again error
			h := func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				for range 5 { // 流し続ける動画と同じ：途中で少しずつ書く
					time.Sleep(time.Minute)
					_, _ = io.WriteString(w, "x")
					_ = http.NewResponseController(w).Flush()
					_, again = r.Body.Read(make([]byte, 1))
				}
				ctxErr = r.Context().Err()
			}
			bwRun(t, h, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
				conn := dial()
				go func() { _, _ = io.WriteString(conn.c, c.head+c.body) }()
				res := conn.response()
				if res.code != http.StatusOK || res.body != "xxxxx" || ctxErr != nil || !errors.Is(again, io.EOF) {
					t.Fatalf("返事 = %+v・札 = %v・もう一度読むと %v", res, ctxErr, again)
				}
			})
		})
	}
}

// H28：本文を読む前の処理が 30 秒より長くても、届いている本文は読める。
func TestBodyWaitDoesNotCountWork(t *testing.T) {
	var seen bwSeen
	read := bwRead(&seen)
	bwRun(t, func(w http.ResponseWriter, r *http.Request) { time.Sleep(time.Minute); read(w, r) }, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		conn.drip(bwHead(8), 4, 8, 0)
		wantRes(t, conn.response(), http.StatusOK, time.Minute)
	})
}

// b5：相手が去ると、読むのをやめる。Error は書かない。本文がない・読み終えたあとは、処理の札が打ち切られる。
func TestBodyWaitClientLeaves(t *testing.T) {
	for _, c := range []struct {
		name string
		head string
		send int
		h    func(seen *bwSeen) http.HandlerFunc
	}{
		{"b5/B0", "GET / HTTP/1.1\r\nHost: x\r\n\r\n", 0, bwWaitCtx},
		{"b5/B1", bwHead(10), 0, bwRead},
		{"b5/B2", bwHead(10), 5, bwRead},
		{"b5/B3", bwHead(10), 5, bwRead}, // 29 秒黙ってから去る（残り 1 秒）
		{"b5/B4", bwHead(10), 10, bwWaitCtx},
		{"b5/BR", bwHead(10), 5, func(*bwSeen) http.HandlerFunc { return bwIgnore }},
	} {
		t.Run(c.name, func(t *testing.T) {
			var seen bwSeen
			logs := testlog.Capture(t)
			bwRun(t, c.h(&seen), func(t *testing.T, dial func() *bwConn, srv *http.Server) {
				conn := dial()
				_, _ = io.WriteString(conn.c, c.head)
				if c.send > 0 { // 0 バイトの書きこみは、メモリーのつなぎでは「何か届いた」になる
					_, _ = conn.c.Write(make([]byte, c.send))
				}
				stay := time.Second
				if c.name == "b5/B3" {
					stay = 29 * time.Second
				}
				time.Sleep(stay)
				_ = conn.c.Close()
				synctest.Wait()
				if d := time.Since(conn.start); d != stay {
					t.Errorf("去ってから %v 動いていた", d-stay)
				}
				// 受け口が終わっている（使っているつなぎがない）。
				if err := srv.Shutdown(t.Context()); err != nil {
					t.Errorf("受け口が終わっていない: %v", err)
				}
				if c.name != "b5/BR" && (seen.err == nil || seen.ctxErr == nil) {
					t.Errorf("受け口から見えたもの = %+v", seen)
				}
			})
			if n := len(logs.AtLevel(slog.LevelError)) + len(logs.AtLevel(slog.LevelWarn)); n != 0 {
				t.Errorf("記録 = %s", logs.Dump())
			}
		})
	}
}

// bwWaitCtx は、本文を読み終えてから、札が打ち切られるまで待つ受け口。
func bwWaitCtx(seen *bwSeen) http.HandlerFunc {
	return func(_ http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		<-r.Context().Done()
		seen.ctxErr = r.Context().Err()
		seen.err = seen.ctxErr
	}
}

// BR の列・H29：受け口が本文を読まないとき。ふつうに遅い人には断りが届き、黙る人・遅すぎる人は切れる。
func TestBodyWaitUnread(t *testing.T) {
	for _, c := range []struct {
		name  string
		send  func(c *bwConn)
		at    time.Duration
		close bool
	}{
		{"b6/BR すぐ届く", func(c *bwConn) { c.drip(bwHead(1000), 1000, 1000, 0) }, 0, false},
		// 200KB を 1 秒 1,639 バイト：125 回。最後の分は 124 秒に届く。
		{"H29・b1/BR・b4/BR 1 秒 1.6KB で 200KB", func(c *bwConn) { c.drip(bwHead(200<<10), 1639, 200<<10, time.Second) }, 124 * time.Second, false},
		{"b2/BR 黙る", func(c *bwConn) { c.drip(bwHead(1000), 1, 1, 0) }, 30 * time.Second, true},
		{"b3/BR 遅すぎる", func(c *bwConn) { c.drip(bwHead(100<<10), 1024, 100<<10, 10*time.Second) }, 33 * time.Second, true},
		{"境目：読み残しが 256KB ちょうど（読まずに切る）", func(c *bwConn) { c.drip(bwHead(256<<10), 1024, 1024, 0) }, 0, true},
		{"境目：読み残しが 256KB−1", func(c *bwConn) { c.drip(bwHead(256<<10-1), 4096, 256<<10-1, 0) }, 0, false},
		{"分けて送る形・短い", func(c *bwConn) { c.drip(bwChunkedHead+"3\r\nabc\r\n0\r\n\r\n", 1, 0, 0) }, 0, false},
		{"分けて送る形・黙る", func(c *bwConn) { c.drip(bwChunkedHead+"3\r\na", 1, 0, 0) }, 30 * time.Second, true},
		{"分けて送る形・終わらない", func(c *bwConn) { c.drip(bwChunkedHead+"40000000\r\n", 32<<10, 8<<20, 0) }, 0, true},
		{"分けて送る形・256KB を少しこえて黙る（読むのをやめた所で、待たずに切る）", func(c *bwConn) { c.drip(bwChunkedHead+"40000000\r\n", 256<<10+100, 256<<10+100, 0) }, 0, true},
		{"H18 先に聞く形で、読まない受け口（待たずに断る）", func(c *bwConn) {
			c.drip("POST / HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 10\r\n\r\n", 1, 0, 0)
		}, 0, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			bwRun(t, bwIgnore, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
				conn := dial()
				c.send(conn)
				res := conn.response()
				if res.err != nil || res.code != http.StatusUnauthorized || res.body != "no" || res.at != c.at || res.close != c.close {
					t.Fatalf("返事 = %+v、ほしいのは 401（%v・切る=%v）", res, c.at, c.close)
				}
				if c.close {
					conn.closed(t)
				}
			})
		})
	}
}

// b2/BR：受け口が本文を 1 度も読まずに大きい返事を書くと、Go が書く途中で本文を読み捨てる。そこで黙っても切れる。
func TestBodyWaitUnreadBigAnswer(t *testing.T) {
	big := strings.Repeat("a", 64<<10)
	bwRun(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, big) }, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		conn.drip(bwHead(1000), 1, 1, 0)
		res := conn.response()
		if res.at > 30*time.Second || !res.close {
			t.Fatalf("%v で %d（%v）・切る=%v、ほしいのは 30 秒までに終わって切る", res.at, res.code, res.err, res.close)
		}
		conn.closed(t)
	})
}

// K14：受け口が本文を読まずに大きい返事を書いても、同じつなぎの次の呼び出しは、ふつうに通る（前は「去った」扱いの 499 になった）。
// ふつうに遅い人にも、返事が届く。
func TestBodyWaitBigAnswerThenNext(t *testing.T) {
	big := strings.Repeat("a", 64<<10)
	h := func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			if r.Header.Get("X-Close") != "" {
				_ = r.Body.Close() // 受け口が自分で閉じても、同じ
			}
			_, _ = io.WriteString(w, big)
			return
		}
		time.Sleep(time.Second)
		if r.Context().Err() != nil {
			w.WriteHeader(http.StatusInternalServerError)
		}
	}
	for _, c := range []struct {
		name string
		send func(c *bwConn)
		at   time.Duration
	}{
		{"すぐ届く", func(c *bwConn) { c.drip(bwHead(1000), 1000, 1000, 0) }, 0},
		{"受け口が先に閉じる", func(c *bwConn) {
			c.drip(strings.Replace(bwHead(1000), "\r\n", "\r\nX-Close: 1\r\n", 1), 1000, 1000, 0)
		}, 0},
		{"分けて送る形", func(c *bwConn) { c.drip(bwChunkedHead+"3\r\nabc\r\n0\r\n\r\n", 1, 0, 0) }, 0},
		{"1 秒 1.6KB で 200KB", func(c *bwConn) { c.drip(bwHead(200<<10), 1639, 200<<10, time.Second) }, 124 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			bwRun(t, h, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
				conn := dial()
				c.send(conn)
				if res := conn.response(); res.err != nil || res.code != http.StatusOK || res.body != big || res.close || res.at != c.at {
					t.Fatalf("返事 = %d（%v・%v・切る=%v）", res.code, res.err, res.at, res.close)
				}
				time.Sleep(2 * time.Second)
				go func() { _, _ = io.WriteString(conn.c, "GET / HTTP/1.1\r\nHost: x\r\n\r\n") }()
				if res := conn.response(); res.err != nil || res.code != http.StatusOK {
					t.Fatalf("次の呼び出し = %+v", res)
				}
			})
		})
	}
}

// H18：先に聞く形で、受け口が本文を読まず、番号も書かずに終わる（200）。まだ送っていない相手の本文を、待たない。
func TestBodyWaitExpectContinueUnread(t *testing.T) {
	bwRun(t, func(http.ResponseWriter, *http.Request) {}, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		conn.drip("POST / HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 10\r\n\r\n", 1, 0, 0)
		wantRes(t, conn.response(), http.StatusOK, 0)
	})
}

// H18：先に聞く形で、受け口が読み始めたあとに黙る。
func TestBodyWaitExpectContinue(t *testing.T) {
	var seen bwSeen
	bwRun(t, bwRead(&seen), func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		conn.drip("POST / HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 10\r\n\r\n", 1, 0, 0)
		if line, err := conn.r.ReadString('\n'); err != nil || !strings.Contains(line, "100 Continue") {
			t.Fatalf("はじめの返事 = %q（%v）", line, err)
		}
		if _, err := conn.r.ReadString('\n'); err != nil {
			t.Fatal(err)
		}
		wantRes(t, conn.response(), reqctx.StatusClientClosed, 30*time.Second)
	})
}

// H16：本文を送り終えたつなぎで、30 秒より長くあけて次を送れる。残りの時間は、呼び出しごとに新しい。
func TestBodyWaitNextRequestOnSameConn(t *testing.T) {
	var seen bwSeen
	bwRun(t, bwRead(&seen), func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		for range 3 {
			start := time.Now()
			go func() {
				_, _ = io.WriteString(conn.c, bwHead(2)+"a")
				time.Sleep(20 * time.Second)
				_, _ = io.WriteString(conn.c, "b")
			}()
			if res := conn.response(); res.err != nil || res.code != http.StatusOK || time.Since(start) != 20*time.Second {
				t.Fatalf("返事 = %+v（%v）", res, time.Since(start))
			}
			time.Sleep(5 * time.Minute)
		}
	})
}

// K14：線（WebSocket）に切り替わったつなぎでは、本文として読まない。期限も残さない。
func TestBodyWaitHijacked(t *testing.T) {
	got := make(chan string, 1)
	h := func(w http.ResponseWriter, _ *http.Request) {
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		go func() {
			defer func() {
				if v := recover(); v != nil { // ほかの人も読んでいると、Go が panic する
					got <- fmt.Sprint(v)
				}
				_ = conn.Close()
			}()
			b := make([]byte, 5)
			_, err := io.ReadFull(rw, b)
			got <- fmt.Sprint(string(b), err)
		}()
	}
	bwRun(t, h, func(t *testing.T, dial func() *bwConn, _ *http.Server) {
		conn := dial()
		_, _ = io.WriteString(conn.c, bwHead(5))
		time.Sleep(5 * time.Minute)
		_, _ = io.WriteString(conn.c, "hello")
		if s := <-got; s != "hello<nil>" {
			t.Fatalf("切り替わったあとに読めたもの = %q", s)
		}
	})
}

// b9：サーバーを止めるとき、途中の本文は、届けば最後まで受け、黙れば残りが尽きた所で終わる。
func TestBodyWaitShutdown(t *testing.T) {
	work := func(w http.ResponseWriter, r *http.Request) { // 本文を読み終えてから 5 秒かかる処理
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(5 * time.Second)
		w.WriteHeader(http.StatusOK)
	}
	var seen bwSeen
	for _, c := range []struct {
		name       string
		h          http.HandlerFunc
		head       string
		now, later int // すぐ送る量・5 秒あとに送る量（本文は全部で 10 バイト）
		at         time.Duration
		code       int
	}{
		{"b9/B0", work, "GET / HTTP/1.1\r\nHost: x\r\n\r\n", 0, 0, 5 * time.Second, 200},
		{"b9/B1 黙る", bwRead(&seen), bwHead(10), 0, 0, 30 * time.Second, reqctx.StatusClientClosed},
		{"b9/B2 届く", bwRead(&seen), bwHead(10), 1, 9, 5 * time.Second, 200},
		{"b9/B2・b9/B3 黙る", bwRead(&seen), bwHead(10), 1, 0, 30 * time.Second, reqctx.StatusClientClosed},
		{"b9/B4", work, bwHead(10), 10, 0, 5 * time.Second, 200},
		{"b9/BR 届く", bwIgnore, bwHead(10), 1, 9, 5 * time.Second, http.StatusUnauthorized},
		{"b9/BR 黙る", bwIgnore, bwHead(10), 1, 0, 30 * time.Second, http.StatusUnauthorized},
	} {
		t.Run(c.name, func(t *testing.T) {
			bwRun(t, c.h, func(t *testing.T, dial func() *bwConn, srv *http.Server) {
				conn := dial()
				_, _ = io.WriteString(conn.c, c.head)
				if c.now > 0 {
					_, _ = conn.c.Write(make([]byte, c.now))
				}
				if c.later > 0 {
					go func() {
						time.Sleep(5 * time.Second)
						_, _ = conn.c.Write(make([]byte, c.later))
					}()
				}
				res := make(chan bwRes, 1)
				go func() { res <- conn.response() }()
				synctest.Wait()
				if err := srv.Shutdown(t.Context()); err != nil {
					t.Fatal(err)
				}
				// Go は、切る前に 0.5 秒待ち、Shutdown は約 0.5 秒ごとに見直すので、ちょうどではなく「そのあとすぐ」を見る。
				if d := time.Since(conn.start); d < c.at || d > c.at+2*time.Second {
					t.Fatalf("止まるまで %v、ほしいのは %v のすぐあと", d, c.at)
				}
				if r := <-res; r.err != nil || r.code != c.code {
					t.Fatalf("返事 = %+v、ほしいのは %d", r, c.code)
				}
			})
		})
	}
}

// 決めた長さと量（ユーザーが 2026-12-28 に決めた）。
func TestSlowHeavyDurations(t *testing.T) {
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"本文の残りの時間", bodyWaitTime, 30 * time.Second},
		{"1KB 届くごとに増える長さ", bodyTimePerKB, time.Second},
		{"去った読み込みの枠を返すまでの間", goneReadRest, 100 * time.Millisecond},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、決まりは %v", c.name, c.got, c.want)
		}
	}
	if maxReadsPerUser != 3 || maxUploadsPerUser != 10 {
		t.Errorf("枠 = 読み %d・送り %d、決まりは 3・10", maxReadsPerUser, maxUploadsPerUser)
	}
}

// wsRefusal は、断る返事の番号を書く時に、線の集まりがもう空かを見る。
type wsRefusal struct {
	*httptest.ResponseRecorder
	hub    *realtime.Hub
	writes int
	idle   bool
}

func (w *wsRefusal) WriteHeader(code int) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	w.writes, w.idle = w.writes+1, w.hub.Wait(ctx)
	w.ResponseRecorder.WriteHeader(code)
}

// 線に切り替えずに断る返事は、書く前に本文の残りを待つことがある。その間、線の集まりには数えない（止める処理が、ない線を待たないように）。
func TestWSRefusalLeavesHubBeforeAnswer(t *testing.T) {
	h := &realtimeHandlers{auth: &authHandlers{}, hub: realtime.NewHub()}
	w := &wsRefusal{ResponseRecorder: httptest.NewRecorder(), hub: h.hub}
	h.serve(w, httptest.NewRequest(http.MethodGet, "/ws", strings.NewReader("x")))
	if w.writes != 1 || w.Code != http.StatusUpgradeRequired || !w.idle {
		t.Fatalf("書いた回数 = %d・番号 = %d・集まりが空 = %v", w.writes, w.Code, w.idle)
	}
}
