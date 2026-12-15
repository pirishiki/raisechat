package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// メンションと通知（かたまり 13）の受け口のテスト。
// 根拠は設計書だけ：機能定義書の F-01（ユーザー ID `channel`）・F-18・F-42・2.1 の notify（Q-165）・「できないとき」の文、
// DB 設計書の mentions、要件定義書の Q-165〜Q-175・A-10・L-19。作りのプログラム（httpapi/message.go・realtime.go）の書き方には合わせていない。
//
// newMemEnv・memP・newPerson・kick・leave・edxEdit・unxMustRead・dmtMustStart・call・msgPath・wsExec・wsKey・newID・signup・
// itoa・decodeError・edxMarkerSeq は、同じパッケージの既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう mn で始める。
//
// =====================================================================
// 全マス表（HTTP）
//
// | 呼び出し・出来事                     | 状況                               | 結果                                                                   | テスト |
// | POST messages（mentions・mention_channel） | 名前＋@channel・普通・返信   | 返事に mentions・mentions_channel・reply_mentions_me。2 回目は 200 で同じ | TestMentionHTTPShapes |
// | GET messages（親）                   | 返信で @ された人・されていない人  | 親の reply_mentions_me は、された人だけ true。編集・削除で外れる          | TestMentionHTTPReplyMentionsMe |
// | POST edit                            | 足す・消す                         | 返事の mentions が今の本文のとおり。数も減る                            | TestMentionHTTPEdit |
// | GET /api/unread                      | @・自分への @・DM・返信・のぞき見  | mention_count が F-42「数え方」のとおり。既読で消える                    | TestMentionHTTPUnreadCount |
// | notify（線）                         | 名前・@channel・返信・DM・自分への @ | 本人の全タブにだけ 1 つ。中身は 2.1 の表のとおり                       | TestMentionHTTPNotifyContent・TestMentionHTTPNotifyChannelNameHasHash |
// | notify（線）                         | 断られた送信・2 回目・読めない人   | 届かない                                                                 | TestMentionHTTPNotifyNotSent |
// | notify（線）                         | キック・やめたあと                 | 届かない                                                                 | TestMentionHTTPNotifyAfterKickAndLeave |
// | notify（線）                         | 編集で足す・消す                   | 新しく足された人にだけ                                                   | TestMentionHTTPNotifyOnEdit |
// | POST signup                          | channel・CHANNEL・近い ID          | 422 validation・決まりの文／登録できる                                   | TestMentionHTTPSignupRefusesChannel |
// =====================================================================

// 画面に出す文（機能定義書の「できないとき」の表・F-01）。
const mnMsgLoginIDReserved = "このユーザー ID は使えません。別のものにしてください"

// --- 返事の形 ---

type mnMentionUser struct {
	ID          int64  `json:"id"`
	LoginID     string `json:"login_id"`
	DisplayName string `json:"display_name"`
	Active      bool   `json:"active"`
}

type mnMsg struct {
	ID              int64           `json:"id"`
	Seq             int64           `json:"seq"`
	Body            string          `json:"body"`
	Deleted         bool            `json:"deleted"`
	ChangeSeq       int64           `json:"change_seq"`
	Mentions        []mnMentionUser `json:"mentions"`
	MentionsChannel bool            `json:"mentions_channel"`
	ReplyMentionsMe bool            `json:"reply_mentions_me"`
}

// mnRawMsg は、キーがあるか・null でないかを確かめるための形（空の一覧は [] で返る）。
type mnRawMsg struct {
	Mentions        json.RawMessage `json:"mentions"`
	MentionsChannel json.RawMessage `json:"mentions_channel"`
	ReplyMentionsMe json.RawMessage `json:"reply_mentions_me"`
}

// --- 呼び出し ---

// mnPost は、メンションの一覧つきで送る。parent が 0 なら本流。
func mnPost(t *testing.T, e memEnv, p memP, conv int64, body string, ids []string, channel bool, key string, parent int64) *httptest.ResponseRecorder {
	t.Helper()
	req := map[string]any{"body": body, "client_key": key}
	if ids != nil {
		req["mentions"] = ids
	}
	if channel {
		req["mention_channel"] = true
	}
	if parent > 0 {
		req["parent_id"] = parent
	}
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""), req, p.c, nil)
}

// mnSend は、送って（201）、返ったメッセージを返す。
func mnSend(t *testing.T, e memEnv, p memP, conv int64, body string, ids []string, channel bool) mnMsg {
	t.Helper()
	return mnDecode(t, mnPost(t, e, p, conv, body, ids, channel, wsKey(t), 0), http.StatusCreated)
}

func mnReply(t *testing.T, e memEnv, p memP, conv, parent int64, body string, ids []string, channel bool) mnMsg {
	t.Helper()
	return mnDecode(t, mnPost(t, e, p, conv, body, ids, channel, wsKey(t), parent), http.StatusCreated)
}

func mnDecode(t *testing.T, rec *httptest.ResponseRecorder, wantStatus int) mnMsg {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("ステータス = %d、ほしいのは %d（中身: %s）", rec.Code, wantStatus, rec.Body.String())
	}
	var b struct {
		Message mnMsg `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Message
}

// mnList は、その人が会話の本流を読んだときのメッセージ。
func mnList(t *testing.T, e memEnv, p memP, conv int64) []mnMsg {
	t.Helper()
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, conv, ""), nil, p.c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("読む = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Messages []mnMsg `json:"messages"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Messages
}

func mnFindMsg(list []mnMsg, id int64) (mnMsg, bool) {
	for _, m := range list {
		if m.ID == id {
			return m, true
		}
	}
	return mnMsg{}, false
}

