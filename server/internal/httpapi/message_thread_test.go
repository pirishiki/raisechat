package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// かたまり 8（スレッド・返信）の受け口のテスト。根拠は設計書だけ：
//   機能定義書 F-14・F-13・F-11・2.1、DB 設計書の messages と「5. 同時に起きたときの決まり」、要件定義書 Q-113〜Q-122、
//   呼び出しの形の約束（thread-contract.md の「サーバー（HTTP）」）。
// 作った側のプログラム（httpapi/message.go）は読まずに書いている。
//
// newMemEnv・memP・newPerson・addMember・send・read・edxSend・edxDelete・edxEditBase・edxDB・edxLastChange・edxDial・edxWS・edxEvent・
// edxMarkerSeq・rawMessages・wsWantError・wsNoStore・wsCount・call・msgPath・edxPath・expectHeader は、同じパッケージの既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう thx で始める。
//
// =====================================================================
// 全マス表（HTTP）
//
// | 呼び出し                         | 状況                                              | 結果                                                                                       | テスト |
// | POST messages                    | parent_id なし・null                              | 本流として 201。返事の message に parent_id: null・reply_count: 0・last_reply_at: null       | TestThreadAPIReplySendAndShape・TestThreadAPIParentIDForms |
// | POST messages                    | parent_id が 1 以上の整数・親は生きている          | 返信として 201。2 回目の同じ合言葉は 200 で同じ返事                                         | TestThreadAPIReplySendAndShape |
// | POST messages                    | parent_id が 0・-1・1.5・"1"・true・配列・オブジェクト・桁あふれ | 400 bad_request。何も入らない・知らせもない                                | TestThreadAPIParentIDForms・TestThreadAPINotify |
// | POST messages                    | 返信先がない・ほかの会話のメッセージ              | 404 parent_not_found と決まりの文                                                           | TestThreadAPIRefusals |
// | POST messages                    | 返信先が返信                                      | 422 parent_is_reply と決まりの文                                                            | TestThreadAPIRefusals |
// | POST messages                    | 返信先が消えていて返信 0 件／返信が残っている      | 409 parent_deleted と決まりの文／201                                                        | TestThreadAPIRefusals |
// | POST messages                    | 同じ合言葉で返信先だけ違う                         | 409 client_key_mismatch                                                                     | TestThreadAPIRefusals |
// | POST messages                    | 本文が空・返信先もない                             | 422 validation（本文の断りが先）                                                            | TestThreadAPIRefusals |
// | POST messages                    | 入っていないパブリック／入っていないプライベート   | 403 not_joined／404 not_found                                                               | TestThreadAPIRepliesAccess |
// | GET .../messages/{id}/replies    | 生きた親・消されて返信あり・消されて返信 0 件      | 200・{parent, messages, has_older, has_newer, last_change}                                  | TestThreadAPIRepliesRead |
// | GET .../replies                  | 返信・ない番号・ほかの会話                         | 404 message_not_found                                                                       | TestThreadAPIRepliesRead |
// | GET .../replies                  | before・after の 2 つ付け・同じ名前 2 つ・文字      | 400 bad_request                                                                             | TestThreadAPIRepliesRead |
// | GET .../replies                  | 50 件ずつ                                          | 新しい 50 件・before で古い分・after で新しい分                                            | TestThreadAPIRepliesPaging |
// | GET .../replies                  | 入っていないパブリック／プライベート／外の人／ログインなし／人が変わった | 200／404／404／401／409 user_changed                                  | TestThreadAPIRepliesAccess |
// | GET .../messages                 | 返信が入っている                                   | 本流の一覧に返信は出ない                                                                    | TestThreadAPIMainlineAndChanges |
// | GET .../messages?changed_after   | 返信の追加・編集・削除のあと                       | 親が数つきで出る・消された返信が parent_id つきで出る                                       | TestThreadAPIMainlineAndChanges |
// | 知らせ                           | 返信 201／同じ合言葉 200／消す／直す               | 読める全タブに message_changed 1 つずつ。message は来ない                                  | TestThreadAPINotify |
// | 知らせ                           | 断られた返信                                       | 誰にも来ない                                                                                | TestThreadAPINotify |
// | 知らせ（対照）                   | 本流の送信                                         | message だけ来る（message_changed は来ない）                                                | TestThreadAPINotify |
// =====================================================================

// 画面に出す文（呼び出しの形の約束）。
const (
	thxMsgParentNotFound = "返信先のメッセージが見つかりません。送れませんでした。"
	thxMsgParentIsReply  = "このメッセージには返信できません。送れませんでした。"
	thxMsgParentDeleted  = "返信先のメッセージは削除されました。送れませんでした。"
)

// 本流の送信の知らせの type（返信では、この知らせは届かない）。
const thxTypeMessage = "message"

// --- 返事の形 ---

type thxMsg struct {
	ID          int64   `json:"id"`
	Seq         int64   `json:"seq"`
	Body        string  `json:"body"`
	Deleted     bool    `json:"deleted"`
	ChangeSeq   int64   `json:"change_seq"`
	ParentID    *int64  `json:"parent_id"`
	ReplyCount  *int    `json:"reply_count"`
	LastReplyAt *string `json:"last_reply_at"`
	CreatedAt   string  `json:"created_at"`
	ClientKey   string  `json:"client_key"`
}

type thxSendBody struct {
	Message thxMsg `json:"message"`
}

type thxThread struct {
	Parent     thxMsg   `json:"parent"`
	Messages   []thxMsg `json:"messages"`
	HasOlder   *bool    `json:"has_older"`
	HasNewer   *bool    `json:"has_newer"`
	LastChange *int64   `json:"last_change"`
}

type thxList struct {
	Messages   []thxMsg `json:"messages"`
	HasMore    bool     `json:"has_more"`
	LastChange *int64   `json:"last_change"`
}

// --- 呼び出し ---

func thxPostRaw(t *testing.T, e memEnv, p memP, conv int64, raw string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""), raw, p.c, nil)
}

func thxReply(t *testing.T, e memEnv, p memP, conv, parent int64, body, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""),
		map[string]any{"body": body, "client_key": key, "parent_id": parent}, p.c, nil)
}

