package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// DM（かたまり 11）の受け口のテスト。
// 根拠は設計書だけ：機能定義書の F-12・F-13・F-32・2.1・2.2、DB 設計書の conversation_members と「5. 同時に起きたときの決まり」、
// 要件定義書の Q-126〜Q-134、依頼書の「呼び出しの形」。作りのプログラム（httpapi/dm.go）の書き方には合わせていない。
//
// newMemEnv・memP・newPerson・kick・leave・join・mustInvite・memRejoin・memWant・memOrdered・memRace・memSettle・memListener・
// edxSend・edxEdit・edxDelete・edxNoContent・wsCount・wsExec・call・expectHeader・msgPath・decodeError は、同じパッケージの既存のテストのもの。
// このファイルで足す名前は、ほかと重ならないよう dmt で始める。

const (
	dmtMsgSelf        = "自分には DM を送れません。"
	dmtMsgTargetGone  = "この人は、もうワークスペースにいません。"
	dmtMsgPartnerGone = "この人はワークスペースにいません。送れませんでした。"
)

type dmtPartner struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
	Active      bool   `json:"active"`
}

type dmtDM struct {
	ID      int64      `json:"id"`
	Partner dmtPartner `json:"partner"`
}

type dmtDetail struct {
	Conversations []chnConv `json:"conversations"`
	DMs           []dmtDM   `json:"dms"`
	ChannelCount  *int      `json:"channel_count"`
}

type dmtList struct {
	Messages []struct {
		ID   int64 `json:"id"`
		Seq  int64 `json:"seq"`
		User struct {
			ID          int64  `json:"id"`
			LoginID     string `json:"login_id"`
			DisplayName string `json:"display_name"`
		} `json:"user"`
		Body string `json:"body"`
	} `json:"messages"`
	DMPartner *dmtPartner `json:"dm_partner"`
}

func dmtPeople(t *testing.T, e memEnv, p memP) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, e.base()+"/people", nil, p.c, expectHeader(p.id))
}

func dmtStart(t *testing.T, e memEnv, p memP, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, e.base()+"/dms", body, p.c, expectHeader(p.id))
}

func dmtStartTo(t *testing.T, e memEnv, p memP, target int64) *httptest.ResponseRecorder {
	t.Helper()
	return dmtStart(t, e, p, map[string]any{"user_id": target})
}

// dmtMustStart は、始めて（200）、会話の番号を返す。
func dmtMustStart(t *testing.T, e memEnv, p memP, target int64) int64 {
	t.Helper()
	rec := dmtStartTo(t, e, p, target)
	if rec.Code != http.StatusOK {
		t.Fatalf("DM を始める = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		ConversationID int64 `json:"conversation_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.ConversationID <= 0 {
		t.Fatalf("返事 = %s（%v）", rec.Body.String(), err)
	}
	return b.ConversationID
}

func dmtDetailOf(t *testing.T, e memEnv, p memP) dmtDetail {
	t.Helper()
	rec := e.getWS(t, p)
	if rec.Code != http.StatusOK {
		t.Fatalf("ワークスペースを開く = %d（%s）", rec.Code, rec.Body.String())
	}
	var d dmtDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	return d
}

func dmtIDs(t *testing.T, e memEnv, p memP) []int64 {
	t.Helper()
	out := []int64{}
	for _, d := range dmtDetailOf(t, e, p).DMs {
		out = append(out, d.ID)
	}
	return out
}

func dmtWantDMs(t *testing.T, e memEnv, label string, p memP, want ...int64) {
	t.Helper()
	got := dmtIDs(t, e, p)
	if want == nil {
		want = []int64{}
	}
	if len(got) != len(want) {
		t.Errorf("%s: 一覧の DM = %v、ほしいのは %v", label, got, want)
		return
	}
	for i := range got {
		if got[i] != want[i] {
			t.Errorf("%s: 一覧の DM = %v、ほしいのは %v", label, got, want)
			return
		}
	}
}

func dmtSend(t *testing.T, e memEnv, p memP, conv int64, body, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""), map[string]string{"body": body, "client_key": key}, p.c, expectHeader(p.id))
}

func dmtMustSend(t *testing.T, e memEnv, p memP, conv int64, body string) {
	t.Helper()
	if rec := dmtSend(t, e, p, conv, body, wsKey(t)); rec.Code != http.StatusCreated {
		t.Fatalf("DM に送る = %d（%s）", rec.Code, rec.Body.String())
	}
}

func dmtRead(t *testing.T, e memEnv, p memP, conv int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, msgPath(e.wid, conv, query), nil, p.c, expectHeader(p.id))
}

func dmtReadList(t *testing.T, e memEnv, p memP, conv int64, query string) dmtList {
	t.Helper()
	rec := dmtRead(t, e, p, conv, query)
	if rec.Code != http.StatusOK {
		t.Fatalf("DM を読む = %d（%s）", rec.Code, rec.Body.String())
	}
	var l dmtList
	if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	return l
}

