package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 版をくらべる保存と、締めの受け口（L-245。docs/matrix-late-profile-save.md の表オ・表キ）。
// 答えの決まりそのものは、internal/profile の settle_test.go が全マスを見る。

const prfSettlePath = "/api/me/profile/settle"

// saveAt・settle は、版を決めて送る（送り直さない）。
func (e prfEnv) saveAt(t *testing.T, p prfP, version int64, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, "/api/me/profile", prfWithVersion(t, body, version), p.c, expectHeader(p.id))
}

func (e prfEnv) settle(t *testing.T, p prfP, version int64, body any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, prfSettlePath, prfWithVersion(t, body, version), p.c, expectHeader(p.id))
}

func prfWantSettled(t *testing.T, what string, rec *httptest.ResponseRecorder, answer string, want prfRow) {
	t.Helper()
	var b struct {
		Answer  string     `json:"answer"`
		Profile prfProfile `json:"profile"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); rec.Code != http.StatusOK || err != nil {
		t.Fatalf("%s = %d（%s）", what, rec.Code, rec.Body.String())
	}
	if b.Answer != answer || b.Profile.Version != want.Version || b.Profile.DisplayName != want.Name {
		t.Errorf("%s の返事 = %+v、ほしいのは %s と DB の今の値 %+v", what, b, answer, want)
	}
}

func TestProfileSettleRoute(t *testing.T) {
	e := newPrfEnv(t)
	name := func(s string) map[string]any { return map[string]any{"display_name": s} }

	t.Run("入っていない：締めたあとに着いた保存は 409 で、今のプロフィールが付く", func(t *testing.T) {
		p := e.person(t)
		v := e.row(t, p.id).Version
		rec := e.settle(t, p, v, name("遅れた名前"))
		now := e.row(t, p.id)
		prfWantSettled(t, "締め", rec, "not_saved", now)
		if now.Version != v+1 {
			t.Errorf("版 = %d、ほしいのは %d", now.Version, v+1)
		}
		rec = e.saveAt(t, p, v, name("遅れた名前"))
		prfWantErr(t, "遅れた保存", rec, http.StatusConflict, "profile_stale", "")
		var b struct {
			Profile prfProfile `json:"profile"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Profile.Version != now.Version || b.Profile.DisplayName != now.Name {
			t.Errorf("409 に付いたプロフィール = %+v（%v）、ほしいのは %+v", b.Profile, err, now)
		}
		if after := e.row(t, p.id); after != now {
			t.Errorf("遅れた保存が効いた：%+v → %+v", now, after)
		}
	})
	t.Run("入っている：同じ保存がもう 1 度着いても 200 で、何も変えない", func(t *testing.T) {
		p := e.person(t)
		v := e.row(t, p.id).Version
		prfDecode(t, e.saveAt(t, p, v, name(" 入った名前 ")))
		now := e.row(t, p.id)
		prfWantSettled(t, "締め", e.settle(t, p, v, name(" 入った名前 ")), "saved", now)
		if got := prfDecode(t, e.saveAt(t, p, v, name(" 入った名前 "))); got.Version != now.Version {
			t.Errorf("2 度目の返事の版 = %d、ほしいのは %d", got.Version, now.Version)
		}
		if after := e.row(t, p.id); after != now {
			t.Errorf("DB が変わった：%+v → %+v", now, after)
		}
	})
	t.Run("分からない：ほかの画面が変えていた", func(t *testing.T) {
		p := e.person(t)
		v := e.row(t, p.id).Version
		e.mustSave(t, p, name("ほかの画面"))
		prfWantSettled(t, "締め", e.settle(t, p, v, name("この画面")), "unknown", e.row(t, p.id))
	})
	t.Run("締めは、入力の決まりを確かめない", func(t *testing.T) {
		p := e.person(t)
		v := e.row(t, p.id).Version
		rec := e.settle(t, p, v, name(strings.Repeat("あ", 31)))
		prfWantSettled(t, "締め", rec, "not_saved", e.row(t, p.id))
	})
	// f6：頼みに人の番号はない。自分のプロフィールにだけ効く。
	t.Run("ほかの人の締めは、自分の版にだけ効く", func(t *testing.T) {
		a, b := e.person(t), e.person(t)
		before := e.row(t, a.id)
		body := map[string]any{"id": a.id, "user_id": a.id, "display_name": "だめ"}
		if rec := e.settle(t, b, before.Version, body); rec.Code != http.StatusOK {
			t.Fatal(rec.Code, rec.Body.String())
		}
		if after := e.row(t, a.id); after != before {
			t.Errorf("ほかの人の行が変わった：%+v → %+v", before, after)
		}
	})
}

