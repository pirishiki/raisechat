package bench

import (
	"context"
	"sync"
	"time"
)

// rosterBatch は、名簿を 1 回に読む人数（web/src/lib/roster.tsx の BATCH）。
const rosterBatch = 100

// RosterOptions は、名簿のまねの差しかえ口。
type RosterOptions struct {
	// After0 は、0ms の待ちを置く関数（nil なら time.AfterFunc(0, f)）。テストは手で鳴らす。
	After0 func(f func())
	// Now は今の時刻（nil なら time.Now）。
	Now func() time.Time
	// OnDrop は、止める合図で最後まで打たずに終わった flush 1 本ごとに呼ぶ（nil なら数えない）。
	OnDrop func()
}

type rosterSinceKey struct{}

type rosterLastKey struct{}

// RosterLast は、fetch に渡した ctx から、そのページが flush の最後のページかを取り出す（DB 設計書 7.7 の表 K）。
func RosterLast(c context.Context) bool {
	v, _ := c.Value(rosterLastKey{}).(bool)
	return v
}

// RosterSince は、fetch に渡した ctx から、その flush を始めた理由の resync の時刻を取り出す（なければ 0）。
func RosterSince(c context.Context) time.Time {
	t, _ := c.Value(rosterSinceKey{}).(time.Time)
	return t
}

// RosterTab は、画面の名簿（web/src/lib/roster.tsx の refreshAll・request・flush）のまね。
// resync のたびに覚えた人を頼み、0ms の待ちのあと flush を 1 本動かす。flush は 100 人ずつ順に読む。
// 画面は flush の途中かを見ないので、flush 中に頼まれると 2 本目が並んで走る（DB 設計書 7.7「画面のまね（L-70）」の表 C）。
// 失敗のあとの聞き直しはまねない（K12）。数えるのは fetch の中。
type RosterTab struct {
	ctx   context.Context
	ids   []int64
	fetch func(c context.Context, ids []int64) error
	o     RosterOptions

	mu sync.Mutex
	// waiting は、0ms の待ちを置いているか（待ちは 1 つだけ）。since は、その待ちのあとの flush の起点。
	waiting bool
	since   time.Time
	flushes int
	pages   int
	// running は、置いた待ちと動いている flush の数。足すのは止める合図を見たのと同じ鍵の中だけ。
	// Wait は 0 になるまで idle で待ち、OnDrop を呼び終えてから返る（V2）。
	running int
	idle    *sync.Cond
}

// NewRosterTab は、名簿のまねを作る。ctx か fetch が nil なのは呼ぶ側のまちがいなので panic。
func NewRosterTab(ctx context.Context, ids []int64, fetch func(c context.Context, ids []int64) error, o RosterOptions) *RosterTab {
	if ctx == nil {
		panic("RosterTab: ctx が nil です")
	}
	if fetch == nil {
		panic("RosterTab: fetch が nil です")
	}
	if o.After0 == nil {
		o.After0 = func(f func()) { time.AfterFunc(0, f) }
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	r := &RosterTab{ctx: ctx, ids: append([]int64(nil), ids...), fetch: fetch, o: o}
	r.idle = sync.NewCond(&r.mu)
	// 止める合図で、まだ始めていない flush（置いた待ち）を打ち切りに数える。
	context.AfterFunc(ctx, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.waiting {
			r.waiting = false
			r.dropLocked()
			r.doneLocked()
		}
	})
	return r
}

// doneLocked は、置いた待ち・flush が 1 つ終わった（鍵の中で呼ぶ）。
func (r *RosterTab) doneLocked() {
	r.running--
	if r.running == 0 {
		r.idle.Broadcast()
	}
}

func (r *RosterTab) dropLocked() {
	if r.o.OnDrop != nil {
		r.o.OnDrop()
	}
}

// OnResync は、resync を 1 つ受ける。止める合図のあとは何もしない。
func (r *RosterTab) OnResync() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.ctx.Err() != nil {
		return
	}
	if r.waiting {
		// 待ちは 1 つ。起点は早いほうのまま。
		return
	}
	r.waiting = true
	r.since = r.o.Now()
	r.running++
	r.o.After0(r.onTimer)
}

// onTimer は、0ms の待ちが鳴ったとき。止める合図のあとなら始めない（その分は止める合図のときに数え済み）。
func (r *RosterTab) onTimer() {
	r.mu.Lock()
	if !r.waiting {
		r.mu.Unlock()
		return
	}
	if r.ctx.Err() != nil {
		// 止める合図の AfterFunc より先に鳴った：ここで打ち切りに数える。
		r.waiting = false
		r.dropLocked()
		r.doneLocked()
		r.mu.Unlock()
		return
	}
	r.waiting = false
	since := r.since
	r.since = time.Time{}
	r.flushes++
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		r.doneLocked()
		r.mu.Unlock()
	}()
	c := context.WithValue(r.ctx, rosterSinceKey{}, since)
	for i := 0; i < len(r.ids); i += rosterBatch {
		if r.ctx.Err() != nil {
			// 途中のページで止めた：残りを打たずに終わる flush を 1 回数える。
			r.mu.Lock()
			r.dropLocked()
			r.mu.Unlock()
			return
		}
		end := min(i+rosterBatch, len(r.ids))
		r.mu.Lock()
		r.pages++
		r.mu.Unlock()
		// 最後のページだけ、速さ（起点から flush の終わりまで）を数える印をつける。
		_ = r.fetch(context.WithValue(c, rosterLastKey{}, end == len(r.ids)), r.ids[i:end])
	}
}

// Wait は、置いた待ちと flush が全部終わるまで待つ（OnDrop を呼び終えてから返る。V2。何人同時に呼んでもよい）。
func (r *RosterTab) Wait() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for r.running > 0 {
		r.idle.Wait()
	}
}

// Pages は、打ったページ（HTTP）の数（V9）。
func (r *RosterTab) Pages() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pages
}

// Flushes は、始めた flush の数。
func (r *RosterTab) Flushes() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.flushes
}
