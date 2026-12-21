package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 F（線 `ScreenLine`。画面の connection.ts:110-150・:270-295）と、
// K3（知らせの受け方）・K10（崩れたかの決め方）・N8（つなぎ直しの待ちは 1000ms ×（0.5〜1））・N9（道具が自分で閉じた線は数えない）、
// `ValidEvent`（画面の parseServerEvent と同じ）。
// 1 マス 1 本。テストの名前は F-状態-出来事（状態：T0・T1・T2・T3・TC・TD。出来事：E8・msg（ふつうの知らせ）・E9b・E14・E14b・E15・E15b・E16・C）。
//
// 時間では待たない。線（Dial）・時計（Now）・待ち（AfterFunc）・乱数（Rand）は差しかえ、テストが「待ちが終わった」を手で起こす。
// 見切りは testwait.After だけ。HelloTimeout・SilenceTimeout は 0（既定の 20 秒・25 秒）のまま使い、差しかえた AfterFunc が受け取った
// 長さを見る（長さを製品の型へ渡さない）。
//
// 【読みとった前提（設計書に細かく書かれていない所）】
//   - 待ちの種類は、AfterFunc に渡された長さで見分ける：20 秒＝hello を待つ・25 秒＝無音を待つ・0.5〜1 秒＝つなぎ直しの待ち。
//   - `Counts()` の名前は知らせの種類（"hello"・"message" …）。hello も "hello" に数える。ping・hello 前の知らせ・無効な知らせは数えない。
//   - 偽の線の Close() は、本物の WS と同じに、閉じたあと読む流れの終わりとして `closed(err)` を別の流れで 1 回呼ぶ
//     （道具が自分で閉じても closed が呼ばれる。N9 はそれを数えないこと）。
//   - 「崩れた」理由の文字列は、空でないことだけを見る（設計書に文字の決まりがない）。
//   - T3 は「つないだ線が返ってきて、hello がまだ」の形。T3 の E16（つなげない）は、待ちが終わって Dial が失敗で返る形で確かめる。

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var (
	errSlServerClose = errors.New("サーバーに閉じられた（偽）")
	errSlSelfClose   = errors.New("自分で閉じた（偽）")
	errSlDial        = errors.New("つなげない（偽）")
)

// slLine は、偽の線（s2Line）。
type slLine struct {
	fx         *slFx
	closed     atomic.Bool
	closeCalls atomic.Int64
	on         func(WSEvent)
	closedCb   func(error)
}

func (l *slLine) Closed() bool { return l.closed.Load() }

func (l *slLine) Close() {
	l.closeCalls.Add(1)
	if l.closed.Swap(true) {
		return
	}
	// 本物の WS は、閉じると読む流れが終わり、closed(err) が呼ばれる（別の流れで）。
	l.fx.bg.Add(1)
	go func() {
		defer l.fx.bg.Done()
		l.closedCb(errSlSelfClose)
	}()
}

type slTimer struct {
	d       time.Duration
	f       func()
	stopped atomic.Bool
	fired   atomic.Bool
}

// slFx は、1 本の ScreenLine を、差しかえた部品で動かすための入れもの。
type slFx struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	sl     *ScreenLine
	nowNs  atomic.Int64
	rnd    atomic.Int64
	bg     sync.WaitGroup

	mu      sync.Mutex
	lines   []*slLine
	timers  []*slTimer
	dialErr error
	dials   int
	rndN    []int
	got     []WSEvent
}

func slNew(t *testing.T) *slFx {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	fx := &slFx{t: t, label: t.Name(), ctx: ctx, cancel: cancel}
	fx.sl = NewScreenLine(ctx, LineDeps{
		Dial:      fx.dial,
		Now:       func() time.Time { return at(fx.nowNs.Load()) },
		AfterFunc: fx.afterFunc,
		Rand:      fx.rand,
	}, func(ev WSEvent) {
		fx.mu.Lock()
		fx.got = append(fx.got, ev)
		fx.mu.Unlock()
	})
	t.Cleanup(cancel)
	return fx
}

func (fx *slFx) errf(format string, args ...any) {
	fx.t.Helper()
	fx.t.Errorf("["+fx.label+"] "+format, args...)
}

func (fx *slFx) fatalf(format string, args ...any) {
	fx.t.Helper()
	fx.t.Fatalf("["+fx.label+"] "+format, args...)
}

func (fx *slFx) dial(_ context.Context, on func(WSEvent), closed func(error)) (s2Line, error) {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	fx.dials++
	if fx.dialErr != nil {
		return nil, fx.dialErr
	}
	l := &slLine{fx: fx, on: on, closedCb: closed}
	fx.lines = append(fx.lines, l)
	return l, nil
}