func dmtDMCount(t *testing.T, e memEnv) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'dm'`, e.wid)
}

func dmtMsgRows(t *testing.T, e memEnv, conv int64) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, conv)
}

func dmtLogin(t *testing.T, e memEnv, id int64) (login, display string) {
	t.Helper()
	if err := e.pool.QueryRow(context.Background(), `SELECT login_id, display_name FROM users WHERE id = $1`, id).Scan(&login, &display); err != nil {
		t.Fatal(err)
	}
	return
}

// =====================================================================
// 今のメンバーの一覧（GET /people。Q-133）
// =====================================================================
func TestDMPeople(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	set := func(p memP, display string) {
		wsExec(t, e.chnEnv, `UPDATE users SET display_name = $1 WHERE id = $2`, display, p.id)
	}
	set(owner, "ddd")
	c2 := e.newPerson(t, "active")
	c1 := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	a := e.newPerson(t, "active")
	set(c2, "ccc")
	set(c1, "ccc")
	set(b, "bbb")
	set(a, "aaa")
	leftP := e.newPerson(t, "left")
	kickedP := e.newPerson(t, "kicked")
	none := e.newPerson(t, "none")
	other := e.newPerson(t, "other")
	set(leftP, "eee")
	set(kickedP, "fff")

	// 期待：表示名の順、同じなら login_id の順。
	type row struct {
		id             int64
		login, display string
	}
	var want []row
	for _, p := range []memP{owner, a, b, c1, c2} {
		l, d := dmtLogin(t, e, p.id)
		want = append(want, row{p.id, l, d})
	}
	sort.Slice(want, func(i, j int) bool {
		if want[i].display != want[j].display {
			return want[i].display < want[j].display
		}
		return want[i].login < want[j].login
	})

	for name, caller := range map[string]memP{"オーナー": owner, "普通の人": a} {
		rec := dmtPeople(t, e, caller)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d（%s）", name, rec.Code, rec.Body.String())
		}
		var b struct {
			People []struct {
				ID          int64  `json:"id"`
				LoginID     string `json:"login_id"`
				DisplayName string `json:"display_name"`
			} `json:"people"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
			t.Fatal(err)
		}
		if len(b.People) != len(want) {
			t.Fatalf("%s: %d 人、ほしいのは %d 人（%s）", name, len(b.People), len(want), rec.Body.String())
		}
		for i, p := range b.People {
			if p.ID != want[i].id || p.LoginID != want[i].login || p.DisplayName != want[i].display {
				t.Errorf("%s: %d 番目 = %+v、ほしいのは %+v", name, i, p, want[i])
			}
		}
	}

	// 聞けない人。
	memWant(t, dmtPeople(t, e, leftP), "やめた人", http.StatusNotFound, "left", "このワークスペースをやめました")
	memWant(t, dmtPeople(t, e, kickedP), "キックされた人", http.StatusNotFound, "kicked", "このワークスペースから退出になりました")
	memWant(t, dmtPeople(t, e, none), "入ったことがない人", http.StatusNotFound, "not_found", "")
	memWant(t, dmtPeople(t, e, other), "ほかのワークスペースの人", http.StatusNotFound, "not_found", "")
	memWant(t, call(t, e.h, http.MethodGet, e.base()+"/people", nil, nil, nil), "ログインしていない", http.StatusUnauthorized, "unauthenticated", "")
	// キックされたら消え、入り直したら戻る。
	e.kick(t, owner, b.id)
	rec := dmtPeople(t, e, a)
	if strings.Contains(rec.Body.String(), `"id":`+itoa(b.id)+`,`) {
		t.Errorf("キックされた人が一覧に残っている: %s", rec.Body.String())
	}
	e.memRejoin(t, b)
	if rec := dmtPeople(t, e, a); !strings.Contains(rec.Body.String(), `"id":`+itoa(b.id)+`,`) {
		t.Errorf("入り直した人が一覧に戻っていない: %s", rec.Body.String())
	}
}

// =====================================================================
// DM を始める（POST /dms）の全マス
//
// | 聞いた人           | 相手                         | 結果 |
// | オーナー・普通の人 | 今のメンバー（普通の人・オーナー） | 200 conversation_id。何度でも同じ番号。DM は 1 つ |
// | オーナー・普通の人 | 自分                         | 400 dm_self |
// | オーナー・普通の人 | やめた人・キックされた人・入ったことがない人・ほかのワークスペースだけの人・ない番号 | 409 target_not_member（分けない。C-02） |
// | オーナー・普通の人 | 0 以下・形が違う              | 400 |
// | やめた・キックされた・入ったことがない人 | 今のメンバー | 4xx（種類は設計書から決まらない）。何も作らない |
// =====================================================================
func TestDMStartMatrix(t *testing.T) {
	base := newMemEnv(t)
	type cell struct {
		caller, target string
		status         int
		code, msg      string
	}
	cells := []cell{}
	for _, caller := range []string{"owner", "active"} {
		cells = append(cells,
			cell{caller, "active", 200, "", ""},
			cell{caller, "self", 400, "dm_self", dmtMsgSelf},
			cell{caller, "left", 409, "target_not_member", dmtMsgTargetGone},
			cell{caller, "kicked", 409, "target_not_member", dmtMsgTargetGone},
			cell{caller, "none", 409, "target_not_member", dmtMsgTargetGone},
			cell{caller, "other", 409, "target_not_member", dmtMsgTargetGone},
			cell{caller, "missing", 409, "target_not_member", dmtMsgTargetGone},
		)
	}
	cells = append(cells, cell{"active", "owner", 200, "", ""})
	for _, caller := range []string{"left", "kicked", "none"} {
		cells = append(cells, cell{caller, "active", -1, "", ""})
	}
	for _, c := range cells {
		t.Run(c.caller+"→"+c.target, func(t *testing.T) {
			e := base.fresh(t)
			caller := e.newPerson(t, c.caller)
			var target memP
			switch c.target {
			case "self":
				target = caller
			case "missing":
				target = memP{id: 900000000 + caller.id}
			default:
				target = e.newPerson(t, c.target)
			}
			before := dmtDMCount(t, e)
			rec := dmtStartTo(t, e, caller, target.id)
			if c.status == -1 {
				memWantClientErr(t, rec, "出ていった人が始める")
			} else if c.status == 200 {
				id := dmtMustStart(t, e, caller, target.id)
				if again := dmtMustStart(t, e, caller, target.id); again != id {
					t.Errorf("2 回目 = %d、ほしいのは %d", again, id)
				}
				if rev := dmtMustStart(t, e, target, caller.id); rev != id {
					t.Errorf("相手から始めた = %d、ほしいのは %d", rev, id)
				}
				if dmtDMCount(t, e) != before+1 {
					t.Errorf("DM の数 = %d、ほしいのは %d", dmtDMCount(t, e), before+1)
				}
				return
			} else {
				memWant(t, rec, "始める", c.status, c.code, c.msg)
			}
			if rec.Code == http.StatusOK && c.status != 200 {
				t.Errorf("断られるはずが 200: %s", rec.Body.String())
			}
			if dmtDMCount(t, e) != before {
				t.Errorf("断ったのに DM が増えた: %d → %d", before, dmtDMCount(t, e))
			}
		})
	}
}

