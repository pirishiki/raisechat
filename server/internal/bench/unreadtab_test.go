package bench

// 確かめる決まり：DB 設計書 7.7「UnreadTab」の行（7.4 S2 の「画面と同じく、1 タブで同時は 1 本、重なったら終わったあとに
// 1 回だけ打ち直す」。web/src/unread/UnreadProvider.tsx のまね）。
//   - OnEvent：message・message_changed・read・channels・members・resync のどれかなら読み直す。ほかの種類は何もしない
//   - 読み直しの途中に来たら、すぐには打たず、終わったあとに 1 回だけ打ち直す（途中に何回来ても 1 回）
//   - Wait()：打ち直しまで全部終わるのを待つ。Fetches()：打った回数
//
// 時間では待たない。読み直しの中身（fetch）を、チャンネルで止める・放す入れものに差しかえて確かめる。
// 見切りは testwait の After だけ（壊れたときに止まらなくなるのを防ぐ）。

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

var unreadEvents = []string{"message", "message_changed", "read", "channels", "members", "resync"}
var notUnreadEvents = []string{"typing", "presence", "", "message_deleted", "messages", "reaction", "ping", "unknown", "message ", " read", "Read"}

// gatedFetch は、止めたり放したりできる fetch。
type gatedFetch struct {
	calls     atomic.Int64
	active    atomic.Int64
	maxActive atomic.Int64
	started   chan struct{} // fetch が始まるたびに 1 つ入る
	gate      chan struct{} // 1 つ入れると、止まっている fetch が 1 つ終わる（nil なら止めない）
	failFirst bool
	ctxNil    atomic.Bool
}

func newGated(blocking bool) *gatedFetch {
	g := &gatedFetch{started: make(chan struct{}, 10000)}
	if blocking {
		g.gate = make(chan struct{}, 10000)
	}
	return g
}

func (g *gatedFetch) fetch(ctx context.Context) error {
	n := g.calls.Add(1)
	if ctx == nil {
		g.ctxNil.Store(true)
	}
	a := g.active.Add(1)
	for {
		m := g.maxActive.Load()
		if a <= m || g.maxActive.CompareAndSwap(m, a) {
			break
		}
	}
	g.started <- struct{}{}
	if g.gate != nil {
		select {
		case <-g.gate:
		case <-testwait.After():
		}
	}
	g.active.Add(-1)
	if g.failFirst && n == 1 {
		return errors.New("読み直しに失敗")
	}
	return nil
}

// waitStarted は、fetch が 1 つ始まるのを待つ。
func (g *gatedFetch) waitStarted(t *testing.T) {
	t.Helper()
	select {
	case <-g.started:
	case <-testwait.After():
		t.Fatal("fetch が始まらない")
	}
}

// waitDone は、tab.Wait() が終わるのを待つ（終わらないときは止める）。
func waitDone(t *testing.T, tab *UnreadTab) {
	t.Helper()
	done := make(chan struct{})
	go func() { tab.Wait(); close(done) }()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatal("Wait が終わらない")
	}
}

// 6 つの種類は、それぞれ 1 回読み直す。
func TestUnreadTab_EachKnownEventFetchesOnce(t *testing.T) {
	for _, ev := range unreadEvents {
		g := newGated(false)
		tab := NewUnreadTab(g.fetch)
		tab.OnEvent(ev)
		waitDone(t, tab)
		if g.calls.Load() != 1 || tab.Fetches() != 1 {
			t.Errorf("%q: fetch %d 回・Fetches %v（期待 1）", ev, g.calls.Load(), tab.Fetches())
		}
	}
}

// ほかの種類（入力中・存在・空・似た名前・大文字小文字・前後の空白）は何もしない。
func TestUnreadTab_OtherEventsDoNothing(t *testing.T) {
	g := newGated(false)
	tab := NewUnreadTab(g.fetch)
	for _, ev := range notUnreadEvents {
		tab.OnEvent(ev)
	}
	waitDone(t, tab)
	if g.calls.Load() != 0 || tab.Fetches() != 0 {
		t.Fatalf("読み直さないはずが fetch %d 回・Fetches %v", g.calls.Load(), tab.Fetches())
	}
}

