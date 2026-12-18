package bench

// 確かめる決まり：DB 設計書 7.4（往復の遅れを足す中継）と 7.7「DelayProxy」の行。
//   - 両方向とも、受け取った中身を順番を変えずにそのまま渡す
//   - 渡す前に wait(ctx, oneWay) を呼ぶ（oneWay が 0 なら呼ばない）
//   - wait が false を返したら、その線を閉じる
//   - Addr() は待ち受けている所・Close() で全部の線を閉じて待ち受けをやめる
//   - 相手（target）につながらないときは、受けた線を閉じる
//
// 本物の TCP（127.0.0.1:0）で確かめる。時間では待たない：wait は記録するだけ（または止める）の差しかえで、
// 返事を待つ所は testwait.After の見切りだけ。
//
// 設計書に NewDelayProxy の戻り値の形が書かれていない：(*DelayProxy, error) で書いた（newProxy の 1 か所を直せば合う）。
// Addr() は string でも net.Addr でもよいよう fmt.Sprint で文字にしている。

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// waitRec は、wait の呼ばれ方を記録する（すぐ true を返す）。
type waitRec struct {
	mu     sync.Mutex
	calls  []time.Duration
	nilCtx bool
}

func (w *waitRec) wait(ctx context.Context, d time.Duration) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.calls = append(w.calls, d)
	if ctx == nil {
		w.nilCtx = true
	}
	return true
}

func (w *waitRec) snapshot() []time.Duration {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]time.Duration(nil), w.calls...)
}

// newProxy は、127.0.0.1:0 で待ち受ける中継を作る。
func newProxy(t *testing.T, target string, oneWay time.Duration, wait func(context.Context, time.Duration) bool) (*DelayProxy, string) {
	t.Helper()
	p, err := NewDelayProxy("127.0.0.1:0", target, oneWay, wait)
	if err != nil {
		t.Fatalf("NewDelayProxy: %v", err)
	}
	t.Cleanup(func() { p.Close() })
	return p, fmt.Sprint(p.Addr())
}

// ---- 相手役のサーバー ----

// serve は、127.0.0.1:0 で待ち受け、つながるたびに handle を別の goroutine で動かす。終わると待ち受けを閉じて、手が終わるのを待つ。
func serve(t *testing.T, handle func(net.Conn)) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer c.Close()
				handle(c)
			}()
		}
	}()
	t.Cleanup(func() {
		ln.Close()
		done := make(chan struct{})
		go func() { wg.Wait(); close(done) }()
		select {
		case <-done:
		case <-testwait.After():
		}
	})
	return ln.Addr().String()
}

func echoServer(t *testing.T) string {
	return serve(t, func(c net.Conn) { io.Copy(c, c) })
}

// sink は、受け取った中身を全部ためる（返事はしない）。
type sink struct {
	mu   sync.Mutex
	buf  bytes.Buffer
	got  chan struct{} // 受け取るたびに 1 つ入る
	ends atomic.Int64  // 線が閉じて手が終わった数
	addr string
}

func newSink(t *testing.T) *sink {
	s := &sink{got: make(chan struct{}, 100000)}
	s.addr = serve(t, func(c net.Conn) {
		b := make([]byte, 4096)
		for {
			n, err := c.Read(b)
			if n > 0 {
				s.mu.Lock()
				s.buf.Write(b[:n])
				s.mu.Unlock()
				s.got <- struct{}{}
			}
			if err != nil {
				s.ends.Add(1)
				s.got <- struct{}{}
				return
			}
		}
	})
	return s
}

func (s *sink) bytes() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]byte(nil), s.buf.Bytes()...)
}

// waitBytes は、want バイト以上たまるまで待つ（時間ではなく、受け取った知らせで）。
func (s *sink) waitBytes(t *testing.T, want int) []byte {
	t.Helper()
	for {
		if b := s.bytes(); len(b) >= want {
			return b
		}
		select {
		case <-s.got:
		case <-testwait.After():
			t.Fatalf("%d バイトたまらない（今 %d）", want, len(s.bytes()))
		}
	}
}

// ---- 読む手伝い（見切りつき） ----

