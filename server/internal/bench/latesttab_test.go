package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 B（打ち直す形 `LatestTab`）と、不変条件 N1（数える読みは 1 本以下）・
// N3（同じ読みを 2 回数えない。止める合図の理由は context.Canceled のまま、打ち直しの理由は ErrRestarted）。
// 1 マス 1 本。テストの名前は B-状態-出来事（出来事：R・O・FS・FF・FX・C・Wt）。
//   状態：L0・L1・L1p（起きない）・LDr・LD
//
// 時間では待たない。読み（fetch）と時計（now）は差しかえ、テストが「いつ返すか」を手で決める。見切りは testwait.After だけ。
//
// 【Q-574 の V1 で直した】fetch は打って返事を受けるだけで、数える関数 record(counted bool) を返す。数え方（速さ・失敗・打ち切り・やめた）は
// 呼ぶ側の record の中なので、テストは record に渡る counted と、呼ぶ側の決まり（ltTally＝表 B2 の写し）を通した数で確かめる。
// 表 B2（返事のあと鍵の前の R など）は下の TestLatestTab_B2_*、Wait の形（V2）は TestLatestTab_V2_*。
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
	// hook は、返事（err）を作ったあと fetch が return する直前に呼ぶ関数（表 B2 の FSg：返事が返ったあと鍵を取る前の R を作る）。
	hook func()
}

// ltRec は、fetch が返した record(counted) が呼ばれた 1 回（V1：数える関数は呼ぶ側が持つ）。
type ltRec struct {
	call    *ltCall
	counted bool
	err     error // その読みの返事のエラー（fetch が返した返事）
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

	recMu  sync.Mutex
	recs   []ltRec
	recSig chan struct{} // record が呼ばれるたびに 1 つ入る
}

func ltNew(t *testing.T) *ltH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &ltH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, calls: make(chan *ltCall, 64), recSig: make(chan struct{}, 4096)}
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

func (h *ltH) fetch(c context.Context, since time.Time) func(counted bool) {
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
	if call.hook != nil {
		call.hook() // 返事を作ったあと、return する直前（V1・表 B2 の FSg）
	}
	return func(counted bool) {
		h.recMu.Lock()
		h.recs = append(h.recs, ltRec{call: call, counted: counted, err: err})
		h.recMu.Unlock()
		h.recSig <- struct{}{}
	}
}

// records は、これまでに呼ばれた record の写し。
func (h *ltH) records() []ltRec {
	h.recMu.Lock()
	defer h.recMu.Unlock()
	return append([]ltRec(nil), h.recs...)
}

// awaitRecords は、record が n 回呼ばれるのを待つ（見切りは testwait）。
func (h *ltH) awaitRecords(n int) {
	h.t.Helper()
	for len(h.records()) < n {
		select {
		case <-h.recSig:
		case <-testwait.After():
			h.fatalf("record が %d 回しか呼ばれない（%d 回のはず）", len(h.records()), n)
		}
	}
}

// recOf は、call の record を返す（なければ nil）。
func (h *ltH) recOf(c *ltCall) *ltRec {
	for _, r := range h.records() {
		if r.call == c {
			r := r
			return &r
		}
	}
	return nil
}

// wantRec は、call の record が 1 回だけ呼ばれ、counted が want であることを確かめる（V1）。
func (h *ltH) wantRec(c *ltCall, want bool, what string) {
	h.t.Helper()
	n := 0
	for _, r := range h.records() {
		if r.call != c {
			continue
		}
		n++
		if r.counted != want {
			h.errf("%s：record の counted が %v（%v のはず）", what, r.counted, want)
		}
	}
	if n != 1 {
		h.errf("%s：record が %d 回呼ばれた（1 回のはず）", what, n)
	}
}

// tally は、呼ぶ側の record が表 B2 のとおりに数えた結果（呼ぶ側の決まりを写した参照）。
//
//	counted なら今の表 B の FS・FF・LDr（止める合図で切れたら打ち切った）、counted でなければ表 B2：
//	取り消し（Canceled）は、止める合図を先に見て（N3）打ち切った、そうでなければやめた。成功はやめた（返事を使わない）。失敗は失敗に数える（消さない）。
type ltTally struct {
	Speed, Fail, Aborted, Restarted int
	SpeedSince                      []time.Time
}

