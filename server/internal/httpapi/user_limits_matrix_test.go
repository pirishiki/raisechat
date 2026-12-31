package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 操作の回数の上限（docs/matrix-user-limits.md）。番号（R1・H1・L1…）は、そこの場面の番号。
// 数え方そのもの（E1〜E10・T4・T5・T9）は internal/userlimit、線の数え方（L1〜L7・T6・T8・T10）は internal/realtime のテスト。

// ulClock は、手で進める「回数の時計」。止まっているので、テストが遅くても回数は戻らない。
type ulClock struct{ t atomic.Int64 }

func (c *ulClock) now() time.Duration  { return time.Duration(c.t.Load()) }
func (c *ulClock) add(d time.Duration) { c.t.Add(int64(d)) }

func ulEnv(t *testing.T) (atxEnv, *ulClock) {
	t.Helper()
	c := &ulClock{}
	return newAtxEnvWith(t, testServerConfig{opts: Options{userLimitClockForTest: c.now}}), c
}

// ulCall は、受け口の形（pattern）のとおりに 1 回呼ぶ。番号の場所には「ない番号」を入れる（断りの答えも 1 回と数えるので、これで足りる）。
func ulCall(t *testing.T, e atxEnv, c *http.Cookie, pattern string) *httptest.ResponseRecorder {
	t.Helper()
	method, path, _ := strings.Cut(pattern, " ")
	return call(t, e.h, method, fillPath(t, route{pattern: pattern, method: method, path: path}, missingValues), nil, c, nil)
}

func ulWant429(t *testing.T, what string, rec *httptest.ResponseRecorder, seconds int, msg string) {
	t.Helper()
	var b errorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &b); rec.Code != http.StatusTooManyRequests || err != nil {
		t.Fatalf("%s = %d（%s）、429 のはず", what, rec.Code, strings.TrimSpace(rec.Body.String()))
	}
	if b.Code != "rate_limited" || b.RetryAfterSeconds != seconds || b.Message != msg {
		t.Fatalf("%s の返事 = %+v、ほしいのは %d 秒・%q", what, b, seconds, msg)
	}
}

const (
	ulSoon    = "短い時間に操作が多すぎます。少し待ってから、もう一度試してください。"
	ulMinutes = "短い時間に操作が多すぎます。%d 分ほど待ってから、もう一度試してください。"
)

// ulKinds は、設計書の数（K3）。コードの表を写さず、ここに別に書く。
var ulKinds = []struct {
	name    string
	limit   int
	seconds int // 使い切った直後に、1 回分が戻るまで
	msg     string
	routes  []string
}{
	{"R1R2送信", 60, 1, ulSoon, []string{"POST /api/workspaces/{id}/conversations/{conversationID}/messages"}},
	{"R3からR6変更", 120, 1, ulSoon, []string{
		"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/edit",
		"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/delete",
		"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/add",
		"POST /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}/reactions/remove"}},
	{"R7ワークスペース", 10, 360, fmt.Sprintf(ulMinutes, 6), []string{"POST /api/workspaces"}},
	{"R8招待リンク", 30, 120, fmt.Sprintf(ulMinutes, 2), []string{"POST /api/workspaces/{id}/invites"}},
	{"R9R10招待を使う", 30, 2, ulSoon, []string{"GET /api/invites/{token}", "POST /api/invites/{token}/join"}},
	{"R11添付", 200, 18, ulSoon, []string{"POST /api/workspaces/{id}/conversations/{conversationID}/attachments"}},
	{"R12取り消し", 60, 1, ulSoon, []string{"POST /api/attachment-uploads/{uploadKey}/cancel"}},
	{"R13プロフィール", 60, 60, ulSoon, []string{"POST /api/me/profile"}},
	{"プロフィールの締め", 30, 2, ulSoon, []string{"POST /api/me/profile/settle"}},
	{"R14アバター", 30, 120, fmt.Sprintf(ulMinutes, 2), []string{"POST /api/me/avatar-uploads"}},
	{"R15からR23チャンネルとメンバー", 60, 1, ulSoon, []string{
		"POST /api/workspaces/{id}/channels",
		"POST /api/workspaces/{id}/conversations/{conversationID}/delete",
		"POST /api/workspaces/{id}/conversations/{conversationID}/join",
		"POST /api/workspaces/{id}/conversations/{conversationID}/leave",
		"POST /api/workspaces/{id}/conversations/{conversationID}/members",
		"POST /api/workspaces/{id}/dms",
		"POST /api/workspaces/{id}/members/{userID}/kick",
		"POST /api/workspaces/{id}/leave",
		"POST /api/workspaces/{id}/owner"}},
}