func dial(t *testing.T, addr string) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func readN(t *testing.T, c net.Conn, n int) []byte {
	t.Helper()
	type res struct {
		b   []byte
		err error
	}
	ch := make(chan res, 1)
	go func() {
		b := make([]byte, n)
		_, err := io.ReadFull(c, b)
		ch <- res{b, err}
	}()
	select {
	case r := <-ch:
		if r.err != nil {
			t.Fatalf("%d バイト読めない: %v", n, r.err)
		}
		return r.b
	case <-testwait.After():
		t.Fatalf("%d バイトが届かない", n)
	}
	return nil
}

// readUntilClosed は、線が閉じるまで読み、読めた中身と、閉じたときのエラー（EOF など）を返す。
func readUntilClosed(t *testing.T, c net.Conn) ([]byte, error) {
	t.Helper()
	type res struct {
		b   []byte
		err error
	}
	ch := make(chan res, 1)
	go func() {
		var buf bytes.Buffer
		_, err := io.Copy(&buf, c)
		ch <- res{buf.Bytes(), err}
	}()
	select {
	case r := <-ch:
		return r.b, r.err
	case <-testwait.After():
		t.Fatal("線が閉じられない")
	}
	return nil, nil
}

// pattern は、順番の入れかわりが分かる中身（連番のバイト列）。
func pattern(n int, salt byte) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i*7+i/251) + salt
	}
	return b
}

// writeAll は、小さく刻んで書く（中継の中で何回にも分かれて渡る形にする）。
func writeAll(c net.Conn, b []byte, chunk int) error {
	for len(b) > 0 {
		n := min(chunk, len(b))
		if _, err := c.Write(b[:n]); err != nil {
			return err
		}
		b = b[n:]
	}
	return nil
}

// ---- テスト ----

// Addr は 0 番ではなく本当の待ち受け先を返す。
func TestDelayProxy_Addr_IsRealPort(t *testing.T) {
	_, addr := newProxy(t, echoServer(t), 0, (&waitRec{}).wait)
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host != "127.0.0.1" || port == "0" || port == "" {
		t.Fatalf("Addr = %q (%v)", addr, err)
	}
}

// 遅れ 0：wait を呼ばない。中身は往復でそのまま返る。
func TestDelayProxy_ZeroOneWay_NeverCallsWait(t *testing.T) {
	w := &waitRec{}
	_, addr := newProxy(t, echoServer(t), 0, w.wait)
	c := dial(t, addr)
	msg := []byte("hello proxy")
	if _, err := c.Write(msg); err != nil {
		t.Fatal(err)
	}
	if got := readN(t, c, len(msg)); !bytes.Equal(got, msg) {
		t.Fatalf("返ってきた中身 %q", got)
	}
	if calls := w.snapshot(); len(calls) != 0 {
		t.Fatalf("oneWay が 0 なのに wait が %d 回呼ばれた: %v", len(calls), calls)
	}
}

