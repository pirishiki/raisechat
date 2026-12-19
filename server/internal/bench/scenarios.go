package bench

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// warmup は、温まりとして数えない最初の長さ（7.4）。
const warmup = 5 * time.Second

// sendInterval は、S1 で 1 人が送る間隔（1 人 2 秒に 1 通）。
const sendInterval = 2 * time.Second

// waveInterval は、S2 で送る間隔（1 秒に 1 通）。
const waveInterval = 1 * time.Second

// settle は、送り終えたあと、知らせ・読み直しが届き終わるのを待つ長さ。
const settle = 3 * time.Second

// MinDuration は、S1・S2・S5・S6 の長さ（-duration）の下限。これ以下だと、全部が温まりになり、数える返事が 0 件になる。
const MinDuration = warmup + settle

// Env は、測る回が使うもの。
type Env struct {
	Client *Client
	Seed   Seeded
	// Pool は、測る DB への別のつなぎ（中継を通さない）。鍵の待ちを見る・使い捨ての相手を用意するのに使う。
	Pool  *pgxpool.Pool
	Child *Child
}

// ws パス
func messagesPath(ws, conv int64) string {
	return fmt.Sprintf("/api/workspaces/%d/conversations/%d/messages", ws, conv)
}

// sentSeq は、送信の返事から通し番号を読む。
func sentSeq(body []byte) (id, seq, change int64) {
	var r struct {
		Message struct {
			ID        int64 `json:"id"`
			Seq       int64 `json:"seq"`
			ChangeSeq int64 `json:"change_seq"`
		} `json:"message"`
	}
	_ = json.Unmarshal(body, &r)
	return r.Message.ID, r.Message.Seq, r.Message.ChangeSeq
}

var keySeq atomic.Int64

// newKey は、2 回押しの合言葉（16〜64 文字）。測る回の中で重ならない。
func newKey(kind string) string {
	return fmt.Sprintf("run-%s-%d-%012d", kind, time.Now().UnixNano()%1e9, keySeq.Add(1))
}

// S1 は、V-02：大きいチャンネルに、k 人が 1 人 2 秒に 1 通ずつ、duration のあいだ送る（7.4）。
// 送信の返事と、ほかの人（送らない人）の /ws に届くまでの時間を測る。
// 種の全員が /ws に 1 本ずつつなぐ（本番と同じく、配る所が全員に配る重さを入れる。PR 前のレビューの指摘 6）。
func S1(ctx context.Context, env Env, k int, duration time.Duration) (Result, error) {
	return sendRun(ctx, env, k, duration, SendMode{})
}

// SendMode は、送信の回（S1・S5・S6）の違い（L-65・Q-391 で S5・S6 を足した）。
type SendMode struct {
	// Reply なら、送る人は全員、測る前に作った 1 つのスレッドの親へ返信する（S5。返信の送信は、鍵の中の往復が本流より多い）。
	Reply bool
	// ReactsPerSec が 1 以上なら、送らない使い捨ての人が、測る前に作ったメッセージに、全体で 1 秒にこの回数、
	// リアクションを付ける・外すを交互に打つ（S6。同じ会話の行の鍵を、送信と取り合う）。
	ReactsPerSec int
}

// reactInterval は、S6 で 1 人がリアクションを打つ間隔。1 人の付ける・外すが重ならない（返事が来る前に次を打たない）長さにする。
// 重なると「もう付いている」の何もしない操作になり、鍵を取らない（Q-391）ので、測りたい取り合いが減る。
const reactInterval = 2 * time.Second

// S5 は、返信の送信：k 人が 1 人 2 秒に 1 通ずつ、1 つのスレッドへ返信する（Q-391）。
func S5(ctx context.Context, env Env, k int, duration time.Duration) (Result, error) {
	return sendRun(ctx, env, k, duration, SendMode{Reply: true})
}

// S6 は、リアクションが続く中の送信：k 人が S1 と同じに送る間、全体で 1 秒に reacts 回のリアクションを打つ（Q-391）。
func S6(ctx context.Context, env Env, k, reacts int, duration time.Duration) (Result, error) {
	if reacts <= 0 {
		return Result{}, fmt.Errorf("リアクションの回数 %d は 1 以上にしてください", reacts)
	}
	return sendRun(ctx, env, k, duration, SendMode{ReactsPerSec: reacts})
}