// R1〜R23・H4・H6・H7・H12：種類の中の受け口を混ぜて打つと、上限ちょうどまで通り、次からはどの受け口も断られる。
// 別の種類には影響しない（E5）。1 回分が戻れば、また 1 回だけ通る。
// 最後に、全部の種類を使い切ったまま、数えない受け口を全部呼ぶ（R24〜R28・R30）。
func TestUserLimitRoutes(t *testing.T) {
	e, clock := ulEnv(t)
	p := e.outsider(t)
	for _, k := range ulKinds {
		for i := range k.limit {
			r := k.routes[i%len(k.routes)]
			if rec := ulCall(t, e, p.c, r); rec.Code == http.StatusTooManyRequests || rec.Code >= 500 {
				t.Fatalf("%s の %d 回目（%s）= %d（%s）", k.name, i+1, r, rec.Code, rec.Body.String())
			}
		}
		for _, r := range k.routes {
			ulWant429(t, k.name+" の上限のあと（"+r+"）", ulCall(t, e, p.c, r), k.seconds, k.msg)
		}
	}
	counted := map[string]bool{}
	for _, k := range ulKinds {
		for _, r := range k.routes {
			counted[r] = true
		}
	}
	for _, r := range loadRoutes(t) {
		if counted[r.pattern] || r.path == "/ws" || r.path == "/api/logout" {
			continue
		}
		if rec := ulCall(t, e, p.c, r.pattern); rec.Code == http.StatusTooManyRequests {
			t.Errorf("数えない受け口 %s が断られた", r.pattern)
		}
	}
	// 1 回分が戻ると、1 回だけ通る（送信で見る）。
	clock.add(time.Second)
	send := ulKinds[0].routes[0]
	if rec := ulCall(t, e, p.c, send); rec.Code == http.StatusTooManyRequests {
		t.Error("1 秒待ったのに、送信が断られた")
	}
	ulWant429(t, "戻った 1 回を使ったあと", ulCall(t, e, p.c, send), 1, ulSoon)
	// ログアウトも断られない（R30）。
	if rec := ulCall(t, e, p.c, "POST /api/logout"); rec.Code != http.StatusNoContent {
		t.Errorf("ログアウト = %d", rec.Code)
	}
}

// 本番の時計とのつなぎ：時計を差し替えないサーバーで使い切っても、待てば、また通る。
// ほかのテストは止めた時計を使うので、本番の時計が進まない作りになっても気づけない。
func TestUserLimitRealClock(t *testing.T) {
	e := newAtxEnvWith(t, testServerConfig{realLimitClock: true})
	send := ulKinds[0].routes[0]
	giveUp := testwait.After()
	until := func(what string, limited bool) {
		for (ulCall(t, e, e.owner, send).Code == http.StatusTooManyRequests) != limited {
			select {
			case <-giveUp:
				t.Fatal(what)
			default:
			}
			if !limited {
				time.Sleep(20 * time.Millisecond)
			}
		}
	}
	until("いつまでも断られない", true)
	until("待っても、断られたまま", false)
}

// R29：何かを変える受け口（と招待の確かめ）は、全部が「種類の表」か「数えない一覧」のどちらか 1 つにある。
func TestUserLimitTablesCoverRoutes(t *testing.T) {
	exists := map[string]bool{}
	for _, r := range loadRoutes(t) {
		exists[r.pattern] = true
		_, counted := countedRoutes[r.pattern]
		_, uncounted := uncountedRoutes[r.pattern]
		if counted && uncounted {
			t.Errorf("%s が、2 つの表の両方にある", r.pattern)
		}
		if r.method != http.MethodGet && !counted && !uncounted {
			t.Errorf("%s が、数える表（countedRoutes）にも、数えない一覧（uncountedRoutes）にもない", r.pattern)
		}
	}
	// 数える表の受け口は、全部を本当に打って確かめている（TestUserLimitRoutes が使う ulKinds と同じ集まり）。
	// 表に書いただけで、人の確かめ（requireUser）を通らない受け口は、打つと上限で断られないので見つかる。
	hit := map[string]bool{}
	for _, k := range ulKinds {
		for _, r := range k.routes {
			hit[r] = true
			if _, ok := countedRoutes[r]; !ok {
				t.Errorf("ulKinds の %s が、countedRoutes にない", r)
			}
		}
	}
	for p := range countedRoutes {
		if !hit[p] {
			t.Errorf("countedRoutes の %s が、ulKinds にない（上限を確かめていない）", p)
		}
	}
	used := map[string]bool{}
	for p, kind := range countedRoutes {
		if !exists[p] {
			t.Errorf("countedRoutes の %s は、server.go にない", p)
		}
		if _, ok := userLimitRules[kind]; !ok {
			t.Errorf("%s の種類 %s に、上限がない", p, kind)
		}
		used[kind] = true
	}
	for p := range uncountedRoutes {
		if !exists[p] {
			t.Errorf("uncountedRoutes の %s は、server.go にない", p)
		}
	}
	for kind := range userLimitRules {
		if !used[kind] {
			t.Errorf("種類 %s を使う受け口がない", kind)
		}
	}
	for kind := range drainLimits {
		if !used[kind] {
			t.Errorf("drainLimits の種類 %s を使う受け口がない", kind)
		}
	}
}

