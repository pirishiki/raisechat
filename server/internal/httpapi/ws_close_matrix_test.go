package httpapi

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 線を閉じるときの表（docs/matrix-ws-close.md）を、1 マス 1 本で動かす。テストの名前の終わりが、表の行/列。
//
// WebSocket の部品（相手の側）は使わない。決まりを守らない送り方と、「受け取らない」を、ねらった所で作るため。
// 線は、メモリーの中の 2 本の管（送る向き・受け取る向き）で作る。書く側は、相手が読むまで止まるので、
// 「書いている途中」を、時間に頼らずに作れる。
// 「終わらない」ことは、受け口（ServeHTTP）が戻ったかどうかで見る。待つのは見切り（testwait）までで、長さは合否に使わない。

// wcServerConn は、サーバーに渡す線。
type wcServerConn struct {
	r, w net.Conn
	mu   sync.Mutex
	// writing は、いま書きこみの途中か（相手が読むまで続く）。now は、その中身。
	writing bool
	now     string
	// eof は、相手が送るのをやめたのを、サーバーが読んだか。
	eof bool
}

func (c *wcServerConn) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if err == io.EOF {
		c.mu.Lock()
		c.eof = true
		c.mu.Unlock()
	}
	return n, err
}
func (c *wcServerConn) sawEOF() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.eof }
func (c *wcServerConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	c.now = string(p)
	c.mu.Unlock()
	c.setWriting(true)
	defer c.setWriting(false)
	return c.w.Write(p)
}

// stuckOn は、part を中身に持つものを書いている途中か。
func (c *wcServerConn) stuckOn(part string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.writing && strings.Contains(c.now, part)
}
func (c *wcServerConn) setWriting(v bool)    { c.mu.Lock(); c.writing = v; c.mu.Unlock() }
func (c *wcServerConn) isWriting() bool      { c.mu.Lock(); defer c.mu.Unlock(); return c.writing }
func (c *wcServerConn) Close() error         { _ = c.r.Close(); return c.w.Close() }
func (c *wcServerConn) LocalAddr() net.Addr  { return c.r.LocalAddr() }
func (c *wcServerConn) RemoteAddr() net.Addr { return c.r.RemoteAddr() }
func (c *wcServerConn) SetDeadline(t time.Time) error {
	_ = c.r.SetReadDeadline(t)
	return c.w.SetWriteDeadline(t)
}
func (c *wcServerConn) SetReadDeadline(t time.Time) error  { return c.r.SetReadDeadline(t) }
func (c *wcServerConn) SetWriteDeadline(t time.Time) error { return c.w.SetWriteDeadline(t) }

// wcWriter は、上の線を乗っ取らせる返事の口。
type wcWriter struct {
	http.ResponseWriter
	conn net.Conn
}

func (w *wcWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

type wcFrame struct {
	op   byte
	body []byte
}

// wcLine は、相手の側から見た線 1 本。
type wcLine struct {
	server *wcServerConn
	out    net.Conn // 相手 → サーバー
	in     net.Conn // サーバー → 相手
	done   chan struct{}
	probe  *cxProbe
	held   chan struct{} // 札の確かめが止まったら閉じる
	letGo  chan struct{} // 閉じると、札の確かめが進む

	sendMu     sync.Mutex
	mu         sync.Mutex
	cond       *sync.Cond
	frames     []wcFrame
	shut       bool // 受け取らない
	ended      bool // サーバーが線を閉じた
	pong       bool // 「聞こえる？」に返事をする
	answer     bool // 「閉じます」に返事をする
	shutOnHi   bool // hello を受け取ったら、受け取るのをやめる
	shutOnWS   bool // WebSocket の Ping を受け取ったら、受け取るのをやめる
	shutOnPing bool // 知らせの ping を受け取ったら、受け取るのをやめる（次の WebSocket の Ping を、書いている途中で止める）
}

const wcSessionSQL = "SELECT EXISTS (SELECT 1 FROM sessions"

type wcOpts struct {
	query  string
	cookie *http.Cookie
	shut   bool
	// holdCheck は、何回目の札の確かめを止めるか（0 なら止めない）。
	holdCheck int
	// failCheck は、止めた札の確かめを、進めたときに失敗させるか。
	failCheck bool
	noPong    bool
	noAnswer  bool
}

func (e rtEnv) wcOpen(t *testing.T, o wcOpts) *wcLine {
	t.Helper()
	inR, inW := net.Pipe()
	outR, outW := net.Pipe()
	l := &wcLine{server: &wcServerConn{r: inR, w: outW}, out: inW, in: outR, done: make(chan struct{}),
		held: make(chan struct{}), letGo: make(chan struct{}), shut: o.shut, pong: !o.noPong, answer: !o.noAnswer}
	l.cond = sync.NewCond(&l.mu)
	checks := 0
	l.probe = &cxProbe{onStart: func(_ int, sql string, ctx context.Context, conn *pgx.Conn) {
		if !strings.HasPrefix(sql, wcSessionSQL) {
			return
		}
		checks++ // 札を確かめるのは、線の流れ 1 つだけ
		if checks != o.holdCheck {
			return
		}
		close(l.held)
		select {
		case <-l.letGo:
		case <-ctx.Done():
		case <-testwait.After():
		}
		if o.failCheck {
			_ = conn.Close(context.Background()) // DB とのつなぎが切れた形
		}
	}}
	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), cxProbeKey{}, l.probe))
	req := httptest.NewRequest(http.MethodGet, "/ws"+o.query, nil).WithContext(ctx)
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	if o.cookie != nil {
		req.Header.Set("Cookie", cookieHeader(o.cookie))
	}
	go func() {
		defer close(l.done)
		defer cancel() // 本物のサーバーも、受け口が戻ると、呼び出しの札を終わらせる
		e.h.ServeHTTP(&wcWriter{httptest.NewRecorder(), l.server}, req)
	}()
	go l.receive()
	t.Cleanup(func() { _ = l.out.Close(); _ = l.in.Close() })
	return l
}

