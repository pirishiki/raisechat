package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/pirishiki/raisechat/server/internal/lockorder"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// かたまり 7（メッセージの編集・削除）の受け口のテスト。根拠は設計書だけ：
//   機能定義書 F-13・A-01・F-11・2.1、DB 設計書の「5. 同時に起きたときの決まり」、要件定義書 Q-93〜Q-99、依頼書の「呼び出しの形」。
// 作った側のプログラム（httpapi/message.go）は読まずに書いている。
//
// newMemEnv・memP・addMember・outsider・newPerson・kick・leave・transferTo・act・send・connect・wsWantError・wsNoStore・call・
// expectHeader・msgPath・rawMessages は、同じパッケージの既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう edx で始める。

// 画面に出す文（F-11「できないとき（入力）」）。
const (
	edxMsgEmpty   = "メッセージを入れてください"
	edxMsgTooLong = "メッセージは 4,000 文字までにしてください"
	edxMsgBadChar = "メッセージに、使えない文字が入っています"
)

// --- 返事の形（約束どおり） ---

type edxMsg struct {
	ID        int64   `json:"id"`
	Seq       int64   `json:"seq"`
	Body      string  `json:"body"`
	EditedAt  *string `json:"edited_at"`
	ChangeSeq int64   `json:"change_seq"`
	Deleted   bool    `json:"deleted"`
	ClientKey string  `json:"client_key"`
	User      struct {
		ID int64 `json:"id"`
	} `json:"user"`
}

type edxList struct {
	Messages   []edxMsg `json:"messages"`
	HasOlder   bool     `json:"has_older"`
	HasNewer   bool     `json:"has_newer"`
	HasMore    bool     `json:"has_more"`
	LastChange *int64   `json:"last_change"`
}

type edxEditBody struct {
	Message edxMsg `json:"message"`
	Changed *bool  `json:"changed"`
}

type edxErrBody struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Fields  map[string]string `json:"fields"`
	Current *edxMsg           `json:"current"`
}

// --- 呼び出し ---

func edxPath(e memEnv, conv int64, tail string) string {
	return msgPath(e.wid, conv, "") + tail
}

// edxSend は、送って（201）、返ったメッセージを返す。
func edxSend(t *testing.T, e memEnv, p memP, conv int64, body string) edxMsg {
	t.Helper()
	rec := e.send(t, p.c, conv, body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("送るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Message edxMsg `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Message
}

func edxEdit(t *testing.T, e memEnv, p memP, conv, mid int64, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, edxPath(e, conv, "/"+itoa(mid)+"/edit"), body, p.c, nil)
}

func edxEditBase(t *testing.T, e memEnv, p memP, conv, mid int64, body string, base int64) *httptest.ResponseRecorder {
	t.Helper()
	return edxEdit(t, e, p, conv, mid, map[string]any{"body": body, "base": base})
}

func edxDelete(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, edxPath(e, conv, "/"+itoa(mid)+"/delete"), nil, p.c, nil)
}

func edxGet(t *testing.T, e memEnv, p memP, conv, mid int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, edxPath(e, conv, "/"+itoa(mid)), nil, p.c, nil)
}

func edxChanged(t *testing.T, e memEnv, p memP, conv int64, after int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, msgPath(e.wid, conv, "changed_after="+strconv.FormatInt(after, 10)), nil, p.c, nil)
}

