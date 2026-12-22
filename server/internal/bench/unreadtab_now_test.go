package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 A（未読 `UnreadTab` に足す列「now（OnEventNow）」）と、
// K7（すぐ読む）・U1〜U6・N1〜N4。1 マス 1 本。テストの名前の頭は表の番号（A-状態-now）。
//   A-W0-now・A-WStart-now・A-WS-now・A-WS+S-nowFirst/readFirst（WS で眠りが「過ぎた」と now が同時）・A-WR-now・A-WRa-now・A-WG-now・
//   A-WStartx-now・A-WSx-now・A-WRx-now・A-WRax-now・A-WGx-now・A-WD-now（止める合図のあとの 6 状態）
//   A-wake-notLeft（起こす合図が次の回に残らない）・A-WSx-eagerSleep（眠りが ctx の終わりですぐ戻る形でも止まる）
//
// 時間では待たない。眠り（Sleep）・読み（fetch）・乱数（Rand）は差しかえ、テストが「過ぎた」「成功」を手で決める。
// 眠りは、渡された ctx（タブの ctx から作った子）が終わったら false で戻る（本物の SleepWait と同じ約束。
// ただし止める合図のあとは、WSx を作るため、テストが戻すまで待つ形にもできる）。
// 見切りは testwait.After だけ。
//
// 【設計書から読んだ前提】OnEventNow は引数なし。眠りは `JitterOptions.Sleep` の形（ctx, d）のまま、渡される ctx が
// 「起こす」と終わる。眠りが false で戻ったとき、タブの ctx が生きていれば「起こされた」＝読む（OnDrop を呼ばない）。

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// l70Ms は、n ミリ秒の長さを作る（time.Duration(…) の変換は使えないので、足していく）。
func l70Ms(n int) time.Duration {
	var d time.Duration
	for i := 0; i < n; i++ {
		d += ms
	}
	return d
}

// l70Within は、f を別の流れで動かし、見切りまで待つ（止まったままにならないため）。
func l70Within(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatalf("%s が終わらない（止まったまま）", what)
	}
}

type nwSleep struct {
	ctx  context.Context
	d    time.Duration
	ret  chan bool
	exit chan struct{} // gate が true のとき、眠りは戻り方を決めたあと、これが閉じられるまで戻らない
}
type nwFetch struct{ ret chan error }
type nwGap struct {
	name string
	rel  chan struct{}
}

// nwH は、1 つの UnreadTab を、差しかえた部品で動かすための入れもの（unreadtab_jitter_test.go の jtHarness に近い形。
// 眠りが「渡された ctx の終わり」で戻る点がちがう）。
type nwH struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	tab    *UnreadTab

	eager bool // true：止める合図のあとも、眠りは ctx の終わりですぐ戻る（本物の SleepWait と同じ）。false：止める合図のあとはテストが戻す
	gate  atomic.Bool

	sleepCh chan *nwSleep
	fetchCh chan *nwFetch
	gapCh   chan *nwGap

	// テストの流れ（1 本）だけが読み書きする。いま止まっている部品。
	curSleep *nwSleep
	curFetch *nwFetch
	curGap   *nwGap

	draw       atomic.Int64
	randCalls  atomic.Int64
	sleepCalls atomic.Int64
	fetchCalls atomic.Int64
	drops      atomic.Int64
	active     atomic.Int64
	cancelled  atomic.Bool
	uncovered  atomic.Bool // 受けた知らせのうち、まだ始まった読みに入っていないものがある
	liveEvents atomic.Int64
}

func nwNew(t *testing.T, eager bool) *nwH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &nwH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, eager: eager,
		sleepCh: make(chan *nwSleep, 8), fetchCh: make(chan *nwFetch, 8), gapCh: make(chan *nwGap, 8)}
	tab, err := NewUnreadTabJitter(ctx, h.fetch, JitterOptions{WidthMs: 50, Rand: h.rand, Sleep: h.sleep, OnDrop: h.onDrop})
	if err != nil {
		t.Fatalf("NewUnreadTabJitter がエラー: %v", err)
	}
	h.tab = tab
	tab.gapHookForTest = h.gap
	t.Cleanup(cancel)
	return h
}

