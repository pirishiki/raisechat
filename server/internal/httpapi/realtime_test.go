package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// すぐ届く仕組み（GET /ws）のテスト。根拠は、機能定義書の「2.1 すぐ届く仕組み」と F-11。
//
// テストの決まり：
//   - テストごとに、新しいユーザー・ワークスペース・Hub・テスト用サーバーを作る（並べて動かしても重ならない）。
//   - 待つときは必ず時間切れをつける。sleep で順番を決めない。
//     線が登録されたことは、hello が届いたことで分かる（サーバーは hello を送る前に登録する決まり）。
//   - 「届かないこと」は時間で決めない（要件定義書の Q-275）。目印（会話の番号が負の channels の知らせ）を
//     Hub から全員の線に配り、目印が届くまでに来なかったことで確かめる。知らせは線ごとに配った順に届き、
//     サーバーは返事を書く前に知らせを配り終える（配る処理は、どれも呼び出しを扱う処理の中で、返事より前にある）ので、
//     目印が届いた時点で、それより前の操作の知らせは全部届いている。ping は来てもよいので、type で見分ける。
//   - 待つときの見切りは testwait（合否には使わない）。
//   - 受け取りは、線ごとの別の goroutine で行う（読み取りに時間切れをつけると、線が閉じてしまうため）。

const (
	rtCodeUnauthenticated websocket.StatusCode = 4401
	rtCodeUserChanged     websocket.StatusCode = 4409
)

// rtEvent は、サーバーから届く知らせの形（約束どおり）。
type rtEvent struct {
	Type           string `json:"type"`
	WorkspaceID    int64  `json:"workspace_id"`
	ConversationID int64  `json:"conversation_id"`
	Seq            int64  `json:"seq"`
}

// rtClient は、つないだ線 1 本。届いた知らせを msgs に溜め、閉じられたら done を閉じる。
type rtClient struct {
	conn *websocket.Conn
	hub  *realtime.Hub // 目印を配るため（dial が入れる）
	msgs chan rtEvent
	done chan struct{}
	err  error // done が閉じる前に書く
}

// rtIsMarker は、テストが配った目印かを返す（本物の会話の番号は正の数なので、負の数なら目印）。
func rtIsMarker(ev rtEvent) bool {
	return ev.Type == realtime.TypeChannels && ev.ConversationID < 0
}

// rtBroadcastMarker は、目印を hub につながっている全員の線に配り、その番号を返す（呼ぶたびに違う負の数）。
func rtBroadcastMarker(hub *realtime.Hub) int64 {
	marker := -atomic.AddInt64(&edxMarkerSeq, 1)
	hub.Broadcast(realtime.Event{Type: realtime.TypeChannels, ConversationID: marker})
	return marker
}

// rtGiveUp は、見切りの時刻（いまから testwait の長さ。合否には使わない）。
func rtGiveUp() time.Time { return time.Now().Add(testwait.GiveUp) }

func newRTClient(t *testing.T, conn *websocket.Conn) *rtClient {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	c := &rtClient{conn: conn, msgs: make(chan rtEvent, 1024), done: make(chan struct{})}
	t.Cleanup(func() {
		cancel()
		_ = conn.CloseNow()
	})
	go func() {
		defer close(c.done)
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				c.err = err
				return
			}
			var ev rtEvent
			if err := json.Unmarshal(data, &ev); err != nil {
				c.err = err
				return
			}
			c.msgs <- ev
		}
	}()
	return c
}

const (
	rtTimeout = iota
	rtGotEvent
	rtClosed
)

// poll は、知らせが 1 つ届く・線が閉じられる・見切りのどれかまで待つ。
// ほかの確かめが配った目印は読み飛ばす（目印は全員の線に届くので、その線を読むほかの確かめの邪魔をしない）。
func (c *rtClient) poll(until time.Time) (rtEvent, int) {
	return c.pollFor(until, 0)
}

