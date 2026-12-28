package redisconn

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// Redis の部品は、つなげないたびに、自分で 1 行を直接書く。見回りは止まっている間も声をかけ続けるので、
// そのままだと同じ行が増え続け、「止まった時に 1 件」がくずれる。ふだんは出ない Debug に回す
// （故障そのものは、見回りとログインの記録が書く。docs/matrix-patrol.md の K9）。
// 部品の書き先はプログラム全体で 1 つなので、始まる時に 1 回だけ決める。
func init() { redis.SetLogger(libLogger{}) }

type libLogger struct{}

// Printf は、部品が書こうとした行を受け取る。部品の中の panic だけは、隠さずに Error で書く。
func (libLogger) Printf(_ context.Context, format string, v ...any) {
	line := fmt.Sprintf(format, v...)
	if strings.Contains(line, "panic") {
		reqctx.LogFailure(context.Background(), slog.LevelError, "Redis の部品の中で panic が起きました", errors.New(line))
		return
	}
	slog.Debug("Redis の部品の知らせ", "line", line)
}