func thxDecodeSend(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int) thxMsg {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("ステータス = %d、ほしいのは %d（中身: %s）", rec.Code, wantStatus, rec.Body.String())
	}
	wsNoStore(t, rec, "送る返事")
	var b thxSendBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Message
}

// thxMain は、本流に送って（201）、返ったメッセージを返す。
func thxMain(t *testing.T, e memEnv, p memP, conv int64, body string) thxMsg {
	t.Helper()
	return thxDecodeSend(t, e.send(t, p.c, conv, body), http.StatusCreated)
}

// thxMustReply は、返信して（201）、返ったメッセージを返す。
func thxMustReply(t *testing.T, e memEnv, p memP, conv, parent int64, body string) thxMsg {
	t.Helper()
	return thxDecodeSend(t, thxReply(t, e, p, conv, parent, body, wsKey(t)), http.StatusCreated)
}

func thxRepliesPath(e memEnv, conv, parent int64, query string) string {
	p := edxPath(e, conv, "/"+itoa(parent)+"/replies")
	if query != "" {
		p += "?" + query
	}
	return p
}

func thxRead(t *testing.T, e memEnv, p memP, conv, parent int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, thxRepliesPath(e, conv, parent, query), nil, p.c, nil)
}

func thxDecodeThread(t *testing.T, rec *httptest.ResponseRecorder) thxThread {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("スレッドを読むステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "スレッドの返事")
	var b thxThread
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	if b.HasOlder == nil || b.HasNewer == nil || b.LastChange == nil {
		t.Fatalf("返事に has_older・has_newer・last_change のどれかがありません: %s", rec.Body.String())
	}
	return b
}

func thxChanged(t *testing.T, e memEnv, p memP, conv, after int64) thxList {
	t.Helper()
	rec := edxChanged(t, e, p, conv, after)
	if rec.Code != http.StatusOK {
		t.Fatalf("changed_after のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var l thxList
	if err := json.Unmarshal(rec.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	return l
}

func thxRows(t *testing.T, e memEnv, conv int64) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, conv)
}

func thxFind(msgs []thxMsg, id int64) (thxMsg, bool) {
	for _, m := range msgs {
		if m.ID == id {
			return m, true
		}
	}
	return thxMsg{}, false
}

func thxWantError(t *testing.T, rec *httptest.ResponseRecorder, label string, status int, code, msg string) {
	t.Helper()
	if rec.Code != status {
		t.Errorf("%s: ステータス = %d、ほしいのは %d（中身: %s）", label, rec.Code, status, rec.Body.String())
		return
	}
	er := decodeError(t, rec)
	if er.Code != code {
		t.Errorf("%s: code = %q、ほしいのは %q", label, er.Code, code)
	}
	if msg != "" && er.Message != msg {
		t.Errorf("%s: message = %q、ほしいのは %q（一字一句）", label, er.Message, msg)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s: Cache-Control = %q、ほしいのは no-store", label, got)
	}
}

// --- 返信を送る：成功と返事の形 ---

func TestThreadAPIReplySendAndShape(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	// 本流のメッセージの形：parent_id は null、reply_count は 0、last_reply_at は null（項目そのものがある）。
	first := e.send(t, a.c, e.pub, "親の文")
	parent := thxDecodeSend(t, first, http.StatusCreated)
	for _, want := range []string{`"parent_id":null`, `"reply_count":0`, `"last_reply_at":null`} {
		if !strings.Contains(first.Body.String(), want) {
			t.Errorf("本流の送信の返事に %s がありません: %s", want, first.Body.String())
		}
	}
	if parent.ParentID != nil {
		t.Errorf("本流の parent_id = %v、null のはず", *parent.ParentID)
	}

	// 返信（201）。
	key := wsKey(t)
	rec := thxReply(t, e, b, e.pub, parent.ID, "返信の文", key)
	reply := thxDecodeSend(t, rec, http.StatusCreated)
	if reply.ParentID == nil || *reply.ParentID != parent.ID || reply.Body != "返信の文" || reply.Seq != 2 || reply.ID == parent.ID {
		t.Errorf("返信 = %+v", reply)
	}
	if reply.ClientKey != key {
		t.Errorf("返信の返事の client_key = %q、ほしいのは %q", reply.ClientKey, key)
	}
	if !strings.Contains(rec.Body.String(), `"parent_id":`+itoa(parent.ID)) || !strings.Contains(rec.Body.String(), `"reply_count":0`) ||
		!strings.Contains(rec.Body.String(), `"last_reply_at":null`) {
		t.Errorf("返信の返事の形 = %s", rec.Body.String())
	}
	if n := thxRows(t, e, e.pub); n != 2 {
		t.Errorf("行 = %d、2 のはず", n)
	}

	// 同じ合言葉の 2 回目：200 で同じ返事。行も数も増えない。
	again := thxReply(t, e, b, e.pub, parent.ID, "返信の文", key)
	if again.Code != http.StatusOK {
		t.Fatalf("2 回目 = %d（%s）、200 のはず", again.Code, again.Body.String())
	}
	wsNoStore(t, again, "2 回目の返事")
	if again.Body.String() != rec.Body.String() {
		t.Errorf("2 回目の返事 = %s、1 回目は %s（同じ中身のはず）", again.Body.String(), rec.Body.String())
	}
	if n := thxRows(t, e, e.pub); n != 2 {
		t.Errorf("2 回目のあとの行 = %d、2 のはず", n)
	}

	// 本流の一覧：返信は出ない。親には reply_count・last_reply_at が付く。
	list := e.read(t, a.c, e.pub)
	msgs := rawMessages(t, list.Body.Bytes())
	if len(msgs) != 1 {
		t.Fatalf("本流の一覧 = %d 件（%s）、親の 1 件だけのはず", len(msgs), list.Body.String())
	}
	for _, k := range []string{"parent_id", "reply_count", "last_reply_at"} {
		if _, ok := msgs[0][k]; !ok {
			t.Errorf("本流の一覧のメッセージに %s の項目がありません: %s", k, list.Body.String())
		}
	}
	var shown thxList
	if err := json.Unmarshal(list.Body.Bytes(), &shown); err != nil {
		t.Fatal(err)
	}
	m := shown.Messages[0]
	if m.ID != parent.ID || m.ParentID != nil || m.ReplyCount == nil || *m.ReplyCount != 1 || m.LastReplyAt == nil {
		t.Fatalf("一覧の親 = %+v", m)
	}
	// last_reply_at は、最後の返信を書いた時刻。
	got, err := time.Parse(time.RFC3339, *m.LastReplyAt)
	if err != nil {
		t.Fatalf("last_reply_at = %q は RFC 3339 ではありません: %v", *m.LastReplyAt, err)
	}
	want, err := time.Parse(time.RFC3339, reply.CreatedAt)
	if err != nil || !got.Equal(want) {
		t.Errorf("last_reply_at = %v、ほしいのは返信の created_at %v（%v）", got, want, err)
	}

	// 1 つ読む：返信は parent_id つき・数 0、親は数 1。
	rr := edxGet(t, e, a, e.pub, reply.ID)
	var one thxSendBody
	if rr.Code != http.StatusOK {
		t.Fatalf("返信を 1 つ読む = %d（%s）", rr.Code, rr.Body.String())
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &one); err != nil || one.Message.ParentID == nil || *one.Message.ParentID != parent.ID {
		t.Errorf("返信を 1 つ読む = %s", rr.Body.String())
	}
	pr := edxGet(t, e, a, e.pub, parent.ID)
	one = thxSendBody{}
	if err := json.Unmarshal(pr.Body.Bytes(), &one); err != nil || one.Message.ReplyCount == nil || *one.Message.ReplyCount != 1 || one.Message.LastReplyAt == nil {
		t.Errorf("親を 1 つ読む = %s", pr.Body.String())
	}
}

// --- parent_id の形の検査 ---

func TestThreadAPIParentIDForms(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	parent := thxMain(t, e, a, e.pub, "親")
	rowsBefore := thxRows(t, e, e.pub)
	lastChangeBefore := edxLastChange(t, e, e.pub)

	bad := []struct{ name, parentJSON string }{
		{"0", `0`},
		{"-1", `-1`},
		{"1.5", `1.5`},
		{"文字の数", `"` + itoa(parent.ID) + `"`},
		{"文字の 1", `"1"`},
		{"true", `true`},
		{"false", `false`},
		{"配列", `[` + itoa(parent.ID) + `]`},
		{"オブジェクト", `{"id":1}`},
		{"桁あふれ", `99999999999999999999`},
		{"-0", `-0`},
	}
	for _, tc := range bad {
		t.Run("400："+tc.name, func(t *testing.T) {
			raw := `{"body":"返信","client_key":"` + wsKey(t) + `","parent_id":` + tc.parentJSON + `}`
			wsWantError(t, thxPostRaw(t, e, a, e.pub, raw), http.StatusBadRequest, "bad_request")
		})
	}
	if n := thxRows(t, e, e.pub); n != rowsBefore {
		t.Errorf("400 のあとの行 = %d、%d のはず（何も入らない）", n, rowsBefore)
	}
	if n := edxLastChange(t, e, e.pub); n != lastChangeBefore {
		t.Errorf("400 のあとの last_change = %d、%d のはず", n, lastChangeBefore)
	}

	// null・なし：本流として送れる。
	for _, tc := range []struct{ name, extra string }{{"null", `,"parent_id":null`}, {"なし", ``}} {
		t.Run("本流："+tc.name, func(t *testing.T) {
			raw := `{"body":"本流 ` + tc.name + `","client_key":"` + wsKey(t) + `"` + tc.extra + `}`
			rec := thxPostRaw(t, e, a, e.pub, raw)
			m := thxDecodeSend(t, rec, http.StatusCreated)
			if m.ParentID != nil {
				t.Errorf("parent_id = %d、null のはず", *m.ParentID)
			}
			if !strings.Contains(rec.Body.String(), `"parent_id":null`) {
				t.Errorf("返事に parent_id: null がありません: %s", rec.Body.String())
			}
		})
	}
	// 本流として入った：返信にはなっていない。
	if got := thxChanged(t, e, a, e.pub, 0); len(got.Messages) != 0 {
		t.Errorf("本流の送信なのに、変わったものが出ている: %+v", got.Messages)
	}

	// 1 以上の整数：返信になる。
	rec := thxPostRaw(t, e, a, e.pub, `{"body":"返信","client_key":"`+wsKey(t)+`","parent_id":`+itoa(parent.ID)+`}`)
	if m := thxDecodeSend(t, rec, http.StatusCreated); m.ParentID == nil || *m.ParentID != parent.ID {
		t.Errorf("返信 = %+v", m)
	}
	// 桁は大きいが整数の形：形は正しいので 400 ではなく、見つからない（404）。
	wsWantError(t, thxPostRaw(t, e, a, e.pub, `{"body":"返信","client_key":"`+wsKey(t)+`","parent_id":9000000000000000}`),
		http.StatusNotFound, "parent_not_found")
}

// --- 3 つの断り・合言葉の食い違い・本文の断りが先 ---

func TestThreadAPIRefusals(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	live := thxMain(t, e, a, e.pub, "生きている親")
	reply := thxMustReply(t, e, b, e.pub, live.ID, "返信")
	foreign := thxMain(t, e, a, e.priv, "ほかの会話の親") // priv にも入っている人が、pub のメッセージ番号で
	lone := thxMain(t, e, a, e.pub, "返信 0 件のまま消す親")
	edxNoContent(t, edxDelete(t, e, a, e.pub, lone.ID), "返信 0 件の親の削除")
	withReplies := thxMain(t, e, a, e.pub, "返信つきで消す親")
	thxMustReply(t, e, b, e.pub, withReplies.ID, "残る返信")
	edxNoContent(t, edxDelete(t, e, a, e.pub, withReplies.ID), "返信つきの親の削除")

	before := thxRows(t, e, e.pub)
	beforePriv := thxRows(t, e, e.priv)
	lastChange := edxLastChange(t, e, e.pub)

	// 404 parent_not_found：ない番号・ほかの会話のメッセージ（番号は pub のものを priv の会話で、priv のものを pub の会話で）。
	notFound := []struct {
		name   string
		conv   int64
		parent int64
	}{
		{"ない番号", e.pub, live.ID + 1000000},
		{"ほかの会話（priv のものを pub で）", e.pub, foreign.ID},
		{"ほかの会話（pub のものを priv で）", e.priv, live.ID},
	}
	for _, tc := range notFound {
		thxWantError(t, thxReply(t, e, a, tc.conv, tc.parent, "返信", wsKey(t)), tc.name, http.StatusNotFound, "parent_not_found", thxMsgParentNotFound)
	}
	// 422 parent_is_reply。
	thxWantError(t, thxReply(t, e, a, e.pub, reply.ID, "返信への返信", wsKey(t)), "返信への返信", http.StatusUnprocessableEntity, "parent_is_reply", thxMsgParentIsReply)
	// 409 parent_deleted：消えていて、消されていない返信が 0 件。
	thxWantError(t, thxReply(t, e, a, e.pub, lone.ID, "遅れた返信", wsKey(t)), "消えた親", http.StatusConflict, "parent_deleted", thxMsgParentDeleted)

	// 本文の断りが先：返信先がなくても、本文が空なら 422 validation。
	rec := thxReply(t, e, a, e.pub, live.ID+1000000, "", wsKey(t))
	er := wsWantError(t, rec, http.StatusUnprocessableEntity, "validation")
	if er.Fields["body"] != edxMsgEmpty {
		t.Errorf("fields.body = %q、ほしいのは %q", er.Fields["body"], edxMsgEmpty)
	}
	thxWantError(t, thxReply(t, e, a, e.pub, lone.ID, strings.Repeat("あ", 4001), wsKey(t)), "長すぎて親も消えている", http.StatusUnprocessableEntity, "validation", "")

	if n := thxRows(t, e, e.pub); n != before {
		t.Errorf("断られたあとの行（pub）= %d、%d のはず", n, before)
	}
	if n := thxRows(t, e, e.priv); n != beforePriv {
		t.Errorf("断られたあとの行（priv）= %d、%d のはず", n, beforePriv)
	}
	if n := edxLastChange(t, e, e.pub); n != lastChange {
		t.Errorf("断られたあとの last_change = %d、%d のはず", n, lastChange)
	}

	// 返信が残っている消された親には、書ける（201）。
	m := thxMustReply(t, e, a, e.pub, withReplies.ID, "続きの返信")
	if m.ParentID == nil || *m.ParentID != withReplies.ID {
		t.Errorf("返信 = %+v", m)
	}

	// 同じ合言葉で、返信先だけ違う（Q-122）：409 client_key_mismatch。2 つ目の親には何も入らない。
	key := wsKey(t)
	if rec := thxReply(t, e, a, e.pub, live.ID, "同じ文", key); rec.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", rec.Code, rec.Body.String())
	}
	rows := thxRows(t, e, e.pub)
	wsWantError(t, thxReply(t, e, a, e.pub, withReplies.ID, "同じ文", key), http.StatusConflict, "client_key_mismatch")
	if n := thxRows(t, e, e.pub); n != rows {
		t.Errorf("食い違いの断りのあとの行 = %d、%d のはず", n, rows)
	}
	// 前は本流・今は返信：同じ合言葉・同じ本文でも、返信先が違う（なし → 親）ので 409。
	mainKey := wsKey(t)
	mainRec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), map[string]string{"body": "同じ文 2", "client_key": mainKey}, a.c, nil)
	if mainRec.Code != http.StatusCreated {
		t.Fatalf("本流の送信 = %d（%s）", mainRec.Code, mainRec.Body.String())
	}
	rows = thxRows(t, e, e.pub)
	wsWantError(t, thxReply(t, e, a, e.pub, live.ID, "同じ文 2", mainKey), http.StatusConflict, "client_key_mismatch")
	// 前は返信・今は本流：同じく 409。
	replyKey := wsKey(t)
	if rec := thxReply(t, e, a, e.pub, live.ID, "同じ文 3", replyKey); rec.Code != http.StatusCreated {
		t.Fatalf("返信 = %d（%s）", rec.Code, rec.Body.String())
	}
	rows = thxRows(t, e, e.pub)
	wsWantError(t, call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""), map[string]string{"body": "同じ文 3", "client_key": replyKey}, a.c, nil),
		http.StatusConflict, "client_key_mismatch")
	if n := thxRows(t, e, e.pub); n != rows {
		t.Errorf("食い違いの断りのあとの行 = %d、%d のはず", n, rows)
	}
}