func edxDecodeList(t *testing.T, rec *httptest.ResponseRecorder) edxList {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("ステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "読む返事")
	var l edxList
	if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	return l
}

// edxOK は、編集の成功（200）の返事を読む。
func edxOK(t *testing.T, rec *httptest.ResponseRecorder, wantChanged bool) edxMsg {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("編集のステータス = %d、ほしいのは 200（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "編集の返事")
	var b edxEditBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.Changed == nil || *b.Changed != wantChanged {
		t.Errorf("changed = %v、ほしいのは %v（中身: %s）", b.Changed, wantChanged, rec.Body.String())
	}
	return b.Message
}

func edxNoContent(t *testing.T, rec *httptest.ResponseRecorder, label string) {
	t.Helper()
	if rec.Code != http.StatusNoContent {
		t.Errorf("%s のステータス = %d、ほしいのは 204（中身: %s）", label, rec.Code, rec.Body.String())
		return
	}
	if rec.Body.Len() != 0 {
		t.Errorf("%s の返事の中身 = %q、204 なので空のはず", label, rec.Body.String())
	}
}

type edxRow struct {
	Body      string
	Edited    bool
	Deleted   bool
	ChangeSeq int64
}

func edxDB(t *testing.T, e memEnv, mid int64) edxRow {
	t.Helper()
	var r edxRow
	if err := e.pool.QueryRow(context.Background(),
		`SELECT body, edited_at IS NOT NULL, deleted_at IS NOT NULL, change_seq FROM messages WHERE id = $1`, mid).
		Scan(&r.Body, &r.Edited, &r.Deleted, &r.ChangeSeq); err != nil {
		t.Fatal(err)
	}
	return r
}

func edxLastChange(t *testing.T, e memEnv, conv int64) int64 {
	t.Helper()
	var n int64
	if err := e.pool.QueryRow(context.Background(), `SELECT last_change FROM conversations WHERE id = $1`, conv).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// edxWantUntouched は、そのメッセージも、会話の「変わった回数」も、変わっていないことを確かめる。
func edxWantUntouched(t *testing.T, e memEnv, label string, conv, mid int64, want edxRow, wantLast int64) {
	t.Helper()
	if got := edxDB(t, e, mid); got != want {
		t.Errorf("%s: メッセージの行 = %+v、ほしいのは %+v（何も変わらないはず）", label, got, want)
	}
	if got := edxLastChange(t, e, conv); got != wantLast {
		t.Errorf("%s: last_change = %d、ほしいのは %d", label, got, wantLast)
	}
}

// =====================================================================
// 全マス表（HTTP）編集・削除・変わったものを読む・1 つ読む
//
// | 呼び出し        | 状況                              | 結果                                                              | 根拠 |
// | edit            | 普通（自分）                      | 200 {message, changed:true}                                       | 依頼書・F-13 |
// | edit            | 同じ本文（版が古くても）          | 200 changed:false・（編集済み）なし                               | Q-99・Q-94 |
// | edit            | 版違い                            | 409 edit_conflict・current                                        | Q-94 |
// | edit            | 消えたメッセージ                  | 409 message_deleted                                               | F-13「もうないものへの操作」 |
// | edit            | ほかの人・オーナー                | 403 not_allowed                                                   | F-13「編集できる人」 |
// | edit            | 本文が不正                        | 422 validation（fields.body）                                     | F-13「編集の本文の決まり」 |
// | edit            | base がない・負・数でない・壊れた JSON | 400                                                          | 依頼書 |
// | edit・delete・get               | ない番号・ほかの会話               | 404 message_not_found                                 | C-02・L-194 |
// | edit・delete・get・changed_after | 見えない会話                       | 404 not_found                                         | C-02 |
// | 同じ 4 つ       | チャンネルが削除された            | 410 channel_deleted                                               | F-11「できないとき（会話）」 |
// | delete          | 普通・2 回目                      | 204・204                                                          | F-13「2 回届いた削除」 |
// | delete          | オーナー／ほかの人                | 204／403 not_allowed                                              | A-01・F-13 |
// | 全部            | ログインなし・人が違う・別サイト  | 401／409 user_changed／403 cross_origin                           | C-11・既存の決まり |
// =====================================================================

// 編集の成功の形と、一覧・changed_after の返事の形。
func TestEditAPIShapes(t *testing.T) {
	e := newMemEnv(t)
	author := e.newPerson(t, "active")
	m := edxSend(t, e, author, e.pub, "元の文")
	other := edxSend(t, e, e.ownerP(), e.pub, "オーナーの文")

	// 一度も変えていないメッセージの形：edited_at は null（項目はある）・change_seq は 0・deleted は false。
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, ""), nil, e.c, nil)
	l := edxDecodeList(t, rec)
	if l.LastChange == nil || *l.LastChange != 0 || len(l.Messages) != 2 {
		t.Fatalf("一覧 = %s", rec.Body.String())
	}
	for _, raw := range rawMessages(t, rec.Body.Bytes()) {
		if string(raw["edited_at"]) != "null" || string(raw["change_seq"]) != "0" || string(raw["deleted"]) != "false" {
			t.Errorf("一覧の 1 件の edited_at・change_seq・deleted = %s・%s・%s、ほしいのは null・0・false",
				raw["edited_at"], raw["change_seq"], raw["deleted"])
		}
	}

	// 編集：200。message に edited_at（時刻）・change_seq。合言葉は本人にだけ。
	rec = edxEditBase(t, e, author, e.pub, m.ID, "直した文", 0)
	got := edxOK(t, rec, true)
	if got.ID != m.ID || got.Body != "直した文" || got.ChangeSeq != 1 || got.Deleted || got.Seq != m.Seq || got.User.ID != author.id {
		t.Errorf("編集の返事のメッセージ = %+v", got)
	}
	if got.EditedAt == nil {
		t.Errorf("edited_at が null")
	} else if _, err := time.Parse(time.RFC3339, *got.EditedAt); err != nil {
		t.Errorf("edited_at = %q は RFC 3339 ではありません: %v", *got.EditedAt, err)
	}
	if got.ClientKey == "" {
		t.Errorf("書いた本人への返事に client_key がない")
	}
	if !strings.Contains(rec.Body.String(), `"changed":true`) {
		t.Errorf("返事に \"changed\":true がありません: %s", rec.Body.String())
	}

	// 一覧：3 つの読み方すべてに last_change。直したあとの形。ほかの人（オーナー）が読むと、合言葉は付かない。
	for _, q := range []string{"", "before=" + itoa(other.Seq+1), "after=0"} {
		rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, e.c, nil)
		l := edxDecodeList(t, rec)
		if l.LastChange == nil || *l.LastChange != 1 {
			t.Errorf("一覧（%q）の last_change = %v、ほしいのは 1（%s）", q, l.LastChange, rec.Body.String())
		}
		for _, mm := range l.Messages {
			if mm.ID == m.ID && (mm.Body != "直した文" || mm.EditedAt == nil || mm.ChangeSeq != 1) {
				t.Errorf("一覧（%q）の直したメッセージ = %+v", q, mm)
			}
			if mm.ID == m.ID && mm.ClientKey != "" {
				t.Errorf("一覧（%q）: ほかの人のメッセージに client_key が付いた", q)
			}
		}
	}

	// changed_after：形と、変えたものだけ。
	rec = edxChanged(t, e, e.ownerP(), e.pub, 0)
	cl := edxDecodeList(t, rec)
	if len(cl.Messages) != 1 || cl.Messages[0].ID != m.ID || cl.HasMore || cl.LastChange == nil || *cl.LastChange != 1 {
		t.Errorf("changed_after=0 = %s", rec.Body.String())
	}
	rec = edxChanged(t, e, e.ownerP(), e.pub, 1)
	if !strings.Contains(rec.Body.String(), `"messages":[]`) {
		t.Errorf("変わったものがないとき、messages は [] のはず: %s", rec.Body.String())
	}
	if cl := edxDecodeList(t, rec); cl.HasMore || cl.LastChange == nil || *cl.LastChange != 1 {
		t.Errorf("changed_after=1 = %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"has_more":false`) || !strings.Contains(rec.Body.String(), `"last_change":1`) {
		t.Errorf("返事に has_more・last_change のキーがありません: %s", rec.Body.String())
	}

	// 1 つ読む：{message}。ない番号は 404。
	rec = edxGet(t, e, e.ownerP(), e.pub, m.ID)
	if rec.Code != http.StatusOK {
		t.Fatalf("Get = %d（%s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "Get")
	var gb struct {
		Message edxMsg `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &gb); err != nil || gb.Message.ID != m.ID || gb.Message.Body != "直した文" || gb.Message.Deleted {
		t.Errorf("Get の返事 = %s, %v", rec.Body.String(), err)
	}
}

// 編集の断り：どれも、何も変わらず、last_change も進まない。
func TestEditAPIRefusals(t *testing.T) {
	e := newMemEnv(t)
	author := e.newPerson(t, "active")
	other := e.newPerson(t, "active")
	owner := e.ownerP()
	m := edxSend(t, e, author, e.pub, "元の文")
	untouched := edxRow{"元の文", false, false, 0}

	// 403 not_allowed：ほかの人・オーナー。
	for name, p := range map[string]memP{"ほかのメンバー": other, "オーナー": owner} {
		wsWantError(t, edxEditBase(t, e, p, e.pub, m.ID, "乗っ取り", 0), http.StatusForbidden, "not_allowed")
		_ = name
	}
	edxWantUntouched(t, e, "403", e.pub, m.ID, untouched, 0)

	// 422 validation：fields.body に文。
	for label, tc := range map[string]struct{ body, want string }{
		"空":        {"", edxMsgEmpty},
		"空白だけ":     {" \t\n ", edxMsgEmpty},
		"4,001 文字": {strings.Repeat("あ", 4001), edxMsgTooLong},
		"NUL":      {"a\x00b", edxMsgBadChar},
	} {
		rec := edxEditBase(t, e, author, e.pub, m.ID, tc.body, 0)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: ステータス = %d、ほしいのは 422（%s）", label, rec.Code, rec.Body.String())
			continue
		}
		var eb edxErrBody
		_ = json.Unmarshal(rec.Body.Bytes(), &eb)
		if eb.Code != "validation" || eb.Fields["body"] != tc.want {
			t.Errorf("%s: code = %q・fields = %v、ほしいのは validation・body = %q", label, eb.Code, eb.Fields, tc.want)
		}
		wsNoStore(t, rec, label)
	}
	edxWantUntouched(t, e, "422", e.pub, m.ID, untouched, 0)

	// 400：base がない・負・数でない・壊れた JSON・本文が文字でない。
	for label, body := range map[string]any{
		"base がない":    map[string]any{"body": "直す"},
		"base が負":     map[string]any{"body": "直す", "base": -1},
		"base が文字":    map[string]any{"body": "直す", "base": "abc"},
		"base が null": `{"body":"直す","base":null}`,
		"base が小数":    `{"body":"直す","base":1.5}`,
		"壊れた JSON":    `{"body":`,
		"body が数":     `{"body":5,"base":0}`,
		"空の JSON":     `{}`,
	} {
		rec := edxEdit(t, e, author, e.pub, m.ID, body)
		if rec.Code < 400 || rec.Code >= 500 {
			t.Errorf("%s: ステータス = %d、ほしいのは 4xx（%s）", label, rec.Code, rec.Body.String())
		}
	}
	// 約束で 400 と決まっているもの（base がない・負）は、ちょうど 400。
	for label, body := range map[string]any{
		"base がない": map[string]any{"body": "直す"},
		"base が負":  map[string]any{"body": "直す", "base": -1},
	} {
		if rec := edxEdit(t, e, author, e.pub, m.ID, body); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: ステータス = %d、ほしいのは 400（%s）", label, rec.Code, rec.Body.String())
		}
	}
	edxWantUntouched(t, e, "400", e.pub, m.ID, untouched, 0)

	// 404 message_not_found：ない番号・ほかの会話の番号（会話は読める。L-194）。404 not_found：番号でない・入っていないプライベート。
	wsWantError(t, edxEditBase(t, e, author, e.pub, m.ID+1000000, "直す", 0), http.StatusNotFound, "message_not_found")
	wsWantError(t, edxEditBase(t, e, author, e.priv, m.ID, "直す", 0), http.StatusNotFound, "message_not_found") // priv にも入っている人が、pub のメッセージ番号で
	wsWantError(t, edxDelete(t, e, author, e.pub, m.ID+1000000), http.StatusNotFound, "message_not_found")
	wsWantError(t, edxGet(t, e, author, e.pub, m.ID+1000000), http.StatusNotFound, "message_not_found")
	wsWantError(t, edxGet(t, e, author, e.priv, m.ID), http.StatusNotFound, "message_not_found")
	rec := call(t, e.h, http.MethodPost, edxPath(e, e.pub, "/abc/edit"), map[string]any{"body": "x", "base": 0}, author.c, nil)
	if rec.Code < 400 || rec.Code >= 500 {
		t.Errorf("番号が数でない編集 = %d", rec.Code)
	}
	hiddenC, _ := e.addMember(t) // 全員のチャンネルにだけ入っている人
	hidden := memP{c: hiddenC}
	for label, rec := range map[string]*httptest.ResponseRecorder{
		"編集":  edxEditBase(t, e, hidden, e.priv, 1, "x", 0),
		"削除":  edxDelete(t, e, hidden, e.priv, 1),
		"Get": edxGet(t, e, hidden, e.priv, 1),
		"変更":  edxChanged(t, e, hidden, e.priv, 0),
	} {
		er := wsWantError(t, rec, http.StatusNotFound, "not_found")
		if er.Message != "見つかりません" {
			t.Errorf("入っていないプライベートの%s: message = %q", label, er.Message)
		}
	}
	edxWantUntouched(t, e, "404", e.pub, m.ID, untouched, 0)

	// 409 message_deleted：消えたあとの編集。
	edxNoContent(t, edxDelete(t, e, author, e.pub, m.ID), "削除")
	wsWantError(t, edxEditBase(t, e, author, e.pub, m.ID, "もう一度", 1), http.StatusConflict, "message_deleted")
	edxWantUntouched(t, e, "消えたあとの編集", e.pub, m.ID, edxRow{"", false, true, 1}, 1)

	// 401：ログインなし（先にログインを確かめる）。
	for _, body := range []any{map[string]any{"body": "x", "base": 0}, `{"body":`} {
		rec := call(t, e.h, http.MethodPost, edxPath(e, e.pub, "/"+itoa(m.ID)+"/edit"), body, nil, nil)
		wsWantError(t, rec, http.StatusUnauthorized, "unauthenticated")
	}
	wsWantError(t, call(t, e.h, http.MethodPost, edxPath(e, e.pub, "/"+itoa(m.ID)+"/delete"), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, e.h, http.MethodGet, edxPath(e, e.pub, "/"+itoa(m.ID)), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, "changed_after=0"), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
}

// 409 edit_conflict：返事の current は、今のメッセージ。断られたあと、今の版で送れば保存できる。
func TestEditAPIConflict(t *testing.T) {
	e := newMemEnv(t)
	author := e.newPerson(t, "active")
	m := edxSend(t, e, author, e.pub, "元")
	edxOK(t, edxEditBase(t, e, author, e.pub, m.ID, "別のタブで直した", 0), true)

	for _, base := range []int64{0, 2} {
		rec := edxEditBase(t, e, author, e.pub, m.ID, "こちらで直した", base)
		er := wsWantError(t, rec, http.StatusConflict, "edit_conflict")
		_ = er
		var eb edxErrBody
		if err := json.Unmarshal(rec.Body.Bytes(), &eb); err != nil {
			t.Fatal(err)
		}
		if eb.Current == nil || eb.Current.ID != m.ID || eb.Current.Body != "別のタブで直した" || eb.Current.ChangeSeq != 1 || eb.Current.EditedAt == nil {
			t.Errorf("版 %d: current = %+v（今のメッセージのはず。%s）", base, eb.Current, rec.Body.String())
		}
		edxWantUntouched(t, e, "版違い", e.pub, m.ID, edxRow{"別のタブで直した", true, false, 1}, 1)
	}
	// 今の本文と同じなら、版が古くても成功（changed:false）。2 回押し。
	got := edxOK(t, edxEditBase(t, e, author, e.pub, m.ID, "別のタブで直した", 0), false)
	if got.Body != "別のタブで直した" || got.ChangeSeq != 1 {
		t.Errorf("同じ本文の返事 = %+v", got)
	}
	// 前後の空白だけ違う文も同じ。
	edxOK(t, edxEditBase(t, e, author, e.pub, m.ID, "  別のタブで直した\n", 1), false)
	edxWantUntouched(t, e, "同じ本文", e.pub, m.ID, edxRow{"別のタブで直した", true, false, 1}, 1)
	// 今の版で保存できる。
	got = edxOK(t, edxEditBase(t, e, author, e.pub, m.ID, "こちらで直した", 1), true)
	if got.ChangeSeq != 2 || got.Body != "こちらで直した" {
		t.Errorf("今の版での保存 = %+v", got)
	}
	// 一度も編集していないメッセージへの同じ本文：changed:false・編集済みの印なし。
	m2 := edxSend(t, e, author, e.pub, "そのまま")
	got = edxOK(t, edxEditBase(t, e, author, e.pub, m2.ID, "そのまま", 0), false)
	if got.EditedAt != nil || got.ChangeSeq != 0 {
		t.Errorf("同じ本文なのに編集の印が付いた: %+v", got)
	}
	edxWantUntouched(t, e, "同じ本文（一度も編集していない）", e.pub, m2.ID, edxRow{"そのまま", false, false, 0}, 2)
}

// 削除：204（中身なし）。2 回目も 204。オーナーは消せる・ふつうのメンバーは 403。
func TestEditAPIDelete(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	for _, conv := range []int64{e.pub, e.priv, e.cid} {
		m := edxSend(t, e, a, conv, "消す文")
		keep := edxSend(t, e, b, conv, "のこる文")
		before := edxLastChange(t, e, conv)

		// ふつうのメンバーは、ほかの人のメッセージを消せない。オーナーのメッセージも。
		wsWantError(t, edxDelete(t, e, b, conv, m.ID), http.StatusForbidden, "not_allowed")
		om := edxSend(t, e, owner, conv, "オーナーの文")
		wsWantError(t, edxDelete(t, e, a, conv, om.ID), http.StatusForbidden, "not_allowed")
		edxWantUntouched(t, e, "403", conv, m.ID, edxRow{"消す文", false, false, 0}, before)

		// 本人が消す。2 回目も 204。
		rec := edxDelete(t, e, a, conv, m.ID)
		edxNoContent(t, rec, "削除")
		wsNoStore(t, rec, "削除の返事")
		edxNoContent(t, edxDelete(t, e, a, conv, m.ID), "削除（2 回目）")
		edxNoContent(t, edxDelete(t, e, owner, conv, m.ID), "削除（オーナーが、消えたものを）")
		edxWantUntouched(t, e, "削除", conv, m.ID, edxRow{"", false, true, before + 1}, before+1)

		// 一覧には出ない。1 つ読むと deleted:true・本文なし。changed_after には deleted:true で出る。
		l := edxDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, conv, ""), nil, b.c, nil))
		for _, mm := range l.Messages {
			if mm.ID == m.ID {
				t.Errorf("消したメッセージが一覧に出ている")
			}
		}
		rec = edxGet(t, e, b, conv, m.ID)
		var gb struct {
			Message edxMsg `json:"message"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &gb) != nil || !gb.Message.Deleted || gb.Message.Body != "" || gb.Message.ChangeSeq != before+1 {
			t.Errorf("消したメッセージの Get = %d %s", rec.Code, rec.Body.String())
		}
		cl := edxDecodeList(t, edxChanged(t, e, b, conv, before))
		if len(cl.Messages) != 1 || cl.Messages[0].ID != m.ID || !cl.Messages[0].Deleted || cl.Messages[0].Body != "" {
			t.Errorf("changed_after = %+v", cl)
		}

		// オーナーがほかの人のメッセージを消す。
		edxNoContent(t, edxDelete(t, e, owner, conv, keep.ID), "オーナーの削除")
		if r := edxDB(t, e, keep.ID); !r.Deleted || r.Body != "" {
			t.Errorf("オーナーの削除のあとの行 = %+v", r)
		}
	}
}

// changed_after：50 件ずつ・has_more・続きは最後の版から。
func TestEditAPIChangedAfterPaging(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	var ids []int64
	for i := 0; i < 60; i++ {
		ids = append(ids, edxSend(t, e, a, e.pub, "m"+strconv.Itoa(i)).ID)
	}
	for i, id := range ids {
		if i%2 == 0 {
			edxOK(t, edxEditBase(t, e, a, e.pub, id, "直し"+strconv.Itoa(i), 0), true)
		} else {
			edxNoContent(t, edxDelete(t, e, a, e.pub, id), "削除")
		}
	}
	first := edxDecodeList(t, edxChanged(t, e, e.ownerP(), e.pub, 0))
	if len(first.Messages) != 50 || !first.HasMore || first.LastChange == nil || *first.LastChange != 60 {
		t.Fatalf("1 回目 = %d 件・has_more = %v・last_change = %v", len(first.Messages), first.HasMore, first.LastChange)
	}
	last := first.Messages[len(first.Messages)-1].ChangeSeq
	second := edxDecodeList(t, edxChanged(t, e, e.ownerP(), e.pub, last))
	if len(second.Messages) != 10 || second.HasMore {
		t.Fatalf("2 回目 = %d 件・has_more = %v", len(second.Messages), second.HasMore)
	}
	seen := map[int64]bool{}
	for _, m := range append(first.Messages, second.Messages...) {
		if seen[m.ID] {
			t.Errorf("重ねて返った: %d", m.ID)
		}
		seen[m.ID] = true
	}
	if len(seen) != 60 {
		t.Errorf("受け取ったのは %d 件、ほしいのは 60", len(seen))
	}
}

// changed_after の付け方が正しくないとき：400 の bad_request（サーバーの失敗にも、0 として読むのにもしない）。
func TestEditAPIChangedAfterBadQuery(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	m := edxSend(t, e, a, e.pub, "元")
	edxOK(t, edxEditBase(t, e, a, e.pub, m.ID, "直し", 0), true)

	// 数でない・負・空・書き方がちがう数（先頭の 0・+・小数・桁あふれ）。
	for _, q := range []string{
		"changed_after=abc", "changed_after=-1", "changed_after=",
		"changed_after=007", "changed_after=%2B1", "changed_after=1.5", "changed_after=99999999999999999999",
	} {
		wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, e.c, nil), http.StatusBadRequest, "bad_request")
	}
	// 2 つ以上を一緒に付けたら、どのつもりか決められないので断る（同じ名前を 2 つ付けたときも）。
	for _, q := range []string{
		"changed_after=0&before=5", "changed_after=0&after=0", "before=5&changed_after=0",
		"changed_after=0&changed_after=1",
	} {
		wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, e.c, nil), http.StatusBadRequest, "bad_request")
	}
	// 対：正しい付け方（0 と、今の番号）は 200 で読める。
	for _, after := range []int64{0, 1} {
		rec := edxChanged(t, e, a, e.pub, after)
		l := edxDecodeList(t, rec)
		wantN := 1 - int(after) // 0 から聞けば 1 件、1（今の番号）から聞けば 0 件
		if len(l.Messages) != wantN {
			t.Errorf("changed_after=%d: %d 件、ほしいのは %d", after, len(l.Messages), wantN)
		}
	}
}

