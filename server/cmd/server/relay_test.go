package main

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// relay は、本物の相手の手前にはさむ中継。切る・黙らせる・決めた文が通ったことを知る、ができる。
// 本物の DB・Redis・置き場は、ほかのテストも使うので、止めずにここで故障をまねる。
type relay struct {
	addr string
	to   string

	mu    sync.Mutex
	down  bool // つながった線を切り、新しい線もすぐ切る
	mute  bool // 届いたものを捨てる（相手から見ると、答えない）
	mark  []byte
	seen  chan struct{}
	conns []net.Conn
}

func newRelay(t *testing.T, to string) *relay {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	r := &relay{addr: l.Addr().String(), to: to}
	t.Cleanup(func() { _ = l.Close(); r.cut() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go r.serve(c)
		}
	}()
	return r
}

func (r *relay) serve(c net.Conn) {
	defer func() { _ = c.Close() }()
	up, err := net.Dial("tcp", r.to)
	if err != nil {
		return
	}
	defer func() { _ = up.Close() }()
	r.mu.Lock()
	if r.down {
		r.mu.Unlock()
		return
	}
	r.conns = append(r.conns, c, up)
	r.mu.Unlock()
	go func() {
		_, _ = copyAll(c, up)
		_ = c.Close()
	}()
	buf := make([]byte, 64*1024)
	for {
		n, err := c.Read(buf)
		if err != nil {
			return
		}
		if r.pass(buf[:n]) {
			if _, err := up.Write(buf[:n]); err != nil {
				return
			}
		}
	}
}

func copyAll(dst, src net.Conn) (int64, error) {
	buf := make([]byte, 64*1024)
	var sum int64
	for {
		n, err := src.Read(buf)
		if err != nil {
			return sum, err
		}
		if _, err := dst.Write(buf[:n]); err != nil {
			return sum, err
		}
		sum += int64(n)
	}
}

// pass は、届いたものを相手へ渡してよいか。待っている文が来たら、そこから黙る。
func (r *relay) pass(b []byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.mark != nil && bytes.Contains(bytes.ToLower(b), r.mark) {
		r.mark, r.mute = nil, true
		close(r.seen)
	}
	return !r.mute
}

// muteAt は、mark（小文字）を含む文が来たら、そこから答えなくする。来たら閉じる道を返す。
func (r *relay) muteAt(mark string) <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.mark, r.seen = []byte(mark), make(chan struct{})
	return r.seen
}

func (r *relay) cut() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.down = true
	for _, c := range r.conns {
		_ = c.Close()
	}
	r.conns = nil
}

func (r *relay) heal() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.down, r.mute = false, false
}

// logs は、記録をため、来るたびに知らせる（時間で待たずに、出たことを待てるように）。
type logs struct {
	*testlog.Log
	slog.Handler
	came chan struct{}
}

func (l *logs) Handle(ctx context.Context, r slog.Record) error {
	err := l.Handler.Handle(ctx, r)
	select {
	case l.came <- struct{}{}:
	default:
	}
	return err
}

func captureLogs(t *testing.T) *logs {
	t.Helper()
	log := testlog.Capture(t) // 終わったら、ここが元の書き先に戻す
	l := &logs{Log: log, Handler: slog.Default().Handler(), came: make(chan struct{}, 1)}
	slog.SetDefault(slog.New(l))
	return l
}

// waitFor は、その記録が n 件になるまで待つ。
func (l *logs) waitFor(t *testing.T, level slog.Level, msg string, n int) []testlog.Record {
	t.Helper()
	giveUp := testwait.After()
	for {
		if got := l.Find(level, msg); len(got) >= n {
			return got
		}
		select {
		case <-l.came:
		case <-giveUp:
			t.Fatalf("「%s」が %d 件になりません\n%s", msg, n, l.Dump())
		}
	}
}

// quiet は、Error と Warn が、許したもの（文）のほかに出ていないことを確かめる。
func (l *logs) quiet(t *testing.T, allowed ...string) {
	t.Helper()
	ok := map[string]bool{}
	for _, a := range allowed {
		ok[a] = true
	}
	for _, r := range append(l.AtLevel(slog.LevelError), l.AtLevel(slog.LevelWarn)...) {
		if !ok[r.Msg] {
			t.Errorf("思っていない記録：%s", r)
		}
	}
}

// fakeS3 は、入れ物の確かめ・作るだけに答える、まねた置き場。
type fakeS3 struct {
	*httptest.Server
	mu     sync.Mutex
	exists bool
	status int                       // 0 でなければ、何にでもこの番号で答える
	put    func(http.ResponseWriter) // 入れ物を作る頼みへの答え
	puts   int
}

func newFakeS3(t *testing.T) *fakeS3 {
	t.Helper()
	f := &fakeS3{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		switch {
		case f.status != 0:
			w.WriteHeader(f.status)
		case r.Method == http.MethodPut:
			f.puts++
			f.put(w)
		case r.URL.Query().Has("location"):
			_, _ = w.Write([]byte(`<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>`))
		case !f.exists:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeS3) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *fakeS3) putCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.puts
}
