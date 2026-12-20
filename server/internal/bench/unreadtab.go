package bench

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"
)

// reloadEvents は、画面が未読を読み直す知らせの種類（web/src/unread/UnreadProvider.tsx と同じ）。
var reloadEvents = map[string]bool{
	"message": true, "message_changed": true, "read": true, "channels": true, "members": true, "resync": true,
}

// MaxUnreadJitterMs は、ずらす幅の上限（旗 -jitter と同じ。Q-454）。
const MaxUnreadJitterMs = 1000

// JitterOptions は、ずらす形のタブの決め事（DB 設計書 7.7。Q-490）。
type JitterOptions struct {
	// WidthMs は、ずらす幅（整数のミリ秒）。眠る長さは 0〜WidthMs−1。0 でずらさない。
	WidthMs int
	// Rand は 0〜n−1 を返す乱数（n は幅）。nil なら math/rand/v2 の rand.N。鍵の外で呼ぶので、
	// いくつものタブで 1 つの関数を共有するときは、同時に呼んでも大丈夫な関数にする。
	Rand func(n int) int
	// Sleep は d だけ眠る。d が過ぎたら true、ctx が先に終わったら false。nil なら SleepWait。
	Sleep func(ctx context.Context, d time.Duration) bool
	// OnDrop は、止める合図で打たずに終わった読み 1 回ごとに呼ぶ。鍵の中で呼ぶので、中でタブの関数を呼ばない。
	OnDrop func()
}

// UnreadTab は、画面の 1 タブの「未読の読み直し」のまね（DB 設計書の 7.4 の S2・7.7。Q-490）。
// タブごとに係（goroutine）が 1 本だけ動く。係は、ずらす長さだけ自分で眠ってから打ち、
// 眠りと打つ間に来た知らせは「もう 1 回」の印 1 つにまとめる。打っている途中に知らせが来たら、
// 終わったあとに、ずらさずすぐ 1 回だけ打ち直す（途中に何回来ても 1 回。Q-451）。
type UnreadTab struct {
	fetch   func(context.Context) error
	ctx     context.Context
	widthMs int
	rand    func(n int) int
	sleep   func(context.Context, time.Duration) bool
	onDrop  func()

	// gapHookForTest は、テストが鍵の外の隙間に出来事を入れるための見張り（nil なら何もしない）。
	// "start"：眠らない道で最初の鍵を取る直前。"again"：もう 1 回を見て鍵を外した直後。
	gapHookForTest func(gap string)

	// 鍵が守るのは running・again・fetches だけ。眠りと打つ順番は、係が 1 本で決める。
	mu      sync.Mutex
	running bool
	again   bool
	fetches int
	idle    *sync.Cond
}

// NewUnreadTab は、止めない・ずらさないタブを作る。fetch は GET /api/unread を 1 回打つ処理。
func NewUnreadTab(fetch func(context.Context) error) *UnreadTab {
	return NewUnreadTabContext(context.Background(), fetch)
}

// NewUnreadTabContext は、ctx が終わったら新しく打たない・ずらさないタブを作る。
// ctx か fetch が nil なのは呼ぶ側のまちがいなので、すぐ見せるために panic にする
// （黙って Background にすると、止まらない係になる）。
func NewUnreadTabContext(ctx context.Context, fetch func(context.Context) error) *UnreadTab {
	t, err := NewUnreadTabJitter(ctx, fetch, JitterOptions{})
	if err != nil {
		panic(err)
	}
	return t
}