// pollFor は poll と同じだが、番号が marker の目印だけは読み飛ばさずに返す（marker が 0 なら、目印は全部読み飛ばす）。
func (c *rtClient) pollFor(until time.Time, marker int64) (rtEvent, int) {
	timer := time.NewTimer(time.Until(until))
	defer timer.Stop()
	for {
		var ev rtEvent
		select {
		case ev = <-c.msgs:
		case <-timer.C:
			return rtEvent{}, rtTimeout
		case <-c.done:
			// 閉じる前に届いていた分を先に渡す。
			select {
			case ev = <-c.msgs:
			default:
				return rtEvent{}, rtClosed
			}
		}
		if rtIsMarker(ev) && (marker == 0 || ev.ConversationID != marker) {
			continue
		}
		return ev, rtGotEvent
	}
}

// untilMarker は、目印 marker が届くまで読み、その前に来た ping 以外の知らせを返す。
// 線が閉じられたら closed を true にして、そこまでの分を返す。見切りまで目印が来なければ落とす（合否ではなく、止まらないため）。
func (c *rtClient) untilMarker(t *testing.T, marker int64, label string) (got []rtEvent, closed bool) {
	t.Helper()
	until := rtGiveUp()
	for {
		ev, kind := c.pollFor(until, marker)
		switch kind {
		case rtTimeout:
			t.Fatalf("%s: 目印が見切り（合否ではない）までに届きません", label)
		case rtClosed:
			return got, true
		}
		if ev.ConversationID == marker && rtIsMarker(ev) {
			return got, false
		}
		if ev.Type != realtime.TypePing {
			got = append(got, ev)
		}
	}
}

// next は、type が want の知らせが届くまで待つ（ping は読み飛ばす。want が ping のときは ping を返す）。
func (c *rtClient) next(t *testing.T, want string) rtEvent {
	t.Helper()
	until := rtGiveUp()
	for {
		ev, kind := c.poll(until)
		switch kind {
		case rtTimeout:
			t.Fatalf("%q の知らせが届きません", want)
		case rtClosed:
			t.Fatalf("%q を待っている間に線が閉じられました（%v）", want, c.err)
		}
		if ev.Type == want {
			return ev
		}
		if ev.Type == realtime.TypePing {
			continue
		}
		t.Fatalf("%q を待っていたのに、%+v が届きました", want, ev)
	}
}

// expectNone は、それまでの操作の知らせのうち、ping 以外がこの線に届いておらず、線も閉じられていないことを確かめる。
// 時間で待たない：目印を配り、目印が届くまでに何も来なかったことで決める（要件定義書の Q-275）。
func (c *rtClient) expectNone(t *testing.T, label string) {
	t.Helper()
	got, closed := c.untilMarker(t, rtBroadcastMarker(c.hub), label)
	for _, ev := range got {
		t.Errorf("%s: 届かないはずの知らせが届きました: %+v", label, ev)
	}
	if closed {
		t.Fatalf("%s: 閉じてはいけない線が閉じられました（%v）", label, c.err)
	}
	if len(got) > 0 {
		t.FailNow()
	}
}

// waitClose は、線が閉じられるのを待ち、閉じる番号を返す。閉じるまでに ping 以外が届いたら失敗にする（hello を含む）。
func (c *rtClient) waitClose(t *testing.T, label string) websocket.StatusCode {
	t.Helper()
	until := rtGiveUp()
	for {
		ev, kind := c.poll(until)
		switch kind {
		case rtTimeout:
			t.Fatalf("%s: 線が閉じられません", label)
		case rtClosed:
			return websocket.CloseStatus(c.err)
		}
		if ev.Type != realtime.TypePing {
			t.Fatalf("%s: 閉じる前に %+v が届きました", label, ev)
		}
	}
}

func (c *rtClient) wantClose(t *testing.T, want websocket.StatusCode, label string) {
	t.Helper()
	if got := c.waitClose(t, label); got != want {
		t.Errorf("%s: 閉じる番号 = %d、ほしいのは %d（%v）", label, got, want, c.err)
	}
}

// rtEnv は、ログインした人 1 人と、その人のワークスペース・general・Hub・テスト用サーバー。
type rtEnv struct {
	msgEnv
	hub     *realtime.Hub
	srv     *httptest.Server
	loginID string
	store   *storage.Memory // 置き場（メモリー）。添付・アバターの打ち切りのテストが、残ったファイルを見る
}

func newRTEnv(t *testing.T, opts Options) rtEnv {
	t.Helper()
	return newRTEnvWith(t, testServerConfig{opts: opts})
}