func (h *nwH) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *nwH) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

// ---- 差しかえた部品（係の goroutine から呼ばれる）----

func (h *nwH) rand(n int) int {
	h.randCalls.Add(1)
	return int(h.draw.Load())
}

func (h *nwH) sleep(ctx context.Context, d time.Duration) bool {
	h.sleepCalls.Add(1)
	// 起こす合図は、眠りを始めるたびに作り直す：前の回の合図が、次の眠りを最初から終わらせてはいけない。
	if ctx.Err() != nil {
		h.errf("眠りに渡った ctx が、眠り始めの時点で終わっている（前の回の起こす合図が残っている）")
	}
	if n := h.active.Add(1); n != 1 {
		h.errf("U1：眠り・読みをする係が同時に %d 本", n)
	}
	call := &nwSleep{ctx: ctx, d: d, ret: make(chan bool, 1), exit: make(chan struct{})}
	h.sleepCh <- call
	var v bool
	if h.eager {
		select {
		case v = <-call.ret:
		case <-ctx.Done():
			v = false
		case <-testwait.After():
			h.errf("眠りが放されなかった")
			v = true
		}
	} else {
		// 起こされたとき（タブの ctx は生きている）だけ ctx の終わりで戻る。止める合図のあとは、テストが戻すまで待つ。
		select {
		case v = <-call.ret:
		case <-ctx.Done():
			if h.ctx.Err() == nil {
				v = false
			} else {
				select {
				case v = <-call.ret:
				case <-testwait.After():
					h.errf("眠りが放されなかった")
					v = false
				}
			}
		case <-testwait.After():
			h.errf("眠りが放されなかった")
			v = true
		}
	}
	if h.gate.Load() {
		select {
		case <-call.exit:
		case <-testwait.After():
			h.errf("眠りの出口が放されなかった")
		}
	}
	if !v && ctx.Err() == nil {
		h.errf("眠りが、渡された ctx が終わっていないのに false で戻った")
	}
	h.active.Add(-1)
	return v
}

func (h *nwH) fetch(ctx context.Context) error {
	if ctx == nil {
		h.errf("fetch に nil の ctx が渡った")
	}
	h.fetchCalls.Add(1)
	if h.cancelled.Load() {
		h.errf("U6：止める合図のあとに新しい fetch が始まった")
	}
	if n := h.active.Add(1); n != 1 {
		h.errf("U2：fetch が同時に動いた（動いている部品 %d）", n)
	}
	h.uncovered.Store(false) // 読みが始まった：それまでに受けた知らせは、この読みに入る
	call := &nwFetch{ret: make(chan error, 1)}
	h.fetchCh <- call
	var err error
	select {
	case err = <-call.ret:
	case <-testwait.After():
		h.errf("fetch が放されなかった")
	}
	h.active.Add(-1)
	return err
}

func (h *nwH) gap(name string) {
	if n := h.active.Add(1); n != 1 {
		h.errf("U1：隙間で、係が同時に %d 本", n)
	}
	call := &nwGap{name: name, rel: make(chan struct{})}
	h.gapCh <- call
	select {
	case <-call.rel:
	case <-testwait.After():
		h.errf("隙間が放されなかった")
	}
	h.active.Add(-1)
}

func (h *nwH) onDrop() {
	h.drops.Add(1)
	if !h.uncovered.Load() {
		h.errf("U4：始めなかった読みがないのに OnDrop が呼ばれた")
	}
}

// ---- テストの流れ（1 本）から呼ぶもの ----

func (h *nwH) event(ev string) {
	if jtIsReload(ev) && !h.cancelled.Load() {
		h.uncovered.Store(true)
		h.liveEvents.Add(1)
	}
	h.tab.OnEvent(ev)
}