// NewUnreadTabJitter は、ずらす形のタブを作る（Q-490）。
func NewUnreadTabJitter(ctx context.Context, fetch func(context.Context) error, o JitterOptions) (*UnreadTab, error) {
	if ctx == nil {
		return nil, errors.New("UnreadTab: ctx が nil です")
	}
	if fetch == nil {
		return nil, errors.New("UnreadTab: fetch が nil です")
	}
	if o.WidthMs < 0 || o.WidthMs > MaxUnreadJitterMs {
		return nil, errors.New("UnreadTab: ずらす幅は 0〜1000 ms にしてください")
	}
	t := &UnreadTab{fetch: fetch, ctx: ctx, widthMs: o.WidthMs, rand: o.Rand, sleep: o.Sleep, onDrop: o.OnDrop}
	if t.rand == nil {
		t.rand = rand.N[int]
	}
	if t.sleep == nil {
		t.sleep = SleepWait
	}
	t.idle = sync.NewCond(&t.mu)
	return t, nil
}

// OnEvent は、知らせ 1 つを受け取る。読み直す種類なら、係を動かすか「もう 1 回」の印を立てる。
func (t *UnreadTab) OnEvent(eventType string) {
	if !reloadEvents[eventType] {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	// 止める合図のあとは何もしない（Q-458）。鍵の中で見るので、結果をまとめたあとに係が動き出さない。
	if t.ctx.Err() != nil {
		return
	}
	if t.running {
		t.again = true
		return
	}
	t.running = true
	go t.loop()
}

// pick は、眠る長さを決める。幅 0 なら乱数を呼ばない。範囲の外の値は端に寄せる（剰余にしない）。
func (t *UnreadTab) pick() time.Duration {
	if t.widthMs <= 0 {
		return 0
	}
	r := min(max(t.rand(t.widthMs), 0), t.widthMs-1)
	return time.Duration(r) * time.Millisecond
}

// loop は、係の 1 本の流れ（DB 設計書 7.7 の表）。
func (t *UnreadTab) loop() {
	if d := t.pick(); d > 0 {
		if !t.sleep(t.ctx, d) {
			// 眠りの途中で止める合図：受けた知らせに答える読みを始めなかったので、打ち切りに 1 回。
			t.mu.Lock()
			t.finishLocked(true)
			t.mu.Unlock()
			return
		}
	} else if t.gapHookForTest != nil {
		t.gapHookForTest("start")
	}
	for {
		t.mu.Lock()
		if t.ctx.Err() != nil {
			// 打つ直前に止める合図：始めなかった読みを 1 回数える。
			t.finishLocked(true)
			t.mu.Unlock()
			return
		}
		// 打ち始めに印を倒す：ここまでに来た知らせは、この読みに入る。
		t.again = false
		t.fetches++
		t.mu.Unlock()
		// 失敗しても、画面のように間を空けて聞き直すことはしない（測る回の中では、失敗は Tally が数える）。
		_ = t.fetch(t.ctx)
		t.mu.Lock()
		// 「もう 1 回を見る」「止める合図を見る」「止まる」は同じ 1 回の鍵の中でする
		// （鍵を外すと、その間に来た知らせが、読まれず数えられずに消えるため）。
		if !t.again {
			t.finishLocked(false)
			t.mu.Unlock()
			return
		}
		if t.ctx.Err() != nil {
			// もう 1 回が残っていたが、止める合図：始めなかった読み直しを 1 回数える。
			t.finishLocked(true)
			t.mu.Unlock()
			return
		}
		t.mu.Unlock()
		if t.gapHookForTest != nil {
			t.gapHookForTest("again")
		}
	}
}

// finishLocked は、係の終わり方（鍵を持ったまま呼ぶ）。数えるのは止まる前：Wait が返ったときには数が足されている。
func (t *UnreadTab) finishLocked(dropped bool) {
	if dropped && t.onDrop != nil {
		t.onDrop()
	}
	t.running = false
	t.again = false
	t.idle.Broadcast()
}

// Wait は、係が止まるまで待つ（何人が同時に呼んでもよい。fetch が ctx で戻ることが前提）。
func (t *UnreadTab) Wait() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.running {
		t.idle.Wait()
	}
}

// Fetches は、打った回数。
func (t *UnreadTab) Fetches() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.fetches
}
