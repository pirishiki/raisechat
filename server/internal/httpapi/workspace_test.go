package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// テストの決まりは auth のテストと同じ：表を空にせず、テストごとに重ならないユーザーを作り、その人の行だけを数える。
// 見えない文字は、ソースに書かず、番号から作る。

// 返事の形（約束どおり）。
type wsJSON struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type wsListBody struct {
	Workspaces []wsJSON `json:"workspaces"`
}

type wsCreateBody struct {
	Workspace             wsJSON `json:"workspace"`
	GeneralConversationID int64  `json:"general_conversation_id"`
}

type wsConvJSON struct {
	ID        int64  `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	IsPrivate bool   `json:"is_private"`
	IsGeneral bool   `json:"is_general"`
}

type wsDetailBody struct {
	Workspace     wsJSON       `json:"workspace"`
	Conversations []wsConvJSON `json:"conversations"`
}

func wsKey(t *testing.T) string {
	t.Helper()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "k" + hex.EncodeToString(b)
}

func wsPost(t *testing.T, h http.Handler, c *http.Cookie, name, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, h, http.MethodPost, "/api/workspaces", map[string]string{"name": name, "client_key": key}, c, nil)
}

// wsAnother は、「もう 1 つ作る」で送る番号。今あるどの番号より大きいので、少し前に作ったものがあっても聞かれない（L-105）。
// 続けて 2 つ以上作る用意に使う。
const wsAnother int64 = math.MaxInt64

// wsMustCreate は、作って（201）、返事を返す。少し前に同じ名前のものを作っていても、もう 1 つ作る。
func wsMustCreate(t *testing.T, h http.Handler, c *http.Cookie, name string) wsCreateBody {
	t.Helper()
	rec := call(t, h, http.MethodPost, "/api/workspaces", map[string]any{"name": name, "client_key": wsKey(t), "after_id": wsAnother}, c, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("作るのステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var body wsCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func wsNoStore(t *testing.T, rec *httptest.ResponseRecorder, what string) {
	t.Helper()
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s の Cache-Control = %q、ほしいのは no-store", what, got)
	}
}

func wsWantError(t *testing.T, rec *httptest.ResponseRecorder, status int, code string) errorResponse {
	t.Helper()
	if rec.Code != status {
		t.Fatalf("ステータス = %d、ほしいのは %d（中身: %s）", rec.Code, status, rec.Body.String())
	}
	e := decodeError(t, rec)
	if e.Code != code {
		t.Errorf("code = %q、ほしいのは %q", e.Code, code)
	}
	wsNoStore(t, rec, "エラーの返事")
	return e
}

func wsUserID(t *testing.T, pool *pgxpool.Pool, loginID string) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(), `SELECT id FROM users WHERE login_id = $1`, loginID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// makePrivate は、会話を、プライベートチャンネルに変える。
// 「入っていない人には読めない・知らせが届かない」を確かめるテストで使う
// （パブリックチャンネルは、入っていないメンバーにも読める。F-22）。
func makePrivate(t *testing.T, pool *pgxpool.Pool, conversationID int64) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`UPDATE conversations SET is_private = true, is_general = false WHERE id = $1`, conversationID); err != nil {
		t.Fatal(err)
	}
}

func wsCount(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// 場面 ②：作る → 201 と中身。作った人の一覧と詳しい中身に出る。DB に 4 つの行ができる。
func TestWorkspaceAPICreateListGet(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)

	// まだ 0 個のとき：null ではなく []。
	rec := call(t, h, http.MethodGet, "/api/workspaces", nil, c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("一覧のステータス = %d", rec.Code)
	}
	wsNoStore(t, rec, "一覧")
	if !strings.Contains(rec.Body.String(), `"workspaces":[]`) {
		t.Errorf("0 個のときの中身 = %s、\"workspaces\":[] のはず", rec.Body.String())
	}

	created := wsMustCreate(t, h, c, "開発チーム")
	if created.Workspace.Name != "開発チーム" || created.Workspace.ID == 0 || created.GeneralConversationID == 0 {
		t.Errorf("作った返事 = %+v", created)
	}

	// DB の 4 つの行。
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE id = $1 AND owner_id = $2 AND created_by = $2`, created.Workspace.ID, uid); n != 1 {
		t.Errorf("workspaces の行 = %d", n)
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, created.Workspace.ID, uid); n != 1 {
		t.Errorf("workspace_members の行 = %d", n)
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM conversations WHERE id = $1 AND workspace_id = $2 AND kind = 'channel' AND name = 'general' AND NOT is_private AND is_general`, created.GeneralConversationID, created.Workspace.ID); n != 1 {
		t.Errorf("conversations の行 = %d", n)
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, created.GeneralConversationID, uid); n != 1 {
		t.Errorf("conversation_members の行 = %d", n)
	}

	// 一覧。
	rec = call(t, h, http.MethodGet, "/api/workspaces", nil, c, nil)
	var list wsListBody
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Workspaces) != 1 || list.Workspaces[0] != created.Workspace {
		t.Errorf("一覧 = %+v", list)
	}

	// 詳しい中身。
	rec = call(t, h, http.MethodGet, "/api/workspaces/"+itoa(created.Workspace.ID), nil, c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("詳しい中身のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "詳しい中身")
	var d wsDetailBody
	if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	if d.Workspace != created.Workspace || len(d.Conversations) != 1 {
		t.Fatalf("詳しい中身 = %+v", d)
	}
	g := d.Conversations[0]
	if g.ID != created.GeneralConversationID || g.Kind != "channel" || g.Name != "general" || g.IsPrivate || !g.IsGeneral {
		t.Errorf("general = %+v", g)
	}
	// 中身の形（キーの名前）も、約束どおりか。
	for _, key := range []string{`"is_private":false`, `"is_general":true`, `"kind":"channel"`} {
		if !strings.Contains(rec.Body.String(), key) {
			t.Errorf("返事に %s がありません: %s", key, rec.Body.String())
		}
	}
}

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// 場面 ⑩：同じ合言葉を 2 回 → 1 つだけ。2 回目は 200 で同じ id（名前が違っても前の名前）。
func TestWorkspaceAPIReplay(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)
	key := wsKey(t)

	first := wsPost(t, h, c, "最初", key)
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", first.Code, first.Body.String())
	}
	second := wsPost(t, h, c, "あと", key)
	if second.Code != http.StatusOK {
		t.Fatalf("2 回目 = %d（%s）、200 のはず", second.Code, second.Body.String())
	}
	wsNoStore(t, second, "2 回目")
	var a, b wsCreateBody
	_ = json.Unmarshal(first.Body.Bytes(), &a)
	_ = json.Unmarshal(second.Body.Bytes(), &b)
	if a != b {
		t.Errorf("返事が違う: %+v / %+v", a, b)
	}
	if b.Workspace.Name != "最初" {
		t.Errorf("2 回目の名前 = %q", b.Workspace.Name)
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, uid); n != 1 {
		t.Errorf("workspaces = %d、ほしいのは 1", n)
	}
}

// 場面 ⑤：前後の空白（全角も含む）を取る。同じ名前でも、「もう 1 つ作る」なら 2 つ作れる。
func TestWorkspaceAPINameTrimAndDuplicates(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)

	a := wsMustCreate(t, h, c, " "+string(rune(0x3000))+"同じ名前"+string(rune(0x3000))+" ")
	if a.Workspace.Name != "同じ名前" {
		t.Errorf("名前 = %q、空白は取られるはず", a.Workspace.Name)
	}
	b := wsMustCreate(t, h, c, "同じ名前")
	if a.Workspace.ID == b.Workspace.ID {
		t.Error("同じ番号")
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1 AND name = '同じ名前'`, uid); n != 2 {
		t.Errorf("同じ名前の行 = %d、ほしいのは 2", n)
	}
}

