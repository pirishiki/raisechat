package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testredis"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// テストの決まりは auth のテストと同じ：表を空にせず、テストごとに重ならない ID を作る。

const goodPassword = "nagai-aikotoba-1"

// newAuthHandler は、テスト用の DB につないだ本物の処理で、呼び出しの受け口を作る。
func newAuthHandler(t *testing.T, opts Options) http.Handler {
	t.Helper()
	return newAuthHandlerWithClock(t, opts, time.Now)
}

// newAuthHandlerWithClock は、「今の時刻」を返す関数を渡して受け口を作る（時刻を進めるテスト用）。
func newAuthHandlerWithClock(t *testing.T, opts Options, now func() time.Time) http.Handler {
	t.Helper()
	h, _ := newHandlerAndPool(t, opts, now)
	return h
}

// newHandlerAndPool は、受け口と一緒に、DB のつなぎも返す。
// テストが DB の中身を直接見たり、書き換えたりするとき（「やめた人には見えない」など）に使う。
func newHandlerAndPool(t *testing.T, opts Options, now func() time.Time) (http.Handler, *pgxpool.Pool) {
	t.Helper()
	h, pool, _ := newHandlerPoolHub(t, opts, now)
	return h, pool
}

// newHandlerPoolHub は、受け口・DB のつなぎ・すぐ届く仕組みの Hub を返す。
// Hub を直接止める・数えるテスト（WebSocket のテスト）で使う。
func newHandlerPoolHub(t *testing.T, opts Options, now func() time.Time) (http.Handler, *pgxpool.Pool, *realtime.Hub) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	// パスワードの計算は軽くする（本番の重さだと、テストが遅くなる）。
	svc, err := auth.NewService(pool, newFailureStore(t), auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, now)
	if err != nil {
		t.Fatal(err)
	}
	hub := realtime.NewHub()
	return NewHandler(pool, svc, workspace.NewService(pool), message.NewService(pool), invite.NewService(pool), channel.NewService(pool), hub, opts), pool, hub
}

// newFailureStore は、ログインを間違えた記録の置き場（テスト用の Redis）を作る。
// 記録の名前の頭は、テストごとに別のものになる。
func newFailureStore(t *testing.T) *auth.FailureStore {
	t.Helper()
	rdb, prefix := testredis.New(t)
	return auth.NewFailureStore(rdb, prefix)
}

// newID は、ほかのテストと重ならないユーザー ID を作る（形は auth のテストと同じ）。
func newID(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "t" + hex.EncodeToString(b)
}

// call は、JSON を送って返事を受け取る。cookie があれば付ける。
func call(t *testing.T, h http.Handler, method, path string, body any, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if s, ok := body.(string); ok {
		buf.WriteString(s)
	} else if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// sessionCookie は、返事に入っているログインの札を返す。なければ nil。
func sessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == sessionCookieName || c.Name == secureSessionCookieName {
			return c
		}
	}
	return nil
}

func decodeError(t *testing.T, rec *httptest.ResponseRecorder) errorResponse {
	t.Helper()
	var body errorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("返事が JSON ではありません: %v（中身: %s）", err, rec.Body.String())
	}
	return body
}

func decodeUser(t *testing.T, rec *httptest.ResponseRecorder) userResponse {
	t.Helper()
	var body sessionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("返事が JSON ではありません: %v（中身: %s）", err, rec.Body.String())
	}
	return body.User
}

