package bench

// 確かめる決まり：DB 設計書 7.7「S2 の数え方・片づけ・旗・入口の表」の表 4（入口）と、`UnreadTab` の行（U7：眠る長さ）。
//   - NewUnreadTab(fetch)：ctx は Background・幅 0。fetch が nil なら panic
//   - NewUnreadTabContext(ctx, fetch)：ctx か fetch が nil なら panic
//   - NewUnreadTabJitter：ctx か fetch が nil・幅が 0 未満か 1000 より大きい→エラー。幅 0・1・1000 は受ける
//   - 幅 0：乱数も眠りも呼ばない。幅 1：乱数はいつも 0（眠らない）
//   - Rand が nil：math/rand/v2 の rand.N。範囲の外を返したら、0〜幅−1 の端に寄せる（剰余にしない）
//   - Sleep が nil：SleepWait。OnDrop が nil：数えない（何もしない）
//
// 時間では待たない。Sleep が nil の確かめは、本物の SleepWait を通すので、ctx を終わらせる側から確かめる。

import (
	"context"
	"math"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// jtWaitTab は、見切りつきで tab.Wait() が返るのを待つ（返らなければ止める）。
func jtWaitTab(t *testing.T, tab *UnreadTab) {
	t.Helper()
	done := make(chan struct{})
	go func() { tab.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatal("Wait が返らない")
	}
}

func jtMustPanic(t *testing.T, what string, f func()) {
	t.Helper()
	defer func() {
		if recover() == nil {
			t.Errorf("%s：panic のはずが、panic しなかった", what)
		}
	}()
	f()
}

func jtNoFetch(context.Context) error { return nil }

func TestUnreadTabEntry_NilArgsPanic(t *testing.T) {
	var nilCtx context.Context
	jtMustPanic(t, "NewUnreadTab(nil)", func() { NewUnreadTab(nil) })
	jtMustPanic(t, "NewUnreadTabContext(nil, fetch)", func() { NewUnreadTabContext(nilCtx, jtNoFetch) })
	jtMustPanic(t, "NewUnreadTabContext(ctx, nil)", func() { NewUnreadTabContext(context.Background(), nil) })
}

func TestUnreadTabEntry_JitterNilArgsAreErrors(t *testing.T) {
	var nilCtx context.Context
	if _, err := NewUnreadTabJitter(nilCtx, jtNoFetch, JitterOptions{}); err == nil {
		t.Error("ctx が nil：エラーのはず")
	}
	if _, err := NewUnreadTabJitter(context.Background(), nil, JitterOptions{}); err == nil {
		t.Error("fetch が nil：エラーのはず")
	}
}

func TestUnreadTabEntry_WidthRange(t *testing.T) {
	cases := map[int]bool{-1: false, 0: true, 1: true, 2: true, 999: true, 1000: true, 1001: false}
	for w, ok := range cases {
		_, err := NewUnreadTabJitter(context.Background(), jtNoFetch, JitterOptions{WidthMs: w})
		if ok && err != nil {
			t.Errorf("幅 %d：受けるはずがエラー: %v", w, err)
		}
		if !ok && err == nil {
			t.Errorf("幅 %d：エラーのはず", w)
		}
	}
}

// NewUnreadTab(fetch)：ずらさない・止めない形。知らせのたびに読み、1 回終わったあとの知らせでまた読む。
func TestUnreadTabEntry_PlainTabNeverStops(t *testing.T) {
	var calls atomic.Int64
	var gotNilCtx, gotDone atomic.Bool
	tab := NewUnreadTab(func(ctx context.Context) error {
		calls.Add(1)
		if ctx == nil {
			gotNilCtx.Store(true)
		} else if ctx.Err() != nil {
			gotDone.Store(true)
		}
		return nil
	})
	for i := 1; i <= 3; i++ {
		tab.OnEvent("message")
		jtWaitTab(t, tab)
		if calls.Load() != int64(i) || tab.Fetches() != i {
			t.Fatalf("%d 回目：fetch %d・Fetches %d", i, calls.Load(), tab.Fetches())
		}
	}
	if gotNilCtx.Load() || gotDone.Load() {
		t.Errorf("fetch に渡った ctx が nil か、終わっている")
	}
}

// 幅 0：乱数も眠りも呼ばない。
func TestUnreadTabEntry_Width0_NoRandNoSleep(t *testing.T) {
	h := jtNew(t, 0, nil)
	h.setDraw(500) // 呼ばれたら目立つ値
	h.event("message")
	if got := h.next(); got != "gapS" {
		t.Fatalf("眠らずに最初の鍵の前の隙間のはずが %s", got)
	}
	h.drain()
	if h.randCalls.Load() != 0 || h.sleepCalls.Load() != 0 {
		t.Errorf("幅 0 で乱数 %d 回・眠り %d 回（どちらも 0 回のはず）", h.randCalls.Load(), h.sleepCalls.Load())
	}
	if h.tab.Fetches() != 1 {
		t.Errorf("Fetches %d（1 のはず）", h.tab.Fetches())
	}
	h.finish()
}

// 幅 1：眠る長さはいつも 0（眠らない）。乱数が何を返しても、眠りは呼ばれない。
func TestUnreadTabEntry_Width1_NeverSleeps(t *testing.T) {
	for _, draw := range []int{0, 1, 5, -1, math.MaxInt32} {
		h := jtNew(t, 1, nil)
		h.setDraw(draw)
		h.event("message")
		if got := h.next(); got != "gapS" {
			t.Fatalf("乱数 %d：眠らない道のはずが %s", draw, got)
		}
		h.drain()
		if h.sleepCalls.Load() != 0 || h.tab.Fetches() != 1 {
			t.Errorf("乱数 %d：眠り %d 回・Fetches %d", draw, h.sleepCalls.Load(), h.tab.Fetches())
		}
		h.finish()
	}
}

// 幅 1000 は受ける。いちばん長い眠り（999 ms）まで、そのまま渡る。
func TestUnreadTabEntry_Width1000_Accepted(t *testing.T) {
	h := jtNew(t, 1000, nil)
	h.setDraw(999)
	h.event("message")
	if got := h.next(); got != "sleep" {
		t.Fatalf("sleep のはずが %s", got)
	}
	if h.curSleep.d != jtMs(999) {
		t.Errorf("眠る長さが %d ms（999 ms のはず）", int(h.curSleep.d/ms))
	}
	h.drain()
	h.finish()
}

// Rand が範囲の外を返したら、0〜幅−1 の端へ寄せる（剰余にしない）。
func TestUnreadTabEntry_RandOutOfRange_ClampedToEnds(t *testing.T) {
	const width = 50
	cases := []struct {
		draw      int
		wantSleep int // 眠る ms（0 は眠らない）
	}{
		{-1, 0}, {math.MinInt32, 0}, {0, 0}, {1, 1}, {width - 1, width - 1},
		{width, width - 1}, {width + 1, width - 1}, {width * 2, width - 1}, {width*2 + 3, width - 1}, {1_000_000, width - 1}, {math.MaxInt32, width - 1},
	}
	for _, c := range cases {
		h := jtNew(t, width, nil)
		h.label = h.t.Name()
		h.setDraw(c.draw)
		h.event("message")
		got := h.next()
		if c.wantSleep == 0 {
			if got != "gapS" || h.sleepCalls.Load() != 0 {
				t.Errorf("乱数 %d：眠らないはずが %s（眠り %d 回）", c.draw, got, h.sleepCalls.Load())
			}
		} else {
			if got != "sleep" {
				t.Errorf("乱数 %d：眠るはずが %s", c.draw, got)
			} else if h.curSleep.d != jtMs(c.wantSleep) {
				t.Errorf("乱数 %d：眠る長さが %d ms（%d ms のはず。剰余にしない）", c.draw, int(h.curSleep.d/ms), c.wantSleep)
			}
		}
		h.drain()
		h.finish()
	}
}

// 0〜幅−1 の全部の値が、そのまま ms の長さになる（U7：整数 ms）。
func TestUnreadTabEntry_SleepLengthEqualsDrawnMs(t *testing.T) {
	const width = 20
	for d := 0; d < width; d++ {
		h := jtNew(t, width, nil)
		h.setDraw(d)
		h.event("message")
		got := h.next()
		if d == 0 {
			if got != "gapS" {
				t.Fatalf("d=0 は眠らないはずが %s", got)
			}
		} else {
			if got != "sleep" || h.curSleep.d != jtMs(d) {
				t.Fatalf("d=%d：%d ms 眠るはずが %s", d, d, got)
			}
		}
		h.drain()
		h.finish()
	}
}

// Rand が nil：既定の乱数。眠る長さは、いつも 1〜幅−1 ms の整数（眠りを呼ぶなら）。何度やっても、いつも同じ値ではない。
func TestUnreadTabEntry_RandNil_UsesDefaultInRange(t *testing.T) {
	const width = 1000
	var calls atomic.Int64
	var bad atomic.Int64
	var lengths [width]atomic.Int64
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	tab, err := NewUnreadTabJitter(ctx, jtNoFetch, JitterOptions{
		WidthMs: width,
		Sleep: func(_ context.Context, d time.Duration) bool {
			calls.Add(1)
			if d <= 0 || d%ms != 0 || d > jtMs(width-1) {
				bad.Add(1)
			} else {
				lengths[int(d/ms)].Add(1)
			}
			return true
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 300; i++ {
		tab.OnEvent("message")
		jtWaitTab(t, tab)
	}
	if bad.Load() != 0 {
		t.Errorf("範囲の外の眠りが %d 回", bad.Load())
	}
	kinds := 0
	for i := range lengths {
		if lengths[i].Load() > 0 {
			kinds++
		}
	}
	// 300 回で、眠る長さが 1 種類だけ、または眠りが 1 回もない、ということは、既定の乱数を使っていない。
	if kinds < 2 {
		t.Errorf("既定の乱数で 300 回引いて、眠る長さが %d 種類（眠り %d 回）。乱数を使っていない", kinds, calls.Load())
	}
	if tab.Fetches() != 300 {
		t.Errorf("Fetches %d（300 のはず）", tab.Fetches())
	}
}

// Sleep が nil：本物の SleepWait を使う。眠りが過ぎれば読み、ctx が終われば（眠りの途中でも）読まずに OnDrop を 1 回呼ぶ。
func TestUnreadTabEntry_SleepNil_UsesSleepWait(t *testing.T) {
	t.Run("過ぎれば読む", func(t *testing.T) {
		var fetches atomic.Int64
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		tab, err := NewUnreadTabJitter(ctx, func(context.Context) error { fetches.Add(1); return nil }, JitterOptions{
			WidthMs: 2, Rand: func(int) int { return 1 }, // 1 ms だけ眠る
		})
		if err != nil {
			t.Fatal(err)
		}
		tab.OnEvent("message")
		jtWaitTab(t, tab)
		if fetches.Load() != 1 || tab.Fetches() != 1 {
			t.Errorf("眠りが過ぎたら読むはず: fetch %d・Fetches %d", fetches.Load(), tab.Fetches())
		}
	})
	t.Run("ctx の終わりで読まずに止まる", func(t *testing.T) {
		var fetches, drops atomic.Int64
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		tab, err := NewUnreadTabJitter(ctx, func(context.Context) error { fetches.Add(1); return nil }, JitterOptions{
			WidthMs: 1000,
			// 乱数を引く時点で ctx を終わらせる（長い眠りに入る前に終わっているので、時間に頼らない）。
			Rand:   func(int) int { cancel(); return 999 },
			OnDrop: func() { drops.Add(1) },
		})
		if err != nil {
			t.Fatal(err)
		}
		tab.OnEvent("message")
		jtWaitTab(t, tab)
		if fetches.Load() != 0 || tab.Fetches() != 0 {
			t.Errorf("ctx が終わっているので読まないはず: fetch %d・Fetches %d", fetches.Load(), tab.Fetches())
		}
		if drops.Load() != 1 {
			t.Errorf("OnDrop %d 回（1 回のはず）", drops.Load())
		}
	})
}

// OnDrop が nil：打ち切りの数を数えないだけで、止まる・落ちない。
func TestUnreadTabEntry_OnDropNil_DoesNothing(t *testing.T) {
	h := jtNew(t, 50, func(o *JitterOptions) { o.OnDrop = nil })
	h.noDropCount = true // OnDrop がないので、数は 0 のまま（U3 の「数えられたか」は見ない）
	h.setDraw(0)
	h.event("message")
	if got := h.next(); got != "gapS" {
		t.Fatalf("gapS のはずが %s", got)
	}
	h.cancelTab()
	h.drain() // 始めなかった読みを数える所を通る（OnDrop が nil でも落ちない）
	h.waitTab()
	if h.tab.Fetches() != 0 || h.drops.Load() != 0 {
		t.Errorf("Fetches %d・OnDrop %d（0・0 のはず）", h.tab.Fetches(), h.drops.Load())
	}
	h.finish()
}

// ctx が終わったあとの「Wait が返る」道が、見切りの中で返ること（差しかえた眠りが ctx で戻る道）。
func TestUnreadTabEntry_WaitReturnsAfterCancelDuringSleep(t *testing.T) {
	h := jtNew(t, 50, nil)
	h.setDraw(30)
	h.event("message")
	if got := h.next(); got != "sleep" {
		t.Fatalf("sleep のはずが %s", got)
	}
	h.spawnWaiters(4)
	h.cancelTab()
	if !h.retSleep(false) {
		t.Fatal("ctx が終わったあとは、眠りを false で戻せるはず")
	}
	h.waitWaiters() // 見切りつきで、4 人の Wait が全部返るのを待つ
	if h.drops.Load() != 1 || h.tab.Fetches() != 0 {
		t.Errorf("OnDrop %d・Fetches %d（1・0 のはず）", h.drops.Load(), h.tab.Fetches())
	}
	h.finish()
}