// 場面 ⑥：名前が決まりに合わない → 422 と fields.name。DB に増えない。
func TestWorkspaceAPIValidation(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)

	tests := []struct {
		name string
		in   string
		want string
	}{
		{"空", "", "ワークスペースの名前を入れてください"},
		{"空白だけ", "   ", "ワークスペースの名前を入れてください"},
		{"51 文字", strings.Repeat("あ", 51), "ワークスペースの名前は 50 文字までにしてください"},
		{"改行入り", "あ\nい", "名前に、改行などの見えない文字や、空白に見える文字は使えません"},
		{"幅のない空白", "あ" + string(rune(0x200B)) + "い", "名前に、改行などの見えない文字や、空白に見える文字は使えません"},
		{"印の重ねすぎ", "x" + strings.Repeat(string(rune(0x0301)), 9), "名前に、記号を重ねすぎた文字があります"},
		{"データが大きすぎる", strings.Repeat(string(rune(0x1F469))+string(rune(0x1F3FD))+string(rune(0x200D))+string(rune(0x2764))+string(rune(0xFE0F))+string(rune(0x200D))+string(rune(0x1F48B))+string(rune(0x200D))+string(rune(0x1F468))+string(rune(0x1F3FC)), 30), "名前のデータが大きすぎます。絵文字や記号を減らしてください"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := wsPost(t, h, c, tt.in, wsKey(t))
			e := wsWantError(t, rec, http.StatusUnprocessableEntity, "validation")
			if e.Message != "入力を確かめてください" {
				t.Errorf("message = %q", e.Message)
			}
			if e.Fields["name"] != tt.want {
				t.Errorf("fields.name = %q、ほしいのは %q", e.Fields["name"], tt.want)
			}
		})
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, uid); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspace_members WHERE user_id = $1`, uid); n != 0 {
		t.Errorf("断ったのに workspace_members が増えました: %d", n)
	}
}

// 50 個の絵文字は通る（201）。
func TestWorkspaceAPIEmojiLimit(t *testing.T) {
	h := newAuthHandler(t, Options{})
	c := signup(t, h, newID(t))
	if rec := wsPost(t, h, c, strings.Repeat(string(rune(0x1F600)), 50), wsKey(t)); rec.Code != http.StatusCreated {
		t.Errorf("絵文字 50 個 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := wsPost(t, h, c, strings.Repeat(string(rune(0x1F600)), 51), wsKey(t)); rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("絵文字 51 個 = %d", rec.Code)
	}
}

// client_key の形が違う・ない・読めない JSON・壊れた文字 → 400 bad_request。
func TestWorkspaceAPIBadRequest(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{UserLimitsOff: true}, time.Now) // 1 人で、作る上限（10 回）より多く打つ
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)
	good := wsKey(t)

	bodies := map[string]any{
		"client_key がない":     `{"name":"あ"}`,
		"client_key が空":      `{"name":"あ","client_key":""}`,
		"client_key が短い":     `{"name":"あ","client_key":"short"}`,
		"client_key が 65 文字": `{"name":"あ","client_key":"` + strings.Repeat("a", 65) + `"}`,
		"client_key に記号":     `{"name":"あ","client_key":"` + strings.Repeat("a", 16) + `!"}`,
		"client_key が数字":     `{"name":"あ","client_key":12345678901234567}`,
		"名前も合言葉もない":          `{}`,
		"読めない JSON":          `{"name":`,
		"JSON ではない":          `hello`,
		"空の本文":               ``,
		"UTF-8 でない（名前）":      "{\"name\":\"\xff\xfe\",\"client_key\":\"" + good + "\"}",
		"相手のいないサロゲート":        `{"name":"\ud800","client_key":"` + good + `"}`,
		"後ろ半分だけのサロゲート":       `{"name":"\udc00あ","client_key":"` + good + `"}`,
	}
	for label, body := range bodies {
		t.Run(label, func(t *testing.T) {
			rec := call(t, h, http.MethodPost, "/api/workspaces", body, c, nil)
			wsWantError(t, rec, http.StatusBadRequest, "bad_request")
		})
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, uid); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
}

// 場面 ⑦：入っていない人・ない番号・数字でない番号 → 404 で、中身は全部同じ。
func TestWorkspaceAPIGetNotFoundAllSame(t *testing.T) {
	h := newAuthHandler(t, Options{})
	a := signup(t, h, newID(t))
	b := signup(t, h, newID(t))
	mine := wsMustCreate(t, h, a, "Aのもの")
	other := wsMustCreate(t, h, b, "Bのもの")

	paths := []string{
		"/api/workspaces/" + itoa(other.Workspace.ID), // 入っていない
		"/api/workspaces/" + itoa(other.Workspace.ID+100000000),
		"/api/workspaces/abc",
		"/api/workspaces/0",
		"/api/workspaces/-1",
		"/api/workspaces/+" + itoa(mine.Workspace.ID),
		"/api/workspaces/0" + itoa(mine.Workspace.ID),
		"/api/workspaces/" + itoa(mine.Workspace.ID) + ".0",
		"/api/workspaces/99999999999999999999",
		"/api/workspaces/1e3",
		"/api/workspaces/%20" + itoa(mine.Workspace.ID),
	}
	var first string
	for i, p := range paths {
		rec := call(t, h, http.MethodGet, p, nil, a, nil)
		e := wsWantError(t, rec, http.StatusNotFound, "not_found")
		if e.Message != "見つかりません" {
			t.Errorf("%s: message = %q", p, e.Message)
		}
		if i == 0 {
			first = rec.Body.String()
		} else if rec.Body.String() != first {
			t.Errorf("%s: 中身が違う: %s / %s", p, rec.Body.String(), first)
		}
	}
	// 自分のものは開ける。
	if rec := call(t, h, http.MethodGet, "/api/workspaces/"+itoa(mine.Workspace.ID), nil, a, nil); rec.Code != http.StatusOK {
		t.Errorf("自分のものが開けません: %d", rec.Code)
	}
}

// 人の分け：A が作ったものは B の一覧に出ない。B が A と同じ合言葉を送っても、B のものが新しくできる。
func TestWorkspaceAPIUsersAreSeparate(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	idA, idB := newID(t), newID(t)
	a, b := signup(t, h, idA), signup(t, h, idB)
	key := wsKey(t)

	ra := wsPost(t, h, a, "Aの", key)
	rb := wsPost(t, h, b, "Bの", key)
	if ra.Code != http.StatusCreated || rb.Code != http.StatusCreated {
		t.Fatalf("A = %d, B = %d、どちらも 201 のはず（%s）", ra.Code, rb.Code, rb.Body.String())
	}
	var ca, cb wsCreateBody
	_ = json.Unmarshal(ra.Body.Bytes(), &ca)
	_ = json.Unmarshal(rb.Body.Bytes(), &cb)
	if ca.Workspace.ID == cb.Workspace.ID || cb.Workspace.Name != "Bの" {
		t.Errorf("B のものが新しくできていません: %+v / %+v", ca, cb)
	}

	var listB wsListBody
	_ = json.Unmarshal(call(t, h, http.MethodGet, "/api/workspaces", nil, b, nil).Body.Bytes(), &listB)
	if len(listB.Workspaces) != 1 || listB.Workspaces[0].ID != cb.Workspace.ID {
		t.Errorf("B の一覧 = %+v", listB)
	}
	var listA wsListBody
	_ = json.Unmarshal(call(t, h, http.MethodGet, "/api/workspaces", nil, a, nil).Body.Bytes(), &listA)
	if len(listA.Workspaces) != 1 || listA.Workspaces[0].ID != ca.Workspace.ID {
		t.Errorf("A の一覧 = %+v", listA)
	}
	wsWantError(t, call(t, h, http.MethodGet, "/api/workspaces/"+itoa(ca.Workspace.ID), nil, b, nil), http.StatusNotFound, "not_found")
	_ = pool
}

// ErrClientKeyUsed：作ったあと、やめた状態にして同じ合言葉 → 409 client_key_used。
func TestWorkspaceAPIClientKeyUsed(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)
	key := wsKey(t)

	rec := wsPost(t, h, c, "前のもの", key)
	var created wsCreateBody
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if _, err := pool.Exec(context.Background(), `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, created.Workspace.ID, uid); err != nil {
		t.Fatal(err)
	}
	wsWantError(t, wsPost(t, h, c, "あとのもの", key), http.StatusConflict, "client_key_used")
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, uid); n != 1 {
		t.Errorf("workspaces = %d、1 のまま", n)
	}
	// やめたものは一覧に出ず、詳しい中身は 404（種類は left。かたまり 17 の Q-85）。
	var list wsListBody
	_ = json.Unmarshal(call(t, h, http.MethodGet, "/api/workspaces", nil, c, nil).Body.Bytes(), &list)
	if len(list.Workspaces) != 0 || !strings.Contains(call(t, h, http.MethodGet, "/api/workspaces", nil, c, nil).Body.String(), `"workspaces":[]`) {
		t.Errorf("やめたのに一覧に出ます: %+v", list)
	}
	wsWantError(t, call(t, h, http.MethodGet, "/api/workspaces/"+itoa(created.Workspace.ID), nil, c, nil), http.StatusNotFound, "left")
}