// receive は、届いたフレームをためる。受け取らない間は、管を読まない。
func (l *wcLine) receive() {
	var buf []byte
	part := make([]byte, 4096)
	for {
		l.mu.Lock()
		for l.shut {
			l.cond.Wait()
		}
		_ = l.in.SetReadDeadline(time.Time{})
		l.mu.Unlock()
		n, err := l.in.Read(part)
		buf = append(buf, part[:n]...)
		for len(buf) >= 2 {
			size, at := int(buf[1]), 2
			if size == 126 {
				if len(buf) < 4 {
					break
				}
				size, at = int(binary.BigEndian.Uint16(buf[2:])), 4
			}
			if len(buf) < at+size {
				break
			}
			l.got(wcFrame{buf[0] & 0xf, slices.Clone(buf[at : at+size])})
			buf = buf[at+size:]
		}
		if err != nil && !os.IsTimeout(err) {
			l.mu.Lock()
			l.ended = true
			l.cond.Broadcast()
			l.mu.Unlock()
			return
		}
	}
}

func (l *wcLine) got(f wcFrame) {
	l.mu.Lock()
	l.frames = append(l.frames, f)
	pong, answer := l.pong, l.answer
	if l.shutOnHi && f.op == 1 && strings.Contains(string(f.body), `"hello"`) {
		l.shut, l.shutOnHi = true, false
	}
	if l.shutOnWS && f.op == 9 {
		l.shut, l.shutOnWS = true, false
	}
	if l.shutOnPing && f.op == 1 && strings.Contains(string(f.body), `"ping"`) {
		l.shut = true
	}
	l.cond.Broadcast()
	l.mu.Unlock()
	if f.op == 9 && pong {
		go func() {
			// 送る順番を取ってから、もう一度見る。stopPong のあとに送ると、途中のフレームの続きとして読まれ、別の場面になる。
			l.sendMu.Lock()
			defer l.sendMu.Unlock()
			l.mu.Lock()
			still := l.pong
			l.mu.Unlock()
			if still {
				_, _ = l.out.Write(wcMsg(0x8a, f.body))
			}
		}()
	}
	if f.op == 8 && answer {
		go l.send(wcMsg(0x88, f.body))
	}
}

// setShut は、受け取るのをやめる・始める。
func (l *wcLine) setShut(v bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.shut = v
	if v {
		_ = l.in.SetReadDeadline(time.Unix(1, 0)) // 読みかけていたら、起こしてやめさせる
	}
	l.cond.Broadcast()
}

// stopPong は、このあとの「聞こえる？」に返事をしない。送りかけの返事があれば、送り終わるのを待つ。
func (l *wcLine) stopPong() {
	l.sendMu.Lock()
	defer l.sendMu.Unlock()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.pong = false
}

// allowPong は、これまでの「聞こえる？」に返事をし、このあとも返事をする。
func (l *wcLine) allowPong() {
	l.mu.Lock()
	l.pong = true
	frames := slices.Clone(l.frames)
	l.mu.Unlock()
	for _, f := range frames {
		if f.op == 9 {
			l.send(wcMsg(0x8a, f.body))
		}
	}
}

// send は、サーバーが読み終えるまで待つ。線がもう閉じていれば、何もしない。
func (l *wcLine) send(b []byte) bool {
	l.sendMu.Lock()
	defer l.sendMu.Unlock()
	_, err := l.out.Write(b)
	return err == nil
}

// wcMsg は、マスク（鍵は 0）を付けたフレーム。first は、終わりの印と種類。
func wcMsg(first byte, body []byte) []byte {
	b := []byte{first}
	switch {
	case len(body) < 126:
		b = append(b, 0x80|byte(len(body)))
	case len(body) < 1<<16:
		b = binary.BigEndian.AppendUint16(append(b, 0x80|126), uint16(len(body)))
	default:
		b = binary.BigEndian.AppendUint64(append(b, 0x80|127), uint64(len(body)))
	}
	return append(append(b, 0, 0, 0, 0), body...)
}

// wcHuge は、とても長い中身が続くと名乗るフレームの先頭と、中身の始めの n バイト。
func wcHuge(n int) []byte {
	b := binary.BigEndian.AppendUint64([]byte{0x81, 0x80 | 127}, 1<<40)
	return append(b, make([]byte, 4+n)...)
}

