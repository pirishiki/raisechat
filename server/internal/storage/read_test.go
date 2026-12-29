package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// readSource は、決めた所（S1 頭・S2 中身の最初・S3 途中・S4 途中で相手待ち）で、決めたふるまいをする置き場。
type readSource struct {
	mu    sync.Mutex
	at    string
	mode  string
	size  int
	n     map[string]int // 頼みの数（HEAD・GET）
	sent  int
	held  []net.Conn
	gone  chan struct{} // 置き場から見て、つなぎが切れた
	event func()
	once  sync.Once
	acted bool          // 出来事を起こした
	fire  chan struct{} // S4 で、相手が止まっている間に閉じる（ここで出来事を起こす）
	begun chan struct{} // S4 で、送る側が出来事を始めた
	conn  net.Conn      // S4 の、中身を送っているつなぎ
	unit  time.Duration // 1 回の待ちの上限。ほかの長さは、これとの割合で決める
}

const readChunk = 32 << 10

func (f *readSource) act(w http.ResponseWriter, r *http.Request, place string) bool {
	if place != f.at {
		return false
	}
	f.mu.Lock()
	f.acted = true // 出来事より先に印を付ける（あとにすると、出来事で全部が終わった時に、まだ付いていないことがある）
	f.mu.Unlock()
	f.once.Do(f.event)
	hijack := func() net.Conn { c, _, _ := w.(http.Hijacker).Hijack(); return c }
	switch f.mode {
	case "黙る":
		c := hijack()
		f.mu.Lock()
		f.held = append(f.held, c)
		f.mu.Unlock()
		go func() { _, _ = c.Read(make([]byte, 1)); close(f.gone) }()
	case "切れる", "1回切れる":
		f.mu.Lock()
		again := f.mode == "1回切れる" && f.n[r.Method] > 1
		f.mu.Unlock()
		if again {
			return false
		}
		time.Sleep(200 * time.Millisecond) // 送った分が届いてから切る（送っている最中に切ると、この PC では合図が届かないことがある）
		_ = hijack().Close()
	case "頭のあとで切れる":
		w.Header().Set("Content-Length", strconv.Itoa(f.size))
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		time.Sleep(200 * time.Millisecond)
		_ = hijack().Close()
	case "503":
		w.WriteHeader(http.StatusServiceUnavailable)
	case "404":
		w.WriteHeader(http.StatusNotFound)
	case "403":
		w.WriteHeader(http.StatusForbidden)
	case "少しずつ":
		if place == "S1" {
			c := hijack()
			_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nETag: ")
			for range 100 { // 上限の 10 倍
				if _, err := io.WriteString(c, "x"); err != nil {
					break
				}
				time.Sleep(f.unit / 10)
			}
			_ = c.Close()
			return true
		}
		for range 100 { // 上限の 10 倍
			if _, err := w.Write(make([]byte, 100)); err != nil {
				break
			}
			w.(http.Flusher).Flush()
			time.Sleep(f.unit / 10)
		}
	case "遅い":
		if place == "S1" {
			time.Sleep(f.unit * 3 / 10)
			return false
		}
		if place == "S3" {
			for range 5 { // 1 回が上限の 3 割 × 5 回 ＝ 全体は上限より長い
				_, _ = w.Write(make([]byte, readChunk))
				w.(http.Flusher).Flush()
				time.Sleep(f.unit * 3 / 10)
			}
			_, _ = w.Write(make([]byte, f.size-f.sent-5*readChunk))
			return true
		}
		time.Sleep(f.unit * 3 / 10)
		return false
	default:
		return false
	}
	return true
}