// --- スレッドを読む ---

func TestThreadAPIRepliesRead(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	// 生きた親・返信 2 件。
	parent := thxMain(t, e, a, e.pub, "親の文")
	r1 := thxMustReply(t, e, a, e.pub, parent.ID, "返信 1")
	r2 := thxMustReply(t, e, b, e.pub, parent.ID, "返信 2")
	rec := thxRead(t, e, b, e.pub, parent.ID, "")
	th := thxDecodeThread(t, rec)
	if th.Parent.ID != parent.ID || th.Parent.Body != "親の文" || th.Parent.Deleted || th.Parent.ReplyCount == nil || *th.Parent.ReplyCount != 2 || th.Parent.LastReplyAt == nil {
		t.Errorf("親 = %+v", th.Parent)
	}
	if len(th.Messages) != 2 || th.Messages[0].ID != r1.ID || th.Messages[1].ID != r2.ID {
		t.Errorf("返信 = %+v、古いものが先の 2 件のはず", th.Messages)
	}
	if *th.HasOlder || *th.HasNewer {
		t.Errorf("has_older = %v・has_newer = %v、どちらも false のはず", *th.HasOlder, *th.HasNewer)
	}
	if *th.LastChange != int64(edxLastChange(t, e, e.pub)) {
		t.Errorf("last_change = %d、会話の last_change は %d", *th.LastChange, edxLastChange(t, e, e.pub))
	}
	for _, m := range th.Messages {
		if m.ParentID == nil || *m.ParentID != parent.ID {
			t.Errorf("返信の parent_id = %v", m.ParentID)
		}
	}
	// 自分の返信にだけ client_key が付く。
	for _, m := range th.Messages {
		if m.ID == r1.ID && m.ClientKey != "" {
			t.Errorf("b が見ると、a の返信に合言葉が付いている: %q", m.ClientKey)
		}
		if m.ID == r2.ID && m.ClientKey == "" {
			t.Errorf("b が見ると、自分の返信に合言葉が付いていない")
		}
	}

	// 返信が 0 件の生きた親：messages は [] （null でない）。
	empty := thxMain(t, e, a, e.pub, "返信のない親")
	rec = thxRead(t, e, a, e.pub, empty.ID, "")
	if !strings.Contains(rec.Body.String(), `"messages":[]`) {
		t.Errorf("0 件のときの中身 = %s、\"messages\":[] のはず", rec.Body.String())
	}
	if th := thxDecodeThread(t, rec); th.Parent.ReplyCount == nil || *th.Parent.ReplyCount != 0 || th.Parent.LastReplyAt != nil {
		t.Errorf("親 = %+v", th.Parent)
	}

	// 消されて返信あり：Deleted・本文は空・数つき・返信は残る。
	edxNoContent(t, edxDelete(t, e, a, e.pub, parent.ID), "親の削除")
	th = thxDecodeThread(t, thxRead(t, e, b, e.pub, parent.ID, ""))
	if !th.Parent.Deleted || th.Parent.Body != "" || th.Parent.ReplyCount == nil || *th.Parent.ReplyCount != 2 || len(th.Messages) != 2 {
		t.Errorf("消された親 = %+v・返信 %d 件", th.Parent, len(th.Messages))
	}
	// 返信を全部消す → 消されて返信 0 件：失敗にせず、200・Deleted・数 0・messages は []。
	edxNoContent(t, edxDelete(t, e, a, e.pub, r1.ID), "返信 1 の削除")
	edxNoContent(t, edxDelete(t, e, b, e.pub, r2.ID), "返信 2 の削除")
	rec = thxRead(t, e, b, e.pub, parent.ID, "")
	if !strings.Contains(rec.Body.String(), `"messages":[]`) {
		t.Errorf("返信 0 件で消された親のスレッド = %s", rec.Body.String())
	}
	if th := thxDecodeThread(t, rec); !th.Parent.Deleted || th.Parent.ReplyCount == nil || *th.Parent.ReplyCount != 0 || th.Parent.LastReplyAt != nil || len(th.Messages) != 0 {
		t.Errorf("返信 0 件で消された親 = %+v", th.Parent)
	}

	// 404：ない番号・返信・ほかの会話のメッセージ。
	other := thxMain(t, e, a, e.priv, "priv の親")
	live := thxMain(t, e, a, e.pub, "もう 1 つの親")
	liveReply := thxMustReply(t, e, a, e.pub, live.ID, "返信")
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"ない番号":     thxRead(t, e, a, e.pub, live.ID+1000000, ""),
		"返信":       thxRead(t, e, a, e.pub, liveReply.ID, ""),
		"ほかの会話":    thxRead(t, e, a, e.pub, other.ID, ""),
		"ほかの会話（逆）": thxRead(t, e, a, e.priv, live.ID, ""),
	} {
		wsWantError(t, rec, http.StatusNotFound, "message_not_found")
		_ = name
	}

	// 検索の書き方：before と after の両方・同じ名前 2 つ・数でない → 400。
	for _, q := range []string{"before=5&after=1", "after=0&before=1", "before=1&before=2", "after=1&after=2", "before=abc", "after=abc"} {
		t.Run(q, func(t *testing.T) {
			wsWantError(t, thxRead(t, e, a, e.pub, live.ID, q), http.StatusBadRequest, "bad_request")
		})
	}
	// 境目の正しい書き方は通る。
	for _, q := range []string{"before=" + itoa(liveReply.Seq+1), "after=0"} {
		if rec := thxRead(t, e, a, e.pub, live.ID, q); rec.Code != http.StatusOK {
			t.Errorf("%s = %d（%s）、200 のはず", q, rec.Code, rec.Body.String())
		}
	}
}