// ログインしていない → 401。POST は、入力が壊れていても 401（先にログインを確かめる）。
func TestWorkspaceAPIUnauthenticated(t *testing.T) {
	h := newAuthHandler(t, Options{})
	c := signup(t, h, newID(t))
	created := wsMustCreate(t, h, c, "あ")

	wsWantError(t, call(t, h, http.MethodGet, "/api/workspaces", nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, h, http.MethodGet, "/api/workspaces/"+itoa(created.Workspace.ID), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, h, http.MethodGet, "/api/workspaces/abc", nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, wsPost(t, h, nil, "あ", wsKey(t)), http.StatusUnauthorized, "unauthenticated")
	for label, body := range map[string]any{
		"読めない JSON": `{"name":`,
		"空の名前":      map[string]string{"name": "", "client_key": wsKey(t)},
		"合言葉がない":    `{"name":"あ"}`,
		"壊れた文字":     "{\"name\":\"\xff\",\"client_key\":\"" + wsKey(t) + "\"}",
	} {
		rec := call(t, h, http.MethodPost, "/api/workspaces", body, nil, nil)
		if rec.Code != http.StatusUnauthorized || decodeError(t, rec).Code != "unauthenticated" {
			t.Errorf("%s: %d %s、401 のはず", label, rec.Code, rec.Body.String())
		}
	}
	// 作っていない（札のない呼び出しで増えない）ことは、別の人の一覧で確かめる。
	other := signup(t, h, newID(t))
	var list wsListBody
	_ = json.Unmarshal(call(t, h, http.MethodGet, "/api/workspaces", nil, other, nil).Body.Bytes(), &list)
	if len(list.Workspaces) != 0 {
		t.Errorf("別の人の一覧に出ています: %+v", list)
	}
}

// よそのサイトからの POST → 403 cross_origin。何も作らない。
func TestWorkspaceAPICrossOrigin(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	uid := wsUserID(t, pool, id)

	for _, headers := range []map[string]string{
		{"Sec-Fetch-Site": "cross-site"},
		{"Sec-Fetch-Site": "same-site"},
		{"Origin": "https://warui.example"},
	} {
		rec := call(t, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "あ", "client_key": wsKey(t)}, c, headers)
		wsWantError(t, rec, http.StatusForbidden, "cross_origin")
	}
	if n := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, uid); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	// 同じサイトからなら作れる。
	rec := call(t, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "あ", "client_key": wsKey(t)}, c, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if rec.Code != http.StatusCreated {
		t.Errorf("same-origin = %d（%s）", rec.Code, rec.Body.String())
	}
}

// 作る返事（201・200）と、一覧・詳しい中身の返事に Cache-Control: no-store がある。
func TestWorkspaceAPINoStoreOnCreate(t *testing.T) {
	h := newAuthHandler(t, Options{})
	c := signup(t, h, newID(t))
	key := wsKey(t)
	for i := 0; i < 2; i++ {
		rec := wsPost(t, h, c, "あ", key)
		wsNoStore(t, rec, "作る返事")
	}
	wsNoStore(t, wsPost(t, h, c, "", key), "作る返事（名前が空でも、前のものを返すか 422）")
	wsNoStore(t, wsPost(t, h, c, "あ", "short"), "400 の返事")
}
