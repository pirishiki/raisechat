package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// チャンネルの受け口（作る・削除・参加・抜ける・人の一覧・招待）のテスト。
// 根拠は、機能定義書の 2.1・F-11・F-22・F-23・A-06・F-33 と、要件定義書の Q-56〜Q-65、依頼書の「HTTP の約束」だけ。
// 場面の番号（S01 など）は、テストの依頼で決めた番号。
//
// wsKey・wsCount・wsUserID・wsWantError・itoa・newID・signup・call・msgPath・newRTEnv・connect・next・expectNone は、
// 同じパッケージの既存のテストのものをそのまま使う。

// 返事の形（約束どおり）。
type chnConv struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	Name        string `json:"name"`
	IsPrivate   bool   `json:"is_private"`
	IsGeneral   bool   `json:"is_general"`
	Description string `json:"description"`
	Joined      bool   `json:"joined"`
	MemberCount int    `json:"member_count"`
}

type chnCreateBody struct {
	Conversation chnConv `json:"conversation"`
}

type chnDetail struct {
	Conversations []chnConv `json:"conversations"`
	// オーナーにだけ入る（ほかの人の返事には、キーそのものがない）。
	ChannelCount *int `json:"channel_count"`
	ChannelLimit *int `json:"channel_limit"`
}

type chnPerson struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
}

type chnMembersBody struct {
	Members    []chnPerson `json:"members"`
	Candidates []chnPerson `json:"candidates"`
}

type chnEnv struct{ rtEnv }

func newChnEnv(t *testing.T) chnEnv {
	t.Helper()
	return chnEnv{newRTEnv(t, Options{})}
}

// addMember は、新しい人を登録して、ワークスペースと全員のチャンネルに入れる（招待リンクの参加と同じ形）。
func (e chnEnv) addMember(t *testing.T) (*http.Cookie, int64) {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	uid := wsUserID(t, e.pool, id)
	wsExec(t, e, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uid)
	wsExec(t, e, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.cid, uid)
	return c, uid
}

// addWithStatus は、ワークスペースの行の status が指定のもの（left・kicked）の人を作る。
func (e chnEnv) addWithStatus(t *testing.T, status string) (*http.Cookie, int64) {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	uid := wsUserID(t, e.pool, id)
	wsExec(t, e, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, $3)`, e.wid, uid, status)
	return c, uid
}

// outsider は、どのワークスペースにも入っていない人。
func (e chnEnv) outsider(t *testing.T) (*http.Cookie, int64) {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	return c, wsUserID(t, e.pool, id)
}

func wsExec(t *testing.T, e chnEnv, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func (e chnEnv) base() string { return "/api/workspaces/" + itoa(e.wid) }

func (e chnEnv) convPath(id int64, action string) string {
	return e.base() + "/conversations/" + itoa(id) + "/" + action
}

func (e chnEnv) create(t *testing.T, c *http.Cookie, name, desc string, private bool, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/channels",
		map[string]any{"name": name, "description": desc, "is_private": private, "client_key": key}, c, nil)
}

// mustCreate は、オーナーとして作り（201）、返った会話を返す。
func (e chnEnv) mustCreate(t *testing.T, name string, private bool) chnConv {
	t.Helper()
	rec := e.create(t, e.c, name, "", private, wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("作るのステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var b chnCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Conversation
}

func (e chnEnv) act(t *testing.T, c *http.Cookie, conv int64, action string, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.convPath(conv, action), body, c, nil)
}

func (e chnEnv) wantNoContent(t *testing.T, rec *httptest.ResponseRecorder, label string) {
	t.Helper()
	if rec.Code != http.StatusNoContent {
		t.Errorf("%s のステータス = %d、ほしいのは 204（中身: %s）", label, rec.Code, rec.Body.String())
	}
}

func (e chnEnv) detail(t *testing.T, c *http.Cookie) chnDetail {
	t.Helper()
	rec := call(t, e.h, http.MethodGet, e.base(), nil, c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("詳しい中身のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var d chnDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	return d
}

func (d chnDetail) find(id int64) (chnConv, bool) {
	for _, c := range d.Conversations {
		if c.ID == id {
			return c, true
		}
	}
	return chnConv{}, false
}

func (e chnEnv) wantVisible(t *testing.T, label string, c *http.Cookie, id int64, joined bool, members int) {
	t.Helper()
	got, ok := e.detail(t, c).find(id)
	if !ok {
		t.Errorf("%s: 一覧に出ていません", label)
		return
	}
	if got.Joined != joined || got.MemberCount != members {
		t.Errorf("%s: joined = %v・member_count = %d、ほしいのは %v・%d", label, got.Joined, got.MemberCount, joined, members)
	}
}

func (e chnEnv) wantHidden(t *testing.T, label string, c *http.Cookie, id int64) {
	t.Helper()
	if _, ok := e.detail(t, c).find(id); ok {
		t.Errorf("%s: 一覧に出てはいけないのに出ています", label)
	}
}

func (e chnEnv) send(t *testing.T, c *http.Cookie, conv int64, body string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""), map[string]string{"body": body, "client_key": wsKey(t)}, c, nil)
}

func (e chnEnv) read(t *testing.T, c *http.Cookie, conv int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, msgPath(e.wid, conv, ""), nil, c, nil)
}

func (e chnEnv) rows(t *testing.T, conv, user int64) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, conv, user)
}

func (e chnEnv) fill(t *testing.T, n int) {
	t.Helper()
	wsExec(t, e, `INSERT INTO conversations (workspace_id, kind, name, is_private)
		SELECT $1, 'channel', 'fill' || g, (g % 2 = 0) FROM generate_series(1, $2) AS g`, e.wid, n)
}

func chnAlready(t *testing.T, rec *httptest.ResponseRecorder, label string, want bool) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Errorf("%s のステータス = %d（中身: %s）", label, rec.Code, rec.Body.String())
		return
	}
	var b struct {
		AlreadyMember *bool `json:"already_member"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.AlreadyMember == nil {
		t.Errorf("%s の返事 = %s（already_member がありません）", label, rec.Body.String())
		return
	}
	if *b.AlreadyMember != want {
		t.Errorf("%s の already_member = %v、ほしいのは %v", label, *b.AlreadyMember, want)
	}
}