func (fx *slFx) afterFunc(d time.Duration, f func()) func() bool {
	tm := &slTimer{d: d, f: f}
	fx.mu.Lock()
	fx.timers = append(fx.timers, tm)
	fx.mu.Unlock()
	return func() bool { tm.stopped.Store(true); return !tm.fired.Load() }
}

func (fx *slFx) rand(n int) int {
	fx.mu.Lock()
	fx.rndN = append(fx.rndN, n)
	fx.mu.Unlock()
	return min(int(fx.rnd.Load()), n-1)
}

// settle は、偽の線が別の流れで呼ぶ closed(err) が全部終わるのを待つ。
func (fx *slFx) settle() {
	fx.t.Helper()
	l70Within(fx.t, "closed の呼び出し", fx.bg.Wait)
}

func (fx *slFx) lastLine() *slLine {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	if len(fx.lines) == 0 {
		fx.t.Fatalf("[%s] 線がまだない", fx.label)
	}
	return fx.lines[len(fx.lines)-1]
}

// slKinds は、待ちの種類。
func (fx *slFx) timerKind(tm *slTimer) string {
	switch {
	case tm.d == 20*sec:
		return "hello"
	case tm.d == 25*sec:
		return "silence"
	case tm.d >= l70Ms(500) && tm.d <= l70Ms(1000):
		return "wait"
	}
	return "?"
}

// timer は、kind の待ちのうち、いちばん新しいもの（stopped を問わない）。なければ nil。
func (fx *slFx) timer(kind string) *slTimer {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	for i := len(fx.timers) - 1; i >= 0; i-- {
		if fx.timerKind(fx.timers[i]) == kind {
			return fx.timers[i]
		}
	}
	return nil
}

// armed は、kind の待ちで、止められても呼ばれてもいないものがあるか。
func (fx *slFx) armed(kind string) bool {
	fx.mu.Lock()
	defer fx.mu.Unlock()
	for _, tm := range fx.timers {
		if fx.timerKind(tm) == kind && !tm.stopped.Load() && !tm.fired.Load() {
			return true
		}
	}
	return false
}

// fire は、kind の待ちが終わったことにする（まだ生きている待ちの、いちばん新しいもの）。
func (fx *slFx) fire(kind string) {
	fx.t.Helper()
	fx.mu.Lock()
	var tm *slTimer
	for i := len(fx.timers) - 1; i >= 0; i-- {
		if fx.timerKind(fx.timers[i]) == kind && !fx.timers[i].stopped.Load() && !fx.timers[i].fired.Load() {
			tm = fx.timers[i]
			break
		}
	}
	fx.mu.Unlock()
	if tm == nil {
		fx.fatalf("終わらせる %s の待ちがない", kind)
	}
	tm.fired.Store(true)
	tm.f()
	fx.settle()
}

// fireStale は、kind の待ちのうち、いちばん新しいもの（止められた・もう呼ばれたものも）を、遅れて来た合図として呼ぶ。なければ何もしない。
func (fx *slFx) fireStale(kind string) {
	fx.t.Helper()
	if tm := fx.timer(kind); tm != nil {
		tm.f()
	}
	fx.settle()
}

func (fx *slFx) hello()             { fx.lastLine().on(WSEvent{Type: "hello"}) }
func (fx *slFx) deliver(ev WSEvent) { fx.lastLine().on(ev) }
func (fx *slFx) serverClose() {
	l := fx.lastLine()
	l.closed.Store(true)
	l.closedCb(errSlServerClose)
	fx.settle()
}

var slMsg = WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 2, Seq: 3}

// slSnap は、見える数。
type slSnap struct {
	hello, msg, ping      int
	resync, msgDeliv, all int
	dials, rts            int
	collapsed             bool
	reason                string
	waitArmed             bool
}

func (fx *slFx) snap() slSnap {
	fx.t.Helper()
	c := fx.sl.Counts()
	s := slSnap{hello: c["hello"], msg: c["message"], ping: c["ping"], rts: len(fx.sl.ReconnectTimes())}
	s.collapsed, s.reason = fx.sl.Collapsed()
	fx.mu.Lock()
	for _, ev := range fx.got {
		s.all++
		switch ev.Type {
		case "resync":
			s.resync++
		case "message":
			s.msgDeliv++
		}
	}
	s.dials = fx.dials
	fx.mu.Unlock()
	s.waitArmed = fx.armed("wait")
	return s
}