// f3・f4・f6・f10：ほかの端末・ログインし直した人・オーナー・外された人の保存と締めも、同じ決まりで通る。
// 本文にほかの人の番号を入れても、自分にだけ効く。ログインしていない人の頼みは、何も変えない。
func TestProfileSettleWho(t *testing.T) {
	e := newPrfEnv(t)
	owner, p, gone := e.person(t), e.person(t), e.person(t)
	wid, cid := e.workspace(t, owner)
	e.join(t, wid, cid, p)
	e.join(t, wid, cid, gone)
	e.kick(t, wid, owner, gone)
	login := func(q prfP) prfP {
		var id string
		if err := e.pool.QueryRow(t.Context(), `SELECT login_id FROM users WHERE id = $1`, q.id).Scan(&id); err != nil {
			t.Fatal(err)
		}
		rec := call(t, e.h, http.MethodPost, "/api/login", loginRequest{LoginID: id, Password: goodPassword}, nil, nil)
		if rec.Code != http.StatusOK {
			t.Fatal(rec.Code, rec.Body.String())
		}
		return prfP{c: sessionCookie(rec), id: q.id}
	}
	for who, q := range map[string]prfP{"f3 ほかの端末": login(p), "f4 ログインし直した": login(p), "f10 オーナー": owner, "f10 メンバー": p, "f10 外された人": gone} {
		t.Run(who, func(t *testing.T) {
			other := e.person(t)
			before, v := e.row(t, other.id), e.row(t, q.id).Version
			body := map[string]any{"id": other.id, "user_id": other.id, "display_name": who}
			if got := prfDecode(t, e.saveAt(t, q, v, body)); got.ID != q.id || got.Version != v+1 || got.DisplayName != who {
				t.Errorf("保存 = %+v", got)
			}
			prfWantSettled(t, "入った保存の締め", e.settle(t, q, v, body), "saved", e.row(t, q.id))
			prfWantErr(t, "古い版の保存", e.saveAt(t, q, v, map[string]any{"display_name": "だめ"}), http.StatusConflict, "profile_stale", "")
			rec := e.settle(t, q, v+1, map[string]any{"display_name": "だめ"})
			prfWantSettled(t, "入っていない保存の締め", rec, "not_saved", e.row(t, q.id))
			if after := e.row(t, other.id); after != before {
				t.Errorf("ほかの人の行が変わった：%+v → %+v", before, after)
			}
		})
	}
	before := e.row(t, p.id)
	for _, path := range []string{"/api/me/profile", prfSettlePath} {
		if rec := call(t, e.h, http.MethodPost, path, prfWithVersion(t, map[string]any{"display_name": "だめ"}, before.Version), nil, nil); rec.Code != http.StatusUnauthorized {
			t.Errorf("ログインなしの %s = %d", path, rec.Code)
		}
	}
	if after := e.row(t, p.id); after != before {
		t.Errorf("401 なのに変わった：%+v → %+v", before, after)
	}
}

// K14・Y5：形のおかしい保存と締めは 400 で、版も進めない。大きいだけの版は 400 ではない（保存は 409、締めは「分からない」）。
func TestProfileVersionShape(t *testing.T) {
	e := newPrfEnv(t)
	p := e.person(t)
	before := e.row(t, p.id)
	const field = `"display_name":"だめ"`
	bad := map[string]string{
		"版がない":          `{` + field + `}`,
		"null":          `{"base_version":null,` + field + `}`,
		"0":             `{"base_version":0,` + field + `}`,
		"負":             `{"base_version":-1,` + field + `}`,
		"小数":            `{"base_version":1.5,` + field + `}`,
		"文字":            `{"base_version":"1",` + field + `}`,
		"int64 に入らない":   `{"base_version":9223372036854775808,` + field + `}`,
		"欄がない":          fmt.Sprintf(`{"base_version":%d}`, before.Version),
		"知らない欄だけ":       fmt.Sprintf(`{"base_version":%d,"nickname":"x"}`, before.Version),
		"画像の形がおかしい":     fmt.Sprintf(`{"base_version":%d,"avatar":{"upload_id":0}}`, before.Version),
		"本文が 16KB をこえる": "",
	}
	for id, body := range bad {
		code := http.StatusBadRequest
		if body == "" {
			code = http.StatusRequestEntityTooLarge
			body = fmt.Sprintf(`{"base_version":%d,"display_name":%q}`, before.Version, strings.Repeat("a", 16*1024))
		}
		for _, path := range []string{"/api/me/profile", prfSettlePath} {
			prfWantErr(t, path+" "+id, call(t, e.h, http.MethodPost, path, body, p.c, expectHeader(p.id)), code, "bad_request", "")
		}
	}
	if after := e.row(t, p.id); after != before {
		t.Errorf("DB が変わった：%+v → %+v", before, after)
	}
	const huge = int64(9223372036854775807)
	prfWantErr(t, "大きい版の保存", e.saveAt(t, p, huge, map[string]any{"display_name": "だめ"}), http.StatusConflict, "profile_stale", "")
	prfWantSettled(t, "大きい版の締め", e.settle(t, p, huge, map[string]any{"display_name": "だめ"}), "unknown", before)
}