// waitFor は、条件に合うまで待つ。見切りまでに合わなければ落とす。
func (l *wcLine) waitFor(t *testing.T, label string, ok func() bool) {
	t.Helper()
	until := rtGiveUp()
	for {
		l.mu.Lock()
		hit, ended := ok(), l.ended
		l.mu.Unlock()
		if hit {
			return
		}
		if ended || time.Now().After(until) {
			t.Fatalf("%s を待っていましたが、来ません（線が閉じた＝%v）：%v", label, ended, l.names())
		}
		time.Sleep(time.Millisecond)
	}
}

func (l *wcLine) hasText(part string) bool {
	return slices.ContainsFunc(l.frames, func(f wcFrame) bool { return f.op == 1 && strings.Contains(string(f.body), part) })
}

func (l *wcLine) hasOp(op byte) bool {
	return slices.ContainsFunc(l.frames, func(f wcFrame) bool { return f.op == op })
}

func (l *wcLine) names() (out []string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, f := range l.frames {
		if f.op == 8 && len(f.body) >= 2 {
			out = append(out, fmt.Sprint(binary.BigEndian.Uint16(f.body)))
		} else {
			out = append(out, string(f.body))
		}
	}
	return out
}

// codes は、届いた閉じる番号。
func (l *wcLine) codes() (out []int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, f := range l.frames {
		if f.op == 8 && len(f.body) >= 2 {
			out = append(out, int(binary.BigEndian.Uint16(f.body)))
		}
	}
	return out
}

// waitDone は、受け口が戻るのを待つ（V1）。
func (l *wcLine) waitDone(t *testing.T) {
	t.Helper()
	select {
	case <-l.done:
	case <-testwait.After():
		t.Fatalf("線を扱う流れが終わりません。届いたもの：%v", l.names())
	}
	l.waitFor(t, "線の終わり", func() bool { return l.ended || l.shut })
}

// wantEnd は、線が終わり、番号が want のどれか 1 つだけ届いたことを確かめる。0 は、番号なし。
func (l *wcLine) wantEnd(t *testing.T, hub *realtime.Hub, want ...int) {
	t.Helper()
	l.waitDone(t)
	got := l.codes()
	if len(got) == 0 {
		got = []int{0}
	}
	if len(got) != 1 || !slices.Contains(want, got[0]) {
		t.Errorf("閉じる番号 = %v、ほしいのは %v のどれか 1 つ。届いたもの：%v", got, want, l.names())
	}
	if n := hub.Count(); n != 0 {
		t.Errorf("集まりに線が %d 本残っています", n)
	}
}

// wantOpen は、線が開いたままで、知らせが届くことを確かめる。
func (l *wcLine) wantOpen(t *testing.T, hub *realtime.Hub) {
	t.Helper()
	m := fmt.Sprintf(`"conversation_id":%d`, rtBroadcastMarker(hub))
	l.waitFor(t, "開いたままの線への目印", func() bool { return l.hasText(m) })
}

// wcSetup は、状態（S1〜S7）に入れた線を作る。進めるときは、返した関数を呼ぶ。
func wcSetup(t *testing.T, e rtEnv, state, event string) (*wcLine, func()) {
	t.Helper()
	shutFirst := event == "E13" // 番号を書く前から受け取らない
	none := func() {}
	open := func(o wcOpts) *wcLine { o.cookie = e.c; return e.wcOpen(t, o) }
	idle := func(o wcOpts) *wcLine {
		l := open(o)
		l.waitFor(t, "hello", func() bool { return l.hasText(`"hello"`) })
		l.wantOpen(t, e.hub) // 目印が届いた＝用意が終わって、知らせを待つ所にいる
		return l
	}
	switch state {
	case "S1":
		l := open(wcOpts{query: fmt.Sprintf("?user=%d", e.uid+1), noAnswer: true, shut: shutFirst})
		if shutFirst {
			l.waitFor(t, "番号の書き始め", l.server.isWriting)
		} else {
			l.waitFor(t, "4409", func() bool { return l.hasOp(8) })
		}
		return l, none
	case "S2":
		l := open(wcOpts{holdCheck: 1, failCheck: event == "E15"})
		<-l.held
		return l, func() { close(l.letGo) }
	case "S3":
		return idle(wcOpts{}), none
	case "S4":
		l := idle(wcOpts{})
		l.setShut(true)
		e.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
		l.waitFor(t, "書いている途中", l.server.isWriting)
		return l, func() { l.setShut(false) }
	case "S5":
		l := open(wcOpts{noPong: true})
		l.waitFor(t, "「聞こえる？」", func() bool { return l.hasOp(9) })
		return l, l.allowPong
	case "S6":
		l := open(wcOpts{holdCheck: 2, failCheck: event == "E15"})
		<-l.held
		return l, func() { close(l.letGo) }
	case "S7":
		l := idle(wcOpts{noAnswer: true})
		l.setShut(shutFirst)
		e.hub.Shutdown()
		if shutFirst {
			l.waitFor(t, "番号の書き始め", l.server.isWriting)
		} else {
			l.waitFor(t, "1001", func() bool { return l.hasOp(8) })
		}
		return l, none
	}
	t.Fatalf("知らない状態 %s", state)
	return nil, nil
}

