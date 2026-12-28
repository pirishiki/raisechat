package db

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testdb"
)

// 接続を 1 本作る期限（docs/matrix-patrol.md の K10）：書かなければ 10 秒。つなぎ先に書いてあれば、そちらを使う。
func TestConnectDurations(t *testing.T) {
	if connectTimeout != 10*time.Second {
		t.Errorf("接続を 1 本作るのを待つ長さ = %v、ほしいのは 10s", connectTimeout)
	}
	base := testdb.URL(t)
	sep := "?"
	if strings.Contains(base, "?") {
		sep = "&"
	}
	for raw, want := range map[string]time.Duration{base: connectTimeout, base + sep + "connect_timeout=3": 3 * time.Second} {
		pool, err := Open(context.Background(), raw)
		if err != nil {
			t.Fatal(err)
		}
		if got := pool.Config().ConnConfig.ConnectTimeout; got != want {
			t.Errorf("期限 = %v、ほしいのは %v", got, want)
		}
		pool.Close()
	}
}
