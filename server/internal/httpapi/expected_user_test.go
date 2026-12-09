package httpapi

import (
	"net/http"
	"strconv"
	"testing"
	"time"
)

// 「画面が思っている人」と「ログインの札の人」がちがうときの守り（X-RaiseChat-User）。
//
// 場面：ウィンドウ 1 で A さんが画面を開いたまま、ウィンドウ 2 でログアウトして B さんがログインした。
// ブラウザの札は B さんのものになる。ウィンドウ 1 の古い画面からの呼び出しは、A さんのつもりなのに B さんの札で届く。

// meID は、札の人の番号を返す。
func meID(t *testing.T, h http.Handler, c *http.Cookie) int64 {
	t.Helper()
	rec := call(t, h, http.MethodGet, "/api/me", nil, c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/me のステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	return decodeUser(t, rec).ID
}

func expectHeader(id int64) map[string]string {
	return map[string]string{"X-RaiseChat-User": strconv.FormatInt(id, 10)}
}

func TestExpectedUserMismatchIsRejected(t *testing.T) {
	h, pool := newHandlerAndPool(t, Options{}, time.Now)
	cookieA := signup(t, h, newID(t))
	cookieB := signup(t, h, newID(t))
	idA := meID(t, h, cookieA)
	idB := meID(t, h, cookieB)

	// B さんのワークスペースを 1 つ作っておく（「1 つ読む」の確かめに使う）。
	rec := call(t, h, http.MethodPost, "/api/workspaces", map[string]string{"name": "B のもの", "client_key": wsKey(t)}, cookieB, expectHeader(idB))
	if rec.Code != http.StatusCreated {
		t.Fatalf("B さんが作るステータス = %d（中身: %s）", rec.Code, rec.Body.String())
	}
	before := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, idB)

	// 古い画面（A さんのつもり）から、B さんの札で届く呼び出しは、どれも 409 で断る。
	stale := expectHeader(idA)
	tests := []struct {
		name, method, path string
		body               any
	}{
		{"作る", http.MethodPost, "/api/workspaces", map[string]string{"name": "A が入れた名前", "client_key": wsKey(t)}},
		{"一覧", http.MethodGet, "/api/workspaces", nil},
		{"1 つ読む", http.MethodGet, "/api/workspaces/1", nil},
		{"ログアウト", http.MethodPost, "/api/logout", nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := call(t, h, tt.method, tt.path, tt.body, cookieB, stale)
			if rec.Code != http.StatusConflict {
				t.Fatalf("ステータス = %d、ほしいのは 409（中身: %s）", rec.Code, rec.Body.String())
			}
			if code := decodeError(t, rec).Code; code != "user_changed" {
				t.Errorf("code = %q、ほしいのは user_changed", code)
			}
		})
	}

	// 断ったので、B さんのワークスペースは増えていない。
	if after := wsCount(t, pool, `SELECT count(*) FROM workspaces WHERE created_by = $1`, idB); after != before {
		t.Errorf("B さんのワークスペースの数 = %d、ほしいのは %d のまま（A さんの入力で作られていない）", after, before)
	}
	// ログアウトも断ったので、B さんはログインしたまま。
	if rec := call(t, h, http.MethodGet, "/api/me", nil, cookieB, nil); rec.Code != http.StatusOK {
		t.Errorf("断ったログアウトのあとの /api/me = %d、ほしいのは 200（B さんはログインしたまま）", rec.Code)
	}
}

// /api/me は、人が変わったことを画面が知るための呼び出しなので、番号がちがっても断らず、いまの人を返す。
func TestMeIgnoresExpectedUser(t *testing.T) {
	h := newAuthHandler(t, Options{})
	cookieA := signup(t, h, newID(t))
	cookieB := signup(t, h, newID(t))
	idA := meID(t, h, cookieA)
	idB := meID(t, h, cookieB)

	rec := call(t, h, http.MethodGet, "/api/me", nil, cookieB, expectHeader(idA))
	if rec.Code != http.StatusOK {
		t.Fatalf("ステータス = %d、ほしいのは 200（中身: %s）", rec.Code, rec.Body.String())
	}
	if got := decodeUser(t, rec).ID; got != idB {
		t.Errorf("返った人 = %d、ほしいのは札の人 %d", got, idB)
	}
}

