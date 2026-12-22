package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 C（名簿 `RosterTab`。画面の roster.tsx:98-140）。
// 1 マス 1 本。テストの名前は C-状態-出来事（状態：R0・R1・R2・R2w・RD。出来事：resync・E19・FS・FF・C・Wt）。
// 100 人ずつ順に読む形（X4）・名簿どうしは並んでよい（N1 の例外）・止める合図の `OnDrop` も確かめる。
//
// 時間では待たない。0ms の待ち（`RosterOptions.After0`）は差しかえ、テストが「待ちが終わった」を手で起こす。
// 読み（fetch）と時計（Now）も差しかえる。見切りは testwait.After だけ。
//
// 【読みとった前提】
//   - `After0(f)` は、待ちが終わったときに呼ぶ関数 f を受け取る（テストは別の流れで f を呼ぶ＝time.AfterFunc と同じ）。
//   - `OnDrop` の数は、止める合図のあと `Wait()` が返った時点で足されている（UnreadTab の U5 と同じ読み方）。
//   - 1 回目の resync で pending に入るのは、作るときに渡した ids の全部（その順）。
//   - 「止める合図で、始めなかった残りの 100 人」は OnDrop を 1 回数える、と読んだ（表 C の R2・C の「打ち切った +1」）。
//     設計書は OnDrop と書いておらず、読みが 1 ページだけのときは数えない（残りがない）と読んだ。

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

type rsCall struct {
	c     context.Context
	ids   []int64
	since time.Time
	ret   chan error
}
type rsTimer struct{ f func() }

// rsH は、1 つの RosterTab を、差しかえた部品で動かすための入れもの。
type rsH struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	tab    *RosterTab
	ids    []int64
	nowNs  atomic.Int64
	calls  chan *rsCall
	drops  atomic.Int64

	mu     sync.Mutex
	timers []*rsTimer
	wg     sync.WaitGroup
}

// rsRange は、番号 a+1〜b（a 件目の次から b 件目）の並び。
func rsRange(a, b int) []int64 {
	var out []int64
	for i := a; i < b; i++ {
		out = append(out, int64(i+1))
	}
	return out
}

func rsSame(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// rsNew は、n 人を覚えている名簿を作る。
func rsNew(t *testing.T, n int) *rsH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &rsH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, ids: rsRange(0, n), calls: make(chan *rsCall, 64)}
	h.tab = NewRosterTab(ctx, h.ids, h.fetch, RosterOptions{
		After0: h.after0,
		Now:    func() time.Time { return at(h.nowNs.Load()) },
		OnDrop: func() { h.drops.Add(1) },
	})
	t.Cleanup(cancel)
	return h
}

func (h *rsH) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *rsH) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

func (h *rsH) after0(f func()) {
	h.mu.Lock()
	h.timers = append(h.timers, &rsTimer{f: f})
	h.mu.Unlock()
}

func (h *rsH) fetch(c context.Context, ids []int64) error {
	call := &rsCall{c: c, ids: append([]int64(nil), ids...), since: RosterSince(c), ret: make(chan error, 1)}
	h.calls <- call
	var err error
	select {
	case err = <-call.ret:
	case <-testwait.After():
		h.errf("fetch が放されなかった")
	}
	return err
}

func (h *rsH) timerCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.timers)
}

// resync は、時刻 ns に resync を 1 つ入れる。
func (h *rsH) resync(ns int64) {
	h.nowNs.Store(ns)
	h.tab.OnResync()
}

// fire は、i 番目の 0ms の待ちが終わったことにする（time.AfterFunc と同じに、別の流れで f を呼ぶ）。
func (h *rsH) fire(i int) {
	h.t.Helper()
	h.mu.Lock()
	if i >= len(h.timers) {
		h.mu.Unlock()
		h.fatalf("%d 番目の待ちがない（待ちは %d 個）", i, len(h.timers))
	}
	f := h.timers[i].f
	h.mu.Unlock()
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		f()
	}()
}

func (h *rsH) call() *rsCall {
	h.t.Helper()
	select {
	case c := <-h.calls:
		return c
	case <-testwait.After():
		h.fatalf("読みが始まらない")
	}
	return nil
}

