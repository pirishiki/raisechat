package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 B（打ち直す形 `LatestTab`）と、不変条件 N1（数える読みは 1 本以下）・
// N3（同じ読みを 2 回数えない。止める合図の理由は context.Canceled のまま、打ち直しの理由は ErrRestarted）。
// 1 マス 1 本。テストの名前は B-状態-出来事（出来事：R・O・FS・FF・FX・C・Wt）。
//   状態：L0・L1・L1p（起きない）・LDr・LD
//
// 時間では待たない。読み（fetch）と時計（now）は差しかえ、テストが「いつ返すか」を手で決める。見切りは testwait.After だけ。
//
// 【見られないこと】数え方（速さ・失敗・打ち切り・やめた）は、設計書の `NewLatestTab` には数の出口がない（`Restarts()` だけ）ので、
// 「pending から返事までを速さに」「失敗を数え」「打ち切りに数える」は、次の読みに渡る `since`（pending を空にしたか）と
// `Restarts()`・`Fetches()` でしか見られない。出口が足りないことは報告に書いた。
// 【見られないこと 2】出来事 O（ほかの知らせ）は、`LatestTab` の入口がないので（呼ぶ側が絞りこむ）、「呼ばなければ何も起きない」だけを見る。

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

type ltCall struct {
	c     context.Context
	since time.Time
	ret   chan error
}

// ltH は、1 つの LatestTab を、差しかえた fetch と時計で動かすための入れもの。
type ltH struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	tab    *LatestTab

	nowNs atomic.Int64
	calls chan *ltCall

	mu       sync.Mutex
	inflight []*ltCall
	started  atomic.Int64
}

func ltNew(t *testing.T) *ltH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &ltH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, calls: make(chan *ltCall, 64)}
	h.tab = NewLatestTab(ctx, h.fetch, func() time.Time { return at(h.nowNs.Load()) })
	t.Cleanup(cancel)
	return h
}

func (h *ltH) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *ltH) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

func (h *ltH) fetch(c context.Context, since time.Time) error {
	call := &ltCall{c: c, since: since, ret: make(chan error, 1)}
	h.mu.Lock()
	for _, o := range h.inflight {
		if o.c.Err() == nil {
			h.errf("N1：数える読みが同時に 2 本（前の読みの ctx が終わっていない）")
		}
	}
	h.inflight = append(h.inflight, call)
	h.mu.Unlock()
	h.started.Add(1)
	h.calls <- call
	var err error
	select {
	case err = <-call.ret:
	case <-testwait.After():
		h.errf("fetch が放されなかった")
	}
	h.mu.Lock()
	for i, o := range h.inflight {
		if o == call {
			h.inflight = append(h.inflight[:i], h.inflight[i+1:]...)
			break
		}
	}
	h.mu.Unlock()
	return err
}

// event は、時刻 ns の知らせ（R）を 1 つ入れる。
func (h *ltH) event(ns int64) {
	h.nowNs.Store(ns)
	h.tab.OnEvent()
}

// call は、次に始まった読みを受け取る。
func (h *ltH) call() *ltCall {
	h.t.Helper()
	select {
	case c := <-h.calls:
		return c
	case <-testwait.After():
		h.fatalf("読みが始まらない")
	}
	return nil
}

// noCall は、読みが増えていないことを、Fetches（打った数）と、始まった読みの数で確かめる。
func (h *ltH) noCall(wantFetches int) {
	h.t.Helper()
	if got := h.tab.Fetches(); got != wantFetches {
		h.errf("Fetches が %d（%d のはず）", got, wantFetches)
	}
	select {
	case c := <-h.calls:
		h.errf("新しい読みが始まった（since %v）", c.since)
		h.calls <- c
	default:
	}
}

func (h *ltH) ret(c *ltCall, err error) { c.ret <- err }

// retX は、やめた（または止める合図で切れた）読みの返事（ctx の終わりのエラー）を返す。
func (h *ltH) retX(c *ltCall) { c.ret <- c.c.Err() }

func (h *ltH) wait() {
	h.t.Helper()
	l70Within(h.t, "LatestTab.Wait", h.tab.Wait)
}

func isRestarted(c context.Context) bool { return errors.Is(context.Cause(c), ErrRestarted) }

var errLtFail = errors.New("読みの失敗（偽）")

// ---- 表 B：L0 ----