// H7：秒から文を作る。1 分ちょうどは「少し」、こえたら切り上げた分。
func TestUserLimitMessage(t *testing.T) {
	for s, want := range map[int]string{
		1: ulSoon, 60: ulSoon, 61: fmt.Sprintf(ulMinutes, 2), 120: fmt.Sprintf(ulMinutes, 2), 121: fmt.Sprintf(ulMinutes, 3), 360: fmt.Sprintf(ulMinutes, 6),
	} {
		if got := rateLimitedMessage(s); got != want {
			t.Errorf("%d 秒 = %q、ほしいのは %q", s, got, want)
		}
	}
}

// H6：秒は切り上げて 1 以上（0.001 秒でも 1、1.001 秒は 2）。
func TestUserLimitSecondsRoundUp(t *testing.T) {
	e, clock := ulEnv(t)
	p := e.outsider(t)
	join := "POST /api/invites/{token}/join" // 1 回分は 2 秒
	for range 30 {
		ulCall(t, e, p.c, join)
	}
	for _, tt := range []struct {
		add  time.Duration
		want int
	}{{0, 2}, {999 * time.Millisecond, 2}, {time.Millisecond, 1}, {999 * time.Millisecond, 1}} {
		clock.add(tt.add)
		ulWant429(t, "戻る途中", ulCall(t, e, p.c, join), tt.want, ulSoon)
	}
}

// ulLeft は、送信の残りの回数を数える（使い切る）。
func ulLeft(t *testing.T, e atxEnv, c *http.Cookie) int {
	t.Helper()
	for i := range 200 {
		if ulCall(t, e, c, ulKinds[0].routes[0]).Code == http.StatusTooManyRequests {
			return i
		}
	}
	t.Fatal("200 回打っても断られない")
	return 0
}

// H1・H2・H3：人の確かめ・よそのサイトの守りで断られた分は、だれの回数も減らさない。
func TestUserLimitRefusedBeforeCounting(t *testing.T) {
	e, _ := ulEnv(t)
	path := e.base() + "/conversations/" + itoa(e.cid) + "/messages"
	other := e.outsider(t)
	for range 70 {
		if rec := call(t, e.h, http.MethodPost, path, "{}", nil, nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("ログインなし = %d", rec.Code)
		}
		if rec := call(t, e.h, http.MethodPost, path, "{}", e.owner, expectHeader(other.id)); rec.Code != http.StatusConflict {
			t.Fatalf("人がちがう = %d", rec.Code)
		}
		if rec := call(t, e.h, http.MethodPost, path, "{}", e.owner, map[string]string{"Sec-Fetch-Site": "cross-site"}); rec.Code != http.StatusForbidden {
			t.Fatalf("よそのサイト = %d", rec.Code)
		}
	}
	if left := ulLeft(t, e, e.owner); left != 60 {
		t.Fatalf("本人の残り = %d", left)
	}
	if left := ulLeft(t, e, other.c); left != 60 {
		t.Fatalf("別の人の残り = %d", left)
	}
}