// wcFire は、出来事を起こす。サーバーに届いてから戻る。
func wcFire(t *testing.T, e rtEnv, l *wcLine, event string) {
	t.Helper()
	logout := func() {
		if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, e.c, nil); rec.Code != http.StatusNoContent {
			t.Errorf("ログアウト = %d", rec.Code)
		}
	}
	switch event {
	case "E1":
		l.send(wcMsg(0x81, []byte(`{}`)))
	case "E2":
		l.send(wcHuge(0))
	case "E3":
		l.send(wcHuge(70000))
	case "E4":
		l.send(wcHuge(0))
		go func() {
			for l.send(make([]byte, 64)) {
			}
		}()
	case "E5":
		l.send(wcMsg(0x81, []byte(`{}`)))
		_ = l.out.Close()
	case "E6":
		l.send(wcMsg(0x88, []byte{1000 >> 8, 1000 & 0xff}))
	case "E7":
		_ = l.out.Close()
	case "E8":
		l.send(wcMsg(0x83, nil)) // 3 番は、まだ決まっていない種類
	case "E9":
		l.stopPong() // 返事を送ると、この 1 バイトの続きとして読まれる
		l.send([]byte{0x81})
	case "E10":
		logout()
	case "E11":
		e.hub.Shutdown()
	case "E12":
		for range realtime.BufferSize + 1 {
			e.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
		}
	case "E13":
		l.setShut(true)
		e.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
	case "E14":
		if _, err := e.pool.Exec(context.Background(), `UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1`, e.uid); err != nil {
			t.Error(err)
		}
	case "E15": // 失敗は、wcSetup が札の確かめに仕掛けてある
	case "E17":
		e.hub.Publish([]int64{e.uid}, realtime.Event{Type: realtime.TypeResync})
	case "E18":
		l.stopPong()
	case "E19":
		l.stopPong()
		l.send(wcMsg(0x89, []byte("abcde"))[:8])
	case "E20":
		_ = l.out.Close()
		_ = l.in.Close()
	case "E21":
		go l.send(wcMsg(0x89, []byte("p")))
	case "E16":
		l.send(wcMsg(0x81, []byte(`{}`)))
		logout()
	default:
		t.Errorf("知らない出来事 %s", event)
	}
}

const wcOpen = -1

// TestWSCloseMatrix は、状態 × 出来事の全マス。値は、届いてよい番号（0 は番号なし、wcOpen は開いたまま）。
// 起きないマスは nil（理由は docs/matrix-ws-close.md）。
func TestWSCloseMatrix(t *testing.T) {
	states := []string{"S1", "S2", "S3", "S4", "S5", "S6", "S7"}
	for _, row := range []struct {
		event string
		want  [7][]int
	}{
		{"E1", [7][]int{{4409}, {1008}, {1008}, {1008}, {1008}, {1008}, {1001}}},
		{"E2", [7][]int{{4409}, {1008}, {1008}, {1008}, {1008}, {1008}, {1001}}},
		{"E3", [7][]int{{4409}, {1008}, {1008}, {1008}, {1008}, {1008}, {1001}}},
		{"E4", [7][]int{{4409}, {1008}, {1008}, {1008}, {1008}, {1008}, {1001}}},
		{"E5", [7][]int{{4409}, {1008}, {1008}, {1008}, {1008}, {1008}, {1001}}},
		{"E6", [7][]int{{4409}, {1000}, {1000}, {1000}, {1000}, {1000}, {1001}}},
		{"E7", [7][]int{{4409}, {0}, {0}, {0}, {0}, {0}, {1001}}},
		{"E8", [7][]int{{4409}, {1002}, {1002}, {1002}, {1002}, {1002}, {1001}}},
		{"E9", [7][]int{{4409}, {0}, {0}, {0}, {0}, {0}, {1001}}},
		{"E10", [7][]int{{4409}, {4401}, {4401}, {4401}, {4401}, {4401}, {1001}}},
		{"E11", [7][]int{{4409}, {1001}, {1001}, {1001}, {1001}, {1001}, {1001}}},
		{"E12", [7][]int{{4409}, {1013}, nil, {1013}, nil, {1013}, {1001}}},
		{"E13", [7][]int{{0}, {0}, {0}, {0}, {0}, {0}, {0}}},
		{"E14", [7][]int{{4409}, {4401}, {4401}, {4401}, {4401}, {4401}, {1001}}},
		{"E15", [7][]int{nil, {1011}, nil, nil, nil, {wcOpen}, nil}},
		{"E17", [7][]int{{4409}, {wcOpen}, {wcOpen}, {wcOpen}, {wcOpen}, {wcOpen}, {1001}}},
		{"E18", [7][]int{{4409}, {0}, {0}, {0}, {0}, {0}, {1001}}},
		{"E19", [7][]int{{4409}, {0}, {0}, {0}, {0}, {0}, {1001}}},
		{"E20", [7][]int{{4409}, {0}, {0}, {0}, {0}, {0}, {1001}}},
		{"E21", [7][]int{{4409}, {wcOpen}, {wcOpen}, {wcOpen}, {wcOpen}, {wcOpen}, {1001}}},
		{"E16", [7][]int{{4409}, {4401}, {1008, 4401}, {1008, 4401}, {1008, 4401}, {4401}, {1001}}},
	} {
		for i, want := range row.want {
			if want == nil {
				continue
			}
			state, event := states[i], row.event
			t.Run(event+"/"+state, func(t *testing.T) {
				t.Parallel()
				var opts Options
				// 「聞こえる？」と札の確かめは、そのマスに要るときだけ早く起こす。
				if state == "S5" || event == "E9" || event == "E13" || event == "E18" {
					opts.PingInterval = 20 * time.Millisecond
				}
				if state == "S6" || event == "E14" && state != "S2" {
					opts.SessionCheckInterval = 20 * time.Millisecond
				}
				e := newRTEnvWith(t, testServerConfig{opts: opts, tracer: cxTracer{}})
				l, release := wcSetup(t, e, state, event)
				wcFire(t, e, l, event)
				// 受け取らない相手（E13）は、書いている途中（S4）から受け取り始めない。
				// 読み切れない相手（E2〜E4・E9）は、「聞こえる？」に返事ができない。送るのをやめた相手（E5・E7）も同じ。
				if (event == "E9" || event == "E18" || event == "E19") && state == "S5" {
					// 返事をしないまま（返事を送ると、途中のフレームの続きとして読まれる）
				} else if event != "E13" || state != "S4" && state != "S5" {
					go release()
				}
				if want[0] == wcOpen {
					l.wantOpen(t, e.hub)
					return
				}
				l.wantEnd(t, e.hub, want...)
				// 用意をしている間に閉じる理由ができたら、hello も書かない（書く直前に見る。R6・V5）。
				// 画面から届く E1 などは、サーバーが印を付ける瞬間を外から見られないので、ここでは見ない。
				if state == "S2" && (event == "E11" || event == "E12") && l.hasText(`"hello"`) {
					t.Errorf("閉じる理由ができたあとに、hello を書きました：%v", l.names())
				}
			})
		}
	}
}