// noCall は、新しい読みが始まっていないことと、flush を始めた数を確かめる。
func (h *rsH) noCall(wantFlushes int) {
	h.t.Helper()
	if got := h.tab.Flushes(); got != wantFlushes {
		h.errf("Flushes が %d（%d のはず）", got, wantFlushes)
	}
	select {
	case c := <-h.calls:
		h.errf("新しい読みが始まった（ids %d 人）", len(c.ids))
		h.calls <- c
	default:
	}
}

func (h *rsH) ret(c *rsCall, err error) { c.ret <- err }

// wait は、Wait を見切りつきで呼び、fire で動かした流れも終わるのを待つ。
func (h *rsH) wait() {
	h.t.Helper()
	l70Within(h.t, "RosterTab.Wait", h.tab.Wait)
	l70Within(h.t, "待ちの流れ", h.wg.Wait)
}

func (h *rsH) wantIDs(c *rsCall, want []int64, what string) {
	h.t.Helper()
	if !rsSame(c.ids, want) {
		h.errf("%s：ids が %d 人（先頭 %v）。%d 人（先頭 %v）のはず", what, len(c.ids), headIDs(c.ids), len(want), headIDs(want))
	}
}

func headIDs(v []int64) []int64 {
	if len(v) > 3 {
		return v[:3]
	}
	return v
}

func (h *rsH) wantSince(c *rsCall, ns int64, what string) {
	h.t.Helper()
	if !c.since.Equal(at(ns)) {
		h.errf("%s：RosterSince が %v（at(%d) のはず）", what, c.since, ns)
	}
}

// ---- 状態を作る ----

// toR1 は、resync（時刻 10）で R1 にする。
func (h *rsH) toR1() {
	h.t.Helper()
	h.resync(10)
	if h.timerCount() != 1 {
		h.fatalf("R1 に着く途中：0ms の待ちが 1 つのはずが %d 個", h.timerCount())
	}
	h.noCall(0)
}

// toR2 は、R1 から待ちが終わって、1 ページ目を打っている形（R2）にする。1 ページ目の読みを返す。
func (h *rsH) toR2() *rsCall {
	h.t.Helper()
	h.toR1()
	h.fire(0)
	return h.call()
}

// toR2w は、R2 で resync（時刻 20）が来て、待ちがもう 1 つある形にする。
func (h *rsH) toR2w() *rsCall {
	h.t.Helper()
	c := h.toR2()
	h.resync(20)
	if h.timerCount() != 2 {
		h.fatalf("R2w に着く途中：待ちが 2 つのはずが %d 個", h.timerCount())
	}
	return c
}

// ---- 表 C：R0 ----

func TestRosterTab_R0(t *testing.T) {
	t.Run("C-R0-resync", func(t *testing.T) {
		h := rsNew(t, 3)
		h.resync(10)
		if h.timerCount() != 1 {
			h.errf("0ms の待ちが 1 つ置かれるはずが %d 個", h.timerCount())
		}
		h.noCall(0) // 待ちが終わるまで打たない
		h.fire(0)   // R1 になっていて、起点は at(10)
		c := h.call()
		h.wantSince(c, 10, "起点")
		h.wantIDs(c, h.ids, "覚えた人")
		h.ret(c, nil)
		h.wait()
	})
	t.Run("C-R0-E19", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：待ちがない
		if h.timerCount() != 0 {
			h.errf("待ちがないはずが %d 個ある", h.timerCount())
		}
		h.noCall(0)
	})
	t.Run("C-R0-FS", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：読んでいない
		h.noCall(0)
	})
	t.Run("C-R0-FF", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：読んでいない
		h.noCall(0)
	})
	t.Run("C-R0-C", func(t *testing.T) {
		h := rsNew(t, 3)
		h.cancel() // → RD
		h.wait()
		h.resync(10)
		if h.timerCount() != 0 {
			h.errf("止めたあとの resync で待ちが置かれた（%d 個）", h.timerCount())
		}
		h.noCall(0)
		if h.drops.Load() != 0 {
			h.errf("何も始めていないのに OnDrop が %d 回", h.drops.Load())
		}
	})
	t.Run("C-R0-Wt", func(t *testing.T) {
		h := rsNew(t, 3)
		h.wait() // すぐ返る
	})
}

// ---- 表 C：R1 ----