func signup(t *testing.T, h http.Handler, id string) *http.Cookie {
	t.Helper()
	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("登録のステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	c := sessionCookie(rec)
	if c == nil {
		t.Fatal("登録の返事に札がありません")
	}
	return c
}

// 場面 1：登録すると 201 と札が返り、そのままログインした状態になる。
func TestSignupSetsSessionCookie(t *testing.T) {
	h := newAuthHandler(t, Options{CookieSecure: true})
	id := newID(t)

	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: strings.ToUpper(id), Password: goodPassword, DisplayName: " 太郎 "}, nil, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("ステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	user := decodeUser(t, rec)
	if user.LoginID != id || user.DisplayName != "太郎" || user.ID == 0 {
		t.Errorf("user = %+v", user)
	}
	// 返事に、パスワードにあたるものを入れない。
	if strings.Contains(rec.Body.String(), "password") || strings.Contains(rec.Body.String(), goodPassword) {
		t.Errorf("返事にパスワードが入っています: %s", rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q", got)
	}

	// 札の持たせ方。
	c := sessionCookie(rec)
	if c == nil {
		t.Fatal("札がありません")
	}
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" {
		t.Errorf("札の設定が違います: %+v", c)
	}
	// 本番（Secure）では __Host- つきの名前。この名前は、Domain を付けると ブラウザが受け取らない。
	if c.Name != "__Host-raisechat_session" || c.Domain != "" {
		t.Errorf("札の名前 = %q、Domain = %q", c.Name, c.Domain)
	}
	// __Host- なしの名前の札は、本番では札として読まない（となりのサイトから差し込まれた札を使わない）。
	planted := &http.Cookie{Name: sessionCookieName, Value: c.Value}
	if rec := call(t, h, http.MethodGet, "/api/me", nil, planted, nil); rec.Code != http.StatusUnauthorized {
		t.Errorf("__Host- なしの名前の札が使えました: %d", rec.Code)
	}
	// 期限は 30 日後（前後 1 分のずれはよい）。
	if d := time.Until(c.Expires) - auth.SessionLifetime; d < -time.Minute || d > time.Minute {
		t.Errorf("札の期限 = %v", c.Expires)
	}

	me := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if me.Code != http.StatusOK || decodeUser(t, me) != user {
		t.Errorf("/api/me = %d %s", me.Code, me.Body.String())
	}
}

// 手元（HTTP）で動かす設定のときは、Secure を付けない。
func TestSessionCookieNotSecureWhenDisabled(t *testing.T) {
	h := newAuthHandler(t, Options{CookieSecure: false})
	if c := signup(t, h, newID(t)); c.Secure || c.Name != "raisechat_session" {
		t.Errorf("手元用の札の設定が違います: %+v", c)
	}
}

// 場面 3〜7：決まりに合わない入力は 422 と、入力ごとの理由。札は渡さない。
func TestSignupValidationError(t *testing.T) {
	h := newAuthHandler(t, Options{})
	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: "a", Password: "short", DisplayName: ""}, nil, nil)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("ステータス = %d", rec.Code)
	}
	body := decodeError(t, rec)
	if body.Code != codeValidation {
		t.Errorf("code = %q", body.Code)
	}
	for _, field := range []string{auth.FieldLoginID, auth.FieldPassword, auth.FieldDisplayName} {
		if body.Fields[field] == "" {
			t.Errorf("%s の理由がありません: %v", field, body.Fields)
		}
	}
	if sessionCookie(rec) != nil {
		t.Error("失敗したのに札を渡しています")
	}
}

// 場面 4：もう使われている ID。
func TestSignupDuplicateID(t *testing.T) {
	h := newAuthHandler(t, Options{})
	id := newID(t)
	signup(t, h, id)

	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "次郎"}, nil, nil)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("ステータス = %d", rec.Code)
	}
	if msg := decodeError(t, rec).Fields[auth.FieldLoginID]; !strings.Contains(msg, "もう使われています") || !strings.Contains(msg, "ログインしてください") {
		t.Errorf("理由 = %q", msg)
	}
}

// 場面 12：ログインしているのに登録を送ったら、登録せず 409。
func TestSignupWhileLoggedIn(t *testing.T) {
	h := newAuthHandler(t, Options{})
	c := signup(t, h, newID(t))
	other := newID(t)

	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: other, Password: goodPassword, DisplayName: "次郎"}, c, nil)
	if rec.Code != http.StatusConflict || decodeError(t, rec).Code != codeAlreadyLoggedIn {
		t.Fatalf("返事 = %d %s", rec.Code, rec.Body.String())
	}
	// 登録されていない（その ID でログインできない）。
	login := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: other, Password: goodPassword}, nil, nil)
	if login.Code != http.StatusUnauthorized {
		t.Errorf("登録されてしまいました: %d", login.Code)
	}
}

