package bench

import (
	"context"
	"sync"

	"github.com/jackc/pgx/v5/pgxpool"
)

// ActivityStats は、測る間に見た DB のつなぎの様子（Q-571 の ③。DB 設計書 7.7）。
type ActivityStats struct {
	Samples    int     // 読めた回数
	MaxActive  int     // state='active' の最大
	MeanActive float64 // state='active' の平均
	// MaxIdleInTx は、state='idle in transaction'（取引の途中で止まっている）の最大。
	MaxIdleInTx int
	// MaxWait は、wait_event_type ごとの、一度に待っていた数の最大（空の型は数えない）。
	MaxWait map[string]int
}

// sampleActivity は、ctx が終わるまで lockPoll ごとに pg_stat_activity を読む。
// 絞りこみは sampleLocks と同じ（測る DB・client backend・自分のつなぎは除く）。読めなかった回は数えない。
func sampleActivity(ctx context.Context, pool *pgxpool.Pool) ActivityStats {
	st := ActivityStats{MaxWait: map[string]int{}}
	if pool == nil {
		return st
	}
	total := 0
	for SleepWait(ctx, lockPoll) {
		rows, err := pool.Query(ctx,
			`SELECT coalesce(state, ''), coalesce(wait_event_type, ''), count(*)
			   FROM pg_stat_activity
			  WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
			  GROUP BY 1, 2`)
		if err != nil {
			continue
		}
		active, idleTx := 0, 0
		waits := map[string]int{}
		ok := true
		for rows.Next() {
			var state, wait string
			var n int
			if err := rows.Scan(&state, &wait, &n); err != nil {
				ok = false
				break
			}
			switch state {
			case "active":
				active += n
			case "idle in transaction":
				idleTx += n
			}
			if wait != "" {
				waits[wait] += n
			}
		}
		rows.Close()
		if !ok || rows.Err() != nil {
			continue
		}
		st.Samples++
		total += active
		st.MaxActive = max(st.MaxActive, active)
		st.MaxIdleInTx = max(st.MaxIdleInTx, idleTx)
		for k, v := range waits {
			st.MaxWait[k] = max(st.MaxWait[k], v)
		}
	}
	if st.Samples > 0 {
		st.MeanActive = float64(total) / float64(st.Samples)
	}
	return st
}

// activityWatch は、後ろで sampleActivity を動かし、stop で止めて結果を受け取る形（lockWatch と同じ）。
type activityWatch struct {
	cancel context.CancelFunc
	wg     sync.WaitGroup
	stats  ActivityStats
}

func watchActivity(ctx context.Context, pool *pgxpool.Pool) *activityWatch {
	c, cancel := context.WithCancel(ctx)
	w := &activityWatch{cancel: cancel, stats: ActivityStats{MaxWait: map[string]int{}}}
	if pool == nil {
		return w
	}
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		w.stats = sampleActivity(c, pool)
	}()
	return w
}

func (w *activityWatch) stop() ActivityStats {
	w.cancel()
	w.wg.Wait()
	return w.stats
}