func TestRosterTab_R1(t *testing.T) {
	t.Run("C-R1-resync", func(t *testing.T) {
		h := rsNew(t, 3)
		h.toR1()
		h.resync(20) // pending に足すだけ（待ちは 1 つ。起点は早いほう）
		if h.timerCount() != 1 {
			h.errf("待ちは 1 つのままのはずが %d 個", h.timerCount())
		}
		h.noCall(0)
		h.fire(0)
		c := h.call()
		h.wantSince(c, 10, "起点は早いほう")
		h.ret(c, nil)
		h.wait()
		h.noCall(1)
	})
	t.Run("C-R1-E19", func(t *testing.T) {
		h := rsNew(t, 250)
		h.toR1()
		h.fire(0) // flush を始める（pending を取って空に、100 人ずつ順に打つ）→ R2
		c := h.call()
		h.wantIDs(c, rsRange(0, 100), "1 ページ目")
		h.wantSince(c, 10, "起点")
		if h.tab.Flushes() != 1 {
			h.errf("Flushes が %d（1 のはず）", h.tab.Flushes())
		}
		h.ret(c, nil)
		c2 := h.call()
		h.wantIDs(c2, rsRange(100, 200), "2 ページ目")
		h.ret(c2, nil)
		c3 := h.call()
		h.wantIDs(c3, rsRange(200, 250), "3 ページ目")
		h.ret(c3, nil)
		h.wait()
		h.noCall(1)
	})
	t.Run("C-R1-FS", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：読んでいない
		h.toR1()
		h.noCall(0)
	})
	t.Run("C-R1-FF", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：読んでいない
		h.toR1()
		h.noCall(0)
	})
	t.Run("C-R1-C", func(t *testing.T) {
		h := rsNew(t, 3)
		h.toR1()
		h.cancel() // 待ちをやめ、打ち切った +1（始めなかった flush）→ RD
		h.wait()
		if h.drops.Load() != 1 {
			h.errf("始めなかった flush の OnDrop が %d 回（1 回のはず）", h.drops.Load())
		}
		h.fire(0) // 待ちが終わった合図が遅れて来ても、読みを始めない
		h.wait()
		h.noCall(0)
	})
	t.Run("C-R1-Wt", func(t *testing.T) {
		h := rsNew(t, 3)
		h.toR1()
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.fire(0)
		c := h.call()
		h.ret(c, nil)
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("待ちが終わり flush が終わったのに Wait が返らない")
		}
		h.wait()
	})
}

// ---- 表 C：R2 ----

