package bench

// 確かめる決まり：DB 設計書 7.7「`UnreadTab` の状態と出来事の表」（12 状態 × 12 出来事 = 144 マス。守る決まり U1〜U8）。
// 1 マス 1 本のテスト。テストの名前（サブテストの名前）は、表の番号 U-状態-出来事 そのまま。
//
// 時間では待たない。眠り（Sleep）・読み（fetch）・乱数（Rand）は差しかえ、テストが「過ぎた」「ctx で戻る」「成功」「失敗」を手で決める。
// 止める所はチャンネルで作る。見切りは testwait の After だけ（壊れたときに止まらなくなるのを防ぐ）。
//
// 【作り手に用意してほしい名前】
//   - UnreadTab の項目 gapHookForTest func(gap string)：鍵の外の隙間（WStart・WG）で、係が呼ぶテスト用の関数（nil なら何もしない）。
//     呼ぶ所は 2 つだけ。どちらも鍵の外：
//     "start" … 眠らない道（幅 0、または引いた d=0）で、最初の鍵を取る直前（WStart）。眠る道（d>0）では呼ばない
//     "again" … again を見た鍵を外した直後、次の鍵を取る直前（WG）
//     鍵を先に取って係を止める作りにしなかった理由：OnEvent も同じ鍵を取るので、テストが鍵を持ったままでは、
//     隙間の間に出来事（O1・C）を入れられないため。
//   - JitterOptions の型：Rand func(n int) int（幅 n を受け取り 0〜n-1 を返す。ここでは返した値は端に寄せられる前の値）、
//     Sleep func(ctx context.Context, d time.Duration) bool、OnDrop func()。
//
// 状態の見分け方（中の印は読まない）：眠っている・読んでいる・隙間で止まっている、を差しかえた部品が数える。
// again の有無は、そのあとの動き（打ち直しが 1 回あるか）で見分ける。

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 読み直す知らせと、読み直さない知らせ（web/src/unread/UnreadProvider.tsx と同じ 6 種類）。
var jtReload = []string{"message", "message_changed", "read", "channels", "members", "resync"}
var jtOther = []string{"typing", "presence", "", "message_deleted", "Read", " read", "reaction"}

func jtIsReload(ev string) bool {
	for _, r := range jtReload {
		if r == ev {
			return true
		}
	}
	return false
}

// jtMs は、n ミリ秒の長さを作る（time.Duration(…) の変換は使えないので、足していく）。
func jtMs(n int) time.Duration {
	var d time.Duration
	for i := 0; i < n; i++ {
		d += ms
	}
	return d
}

// 読み（fetch）の戻り方。
type jtKind int

const (
	jtFS jtKind = iota // 成功
	jtFF               // 失敗（4xx・5xx・期限切れ・通信）
	jtFC               // ctx の終わりで戻る
)

type jtSleepCall struct {
	d   time.Duration
	ret chan bool
}
type jtFetchCall struct{ ret chan jtKind }
type jtGapCall struct {
	name string
	rel  chan struct{}
}
type jtSeen struct {
	epoch int64
	drops int
}

// jtHarness は、1 つのタブを、差しかえた部品で動かすための入れもの。
type jtHarness struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	tab    *UnreadTab
	width  int

	sleepCh chan *jtSleepCall
	fetchCh chan *jtFetchCall
	gapCh   chan *jtGapCall

	// テストの流れ（1 本）だけが読み書きする。いま止まっている部品。
	curSleep *jtSleepCall
	curFetch *jtFetchCall
	curGap   *jtGapCall

	cancelled   atomic.Bool  // cancel を呼ぶ前に立てる（これ以降に始まる fetch は U6 違反）
	uncovered   atomic.Bool  // 受けた知らせのうち、まだ始まった読みに入っていないものがある
	active      atomic.Int64 // 眠り・読み・隙間で動いている部品の数（U1・U2：いつも 1 以下）
	sleepOut    atomic.Int64
	fetchOut    atomic.Int64
	gapOut      atomic.Int64
	sleepCalls  atomic.Int64
	fetchCalls  atomic.Int64
	randCalls   atomic.Int64
	drops       atomic.Int64
	fcAborted   atomic.Int64 // 「fetch の中で数える」打ち切り（読み中に切られた読み）
	noDropCount bool         // OnDrop を nil にした確かめ用：OnDrop の数は数えない
	liveEvents  atomic.Int64 // ctx が生きている間に受けた、読み直す知らせの数
	epoch       atomic.Int64 // 係の何代目か（係が動き出すたびにテストが進める）
	draw        atomic.Int64 // Rand が返す値

	mu           sync.Mutex
	dropsByEpoch map[int64]int
	retByEpoch   map[int64]int
	seen         []jtSeen
	wg           sync.WaitGroup
}

