package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// テストの決まりは workspace のテストと同じ：表を空にせず、テストごとに重ならないユーザー・ワークスペースを作り、
// その会話の行だけを数える。見えない文字・NUL・壊れた文字は、ソースに直接書かない。
// wsKey・wsCount・wsUserID・wsNoStore・wsWantError・wsMustCreate・itoa・meID・expectHeader は、
// 同じパッケージの workspace_test.go・expected_user_test.go のものをそのまま使う。

// 返事の形（約束どおり）。
type msgUserJSON struct {
	ID          int64  `json:"id"`
	DisplayName string `json:"display_name"`
}

type msgJSON struct {
	ID        int64       `json:"id"`
	Seq       int64       `json:"seq"`
	User      msgUserJSON `json:"user"`
	Body      string      `json:"body"`
	CreatedAt string      `json:"created_at"`
}

type msgListBody struct {
	Messages []msgJSON `json:"messages"`
	HasOlder bool      `json:"has_older"`
	HasNewer bool      `json:"has_newer"`
}

type msgSendBody struct {
	Message msgJSON `json:"message"`
}

// msgEnv は、ログインした人 1 人と、その人が作ったワークスペースの general。
type msgEnv struct {
	h    http.Handler
	pool *pgxpool.Pool
	c    *http.Cookie
	uid  int64
	wid  int64
	cid  int64
}

func newMsgEnv(t *testing.T) msgEnv {
	t.Helper()
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	id := newID(t)
	c := signup(t, h, id)
	created := wsMustCreate(t, h, c, "メッセージのテスト")
	return msgEnv{h: h, pool: pool, c: c, uid: wsUserID(t, pool, id), wid: created.Workspace.ID, cid: created.GeneralConversationID}
}

func msgPath(wid, cid int64, query string) string {
	p := "/api/workspaces/" + itoa(wid) + "/conversations/" + itoa(cid) + "/messages"
	if query != "" {
		p += "?" + query
	}
	return p
}

func (e msgEnv) get(t *testing.T, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, query), nil, e.c, nil)
}

func (e msgEnv) post(t *testing.T, body, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": body, "client_key": key}, e.c, nil)
}