func TestThreadAPIRepliesPaging(t *testing.T) {
	e := newMemEnvNoLimits(t)
	a := e.newPerson(t, "active")
	parent := thxMain(t, e, a, e.pub, "親")
	noise := thxMain(t, e, a, e.pub, "ほかの親")
	var ids []int64
	for i := 1; i <= 60; i++ {
		ids = append(ids, thxMustReply(t, e, a, e.pub, parent.ID, "返信 "+strconv.Itoa(i)).ID)
		if i%20 == 0 {
			thxMustReply(t, e, a, e.pub, noise.ID, "ほかの親への返信")
			thxMain(t, e, a, e.pub, "本流のおしゃべり")
		}
	}
	wantIDs := func(label string, got []thxMsg, from, to int) {
		t.Helper()
		if len(got) != to-from+1 {
			t.Errorf("%s: 件数 = %d、ほしいのは %d", label, len(got), to-from+1)
			return
		}
		for i, m := range got {
			if m.ID != ids[from-1+i] {
				t.Errorf("%s: %d 番目 = %d、ほしいのは返信 %d", label, i, m.ID, from+i)
				return
			}
		}
	}
	p1 := thxDecodeThread(t, thxRead(t, e, a, e.pub, parent.ID, ""))
	wantIDs("新しい分", p1.Messages, 11, 60)
	if !*p1.HasOlder || *p1.HasNewer || p1.Parent.ReplyCount == nil || *p1.Parent.ReplyCount != 60 {
		t.Errorf("新しい分: has_older = %v・has_newer = %v・親 = %+v", *p1.HasOlder, *p1.HasNewer, p1.Parent)
	}
	p2 := thxDecodeThread(t, thxRead(t, e, a, e.pub, parent.ID, "before="+itoa(p1.Messages[0].Seq)))
	wantIDs("before", p2.Messages, 1, 10)
	if *p2.HasOlder {
		t.Error("before: 一番古いところまで読んだのに has_older が true")
	}
	a1 := thxDecodeThread(t, thxRead(t, e, a, e.pub, parent.ID, "after=0"))
	wantIDs("after=0", a1.Messages, 1, 50)
	if !*a1.HasNewer {
		t.Error("after=0: 先があるのに has_newer が false")
	}
	a2 := thxDecodeThread(t, thxRead(t, e, a, e.pub, parent.ID, "after="+itoa(a1.Messages[49].Seq)))
	wantIDs("after=50 件目", a2.Messages, 51, 60)
	if *a2.HasNewer {
		t.Error("after: 一番新しいところまで読んだのに has_newer が true")
	}
}