// memNet は、メモリーの中のつなぎ。S4（相手が受け取りを止める）だけに使う。
// 本物の通信だと、Windows では、止まっていた相手が受け取りを再開した時に、最後の数百バイトが 20 秒ほど届かないことがある
// （製品を使わない http.Get だけでも、40 回のうち 7〜13 回起きた）。製品のせいではないので、通信をはさまずに確かめる。
type memNet struct {
	ahead bool          // つないだ側が、届いた分を、頼まれる前に全部受け取っておく（OS の受け取りの入れ物のまね）
	got   atomic.Int64  // 先に受け取った量
	ended chan struct{} // 先に受け取るほうが、相手の閉じたことまで見た
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func newMemNet() *memNet {
	return &memNet{conns: make(chan net.Conn), done: make(chan struct{}), ended: make(chan struct{}, 8)}
}

func (m *memNet) Accept() (net.Conn, error) {
	select {
	case c := <-m.conns:
		return c, nil
	case <-m.done:
		return nil, net.ErrClosed
	}
}
func (m *memNet) Close() error   { m.once.Do(func() { close(m.done) }); return nil }
func (m *memNet) Addr() net.Addr { return memAddr{} }
func (m *memNet) DialContext(ctx context.Context, _, _ string) (net.Conn, error) {
	here, there := net.Pipe()
	select {
	case m.conns <- there:
		if m.ahead {
			return newAheadConn(here, m), nil
		}
		return here, nil
	case <-m.done:
		return nil, net.ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// aheadConn は、届いた分を先に受け取っておくつなぎ。
type aheadConn struct {
	net.Conn
	mu   sync.Mutex
	more *sync.Cond
	buf  bytes.Buffer
	err  error
}

func newAheadConn(c net.Conn, m *memNet) *aheadConn {
	a := &aheadConn{Conn: c}
	a.more = sync.NewCond(&a.mu)
	go func() {
		p := make([]byte, readChunk)
		for {
			n, err := c.Read(p)
			a.mu.Lock()
			_, _ = a.buf.Write(p[:n])
			a.err = err
			a.more.Broadcast()
			a.mu.Unlock()
			m.got.Add(int64(n))
			if err != nil {
				m.ended <- struct{}{}
				return
			}
		}
	}()
	return a
}

func (a *aheadConn) Read(p []byte) (int, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for a.buf.Len() == 0 && a.err == nil {
		a.more.Wait()
	}
	if a.buf.Len() > 0 {
		return a.buf.Read(p)
	}
	return 0, a.err
}

type memAddr struct{}

func (memAddr) Network() string { return "mem" }
func (memAddr) String() string  { return "in-memory-host" }

// newServer は、テストのサーバーを立てる。mem なら、メモリーの中のつなぎで待ち受ける。
func newServer(h http.Handler, mem *memNet) *httptest.Server {
	if mem == nil {
		return httptest.NewServer(h)
	}
	s := httptest.NewUnstartedServer(h)
	_ = s.Listener.Close()
	s.Listener = mem
	s.Start()
	s.Client().Transport.(*http.Transport).DialContext = mem.DialContext
	return s
}

// sendStalled は、S4 の中身を送る。相手が止まっているので、通り道（room 個分）がいっぱいになって送れなくなる。
// その間に fire が来たら、待つのをやめて、すぐに出来事を始める。送りかけのまま切るのだけは、fireStalled がその場で行う。
func (f *readSource) sendStalled(w http.ResponseWriter) {
	c, _, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return
	}
	f.mu.Lock()
	f.conn, f.held = c, append(f.held, c)
	f.mu.Unlock()
	room := 4
	if f.size < 1<<20 {
		room = 64 // 残りを全部、通り道に入れられる
	}
	pipe, dead := make(chan []byte, room), make(chan struct{})
	defer close(pipe) // 通り道に残った分を届けてから、閉じる
	go func() {
		defer close(dead)
		defer func() { _ = c.Close() }()
		for b := range pipe {
			if _, err := c.Write(b); err != nil {
				return
			}
		}
	}()
	put := func(b []byte) bool {
		select {
		case pipe <- b:
			return true
		case <-dead:
			return false
		}
	}
	put([]byte("HTTP/1.1 200 OK\r\nETag: \"x\"\r\nLast-Modified: Mon, 28 Dec 2026 00:00:00 GMT\r\nContent-Length: " + strconv.Itoa(f.size) + "\r\n\r\n"))
	left := f.size
	write := func(n int) bool {
		n = min(n, left)
		if !put(make([]byte, n)) {
			return false
		}
		left -= n
		f.mu.Lock()
		f.sent += n
		f.mu.Unlock()
		return true
	}
	for fired := false; !fired && left > 0; {
		n := min(readChunk, left)
		select {
		case pipe <- make([]byte, n):
			left -= n
			f.mu.Lock()
			f.sent += n
			f.mu.Unlock()
		case <-dead:
			return
		case <-f.fire:
			fired = true
		}
	}
	<-f.fire
	close(f.begun)
	switch f.mode {
	case "黙る":
		_, _ = c.Read(make([]byte, 1))
		close(f.gone)
	case "遅い":
		for range 8 { // 相手が受け取りを始めたあとまで、遅いまま続ける
			time.Sleep(f.unit * 3 / 10)
			if !write(readChunk) {
				return
			}
		}
		for left > 0 && write(readChunk) {
		}
	case "少しずつ":
		for range 100 {
			if !write(100) {
				return
			}
			time.Sleep(f.unit / 10)
		}
	}
}

// fireStalled は、相手が止まっている間に、出来事を起こす。
func (f *readSource) fireStalled() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.conn == nil {
		return
	}
	if strings.Contains(f.mode, "切れる") && f.sent < f.size {
		_ = f.conn.Close() // 送りかけのまま切る。もう全部送った時は、残りが届いてから閉じる（sendStalled）
		f.acted = true
		close(f.fire)
		return
	}
	close(f.fire)
	select {
	case <-f.begun: // 送る側が始めたのを見てから戻る（相手は、このあともまだ止まっている）
		f.acted = true
	case <-time.After(testwait.GiveUp):
	}
}

func (f *readSource) sentNow() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sent
}