// 何も起きていないときの Wait はすぐ終わる。
func TestUnreadTab_WaitWhenIdle(t *testing.T) {
	tab := NewUnreadTab(newGated(false).fetch)
	waitDone(t, tab)
	if tab.Fetches() != 0 {
		t.Fatalf("Fetches = %v", tab.Fetches())
	}
}

// fetch には ctx が渡る（nil ではない）。
func TestUnreadTab_FetchGetsContext(t *testing.T) {
	g := newGated(false)
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("read")
	waitDone(t, tab)
	if g.ctxNil.Load() {
		t.Fatal("fetch に nil の ctx が渡った")
	}
}

// 途中に来たら、すぐには打たない。終わったあとに 1 回だけ打ち直す（途中に何回来ても 1 回）。
func TestUnreadTab_EventsDuringFetch_CollapseToOneRerun(t *testing.T) {
	g := newGated(true)
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("message")
	g.waitStarted(t) // 1 本目が止まっている

	// 途中に、いろいろな種類を何回も。読み直す種類だけが「打ち直しの印」になる。
	for i := 0; i < 5; i++ {
		for _, ev := range unreadEvents {
			tab.OnEvent(ev)
		}
	}
	if got := g.calls.Load(); got != 1 {
		t.Fatalf("途中に来ても、すぐには打たないはず: fetch %d 回", got)
	}
	if g.maxActive.Load() != 1 {
		t.Fatalf("同時に 2 本動いた: %d", g.maxActive.Load())
	}

	g.gate <- struct{}{} // 1 本目を終わらせる
	g.waitStarted(t)     // 打ち直しが 1 本始まる
	g.gate <- struct{}{} // 打ち直しも終わらせる
	waitDone(t, tab)
	if g.calls.Load() != 2 || tab.Fetches() != 2 {
		t.Fatalf("1 本目＋打ち直し 1 回 = 2 回のはず: fetch %d・Fetches %v", g.calls.Load(), tab.Fetches())
	}
	if g.maxActive.Load() != 1 {
		t.Fatalf("同時に 2 本動いた: %d", g.maxActive.Load())
	}
}

// 途中に来たのが「読み直さない種類」だけなら、打ち直さない。
func TestUnreadTab_UnrelatedEventsDuringFetch_NoRerun(t *testing.T) {
	g := newGated(true)
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("read")
	g.waitStarted(t)
	for _, ev := range notUnreadEvents {
		tab.OnEvent(ev)
	}
	g.gate <- struct{}{}
	waitDone(t, tab)
	if g.calls.Load() != 1 || tab.Fetches() != 1 {
		t.Fatalf("打ち直しは要らない: fetch %d 回・Fetches %v", g.calls.Load(), tab.Fetches())
	}
}

// 打ち直しの途中にまた来たら、そのあとにもう 1 回（鎖になるが、1 つの途中につき 1 回だけ）。
func TestUnreadTab_EventsDuringRerun_OneMoreRerun(t *testing.T) {
	g := newGated(true)
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("message")
	g.waitStarted(t)
	tab.OnEvent("read") // 1 本目の途中
	g.gate <- struct{}{}
	g.waitStarted(t) // 打ち直し（2 本目）が始まった
	tab.OnEvent("members")
	tab.OnEvent("members")
	if g.calls.Load() != 2 {
		t.Fatalf("2 本目の途中では打たない: %d", g.calls.Load())
	}
	g.gate <- struct{}{}
	g.waitStarted(t) // 3 本目
	g.gate <- struct{}{}
	waitDone(t, tab)
	if g.calls.Load() != 3 || tab.Fetches() != 3 {
		t.Fatalf("3 回のはず: fetch %d・Fetches %v", g.calls.Load(), tab.Fetches())
	}
}