func TestRosterTab_R2(t *testing.T) {
	t.Run("C-R2-resync", func(t *testing.T) {
		h := rsNew(t, 3)
		c := h.toR2()
		h.resync(20) // 画面は flush 中を見ない：pending に足し、0ms の待ちを置く → R2w
		if h.timerCount() != 2 {
			h.errf("flush 中でも次の待ちを置くはずが、待ちは %d 個", h.timerCount())
		}
		h.noCall(1)
		h.ret(c, nil)
		h.fire(1)
		c2 := h.call()
		h.wantSince(c2, 20, "2 本目の起点")
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("C-R2-E19", func(t *testing.T) {
		h := rsNew(t, 3) // 起きない：flush 中は待ちがない（待ちは R1 と R2w にだけある）
		c := h.toR2()
		if h.timerCount() != 1 {
			h.errf("R2 では新しい待ちがないはずが、待ちは %d 個", h.timerCount())
		}
		h.noCall(1)
		h.ret(c, nil)
		h.wait()
	})
	t.Run("C-R2-FS", func(t *testing.T) {
		h := rsNew(t, 250)
		c := h.toR2()
		h.ret(c, nil) // 次の 100 人があれば打つ。なければ速さを数える → R0
		c2 := h.call()
		h.wantIDs(c2, rsRange(100, 200), "次の 100 人")
		h.ret(c2, nil)
		c3 := h.call()
		h.wantIDs(c3, rsRange(200, 250), "最後の 50 人")
		h.ret(c3, nil)
		h.wait()
		h.noCall(1)
		// R0 に戻っている：新しい resync で、また待ちが置かれる。
		h.resync(30)
		if h.timerCount() != 2 {
			h.errf("flush が終わったあと、resync で待ちが置かれない（待ち %d 個）", h.timerCount())
		}
	})
	t.Run("C-R2-FF", func(t *testing.T) {
		h := rsNew(t, 250)
		c := h.toR2()
		h.ret(c, errLtFail) // 失敗を数える。画面の聞き直しはまねない（K12）。残りの 100 人も打つ
		c2 := h.call()
		h.wantIDs(c2, rsRange(100, 200), "失敗のあとの次の 100 人")
		h.ret(c2, errLtFail)
		c3 := h.call()
		h.wantIDs(c3, rsRange(200, 250), "失敗のあとの最後の 50 人")
		h.ret(c3, nil)
		h.wait()
		h.noCall(1) // 聞き直さない
	})
	t.Run("C-R2-C", func(t *testing.T) {
		// 3 ページのうち 1 ページ目を打っている途中で止める：その読みの ctx をやめ、残りの 100 人は打たない（打ち切った +1）→ RD。
		h := rsNew(t, 250)
		c := h.toR2()
		h.cancel()
		if c.c.Err() == nil {
			h.errf("止める合図で、打っている読みの ctx が終わらない")
		}
		h.ret(c, c.c.Err())
		h.wait()
		h.noCall(1)
		if h.drops.Load() != 1 {
			h.errf("打たなかった残りの 100 人の打ち切りが OnDrop %d 回（1 回のはず）", h.drops.Load())
		}
	})
	t.Run("C-R2-C/1ページだけ", func(t *testing.T) {
		h := rsNew(t, 3)
		c := h.toR2()
		h.cancel()
		h.ret(c, c.c.Err())
		h.wait()
		h.noCall(1)
		if h.drops.Load() != 0 {
			h.errf("残りがないのに OnDrop が %d 回", h.drops.Load())
		}
	})
	t.Run("C-R2-Wt", func(t *testing.T) {
		h := rsNew(t, 3)
		c := h.toR2()
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.ret(c, nil)
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("flush が終わったのに Wait が返らない")
		}
		h.wait()
	})
}

// ---- 表 C：R2w ----

func TestRosterTab_R2w(t *testing.T) {
	t.Run("C-R2w-resync", func(t *testing.T) {
		h := rsNew(t, 3)
		c := h.toR2w()
		h.resync(30) // pending に足す → R2w（待ちは 1 つのまま）
		if h.timerCount() != 2 {
			h.errf("R2w での resync で待ちが増えた（%d 個）", h.timerCount())
		}
		h.noCall(1)
		h.ret(c, nil)
		h.fire(1)
		c2 := h.call()
		h.wantSince(c2, 20, "2 本目の起点（待ちを置いた resync の時刻）")
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("C-R2w-E19", func(t *testing.T) {
		h := rsNew(t, 3)
		c1 := h.toR2w()
		h.fire(1) // 2 本目の flush を始める（並ぶ）→ R2（本数 2）
		c2 := h.call()
		h.wantIDs(c2, h.ids, "2 本目")
		h.wantSince(c2, 20, "2 本目の起点")
		if h.tab.Flushes() != 2 {
			h.errf("Flushes が %d（2 のはず）", h.tab.Flushes())
		}
		// 1 本目はまだ返事待ち：並んで走っている。
		h.ret(c2, nil)
		h.ret(c1, nil)
		h.wait()
	})
	t.Run("C-R2w-FS", func(t *testing.T) {
		h := rsNew(t, 250)
		c := h.toR2w()
		h.ret(c, nil) // 1 本目を進める
		c2 := h.call()
		h.wantIDs(c2, rsRange(100, 200), "1 本目の次の 100 人")
		if h.tab.Flushes() != 1 {
			h.errf("1 本目を進めただけで Flushes が %d", h.tab.Flushes())
		}
		h.ret(c2, nil)
		c3 := h.call()
		h.ret(c3, nil)
		h.fire(1)
		c4 := h.call()
		h.wantIDs(c4, rsRange(0, 100), "2 本目の 1 ページ目")
		h.ret(c4, nil)
		c5 := h.call()
		h.ret(c5, nil)
		c6 := h.call()
		h.ret(c6, nil)
		h.wait()
	})
	t.Run("C-R2w-FF", func(t *testing.T) {
		h := rsNew(t, 250)
		c := h.toR2w()
		h.ret(c, errLtFail) // 同上：失敗を数え、残りの 100 人も打つ
		c2 := h.call()
		h.wantIDs(c2, rsRange(100, 200), "失敗のあとの次の 100 人")
		h.ret(c2, nil)
		c3 := h.call()
		h.ret(c3, nil)
		h.fire(1)
		c4 := h.call()
		h.ret(c4, nil)
		c5 := h.call()
		h.ret(c5, nil)
		c6 := h.call()
		h.ret(c6, nil)
		h.wait()
	})
	t.Run("C-R2w-C", func(t *testing.T) {
		h := rsNew(t, 3)
		c := h.toR2w()
		h.cancel() // 待ちをやめ（始めなかった 2 本目＝打ち切った +1）、1 本目は R2 の C と同じ → RD
		h.ret(c, c.c.Err())
		h.wait()
		if h.drops.Load() != 1 {
			h.errf("始めなかった 2 本目の OnDrop が %d 回（1 回のはず）", h.drops.Load())
		}
		h.fire(1) // 遅れて来た待ちの終わり：読みを始めない
		h.wait()
		h.noCall(1)
	})
	t.Run("C-R2w-Wt", func(t *testing.T) {
		h := rsNew(t, 3)
		c1 := h.toR2w()
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.fire(1)
		c2 := h.call()
		h.ret(c1, nil)
		h.ret(c2, nil)
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("全部終わったのに Wait が返らない")
		}
		h.wait()
	})
}

// ---- 表 C：RD ----

// rsRD は、R2 の途中で止める合図を出した形（RD。止める前に打っていた読みの返事待ち）を作る。
func rsRD(t *testing.T) (*rsH, *rsCall) {
	h := rsNew(t, 250)
	c := h.toR2()
	h.cancel()
	return h, c
}

func TestRosterTab_RD(t *testing.T) {
	t.Run("C-RD-resync", func(t *testing.T) {
		h, c := rsRD(t)
		before := h.timerCount()
		h.resync(40)
		if h.timerCount() != before {
			h.errf("止めたあとの resync で待ちが置かれた")
		}
		h.ret(c, c.c.Err())
		h.wait()
		h.noCall(1)
	})
	t.Run("C-RD-E19", func(t *testing.T) {
		h, c := rsRD(t) // 起きない：C で待ちをやめた。遅れて来ても読みを始めない
		h.fire(0)
		h.ret(c, c.c.Err())
		h.wait()
		h.noCall(1)
	})
	t.Run("C-RD-FS", func(t *testing.T) {
		h, c := rsRD(t)
		h.ret(c, nil) // C の前に打っていた読みの返事：数える（成功でも、次の 100 人は打たない）
		h.wait()
		h.noCall(1)
	})
	t.Run("C-RD-FF", func(t *testing.T) {
		h, c := rsRD(t)
		h.ret(c, errLtFail)
		h.wait()
		h.noCall(1)
	})
	t.Run("C-RD-C", func(t *testing.T) {
		h, c := rsRD(t)
		h.cancel()
		h.cancel()
		h.ret(c, c.c.Err())
		h.wait()
		if h.drops.Load() > 1 {
			h.errf("止める合図を何回出しても OnDrop は 1 回までのはずが %d 回", h.drops.Load())
		}
		h.noCall(1)
	})
	t.Run("C-RD-Wt", func(t *testing.T) {
		h, c := rsRD(t)
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.ret(c, c.c.Err())
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("打っていた読みが終わったのに Wait が返らない")
		}
		h.wait()
	})
}

// After0 を渡さないとき（nil）は、time.AfterFunc(0, …) で待ちを置く（時間で待つのではなく、0ms なので、終わるのを見切りまで待つだけ）。
func TestRosterTab_After0NilUsesDefault(t *testing.T) {
	t.Run("C-After0-nil", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		got := make(chan []int64, 1)
		tab := NewRosterTab(ctx, rsRange(0, 5), func(c context.Context, ids []int64) error {
			got <- append([]int64(nil), ids...)
			return nil
		}, RosterOptions{})
		tab.OnResync()
		select {
		case ids := <-got:
			if !rsSame(ids, rsRange(0, 5)) {
				t.Errorf("覚えた人 5 人のはずが %v", ids)
			}
		case <-testwait.After():
			t.Fatalf("After0 が nil でも、0ms の待ちのあとに読みが始まるはず")
		}
		l70Within(t, "Wait", tab.Wait)
	})
}