func (f *readSource) actedNow() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.acted
}

func (f *readSource) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Has("location") {
		_, _ = io.WriteString(w, `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>`)
		return
	}
	f.mu.Lock()
	f.n[r.Method]++
	f.mu.Unlock()
	if r.Method == http.MethodHead && f.act(w, r, "S1") {
		return
	}
	if r.Method == http.MethodGet && f.at == "S2" {
		if f.mode == "少しずつ" {
			w.Header().Set("Content-Length", "99999999")
		}
	}
	w.Header().Set("ETag", `"x"`)
	w.Header().Set("Last-Modified", "Mon, 28 Dec 2026 00:00:00 GMT")
	if r.Method == http.MethodGet && f.act(w, r, "S2") {
		return
	}
	w.Header().Set("Content-Length", strconv.Itoa(f.size))
	if r.Method == http.MethodHead {
		return
	}
	f.mu.Lock()
	first := f.n[http.MethodGet] == 1
	f.mu.Unlock()
	if f.at == "S4" && f.mode != "" && first { // 2 回目からは、戻った置き場として全部送る
		f.sendStalled(w)
		return
	}
	part := make([]byte, 1<<20)
	for i := 0; i < f.size>>20; i++ {
		if i == 1 && f.at == "S3" {
			w.(http.Flusher).Flush()
			if f.act(w, r, "S3") {
				return
			}
		}
		if _, err := w.Write(part); err != nil {
			return
		}
		f.mu.Lock()
		f.sent += len(part)
		f.mu.Unlock()
	}
	f.once.Do(f.event)
}

// logCount は、Error と Info の数と、記録の全部の文を返す。
func logCount(l *testlog.Log) (errs, info int, text string) {
	for _, r := range l.Records() {
		switch r.Level {
		case slog.LevelError:
			errs++
		case slog.LevelInfo:
			info++
		}
		text += r.String() + "\n"
	}
	return errs, info, text
}

// notActed は、出来事の前に終わった印（PC が詰まって、上限が先に来た時など）。
const notActed = "出来事が起きていない"

// jam は、PC が詰まって、眠りから起きるのが遅れた長さの、いちばん長いものを測る。返す関数で、測るのをやめて受け取る。
func jam(t *testing.T) func() time.Duration {
	stop, got := make(chan struct{}), make(chan time.Duration, 1)
	end := sync.OnceFunc(func() { close(stop) })
	t.Cleanup(end) // 途中で落ちても、測る流れを残さない
	go func() {
		var worst time.Duration
		for {
			start := time.Now()
			time.Sleep(10 * time.Millisecond)
			worst = max(worst, time.Since(start))
			select {
			case <-stop:
				got <- worst
				return
			default:
			}
		}
	}()
	return func() time.Duration { end(); return <-got }
}

// readCell は、表の 1 マス。
type readCell struct {
	cell, mode string
	leave      bool // 出来事のすぐあとに、相手が去る
	stop       int  // 相手が受け取りを止める長さ（上限の何割か。15 なら 1.5 倍。上限なしのマスでは 0.1 秒の何倍か）
	code       int  // 相手に見える番号（0 は、返事が来る前に去った）
	whole      bool
	errs, info int
	text       string
	quit       bool   // 出来事のあと、サーバーを止める
	gone       string // 相手が去る時（"読み始めて"・"止まったまま"・"読み終えて"）
	inHand     bool   // S4 で、残りが全部サーバーの手元に届いてから、相手を止めたまま切る
	noLimit    bool   // 上限を 30 秒にする（上限のせいで合格しないように）
}