func TestLatestTab_L0(t *testing.T) {
	t.Run("B-L0-R", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c := h.call()
		if !c.since.Equal(at(10)) {
			h.errf("pending が空なら since は今の時刻 at(10) のはずが %v", c.since)
		}
		if h.tab.Fetches() != 1 || h.tab.Restarts() != 0 {
			h.errf("Fetches 1・Restarts 0 のはずが %d・%d", h.tab.Fetches(), h.tab.Restarts())
		}
		// L1 になっている：次の R は打ち直し。
		h.event(20)
		c2 := h.call()
		if !isRestarted(c.c) {
			h.errf("L0 の R で始めた読みが、次の R で ErrRestarted でやめられていない")
		}
		h.retX(c)
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("B-L0-O", func(t *testing.T) {
		h := ltNew(t)
		// ほかの知らせは、呼ぶ側が絞りこんで OnEvent を呼ばない。呼ばなければ、何も起きない。
		h.noCall(0)
		h.wait()
	})
	t.Run("B-L0-FS", func(t *testing.T) {
		h := ltNew(t) // 起きない：読んでいない。返事が来る道がない。
		h.noCall(0)
		if h.tab.Restarts() != 0 {
			h.errf("読んでいないのにやめた数がある")
		}
	})
	t.Run("B-L0-FF", func(t *testing.T) {
		h := ltNew(t) // 起きない：読んでいない。
		h.noCall(0)
	})
	t.Run("B-L0-FX", func(t *testing.T) {
		// L0 に戻っていても、前の世代（やめた読み）の返事は来うる：数えず、結果も使わない。
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		h.ret(c2, nil) // 数える読みが成功 → L0（pending 空）
		// Wait は、やめた読みも戻るまで待つ（N4・N11：やめた読みの数えが片づけのあとに足されないように）。
		// なので、ここでは Wait を呼ばずに、遅れて届いた、やめた読みの返事（FX）を先に返す。
		h.retX(c1)
		h.wait()
		h.event(30)
		c3 := h.call()
		if !c3.since.Equal(at(30)) {
			h.errf("L0 での FX のあと、次の読みの since は今の時刻 at(30) のはずが %v（FX が pending を使った・戻した）", c3.since)
		}
		if h.tab.Restarts() != 1 || h.tab.Fetches() != 3 {
			h.errf("Restarts 1・Fetches 3 のはずが %d・%d", h.tab.Restarts(), h.tab.Fetches())
		}
		h.ret(c3, nil)
		h.wait()
	})
	t.Run("B-L0-C", func(t *testing.T) {
		h := ltNew(t)
		h.cancel() // → LD
		h.event(10)
		h.noCall(0)
		h.wait()
	})
	t.Run("B-L0-Wt", func(t *testing.T) {
		h := ltNew(t)
		h.wait() // すぐ返る
		h.tab.Wait()
	})
}

// ---- 表 B：L1 ----

func TestLatestTab_L1(t *testing.T) {
	t.Run("B-L1-R", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		if !isRestarted(c1.c) {
			h.errf("L1 の R で、今の読みが ErrRestarted でやめられていない（cause %v）", context.Cause(c1.c))
		}
		if c2.c.Err() != nil {
			h.errf("新しい読みの ctx が終わっている")
		}
		if !c2.since.Equal(at(10)) {
			h.errf("打ち直しても、答えていない一番早い知らせの時刻 at(10) を残すはずが %v", c2.since)
		}
		if h.tab.Restarts() != 1 || h.tab.Fetches() != 2 {
			h.errf("Restarts 1・Fetches 2 のはずが %d・%d", h.tab.Restarts(), h.tab.Fetches())
		}
		h.retX(c1)
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("B-L1-O", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.noCall(1) // ほかの知らせは OnEvent を呼ばない：何も起きない
		if c1.c.Err() != nil {
			h.errf("何もしていないのに読みの ctx が終わった")
		}
		h.ret(c1, nil)
		h.wait()
	})
	t.Run("B-L1-FS", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.ret(c1, nil)
		h.wait() // 数える読みが終わった → L0
		h.event(30)
		c2 := h.call()
		if !c2.since.Equal(at(30)) {
			h.errf("成功のあと pending は空のはずが、次の since が %v（at(30) のはず）", c2.since)
		}
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("B-L1-FF", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.ret(c1, errLtFail)
		h.wait() // 失敗を数え、pending を空 → L0。聞き直しの待ちはまねない（K12）
		h.noCall(1)
		h.event(30)
		c2 := h.call()
		if !c2.since.Equal(at(30)) {
			h.errf("失敗のあとも pending は空のはずが、次の since が %v（at(30) のはず）", c2.since)
		}
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("B-L1-FX", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		h.retX(c1) // やめた読みの返事：数えず、結果も使わない（pending は残る）
		h.event(30)
		c3 := h.call()
		if !c3.since.Equal(at(10)) {
			h.errf("FX が pending を空にした（次の since が %v。at(10) のはず）", c3.since)
		}
		if !isRestarted(c2.c) {
			h.errf("c2 が ErrRestarted でやめられていない")
		}
		h.retX(c2)
		h.ret(c3, nil)
		h.wait()
		if h.tab.Restarts() != 2 {
			h.errf("Restarts が %d（2 のはず）", h.tab.Restarts())
		}
	})
	t.Run("B-L1-C", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.cancel() // → LDr
		if c1.c.Err() == nil {
			h.errf("止める合図で、今の読みの ctx が終わらない")
		}
		if !errors.Is(context.Cause(c1.c), context.Canceled) || isRestarted(c1.c) {
			h.errf("止める合図の理由は context.Canceled のまま（ErrRestarted ではない）。cause %v", context.Cause(c1.c))
		}
		if h.tab.Restarts() != 0 {
			h.errf("止める合図で「やめた」に数えた（N3：止める合図は打ち切り）")
		}
		h.retX(c1)
		h.wait()
	})
	t.Run("B-L1-Wt", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.ret(c1, nil)
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("読みが終わったのに Wait が返らない")
		}
	})
}