// newRTEnvWith は、組み立ての違い（QueryTracer など）を渡せる newRTEnv（L-47 の打ち切りのテストが使う）。
func newRTEnvWith(t *testing.T, cfg testServerConfig) rtEnv {
	t.Helper()
	s := newTestServer(t, cfg)
	h, pool, hub := s.h, s.pool, s.hub
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	// 後に登録したものが先に動く：Hub を先に止めて、つながっている線を閉じてからサーバーを閉じる。
	t.Cleanup(hub.Shutdown)

	id := newID(t)
	c := signup(t, h, id)
	created := wsMustCreate(t, h, c, "すぐ届くテスト")
	return rtEnv{
		msgEnv:  msgEnv{h: h, pool: pool, c: c, uid: wsUserID(t, pool, id), wid: created.Workspace.ID, cid: created.GeneralConversationID},
		hub:     hub,
		srv:     srv,
		loginID: id,
		store:   s.store,
	}
}

func (e rtEnv) wsURL(query string) string {
	return "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/ws" + query
}

// cookieHeader は、Cookie ヘッダーに入れる文字（名前=値だけ）。
func cookieHeader(c *http.Cookie) string { return c.Name + "=" + c.Value }

// dial は、つなぐ。cookie が nil なら Cookie なし。origin が空なら Origin なし。
func (e rtEnv) dial(t *testing.T, cookie *http.Cookie, query, origin string) (*rtClient, *http.Response, error) {
	t.Helper()
	header := http.Header{}
	if cookie != nil {
		header.Set("Cookie", cookieHeader(cookie))
	}
	if origin != "" {
		header.Set("Origin", origin)
	}
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	conn, resp, err := websocket.Dial(ctx, e.wsURL(query), &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		return nil, resp, err
	}
	c := newRTClient(t, conn)
	c.hub = e.hub
	return c, resp, nil
}

// connect は、つないで、最初の知らせが hello であることまで確かめる。
func (e rtEnv) connect(t *testing.T, cookie *http.Cookie, query string) *rtClient {
	t.Helper()
	c := e.connectNoHello(t, cookie, query, "")
	if ev := c.next(t, realtime.TypeHello); ev.Type != realtime.TypeHello {
		t.Fatalf("最初の知らせ = %+v", ev)
	}
	return c
}

// connectNoHello は、つなぐところまで（つながること自体は必須）。
func (e rtEnv) connectNoHello(t *testing.T, cookie *http.Cookie, query, origin string) *rtClient {
	t.Helper()
	c, resp, err := e.dial(t, cookie, query, origin)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("つなげません: %v（ステータス %d）", err, status)
	}
	return c
}

// postAs は、その人の札で、この会話に送る。
func (e rtEnv) postAs(t *testing.T, cookie *http.Cookie, body, key string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]string{"body": body, "client_key": key}, cookie, nil)
}

// 会話の仲間を足す：登録して、同じワークスペースと会話に入れる（message_clientkey_test.go の助け）。

// ログインしてつなぐと、最初に hello が届く。つながっている線として数えられる。
func TestWSHelloAfterLogin(t *testing.T) {
	e := newRTEnv(t, Options{})
	c := e.connect(t, e.c, "")
	_ = c
	if n := e.hub.Count(); n != 1 {
		t.Errorf("hello のあとの Count = %d、ほしいのは 1", n)
	}
	// 同じ札でもう 1 本（タブが 2 つ）。
	e.connect(t, e.c, "")
	if n := e.hub.Count(); n != 2 {
		t.Errorf("2 本目の hello のあとの Count = %d、ほしいのは 2", n)
	}
}

// ログインなし（Cookie なし・でたらめな Cookie）→ hello は届かず、4401 で閉じる。
func TestWSUnauthenticated(t *testing.T) {
	e := newRTEnv(t, Options{})
	cases := []struct {
		name   string
		cookie *http.Cookie
	}{
		{"Cookie なし", nil},
		{"でたらめな札", &http.Cookie{Name: sessionCookieName, Value: "detarame-na-fuda"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := e.connectNoHello(t, tc.cookie, "", "")
			c.wantClose(t, rtCodeUnauthenticated, tc.name)
		})
	}
	if n := e.hub.Count(); n != 0 {
		t.Errorf("ログインしていない線が数えられています: Count = %d", n)
	}
}

