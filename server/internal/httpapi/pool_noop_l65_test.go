package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// P-10・受け口のアップロードの断り（DB 設計書 5.2・5.3）：pool_max_conns=1 でも、何も変えない操作と、入り口で断るアップロードが止まらない。
// 表の UP-09（鍵の中の断る道）は、受け口では通らない（入り口の確かめが先に断る）ので、message の upload_l65_test.go で見る。
// 根拠は設計書だけ（5 章の「鍵を取らずに済ませる、何も変えない操作（Q-391）」「添付のアップロード（Q-396）」、5.2 の漏れ探し N9）。
// 作りは P-07・P-08（pool_one_l65_test.go・pool_one_more_l65_test.go）と同じ：手順ごとに見切りつきの札で呼び、止まった手順は失敗にして、
// あとの手順は続ける。見切り（60 秒。合否ではない）で、設計書の「30 秒より前に終わる」を置きかえている（時間の検査が許さないため）。

// p10Env は、接続 1 本の集まりと、そこにつないだ受け口。
func p10Env(t *testing.T) (http.Handler, *pgxpool.Pool) {
	t.Helper()
	// 表は、ふつうのつなぎで先に直しておく（何回直しても同じ結果）。
	if err := db.Migrate(testwait.Context(t), newTestPool(t)); err != nil {
		t.Fatal(err)
	}
	pool, err := db.Open(testwait.Context(t), p07OnePoolURL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if got := pool.Config().MaxConns; got != 1 {
		t.Fatalf("つなぎの数 = %d、1 のはず（pool_max_conns=1 が効いていない）", got)
	}
	return p07Handler(t, pool), pool
}

// p10Step は、手順 1 つ（見切りつきの札で呼ぶ。止まったら失敗にして、次の手順へ進む）。
func p10Step(t *testing.T, name string, run func(ctx context.Context, t *testing.T)) {
	t.Helper()
	t.Run(name, func(t *testing.T) {
		ctx := testwait.Context(t)
		run(ctx, t)
		if ctx.Err() != nil {
			t.Errorf("%s: 見切り（合否ではない）の %v たっても終わりません（接続 1 本で止まっている）", name, testwait.GiveUp)
		}
	})
}

func p10Want(t *testing.T, rec *httptest.ResponseRecorder, codes ...int) {
	t.Helper()
	for _, c := range codes {
		if rec.Code == c {
			return
		}
	}
	t.Errorf("ステータス = %d、ほしいのは %v（中身: %s）", rec.Code, codes, rec.Body.String())
}

// P-10：pool_max_conns=1 で、何も変えない操作（リアクションの付け直し・付いていないものの取り消し・同じ本文の編集・消えたものの削除）と、
// 送信の 2 回目（同じ合言葉）を順に呼ぶ → どれも止まらない。何も変えない操作は、返事の changed / ステータスが「変わらなかった」ことも見る。
func TestL65_P10_OnePoolNoOpOperationsDoNotStall(t *testing.T) {
	h, _ := p10Env(t)
	id := newID(t)
	var cookie *http.Cookie
	var wsID, convID, msgID, changeSeq int64
	key := wsKey(t)

	// 用意（止まったら、あとの手順が意味を持たないので、ここだけは失敗で止める）。
	{
		ctx := testwait.Context(t)
		rec := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil)
		if rec.Code != http.StatusCreated {
			t.Fatalf("登録 = %d", rec.Code)
		}
		cookie = sessionCookie(rec)
		rec = p07Call(ctx, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "P-10", "client_key": wsKey(t)}, cookie)
		var b wsCreateBody
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &b) != nil {
			t.Fatalf("ワークスペースを作る = %d（%s）", rec.Code, rec.Body.String())
		}
		wsID, convID = b.Workspace.ID, b.GeneralConversationID
	}
	base := func() string { return "/api/workspaces/" + itoa(wsID) + "/conversations/" + itoa(convID) + "/messages" }
	emoji, other := "\U0001F44D", "\U0001F600"

	p10Step(t, "送信（1 回目）", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base(), map[string]string{"body": "親", "client_key": key}, cookie)
		p10Want(t, rec, http.StatusCreated)
		var b thxSendBody
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err == nil {
			msgID, changeSeq = b.Message.ID, b.Message.ChangeSeq
		}
	})
	p10Step(t, "リアクションを付ける（変わる）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/reactions/add", reactionRequest{Emoji: emoji}, cookie), http.StatusOK)
	})
	p10Step(t, "リアクションの付け直し（何も変えない）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/reactions/add", reactionRequest{Emoji: emoji}, cookie), http.StatusOK)
	})
	p10Step(t, "付いていないものの取り消し（何も変えない）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/reactions/remove", reactionRequest{Emoji: other}, cookie), http.StatusOK)
	})
	p10Step(t, "同じ本文の編集（何も変えない）", func(ctx context.Context, t *testing.T) {
		rec := p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/edit", map[string]any{"body": "親", "base": changeSeq}, cookie)
		p10Want(t, rec, http.StatusOK)
		var b editMessageResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Changed {
			t.Errorf("同じ本文の編集の返事 = changed %v・%v、changed は false のはず", b.Changed, err)
		}
	})
	p10Step(t, "削除（変わる）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/delete", nil, cookie), http.StatusOK, http.StatusNoContent)
	})
	p10Step(t, "消えたものの削除（何も変えない）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base()+"/"+itoa(msgID)+"/delete", nil, cookie), http.StatusOK, http.StatusNoContent)
	})
	// 送信の 2 回目は、まだ消えていない別のメッセージで見る（消えたメッセージの合言葉は「削除されました」で断る決まり）。
	key2 := wsKey(t)
	p10Step(t, "送信（別の合言葉の 1 回目）", func(ctx context.Context, t *testing.T) {
		p10Want(t, p07Call(ctx, h, http.MethodPost, base(), map[string]string{"body": "もう 1 通", "client_key": key2}, cookie), http.StatusCreated)
	})
	p10Step(t, "送信の 2 回目（同じ合言葉）", func(ctx context.Context, t *testing.T) {
		// 前のものを返す（入れ直さない）。1 回目の 201 に対し、2 回目は 200。
		p10Want(t, p07Call(ctx, h, http.MethodPost, base(), map[string]string{"body": "もう 1 通", "client_key": key2}, cookie), http.StatusOK)
	})
}

