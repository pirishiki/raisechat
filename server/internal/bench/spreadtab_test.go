package bench

// 画面の「ずらす・1 本ずつ・途中に来たら終わってからもう 1 回」（L-70・Q-579〜Q-586）のまねのテスト。
// 確かめる決まり：DB 設計書 7.7 の表 B3（ワークスペース・一覧）・表 C2（名簿）と、部品ごとの範囲（Q-584）。

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Q-584：200 なら、会話の列 0〜99・未読 100〜199・ほか 0〜199。0 はずらさない。奇数・下の端の 2 でも、範囲は切れ目なく分かれる。
func TestSpreadRanges(t *testing.T) {
	for _, tc := range []struct {
		jitter              int
		pane, unread, other spreadRange
	}{
		{0, spreadRange{0, 0}, spreadRange{0, 0}, spreadRange{0, 0}},
		{2, spreadRange{0, 1}, spreadRange{1, 1}, spreadRange{0, 2}},
		{3, spreadRange{0, 1}, spreadRange{1, 2}, spreadRange{0, 3}},
		{200, spreadRange{0, 100}, spreadRange{100, 100}, spreadRange{0, 200}},
		{1000, spreadRange{0, 500}, spreadRange{500, 500}, spreadRange{0, 1000}},
	} {
		p, u, o := spreadRanges(tc.jitter)
		if p != tc.pane || u != tc.unread || o != tc.other {
			t.Errorf("幅 %d：会話の列 %+v・未読 %+v・ほか %+v（%+v・%+v・%+v のはず）", tc.jitter, p, u, o, tc.pane, tc.unread, tc.other)
		}
	}
}

// 眠る長さは MinMs〜MinMs+WidthMs−1。乱数が範囲の外を返しても、端に寄せる。
func TestSpreadJitterMin(t *testing.T) {
	for _, tc := range []struct{ rand, wantMs int }{{0, 100}, {99, 199}, {150, 199}, {-1, 100}} {
		var slept atomic.Int64
		tab, err := NewUnreadTabJitter(testwait.Context(t), func(context.Context) error { return nil }, JitterOptions{
			MinMs: 100, WidthMs: 100,
			Rand:  func(int) int { return tc.rand },
			Sleep: func(_ context.Context, d time.Duration) bool { slept.Store(d.Milliseconds()); return true },
		})
		if err != nil {
			t.Fatal(err)
		}
		tab.OnEvent("message")
		l70Within(t, "Wait", tab.Wait)
		if got := slept.Load(); got != int64(tc.wantMs) {
			t.Errorf("乱数 %d で %d ms 眠った（%d のはず）", tc.rand, got, tc.wantMs)
		}
	}
	for _, o := range []JitterOptions{{MinMs: -1, WidthMs: 10}, {MinMs: 5}, {MinMs: 501, WidthMs: 500}} {
		if _, err := NewUnreadTabJitter(testwait.Context(t), func(context.Context) error { return nil }, o); err == nil {
			t.Errorf("%+v を受けた（断るはず）", o)
		}
	}
}

// spFix は、眠りと読みを手で進める部品の入れ物。
type spFix struct {
	t       *testing.T
	sleeps  chan chan bool // 眠りに入るたびに 1 つ。true を送ると眠りが過ぎる
	reads   chan spRead
	dropped atomic.Int64
	clock   atomic.Int64
}

type spRead struct {
	since  time.Time
	last   bool
	n      int
	ctx    context.Context
	answer chan error
}

func spNew(t *testing.T) *spFix {
	return &spFix{t: t, sleeps: make(chan chan bool, 8), reads: make(chan spRead, 8)}
}

func (f *spFix) now() time.Time { return time.Unix(f.clock.Load(), 0) }

func (f *spFix) options() JitterOptions {
	return JitterOptions{WidthMs: 200, Rand: func(int) int { return 1 }, OnDrop: func() { f.dropped.Add(1) },
		Sleep: func(c context.Context, _ time.Duration) bool {
			wake := make(chan bool, 1)
			f.sleeps <- wake
			select {
			case <-c.Done():
				return false
			case v := <-wake:
				return v
			}
		}}
}