// 形の違う本文・0 以下の番号 → 400。何も作らない。ログインしていない → 401。
// 画面が思っている人が違う（C-11）→ 409 user_changed。よそのサイトから → 403 cross_origin。どれも何も作らない。
func TestDMStartRejected(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	for label, body := range map[string]any{
		"user_id 0":      map[string]any{"user_id": 0},
		"user_id -1":     map[string]any{"user_id": -1},
		"user_id 文字":     map[string]any{"user_id": "abc"},
		"user_id 小数":     `{"user_id":1.5}`,
		"user_id がない":    map[string]any{},
		"壊れた JSON":       `{"user_id":`,
		"空の本文":           ``,
		"user_id が大きすぎる": `{"user_id":99999999999999999999}`,
	} {
		rec := dmtStart(t, e, a, body)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d（%s）、ほしいのは 400", label, rec.Code, rec.Body.String())
		}
	}
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/dms", map[string]any{"user_id": b.id}, nil, nil), "ログインしていない", http.StatusUnauthorized, "unauthenticated", "")
	memWant(t, call(t, e.h, http.MethodPost, e.base()+"/dms", map[string]any{"user_id": b.id}, a.c, expectHeader(b.id)), "画面の人が違う", http.StatusConflict, "user_changed", "")
	for _, h := range []map[string]string{{"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://warui.example"}} {
		memWant(t, call(t, e.h, http.MethodPost, e.base()+"/dms", map[string]any{"user_id": b.id}, a.c, h), "よそのサイト", http.StatusForbidden, "cross_origin", "")
	}
	if dmtDMCount(t, e) != 0 {
		t.Errorf("断ったのに DM が %d 個できた", dmtDMCount(t, e))
	}
	// 普通に始められる。
	dmtMustStart(t, e, a, b.id)
}

// =====================================================================
// ワークスペースを開く返事の dms と、チャンネルの数・一覧に入らないこと（F-12「読める人」）
// =====================================================================
func TestDMGetShape(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(e.getWS(t, a).Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw["dms"]) != "[]" {
		t.Errorf("DM がないときの dms = %s、ほしいのは []", raw["dms"])
	}
	beforeOwner := dmtDetailOf(t, e, owner)
	conv := dmtMustStart(t, e, a, b.id)
	dmtMustSend(t, e, a, conv, "ひみつ")
	dmtMustStart(t, e, owner, a.id)

	d := dmtDetailOf(t, e, a)
	if len(d.DMs) != 1 || d.DMs[0].ID != conv {
		t.Fatalf("a の dms = %+v", d.DMs)
	}
	la, da := dmtLogin(t, e, b.id)
	if p := d.DMs[0].Partner; p.ID != b.id || p.LoginID != la || p.DisplayName != da || !p.Active {
		t.Errorf("相手 = %+v、ほしいのは %d・%s・%s・active true", p, b.id, la, da)
	}
	for name, p := range map[string]memP{"オーナー": owner, "a": a, "b": b} {
		dd := dmtDetailOf(t, e, p)
		for _, c := range dd.Conversations {
			if c.Kind != "channel" {
				t.Errorf("%s のチャンネルの一覧に DM が入っている: %+v", name, c)
			}
		}
	}
	after := dmtDetailOf(t, e, owner)
	if len(after.Conversations) != len(beforeOwner.Conversations) || after.ChannelCount == nil || beforeOwner.ChannelCount == nil || *after.ChannelCount != *beforeOwner.ChannelCount {
		t.Errorf("DM を作ったら、チャンネルの一覧・数が変わった: %+v → %+v", beforeOwner, after)
	}
	// オーナーは、自分が当事者でない DM を見ない（自分が始めた空の DM だけ）。
	if got := dmtIDs(t, e, owner); len(got) != 1 {
		t.Errorf("オーナーの dms = %v、自分が始めた 1 つだけのはず", got)
	}
}

// =====================================================================
// 一覧に出るとき・並び（Q-127・Q-129）
// =====================================================================
func TestDMListVisibilityAndOrder(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a, b, c, d := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")

	ab := dmtMustStart(t, e, a, b.id)
	dmtWantDMs(t, e, "始めた人（空）", a, ab)
	dmtWantDMs(t, e, "相手（空）", b)
	dmtWantDMs(t, e, "オーナー", owner)
	dmtWantDMs(t, e, "第三者", c)
	dmtMustStart(t, e, b, a.id)
	dmtWantDMs(t, e, "相手も始めた", b, ab)

	ac := dmtMustStart(t, e, a, c.id)
	dmtWantDMs(t, e, "c（空のうち）", c)
	dmtMustSend(t, e, a, ac, "こんにちは")
	dmtWantDMs(t, e, "c（最初のメッセージのあと）", c, ac)
	dmtWantDMs(t, e, "並び（最後のメッセージの新しい順。空の ab は始めた時刻）", a, ac, ab)
	ad := dmtMustStart(t, e, a, d.id)
	dmtMustSend(t, e, d, ad, "d から")
	dmtWantDMs(t, e, "新しいメッセージが上", a, ad, ac, ab)
	dmtMustSend(t, e, a, ab, "ab に送る")
	dmtWantDMs(t, e, "送ったら一番上", a, ab, ad, ac)
	dmtWantDMs(t, e, "オーナー（メッセージがあっても関係ない）", owner)

	// メッセージを消しても、一覧からは消えない（last_seq が 0 に戻らない）。
	rec := dmtRead(t, e, b, ab, "")
	var l dmtList
	_ = json.Unmarshal(rec.Body.Bytes(), &l)
	if len(l.Messages) != 1 {
		t.Fatalf("ab のメッセージ = %d", len(l.Messages))
	}
	edxNoContent(t, edxDelete(t, e, a, ab, l.Messages[0].ID), "削除")
	dmtWantDMs(t, e, "消したあとも相手の一覧に残る", b, ab)
}