func mnLogin(t *testing.T, e memEnv, p memP) string {
	t.Helper()
	var id string
	if err := e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, p.id).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func mnSetName(t *testing.T, e memEnv, p memP, name string) {
	t.Helper()
	wsExec(t, e.chnEnv, `UPDATE users SET display_name = $1 WHERE id = $2`, name, p.id)
}

func mnIDs(m mnMsg) []int64 {
	out := []int64{}
	for _, u := range m.Mentions {
		out = append(out, u.ID)
	}
	return out
}

func mnSame(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// mnCounts は、その人の未読の返事の、会話ごとの（未読の数・メンションの数）。入っていない会話は、キーがない。
type mnCount struct {
	Count        int `json:"count"`
	MentionCount int `json:"mention_count"`
}

func mnUnread(t *testing.T, e memEnv, p memP) map[int64]mnCount {
	t.Helper()
	rec := call(t, e.h, http.MethodGet, "/api/unread", nil, p.c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/unread = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Workspaces []struct {
			Conversations []struct {
				ConversationID int64 `json:"conversation_id"`
				mnCount
			} `json:"conversations"`
		} `json:"workspaces"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	out := map[int64]mnCount{}
	for _, ws := range b.Workspaces {
		for _, c := range ws.Conversations {
			out[c.ConversationID] = c.mnCount
		}
	}
	return out
}

func mnWantMentionCount(t *testing.T, label string, e memEnv, p memP, conv int64, want int) {
	t.Helper()
	if got := mnUnread(t, e, p)[conv].MentionCount; got != want {
		t.Errorf("%s: mention_count = %d、ほしいのは %d", label, got, want)
	}
}

// --- 線（notify を読む） ---

type mnPayload struct {
	MessageID        int64  `json:"message_id"`
	ParentID         int64  `json:"parent_id"`
	ConversationKind string `json:"conversation_kind"`
	ConversationName string `json:"conversation_name"`
	SenderName       string `json:"sender_name"`
	Text             string `json:"text"`
	Reason           string `json:"reason"`
}

type mnEvent struct {
	Type           string     `json:"type"`
	WorkspaceID    int64      `json:"workspace_id"`
	ConversationID int64      `json:"conversation_id"`
	Seq            int64      `json:"seq"`
	Notify         *mnPayload `json:"notify"`
	raw            string
}

// mnLine は、つないだ線 1 本。
type mnLine struct {
	name string
	msgs chan mnEvent
	done chan struct{}
}

func mnDial(t *testing.T, e memEnv, name string, p memP) *mnLine {
	t.Helper()
	header := http.Header{}
	header.Set("Cookie", cookieHeader(p.c))
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, e.wsURL(""), &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatalf("%s: つなげません: %v", name, err)
	}
	rctx, rcancel := context.WithCancel(context.Background())
	l := &mnLine{name: name, msgs: make(chan mnEvent, 1024), done: make(chan struct{})}
	t.Cleanup(func() {
		rcancel()
		_ = conn.CloseNow()
	})
	go func() {
		defer close(l.done)
		for {
			_, data, err := conn.Read(rctx)
			if err != nil {
				return
			}
			var ev mnEvent
			if json.Unmarshal(data, &ev) != nil {
				return
			}
			ev.raw = string(data)
			l.msgs <- ev
		}
	}()
	select {
	case ev := <-l.msgs:
		if ev.Type != realtime.TypeHello {
			t.Fatalf("%s: 最初の知らせ = %s", name, ev.raw)
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatalf("%s: hello が見切り（合否ではない）まで届きません", name)
	}
	return l
}

// mnSettle は、「目印」の知らせを全員に配り、各線に目印が届くまでに来た notify を返す。
// sleep で待たない：知らせは線ごとに届いた順に並ぶので、目印が届いた時点で、それより前に配られた知らせは全部届いている。
// 目印は channels の知らせ（会話の番号に負の数を入れる。notify とは別の種類）。
func mnSettle(t *testing.T, e memEnv, lines ...*mnLine) map[*mnLine][]mnEvent {
	t.Helper()
	marker := -atomic.AddInt64(&edxMarkerSeq, 1)
	e.hub.Broadcast(realtime.Event{Type: realtime.TypeChannels, ConversationID: marker})
	seen := map[*mnLine][]mnEvent{}
	for _, l := range lines {
		until := testwait.After() // 見切り（合否ではない）
	wait:
		for {
			select {
			case ev := <-l.msgs:
				if ev.Type == realtime.TypeChannels && ev.ConversationID == marker {
					break wait
				}
				if ev.Type == realtime.TypeNotify {
					seen[l] = append(seen[l], ev)
				}
			case <-l.done:
				t.Fatalf("%s: 目印を待っている間に線が閉じられました", l.name)
			case <-until:
				t.Fatalf("%s: 目印が見切り（合否ではない）まで届きません", l.name)
			}
		}
	}
	return seen
}

// mnWantNotify は、recipients の線にはちょうど 1 つ、others の線には何も notify が届いていないことを確かめ、届いたものを返す。
func mnWantNotify(t *testing.T, e memEnv, label string, recipients, others []*mnLine) map[*mnLine]mnEvent {
	t.Helper()
	all := append(append([]*mnLine{}, recipients...), others...)
	seen := mnSettle(t, e, all...)
	got := map[*mnLine]mnEvent{}
	for _, l := range recipients {
		evs := seen[l]
		if len(evs) != 1 {
			t.Errorf("%s: %s に届いた notify = %d 個、ほしいのは 1 個（%v）", label, l.name, len(evs), evs)
			continue
		}
		if evs[0].Notify == nil {
			t.Errorf("%s: %s の notify に中身がない: %s", label, l.name, evs[0].raw)
			continue
		}
		got[l] = evs[0]
	}
	for _, l := range others {
		if evs := seen[l]; len(evs) != 0 {
			t.Errorf("%s: 届かないはずの %s に notify が届いた: %v", label, l.name, evs)
		}
	}
	return got
}

// =====================================================================
// 場面 10・11・19・61・Q-170：送る返事の形
//
// | 送る                              | 返事 |
// | 普通（一覧なし）                  | mentions は []（null ではない）・mentions_channel false・reply_mentions_me false |
// | 名前（b・重ね書き）＋@channel     | mentions は b 1 人（id・login_id・display_name・active true）・mentions_channel true |
// | 入っていない人・本文にない人      | mentions に入らない |
// | 返信に mention_channel            | mentions_channel false（Q-170） |
// | 同じ合言葉で 2 回目               | 200・同じ mentions・同じ mentions_channel |
// | 読み直し（別の人が GET）          | 同じ mentions・mentions_channel |
// =====================================================================
func TestMentionHTTPShapes(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	_, lid := e.addMember(t) // general にだけ入っている（pub には入っていない）
	mnSetName(t, e, b, "次郎")
	bl := mnLogin(t, e, b)

	// 普通。
	rec := e.send(t, a.c, e.pub, "ふつうの文")
	if rec.Code != http.StatusCreated {
		t.Fatalf("送る = %d", rec.Code)
	}
	var raw struct {
		Message mnRawMsg `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw.Message.Mentions) != "[]" || string(raw.Message.MentionsChannel) != "false" || string(raw.Message.ReplyMentionsMe) != "false" {
		t.Errorf("普通の返事の形: mentions=%s mentions_channel=%s reply_mentions_me=%s、ほしいのは [] false false",
			raw.Message.Mentions, raw.Message.MentionsChannel, raw.Message.ReplyMentionsMe)
	}

	// 名前＋@channel。light（pub に入っていない）・本文にない人（a 自身以外の owner）は入らない。
	body := "@" + bl + " @" + bl + " @" + mnLogin(t, e, memP{id: lid}) + " @channel"
	key := wsKey(t)
	rec = mnPost(t, e, a, e.pub, body, []string{bl, bl, mnLogin(t, e, memP{id: lid}), mnLogin(t, e, e.ownerP())}, true, key, 0)
	m := mnDecode(t, rec, http.StatusCreated)
	if !mnSame(mnIDs(m), []int64{b.id}) {
		t.Errorf("mentions = %v、ほしいのは [%d]（入っていない人・本文にない人は入らない）", m.Mentions, b.id)
	}
	if len(m.Mentions) == 1 {
		u := m.Mentions[0]
		if u.LoginID != bl || u.DisplayName != "次郎" || !u.Active {
			t.Errorf("mentions[0] = %+v", u)
		}
	}
	if !m.MentionsChannel {
		t.Error("mentions_channel が false")
	}
	// 2 回目。
	again := mnDecode(t, mnPost(t, e, a, e.pub, body, nil, false, key, 0), http.StatusOK)
	if again.ID != m.ID || !mnSame(mnIDs(again), []int64{b.id}) || !again.MentionsChannel {
		t.Errorf("2 回目の返事 = %+v（1 回目と同じはず）", again)
	}
	// 別の人が読む。
	got, ok := mnFindMsg(mnList(t, e, b, e.pub), m.ID)
	if !ok || !mnSame(mnIDs(got), []int64{b.id}) || !got.MentionsChannel {
		t.Errorf("読み直し = %+v（あり %v）", got, ok)
	}

	// 返信の @channel は、ただの文字。
	r := mnReply(t, e, a, e.pub, m.ID, "@channel 返信", nil, true)
	if r.MentionsChannel || len(r.Mentions) != 0 {
		t.Errorf("返信の返事 = %+v、@channel は使われないはず", r)
	}
	// 親（b から見る）は、返信に @ がないので false。
	if p, _ := mnFindMsg(mnList(t, e, b, e.pub), m.ID); p.ReplyMentionsMe {
		t.Error("返信にメンションがないのに reply_mentions_me が true")
	}
}

// =====================================================================
// 場面 59・Q-167：返信で @ された人の、親の reply_mentions_me
// =====================================================================
func TestMentionHTTPReplyMentionsMe(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	c := e.newPerson(t, "active")
	bl := mnLogin(t, e, b)
	parent := mnSend(t, e, e.ownerP(), e.pub, "親", nil, false)
	flag := func(who memP) bool {
		t.Helper()
		m, ok := mnFindMsg(mnList(t, e, who, e.pub), parent.ID)
		if !ok {
			t.Fatal("親が本流に出ない")
		}
		return m.ReplyMentionsMe
	}
	want := func(label string, fb, fc, fa bool) {
		t.Helper()
		if flag(b) != fb || flag(c) != fc || flag(a) != fa {
			t.Errorf("%s: b・c・a = %v・%v・%v、ほしいのは %v・%v・%v", label, flag(b), flag(c), flag(a), fb, fc, fa)
		}
	}
	r := mnReply(t, e, a, e.pub, parent.ID, "返信 @"+bl, []string{bl}, false)
	want("返信のあと", true, false, false)

	rec := edxEdit(t, e, a, e.pub, r.ID, map[string]any{"body": "返信（直した）", "base": r.ChangeSeq})
	if rec.Code != http.StatusOK {
		t.Fatalf("編集 = %d（%s）", rec.Code, rec.Body.String())
	}
	want("編集で @ を消した", false, false, false)
	// 編集のあと、親の版が進むので、変わったものの読み込みで親も届く（Q-114・Q-167）。
	rec = call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, "changed_after=0"), nil, b.c, nil)
	var ch struct {
		Messages []mnMsg `json:"messages"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ch); err != nil {
		t.Fatal(err)
	}
	if p, ok := mnFindMsg(ch.Messages, parent.ID); !ok || p.ReplyMentionsMe {
		t.Errorf("変わったものの読み込みの親 = %+v（あり %v）、reply_mentions_me は false のはず", p, ok)
	}
}

// =====================================================================
// 場面 28・29・Q-166：編集の返事と数
// =====================================================================
func TestMentionHTTPEdit(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	c := e.newPerson(t, "active")
	bl, cl := mnLogin(t, e, b), mnLogin(t, e, c)
	m := mnSend(t, e, a, e.pub, "やあ @"+bl, []string{bl}, false)
	mnWantMentionCount(t, "送ったあとの b", e, b, e.pub, 1)

	edit := func(body string, ids []string, ch bool, base int64) mnMsg {
		t.Helper()
		req := map[string]any{"body": body, "base": base, "mentions": ids}
		if ch {
			req["mention_channel"] = true
		}
		rec := edxEdit(t, e, a, e.pub, m.ID, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("編集 = %d（%s）", rec.Code, rec.Body.String())
		}
		var b struct {
			Message mnMsg `json:"message"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
			t.Fatal(err)
		}
		return b.Message
	}
	got := edit("やあ @"+bl+" @"+cl, []string{bl, cl}, false, m.ChangeSeq)
	if !mnSame(mnIDs(got), []int64{b.id, c.id}) {
		t.Errorf("c を足したあとの mentions = %v", got.Mentions)
	}
	mnWantMentionCount(t, "c を足したあとの c", e, c, e.pub, 1)

	got = edit("やあ @"+cl, []string{cl}, false, got.ChangeSeq)
	if !mnSame(mnIDs(got), []int64{c.id}) {
		t.Errorf("b を消したあとの mentions = %v", got.Mentions)
	}
	mnWantMentionCount(t, "b を消したあとの b", e, b, e.pub, 0)
	mnWantMentionCount(t, "b を消したあとの c", e, c, e.pub, 1)

	got = edit("全員に @channel", nil, true, got.ChangeSeq)
	if !got.MentionsChannel || len(got.Mentions) != 0 {
		t.Errorf("@channel に変えたあと = %+v", got)
	}
	mnWantMentionCount(t, "@channel に変えたあとの b", e, b, e.pub, 1)
	got = edit("やめた", nil, false, got.ChangeSeq)
	if got.MentionsChannel {
		t.Error("@channel を消したのに mentions_channel が true")
	}
	mnWantMentionCount(t, "@channel を消したあとの b", e, b, e.pub, 0)

	// 消すと、数から消える。
	rec := edxEdit(t, e, a, e.pub, m.ID, map[string]any{"body": "また @" + bl, "base": got.ChangeSeq, "mentions": []string{bl}})
	if rec.Code != http.StatusOK {
		t.Fatalf("編集 = %d", rec.Code)
	}
	mnWantMentionCount(t, "戻した b", e, b, e.pub, 1)
	if rec := edxDelete(t, e, a, e.pub, m.ID); rec.Code != http.StatusNoContent {
		t.Fatalf("削除 = %d", rec.Code)
	}
	mnWantMentionCount(t, "削除のあとの b", e, b, e.pub, 0)
	if g, ok := mnFindMsg(mnList(t, e, b, e.pub), m.ID); ok && (len(g.Mentions) != 0 || g.MentionsChannel) {
		t.Errorf("消したメッセージの返事: %+v", g)
	}
}