// ---- V2（Q-574）：Wait の形（鍵の中の「置いた待ちと flush の数」＋Cond）----

// rsQuick は、0ms の待ちをすぐ別の流れで動かし、読みはすぐ返す名簿（数だけ数える）。
func rsQuick(t *testing.T, n int) (*RosterTab, context.CancelFunc, *atomic.Int64) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	var calls atomic.Int64
	tab := NewRosterTab(ctx, rsRange(0, n), func(c context.Context, ids []int64) error {
		calls.Add(1)
		return nil
	}, RosterOptions{After0: func(f func()) { go f() }, OnDrop: func() {}})
	return tab, cancel, &calls
}

// Wait を何度も呼びながら OnResync を呼び続けても panic しない（-count で揺れを見る）。
func TestRosterTab_V2_WaitAndResyncConcurrentNoPanic(t *testing.T) {
	tab, cancel, calls := rsQuick(t, 250)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			for k := 0; k < 200; k++ {
				tab.OnResync()
			}
		}(i)
		go func() {
			defer wg.Done()
			for k := 0; k < 200; k++ {
				tab.Wait()
			}
		}()
	}
	l70Within(t, "OnResync と Wait の並び", wg.Wait)
	cancel()
	l70Within(t, "Wait", tab.Wait)
	if calls.Load() == 0 {
		t.Fatalf("読みが 1 回も打たれていない")
	}
}