// S01〜S03・S10：作る → 201。返事の形。自分が入っている。説明つき・説明なし。一覧に出る（全員のチャンネルが先頭、あとは名前の順）。
// オーナーにだけ channel_count・channel_limit が付く。
func TestChannelAPICreate(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)

	rec := e.create(t, e.c, "dev", "開発の話", false, wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("作るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "作る返事")
	for _, k := range []string{`"conversation":`, `"is_private":false`, `"is_general":false`, `"kind":"channel"`, `"description":"開発の話"`, `"joined":true`, `"member_count":1`, `"name":"dev"`} {
		if !strings.Contains(rec.Body.String(), k) {
			t.Errorf("返事に %s がありません: %s", k, rec.Body.String())
		}
	}
	var b chnCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Conversation.ID == 0 {
		t.Fatalf("返事 = %s, %v", rec.Body.String(), err)
	}
	pub := b.Conversation
	priv := e.mustCreate(t, "alpha-secret", true)
	if !priv.IsPrivate || !priv.Joined || priv.Description != "" {
		t.Errorf("プライベートの返事 = %+v", priv)
	}
	if e.rows(t, pub.ID, wsUserID(t, e.pool, e.loginID)) != 1 {
		t.Errorf("オーナーが入っていない")
	}

	// オーナーの一覧：全員のチャンネルが先頭、あとは名前の順（alpha-secret・dev）。
	d := e.detail(t, e.c)
	var names []string
	for _, c := range d.Conversations {
		names = append(names, c.Name)
	}
	if strings.Join(names, ",") != "general,alpha-secret,dev" {
		t.Errorf("オーナーの一覧の並び = %v", names)
	}
	if d.ChannelCount == nil || *d.ChannelCount != 3 || d.ChannelLimit == nil || *d.ChannelLimit != 100 {
		t.Errorf("channel_count・channel_limit = %v・%v、ほしいのは 3・100", d.ChannelCount, d.ChannelLimit)
	}
	e.wantVisible(t, "オーナーの dev", e.c, pub.ID, true, 1)
	e.wantVisible(t, "オーナーの alpha-secret", e.c, priv.ID, true, 1)

	// ほかのメンバー：パブリックは入っていない形で出る。プライベートは出ない。キーそのものがない。
	e.wantVisible(t, "メンバーの dev", memberC, pub.ID, false, 1)
	e.wantHidden(t, "メンバーの alpha-secret", memberC, priv.ID)
	rec = call(t, e.h, http.MethodGet, e.base(), nil, memberC, nil)
	for _, k := range []string{`"channel_count"`, `"channel_limit"`} {
		if strings.Contains(rec.Body.String(), k) {
			t.Errorf("オーナーでない人の返事に %s が入っている: %s", k, rec.Body.String())
		}
	}
	got, _ := e.detail(t, memberC).find(pub.ID)
	if got.Description != "開発の話" || got.Kind != "channel" || got.IsPrivate {
		t.Errorf("メンバーから見た dev = %+v", got)
	}
}

// S11・S12・S17：作れないとき。404・422・409・400。1 つも作られない。
func TestChannelAPICreateErrors(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)
	outC, _ := e.outsider(t)
	e.mustCreate(t, "taken", false)
	before := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, e.wid)

	// オーナーでない人・メンバーでない人 → 404。
	for name, c := range map[string]*http.Cookie{"メンバー": memberC, "メンバーでない人": outC} {
		wsWantError(t, e.create(t, c, "mine", "", false, wsKey(t)), http.StatusNotFound, "not_found")
		_ = name
	}
	// ない番号のワークスペース。
	rec := call(t, e.h, http.MethodPost, "/api/workspaces/0/channels", map[string]any{"name": "x", "client_key": wsKey(t)}, e.c, nil)
	wsWantError(t, rec, http.StatusNotFound, "not_found")

	// 入力の誤り → 422 validation（fields に name・description）。
	cases := []struct{ label, name, desc, field, want string }{
		{"名前が空", "", "", "name", ""},
		{"空白だけ", "   ", "", "name", ""},
		{"51 文字", strings.Repeat("あ", 51), "", "name", ""},
		{"見えない文字だけ", string(rune(0x200B)), "", "name", ""},
		{"重なり", "taken", "", "name", "同じ名前のチャンネルがあります"},
		{"重なり（大文字小文字）", "TAKEN", "", "name", "同じ名前のチャンネルがあります"},
		{"全員のチャンネルと重なり", "General", "", "name", "同じ名前のチャンネルがあります"},
		{"説明が 201 文字", "ok", strings.Repeat("あ", 201), "description", "説明は 200 文字までにしてください"},
	}
	for _, c := range cases {
		rec := e.create(t, e.c, c.name, c.desc, false, wsKey(t))
		er := wsWantError(t, rec, http.StatusUnprocessableEntity, "validation")
		got, ok := er.Fields[c.field]
		if !ok || got == "" || (c.want != "" && got != c.want) {
			t.Errorf("%s: fields = %v、%s の文は %q のはず", c.label, er.Fields, c.field, c.want)
		}
	}
	// プライベートとの重なりも。
	e.mustCreate(t, "hush", true)
	er := wsWantError(t, e.create(t, e.c, "hush", "", false, wsKey(t)), http.StatusUnprocessableEntity, "validation")
	if er.Fields["name"] != "同じ名前のチャンネルがあります" {
		t.Errorf("プライベートとの重なり: fields = %v", er.Fields)
	}
	// 名前 50 文字・説明 200 文字は通る。
	if rec := e.create(t, e.c, strings.Repeat("あ", 50), strings.Repeat("い", 200), true, wsKey(t)); rec.Code != http.StatusCreated {
		t.Errorf("名前 50・説明 200 のステータス = %d（%s）", rec.Code, rec.Body.String())
	}

	// 合言葉の形・壊れた JSON → 400。
	for _, k := range []string{"", "short", "has space has space"} {
		wsWantError(t, e.create(t, e.c, "keycase", "", false, k), http.StatusBadRequest, "bad_request")
	}
	rec = call(t, e.h, http.MethodPost, e.base()+"/channels", "{broken", e.c, nil)
	wsWantError(t, rec, http.StatusBadRequest, "bad_request")

	// 断られたものは、1 つも作られていない（作ったのは 50 文字のもの 1 つ・hush 1 つ）。
	if after := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1`, e.wid); after != before+2 {
		t.Errorf("会話の行 = %d、ほしいのは %d", after, before+2)
	}
}

// S17：100 個あるとき 101 個目 → 409 channel_limit。1 つ削除するとまた作れる。
func TestChannelAPILimit(t *testing.T) {
	e := newChnEnv(t)
	e.fill(t, 99) // 全員のチャンネルと合わせて 100 個（半分はオーナーが入っていないプライベート）
	for _, private := range []bool{false, true} {
		wsWantError(t, e.create(t, e.c, "over", "", private, wsKey(t)), http.StatusConflict, "channel_limit")
	}
	d := e.detail(t, e.c)
	if d.ChannelCount == nil || *d.ChannelCount != 100 {
		t.Errorf("channel_count = %v、100 のはず", d.ChannelCount)
	}
	var victim int64
	for _, c := range d.Conversations {
		if !c.IsGeneral {
			victim = c.ID
			break
		}
	}
	e.wantNoContent(t, e.act(t, e.c, victim, "delete", nil), "削除")
	if rec := e.create(t, e.c, "again", "", false, wsKey(t)); rec.Code != http.StatusCreated {
		t.Errorf("1 つ削除したあとの作るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	wsWantError(t, e.create(t, e.c, "again2", "", false, wsKey(t)), http.StatusConflict, "channel_limit")
}

// S18：同じ合言葉で 2 回 → 1 回目 201、2 回目 200 で前のもの（名前・説明・種類は前のまま）。
// 前のものが削除済み・自分が抜けた・別のワークスペース宛て → 409 client_key_used。
func TestChannelAPIReplay(t *testing.T) {
	e := newChnEnv(t)
	key := wsKey(t)
	rec1 := e.create(t, e.c, "first", "前の説明", true, key)
	if rec1.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", rec1.Code, rec1.Body.String())
	}
	rec2 := e.create(t, e.c, "second", "別の説明", false, key)
	if rec2.Code != http.StatusOK {
		t.Fatalf("2 回目 = %d（%s）", rec2.Code, rec2.Body.String())
	}
	var b1, b2 chnCreateBody
	if err := json.Unmarshal(rec1.Body.Bytes(), &b1); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &b2); err != nil {
		t.Fatal(err)
	}
	if b1.Conversation != b2.Conversation || b2.Conversation.Name != "first" || !b2.Conversation.IsPrivate {
		t.Errorf("2 回目の返事 = %+v、1 回目 = %+v", b2.Conversation, b1.Conversation)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND NOT is_general`, e.wid); n != 1 {
		t.Errorf("チャンネルの行 = %d、ほしいのは 1", n)
	}

	// 削除済み。
	e.wantNoContent(t, e.act(t, e.c, b1.Conversation.ID, "delete", nil), "削除")
	wsWantError(t, e.create(t, e.c, "first", "", true, key), http.StatusConflict, "client_key_used")

	// 自分が抜けた。
	key2 := wsKey(t)
	rec := e.create(t, e.c, "leaves", "", false, key2)
	var b3 chnCreateBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b3); err != nil {
		t.Fatal(err)
	}
	e.wantNoContent(t, e.act(t, e.c, b3.Conversation.ID, "leave", nil), "抜ける")
	wsWantError(t, e.create(t, e.c, "leaves", "", false, key2), http.StatusConflict, "client_key_used")

	// 別のワークスペース宛て。
	other := wsMustCreate(t, e.h, e.c, "二つ目")
	key3 := wsKey(t)
	if rec := e.create(t, e.c, "here", "", false, key3); rec.Code != http.StatusCreated {
		t.Fatalf("= %d", rec.Code)
	}
	rec = call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(other.Workspace.ID)+"/channels",
		map[string]any{"name": "here", "description": "", "is_private": false, "client_key": key3}, e.c, nil)
	wsWantError(t, rec, http.StatusConflict, "client_key_used")
}