// 切れた札を持っているだけの人は、登録できる（ログインしていないのと同じ）。
func TestSignupWithStaleCookie(t *testing.T) {
	h := newAuthHandler(t, Options{})
	stale := &http.Cookie{Name: sessionCookieName, Value: "furui-fuda"}
	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: newID(t), Password: goodPassword, DisplayName: "太郎"}, stale, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("ステータス = %d %s", rec.Code, rec.Body.String())
	}
}

// 場面 13・14：ログイン。違うときは、どちらが違っても同じ返事。
func TestLogin(t *testing.T) {
	h := newAuthHandler(t, Options{})
	id := newID(t)
	signup(t, h, id)

	ok := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: strings.ToUpper(id), Password: goodPassword}, nil, nil)
	if ok.Code != http.StatusOK || decodeUser(t, ok).LoginID != id || sessionCookie(ok) == nil {
		t.Fatalf("ログイン = %d %s", ok.Code, ok.Body.String())
	}

	wrongPassword := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: "chigau-aikotoba"}, nil, nil)
	unknownID := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: newID(t), Password: goodPassword}, nil, nil)
	if wrongPassword.Code != http.StatusUnauthorized || unknownID.Code != http.StatusUnauthorized {
		t.Fatalf("ステータス = %d と %d", wrongPassword.Code, unknownID.Code)
	}
	if wrongPassword.Body.String() != unknownID.Body.String() {
		t.Errorf("返事が違います（ID があるかどうかが分かってしまう）:\n%s\n%s", wrongPassword.Body.String(), unknownID.Body.String())
	}
	if decodeError(t, wrongPassword).Code != codeInvalidCredentials || sessionCookie(wrongPassword) != nil {
		t.Errorf("返事 = %s", wrongPassword.Body.String())
	}
}

// 場面 16・18：5 回間違えると 429 と残りの秒数。登録のない ID でも同じ返事。
func TestLoginLocked(t *testing.T) {
	h := newAuthHandler(t, Options{})
	known, unknown := newID(t), newID(t)
	signup(t, h, known)

	var last [2]*httptest.ResponseRecorder
	for i, id := range []string{known, unknown} {
		for n := 1; n <= 5; n++ {
			last[i] = call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: "chigau-aikotoba"}, nil, nil)
			if n < 5 && last[i].Code != http.StatusUnauthorized {
				t.Fatalf("%d 回目のステータス = %d", n, last[i].Code)
			}
		}
		if last[i].Code != http.StatusTooManyRequests {
			t.Fatalf("5 回目のステータス = %d", last[i].Code)
		}
		body := decodeError(t, last[i])
		if body.Code != codeLocked || body.RetryAfterSeconds != 15*60 {
			t.Errorf("返事 = %+v", body)
		}
	}
	if last[0].Body.String() != last[1].Body.String() {
		t.Errorf("登録のある ID とない ID で返事が違います:\n%s\n%s", last[0].Body.String(), last[1].Body.String())
	}

	// 止まっている間は、正しいパスワードでも入れない。
	rec := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: known, Password: goodPassword}, nil, nil)
	if rec.Code != http.StatusTooManyRequests || sessionCookie(rec) != nil {
		t.Errorf("止まっているのに = %d", rec.Code)
	}
	if s := decodeError(t, rec).RetryAfterSeconds; s < 14*60 || s > 15*60 {
		t.Errorf("残りの秒数 = %d", s)
	}
}