// =====================================================================
// 場面 14・16・17・50・52・F-42「数え方」：GET /api/unread の mention_count
//
// | 出来事                                  | 結果 |
// | a が b に @                             | b の pub は mention_count 1・count 1 |
// | b が自分に @                            | 数えない |
// | @channel                                | 入っている全員（本人以外）に 1 |
// | 入っていないパブリック pub を見ている人 | 数も未読もない |
// | 返信で @b（b は関わっていない）         | mention_count 1・count 増えない |
// | DM で @                                 | DM の mention_count は 0・count 1 |
// | 既読にする                              | 消える |
// =====================================================================
func TestMentionHTTPUnreadCount(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	lc, lid := e.addMember(t) // general にだけ入っている。pub はのぞくだけ
	light := memP{lc, lid}
	bl := mnLogin(t, e, b)

	mnSend(t, e, a, e.pub, "@"+bl, []string{bl}, false)
	if c := mnUnread(t, e, b)[e.pub]; c.MentionCount != 1 || c.Count != 1 {
		t.Errorf("b の pub = %+v、ほしいのは mention_count 1・count 1", c)
	}
	mnSend(t, e, b, e.pub, "自分 @"+bl, []string{bl}, false)
	mnWantMentionCount(t, "自分への @ を足しても", e, b, e.pub, 1)
	mnWantMentionCount(t, "自分で自分に @ した人", e, b, e.pub, 1)

	mnSend(t, e, a, e.pub, "@"+mnLogin(t, e, light)+" @"+mnLogin(t, e, light)+" @channel", []string{mnLogin(t, e, light)}, true)
	if got, ok := mnUnread(t, e, light)[e.pub]; ok {
		t.Errorf("入っていない pub がのぞき見の人の未読に入っている: %+v", got)
	}
	mnWantMentionCount(t, "@channel の b（もう 1 つ）", e, b, e.pub, 2)
	mnWantMentionCount(t, "@channel の自分（a）は数えない", e, a, e.pub, 0)

	// 関わっていないスレッドの返信。
	parent := mnSend(t, e, e.ownerP(), e.pub, "親", nil, false)
	before := mnUnread(t, e, b)[e.pub]
	mnReply(t, e, a, e.pub, parent.ID, "返信 @"+bl, []string{bl}, false)
	after := mnUnread(t, e, b)[e.pub]
	if after.MentionCount != before.MentionCount+1 || after.Count != before.Count {
		t.Errorf("返信の @b: 前 %+v・後 %+v、mention_count だけ 1 増えるはず", before, after)
	}

	// 既読で消える。
	last := mnList(t, e, b, e.pub)
	unxMustRead(t, e, b, e.pub, last[len(last)-1].Seq+10)
	if c, ok := mnUnread(t, e, b)[e.pub]; ok {
		t.Errorf("既読のあとも返事に入っている: %+v", c)
	}

	// DM。
	dm := dmtMustStart(t, e, a, b.id)
	rec := mnPost(t, e, a, dm, "DM で @"+bl, []string{bl}, false, wsKey(t), 0)
	mnDecode(t, rec, http.StatusCreated)
	if c := mnUnread(t, e, b)[dm]; c.Count != 1 || c.MentionCount != 0 {
		t.Errorf("DM の数 = %+v、ほしいのは count 1・mention_count 0（二重に足さない）", c)
	}
}