// runReadCell は、1 マスを動かして、合わなかったことを返す。
func runReadCell(t *testing.T, c readCell, unit time.Duration) (bad []string) {
	t.Helper()
	miss := func(format string, args ...any) { bad = append(bad, fmt.Sprintf(format, args...)) }
	log := testlog.Capture(t)
	at := c.cell[strings.LastIndex(c.cell, "/")+1:]
	size := 4 << 20
	if at == "S4" {
		size = 8 << 20 // 相手が止まった時に、途中の通り道に入りきらない大きさ
	}
	if c.inHand {
		size = 512 << 10 // 置き場は全部送れるが、相手は受け取り終えていない大きさ
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var front *httptest.Server
	stopped := make(chan error, 1)
	quit := func() {
		sctx, end := context.WithTimeout(context.Background(), 20*time.Second)
		defer end()
		stopped <- front.Config.Shutdown(sctx)
	}
	f := &readSource{at: at, mode: c.mode, size: size, unit: unit, n: map[string]int{}, gone: make(chan struct{}), fire: make(chan struct{}), begun: make(chan struct{}), event: func() {
		if c.leave {
			cancel()
		}
		if c.quit && at != "S4" && at != "S6" {
			go quit()
		}
	}}
	var toBack, toFront *memNet
	if at == "S4" {
		toBack, toFront = newMemNet(), newMemNet()
		toBack.ahead = c.inHand
	}
	back := newServer(f, toBack)
	s, err := Open(Config{Endpoint: back.URL, AccessKey: "a", SecretKey: "b", Bucket: "secretbucket"})
	if err != nil {
		t.Fatal(err)
	}
	s.readWait = unit
	if at == "S4" { // 置き場へのつなぎも、メモリーの中にする
		tr, err := minio.DefaultTransport(false)
		if err != nil {
			t.Fatal(err)
		}
		tr.DialContext = toBack.DialContext
		if s.client, err = minio.New(memAddr{}.String(), &minio.Options{Creds: credentials.NewStaticV4("a", "b", ""), BucketLookup: minio.BucketLookupPath, Transport: tr}); err != nil {
			t.Fatal(err)
		}
	}
	done := make(chan struct{})
	handler := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		obj, err := s.Open(r.Context(), "secretkey")
		if errors.Is(err, ErrNotFound) {
			w.WriteHeader(404)
			return
		}
		if err != nil {
			reqctx.LogFailure(r.Context(), slog.LevelError, "開けません", err)
			w.WriteHeader(500)
			return
		}
		defer func() { _ = obj.Close() }()
		w.Header().Set("Content-Type", "video/mp4")
		http.ServeContent(w, r, "", time.Time{}, obj)
	}))
	front = newServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done) // 見張りが記録を書き終えたあと
		handler.ServeHTTP(w, r)
	}), toFront)
	defer func() {
		f.mu.Lock()
		for _, c := range f.held {
			_ = c.Close()
		}
		f.mu.Unlock()
		front.CloseClientConnections()
		back.CloseClientConnections()
		front.Close()
		back.Close()
	}()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, front.URL, nil)
	start := time.Now()
	res, err := front.Client().Do(req)
	code, got := 0, int64(0)
	if err == nil {
		code = res.StatusCode
		if c.stop > 0 {
			got, _ = io.CopyN(io.Discard, res.Body, 1<<10)
			if c.quit && at == "S4" {
				go quit()
			}
			base := unit
			if c.noLimit {
				base = time.Second // 上限が来ない時は、止まる長さを上限に合わせなくてよい
			}
			stop := base * time.Duration(c.stop) / 10
			if at == "S4" && c.mode != "" { // 止まってしばらくしてから起こし、起こしたあとも、まだ止まっている
				for end := time.Now().Add(testwait.GiveUp); c.inHand && toBack.got.Load() < int64(size) && time.Now().Before(end); {
					time.Sleep(10 * time.Millisecond)
				}
				time.Sleep(stop / 5)
				f.fireStalled()
				if c.inHand {
					select {
					case <-toBack.ended: // 切れたことまで、サーバーに届いた
					case <-time.After(testwait.GiveUp):
						miss("切れたことが、サーバーに届かない")
					}
				}
			}
			time.Sleep(stop)
			if sent := f.sentNow(); at == "S4" && (sent == size) != c.inHand {
				miss("相手が止まっている間に、置き場が送れた量がちがう（%d/%d）", sent, size)
			}
			select {
			case <-done:
				if at == "S4" && c.mode != "切れる" && c.mode != "1回切れる" || c.inHand {
					miss("相手が止まっている間に、返し終えた")
				}
			default:
			}
		}
		if c.gone == "読み始めて" {
			// 置き場が黙る前に送った 1MB を、ほとんど受け取ってから去る。少ししか受け取らないと、サーバーは置き場ではなく、
			// 相手への書き込みを待っていて、確かめたい場面にならない（最後の少しは、サーバーの手元に残ることがある）。
			got, _ = io.CopyN(io.Discard, res.Body, 1<<20-64<<10)
			// 置き場が黙ったのを見てから去る（すぐ去ると、黙る前に終わることがある）。
			for end := time.Now().Add(testwait.GiveUp); !f.actedNow() && time.Now().Before(end); {
				time.Sleep(time.Millisecond)
			}
			cancel()
		}
		if c.gone == "止まったまま" {
			cancel()
		}
		var n int64
		n, err = io.Copy(io.Discard, res.Body)
		got += n
		_ = res.Body.Close()
		if c.quit && at == "S6" {
			go quit()
		}
		if c.gone == "読み終えて" {
			cancel()
		}
	}
	select {
	case <-done:
	case <-time.After(testwait.GiveUp):
		t.Fatal("終わらない")
	}
	if c.quit {
		if err := <-stopped; err != nil {
			miss("20 秒で止まらない: %v", err)
		}
	}
	took := time.Since(start)
	f.mu.Lock()
	acted, n := f.acted, maps.Clone(f.n) // 遅れて届いた頼みが、数えている間に書きかえないように写す
	f.mu.Unlock()
	gets := n[http.MethodGet]
	if at == "S4" && gets != 1 {
		miss("途中から、つなぎ直した（中身の頼みが %d 回）", gets)
	}
	if c.mode != "" && !acted {
		miss(notActed)
	}
	if again := n[http.MethodHead] + n[http.MethodGet]; c.mode == "1回切れる" && at != "S4" && c.whole && again != 3 {
		miss("切れたあとのやり直しが 1 回でない（頼み %v）", n)
	}
	errs, info, l := logCount(log)
	t.Logf("番号 %d・%d/%d・%v・Error %d・Info %d・頼み %v\n%s", code, got, size, took.Round(time.Millisecond), errs, info, n, l)
	if code != c.code || errs != c.errs || info != c.info || !strings.Contains(l, c.text) {
		miss("ほしいのは 番号 %d・Error %d・Info %d・文「%s」", c.code, c.errs, c.info, c.text)
	}
	if whole := err == nil && got == int64(size); c.code == 200 && whole != c.whole {
		miss("全部届いた=%v（%v）、ほしいのは %v", whole, err, c.whole)
	}
	if c.code == 200 && !c.whole && err == nil {
		miss("足りないのに、相手には成功に見える")
	}
	for _, bad := range []string{"secretbucket", "secretkey", back.Listener.Addr().String()} {
		if strings.Contains(l, bad) {
			miss("記録に %q が出た", bad)
		}
	}
	if c.mode == "黙る" {
		select {
		case <-f.gone:
		case <-time.After(testwait.GiveUp):
			miss("置き場とのつなぎが閉じない")
		}
	}
	return bad
}