// 場面 24〜26：ログアウトすると札が使えなくなる。2 回やっても、札がなくても 204。
func TestLogout(t *testing.T) {
	h := newAuthHandler(t, Options{})
	c := signup(t, h, newID(t))

	for i := 1; i <= 2; i++ {
		rec := call(t, h, http.MethodPost, "/api/logout", nil, c, nil)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%d 回目のステータス = %d", i, rec.Code)
		}
		// ブラウザの札を消させる。
		cleared := sessionCookie(rec)
		if cleared == nil || cleared.MaxAge >= 0 || cleared.Value != "" {
			t.Errorf("%d 回目：札を消していません: %+v", i, cleared)
		}
	}
	// ほかのタブが持っている同じ札は、次の呼び出しで 401 になる。
	me := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if me.Code != http.StatusUnauthorized || decodeError(t, me).Code != codeUnauthenticated {
		t.Errorf("ログアウトのあとの /api/me = %d %s", me.Code, me.Body.String())
	}
	if rec := call(t, h, http.MethodPost, "/api/logout", nil, nil, nil); rec.Code != http.StatusNoContent {
		t.Errorf("札なしのログアウト = %d", rec.Code)
	}
}

func TestMeWithoutLogin(t *testing.T) {
	h := newAuthHandler(t, Options{})
	rec := call(t, h, http.MethodGet, "/api/me", nil, nil, nil)
	if rec.Code != http.StatusUnauthorized || decodeError(t, rec).Code != codeUnauthenticated {
		t.Errorf("返事 = %d %s", rec.Code, rec.Body.String())
	}

	// 使えない札を持っていたら、ブラウザの札を消させる。
	stale := call(t, h, http.MethodGet, "/api/me", nil, &http.Cookie{Name: sessionCookieName, Value: "furui-fuda"}, nil)
	if c := sessionCookie(stale); stale.Code != http.StatusUnauthorized || c == nil || c.MaxAge >= 0 {
		t.Errorf("古い札のとき = %d、札 = %+v", stale.Code, c)
	}
}

// よそのサイトのページから送らせた呼び出しは断る（CSRF）。
func TestCrossOriginPostIsRejected(t *testing.T) {
	h := newAuthHandler(t, Options{})
	id := newID(t)
	c := signup(t, h, id)

	crossSite := []map[string]string{
		{"Sec-Fetch-Site": "cross-site"},
		{"Sec-Fetch-Site": "same-site"}, // となりのサブドメインも、自分のサイトではない
		{"Origin": "https://warui.example"},
	}
	for _, headers := range crossSite {
		for _, path := range []string{"/api/logout", "/api/login", "/api/signup"} {
			rec := call(t, h, http.MethodPost, path, loginRequest{LoginID: id, Password: goodPassword}, c, headers)
			if rec.Code != http.StatusForbidden || decodeError(t, rec).Code != codeCrossOrigin {
				t.Errorf("%v %s = %d %s", headers, path, rec.Code, rec.Body.String())
			}
		}
	}
	// 断られたので、ログアウトされていない。
	if me := call(t, h, http.MethodGet, "/api/me", nil, c, nil); me.Code != http.StatusOK {
		t.Errorf("よそからの呼び出しでログアウトされました: %d", me.Code)
	}

	// 自分のサイトのページからは通る。
	// Sec-Fetch-Site を付けない古いブラウザでは、送り元（Origin）と宛先（Host）が同じかで見分ける。
	// テストの呼び出しの宛先は example.com。
	sameOrigin := []map[string]string{
		{"Origin": "http://example.com"},
		{"Sec-Fetch-Site": "same-origin"},
	}
	for _, headers := range sameOrigin {
		rec := call(t, h, http.MethodPost, "/api/logout", nil, c, headers)
		if rec.Code != http.StatusNoContent {
			t.Errorf("自分のサイトからのログアウト %v = %d", headers, rec.Code)
		}
	}
}