// =====================================================================
// 場面 24・27・44・F-42：notify の中身と、届く相手
//
// 場面：a（表示名「花子」）が pub に送る。b（「次郎」）の線が 2 本（2 つのタブ）。owner・c・自分（a）・
// ワークスペース外の人・pub に入っていない人（light）の線も張ってある。
//
// | 送る                                | 届く相手（本人の全タブに 1 つずつ） | 中身 |
// | 「@b …」                            | b の 2 本だけ                       | reason mention・種類 channel・送った人「花子」・本文 @次郎 に直す |
// | 「@channel」                         | owner・b・c の線（a 自身と light・外の人は届かない） | reason channel |
// | 「@b @channel」                      | b は mention・ほかは channel            | b にも 1 つだけ |
// | 自分への @                           | 誰にも届かない                          | |
// | 返信「@b」                           | b の 2 本                               | parent_id = 親の番号・seq は返信の番号 |
// | 100 文字をこえる本文                  | 100 文字で切って「…」                    | |
// | DM（a → b）                          | b だけ（理由 dm・種類 dm・会話の名前は「花子」） | |
// | DM で @b                              | b に 1 つだけ                           | |
// =====================================================================
func TestMentionHTTPNotifyContent(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	c := e.newPerson(t, "active")
	outsider := e.newPerson(t, "none")
	lc, lid := e.addMember(t)
	light := memP{lc, lid}
	owner := e.ownerP()
	mnSetName(t, e, a, "花子")
	mnSetName(t, e, b, "次郎")
	bl := mnLogin(t, e, b)

	b1, b2 := mnDial(t, e, "b-1", b), mnDial(t, e, "b-2", b)
	aL := mnDial(t, e, "a", a)
	cL := mnDial(t, e, "c", c)
	ownerL := mnDial(t, e, "owner", owner)
	outL := mnDial(t, e, "外の人", outsider)
	lightL := mnDial(t, e, "のぞき見の人", light)
	others := func(except ...*mnLine) []*mnLine {
		var out []*mnLine
		for _, l := range []*mnLine{b1, b2, aL, cL, ownerL, outL, lightL} {
			skip := false
			for _, x := range except {
				if x == l {
					skip = true
				}
			}
			if !skip {
				out = append(out, l)
			}
		}
		return out
	}

	// 1. 名前で呼ぶ。
	m := mnSend(t, e, a, e.pub, "@"+bl+" 会議です @zzzzzzzz", []string{bl}, false)
	got := mnWantNotify(t, e, "名前", []*mnLine{b1, b2}, others(b1, b2))
	for _, l := range []*mnLine{b1, b2} {
		ev, ok := got[l]
		if !ok {
			continue
		}
		n := ev.Notify
		if ev.WorkspaceID != e.wid || ev.ConversationID != e.pub || ev.Seq != m.Seq {
			t.Errorf("%s: 知らせの外側 = ws %d・会話 %d・seq %d、ほしいのは %d・%d・%d", l.name, ev.WorkspaceID, ev.ConversationID, ev.Seq, e.wid, e.pub, m.Seq)
		}
		if n.MessageID != m.ID || n.ParentID != 0 || n.ConversationKind != "channel" || n.SenderName != "花子" || n.Reason != "mention" {
			t.Errorf("%s: notify = %+v", l.name, *n)
		}
		if n.Text != "@次郎 会議です @zzzzzzzz" {
			t.Errorf("%s: text = %q、ほしいのは \"@次郎 会議です @zzzzzzzz\"（宛先の @ID だけ @表示名 に直す）", l.name, n.Text)
		}
		if !strings.Contains(n.ConversationName, "pub") {
			t.Errorf("%s: conversation_name = %q（pub を含むはず）", l.name, n.ConversationName)
		}
	}

	// 2. 大文字で書いた ID も、表示名に直る。
	mnSend(t, e, a, e.pub, "@"+strings.ToUpper(bl)+" おねがい", []string{bl}, false)
	got = mnWantNotify(t, e, "大文字", []*mnLine{b1, b2}, others(b1, b2))
	if ev, ok := got[b1]; ok && ev.Notify.Text != "@次郎 おねがい" {
		t.Errorf("大文字の ID の text = %q", ev.Notify.Text)
	}

	// 3. @channel。送った a・のぞき見の light・外の人には届かない。
	mnSend(t, e, a, e.pub, "@channel 全員へ", nil, true)
	got = mnWantNotify(t, e, "@channel", []*mnLine{ownerL, b1, b2, cL}, others(ownerL, b1, b2, cL))
	for l, ev := range got {
		if ev.Notify.Reason != "channel" {
			t.Errorf("@channel の %s: reason = %q", l.name, ev.Notify.Reason)
		}
	}

	// 4. 名前も書いた人は mention・1 つだけ。
	mnSend(t, e, a, e.pub, "@channel @"+bl, []string{bl}, true)
	got = mnWantNotify(t, e, "名前＋@channel", []*mnLine{ownerL, b1, b2, cL}, others(ownerL, b1, b2, cL))
	if ev, ok := got[b1]; ok && ev.Notify.Reason != "mention" {
		t.Errorf("名前＋@channel の b: reason = %q、ほしいのは mention", ev.Notify.Reason)
	}
	if ev, ok := got[cL]; ok && ev.Notify.Reason != "channel" {
		t.Errorf("名前＋@channel の c: reason = %q、ほしいのは channel", ev.Notify.Reason)
	}

	// 5. 自分への @ は、誰にも届かない。
	mnSend(t, e, a, e.pub, "自分に @"+mnLogin(t, e, a), []string{mnLogin(t, e, a)}, false)
	mnWantNotify(t, e, "自分への @", nil, others())

	// 6. 返信。
	r := mnReply(t, e, a, e.pub, m.ID, "返信 @"+bl, []string{bl}, false)
	got = mnWantNotify(t, e, "返信", []*mnLine{b1, b2}, others(b1, b2))
	if ev, ok := got[b1]; ok {
		if ev.Notify.ParentID != m.ID || ev.Notify.MessageID != r.ID || ev.Seq != r.Seq {
			t.Errorf("返信の notify = %+v・seq %d、ほしいのは parent_id %d・message_id %d・seq %d", *ev.Notify, ev.Seq, m.ID, r.ID, r.Seq)
		}
	}

	// 7. 長い本文。「@次郎 」（4 文字）に直したあとで 100 文字。ちょうど 100 文字なら「…」は付かない。
	mnSend(t, e, a, e.pub, "@"+bl+" "+strings.Repeat("あ", 96), []string{bl}, false)
	got = mnWantNotify(t, e, "100 文字ちょうど", []*mnLine{b1, b2}, others(b1, b2))
	if ev, ok := got[b1]; ok && (utf8.RuneCountInString(ev.Notify.Text) != 100 || strings.HasSuffix(ev.Notify.Text, "…")) {
		t.Errorf("100 文字ちょうどの text = %q（%d 文字）", ev.Notify.Text, utf8.RuneCountInString(ev.Notify.Text))
	}
	mnSend(t, e, a, e.pub, "@"+bl+" "+strings.Repeat("あ", 150), []string{bl}, false)
	got = mnWantNotify(t, e, "100 文字をこえる", []*mnLine{b1, b2}, others(b1, b2))
	if ev, ok := got[b1]; ok {
		txt := ev.Notify.Text
		if utf8.RuneCountInString(txt) != 101 || !strings.HasSuffix(txt, "…") || !strings.HasPrefix(txt, "@次郎 ") {
			t.Errorf("長い本文の text = %q（%d 文字）、ほしいのは「@次郎 」で始まり、100 文字＋「…」", txt, utf8.RuneCountInString(txt))
		}
		if strings.Contains(txt, bl) {
			t.Errorf("長い本文の text にユーザー ID が残っている: %q", txt)
		}
	}

	// 8. DM。
	dm := dmtMustStart(t, e, a, b.id)
	dmMsg := mnDecode(t, mnPost(t, e, a, dm, "DM です", nil, false, wsKey(t), 0), http.StatusCreated)
	got = mnWantNotify(t, e, "DM", []*mnLine{b1, b2}, others(b1, b2))
	if ev, ok := got[b1]; ok {
		n := ev.Notify
		if n.Reason != "dm" || n.ConversationKind != "dm" || n.ConversationName != "花子" || n.SenderName != "花子" || n.Text != "DM です" || n.MessageID != dmMsg.ID {
			t.Errorf("DM の notify = %+v", *n)
		}
		if ev.ConversationID != dm || ev.WorkspaceID != e.wid {
			t.Errorf("DM の知らせの外側 = ws %d・会話 %d", ev.WorkspaceID, ev.ConversationID)
		}
	}
	mnDecode(t, mnPost(t, e, a, dm, "DM で @"+bl, []string{bl}, false, wsKey(t), 0), http.StatusCreated)
	mnWantNotify(t, e, "DM で @", []*mnLine{b1, b2}, others(b1, b2)) // 1 つだけ（二重に出さない）
}

