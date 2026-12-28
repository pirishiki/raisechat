package redisconn

import (
	"context"
	"log/slog"
	"net"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// Redis の部品が自分で書く行は、Debug に回る。部品の中の panic だけは Error で出る（docs/matrix-patrol.md の K9）。
func TestLibLogger(t *testing.T) {
	t.Run("つなげない時の行は Debug", func(t *testing.T) {
		// 空いているポートを取って、すぐ返す（だれも待ち受けていない住所）。
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := l.Addr().String()
		_ = l.Close()
		rdb, err := Open("redis://" + addr + "/0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = rdb.Close() }()
		log := testlog.Capture(t)
		if rdb.Ping(context.Background()).Err() == nil {
			t.Fatal("つながるはずがない住所につながりました")
		}
		if len(log.AtLevel(slog.LevelDebug)) == 0 {
			t.Error("部品の行が Debug に来ていません（部品が直接書いている）")
		}
		if n := len(log.Records()) - len(log.AtLevel(slog.LevelDebug)); n != 0 {
			t.Errorf("Debug のほかの記録が %d 件\n%s", n, log.Dump())
		}
	})
	t.Run("R3", func(t *testing.T) {
		log := testlog.Capture(t)
		libLogger{}.Printf(context.Background(), "redis: queuedNewConn panic: %v", "見本")
		if got := log.Find(slog.LevelError, "Redis の部品の中で panic が起きました"); len(got) != 1 || got[0].Attrs["error"] != "redis: queuedNewConn panic: 見本" {
			t.Errorf("panic の行 = %v", got)
		}
	})
}