// sendRun は、S1・S5・S6 の中身。
func sendRun(ctx context.Context, env Env, k int, duration time.Duration, mode SendMode) (Result, error) {
	people := env.Seed.People
	if k <= 0 || k > len(people) {
		return Result{}, fmt.Errorf("送る人の数 %d は 1〜%d にしてください", k, len(people))
	}
	conv := env.Seed.Channels[0]
	// S5・S6 の的：測る前に、最初の人が 1 通送っておく（S5 はこのスレッドへ返信し、S6 はこれにリアクションを打つ）。
	var target int64
	if mode.Reply || mode.ReactsPerSec > 0 {
		st, body, err := env.Client.JSON(ctx, http.MethodPost, messagesPath(env.Seed.WorkspaceID, conv), people[0].Token,
			map[string]any{"body": "測る的", "client_key": newKey("tgt")})
		if err != nil || st/100 != 2 {
			return Result{}, fmt.Errorf("的のメッセージを送れません（%d）: %v", st, err)
		}
		if target, _, _ = sentSeq(body); target <= 0 {
			return Result{}, errors.New("的のメッセージの番号を読めません")
		}
	}
	// 見る人は、送らない人（最後の人）。全員が送るとき（Q-379 の 50 人が同時に送る）は、
	// 送らない人がいないので、見るためだけの人を 1 人足してワークスペースに入れる（大きいチャンネルは全員が入る）。
	observer := people[len(people)-1]
	addedObserver := false
	if k == len(people) {
		extra, err := extraPeople(ctx, env.Pool, 1, env.Seed.WorkspaceID, people[0].ID)
		if err != nil {
			return Result{}, fmt.Errorf("見る人を足せません: %w", err)
		}
		observer, addedObserver = extra[0], true
	}
	// S6 のリアクションを打つ人：送る人と別の、使い捨ての人（1 人 reactInterval に 1 回なので、全体で 1 秒に ReactsPerSec 回になる数）。
	// 送る人に打たせると、送信の返事の待ちと混ざるため、別の人にする。
	var reactors []SeededPerson
	if mode.ReactsPerSec > 0 {
		n := mode.ReactsPerSec * int(reactInterval/time.Second)
		var err error
		if reactors, err = extraPeople(ctx, env.Pool, n, env.Seed.WorkspaceID, people[0].ID); err != nil {
			return Result{}, fmt.Errorf("リアクションを打つ人を足せません: %w", err)
		}
	}

	var mu sync.Mutex
	arrived := map[int64]time.Time{} // 通し番号 → 見る人に届いた時刻
	ws, err := env.Client.DialWS(ctx, observer.Token, func(ev WSEvent) {
		if ev.Type == "message" && ev.ConversationID == conv {
			now := time.Now()
			mu.Lock()
			if _, ok := arrived[ev.Seq]; !ok {
				arrived[ev.Seq] = now
			}
			mu.Unlock()
		}
	})
	if err != nil {
		return Result{}, fmt.Errorf("見る人の /ws につなげません: %w", err)
	}
	defer ws.Close()
	// 見る人のほかの全員も 1 本ずつつなぐ（知らせは受け流す）。
	others, err := dialAll(ctx, env, people, observer.ID, 1)
	if err != nil {
		return Result{}, err
	}
	defer closeAll(others)

	start := time.Now().Add(500 * time.Millisecond)
	send := NewTally(start, warmup, okStatuses...)
	plannedBySeq := map[int64]time.Time{}
	badBody := 0 // 成功の返事なのに通し番号を読めなかった数（届くまでの数を黙ってくずさないため）
	who, at := spread(start, k, sendInterval, duration)
	locks := watchLocks(ctx, env.Pool)
	react := NewTally(start, warmup, okStatuses...)
	reactDone := make(chan bool, 1)
	if mode.ReactsPerSec > 0 {
		rwho, rat := spread(start, len(reactors), reactInterval, duration)
		// 人ごとに、付ける → 外す → 付ける…の順で打つ。何回目かは、その人の時刻の並びの中の順（spread は人ごとに時刻の順に並ぶ）。
		turn := make([]int, len(rat))
		count := map[int]int{}
		for i, p := range rwho {
			turn[i] = count[p]
			count[p]++
		}
		go func() {
			reactDone <- fireAll(ctx, rat, func(rctx context.Context, planned time.Time, i int) {
				op := "add"
				if turn[i]%2 == 1 {
					op = "remove"
				}
				path := fmt.Sprintf("%s/%d/reactions/%s", messagesPath(env.Seed.WorkspaceID, conv), target, op)
				st, _, err := env.Client.JSON(rctx, http.MethodPost, path, reactors[rwho[i]].Token, map[string]any{"emoji": "👍"})
				react.Add(planned, time.Now(), st, err)
			})
		}()
	}
	partial := fireAll(ctx, at, func(rctx context.Context, planned time.Time, i int) {
		p := people[who[i]]
		req := map[string]any{"body": "測る送信 " + strconv.Itoa(i), "client_key": newKey("s1")}
		if mode.Reply {
			req["parent_id"] = target
		}
		st, body, err := env.Client.JSON(rctx, http.MethodPost, messagesPath(env.Seed.WorkspaceID, conv), p.Token, req)
		send.Add(planned, time.Now(), st, err)
		if st/100 == 2 {
			_, seq, _ := sentSeq(body)
			mu.Lock()
			if seq <= 0 {
				badBody++
			} else {
				plannedBySeq[seq] = planned
			}
			mu.Unlock()
		}
	})
	reactPartial := false
	if mode.ReactsPerSec > 0 {
		// リアクションは、送信と同じ時間に、別の打ち手で打つ（送信の打ち方は変えない）。
		reactPartial = <-reactDone
	}
	SleepWait(ctx, settle)
	lk := locks.stop()

	// 届くまでの時間：打つはずだった時刻から、見る人に届いた時刻まで（確定後の読み・Hub の鍵をふくむ）。
	deliver := NewTally(start, warmup, http.StatusOK)
	missing := 0
	mu.Lock()
	for seq, planned := range plannedBySeq {
		if t, ok := arrived[seq]; ok {
			deliver.Add(planned, t, http.StatusOK, nil)
		} else if !planned.Before(start.Add(warmup)) {
			missing++
		}
	}
	bad := badBody
	mu.Unlock()
	note := fmt.Sprintf("届かなかった %d・返事を読めなかった %d", missing, bad)
	if ctx.Err() != nil {
		// 止める合図で、届くのを待たずに終えた。届かなかった数は数えられない。
		note = fmt.Sprintf("途中で止めたので届かなかった数は数えない・返事を読めなかった %d", bad)
	}
	name := fmt.Sprintf("S1 V-02（送る人 %d）", k)
	lines := []Line{
		{Name: "送信の返事", Summary: send.Summary()},
		{Name: "ほかの人に届くまで", Summary: deliver.Summary(), Note: note},
	}
	switch {
	case mode.Reply:
		name = fmt.Sprintf("S5 返信の送信（送る人 %d）", k)
		// 返信は message ではなく message_changed（会話の変わった回数つき）で知らせ、送信の返事にはその番号がない。
		// どの返信の知らせかを対応づけられないので、届くまでの時間は測らない（送信の返事だけを見る回）。
		lines = lines[:1]
	case mode.ReactsPerSec > 0:
		name = fmt.Sprintf("S6 リアクションが続く中の送信（送る人 %d・リアクション 1 秒 %d 回）", k, mode.ReactsPerSec)
		lines = append(lines, Line{Name: "リアクションの返事", Summary: react.Summary()})
	}
	return Result{
		Name:    name,
		Partial: partial || reactPartial || ctx.Err() != nil,
		Lines:   lines,
		Locks:   &lk,
		Extra:   map[string]any{"見る人の線が閉じられた": ws.Closed(), "見るためだけの人を足した": addedObserver, "/ws の線の数": len(others) + 1},
	}, nil
}