// =====================================================================
// オーナー・第三者は、DM を読めない・送れない・直せない・消せない（URL 直接も「見つかりません」。F-12「読める人」・C-02）
// 返事は、ない会話の番号と同じ。何も変わらない。
// =====================================================================
func TestDMOutsidersGetNotFound(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a, b, c := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")
	conv := dmtMustStart(t, e, a, b.id)
	edx := edxSend(t, e, a, conv, "ひみつの話")
	missing := conv + 100000000
	ref := dmtRead(t, e, owner, missing, "")
	if ref.Code != http.StatusNotFound {
		t.Fatalf("ない会話 = %d", ref.Code)
	}
	for name, p := range map[string]memP{"オーナー": owner, "第三者": c} {
		for label, rec := range map[string]*httptest.ResponseRecorder{
			"読む":        dmtRead(t, e, p, conv, ""),
			"古い分を読む":    dmtRead(t, e, p, conv, "before=5"),
			"送る":        dmtSend(t, e, p, conv, "割り込み", wsKey(t)),
			"1 つ読む":     edxGet(t, e, p, conv, edx.ID),
			"変わったものを読む": edxChanged(t, e, p, conv, 0),
			"編集":        edxEditBase(t, e, p, conv, edx.ID, "書き換え", 0),
			"削除":        edxDelete(t, e, p, conv, edx.ID),
		} {
			if rec.Code != http.StatusNotFound || decodeError(t, rec).Code != "not_found" || decodeError(t, rec).Message != "見つかりません" {
				t.Errorf("%s が %s: %d（%s）、ほしいのは 404 not_found「見つかりません」", name, label, rec.Code, rec.Body.String())
			}
		}
	}
	if dmtMsgRows(t, e, conv) != 1 {
		t.Errorf("メッセージの行 = %d、ほしいのは 1", dmtMsgRows(t, e, conv))
	}
	if r := edxDB(t, e, edx.ID); r.Body != "ひみつの話" || r.Deleted || r.Edited {
		t.Errorf("メッセージが変わった: %+v", r)
	}
	// 当事者のうち、相手は、相手のメッセージを直す・消すことはできない（本人だけ）。
	if rec := edxEditBase(t, e, b, conv, edx.ID, "相手が直す", 0); rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("相手の編集 = %d、ほしいのは 4xx", rec.Code)
	}
	if rec := edxDelete(t, e, b, conv, edx.ID); rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("相手の削除 = %d、ほしいのは 4xx", rec.Code)
	}
	if r := edxDB(t, e, edx.ID); r.Body != "ひみつの話" || r.Deleted {
		t.Errorf("相手の呼び出しでメッセージが変わった: %+v", r)
	}
}