// --- 入っていない人・外の人・ログインなし・人が変わった ---

func TestThreadAPIRepliesAccess(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	memberC, memberID := e.addMember(t) // ワークスペースと general にだけ入っている（pub・priv には入っていない）
	member := memP{memberC, memberID}
	outside := e.newPerson(t, "none")
	left := e.newPerson(t, "left")

	pubParent := thxMain(t, e, a, e.pub, "pub の親")
	thxMustReply(t, e, a, e.pub, pubParent.ID, "pub の返信")
	privParent := thxMain(t, e, a, e.priv, "priv の親")
	thxMustReply(t, e, a, e.priv, privParent.ID, "priv の返信")
	rows, rowsPriv := thxRows(t, e, e.pub), thxRows(t, e, e.priv)

	// 入っていないパブリック：スレッドは読める（200）が、返信は 403 not_joined。
	th := thxDecodeThread(t, thxRead(t, e, member, e.pub, pubParent.ID, ""))
	if len(th.Messages) != 1 || th.Parent.ID != pubParent.ID {
		t.Errorf("入っていないパブリックのスレッド = %+v", th)
	}
	wsWantError(t, thxReply(t, e, member, e.pub, pubParent.ID, "入れてください", wsKey(t)), http.StatusForbidden, "not_joined")
	// 入っていないプライベート：読むのも書くのも 404 not_found。
	wsWantError(t, thxRead(t, e, member, e.priv, privParent.ID, ""), http.StatusNotFound, "not_found")
	wsWantError(t, thxReply(t, e, member, e.priv, privParent.ID, "入れない", wsKey(t)), http.StatusNotFound, "not_found")
	// ワークスペースの外の人・やめた人：どちらも 404。
	for name, p := range map[string]memP{"外の人": outside, "やめた人": left} {
		wsWantError(t, thxRead(t, e, p, e.pub, pubParent.ID, ""), http.StatusNotFound, "not_found")
		wsWantError(t, thxReply(t, e, p, e.pub, pubParent.ID, "x", wsKey(t)), http.StatusNotFound, "not_found")
		_ = name
	}
	if thxRows(t, e, e.pub) != rows || thxRows(t, e, e.priv) != rowsPriv {
		t.Error("断られたのに行が増えた")
	}

	// ログインなし：401。人が変わった（C-11）：409 user_changed。
	wsWantError(t, call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, pubParent.ID, ""), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	stale := expectHeader(a.id + 1000000)
	wsWantError(t, call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, pubParent.ID, ""), nil, a.c, stale), http.StatusConflict, "user_changed")
	staleBody := call(t, e.h, http.MethodPost, msgPath(e.wid, e.pub, ""),
		map[string]any{"body": "x", "client_key": wsKey(t), "parent_id": pubParent.ID}, a.c, stale)
	wsWantError(t, staleBody, http.StatusConflict, "user_changed")
	if thxRows(t, e, e.pub) != rows {
		t.Error("人が変わっていたのに、返信が入った")
	}
}

