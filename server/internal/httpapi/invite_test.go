package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// テストの決まりは workspace のテストと同じ：表を空にせず、テストごとに重ならないユーザー・ワークスペースを作り、
// そのワークスペースの行だけを数える。
// newHandlerAndPool・signup・newID・call・decodeError・wsKey・wsUserID・wsCount・wsMustCreate・itoa・meID・expectHeader・msgPath は、
// 同じパッケージの既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかのテストと重ならないよう iv で始める。

// 画面に出す文（機能定義書 F-24・F-31 と、呼び出しの約束）。
const (
	ivMsgUnusable = "この招待リンクは使えません。オーナーに新しいリンクをもらってください"
	ivMsgLimit    = "使えるリンクは 10 個までです。古いものを無効にしてください"
)

var ivTokenShape = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// 返事の形（約束どおり）。
type ivJSON struct {
	ID               int64  `json:"id"`
	Token            string `json:"token"`
	ExpiresAt        string `json:"expires_at"`
	RemainingSeconds int64  `json:"remaining_seconds"`
}

type ivListBody struct {
	Invites []ivJSON `json:"invites"`
}

type ivCreateBody struct {
	Invite ivJSON `json:"invite"`
}

type ivPreviewBody struct {
	WorkspaceName string `json:"workspace_name"`
	Status        string `json:"status"`
	WorkspaceID   int64  `json:"workspace_id"`
}

type ivJoinBody struct {
	Workspace             wsJSON `json:"workspace"`
	GeneralConversationID int64  `json:"general_conversation_id"`
	AlreadyMember         bool   `json:"already_member"`
}

// ivEnv は、オーナー 1 人（ログイン済み）と、そのワークスペース。
type ivEnv struct {
	h       http.Handler
	pool    *pgxpool.Pool
	owner   *http.Cookie
	ownerID int64
	wid     int64
	general int64
}

func newIvEnv(t *testing.T) ivEnv {
	t.Helper()
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	created := wsMustCreate(t, h, c, "招待の API テスト")
	return ivEnv{h: h, pool: pool, owner: c, ownerID: wsUserID(t, pool, id), wid: created.Workspace.ID, general: created.GeneralConversationID}
}

func (e ivEnv) newUser(t *testing.T) (*http.Cookie, int64) {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	return c, wsUserID(t, e.pool, id)
}

func ivInvitesPath(wid int64) string { return "/api/workspaces/" + itoa(wid) + "/invites" }

func ivRevokePath(wid, iid int64) string {
	return ivInvitesPath(wid) + "/" + itoa(iid) + "/revoke"
}

func (e ivEnv) create(t *testing.T, c *http.Cookie, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), map[string]string{"client_key": key}, c, nil)
}

// mustCreate は、（少し前に作っていても、もう 1 つ）新しく作れた（201）ことまで確かめて、返ったリンクを返す。
func (e ivEnv) mustCreate(t *testing.T) ivJSON {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), map[string]any{"client_key": wsKey(t), "after_id": wsAnother}, e.owner, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("リンクを作るのステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var b ivCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Invite
}

func (e ivEnv) list(t *testing.T, c *http.Cookie) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, ivInvitesPath(e.wid), nil, c, nil)
}

func (e ivEnv) preview(t *testing.T, c *http.Cookie, token string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, "/api/invites/"+token, nil, c, headers)
}

func (e ivEnv) join(t *testing.T, c *http.Cookie, token string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, "/api/invites/"+token+"/join", nil, c, headers)
}