func (h *nwH) now() {
	if !h.cancelled.Load() {
		h.uncovered.Store(true)
		h.liveEvents.Add(1)
	}
	h.tab.OnEventNow()
}

func (h *nwH) cancelTab() {
	h.cancelled.Store(true)
	h.cancel()
}

func (h *nwH) setDraw(v int) { h.draw.Store(int64(v)) }

func (h *nwH) retSleep(v bool) {
	c := h.curSleep
	if c == nil {
		h.fatalf("戻す眠りがない")
	}
	h.curSleep = nil
	c.ret <- v
}

func (h *nwH) retFetch(err error) {
	c := h.curFetch
	if c == nil {
		h.fatalf("戻す fetch がない")
	}
	h.curFetch = nil
	c.ret <- err
}

func (h *nwH) releaseGap() {
	g := h.curGap
	if g == nil {
		h.fatalf("放す隙間がない")
	}
	h.curGap = nil
	close(g.rel)
}

// next は、係が次に止まる所（または止まった）まで待つ。"sleep"・"fetch"・"gapS"・"gapA"・"stop"。
func (h *nwH) next() string {
	done := make(chan struct{})
	go func() { h.tab.Wait(); close(done) }()
	select {
	case c := <-h.sleepCh:
		h.curSleep = c
		return "sleep"
	case c := <-h.fetchCh:
		h.curFetch = c
		return "fetch"
	case c := <-h.gapCh:
		h.curGap = c
		if c.name == "again" {
			return "gapA"
		}
		return "gapS"
	case <-done:
		return "stop"
	case <-testwait.After():
		h.fatalf("係が次の所へ進まない")
	}
	return ""
}

// assertKind は、いま係が kind の所で止まっていることを、差しかえた部品が持っているものと数で確かめる。
func (h *nwH) assertKind(kind string) {
	h.t.Helper()
	ok := false
	switch kind {
	case "stop":
		ok = h.curSleep == nil && h.curFetch == nil && h.curGap == nil && h.active.Load() == 0
	case "sleep":
		ok = h.curSleep != nil && h.curFetch == nil && h.curGap == nil && h.active.Load() == 1
	case "fetch":
		ok = h.curSleep == nil && h.curFetch != nil && h.curGap == nil && h.active.Load() == 1
	case "gapS":
		ok = h.curSleep == nil && h.curFetch == nil && h.curGap != nil && h.curGap.name == "start" && h.active.Load() == 1
	case "gapA":
		ok = h.curSleep == nil && h.curFetch == nil && h.curGap != nil && h.curGap.name == "again" && h.active.Load() == 1
	}
	if !ok {
		h.errf("係が %s の所にいるはずが、そうなっていない（動いている部品 %d）", kind, h.active.Load())
	}
}

// drain は、止まっている部品を全部放して係を止める（隙間は放す・眠りは生きていれば「過ぎた」/終わっていれば false・読みは成功/ctx の終わり）。
func (h *nwH) drain() {
	for {
		switch {
		case h.curGap != nil:
			h.releaseGap()
		case h.curSleep != nil:
			h.retSleep(h.ctx.Err() == nil)
		case h.curFetch != nil:
			var err error
			if h.ctx.Err() != nil {
				err = context.Canceled
			}
			h.retFetch(err)
		default:
			return
		}
		if h.next() == "stop" {
			return
		}
	}
}