func TestReadMatrix(t *testing.T) {
	late, refused := "秒の中で", "番号 "
	const broken = "つなぎが切れました"
	for _, c := range []readCell{
		{cell: "E1/S1", mode: "黙る", code: 500, errs: 1, text: late},
		{cell: "E1/S2", mode: "黙る", code: 200, errs: 1, text: late},
		{cell: "E1/S3", mode: "黙る", code: 200, errs: 1, text: late},
		{cell: "E1/S4", mode: "黙る", stop: 15, code: 200, errs: 1, text: late},
		{cell: "E2/S1", mode: "遅い", code: 200, whole: true},
		{cell: "E2/S2", mode: "遅い", code: 200, whole: true},
		{cell: "E2/S3", mode: "遅い", code: 200, whole: true},
		{cell: "E3/S1", mode: "1回切れる", code: 200, whole: true, noLimit: true},
		{cell: "E3/S2", mode: "1回切れる", code: 200, whole: true, noLimit: true},
		{cell: "頭のあと/E3/S2", mode: "頭のあとで切れる", code: 200, errs: 1, noLimit: true},
		{cell: "上限が先/E5/S1", mode: "503", code: 500, errs: 1, text: late},
		{cell: "上限が先/E5/S2", mode: "503", code: 200, errs: 1, text: late},
		{cell: "上限が先/E4/S1", mode: "切れる", code: 500, errs: 1, text: late},
		{cell: "上限が先/E4/S2", mode: "切れる", code: 200, errs: 1, text: late},
		{cell: "E7/S4", mode: "", stop: 15, gone: "止まったまま", code: 200, info: 1},
		{cell: "E7/S6", mode: "", gone: "読み終えて", code: 200, whole: true},
		{cell: "E10/S3", mode: "遅い", stop: 15, code: 200, whole: true},
		{cell: "E2/S4", mode: "遅い", stop: 15, code: 200, whole: true},
		{cell: "E13/S4", mode: "少しずつ", stop: 15, code: 200, errs: 1, text: late},
		{cell: "E11/S1", mode: "黙る", quit: true, code: 500, errs: 1, text: late},
		{cell: "E11/S2", mode: "黙る", quit: true, code: 200, errs: 1, text: late},
		{cell: "E11/S3", mode: "黙る", quit: true, code: 200, errs: 1, text: late},
		{cell: "E11/S4", mode: "", stop: 15, quit: true, code: 200, whole: true},
		{cell: "E11/S6", mode: "", quit: true, code: 200, whole: true},
		{cell: "E3/S3", mode: "1回切れる", code: 200, errs: 1, text: broken, noLimit: true},
		{cell: "E3/S4", mode: "1回切れる", stop: 15, code: 200, errs: 1, text: broken, noLimit: true},
		{cell: "残りは手元/E3/S4", mode: "1回切れる", stop: 15, inHand: true, code: 200, whole: true, noLimit: true},
		{cell: "E4/S1", mode: "切れる", code: 500, errs: 1, noLimit: true},
		{cell: "E4/S2", mode: "切れる", code: 200, errs: 1, noLimit: true},
		{cell: "E4/S3", mode: "切れる", code: 200, errs: 1, text: broken, noLimit: true},
		{cell: "E4/S4", mode: "切れる", stop: 15, code: 200, errs: 1, text: broken, noLimit: true},
		{cell: "E5/S1", mode: "503", code: 500, errs: 1, text: refused, noLimit: true},
		{cell: "E5/S2", mode: "503", code: 200, errs: 1, text: refused, noLimit: true},
		{cell: "E6/S1", mode: "404", code: 404, noLimit: true},
		{cell: "E6/S2", mode: "404", code: 200, errs: 1, text: refused, noLimit: true},
		{cell: "E7/S1", mode: "黙る", leave: true, info: 1, noLimit: true},
		{cell: "E7/S2", mode: "黙る", leave: true, info: 1, noLimit: true},
		{cell: "E7/S3", mode: "黙る", gone: "読み始めて", code: 200, info: 1, noLimit: true},
		{cell: "E10/S4", mode: "", stop: 25, code: 200, whole: true},
		{cell: "E13/S1", mode: "少しずつ", code: 500, errs: 1, text: late},
		{cell: "E13/S2", mode: "少しずつ", code: 200, errs: 1, text: late},
		{cell: "E13/S3", mode: "少しずつ", code: 200, errs: 1, text: late},
		{cell: "E14/S1", mode: "403", code: 500, errs: 1, text: refused, noLimit: true},
		{cell: "E14/S2", mode: "403", code: 200, errs: 1, text: refused, noLimit: true},
		{cell: "E15/S4", mode: "切れる", stop: 25, code: 200, errs: 1, text: broken, noLimit: true},
	} {
		t.Run(c.cell, func(t *testing.T) {
			// 上限に関わるマスは、PC が詰まると、出来事の前に上限が来ることがある。詰まったと分かる時だけ、全部の長さをのばしてやり直す
			// （詰まっていないのに合わなければ、製品のまちがいなので、すぐ落とす）。
			units := []time.Duration{time.Second, 4 * time.Second, readWait}
			if c.noLimit {
				units = []time.Duration{30 * time.Second} // 上限のおかげで合格しないように、長くしておく
			}
			var bad []string
			for _, unit := range units {
				worst := jam(t)
				bad = runReadCell(t, c, unit)
				late := worst()
				if len(bad) == 0 {
					return
				}
				t.Logf("上限 %v では合わない（起きるのが %v 遅れた）：%s", unit, late, strings.Join(bad, "\n"))
				if late < unit/5 {
					break
				}
			}
			t.Error(strings.Join(bad, "\n"))
		})
	}
}