// mustJoin は、参加できた（200）ことまで確かめて、返事を返す。
func (e ivEnv) mustJoin(t *testing.T, c *http.Cookie, token string) ivJoinBody {
	t.Helper()
	rec := e.join(t, c, token, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("参加のステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var b ivJoinBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b
}

func (e ivEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

// ivWantError は、ステータスとエラーの code（あれば message）を確かめて、返事の中身を返す。
func ivWantError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) errorResponse {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("ステータス = %d、ほしいのは %d（中身: %s）", rec.Code, status, rec.Body.String())
	}
	e := decodeError(t, rec)
	if e.Code != code {
		t.Errorf("code = %q、ほしいのは %q", e.Code, code)
	}
	return e
}

// 場面 1・17：作る（201）→ 一覧に出る → 同じ合言葉は 200 で同じリンク → 無効にする（204・2 回目も 204）→ 一覧から消える。
func TestInviteAPICreateListRevoke(t *testing.T) {
	e := newIvEnv(t)

	// 0 個のときは null ではなく []。
	rec := e.list(t, e.owner)
	if rec.Code != http.StatusOK {
		t.Fatalf("一覧のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"invites":[]`) {
		t.Errorf("0 個のときの中身 = %s、\"invites\":[] のはず", rec.Body.String())
	}

	key := wsKey(t)
	rec = e.create(t, e.owner, key)
	if rec.Code != http.StatusCreated {
		t.Fatalf("作るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var first ivCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &first); err != nil {
		t.Fatal(err)
	}
	iv := first.Invite
	if iv.ID == 0 || !ivTokenShape.MatchString(iv.Token) {
		t.Errorf("作った返事 = %+v", iv)
	}
	// 期限は約 7 日後（RFC3339）。残りの秒も 7 日に近い。
	exp, err := time.Parse(time.RFC3339, iv.ExpiresAt)
	if err != nil {
		t.Fatalf("expires_at = %q が RFC3339 ではありません: %v", iv.ExpiresAt, err)
	}
	if d := time.Until(exp) - 7*24*time.Hour; d < -2*time.Minute || d > 2*time.Minute {
		t.Errorf("expires_at = %v、約 7 日後のはず", exp)
	}
	if iv.RemainingSeconds > 7*24*3600 || iv.RemainingSeconds < 7*24*3600-120 {
		t.Errorf("remaining_seconds = %d、604800 に近いはず", iv.RemainingSeconds)
	}
	// 返事のキーの名前が約束どおりか。
	for _, k := range []string{`"invite":`, `"id":`, `"token":`, `"expires_at":`, `"remaining_seconds":`} {
		if !strings.Contains(rec.Body.String(), k) {
			t.Errorf("返事に %s がありません: %s", k, rec.Body.String())
		}
	}

	// 同じ合言葉の 2 回目：200 で同じリンク。DB の行は 1 つ。
	rec = e.create(t, e.owner, key)
	if rec.Code != http.StatusOK {
		t.Fatalf("2 回目のステータス = %d、ほしいのは 200（%s）", rec.Code, rec.Body.String())
	}
	var second ivCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &second); err != nil {
		t.Fatal(err)
	}
	if second.Invite.ID != iv.ID || second.Invite.Token != iv.Token {
		t.Errorf("2 回目 = %+v、1 回目 %+v と同じはず", second.Invite, iv)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != 1 {
		t.Errorf("DB の行 = %d、ほしいのは 1", n)
	}

	// 2 つ目を作ると、新しい順に並ぶ。
	iv2 := e.mustCreate(t)
	if iv2.Token == iv.Token {
		t.Errorf("2 つのリンクの token が同じ")
	}
	rec = e.list(t, e.owner)
	var list ivListBody
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Invites) != 2 || list.Invites[0].ID != iv2.ID || list.Invites[1].ID != iv.ID {
		t.Fatalf("一覧 = %+v、新しい順に 2 個のはず", list)
	}
	if list.Invites[0].Token != iv2.Token {
		t.Errorf("一覧の token が作ったときと違う")
	}

	// 無効にする：204・中身なし。2 回目も 204。
	for i := 1; i <= 2; i++ {
		rec = call(t, e.h, http.MethodPost, ivRevokePath(e.wid, iv.ID), nil, e.owner, nil)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%d 回目の無効のステータス = %d、ほしいのは 204（%s）", i, rec.Code, rec.Body.String())
		}
		if rec.Body.Len() != 0 {
			t.Errorf("%d 回目の無効の返事に中身がある: %q", i, rec.Body.String())
		}
	}
	rec = e.list(t, e.owner)
	list = ivListBody{}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Invites) != 1 || list.Invites[0].ID != iv2.ID {
		t.Errorf("無効にしたあとの一覧 = %+v", list)
	}
	// 無効にしたリンクは使えない。
	if rec := e.preview(t, nil, iv.Token, nil); rec.Code != http.StatusNotFound {
		t.Errorf("無効なリンクの Preview = %d、ほしいのは 404", rec.Code)
	}
}