// 遅れあり：往復で、行きと帰りの両方向で wait が呼ばれ、長さは必ず oneWay、ctx は nil でない。
func TestDelayProxy_WaitCalledBothDirectionsWithOneWay(t *testing.T) {
	w := &waitRec{}
	oneWay := 5 * ms
	_, addr := newProxy(t, echoServer(t), oneWay, w.wait)
	c := dial(t, addr)
	msg := []byte("ping")
	if _, err := c.Write(msg); err != nil {
		t.Fatal(err)
	}
	if got := readN(t, c, len(msg)); !bytes.Equal(got, msg) {
		t.Fatalf("中身 %q", got)
	}
	calls := w.snapshot()
	if len(calls) < 2 {
		t.Fatalf("行きと帰りで 2 回以上のはず: %d 回", len(calls))
	}
	for _, d := range calls {
		if d != oneWay {
			t.Fatalf("wait の長さ %v, 期待 %v", d, oneWay)
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.nilCtx {
		t.Fatal("wait に nil の ctx が渡った")
	}
}

// 行きだけ・帰りだけ：片方向でも wait が呼ばれる（帰りだけ＝相手が先に書く）。
func TestDelayProxy_WaitCalledForEachDirectionAlone(t *testing.T) {
	// 行きだけ（相手は受け取るだけ）
	w1 := &waitRec{}
	s := newSink(t)
	_, addr1 := newProxy(t, s.addr, 3*ms, w1.wait)
	c1 := dial(t, addr1)
	if _, err := c1.Write([]byte("abc")); err != nil {
		t.Fatal(err)
	}
	s.waitBytes(t, 3)
	if len(w1.snapshot()) < 1 {
		t.Fatal("行きで wait が呼ばれていない")
	}

	// 帰りだけ（相手が先に書く）
	w2 := &waitRec{}
	greeter := serve(t, func(c net.Conn) { c.Write([]byte("hi")); io.Copy(io.Discard, c) })
	_, addr2 := newProxy(t, greeter, 3*ms, w2.wait)
	c2 := dial(t, addr2)
	if got := readN(t, c2, 2); string(got) != "hi" {
		t.Fatalf("帰りの中身 %q", got)
	}
	if len(w2.snapshot()) < 1 {
		t.Fatal("帰りで wait が呼ばれていない")
	}
}

// 順番を変えずにそのまま渡す：大きい中身を小刻みに書いて、往復で同じ順に返る（遅れ 0 と遅れありの両方）。
func TestDelayProxy_PreservesOrderAndContent(t *testing.T) {
	for _, oneWay := range []time.Duration{0, 1 * ms} {
		w := &waitRec{}
		_, addr := newProxy(t, echoServer(t), oneWay, w.wait)
		c := dial(t, addr)
		payload := pattern(300*1024, byte(oneWay/ms))
		errc := make(chan error, 1)
		go func() { errc <- writeAll(c, payload, 997) }()
		got := readN(t, c, len(payload))
		if !bytes.Equal(got, payload) {
			t.Fatalf("oneWay=%v: 中身または順番が変わった", oneWay)
		}
		if err := <-errc; err != nil {
			t.Fatal(err)
		}
	}
}

// 空の書き込みや 1 バイトずつでも、順番は変わらない。
func TestDelayProxy_OneByteWrites(t *testing.T) {
	w := &waitRec{}
	_, addr := newProxy(t, echoServer(t), 1*ms, w.wait)
	c := dial(t, addr)
	payload := pattern(500, 3)
	go writeAll(c, payload, 1)
	if got := readN(t, c, len(payload)); !bytes.Equal(got, payload) {
		t.Fatal("1 バイトずつ書いたものの順番が変わった")
	}
}

// 渡す前に wait が呼ばれる：wait が止まっている間は、相手に 1 バイトも届かない（行き）。
func TestDelayProxy_ClientToTarget_NotDeliveredBeforeWaitReturns(t *testing.T) {
	s := newSink(t)
	entered := make(chan struct{}, 100)
	gate := make(chan struct{})
	wait := func(ctx context.Context, d time.Duration) bool {
		entered <- struct{}{}
		select {
		case <-gate:
		case <-ctx.Done():
			return false
		case <-testwait.After():
			return false
		}
		return true
	}
	_, addr := newProxy(t, s.addr, 2*ms, wait)
	c := dial(t, addr)
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-testwait.After():
		t.Fatal("wait が呼ばれない")
	}
	// wait が止まっているこの時点では、相手には何も届いていない。
	if got := s.bytes(); len(got) != 0 {
		t.Fatalf("wait が終わる前に届いた: %q", got)
	}
	close(gate)
	if got := s.waitBytes(t, 5); string(got) != "hello" {
		t.Fatalf("届いた中身 %q", got)
	}
}

// 帰りも同じ：wait が止まっている間は、呼び出し元に 1 バイトも届かない。
func TestDelayProxy_TargetToClient_NotDeliveredBeforeWaitReturns(t *testing.T) {
	target := serve(t, func(c net.Conn) { c.Write([]byte("pong")); io.Copy(io.Discard, c) })
	entered := make(chan struct{}, 100)
	gate := make(chan struct{})
	wait := func(ctx context.Context, d time.Duration) bool {
		entered <- struct{}{}
		select {
		case <-gate:
		case <-ctx.Done():
			return false
		case <-testwait.After():
			return false
		}
		return true
	}
	_, addr := newProxy(t, target, 2*ms, wait)
	c := dial(t, addr)
	var received atomic.Int64
	done := make(chan []byte, 1)
	go func() {
		b := make([]byte, 4)
		n, _ := io.ReadFull(c, b)
		received.Store(int64(n))
		done <- b[:n]
	}()
	select {
	case <-entered:
	case <-testwait.After():
		t.Fatal("wait が呼ばれない")
	}
	if received.Load() != 0 {
		t.Fatalf("wait が終わる前に届いた: %d バイト", received.Load())
	}
	close(gate)
	select {
	case b := <-done:
		if string(b) != "pong" {
			t.Fatalf("届いた中身 %q", b)
		}
	case <-testwait.After():
		t.Fatal("届かない")
	}
}

// wait が false：その線を閉じる。中身は相手に渡らない。
func TestDelayProxy_WaitFalse_ClosesLineAndDoesNotDeliver(t *testing.T) {
	s := newSink(t)
	var calls atomic.Int64
	wait := func(context.Context, time.Duration) bool { calls.Add(1); return false }
	p, addr := newProxy(t, s.addr, 2*ms, wait)
	c := dial(t, addr)
	if _, err := c.Write([]byte("x")); err != nil {
		t.Fatal(err)
	}
	got, _ := readUntilClosed(t, c) // 閉じられる（エラーの種類は問わない）
	if len(got) != 0 {
		t.Fatalf("閉じられる線から中身が返ってきた: %q", got)
	}
	if calls.Load() < 1 {
		t.Fatal("wait が呼ばれていない")
	}
	p.Close() // 全部止めて、相手側の手も終わらせてから、届いていないことを見る
	if b := s.bytes(); len(b) != 0 {
		t.Fatalf("wait が false なのに相手に届いた: %q", b)
	}
}

// wait が途中から false：それまでの分は渡り、その後は閉じる。ほかの線は生きている。
func TestDelayProxy_WaitFalse_OnlyThatLineCloses(t *testing.T) {
	var n atomic.Int64
	// 1 つ目の線の最初の呼び出しだけ false にする（呼び出しの通し番号で決める）。
	wait := func(context.Context, time.Duration) bool { return n.Add(1) != 1 }
	_, addr := newProxy(t, echoServer(t), 2*ms, wait)
	c1 := dial(t, addr)
	c1.Write([]byte("a"))
	if got, _ := readUntilClosed(t, c1); len(got) != 0 {
		t.Fatalf("1 つ目の線: %q", got)
	}
	c2 := dial(t, addr)
	c2.Write([]byte("bcd"))
	if got := readN(t, c2, 3); string(got) != "bcd" {
		t.Fatalf("2 つ目の線は生きているはず: %q", got)
	}
}

// 相手につながらない：受けた線を閉じる（待ち受けは続く）。
func TestDelayProxy_TargetUnreachable_ClosesAcceptedLine(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	dead := ln.Addr().String()
	ln.Close() // 誰も待ち受けていない所
	w := &waitRec{}
	_, addr := newProxy(t, dead, 1*ms, w.wait)
	for i := 0; i < 3; i++ { // 何回つないでも、毎回閉じられ、待ち受けは続く
		c := dial(t, addr)
		c.Write([]byte("x"))
		if got, _ := readUntilClosed(t, c); len(got) != 0 {
			t.Fatalf("つながらない相手から中身が返った: %q", got)
		}
	}
}

// 相手が閉じたら、呼び出し元にも閉じが伝わる。閉じる前に書かれた分は全部届く。
func TestDelayProxy_TargetClose_PropagatesAfterDeliveringData(t *testing.T) {
	target := serve(t, func(c net.Conn) { c.Write(pattern(50000, 9)) })
	w := &waitRec{}
	_, addr := newProxy(t, target, 1*ms, w.wait)
	c := dial(t, addr)
	got, _ := readUntilClosed(t, c)
	if !bytes.Equal(got, pattern(50000, 9)) {
		t.Fatalf("閉じる前の中身が欠けた・変わった: %d バイト", len(got))
	}
}

// 呼び出し元が閉じたら、相手にも閉じが伝わる（相手の手が終わる）。
func TestDelayProxy_ClientClose_PropagatesToTarget(t *testing.T) {
	s := newSink(t)
	_, addr := newProxy(t, s.addr, 0, (&waitRec{}).wait)
	c := dial(t, addr)
	c.Write([]byte("bye"))
	s.waitBytes(t, 3)
	c.Close()
	for s.ends.Load() == 0 {
		select {
		case <-s.got:
		case <-testwait.After():
			t.Fatal("相手に閉じが伝わらない")
		}
	}
}

// 同時に多数の線：中身が混ざらない。
func TestDelayProxy_ManyConcurrentLines_NoMixing(t *testing.T) {
	w := &waitRec{}
	_, addr := newProxy(t, echoServer(t), 1*ms, w.wait)
	const lines = 24
	var wg sync.WaitGroup
	errs := make(chan error, lines)
	for i := 0; i < lines; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			c, err := net.Dial("tcp", addr)
			if err != nil {
				errs <- err
				return
			}
			defer c.Close()
			payload := pattern(20000+i, byte(i))
			go writeAll(c, payload, 733)
			got := make([]byte, len(payload))
			if _, err := io.ReadFull(c, got); err != nil {
				errs <- fmt.Errorf("線 %d: %w", i, err)
				return
			}
			if !bytes.Equal(got, payload) {
				errs <- fmt.Errorf("線 %d の中身が混ざった", i)
			}
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatal("終わらない")
	}
	close(errs)
	for err := range errs {
		t.Error(err)
	}
}

