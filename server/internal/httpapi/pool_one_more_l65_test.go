package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// P-08（DB 設計書 5.3）：P-07 に足す受け口。pool_max_conns=1 のままで、DM を始める・DM に送る・添付をアップロードして付けて送る・
// 招待リンクを作る・招待リンクで入る・チャンネルを作る・招待する・抜ける・チャンネルを削除する・キックする・
// WebSocket につないで知らせを受ける、が止まらない（接続を持ったまま、同じ集まりからもう 1 本取る所がない）。
// P-07 と同じ作り：手順ごとに見切りつきの札で呼び、止まった手順は失敗にして、あとの手順は続ける。
// 見切りは 60 秒（合否ではない。設計書の「30 秒」は、時間の検査が許さないので見切りに置きかえた。P-07 と同じ）。

func TestL65_P08_OnePoolMoreEndpointsDoNotStall(t *testing.T) {
	prepCtx := testwait.Context(t)
	if err := db.Migrate(prepCtx, newTestPool(t)); err != nil {
		t.Fatal(err)
	}
	pool, err := db.Open(testwait.Context(t), p07OnePoolURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if got := pool.Config().MaxConns; got != 1 {
		t.Fatalf("つなぎの数 = %d、1 のはず", got)
	}
	h := p07Handler(t, pool)
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)

	var (
		idA, idB       = newID(t), newID(t)
		cookieA, cookB *http.Cookie
		uidA, uidB     int64
		wsID, genID    int64
		dmID, chanID   int64
		token          string
	)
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
	base := func() string { return "/api/workspaces/" + itoa(wsID) }
	conv := func(id int64) string { return base() + "/conversations/" + itoa(id) }
	post := func(ctx context.Context, path string, body any, c *http.Cookie) *httptest.ResponseRecorder {
		return p07Call(ctx, h, http.MethodPost, path, body, c)
	}

	// 用意（止まったら、あとの手順が意味を持たないので、ここだけは失敗で止める）。
	{
		ctx := testwait.Context(t)
		recA := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: idA, Password: goodPassword, DisplayName: "太郎"}, nil)
		recB := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: idB, Password: goodPassword, DisplayName: "次郎"}, nil)
		if recA.Code != http.StatusCreated || recB.Code != http.StatusCreated {
			t.Fatalf("登録 = %d・%d", recA.Code, recB.Code)
		}
		cookieA, cookB = sessionCookie(recA), sessionCookie(recB)
		uidA, uidB = wsUserID(t, pool, idA), wsUserID(t, pool, idB)
		rec := post(ctx, "/api/workspaces", map[string]string{"name": "1 本の続き", "client_key": wsKey(t)}, cookieA)
		var b wsCreateBody
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &b) != nil {
			t.Fatalf("ワークスペースを作る = %d（%s）", rec.Code, rec.Body.String())
		}
		wsID, genID = b.Workspace.ID, b.GeneralConversationID
	}

	step("招待リンクを作る", func(ctx context.Context, t *testing.T) {
		rec := post(ctx, base()+"/invites", map[string]string{"client_key": wsKey(t)}, cookieA)
		want(t, rec, http.StatusCreated)
		var b struct {
			Invite struct {
				Token string `json:"token"`
			} `json:"invite"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &b)
		token = b.Invite.Token
	})
	step("招待リンクで入る", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, "/api/invites/"+token+"/join", nil, cookB), http.StatusOK, http.StatusCreated)
	})
	step("DM を始める", func(ctx context.Context, t *testing.T) {
		rec := post(ctx, base()+"/dms", map[string]any{"user_id": uidB}, cookieA)
		want(t, rec, http.StatusOK)
		var b struct {
			ConversationID int64 `json:"conversation_id"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &b)
		dmID = b.ConversationID
	})
	step("DM に送る", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, conv(dmID)+"/messages", map[string]string{"body": "DM", "client_key": wsKey(t)}, cookieA), http.StatusCreated)
	})
	step("添付をアップロードして付けて送る", func(ctx context.Context, t *testing.T) {
		var buf bytes.Buffer
		_ = png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4)))
		req := httptest.NewRequest(http.MethodPost, conv(genID)+"/attachments?name=p.png", &buf).WithContext(ctx)
		req.Header.Set("Content-Type", "application/octet-stream")
		req.AddCookie(cookieA)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		want(t, rec, http.StatusCreated)
		var b struct {
			Attachment struct {
				ID int64 `json:"id"`
			} `json:"attachment"`
		}
		if json.Unmarshal(rec.Body.Bytes(), &b) != nil || b.Attachment.ID == 0 {
			return
		}
		rec = post(ctx, conv(genID)+"/messages", map[string]any{"body": "添付", "client_key": wsKey(t), "attachment_ids": []int64{b.Attachment.ID}}, cookieA)
		want(t, rec, http.StatusCreated)
	})
	step("チャンネルを作る", func(ctx context.Context, t *testing.T) {
		rec := post(ctx, base()+"/channels", map[string]any{"name": "p08", "description": "", "is_private": true, "client_key": wsKey(t)}, cookieA)
		want(t, rec, http.StatusCreated)
		var b chnCreateBody
		_ = json.Unmarshal(rec.Body.Bytes(), &b)
		chanID = b.Conversation.ID
	})
	step("チャンネルに招待する", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, conv(chanID)+"/members", map[string]any{"user_id": uidB}, cookieA), http.StatusOK, http.StatusNoContent)
	})
	step("チャンネルから抜ける", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, conv(chanID)+"/leave", nil, cookB), http.StatusOK, http.StatusNoContent)
	})
	step("チャンネルを削除する", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, conv(chanID)+"/delete", nil, cookieA), http.StatusOK, http.StatusNoContent)
	})
	step("WebSocket につないで知らせを受ける", func(ctx context.Context, t *testing.T) {
		header := http.Header{}
		header.Set("Cookie", cookieHeader(cookB))
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws", &websocket.DialOptions{HTTPHeader: header})
		if err != nil {
			t.Errorf("つなげません: %v", err)
			return
		}
		defer conn.CloseNow()
		// 最初の知らせ（hello）。
		if _, _, err := conn.Read(ctx); err != nil {
			t.Errorf("hello を読めません: %v", err)
			return
		}
		// 別の人が送ると、知らせが届く。
		want(t, post(ctx, conv(genID)+"/messages", map[string]string{"body": "知らせ", "client_key": wsKey(t)}, cookieA), http.StatusCreated)
		if _, _, err := conn.Read(ctx); err != nil {
			t.Errorf("送信の知らせを読めません: %v", err)
		}
	})
	step("キックする", func(ctx context.Context, t *testing.T) {
		want(t, post(ctx, base()+"/members/"+itoa(uidB)+"/kick", map[string]string{"client_key": wsKey(t)}, cookieA), http.StatusOK, http.StatusNoContent)
	})
	_ = uidA
}
