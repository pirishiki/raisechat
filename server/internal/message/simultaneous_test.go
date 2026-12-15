package message

import (
	"context"
	"testing"
	"time"
)

// 片づけのループ：刻みと止める合図が同時に来ても、止めたあとに片づけを始めない（要件定義書の Q-281）。
// 先に止める合図を済ませ、2 つの刻みにも 1 つずつ値を入れておいて（もう来ている形）、起動直後の 1 回ずつの
// ほかに作業が動かないかを見る。select は気まぐれに選ぶので、何度もくり返す（時計は使わない。
// 本物の刻みを短くするやり方は、Windows の時計が粗く、select の時点でまだ来ていないことがあるので使わない）。
func TestCleanupLoopStopsWhenTickAlsoFires(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := range 200 {
		var files, unsent int
		startTicks := func() (fileC, unsentC <-chan time.Time, stop func()) {
			f, u := make(chan time.Time, 1), make(chan time.Time, 1)
			f <- time.Time{}
			u <- time.Time{}
			return f, u, func() {}
		}
		cleanupLoop(ctx, startTicks, func(context.Context) { files++ }, func(context.Context) { unsent++ })
		if files != 1 || unsent != 1 {
			t.Fatalf("%d 回目：置き場から消す %d 回・送らなかった添付を消す %d 回、ほしいのは起動直後の 1 回ずつだけ", i+1, files, unsent)
		}
	}
}