// reach は、線を状態 state にする。
func (fx *slFx) reach(state string) {
	fx.t.Helper()
	open := func() {
		if err := fx.sl.Open(); err != nil {
			fx.fatalf("Open がエラー: %v", err)
		}
		if fx.snap().dials != 1 || !fx.armed("hello") {
			fx.fatalf("T0：Dial 1 回・hello を待つ待ち（20 秒）が 1 つのはずが、Dial %d 回・hello の待ち %v", fx.snap().dials, fx.armed("hello"))
		}
	}
	toT1 := func() {
		open()
		fx.hello()
		s := fx.snap()
		if s.hello != 1 || s.resync != 1 || s.collapsed || !fx.armed("silence") {
			fx.fatalf("T1：hello 1・resync 1・崩れていない・無音を待つ待ち（25 秒）のはずが %+v・無音の待ち %v", s, fx.armed("silence"))
		}
	}
	toT2 := func() {
		toT1()
		fx.nowNs.Store(100_000_000_000)
		fx.sl.Reconnect()
		fx.settle()
		s := fx.snap()
		if s.collapsed || !s.waitArmed || !fx.lastLine().Closed() || s.dials != 1 {
			fx.fatalf("T2：崩れていない・つなぎ直しの待ちが 1 つ・線は閉じた・Dial はまだ 1 回のはずが %+v", s)
		}
	}
	switch state {
	case "T0":
		open()
	case "T1":
		toT1()
	case "T2":
		toT2()
	case "T3":
		toT2()
		fx.fire("wait")
		s := fx.snap()
		if s.collapsed || s.dials != 2 || s.waitArmed || s.hello != 1 {
			fx.fatalf("T3：崩れていない・Dial 2 回・待ちはない・hello はまだ 1 のはずが %+v", s)
		}
	case "TC":
		toT1()
		fx.serverClose()
		if c, _ := fx.sl.Collapsed(); !c {
			fx.fatalf("TC：サーバーに閉じられたのに崩れていない")
		}
	case "TD":
		toT1()
		fx.sl.Close()
		fx.settle()
	default:
		fx.fatalf("知らない状態 %s", state)
	}
}

// slExp は、1 マスの結果（出来事の前後の差）。
type slExp struct {
	collapsed                    bool // あとの崩れたか（絶対）
	hello, msg, resync, msgDeliv int
	dials, rts                   int
	waitArmed                    bool
}

// slExpect は、表 F のマスの結果。impossible が true のマスは、表で「起きない」とされたもの（理由は表のとおり）。
func slExpect(state, ev string) (e slExp, impossible bool) {
	e.collapsed = state == "TC"
	e.waitArmed = (ev == "E15" && (state == "T0" || state == "T1")) || (state == "T2" && ev != "E15b" && ev != "C")
	switch state + "-" + ev {
	case "T0-E8":
		e.hello, e.resync = 1, 1
	case "T3-E16": // 待ちが終わって Dial が失敗で返る：Dial は 1 回増え、崩れる
		e.collapsed = true
		e.dials = 1
	case "T0-E14", "T0-E14b", "T1-E14", "T1-E14b", "T3-E14", "T3-E14b", "T3-E15":
		e.collapsed = true
	case "T1-msg":
		e.msg, e.msgDeliv = 1, 1
	case "T2-E15b":
		e.dials = 1
	case "T3-E8":
		e.hello, e.resync, e.rts = 1, 1, 1
	case "T1-E8", "T2-E8", "T2-E14", "T2-E14b", "T2-E15", "T2-E16",
		"T0-E15b", "T0-E16", "T1-E15b", "T1-E16", "T3-E15b", "TC-E15b", "TC-E16":
		impossible = true
	}
	return e, impossible
}

var slStates = []string{"T0", "T1", "T2", "T3", "TC", "TD"}
var slEvents = []string{"E8", "msg", "E9b", "E14", "E14b", "E15", "E15b", "E16", "C"}

// TestScreenLine_Table は、表 F の 6 状態 × 9 出来事 = 54 マスを、1 マス 1 本で確かめる。
func TestScreenLine_Table(t *testing.T) {
	n := 0
	for _, state := range slStates {
		for _, ev := range slEvents {
			n++
			name := "F-" + state + "-" + ev
			t.Run(name, func(t *testing.T) {
				fx := slNew(t)
				fx.reach(state)
				fx.runCell(state, ev)
			})
		}
	}
	if n != 54 {
		t.Fatalf("表は 54 マスのはずが %d マス", n)
	}
}