// 場面 イ（Q-43）：11 個目は 409 invite_limit と決まった文。
func TestInviteAPILimit(t *testing.T) {
	e := newIvEnv(t)
	for i := 0; i < 10; i++ {
		e.mustCreate(t)
	}
	er := ivWantError(t, e.create(t, e.owner, wsKey(t)), http.StatusConflict, "invite_limit")
	if er.Message != ivMsgLimit {
		t.Errorf("message = %q、ほしいのは %q", er.Message, ivMsgLimit)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != 10 {
		t.Errorf("DB の行 = %d、ほしいのは 10 のまま", n)
	}
}

// 場面 15：合言葉の形が違えば 400 bad_request。前のリンクがもう使えない・別のワークスペースの合言葉は 409 client_key_used。
func TestInviteAPIClientKey(t *testing.T) {
	e := newIvEnv(t)

	for _, k := range []string{"", "short", strings.Repeat("a", 65), strings.Repeat("a", 15) + " ", strings.Repeat("あ", 16)} {
		ivWantError(t, e.create(t, e.owner, k), http.StatusBadRequest, "bad_request")
	}
	// client_key がない・本文が JSON でない。
	ivWantError(t, call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), map[string]string{}, e.owner, nil), http.StatusBadRequest, "bad_request")
	ivWantError(t, call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), "{壊れた", e.owner, nil), http.StatusBadRequest, "bad_request")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != 0 {
		t.Errorf("形の違う合言葉でリンクができている: %d", n)
	}

	// 前のリンクを無効にしたあとの同じ合言葉。
	key := wsKey(t)
	rec := e.create(t, e.owner, key)
	var b ivCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || rec.Code != http.StatusCreated {
		t.Fatalf("作る = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := call(t, e.h, http.MethodPost, ivRevokePath(e.wid, b.Invite.ID), nil, e.owner, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("無効 = %d", rec.Code)
	}
	ivWantError(t, e.create(t, e.owner, key), http.StatusConflict, "client_key_used")

	// 別のワークスペースの合言葉。
	key2 := wsKey(t)
	if rec := e.create(t, e.owner, key2); rec.Code != http.StatusCreated {
		t.Fatalf("作る = %d", rec.Code)
	}
	other := wsMustCreate(t, e.h, e.owner, "別のワークスペース")
	rec = call(t, e.h, http.MethodPost, ivInvitesPath(other.Workspace.ID), map[string]string{"client_key": key2}, e.owner, nil)
	ivWantError(t, rec, http.StatusConflict, "client_key_used")
}

// 場面 10・11：オーナーでない人（メンバー・メンバーでない人）の一覧・作る・無効が全部 404 not_found で、token がもれない。
func TestInviteAPINonOwner(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)
	member, _ := e.newUser(t)
	e.mustJoin(t, member, iv.Token)
	outsider, _ := e.newUser(t)

	for name, c := range map[string]*http.Cookie{"メンバー": member, "メンバーでない人": outsider} {
		recs := map[string]*httptest.ResponseRecorder{
			"一覧":    e.list(t, c),
			"作る":    e.create(t, c, wsKey(t)),
			"無効にする": call(t, e.h, http.MethodPost, ivRevokePath(e.wid, iv.ID), nil, c, nil),
		}
		for what, rec := range recs {
			ivWantError(t, rec, http.StatusNotFound, "not_found")
			// リンクの文字が、どの返事にも入らない（C-03）。
			if strings.Contains(rec.Body.String(), iv.Token) {
				t.Errorf("%s の %s の返事に token が入っている: %s", name, what, rec.Body.String())
			}
		}
	}
	// 断ったので、リンクは増えず、無効にもなっていない。
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE workspace_id = $1`, e.wid); n != 1 {
		t.Errorf("リンクの行 = %d、ほしいのは 1 のまま", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NULL`, iv.ID); n != 1 {
		t.Errorf("オーナーでない人の呼び出しでリンクが無効になっている")
	}
}

