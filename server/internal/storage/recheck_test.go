package storage

import (
	"testing"
	"time"
)

// 入れ物を作れたかを見直す期限（docs/matrix-patrol.md の K7）。長くすると、起動と、起動の途中で止めるのが遅くなる。
func TestRecheckDurations(t *testing.T) {
	if recheckWait != 2*time.Second {
		t.Errorf("入れ物を見直す期限 = %v、ほしいのは 2s", recheckWait)
	}
}