// jtNew は、幅 width のタブを作る。mod で、差しかえた部品をさらに替えられる（nil を入れる確かめ用）。
func jtNew(t *testing.T, width int, mod func(*JitterOptions)) *jtHarness {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &jtHarness{
		t: t, label: t.Name(), ctx: ctx, cancel: cancel, width: width,
		sleepCh: make(chan *jtSleepCall, 8), fetchCh: make(chan *jtFetchCall, 8), gapCh: make(chan *jtGapCall, 8),
		dropsByEpoch: map[int64]int{}, retByEpoch: map[int64]int{},
	}
	o := JitterOptions{WidthMs: width, Rand: h.rand, Sleep: h.sleep, OnDrop: h.onDrop}
	if mod != nil {
		mod(&o)
	}
	tab, err := NewUnreadTabJitter(ctx, h.fetch, o)
	if err != nil {
		t.Fatalf("NewUnreadTabJitter(幅 %d) がエラー: %v", width, err)
	}
	h.tab = tab
	tab.gapHookForTest = h.gap
	t.Cleanup(cancel)
	return h
}

func (h *jtHarness) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *jtHarness) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

// ---- 差しかえた部品（係の goroutine から呼ばれる）----

func (h *jtHarness) rand(n int) int {
	h.randCalls.Add(1)
	return int(h.draw.Load())
}

func (h *jtHarness) sleep(ctx context.Context, d time.Duration) bool {
	h.sleepCalls.Add(1)
	if n := h.active.Add(1); n != 1 {
		h.errf("U1：眠り・読みをする係が同時に %d 本", n)
	}
	// U7：眠る長さは 1〜幅−1 ms の整数（0 のときは眠りを呼ばない）。
	if d <= 0 || d%ms != 0 || d > jtMs(h.width-1) {
		h.errf("U7：眠る長さが範囲の外: %d ns（幅 %d ms）", int64(d), h.width)
	}
	call := &jtSleepCall{d: d, ret: make(chan bool, 1)}
	h.sleepOut.Add(1)
	h.sleepCh <- call
	var v bool
	select {
	case v = <-call.ret:
	case <-testwait.After():
		h.errf("眠りが放されなかった")
		v = true
	}
	h.sleepOut.Add(-1)
	h.active.Add(-1)
	if !v && ctx.Err() == nil {
		h.errf("眠りが、ctx が終わっていないのに false で戻った")
	}
	return v
}

func (h *jtHarness) fetch(ctx context.Context) error {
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
	call := &jtFetchCall{ret: make(chan jtKind, 1)}
	h.fetchOut.Add(1)
	h.fetchCh <- call
	var k jtKind
	select {
	case k = <-call.ret:
	case <-testwait.After():
		h.errf("fetch が放されなかった")
		k = jtFF
	}
	h.fetchOut.Add(-1)
	var err error
	switch k {
	case jtFF:
		err = errors.New("読み直しに失敗")
	case jtFC:
		if ctx == nil || ctx.Err() == nil {
			h.errf("fetch が、ctx が終わっていないのに ctx の終わりで戻った")
		}
		h.fcAborted.Add(1)
		if ctx != nil {
			err = ctx.Err()
		} else {
			err = context.Canceled
		}
	}
	h.active.Add(-1)
	return err
}

func (h *jtHarness) gap(name string) {
	if n := h.active.Add(1); n != 1 {
		h.errf("U1：隙間で、係が同時に %d 本", n)
	}
	call := &jtGapCall{name: name, rel: make(chan struct{})}
	h.gapOut.Add(1)
	h.gapCh <- call
	select {
	case <-call.rel:
	case <-testwait.After():
		h.errf("隙間が放されなかった")
	}
	h.gapOut.Add(-1)
	h.active.Add(-1)
}