// ?user= の確かめ：別の人の番号 → 4409。形が壊れている → 1008。自分の番号・なし → hello。
func TestWSUserParam(t *testing.T) {
	e := newRTEnv(t, Options{})
	otherID := newID(t)
	signup(t, e.h, otherID)
	otherUID := wsUserID(t, e.pool, otherID)

	own := itoa(e.uid)
	tests := []struct {
		name      string
		query     string
		wantHello bool
		wantCode  websocket.StatusCode
	}{
		{"自分の番号", "?user=" + own, true, 0},
		{"user なし", "", true, 0},
		{"別の人の番号", "?user=" + itoa(otherUID), false, rtCodeUserChanged},
		{"abc", "?user=abc", false, websocket.StatusPolicyViolation},
		{"0", "?user=0", false, websocket.StatusPolicyViolation},
		{"先頭が 0（01）", "?user=01", false, websocket.StatusPolicyViolation},
		{"先頭が 0（自分の番号の前に 0）", "?user=0" + own, false, websocket.StatusPolicyViolation},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.wantHello {
				e.connect(t, e.c, tt.query)
				return
			}
			c := e.connectNoHello(t, e.c, tt.query, "")
			c.wantClose(t, tt.wantCode, tt.name)
		})
	}
}

// よそのサイトのページからの頼みは、つなぐ前に 403 で断る。自分のサイトからならつながる。
func TestWSOrigin(t *testing.T) {
	e := newRTEnv(t, Options{})

	for _, origin := range []string{"https://evil.example", "http://127.0.0.1.evil.example", "null"} {
		_, resp, err := e.dial(t, e.c, "", origin)
		if err == nil {
			t.Errorf("Origin %q なのにつながりました", origin)
			continue
		}
		if resp == nil || resp.StatusCode != http.StatusForbidden {
			got := 0
			if resp != nil {
				got = resp.StatusCode
			}
			t.Errorf("Origin %q のステータス = %d、ほしいのは 403（%v）", origin, got, err)
		}
	}
	if n := e.hub.Count(); n != 0 {
		t.Errorf("断ったのに線が数えられています: Count = %d", n)
	}

	// 自分のサイト（テスト用サーバーと同じ host）からは、つながって hello が届く。
	c := e.connectNoHello(t, e.c, "", e.srv.URL)
	c.next(t, realtime.TypeHello)
}