// edgeObject は、上限が来るまで待ってから、成功を返す中身（ちょうどに届いた形）。
type edgeObject struct {
	ctx   context.Context
	place string
	reads int
}

func (e *edgeObject) edge() {
	<-e.ctx.Done()
}
func (e *edgeObject) Stat() (minio.ObjectInfo, error) {
	if e.place == "S1" {
		e.edge()
	}
	return minio.ObjectInfo{Size: 100}, nil
}
func (e *edgeObject) Read(p []byte) (int, error) {
	e.reads++
	if e.place == "S2" && e.reads == 1 || e.place == "S3" && e.reads == 2 {
		e.edge()
		return copy(p, "last"), nil
	}
	if e.ctx.Err() != nil {
		return 0, e.ctx.Err()
	}
	return copy(p, "data"), nil
}
func (e *edgeObject) Seek(int64, int) (int64, error) { return 0, nil }
func (e *edgeObject) Close() error                   { return nil }

// edgeLimit は、境目のテストの上限。上限が来るまで待つ所のほかは、すぐ返すので、PC が 1 秒止まらないかぎり、先に切れない。
const edgeLimit = time.Second

func openEdge(parent context.Context, place string) (Object, *edgeObject, error) {
	var e *edgeObject
	o, err := openWaited(parent, edgeLimit, func(ctx context.Context) (rawObject, error) {
		e = &edgeObject{ctx: ctx, place: place}
		return e, nil
	})
	return o, e, err
}