func (h *jtHarness) onDrop() {
	h.drops.Add(1)
	ep := h.epoch.Load()
	h.mu.Lock()
	h.dropsByEpoch[ep]++
	n := h.dropsByEpoch[ep]
	ret := h.retByEpoch[ep]
	h.mu.Unlock()
	if n > 1 {
		h.errf("U4：OnDrop が 1 本の係の間に %d 回", n)
	}
	if ret > 0 {
		h.errf("U5：OnDrop の中なのに、Wait がもう返っている（係が止まっている）")
	}
	if !h.uncovered.Load() {
		h.errf("U4：始めなかった読みがないのに OnDrop が呼ばれた")
	}
}

// ---- テストの流れ（1 本）から呼ぶもの ----

// event は、知らせを 1 つ入れる。
func (h *jtHarness) event(ev string) {
	if jtIsReload(ev) && !h.cancelled.Load() {
		h.uncovered.Store(true)
		h.liveEvents.Add(1)
	}
	h.tab.OnEvent(ev)
}

// cancelTab は、止める合図（ctx の終わり）を出す。何度呼んでもよい。
func (h *jtHarness) cancelTab() {
	h.cancelled.Store(true)
	h.cancel()
}

func (h *jtHarness) setDraw(v int) { h.draw.Store(int64(v)) }

// retSleep は、止まっている眠りを戻す。false は ctx が終わっているときだけ（生きている間は断って false を返す）。
func (h *jtHarness) retSleep(v bool) bool {
	c := h.curSleep
	if c == nil {
		h.fatalf("戻す眠りがない")
	}
	if !v && h.ctx.Err() == nil {
		return false
	}
	h.curSleep = nil
	c.ret <- v
	return true
}

// retFetch は、止まっている fetch を戻す。ctx の終わりで戻る（jtFC）のは ctx が終わっているときだけ。
func (h *jtHarness) retFetch(k jtKind) bool {
	c := h.curFetch
	if c == nil {
		h.fatalf("戻す fetch がない")
	}
	if k == jtFC && h.ctx.Err() == nil {
		return false
	}
	h.curFetch = nil
	c.ret <- k
	return true
}

func (h *jtHarness) releaseGap() {
	g := h.curGap
	if g == nil {
		h.fatalf("放す隙間がない")
	}
	h.curGap = nil
	close(g.rel)
}

// next は、係が次に止まる所（または止まった）まで待ち、その名前を返す。
// "sleep"・"fetch"・"gapS"（WStart の隙間）・"gapA"（WG の隙間）・"stop"（係が止まった）。
func (h *jtHarness) next() string {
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
		switch c.name {
		case "start":
			return "gapS"
		case "again":
			return "gapA"
		}
		h.fatalf("知らない隙間 %q", c.name)
	case <-done:
		return "stop"
	case <-testwait.After():
		h.fatalf("係が次の所へ進まない")
	}
	return ""
}

// assertKind は、いま係が kind の所にいることを、差しかえた部品の数で確かめる。
func (h *jtHarness) assertKind(kind string) {
	h.t.Helper()
	s, f, g := h.sleepOut.Load(), h.fetchOut.Load(), h.gapOut.Load()
	ok := false
	switch kind {
	case "stop":
		ok = s == 0 && f == 0 && g == 0 && h.curSleep == nil && h.curFetch == nil && h.curGap == nil
	case "sleep":
		ok = s == 1 && f == 0 && g == 0 && h.curSleep != nil
	case "fetch":
		ok = s == 0 && f == 1 && g == 0 && h.curFetch != nil
	case "gapS":
		ok = s == 0 && f == 0 && g == 1 && h.curGap != nil && h.curGap.name == "start"
	case "gapA":
		ok = s == 0 && f == 0 && g == 1 && h.curGap != nil && h.curGap.name == "again"
	}
	if !ok {
		h.errf("係が %s の所にいるはずが、眠り %d・読み %d・隙間 %d", kind, s, f, g)
	}
}