// mustSend は、新しく入った（201）ことまで確かめて、返ったメッセージを返す。
func (e msgEnv) mustSend(t *testing.T, body string) msgJSON {
	t.Helper()
	rec := e.post(t, body, wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("送るのステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	var b msgSendBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Message
}

func (e msgEnv) rows(t *testing.T) int {
	t.Helper()
	return wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.cid)
}

func (e msgEnv) lastSeq(t *testing.T) int64 {
	t.Helper()
	var n int64
	if err := e.pool.QueryRow(context.Background(), `SELECT last_seq FROM conversations WHERE id = $1`, e.cid).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func msgDecodeList(t *testing.T, rec *httptest.ResponseRecorder) msgListBody {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("読むのステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "読む返事")
	var b msgListBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b
}

// msgWantRange は、messages が seq の from〜to を、小さい順に 1 つずつ並べたものかを確かめる（from > to は 0 件）。
func msgWantRange(t *testing.T, label string, got []msgJSON, from, to int64) {
	t.Helper()
	want := int64(0)
	if to >= from {
		want = to - from + 1
	}
	if int64(len(got)) != want {
		t.Errorf("%s: 件数 = %d、ほしいのは %d（seq %d〜%d）", label, len(got), want, from, to)
		return
	}
	for i, m := range got {
		if m.Seq != from+int64(i) {
			t.Errorf("%s: %d 番目の seq = %d、ほしいのは %d", label, i, m.Seq, from+int64(i))
			return
		}
	}
}

// 送る → 201 と、約束どおりの形。読む → 200 と、古い順。0 件のときは null ではなく []。
func TestMessageAPISendAndRead(t *testing.T) {
	e := newMsgEnv(t)

	// まだ 0 件：messages は []（null でない）。
	rec := e.get(t, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("0 件のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "0 件の返事")
	if !strings.Contains(rec.Body.String(), `"messages":[]`) {
		t.Errorf("0 件のときの中身 = %s、\"messages\":[] のはず", rec.Body.String())
	}
	if empty := msgDecodeList(t, rec); empty.HasOlder || empty.HasNewer {
		t.Errorf("0 件のときの has_older / has_newer = %v / %v", empty.HasOlder, empty.HasNewer)
	}

	first := e.post(t, "こんにちは", wsKey(t))
	if first.Code != http.StatusCreated {
		t.Fatalf("送るのステータス = %d（%s）", first.Code, first.Body.String())
	}
	wsNoStore(t, first, "送る返事")
	var sent msgSendBody
	if err := json.Unmarshal(first.Body.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	m := sent.Message
	if m.ID == 0 || m.Seq != 1 || m.Body != "こんにちは" || m.User.ID != e.uid || m.User.DisplayName != "太郎" {
		t.Errorf("返ったメッセージ = %+v", m)
	}
	if _, err := time.Parse(time.RFC3339, m.CreatedAt); err != nil {
		t.Errorf("created_at = %q は RFC 3339 ではありません: %v", m.CreatedAt, err)
	}
	// キーの名前も、約束どおりか。
	for _, key := range []string{`"message":{`, `"id":`, `"seq":1`, `"user":{"id":`, `"display_name":"太郎"`, `"body":"こんにちは"`, `"created_at":"`} {
		if !strings.Contains(first.Body.String(), key) {
			t.Errorf("送る返事に %s がありません: %s", key, first.Body.String())
		}
	}

	e.mustSend(t, "2 つ目")
	list := msgDecodeList(t, e.get(t, ""))
	msgWantRange(t, "読む", list.Messages, 1, 2)
	if list.HasOlder || list.HasNewer {
		t.Errorf("has_older / has_newer = %v / %v、どちらも false のはず", list.HasOlder, list.HasNewer)
	}
	if len(list.Messages) == 2 && (list.Messages[0].Body != "こんにちは" || list.Messages[1].Body != "2 つ目" || list.Messages[0].ID != m.ID) {
		t.Errorf("読んだ中身 = %+v", list.Messages)
	}
	if !strings.Contains(e.get(t, "").Body.String(), `"has_older":false`) || !strings.Contains(e.get(t, "").Body.String(), `"has_newer":false`) {
		t.Error("返事に has_older・has_newer のキーがありません")
	}
}

// 表示名は、あとで変えたら新しい名前が返る（F-03）。
func TestMessageAPIDisplayNameIsCurrent(t *testing.T) {
	e := newMsgEnv(t)
	e.mustSend(t, "こんにちは")
	if _, err := e.pool.Exec(context.Background(), `UPDATE users SET display_name = '花子' WHERE id = $1`, e.uid); err != nil {
		t.Fatal(err)
	}
	list := msgDecodeList(t, e.get(t, ""))
	if len(list.Messages) != 1 || list.Messages[0].User.DisplayName != "花子" {
		t.Errorf("読んだ中身 = %+v、表示名は「花子」のはず", list.Messages)
	}
}

// 前後の空白と改行は取られ、CRLF は LF になる。
func TestMessageAPINormalizesBody(t *testing.T) {
	e := newMsgEnv(t)
	if m := e.mustSend(t, "  \r\n1 行目\r\n2 行目\t末尾  \n"); m.Body != "1 行目\n2 行目\t末尾" {
		t.Errorf("本文 = %q", m.Body)
	}
	// HTML のタグは、サーバーでは書き換えない（表示のときに文字のまま出す。C-10）。
	if m := e.mustSend(t, "<script>alert(1)</script>"); m.Body != "<script>alert(1)</script>" {
		t.Errorf("本文 = %q", m.Body)
	}
}

// 場面：同じ合言葉・同じ本文の 2 回目は 200 で同じ中身。行は 1 つ。
func TestMessageAPIReplay(t *testing.T) {
	e := newMsgEnv(t)
	key := wsKey(t)

	first := e.post(t, "こんにちは", key)
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", first.Code, first.Body.String())
	}
	second := e.post(t, "こんにちは", key)
	if second.Code != http.StatusOK {
		t.Fatalf("2 回目 = %d（%s）、200 のはず", second.Code, second.Body.String())
	}
	wsNoStore(t, second, "2 回目")
	var a, b msgSendBody
	_ = json.Unmarshal(first.Body.Bytes(), &a)
	_ = json.Unmarshal(second.Body.Bytes(), &b)
	if a != b {
		t.Errorf("返事が違う: %+v / %+v", a, b)
	}
	// 前後の空白だけ違う本文は、同じ送信。
	third := e.post(t, "  こんにちは \n", key)
	if third.Code != http.StatusOK {
		t.Errorf("前後の空白だけ違う 3 回目 = %d（%s）、200 のはず", third.Code, third.Body.String())
	}
	if n := e.rows(t); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1", n)
	}
	if n := e.lastSeq(t); n != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1", n)
	}
}

// 同じ合言葉で本文か会話が違う → 409 client_key_mismatch。何も入らず、last_seq も進まない。
func TestMessageAPIClientKeyMismatch(t *testing.T) {
	e := newMsgEnv(t)
	key := wsKey(t)
	if rec := e.post(t, "最初の文", key); rec.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d", rec.Code)
	}

	wsWantError(t, e.post(t, "違う文", key), http.StatusConflict, "client_key_mismatch")

	// 同じ人が入っている、同じワークスペースの別の会話。
	var other int64
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', 'second', false) RETURNING id`, e.wid).Scan(&other); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, other, e.uid); err != nil {
		t.Fatal(err)
	}
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, other, ""), map[string]string{"body": "最初の文", "client_key": key}, e.c, nil)
	wsWantError(t, rec, http.StatusConflict, "client_key_mismatch")

	if n := e.rows(t); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1 のまま", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, other); n != 0 {
		t.Errorf("別の会話の行 = %d、ほしいのは 0", n)
	}
	if e.lastSeq(t) != 1 {
		t.Errorf("last_seq = %d、ほしいのは 1", e.lastSeq(t))
	}
	if m := e.mustSend(t, "次"); m.Seq != 2 {
		t.Errorf("次の seq = %d、ほしいのは 2（番号を飛ばさない）", m.Seq)
	}
}