// reach は、タブを状態 state にする。
func (h *nwH) reach(state string) {
	h.t.Helper()
	expect := func(want string) {
		h.t.Helper()
		if got := h.next(); got != want {
			h.fatalf("状態 %s に着く途中：%s のはずが %s", state, want, got)
		}
	}
	switch state {
	case "W0":
	case "WD":
		h.cancelTab()
	case "WStart":
		h.setDraw(0)
		h.event("message")
		expect("gapS")
	case "WS":
		h.setDraw(7)
		h.event("message")
		expect("sleep")
		if h.curSleep.d != l70Ms(7) {
			h.errf("引いた 7 ms で眠るはずが %d ns", int64(h.curSleep.d))
		}
	case "WR":
		h.reach("WStart")
		h.releaseGap()
		expect("fetch")
	case "WRa":
		h.reach("WR")
		h.event("message")
	case "WG":
		h.reach("WRa")
		h.retFetch(nil)
		expect("gapA")
	case "WStartx":
		h.reach("WStart")
		h.cancelTab()
	case "WSx":
		h.reach("WS")
		h.cancelTab()
	case "WRx":
		h.reach("WR")
		h.cancelTab()
	case "WRax":
		h.reach("WRa")
		h.cancelTab()
	case "WGx":
		h.reach("WG")
		h.cancelTab()
	default:
		h.fatalf("知らない状態 %s", state)
	}
}

// probeStopped は、止まったあとの共通の確かめ：知らせと now を入れても、何も変わらない（U6・U8・N4）。
func (h *nwH) probeStopped() {
	h.t.Helper()
	h.cancelTab()
	f0, c0, s0, d0 := h.tab.Fetches(), h.fetchCalls.Load(), h.sleepCalls.Load(), h.drops.Load()
	for _, ev := range jtReload {
		h.event(ev)
	}
	h.now()
	h.tab.Wait()
	h.tab.Wait()
	if h.tab.Fetches() != f0 || h.fetchCalls.Load() != c0 || h.sleepCalls.Load() != s0 || h.drops.Load() != d0 {
		h.errf("U6：止めたあとに数が変わった（Fetches %d→%d・fetch %d→%d・眠り %d→%d・OnDrop %d→%d）",
			f0, h.tab.Fetches(), c0, h.fetchCalls.Load(), s0, h.sleepCalls.Load(), d0, h.drops.Load())
	}
	h.assertKind("stop")
	// N2・U3：止める前に受けた知らせは、読みに入ったか、打ち切りに数えられた。
	if h.uncovered.Load() && h.drops.Load() == 0 && h.fetchCalls.Load() == 0 {
		h.errf("N2：止める合図の前に受けた知らせが、読みにも打ち切りにも数えられずに消えた")
	}
}

// nwCell は、表 A の 1 行（状態）の結果。
type nwCell struct {
	state      string
	moved      bool   // now で係が次の所へ進む（待つ所がある）
	kind       string // now の直後に係がいる所
	fetchesNow int    // now の直後の Fetches
	finalF     int    // 全部放したあとの Fetches
	finalD     int    // 全部放したあとの OnDrop の数
}

var nwCells = []nwCell{
	{"W0", true, "gapS", 0, 1, 0},       // 乱数を呼ばず眠らない → WStart
	{"WStart", false, "gapS", 0, 1, 0},  // again=true（これから始める読みに入る。2 本にならない）
	{"WS", true, "fetch", 1, 1, 0},      // 起こす → 今読む。OnDrop は呼ばない
	{"WR", false, "fetch", 1, 2, 0},     // again=true → WRa（読み終えたあと 1 回）
	{"WRa", false, "fetch", 1, 2, 0},    // again のまま（何回来ても 1 回）
	{"WG", false, "gapA", 1, 2, 0},      // again=true（次の鍵で読む読みに入る）→ 2 回目で終わり
	{"WStartx", false, "gapS", 0, 0, 1}, // 何もしない（U6）。読まずに OnDrop 1
	{"WSx", false, "sleep", 0, 0, 1},    // 何もしない。眠りが false で戻り OnDrop 1
	{"WRx", false, "fetch", 1, 1, 0},    // 何もしない（again を立てない）→ OnDrop なし
	{"WRax", false, "fetch", 1, 1, 1},   // again はすでにあった分の OnDrop 1 回だけ
	{"WGx", false, "gapA", 1, 1, 1},     // 何もしない。読み直しは始めず OnDrop 1
	{"WD", false, "stop", 0, 0, 0},      // 何もしない
}