// DM は、チャンネルとして抜ける・削除・参加・人の一覧・招待の対象にならない。何も変わらない。
func TestDMIsNotAChannel(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a, b, c := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")
	conv := dmtMustStart(t, e, a, b.id)
	dmtMustSend(t, e, a, conv, "ひとつ")
	for name, p := range map[string]memP{"当事者 a": a, "当事者 b": b, "オーナー": owner, "第三者": c} {
		for action, body := range map[string]any{"leave": nil, "delete": nil, "join": nil, "members": map[string]any{"user_id": c.id}} {
			rec := call(t, e.h, http.MethodPost, e.convPath(conv, action), body, p.c, expectHeader(p.id))
			// 抜ける（leave）が DM にどう答えるか（204 の何もしない返事か 4xx か）は、設計書から決まらない。行が消えないことは下で確かめる。
			if action == "leave" {
				if rec.Code >= 500 {
					t.Errorf("%s が DM に leave: %d", name, rec.Code)
				}
				continue
			}
			if rec.Code < 400 || rec.Code >= 500 {
				t.Errorf("%s が DM に %s: %d（%s）、ほしいのは 4xx", name, action, rec.Code, rec.Body.String())
			}
		}
		rec := call(t, e.h, http.MethodGet, e.convPath(conv, "members"), nil, p.c, expectHeader(p.id))
		// 当事者に DM の 2 人を見せるかは、設計書から決まらない。当事者でない人には見せない。
		if (p.id == owner.id || p.id == c.id) && (rec.Code < 400 || rec.Code >= 500) {
			t.Errorf("%s が DM の人の一覧: %d（%s）、ほしいのは 4xx", name, rec.Code, rec.Body.String())
		}
	}
	for _, u := range []memP{a, b} {
		if e.rows(t, conv, u.id) != 1 {
			t.Errorf("当事者 %d の行が消えた", u.id)
		}
	}
	if e.rows(t, conv, c.id) != 0 || e.rows(t, conv, owner.id) != 0 {
		t.Errorf("当事者でない人が DM に入ってしまった")
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversations WHERE id = $1 AND deleted_at IS NULL`, conv); n != 1 {
		t.Errorf("DM が削除された")
	}
	if rec := dmtRead(t, e, a, conv, ""); rec.Code != http.StatusOK {
		t.Errorf("当事者がまだ読めない: %d", rec.Code)
	}
}

// =====================================================================
// 相手がいない DM（F-12「相手がやめた・キックされた」「送っている間に、相手がいなくなった」・Q-129・Q-131）
//
// | 状況                  | 残った人                                                                 |
// | 相手がやめた・キックされた | 一覧に DM が残り active = false。過去のメッセージを読める。自分のメッセージの編集・削除はできる |
// |                        | 送る → 409 dm_partner_gone「この人はワークスペースにいません。送れませんでした。」。入らない |
// |                        | 同じ合言葉の送り直し（前は入っていた）→ 200 で前のもの |
// | 相手が入り直した       | 同じ DM（番号が同じ）。また送れる。相手の一覧にも DM が戻る |
// =====================================================================
func TestDMPartnerGoneAndBack(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			e := newMemEnv(t)
			owner := e.ownerP()
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			conv := dmtMustStart(t, e, a, b.id)
			key := wsKey(t)
			first := dmtSend(t, e, a, conv, "いなくなる前", key)
			if first.Code != http.StatusCreated {
				t.Fatalf("送る = %d", first.Code)
			}
			var fb struct {
				Message struct {
					ID int64 `json:"id"`
				} `json:"message"`
			}
			_ = json.Unmarshal(first.Body.Bytes(), &fb)
			dmtMustSend(t, e, b, conv, "b のメッセージ")
			if state == "kicked" {
				memWant(t, e.kick(t, owner, b.id), "キック", http.StatusOK, "", "")
			} else {
				memWant(t, e.leave(t, b), "やめる", http.StatusOK, "", "")
			}

			d := dmtDetailOf(t, e, a)
			if len(d.DMs) != 1 || d.DMs[0].ID != conv || d.DMs[0].Partner.Active || d.DMs[0].Partner.ID != b.id {
				t.Fatalf("残った人の dms = %+v、ほしいのは同じ DM・active false", d.DMs)
			}
			l := dmtReadList(t, e, a, conv, "")
			if len(l.Messages) != 2 {
				t.Errorf("過去のメッセージ = %d 件、ほしいのは 2", len(l.Messages))
			}
			if l.DMPartner == nil || l.DMPartner.Active || l.DMPartner.ID != b.id {
				t.Errorf("読み込みの dm_partner = %+v、ほしいのは active false の相手", l.DMPartner)
			}
			// 送れない。
			before := dmtMsgRows(t, e, conv)
			rec := dmtSend(t, e, a, conv, "いない人に", wsKey(t))
			memWant(t, rec, "送る", http.StatusConflict, "dm_partner_gone", dmtMsgPartnerGone)
			if dmtMsgRows(t, e, conv) != before {
				t.Errorf("断ったのにメッセージが入った")
			}
			// 前に入っていた送信の送り直しは、断らない。
			again := dmtSend(t, e, a, conv, "いなくなる前", key)
			var ab struct {
				Message struct {
					ID int64 `json:"id"`
				} `json:"message"`
			}
			_ = json.Unmarshal(again.Body.Bytes(), &ab)
			if again.Code != http.StatusOK || ab.Message.ID != fb.Message.ID || dmtMsgRows(t, e, conv) != before {
				t.Errorf("送り直し = %d（%s）、ほしいのは 200 で同じメッセージ", again.Code, again.Body.String())
			}
			// 自分のメッセージの編集・削除はできる。
			if r := edxEditBase(t, e, a, conv, fb.Message.ID, "直した", 0); r.Code != http.StatusOK {
				t.Errorf("編集 = %d（%s）", r.Code, r.Body.String())
			}
			// 出ていった本人は、読めない・送れない。
			for label, r := range map[string]*httptest.ResponseRecorder{
				"読む": dmtRead(t, e, b, conv, ""), "送る": dmtSend(t, e, b, conv, "出た人の送信", wsKey(t)),
			} {
				memWantClientErr(t, r, "出ていった本人が"+label)
			}
			if dmtMsgRows(t, e, conv) != before {
				t.Errorf("出ていった本人の送信が入った")
			}
			// 出ていった人のワークスペースを開く → 退出の画面の種類。
			wantCode, wantMsg := "kicked", "このワークスペースから退出になりました"
			if state == "left" {
				wantCode, wantMsg = "left", "このワークスペースをやめました"
			}
			memWant(t, e.getWS(t, b), "出た人が開く", http.StatusNotFound, wantCode, wantMsg)
			// DM の行は残っている。
			if e.rows(t, conv, a.id) != 1 || e.rows(t, conv, b.id) != 1 {
				t.Errorf("DM の行が消えた")
			}
			// 入り直す。
			e.memRejoin(t, b)
			d = dmtDetailOf(t, e, a)
			if len(d.DMs) != 1 || d.DMs[0].ID != conv || !d.DMs[0].Partner.Active {
				t.Errorf("入り直したあとの dms = %+v、ほしいのは同じ DM・active true", d.DMs)
			}
			dmtWantDMs(t, e, "入り直した人の一覧に、前の DM が戻る", b, conv)
			if got := dmtMustStart(t, e, a, b.id); got != conv {
				t.Errorf("入り直したあとの始め直し = %d、ほしいのは %d", got, conv)
			}
			dmtMustSend(t, e, a, conv, "戻ったあと")
			dmtMustSend(t, e, b, conv, "戻った人から")
			if l := dmtReadList(t, e, b, conv, ""); len(l.Messages) != 4 {
				t.Errorf("戻ったあとのメッセージ = %d 件、ほしいのは 4（続き）", len(l.Messages))
			}
		})
	}
}

// 一覧にない DM を URL で開く（Q-134）：相手が始めた空の DM を、始められていない側が開く。
// 読める DM なので 200。返事に dm_partner（相手の番号・ユーザー ID・表示名・今もメンバーか）が付く。DB は書き換えない（一覧にも出さない）。
// dm_partner が付くのは DM の「開いたときの読み込み」（before・after なし）だけ。チャンネル・古い分・新しい分には付かない。
// メッセージの user に login_id が付く。
func TestDMOpenUnlistedAndPartnerField(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	conv := dmtMustStart(t, e, a, b.id)
	rowsBefore := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, conv)

	l := dmtReadList(t, e, b, conv, "")
	la, da := dmtLogin(t, e, a.id)
	if l.DMPartner == nil || *l.DMPartner != (dmtPartner{ID: a.id, LoginID: la, DisplayName: da, Active: true}) {
		t.Errorf("dm_partner = %+v、ほしいのは %d・%s・%s・active true", l.DMPartner, a.id, la, da)
	}
	if len(l.Messages) != 0 {
		t.Errorf("空の DM のメッセージ = %d 件", len(l.Messages))
	}
	dmtWantDMs(t, e, "開いても、一覧には出ない", b)
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, conv); n != rowsBefore {
		t.Errorf("開いたら DB の行が %d → %d に変わった", rowsBefore, n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 AND opened_dm`, conv, b.id); n != 0 {
		t.Errorf("開いたら opened_dm が true になった")
	}

	// 相手がいなくなっても、開ける。active が false。
	e.kick(t, owner, a.id)
	l = dmtReadList(t, e, b, conv, "")
	if l.DMPartner == nil || l.DMPartner.Active || l.DMPartner.ID != a.id {
		t.Errorf("相手がいないときの dm_partner = %+v", l.DMPartner)
	}
	e.memRejoin(t, a)

	// メッセージを入れて、読み込みの種類ごとの付き方を見る。
	dmtMustSend(t, e, a, conv, "1")
	dmtMustSend(t, e, a, conv, "2")
	dmtMustSend(t, e, b, conv, "3")
	l = dmtReadList(t, e, b, conv, "")
	if l.DMPartner == nil || len(l.Messages) != 3 {
		t.Fatalf("開いたとき = %+v", l)
	}
	if l.Messages[0].User.LoginID != la || l.Messages[0].User.ID != a.id || l.Messages[0].User.DisplayName != da {
		t.Errorf("メッセージの user = %+v、ほしいのは login_id %q つき", l.Messages[0].User, la)
	}
	for _, q := range []string{"before=3", "after=1", "after=0"} {
		if rec := dmtRead(t, e, b, conv, q); rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "dm_partner") {
			t.Errorf("%s: %d・dm_partner が付いてはいけない（%s）", q, rec.Code, rec.Body.String())
		}
	}
	// チャンネルには付かない。
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, ""), nil, e.c, expectHeader(owner.id))
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "dm_partner") {
		t.Errorf("チャンネルの読み込み: %d・dm_partner が付いてはいけない", rec.Code)
	}
}

