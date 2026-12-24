package httpapi

import (
	"context"
	"net/http"
	"strings"
	"testing"
)

// 表 4 の C9：ログイン切れ・別の人に変わった古い画面。
func TestUnreadHTTPRows(t *testing.T) {
	t.Run("C9", func(t *testing.T) {
		e := newMemEnv(t)
		owner := e.ownerP()
		a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
		thxMain(t, e, owner, e.pub, "1")
		thxMain(t, e, a, e.pub, "2")
		unxWantCount(t, "a", e, a, e.pub, 1)
		unxWantCount(t, "b の画面", e, b, e.pub, 2) // 札が b のものなら、答えも b のもの
		// 画面は a のままなのに、同じブラウザの札が b に変わった：b の未読を a の画面に出さない
		if rec := call(t, e.h, http.MethodGet, "/api/unread", nil, b.c, expectHeader(a.id)); rec.Code != http.StatusConflict || strings.Contains(rec.Body.String(), "conversations") {
			t.Errorf("別の人に変わった古い画面：%d %s、ほしいのは 409", rec.Code, rec.Body.String())
		}
		if _, err := e.pool.Exec(context.Background(), `UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1`, a.id); err != nil {
			t.Fatal(err)
		}
		for name, c := range map[string]*http.Cookie{"ログインなし": nil, "期限切れ": a.c, "でたらめの札": {Name: a.c.Name, Value: strings.Repeat("x", len(a.c.Value))}} {
			rec := call(t, e.h, http.MethodGet, "/api/unread", nil, c, nil)
			if rec.Code != http.StatusUnauthorized || strings.Contains(rec.Body.String(), "workspaces") {
				t.Errorf("%s：%d %s、ほしいのは 401", name, rec.Code, rec.Body.String())
			}
		}
		unxWantCount(t, "b は変わらない", e, b, e.pub, 2)
	})
}
