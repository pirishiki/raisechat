package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// P-07（DB 設計書 5.2・5.3）：DB の接続を 1 本（pool_max_conns=1）にしても、
// 表を直す処理（db.Migrate）を 2 回と、ふだんの受け口が止まらない（接続を持ったまま、同じ集まりからもう 1 本取る所がない）。
// 根拠は設計書だけ（漏れ探しの N9）。止まるなら、その所を直す（このテストが落ちるのが、作る前の正しい姿）。
//
// 手順ごとに t.Run で分け、手順ごとに見切りつきの札（testwait.Context）で呼ぶ。止まった手順は失敗にし、あとの手順は続ける
// （1 つ止まっても、ほかに止まる所がないかを同じ 1 回で見るため）。
// 設計書は「30 秒より前に終わる」だが、時間で合否を決める書き方は時間の検査（Q-276）が許さないので、
// 見切り（60 秒。合否ではなく、止まらないための上限）を使う。止まる作りは見切りで必ず落ちる。

// p07Call は、札つきで 1 回呼ぶ。h.ServeHTTP は呼び出しの札（ctx）が切れたら DB の待ちをやめて返る。
func p07Call(ctx context.Context, h http.Handler, method, path string, body any, cookie *http.Cookie) *httptest.ResponseRecorder {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// p07OnePoolURL は、テスト用のつなぎ先に pool_max_conns=1 を足す。
func p07OnePoolURL(t *testing.T) string {
	t.Helper()
	u := testdb.URL(t)
	if strings.Contains(u, "?") {
		return u + "&pool_max_conns=1"
	}
	return u + "?pool_max_conns=1"
}

// p07Handler は、newTestServer と同じ組み立てを、1 本のつなぎの集まりでする（newTestServer は集まりを渡せないため）。
func p07Handler(t *testing.T, pool *pgxpool.Pool) http.Handler {
	t.Helper()
	failures := newFailureStore(t)
	authSvc, err := auth.NewService(pool, failures, auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	msg := message.NewService(pool)
	msg.SetStore(storage.NewMemory())
	hub := realtime.NewHub()
	t.Cleanup(hub.Shutdown)
	return NewHandler(pool, authSvc, workspace.NewService(pool), msg, invite.NewService(pool), channel.NewService(pool), hub, Options{})
}

func TestL65_P07_OnePoolConnDoesNotStall(t *testing.T) {
	// 表は、ふつうのつなぎで先に直しておく（直す処理そのものが止まっても、受け口の手順を確かめられるように。何回直しても同じ結果）。
	prepCtx := testwait.Context(t)
	if err := db.Migrate(prepCtx, newTestPool(t)); err != nil {
		t.Fatal(err)
	}

	oneCtx := testwait.Context(t)
	pool, err := db.Open(oneCtx, p07OnePoolURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if got := pool.Config().MaxConns; got != 1 {
		t.Fatalf("つなぎの数 = %d、1 のはず（pool_max_conns=1 が効いていない）", got)
	}

	// 表を直す処理を 2 回（DB の鍵を 1 本で持ち、もう 1 本で SQL を当てる作り。1 本だと止まりやすい）。
	for i := 1; i <= 2; i++ {
		ctx := testwait.Context(t)
		if err := db.Migrate(ctx, pool); err != nil {
			t.Errorf("接続 1 本で、表を直す処理の %d 回目が終わりません（%v）", i, err)
			break // 止まった集まりで 2 回目を試しても、同じ所で止まるだけ
		}
	}

	h := p07Handler(t, pool)
	id := newID(t)
	var cookie *http.Cookie
	var wsID, convID, msgID int64
	var changeSeq int64
	key := wsKey(t)

	step := func(name string, run func(ctx context.Context, t *testing.T)) {
		t.Run(name, func(t *testing.T) {
			ctx := testwait.Context(t)
			run(ctx, t)
			if ctx.Err() != nil {
				t.Errorf("%s: 見切り（合否ではない）の %v たっても終わりません（接続 1 本で止まっている）", name, testwait.GiveUp)
			}
		})
	}
	want := func(t *testing.T, rec *httptest.ResponseRecorder, codes ...int) {
		t.Helper()
		for _, c := range codes {
			if rec.Code == c {
				return
			}
		}
		t.Errorf("ステータス = %d、ほしいのは %v（中身: %s）", rec.Code, codes, rec.Body.String())
	}

	step("登録", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil)
		want(t, rec, http.StatusCreated)
		cookie = sessionCookie(rec)
	})
	step("ログイン", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: goodPassword}, nil)
		want(t, rec, http.StatusOK)
		if c := sessionCookie(rec); c != nil {
			cookie = c
		}
	})
	step("ワークスペースを作る", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "1 本のテスト", "client_key": key}, cookie)
		want(t, rec, http.StatusCreated)
		var b wsCreateBody
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err == nil {
			wsID, convID = b.Workspace.ID, b.GeneralConversationID
		}
	})
	base := func() string { return "/api/workspaces/" + itoa(wsID) + "/conversations/" + itoa(convID) + "/messages" }
	step("送信", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base(), map[string]string{"body": "親", "client_key": wsKey(t)}, cookie)
		want(t, rec, http.StatusCreated)
		var b thxSendBody
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err == nil {
			msgID, changeSeq = b.Message.ID, b.Message.ChangeSeq
		}
	})
	step("返信", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base(), map[string]any{"body": "返信", "client_key": wsKey(t), "parent_id": msgID}, cookie)
		want(t, rec, http.StatusCreated)
	})
	step("編集", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/edit", map[string]any{"body": "親を直した", "base": changeSeq}, cookie)
		want(t, rec, http.StatusOK)
	})
	emoji := "\U0001F44D"
	step("リアクションを付ける", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/reactions/add", reactionRequest{Emoji: emoji}, cookie)
		want(t, rec, http.StatusOK)
	})
	step("リアクションを取り消す", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/reactions/remove", reactionRequest{Emoji: emoji}, cookie)
		want(t, rec, http.StatusOK)
	})
	step("未読", func(ctx context.Context, t *testing.T) {
		want(t, p07Call(ctx, h, http.MethodGet, "/api/unread", nil, cookie), http.StatusOK)
	})
	step("既読", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, "/api/workspaces/"+itoa(wsID)+"/conversations/"+itoa(convID)+"/read", map[string]any{"seq": 1}, cookie)
		want(t, rec, http.StatusOK, http.StatusNoContent)
	})
	step("メッセージの一覧", func(ctx context.Context, t *testing.T) {
		want(t, p07Call(ctx, h, http.MethodGet, base(), nil, cookie), http.StatusOK)
	})
	step("検索", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodGet, "/api/workspaces/"+itoa(wsID)+"/search?"+url.Values{"q": {"直した"}}.Encode(), nil, cookie)
		want(t, rec, http.StatusOK)
	})
	step("削除", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/delete", nil, cookie)
		want(t, rec, http.StatusOK, http.StatusNoContent)
	})
}
