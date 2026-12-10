package httpapi

import (
	"net/http"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/workspace"

	"context"
)

// newDeadRedisHandler は、止まっている Redis（誰も待ち受けていないポート）につないだ受け口を作る。
func newDeadRedisHandler(t *testing.T) http.Handler {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	rdb, err := redisconn.Open("redis://127.0.0.1:1/1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	svc, err := auth.NewService(pool, auth.NewFailureStore(rdb, "test:dead:"), auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	return NewHandler(pool, svc, workspace.NewService(pool), message.NewService(pool), invite.NewService(pool), channel.NewService(pool), realtime.NewHub(), Options{})
}

// 受け口：Redis が止まっているとき、POST /api/login は 503・login_unavailable・決まった文。
// 同じ状態で、登録は 201、登録の札つきの GET /api/me は 200。
func TestLoginUnavailableWhenRedisDown(t *testing.T) {
	// 先に、動いている Redis で人を登録しておく（ログインの相手）。
	live := newAuthHandler(t, Options{})
	id := newID(t)
	signup(t, live, id)

	dead := newDeadRedisHandler(t)

	for _, pw := range []string{goodPassword, "chigau-aikotoba"} {
		rec := call(t, dead, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: pw}, nil, nil)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("ステータス = %d（中身: %s）", rec.Code, rec.Body.String())
		}
		body := decodeError(t, rec)
		if body.Code != "login_unavailable" {
			t.Errorf("code = %q", body.Code)
		}
		want := "今はログインできません。少ししてから、もう一度「ログイン」を押してください。"
		if body.Message != want {
			t.Errorf("message = %q", body.Message)
		}
		if sessionCookie(rec) != nil {
			t.Error("止めているのに、ログインの札を渡しています")
		}
	}

	// 登録は、Redis が止まっていてもできる。
	newID := newID(t)
	c := signup(t, dead, newID)
	if me := call(t, dead, http.MethodGet, "/api/me", nil, c, nil); me.Code != http.StatusOK {
		t.Errorf("/api/me = %d（中身: %s）", me.Code, me.Body.String())
	}
}