// --- 本流の一覧・変わったものを聞く ---

func TestThreadAPIMainlineAndChanges(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")

	parent := thxMain(t, e, a, e.pub, "親")
	r1 := thxMustReply(t, e, a, e.pub, parent.ID, "返信 1")
	r2 := thxMustReply(t, e, b, e.pub, parent.ID, "返信 2")
	for i := 0; i < 3; i++ {
		thxMain(t, e, a, e.pub, "本流 "+strconv.Itoa(i))
	}
	// 本流の一覧：返信は出ない（親と本流 3 件の 4 件）。has_older も返信で狂わない。
	list := e.read(t, b.c, e.pub)
	var l thxList
	if err := json.Unmarshal(list.Body.Bytes(), &l); err != nil || len(l.Messages) != 4 {
		t.Fatalf("本流の一覧 = %s（%v）、4 件のはず", list.Body.String(), err)
	}
	for _, m := range l.Messages {
		if m.ParentID != nil {
			t.Errorf("本流の一覧に返信が入っている: %+v", m)
		}
	}
	if p, ok := thxFind(l.Messages, parent.ID); !ok || p.ReplyCount == nil || *p.ReplyCount != 2 {
		t.Errorf("本流の親 = %+v, %v（数 2）", p, ok)
	}
	for _, q := range []string{"before=" + itoa(r2.Seq+1000), "after=0"} {
		rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, q), nil, b.c, nil)
		var pl thxList
		if err := json.Unmarshal(rec.Body.Bytes(), &pl); err != nil || len(pl.Messages) != 4 {
			t.Errorf("%s の本流 = %s", q, rec.Body.String())
		}
	}

	// 返信 1 を消す・返信 2 を直す。
	edxNoContent(t, edxDelete(t, e, a, e.pub, r1.ID), "返信 1 の削除")
	edxOK(t, edxEditBase(t, e, b, e.pub, r2.ID, "返信 2 を直した", 0), true)

	cl := thxChanged(t, e, b, e.pub, 0)
	if cl.LastChange == nil || *cl.LastChange != int64(edxLastChange(t, e, e.pub)) {
		t.Fatalf("last_change = %v", cl.LastChange)
	}
	// 親：数 1・change_seq は返信 1 の削除の番号（返信 2 の編集では動かない）。
	p, ok := thxFind(cl.Messages, parent.ID)
	if !ok || p.ReplyCount == nil || *p.ReplyCount != 1 || p.ParentID != nil || p.Deleted {
		t.Errorf("変わったものの中の親 = %+v, %v（数 1）", p, ok)
	}
	// 消された返信：parent_id つき・本文は空・親と同じ番号。
	d, ok := thxFind(cl.Messages, r1.ID)
	if !ok || !d.Deleted || d.Body != "" || d.ParentID == nil || *d.ParentID != parent.ID || d.ChangeSeq != p.ChangeSeq {
		t.Errorf("消された返信 = %+v, %v（親と同じ change_seq %d）", d, ok, p.ChangeSeq)
	}
	// 直した返信：parent_id つき・今の本文・親より新しい番号。
	ed, ok := thxFind(cl.Messages, r2.ID)
	if !ok || ed.Body != "返信 2 を直した" || ed.ParentID == nil || *ed.ParentID != parent.ID || ed.ChangeSeq <= p.ChangeSeq {
		t.Errorf("直した返信 = %+v, %v", ed, ok)
	}
	// 親を消す（返信 1 件が残る）：本流に「削除されました」で残り、変わったものには数つきで出る。
	edxNoContent(t, edxDelete(t, e, a, e.pub, parent.ID), "親の削除")
	l = thxList{}
	list = e.read(t, b.c, e.pub)
	if err := json.Unmarshal(list.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	if p, ok := thxFind(l.Messages, parent.ID); !ok || !p.Deleted || p.Body != "" || p.ReplyCount == nil || *p.ReplyCount != 1 {
		t.Errorf("消されて返信ありの親（本流）= %+v, %v", p, ok)
	}
	// 最後の返信も消す：本流から消える。変わったものには、数 0・Deleted で出る。
	edxNoContent(t, edxDelete(t, e, b, e.pub, r2.ID), "最後の返信の削除")
	l = thxList{}
	list = e.read(t, b.c, e.pub)
	if err := json.Unmarshal(list.Body.Bytes(), &l); err != nil {
		t.Fatal(err)
	}
	if p, ok := thxFind(l.Messages, parent.ID); ok {
		t.Errorf("最後の返信を消したのに、親が本流に出ている: %+v", p)
	}
	cl = thxChanged(t, e, b, e.pub, 0)
	if p, ok := thxFind(cl.Messages, parent.ID); !ok || !p.Deleted || p.ReplyCount == nil || *p.ReplyCount != 0 {
		t.Errorf("変わったものの中の親 = %+v, %v（Deleted・数 0）", p, ok)
	}
	// もう返信できない。
	wsWantError(t, thxReply(t, e, a, e.pub, parent.ID, "遅れた", wsKey(t)), http.StatusConflict, "parent_deleted")
}