// 終わったあとに来たら、新しく 1 回打つ（前の回に引きずられない）。
func TestUnreadTab_EventAfterIdle_FetchesAgain(t *testing.T) {
	g := newGated(false)
	tab := NewUnreadTab(g.fetch)
	for i := 1; i <= 4; i++ {
		tab.OnEvent("channels")
		waitDone(t, tab)
		if g.calls.Load() != int64(i) || int64(tab.Fetches()) != int64(i) {
			t.Fatalf("%d 回目: fetch %d・Fetches %v", i, g.calls.Load(), tab.Fetches())
		}
	}
}

// 多数の goroutine から同時に来ても、途中なら 1 本目＋打ち直し 1 回 = 2 回。同時に 2 本は動かない。
func TestUnreadTab_ConcurrentEventsDuringFetch(t *testing.T) {
	g := newGated(true)
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("message")
	g.waitStarted(t)

	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			tab.OnEvent(unreadEvents[i%len(unreadEvents)])
			tab.OnEvent(notUnreadEvents[i%len(notUnreadEvents)])
		}(i)
	}
	wg.Wait()
	if g.calls.Load() != 1 {
		t.Fatalf("途中に来ただけでは打たない: %d", g.calls.Load())
	}
	g.gate <- struct{}{}
	g.waitStarted(t)
	g.gate <- struct{}{}
	waitDone(t, tab)
	if g.calls.Load() != 2 || tab.Fetches() != 2 {
		t.Fatalf("2 回のはず: fetch %d・Fetches %v", g.calls.Load(), tab.Fetches())
	}
	if g.maxActive.Load() != 1 {
		t.Fatalf("同時に 2 本動いた: %d", g.maxActive.Load())
	}
}

// 止まっていない状態で、同時に多数が来ても、同時に 2 本は動かず、最後に Wait で全部終わる（回数は 1 回以上・来た数以下）。
func TestUnreadTab_ConcurrentEventsFromIdle_NeverTwoAtOnce(t *testing.T) {
	g := newGated(false)
	tab := NewUnreadTab(g.fetch)
	var wg sync.WaitGroup
	for i := 0; i < 300; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			tab.OnEvent(unreadEvents[i%len(unreadEvents)])
		}(i)
	}
	wg.Wait()
	waitDone(t, tab)
	n := g.calls.Load()
	if n < 1 || n > 300 {
		t.Fatalf("fetch %d 回", n)
	}
	if g.maxActive.Load() != 1 {
		t.Fatalf("同時に 2 本動いた: %d", g.maxActive.Load())
	}
	if int64(tab.Fetches()) != n {
		t.Fatalf("Fetches %v と fetch の回数 %d が合わない", tab.Fetches(), n)
	}
	if g.active.Load() != 0 {
		t.Fatalf("Wait のあとに動いている fetch が残っている: %d", g.active.Load())
	}
}

// 読み直しが失敗しても、止まらない：Wait は終わり、次の知らせでまた打つ。
func TestUnreadTab_FetchError_NextEventStillFetches(t *testing.T) {
	g := newGated(false)
	g.failFirst = true
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("message")
	waitDone(t, tab)
	tab.OnEvent("message")
	waitDone(t, tab)
	if g.calls.Load() != 2 || tab.Fetches() != 2 {
		t.Fatalf("失敗のあとにも打てるはず: fetch %d・Fetches %v", g.calls.Load(), tab.Fetches())
	}
}

// 失敗した読み直しの途中に来た知らせも、打ち直しになる（失敗で印が消えない）。
func TestUnreadTab_FetchError_PendingRerunStillHappens(t *testing.T) {
	g := newGated(true)
	g.failFirst = true
	tab := NewUnreadTab(g.fetch)
	tab.OnEvent("message")
	g.waitStarted(t)
	tab.OnEvent("read")
	g.gate <- struct{}{} // 1 本目が失敗で終わる
	g.waitStarted(t)
	g.gate <- struct{}{}
	waitDone(t, tab)
	if g.calls.Load() != 2 {
		t.Fatalf("失敗のあとでも打ち直しは 1 回あるはず: %d", g.calls.Load())
	}
}
