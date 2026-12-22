package bench

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// lockPoll は、DB の鍵の待ちを見る間隔（DB 設計書の 7.5）。
const lockPoll = 50 * time.Millisecond

// LockStats は、測る間に見た「DB の鍵を待っていたつなぎ」の数（会話の行の鍵の待ちの目安）。
type LockStats struct {
	Samples     int     // 見た回数
	WithWaiting int     // 1 つ以上が鍵を待っていた回数
	MaxWaiting  int     // 一度に待っていた数の最大
	MeanWaiting float64 // 待っていた数の平均
	// MaxActive は、測る DB で動いていたつなぎ（idle でないもの）の最大。接続 4 本に張りついていれば、接続の待ちがある。
	MaxActive int
}

// sampleLocks は、ctx が終わるまで、lockPoll ごとに pg_stat_activity を読んで数える。
// pool は、測る相手のサーバーとは別のつなぎ（中継を通さない）。
func sampleLocks(ctx context.Context, pool *pgxpool.Pool) LockStats {
	var st LockStats
	total := 0
	for SleepWait(ctx, lockPoll) {
		var waiting, active int
		err := pool.QueryRow(ctx,
			`SELECT count(*) FILTER (WHERE wait_event_type = 'Lock'),
			        count(*) FILTER (WHERE state <> 'idle')
			   FROM pg_stat_activity
			  WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
			    AND application_name <> $1`, ToolAppName).
			Scan(&waiting, &active)
		if err != nil {
			continue
		}
		st.Samples++
		total += waiting
		if waiting > 0 {
			st.WithWaiting++
		}
		st.MaxWaiting = max(st.MaxWaiting, waiting)
		st.MaxActive = max(st.MaxActive, active)
	}
	if st.Samples > 0 {
		st.MeanWaiting = float64(total) / float64(st.Samples)
	}
	return st
}

// lockWatch は、後ろで sampleLocks を動かし、stop で止めて結果を受け取る形にしたもの。
type lockWatch struct {
	cancel context.CancelFunc
	wg     sync.WaitGroup
	stats  LockStats
}

func watchLocks(ctx context.Context, pool *pgxpool.Pool) *lockWatch {
	c, cancel := context.WithCancel(ctx)
	w := &lockWatch{cancel: cancel}
	if pool == nil {
		return w
	}
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		w.stats = sampleLocks(c, pool)
	}()
	return w
}

func (w *lockWatch) stop() LockStats {
	w.cancel()
	w.wg.Wait()
	return w.stats
}