func (fx *slFx) runCell(state, ev string) {
	fx.t.Helper()
	exp, impossible := slExpect(state, ev)
	if impossible {
		fx.runImpossible(state, ev)
		return
	}
	// TD の E15b・E16 は、待ちが残っている形（T2 から止めた）で確かめる。
	if state == "TD" && (ev == "E15b" || ev == "E16") {
		fx = slNew(fx.t)
		fx.reach("T2")
		fx.sl.Close()
		fx.settle()
	}
	// T3 の E16 は、待ちが終わって Dial が失敗で返る形。
	if state == "T3" && ev == "E16" {
		fx = slNew(fx.t)
		fx.reach("T2")
		fx.mu.Lock()
		fx.dialErr = errSlDial
		fx.mu.Unlock()
	}
	// T3 の E8 の速さ（閉じてから hello まで）は、Now を差しかえて 1234ms と決める。
	if state == "T3" && ev == "E8" {
		fx.nowNs.Store(101_234_000_000)
	}
	before := fx.snap()
	switch ev {
	case "E8":
		fx.hello()
	case "msg":
		fx.deliver(slMsg)
	case "E9b":
		fx.deliver(WSEvent{Type: "ping"})
	case "E14":
		fx.serverClose()
	case "E14b":
		switch state {
		case "T1":
			fx.fire("silence")
		case "T0", "T3":
			fx.fire("hello")
		default: // TC・TD：もう使わない線の、遅れて来た待ちの終わり
			fx.fireStale("hello")
			fx.fireStale("silence")
		}
	case "E15":
		fx.sl.Reconnect()
	case "E15b":
		if state == "T2" {
			fx.fire("wait")
		} else { // TD：遅れて来た待ちの終わり
			fx.fireStale("wait")
		}
	case "E16":
		if state == "T3" {
			fx.fire("wait")
		} else { // TD：Dial が失敗する状態でも、遅れて来た待ちの終わりで Dial しない
			fx.mu.Lock()
			fx.dialErr = errSlDial
			fx.mu.Unlock()
			fx.fireStale("wait")
		}
	case "C":
		fx.sl.Close()
	}
	fx.settle()
	after := fx.snap()
	if after.collapsed != exp.collapsed {
		fx.errf("崩れたが %v（%v のはず。理由 %q）", after.collapsed, exp.collapsed, after.reason)
	}
	if after.collapsed && after.reason == "" {
		fx.errf("崩れたのに理由が空")
	}
	if state == "TC" && after.reason != before.reason {
		fx.errf("崩れたあとの理由が変わった（%q → %q）", before.reason, after.reason)
	}
	check := func(what string, got, want int) {
		fx.t.Helper()
		if got != want {
			fx.errf("%s の増え方が %d（%d のはず）", what, got, want)
		}
	}
	check("hello の数", after.hello-before.hello, exp.hello)
	check("ふつうの知らせの数", after.msg-before.msg, exp.msg)
	check("部品に配った resync", after.resync-before.resync, exp.resync)
	check("部品に配った message", after.msgDeliv-before.msgDeliv, exp.msgDeliv)
	check("部品に配った知らせの全部", after.all-before.all, exp.resync+exp.msgDeliv)
	check("Dial の回数", after.dials-before.dials, exp.dials)
	check("つなぎ直しの速さの数", after.rts-before.rts, exp.rts)
	if after.ping != before.ping {
		fx.errf("ping を数えた（捨てるはず）")
	}
	if after.waitArmed != exp.waitArmed {
		fx.errf("つなぎ直しの待ちが %v（%v のはず）", after.waitArmed, exp.waitArmed)
	}
	if state == "T3" && ev == "E8" {
		rts := fx.sl.ReconnectTimes()
		if len(rts) != 1 || rts[0] != l70Ms(1234) {
			fx.errf("閉じてから hello までの速さが %v（1234ms の 1 つのはず）", rts)
		}
	}
	fx.after(state, ev, exp.collapsed)
}

// after は、マスのあとの形（次の状態）の確かめ。
func (fx *slFx) after(state, ev string, collapsed bool) {
	fx.t.Helper()
	switch state + "-" + ev {
	case "T0-E8", "T3-E8": // → T1：ふつうの知らせは数える
		s0 := fx.snap()
		fx.deliver(slMsg)
		if s1 := fx.snap(); s1.msg-s0.msg != 1 || s1.msgDeliv-s0.msgDeliv != 1 {
			fx.errf("T1 になったはずが、ふつうの知らせを数えない・配らない")
		}
	case "T0-E15", "T1-E15": // → T2：線は閉じた。道具が自分で閉じたので「閉じられた線」に数えない（N9）
		if !fx.lastLine().Closed() {
			fx.errf("つなぎ直す前に、線を閉じていない")
		}
	case "T2-E15b": // → T3：まだ hello は来ていない。ふつうの知らせは捨てる
		s0 := fx.snap()
		fx.deliver(slMsg)
		if s1 := fx.snap(); s1.msg != s0.msg || s1.msgDeliv != s0.msgDeliv {
			fx.errf("T3（hello 前）でふつうの知らせを数えた")
		}
	}
	if collapsed || ev == "C" || state == "TD" {
		// 崩れたあと・片づけたあと：その線の hello・知らせを配らない・数えない。
		s0 := fx.snap()
		fx.deliver(slMsg)
		fx.hello()
		fx.settle()
		if s1 := fx.snap(); s1.msg != s0.msg || s1.hello != s0.hello || s1.all != s0.all {
			fx.errf("TC・TD のあと、知らせを数えた・配った（hello %d→%d・message %d→%d・配った %d→%d）", s0.hello, s1.hello, s0.msg, s1.msg, s0.all, s1.all)
		}
	}
}