// TestUnreadTabNow_Table は、表 A の 12 マス（now の列）を 1 マス 1 本で確かめる。名前は A-状態-now。
func TestUnreadTabNow_Table(t *testing.T) {
	for _, c := range nwCells {
		t.Run("A-"+c.state+"-now", func(t *testing.T) {
			h := nwNew(t, false)
			h.reach(c.state)
			rand0, sleep0, drops0 := h.randCalls.Load(), h.sleepCalls.Load(), h.drops.Load()
			h.now()
			if c.moved {
				if got := h.next(); got != c.kind {
					h.fatalf("now の直後は %s のはずが %s", c.kind, got)
				}
				if c.state == "WS" {
					// 起こされた眠りは、タブの ctx が生きている間の「ctx の終わり」。もう戻っているので、持っていない。
					h.curSleep = nil
				}
			} else {
				h.assertKind(c.kind)
			}
			if got := h.tab.Fetches(); got != c.fetchesNow {
				h.errf("now の直後の Fetches が %d（%d のはず）", got, c.fetchesNow)
			}
			if got := h.drops.Load(); got != drops0 {
				h.errf("now が OnDrop を呼んだ（%d → %d）。起こす・again を立てるだけで、打ち切りには数えない", drops0, got)
			}
			if c.state == "W0" || c.state == "WStart" {
				// 眠らない・乱数を呼ばない（K7。幅 50 でも）。
				if h.randCalls.Load() != rand0 || h.sleepCalls.Load() != sleep0 {
					h.errf("now が乱数（%d→%d 回）か眠り（%d→%d 回）を呼んだ", rand0, h.randCalls.Load(), sleep0, h.sleepCalls.Load())
				}
			}
			h.drain()
			if got := h.tab.Fetches(); got != c.finalF {
				h.errf("全部放したあとの Fetches が %d（%d のはず）", got, c.finalF)
			}
			if got := int(h.fetchCalls.Load()); got != c.finalF {
				h.errf("fetch の回数が %d（%d のはず）", got, c.finalF)
			}
			if got := int(h.drops.Load()); got != c.finalD {
				h.errf("OnDrop が %d 回（%d 回のはず）", got, c.finalD)
			}
			h.probeStopped()
		})
	}
}

// 表 A の「WS で眠りが『過ぎた』と now が同時」：読みは 1 回だけ（先に鍵を取ったほうが読みを始め、あとは again＝読みに入っている扱い）。
// 眠りが「過ぎた」と決めたあと戻る前に now が来る（now が先）形と、眠りが先に戻って読みが始まってから now が来る形。
func TestUnreadTabNow_WSAndSleepElapsedAtOnce(t *testing.T) {
	t.Run("A-WS+S-nowFirst", func(t *testing.T) {
		h := nwNew(t, false)
		h.gate.Store(true)
		h.reach("WS")
		// 眠りが「過ぎた」と決まったが、まだ戻っていない所に now を入れる。
		cur := h.curSleep
		cur.ret <- true
		h.now()
		close(cur.exit)
		h.curSleep = nil
		if got := h.next(); got != "fetch" {
			h.fatalf("読みが始まるはずが %s", got)
		}
		h.gate.Store(false)
		h.retFetch(nil)
		if got := h.next(); got != "stop" {
			h.fatalf("読みは 1 回だけのはずが、続きがある（%s）", got)
		}
		if h.tab.Fetches() != 1 || h.fetchCalls.Load() != 1 || h.drops.Load() != 0 {
			h.errf("読み 1 回・OnDrop 0 のはずが Fetches %d・fetch %d・OnDrop %d", h.tab.Fetches(), h.fetchCalls.Load(), h.drops.Load())
		}
		h.probeStopped()
	})
	t.Run("A-WS+S-readFirst", func(t *testing.T) {
		h := nwNew(t, false)
		h.reach("WS")
		h.retSleep(true)
		if got := h.next(); got != "fetch" {
			h.fatalf("読みが始まるはずが %s", got)
		}
		h.now() // 読みはもう始まっている → again（読みに入っている扱いにはならない＝あとで 1 回だけ打ち直す）
		h.retFetch(nil)
		if got := h.next(); got != "gapA" {
			h.fatalf("打ち直しの隙間のはずが %s", got)
		}
		h.drain()
		if h.tab.Fetches() != 2 || h.fetchCalls.Load() != 2 || h.drops.Load() != 0 {
			h.errf("読み 2 回のはずが Fetches %d・fetch %d・OnDrop %d", h.tab.Fetches(), h.fetchCalls.Load(), h.drops.Load())
		}
		h.probeStopped()
	})
}