// 表 B の L1p：起きない（読み始めたあとに来た R は必ず打ち直しになるので、打っている途中に来た知らせを持ったまま返事を待つ道がない）。
// 設計書の段 4 の 3 つの時系列を、そのまま確かめる。
func TestLatestTab_L1p_DoesNotHappen(t *testing.T) {
	t.Run("B-L1p-R/L1でR→打ち直し", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		if !isRestarted(c1.c) || !c2.since.Equal(at(10)) {
			h.errf("R は打ち直し（since at(10) を残す）のはず。c1 の cause %v・c2 の since %v", context.Cause(c1.c), c2.since)
		}
		h.retX(c1)
		h.ret(c2, nil)
		h.wait()
	})
	t.Run("B-L1p-R/L1でRが2つ続く→2回打ち直し", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		h.event(30)
		c3 := h.call()
		if !isRestarted(c1.c) || !isRestarted(c2.c) || c3.c.Err() != nil || !c3.since.Equal(at(10)) {
			h.errf("2 回続けた R は 2 回の打ち直し（最後の since は at(10)）のはず")
		}
		if h.tab.Restarts() != 2 || h.tab.Fetches() != 3 {
			h.errf("Restarts 2・Fetches 3 のはずが %d・%d", h.tab.Restarts(), h.tab.Fetches())
		}
		h.retX(c1)
		h.retX(c2)
		h.ret(c3, nil)
		h.wait()
	})
	t.Run("B-L1p-O/L1でO→何もしない", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.noCall(1)
		h.ret(c1, nil)
		h.wait()
		// 返事のあとに、答えていない知らせは残っていない（L1p のように「持ったまま」にならない）。
		h.noCall(1)
	})
}

// ---- 表 B：LDr ----

// ltLDr は、L1 で止める合図を出した形（数える読みの返事待ち）を作る。
func ltLDr(t *testing.T) (*ltH, *ltCall) {
	h := ltNew(t)
	h.event(10)
	c := h.call()
	h.cancel()
	return h, c
}