// drain は、止まっている部品を、決めた方針で全部放して係を止める。
// 方針：隙間は放す・眠りは（ctx が生きていれば）過ぎた／（終わっていれば）ctx の終わり・読みは成功／ctx の終わり。
func (h *jtHarness) drain() {
	for {
		switch {
		case h.curGap != nil:
			h.releaseGap()
		case h.curSleep != nil:
			if !h.retSleep(h.ctx.Err() == nil) {
				h.fatalf("drain：眠りを戻せない")
			}
		case h.curFetch != nil:
			k := jtFS
			if h.ctx.Err() != nil {
				k = jtFC
			}
			if !h.retFetch(k) {
				h.fatalf("drain：fetch を戻せない")
			}
		default:
			return
		}
		if h.next() == "stop" {
			return
		}
	}
}

// spawnWaiters は、Wait を n 人が同時に呼ぶ。係の 1 回分（epoch）の中で、Wait が OnDrop より先に返らないことも見る。
func (h *jtHarness) spawnWaiters(n int) {
	for i := 0; i < n; i++ {
		ep := h.epoch.Load()
		h.wg.Add(1)
		go func() {
			defer h.wg.Done()
			h.tab.Wait()
			h.mu.Lock()
			h.retByEpoch[ep]++
			h.seen = append(h.seen, jtSeen{epoch: ep, drops: h.dropsByEpoch[ep]})
			h.mu.Unlock()
		}()
	}
}

// waitWaiters は、spawnWaiters で呼んだ Wait が全部返るのを待つ。U5：返った時点の OnDrop の数が、その係の最後の数と同じ。
func (h *jtHarness) waitWaiters() {
	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		h.fatalf("Wait が返らない")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.seen {
		if s.drops != h.dropsByEpoch[s.epoch] {
			h.errf("U5：Wait が返った時点の OnDrop は %d 回、そのあと %d 回になった", s.drops, h.dropsByEpoch[s.epoch])
		}
	}
	h.seen = nil
}

// waitTab は、見切りつきで Wait を呼ぶ。
func (h *jtHarness) waitTab() {
	done := make(chan struct{})
	go func() { h.tab.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		h.fatalf("Wait が返らない")
	}
}

// u3 は、U3（止める合図の前に受けた知らせは、読みに入るか、打ち切りに 1 回数えられるか）を、止まったあとに確かめる。
func (h *jtHarness) u3() {
	h.t.Helper()
	if !h.uncovered.Load() {
		return
	}
	if !h.cancelled.Load() {
		h.errf("U3：ctx が生きているのに、読みに入らなかった知らせが残ったまま止まった")
	} else if h.drops.Load() == 0 && !h.noDropCount {
		h.errf("U3：止める合図の前に受けた知らせが、読みにも打ち切りにも数えられずに消えた")
	}
}

// finish は、共通の仕上げの確かめ：Wait が全部返る・U3・数が全部合う・読みは知らせより多くならない・
// 止めたあとに知らせを入れても、何も変わらない（U6・U8）。
func (h *jtHarness) finish() {
	h.t.Helper()
	h.waitWaiters()
	h.u3()
	if h.tab.Fetches() != int(h.fetchCalls.Load()) {
		h.errf("Fetches %d と fetch の回数 %d が合わない", h.tab.Fetches(), h.fetchCalls.Load())
	}
	if int64(h.tab.Fetches()) > h.liveEvents.Load() {
		h.errf("読み %d 回が、知らせ %d 個より多い", h.tab.Fetches(), h.liveEvents.Load())
	}
	h.cancelTab()
	f0, c0, s0, d0, a0 := h.tab.Fetches(), h.fetchCalls.Load(), h.sleepCalls.Load(), h.drops.Load(), h.fcAborted.Load()
	for _, ev := range jtReload {
		h.event(ev)
	}
	h.waitTab()
	h.waitTab()
	if h.tab.Fetches() != f0 || h.fetchCalls.Load() != c0 || h.sleepCalls.Load() != s0 || h.drops.Load() != d0 || h.fcAborted.Load() != a0 {
		h.errf("U6・U8：止めたあとに数が変わった（Fetches %d→%d・fetch %d→%d・眠り %d→%d・OnDrop %d→%d・打ち切り %d→%d）",
			f0, h.tab.Fetches(), c0, h.fetchCalls.Load(), s0, h.sleepCalls.Load(), d0, h.drops.Load(), a0, h.fcAborted.Load())
	}
	h.assertKind("stop")
}