// runImpossible は、表で「起きない」マス：理由が、いまの状態で本当に成り立っていることを確かめる（出来事は入れない）。
func (fx *slFx) runImpossible(state, ev string) {
	fx.t.Helper()
	s := fx.snap()
	switch state + "-" + ev {
	case "T1-E8":
		// サーバーは 1 本の線に hello を 1 回だけ送る：hello を受けたのは 1 回だけ。
		if s.hello != 1 || s.resync != 1 {
			fx.errf("T1 の hello・resync が 1 回ずつのはずが %d・%d", s.hello, s.resync)
		}
	case "T2-E8":
		// 線がない：閉じた線を持っている（hello はもう来ない）。
		if !fx.lastLine().Closed() || s.waitArmed != true {
			fx.errf("T2 は線を閉じてつなぎ直しを待つ形のはず")
		}
	case "T2-E14":
		// 自分で閉じた線の closed は数えない（N9）：偽の線が closed(err) を呼んだあとも、崩れていない。
		if s.collapsed {
			fx.errf("道具が自分で閉じた線を「閉じられた」に数えた（N9）：%q", s.reason)
		}
	case "T2-E14b":
		// 線を閉じたときに hello・無音の待ちを止めている。
		fx.mu.Lock()
		for _, tm := range fx.timers {
			if k := fx.timerKind(tm); (k == "hello" || k == "silence") && !tm.stopped.Load() && !tm.fired.Load() {
				fx.errf("T2 なのに、%s の待ちが止められていない", k)
			}
		}
		fx.mu.Unlock()
	case "T2-E15":
		// 回は 10 秒ごと、待ちは最大 1 秒：待ちが終わる前に次の回は来ない。待ちが 1 つだけで、1 秒を超えない。
		if !s.waitArmed {
			fx.errf("T2 のはずが、つなぎ直しの待ちがない")
		}
		if tm := fx.timer("wait"); tm == nil || tm.d > l70Ms(1000) {
			fx.errf("つなぎ直しの待ちが 1 秒を超える")
		}
	case "T2-E16":
		// つなぐのは待ちが終わってから：それまで Dial は 1 回（Open の分）だけ。
		if s.dials != 1 {
			fx.errf("T2 の間に Dial が %d 回（1 回のはず）", s.dials)
		}
	case "T0-E15b", "T1-E15b", "T3-E15b", "TC-E15b":
		// 待ちがない（つなぎ直しの待ちを置いていない）。
		if s.waitArmed {
			fx.errf("つなぎ直しの待ちが置かれているはずがない")
		}
	case "T0-E16", "T1-E16", "TC-E16":
		// つなぐ処理が動いていない：Dial は Open の 1 回だけ。
		if s.dials != 1 {
			fx.errf("Dial が %d 回（1 回のはず）", s.dials)
		}
	default:
		fx.fatalf("知らない「起きない」マス %s-%s", state, ev)
	}
}

// ---- 表 F のほかの確かめ ----