// 人の分け：別の人が同じ合言葉を使っても、その人のものが新しく入る（201）。
func TestMessageAPISameKeyDifferentUsers(t *testing.T) {
	e := newMsgEnv(t)
	idB := newID(t)
	cookieB := signup(t, e.h, idB)
	uidB := wsUserID(t, e.pool, idB)
	// B を、A のワークスペースと general に入れる（招待はまだないので、直接入れる）。
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uidB); err != nil {
		t.Fatal(err)
	}
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.cid, uidB); err != nil {
		t.Fatal(err)
	}
	key := wsKey(t)

	ra := e.post(t, "A の", key)
	rb := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "B の", "client_key": key}, cookieB, nil)
	if ra.Code != http.StatusCreated || rb.Code != http.StatusCreated {
		t.Fatalf("A = %d, B = %d、どちらも 201 のはず（%s）", ra.Code, rb.Code, rb.Body.String())
	}
	var a, b msgSendBody
	_ = json.Unmarshal(ra.Body.Bytes(), &a)
	_ = json.Unmarshal(rb.Body.Bytes(), &b)
	if a.Message.ID == b.Message.ID || b.Message.Body != "B の" || b.Message.User.ID != uidB {
		t.Errorf("B のものが新しく入っていません: %+v / %+v", a, b)
	}
	// B にも、A のメッセージが読める。
	list := msgDecodeList(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, ""), nil, cookieB, nil))
	msgWantRange(t, "B が読む", list.Messages, 1, 2)
}

// 本文が決まりに合わない → 422 と fields.body。DB に増えない。
func TestMessageAPIValidation(t *testing.T) {
	e := newMsgEnv(t)

	heavy := strings.Repeat(string(rune(0x1F469))+string(rune(0x1F3FD))+string(rune(0x200D))+string(rune(0x2764))+string(rune(0xFE0F))+
		string(rune(0x200D))+string(rune(0x1F48B))+string(rune(0x200D))+string(rune(0x1F468))+string(rune(0x1F3FC)), 1900)
	tests := []struct {
		name string
		in   string
		want string
	}{
		{"空", "", "メッセージを入れてください"},
		{"空白だけ", " \n\t ", "メッセージを入れてください"},
		{"4,001 文字", strings.Repeat("あ", 4001), "メッセージは 4,000 文字までにしてください"},
		{"4,001 文字（JSON は 512KB 以内の大きな本文）", strings.Repeat("a", 100000), "メッセージは 4,000 文字までにしてください"},
		{"64KB をこえる", heavy, "メッセージのデータが大きすぎます。絵文字や記号を減らしてください"},
		{"NUL", "a\x00b", "メッセージに、使えない文字が入っています"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			// JSON に直して送る（NUL は \u0000 の書き方になる）。
			rec := e.post(t, tt.in, wsKey(t))
			er := wsWantError(t, rec, http.StatusUnprocessableEntity, "validation")
			if er.Message != "入力を確かめてください" {
				t.Errorf("message = %q", er.Message)
			}
			if er.Fields["body"] != tt.want {
				t.Errorf("fields.body = %q、ほしいのは %q", er.Fields["body"], tt.want)
			}
		})
	}
	if n := e.rows(t); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	if n := e.lastSeq(t); n != 0 {
		t.Errorf("断ったのに last_seq が進みました: %d", n)
	}

	// 4,000 文字ちょうどは通る。
	if rec := e.post(t, strings.Repeat("あ", 4000), wsKey(t)); rec.Code != http.StatusCreated {
		t.Errorf("4,000 文字 = %d（%s）", rec.Code, rec.Body.String())
	}
}