// メッセージを送ると、同じ会話を読める人の全部の線（送った本人の別の線も）に message の知らせが届く。
func TestWSMessageIsDeliveredToReaders(t *testing.T) {
	e := newRTEnv(t, Options{})
	cookieB, _ := e.addSecondUser(t)

	a1 := e.connect(t, e.c, "")
	a2 := e.connect(t, e.c, "") // 送った本人の別のタブ
	b := e.connect(t, cookieB, "")

	rec := e.postAs(t, e.c, "こんにちは", wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	var sent msgSendBody
	if err := json.Unmarshal(rec.Body.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	want := rtEvent{Type: realtime.TypeMessage, WorkspaceID: e.wid, ConversationID: e.cid, Seq: sent.Message.Seq}
	if want.Seq != 1 {
		t.Fatalf("返事の seq = %d、ほしいのは 1", want.Seq)
	}
	for name, c := range map[string]*rtClient{"送った本人の線 1": a1, "送った本人の線 2": a2, "ほかの読める人": b} {
		if got := c.next(t, realtime.TypeMessage); got != want {
			t.Errorf("%s: 知らせ = %+v、ほしいのは %+v", name, got, want)
		}
	}

	// 別の人が送ったときも、本人を含めて全員に届く（seq は 2）。
	rec = e.postAs(t, cookieB, "B からの返事", wsKey(t))
	if rec.Code != http.StatusCreated {
		t.Fatalf("B の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	for name, c := range map[string]*rtClient{"A の線 1": a1, "A の線 2": a2, "B の線": b} {
		if got := c.next(t, realtime.TypeMessage); got.Seq != 2 || got.ConversationID != e.cid {
			t.Errorf("%s: 2 件目の知らせ = %+v", name, got)
		}
	}
}

// その会話を読めない人（別のワークスペースの人・ワークスペースにいるが会話に入っていない人）の線には、知らせそのものが届かない。
func TestWSMessageIsNotDeliveredToOutsiders(t *testing.T) {
	e := newRTEnv(t, Options{})
	// 「会話に入っていない人」に届かないことを確かめるので、プライベートチャンネルにしておく
	// （パブリックチャンネルの知らせは、入っていないメンバーにも届く。Q-62）。
	makePrivate(t, e.pool, e.cid)

	// 別のワークスペースの人。
	otherID := newID(t)
	cookieC := signup(t, e.h, otherID)
	wsMustCreate(t, e.h, cookieC, "よそのワークスペース")

	// 同じワークスペースにいるが、会話には入っていない人。
	idD := newID(t)
	cookieD := signup(t, e.h, idD)
	uidD := wsUserID(t, e.pool, idD)
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uidD); err != nil {
		t.Fatal(err)
	}

	a := e.connect(t, e.c, "")
	c := e.connect(t, cookieC, "")
	d := e.connect(t, cookieD, "")

	if rec := e.postAs(t, e.c, "読めない人には秘密", wsKey(t)); rec.Code != http.StatusCreated {
		t.Fatalf("送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	// 読める本人には届く（これが届いたあとに、読めない人の線を見る）。
	a.next(t, realtime.TypeMessage)
	c.expectNone(t, "別のワークスペースの人")
	d.expectNone(t, "会話に入っていない人")
}

// 同じ合言葉で 2 回送る（2 回目は 200）と、2 回目も知らせが届く。
func TestWSMessageIsNotifiedAgainOnReplay(t *testing.T) {
	e := newRTEnv(t, Options{})
	c := e.connect(t, e.c, "")
	key := wsKey(t)

	if rec := e.postAs(t, e.c, "二重に送る", key); rec.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", rec.Code, rec.Body.String())
	}
	first := c.next(t, realtime.TypeMessage)

	if rec := e.postAs(t, e.c, "二重に送る", key); rec.Code != http.StatusOK {
		t.Fatalf("2 回目 = %d（%s）、200 のはず", rec.Code, rec.Body.String())
	}
	second := c.next(t, realtime.TypeMessage)
	if second != first {
		t.Errorf("2 回目の知らせ = %+v、ほしいのは 1 回目と同じ %+v", second, first)
	}
	if n := e.rows(t); n != 1 {
		t.Errorf("行 = %d、ほしいのは 1", n)
	}
}

// 入力のエラー（422）や 404 の送信では、知らせは届かない。
func TestWSNoNotificationWhenSendFails(t *testing.T) {
	e := newRTEnv(t, Options{})
	c := e.connect(t, e.c, "")

	if rec := e.postAs(t, e.c, "", wsKey(t)); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("空の本文 = %d（%s）、422 のはず", rec.Code, rec.Body.String())
	}
	if rec := e.postAs(t, e.c, strings.Repeat("あ", 4001), wsKey(t)); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("長すぎる本文 = %d、422 のはず", rec.Code)
	}
	missing := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid+100000000, ""),
		map[string]string{"body": "ない会話", "client_key": wsKey(t)}, e.c, nil)
	if missing.Code != http.StatusNotFound {
		t.Fatalf("ない会話 = %d、404 のはず", missing.Code)
	}
	c.expectNone(t, "失敗した送信のあと")

	// 対照：成功した送信の知らせは、ちゃんと届く（seq は 1。失敗した送信が番号を使っていない）。
	if rec := e.postAs(t, e.c, "これは入る", wsKey(t)); rec.Code != http.StatusCreated {
		t.Fatalf("成功する送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	if got := c.next(t, realtime.TypeMessage); got.Seq != 1 {
		t.Errorf("成功した送信の seq = %d、ほしいのは 1", got.Seq)
	}
}

