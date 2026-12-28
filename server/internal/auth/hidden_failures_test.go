package auth

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// ログインの札の片づけの失敗が、止める合図と重なっても記録に残るか（docs/matrix-hidden-failures.md の表の r1）。
func TestHiddenSessionCleanup(t *testing.T) {
	for _, s := range []struct {
		name        string
		fault, stop bool
		errs, waits int
	}{
		{"r1/G1", true, false, 1, 1},
		{"r1/G2", false, true, 0, 0},
		{"r1/G3", true, true, 1, 0},
	} {
		t.Run(s.name, func(t *testing.T) {
			svc, _, pool := newTestService(t)
			if s.fault {
				pool.Close()
			}
			lg := testlog.Capture(t)
			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			waits := 0
			runLoop(ctx, func(work context.Context) error {
				if s.stop && !s.fault {
					stop()
				}
				err := svc.Cleanup(work)
				if s.stop { // 故障が決まってから、止める合図が来る
					stop()
				}
				return err
			}, time.Hour, time.Minute, func(_ context.Context, d time.Duration) bool {
				if waits++; d != time.Minute {
					t.Errorf("待つ長さ = %v", d)
				}
				return false
			})
			if n := len(lg.AtLevel(slog.LevelError)); n != s.errs || waits != s.waits {
				t.Errorf("Error %d・待った回数 %d、ほしいのは %d・%d\n%s", n, waits, s.errs, s.waits, lg.Dump())
			}
		})
	}
}