// 合言葉の形が違う・ない・読めない JSON → 400 bad_request。何も入らない。
func TestMessageAPIBadRequest(t *testing.T) {
	e := newMsgEnv(t)
	good := wsKey(t)

	bodies := map[string]any{
		"client_key がない":     `{"body":"あ"}`,
		"client_key が空":      `{"body":"あ","client_key":""}`,
		"client_key が短い":     `{"body":"あ","client_key":"short"}`,
		"client_key が 65 文字": `{"body":"あ","client_key":"` + strings.Repeat("a", 65) + `"}`,
		"client_key に記号":     `{"body":"あ","client_key":"` + strings.Repeat("a", 16) + `!"}`,
		"client_key が数字":     `{"body":"あ","client_key":12345678901234567}`,
		"本文も合言葉もない":          `{}`,
		"読めない JSON":          `{"body":`,
		"JSON ではない":          `hello`,
		"空の本文":               ``,
		"本文が文字でない":           `{"body":123,"client_key":"` + good + `"}`,
		"本文が空でも、合言葉の形が先":     `{"body":"","client_key":"short"}`,
	}
	for label, body := range bodies {
		t.Run(label, func(t *testing.T) {
			rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), body, e.c, nil)
			wsWantError(t, rec, http.StatusBadRequest, "bad_request")
		})
	}
	// 壊れた文字（UTF-8 でない・相手のいないサロゲート）は、400 か 422 のどちらかで断り、入れない。
	// （F-11 の表は「使えない文字」の 422 だが、auth・workspace の読み込み部分は 400 にしているため、どちらも許す）
	for label, raw := range map[string]string{
		"UTF-8 でない":    "{\"body\":\"\xff\xfe\",\"client_key\":\"" + good + "\"}",
		"相手のいないサロゲート":  `{"body":"\ud800","client_key":"` + good + `"}`,
		"後ろ半分だけのサロゲート": `{"body":"\udc00あ","client_key":"` + good + `"}`,
	} {
		rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), raw, e.c, nil)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("%s: ステータス = %d、400 か 422 のはず（%s）", label, rec.Code, rec.Body.String())
		}
		wsNoStore(t, rec, label)
	}
	if n := e.rows(t); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	if n := e.lastSeq(t); n != 0 {
		t.Errorf("断ったのに last_seq が進みました: %d", n)
	}
}

// 送った JSON 全体が 512KB をこえる → 413。何も入らない。512KB 以内なら、本文の決まりで断る（422）。
func TestMessageAPITooLargeJSON(t *testing.T) {
	e := newMsgEnv(t)
	key := wsKey(t)

	big := `{"body":"` + strings.Repeat("a", 512*1024+16) + `","client_key":"` + key + `"}`
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), big, e.c, nil)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("512KB をこえる JSON = %d、ほしいのは 413（%.200s）", rec.Code, rec.Body.String())
	}
	wsNoStore(t, rec, "413 の返事")

	// すき間だけ余白を持たせた、512KB 以内の JSON は 413 にならない。
	ok := `{"body":"` + strings.Repeat("a", 500*1024) + `","client_key":"` + key + `"}`
	rec = call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), ok, e.c, nil)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("500KB の JSON = %d、ほしいのは 422（本文の決まりで断る）", rec.Code)
	}
	if n := e.rows(t); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
}