// --- 知らせ：message_changed で届き、message は届かない ---

// thxSettleAll は、「目印」の知らせを全員に配り、各線に目印が届くまでに来た知らせ（ping・hello・目印を除く）を全部返す。
// edxSettle は message_changed だけを返すが、ここは message が届いていないことも確かめるので、種類を問わず返す。
func thxSettleAll(t *testing.T, e memEnv, clients ...*edxWS) map[*edxWS][]edxEvent {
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
				if ev.Type == realtime.TypePing || ev.Type == realtime.TypeHello {
					continue
				}
				seen[c] = append(seen[c], ev)
			case <-c.done:
				t.Fatalf("%s: 目印を待っている間に線が閉じられました", c.name)
			case <-until:
				t.Fatalf("%s: 目印が見切り（合否ではない）まで届きません", c.name)
			}
		}
	}
	return seen
}

// thxWantOnly は、want の全員に「種類 typ・番号 change（change が負なら番号は見ない）」の知らせがちょうど 1 つだけ届き、
// そのほかの人には何も届いていないことを確かめる。
func thxWantOnly(t *testing.T, e memEnv, label, typ string, conv, change int64, want []*edxWS, none []*edxWS) {
	t.Helper()
	all := append(append([]*edxWS{}, want...), none...)
	got := thxSettleAll(t, e, all...)
	for _, c := range want {
		evs := got[c]
		if len(evs) != 1 || evs[0].Type != typ || evs[0].ConversationID != conv || evs[0].WorkspaceID != e.wid {
			t.Errorf("%s: %s の知らせ = %+v、%s が 1 つだけのはず", label, c.name, evs, typ)
			continue
		}
		if typ == realtime.TypeMessageChanged && change >= 0 && (evs[0].Change == nil || *evs[0].Change != change) {
			t.Errorf("%s: %s の知らせの番号 = %v、ほしいのは %d（%s）", label, c.name, evs[0].Change, change, evs[0].raw)
		}
	}
	for _, c := range none {
		if len(got[c]) != 0 {
			t.Errorf("%s: %s に届かないはずの知らせが届いた: %+v", label, c.name, got[c])
		}
	}
}