// wcPingStuck は、WebSocket の Ping を書いている途中で止まった線を作る。first は、その前に届けておく知らせ。
func wcPingStuck(t *testing.T, first ...realtime.Event) (rtEnv, *wcLine) {
	t.Helper()
	e := newRTEnvWith(t, testServerConfig{tracer: cxTracer{}, opts: Options{PingInterval: 20 * time.Millisecond}})
	l := e.wcOpen(t, wcOpts{cookie: e.c, holdCheck: 1})
	<-l.held // hello の前に仕掛ける
	l.mu.Lock()
	l.shutOnPing = true
	l.mu.Unlock()
	for _, ev := range first {
		e.hub.Broadcast(ev)
	}
	close(l.letGo)
	l.waitFor(t, "Ping を書いている途中", func() bool { return l.shut && l.server.stuckOn("\x89") && !l.server.stuckOn("{") })
	return e, l
}

// TestWSCloseOneAtATime は、「聞こえる？」を書いている途中に来た知らせを、同時に書こうとしないことを見る。
// 部品は、書く順番を待つ時間も期限に数え、待っている間は、閉じる理由ができてもやめない。
func TestWSCloseOneAtATime(t *testing.T) {
	// Ping が書けるのを待つ間に来た知らせは、そのあとログアウトしたら書かない（V5）。
	logout := func(t *testing.T, first ...realtime.Event) {
		t.Parallel()
		e, l := wcPingStuck(t, first...)
		e.hub.Broadcast(realtime.Event{Type: realtime.TypeNotify, Notify: &realtime.NotifyPayload{Text: "himitsu"}})
		time.Sleep(100 * time.Millisecond) // まちがった作りが、知らせを取り出して順番を待ち始めるまで
		wcFire(t, e, l, "E10")
		l.mu.Lock()
		l.shutOnPing = false
		l.mu.Unlock()
		l.setShut(false)
		l.wantEnd(t, e.hub, 4401)
		if l.hasText("himitsu") {
			t.Errorf("ログアウトしたあとに、知らせの中身を書きました：%v", l.names())
		}
	}
	t.Run("B28", func(t *testing.T) { logout(t) })
	// 前に書いた大きい知らせの続きが、たまたま Ping と同じ 1 バイトで始まっても、書き終えた合図とまちがえない。
	// 「É」の 2 バイト目が 0x89。部品は 4096 バイトずつ書くので、頭の 4 バイトを引いた 4092 バイト目に置く。
	t.Run("B32", func(t *testing.T) {
		big := realtime.Event{Type: realtime.TypeNotify, Notify: &realtime.NotifyPayload{Text: "@"}}
		head, err := json.Marshal(big)
		if err != nil {
			t.Fatal(err)
		}
		at := strings.Index(string(head), "@")
		big.Notify.Text = strings.Repeat("a", 4092-at-1) + "É" + strings.Repeat("a", 50)
		logout(t, big)
	})
	// 知らせの ping を書いている間にサーバーを止めたら、続けて WebSocket の Ping を書き始めない（R6）。
	// 書くと、閉じ始めるまでに、書くのを 2 つ待つことになる。
	t.Run("B31", func(t *testing.T) {
		t.Parallel()
		e := newRTEnvWith(t, testServerConfig{tracer: cxTracer{}, opts: Options{PingInterval: 20 * time.Millisecond}})
		l := e.wcOpen(t, wcOpts{cookie: e.c, holdCheck: 1})
		<-l.held // hello の前に仕掛ける
		l.mu.Lock()
		l.shutOnHi = true
		l.mu.Unlock()
		close(l.letGo)
		l.waitFor(t, "知らせの ping を書いている途中", func() bool { return l.server.stuckOn(`"ping"`) })
		e.hub.Shutdown()
		l.setShut(false)
		l.wantEnd(t, e.hub, 1001)
		if l.hasOp(9) {
			t.Errorf("閉じる理由があるのに、WebSocket の Ping を書きました：%v", l.names())
		}
	})
	// 受け取りが 2.2 秒ずつ 2 回止まっても、1 つ書くのは 4 秒に収まるので、切れない。
	// 順番を待つ時間も数える作りは、合わせて 4 秒をこえて切れる。
	t.Run("B29", func(t *testing.T) {
		t.Parallel()
		e, l := wcPingStuck(t)
		e.hub.Broadcast(realtime.Event{Type: realtime.TypeResync})
		time.Sleep(2200 * time.Millisecond)
		l.mu.Lock()
		l.shutOnPing, l.shutOnWS = false, true
		l.mu.Unlock()
		l.setShut(false)
		l.waitFor(t, "次の 1 つを書いている途中", func() bool { return l.hasOp(9) && l.shut && l.server.stuckOn("{") })
		time.Sleep(2200 * time.Millisecond)
		l.setShut(false)
		l.wantOpen(t, e.hub)
	})
}