// before・after の書き方と、読んだときの前後の続き。
func TestMessageAPIPaging(t *testing.T) {
	e := newMsgEnv(t)
	for i := 1; i <= 55; i++ {
		if m := e.mustSend(t, "m"+strconv.Itoa(i)); m.Seq != int64(i) {
			t.Fatalf("%d 件目の seq = %d", i, m.Seq)
		}
	}

	latest := msgDecodeList(t, e.get(t, ""))
	msgWantRange(t, "新しい 50 件", latest.Messages, 6, 55)
	if !latest.HasOlder {
		t.Error("新しい 50 件の has_older が false")
	}

	before := msgDecodeList(t, e.get(t, "before=6"))
	msgWantRange(t, "before=6", before.Messages, 1, 5)
	if before.HasOlder {
		t.Error("before=6 の has_older が true")
	}

	before2 := msgDecodeList(t, e.get(t, "before=56"))
	msgWantRange(t, "before=56", before2.Messages, 6, 55)
	if !before2.HasOlder {
		t.Error("before=56 の has_older が false")
	}

	after0 := msgDecodeList(t, e.get(t, "after=0"))
	msgWantRange(t, "after=0", after0.Messages, 1, 50)
	if !after0.HasNewer {
		t.Error("after=0 の has_newer が false")
	}

	after50 := msgDecodeList(t, e.get(t, "after=50"))
	msgWantRange(t, "after=50", after50.Messages, 51, 55)
	if after50.HasNewer {
		t.Error("after=50 の has_newer が true")
	}

	after55 := msgDecodeList(t, e.get(t, "after=55"))
	if len(after55.Messages) != 0 || after55.HasNewer {
		t.Errorf("after=55 = %+v", after55)
	}
	if !strings.Contains(e.get(t, "after=55").Body.String(), `"messages":[]`) {
		t.Error("0 件のとき、messages が [] ではありません")
	}
	// before=1 は 0 件。
	if b1 := msgDecodeList(t, e.get(t, "before=1")); len(b1.Messages) != 0 || b1.HasOlder {
		t.Errorf("before=1 = %+v", b1)
	}
}

// before・after の書き方が普通でない・両方ある → 400 bad_request。
func TestMessageAPIBadQuery(t *testing.T) {
	e := newMsgEnv(t)
	e.mustSend(t, "あ")

	for _, q := range []string{
		"before=0", "before=-1", "before=", "before=abc", "before=03", "before=+3", "before=1.0", "before=1e3", "before=%203",
		"before=99999999999999999999",
		"after=-1", "after=", "after=abc", "after=03", "after=+3", "after=1.0", "after=1e3", "after=%203",
		"after=99999999999999999999",
		"before=5&after=1", "before=1&after=0", "after=0&before=1",
	} {
		t.Run(q, func(t *testing.T) {
			wsWantError(t, e.get(t, q), http.StatusBadRequest, "bad_request")
		})
	}
	// 境目の正しい書き方は通る。
	for _, q := range []string{"before=1", "after=0", "before=9", "after=9"} {
		if rec := e.get(t, q); rec.Code != http.StatusOK {
			t.Errorf("%s = %d（%s）、200 のはず", q, rec.Code, rec.Body.String())
		}
	}
}