func (f *spFix) read(c context.Context, r spRead) error {
	r.ctx, r.answer = c, make(chan error, 1)
	f.reads <- r
	select {
	case <-c.Done():
		return c.Err()
	case err := <-r.answer:
		return err
	}
}

func spTake[T any](t *testing.T, what string, ch chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-testwait.After():
		t.Fatalf("%s が来ない", what)
		panic("ここには来ない")
	}
}

// 続けて来た知らせは、眠りの間なら 1 回の読みに、読んでいる途中なら「終わってからもう 1 回（ずらさない）」に
// まとまる。今の読みはやめない（Q-583）。速さの起点は、その読みが答える一番早い知らせ。
func TestSpreadTab_BurstIsOneReadThenAgain(t *testing.T) {
	f := spNew(t)
	tab := NewSpreadTab(testwait.Context(t), func(c context.Context, since time.Time) error {
		return f.read(c, spRead{since: since})
	}, f.now, f.options())
	f.clock.Store(10)
	tab.OnEvent()
	wake := spTake(t, "眠り", f.sleeps)
	f.clock.Store(11)
	tab.OnEvent()
	wake <- true
	first := spTake(t, "1 回目の読み", f.reads)
	if first.since.Unix() != 10 {
		t.Errorf("1 回目の起点 %d（一番早い 10 のはず）", first.since.Unix())
	}
	f.clock.Store(20)
	tab.OnEvent()
	f.clock.Store(21)
	tab.OnEvent()
	if first.ctx.Err() != nil {
		t.Error("読んでいる途中の知らせで、今の読みをやめた（Q-583 ではやめない）")
	}
	first.answer <- nil
	second := spTake(t, "もう 1 回の読み", f.reads)
	if second.since.Unix() != 20 {
		t.Errorf("もう 1 回の起点 %d（20 のはず）", second.since.Unix())
	}
	second.answer <- nil
	l70Within(t, "Wait", tab.Wait)
	if n := tab.Fetches(); n != 2 {
		t.Errorf("読み %d 回（2 回のはず）", n)
	}
	if len(f.sleeps) != 0 {
		t.Error("もう 1 回の前にも眠った（ずらさないはず）")
	}
}

// 名簿（Q-585）：100 人ずつ順に読み、読んでいる途中の resync では並べて走らず、終わってからもう 1 回。
func TestSpreadRoster_OneAtATime(t *testing.T) {
	f := spNew(t)
	r := NewSpreadRoster(testwait.Context(t), rsRange(0, 101), func(c context.Context, ids []int64) error {
		return f.read(c, spRead{since: RosterSince(c), last: RosterLast(c), n: len(ids)})
	}, f.now, f.options())
	f.clock.Store(10)
	r.OnResync()
	spTake(t, "眠り", f.sleeps) <- true
	p1 := spTake(t, "1 ページ目", f.reads)
	f.clock.Store(20)
	r.OnResync()
	if len(f.sleeps) != 0 || len(f.reads) != 0 {
		t.Error("読んでいる途中の resync で、もう 1 本が動き出した")
	}
	if p1.n != 100 || p1.last || p1.since.Unix() != 10 {
		t.Errorf("1 ページ目 人数 %d・最後 %v・起点 %d（100・false・10 のはず）", p1.n, p1.last, p1.since.Unix())
	}
	p1.answer <- context.DeadlineExceeded // 失敗しても、残りのページは打つ
	p2 := spTake(t, "2 ページ目", f.reads)
	if p2.n != 1 || !p2.last || p2.since.Unix() != 10 {
		t.Errorf("2 ページ目 人数 %d・最後 %v・起点 %d（1・true・10 のはず）", p2.n, p2.last, p2.since.Unix())
	}
	p2.answer <- nil
	for range 2 {
		p := spTake(t, "もう 1 回のページ", f.reads)
		if p.since.Unix() != 20 {
			t.Errorf("もう 1 回の起点 %d（20 のはず）", p.since.Unix())
		}
		p.answer <- nil
	}
	l70Within(t, "Wait", r.Wait)
	if r.Pages() != 4 || f.dropped.Load() != 0 {
		t.Errorf("ページ %d・打ち切り %d（4・0 のはず）", r.Pages(), f.dropped.Load())
	}
}

