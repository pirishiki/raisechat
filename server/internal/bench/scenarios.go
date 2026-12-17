package bench

import (
	"context"
	"encoding/json"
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

// MinDuration は、S1・S2 の長さ（-duration）の下限。これ以下だと、全部が温まりになり、数える返事が 0 件になる。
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
	people := env.Seed.People
	if k <= 0 || k > len(people) {
		return Result{}, fmt.Errorf("送る人の数 %d は 1〜%d にしてください", k, len(people))
	}
	conv := env.Seed.Channels[0]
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
	partial := fireAll(ctx, at, func(rctx context.Context, planned time.Time, i int) {
		p := people[who[i]]
		st, body, err := env.Client.JSON(rctx, http.MethodPost, messagesPath(env.Seed.WorkspaceID, conv), p.Token,
			map[string]any{"body": "測る送信 " + strconv.Itoa(i), "client_key": newKey("s1")})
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
	return Result{
		Name:    fmt.Sprintf("S1 V-02（送る人 %d）", k),
		Partial: partial || ctx.Err() != nil,
		Lines: []Line{
			{Name: "送信の返事", Summary: send.Summary()},
			{Name: "ほかの人に届くまで", Summary: deliver.Summary(), Note: note},
		},
		Locks: &lk,
		Extra: map[string]any{"見る人の線が閉じられた": ws.Closed(), "見るためだけの人を足した": addedObserver, "/ws の線の数": len(others) + 1},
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
// 知らせを受けるたびに画面と同じ形で GET /api/unread を打つ（7.4）。
// 速さは、読み直しのきっかけの知らせが届いた時刻から、読み直しの返事まで（まとめられて待った時間もふくむ。
// 画面に新しい数が出るまでの遅れ。PR 前のレビューの指摘 14）。
func S2(ctx context.Context, env Env, tabs int, duration time.Duration) (Result, error) {
	if tabs <= 0 {
		return Result{}, fmt.Errorf("タブの数は 1 以上にしてください")
	}
	people := env.Seed.People
	conv := env.Seed.Channels[0]
	start := time.Now().Add(2 * time.Second)
	unread := NewTally(start, warmup, okStatuses...)
	var aborted atomic.Int64 // 測り終えて道具が自分で打ち切った読み直し（つながらないに入れない）

	tabCtx, stopTabs := context.WithCancel(context.WithoutCancel(ctx))
	defer stopTabs()
	var tabsList []*UnreadTab
	var lines []*WS
	for _, p := range people {
		for range tabs {
			tok := p.Token
			// pending は、まだ読み直しで答えていない知らせのうち、いちばん早く届いた時刻（0 ならない）。
			var pmu sync.Mutex
			var pending time.Time
			tab := NewUnreadTabContext(tabCtx, func(c context.Context) error {
				pmu.Lock()
				since := pending
				pending = time.Time{}
				pmu.Unlock()
				rctx, cancel := context.WithTimeout(c, requestWait)
				defer cancel()
				st, _, err := env.Client.Do(rctx, http.MethodGet, "/api/unread", tok, nil, "")
				if c.Err() != nil && st == 0 {
					aborted.Add(1)
					return err
				}
				if !since.IsZero() {
					unread.Add(since, time.Now(), st, err)
				}
				return err
			})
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
				closeAll(lines)
				return Result{}, fmt.Errorf("/ws につなげません（%d 本目）: %w", len(lines)+1, err)
			}
			tabsList = append(tabsList, tab)
			lines = append(lines, w)
		}
	}
	defer closeAll(lines)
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
	// 打っている読み直しが終わるのを、上限つきで待つ（送り終えたので、新しい知らせはもう来ない）。
	// 上限を過ぎても終わらない分だけを打ち切り、「打ち切った」に数える（つながらないとは分ける。指摘 3）。
	allDone := make(chan struct{})
	go func() {
		for _, t := range tabsList {
			t.Wait()
		}
		close(allDone)
	}()
	select {
	case <-allDone:
	case <-time.After(drainWait):
	}
	stopTabs()
	closed := 0
	for _, l := range lines {
		if l.Closed() {
			closed++
		}
	}
	fetches := 0
	for _, t := range tabsList {
		t.Wait()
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