// changed_after の 1 回の件数の境目：0 件・50 件ちょうど・51 件。
func TestEditAPIChangedAfterPageBoundary(t *testing.T) {
	cases := []struct {
		name       string
		changed    int // 変わったメッセージの数
		wantFirst  int
		wantMore   bool
		wantSecond int // has_more が true のとき、続きで来る件数
	}{
		{"0 件", 0, 0, false, 0},
		{"50 件ちょうど", 50, 50, false, 0},
		{"51 件", 51, 50, true, 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newMemEnv(t)
			a := e.newPerson(t, "active")
			// 変わらないメッセージを 1 つ混ぜておく（変わったものだけが数えられることの確かめ）。
			edxSend(t, e, a, e.pub, "変えない")
			for i := 0; i < tc.changed; i++ {
				m := edxSend(t, e, a, e.pub, "m"+strconv.Itoa(i))
				edxOK(t, edxEditBase(t, e, a, e.pub, m.ID, "直し"+strconv.Itoa(i), 0), true)
			}
			rec := edxChanged(t, e, a, e.pub, 0)
			first := edxDecodeList(t, rec)
			if len(first.Messages) != tc.wantFirst || first.HasMore != tc.wantMore {
				t.Fatalf("1 回目 = %d 件・has_more = %v、ほしいのは %d 件・%v", len(first.Messages), first.HasMore, tc.wantFirst, tc.wantMore)
			}
			// 0 件のときは、null ではなく空の配列（画面が長さを数えられるように）。
			if tc.changed == 0 && !strings.Contains(rec.Body.String(), `"messages":[]`) {
				t.Errorf("0 件の返事の messages が [] でない: %s", rec.Body.String())
			}
			if tc.wantMore {
				last := first.Messages[len(first.Messages)-1].ChangeSeq
				second := edxDecodeList(t, edxChanged(t, e, a, e.pub, last))
				if len(second.Messages) != tc.wantSecond || second.HasMore {
					t.Errorf("続き = %d 件・has_more = %v、ほしいのは %d 件・false", len(second.Messages), second.HasMore, tc.wantSecond)
				}
			}
		})
	}
}