// E9b：画面が捨てる知らせの種類ごとに、配らない・数えない（ping・profile・notify・知らない種類・番号が 1 未満）。
func TestScreenLine_DroppedEvents(t *testing.T) {
	cases := []struct {
		name string
		ev   WSEvent
	}{
		{"F-T1-E9b-ping", WSEvent{Type: "ping"}},
		{"F-T1-E9b-profile", WSEvent{Type: "profile", UserID: 5}},
		{"F-T1-E9b-notify", WSEvent{Type: "notify", WorkspaceID: 1, ConversationID: 2}},
		{"F-T1-E9b-unknownType", WSEvent{Type: "typing", WorkspaceID: 1, ConversationID: 2}},
		{"F-T1-E9b-emptyType", WSEvent{}},
		{"F-T1-E9b-message-seq0", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 2, Seq: 0}},
		{"F-T1-E9b-message-ws0", WSEvent{Type: "message", WorkspaceID: 0, ConversationID: 2, Seq: 3}},
		{"F-T1-E9b-message-conv-1", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: -1, Seq: 3}},
		{"F-T1-E9b-changed-change0", WSEvent{Type: "message_changed", WorkspaceID: 1, ConversationID: 2, Change: 0}},
		{"F-T1-E9b-channels-ws0", WSEvent{Type: "channels"}},
		{"F-T1-E9b-read-seq0", WSEvent{Type: "read", WorkspaceID: 1, ConversationID: 2}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fx := slNew(t)
			fx.reach("T1")
			s0 := fx.snap()
			fx.deliver(c.ev)
			s1 := fx.snap()
			if s1.all != s0.all || s1.msg != s0.msg {
				fx.errf("捨てるはずの知らせを配った・数えた（配った %d→%d）", s0.all, s1.all)
			}
			if s1.collapsed {
				fx.errf("捨てるはずの知らせで崩れた")
			}
		})
	}
	// 画面が受ける知らせは、配る・種類ごとに数える（K3）。
	valid := []WSEvent{
		{Type: "message", WorkspaceID: 1, ConversationID: 2, Seq: 3},
		{Type: "message_changed", WorkspaceID: 1, ConversationID: 2, Change: 4},
		{Type: "channels", WorkspaceID: 1},
		{Type: "members", WorkspaceID: 1},
		{Type: "read", WorkspaceID: 1, ConversationID: 2, Seq: 3},
		{Type: "resync"},
	}
	for _, ev := range valid {
		t.Run("F-T1-msg-"+ev.Type, func(t *testing.T) {
			fx := slNew(t)
			fx.reach("T1")
			s0 := fx.snap()
			c0 := fx.sl.Counts()[ev.Type]
			fx.deliver(ev)
			s1 := fx.snap()
			if s1.all != s0.all+1 {
				fx.errf("%s を部品に配っていない（配った %d→%d）", ev.Type, s0.all, s1.all)
			}
			if got := fx.sl.Counts()[ev.Type]; got != c0+1 {
				fx.errf("%s を種類ごとに数えていない（%d→%d）", ev.Type, c0, got)
			}
			fx.mu.Lock()
			last := fx.got[len(fx.got)-1]
			fx.mu.Unlock()
			if last != ev {
				fx.errf("部品に配った知らせが %+v（%+v のはず）", last, ev)
			}
		})
	}
}

// E8：hello で、全部の部品に resync を 1 回配る（hello そのものは配らない）。
func TestScreenLine_HelloDeliversResyncOnly(t *testing.T) {
	t.Run("F-T0-E8-onlyResync", func(t *testing.T) {
		fx := slNew(t)
		fx.reach("T0")
		fx.hello()
		fx.mu.Lock()
		defer fx.mu.Unlock()
		if len(fx.got) != 1 || fx.got[0].Type != "resync" {
			fx.errf("hello のあと配った知らせが %+v（resync 1 つのはず）", fx.got)
		}
	})
}

// Open：つなげないとき、エラーを返す（T0 にならない）。
func TestScreenLine_OpenFails(t *testing.T) {
	t.Run("F-Open-dialFail", func(t *testing.T) {
		fx := slNew(t)
		fx.dialErr = errSlDial
		if err := fx.sl.Open(); err == nil {
			fx.errf("Dial が失敗したのに Open がエラーを返さない")
		}
	})
}

// N8：S8 のつなぎ直しの待ちは 1000ms ×（0.5〜1）。乱数が 0 のときも n−1 のときも、0.5〜1 秒の中。
func TestScreenLine_ReconnectWaitRange(t *testing.T) {
	for _, r := range []int{0, 1 << 30} {
		name := "F-N8-reconnectWait-rand0"
		if r != 0 {
			name = "F-N8-reconnectWait-randMax"
		}
		t.Run(name, func(t *testing.T) {
			fx := slNew(t)
			fx.rnd.Store(int64(r))
			fx.reach("T2") // 待ちが 0.5〜1 秒の中にあること（timerKind が "wait" の範囲）は armed で見る
			tm := fx.timer("wait")
			if tm == nil {
				fx.fatalf("つなぎ直しの待ちが 0.5〜1 秒の範囲に置かれていない")
			}
			fx.mu.Lock()
			calls := len(fx.rndN)
			n := 0
			if calls > 0 {
				n = fx.rndN[calls-1]
			}
			fx.mu.Unlock()
			if calls == 0 || n < 1 {
				fx.errf("待ちの長さを決めるのに乱数を呼んでいない（呼び出し %d 回・n=%d）", calls, n)
			}
		})
	}
}

// 片づけは 2 回呼んでよい。線は閉じる。
func TestScreenLine_CloseTwice(t *testing.T) {
	t.Run("F-TD-C-twice", func(t *testing.T) {
		fx := slNew(t)
		fx.reach("T1")
		l := fx.lastLine()
		fx.sl.Close()
		fx.sl.Close()
		fx.settle()
		if !l.Closed() {
			fx.errf("片づけで線が閉じていない")
		}
		if c, _ := fx.sl.Collapsed(); c {
			fx.errf("片づけ（自分で閉じた）を、崩れたに数えた（N9）")
		}
	})
}