// ---- 表 ----

var jtStates = []string{"W0", "WStart", "WS", "WR", "WRa", "WG", "WStartx", "WSx", "WRx", "WRax", "WGx", "WD"}
var jtEvents = []string{"O1p", "O1z", "O3", "S", "Sc", "L", "C", "FS", "FF", "FC", "Wt", "Fc"}

// jtHappens は、表で「起きない」ではないマス（○）の出来事。ここにないマスは「起きない」で、理由を確かめる。
var jtHappens = map[string][]string{
	"W0":      {"O1p", "O1z", "O3", "C", "Wt", "Fc"},
	"WStart":  {"O1p", "O1z", "O3", "L", "C", "Wt", "Fc"},
	"WS":      {"O1p", "O1z", "O3", "S", "C", "Wt", "Fc"},
	"WR":      {"O1p", "O1z", "O3", "C", "FS", "FF", "Wt", "Fc"},
	"WRa":     {"O1p", "O1z", "O3", "C", "FS", "FF", "Wt", "Fc"},
	"WG":      {"O1p", "O1z", "O3", "L", "C", "Wt", "Fc"},
	"WStartx": {"O1p", "O1z", "O3", "L", "C", "Wt", "Fc"},
	"WSx":     {"O1p", "O1z", "O3", "S", "Sc", "C", "Wt", "Fc"},
	"WRx":     {"O1p", "O1z", "O3", "C", "FS", "FF", "FC", "Wt", "Fc"},
	"WRax":    {"O1p", "O1z", "O3", "C", "FS", "FF", "FC", "Wt", "Fc"},
	"WGx":     {"O1p", "O1z", "O3", "L", "C", "Wt", "Fc"},
	"WD":      {"O1p", "O1z", "O3", "C", "Wt", "Fc"},
}

// jtW は、出来事を入れた直後の姿と、あとは全部放したときの最後の数。
type jtW struct {
	kind    string // 直後に係がいる所
	fetches int    // 直後の Fetches
	drops   int    // 直後の OnDrop の数
	fin     jtFin
}

// jtFin は、全部放して止めたあとの数（fetch の回数は Fetches と同じ）。
type jtFin struct{ fetches, drops, fcAborted int }

var jtStKind = map[string]string{
	"W0": "stop", "WStart": "gapS", "WS": "sleep", "WR": "fetch", "WRa": "fetch", "WG": "gapA",
	"WStartx": "gapS", "WSx": "sleep", "WRx": "fetch", "WRax": "fetch", "WGx": "gapA", "WD": "stop",
}
var jtStFetches = map[string]int{
	"W0": 0, "WStart": 0, "WS": 0, "WR": 1, "WRa": 1, "WG": 1, "WStartx": 0, "WSx": 0, "WRx": 1, "WRax": 1, "WGx": 1, "WD": 0,
}

// jtBase は、出来事を入れずに、そのまま全部放したときの最後の数。
var jtBase = map[string]jtFin{
	"W0": {0, 0, 0}, "WStart": {1, 0, 0}, "WS": {1, 0, 0}, "WR": {1, 0, 0}, "WRa": {2, 0, 0}, "WG": {2, 0, 0},
	"WStartx": {0, 1, 0}, "WSx": {0, 1, 0}, "WRx": {1, 0, 1}, "WRax": {1, 1, 1}, "WGx": {1, 1, 0}, "WD": {0, 0, 0},
}