// 人が違う（C-11）・別サイト（cross_origin）：何も変わらない。
func TestEditAPIUserChangedAndCrossOrigin(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	m := edxSend(t, e, a, e.pub, "元")
	editPath := edxPath(e, e.pub, "/"+itoa(m.ID)+"/edit")
	delPath := edxPath(e, e.pub, "/"+itoa(m.ID)+"/delete")

	// 画面が b のつもりで、a の札で。
	stale := expectHeader(b.id)
	wsWantError(t, call(t, e.h, http.MethodPost, editPath, map[string]any{"body": "x", "base": 0}, a.c, stale), http.StatusConflict, "user_changed")
	wsWantError(t, call(t, e.h, http.MethodPost, delPath, nil, a.c, stale), http.StatusConflict, "user_changed")
	wsWantError(t, call(t, e.h, http.MethodGet, edxPath(e, e.pub, "/"+itoa(m.ID)), nil, a.c, stale), http.StatusConflict, "user_changed")
	wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, "changed_after=0"), nil, a.c, stale), http.StatusConflict, "user_changed")
	edxWantUntouched(t, e, "人が違う", e.pub, m.ID, edxRow{"元", false, false, 0}, 0)
	// 合っていれば通る。
	edxOK(t, call(t, e.h, http.MethodPost, editPath, map[string]any{"body": "x", "base": 0}, a.c, expectHeader(a.id)), true)

	// 別のサイトから。
	for _, h := range []map[string]string{{"Sec-Fetch-Site": "cross-site"}, {"Sec-Fetch-Site": "same-site"}, {"Origin": "https://warui.example"}} {
		wsWantError(t, call(t, e.h, http.MethodPost, editPath, map[string]any{"body": "y", "base": 1}, a.c, h), http.StatusForbidden, "cross_origin")
		wsWantError(t, call(t, e.h, http.MethodPost, delPath, nil, a.c, h), http.StatusForbidden, "cross_origin")
	}
	edxWantUntouched(t, e, "別サイト", e.pub, m.ID, edxRow{"x", true, false, 1}, 1)
	edxOK(t, call(t, e.h, http.MethodPost, editPath, map[string]any{"body": "y", "base": 1}, a.c, map[string]string{"Sec-Fetch-Site": "same-origin"}), true)
}

// =====================================================================
// 全マス表（HTTP）古い画面
//
// | 状況                       | 自分の編集・削除     | ほかの人のメッセージの削除      | 根拠 |
// | オーナーを譲ったあと       | 200・204             | 元オーナー 403／新オーナー 204  | F-13「オーナーでなくなった画面からの削除」 |
// | キック・やめた             | 404                  | -                               | F-13「編集できる人」 |
// | プライベートから抜けた     | 404                  | -                               | F-13・Q-96 |
// | パブリックから抜けた       | 200・204             | -                               | Q-96 |
// | チャンネルが削除された     | 410 channel_deleted  | 410                             | F-11 |
// | DM                         | 本人 200／相手 403／オーナー 404 | -                   | F-12・F-13 |
// =====================================================================

func TestEditAPIAfterOwnerTransfer(t *testing.T) {
	e := newMemEnv(t)
	oldOwner := e.ownerP()
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	for _, conv := range []int64{e.pub, e.priv} {
		mb := edxSend(t, e, b, conv, "b の文")
		mo := edxSend(t, e, oldOwner, conv, "元オーナーの文")
		_ = mo
		_ = mb
	}
	if rec := e.transferTo(t, oldOwner, a.id); rec.Code != http.StatusOK {
		t.Fatalf("譲る = %d（%s）", rec.Code, rec.Body.String())
	}
	for _, conv := range []int64{e.pub, e.priv} {
		var bID, oID int64
		_ = e.pool.QueryRow(context.Background(), `SELECT id FROM messages WHERE conversation_id = $1 AND user_id = $2`, conv, b.id).Scan(&bID)
		_ = e.pool.QueryRow(context.Background(), `SELECT id FROM messages WHERE conversation_id = $1 AND user_id = $2`, conv, oldOwner.id).Scan(&oID)
		// 元オーナー：ほかの人のメッセージは 403・残る。自分のものは編集・削除できる。
		wsWantError(t, edxDelete(t, e, oldOwner, conv, bID), http.StatusForbidden, "not_allowed")
		edxWantUntouched(t, e, "元オーナーの削除", conv, bID, edxRow{"b の文", false, false, 0}, 0)
		edxOK(t, edxEditBase(t, e, oldOwner, conv, oID, "直した", 0), true)
		edxNoContent(t, edxDelete(t, e, oldOwner, conv, oID), "元オーナーの自分のメッセージの削除")
		// 新しいオーナーは消せる。
		edxNoContent(t, edxDelete(t, e, a, conv, bID), "新オーナーの削除")
	}
}

