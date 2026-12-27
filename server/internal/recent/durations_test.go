package recent

import (
	"testing"
	"time"
)

// 「少し前に作った」と数える長さを、数として確かめる（要件定義書の Q-274・Q-695）。
func TestRecentDurations(t *testing.T) {
	if Window != 10*time.Minute {
		t.Errorf("「少し前」の長さ = %v、ほしいのは 10m", Window)
	}
}