// 受け口のアップロードの断り（表の UP-09 の補い）：pool_max_conns=1 で、30 個の人のアップロード・相手がやめた DM へのアップロードを呼ぶ。
// 受け口では入り口の確かめ（鍵の前の軽い確かめ）が先に 409 で断るので、ここで見るのは入り口の断る道だけ（鍵の中の断る道は通らない）。
// 30 個の人はどちらも入り口の「30 個」で断られる（相手がやめた DM でも、30 個の人は 30 個が先に出る）。
func TestL65_UP09_HTTPEntryRefusalOnePoolDoesNotStall(t *testing.T) {
	h, pool := p10Env(t)
	idA, idB := newID(t), newID(t)
	var cookieA, cookieB *http.Cookie
	var uidB, wsID, genID, dmID int64
	var token string

	{
		ctx := testwait.Context(t)
		recA := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: idA, Password: goodPassword, DisplayName: "太郎"}, nil)
		recB := p07Call(ctx, h, http.MethodPost, "/api/signup", signupRequest{LoginID: idB, Password: goodPassword, DisplayName: "次郎"}, nil)
		if recA.Code != http.StatusCreated || recB.Code != http.StatusCreated {
			t.Fatalf("登録 = %d・%d", recA.Code, recB.Code)
		}
		cookieA, cookieB = sessionCookie(recA), sessionCookie(recB)
		rec := p07Call(ctx, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "UP-09", "client_key": wsKey(t)}, cookieA)
		var b wsCreateBody
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &b) != nil {
			t.Fatalf("ワークスペースを作る = %d（%s）", rec.Code, rec.Body.String())
		}
		wsID, genID = b.Workspace.ID, b.GeneralConversationID
		rec = p07Call(ctx, h, http.MethodPost, "/api/workspaces/"+itoa(wsID)+"/invites", map[string]string{"client_key": wsKey(t)}, cookieA)
		var inv struct {
			Invite struct {
				Token string `json:"token"`
			} `json:"invite"`
		}
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &inv) != nil {
			t.Fatalf("招待リンクを作る = %d", rec.Code)
		}
		token = inv.Invite.Token
		if rec = p07Call(ctx, h, http.MethodPost, "/api/invites/"+token+"/join", nil, cookieB); rec.Code != http.StatusOK && rec.Code != http.StatusCreated {
			t.Fatalf("招待リンクで入る = %d", rec.Code)
		}
		uidB = wsUserID(t, pool, idB)
		rec = p07Call(ctx, h, http.MethodPost, "/api/workspaces/"+itoa(wsID)+"/dms", map[string]any{"user_id": uidB}, cookieA)
		var dm struct {
			ConversationID int64 `json:"conversation_id"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &dm) != nil || dm.ConversationID == 0 {
			t.Fatalf("DM を始める = %d（%s）", rec.Code, rec.Body.String())
		}
		dmID = dm.ConversationID
	}

	upload := func(ctx context.Context, conv int64) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		_ = png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, 4, 4)))
		req := httptest.NewRequest(http.MethodPost, "/api/workspaces/"+itoa(wsID)+"/conversations/"+itoa(conv)+"/attachments?name=p.png", &buf).WithContext(ctx)
		req.Header.Set("Content-Type", "application/octet-stream")
		req.AddCookie(cookieA)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	// 送っていない添付を 30 個にする（入る道。止まったら、あとの手順が意味を持たないので失敗で止める）。
	{
		ctx := testwait.Context(t)
		for i := 1; i <= 30; i++ {
			if rec := upload(ctx, genID); rec.Code != http.StatusCreated {
				t.Fatalf("%d 個目のアップロード = %d（%s）", i, rec.Code, rec.Body.String())
			}
		}
	}
	p10Step(t, "30 個の人のアップロード（入り口の断り）", func(ctx context.Context, t *testing.T) {
		p10Want(t, upload(ctx, genID), http.StatusConflict)
	})
	p10Step(t, "相手がやめた DM へのアップロード（入り口の断り）", func(ctx context.Context, t *testing.T) {
		// 相手をキックする（やめた人と同じ状態）。この人は 30 個あるので、入り口の確かめの「30 個」（409）で先に断られる（鍵の中の「相手がいない」には届かない）。
		rec := p07Call(ctx, h, http.MethodPost, "/api/workspaces/"+itoa(wsID)+"/members/"+itoa(uidB)+"/kick", map[string]string{"client_key": wsKey(t)}, cookieA)
		p10Want(t, rec, http.StatusOK, http.StatusNoContent)
		p10Want(t, upload(ctx, dmID), http.StatusConflict)
	})
	_ = cookieB
}
