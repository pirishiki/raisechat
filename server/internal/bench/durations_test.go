package bench

import (
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
)

// TestBenchDurations は、測る道具の長さの値（DB 設計書の 7.3・7.4）。
func TestBenchDurations(t *testing.T) {
	// 札の期限は、製品の札の長さ（30 日）＋7 日。30 日ちょうどだと、種まきの 1 時間後から延長の書きこみが混ざる
	// （PR 前のレビューの指摘 4）。7 日長ければ、種まきから 1 週間は測っても延長が起きない。
	if sessionLife != auth.SessionLifetime+7*24*time.Hour {
		t.Errorf("sessionLife = %v、ほしいのは製品の札の長さ %v＋7 日", sessionLife, auth.SessionLifetime)
	}
}

// TestMillis は、記録用のミリ秒の小数（0.1 ミリ秒の単位で丸める）。
func TestMillis(t *testing.T) {
	cases := []struct {
		in   time.Duration
		want float64
	}{
		{0, 0},
		{1500 * time.Microsecond, 1.5},
		{1549 * time.Microsecond, 1.5},
		{1550 * time.Microsecond, 1.6},
		{300 * time.Millisecond, 300},
	}
	for _, c := range cases {
		if got := millis(c.in); got != c.want {
			t.Errorf("millis(%v) = %v、ほしいのは %v", c.in, got, c.want)
		}
	}
}
