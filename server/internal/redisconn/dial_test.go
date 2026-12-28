package redisconn

import (
	"context"
	"net"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// countDials は、つなぎに行った回数を数える。
type countDials struct {
	dialFailures
	n *atomic.Int32
}

func (c countDials) DialHook(next redis.DialHook) redis.DialHook {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		c.n.Add(1)
		return next(ctx, network, addr)
	}
}

// 文を替えても、止まっている Redis につなぎに行く回数は、部品のまま（5 回）。増えると「できません」と答えるのが遅くなる。
// 文に、場所は出ない。
func TestDialFailuresKeepRetries(t *testing.T) {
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
	var n atomic.Int32
	rdb.AddHook(countDials{n: &n})
	err = rdb.Ping(testwait.Context(t)).Err()
	if n.Load() != 5 {
		t.Errorf("つなぎに行った回数 = %d、ほしいのは 5", n.Load())
	}
	if err == nil || !strings.Contains(err.Error(), "相手に届きません") || strings.Contains(err.Error(), "127.0.0.1") {
		t.Errorf("失敗 = %v、ほしいのは、場所を出さない「届きません」", err)
	}
}