// 番号が合っていれば、ふつうに通る。番号の形がこわれていれば 400。
func TestExpectedUserMatchAndMalformed(t *testing.T) {
	h := newAuthHandler(t, Options{})
	cookie := signup(t, h, newID(t))
	id := meID(t, h, cookie)

	if rec := call(t, h, http.MethodGet, "/api/workspaces", nil, cookie, expectHeader(id)); rec.Code != http.StatusOK {
		t.Errorf("合っている番号の一覧 = %d、ほしいのは 200", rec.Code)
	}
	for _, bad := range []string{"abc", "0", "-1", "1.5", "01", "9999999999999999999999"} {
		rec := call(t, h, http.MethodGet, "/api/workspaces", nil, cookie, map[string]string{"X-RaiseChat-User": bad})
		if rec.Code != http.StatusBadRequest {
			t.Errorf("番号 %q の一覧 = %d、ほしいのは 400", bad, rec.Code)
		}
	}
	// 合っている番号のログアウトは、ふつうにログアウトできる。
	if rec := call(t, h, http.MethodPost, "/api/logout", nil, cookie, expectHeader(id)); rec.Code != http.StatusNoContent {
		t.Errorf("合っている番号のログアウト = %d、ほしいのは 204", rec.Code)
	}
	// もうログアウトしている人が、番号つきでログアウトを押しても、エラーにしない（F-02）。
	if rec := call(t, h, http.MethodPost, "/api/logout", nil, cookie, expectHeader(id)); rec.Code != http.StatusNoContent {
		t.Errorf("ログアウト済みの人のログアウト = %d、ほしいのは 204", rec.Code)
	}
}

// 番号の決まりのはしの形。
func TestExpectedUserEdges(t *testing.T) {
	h := newAuthHandler(t, Options{})
	cookie := signup(t, h, newID(t))
	id := meID(t, h, cookie)

	// 中身が空のヘッダーは、付いていないものとして通す（画面は、番号がないときはヘッダーごと付けない）。
	if rec := call(t, h, http.MethodGet, "/api/workspaces", nil, cookie, map[string]string{"X-RaiseChat-User": ""}); rec.Code != http.StatusOK {
		t.Errorf("空の番号の一覧 = %d、ほしいのは 200", rec.Code)
	}
	// 番号を 2 つ並べたもの（ブラウザは、同じ名前のヘッダーを 2 つ付けると、こうまとめる）は断る。
	two := strconv.FormatInt(id, 10) + ", " + strconv.FormatInt(id, 10)
	if rec := call(t, h, http.MethodGet, "/api/workspaces", nil, cookie, map[string]string{"X-RaiseChat-User": two}); rec.Code != http.StatusBadRequest {
		t.Errorf("番号 %q の一覧 = %d、ほしいのは 400", two, rec.Code)
	}
	// 札がない人は、番号が付いていても「ログインしていない」（人が変わった、とは言わない）。
	for _, path := range []string{"/api/workspaces", "/api/me"} {
		rec := call(t, h, http.MethodGet, path, nil, nil, expectHeader(id))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("札なし・番号つきの %s = %d、ほしいのは 401", path, rec.Code)
		}
		if code := decodeError(t, rec).Code; code != "unauthenticated" {
			t.Errorf("札なし・番号つきの %s の code = %q、ほしいのは unauthenticated", path, code)
		}
	}
	// 札がない人が、番号つきでログアウトを押しても、エラーにしない。
	if rec := call(t, h, http.MethodPost, "/api/logout", nil, nil, expectHeader(id)); rec.Code != http.StatusNoContent {
		t.Errorf("札なし・番号つきのログアウト = %d、ほしいのは 204", rec.Code)
	}
}