// =====================================================================
// 知らせ（2.1・Q-132）
//
// | 出来事                     | 本人のタブ | 相手のタブ | オーナー・第三者 |
// | 始める                      | channels   | なし       | なし |
// | 最初のメッセージ            | message・channels | message・channels | なし |
// | 2 通め以降                  | message    | message    | なし |
// | 断られた送信・始める         | なし       | なし       | なし |
// | 相手が入り直した            | -          | （DM のある今のメンバー）members | DM のない人・やめている人・オーナー：なし |
// =====================================================================
func dmtCollect(t *testing.T, ls []memListener) map[string]map[string]int {
	clients := make([]*rtClient, len(ls))
	for i, l := range ls {
		clients[i] = l.c
	}
	out := map[string]map[string]int{}
	for i, evs := range memSettle(t, clients) {
		m := map[string]int{}
		for _, ev := range evs {
			m[ev.Type]++
		}
		out[ls[i].name] = m
	}
	return out
}

func dmtWantEvents(t *testing.T, label string, got map[string]map[string]int, watch []string, want map[string]map[string]int) {
	t.Helper()
	for name, m := range got {
		for _, ty := range watch {
			if m[ty] != want[name][ty] {
				t.Errorf("%s：%s の %s の知らせ = %d 回、ほしいのは %d 回", label, name, ty, m[ty], want[name][ty])
			}
		}
	}
	for name := range want {
		if _, ok := got[name]; !ok {
			t.Fatalf("%s：%s の線がない", label, name)
		}
	}
}