// 起こす合図が、次の回に残らない：WS で now して起こした回が終わったあと、次に眠る回（d>0）は最初から終わっていない ctx で眠り、
// テストが「過ぎた」と戻すまで眠り続ける。now を眠らない道（WStart）で使った回のあとも同じ。
func TestUnreadTabNow_WakeDoesNotLeaveSignal(t *testing.T) {
	t.Run("A-wake-notLeft-afterWS", func(t *testing.T) {
		h := nwNew(t, false)
		h.reach("WS")
		h.now()
		if got := h.next(); got != "fetch" {
			h.fatalf("読みが始まるはずが %s", got)
		}
		h.curSleep = nil
		h.retFetch(nil)
		if got := h.next(); got != "stop" {
			h.fatalf("止まるはずが %s", got)
		}
		// 次の回：d>0 で眠る。眠りの中の「ctx が最初から終わっている」検査（nwH.sleep）が、残った合図を見つける。
		h.setDraw(9)
		h.event("message")
		if got := h.next(); got != "sleep" {
			h.fatalf("眠るはずが %s", got)
		}
		h.assertKind("sleep")
		if h.curSleep.ctx.Err() != nil {
			h.errf("次の眠りの ctx が、最初から終わっている")
		}
		h.retSleep(true)
		if got := h.next(); got != "fetch" {
			h.fatalf("眠りが過ぎたあと、読みが始まるはずが %s", got)
		}
		h.drain()
		if h.tab.Fetches() != 2 || h.drops.Load() != 0 {
			h.errf("2 回の回で読み 2 回・OnDrop 0 のはずが Fetches %d・OnDrop %d", h.tab.Fetches(), h.drops.Load())
		}
		h.probeStopped()
	})
	t.Run("A-wake-notLeft-afterWStart", func(t *testing.T) {
		h := nwNew(t, false)
		h.now() // W0 → WStart
		if got := h.next(); got != "gapS" {
			h.fatalf("gapS のはずが %s", got)
		}
		h.drain()
		h.setDraw(9)
		h.event("message")
		if got := h.next(); got != "sleep" {
			h.fatalf("眠るはずが %s", got)
		}
		if h.curSleep.ctx.Err() != nil {
			h.errf("次の眠りの ctx が、最初から終わっている")
		}
		h.drain()
		if h.tab.Fetches() != 2 {
			h.errf("読み 2 回のはずが %d", h.tab.Fetches())
		}
		h.probeStopped()
	})
}

// WSx：眠りが「渡された ctx の終わり」ですぐ戻る形（本物の SleepWait）でも、止める合図で OnDrop 1・読みなし・止まる。
func TestUnreadTabNow_WSxWithEagerSleep(t *testing.T) {
	t.Run("A-WSx-eagerSleep", func(t *testing.T) {
		h := nwNew(t, true)
		h.reach("WS")
		h.cancelTab()
		h.curSleep = nil
		if got := h.next(); got != "stop" {
			h.fatalf("止まるはずが %s", got)
		}
		h.now()
		if h.tab.Fetches() != 0 || h.drops.Load() != 1 || h.fetchCalls.Load() != 0 {
			h.errf("Fetches 0・OnDrop 1 のはずが Fetches %d・OnDrop %d・fetch %d", h.tab.Fetches(), h.drops.Load(), h.fetchCalls.Load())
		}
		h.probeStopped()
	})
}