func (h *ltH) tally() ltTally {
	var t ltTally
	stopped := h.ctx.Err() != nil
	for _, r := range h.records() {
		canceled := errors.Is(r.err, context.Canceled)
		switch {
		case r.counted && r.err == nil:
			t.Speed++
			t.SpeedSince = append(t.SpeedSince, r.call.since)
		case r.counted && stopped && canceled:
			t.Aborted++
		case r.counted:
			t.Fail++
		case canceled && stopped:
			t.Aborted++
		case canceled, r.err == nil:
			t.Restarted++
		default:
			t.Fail++
		}
	}
	return t
}

// retHook は、返事 err を返す直前に、時刻 ns の知らせ（R）を 1 つ入れる（表 B2 の FSg）。
func (h *ltH) retHook(c *ltCall, err error, ns int64) {
	c.hook = func() { h.event(ns) }
	c.ret <- err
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
		NewLatestTab(nil, func(context.Context, time.Time) func(bool) { return nil }, nil) //nolint:staticcheck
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
		tab := NewLatestTab(ctx, func(_ context.Context, since time.Time) func(bool) { got <- since; return nil }, nil)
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

// ---- 表 B2（Q-574 の V1）：打ち直す形の返事 ----
//
// 行：L0・L1・LDr/LD。列：FSg（数える読みの返事が返ったあと、鍵を取る前の R）・FX-取り消し・FX-成功・FX-失敗。
// LatestTab は fetch が返した record(counted) を鍵の外で呼ぶ。呼ぶ側の数え方（ltTally）は表 B2 の写し。
// 「やめた +1」「失敗に数える」は、record に渡る counted と、呼ぶ側の決まりを通した ltTally で確かめる。

// ltRestarted は、L1 で R が 2 回続いて c1（やめた読み）と c2（今の読み）がある形を作る。
func ltRestarted(t *testing.T) (*ltH, *ltCall, *ltCall) {
	t.Helper()
	h := ltNew(t)
	h.event(10)
	c1 := h.call()
	h.event(20)
	c2 := h.call()
	if !isRestarted(c1.c) {
		h.fatalf("c1 が ErrRestarted でやめられていない")
	}
	return h, c1, c2
}

func (h *ltH) wantTally(want ltTally, what string) {
	h.t.Helper()
	got := h.tally()
	if got.Speed != want.Speed || got.Fail != want.Fail || got.Aborted != want.Aborted || got.Restarted != want.Restarted {
		h.errf("%s：速さ %d・失敗 %d・打ち切った %d・やめた %d（速さ %d・失敗 %d・打ち切った %d・やめた %d のはず）", what,
			got.Speed, got.Fail, got.Aborted, got.Restarted, want.Speed, want.Fail, want.Aborted, want.Restarted)
	}
}

func TestLatestTab_B2_L0(t *testing.T) {
	t.Run("B2-L0-FSg", func(t *testing.T) {
		// 起きない（今の読みがない）：数える読みの返事が返ったとき、L0 になるのは返事を処理したあと。道がないことを、
		// 「返事 → L0 → 次の R は新しい起点」で確かめる。
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.ret(c1, nil)
		h.wait()
		h.wantRec(c1, true, "数える読みの成功")
		h.event(30)
		c2 := h.call()
		if !c2.since.Equal(at(30)) {
			h.errf("L0 の R の since が %v（at(30) のはず）", c2.since)
		}
		h.ret(c2, nil)
		h.wait()
		h.wantTally(ltTally{Speed: 2}, "2 回とも数える")
	})
	t.Run("B2-L0-FX-取り消し", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil) // 今の読みが先に成功 → L0
		h.awaitRecords(1)
		h.retX(c1) // やめた読みの返事（取り消し）
		h.wait()
		h.wantRec(c1, false, "L0 の FX-取り消し")
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "やめた +1・数えない")
	})
	t.Run("B2-L0-FX-成功", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.ret(c1, nil) // 返事は成功で返ったが、数えない（結果も使わない）
		h.wait()
		h.wantRec(c1, false, "L0 の FX-成功")
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "やめた +1")
	})
	t.Run("B2-L0-FX-失敗", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.ret(c1, errLtFail) // 本当の失敗：消さない（起点は since）
		h.wait()
		h.wantRec(c1, false, "L0 の FX-失敗")
		if !c1.since.Equal(at(10)) {
			h.errf("失敗の起点 since が %v（at(10) のはず）", c1.since)
		}
		h.wantTally(ltTally{Speed: 1, Fail: 1}, "失敗に数える")
	})
}

