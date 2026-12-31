package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/message"
)

// 本人が保存前のアバターをいくつも持つ時の、保存・外す・見本・「消して」・片づけ（docs/matrix-avatar-keep.md の表エ・表オ）。

// amState は、本人の行の形。rows は番号の小さい順で、n は、この画面の見本。
// 名前の印：「~」＝入れかけ（使えない）、「@」＝24 時間をこえた行。
type amState struct {
	name  string
	rows  string
	saved string // 先にしておくこと："n"＝n を保存ずみ、"other"＝n のあとで別の画像を保存ずみ、"gone"＝n を保存してから外した
	// n で保存した時の返事と、残る行（空なら、残らない）。
	code int
	left string
}

func TestAvatarRowsMatrix(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	states := []amState{
		{name: "k0 n の行なし", rows: "a b", code: 409, left: "a b"},
		{name: "k1 n だけ", rows: "n", code: 200},
		{name: "k2 手放した前の行", rows: "a n", code: 200},
		{name: "k3 番号の小さい入れかけ", rows: "~a n", code: 200, left: "~a"},
		{name: "k4 番号の大きい入れかけ", rows: "n ~b", code: 200, left: "~b"},
		{name: "k5・k7 ほかのタブの行が小さい", rows: "a n", code: 200},
		{name: "k6・k8 ほかのタブの行が大きい", rows: "n b", code: 200, left: "b"},
		{name: "k9 だれも知らない行", rows: "a n b", code: 200, left: "b"},
		{name: "k10 24 時間をこえた n", rows: "@n b", code: 200, left: "b"},
		{name: "k11 n は今のアバター", rows: "a n b", saved: "n", code: 200, left: "~x b"},
		{name: "k12 n は前のアバター", rows: "n b", saved: "other", code: 409, left: "b"},
		{name: "k13 外したあと", rows: "n b", saved: "gone", code: 409, left: "b"},
		{name: "k14 たくさん", rows: "a b ~c n d ~f g", code: 200, left: "~c d ~f g"},
	}
	events := []struct {
		name string
		run  func(t *testing.T, s amState, c *amCase)
	}{
		{"d1 n で保存", func(t *testing.T, s amState, c *amCase) {
			before := e.row(t, c.p.id)
			rec := e.save(t, c.p, map[string]any{"status_text": "保存の印", "avatar": map[string]any{"upload_id": c.id["n"]}})
			after := e.row(t, c.p.id)
			if rec.Code != s.code {
				t.Fatalf("保存 = %d（%s）、ほしいのは %d", rec.Code, rec.Body.String(), s.code)
			}
			if s.code == 200 && (after.UploadID != c.id["n"] || after.Key != c.key["n"] || after.Text != "保存の印") {
				t.Errorf("users = %+v", after)
			}
			if s.code == 409 {
				prfWantErr(t, "保存", rec, http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
				if after != before {
					t.Errorf("断ったのに users が変わった: %+v → %+v", before, after)
				}
			}
			c.wantRows(t, s.left)
		}},
		{"d2 名前だけ保存", func(t *testing.T, _ amState, c *amCase) {
			before := e.row(t, c.p.id)
			e.mustSave(t, c.p, map[string]any{"display_name": "新しい名前"})
			if after := e.row(t, c.p.id); after.Key != before.Key || after.UploadID != before.UploadID || after.Name != "新しい名前" {
				t.Errorf("users = %+v → %+v", before, after)
			}
			c.wantRows(t, c.now)
		}},
		{"d3 外して保存", func(t *testing.T, s amState, c *amCase) {
			before := e.row(t, c.p.id)
			e.mustSave(t, c.p, map[string]any{"avatar": map[string]any{"remove": true}})
			if after := e.row(t, c.p.id); after.Key != "" {
				t.Errorf("画像が残っている: %+v", after)
			}
			if s.saved == "n" && !e.queued(t, before.Key) {
				t.Error("外したアバターの名前が、待ち行列に入っていない")
			}
			c.wantRows(t, c.now)
		}},
		{"d4 見本", func(t *testing.T, s amState, c *amCase) {
			want := http.StatusOK
			if s.saved == "other" || s.saved == "gone" || c.id["n"] == amNoRow {
				want = http.StatusNotFound
			}
			rec := e.preview(t, c.p, c.id["n"], "")
			if rec.Code != want || (want == 200 && rec.Body.String() != c.key["n"]) {
				t.Errorf("見本 = %d（%q）、ほしいのは %d と n の画像", rec.Code, rec.Body.String(), want)
			}
		}},
		{"d6 消して（2 回）", func(t *testing.T, _ amState, c *amCase) {
			before := e.row(t, c.p.id)
			for range 2 {
				if rec := e.deleteUpload(t, c.p, c.id["n"]); rec.Code != http.StatusNoContent {
					t.Fatalf("delete = %d", rec.Code)
				}
				c.wantRows(t, strings.Join(slices.DeleteFunc(strings.Fields(c.now), func(r string) bool { return strings.Trim(r, "~@") == "n" }), " "))
			}
			if after := e.row(t, c.p.id); after != before {
				t.Errorf("users が変わった: %+v → %+v", before, after)
			}
		}},
		{"d7 24 時間の片づけ", func(t *testing.T, _ amState, c *amCase) {
			before := e.row(t, c.p.id)
			if err := prfCleanup(context.Background(), e); err != nil {
				t.Fatal(err)
			}
			c.wantRows(t, strings.Join(slices.DeleteFunc(strings.Fields(c.now), func(r string) bool { return strings.HasPrefix(r, "@") }), " "))
			if after := e.row(t, c.p.id); after != before {
				t.Errorf("users が変わった: %+v → %+v", before, after)
			}
		}},
	}
	for _, s := range states {
		for _, ev := range events {
			t.Run(s.name+"/"+ev.name, func(t *testing.T) {
				c := newAmCase(t, e, s)
				// k11 の「n より前の行」は、n を保存した時に消えている。
				s.left = strings.TrimSpace(strings.ReplaceAll(s.left, "~x", ""))
				ev.run(t, s, c)
				c.wantAllKeys(t)
			})
		}
	}
}

// amNoRow は、ない番号。
const amNoRow = 987654321

type amCase struct {
	e   prfEnv
	p   prfP
	id  map[string]int64
	key map[string]string
	now string // 今あるはずの行（amState.rows と同じ書き方）
}

func newAmCase(t *testing.T, e prfEnv, s amState) *amCase {
	t.Helper()
	c := &amCase{e: e, p: e.person(t), id: map[string]int64{"n": amNoRow}, key: map[string]string{}, now: s.rows}
	put := func(r string) {
		name := strings.Trim(r, "~@")
		age := "1 minute"
		if strings.HasPrefix(r, "@") {
			age = "25 hours"
		}
		id, key := e.insertUpload(t, c.p, !strings.HasPrefix(r, "~"), age)
		c.id[name], c.key[name] = id, key
		if err := e.store.Put(t.Context(), key, bytes.NewReader([]byte(key)), int64(len(key)), "image/jpeg"); err != nil {
			t.Fatal(err)
		}
	}
	save := func(name string) {
		e.mustSave(t, c.p, map[string]any{"avatar": map[string]any{"upload_id": c.id[name]}})
	}
	for _, r := range strings.Fields(s.rows) {
		put(r)
		if r != "n" || s.saved == "" {
			continue
		}
		save("n") // n と、それより前の使える行が消える
		switch s.saved {
		case "other":
			put("z")
			save("z")
		case "gone":
			e.mustSave(t, c.p, map[string]any{"avatar": map[string]any{"remove": true}})
		}
	}
	if s.saved != "" {
		_, c.now, _ = strings.Cut(s.rows, "n")
		c.now = strings.TrimSpace(c.now)
	}
	c.wantRows(t, c.now)
	return c
}

// wantRows は、残っている行が、want（amState.rows と同じ書き方）のとおりか。
func (c *amCase) wantRows(t *testing.T, want string) {
	t.Helper()
	var got []string
	for _, r := range c.e.upRows(t, c.p.id) {
		name := "?"
		for n, id := range c.id {
			if id == r.ID {
				name = n
			}
		}
		if !r.Ready {
			name = "~" + name
		}
		got = append(got, name)
	}
	if g, w := strings.Join(got, " "), strings.ReplaceAll(want, "@", ""); g != w {
		t.Errorf("残った行 = %q、ほしいのは %q", g, w)
	}
}

// wantAllKeys は、この人のどの画像の名前も、アバター・保存前の行・消す待ち行列のどれか 1 つにある（ファイルだけが残らない。二重にもならない）。
func (c *amCase) wantAllKeys(t *testing.T) {
	t.Helper()
	for name, key := range c.key {
		n := c.e.count(t, `SELECT (SELECT count(*) FROM users WHERE avatar_key = $1) + (SELECT count(*) FROM avatar_uploads WHERE object_key = $1)
			+ (SELECT count(*) FROM file_deletions WHERE object_key = $1)`, key)
		if n != 1 {
			t.Errorf("%s の名前を持つ所が %d か所、ほしいのは 1", name, n)
		}
	}
}

// 表エの k15・表ケの i2・i3：使える行が 780 個（1 人が 1 日にためられる最大）ある人の保存は、1 回で全部消える。24 時間をこえた 780 個は、片づけが続けて全部消す。
func TestAvatarRowsLarge(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool)
	many := func(t *testing.T, p prfP, age string) {
		e.exec(t, `INSERT INTO avatar_uploads (user_id, object_key, content_type, ready, created_at)
			SELECT $1, 'am-' || gen_random_uuid(), 'image/jpeg', true, now() - $2::interval FROM generate_series(1, 780)`, p.id, age)
	}
	t.Run("保存", func(t *testing.T) {
		p := e.person(t)
		many(t, p, "1 minute")
		id, _ := e.insertUpload(t, p, true, "0 seconds")
		later, _ := e.insertUpload(t, p, true, "0 seconds")
		start := time.Now()
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": id}})
		took := time.Since(start)
		t.Logf("780 行を消す保存に %v", took)
		if took > 20*time.Second {
			t.Errorf("保存に %v かかった（画面の時間切れの 20 秒をこえる）", took)
		}
		if rows := e.upRows(t, p.id); len(rows) != 1 || rows[0].ID != later {
			t.Errorf("残った行が %d 個", len(rows))
		}
	})
	t.Run("名前だけ・外す・見本・消して：ほかの行は 1 つも変わらない", func(t *testing.T) {
		p := e.person(t)
		many(t, p, "1 minute")
		id := e.mustUpload(t, p, prfPNG(8, 8)).ID
		e.mustSave(t, p, map[string]any{"display_name": "新しい名前"})
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"remove": true}})
		if rec := e.preview(t, p, id, ""); rec.Code != http.StatusOK || len(e.upRows(t, p.id)) != 781 {
			t.Errorf("見本 = %d・行 %d、ほしいのは 200 と 781", rec.Code, len(e.upRows(t, p.id)))
		}
		if rec := e.deleteUpload(t, p, id); rec.Code != http.StatusNoContent || len(e.upRows(t, p.id)) != 780 {
			t.Errorf("消して = %d・行 %d、ほしいのは 204 と 780", rec.Code, len(e.upRows(t, p.id)))
		}
	})
	t.Run("片づけ", func(t *testing.T) {
		p := e.person(t)
		many(t, p, "25 hours")
		fresh, _ := e.insertUpload(t, p, true, "1 hour") // 新しい行は残る
		svc := message.NewService(e.pool)
		first, err := svc.CleanupAvatarUploads(t.Context(), message.UnsentLifetime)
		if err != nil || first != 500 {
			t.Errorf("1 回目に消した数 = %d（%v）、ほしいのは 500", first, err)
		}
		if err := prfCleanup(t.Context(), e); err != nil {
			t.Fatal(err)
		}
		if rows := e.upRows(t, p.id); len(rows) != 1 || rows[0].ID != fresh {
			t.Errorf("行が %d 個残った（新しい 1 つだけのはず）", len(rows))
		}
	})
}