func TestLatestTab_LDr(t *testing.T) {
	t.Run("B-LDr-R", func(t *testing.T) {
		h, c := ltLDr(t)
		h.event(20)
		h.noCall(1)
		h.retX(c)
		h.wait()
	})
	t.Run("B-LDr-O", func(t *testing.T) {
		h, c := ltLDr(t)
		h.noCall(1)
		h.retX(c)
		h.wait()
	})
	t.Run("B-LDr-FS", func(t *testing.T) {
		h, c := ltLDr(t)
		h.ret(c, nil) // 返事がもう届いていて成功で戻った：ふつうの成功 → LD
		h.wait()
		h.event(20)
		h.noCall(1)
	})
	t.Run("B-LDr-FF", func(t *testing.T) {
		h, c := ltLDr(t)
		h.ret(c, errLtFail) // 止める合図の前に本当に失敗した読み → LD
		h.wait()
		h.event(20)
		h.noCall(1)
	})
	t.Run("B-LDr-FX", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		h.cancel() // c2 が数える読み → LDr。c1 はやめた読み
		h.retX(c1) // FX：数えない。Wait はまだ c2 を待つ
		h.retX(c2)
		h.wait()
		if h.tab.Restarts() != 1 {
			h.errf("Restarts が %d（1 のはず。止める合図では増えない）", h.tab.Restarts())
		}
	})
	t.Run("B-LDr-C", func(t *testing.T) {
		h, c := ltLDr(t)
		h.cancel() // もう一度出しても何も変わらない
		h.cancel()
		if !errors.Is(context.Cause(c.c), context.Canceled) {
			h.errf("理由が context.Canceled でない: %v", context.Cause(c.c))
		}
		h.retX(c)
		h.wait()
	})
	t.Run("B-LDr-Wt", func(t *testing.T) {
		h, c := ltLDr(t)
		done := make(chan struct{})
		go func() { h.tab.Wait(); close(done) }()
		h.retX(c)
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("読みが終わったのに Wait が返らない")
		}
	})
}

// ---- 表 B：LD ----

func TestLatestTab_LD(t *testing.T) {
	t.Run("B-LD-R", func(t *testing.T) {
		h := ltNew(t)
		h.cancel()
		h.event(10)
		h.noCall(0)
	})
	t.Run("B-LD-O", func(t *testing.T) {
		h := ltNew(t)
		h.cancel()
		h.noCall(0)
	})
	t.Run("B-LD-FS", func(t *testing.T) {
		// 起きない：数える読みがない。L0→C→LD と、L1→C→LDr→返事→LD の 2 つで、LD に来たときに数える読みが残っていないことを確かめる。
		h := ltNew(t)
		h.cancel()
		h.wait()
		h.noCall(0)
		h2, c := ltLDr(t)
		h2.ret(c, nil)
		h2.wait()
		h2.noCall(1)
		h2.event(20)
		h2.noCall(1)
	})
	t.Run("B-LD-FF", func(t *testing.T) {
		h, c := ltLDr(t)
		h.ret(c, errLtFail)
		h.wait()
		h.noCall(1)
	})
	t.Run("B-LD-FX", func(t *testing.T) {
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.event(20)
		c2 := h.call()
		h.ret(c2, nil) // → L0
		h.cancel()     // → LD
		h.retX(c1)     // 遅れて届いた、やめた読みの返事：数えない
		h.wait()
		h.event(30)
		h.noCall(2)
		if h.tab.Restarts() != 1 {
			h.errf("Restarts が %d（1 のはず）", h.tab.Restarts())
		}
	})
	t.Run("B-LD-C", func(t *testing.T) {
		h := ltNew(t)
		h.cancel()
		h.cancel()
		h.event(10)
		h.noCall(0)
	})
	t.Run("B-LD-Wt", func(t *testing.T) {
		h := ltNew(t)
		h.cancel()
		h.wait() // すぐ返る
		h.tab.Wait()
	})
}

// 作り方の決まり：ctx・fetch が nil なら panic、now が nil なら time.Now を使う。
func TestLatestTab_Constructor(t *testing.T) {
	t.Run("B-ctor-nilCtx-panic", func(t *testing.T) {
		defer func() {
			if recover() == nil {
				t.Errorf("ctx が nil なのに panic しない")
			}
		}()
		NewLatestTab(nil, func(context.Context, time.Time) error { return nil }, nil) //nolint:staticcheck
	})
	t.Run("B-ctor-nilFetch-panic", func(t *testing.T) {
		defer func() {
			if recover() == nil {
				t.Errorf("fetch が nil なのに panic しない")
			}
		}()
		NewLatestTab(context.Background(), nil, nil)
	})
	t.Run("B-ctor-nilNow-usesTimeNow", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		got := make(chan time.Time, 1)
		tab := NewLatestTab(ctx, func(_ context.Context, since time.Time) error { got <- since; return nil }, nil)
		tab.OnEvent()
		select {
		case s := <-got:
			if s.IsZero() {
				t.Errorf("now が nil のとき、since は time.Now（ゼロでない時刻）のはずが %v", s)
			}
		case <-testwait.After():
			t.Fatalf("読みが始まらない")
		}
		l70Within(t, "Wait", tab.Wait)
	})
}