// 入っていない人・ほかのワークスペースの会話・ない番号・形が違う番号・やめた人 → 404 not_found で、中身は全部同じ。
func TestMessageAPINotFoundAllSame(t *testing.T) {
	e := newMsgEnv(t)
	// 「会話に入っていない人 C」が読めないことを確かめるので、プライベートチャンネルにしておく。
	makePrivate(t, e.pool, e.cid)
	mine := e.mustSend(t, "自分の")
	_ = mine

	// 別の人 B が、自分のワークスペースを作る。
	idB := newID(t)
	cookieB := signup(t, e.h, idB)
	other := wsMustCreate(t, e.h, cookieB, "B のもの")

	// A のワークスペースに入っているが、会話には入っていない人 C。
	idC := newID(t)
	cookieC := signup(t, e.h, idC)
	uidC := wsUserID(t, e.pool, idC)
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uidC); err != nil {
		t.Fatal(err)
	}

	cid := itoa(e.cid)
	wid := itoa(e.wid)
	type pathCase struct {
		name   string
		cookie *http.Cookie
		path   string
	}
	base := "/api/workspaces/"
	cases := []pathCase{
		{"B が A の会話を開く", cookieB, base + wid + "/conversations/" + cid + "/messages"},
		{"会話に入っていない人 C", cookieC, base + wid + "/conversations/" + cid + "/messages"},
		{"B の会話の番号を A のワークスペースの番号と組み合わせた", e.c, base + wid + "/conversations/" + itoa(other.GeneralConversationID) + "/messages"},
		{"B のワークスペースと B の会話（A は入っていない）", e.c, base + itoa(other.Workspace.ID) + "/conversations/" + itoa(other.GeneralConversationID) + "/messages"},
		{"ない会話", e.c, base + wid + "/conversations/" + itoa(e.cid+100000000) + "/messages"},
		{"ないワークスペース", e.c, base + itoa(e.wid+100000000) + "/conversations/" + cid + "/messages"},
		{"会話の番号 abc", e.c, base + wid + "/conversations/abc/messages"},
		{"会話の番号 0", e.c, base + wid + "/conversations/0/messages"},
		{"会話の番号 -1", e.c, base + wid + "/conversations/-1/messages"},
		{"会話の番号 +n", e.c, base + wid + "/conversations/+" + cid + "/messages"},
		{"会話の番号 0n", e.c, base + wid + "/conversations/0" + cid + "/messages"},
		{"会話の番号 n.0", e.c, base + wid + "/conversations/" + cid + ".0/messages"},
		{"会話の番号 1e3", e.c, base + wid + "/conversations/1e3/messages"},
		{"会話の番号が大きすぎる", e.c, base + wid + "/conversations/99999999999999999999/messages"},
		{"会話の番号の前に空白", e.c, base + wid + "/conversations/%20" + cid + "/messages"},
		{"ワークスペースの番号 abc", e.c, base + "abc/conversations/" + cid + "/messages"},
		{"ワークスペースの番号 0", e.c, base + "0/conversations/" + cid + "/messages"},
		{"ワークスペースの番号 0n", e.c, base + "0" + wid + "/conversations/" + cid + "/messages"},
	}

	var first string
	for i, tc := range cases {
		for _, method := range []string{http.MethodGet, http.MethodPost} {
			var body any
			if method == http.MethodPost {
				body = map[string]string{"body": "入れてはいけない", "client_key": wsKey(t)}
			}
			rec := call(t, e.h, method, tc.path, body, tc.cookie, nil)
			er := wsWantError(t, rec, http.StatusNotFound, "not_found")
			if er.Message != "見つかりません" {
				t.Errorf("%s %s: message = %q", method, tc.name, er.Message)
			}
			if i == 0 && method == http.MethodGet {
				first = rec.Body.String()
			} else if rec.Body.String() != first {
				t.Errorf("%s %s: 中身が違う: %s / %s", method, tc.name, rec.Body.String(), first)
			}
		}
	}
	// どの 404 でも、何も入っていない（A の会話は、最初の 1 件のまま）。
	if n := e.rows(t); n != 1 {
		t.Errorf("A の会話の行 = %d、ほしいのは 1", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1`, other.GeneralConversationID); n != 0 {
		t.Errorf("B の会話の行 = %d、ほしいのは 0", n)
	}

	// 自分のものは開ける。
	if rec := e.get(t, ""); rec.Code != http.StatusOK {
		t.Errorf("自分の会話が開けません: %d", rec.Code)
	}
}

// ワークスペースをやめた人・会話から外された人 → 読むのも書くのも 404。
func TestMessageAPILeftAndRemoved(t *testing.T) {
	e := newMsgEnv(t)
	// 外された人が読めないことを確かめるので、プライベートチャンネルにしておく
	// （パブリックチャンネルから抜けた人は、読めるままで、書けない。チャンネルのテストで確かめる）。
	makePrivate(t, e.pool, e.cid)
	e.mustSend(t, "のこる")

	// やめた：workspace_members.status を left にする（会話の行は残したまま）。
	if _, err := e.pool.Exec(context.Background(), `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, e.uid); err != nil {
		t.Fatal(err)
	}
	wsWantError(t, e.get(t, ""), http.StatusNotFound, "not_found")
	wsWantError(t, e.post(t, "やめたあと", wsKey(t)), http.StatusNotFound, "not_found")

	// また入って、こんどは会話から外される。
	if _, err := e.pool.Exec(context.Background(), `UPDATE workspace_members SET status = 'active' WHERE workspace_id = $1 AND user_id = $2`, e.wid, e.uid); err != nil {
		t.Fatal(err)
	}
	if rec := e.get(t, ""); rec.Code != http.StatusOK {
		t.Fatalf("また入ったあとの読む = %d", rec.Code)
	}
	if _, err := e.pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.cid, e.uid); err != nil {
		t.Fatal(err)
	}
	wsWantError(t, e.get(t, ""), http.StatusNotFound, "not_found")
	wsWantError(t, e.post(t, "外されたあと", wsKey(t)), http.StatusNotFound, "not_found")

	if n := e.rows(t); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1 のまま", n)
	}
}