// 場面 27・設計書 2.1 の notify：会話の名前（チャンネルは名前だけ。「#」は画面が付ける）。
// サーバーが「#」を付けると、画面の「発言した人（#名前）」が「##名前」になる。
func TestMentionHTTPNotifyChannelName(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	bl := mnLogin(t, e, b)
	line := mnDial(t, e, "b", b)
	mnSend(t, e, a, e.pub, "@"+bl, []string{bl}, false)
	got := mnWantNotify(t, e, "名前", []*mnLine{line}, nil)
	if ev, ok := got[line]; ok && ev.Notify.ConversationName != "pub" {
		t.Errorf("conversation_name = %q、ほしいのは \"pub\"（2.1「チャンネルは名前だけ」）", ev.Notify.ConversationName)
	}
}

// =====================================================================
// 場面 33・41・44・40：届かない notify
//
// | 出来事                                      | b の線 |
// | 本文が空（422）・合言葉が不正（400）         | 届かない |
// | ワークスペース外の人が送る（404）            | 届かない |
// | ログインなし（401）                          | 届かない |
// | 同じ合言葉の 2 回目（200）                   | 届かない（1 回目だけ 1 つ） |
// | プライベートに入っていない人への @           | 届かない（ただの文字） |
// | notify が届いたとき、メッセージと宛先の行は DB に確定している | |
// =====================================================================
func TestMentionHTTPNotifyNotSent(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	outsider := e.newPerson(t, "none")
	lc, lid := e.addMember(t)
	light := memP{lc, lid} // general にだけ入っている（priv には入っていない）
	bl := mnLogin(t, e, b)
	ll := mnLogin(t, e, light)
	bLine := mnDial(t, e, "b", b)
	lLine := mnDial(t, e, "light", light)

	// 断られた送信。
	if rec := mnPost(t, e, a, e.pub, "   ", []string{bl}, false, wsKey(t), 0); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("空の本文 = %d", rec.Code)
	}
	if rec := mnPost(t, e, a, e.pub, "@"+bl, []string{bl}, false, "short", 0); rec.Code != http.StatusBadRequest {
		t.Fatalf("不正な合言葉 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := mnPost(t, e, outsider, e.pub, "@"+bl, []string{bl}, false, wsKey(t), 0); rec.Code != http.StatusNotFound {
		t.Fatalf("外の人の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := mnPost(t, e, memP{}, e.pub, "@"+bl, []string{bl}, false, wsKey(t), 0); rec.Code != http.StatusUnauthorized {
		t.Fatalf("ログインなし = %d", rec.Code)
	}
	mnWantNotify(t, e, "断られた送信のあと", nil, []*mnLine{bLine, lLine})

	// 同じ合言葉の 2 回目。
	key := wsKey(t)
	first := mnDecode(t, mnPost(t, e, a, e.pub, "@"+bl+" 1 回目", []string{bl}, false, key, 0), http.StatusCreated)
	got := mnWantNotify(t, e, "1 回目", []*mnLine{bLine}, []*mnLine{lLine})
	// 届いたときには、もう DB に確定している（保存し終えてから送る）。
	if ev, ok := got[bLine]; ok {
		if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE id = $1`, ev.Notify.MessageID); n != 1 {
			t.Errorf("notify が届いたのに、メッセージが DB にない（%d 行）", n)
		}
		if n := wsCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id = $1 AND user_id = $2`, ev.Notify.MessageID, b.id); n != 1 {
			t.Errorf("notify が届いたのに、宛先の行が DB にない（%d 行）", n)
		}
	}
	mnDecode(t, mnPost(t, e, a, e.pub, "@"+bl+" 1 回目", []string{bl}, false, key, 0), http.StatusOK)
	mnWantNotify(t, e, "2 回目", nil, []*mnLine{bLine, lLine})
	if n := wsCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id = $1`, first.ID); n != 1 {
		t.Errorf("2 回目のあとの宛先の行 = %d、ほしいのは 1", n)
	}

	// プライベート priv に入っていない light への @ は、ただの文字。
	m := mnSend(t, e, a, e.priv, "@"+ll+" @"+bl, []string{ll, bl}, false)
	if !mnSame(mnIDs(m), []int64{b.id}) {
		t.Errorf("priv の mentions = %v、b だけのはず", m.Mentions)
	}
	mnWantNotify(t, e, "priv の @", []*mnLine{bLine}, []*mnLine{lLine})
}

// =====================================================================
// 場面 37・36・51・L-19：キックされた・やめた人には、そのあとの notify が届かない（線が残っていても）
// =====================================================================
func TestMentionHTTPNotifyAfterKickAndLeave(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	c := e.newPerson(t, "active")
	bl, cl := mnLogin(t, e, b), mnLogin(t, e, c)
	bLine := mnDial(t, e, "b", b)
	cLine := mnDial(t, e, "c", c)

	mnSend(t, e, a, e.pub, "@"+bl+" @"+cl, []string{bl, cl}, false)
	mnWantNotify(t, e, "前", []*mnLine{bLine, cLine}, nil)

	if rec := e.kick(t, e.ownerP(), b.id); rec.Code != http.StatusNoContent && rec.Code != http.StatusOK {
		t.Fatalf("キック = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := e.leave(t, c); rec.Code != http.StatusNoContent && rec.Code != http.StatusOK {
		t.Fatalf("やめる = %d（%s）", rec.Code, rec.Body.String())
	}
	m := mnSend(t, e, a, e.pub, "@"+bl+" @"+cl+" @channel", []string{bl, cl}, true)
	if len(m.Mentions) != 0 {
		t.Errorf("いなくなった人が mentions に入った: %v", m.Mentions)
	}
	mnWantNotify(t, e, "キック・やめたあと", nil, []*mnLine{bLine, cLine})
	if n := wsCount(t, e.pool, `SELECT count(*) FROM mentions WHERE message_id = $1 AND user_id IN ($2, $3)`, m.ID, b.id, c.id); n != 0 {
		t.Errorf("いなくなった人の宛先の行がある（%d 行）", n)
	}
}

// =====================================================================
// 場面 28：編集の notify は、新しく足された人にだけ
//
// | 編集                         | 届く相手 |
// | 「@b」→「@b @c」             | c だけ |
// | 同じ内容を直す               | 誰にも届かない |
// | 「@b @c」→「@c」（b を消す） | 誰にも届かない |
// | 「@c」→「@b @c」（b を戻す） | b だけ |
// | 「@channel」を足す           | 行がなかった人だけ（b・c は前から個人で宛先なので、owner だけ） |
// =====================================================================
func TestMentionHTTPNotifyOnEdit(t *testing.T) {
	e := newMemEnv(t)
	a := e.newPerson(t, "active")
	b := e.newPerson(t, "active")
	c := e.newPerson(t, "active")
	bl, cl := mnLogin(t, e, b), mnLogin(t, e, c)
	owner := e.ownerP()
	mnSetName(t, e, c, "三郎")
	aL, bL, cL, oL := mnDial(t, e, "a", a), mnDial(t, e, "b", b), mnDial(t, e, "c", c), mnDial(t, e, "owner", owner)

	m := mnSend(t, e, a, e.pub, "@"+bl, []string{bl}, false)
	mnWantNotify(t, e, "送る", []*mnLine{bL}, []*mnLine{aL, cL, oL})

	ver := m.ChangeSeq
	edit := func(body string, ids []string, ch bool) {
		t.Helper()
		req := map[string]any{"body": body, "base": ver, "mentions": ids}
		if ch {
			req["mention_channel"] = true
		}
		rec := edxEdit(t, e, a, e.pub, m.ID, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("編集 = %d（%s）", rec.Code, rec.Body.String())
		}
		var r struct {
			Message mnMsg `json:"message"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		ver = r.Message.ChangeSeq
	}

	edit("@"+bl+" @"+cl, []string{bl, cl}, false)
	got := mnWantNotify(t, e, "c を足す", []*mnLine{cL}, []*mnLine{aL, bL, oL})
	if ev, ok := got[cL]; ok && ev.Notify.MessageID != m.ID {
		t.Errorf("編集の notify の message_id = %d、ほしいのは %d", ev.Notify.MessageID, m.ID)
	}
	edit("@"+bl+" @"+cl+" 直した", []string{bl, cl}, false)
	mnWantNotify(t, e, "同じ宛先で直す", nil, []*mnLine{aL, bL, cL, oL})
	edit("@"+cl, []string{cl}, false)
	mnWantNotify(t, e, "b を消す", nil, []*mnLine{aL, bL, cL, oL})
	edit("@"+bl+" @"+cl, []string{bl, cl}, false)
	mnWantNotify(t, e, "b を戻す", []*mnLine{bL}, []*mnLine{aL, cL, oL})
	edit("@channel @"+cl, []string{cl}, true)
	// b・c は前から個人で宛先（b は直前の編集で戻した）なので、届くのは owner だけ（F-18「編集で足したとき」）。
	got = mnWantNotify(t, e, "@channel を足す", []*mnLine{oL}, []*mnLine{aL, bL, cL})
	for l, ev := range got {
		if ev.Notify.Reason != "channel" {
			t.Errorf("@channel を足したときの %s: reason = %q", l.name, ev.Notify.Reason)
		}
	}
}