func TestThreadAPINotify(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	reader := e.newPerson(t, "active")
	loneC, loneID := e.addMember(t) // priv に入っていないメンバー
	lone := memP{loneC, loneID}
	outsider := e.newPerson(t, "none")

	aTab1, aTab2 := edxDial(t, e, "a の 1 つ目", a), edxDial(t, e, "a の 2 つ目", a)
	readerTab := edxDial(t, e, "読み手", reader)
	ownerTab := edxDial(t, e, "オーナー", e.ownerP())
	loneTab := edxDial(t, e, "入っていないメンバー", lone)
	outTab := edxDial(t, e, "外の人", outsider)
	joined := []*edxWS{aTab1, aTab2, readerTab, ownerTab} // priv に入っている人の全タブ
	notJoined := []*edxWS{loneTab, outTab}                // プライベートなので、入っていない人・外の人には届かない
	conv := e.priv

	// 対照：本流の送信は、message だけ届く（message_changed は届かない）。
	parent := thxMain(t, e, a, conv, "親")
	thxWantOnly(t, e, "本流の送信", thxTypeMessage, conv, -1, joined, notJoined)

	// 返信 201：読める全タブに message_changed が 1 つずつ。message は来ない。番号は、親の change_seq。
	key := wsKey(t)
	rec := thxReply(t, e, a, conv, parent.ID, "返信 1", key)
	r1 := thxDecodeSend(t, rec, http.StatusCreated)
	thxWantOnly(t, e, "返信 201", realtime.TypeMessageChanged, conv, 1, joined, notJoined)
	if got := edxDB(t, e, parent.ID).ChangeSeq; got != 1 {
		t.Errorf("親の change_seq = %d、知らせの番号 1 と同じのはず", got)
	}
	if got := edxLastChange(t, e, conv); got != 1 {
		t.Errorf("last_change = %d、1 のはず", got)
	}

	// 別の人の返信（番号 2）。
	r2 := thxMustReply(t, e, reader, conv, parent.ID, "返信 2")
	thxWantOnly(t, e, "別の人の返信", realtime.TypeMessageChanged, conv, 2, joined, notJoined)

	// 2 回目の返信（同じ合言葉・200）：もう一度 message_changed が届く。番号は今の last_change（2）。
	again := thxReply(t, e, a, conv, parent.ID, "返信 1", key)
	if m := thxDecodeSend(t, again, http.StatusOK); m.ID != r1.ID {
		t.Errorf("2 回目の返事 = %+v", m)
	}
	thxWantOnly(t, e, "返信 200（2 回目）", realtime.TypeMessageChanged, conv, 2, joined, notJoined)
	if got := edxLastChange(t, e, conv); got != 2 {
		t.Errorf("2 回目のあとの last_change = %d、2 のはず", got)
	}

	// 返信を直す（番号 3）・消す（番号 4）：どちらも message_changed。
	edxOK(t, edxEditBase(t, e, reader, conv, r2.ID, "返信 2 を直した", 0), true)
	thxWantOnly(t, e, "返信の編集", realtime.TypeMessageChanged, conv, 3, joined, notJoined)
	edxNoContent(t, edxDelete(t, e, a, conv, r1.ID), "返信の削除")
	thxWantOnly(t, e, "返信の削除", realtime.TypeMessageChanged, conv, 4, joined, notJoined)
	if got := edxDB(t, e, parent.ID).ChangeSeq; got != 4 {
		t.Errorf("返信の削除のあとの親の change_seq = %d、4 のはず", got)
	}

	// 断られた返信：誰にも届かない。
	gone := thxMain(t, e, a, conv, "すぐ消す親")
	thxWantOnly(t, e, "本流の送信（2 つ目）", thxTypeMessage, conv, -1, joined, notJoined)
	edxNoContent(t, edxDelete(t, e, a, conv, gone.ID), "親の削除")
	thxWantOnly(t, e, "親の削除", realtime.TypeMessageChanged, conv, 5, joined, notJoined)
	refused := []struct {
		name string
		rec  *httptest.ResponseRecorder
	}{
		{"返信先がない", thxReply(t, e, a, conv, parent.ID+1000000, "x", wsKey(t))},
		{"返信への返信", thxReply(t, e, a, conv, r2.ID, "x", wsKey(t))},
		{"消えた親", thxReply(t, e, a, conv, gone.ID, "x", wsKey(t))},
		{"合言葉の食い違い", thxReply(t, e, a, conv, gone.ID, "返信 1", key)},
		{"parent_id が 0", thxPostRaw(t, e, a, conv, `{"body":"x","client_key":"`+wsKey(t)+`","parent_id":0}`)},
		{"本文が空", thxReply(t, e, a, conv, parent.ID, "", wsKey(t))},
		{"入っていない人", thxReply(t, e, lone, conv, parent.ID, "x", wsKey(t))},
	}
	for _, tc := range refused {
		if tc.rec.Code < 400 || tc.rec.Code >= 500 {
			t.Errorf("%s: ステータス = %d、4xx のはず（%s）", tc.name, tc.rec.Code, tc.rec.Body.String())
		}
	}
	thxWantOnly(t, e, "断られた返信（全部）", realtime.TypeMessageChanged, conv, -1, nil, append(append([]*edxWS{}, joined...), notJoined...))
	if got := edxLastChange(t, e, conv); got != 5 {
		t.Errorf("断られたあとの last_change = %d、5 のまま", got)
	}

	// パブリック：ワークスペースのメンバー全員（入っていない人も）に届く。外の人には届かない。
	pubParent := thxMain(t, e, a, e.pub, "pub の親")
	all := append(append([]*edxWS{}, joined...), loneTab)
	thxWantOnly(t, e, "pub の本流の送信", thxTypeMessage, e.pub, -1, all, []*edxWS{outTab})
	thxMustReply(t, e, a, e.pub, pubParent.ID, "pub の返信")
	thxWantOnly(t, e, "pub の返信", realtime.TypeMessageChanged, e.pub, 1, all, []*edxWS{outTab})
}

// 返信にも、見ている本人が書いたものにだけ合言葉を付ける（F-11「自分のメッセージの合言葉」・Q-40）。
func TestThreadAPIClientKeyOnlyOnOwn(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	parent := thxMain(t, e, a, e.pub, "親")
	ra := thxMustReply(t, e, a, e.pub, parent.ID, "a の返信")
	rb := thxMustReply(t, e, b, e.pub, parent.ID, "b の返信")
	for _, v := range []struct {
		name string
		p    memP
		own  thxMsg
	}{{"a が見る", a, ra}, {"b が見る", b, rb}} {
		page := thxDecodeThread(t, thxRead(t, e, v.p, e.pub, parent.ID, ""))
		if len(page.Messages) != 2 {
			t.Fatalf("%s: 返信の数 = %d", v.name, len(page.Messages))
		}
		for _, m := range page.Messages {
			if m.ID == v.own.ID && (m.ClientKey == "" || m.ClientKey != v.own.ClientKey) {
				t.Errorf("%s: 自分の返信の合言葉 = %q、ほしいのは %q", v.name, m.ClientKey, v.own.ClientKey)
			}
			if m.ID != v.own.ID && m.ClientKey != "" {
				t.Errorf("%s: ほかの人の返信に合言葉が付いている: %q", v.name, m.ClientKey)
			}
		}
	}
}
