package bench

import (
	"context"
	"errors"
	"sync"
	"time"
)

// ErrRestarted は、打ち直す形（LatestTab）が前の読みをやめたときの理由（context.Cause）。
// 止める合図は context.Canceled のまま（DB 設計書 7.7「画面のまね（L-70）」の表 B）。
var ErrRestarted = errors.New("LatestTab: 新しい知らせで読み直したので、前の読みをやめました")

// LatestTab は、画面の「前の読みをやめて、すぐ読み直す」部品のまね（WorkspacePage・WorkspacesProvider の load。
// currentRef.current?.abort() のあとに新しく聞く形）。DB 設計書 7.7「画面のまね（L-70）」の表 B。
// fetch（呼ぶ側の関数）は打って返事を受けるだけで、数える関数 record を返す。「数える読みか」は、fetch が戻ったあと
// 鍵の中で 1 回で決め（その読みがまだ今の読みか）、鍵の外で record(counted) を呼ぶ（V1・表 B2）。
// LatestTab は「打った」「やめた」の数と、since（答えていない一番早い知らせの時刻）を持つ。
type LatestTab struct {
	ctx   context.Context
	fetch func(c context.Context, since time.Time) (record func(counted bool))
	now   func() time.Time

	mu sync.Mutex
	// cur は、今の数える読み（なければ nil）。打ち直すとき、この読みを ErrRestarted でやめる。
	cur *latestRead
	// pending は、答えていない一番早い知らせの時刻（0 ならない）。打ち直しても残し、数える読みが戻ったときに空にする（K4）。
	pending  time.Time
	fetches  int
	restarts int
	// running は、戻っていない読みの数（やめた読みもふくむ）。足すのは止める合図を見たのと同じ鍵の中だけ。
	// Wait は 0 になるまで idle で待つ（WaitGroup だと、0 のときの Add と Wait が重なって落ちるため。V2）。
	running int
	idle    *sync.Cond
}

type latestRead struct {
	cancel context.CancelCauseFunc
}

// NewLatestTab は、打ち直す形のタブを作る。ctx か fetch が nil なのは呼ぶ側のまちがいなので panic。now が nil なら time.Now。
func NewLatestTab(ctx context.Context, fetch func(c context.Context, since time.Time) (record func(counted bool)), now func() time.Time) *LatestTab {
	if ctx == nil {
		panic("LatestTab: ctx が nil です")
	}
	if fetch == nil {
		panic("LatestTab: fetch が nil です")
	}
	if now == nil {
		now = time.Now
	}
	t := &LatestTab{ctx: ctx, fetch: fetch, now: now}
	t.idle = sync.NewCond(&t.mu)
	return t
}

// OnEvent は、読み直しの知らせを 1 つ受ける（受ける種類かは呼ぶ側が決める）。止める合図のあとは何もしない。
// 打っている読みがあれば ErrRestarted でやめ、すぐ新しい読みを打つ（画面と同じく待たない）。
func (t *LatestTab) OnEvent() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ctx.Err() != nil {
		return
	}
	if t.pending.IsZero() {
		t.pending = t.now()
	}
	if t.cur != nil {
		t.cur.cancel(ErrRestarted)
		t.restarts++
	}
	c, cancel := context.WithCancelCause(t.ctx)
	r := &latestRead{cancel: cancel}
	t.cur = r
	t.fetches++
	since := t.pending
	t.running++
	go func() {
		record := t.fetch(c, since)
		t.mu.Lock()
		// 「数える読みか」はここで 1 回だけ決める（V1）。まだ今の読みなら、since の知らせに答えたので空にする。
		// 返事のあと鍵を取る前に打ち直されていたら、新しい読みが同じ起点に答えるので、pending は残して数えない。
		counted := t.cur == r
		if counted {
			t.cur = nil
			t.pending = time.Time{}
		}
		t.mu.Unlock()
		cancel(nil)
		// 数えるのは鍵の外（呼ぶ側の数える関数が、ほかの鍵を取るため）。数え終わってから「戻った」にする
		// （Wait のあとに数えが足されないように。N4）。
		if record != nil {
			record(counted)
		}
		t.mu.Lock()
		t.running--
		if t.running == 0 {
			t.idle.Broadcast()
		}
		t.mu.Unlock()
	}()
}

// Wait は、打った読みが全部（やめた読みもふくむ）戻って数え終わるまで待つ（V2。何人同時に呼んでもよい）。
// fetch が ctx で戻ることが前提。止める合図のあとに呼べば、そのあと新しい読みは始まらない。
func (t *LatestTab) Wait() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.running > 0 {
		t.idle.Wait()
	}
}

// Fetches は、打った読みの数（やめた読みもふくむ）。
func (t *LatestTab) Fetches() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.fetches
}

// Restarts は、打ち直しでやめた読みの数。
func (t *LatestTab) Restarts() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.restarts
}