// =====================================================================
// 場面（F-01・Q-172）：ユーザー ID `channel` は、登録で断る
//
// | ID                 | 結果 |
// | channel            | 422 validation・fields.login_id = 決まりの文 |
// | CHANNEL            | 同じ（大文字は小文字に直して比べる） |
// | channels・channel1・_channel | 登録できる（201） |
// | ふつうの形の違反（ab） | 今までの文（形の文）のまま |
// =====================================================================
func TestMentionHTTPSignupRefusesChannel(t *testing.T) {
	e := newMemEnv(t)
	for _, id := range []string{"channel", "CHANNEL", "Channel"} {
		rec := call(t, e.h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil, nil)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("%q: ステータス = %d、ほしいのは 422（%s）", id, rec.Code, rec.Body.String())
			continue
		}
		body := decodeError(t, rec)
		if body.Code != "validation" || body.Fields[auth.FieldLoginID] != mnMsgLoginIDReserved {
			t.Errorf("%q: code = %q・fields = %v、ほしいのは validation・%q", id, body.Code, body.Fields, mnMsgLoginIDReserved)
		}
		if sessionCookie(rec) != nil {
			t.Errorf("%q: 断ったのにログインの札が返った", id)
		}
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM users WHERE login_id = 'channel' AND password_hash <> 'dummy-hash'`); n != 0 {
		t.Errorf("断ったのに、ユーザー channel が作られた（%d 件）", n)
	}
	for _, id := range []string{"channels", "channel1", "_channel", "xchannel"} {
		rec := call(t, e.h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil, nil)
		// 重ならない ID にするため、ほかのテストで使われていれば 422（もう使われている）になる。そのときは別の ID で試す。
		if rec.Code == http.StatusUnprocessableEntity {
			if msg := decodeError(t, rec).Fields[auth.FieldLoginID]; msg == mnMsgLoginIDReserved {
				t.Errorf("%q は使えるはずなのに「使えません」と断られた", id)
			}
			continue
		}
		if rec.Code != http.StatusCreated {
			t.Errorf("%q: ステータス = %d、ほしいのは 201（%s）", id, rec.Code, rec.Body.String())
		}
	}
	// 形の違反は、今までの文のまま。
	rec := call(t, e.h, http.MethodPost, "/api/signup", signupRequest{LoginID: "ab", Password: goodPassword, DisplayName: "太郎"}, nil, nil)
	if msg := decodeError(t, rec).Fields[auth.FieldLoginID]; !strings.Contains(msg, "3〜20 文字") {
		t.Errorf("形の違反の文 = %q", msg)
	}
}