// 読めない入力・大きすぎる入力は、500 ではなく、入力の間違いとして断る。
func TestBadBody(t *testing.T) {
	h := newAuthHandler(t, Options{})
	tests := []struct {
		name string
		body string
		want int
	}{
		{"JSON でない", "これは JSON ではない", http.StatusBadRequest},
		{"空", "", http.StatusBadRequest},
		{"型が違う", `{"login_id": 123, "password": true}`, http.StatusBadRequest},
		{"JSON のあとに余分なもの", `{"login_id":"abc"} {"x":1}`, http.StatusBadRequest},
		// 壊れた文字（UTF-8 でない）。黙って別の文字に置き換えて保存しない。
		{"文字として正しくない", "{\"login_id\":\"abc\",\"password\":\"nagai-aikotoba-1\",\"display_name\":\"\x83X\x83\x82\"}", http.StatusBadRequest},
		{"大きすぎる", `{"login_id":"` + strings.Repeat("a", maxBodyBytes) + `"}`, http.StatusRequestEntityTooLarge},
	}
	for _, tt := range tests {
		for _, path := range []string{"/api/signup", "/api/login"} {
			rec := call(t, h, http.MethodPost, path, tt.body, nil, nil)
			if rec.Code != tt.want || decodeError(t, rec).Code != codeBadRequest {
				t.Errorf("%s %s = %d %s", tt.name, path, rec.Code, rec.Body.String())
			}
		}
	}

	// 入力が足りない JSON は、空の入力として扱う。
	rec := call(t, h, http.MethodPost, "/api/signup", `{}`, nil, nil)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Errorf("空の JSON の登録 = %d", rec.Code)
	}
	rec = call(t, h, http.MethodPost, "/api/login", `{}`, nil, nil)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("空の JSON のログイン = %d", rec.Code)
	}
}

// DB が使えないときは、「ログインしていない」ではなく失敗（500）として返す。
// 401 にすると、ログインしている人までログインの画面に移してしまう。
func TestMeReturns500WhenDBIsDown(t *testing.T) {
	ctx := context.Background()
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	svc, err := auth.NewService(pool, newFailureStore(t), auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	h := NewHandler(pool, svc, workspace.NewService(pool), message.NewService(pool), invite.NewService(pool), channel.NewService(pool), realtime.NewHub(), Options{})
	c := signup(t, h, newID(t))

	// つなぎを閉じて、DB が使えない状態にする。
	pool.Close()

	rec := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if rec.Code != http.StatusInternalServerError || decodeError(t, rec).Code != codeInternal {
		t.Errorf("/api/me = %d %s", rec.Code, rec.Body.String())
	}
	// 札は消させない（DB が戻れば、そのまま使える）。
	if sessionCookie(rec) != nil {
		t.Error("DB が使えないだけなのに、札を消させています")
	}
	rec = call(t, h, http.MethodPost, "/api/logout", nil, c, nil)
	if rec.Code != http.StatusInternalServerError || sessionCookie(rec) != nil {
		t.Errorf("/api/logout = %d、札 = %+v", rec.Code, sessionCookie(rec))
	}
	rec = call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: newID(t), Password: goodPassword}, nil, nil)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("/api/login = %d", rec.Code)
	}
}