// dialAll は、people のうち skip 以外の全員を、tabs 本ずつ /ws につなぐ（知らせは受け流す）。
func dialAll(ctx context.Context, env Env, people []SeededPerson, skip int64, tabs int) ([]*WS, error) {
	var lines []*WS
	for _, p := range people {
		if p.ID == skip {
			continue
		}
		for range tabs {
			w, err := env.Client.DialWS(ctx, p.Token, func(WSEvent) {})
			if err != nil {
				closeAll(lines)
				return nil, fmt.Errorf("/ws につなげません（%d 本目）: %w", len(lines)+1, err)
			}
			lines = append(lines, w)
		}
	}
	return lines, nil
}

func closeAll(lines []*WS) {
	for _, l := range lines {
		l.Close()
	}
}

// S2 は、未読の波：大きいチャンネルに 1 秒に 1 通。全員が tabs 本ずつ /ws につなぎ、
// 知らせを受けるたびに画面と同じ形で GET /api/unread を打つ（7.4）。jitterMs は、知らせから打つまでずらす幅
// （旗 -jitter。0 でずらさない。Q-454・Q-490）。
// 速さは、読み直しのきっかけの知らせが届いた時刻から、読み直しの返事まで（まとめられて待った時間・ずらした時間もふくむ。
// 画面に新しい数が出るまでの遅れ。PR 前のレビューの指摘 14）。
func S2(ctx context.Context, env Env, tabs int, duration time.Duration, jitterMs int) (Result, error) {
	if tabs <= 0 {
		return Result{}, fmt.Errorf("タブの数は 1 以上にしてください")
	}
	// 幅は、線をつなぐ前に 1 回だけ確かめる（つないでから断ると、半端につないだ線が残るため）。
	if jitterMs < 0 || jitterMs > MaxUnreadJitterMs {
		return Result{}, fmt.Errorf("ずらす幅は 0〜%d ms にしてください（%d）", MaxUnreadJitterMs, jitterMs)
	}
	people := env.Seed.People
	conv := env.Seed.Channels[0]
	start := time.Now().Add(2 * time.Second)
	unread := NewTally(start, warmup, okStatuses...)
	var aborted atomic.Int64 // 測り終えて打たなかった・打つ途中で切った読み直し（読み 1 回ごと。つながらないに入れない）

	tabCtx, stopTabs := context.WithCancel(context.WithoutCancel(ctx))
	var tabsList []*UnreadTab
	var lines []*WS
	// drained は、最初の待ち（下の allDone）の goroutine が終わったら閉じる。片づけでその終わりも待つ。
	var drained chan struct{}
	// shutdown は、どの戻り方（途中の失敗もふくむ）でも 1 回だけ動く片づけ（DB 設計書 7.7 の S2 の行・表 2）。
	// 止める合図 → 全タブの Wait → 最初の待ちの goroutine の終わり → 線を全部閉じる、の順。
	// 止めるのを先にするのは、線を閉じる間（1 本 5 秒まで）に読みが動き続けないようにするため
	// （止めたあとの知らせは OnEvent が何もしないので、順番で数は変わらない）。
	var once sync.Once
	shutdown := func() {
		once.Do(func() {
			stopTabs()
			for _, t := range tabsList {
				t.Wait()
			}
			if drained != nil {
				<-drained
			}
			closeAll(lines)
		})
	}
	// 引数で渡すと、この行を通ったときの空の lines・tabsList になるので、変数を読む関数で包む。
	defer func() { shutdown() }()
	for _, p := range people {
		for range tabs {
			tok := p.Token
			// pending は、まだ読み直しで答えていない知らせのうち、いちばん早く届いた時刻（0 ならない）。
			var pmu sync.Mutex
			var pending time.Time
			tab, err := NewUnreadTabJitter(tabCtx, func(c context.Context) error {
				pmu.Lock()
				since := pending
				pending = time.Time{}
				pmu.Unlock()
				began := time.Now()
				rctx, cancel := context.WithTimeout(c, requestWait)
				defer cancel()
				st, _, err := env.Client.Do(rctx, http.MethodGet, "/api/unread", tok, nil, "")
				countS2Read(unread, &aborted, c.Err() != nil, since, began, st, err)
				return err
			}, JitterOptions{WidthMs: jitterMs, OnDrop: func() { aborted.Add(1) }})
			if err != nil {
				return Result{}, err
			}
			w, err := env.Client.DialWS(ctx, tok, func(ev WSEvent) {
				if reloadEvents[ev.Type] {
					pmu.Lock()
					if pending.IsZero() {
						pending = time.Now()
					}
					pmu.Unlock()
				}
				tab.OnEvent(ev.Type)
			})
			if err != nil {
				return Result{}, fmt.Errorf("/ws につなげません（%d 本目）: %w", len(lines)+1, err)
			}
			tabsList = append(tabsList, tab)
			lines = append(lines, w)
		}
	}
	sender := people[0]
	send := NewTally(start, warmup, okStatuses...)
	locks := watchLocks(ctx, env.Pool)
	partial := fireAll(ctx, Schedule(start, waveInterval, int(duration/waveInterval)), func(rctx context.Context, planned time.Time, i int) {
		st, _, err := env.Client.JSON(rctx, http.MethodPost, messagesPath(env.Seed.WorkspaceID, conv), sender.Token,
			map[string]any{"body": "未読の波 " + strconv.Itoa(i), "client_key": newKey("s2")})
		send.Add(planned, time.Now(), st, err)
	})
	SleepWait(ctx, settle)
	lk := locks.stop()
	// 打っている読み直し（ずらして待っている分もふくむ）が終わるのを、上限つきで待つ（送り終えたので、新しい知らせはもう来ない）。
	// 上限を過ぎても終わらない分だけを打ち切り、「打ち切った」に数える（つながらないとは分ける。指摘 3）。
	allDone := make(chan struct{})
	drained = make(chan struct{})
	go func() {
		defer close(drained)
		for _, t := range tabsList {
			t.Wait()
		}
		close(allDone)
	}()
	select {
	case <-allDone:
	case <-time.After(drainWait):
	}
	// 閉じられた線は、片づけで自分が閉じる前に数える（自分で閉じた線まで数えないため）。
	closed := 0
	for _, l := range lines {
		if l.Closed() {
			closed++
		}
	}
	shutdown()
	fetches := 0
	for _, t := range tabsList {
		fetches += t.Fetches()
	}
	return Result{
		Name:    fmt.Sprintf("S2 未読の波（%d 人 × %d タブ）", len(people), tabs),
		Partial: partial,
		Lines: []Line{
			{Name: "未読の読み直し（知らせから返事まで）", Summary: unread.Summary(),
				Note: fmt.Sprintf("打った回数 %d・測り終えて打ち切った %d", fetches, aborted.Load())},
			{Name: "送信の返事（波の間）", Summary: send.Summary()},
		},
		Locks: &lk,
		Extra: map[string]any{"/ws の線の数": len(lines), "測る間に閉じられた線（遅くて閉じられた ReasonSlow など）": closed},
	}, nil
}