// ---- ValidEvent（画面の parseServerEvent。connection.ts:110-150）----

func TestValidEvent(t *testing.T) {
	cases := []struct {
		name string
		ev   WSEvent
		want bool
	}{
		{"F-Valid-hello", WSEvent{Type: "hello"}, true},
		{"F-Valid-ping", WSEvent{Type: "ping"}, true},
		{"F-Valid-resync", WSEvent{Type: "resync"}, true},
		{"F-Valid-message-ok", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 1, Seq: 1}, true},
		{"F-Valid-message-ws0", WSEvent{Type: "message", WorkspaceID: 0, ConversationID: 1, Seq: 1}, false},
		{"F-Valid-message-conv0", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 0, Seq: 1}, false},
		{"F-Valid-message-seq0", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 1, Seq: 0}, false},
		{"F-Valid-message-seqNeg", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 1, Seq: -5}, false},
		{"F-Valid-message-changeNotNeeded", WSEvent{Type: "message", WorkspaceID: 1, ConversationID: 1, Seq: 1, Change: 0}, true},
		{"F-Valid-changed-ok", WSEvent{Type: "message_changed", WorkspaceID: 1, ConversationID: 1, Change: 1}, true},
		{"F-Valid-changed-ws0", WSEvent{Type: "message_changed", WorkspaceID: 0, ConversationID: 1, Change: 1}, false},
		{"F-Valid-changed-conv0", WSEvent{Type: "message_changed", WorkspaceID: 1, ConversationID: 0, Change: 1}, false},
		{"F-Valid-changed-change0", WSEvent{Type: "message_changed", WorkspaceID: 1, ConversationID: 1, Change: 0}, false},
		{"F-Valid-changed-seqNotNeeded", WSEvent{Type: "message_changed", WorkspaceID: 1, ConversationID: 1, Change: 1, Seq: 0}, true},
		{"F-Valid-channels-ok", WSEvent{Type: "channels", WorkspaceID: 1}, true},
		{"F-Valid-channels-ws0", WSEvent{Type: "channels"}, false},
		{"F-Valid-members-ok", WSEvent{Type: "members", WorkspaceID: 1}, true},
		{"F-Valid-members-ws0", WSEvent{Type: "members", WorkspaceID: 0}, false},
		{"F-Valid-read-ok", WSEvent{Type: "read", WorkspaceID: 1, ConversationID: 1, Seq: 1}, true},
		{"F-Valid-read-ws0", WSEvent{Type: "read", WorkspaceID: 0, ConversationID: 1, Seq: 1}, false},
		{"F-Valid-read-conv0", WSEvent{Type: "read", WorkspaceID: 1, ConversationID: 0, Seq: 1}, false},
		{"F-Valid-read-seq0", WSEvent{Type: "read", WorkspaceID: 1, ConversationID: 1, Seq: 0}, false},
		{"F-Valid-notify-ws0", WSEvent{Type: "notify", WorkspaceID: 0, ConversationID: 1}, false},
		{"F-Valid-notify-conv0", WSEvent{Type: "notify", WorkspaceID: 1, ConversationID: 0}, false},
		{"F-Valid-profile-ok", WSEvent{Type: "profile", UserID: 1}, true},
		{"F-Valid-profile-user0", WSEvent{Type: "profile", UserID: 0}, false},
		{"F-Valid-profile-userNeg", WSEvent{Type: "profile", UserID: -1}, false},
		{"F-Valid-unknownType", WSEvent{Type: "typing", WorkspaceID: 1, ConversationID: 1, Seq: 1}, false},
		{"F-Valid-emptyType", WSEvent{WorkspaceID: 1, ConversationID: 1, Seq: 1}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := ValidEvent(c.ev); got != c.want {
				t.Errorf("ValidEvent(%+v) = %v（%v のはず）", c.ev, got, c.want)
			}
		})
	}
}

// ---- V7（Q-574）：線の ctx が終わったあとに起きた崩れは、崩れたにせず TD にする（OnCollapse も呼ばない）----
//
// 片づけでは、先に ctx（止める合図）が終わり、そのあと線を閉じる。ctx が終わったあとに起きた
// つなげない（T2 の待ちのあとの Dial の失敗）・hello の待ち（T0・T3）・無音（T1）・サーバーに閉じられた（T0・T1・T3）・
// 次の回の重なり（T3 の Reconnect）は、崩れたに数えない。状態 T0・T1・T2・T3 × 出来事 × 「C が Close より先」。
//
// 【仮】`LineDeps.OnCollapse` の型は設計書に書かれていない（「線が OnCollapse で 1 回だけ runWatch.Fail("線", 理由の文字, 時刻) を呼ぶ」）。
// ここでは `OnCollapse func(reason string, at time.Time)` と仮に置く。報告の「決まっていない所」に書いた。