// 止める合図：眠っている間なら 1 回、名簿の途中のページなら残りの分で 1 回、打ち切りに数える。止めたあとの知らせは何もしない。
func TestSpread_StopCountsDropped(t *testing.T) {
	t.Run("眠りの間", func(t *testing.T) {
		f := spNew(t)
		c, stop := context.WithCancel(testwait.Context(t))
		tab := NewSpreadTab(c, func(c context.Context, _ time.Time) error { return f.read(c, spRead{}) }, f.now, f.options())
		tab.OnEvent()
		spTake(t, "眠り", f.sleeps)
		stop()
		l70Within(t, "Wait", tab.Wait)
		tab.OnEvent()
		l70Within(t, "Wait", tab.Wait)
		if tab.Fetches() != 0 || f.dropped.Load() != 1 {
			t.Errorf("読み %d・打ち切り %d（0・1 のはず）", tab.Fetches(), f.dropped.Load())
		}
	})
	t.Run("名簿の 1 ページ目", func(t *testing.T) {
		f := spNew(t)
		c, stop := context.WithCancel(testwait.Context(t))
		r := NewSpreadRoster(c, rsRange(0, 101), func(c context.Context, _ []int64) error { return f.read(c, spRead{}) }, f.now, f.options())
		r.OnResync()
		spTake(t, "眠り", f.sleeps) <- true
		spTake(t, "1 ページ目", f.reads)
		stop()
		l70Within(t, "Wait", r.Wait)
		if r.Pages() != 1 || f.dropped.Load() != 1 {
			t.Errorf("ページ %d・打ち切り %d（1・1 のはず）", r.Pages(), f.dropped.Load())
		}
	})
}

// タブの集まりで、ずらす幅が部品に正しく渡る：眠る長さの範囲が、会話の列 0〜・未読 半分〜・ほか 0〜全部。
// 続けて来た channels で、ワークスペースの読みは、ずらす幅があれば 1 回にまとまり、打ち直しは 0。
func TestWaveTabs_SpreadReachesEveryPart(t *testing.T) {
	f := wtNew(t)
	gate := make(chan struct{})
	slept := make(chan time.Duration, 32)
	f.sleepFn = func(c context.Context, d time.Duration) bool {
		slept <- d
		select {
		case <-gate:
			return true
		case <-c.Done():
			return false
		}
	}
	d := f.deps()
	d.Rand = func(n int) int { return n - 1 } // いつも上の端
	w, err := openWaveTabs(f.parent, wtSetup(wtPeople(1), 1, 200), f.rw, d)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.shutdown)
	f.hello(0)
	count := map[time.Duration]int{}
	for range 5 {
		count[spTake(t, "部品の眠り", slept)]++
	}
	// 会話の列 99・未読 199・ワークスペース 199・一覧 199・名簿 199。
	if count[99*time.Millisecond] != 1 || count[199*time.Millisecond] != 4 {
		t.Errorf("眠る長さ %v（99ms が 1・199ms が 4 のはず）", count)
	}
	for range 5 {
		f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
	}
	close(gate)
	f.waitKinds(1, wtKinds...)
	wtFinish(t, w, wtLong)
	if n := f.count("workspace"); n != 1 {
		t.Errorf("ワークスペースの読み %d 回（眠りの間の知らせは 1 回にまとまるはず）", n)
	}
	if n := w.restarts.Load(); n != 0 {
		t.Errorf("打ち直しでやめた読み %d（0 のはず）", n)
	}
}
