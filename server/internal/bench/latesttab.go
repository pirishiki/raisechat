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
// 数えるのは fetch（呼ぶ側の関数）の中：fetch は、自分の ctx の理由が ErrRestarted なら「やめた」、
// そうでなければ countS2Read の決まりで数える。LatestTab は「打った」「やめた」の数と、since（答えていない一番早い知らせの時刻）を持つ。
type LatestTab struct {
	ctx   context.Context
	fetch func(c context.Context, since time.Time) error
	now   func() time.Time

	mu sync.Mutex
	// cur は、今の数える読み（なければ nil）。打ち直すとき、この読みを ErrRestarted でやめる。
	cur *latestRead
	// pending は、答えていない一番早い知らせの時刻（0 ならない）。打ち直しても残し、数える読みが戻ったときに空にする（K4）。
	pending  time.Time
	fetches  int
	restarts int
	// all は、打った読みの全部（やめた読みもふくむ）。Wait は全部が戻るまで待つ
	// （やめた読みの数えが片づけのあとに足されないように。N4・N11）。
	all sync.WaitGroup
}

type latestRead struct {
	cancel context.CancelCauseFunc
}

// NewLatestTab は、打ち直す形のタブを作る。ctx か fetch が nil なのは呼ぶ側のまちがいなので panic。now が nil なら time.Now。
func NewLatestTab(ctx context.Context, fetch func(c context.Context, since time.Time) error, now func() time.Time) *LatestTab {
	if ctx == nil {
		panic("LatestTab: ctx が nil です")
	}
	if fetch == nil {
		panic("LatestTab: fetch が nil です")
	}
	if now == nil {
		now = time.Now
	}
	return &LatestTab{ctx: ctx, fetch: fetch, now: now}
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
	t.all.Add(1)
	go func() {
		defer t.all.Done()
		_ = t.fetch(c, since)
		t.mu.Lock()
		// 打ち直されていない読み（数える読み）が戻った：since の知らせに答えたので空にする。
		// 打ち直された読みは、新しい読みがその知らせに答えるので、pending は残す。
		if t.cur == r {
			t.cur = nil
			t.pending = time.Time{}
		}
		t.mu.Unlock()
		cancel(nil)
	}()
}

// Wait は、打った読みが全部（やめた読みもふくむ）戻るまで待つ。fetch が ctx で戻ることが前提。
func (t *LatestTab) Wait() { t.all.Wait() }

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
