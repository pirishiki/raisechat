package bench

import (
	"context"
	"sort"
	"sync"
	"time"
)

// drainWait は、止めたあとに、打っている途中のものを待つ上限（DB 設計書の 7.5）。
const drainWait = 5 * time.Second

// requestWait は、1 本の頼みを待つ上限（返事がこないまま、いつまでも数えないことがないように）。
const requestWait = 60 * time.Second

// fireAll は、決めた時刻（planned）ごとに fire を打つ。返事を待たずに次を打つ（オープンループ。7.4）。
// ctx が終わったら新しく打つのをやめ、打っている途中のものを最大 drainWait 待って、partial=true を返す。
// fire に渡す ctx は、止める合図では切らない（打っている途中のものを最後まで数えるため）。期限は requestWait。
func fireAll(ctx context.Context, planned []time.Time, fire func(ctx context.Context, planned time.Time, i int)) (partial bool) {
	order := make([]int, len(planned))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return planned[order[a]].Before(planned[order[b]]) })

	var wg sync.WaitGroup
	for _, i := range order {
		if d := time.Until(planned[i]); d > 0 && !SleepWait(ctx, d) {
			partial = true
			break
		}
		if ctx.Err() != nil {
			partial = true
			break
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), requestWait)
			defer cancel()
			fire(rctx, planned[i], i)
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	if partial {
		select {
		case <-done:
		case <-time.After(drainWait):
		}
		return true
	}
	<-done
	return false
}

// spread は、k 人がそれぞれ interval ごとに打つ時刻を、人ごとに少しずつずらして作る（全員が同じ瞬間に打たない）。
// 返すのは、人の順番（0〜k-1）と時刻の組。期間は duration（start から）。
func spread(start time.Time, k int, interval, duration time.Duration) (who []int, at []time.Time) {
	if k <= 0 || interval <= 0 {
		return nil, nil
	}
	n := int(duration / interval)
	for p := range k {
		offset := interval * time.Duration(p) / time.Duration(k)
		for _, t := range Schedule(start.Add(offset), interval, n) {
			who = append(who, p)
			at = append(at, t)
		}
	}
	return who, at
}
