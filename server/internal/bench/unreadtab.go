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
	// MinMs は、眠る長さの下の端（整数のミリ秒）。画面の部品ごとに、時間を分けてずらすため（Q-584）。幅 0 のときは 0 にする。
	MinMs int
	// WidthMs は、ずらす幅（整数のミリ秒）。眠る長さは MinMs〜MinMs+WidthMs−1。0 でずらさない。
	WidthMs int
	// Rand は 0〜n−1 を返す乱数（n は幅）。nil なら math/rand/v2 の rand.N。鍵の外で呼ぶので、
	// いくつものタブで 1 つの関数を共有するときは、同時に呼んでも大丈夫な関数にする。
	Rand func(n int) int
	// Sleep は d だけ眠る。d が過ぎたら true、ctx が先に終わったら false。nil なら SleepWait。
	Sleep func(ctx context.Context, d time.Duration) bool
	// OnDrop は、止める合図で打たずに終わった読み 1 回ごとに呼ぶ。鍵の中で呼ぶので、中でタブの関数を呼ばない。
	OnDrop func()
	// OnStart は、読みを始めるたびに、「もう 1 回」の印を倒すのと同じ鍵の中で呼ぶ（nil なら呼ばない。中でタブの関数を呼ばない）。
	// 知らせの時刻を置く onEvent の mark と対にして、「どの知らせが、どの読みに入ったか」を印とずらさない。
	OnStart func()
}

// UnreadTab は、画面の 1 タブの「未読の読み直し」のまね（DB 設計書の 7.4 の S2・7.7。Q-490）。
// タブごとに係（goroutine）が 1 本だけ動く。係は、ずらす長さだけ自分で眠ってから打ち、
// 眠りと打つ間に来た知らせは「もう 1 回」の印 1 つにまとめる。打っている途中に知らせが来たら、
// 終わったあとに、ずらさずすぐ 1 回だけ打ち直す（途中に何回来ても 1 回。Q-451）。
type UnreadTab struct {
	fetch   func(context.Context) error
	ctx     context.Context
	minMs   int
	widthMs int
	rand    func(n int) int
	sleep   func(context.Context, time.Duration) bool
	onDrop  func()
	onStart func()

	// gapHookForTest は、テストが鍵の外の隙間に出来事を入れるための見張り（nil なら何もしない）。
	// "start"：眠らない道で最初の鍵を取る直前。"again"：もう 1 回を見て鍵を外した直後。
	gapHookForTest func(gap string)

	// 鍵が守るのは running・again・fetches・fetching・wake だけ。眠りと打つ順番は、係が 1 本で決める。
	mu      sync.Mutex
	running bool
	again   bool
	fetches int
	idle    *sync.Cond
	// fetching は、係が今 fetch を打っている途中か（OnEventNow が「起こす」か「もう 1 回」かを決める）。
	fetching bool
	// wake は、今の係の眠りに渡した子の ctx をやめる関数（OnEventNow が眠りを起こす。L-70・表 A）。
	// 係を動かすたびに作り直すので、前の回の「起こす」が次の回の眠りを終わらせない。
	wake context.CancelFunc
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
	if o.MinMs < 0 || o.MinMs+o.WidthMs > MaxUnreadJitterMs || (o.WidthMs == 0 && o.MinMs != 0) {
		return nil, errors.New("UnreadTab: ずらす下の端は 0 以上、幅と足して 1000 ms 以下、幅 0 なら 0 にしてください")
	}
	t := &UnreadTab{fetch: fetch, ctx: ctx, minMs: o.MinMs, widthMs: o.WidthMs, rand: o.Rand, sleep: o.Sleep, onDrop: o.OnDrop, onStart: o.OnStart}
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
func (t *UnreadTab) OnEvent(eventType string) { t.onEvent(eventType, nil) }

// onEvent は、OnEvent と同じ。受けると決めたら、同じ鍵の中で mark を呼ぶ（知らせの時刻・聞く種類を置く。nil なら呼ばない）。
func (t *UnreadTab) onEvent(eventType string, mark func()) {
	if !reloadEvents[eventType] {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	// 止める合図のあとは何もしない（Q-458）。鍵の中で見るので、結果をまとめたあとに係が動き出さない。
	if t.ctx.Err() != nil {
		return
	}
	if mark != nil {
		mark()
	}
	if t.running {
		t.again = true
		return
	}
	t.startLocked(false)
}

// OnEventNow は、ずらさずすぐ読む頼み（画面の UnreadProvider の load と同じ。read の知らせ・既読の送り終わり。
// DB 設計書 7.7「画面のまね（L-70）」の表 A・Q-569）。種類は見ない。
//   - 止まっている：眠らずに今読む（乱数も呼ばない）。
//   - 係が動いていて fetch の前（眠り中・眠らない道の隙間・again の境目）：眠りを起こし、again も立てる
//     （again は読み始めに倒すので、これから始める読みに入る＝読みは 1 回だけ）。眠っていない所で起こしても何も起きない。
//   - fetch の途中：again（終わったあとすぐもう 1 回）。
//   - 止める合図のあと：何もしない（Q-458）。
func (t *UnreadTab) OnEventNow() { t.onEventNow(nil) }

// onEventNow は、OnEventNow と同じ。受けると決めたら、同じ鍵の中で mark を呼ぶ。
func (t *UnreadTab) onEventNow(mark func()) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ctx.Err() != nil {
		return
	}
	if mark != nil {
		mark()
	}
	if !t.running {
		t.startLocked(true)
		return
	}
	t.again = true
	if !t.fetching {
		t.wake()
	}
}

// startLocked は、係を 1 本動かす（鍵を持ったまま呼ぶ）。now なら眠らない道を通る。
// 眠りには、タブの ctx から作った子の ctx を渡す（OnEventNow がこれをやめて起こす）。
func (t *UnreadTab) startLocked(now bool) {
	t.running = true
	sctx, cancel := context.WithCancel(t.ctx)
	t.wake = cancel
	go t.loop(sctx, cancel, now)
}

// pick は、眠る長さを決める。幅 0 なら乱数を呼ばない。範囲の外の値は端に寄せる（剰余にしない）。
func (t *UnreadTab) pick() time.Duration {
	if t.widthMs <= 0 {
		return 0
	}
	r := min(max(t.rand(t.widthMs), 0), t.widthMs-1)
	return time.Duration(t.minMs+r) * time.Millisecond
}

// loop は、係の 1 本の流れ（DB 設計書 7.7 の表）。
func (t *UnreadTab) loop(sctx context.Context, release context.CancelFunc, now bool) {
	// 子の ctx は、係が終わるときに必ず片づける（起こされずに終わった回の ctx を残さない）。
	defer release()
	var d time.Duration
	if !now {
		d = t.pick()
	}
	if d > 0 {
		if !t.sleep(sctx, d) {
			t.mu.Lock()
			if t.ctx.Err() != nil {
				// 眠りの途中で止める合図：受けた知らせに答える読みを始めなかったので、打ち切りに 1 回。
				t.finishLocked(true)
				t.mu.Unlock()
				return
			}
			// タブの ctx は生きている＝OnEventNow に起こされた。打ち切りではないので、そのまま読む（表 A の WS×now）。
			t.mu.Unlock()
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
		t.fetching = true
		if t.onStart != nil {
			t.onStart()
		}
		t.mu.Unlock()
		// 失敗しても、画面のように間を空けて聞き直すことはしない（測る回の中では、失敗は Tally が数える）。
		_ = t.fetch(t.ctx)
		t.mu.Lock()
		t.fetching = false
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