// jtOver は、基本（姿も数も変わらない）とちがうマス。表の「結果」の列を 1 マスずつ写した。
var jtOver = map[string]jtW{
	"W0-O1p": {"sleep", 0, 0, jtFin{1, 0, 0}},
	"W0-O1z": {"gapS", 0, 0, jtFin{1, 0, 0}},

	"WStart-L": {"fetch", 1, 0, jtFin{1, 0, 0}},
	"WStart-C": {"gapS", 0, 0, jtFin{0, 1, 0}},

	"WS-S": {"fetch", 1, 0, jtFin{1, 0, 0}},
	"WS-C": {"sleep", 0, 0, jtFin{0, 1, 0}},

	"WR-O1p": {"fetch", 1, 0, jtFin{2, 0, 0}},
	"WR-O1z": {"fetch", 1, 0, jtFin{2, 0, 0}},
	"WR-C":   {"fetch", 1, 0, jtFin{1, 0, 1}},
	"WR-FS":  {"stop", 1, 0, jtFin{1, 0, 0}},
	"WR-FF":  {"stop", 1, 0, jtFin{1, 0, 0}},

	"WRa-C":  {"fetch", 1, 0, jtFin{1, 1, 1}},
	"WRa-FS": {"gapA", 1, 0, jtFin{2, 0, 0}},
	"WRa-FF": {"gapA", 1, 0, jtFin{2, 0, 0}},

	"WG-L": {"fetch", 2, 0, jtFin{2, 0, 0}},
	"WG-C": {"gapA", 1, 0, jtFin{1, 1, 0}},

	"WStartx-L": {"stop", 0, 1, jtFin{0, 1, 0}},

	"WSx-S":  {"stop", 0, 1, jtFin{0, 1, 0}},
	"WSx-Sc": {"stop", 0, 1, jtFin{0, 1, 0}},

	"WRx-FS": {"stop", 1, 0, jtFin{1, 0, 0}},
	"WRx-FF": {"stop", 1, 0, jtFin{1, 0, 0}},
	"WRx-FC": {"stop", 1, 0, jtFin{1, 0, 1}},

	"WRax-FS": {"stop", 1, 1, jtFin{1, 1, 0}},
	"WRax-FF": {"stop", 1, 1, jtFin{1, 1, 0}},
	"WRax-FC": {"stop", 1, 1, jtFin{1, 1, 1}},

	"WGx-L": {"stop", 1, 1, jtFin{1, 1, 0}},
}

func jtWant(state, ev string) jtW {
	if w, ok := jtOver[state+"-"+ev]; ok {
		return w
	}
	return jtW{kind: jtStKind[state], fetches: jtStFetches[state], drops: 0, fin: jtBase[state]}
}