// 場面 10：ないワークスペース・番号の形が違うものも 404 not_found。ログインなしは 401 unauthenticated。
func TestInviteAPINotFoundAndUnauthenticated(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)

	for _, id := range []string{"99999999", "abc", "0", "-1", "1.5", "99999999999999999999"} {
		ivWantError(t, call(t, e.h, http.MethodGet, "/api/workspaces/"+id+"/invites", nil, e.owner, nil), http.StatusNotFound, "not_found")
		ivWantError(t, call(t, e.h, http.MethodPost, "/api/workspaces/"+id+"/invites", map[string]string{"client_key": wsKey(t)}, e.owner, nil), http.StatusNotFound, "not_found")
	}
	// 無効にする：別のワークスペースのリンクの番号・ない番号・形が違う番号。
	other := wsMustCreate(t, e.h, e.owner, "別のワークスペース")
	for _, id := range []string{itoa(iv.ID + 1_000_000_000), "abc", "0", "-1", "99999999999999999999"} {
		ivWantError(t, call(t, e.h, http.MethodPost, ivInvitesPath(e.wid)+"/"+id+"/revoke", nil, e.owner, nil), http.StatusNotFound, "not_found")
	}
	ivWantError(t, call(t, e.h, http.MethodPost, ivRevokePath(other.Workspace.ID, iv.ID), nil, e.owner, nil), http.StatusNotFound, "not_found")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NULL`, iv.ID); n != 1 {
		t.Errorf("別のワークスペースの番号の呼び出しでリンクが無効になっている")
	}

	// ログインなし。
	ivWantError(t, call(t, e.h, http.MethodGet, ivInvitesPath(e.wid), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	ivWantError(t, call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), map[string]string{"client_key": wsKey(t)}, nil, nil), http.StatusUnauthorized, "unauthenticated")
	ivWantError(t, call(t, e.h, http.MethodPost, ivRevokePath(e.wid, iv.ID), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	ivWantError(t, e.join(t, nil, iv.Token, nil), http.StatusUnauthorized, "unauthenticated")
}

// is_owner：ワークスペースの詳しい中身に、オーナーなら true、メンバーなら false が付く。
func TestInviteAPIWorkspaceIsOwner(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)
	member, _ := e.newUser(t)
	e.mustJoin(t, member, iv.Token)

	for name, tt := range map[string]struct {
		c    *http.Cookie
		want bool
	}{"オーナー": {e.owner, true}, "メンバー": {member, false}} {
		rec := call(t, e.h, http.MethodGet, "/api/workspaces/"+itoa(e.wid), nil, tt.c, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s の詳しい中身 = %d（%s）", name, rec.Code, rec.Body.String())
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
			t.Fatal(err)
		}
		// is_owner の置き場所は決まっていない（返事の直下か workspace の中）ので、どちらかにあればよい。
		got, found := ivFindIsOwner(raw)
		if !found {
			t.Errorf("%s の返事に is_owner がありません: %s", name, rec.Body.String())
			continue
		}
		if got != tt.want {
			t.Errorf("%s の is_owner = %v、ほしいのは %v", name, got, tt.want)
		}
	}
}

// ivFindIsOwner は、返事の直下か、その中の workspace の中の is_owner を探す。
func ivFindIsOwner(raw map[string]json.RawMessage) (bool, bool) {
	if v, ok := raw["is_owner"]; ok {
		var b bool
		if json.Unmarshal(v, &b) == nil {
			return b, true
		}
	}
	if w, ok := raw["workspace"]; ok {
		var inner map[string]json.RawMessage
		if json.Unmarshal(w, &inner) == nil {
			if v, ok := inner["is_owner"]; ok {
				var b bool
				if json.Unmarshal(v, &b) == nil {
					return b, true
				}
			}
		}
	}
	return false, false
}

// 場面 12：Preview。ログインなしでも呼べる。使えるなら joinable。使えない（でたらめ・形の違う・期限切れ・無効）は 404 invite_unusable と決まった文。
func TestInviteAPIPreview(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)

	// ログインなし。
	rec := e.preview(t, nil, iv.Token, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("ログインなしの Preview = %d（%s）", rec.Code, rec.Body.String())
	}
	var p ivPreviewBody
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	if p.WorkspaceName != "招待の API テスト" || p.Status != "joinable" {
		t.Errorf("Preview = %+v", p)
	}
	// ログイン済み（メンバーでない人）も joinable。
	other, _ := e.newUser(t)
	rec = e.preview(t, other, iv.Token, nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil || rec.Code != http.StatusOK || p.Status != "joinable" {
		t.Errorf("ログイン済みの Preview = %d %s", rec.Code, rec.Body.String())
	}

	// 使えないもの。
	expired := e.mustCreate(t)
	e.exec(t, `UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1`, expired.ID)
	revoked := e.mustCreate(t)
	e.exec(t, `UPDATE invites SET revoked_at = now() WHERE id = $1`, revoked.ID)
	for name, tok := range map[string]string{
		"期限切れ":   expired.Token,
		"無効":     revoked.Token,
		"でたらめ":   strings.Repeat("A", 43),
		"短い":     iv.Token[:42],
		"長い":     iv.Token + "A",
		"使えない文字": iv.Token[:42] + "!",
	} {
		for who, c := range map[string]*http.Cookie{"ログインなし": nil, "ログイン済み": other} {
			er := ivWantError(t, e.preview(t, c, tok, nil), http.StatusNotFound, "invite_unusable")
			if er.Message != ivMsgUnusable {
				t.Errorf("%s・%s の message = %q、ほしいのは %q", name, who, er.Message, ivMsgUnusable)
			}
		}
	}
}

// メンバーなら、期限切れ・無効のリンクでも Preview は member（workspace_id つき）、Join は already_member: true。
func TestInviteAPIMemberWithDeadInvite(t *testing.T) {
	e := newIvEnv(t)
	live := e.mustCreate(t)
	member, _ := e.newUser(t)
	e.mustJoin(t, member, live.Token)

	expired := e.mustCreate(t)
	e.exec(t, `UPDATE invites SET expires_at = now() - interval '1 second' WHERE id = $1`, expired.ID)
	revoked := e.mustCreate(t)
	e.exec(t, `UPDATE invites SET revoked_at = now() WHERE id = $1`, revoked.ID)

	for name, tok := range map[string]string{"期限切れ": expired.Token, "無効": revoked.Token} {
		for who, c := range map[string]*http.Cookie{"メンバー": member, "オーナー": e.owner} {
			rec := e.preview(t, c, tok, nil)
			var p ivPreviewBody
			if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &p) != nil || p.Status != "member" || p.WorkspaceID != e.wid {
				t.Errorf("%s・%s の Preview = %d %s", name, who, rec.Code, rec.Body.String())
			}
			rec = e.join(t, c, tok, nil)
			var j ivJoinBody
			if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &j) != nil || !j.AlreadyMember || j.Workspace.ID != e.wid {
				t.Errorf("%s・%s の Join = %d %s", name, who, rec.Code, rec.Body.String())
			}
		}
	}
	// メンバーでない人は、同じ無効なリンクで入れない。
	other, otherID := e.newUser(t)
	er := ivWantError(t, e.join(t, other, revoked.Token, nil), http.StatusNotFound, "invite_unusable")
	if er.Message != ivMsgUnusable {
		t.Errorf("message = %q", er.Message)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, otherID); n != 0 {
		t.Errorf("断ったのに行ができている")
	}
}

// 場面 8・9・16：参加（200）。一覧に出る。全員のチャンネルにメッセージを送れる。2 回目は already_member: true。何人でも入れる。
func TestInviteAPIJoinAndSend(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)

	for i := 0; i < 2; i++ {
		c, uid := e.newUser(t)
		before := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.general)

		j := e.mustJoin(t, c, iv.Token)
		if j.AlreadyMember || j.Workspace.ID != e.wid || j.Workspace.Name != "招待の API テスト" || j.GeneralConversationID != e.general {
			t.Errorf("参加の返事 = %+v", j)
		}
		// 返事のキーの名前が約束どおりか。
		rec := e.join(t, c, iv.Token, nil)
		for _, k := range []string{`"workspace":`, `"general_conversation_id":`, `"already_member":true`} {
			if !strings.Contains(rec.Body.String(), k) {
				t.Errorf("2 回目の返事に %s がありません: %s", k, rec.Body.String())
			}
		}
		if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, uid); n != 1 {
			t.Errorf("workspace_members の行 = %d、ほしいのは 1", n)
		}
		if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, uid); n != 1 {
			t.Errorf("conversation_members の行 = %d、ほしいのは 1", n)
		}

		// 一覧にそのワークスペースが出る。
		rec = call(t, e.h, http.MethodGet, "/api/workspaces", nil, c, nil)
		var list wsListBody
		if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, w := range list.Workspaces {
			if w.ID == e.wid {
				found = true
			}
		}
		if !found {
			t.Errorf("参加したワークスペースが一覧にありません: %+v", list)
		}

		// 全員のチャンネルにメッセージを送れる。
		rec = call(t, e.h, http.MethodPost, msgPath(e.wid, e.general, ""), map[string]string{"body": "はじめまして", "client_key": wsKey(t)}, c, nil)
		if rec.Code != http.StatusCreated {
			t.Errorf("参加した人の送信 = %d（%s）", rec.Code, rec.Body.String())
		}
		// 参加そのものでは、メッセージの行は増えない（Q-42）。送った 1 通だけが増える。
		if after := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.general); after != before+1 {
			t.Errorf("メッセージの行 = %d、ほしいのは %d（送った 1 通だけ増える）", after, before+1)
		}
	}
	// 参加した人には、リンクの管理はできない（token も出ない）。
	member, _ := e.newUser(t)
	e.mustJoin(t, member, iv.Token)
	rec := e.list(t, member)
	ivWantError(t, rec, http.StatusNotFound, "not_found")
	if strings.Contains(rec.Body.String(), iv.Token) {
		t.Errorf("メンバーの返事に token が入っている")
	}
}

// 場面 14：やめた人は前からあるリンクで入り直せる。キックされた人は、キックより前のリンクでは入れず、あとのリンクで入れる（場面 13）。
func TestInviteAPIRejoinAfterLeaveAndKick(t *testing.T) {
	e := newIvEnv(t)
	old := e.mustCreate(t)

	left, leftID := e.newUser(t)
	e.mustJoin(t, left, old.Token)
	e.exec(t, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, leftID)
	e.exec(t, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, leftID)
	if j := e.mustJoin(t, left, old.Token); j.AlreadyMember {
		t.Errorf("やめた人の入り直しが already_member になっている")
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, e.wid, leftID); n != 1 {
		t.Errorf("入り直したあとの active の行 = %d", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, leftID); n != 1 {
		t.Errorf("入り直したあとの全員のチャンネルの行 = %d", n)
	}

	// キック：キックの日時を「リンクを作った日時 + 1 時間」にして、前のリンクを確実に「キックより前」にする。
	kicked, kickedID := e.newUser(t)
	e.mustJoin(t, kicked, old.Token)
	e.exec(t, `UPDATE workspace_members SET status = 'kicked',
		kicked_at = (SELECT created_at + interval '1 hour' FROM invites WHERE id = $3)
		WHERE workspace_id = $1 AND user_id = $2`, e.wid, kickedID, old.ID)
	e.exec(t, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, kickedID)

	er := ivWantError(t, e.join(t, kicked, old.Token, nil), http.StatusNotFound, "invite_unusable")
	if er.Message != ivMsgUnusable {
		t.Errorf("message = %q", er.Message)
	}
	ivWantError(t, e.preview(t, kicked, old.Token, nil), http.StatusNotFound, "invite_unusable")

	fresh := e.mustCreate(t)
	e.exec(t, `UPDATE invites SET created_at = (SELECT kicked_at + interval '1 second' FROM workspace_members WHERE workspace_id = $2 AND user_id = $3) WHERE id = $1`, fresh.ID, e.wid, kickedID)
	if j := e.mustJoin(t, kicked, fresh.Token); j.AlreadyMember {
		t.Errorf("キックされた人の入り直しが already_member になっている")
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, e.wid, kickedID); n != 1 {
		t.Errorf("入り直したあとの active の行 = %d", n)
	}
}

// 場面 C-11：画面が思っている人（X-RaiseChat-User）と札の人が違うときは、Preview・Join とも 409 user_changed。何も起きない。
// ヘッダーが付いているのにログインしていないときは 401 unauthenticated。
func TestInviteAPIUserChanged(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)
	cookieA, _ := e.newUser(t)
	cookieB, idB := e.newUser(t)
	idA := meID(t, e.h, cookieA)

	stale := expectHeader(idA) // 画面は A さんのつもりだが、札は B さんのもの
	ivWantError(t, e.preview(t, cookieB, iv.Token, stale), http.StatusConflict, "user_changed")
	ivWantError(t, e.join(t, cookieB, iv.Token, stale), http.StatusConflict, "user_changed")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, idB); n != 0 {
		t.Errorf("断ったのに B さんが参加している")
	}

	// ヘッダーが付いているのにログインしていない。
	ivWantError(t, e.preview(t, nil, iv.Token, stale), http.StatusUnauthorized, "unauthenticated")
	ivWantError(t, e.join(t, nil, iv.Token, stale), http.StatusUnauthorized, "unauthenticated")

	// 番号が合っていれば通る。
	if rec := e.preview(t, cookieB, iv.Token, expectHeader(idB)); rec.Code != http.StatusOK {
		t.Errorf("合っている番号の Preview = %d", rec.Code)
	}
	if rec := e.join(t, cookieB, iv.Token, expectHeader(idB)); rec.Code != http.StatusOK {
		t.Errorf("合っている番号の Join = %d", rec.Code)
	}

	// オーナーの作る・無効も、人が違えば 409（C-11）。
	ownerStale := expectHeader(idA)
	ivWantError(t, call(t, e.h, http.MethodPost, ivInvitesPath(e.wid), map[string]string{"client_key": wsKey(t)}, e.owner, ownerStale), http.StatusConflict, "user_changed")
	ivWantError(t, call(t, e.h, http.MethodPost, ivRevokePath(e.wid, iv.ID), nil, e.owner, ownerStale), http.StatusConflict, "user_changed")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NULL`, iv.ID); n != 1 {
		t.Errorf("人が違う呼び出しでリンクが無効になっている")
	}
}

// 場面 C-11：人の番号のヘッダー（X-RaiseChat-User）が、番号として読めないとき。
// ログインしている人には 400（画面のプログラムの間違い）。何も起きない。
// ログインしていない人には、ヘッダーが付いているので 401（画面に確かめ直してもらう）。
func TestInviteAPIBrokenExpectedUserHeader(t *testing.T) {
	e := newIvEnv(t)
	iv := e.mustCreate(t)
	cookie, id := e.newUser(t)

	for _, raw := range []string{"abc", "0", "-1", "1.5", "01"} {
		broken := map[string]string{expectedUserHeader: raw}
		ivWantError(t, e.preview(t, cookie, iv.Token, broken), http.StatusBadRequest, "bad_request")
		ivWantError(t, e.join(t, cookie, iv.Token, broken), http.StatusBadRequest, "bad_request")
		ivWantError(t, e.preview(t, nil, iv.Token, broken), http.StatusUnauthorized, "unauthenticated")
		ivWantError(t, e.join(t, nil, iv.Token, broken), http.StatusUnauthorized, "unauthenticated")
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, e.wid, id); n != 0 {
		t.Errorf("断ったのに参加している")
	}
}