func TestDMNotify(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a, b, c := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")
	tabs := func(name string, p memP, n int) []memListener {
		var out []memListener
		for i := 0; i < n; i++ {
			out = append(out, memListener{name: name + string(rune('1'+i)), c: e.connect(t, p.c, "")})
		}
		return out
	}
	la, lb := tabs("a", a, 2), tabs("b", b, 2)
	lo, lc := tabs("o", owner, 1), tabs("c", c, 1)
	all := memJoin(la, lb, lo, lc)
	watch := []string{"channels", "message", "members", "resync", "closed"}

	conv := dmtMustStart(t, e, a, b.id)
	dmtWantEvents(t, "始める", dmtCollect(t, all), watch, map[string]map[string]int{"a1": {"channels": 1}, "a2": {"channels": 1}})

	dmtMustSend(t, e, a, conv, "最初")
	one := map[string]int{"message": 1, "channels": 1}
	dmtWantEvents(t, "最初のメッセージ", dmtCollect(t, all), watch, map[string]map[string]int{"a1": one, "a2": one, "b1": one, "b2": one})

	dmtMustSend(t, e, b, conv, "2 通め")
	two := map[string]int{"message": 1}
	dmtWantEvents(t, "2 通め", dmtCollect(t, all), watch, map[string]map[string]int{"a1": two, "a2": two, "b1": two, "b2": two})

	// 断られたもの：自分宛て・いない相手・形の違う本文では、誰にも届かない。
	dmtStartTo(t, e, a, a.id)
	dmtStart(t, e, a, map[string]any{"user_id": 0})
	dmtWantEvents(t, "断られた始める", dmtCollect(t, all), watch, map[string]map[string]int{})

	// 相手が先に最初のメッセージを送る場合も、2 人に channels。
	cc := dmtMustStart(t, e, c, a.id)
	dmtCollect(t, all) // 始めた知らせを読み捨てる
	dmtMustSend(t, e, a, cc, "a から先に")
	dmtWantEvents(t, "相手が最初に送る", dmtCollect(t, all), watch, map[string]map[string]int{
		"a1": one, "a2": one, "c1": one})

	// 相手がいなくなったあとの送信は断られ、誰にも届かない。
	e.kick(t, owner, b.id)
	dmtCollect(t, all) // キックの members を読み捨てる
	memWant(t, dmtSend(t, e, a, conv, "いない人に", wsKey(t)), "送る", http.StatusConflict, "dm_partner_gone", dmtMsgPartnerGone)
	dmtWantEvents(t, "断られた送信", dmtCollect(t, all), watch, map[string]map[string]int{})
}

func TestDMNotifyRejoin(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			e := newMemEnv(t)
			owner := e.ownerP()
			a, b, c, d := e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active"), e.newPerson(t, "active")
			ab := dmtMustStart(t, e, a, b.id)
			dmtMustSend(t, e, a, ab, "a と b")
			bd := dmtMustStart(t, e, d, b.id)
			dmtMustSend(t, e, d, bd, "d と b")
			e.leave(t, d)
			if state == "kicked" {
				e.kick(t, owner, b.id)
			} else {
				e.leave(t, b)
			}
			conn := func(name string, p memP) memListener { return memListener{name: name, c: e.connect(t, p.c, "")} }
			ls := []memListener{conn("a", a), conn("c", c), conn("o", owner), conn("d", d)}
			e.memRejoin(t, b)
			dmtWantEvents(t, "入り直し", dmtCollect(t, ls), []string{"members", "resync", "closed"},
				map[string]map[string]int{"a": {"members": 1}})

			// 初めて入る人：DM のある人がいないので、誰にも members は届かない。
			cn, id := e.outsider(t)
			p := memP{c: cn, id: id}
			if rec := e.join(t, p, e.mustInvite(t, owner)); rec.Code != http.StatusOK {
				t.Fatalf("参加 = %d（%s）", rec.Code, rec.Body.String())
			}
			dmtWantEvents(t, "初めて入る", dmtCollect(t, ls), []string{"members", "resync", "closed"}, map[string]map[string]int{})
		})
	}
}

// =====================================================================
// 同時（順番を決めて確かめる。DB 設計書「5. 同時に起きたときの決まり」の DM の 3 行）
// =====================================================================