// TestWSCloseSkipsCheck は、閉じる理由があるときに、札の確かめ（最大 3 秒 DB を待つ）を始めないことを見る（R6 の「選ぶ前に見る」）。
// 書いている途中に、確かめの時刻と、サーバーを止める合図の両方が来た形を作る。select は用意のできたものから運で選ぶので、
// 先に見ない作りでは、およそ半分の回で確かめが始まる。12 回とも始まらないことを見る。
func TestWSCloseSkipsCheck(t *testing.T) {
	for i := range 12 {
		t.Run(fmt.Sprintf("round%d", i), func(t *testing.T) {
			t.Parallel()
			e := newRTEnvWith(t, testServerConfig{tracer: cxTracer{}, opts: Options{SessionCheckInterval: 20 * time.Millisecond}})
			l, release := wcSetup(t, e, "S4", "")
			before := len(l.probe.seq())
			time.Sleep(40 * time.Millisecond) // 確かめの時刻が、書いている間に来る
			e.hub.Shutdown()
			release()
			l.wantEnd(t, e.hub, 1001)
			if after := len(l.probe.seq()); after != before {
				t.Errorf("閉じる理由があるのに、札の確かめを %d 回始めました", after-before)
			}
		})
	}
}

// TestWSCloseEdge は、表の「境目・量」。
func TestWSCloseEdge(t *testing.T) {
	run := func(id string, body func(t *testing.T)) {
		t.Run(id, func(t *testing.T) { t.Parallel(); body(t) })
	}
	env := func(t *testing.T, opts Options) rtEnv {
		return newRTEnvWith(t, testServerConfig{opts: opts, tracer: cxTracer{}})
	}
	// つないだ直後に断る残りの 3 つ：黙る相手でも終わる。
	early := func(t *testing.T, o wcOpts, want int) {
		e := env(t, Options{})
		o.noAnswer = true
		if o.query != "" {
			o.cookie = e.c
		}
		l := e.wcOpen(t, o)
		l.waitFor(t, "断る番号", func() bool { return l.hasOp(8) })
		l.send(wcHuge(100))
		l.wantEnd(t, e.hub, want)
	}
	run("B1", func(t *testing.T) { early(t, wcOpts{}, 4401) })
	run("B2", func(t *testing.T) { early(t, wcOpts{query: "?user=x"}, 1008) })
	run("B3", func(t *testing.T) {
		e := env(t, Options{})
		e.pool.Close() // ログインを確かめられない
		l := e.wcOpen(t, wcOpts{cookie: e.c, noAnswer: true})
		l.waitFor(t, "1011", func() bool { return l.hasOp(8) })
		l.send(wcHuge(100))
		l.wantEnd(t, e.hub, 1011)
	})
	// 届くものの大きさと形。
	sends := func(id string, want int, frames ...[]byte) {
		run(id, func(t *testing.T) {
			e := env(t, Options{})
			l, _ := wcSetup(t, e, "S3", "")
			go func() {
				for _, f := range frames {
					l.send(f)
				}
			}()
			l.wantEnd(t, e.hub, want)
		})
	}
	sends("B4", 1008, wcMsg(0x81, nil))
	sends("B5", 1008, wcMsg(0x82, make([]byte, 32768)))
	sends("B6", 1008, wcMsg(0x82, make([]byte, 32769)))
	sends("B7", 1008, wcMsg(0x01, []byte("a"))) // 続きがあると言ったまま黙る
	sends("B8", 1002, wcMsg(0x80, []byte("a"))) // 始まりがないのに、続きだけが届く
	sends("B9", 0, []byte{0x81, 0x01, 'a'})     // マスクがない（部品は番号を書かずに読みを失敗にする）
	run("B10", func(t *testing.T) {             // 決まった形のものを、いつまでも送り続ける
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.mu.Lock()
		l.answer = false
		l.mu.Unlock()
		go func() {
			for l.send(wcMsg(0x81, []byte("a"))) {
			}
		}()
		l.wantEnd(t, e.hub, 1008)
	})
	// 決まりどおりの確かめのやりとりでは、閉じない。
	run("B11", func(t *testing.T) {
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.send(wcMsg(0x89, []byte("p")))
		l.waitFor(t, "Pong", func() bool { return l.hasOp(10) })
		l.wantOpen(t, e.hub)
	})
	run("B12", func(t *testing.T) { // 頼んでいない返事（Pong）
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.send(wcMsg(0x8a, []byte("zzz")))
		l.wantOpen(t, e.hub)
	})
	run("B13", func(t *testing.T) { // 確かめ（Ping）の中身を途中まで送って黙る
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.send(wcMsg(0x89, []byte("abcde"))[:8])
		l.wantEnd(t, e.hub, 0)
	})
	// 1 本が黙っていても、同じ人のほかの線は、そのまま知らせを受け取る（V4）。
	run("B14", func(t *testing.T) {
		e := env(t, Options{})
		good, _ := wcSetup(t, e, "S3", "")
		bad, _ := wcSetup(t, e, "S3", "")
		bad.send(wcHuge(100))
		bad.waitFor(t, "1008", func() bool { return bad.hasOp(8) })
		good.wantOpen(t, e.hub)
		bad.waitDone(t)
		good.wantOpen(t, e.hub)
	})
	// 黙る相手がいても、サーバーを止めるときの待ち（hub.Wait）は終わる。
	run("B15", func(t *testing.T) {
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S7", "")
		l.send(wcHuge(100))
		// 数えているのは、この線 1 本だけ。
		if !e.hub.Wait(testwait.Context(t)) {
			t.Fatal("止めるときの待ちが終わりません")
		}
	})
	// 返事（Pong）をしない相手でも、止める合図・ログアウトに、すぐ気づいて番号を伝える（R7）。
	for id, ev := range map[string]struct {
		event string
		want  int
	}{"B17": {"E11", 1001}, "B18": {"E10", 4401}, "B19": {"E2", 1008}} {
		run(id, func(t *testing.T) {
			// 返事を待つ長さを、見切り（60 秒）の 2 倍にする。待ち切ってから書く作りは、下の waitFor の見切りで落ちる。
			// もっと長くしないのは、落ちたあとの片づけが、その返事の待ちが終わるまで進まないため。
			// 気づくまでの時間は測らない（正しい作りでも、PC が混むと長くなる。要件定義書の Q-686）。
			e := env(t, Options{PingInterval: 20 * time.Millisecond, PongTimeout: 2 * testwait.GiveUp})
			l, _ := wcSetup(t, e, "S5", "")
			l.mu.Lock()
			l.answer = false
			l.mu.Unlock()
			wcFire(t, e, l, ev.event)
			l.waitFor(t, "閉じる番号", func() bool { return l.hasOp(8) })
			l.wantEnd(t, e.hub, ev.want)
		})
	}
	// たまっていた知らせは、閉じる理由ができたあとは書かない（R6・V5）。
	for id, ev := range map[string]struct {
		event string
		want  int
	}{"B20": {"E10", 4401}, "B21": {"E1", 1008}, "B22": {"E11", 1001}} {
		event := ev.event
		run(id, func(t *testing.T) {
			e := env(t, Options{})
			l, release := wcSetup(t, e, "S4", "")
			for range 40 {
				e.hub.Broadcast(realtime.Event{Type: realtime.TypeNotify, Notify: &realtime.NotifyPayload{Text: "himitsu"}})
			}
			wcFire(t, e, l, event)
			if event == "E1" {
				wcFire(t, e, l, event) // 2 つ目が読まれた＝1 つ目の印は、もう付いている
			}
			release()
			l.wantEnd(t, e.hub, ev.want)
			if l.hasText("himitsu") {
				t.Errorf("閉じる理由ができたあとに、たまっていた知らせを書きました：%v", l.names())
			}
		})
	}
	// ログアウトのすぐあとに相手が送るのをやめても、受け取れるなら番号を伝える（R4）。
	run("B23", func(t *testing.T) {
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S2", "")
		wcFire(t, e, l, "E10")
		wcFire(t, e, l, "E7")
		l.wantEnd(t, e.hub, 4401)
	})
	// 書いている途中でも同じ（R9）。
	for id, ev := range map[string]struct {
		event string
		want  int
	}{"B24": {"E10", 4401}, "B25": {"E11", 1001}} {
		run(id, func(t *testing.T) {
			e := env(t, Options{})
			l, release := wcSetup(t, e, "S4", "")
			wcFire(t, e, l, ev.event)
			wcFire(t, e, l, "E7")
			l.waitFor(t, "サーバーが、送るのをやめたと知る", l.server.sawEOF)
			release()
			l.wantEnd(t, e.hub, ev.want)
		})
	}
	run("B26", func(t *testing.T) {
		e := env(t, Options{PingInterval: 20 * time.Millisecond})
		l := e.wcOpen(t, wcOpts{cookie: e.c, holdCheck: 1})
		<-l.held // hello の前に仕掛ける
		l.mu.Lock()
		l.shutOnPing = true
		l.mu.Unlock()
		close(l.letGo)
		l.waitFor(t, "Ping を書いている途中", func() bool { return l.shut && l.server.isWriting() })
		wcFire(t, e, l, "E10")
		wcFire(t, e, l, "E7")
		l.waitFor(t, "サーバーが、送るのをやめたと知る", l.server.sawEOF)
		l.mu.Lock()
		l.shutOnPing = false
		l.mu.Unlock()
		l.setShut(false)
		l.wantEnd(t, e.hub, 4401)
	})
	run("B27", func(t *testing.T) {
		e := env(t, Options{PingInterval: 20 * time.Millisecond})
		l, _ := wcSetup(t, e, "S5", "")
		count := func(op byte, part string) (n int) {
			for _, f := range l.frames {
				if f.op == op && strings.Contains(string(f.body), part) {
					n++
				}
			}
			return n
		}
		l.waitFor(t, "知らせの ping が 3 つ", func() bool { return count(1, `"ping"`) >= 3 })
		l.mu.Lock()
		defer l.mu.Unlock()
		if n := count(9, ""); n != 1 {
			t.Errorf("返事を待っている間に、WebSocket の Ping を %d 個重ねました", n)
		}
	})
	// 番号を付けない「閉じます」（ブラウザの ws.close() はこの形）には、番号を付けずに返す。
	run("B30", func(t *testing.T) {
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.send(wcMsg(0x88, nil))
		l.wantEnd(t, e.hub, 0)
		if !l.hasOp(8) {
			t.Errorf("「閉じます」に返事をしていません：%v", l.names())
		}
	})
	// 大きい中身の途中に、相手が「閉じます」をはさめない（中身の一部として読まれる）。それでも終わる。
	run("B16", func(t *testing.T) {
		e := env(t, Options{})
		l, _ := wcSetup(t, e, "S3", "")
		l.send(append(wcHuge(10), wcMsg(0x88, []byte{3, 232})...))
		l.wantEnd(t, e.hub, 1008)
	})
}