// countS2Read は、S2 の読み 1 回の返事を数える（DB 設計書 7.7 の「S2 の数え方」の表 1）。
// ① 止める合図のあとで status 0（打つ途中で切った読み）→ 打ち切り。② 知らせの時刻があれば速さとして Add。
// ③ なければ成否だけ AddUntimed（知らせの時刻がない、もう 1 回の読み。Q-491）。温まりの間かは Tally が決める。
func countS2Read(unread *Tally, aborted *atomic.Int64, ctxDone bool, since, began time.Time, status int, err error) {
	if ctxDone && status == 0 {
		aborted.Add(1)
		return
	}
	if !since.IsZero() {
		unread.Add(since, time.Now(), status, err)
		return
	}
	unread.AddUntimed(began, status, err)
}

// S4 は、/ws の線を n 本つないで hold のあいだ保ち、サーバーのメモリーを測る（7.4）。
// つなぐのは 1 本ずつ順に（打ち方の決まりの例外：つなぐ速さではなく、保つ間のメモリーを見る回のため）。
// メモリーは、保つ間に memPoll ごとに読み、いちばん大きい値も出す（GC で上下するので、1 回だけでは読めない。指摘 13）。
func S4(ctx context.Context, env Env, n int, hold time.Duration) (Result, error) {
	people := env.Seed.People
	// 止める合図のあとでも、メモリーは短い期限つきで読む（途中の結果を残すため。指摘 11）。
	mem := func() (int64, error) {
		mctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), memReadWait)
		defer cancel()
		return env.Child.MemoryBytes(mctx)
	}
	before, err := mem()
	if err != nil {
		return Result{}, err
	}
	dial := NewTally(time.Time{}, 0, http.StatusOK)
	var lines []*WS
	defer func() { closeAll(lines) }()
	for i := range n {
		if ctx.Err() != nil {
			break
		}
		began := time.Now()
		w, err := env.Client.DialWS(ctx, people[i%len(people)].Token, func(WSEvent) {})
		if err != nil {
			dial.Add(began, time.Now(), 0, err)
			continue
		}
		dial.Add(began, time.Now(), http.StatusOK, nil)
		lines = append(lines, w)
	}
	peak := before
	until := time.Now().Add(hold)
	for time.Now().Before(until) && ctx.Err() == nil {
		SleepWait(ctx, memPoll)
		if m, err := mem(); err == nil && m > peak {
			peak = m
		}
	}
	after, err := mem()
	if err != nil {
		return Result{}, err
	}
	peak = max(peak, after)
	closed := 0
	for _, l := range lines {
		if l.Closed() {
			closed++
		}
	}
	return Result{
		Name:    fmt.Sprintf("S4 /ws の数（%d 本）", n),
		Partial: ctx.Err() != nil,
		Lines:   []Line{{Name: "/ws につなぐ", Summary: dial.Summary()}},
		Extra: map[string]any{
			"メモリー（つなぐ前・MB）": before / (1 << 20), "メモリー（保つ間の最大・MB）": peak / (1 << 20), "メモリー（保ったあと・MB）": after / (1 << 20),
			"つないだ本数": len(lines), "保つ間に閉じられた線": closed,
		},
	}, nil
}

// memPoll は、S4 でメモリーを読む間隔。memReadWait は、1 回の読みの上限。
const (
	memPoll     = 1 * time.Second
	memReadWait = 5 * time.Second
)