// S08・S09・S13・S27：削除。204。2 回目も 204。全員のチャンネルは 409 channel_general。オーナーでなければ 404。
// 削除のあと、読む・送る・参加・招待・人の一覧・抜けるは 410 channel_deleted。返事に名前が入っていない。
func TestChannelAPIDelete(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	outC, _ := e.outsider(t)
	leftC, _ := e.addWithStatus(t, "left")

	secretName := "ひみつ" + strings.ToLower(wsKey(t))[:10]
	priv := e.mustCreate(t, secretName, true)
	pub := e.mustCreate(t, "open", false)
	if rec := e.send(t, e.c, priv.ID, "消える"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d", rec.Code)
	}

	// オーナーでない人 → 404。全員のチャンネル → 409。
	wsWantError(t, e.act(t, memberC, pub.ID, "delete", nil), http.StatusNotFound, "not_found")
	wsWantError(t, e.act(t, outC, pub.ID, "delete", nil), http.StatusNotFound, "not_found")
	wsWantError(t, e.act(t, e.c, e.cid, "delete", nil), http.StatusConflict, "channel_general")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id IN ($1, $2) AND deleted_at IS NOT NULL`, pub.ID, e.cid); n != 0 {
		t.Errorf("断ったのに削除された")
	}

	// 入っていないプライベートも、オーナーなら削除できる（オーナーが抜けてから）。
	e.wantNoContent(t, e.act(t, e.c, priv.ID, "leave", nil), "抜ける")
	e.wantVisible(t, "入っていないオーナー", e.c, priv.ID, false, 0)
	wsWantError(t, e.read(t, e.c, priv.ID), http.StatusNotFound, "not_found")
	for i := 0; i < 2; i++ { // 2 回目も 204
		e.wantNoContent(t, e.act(t, e.c, priv.ID, "delete", nil), "プライベートの削除 "+strconv.Itoa(i+1)+" 回目")
	}
	e.wantNoContent(t, e.act(t, e.c, pub.ID, "delete", nil), "パブリックの削除")

	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, priv.ID); n != 0 {
		t.Errorf("メッセージが %d 行残っている", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NOT NULL`, priv.ID); n != 1 {
		t.Errorf("会話の行が deleted_at つきで残っていない")
	}
	e.wantHidden(t, "削除後のオーナー", e.c, priv.ID)
	e.wantHidden(t, "削除後のメンバー", memberC, pub.ID)

	// 古い画面（ワークスペースのメンバー）→ 410 channel_deleted。返事に名前が入らない。
	gone := func(label string, rec *httptest.ResponseRecorder) {
		t.Helper()
		er := wsWantError(t, rec, http.StatusGone, "channel_deleted")
		if er.Message != "このチャンネルは削除されました" {
			t.Errorf("%s の message = %q", label, er.Message)
		}
		if strings.Contains(rec.Body.String(), secretName) {
			t.Errorf("%s の返事にチャンネルの名前が入っている: %s", label, rec.Body.String())
		}
	}
	for name, c := range map[string]*http.Cookie{"オーナー": e.c, "メンバー": memberC} {
		for _, conv := range []int64{priv.ID, pub.ID} {
			gone(name+"の読む", e.read(t, c, conv))
			gone(name+"の送る", e.send(t, c, conv, "もう送れない"))
			gone(name+"の参加", e.act(t, c, conv, "join", nil))
			gone(name+"の抜ける", e.act(t, c, conv, "leave", nil))
			gone(name+"の人の一覧", call(t, e.h, http.MethodGet, e.convPath(conv, "members"), nil, c, nil))
			gone(name+"の招待", e.act(t, c, conv, "members", map[string]any{"user_id": memberID}))
		}
	}
	// ワークスペースのメンバーでない人には、見つかりません。
	for name, c := range map[string]*http.Cookie{"メンバーでない人": outC, "やめた人": leftC} {
		wsWantError(t, e.read(t, c, priv.ID), http.StatusNotFound, "not_found")
		wsWantError(t, e.send(t, c, priv.ID, "x"), http.StatusNotFound, "not_found")
		wsWantError(t, e.act(t, c, priv.ID, "join", nil), http.StatusNotFound, "not_found")
		wsWantError(t, call(t, e.h, http.MethodGet, e.convPath(priv.ID, "members"), nil, c, nil), http.StatusNotFound, "not_found")
		_ = name
	}
	// 同じ名前でまた作れる。
	again := e.create(t, e.c, secretName, "", true, wsKey(t))
	if again.Code != http.StatusCreated {
		t.Errorf("同じ名前で作り直した = %d（%s）", again.Code, again.Body.String())
	}
}