func TestEditAPIAfterKickAndLeave(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	kicked := e.newPerson(t, "active")
	left := e.newPerson(t, "active")
	var mk, ml int64
	mk = edxSend(t, e, kicked, e.pub, "キックされる人の文").ID
	ml = edxSend(t, e, left, e.pub, "やめる人の文").ID
	memWant(t, e.kick(t, owner, kicked.id), "キック", http.StatusOK, "", "")
	memWant(t, e.leave(t, left), "やめる", http.StatusOK, "", "")
	for label, c := range map[string]struct {
		p   memP
		mid int64
	}{"キックされた人": {kicked, mk}, "やめた人": {left, ml}} {
		wsWantError(t, edxEditBase(t, e, c.p, e.pub, c.mid, "あとから", 0), http.StatusNotFound, "not_found")
		wsWantError(t, edxDelete(t, e, c.p, e.pub, c.mid), http.StatusNotFound, "not_found")
		wsWantError(t, edxGet(t, e, c.p, e.pub, c.mid), http.StatusNotFound, "not_found")
		wsWantError(t, edxChanged(t, e, c.p, e.pub, 0), http.StatusNotFound, "not_found")
		_ = label
	}
	edxWantUntouched(t, e, "キック・やめた", e.pub, mk, edxRow{"キックされる人の文", false, false, 0}, 0)
	// オーナーは、出ていった人のメッセージも消せる。
	edxNoContent(t, edxDelete(t, e, owner, e.pub, mk), "オーナーの削除")
}

func TestEditAPIAfterLeavingChannel(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	pubMsg := edxSend(t, e, a, e.pub, "パブリックの文")
	pubMsg2 := edxSend(t, e, a, e.pub, "パブリックの 2 つ目")
	privMsg := edxSend(t, e, a, e.priv, "プライベートの文")
	for _, conv := range []int64{e.pub, e.priv} {
		if rec := e.act(t, a.c, conv, "leave", nil); rec.Code != http.StatusNoContent && rec.Code != http.StatusOK {
			t.Fatalf("抜ける = %d（%s）", rec.Code, rec.Body.String())
		}
	}
	// パブリックは、読めるので、自分のメッセージは編集・削除できる（Q-96）。
	edxOK(t, edxEditBase(t, e, a, e.pub, pubMsg.ID, "抜けたあとに直した", 0), true)
	edxNoContent(t, edxDelete(t, e, a, e.pub, pubMsg2.ID), "抜けたあとの削除")
	// プライベートは、読めないので、できない。
	wsWantError(t, edxEditBase(t, e, a, e.priv, privMsg.ID, "x", 0), http.StatusNotFound, "not_found")
	wsWantError(t, edxDelete(t, e, a, e.priv, privMsg.ID), http.StatusNotFound, "not_found")
	edxWantUntouched(t, e, "プライベートから抜けた", e.priv, privMsg.ID, edxRow{"プライベートの文", false, false, 0}, 0)
}