// slV7 は、OnCollapse を数える入れもの（slFx に OnCollapse をつけて作る）。
type slV7 struct {
	*slFx
	mu2     sync.Mutex
	reasons []string
}

func slNewV7(t *testing.T) *slV7 {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	fx := &slFx{t: t, label: t.Name(), ctx: ctx, cancel: cancel}
	v := &slV7{slFx: fx}
	fx.sl = NewScreenLine(ctx, LineDeps{
		Dial:      fx.dial,
		Now:       func() time.Time { return at(fx.nowNs.Load()) },
		AfterFunc: fx.afterFunc,
		Rand:      fx.rand,
		OnCollapse: func(reason string, _ time.Time) {
			v.mu2.Lock()
			v.reasons = append(v.reasons, reason)
			v.mu2.Unlock()
		},
	}, func(ev WSEvent) {
		fx.mu.Lock()
		fx.got = append(fx.got, ev)
		fx.mu.Unlock()
	})
	t.Cleanup(cancel)
	return v
}

func (v *slV7) collapseCalls() []string {
	v.mu2.Lock()
	defer v.mu2.Unlock()
	return append([]string(nil), v.reasons...)
}

func TestScreenLine_V7_CollapseAfterCtxEndedIsNotCollapse(t *testing.T) {
	type ev struct {
		name string
		run  func(v *slV7)
	}
	serverClose := ev{"E14 サーバーに閉じられた", func(v *slV7) { v.serverClose() }}
	helloTimeout := ev{"E14b hello の待ちが終わる", func(v *slV7) { v.fireStale("hello") }}
	silence := ev{"E14b 無音の待ちが終わる", func(v *slV7) { v.fireStale("silence") }}
	dialFail := ev{"E16 待ちのあとのつなぎが失敗（つなげない）", func(v *slV7) {
		v.mu.Lock()
		v.dialErr = errSlDial
		v.mu.Unlock()
		v.fireStale("wait")
	}}
	overlap := ev{"E15 次の回の Reconnect の重なり", func(v *slV7) { v.sl.Reconnect(); v.settle() }}
	cases := []struct {
		state  string
		events []ev
	}{
		{"T0", []ev{serverClose, helloTimeout}},
		{"T1", []ev{serverClose, silence}},
		{"T2", []ev{dialFail}},
		{"T3", []ev{serverClose, helloTimeout, overlap}},
	}
	for _, c := range cases {
		for _, e := range c.events {
			t.Run(c.state+"×"+e.name+"×C が Close より先", func(t *testing.T) {
				v := slNewV7(t)
				v.reach(c.state)
				v.cancel() // 線の ctx が終わる（片づけの始まり）。Close はまだ
				e.run(v)
				v.settle()
				if collapsed, reason := v.sl.Collapsed(); collapsed {
					v.errf("ctx が終わったあとの崩れを、崩れたに数えた（理由 %q）", reason)
				}
				if calls := v.collapseCalls(); len(calls) != 0 {
					v.errf("OnCollapse が呼ばれた: %v", calls)
				}
				v.sl.Close() // そのあとの Close でも、崩れたは立たない・OnCollapse も呼ばれない
				v.settle()
				if collapsed, _ := v.sl.Collapsed(); collapsed || len(v.collapseCalls()) != 0 {
					v.errf("Close のあとに崩れた・OnCollapse が出た: collapsed=%v calls=%v", collapsed, v.collapseCalls())
				}
			})
		}
	}
}

// 対照：ctx が終わる前の崩れは、崩れたに数え、OnCollapse を 1 回だけ呼ぶ（V7 が、ふつうの崩れまで消していないこと）。
func TestScreenLine_V7_CollapseBeforeCtxEndedStillCounts(t *testing.T) {
	v := slNewV7(t)
	v.reach("T1")
	v.serverClose()
	v.settle()
	if collapsed, _ := v.sl.Collapsed(); !collapsed {
		t.Fatalf("ctx が生きている間の閉じられた線が崩れたにならない")
	}
	if calls := v.collapseCalls(); len(calls) != 1 {
		t.Fatalf("OnCollapse が %d 回（1 回のはず）: %v", len(calls), calls)
	}
	// そのあと ctx を終えて片づけても、1 回のまま・崩れたは残る（一度立ったら消えない）。
	v.cancel()
	v.sl.Close()
	v.settle()
	if collapsed, _ := v.sl.Collapsed(); !collapsed || len(v.collapseCalls()) != 1 {
		t.Fatalf("片づけで崩れたが消えた・OnCollapse が増えた: %v", v.collapseCalls())
	}
}