// H5・H8：同じ合言葉の 2 回目も数える。断られた送信・編集・作成は、行も知らせも増やさない。
func TestUserLimitDeniedChangesNothing(t *testing.T) {
	c := &ulClock{}
	e := newRTEnvWith(t, testServerConfig{opts: Options{userLimitClockForTest: c.now}})
	line := e.hub.Subscribe(e.uid, "ul-witness")
	defer e.hub.Unsubscribe(line)
	first := wsKey(t)
	var mid int64
	for i := range 60 {
		rec := e.post(t, "同じ文", first)
		want := http.StatusOK
		if i == 0 {
			want = http.StatusCreated
		}
		if rec.Code != want {
			t.Fatalf("%d 回目 = %d（%s）", i+1, rec.Code, rec.Body.String())
		}
		var b msgSendBody
		mustDecode(t, rec, &b)
		mid = b.Message.ID
	}
	edit := msgPath(e.wid, e.cid, "") + "/" + itoa(mid) + "/edit"
	for range 120 {
		call(t, e.h, http.MethodPost, edit, "{", e.c, nil)
	}
	for range 9 { // 準備で 1 つ作っている
		call(t, e.h, http.MethodPost, "/api/workspaces", "{", e.c, nil)
	}
	for len(line.Events()) > 0 {
		<-line.Events()
	}
	ulWant429(t, "送信", e.post(t, "新しい文", wsKey(t)), 1, ulSoon)
	ulWant429(t, "同じ合言葉の送信", e.post(t, "同じ文", first), 1, ulSoon)
	ulWant429(t, "編集", call(t, e.h, http.MethodPost, edit, map[string]any{"body": "直した", "version": 1}, e.c, nil), 1, ulSoon)
	ulWant429(t, "作成", wsPost(t, e.h, e.c, "断られる", wsKey(t)), 360, fmt.Sprintf(ulMinutes, 6))
	if n := e.rows(t); n != 1 {
		t.Errorf("メッセージの行 = %d", n)
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND body = '同じ文'`, e.cid); n != 1 {
		t.Error("断られた編集で、本文が変わった")
	}
	if n := wsCount(t, e.pool, `SELECT count(*) FROM workspaces WHERE owner_id = $1`, e.uid); n != 1 {
		t.Errorf("ワークスペースの行 = %d", n)
	}
	if n := len(line.Events()); n != 0 {
		t.Errorf("断られたのに、知らせが %d 件届いた", n)
	}
	// 守5・守6：1 秒待てば、同じ合言葉で前のメッセージが返る。
	c.add(time.Second)
	if rec := e.post(t, "同じ文", first); rec.Code != http.StatusOK || e.rows(t) != 1 {
		t.Errorf("待ったあとの送り直し = %d、行 = %d", rec.Code, e.rows(t))
	}
}

// H9・H23・H24・H10：本物の線で、大きい本文・終わりのない本文を断る。
func TestUserLimitDrainsBody(t *testing.T) {
	e, _ := ulEnv(t)
	srv := httptest.NewServer(e.h)
	defer srv.Close()
	send := "/api/workspaces/1/conversations/1/messages"
	attach := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png"
	prf := prfEnv{h: e.h, pool: e.pool}
	saved := prf.mustUpload(t, prfP{c: e.owner, id: e.ownerID}, prfPNG(8, 8))
	for range 200 {
		ulCall(t, e, e.owner, ulKinds[0].routes[0])
		ulCall(t, e, e.owner, "POST /api/me/avatar-uploads")
		ulCall(t, e, e.owner, "POST /api/workspaces/{id}/conversations/{conversationID}/attachments")
	}
	post := func(path string, body io.Reader) (int, error) {
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		req.AddCookie(e.owner)
		res, err := http.DefaultTransport.RoundTrip(req)
		if err != nil {
			return 0, err
		}
		defer func() { _ = res.Body.Close() }()
		_, _ = io.Copy(io.Discard, res.Body)
		return res.StatusCode, nil
	}
	for name, tt := range map[string]struct {
		path string
		size int
	}{"H23 送信 300KB": {send, 300 << 10}, "H9 添付 5MB": {attach, 5 << 20}, "H9 アバター 5MB": {"/api/me/avatar-uploads", 5 << 20}} {
		for range 10 {
			if code, err := post(tt.path, bytes.NewReader(make([]byte, tt.size))); code != http.StatusTooManyRequests {
				t.Fatalf("%s = %d（%v）、429 が届くはず", name, code, err)
			}
		}
	}
	// 通信の部品によっては、読み捨てなくても 429 が届いてしまうので、最後まで読んだことも直に見る。
	// 大きさは、それぞれの受け口が受け取るいちばん大きい本文（読み捨ての上限を小さくしたら、ここが落ちる）。
	for path, size := range map[string]int64{send: 1 << 20, attach: media.MaxVideoBytes, "/api/me/avatar-uploads": media.MaxAvatarBytes} {
		body := &endlessBody{cap: size}
		req := httptest.NewRequest(http.MethodPost, path, body)
		req.AddCookie(e.owner)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != http.StatusTooManyRequests || body.n.Load() < size {
			t.Errorf("H9・H23 %s = %d、読んだのは %d バイト（送ったのは %d）", path, rec.Code, body.n.Load(), size)
		}
	}
	// H24：終わりのない本文。読む量は、種類ごとの上限まで（送る側・受ける側のためる分として 8MB の余裕を見る）。
	const slack = 8 << 20
	for name, tt := range map[string]struct {
		path string
		max  int64
	}{"送信": {send, 1 << 20}, "添付": {attach, media.MaxVideoBytes}, "アバター": {"/api/me/avatar-uploads", media.MaxAvatarBytes}} {
		body := &endlessBody{cap: tt.max + 4*slack}
		_, _ = post(tt.path, body)
		if n := body.n.Load(); n < tt.max || n > tt.max+slack {
			t.Errorf("H24 %s：読まれたのは %d バイト（ほしいのは、上限の %d から、ためる分の余裕まで）", name, n, tt.max)
		}
	}
	// H10：断られても、保存前の画像は残っている（進んでいるアップロードを打ち切る所は、数えたあとにしか通らない）。
	if rec := prf.preview(t, prfP{c: e.owner, id: e.ownerID}, saved.ID, ""); rec.Code != http.StatusOK {
		t.Errorf("H10：前にアップロードした画像 = %d", rec.Code)
	}
}

// H11・H12・H25：招待リンクの確かめは、ログインしていない人は数えず、ログインした人だけ数える。
func TestUserLimitInvitePreview(t *testing.T) {
	e, _ := ulEnv(t)
	p := e.outsider(t)
	preview := "GET /api/invites/{token}"
	for i := range 40 {
		if rec := ulCall(t, e, nil, preview); rec.Code == http.StatusTooManyRequests {
			t.Fatalf("ログインしていない人の %d 回目が断られた", i+1)
		}
	}
	for i := range 30 {
		if rec := ulCall(t, e, p.c, preview); rec.Code != http.StatusNotFound && rec.Code != http.StatusGone {
			t.Fatalf("%d 回目 = %d（%s）", i+1, rec.Code, rec.Body.String())
		}
	}
	ulWant429(t, "31 回目", ulCall(t, e, p.c, preview), 2, ulSoon)
}

// H13・H14：別の機械でも、ログアウトして入り直しても、同じ人なら合わせて数える。
func TestUserLimitSameUserManySessions(t *testing.T) {
	e, _ := ulEnv(t)
	id := newID(t)
	first := signup(t, e.h, id)
	login := func() *http.Cookie {
		rec := call(t, e.h, http.MethodPost, "/api/login", map[string]string{"login_id": id, "password": goodPassword}, nil, nil)
		if c := sessionCookie(rec); c != nil {
			return c
		}
		t.Fatalf("ログイン = %d（%s）", rec.Code, rec.Body.String())
		return nil
	}
	second := login()
	send := ulKinds[0].routes[0]
	for i := range 40 {
		ulCall(t, e, []*http.Cookie{first, second}[i%2], send)
	}
	ulCall(t, e, second, "POST /api/logout")
	if left := ulLeft(t, e, login()); left != 20 {
		t.Fatalf("入り直したあとの残り = %d、ほしいのは 20", left)
	}
}

// H15：キックされた人は、今の断り。使い切ったら 429。
func TestUserLimitKickedPerson(t *testing.T) {
	e, _ := ulEnv(t)
	p := e.member(t)
	e.kick(t, p)
	for i := range 60 {
		if rec := e.send(t, p.c, e.cid, "x", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("%d 回目 = %d", i+1, rec.Code)
		}
	}
	ulWant429(t, "使い切ったあと", e.send(t, p.c, e.cid, "x", nil), 1, ulSoon)
}

// H16：上限を外すと、回数も線も断られない。
func TestUserLimitsOff(t *testing.T) {
	e := newRTEnv(t, Options{UserLimitsOff: true})
	for i := range 70 {
		if rec := e.post(t, "本文", wsKey(t)); rec.Code != http.StatusCreated {
			t.Fatalf("%d 回目 = %d（%s）", i+1, rec.Code, rec.Body.String())
		}
	}
	for range realtime.MaxLinesPerUser {
		e.hub.Subscribe(e.uid, "ul-fill")
	}
	e.connect(t, e.c, "")
}

// ulBreaker は、合図のあとの SQL を失敗させる。only に入れた文字をふくむ SQL だけ。
type ulBreaker struct {
	only  atomic.Pointer[string]
	leave atomic.Pointer[context.CancelFunc] // あれば、相手がいなくなったことにする（499）
}

func (b *ulBreaker) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	only := b.only.Load()
	if only == nil || !strings.Contains(d.SQL, *only) {
		return ctx
	}
	if leave := b.leave.Load(); leave != nil {
		(*leave)()
		return ctx
	}
	broken, cancel := context.WithCancel(ctx)
	cancel()
	return broken
}
func (*ulBreaker) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// H21・H22：人の確かめのあとの失敗・打ち切りは 1 回と数え、確かめの前の分は数えない。
func TestUserLimitCountsFailuresAfterCheck(t *testing.T) {
	for _, tt := range []struct {
		name  string
		only  string
		leave bool
		left  int
	}{
		{"H21 DB の失敗", "conversation", false, 50}, {"H21 相手がいなくなる", "conversation", true, 50},
		{"H22 DB の失敗", "FROM sessions", false, 60}, {"H22 相手がいなくなる", "FROM sessions", true, 60},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, b := &ulClock{}, &ulBreaker{}
			e := newAtxEnvWith(t, testServerConfig{opts: Options{userLimitClockForTest: c.now}, tracer: b})
			b.only.Store(&tt.only)
			for range 10 {
				ctx, cancel := context.WithCancel(context.Background())
				if tt.leave {
					b.leave.Store(&cancel)
				}
				body := `{"body":"x","client_key":"` + wsKey(t) + `"}`
				req := httptest.NewRequestWithContext(ctx, http.MethodPost, e.base()+"/conversations/"+itoa(e.cid)+"/messages", strings.NewReader(body))
				req.AddCookie(e.owner)
				rec := httptest.NewRecorder()
				e.h.ServeHTTP(rec, req)
				cancel()
				want := http.StatusInternalServerError
				if tt.leave {
					want = 499
				}
				if rec.Code != want {
					t.Fatalf("壊した呼び出し = %d（%s）、ほしいのは %d", rec.Code, rec.Body.String(), want)
				}
			}
			b.only.Store(nil)
			if left := ulLeft(t, e, e.owner); left != tt.left {
				t.Errorf("残り = %d、ほしいのは %d", left, tt.left)
			}
		})
	}
}

// L1・L5・L6・L8・CS：本物の線で見る番号。数え方の表と L4（ログアウト）は internal/realtime のテスト。
func TestUserLimitLines(t *testing.T) {
	e := newRTEnv(t, Options{})
	full := make([]*realtime.Subscriber, 0, realtime.MaxLinesPerUser)
	for range realtime.MaxLinesPerUser - 1 {
		full = append(full, e.hub.Subscribe(e.uid, "ul-fill"))
	}
	last := e.connect(t, e.c, "") // 30 本目はつながる
	over := e.connectNoHello(t, e.c, "", "")
	over.wantClose(t, 4429, "31 本目")
	if len(over.msgs) != 0 {
		t.Error("31 本目に、hello などが届いた")
	}
	// 同じ人の、別の札でも同じ（L6）。
	rec := call(t, e.h, http.MethodPost, "/api/login", map[string]string{"login_id": e.loginID, "password": goodPassword}, nil, nil)
	e.connectNoHello(t, sessionCookie(rec), "", "").wantClose(t, 4429, "別の札")
	// 別の人はつながる（L5）。前からの線は、閉じられていない。
	e.connect(t, signup(t, e.h, newID(t)), "")
	last.expectNone(t, "前からの線")
	// ログインしていない・人がちがうは、数える前に閉じる（L8）。
	e.connectNoHello(t, nil, "", "").wantClose(t, closeUnauthenticated, "ログインなし")
	e.connectNoHello(t, e.c, "?user=999999999", "").wantClose(t, closeUserChanged, "人がちがう")
	// 1 本閉じれば、次はつながる（L3）。
	e.hub.Unsubscribe(full[0])
	e.connect(t, e.c, "")
	// 止めている時は、上限より 1001 が先（CS）。
	e.hub.Shutdown()
	e.connectNoHello(t, e.c, "", "").wantClose(t, websocket.StatusGoingAway, "止めている")
}