// 止める合図のあとの Wait が返ったあと、flush も読みも増えない（Z2）。
func TestRosterTab_V2_NoFlushAfterWaitReturnedAfterStop(t *testing.T) {
	tab, cancel, calls := rsQuick(t, 250)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for k := 0; k < 300; k++ {
				tab.OnResync()
			}
		}()
	}
	close(start)
	cancel()
	l70Within(t, "止める合図のあとの Wait", tab.Wait)
	f0, n0 := tab.Flushes(), calls.Load()
	l70Within(t, "OnResync の並び", wg.Wait)
	l70Within(t, "もう一度 Wait", tab.Wait)
	if tab.Flushes() != f0 || calls.Load() != n0 {
		t.Fatalf("止める合図のあとの Wait が返ったあと、数が増えた（Flushes %d→%d・fetch %d→%d）", f0, tab.Flushes(), n0, calls.Load())
	}
}

// 何人同時に Wait してよい：flush が終わったら全員が返る。
func TestRosterTab_V2_ManyWaitersAllReturn(t *testing.T) {
	h := rsNew(t, 150)
	c1 := h.toR2() // flush 中（1 ページ目の返事待ち）
	const n = 20
	done := make(chan struct{}, n)
	for i := 0; i < n; i++ {
		go func() { h.tab.Wait(); done <- struct{}{} }()
	}
	h.ret(c1, nil)
	h.ret(h.call(), nil) // 2 ページ目
	for i := 0; i < n; i++ {
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("Wait が %d 人しか返らない", i)
		}
	}
}

// V9：Pages() は、打った名簿のページ（HTTP 1 本）の数。250 人なら 100・100・50 の 3 本。
// 仮：設計書は「RosterTab.Pages()」とだけ書き、数え方（打ち始めか返事か）を決めていない。ここでは「打ち始めた数」と読んだ。
func TestRosterTab_V9_PagesCountsStartedPages(t *testing.T) {
	h := rsNew(t, 250)
	if got := h.tab.Pages(); got != 0 {
		h.errf("何も打っていないのに Pages が %d", got)
	}
	c := h.toR2()
	if got := h.tab.Pages(); got != 1 {
		h.errf("1 ページ目を打ったとき Pages が %d（1 のはず）", got)
	}
	// 残りのページも答えて flush を終わらせる（答えないまま終えると、テストのあとに fetch の見切りが鳴って落ちる）。
	for page := 2; page <= 3; page++ {
		h.ret(c, nil)
		c = h.call()
		if got := h.tab.Pages(); got != page {
			h.errf("%d ページ目を打ったとき Pages が %d", page, got)
		}
	}
	h.ret(c, nil)
	h.wait()
	if got := h.tab.Pages(); got != 3 {
		h.errf("flush が終わったとき Pages が %d（250 人＝3 ページのはず）", got)
	}
}