// dmtLockInsertDM は、tx で、a と b の DM の行（と入っている行）を、確定しないまま入れる（「もう片方の始める」の途中）。
func dmtLockInsertDM(e memEnv, a, b int64) func(ctx context.Context, tx pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		lo, hi := a, b
		if lo > hi {
			lo, hi = hi, lo
		}
		var id int64
		if err := tx.QueryRow(ctx,
			`INSERT INTO conversations (workspace_id, kind, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', true, $2, $3) RETURNING id`,
			e.wid, lo, hi).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO conversation_members (conversation_id, user_id, last_read_seq, opened_dm) VALUES ($1, $2, 0, true), ($1, $3, 0, false)`, id, b, a)
		return err
	}
}

// 始める × 相手のキック。キックが先 → 始めるは 409 で、DM はできない。始めるが先 → 始めるは成功し、そのあとキックが効く（DM の行は残る）。
func TestDMOrderedStartAndKick(t *testing.T) {
	base := newMemEnv(t)
	t.Run("キックが先", func(t *testing.T) {
		e := base.fresh(t)
		o := e.ownerP()
		a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
		res := memOrdered(t, "キックが先", memLockConv(e.pub), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) }},
			{"始める", true, func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) }},
		}, nil)
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		memWant(t, res[1], "始める（キックのあと）", http.StatusConflict, "target_not_member", dmtMsgTargetGone)
		if dmtDMCount(t, e) != 0 {
			t.Errorf("断ったのに DM ができた")
		}
	})
	t.Run("始めるが先", func(t *testing.T) {
		e := base.fresh(t)
		o := e.ownerP()
		a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
		res := memOrdered(t, "始めるが先", dmtLockInsertDM(e, a.id, b.id), []memStep{
			{"始める", true, func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) }},
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) }},
		}, nil)
		if res[0].Code != http.StatusOK {
			t.Errorf("始める（先）= %d（%s）", res[0].Code, res[0].Body.String())
		}
		memWant(t, res[1], "キック", http.StatusOK, "", "")
		if dmtDMCount(t, e) != 1 {
			t.Errorf("DM = %d 個、ほしいのは 1", dmtDMCount(t, e))
		}
		d := dmtDetailOf(t, e, a)
		if len(d.DMs) != 1 || d.DMs[0].Partner.Active {
			t.Errorf("始めた人の dms = %+v、相手 active false のはず", d.DMs)
		}
		wantNoRowsAfterKick(t, e, b)
	})
}

// 2 人が同時に始める：もう片方が確定を待たせている間、あとのほうは待って、同じ番号を返す。
func TestDMOrderedStartBothSides(t *testing.T) {
	e := newMemEnv(t)
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	res := memOrdered(t, "同時に始める", dmtLockInsertDM(e, a.id, b.id), []memStep{
		{"a が始める", true, func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) }},
	}, nil)
	var got struct {
		ConversationID int64 `json:"conversation_id"`
	}
	if res[0].Code != http.StatusOK || json.Unmarshal(res[0].Body.Bytes(), &got) != nil || got.ConversationID == 0 {
		t.Fatalf("始める = %d（%s）", res[0].Code, res[0].Body.String())
	}
	if dmtDMCount(t, e) != 1 {
		t.Errorf("DM = %d 個、ほしいのは 1", dmtDMCount(t, e))
	}
}

// 送信 × 相手のキック。キックが先 → 409 dm_partner_gone で入らない。送信が先 → 201 で入り、そのあとキックが効く。
func TestDMOrderedSendAndKick(t *testing.T) {
	base := newMemEnv(t)
	t.Run("キックが先", func(t *testing.T) {
		e := base.fresh(t)
		o := e.ownerP()
		a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
		conv := dmtMustStart(t, e, a, b.id)
		res := memOrdered(t, "キックが先", memLockConv(e.pub), []memStep{
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) }},
			{"送信", true, func() *httptest.ResponseRecorder { return dmtSend(t, e, a, conv, "同時の送信", wsKey(t)) }},
		}, nil)
		memWant(t, res[0], "キック", http.StatusOK, "", "")
		memWant(t, res[1], "送信（キックのあと）", http.StatusConflict, "dm_partner_gone", dmtMsgPartnerGone)
		if dmtMsgRows(t, e, conv) != 0 {
			t.Errorf("キックのあとなのに、メッセージが入った")
		}
	})
	t.Run("送信が先", func(t *testing.T) {
		e := base.fresh(t)
		o := e.ownerP()
		a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
		conv := dmtMustStart(t, e, a, b.id)
		res := memOrdered(t, "送信が先", memLockConv(conv), []memStep{
			{"送信", true, func() *httptest.ResponseRecorder { return dmtSend(t, e, a, conv, "先の送信", wsKey(t)) }},
			{"キック", true, func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) }},
		}, nil)
		if res[0].Code != http.StatusCreated {
			t.Errorf("送信（先）= %d（%s）、ほしいのは 201", res[0].Code, res[0].Body.String())
		}
		memWant(t, res[1], "キック", http.StatusOK, "", "")
		if dmtMsgRows(t, e, conv) != 1 {
			t.Errorf("メッセージ = %d 件、ほしいのは 1", dmtMsgRows(t, e, conv))
		}
		wantNoRowsAfterKick(t, e, b)
	})
}

// 本物の競争：2 人が同時に始める・同じ人が 2 回・始めると相手のキック・送信と相手のキック。
func TestDMRaces(t *testing.T) {
	base := newMemEnv(t)
	t.Run("2 人が同時に始める", func(t *testing.T) {
		for i := 0; i < memRounds; i++ {
			e := base.fresh(t)
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			res := memRace(t, "同時に始める", func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) },
				func() *httptest.ResponseRecorder { return dmtStartTo(t, e, b, a.id) },
				func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) })
			ids := map[string]bool{}
			for _, r := range res {
				if r.Code != http.StatusOK {
					t.Fatalf("始める = %d（%s）", r.Code, r.Body.String())
				}
				ids[strings.TrimSpace(r.Body.String())] = true
			}
			if len(ids) != 1 || dmtDMCount(t, e) != 1 {
				t.Errorf("返事 %v・DM %d 個、ほしいのは 1 種類・1 個", ids, dmtDMCount(t, e))
			}
		}
	})
	t.Run("始める × キック", func(t *testing.T) {
		for i := 0; i < memRounds; i++ {
			e := base.fresh(t)
			o := e.ownerP()
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			res := memRace(t, "始める × キック", func() *httptest.ResponseRecorder { return dmtStartTo(t, e, a, b.id) },
				func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) })
			memWant(t, res[1], "キック", http.StatusOK, "", "")
			switch res[0].Code {
			case http.StatusOK:
				if dmtDMCount(t, e) != 1 {
					t.Errorf("成功なのに DM が %d 個", dmtDMCount(t, e))
				}
			case http.StatusConflict:
				if dmtDMCount(t, e) != 0 {
					t.Errorf("断ったのに DM が %d 個", dmtDMCount(t, e))
				}
			default:
				t.Errorf("始める = %d（%s）", res[0].Code, res[0].Body.String())
			}
		}
	})
	t.Run("送信 × キック", func(t *testing.T) {
		for i := 0; i < memRounds; i++ {
			e := base.fresh(t)
			o := e.ownerP()
			a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
			conv := dmtMustStart(t, e, a, b.id)
			res := memRace(t, "送信 × キック", func() *httptest.ResponseRecorder { return dmtSend(t, e, a, conv, "同時", wsKey(t)) },
				func() *httptest.ResponseRecorder { return e.kick(t, o, b.id) })
			memWant(t, res[1], "キック", http.StatusOK, "", "")
			switch res[0].Code {
			case http.StatusCreated:
				if dmtMsgRows(t, e, conv) != 1 {
					t.Errorf("201 なのにメッセージが %d 件", dmtMsgRows(t, e, conv))
				}
			case http.StatusConflict:
				if dmtMsgRows(t, e, conv) != 0 {
					t.Errorf("断ったのにメッセージが %d 件", dmtMsgRows(t, e, conv))
				}
			default:
				t.Errorf("送信 = %d（%s）", res[0].Code, res[0].Body.String())
			}
		}
	})
}