func TestEditAPIAfterChannelDeleted(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	owner := e.ownerP()
	m := edxSend(t, e, a, e.pub, "消えるチャンネルの文")
	if rec := e.act(t, owner.c, e.pub, "delete", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("チャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	for _, p := range []memP{a, owner} {
		wsWantError(t, edxEditBase(t, e, p, e.pub, m.ID, "x", 0), http.StatusGone, "channel_deleted")
		wsWantError(t, edxDelete(t, e, p, e.pub, m.ID), http.StatusGone, "channel_deleted")
		wsWantError(t, edxGet(t, e, p, e.pub, m.ID), http.StatusGone, "channel_deleted")
		wsWantError(t, edxChanged(t, e, p, e.pub, 0), http.StatusGone, "channel_deleted")
	}
	// 送信の 2 回目も、チャンネルが消えたことで断る。
	wsWantError(t, e.send(t, a.c, e.pub, "あとから"), http.StatusGone, "channel_deleted")
}

// DM：本人は編集・削除できる。相手は 403。入っていないオーナーは 404（読めない）。
func TestEditAPIDM(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	lo, hi := a.id, b.id
	if lo > hi {
		lo, hi = hi, lo
	}
	var dm int64
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private, dm_user_a, dm_user_b) VALUES ($1, 'dm', NULL, true, $2, $3) RETURNING id`,
		e.wid, lo, hi).Scan(&dm); err != nil {
		t.Skipf("DM の会話を作る道具がない（作れない）: %v", err)
	}
	wsExec(t, e.chnEnv, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, dm, lo, hi)
	m := edxSend(t, e, a, dm, "a から b へ")
	edxOK(t, edxEditBase(t, e, a, dm, m.ID, "直した", 0), true)
	wsWantError(t, edxEditBase(t, e, b, dm, m.ID, "x", 1), http.StatusForbidden, "not_allowed")
	wsWantError(t, edxDelete(t, e, b, dm, m.ID), http.StatusForbidden, "not_allowed")
	wsWantError(t, edxDelete(t, e, e.ownerP(), dm, m.ID), http.StatusNotFound, "not_found")
	wsWantError(t, edxGet(t, e, e.ownerP(), dm, m.ID), http.StatusNotFound, "not_found")
	edxWantUntouched(t, e, "DM", dm, m.ID, edxRow{"直した", true, false, 1}, 1)
	// DM の 2 人のうちの 1 人がオーナーでも、相手のメッセージは消せない（DM は本人だけ）。
	if rec := e.transferTo(t, e.ownerP(), b.id); rec.Code != http.StatusOK {
		t.Fatalf("譲る = %d", rec.Code)
	}
	wsWantError(t, edxDelete(t, e, b, dm, m.ID), http.StatusForbidden, "not_allowed")
	edxNoContent(t, edxDelete(t, e, a, dm, m.ID), "DM の本人の削除")
}

// 送信の 2 回目（Q-98）：編集したあとでも、最初の本文のままなら前のメッセージを返す。今の本文は別の送信。消えていれば 409 message_deleted。
func TestEditAPIResendAfterEditAndDelete(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	key := wsKey(t)
	post := func(body, k string) *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), map[string]string{"body": body, "client_key": k}, a.c, nil)
	}
	first := post("最初の文", key)
	if first.Code != http.StatusCreated {
		t.Fatalf("送る = %d", first.Code)
	}
	var fb struct {
		Message edxMsg `json:"message"`
	}
	_ = json.Unmarshal(first.Body.Bytes(), &fb)
	edxOK(t, edxEditBase(t, e, a, e.pub, fb.Message.ID, "直した文", 0), true)
	rows := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.pub)

	again := post("最初の文", key)
	if again.Code != http.StatusOK {
		t.Fatalf("編集後の同じ送信 = %d（%s）、ほしいのは 200", again.Code, again.Body.String())
	}
	var ab struct {
		Message edxMsg `json:"message"`
	}
	_ = json.Unmarshal(again.Body.Bytes(), &ab)
	if ab.Message.ID != fb.Message.ID || ab.Message.Body != "直した文" {
		t.Errorf("2 回目の返事 = %s", again.Body.String())
	}
	wsWantError(t, post("直した文", key), http.StatusConflict, "client_key_mismatch")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.pub); n != rows {
		t.Errorf("2 回目の送信で行が増えた: %d → %d", rows, n)
	}

	edxNoContent(t, edxDelete(t, e, e.ownerP(), e.pub, fb.Message.ID), "削除")
	wsWantError(t, post("最初の文", key), http.StatusConflict, "message_deleted")
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.pub); n != rows {
		t.Errorf("消えたあとの 2 回目の送信で入れ直された: %d → %d", rows, n)
	}
}

// =====================================================================
// 全マス表（HTTP）知らせ message_changed
//
// | 出来事                         | 届く人（タブごと）                                              | 届かない人                             | 根拠 |
// | 編集成功                       | プライベート：入っている人（本人の別のタブも）／パブリック：ワークスペースのメンバー全員 | 入っていないプライベートの人・やめた人・キックされた人・ほかのワークスペース | 2.1「知らせる相手」・C-02 |
// | 削除成功（オーナーの削除も）   | 同じ                                                            | 同じ                                   | 2.1 |
// | 同じ本文の保存・2 回目の削除   | 誰にも届かない                                                  | -                                      | 2.1・Q-99・F-13 |
// | 断られた操作（版違い・消えた・403・422・404） | 誰にも届かない                                    | -                                      | 2.1 |
// =====================================================================

type edxEvent struct {
	Type           string `json:"type"`
	WorkspaceID    int64  `json:"workspace_id"`
	ConversationID int64  `json:"conversation_id"`
	Change         *int64 `json:"change"`
	raw            string
}

// edxWS は、つないだ線 1 本。届いた知らせを、番号（change）つきで読む。
type edxWS struct {
	name string
	msgs chan edxEvent
	done chan struct{}
}

func edxDial(t *testing.T, e memEnv, name string, p memP) *edxWS {
	t.Helper()
	header := http.Header{}
	header.Set("Cookie", cookieHeader(p.c))
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp) // 見切り（合否ではない）
	defer cancel()
	conn, _, err := websocket.Dial(ctx, e.wsURL(""), &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatalf("%s: つなげません: %v", name, err)
	}
	rctx, rcancel := context.WithCancel(context.Background())
	c := &edxWS{name: name, msgs: make(chan edxEvent, 1024), done: make(chan struct{})}
	t.Cleanup(func() {
		rcancel()
		_ = conn.CloseNow()
	})
	go func() {
		defer close(c.done)
		for {
			_, data, err := conn.Read(rctx)
			if err != nil {
				return
			}
			var ev edxEvent
			if json.Unmarshal(data, &ev) != nil {
				return
			}
			ev.raw = string(data)
			c.msgs <- ev
		}
	}()
	// 最初の hello を待つ（登録されたことの印）。
	select {
	case ev := <-c.msgs:
		if ev.Type != "hello" {
			t.Fatalf("%s: 最初の知らせ = %s", name, ev.raw)
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("%s: hello が見切り（%v。合否ではない）まで届きません", name, testwait.GiveUp)
	}
	return c
}

// next は、message_changed が届くまで待つ（ping・そのほかは読み飛ばす）。
func (c *edxWS) next(t *testing.T) edxEvent {
	t.Helper()
	until := testwait.After() // 見切り（合否ではない）
	for {
		select {
		case ev := <-c.msgs:
			if ev.Type == "message_changed" {
				return ev
			}
		case <-c.done:
			t.Fatalf("%s: 待っている間に線が閉じられました", c.name)
		case <-until:
			t.Fatalf("%s: message_changed が見切り（%v。合否ではない）まで届きません", c.name, testwait.GiveUp)
		}
	}
}

// drain は、いま溜まっている message_changed を全部取り出す。
func (c *edxWS) drain() []edxEvent {
	var out []edxEvent
	for {
		select {
		case ev := <-c.msgs:
			if ev.Type == "message_changed" {
				out = append(out, ev)
			}
		default:
			return out
		}
	}
}

// edxMarkerSeq は、「目印」の知らせに付ける番号（呼ぶたびに違う番号にする）。
var edxMarkerSeq int64

// edxSettle は、「目印」の知らせを全員に配り、各線に目印が届くまでに来た message_changed を返す。
// sleep で待つのではなく、目印で区切る：知らせは線ごとに届いた順に並ぶので、
// 目印が届いた時点で、それより前に配られた知らせは全部届いている（届いていなければ、来ないものと決まる）。
// 目印は channels の知らせ（ConversationID に番号を入れた、message_changed とは別の種類）で、
// 入っていない人・別のワークスペースの人にも、つながっている全員に Broadcast で届く。
func edxSettle(t *testing.T, e memEnv, clients ...*edxWS) map[*edxWS][]edxEvent {
	t.Helper()
	marker := -atomic.AddInt64(&edxMarkerSeq, 1)
	e.hub.Broadcast(realtime.Event{Type: realtime.TypeChannels, ConversationID: marker})
	seen := map[*edxWS][]edxEvent{}
	for _, c := range clients {
		until := testwait.After() // 見切り（合否ではない）
	wait:
		for {
			select {
			case ev := <-c.msgs:
				if ev.Type == realtime.TypeChannels && ev.ConversationID == marker {
					break wait
				}
				if ev.Type == realtime.TypeMessageChanged {
					seen[c] = append(seen[c], ev)
				}
			case <-c.done:
				t.Fatalf("%s: 目印を待っている間に線が閉じられました", c.name)
			case <-until:
				t.Fatalf("%s: 目印が見切り（%v。合否ではない）まで届きません", c.name, testwait.GiveUp)
			}
		}
	}
	return seen
}

// edxWantNone は、目印が全員に届くまでに、どの線にも message_changed が来ていないことを確かめる。
// 「目印が届いた」ことが、その線がちゃんとつながっていて、知らせを受け取れる状態だった証拠になる
// （つながっていないだけで「来なかった」ことにならない）。
func edxWantNone(t *testing.T, e memEnv, label string, clients ...*edxWS) {
	t.Helper()
	for c, got := range edxSettle(t, e, clients...) {
		t.Errorf("%s: %s に届かないはずの知らせが届いた: %+v", label, c.name, got)
	}
}

// edxFlush は、いま溜まっている message_changed を、目印が届くまで読み捨てる（sleep で待たない）。
func edxFlush(t *testing.T, e memEnv, clients ...*edxWS) {
	t.Helper()
	edxSettle(t, e, clients...)
}

type edxCast struct {
	e                                  memEnv
	owner, a, author, member, loner    memP // member は general にだけ入っている人
	outsider, otherWS, left, kicked    memP
	ownerTabs, aTabs, authorTabs       []*edxWS
	memberTab, outsiderTab, otherWSTab *edxWS
	leftTab, kickedTab                 *edxWS
}

func edxNewCast(t *testing.T) edxCast {
	t.Helper()
	e := newMemEnv(t)
	c := edxCast{e: e, owner: e.ownerP()}
	c.a = e.newPerson(t, "active")
	c.author = e.newPerson(t, "active")
	mc, mid := e.addMember(t) // ワークスペースと general にだけ入っている（pub・priv には入っていない）
	c.member = memP{mc, mid}
	c.outsider = e.newPerson(t, "none")
	c.otherWS = e.newPerson(t, "other")
	c.left = e.newPerson(t, "left")
	c.kicked = e.newPerson(t, "kicked")
	c.ownerTabs = []*edxWS{edxDial(t, e, "オーナー 1", c.owner), edxDial(t, e, "オーナー 2", c.owner)}
	c.aTabs = []*edxWS{edxDial(t, e, "a", c.a)}
	c.authorTabs = []*edxWS{edxDial(t, e, "書いた人 1", c.author), edxDial(t, e, "書いた人 2", c.author)}
	c.memberTab = edxDial(t, e, "入っていないメンバー", c.member)
	c.outsiderTab = edxDial(t, e, "ワークスペース外の人", c.outsider)
	c.otherWSTab = edxDial(t, e, "ほかのワークスペースの人", c.otherWS)
	c.leftTab = edxDial(t, e, "やめた人", c.left)
	c.kickedTab = edxDial(t, e, "キックされた人", c.kicked)
	return c
}

func (c edxCast) joined() []*edxWS {
	return append(append(append([]*edxWS{}, c.ownerTabs...), c.aTabs...), c.authorTabs...)
}

func (c edxCast) others() []*edxWS {
	return []*edxWS{c.outsiderTab, c.otherWSTab, c.leftTab, c.kickedTab}
}

// 編集・削除が成功したら、読める人の全部のタブに、番号つきで 1 つずつ届く。読めない人には届かない。
func TestEditAPINotifyReaders(t *testing.T) {
	for _, conv := range []string{"プライベート", "パブリック"} {
		t.Run(conv, func(t *testing.T) {
			c := edxNewCast(t)
			e := c.e
			cid := e.priv
			want := c.joined()
			notWant := append(c.others(), c.memberTab) // プライベートでは、入っていないメンバーにも届かない
			if conv == "パブリック" {
				cid = e.pub
				want = append(want, c.memberTab) // パブリックは、ワークスペースのメンバー全員に届く
				notWant = c.others()
			}
			m := edxSend(t, e, c.author, cid, "元の文")
			// 送信の知らせ（message）は message_changed ではないので読み飛ばされる。
			edxFlush(t, e, append(append([]*edxWS{}, want...), notWant...)...)

			// 編集。
			edxOK(t, edxEditBase(t, e, c.author, cid, m.ID, "直した文", 0), true)
			for _, l := range want {
				ev := l.next(t)
				if ev.WorkspaceID != e.wid || ev.ConversationID != cid || ev.Change == nil || *ev.Change != 1 {
					t.Errorf("%s: 編集の知らせ = %s", l.name, ev.raw)
				}
				// 中身は送らない（Q-36）：本文を含まない・キーはこの 4 つだけ。
				var keys map[string]json.RawMessage
				_ = json.Unmarshal([]byte(ev.raw), &keys)
				if len(keys) != 4 || strings.Contains(ev.raw, "直した文") {
					t.Errorf("%s: 知らせの形 = %s（type・workspace_id・conversation_id・change だけのはず）", l.name, ev.raw)
				}
			}
			// 届く人（1 つずつ受け取った）にも、届かない人にも、目印が届くまでに余分な知らせが来ていない。
			edxWantNone(t, e, "編集（届かない人・余分な知らせ）", append(append([]*edxWS{}, notWant...), want...)...)

			// オーナーが、ほかの人のメッセージを消す。
			edxNoContent(t, edxDelete(t, e, c.owner, cid, m.ID), "削除")
			for _, l := range want {
				ev := l.next(t)
				if ev.Change == nil || *ev.Change != 2 || ev.ConversationID != cid {
					t.Errorf("%s: 削除の知らせ = %s", l.name, ev.raw)
				}
			}
			edxWantNone(t, e, "削除（届かない人・余分な知らせ）", append(append([]*edxWS{}, notWant...), want...)...)
		})
	}
}

// 知らせを受けた時点で、DB に確定している（知らせを受けて changed_after で聞いたら、その変化が入っている）。
func TestEditAPINotifyAfterCommit(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	reader := e.newPerson(t, "active")
	tab := edxDial(t, e, "読み手", reader)
	m := edxSend(t, e, a, e.pub, "元")
	edxFlush(t, e, tab)

	// 編集を、会話の行の鍵で止めておく（まだ確定していない）。その間、知らせは届かない。
	h := edxNewHolder(t, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, e.pub)
	ch := h.start(t, "編集", func() *httptest.ResponseRecorder { return edxEditBase(t, e, a, e.pub, m.ID, "直した", 0) })
	edxWantNone(t, e, "確定する前", tab)
	h.commit(t)
	edxOK(t, edxRecv(t, "編集", ch), true)

	// 知らせを受けた時点で、DB に確定している：その番号の 1 つ前から聞くと、その変化が入っている。
	ev := tab.next(t)
	if ev.Change == nil || *ev.Change != 1 {
		t.Fatalf("知らせ = %s", ev.raw)
	}
	cl := edxDecodeList(t, edxChanged(t, e, reader, e.pub, *ev.Change-1))
	if len(cl.Messages) != 1 || cl.Messages[0].ID != m.ID || cl.Messages[0].ChangeSeq != *ev.Change {
		t.Errorf("知らせ（change = %d）を受けたあとの changed_after = %+v", *ev.Change, cl)
	}
}

// 変えなかったとき・断られたときは、誰にも知らせない。
func TestEditAPINotifyNoneWhenNothingChanged(t *testing.T) {
	c := edxNewCast(t)
	e := c.e
	m := edxSend(t, e, c.author, e.pub, "元の文")
	edxOK(t, edxEditBase(t, e, c.author, e.pub, m.ID, "直した文", 0), true)
	gone := edxSend(t, e, c.author, e.pub, "すぐ消す")
	edxNoContent(t, edxDelete(t, e, c.author, e.pub, gone.ID), "削除")
	// 読める人（すべてのタブ）と、読めない人。どちらにも「知らせが来ていない」を、目印で確かめる。
	all := append(c.joined(), c.memberTab)
	everyone := append(append([]*edxWS{}, all...), c.others()...)
	edxFlush(t, e, everyone...)

	// 変えなかった：同じ本文（版が古くても）・2 回目の削除（本人・オーナー）。
	edxOK(t, edxEditBase(t, e, c.author, e.pub, m.ID, "直した文", 0), false)
	edxOK(t, edxEditBase(t, e, c.author, e.pub, m.ID, " 直した文 ", 1), false)
	edxNoContent(t, edxDelete(t, e, c.author, e.pub, gone.ID), "2 回目の削除")
	edxNoContent(t, edxDelete(t, e, c.owner, e.pub, gone.ID), "オーナーの 2 回目の削除")
	edxWantNone(t, e, "変えなかった操作", everyone...)

	// 断られた：版違い・消えたあとの編集・ほかの人の編集と削除・不正な本文・ない番号・base なし。
	wsWantError(t, edxEditBase(t, e, c.author, e.pub, m.ID, "別の文", 0), http.StatusConflict, "edit_conflict")
	wsWantError(t, edxEditBase(t, e, c.author, e.pub, gone.ID, "別の文", 0), http.StatusConflict, "message_deleted")
	wsWantError(t, edxEditBase(t, e, c.a, e.pub, m.ID, "乗っ取り", 1), http.StatusForbidden, "not_allowed")
	wsWantError(t, edxDelete(t, e, c.a, e.pub, m.ID), http.StatusForbidden, "not_allowed")
	if rec := edxEditBase(t, e, c.author, e.pub, m.ID, "", 1); rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("空の本文 = %d", rec.Code)
	}
	wsWantError(t, edxEditBase(t, e, c.author, e.pub, m.ID+1000000, "x", 0), http.StatusNotFound, "message_not_found")
	if rec := edxEdit(t, e, c.author, e.pub, m.ID, map[string]any{"body": "x"}); rec.Code != http.StatusBadRequest {
		t.Errorf("base なし = %d", rec.Code)
	}
	edxWantNone(t, e, "断られた操作", everyone...)
	edxWantUntouched(t, e, "何も変わらない", e.pub, m.ID, edxRow{"直した文", true, false, 1}, 2)

	// 対：同じ会話の本当の編集（目印の代わり）は、読める人の全部のタブに届き、読めない人には届かない。
	// 「届かなかった」が、線の故障や待ち足らずでないことの確かめ。
	edxOK(t, edxEditBase(t, e, c.author, e.pub, m.ID, "もう一度直した", 1), true)
	for _, l := range all {
		if ev := l.next(t); ev.ConversationID != e.pub || ev.Change == nil || *ev.Change != 3 {
			t.Errorf("%s: 本当の編集の知らせ = %s（change 3 のはず）", l.name, ev.raw)
		}
	}
	edxWantNone(t, e, "本当の編集（読めない人・余分な知らせ）", everyone...)
}

// =====================================================================
// 全マス表（HTTP）同時：順番を決める（鍵を持つ tx。待ちは「その tx に待たされている接続」で数える）
//
// | 同時の組                        | 順                 | 結果                                                     | 根拠 |
// | 編集と削除                      | 編集が先／削除が先 | 200→204／204 のあと編集は 409 message_deleted。番号は進まない | F-13「同時」 |
// | オーナーの削除とオーナーを譲る  | 譲るが先           | 403 not_allowed・メッセージは残る                         | DB 5 ① |
// | 編集とキック                    | キックが先         | 404 not_found                                             | DB 5 ② |
// | 削除とチャンネルの削除          | 削除が先           | 410 channel_deleted                                       | DB 5 ③ |
// =====================================================================

// edxHolder は、鍵を持つ tx（lockorder.Holder）と、始めた呼び出しの返事の札。
// 始めた順に鍵を通るのは、lockorder の決まりを満たすときだけ（本体は internal/lockorder。L-85）。
type edxHolder struct {
	lk   *lockorder.Holder
	rets []<-chan struct{} // 始めた呼び出しが返ったら閉じる口（落とす前に、全部が返るのを待つ。テストが返事を受け取ったかに左右されない）
}

func edxNewHolder(t *testing.T, lockSQL string, args ...any) *edxHolder {
	t.Helper()
	ctx := context.Background()
	lk, err := lockorder.Open(ctx, testdb.URL(t), memLockPool(t))
	if err != nil {
		t.Fatal(err)
	}
	h := &edxHolder{lk: lk}
	t.Cleanup(func() { lk.Close(context.Background()) })
	if _, err := lk.Tx.Exec(ctx, lockSQL, args...); err != nil {
		h.fail(t, "鍵をかけられません: %v", err)
	}
	return h
}

// fail は、鍵を持つ tx を戻して、始めた呼び出しが全部返るのを待ってから落とす（呼び出しは t を使うので、
// 返る前に落とすと、テストが終わったあとに t を使って panic になる。L-85）。
func (h *edxHolder) fail(t *testing.T, format string, args ...any) {
	t.Helper()
	h.lk.Close(context.Background())
	lockorder.Drain(testwait.Context(t).Done(), h.rets...) // 見切り（合否ではない）まで
	t.Fatalf(format, args...)
}

// start は、呼び出しを始め、その呼び出しが鍵を待ち始めたことが見えるまで待つ。lockorder の決まりに外れたら落とす。
func (h *edxHolder) start(t *testing.T, label string, run func() *httptest.ResponseRecorder) <-chan *httptest.ResponseRecorder {
	t.Helper()
	ctx := context.Background()
	if err := h.lk.CanStart(); err != nil {
		h.fail(t, "%s: %v", label, err)
	}
	ch := make(chan *httptest.ResponseRecorder, 1)
	ret := make(chan struct{})
	h.rets = append(h.rets, ret)
	go func() {
		ch <- run()
		close(ret)
	}()
	// 合否は時間で決めない（Q-268）。待ちが見えるまでくり返し見る。見切りは止まりつづけないためだけ。
	until := time.Now().Add(testwait.GiveUp)
	for {
		seen, err := h.lk.Seen(ctx)
		if err != nil {
			h.fail(t, "%s: %v", label, err)
		}
		if seen {
			return ch
		}
		select {
		case r := <-ch:
			h.fail(t, "%s: 鍵を待つはずなのに、待たずに終わった（%d）", label, r.Code)
		default:
		}
		if time.Now().After(until) {
			h.fail(t, "%s: 鍵を待つ状態が見えないまま見切り（%v。合否ではない）に来ました", label, testwait.GiveUp)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// commit は、lockorder の決まり (b) を確かめてから、鍵を持つ tx を確定する。
func (h *edxHolder) commit(t *testing.T) {
	t.Helper()
	if err := h.lk.Commit(context.Background()); err != nil {
		h.fail(t, "鍵を持つ tx を確定できません: %v", err)
	}
}

func edxRecv(t *testing.T, label string, ch <-chan *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case r := <-ch:
		if r.Code >= 500 {
			t.Errorf("%s: %d（サーバーの失敗）: %s", label, r.Code, r.Body.String())
		}
		return r
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("%s: 見切り（%v。合否ではない）まで終わりません", label, testwait.GiveUp)
		return nil
	}
}

func TestEditAPIOrderEditAndDelete(t *testing.T) {
	for _, editFirst := range []bool{true, false} {
		name := "削除が先"
		if editFirst {
			name = "編集が先"
		}
		t.Run(name, func(t *testing.T) {
			e := newMemEnv(t)
			a := e.newPerson(t, "active")
			m := edxSend(t, e, a, e.pub, "元")
			h := edxNewHolder(t, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, e.pub)
			edit := func() *httptest.ResponseRecorder { return edxEditBase(t, e, a, e.pub, m.ID, "同時の編集", 0) }
			del := func() *httptest.ResponseRecorder { return edxDelete(t, e, a, e.pub, m.ID) }
			var chE, chD <-chan *httptest.ResponseRecorder
			if editFirst {
				chE = h.start(t, "編集", edit)
				chD = h.start(t, "削除", del)
			} else {
				chD = h.start(t, "削除", del)
				chE = h.start(t, "編集", edit)
			}
			h.commit(t)
			re, rd := edxRecv(t, "編集", chE), edxRecv(t, "削除", chD)
			edxNoContent(t, rd, "削除")
			if editFirst {
				edxOK(t, re, true)
				edxWantUntouched(t, e, "編集が先", e.pub, m.ID, edxRow{"", true, true, 2}, 2)
			} else {
				wsWantError(t, re, http.StatusConflict, "message_deleted")
				edxWantUntouched(t, e, "削除が先", e.pub, m.ID, edxRow{"", false, true, 1}, 1)
			}
		})
	}
}

func TestEditAPIOrderOwnerDeleteAndTransfer(t *testing.T) {
	e := newMemEnv(t)
	owner := e.ownerP()
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	m := edxSend(t, e, b, e.pub, "b の文")
	h := edxNewHolder(t, `SELECT 1 FROM workspaces WHERE id = $1 FOR NO KEY UPDATE`, e.wid)
	ch := h.start(t, "オーナーの削除", func() *httptest.ResponseRecorder { return edxDelete(t, e, owner, e.pub, m.ID) })
	if _, err := h.lk.Tx.Exec(context.Background(), `UPDATE workspaces SET owner_id = $1 WHERE id = $2`, a.id, e.wid); err != nil {
		t.Fatal(err)
	}
	h.commit(t)
	wsWantError(t, edxRecv(t, "オーナーの削除", ch), http.StatusForbidden, "not_allowed")
	edxWantUntouched(t, e, "譲るが先", e.pub, m.ID, edxRow{"b の文", false, false, 0}, 0)
}

func TestEditAPIOrderEditAndKick(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	m := edxSend(t, e, a, e.pub, "a の文")
	h := edxNewHolder(t, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, e.wid, a.id)
	ch := h.start(t, "編集", func() *httptest.ResponseRecorder { return edxEditBase(t, e, a, e.pub, m.ID, "キックと同時", 0) })
	h.commit(t)
	wsWantError(t, edxRecv(t, "編集", ch), http.StatusNotFound, "not_found")
	edxWantUntouched(t, e, "キックが先", e.pub, m.ID, edxRow{"a の文", false, false, 0}, 0)
}

// 本物の「同時」：編集と削除を同時に何回も。どちらが先でも、メッセージは消えていて、返事と変わった回数が合う。
func TestEditAPIRaceEditAndDelete(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	editFirst, deleteFirst := 0, 0
	for i := 0; i < memRounds; i++ {
		m := edxSend(t, e, a, e.pub, "元"+strconv.Itoa(i))
		before := edxLastChange(t, e, e.pub)
		res := memRace(t, "編集と削除", func() *httptest.ResponseRecorder {
			return edxEditBase(t, e, a, e.pub, m.ID, "同時の編集", 0)
		}, func() *httptest.ResponseRecorder {
			return edxDelete(t, e, a, e.pub, m.ID)
		})
		edxNoContent(t, res[1], "削除")
		row := edxDB(t, e, m.ID)
		if !row.Deleted || row.Body != "" {
			t.Errorf("終わったあとの行 = %+v、消えているはず", row)
		}
		switch res[0].Code {
		case http.StatusOK:
			editFirst++
			if got := edxLastChange(t, e, e.pub); got != before+2 || row.ChangeSeq != before+2 {
				t.Errorf("編集が先: last_change = %d・change_seq = %d、ほしいのは %d", got, row.ChangeSeq, before+2)
			}
		case http.StatusConflict:
			deleteFirst++
			if got := edxLastChange(t, e, e.pub); got != before+1 || row.ChangeSeq != before+1 {
				t.Errorf("削除が先: last_change = %d・change_seq = %d、ほしいのは %d（断られた編集で進めない）", got, row.ChangeSeq, before+1)
			}
			wsWantError(t, res[0], http.StatusConflict, "message_deleted")
		default:
			t.Errorf("編集のステータス = %d（%s）、ほしいのは 200 か 409", res[0].Code, res[0].Body.String())
		}
	}
	t.Logf("編集が先 = %d 回・削除が先 = %d 回", editFirst, deleteFirst)
}

// 本物の「同時」：チャンネルの削除と、編集・削除。結果は、成功か 410 channel_deleted だけ。
func TestEditAPIRaceChannelDelete(t *testing.T) {
	base := newMemEnv(t)
	for i := 0; i < memRounds; i++ {
		e := base.fresh(t)
		a := e.newPerson(t, "active")
		m1 := edxSend(t, e, a, e.pub, "1")
		m2 := edxSend(t, e, a, e.pub, "2")
		res := memRace(t, "チャンネルの削除と編集・削除", func() *httptest.ResponseRecorder {
			return edxEditBase(t, e, a, e.pub, m1.ID, "同時", 0)
		}, func() *httptest.ResponseRecorder {
			return edxDelete(t, e, a, e.pub, m2.ID)
		}, func() *httptest.ResponseRecorder {
			return e.act(t, e.c, e.pub, "delete", nil)
		})
		if res[0].Code != http.StatusOK && res[0].Code != http.StatusGone {
			t.Errorf("編集 = %d（%s）、ほしいのは 200 か 410", res[0].Code, res[0].Body.String())
		}
		if res[1].Code != http.StatusNoContent && res[1].Code != http.StatusGone {
			t.Errorf("削除 = %d（%s）、ほしいのは 204 か 410", res[1].Code, res[1].Body.String())
		}
		if res[2].Code != http.StatusNoContent {
			t.Errorf("チャンネルの削除 = %d", res[2].Code)
		}
		wsWantError(t, edxEditBase(t, e, a, e.pub, m1.ID, "あとから", 0), http.StatusGone, "channel_deleted")
	}
}