func TestLatestTab_B2_L1(t *testing.T) {
	t.Run("B2-L1-FSg", func(t *testing.T) {
		// R が先に鍵を取る：今の読みをやめ（やめた +1）、新しい読みを打つ（since は残す）。返った読みは FX-成功。
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.retHook(c1, nil, 20)
		c2 := h.call()
		if !c2.since.Equal(at(10)) {
			h.errf("新しい読みの since が %v（残した at(10) のはず）", c2.since)
		}
		if h.tab.Restarts() != 1 || h.tab.Fetches() != 2 {
			h.errf("Restarts 1・Fetches 2 のはずが %d・%d", h.tab.Restarts(), h.tab.Fetches())
		}
		h.ret(c2, nil)
		h.wait()
		h.wantRec(c1, false, "返事のあと鍵の前の R：返った読みは数えない")
		h.wantRec(c2, true, "新しい読みが同じ起点に答える")
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "同じ起点を 1 回だけ数える（2 回数えない）")
		if got := h.tally().SpeedSince; len(got) != 1 || !got[0].Equal(at(10)) {
			h.errf("数えた起点が %v（at(10) の 1 つのはず）", got)
		}
	})
	t.Run("B2-L1-FSg-失敗", func(t *testing.T) {
		// 返った読みが失敗で、そのあと鍵の前に R：FX-失敗（失敗に数える。消さない）。
		h := ltNew(t)
		h.event(10)
		c1 := h.call()
		h.retHook(c1, errLtFail, 20)
		c2 := h.call()
		h.ret(c2, nil)
		h.wait()
		h.wantRec(c1, false, "FSg で失敗")
		h.wantTally(ltTally{Speed: 1, Fail: 1}, "失敗は消えない・新しい読みの成功は 1 回")
	})
	t.Run("B2-L1-FX-取り消し", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.retX(c1)
		h.ret(c2, nil)
		h.wait()
		h.wantRec(c1, false, "L1 の FX-取り消し")
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "やめた +1")
	})
	t.Run("B2-L1-FX-成功", func(t *testing.T) {
		// 返事は成功で返ったが、鍵を取る前に打ち直された：やめた +1（新しい読みが同じ起点に答える）。runWatch には成功として出る。
		h, c1, c2 := ltRestarted(t)
		h.ret(c1, nil)
		h.awaitRecords(1)
		h.wantRec(c1, false, "L1 の FX-成功")
		h.wantTally(ltTally{Restarted: 1}, "この時点では速さを数えない")
		h.ret(c2, nil)
		h.wait()
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "同じ起点（at(10)）は新しい読みで 1 回")
	})
	t.Run("B2-L1-FX-失敗", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c1, errLtFail) // 失敗に数える（崩れた。消さない）
		h.awaitRecords(1)
		h.wantRec(c1, false, "L1 の FX-失敗")
		h.wantTally(ltTally{Fail: 1}, "失敗は数える")
		h.ret(c2, nil)
		h.wait()
		h.wantTally(ltTally{Speed: 1, Fail: 1}, "新しい読みの成功は別に 1 回・失敗は残る")
	})
}

// LDr（止める合図のあい・数える読みの返事待ち）と LD（止める合図のあと・読みなし）。
func TestLatestTab_B2_LDr_LD(t *testing.T) {
	t.Run("B2-LDr-FSg", func(t *testing.T) {
		// 止める合図のあとの R は何もしない：返った読みがそのまま数える読み（成功なら成功）。
		h, c := ltLDr(t)
		h.retHook(c, nil, 20)
		h.wait()
		h.noCall(1)
		h.wantRec(c, true, "LDr の FSg")
		h.wantTally(ltTally{Speed: 1}, "ふつうに成功として数える")
	})
	t.Run("B2-LD-FSg", func(t *testing.T) {
		// LD（数える読みなし）：やめた読みが成功で返り、そのとき R が来ても何もしない。
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.cancel() // → LD
		h.retHook(c1, nil, 30)
		h.wait()
		h.noCall(2)
		h.wantRec(c1, false, "LD の返事 + R")
	})
	t.Run("B2-LDr-FX-取り消し", func(t *testing.T) {
		// 止める合図を先に見る（N3）：止める合図のあとの取り消しは打ち切った（やめたではない）。
		h, c1, c2 := ltRestarted(t)
		h.cancel()
		h.retX(c1)
		h.retX(c2)
		h.wait()
		h.wantRec(c1, false, "LDr の FX-取り消し")
		h.wantTally(ltTally{Aborted: 2}, "止める合図を先に見て打ち切った（c1・c2）")
	})
	t.Run("B2-LD-FX-取り消し", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.cancel()
		h.retX(c1)
		h.wait()
		h.wantTally(ltTally{Speed: 1, Aborted: 1}, "LD でも止める合図を先に見る")
	})
	t.Run("B2-LDr-FX-成功", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.cancel()
		h.ret(c1, nil) // 返事は成功：やめた +1
		h.retX(c2)
		h.wait()
		h.wantRec(c1, false, "LDr の FX-成功")
		h.wantTally(ltTally{Restarted: 1, Aborted: 1}, "c1 はやめた・c2 は打ち切った")
	})
	t.Run("B2-LD-FX-成功", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.cancel()
		h.ret(c1, nil)
		h.wait()
		h.wantTally(ltTally{Speed: 1, Restarted: 1}, "LD の FX-成功はやめた")
	})
	t.Run("B2-LDr-FX-失敗", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.cancel()
		h.ret(c1, errLtFail) // 止める合図の前に本当に失敗していた：失敗に数える
		h.retX(c2)
		h.wait()
		h.wantTally(ltTally{Fail: 1, Aborted: 1}, "失敗は消えない")
	})
	t.Run("B2-LD-FX-失敗", func(t *testing.T) {
		h, c1, c2 := ltRestarted(t)
		h.ret(c2, nil)
		h.awaitRecords(1)
		h.cancel()
		h.ret(c1, errLtFail)
		h.wait()
		h.wantTally(ltTally{Speed: 1, Fail: 1}, "LD の FX-失敗は失敗")
	})
}