// ログインしているのにログインを送ったら（別のタブでログインした、古いログインの画面など）、
// ログインし直さず 409。札は入れ替わらない。
func TestLoginWhileLoggedIn(t *testing.T) {
	h := newAuthHandler(t, Options{})
	first, second := newID(t), newID(t)
	c := signup(t, h, first)
	signup(t, h, second)

	rec := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: second, Password: goodPassword}, c, nil)
	if rec.Code != http.StatusConflict || decodeError(t, rec).Code != codeAlreadyLoggedIn {
		t.Fatalf("返事 = %d %s", rec.Code, rec.Body.String())
	}
	if sessionCookie(rec) != nil {
		t.Error("札を入れ替えています")
	}
	me := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if me.Code != http.StatusOK || decodeUser(t, me).LoginID != first {
		t.Errorf("前の人のままではありません: %d %s", me.Code, me.Body.String())
	}

	// 間違ったパスワードでも同じ返事（ログイン済みの人は、間違いの数をふやさない）。
	for range 6 {
		rec = call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: second, Password: "chigau-aikotoba"}, c, nil)
		if rec.Code != http.StatusConflict {
			t.Fatalf("返事 = %d", rec.Code)
		}
	}
	// second は止まっていない。
	ok := call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: second, Password: goodPassword}, nil, nil)
	if ok.Code != http.StatusOK {
		t.Errorf("ログイン済みの人の間違いで、ほかの人が止まりました: %d", ok.Code)
	}

	// 切れた札を持っているだけの人は、ログインできる。
	stale := &http.Cookie{Name: sessionCookieName, Value: "furui-fuda"}
	rec = call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: first, Password: goodPassword}, stale, nil)
	if rec.Code != http.StatusOK || sessionCookie(rec) == nil {
		t.Errorf("切れた札を持つ人のログイン = %d", rec.Code)
	}
}

// testClock は、進められる時計。
type testClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// 場面 27：使うと期限がのび、ブラウザの札の期限も同じだけのびる。
// サーバーの中だけのばして、ブラウザの札をのばさないと、30 日でブラウザが札を捨ててしまう。
func TestSessionCookieIsRenewed(t *testing.T) {
	clock := &testClock{now: time.Now().Truncate(time.Second)}
	h := newAuthHandlerWithClock(t, Options{}, clock.Now)
	c := signup(t, h, newID(t))

	// 作ってすぐは、のばさない（札を渡し直さない）。
	me := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if me.Code != http.StatusOK || sessionCookie(me) != nil {
		t.Fatalf("作ってすぐ = %d、札 = %+v", me.Code, sessionCookie(me))
	}

	// 10 日後に使うと、そこから 30 日の期限で、同じ札を渡し直す。
	clock.Advance(10 * 24 * time.Hour)
	me = call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	renewed := sessionCookie(me)
	if me.Code != http.StatusOK || renewed == nil {
		t.Fatalf("10 日後 = %d、札 = %+v", me.Code, renewed)
	}
	if renewed.Value != c.Value || !renewed.HttpOnly || renewed.SameSite != http.SameSiteLaxMode || renewed.Path != "/" {
		t.Errorf("渡し直した札が違います: %+v", renewed)
	}
	if want := clock.Now().Add(auth.SessionLifetime); !renewed.Expires.Equal(want) {
		t.Errorf("のびた期限 = %v、ほしいのは %v", renewed.Expires, want)
	}

	// 最初の期限（30 日）を過ぎても使える。
	clock.Advance(25 * 24 * time.Hour)
	if me = call(t, h, http.MethodGet, "/api/me", nil, c, nil); me.Code != http.StatusOK {
		t.Errorf("のばしたのに、35 日後に使えません: %d", me.Code)
	}
}