// reach は、タブを状態 state にする（差しかえた部品を使って、決まった所で止める）。
func (h *jtHarness) reach(state string) {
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
		if h.curSleep.d != jtMs(7) {
			h.errf("U7：引いた 7 ms で眠るはずが %d ns", int64(h.curSleep.d))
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
		h.retFetch(jtFS)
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
	// 着いた状態の姿を、部品の数で確かめる。
	h.assertKind(jtStKind[state])
	if state == "WD" || state == "W0" {
		return
	}
	if h.tab.Fetches() != jtStFetches[state] {
		h.errf("状態 %s の Fetches が %d（表では %d）", state, h.tab.Fetches(), jtStFetches[state])
	}
}

// TestUnreadTabJitter_StateEventTable は、表の 144 マスを、1 マス 1 本のサブテストで確かめる。
func TestUnreadTabJitter_StateEventTable(t *testing.T) {
	n := 0
	for _, state := range jtStates {
		happens := map[string]bool{}
		for _, e := range jtHappens[state] {
			happens[e] = true
		}
		for _, ev := range jtEvents {
			n++
			name := "U-" + state + "-" + ev
			t.Run(name, func(t *testing.T) {
				h := jtNew(t, 50, nil)
				h.label = name
				h.reach(state)
				if happens[ev] {
					h.runCell(state, ev)
				} else {
					h.runImpossible(state, ev)
				}
				h.finish()
			})
		}
	}
	if n != 144 {
		t.Fatalf("表は 144 マスのはずが %d マス", n)
	}
}

// runCell は、○のマス：出来事を入れて、直後の姿と、あとの数を確かめる。
func (h *jtHarness) runCell(state, ev string) {
	h.t.Helper()
	w := jtWant(state, ev)
	moved := false
	must := func(ok bool) {
		h.t.Helper()
		if !ok {
			h.fatalf("出来事 %s を入れられない", ev)
		}
	}
	switch ev {
	case "O1p": // 引いた d>0
		h.setDraw(9)
		h.event("message")
		moved = state == "W0"
	case "O1z": // 引いた d=0
		h.setDraw(0)
		h.event("read")
		moved = state == "W0"
	case "O3":
		h.event("typing")
	case "S":
		must(h.retSleep(true))
		moved = true
	case "Sc":
		must(h.retSleep(false))
		moved = true
	case "L":
		h.releaseGap()
		moved = true
	case "C":
		h.cancelTab()
		h.cancelTab() // cancel をもう一度呼んでも何も変わらない
	case "FS":
		must(h.retFetch(jtFS))
		moved = true
	case "FF":
		must(h.retFetch(jtFF))
		moved = true
	case "FC":
		must(h.retFetch(jtFC))
		moved = true
	case "Wt":
		h.spawnWaiters(3)
	case "Fc":
		if got := h.tab.Fetches(); got != jtStFetches[state] {
			h.errf("Fetches が %d（今の数 %d のはず）", got, jtStFetches[state])
		}
	default:
		h.fatalf("知らない出来事 %s", ev)
	}
	if moved {
		if got := h.next(); got != w.kind {
			h.errf("直後は %s のはずが %s", w.kind, got)
		}
		if state == "W0" && ev == "O1p" && h.curSleep != nil && h.curSleep.d != jtMs(9) {
			h.errf("U7：引いた 9 ms で眠るはずが %d ns", int64(h.curSleep.d))
		}
	} else {
		h.assertKind(w.kind)
	}
	if got := h.tab.Fetches(); got != w.fetches {
		h.errf("直後の Fetches が %d（%d のはず）", got, w.fetches)
	}
	if got := int(h.drops.Load()); got != w.drops {
		h.errf("直後の OnDrop が %d 回（%d 回のはず）", got, w.drops)
	}
	if ev == "Wt" && (state == "W0" || state == "WD") {
		h.waitWaiters() // 止まっているので、すぐ返る
	}
	h.drain()
	fin := jtFin{fetches: h.tab.Fetches(), drops: int(h.drops.Load()), fcAborted: int(h.fcAborted.Load())}
	if fin != w.fin {
		h.errf("全部放したあとの数（Fetches・OnDrop・打ち切り）が %+v（%+v のはず）", fin, w.fin)
	}
	if int(h.fetchCalls.Load()) != w.fin.fetches {
		h.errf("fetch の回数が %d（%d のはず）", h.fetchCalls.Load(), w.fin.fetches)
	}
}

// runImpossible は、「起きない」マス：理由が、いまの状態で本当に成り立っていることを確かめる。
func (h *jtHarness) runImpossible(state, ev string) {
	h.t.Helper()
	switch ev {
	case "S", "Sc":
		if state == "WS" { // Sc：ctx が生きている間、眠りは「ctx の終わり」で戻らない
			if h.retSleep(false) {
				h.errf("ctx が生きているのに、眠りを false で戻せてしまった")
			}
		} else { // 眠りは最初の読みの前に 1 回だけ、しかも d>0 のときだけ。この状態では眠っていない
			if h.sleepOut.Load() != 0 || h.curSleep != nil || h.sleepCalls.Load() != 0 {
				h.errf("この状態では眠っていないはずが、眠りがある（呼んだ数 %d）", h.sleepCalls.Load())
			}
		}
	case "L":
		// 係は鍵の外の隙間にいない／係がいない。
		if h.gapOut.Load() != 0 || h.curGap != nil {
			h.errf("隙間にいないはずが、係が隙間で止まっている")
		}
	case "FS", "FF":
		if h.fetchOut.Load() != 0 || h.curFetch != nil {
			h.errf("fetch が走っていないはずが、走っている")
		}
	case "FC":
		if state == "WR" || state == "WRa" { // ctx が生きている間、fetch は ctx の終わりでは戻らない
			if h.retFetch(jtFC) {
				h.errf("ctx が生きているのに、fetch を ctx の終わりで戻せてしまった")
			}
		} else if h.fetchOut.Load() != 0 || h.curFetch != nil {
			h.errf("fetch が走っていないはずが、走っている")
		}
	default:
		h.fatalf("出来事 %s は「起きない」マスを持たない", ev)
	}
	// 確かめただけで、状態は変わらない。そのまま全部放して、基本の数になる。
	h.assertKind(jtStKind[state])
	h.drain()
	fin := jtFin{fetches: h.tab.Fetches(), drops: int(h.drops.Load()), fcAborted: int(h.fcAborted.Load())}
	if fin != jtBase[state] {
		h.errf("全部放したあとの数が %+v（%+v のはず）", fin, jtBase[state])
	}
}