// ---- V2：Wait を何度も呼びながら OnEvent を呼び続けても落ちない・片づけのあとに読みが動かない・何人同時に Wait してよい ----

// ltQuick は、すぐ返る読みを持つ LatestTab（数だけ数える）。
func ltQuick(t *testing.T) (*LatestTab, context.CancelFunc, *atomic.Int64) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	var calls atomic.Int64
	tab := NewLatestTab(ctx, func(c context.Context, since time.Time) func(bool) {
		calls.Add(1)
		return func(bool) {}
	}, nil)
	return tab, cancel, &calls
}

// V2：Wait の中の数え方が WaitGroup のままだと、Add と Wait が重なって panic する。-count を増やして揺れを見る。
func TestLatestTab_V2_WaitAndEventsConcurrentNoPanic(t *testing.T) {
	tab, cancel, calls := ltQuick(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for k := 0; k < 300; k++ {
				tab.OnEvent()
			}
		}()
		go func() {
			defer wg.Done()
			for k := 0; k < 300; k++ {
				tab.Wait()
			}
		}()
	}
	l70Within(t, "OnEvent と Wait の並び", wg.Wait)
	cancel()
	l70Within(t, "Wait", tab.Wait)
	if calls.Load() == 0 {
		t.Fatalf("読みが 1 回も打たれていない")
	}
}

// V2：止める合図のあとの Wait が返ったあと、打った数が増えない（Z2：片づけのあとに読みが動かない）。
func TestLatestTab_V2_NoFetchAfterWaitReturnedAfterStop(t *testing.T) {
	tab, cancel, calls := ltQuick(t)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for k := 0; k < 500; k++ {
				tab.OnEvent()
			}
		}()
	}
	close(start)
	cancel() // 止める合図：呼び続ける goroutine と重なる
	l70Within(t, "止める合図のあとの Wait", tab.Wait)
	f0, n0 := tab.Fetches(), calls.Load()
	l70Within(t, "OnEvent の並び", wg.Wait)
	l70Within(t, "もう一度 Wait", tab.Wait)
	if tab.Fetches() != f0 || calls.Load() != n0 {
		t.Fatalf("止める合図のあとの Wait が返ったあと、打った数が増えた（Fetches %d→%d・fetch %d→%d）", f0, tab.Fetches(), n0, calls.Load())
	}
}

// V2：何人同時に Wait してよい。読みが戻ったら全員が返る。
func TestLatestTab_V2_ManyWaitersAllReturn(t *testing.T) {
	h := ltNew(t)
	h.event(10)
	c1 := h.call()
	const n = 20
	done := make(chan struct{}, n)
	for i := 0; i < n; i++ {
		go func() { h.tab.Wait(); done <- struct{}{} }()
	}
	select {
	case <-done:
		h.fatalf("読みが戻っていないのに Wait が返った")
	default:
	}
	h.ret(c1, nil)
	for i := 0; i < n; i++ {
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("Wait が %d 人しか返らない", i)
		}
	}
}