// S05・S19：参加 → 200 {already_member:false}、2 回目 true。書ける・一覧で joined=true。プライベートは 404。
func TestChannelAPIJoin(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	outC, _ := e.outsider(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)

	e.wantVisible(t, "参加前", memberC, pub.ID, false, 1)
	wsWantError(t, e.send(t, memberC, pub.ID, "まだ入っていない"), http.StatusForbidden, "not_joined")

	chnAlready(t, e.act(t, memberC, pub.ID, "join", nil), "1 回目の参加", false)
	chnAlready(t, e.act(t, memberC, pub.ID, "join", nil), "2 回目の参加", true)
	if e.rows(t, pub.ID, memberID) != 1 {
		t.Errorf("行 = %d、1 のはず", e.rows(t, pub.ID, memberID))
	}
	e.wantVisible(t, "参加後", memberC, pub.ID, true, 2)
	if rec := e.send(t, memberC, pub.ID, "入りました"); rec.Code != http.StatusCreated {
		t.Errorf("参加後の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	// 全員のチャンネルは「もう入っている」。
	chnAlready(t, e.act(t, memberC, e.cid, "join", nil), "全員のチャンネルへの参加", true)

	// プライベート・ない番号・別のワークスペースの会話・メンバーでない人 → 404。
	wsWantError(t, e.act(t, memberC, priv.ID, "join", nil), http.StatusNotFound, "not_found")
	wsWantError(t, e.act(t, memberC, 999999999, "join", nil), http.StatusNotFound, "not_found")
	other := wsMustCreate(t, e.h, outC, "よそ")
	wsWantError(t, e.act(t, memberC, other.GeneralConversationID, "join", nil), http.StatusNotFound, "not_found")
	wsWantError(t, e.act(t, outC, pub.ID, "join", nil), http.StatusNotFound, "not_found")
	if e.rows(t, priv.ID, memberID) != 0 {
		t.Errorf("プライベートに入ってしまった")
	}
}

// S07・S13・S20：抜ける → 204。2 回目・入っていないもの・ない番号も 204。全員のチャンネルは 409。
// パブリックは読めるまま書けない（403）。プライベートは一覧から消え、読めない。メンバーでない人は 404。
func TestChannelAPILeave(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	outC, _ := e.outsider(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	chnAlready(t, e.act(t, memberC, pub.ID, "join", nil), "参加", false)
	if rec := e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": memberID}); rec.Code != http.StatusOK {
		t.Fatalf("招待 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := e.send(t, memberC, pub.ID, "残る"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d", rec.Code)
	}

	for i := 0; i < 2; i++ {
		e.wantNoContent(t, e.act(t, memberC, pub.ID, "leave", nil), "パブリックの抜ける "+strconv.Itoa(i+1)+" 回目")
		e.wantNoContent(t, e.act(t, memberC, priv.ID, "leave", nil), "プライベートの抜ける "+strconv.Itoa(i+1)+" 回目")
	}
	// パブリック：読める・書けない。過去のメッセージは残る。
	rec := e.read(t, memberC, pub.ID)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "残る") {
		t.Errorf("抜けたパブリックを読む = %d（%s）", rec.Code, rec.Body.String())
	}
	wsWantError(t, e.send(t, memberC, pub.ID, "もう書けない"), http.StatusForbidden, "not_joined")
	e.wantVisible(t, "抜けたパブリック", memberC, pub.ID, false, 1)
	// プライベート：消える・読めない・書けない。
	e.wantHidden(t, "抜けたプライベート", memberC, priv.ID)
	wsWantError(t, e.read(t, memberC, priv.ID), http.StatusNotFound, "not_found")
	wsWantError(t, e.send(t, memberC, priv.ID, "x"), http.StatusNotFound, "not_found")

	// 入っていないプライベート・ない番号・ほかのワークスペースの会話も 204（あることを教えない）。
	other := wsMustCreate(t, e.h, outC, "よそ")
	for name, conv := range map[string]int64{"入っていないプライベート": priv.ID, "ない番号": 999999999, "別のワークスペース": other.GeneralConversationID} {
		e.wantNoContent(t, e.act(t, memberC, conv, "leave", nil), name)
	}
	// 全員のチャンネル → 409。行は残る。
	wsWantError(t, e.act(t, memberC, e.cid, "leave", nil), http.StatusConflict, "channel_general")
	if e.rows(t, e.cid, memberID) != 1 {
		t.Errorf("全員のチャンネルの行が消えた")
	}
	// ワークスペースのメンバーでない人 → 404。
	wsWantError(t, e.act(t, outC, pub.ID, "leave", nil), http.StatusNotFound, "not_found")
}

// S06・S16・S19：招待。人の一覧（members・candidates）。招待は 1 人ずつ。2 回目は already_member:true。相手はすぐ書ける。
func TestChannelAPIMembersAndInvite(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	thirdC, thirdID := e.addMember(t)
	_, leftID := e.addWithStatus(t, "left")
	_, kickedID := e.addWithStatus(t, "kicked")
	_, outID := e.outsider(t)
	priv := e.mustCreate(t, "closed", true)
	pub := e.mustCreate(t, "open", false)
	membersPath := e.convPath(priv.ID, "members")

	// 入っていない人は、人の一覧も見られない・招待もできない（オーナーでも、入っていなければ）。
	wsWantError(t, call(t, e.h, http.MethodGet, membersPath, nil, memberC, nil), http.StatusNotFound, "not_found")
	wsWantError(t, e.act(t, memberC, priv.ID, "members", map[string]any{"user_id": thirdID}), http.StatusNotFound, "not_found")

	rec := call(t, e.h, http.MethodGet, membersPath, nil, e.c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("人の一覧 = %d（%s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "人の一覧")
	for _, k := range []string{`"members":`, `"candidates":`, `"login_id":`, `"display_name":`} {
		if !strings.Contains(rec.Body.String(), k) {
			t.Errorf("人の一覧に %s がありません: %s", k, rec.Body.String())
		}
	}
	var list chnMembersBody
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	ownerID := wsUserID(t, e.pool, e.loginID)
	if len(list.Members) != 1 || list.Members[0].ID != ownerID {
		t.Errorf("members = %+v、オーナーだけのはず", list.Members)
	}
	cand := map[int64]bool{}
	for _, p := range list.Candidates {
		cand[p.ID] = true
	}
	if !cand[memberID] || !cand[thirdID] || cand[ownerID] || cand[leftID] || cand[kickedID] || cand[outID] || len(cand) != 2 {
		t.Errorf("candidates = %+v、入っていないワークスペースのメンバー 2 人だけのはず", list.Candidates)
	}

	// 招待：1 回目 false、2 回目 true。
	chnAlready(t, e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": memberID}), "1 回目の招待", false)
	chnAlready(t, e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": memberID}), "2 回目の招待", true)
	if e.rows(t, priv.ID, memberID) != 1 {
		t.Errorf("行 = %d", e.rows(t, priv.ID, memberID))
	}
	// 招待された人は、すぐ一覧に出て、書ける。人の一覧も見られ、さらに招待できる。
	e.wantVisible(t, "招待された人", memberC, priv.ID, true, 2)
	if rec := e.send(t, memberC, priv.ID, "招待されました"); rec.Code != http.StatusCreated {
		t.Errorf("招待された人の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	chnAlready(t, e.act(t, memberC, priv.ID, "members", map[string]any{"user_id": thirdID}), "招待された人からの招待", false)
	if rec := e.send(t, thirdC, priv.ID, "三人目"); rec.Code != http.StatusCreated {
		t.Errorf("3 人目の送信 = %d", rec.Code)
	}

	// 相手がワークスペースのメンバーでない → 409 target_not_member。入らない。
	for name, id := range map[string]int64{"いない人": outID, "やめた人": leftID, "キックされた人": kickedID} {
		wsWantError(t, e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": id}), http.StatusConflict, "target_not_member")
		if e.rows(t, priv.ID, id) != 0 {
			t.Errorf("%s が入ってしまった", name)
		}
	}
	// user_id が 0 以下・ない・壊れた JSON → 400。
	for _, body := range []any{map[string]any{"user_id": 0}, map[string]any{"user_id": -3}, map[string]any{}, "{broken"} {
		wsWantError(t, e.act(t, e.c, priv.ID, "members", body), http.StatusBadRequest, "bad_request")
	}
	// パブリックには招待の仕組みがない → 404。
	wsWantError(t, e.act(t, e.c, pub.ID, "members", map[string]any{"user_id": memberID}), http.StatusNotFound, "not_found")
	if e.rows(t, pub.ID, memberID) != 0 {
		t.Errorf("パブリックに招待で入ってしまった")
	}
}

// S04・S14・S15：メッセージ。入っていないパブリックは読める（200）が送れない（403 not_joined）。
// 入っていないプライベートは、読むのも送るのも 404（オーナーでも）。ほかのワークスペースの人は 404。
func TestChannelAPIMessageRules(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)
	outC, _ := e.outsider(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	if rec := e.send(t, e.c, pub.ID, "公開の発言"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d", rec.Code)
	}
	if rec := e.send(t, e.c, priv.ID, "非公開の発言"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d", rec.Code)
	}

	rec := e.read(t, memberC, pub.ID)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "公開の発言") {
		t.Errorf("入っていないパブリックを読む = %d（%s）", rec.Code, rec.Body.String())
	}
	before := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, pub.ID)
	wsWantError(t, e.send(t, memberC, pub.ID, "入っていない"), http.StatusForbidden, "not_joined")
	if wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, pub.ID) != before {
		t.Errorf("断ったのに行が増えた")
	}

	wsWantError(t, e.read(t, memberC, priv.ID), http.StatusNotFound, "not_found")
	wsWantError(t, e.send(t, memberC, priv.ID, "入れない"), http.StatusNotFound, "not_found")
	// オーナーが抜けると、オーナーも読めない。
	e.wantNoContent(t, e.act(t, e.c, priv.ID, "leave", nil), "オーナーが抜ける")
	wsWantError(t, e.read(t, e.c, priv.ID), http.StatusNotFound, "not_found")
	wsWantError(t, e.send(t, e.c, priv.ID, "入れない"), http.StatusNotFound, "not_found")
	// ワークスペースのメンバーでない人は、パブリックも 404。
	wsWantError(t, e.read(t, outC, pub.ID), http.StatusNotFound, "not_found")
	wsWantError(t, e.send(t, outC, pub.ID, "x"), http.StatusNotFound, "not_found")
}

// 通信の決まり：ログインしていない → 401。ほかの画面のつもりの人（X-Expected-User）が違う → 断る。
// cache は no-store。
func TestChannelAPIUnauthenticated(t *testing.T) {
	e := newChnEnv(t)
	pub := e.mustCreate(t, "open", false)
	rec := e.create(t, nil, "x", "", false, wsKey(t))
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("ログインなしの作る = %d、401 のはず", rec.Code)
	}
	for _, action := range []string{"delete", "join", "leave"} {
		if rec := e.act(t, nil, pub.ID, action, nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("ログインなしの %s = %d、401 のはず", action, rec.Code)
		}
	}
	if rec := call(t, e.h, http.MethodGet, e.convPath(pub.ID, "members"), nil, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("ログインなしの人の一覧 = %d、401 のはず", rec.Code)
	}
	// 人が変わっている古い画面は、何もせずに断る（C-11）。
	other := meID(t, e.h, e.c) + 1000000
	for _, rec := range []*httptest.ResponseRecorder{
		call(t, e.h, http.MethodPost, e.base()+"/channels", map[string]any{"name": "z", "description": "", "is_private": false, "client_key": wsKey(t)}, e.c, expectHeader(other)),
		call(t, e.h, http.MethodPost, e.convPath(pub.ID, "delete"), nil, e.c, expectHeader(other)),
	} {
		if rec.Code == http.StatusCreated || rec.Code == http.StatusNoContent || rec.Code == http.StatusOK {
			t.Errorf("人が違う古い画面の呼び出しが通った: %d", rec.Code)
		}
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND (name = 'z' OR (id = $2 AND deleted_at IS NOT NULL))`, e.wid, pub.ID); n != 0 {
		t.Errorf("人が違う古い画面の呼び出しで、作る・削除が行われた")
	}
	rec = e.act(t, e.c, pub.ID, "join", nil)
	wsNoStore(t, rec, "参加の返事")
}

// ---- すぐ届く仕組み（channels の知らせ） ----

// wantChannels は、channels の知らせが届き、ワークスペースの番号が付き、会話の番号・通し番号が付かないことを確かめる。
func (e chnEnv) wantChannels(t *testing.T, label string, c *rtClient) {
	t.Helper()
	ev := c.next(t, realtime.TypeChannels)
	if ev.WorkspaceID != e.wid || ev.ConversationID != 0 || ev.Seq != 0 {
		t.Errorf("%s: 知らせ = %+v、ワークスペースの番号だけが付くはず", label, ev)
	}
}

// 作る（パブリック）→ メンバー全員に channels。別のワークスペースの人には届かない。
func TestChannelWSCreatePublic(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)
	outC, _ := e.outsider(t)
	wsMustCreate(t, e.h, outC, "よそ")
	a := e.connect(t, e.c, "")
	b := e.connect(t, memberC, "")
	o := e.connect(t, outC, "")

	e.mustCreate(t, "open", false)
	e.wantChannels(t, "オーナー", a)
	e.wantChannels(t, "メンバー", b)
	o.expectNone(t, "別のワークスペースの人")
}

// 作る（プライベート）→ 作った人に届き、ほかのメンバーには届かない。
// 招待 → 招待された人に届く。関係ないメンバーには届かない。
func TestChannelWSPrivateCreateAndInvite(t *testing.T) {
	e := newChnEnv(t)
	invitedC, invitedID := e.addMember(t)
	strangerC, _ := e.addMember(t)
	a := e.connect(t, e.c, "")
	inv := e.connect(t, invitedC, "")
	str := e.connect(t, strangerC, "")

	priv := e.mustCreate(t, "closed", true)
	e.wantChannels(t, "作った人", a)
	inv.expectNone(t, "プライベートを作ったとき、メンバー")
	str.expectNone(t, "プライベートを作ったとき、関係ないメンバー")

	if rec := e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": invitedID}); rec.Code != http.StatusOK {
		t.Fatalf("招待 = %d（%s）", rec.Code, rec.Body.String())
	}
	e.wantChannels(t, "招待された人", inv)
	e.wantChannels(t, "招待した人（入っている）", a)
	str.expectNone(t, "招待のとき、関係ないメンバー")
}

// 削除 → 見えていた人（パブリック：メンバー全員、プライベート：入っている人とオーナー）に届く。見えない人には届かない。
func TestChannelWSDelete(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	strangerC, _ := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	if rec := e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": memberID}); rec.Code != http.StatusOK {
		t.Fatalf("招待 = %d", rec.Code)
	}
	a := e.connect(t, e.c, "")
	m := e.connect(t, memberC, "")
	s := e.connect(t, strangerC, "")

	e.wantNoContent(t, e.act(t, e.c, pub.ID, "delete", nil), "パブリックの削除")
	e.wantChannels(t, "パブリック削除・オーナー", a)
	e.wantChannels(t, "パブリック削除・メンバー", m)
	e.wantChannels(t, "パブリック削除・関係ないメンバー（見えていた）", s)

	e.wantNoContent(t, e.act(t, e.c, priv.ID, "delete", nil), "プライベートの削除")
	e.wantChannels(t, "プライベート削除・オーナー", a)
	e.wantChannels(t, "プライベート削除・入っていた人", m)
	s.expectNone(t, "プライベート削除・見えていなかった人")
}

// 参加・抜ける → 本人に届く（パブリック）。プライベートを抜けたら、本人と入っている人に届く。
func TestChannelWSJoinAndLeave(t *testing.T) {
	e := newChnEnv(t)
	memberC, memberID := e.addMember(t)
	strangerC, _ := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	if rec := e.act(t, e.c, priv.ID, "members", map[string]any{"user_id": memberID}); rec.Code != http.StatusOK {
		t.Fatalf("招待 = %d", rec.Code)
	}
	m := e.connect(t, memberC, "")
	a := e.connect(t, e.c, "")
	s := e.connect(t, strangerC, "")

	chnAlready(t, e.act(t, memberC, pub.ID, "join", nil), "参加", false)
	e.wantChannels(t, "参加した本人", m)
	e.wantChannels(t, "参加を見ていたオーナー（人数が変わる）", a)

	e.wantNoContent(t, e.act(t, memberC, pub.ID, "leave", nil), "パブリックを抜ける")
	e.wantChannels(t, "抜けた本人", m)
	e.wantChannels(t, "抜けたのを見ていたオーナー（人数が変わる）", a)
	e.wantChannels(t, "関係ないメンバー（パブリックの人数が変わった）", s)
	e.wantChannels(t, "関係ないメンバー（参加のとき）", s)

	e.wantNoContent(t, e.act(t, memberC, priv.ID, "leave", nil), "プライベートを抜ける")
	e.wantChannels(t, "プライベートを抜けた本人", m)
	e.wantChannels(t, "プライベートに残る人", a)
	s.expectNone(t, "プライベートの抜けるとき、関係ないメンバー")
}

// Q-62：パブリックの新しいメッセージの知らせは、入っていないメンバーにも届く。プライベートは入っている人だけ。
func TestChannelWSMessageReachesUnjoinedReaders(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)
	pub := e.mustCreate(t, "open", false)
	priv := e.mustCreate(t, "closed", true)
	// 作る知らせを先に読んでおく。
	a := e.connect(t, e.c, "")
	m := e.connect(t, memberC, "")

	if rec := e.send(t, e.c, pub.ID, "のぞいている人にも届く"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	want := rtEvent{Type: realtime.TypeMessage, WorkspaceID: e.wid, ConversationID: pub.ID, Seq: 1}
	if got := a.next(t, realtime.TypeMessage); got != want {
		t.Errorf("入っているオーナーの知らせ = %+v、ほしいのは %+v", got, want)
	}
	if got := m.next(t, realtime.TypeMessage); got != want {
		t.Errorf("入っていないメンバーの知らせ = %+v、ほしいのは %+v", got, want)
	}
	// プライベートは、入っていないメンバーに届かない。
	if rec := e.send(t, e.c, priv.ID, "秘密"); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d", rec.Code)
	}
	a.next(t, realtime.TypeMessage)
	m.expectNone(t, "プライベートの知らせ、入っていないメンバー")
}

// 知らせの中身に、conversation_id がない（どのチャンネルかを送らない。Q-56）。
func TestChannelWSEventHasNoConversationID(t *testing.T) {
	e := newChnEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, e.wsURL(""), &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{cookieHeader(e.c)}}})
	if err != nil {
		t.Fatalf("つなげません: %v", err)
	}
	defer func() { _ = conn.CloseNow() }()
	readType := func() (string, string) {
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				t.Fatalf("知らせを読めません: %v", err)
			}
			var ev struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(data, &ev); err != nil {
				t.Fatal(err)
			}
			if ev.Type != realtime.TypePing {
				return ev.Type, string(data)
			}
		}
	}
	if typ, _ := readType(); typ != realtime.TypeHello {
		t.Fatalf("最初の知らせ = %q", typ)
	}
	e.mustCreate(t, "open", false)
	typ, raw := readType()
	if typ != realtime.TypeChannels {
		t.Fatalf("知らせ = %q", typ)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatal(err)
	}
	if _, ok := m["conversation_id"]; ok {
		t.Errorf("channels の知らせに conversation_id が入っている: %s", raw)
	}
	if _, ok := m["workspace_id"]; !ok {
		t.Errorf("channels の知らせに workspace_id がない: %s", raw)
	}
	if _, ok := m["seq"]; ok {
		t.Errorf("channels の知らせに seq が入っている: %s", raw)
	}
}

// 失敗したときは、知らせない（作れなかった・オーナーでない・断られた）。
func TestChannelWSNoNotificationWhenRefused(t *testing.T) {
	e := newChnEnv(t)
	memberC, _ := e.addMember(t)
	e.mustCreate(t, "taken", false)
	a := e.connect(t, e.c, "")
	m := e.connect(t, memberC, "")
	// 上の mustCreate の知らせ（接続前に確定済み）は届かない。
	wsWantError(t, e.create(t, memberC, "x", "", false, wsKey(t)), http.StatusNotFound, "not_found")
	wsWantError(t, e.create(t, e.c, "taken", "", false, wsKey(t)), http.StatusUnprocessableEntity, "validation")
	wsWantError(t, e.act(t, e.c, e.cid, "delete", nil), http.StatusConflict, "channel_general")
	a.expectNone(t, "断られたあと、オーナー")
	m.expectNone(t, "断られたあと、メンバー")
}