// ログインしていない → 401。POST は、入力が壊れていても 401（先にログインを確かめる）。
func TestMessageAPIUnauthenticated(t *testing.T) {
	e := newMsgEnv(t)

	wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, ""), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, "before=abc"), nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	wsWantError(t, call(t, e.h, http.MethodGet, "/api/workspaces/abc/conversations/abc/messages", nil, nil, nil), http.StatusUnauthorized, "unauthenticated")
	for label, body := range map[string]any{
		"普通の送信":     map[string]string{"body": "あ", "client_key": wsKey(t)},
		"読めない JSON": `{"body":`,
		"空の本文":      map[string]string{"body": "", "client_key": wsKey(t)},
		"合言葉がない":    `{"body":"あ"}`,
	} {
		rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), body, nil, nil)
		if rec.Code != http.StatusUnauthorized || decodeError(t, rec).Code != "unauthenticated" {
			t.Errorf("%s: %d %s、401 のはず", label, rec.Code, rec.Body.String())
		}
		wsNoStore(t, rec, label)
	}
	if n := e.rows(t); n != 0 {
		t.Errorf("札のない呼び出しで行が増えました: %d", n)
	}
}

// 画面が思っている人と札の人が違う（X-RaiseChat-User）→ 409 user_changed。何も入らない（C-11）。
func TestMessageAPIUserChanged(t *testing.T) {
	e := newMsgEnv(t)
	cookieA := signup(t, e.h, newID(t))
	idA := meID(t, e.h, cookieA)

	// 古い画面（A さんのつもり）から、札の人（e.uid）の会話へ送る。
	stale := expectHeader(idA)
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "A が入れた文", "client_key": wsKey(t)}, e.c, stale)
	wsWantError(t, rec, http.StatusConflict, "user_changed")
	wsWantError(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, ""), nil, e.c, stale), http.StatusConflict, "user_changed")

	if n := e.rows(t); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	if n := e.lastSeq(t); n != 0 {
		t.Errorf("断ったのに last_seq が進みました: %d", n)
	}

	// 番号が合っていれば、普通に送れる。
	rec = call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "合っている", "client_key": wsKey(t)}, e.c, expectHeader(e.uid))
	if rec.Code != http.StatusCreated {
		t.Errorf("合っている番号の送信 = %d（%s）、201 のはず", rec.Code, rec.Body.String())
	}
}

// よそのサイトからの POST → 403 cross_origin。何も入らない。同じサイトからなら送れる。
func TestMessageAPICrossOrigin(t *testing.T) {
	e := newMsgEnv(t)

	for _, headers := range []map[string]string{
		{"Sec-Fetch-Site": "cross-site"},
		{"Sec-Fetch-Site": "same-site"},
		{"Origin": "https://warui.example"},
	} {
		rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "あ", "client_key": wsKey(t)}, e.c, headers)
		wsWantError(t, rec, http.StatusForbidden, "cross_origin")
	}
	if n := e.rows(t); n != 0 {
		t.Errorf("断ったのに行が増えました: %d", n)
	}
	if n := e.lastSeq(t); n != 0 {
		t.Errorf("断ったのに last_seq が進みました: %d", n)
	}
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": "あ", "client_key": wsKey(t)}, e.c, map[string]string{"Sec-Fetch-Site": "same-origin"})
	if rec.Code != http.StatusCreated {
		t.Errorf("same-origin = %d（%s）", rec.Code, rec.Body.String())
	}
}

// どの返事にも Cache-Control: no-store がある（成功も失敗も）。
func TestMessageAPINoStore(t *testing.T) {
	e := newMsgEnv(t)
	key := wsKey(t)

	wsNoStore(t, e.post(t, "あ", key), "201")
	wsNoStore(t, e.post(t, "あ", key), "200（2 回目）")
	wsNoStore(t, e.post(t, "違う", key), "409")
	wsNoStore(t, e.post(t, "", wsKey(t)), "422")
	wsNoStore(t, e.post(t, "あ", "short"), "400")
	wsNoStore(t, e.get(t, ""), "読む 200")
	wsNoStore(t, e.get(t, "before=abc"), "読む 400")
	wsNoStore(t, call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid+100000000, ""), nil, e.c, nil), "読む 404")
}
