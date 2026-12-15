package redisconn

import (
	"testing"
	"time"
)

// Redis への 1 つの頼みを待つ長さを、数として確かめる（要件定義書の Q-274。テストはこの長さに当たらない）。
func TestRedisDurations(t *testing.T) {
	if commandTimeout != 2*time.Second {
		t.Errorf("Redis への 1 つの頼みを待つ長さ = %v、ほしいのは 2s", commandTimeout)
	}
}