// 表オ：番号を当てられても、本人のほかには、見えない・保存できない・消せない。
func TestAvatarRowsWho(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool)
	owner, other := e.person(t), e.person(t)
	id := e.mustUpload(t, owner, prfPNG(10, 10)).ID
	path := "/api/me/avatar-uploads"
	one := fmt.Sprintf("%s/%d", path, id)
	otherBefore := e.row(t, other.id)
	save := fmt.Sprintf(`{"base_version":%d,"display_name":"だめ","avatar":{"upload_id":%d}}`, otherBefore.Version, id)
	for _, r := range []struct {
		name, method, path, body string
		c                        *http.Cookie
		who                      int64 // 「期待するユーザー」
		code                     int
	}{
		{"o1/f6 ログインなしで送る", "POST", path, "png", nil, 0, 401},
		{"o1/f7 替わった人で送る", "POST", path, "png", other.c, owner.id, 409},
		{"o2/f5 ほかの人が見る", "GET", one, "", other.c, 0, 404},
		{"o2/f6 ログインなしで見る", "GET", one, "", nil, 0, 401},
		{"o2/f7 替わった人で見る", "GET", one + "?user=" + itoa(owner.id), "", other.c, 0, 409},
		{"o3/f5 ほかの人が保存", "POST", "/api/me/profile", save, other.c, other.id, 409},
		{"o3/f6 ログインなしで保存", "POST", "/api/me/profile", save, nil, 0, 401},
		{"o3/f7 替わった人で保存", "POST", "/api/me/profile", save, other.c, owner.id, 409},
		{"o4/f5 ほかの人が消す", "POST", one + "/delete", "", other.c, other.id, 204},
		{"o4/f6 ログインなしで消す", "POST", one + "/delete", "", nil, 0, 401},
	} {
		t.Run(r.name, func(t *testing.T) {
			headers := map[string]string{}
			if r.who != 0 {
				headers = expectHeader(r.who)
			}
			var body io.Reader = strings.NewReader(r.body)
			if r.body == "png" {
				body = bytes.NewReader(prfPNG(10, 10))
			} else if r.body != "" {
				headers["Content-Type"] = "application/json"
			}
			if rec := e.rawReq(t, r.method, r.path, body, r.c, headers); rec.Code != r.code {
				t.Errorf("返事 = %d（%s）、ほしいのは %d", rec.Code, rec.Body.String(), r.code)
			}
			if row := e.upRow(t, owner.id); row.ID != id || !row.Ready {
				t.Errorf("本人の行 = %+v", row)
			}
			if len(e.upRows(t, other.id)) != 0 || e.row(t, other.id) != otherBefore {
				t.Errorf("ほかの人が変わった: %+v", e.row(t, other.id))
			}
		})
	}
	e.mustSave(t, owner, map[string]any{"avatar": map[string]any{"upload_id": id}})
}