// TestWSCloseMix は、出来事を混ぜた順番で起こし、毎回、不変条件（V1〜V3）を確かめる（V4 は B14、V5 は B20〜B22・B28・B31・B32）。
func TestWSCloseMix(t *testing.T) {
	const seeds = 60
	for seed := range seeds {
		t.Run(fmt.Sprintf("seed%d", seed), func(t *testing.T) {
			t.Parallel()
			r := rand.New(rand.NewPCG(uint64(seed), 1))
			e := newRTEnvWith(t, testServerConfig{tracer: cxTracer{}, opts: Options{PingInterval: 20 * time.Millisecond, SessionCheckInterval: 30 * time.Millisecond}})
			states := []string{"S1", "S2", "S3", "S4", "S5", "S6", "S7"}
			events := []string{"E1", "E2", "E3", "E4", "E5", "E6", "E7", "E8", "E9", "E10", "E11", "E12", "E14", "E16", "E17", "E18", "E19", "E20", "E21"}
			state := states[r.IntN(len(states))]
			l, release := wcSetup(t, e, state, "")
			steps := []string{state}
			at := r.IntN(3)
			var fired sync.WaitGroup
			for i := range 3 {
				if i == at {
					steps = append(steps, "進める")
					go release()
				}
				ev := events[r.IntN(len(events))]
				steps = append(steps, ev)
				fired.Go(func() { wcFire(t, e, l, ev) }) // 待たずに重ねる
			}
			// 閉じる理由になる出来事が 1 つもない並びだけ、止める合図で終わらせる。ほかは、ひとりでに終わる（V3）。
			calm := []string{"S2", "S3", "S4", "S5", "S6", "進める", "E12", "E17", "E21"}
			if !slices.ContainsFunc(steps, func(s string) bool { return !slices.Contains(calm, s) }) {
				e.hub.Shutdown()
			}
			l.waitDone(t)
			fired.Wait()
			// 相手が受け取れて、自分から閉じず、約束も破らない並びなら、番号はちょうど 1 つ（V2）。
			quiet := []string{"E6", "E7", "E8", "E9", "E18", "E19", "E20"}
			if got := l.codes(); len(got) == 0 && !slices.ContainsFunc(steps, func(s string) bool { return slices.Contains(quiet, s) }) {
				t.Errorf("%v：番号が届きません：%v", steps, l.names())
			}
			if got := l.codes(); len(got) > 1 {
				t.Errorf("%v：番号が %d 個届きました：%v", steps, len(got), got)
			}
			if n := e.hub.Count(); n != 0 {
				t.Errorf("%v：集まりに線が %d 本残っています", steps, n)
			}
		})
	}
}

var _ io.Reader = (*wcServerConn)(nil)