func isLate(err error) bool {
	var l tooLate
	return errors.As(err, &l) && !errors.Is(err, context.Canceled)
}

func TestReadEdge(t *testing.T) {
	t.Run("E9/S1", func(t *testing.T) {
		t.Parallel()
		if o, _, err := openEdge(context.Background(), "S1"); o != nil || !isLate(err) {
			t.Fatal(o, err)
		}
	})
	for i, place := range []string{"S2", "S3"} {
		t.Run("E9/"+place, func(t *testing.T) {
			t.Parallel()
			buf := make([]byte, 8)
			o, _, err := openEdge(context.Background(), place)
			if err != nil {
				t.Fatal(err)
			}
			for range i {
				if n, err := o.Read(buf); n != 4 || err != nil {
					t.Fatal(n, err)
				}
			}
			if n, err := o.Read(buf); string(buf[:n]) != "last" || err != nil {
				t.Fatal("届いた分を渡していない", n, err)
			}
			if n, err := o.Read(buf); n != 0 || !isLate(err) {
				t.Fatal(n, err)
			}
		})
		t.Run(place+"で切る/E16/S5", func(t *testing.T) {
			t.Parallel()
			buf := make([]byte, 8)
			o, _, _ := openEdge(context.Background(), place)
			for range i + 1 {
				_, _ = o.Read(buf)
			}
			_, e1 := o.Seek(0, io.SeekStart)
			_, e2 := o.Read(buf)
			if !isLate(e1) || !isLate(e2) {
				t.Fatal(e1, e2)
			}
		})
	}
	// 去るのと上限が重なる：先に来たほうになる。
	for _, first := range []string{"去るが先", "上限が先"} {
		for i, place := range []string{"S1", "S2", "S3"} {
			t.Run(first+"/E8/"+place, func(t *testing.T) {
				t.Parallel()
				buf := make([]byte, 8)
				parent, leave := context.WithCancel(context.Background())
				defer leave()
				hang := func(ctx context.Context) (rawObject, error) {
					return &hangObject{ctx: ctx, place: place, leave: leave, first: first}, nil
				}
				o, err := openWaited(parent, edgeLimit, hang)
				if place != "S1" {
					if err != nil {
						t.Fatal(err)
					}
					for range i {
						_, err = o.Read(buf)
					}
				}
				if first == "上限が先" && !isLate(err) || first == "去るが先" && (isLate(err) || !errors.Is(err, context.Canceled)) {
					t.Fatal(err)
				}
			})
		}
	}
}

// hangObject は、決めた所で札が切れるまで待ち、もう片方もすぐ起こしてから、失敗を返す。
type hangObject struct {
	ctx          context.Context
	place, first string
	leave        func()
	reads        int
}

func (h *hangObject) hang() error {
	if h.first == "去るが先" {
		h.leave()
		<-h.ctx.Done()
		time.Sleep(edgeLimit * 11 / 10) // この間に、上限の時刻も来る
		return h.ctx.Err()
	}
	<-h.ctx.Done()
	h.leave()
	return h.ctx.Err()
}
func (h *hangObject) Stat() (minio.ObjectInfo, error) {
	if h.place == "S1" {
		return minio.ObjectInfo{}, h.hang()
	}
	return minio.ObjectInfo{Size: 100}, nil
}
func (h *hangObject) Read(p []byte) (int, error) {
	h.reads++
	if h.place == "S2" || h.reads == 2 {
		return 0, h.hang()
	}
	return copy(p, "data"), nil
}
func (h *hangObject) Seek(int64, int) (int64, error) { return 0, nil }
func (h *hangObject) Close() error                   { return nil }