// Close：つながっている線が全部閉じ、待ち受けもやめる（新しくつなげない）。
func TestDelayProxy_Close_ClosesLinesAndStopsListening(t *testing.T) {
	p, addr := newProxy(t, echoServer(t), 0, (&waitRec{}).wait)
	c1, c2 := dial(t, addr), dial(t, addr)
	for _, c := range []net.Conn{c1, c2} { // 線ができあがってから閉じる
		c.Write([]byte("k"))
		readN(t, c, 1)
	}
	p.Close()
	for _, c := range []net.Conn{c1, c2} {
		if _, err := readUntilClosed(t, c); err != nil && err != io.EOF {
			// 切断の合図が EOF 以外（reset など）でもよい。閉じられたことが分かればよい。
			_ = err
		}
	}
	if c, err := net.Dial("tcp", addr); err == nil {
		// つながっても、すぐ閉じられるなら待ち受けは終わっている（OS によって accept 前の接続が残ることがある）。
		got, _ := readUntilClosed(t, c)
		c.Close()
		if len(got) != 0 {
			t.Fatalf("Close のあとなのに中継された: %q", got)
		}
	}
}

// Close は 2 回呼んでも panic しない。
func TestDelayProxy_Close_Twice_NoPanic(t *testing.T) {
	p, _ := newProxy(t, echoServer(t), 0, (&waitRec{}).wait)
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("2 回目の Close で panic: %v", r)
		}
	}()
	p.Close()
	p.Close()
}

// wait が止まっている最中の線があっても、Close は返り、その線も閉じる（止まったまま居座らない）。
func TestDelayProxy_Close_WhileWaitBlocked(t *testing.T) {
	entered := make(chan struct{}, 10)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	wait := func(ctx context.Context, d time.Duration) bool {
		entered <- struct{}{}
		select {
		case <-release:
			return true
		case <-ctx.Done():
			return false
		case <-testwait.After():
			return false
		}
	}
	p, addr := newProxy(t, echoServer(t), 2*ms, wait)
	c := dial(t, addr)
	c.Write([]byte("z"))
	select {
	case <-entered:
	case <-testwait.After():
		t.Fatal("wait が呼ばれない")
	}
	closed := make(chan struct{})
	go func() { p.Close(); close(closed) }()
	select {
	case <-closed:
	case <-testwait.After():
		t.Fatal("wait が止まっている間、Close が返らない")
	}
	if got, _ := readUntilClosed(t, c); len(got) != 0 {
		t.Fatalf("Close された線から中身が返った: %q", got)
	}
}