// ログアウトすると、その札でつないでいた線が 4401 で閉じられる。同じ人の、別の札の線は閉じられない。
func TestWSLogoutClosesOnlyThatSession(t *testing.T) {
	e := newRTEnv(t, Options{})

	// もう 1 回ログインして、別の札を作る。
	rec := call(t, e.h, http.MethodPost, "/api/login", loginRequest{LoginID: e.loginID, Password: goodPassword}, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("2 回目のログイン = %d（%s）", rec.Code, rec.Body.String())
	}
	second := sessionCookie(rec)
	if second == nil || second.Value == e.c.Value {
		t.Fatalf("別の札ができていません: %+v", second)
	}

	first1 := e.connect(t, e.c, "")
	first2 := e.connect(t, e.c, "") // 同じ札の 2 本目
	other := e.connect(t, second, "")

	if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, e.c, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("ログアウト = %d", rec.Code)
	}

	first1.wantClose(t, rtCodeUnauthenticated, "ログアウトした札の線 1")
	first2.wantClose(t, rtCodeUnauthenticated, "ログアウトした札の線 2")
	other.expectNone(t, "ログアウトしていない別の札の線")

	// 別の札の線は、そのあとも使える。
	if rec := e.postAs(t, second, "まだ使える", wsKey(t)); rec.Code != http.StatusCreated {
		t.Fatalf("別の札の送信 = %d（%s）", rec.Code, rec.Body.String())
	}
	other.next(t, realtime.TypeMessage)
	if n := e.hub.Count(); n != 1 {
		t.Errorf("Count = %d、ほしいのは 1", n)
	}
}

// 10 秒ごとの ping（テストでは 50 ミリ秒）が、繰り返し届く。
func TestWSPingIsRepeated(t *testing.T) {
	e := newRTEnv(t, Options{PingInterval: 50 * time.Millisecond})
	c := e.connect(t, e.c, "")
	for i := 1; i <= 3; i++ {
		if ev := c.next(t, realtime.TypePing); ev.Type != realtime.TypePing {
			t.Fatalf("%d 回目の知らせ = %+v", i, ev)
		}
	}
}

// 期限の切れた札（DB から消えた札）の線は、定期の確かめ（テストでは 50 ミリ秒）で 4401 で閉じられる。
func TestWSExpiredSessionIsClosedByPeriodicCheck(t *testing.T) {
	e := newRTEnv(t, Options{SessionCheckInterval: 50 * time.Millisecond})
	c := e.connect(t, e.c, "")

	// この人の札の行を、DB から直接消す（ログアウトの経路を通らない切れ方）。
	tag, err := e.pool.Exec(context.Background(), `DELETE FROM sessions WHERE user_id = $1`, e.uid)
	if err != nil {
		t.Fatal(err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("消した札の行 = %d、ほしいのは 1", tag.RowsAffected())
	}

	c.wantClose(t, rtCodeUnauthenticated, "札が消えた線")
	if n := e.hub.Count(); n != 0 {
		t.Errorf("Count = %d、ほしいのは 0", n)
	}
}

// 画面のほうから何か送ってきたら、サーバーは線を閉じる（1008）。
func TestWSClientMessageClosesTheConnection(t *testing.T) {
	e := newRTEnv(t, Options{})
	c := e.connect(t, e.c, "")

	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	if err := c.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello"}`)); err != nil {
		t.Fatalf("書き込みに失敗: %v", err)
	}
	c.wantClose(t, websocket.StatusPolicyViolation, "画面から送ったあと")
	waitHubCount(t, e.hub, 0)
}

// サーバーを止める（hub.Shutdown）と、つながっている線が 1001 で閉じられる。
func TestWSShutdownClosesWithGoingAway(t *testing.T) {
	e := newRTEnv(t, Options{})
	c1 := e.connect(t, e.c, "")
	c2 := e.connect(t, e.c, "")

	e.hub.Shutdown()

	c1.wantClose(t, websocket.StatusGoingAway, "止めたあとの線 1")
	c2.wantClose(t, websocket.StatusGoingAway, "止めたあとの線 2")
}

// waitHubCount は、Hub の線の数が want になるのを、時間切れつきで待つ。
func waitHubCount(t *testing.T, hub *realtime.Hub, want int) {
	t.Helper()
	deadline := rtGiveUp()
	for hub.Count() != want {
		if time.Now().After(deadline) {
			t.Fatalf("Count = %d、ほしいのは %d", hub.Count(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}