// 相手のいない「半分の文字」の書き方（\ud800 など）は、黙って別の文字に置き換えず、断る。
func TestUnpairedSurrogateEscapeIsRejected(t *testing.T) {
	h := newAuthHandler(t, Options{})
	bs := string(rune(92)) // 逆斜線
	body := func(name string) string {
		return `{"login_id":"` + newID(t) + `","password":"nagai-aikotoba-1","display_name":"` + name + `"}`
	}
	bad := map[string]string{
		"前半だけ":      "ab" + bs + "ud800cd",
		"後半だけ":      "ab" + bs + "udc00cd",
		"前半が 2 つ":   bs + "ud83d" + bs + "ud83d",
		"順番が逆":      bs + "ude00" + bs + "ud83d",
		"最後が前半":     "ab" + bs + "ud83d",
		"大文字で書いた前半": "ab" + bs + "uD800",
	}
	for name, in := range bad {
		rec := call(t, h, http.MethodPost, "/api/signup", body(in), nil, nil)
		if rec.Code != http.StatusBadRequest || decodeError(t, rec).Code != codeBadRequest {
			t.Errorf("%s = %d %s", name, rec.Code, rec.Body.String())
		}
	}

	good := map[string]string{
		"2 つ 1 組の絵文字":   bs + "ud83d" + bs + "ude00",
		"普通の番号の書き方":     bs + "u592a" + bs + "u90ce",
		"逆斜線そのもののあとの文字": bs + bs + "ud800",
		"引用符の逃がし":       "a" + bs + `"b`,
	}
	for name, in := range good {
		rec := call(t, h, http.MethodPost, "/api/signup", body(in), nil, nil)
		if rec.Code != http.StatusCreated {
			t.Errorf("%s = %d %s", name, rec.Code, rec.Body.String())
		}
	}
	// 絵文字は、絵文字のまま保存される。
	rec := call(t, h, http.MethodPost, "/api/signup", body(bs+"ud83d"+bs+"ude00"), nil, nil)
	if got := decodeUser(t, rec).DisplayName; got != string(rune(0x1F600)) {
		t.Errorf("表示名 = %q", got)
	}
}

// 本番の設定（Secure）では、札を渡す・のばす・消すの全部で、同じ名前（__Host- つき）と同じ設定を使う。
// 名前や設定がそろっていないと、ブラウザが札を消さない・受け取らない、ということが起きる。
func TestSecureSessionCookieLifecycle(t *testing.T) {
	clock := &testClock{now: time.Now().Truncate(time.Second)}
	h := newAuthHandlerWithClock(t, Options{CookieSecure: true}, clock.Now)

	check := func(what string, c *http.Cookie) {
		t.Helper()
		if c == nil {
			t.Fatalf("%s：札がありません", what)
		}
		if c.Name != "__Host-raisechat_session" || !c.Secure || !c.HttpOnly || c.Path != "/" || c.Domain != "" || c.SameSite != http.SameSiteLaxMode {
			t.Errorf("%s：札の設定が違います: %+v", what, c)
		}
	}
	// 返事に、__Host- なしの名前の札が 1 つも入っていないこと。
	noPlainCookie := func(what string, rec *httptest.ResponseRecorder) {
		t.Helper()
		for _, c := range rec.Result().Cookies() {
			if c.Name == sessionCookieName {
				t.Errorf("%s：__Host- なしの名前の札を返しています: %+v", what, c)
			}
		}
	}

	id := newID(t)
	rec := call(t, h, http.MethodPost, "/api/signup", signupRequest{LoginID: id, Password: goodPassword, DisplayName: "太郎"}, nil, nil)
	c := sessionCookie(rec)
	check("登録", c)
	noPlainCookie("登録", rec)

	// のばす。
	clock.Advance(24 * time.Hour)
	rec = call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	check("のばす", sessionCookie(rec))
	noPlainCookie("のばす", rec)
	if sessionCookie(rec).Value != c.Value {
		t.Error("のばすときに、札の中身が変わりました")
	}

	// ログアウトで消す。
	rec = call(t, h, http.MethodPost, "/api/logout", nil, c, nil)
	cleared := sessionCookie(rec)
	check("ログアウト", cleared)
	noPlainCookie("ログアウト", rec)
	if cleared.MaxAge >= 0 || cleared.Value != "" {
		t.Errorf("ログアウト：札を消していません: %+v", cleared)
	}

	// 使えなくなった札を持ってきたときも、同じ名前で消す。
	rec = call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	cleared = sessionCookie(rec)
	check("使えない札", cleared)
	if rec.Code != http.StatusUnauthorized || cleared.MaxAge >= 0 {
		t.Errorf("使えない札：%d、札 = %+v", rec.Code, cleared)
	}

	// ログインでも同じ名前。
	rec = call(t, h, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: goodPassword}, nil, nil)
	check("ログイン", sessionCookie(rec))
	noPlainCookie("ログイン", rec)
}