// 切ったあとに届いた分を書けない（相手も去った）。故障の Error が消えないこと。
type partial struct {
	edgeObject
	leave func()
	at    int
}

func (p *partial) Stat() (minio.ObjectInfo, error) { return minio.ObjectInfo{Size: 100}, nil }
func (p *partial) Seek(int64, int) (int64, error)  { return 100, nil }
func (p *partial) Read(b []byte) (int, error) {
	if p.reads++; p.reads < p.at {
		return copy(b, "data"), nil
	}
	<-p.ctx.Done()
	if p.leave != nil {
		p.leave()
	}
	return copy(b, "part"), p.ctx.Err()
}

// leaveAfterLate は、上限の理由が返ったすぐあとに、相手が去る。
type leaveAfterLate struct {
	Object
	leave func()
}

func (l *leaveAfterLate) Read(p []byte) (int, error) {
	n, err := l.Object.Read(p)
	if isLate(err) {
		l.leave()
	}
	return n, err
}

type deadWriter struct {
	h     http.Header
	alive int
}

func (w *deadWriter) Header() http.Header { return w.h }
func (w *deadWriter) WriteHeader(int)     {}
func (w *deadWriter) Write(b []byte) (int, error) {
	if w.alive--; w.alive < 0 {
		return 0, errors.New("相手がいない")
	}
	return len(b), nil
}

func TestReadLateButGone(t *testing.T) {
	for i, cell := range []string{"上限が先・届いた分を書けない/E8/S2", "上限が先・届いた分を書けない/E8/S3", "E7/S5"} {
		t.Run(cell, func(t *testing.T) {
			log := testlog.Capture(t)
			ctx, leave := context.WithCancel(context.Background())
			defer leave()
			at, alive := i+1, i // 書けるのは、上限が来る前の分だけ
			if cell == "E7/S5" {
				at, alive = 2, 9 // 相手は、上限で切ったあとに去る
			}
			reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				o, err := openWaited(r.Context(), edgeLimit, func(ctx context.Context) (rawObject, error) {
					p := &partial{edgeObject: edgeObject{ctx: ctx}, at: at}
					if cell != "E7/S5" {
						p.leave = leave
					}
					return p, nil
				})
				if err != nil {
					t.Error(err)
					return
				}
				defer func() { _ = o.Close() }()
				if cell == "E7/S5" {
					o = &leaveAfterLate{o, leave}
				}
				w.Header().Set("Content-Type", "video/mp4")
				http.ServeContent(w, r, "", time.Time{}, o)
			})).ServeHTTP(&deadWriter{http.Header{}, alive}, httptest.NewRequestWithContext(ctx, http.MethodGet, "/", nil))
			if errs, _, l := logCount(log); errs != 1 || !strings.Contains(l, "秒の中で") {
				t.Errorf("Error が 1 行でない:\n%s", l)
			}
		})
	}
}

// 読んでいる間に、置き場からファイルが消える（手元の本物の置き場）。
func TestReadWhileRemoved(t *testing.T) {
	s, err := Open(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	ctx := testwait.Context(t)
	for _, cell := range []string{"E6/S3", "E6/S4"} {
		t.Run(cell, func(t *testing.T) {
			const size = 20 << 20
			key := "l176-" + strings.ReplaceAll(cell, "/", "-")
			if err := s.Put(ctx, key, bytes.NewReader(make([]byte, size)), size, "video/mp4"); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = s.Remove(ctx, key) }()
			o, err := s.Open(ctx, key)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = o.Close() }()
			if _, err := io.CopyN(io.Discard, o, 100<<10); err != nil {
				t.Fatal(err)
			}
			if err := s.Remove(ctx, key); err != nil {
				t.Fatal(err)
			}
			if cell == "E6/S4" {
				time.Sleep(time.Second) // 相手が止まっている間
			}
			n, err := io.Copy(io.Discard, o)
			if err != nil || n != size-100<<10 {
				t.Fatal(n, err)
			}
		})
	}
}

func TestReadDurations(t *testing.T) {
	if readWait != 15*time.Second {
		t.Errorf("readWait = %v、15 秒のはず", readWait)
	}
	if got, want := (tooLate{limit: readWait}).Error(), "置き場から、15 秒の中で次の中身が届きませんでした（置き場が答えない・遅い・断り続けている、のどれか）"; got != want {
		t.Errorf("記録の文 = %s、ほしいのは %s", got, want)
	}
}
