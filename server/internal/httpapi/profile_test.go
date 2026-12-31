package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// かたまり 15（プロフィール）の受け口のテスト。根拠は設計書だけ：
//   機能定義書 F-03・F-01（表示名・長すぎる入力・壊れた文字）・C-01〜C-12・2.1「すぐ届く仕組み」、
//   DB 設計書の users・avatar_uploads・file_deletions と「5. 同時に起きたときの決まり」、
//   要件定義書 Q-199〜Q-211、呼び出しの形（api15.md）。
// 作る側のプログラムはまだない（落ちるのが正しい）。作りに合わせて直さないこと。
// このファイルで足す名前は、ほかと重ならないよう prf で始める。
// call・signup・newID・wsMustCreate・wsUserID・wsCount・itoa・expectHeader・decodeError・memRace・cookieHeader・
// atxPNGPadded・atxPNG・atxZeros・atxHEICHead は、既存のテストのものをそのまま使う。

// --- 設計書に書いてある文（一字一句） ---

const (
	prfMsgNameEmpty = "表示名を入れてください"
	prfMsgNameLong  = "表示名は 30 文字までにしてください"
	prfMsgNameBig   = "表示名のデータが大きすぎます。絵文字や記号を減らしてください"
	prfMsgNameMarks = "表示名に、記号を重ねすぎた文字があります"
	prfMsgNameCtl   = "表示名に、改行などの見えない文字や、空白に見える文字は使えません"

	// F-03「ステータスの文」：表示名の文の「表示名」を「ステータス」に替えたもの。
	prfMsgTextBig   = "ステータスのデータが大きすぎます。絵文字や記号を減らしてください"
	prfMsgTextMarks = "ステータスに、記号を重ねすぎた文字があります"
	prfMsgTextCtl   = "ステータスに、改行などの見えない文字や、空白に見える文字は使えません"

	prfMsgEmojiBad = "この絵文字は使えません。" // F-03「ステータスの絵文字」・F-17

	prfMsgUnavailable = "選んだ画像が使えなくなりました。もう一度選んでください。"
	prfMsgUnsupported = "この種類の画像は使えません（JPEG・PNG・WebP）。"
	prfMsgTooLarge    = "画像が大きすぎます（5MB まで）。"
	prfMsgPixels      = "画像の縦か横が大きすぎます（10,000 ピクセルまで）。"
	prfMsgPixelsTotal = "画像が大きすぎます（全体で 5,000 万ピクセルまで）。"
)

const prfTinyWebP = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=="

// =====================================================================
// 環境・道具
// =====================================================================

type prfEnv struct {
	h     http.Handler
	pool  *pgxpool.Pool
	store *storage.Memory
	hub   *realtime.Hub
	srv   *httptest.Server
}

type prfP struct {
	c  *http.Cookie
	id int64
}

// newPrfEnv は、置き場（メモリー）つきの受け口を作る。
// 決められなかったこと：アバターの置き場を受け口へ渡す形は、設計書にない。今の添付と同じ
// message.Service.SetStore に合わせてある（newTestServer の 1 か所）。
func newPrfEnv(t *testing.T) prfEnv {
	t.Helper()
	s := newTestServer(t, testServerConfig{})
	srv := httptest.NewServer(s.h)
	t.Cleanup(srv.Close)
	t.Cleanup(s.hub.Shutdown) // 後に登録したものが先に動く：線を閉じてからサーバーを閉じる
	return prfEnv{h: s.h, pool: s.pool, store: s.store, hub: s.hub, srv: srv}
}

func (e prfEnv) person(t *testing.T) prfP {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	return prfP{c: c, id: wsUserID(t, e.pool, id)}
}

func (e prfEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func (e prfEnv) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	return wsCount(t, e.pool, sql, args...)
}

// workspace は、owner がワークスペースを作る（general つき）。
func (e prfEnv) workspace(t *testing.T, owner prfP) (wid, cid int64) {
	t.Helper()
	c := wsMustCreate(t, e.h, owner.c, "プロフィールのテスト")
	return c.Workspace.ID, c.GeneralConversationID
}

// join は、招待リンクの参加と同じ形で、p を active で入れる。
func (e prfEnv) join(t *testing.T, wid, cid int64, p prfP) {
	t.Helper()
	e.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, wid, p.id)
	e.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, cid, p.id)
}

func (e prfEnv) leave(t *testing.T, wid int64, p prfP) {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(wid)+"/leave", map[string]string{"client_key": wsKey(t)}, p.c, expectHeader(p.id))
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("やめるのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

func (e prfEnv) kick(t *testing.T, wid int64, owner, p prfP) {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, "/api/workspaces/"+itoa(wid)+"/members/"+itoa(p.id)+"/kick", map[string]string{"client_key": wsKey(t)}, owner.c, expectHeader(owner.id))
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("キックのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

// --- 呼び出し ---

type prfProfile struct {
	ID          int64   `json:"id"`
	LoginID     string  `json:"login_id"`
	DisplayName string  `json:"display_name"`
	AvatarURL   *string `json:"avatar_url"`
	StatusEmoji string  `json:"status_emoji"`
	StatusText  string  `json:"status_text"`
	Version     int64   `json:"version"`
}

func prfDecode(t *testing.T, rec *httptest.ResponseRecorder) prfProfile {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("ステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var p prfProfile
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil || p.ID == 0 {
		t.Fatalf("Profile の形ではありません: %s（%v）", rec.Body.String(), err)
	}
	return p
}

func (e prfEnv) getMe(t *testing.T, p prfP) prfProfile {
	t.Helper()
	return prfDecode(t, call(t, e.h, http.MethodGet, "/api/me/profile", nil, p.c, expectHeader(p.id)))
}

// save は、本人の印を付けて保存を送る（body は map か JSON 文字列）。版は、画面と同じに付ける（prfSave）。
func (e prfEnv) save(t *testing.T, p prfP, body any) *httptest.ResponseRecorder {
	t.Helper()
	return prfSave(t, e.h, p.c, expectHeader(p.id), body)
}

// prfSave は、今の版を読んで付けて、保存を送る。版が古いと断られたら、画面と同じに、新しい版で送り直す。
// 版そのものを確かめるテスト（profile_settle_test.go）は、これを使わない。
func prfSave(t *testing.T, h http.Handler, c *http.Cookie, headers map[string]string, body any) *httptest.ResponseRecorder {
	t.Helper()
	for {
		now := prfDecode(t, call(t, h, http.MethodGet, "/api/me/profile", nil, c, nil))
		rec := call(t, h, http.MethodPost, "/api/me/profile", prfWithVersion(t, body, now.Version), c, headers)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), codeProfileStale) {
			return rec
		}
	}
}

// prfWithVersion は、保存の本文の先頭に版を足す（文字列は、壊れた文字も、そのまま残す）。
func prfWithVersion(t *testing.T, body any, version int64) string {
	t.Helper()
	raw, ok := body.(string)
	if !ok {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		raw = string(b)
	}
	rest, isObject := strings.CutPrefix(strings.TrimSpace(raw), "{")
	if !isObject {
		return raw
	}
	comma := ","
	if strings.HasPrefix(strings.TrimSpace(rest), "}") {
		comma = ""
	}
	return fmt.Sprintf(`{"base_version":%d%s%s`, version, comma, rest)
}

func (e prfEnv) mustSave(t *testing.T, p prfP, body any) prfProfile {
	t.Helper()
	return prfDecode(t, e.save(t, p, body))
}

func (e prfEnv) profiles(t *testing.T, viewer prfP, ids ...int64) *httptest.ResponseRecorder {
	t.Helper()
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = itoa(id)
	}
	return call(t, e.h, http.MethodGet, "/api/users/profiles?ids="+strings.Join(parts, ","), nil, viewer.c, expectHeader(viewer.id))
}

func prfDecodeList(t *testing.T, rec *httptest.ResponseRecorder) map[int64]prfProfile {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("名簿のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Profiles []prfProfile `json:"profiles"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	out := map[int64]prfProfile{}
	for _, p := range b.Profiles {
		if _, dup := out[p.ID]; dup {
			t.Errorf("同じ人が 2 回入っている: %d", p.ID)
		}
		out[p.ID] = p
	}
	return out
}

// rawReq は、JSON でない本体（画像のファイルそのもの）を送る。
func (e prfEnv) rawReq(t *testing.T, method, path string, body io.Reader, c *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, body)
	req.Header.Set("Content-Type", "application/octet-stream")
	if c != nil {
		req.AddCookie(c)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e prfEnv) upload(t *testing.T, p prfP, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	return e.rawReq(t, http.MethodPost, "/api/me/avatar-uploads", bytes.NewReader(data), p.c, expectHeader(p.id))
}

type prfUp struct {
	ID         int64  `json:"id"`
	PreviewURL string `json:"preview_url"`
}

func (e prfEnv) mustUpload(t *testing.T, p prfP, data []byte) prfUp {
	t.Helper()
	rec := e.upload(t, p, data)
	if rec.Code != http.StatusCreated {
		t.Fatalf("アップロードのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var u prfUp
	if err := json.Unmarshal(rec.Body.Bytes(), &u); err != nil || u.ID == 0 {
		t.Fatalf("アップロードの返事 = %s（%v）", rec.Body.String(), err)
	}
	return u
}

func (e prfEnv) preview(t *testing.T, p prfP, id int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, "/api/me/avatar-uploads/"+itoa(id)+query, nil, p.c, nil)
}

func (e prfEnv) deleteUpload(t *testing.T, p prfP, id int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, "/api/me/avatar-uploads/"+itoa(id)+"/delete", nil, p.c, expectHeader(p.id))
}

func (e prfEnv) avatar(t *testing.T, viewer prfP, target int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, "/api/users/"+itoa(target)+"/avatar"+query, nil, viewer.c, nil)
}

// --- DB の中身 ---

type prfRow struct {
	Name, Emoji, Text, Key, CT string
	UploadID, Version          int64
}

func (e prfEnv) row(t *testing.T, uid int64) prfRow {
	t.Helper()
	var r prfRow
	err := e.pool.QueryRow(context.Background(),
		`SELECT display_name, COALESCE(status_emoji,''), COALESCE(status_text,''), COALESCE(avatar_key,''),
		        COALESCE(avatar_content_type,''), COALESCE(avatar_upload_id,0), profile_version
		   FROM users WHERE id = $1`, uid).Scan(&r.Name, &r.Emoji, &r.Text, &r.Key, &r.CT, &r.UploadID, &r.Version)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

type prfUpRow struct {
	ID    int64
	Key   string
	CT    string
	Ready bool
	Found bool
}

// upRow は、保存前のアバターの行（1 つだけのはずの場面で使う）。
func (e prfEnv) upRow(t *testing.T, uid int64) prfUpRow {
	t.Helper()
	rows := e.upRows(t, uid)
	if len(rows) == 0 {
		return prfUpRow{}
	}
	if len(rows) > 1 {
		t.Errorf("保存前のアバターが %d 行（この場面では 1 つのはず）", len(rows))
	}
	return rows[len(rows)-1]
}

// upRows は、保存前のアバターの行の全部（番号の順）。
func (e prfEnv) upRows(t *testing.T, uid int64) []prfUpRow {
	t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT id, object_key, content_type, ready FROM avatar_uploads WHERE user_id = $1 ORDER BY id`, uid)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (prfUpRow, error) {
		r := prfUpRow{Found: true}
		return r, row.Scan(&r.ID, &r.Key, &r.CT, &r.Ready)
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func (e prfEnv) queued(t *testing.T, key string) bool {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, key) > 0
}

// 保存前のアバターの行を、ready なし・指定の時刻で SQL で作る（置き場には入れない）。
func (e prfEnv) insertUpload(t *testing.T, p prfP, ready bool, age string) (id int64, key string) {
	t.Helper()
	key = "prf-" + wsKey(t)
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO avatar_uploads (user_id, object_key, content_type, ready, created_at)
		 VALUES ($1, $2, 'image/jpeg', $3, now() - $4::interval) RETURNING id`, p.id, key, ready, age).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id, key
}

// 置き場に残っている名前は、どれも「アバター・保存前のアバター・消す待ち行列」のどれかに入っている（置き忘れがない）。
func (e prfEnv) wantNoOrphans(t *testing.T, label string) {
	t.Helper()
	for _, k := range e.store.Keys() {
		n := e.count(t, `SELECT (SELECT count(*) FROM users WHERE avatar_key = $1)
		                      + (SELECT count(*) FROM avatar_uploads WHERE object_key = $1)
		                      + (SELECT count(*) FROM file_deletions WHERE object_key = $1)`, k)
		if n == 0 {
			t.Errorf("%s: 置き場の %q を、誰も持っていない（消す待ち行列にも入っていない）", label, k)
		}
	}
}

// --- 画像 ---

func prfFill(w, h int, c color.NRGBA) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	return img
}

func prfPNG(w, h int) []byte {
	var b bytes.Buffer
	if err := png.Encode(&b, prfFill(w, h, color.NRGBA{200, 30, 30, 255})); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func prfJPEG(w, h int) []byte {
	var b bytes.Buffer
	if err := jpeg.Encode(&b, prfFill(w, h, color.NRGBA{30, 200, 30, 255}), nil); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func prfGIF() []byte {
	var b bytes.Buffer
	if err := gif.Encode(&b, prfFill(4, 4, color.NRGBA{1, 2, 3, 255}), nil); err != nil {
		panic(err)
	}
	return b.Bytes()
}

// prfBigGray は、同じ色の大きな PNG（小さいファイル）。
func prfBigGray(w, h int) []byte {
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, w, h))); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func prfWebP(t *testing.T) []byte {
	t.Helper()
	d, err := base64.StdEncoding.DecodeString(prfTinyWebP)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func prfDecodeImage(t *testing.T, data []byte) (image.Image, string) {
	t.Helper()
	img, format, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("画像として開けません: %v", err)
	}
	return img, format
}

func prfWantErr(t *testing.T, label string, rec *httptest.ResponseRecorder, status int, code, msg string) {
	t.Helper()
	if rec.Code != status {
		t.Errorf("%s: ステータス = %d、ほしいのは %d（%s）", label, rec.Code, status, rec.Body.String())
		return
	}
	e := decodeError(t, rec)
	if e.Code != code {
		t.Errorf("%s: code = %q、ほしいのは %q", label, e.Code, code)
	}
	if msg != "" && e.Message != msg {
		t.Errorf("%s: message = %q、ほしいのは %q", label, e.Message, msg)
	}
}

func prfWantValidation(t *testing.T, label string, rec *httptest.ResponseRecorder, field, msg string) {
	t.Helper()
	if rec.Code != http.StatusBadRequest {
		t.Errorf("%s: ステータス = %d、ほしいのは 400（%s）", label, rec.Code, rec.Body.String())
		return
	}
	e := decodeError(t, rec)
	if e.Code != "validation" {
		t.Errorf("%s: code = %q、ほしいのは validation", label, e.Code)
	}
	got, ok := e.Fields[field]
	if !ok {
		t.Errorf("%s: fields に %q がない: %v", label, field, e.Fields)
	} else if msg != "" && got != msg {
		t.Errorf("%s: fields[%s] = %q、ほしいのは %q", label, field, got, msg)
	}
}

// =====================================================================
// 場面の表 1：表示名（F-03「表示名」・F-01「表示名」「長すぎる入力」「壊れた文字」・Q-204）
// =====================================================================

func TestProfileDisplayName(t *testing.T) {
	r := func(code rune) string { return string(code) }
	family := r(0x1F469) + r(0x1F3FD) + r(0x200D) + r(0x2764) + r(0xFE0F) + r(0x200D) + r(0x1F48B) + r(0x200D) + r(0x1F468) + r(0x1F3FC)
	tests := []struct {
		name    string
		in      string
		wantMsg string // 空なら通る
		want    string // 通るときの保存後の値
	}{
		{"1 文字", "あ", "", "あ"},
		{"30 文字", strings.Repeat("あ", 30), "", strings.Repeat("あ", 30)},
		{"絵文字 30 個（1 つで 1 文字）", strings.Repeat("😀", 30), "", strings.Repeat("😀", 30)},
		{"31 文字", strings.Repeat("あ", 31), prfMsgNameLong, ""},
		{"空", "", prfMsgNameEmpty, ""},
		{"空白だけ", "   ", prfMsgNameEmpty, ""},
		{"全角の空白だけ", "　　", prfMsgNameEmpty, ""},
		{"上に重ねる印だけ（見える文字がない）", r(0x0301), prfMsgNameEmpty, ""},
		{"前後の空白が取られる", "  山田 太郎  ", "", "山田 太郎"},
		{"全角の前後の空白も取られる", "　花子　", "", "花子"},
		{"空白を取ると 30 文字", " " + strings.Repeat("あ", 30) + " ", "", strings.Repeat("あ", 30)},
		{"HTML のタグは文字のまま通る（C-10）", "<b>太郎</b>", "", "<b>太郎</b>"},
		{"改行（制御の文字）", "太\n郎", prfMsgNameCtl, ""},
		{"タブ（制御の文字）", "太\t郎", prfMsgNameCtl, ""},
		{"幅のない空白 U+200B（見えない文字）", "太" + r(0x200B) + "郎", prfMsgNameCtl, ""},
		{"文字の向きを変える U+202E", "太郎" + r(0x202E) + "admin", prfMsgNameCtl, ""},
		{"データの頭の印 U+FEFF", r(0xFEFF) + "太郎", prfMsgNameCtl, ""},
		{"ハングルのうめ草 U+3164 だけ", r(0x3164) + r(0x3164), prfMsgNameCtl, ""},
		{"点のない点字 U+2800 だけ", r(0x2800), prfMsgNameCtl, ""},
		{"U+200D だけ", r(0x200D), prfMsgNameCtl, ""},
		{"U+200D が 2 つ続く", "a" + r(0x200D) + r(0x200D) + "b", prfMsgNameCtl, ""},
		{"家族の絵文字（U+200D でつなぐ）は通る", family, "", family},
		{"データが 1,024 バイトをこえる（30 文字以内）", "a" + strings.Repeat(r(0x0301), 600), prfMsgNameBig, ""},
		{"絵文字 30 個でデータが 1,024 バイトをこえる", strings.Repeat(family, 30), prfMsgNameBig, ""},
		{"重ねる印が 9 つ（重ねすぎ）", "x" + strings.Repeat(r(0x0301), 9), prfMsgNameMarks, ""},
		{"重ねる印が 8 つは通る", "x" + strings.Repeat(r(0x0301), 8), "", "x" + strings.Repeat(r(0x0301), 8)},
	}
	e := newPrfEnv(t)
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := e.person(t)
			before := e.row(t, p.id)
			rec := e.save(t, p, map[string]any{"display_name": tt.in})
			after := e.row(t, p.id)
			if tt.wantMsg != "" {
				prfWantValidation(t, "断り", rec, "display_name", tt.wantMsg)
				if after != before {
					t.Errorf("断ったのに DB が変わった: %+v → %+v", before, after)
				}
				return
			}
			got := prfDecode(t, rec)
			if got.DisplayName != tt.want || after.Name != tt.want {
				t.Errorf("返事 = %q・DB = %q、ほしいのは %q", got.DisplayName, after.Name, tt.want)
			}
			if got.Version != before.Version+1 || after.Version != before.Version+1 {
				t.Errorf("version = %d・DB %d、ほしいのは %d（変わったので 1 進む）", got.Version, after.Version, before.Version+1)
			}
		})
	}
	t.Run("壊れた UTF-8 は黙って置き換えず断る", func(t *testing.T) {
		p := e.person(t)
		before := e.row(t, p.id)
		rec := e.save(t, p, "{\"display_name\":\"\x83X\x83\x82\"}")
		// 決められなかったこと：api15 に 400 bad_request か 422 かの指定がない（登録は 400 bad_request）。どちらも許す。
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("ステータス = %d（%s）", rec.Code, rec.Body.String())
		}
		if after := e.row(t, p.id); after != before {
			t.Errorf("断ったのに DB が変わった: %+v → %+v", before, after)
		}
	})
	t.Run("ほかの人と同じ表示名を許す（Q-204）", func(t *testing.T) {
		a, b := e.person(t), e.person(t)
		if got := e.mustSave(t, a, map[string]any{"display_name": "同じ名前"}); got.DisplayName != "同じ名前" {
			t.Errorf("a = %+v", got)
		}
		if got := e.mustSave(t, b, map[string]any{"display_name": "同じ名前"}); got.DisplayName != "同じ名前" {
			t.Errorf("b = %+v", got)
		}
	})
	t.Run("表示名の型が違う（数）は 400 bad_request", func(t *testing.T) {
		p := e.person(t)
		prfWantErr(t, "数", e.save(t, p, `{"display_name":123}`), http.StatusBadRequest, "bad_request", "")
	})
}

// =====================================================================
// 場面の表 2：ステータス（F-03「ステータスの絵文字」「ステータスの文」「ステータスを消す」）
// =====================================================================

func TestProfileStatus(t *testing.T) {
	r := func(code rune) string { return string(code) }
	e := newPrfEnv(t)
	type body = map[string]any
	tests := []struct {
		name      string
		body      body
		wantField string // 断りの欄（空なら通る）
		wantMsg   string // 空なら文は確かめない
		wantEmoji string // 通るときの保存後
		wantText  string
	}{
		{"絵文字だけ（文は空）", body{"status_emoji": "🍜", "status_text": ""}, "", "", "🍜", ""},
		{"肌の色を変えた絵文字", body{"status_emoji": "👍\U0001F3FD", "status_text": ""}, "", "", "👍\U0001F3FD", ""},
		{"文だけ（絵文字は空）", body{"status_emoji": "", "status_text": "会議中"}, "", "", "", "会議中"},
		{"両方入れる", body{"status_emoji": "🍜", "status_text": "昼ごはん"}, "", "", "🍜", "昼ごはん"},
		{"両方空で、ステータスが消える", body{"status_emoji": "", "status_text": ""}, "", "", "", ""},
		{"文が 50 文字", body{"status_text": strings.Repeat("あ", 50)}, "", "", "🍜", strings.Repeat("あ", 50)},
		{"文が絵文字 50 個（1 つで 1 文字）", body{"status_text": strings.Repeat("😀", 50)}, "", "", "🍜", strings.Repeat("😀", 50)},
		{"文の前後の空白が取られる", body{"status_text": "  休憩  "}, "", "", "🍜", "休憩"},
		{"文が空白だけ（C-09：取ると空）", body{"status_text": "   "}, "", "", "🍜", ""},
		{"文が 51 文字", body{"status_text": strings.Repeat("あ", 51)}, "status_text", "", "", ""},
		{"リアクションの一覧にない絵文字（複数）", body{"status_emoji": "🍜🍜"}, "status_emoji", prfMsgEmojiBad, "", ""},
		{"絵文字でない文字", body{"status_emoji": "a"}, "status_emoji", prfMsgEmojiBad, "", ""},
		{"文の中の改行", body{"status_text": "昼\nごはん"}, "status_text", prfMsgTextCtl, "", ""},
		{"文の見えない文字 U+200B", body{"status_text": "昼" + r(0x200B) + "ごはん"}, "status_text", prfMsgTextCtl, "", ""},
		{"文の U+202E", body{"status_text": "昼" + r(0x202E)}, "status_text", prfMsgTextCtl, "", ""},
		{"文が 1,024 バイトをこえる", body{"status_text": "a" + strings.Repeat(r(0x0301), 600)}, "status_text", prfMsgTextBig, "", ""},
		{"文の重ねすぎ（印 9 つ）", body{"status_text": "x" + strings.Repeat(r(0x0301), 9)}, "status_text", prfMsgTextMarks, "", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := e.person(t)
			e.exec(t, `UPDATE users SET status_emoji = '🍜', status_text = '昼ごはん' WHERE id = $1`, p.id)
			before := e.row(t, p.id)
			rec := e.save(t, p, tt.body)
			after := e.row(t, p.id)
			if tt.wantField != "" {
				prfWantValidation(t, "断り", rec, tt.wantField, tt.wantMsg)
				if tt.wantField == "status_text" && tt.wantMsg == "" {
					// 決められなかったこと：「50 文字まで」の文（表示名の文の 30 を 50 にしたもの）が設計書に書き下ろされていない。
					if m := decodeError(t, rec).Fields["status_text"]; !strings.Contains(m, "ステータス") || !strings.Contains(m, "50") {
						t.Errorf("文 = %q（「ステータス」と「50」を含むはず）", m)
					}
				}
				if after != before {
					t.Errorf("断ったのに DB が変わった: %+v → %+v", before, after)
				}
				return
			}
			got := prfDecode(t, rec)
			if got.StatusEmoji != tt.wantEmoji || got.StatusText != tt.wantText || after.Emoji != tt.wantEmoji || after.Text != tt.wantText {
				t.Errorf("返事 = %q %q・DB = %q %q、ほしいのは %q %q", got.StatusEmoji, got.StatusText, after.Emoji, after.Text, tt.wantEmoji, tt.wantText)
			}
		})
	}
	t.Run("表示名とステータスの断りが全部いっしょに返る", func(t *testing.T) {
		p := e.person(t)
		rec := e.save(t, p, body{"display_name": "", "status_text": strings.Repeat("あ", 51)})
		prfWantValidation(t, "表示名", rec, "display_name", prfMsgNameEmpty)
		if e := decodeError(t, rec); e.Fields["status_text"] == "" {
			t.Errorf("status_text の断りがない: %v", e.Fields)
		}
	})
	t.Run("1 つでも断られたら、ほかの正しい欄も変えない", func(t *testing.T) {
		p := e.person(t)
		before := e.row(t, p.id)
		rec := e.save(t, p, body{"display_name": "新しい名前", "status_text": strings.Repeat("あ", 51)})
		prfWantValidation(t, "断り", rec, "status_text", "")
		if after := e.row(t, p.id); after != before {
			t.Errorf("DB が変わった: %+v → %+v", before, after)
		}
	})
	t.Run("壊れた UTF-8 の文", func(t *testing.T) {
		p := e.person(t)
		before := e.row(t, p.id)
		rec := e.save(t, p, "{\"status_text\":\"\x83X\x83\x82\"}")
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusUnprocessableEntity {
			t.Errorf("ステータス = %d（%s）", rec.Code, rec.Body.String())
		}
		if after := e.row(t, p.id); after != before {
			t.Errorf("DB が変わった")
		}
	})
}

// =====================================================================
// 場面の表 3：変えた欄だけ（Q-200・Q-208）
// =====================================================================

func TestProfileChangedFieldsOnly(t *testing.T) {
	e := newPrfEnv(t)
	type body = map[string]any
	tests := []struct {
		name string
		body any
		// 保存後の期待（名前・絵文字・文）。version は、何も変わらなくても 1 進む（版は 1 回しか使えない。L-245）。
		wantName, wantEmoji, wantText string
	}{
		{"表示名だけ送る：ほかは変わらない", body{"display_name": "新名"}, "新名", "🍜", "昼ごはん"},
		{"文だけ送る：ほかは変わらない", body{"status_text": "会議"}, "太郎", "🍜", "会議"},
		{"絵文字だけ送る：ほかは変わらない", body{"status_emoji": "😀"}, "太郎", "😀", "昼ごはん"},
		{"絵文字を空にする：文は残る", body{"status_emoji": ""}, "太郎", "", "昼ごはん"},
		{"文を空にする：絵文字は残る", body{"status_text": ""}, "太郎", "🍜", ""},
		{"今と同じ表示名を送る：何も変わらない", body{"display_name": "太郎"}, "太郎", "🍜", "昼ごはん"},
		{"前後の空白だけ違う表示名：取ると同じなので変わらない", body{"display_name": " 太郎 "}, "太郎", "🍜", "昼ごはん"},
		{"今と同じ全部の欄：変わらない", body{"display_name": "太郎", "status_emoji": "🍜", "status_text": "昼ごはん"}, "太郎", "🍜", "昼ごはん"},
		{"アバターを外す（もともとない）：変わらない", body{"avatar": body{"remove": true}}, "太郎", "🍜", "昼ごはん"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := e.person(t)
			e.exec(t, `UPDATE users SET status_emoji = '🍜', status_text = '昼ごはん' WHERE id = $1`, p.id)
			before := e.row(t, p.id)
			got := prfDecode(t, e.save(t, p, tt.body))
			after := e.row(t, p.id)
			if after.Name != tt.wantName || after.Emoji != tt.wantEmoji || after.Text != tt.wantText {
				t.Errorf("DB = %q %q %q、ほしいのは %q %q %q", after.Name, after.Emoji, after.Text, tt.wantName, tt.wantEmoji, tt.wantText)
			}
			if got.DisplayName != after.Name || got.StatusEmoji != after.Emoji || got.StatusText != after.Text {
				t.Errorf("返事 %+v が DB と違う", got)
			}
			want := before.Version + 1
			if got.Version != want || after.Version != want {
				t.Errorf("version = %d・DB %d、ほしいのは %d", got.Version, after.Version, want)
			}
		})
	}
	// 欄が 1 つもない・形が違う → 400 bad_request（何も変えない）。
	for name, raw := range map[string]string{
		"空の JSON":        `{}`,
		"知らない欄だけ":        `{"foo":"bar"}`,
		"JSON でない":       `これは JSON ではない`,
		"空の本体":           ``,
		"アバターが空のまとまり":    `{"avatar":{}}`,
		"アバターの番号が文字":     `{"avatar":{"upload_id":"x"}}`,
		"ステータスの絵文字が数":    `{"status_emoji":1}`,
		"JSON のあとに余分なもの": `{"display_name":"a"} {"x":1}`,
	} {
		t.Run("400："+name, func(t *testing.T) {
			p := e.person(t)
			before := e.row(t, p.id)
			prfWantErr(t, name, e.save(t, p, raw), http.StatusBadRequest, "bad_request", "")
			if after := e.row(t, p.id); after != before {
				t.Errorf("DB が変わった")
			}
		})
	}
	t.Run("最初のプロフィールの形（版は 1・アバターなし・ステータスなし）", func(t *testing.T) {
		id := newID(t)
		c := signup(t, e.h, id)
		uid := wsUserID(t, e.pool, id)
		got := e.getMe(t, prfP{c, uid})
		if got.ID != uid || got.LoginID != id || got.DisplayName != "太郎" || got.AvatarURL != nil || got.StatusEmoji != "" || got.StatusText != "" || got.Version != 1 {
			t.Errorf("プロフィール = %+v", got)
		}
	})
	t.Run("保存の返事と GET /api/me/profile が同じ", func(t *testing.T) {
		p := e.person(t)
		saved := e.mustSave(t, p, body{"display_name": "同じはず", "status_emoji": "🍜"})
		if got := e.getMe(t, p); got != saved && (got.ID != saved.ID || got.DisplayName != saved.DisplayName || got.Version != saved.Version || got.StatusEmoji != saved.StatusEmoji) {
			t.Errorf("GET = %+v、保存の返事 = %+v", got, saved)
		}
	})
}

// =====================================================================
// 場面の表 4：アバターのアップロード（F-03「アバター画像」・Q-190・Q-211）
// =====================================================================

func TestProfileAvatarUploadRefusals(t *testing.T) {
	e := newPrfEnv(t)
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`)
	brokenJPEG := append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 'J', 'F', 'I', 'F', 0}, bytes.Repeat([]byte{0x13, 0x37}, 100)...)
	over5 := io.MultiReader(bytes.NewReader(prfPNG(8, 8)), &atxZeros{n: 6 * 1024 * 1024})
	tests := []struct {
		name   string
		body   io.Reader
		status int
		code   string
		msg    string
	}{
		{"GIF", bytes.NewReader(prfGIF()), http.StatusUnsupportedMediaType, "avatar_unsupported", prfMsgUnsupported},
		{"SVG", bytes.NewReader(svg), http.StatusUnsupportedMediaType, "avatar_unsupported", prfMsgUnsupported},
		{"HEIC", bytes.NewReader(atxHEICHead), http.StatusUnsupportedMediaType, "avatar_unsupported", prfMsgUnsupported},
		{"壊れた画像（頭だけ JPEG）", bytes.NewReader(brokenJPEG), http.StatusUnsupportedMediaType, "avatar_unsupported", prfMsgUnsupported},
		{"名前だけ .png の別物（文字）", strings.NewReader("これは画像ではありません"), http.StatusUnsupportedMediaType, "avatar_unsupported", prfMsgUnsupported},
		{"5MB + 1 バイト", bytes.NewReader(atxPNGPadded(int(media.MaxAvatarBytes) + 1)), http.StatusRequestEntityTooLarge, "avatar_too_large", prfMsgTooLarge},
		{"6MB（5MB をこえたら読むのをやめる）", over5, http.StatusRequestEntityTooLarge, "avatar_too_large", prfMsgTooLarge},
		{"横 10,001", bytes.NewReader(prfBigGray(10001, 1)), http.StatusUnprocessableEntity, "avatar_too_many_pixels", prfMsgPixels},
		{"縦 10,001", bytes.NewReader(prfBigGray(1, 10001)), http.StatusUnprocessableEntity, "avatar_too_many_pixels", prfMsgPixels},
		{"5,000 万をこえる（10000×5001）", bytes.NewReader(prfBigGray(10000, 5001)), http.StatusUnprocessableEntity, "avatar_too_many_pixels", prfMsgPixelsTotal},
		{"5,000 万をこえる（7072×7072）", bytes.NewReader(prfBigGray(7072, 7072)), http.StatusUnprocessableEntity, "avatar_too_many_pixels", prfMsgPixelsTotal},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := e.person(t)
			rec := e.rawReq(t, http.MethodPost, "/api/me/avatar-uploads", tt.body, p.c, expectHeader(p.id))
			prfWantErr(t, tt.name, rec, tt.status, tt.code, tt.msg)
			if e.upRow(t, p.id).Found {
				t.Errorf("断ったのに保存前のアバターの行ができた")
			}
		})
	}
	if n := len(e.store.Keys()); n != 0 {
		t.Errorf("断ったのに、置き場に %d 個ファイルが入った", n)
	}
}

func TestProfileAvatarUploadAccepted(t *testing.T) {
	e := newPrfEnv(t)
	tests := []struct {
		name string
		data []byte
		want string
	}{
		{"JPEG", prfJPEG(60, 40), "image/jpeg"},
		{"PNG（透明なし）", prfPNG(60, 40), "image/jpeg"},
		// この見本の WebP は、1 点だけの「全部透明」の絵（中身を読んで確かめた）。透明があるので PNG（Q-209）。
		{"WebP（透明な 1 点）", prfWebP(t), "image/png"},
		{"ちょうど 5MB（5,242,880 バイト）", atxPNGPadded(5 * 1024 * 1024), "image/jpeg"},
		{"横 10,000 ちょうど", prfBigGray(10000, 1), "image/jpeg"},
		{"ちょうど 5,000 万ピクセル（10000×5000）", prfBigGray(10000, 5000), "image/jpeg"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := e.person(t)
			up := e.mustUpload(t, p, tt.data)
			if up.PreviewURL != "/api/me/avatar-uploads/"+itoa(up.ID) {
				t.Errorf("preview_url = %q", up.PreviewURL)
			}
			row := e.upRow(t, p.id)
			if !row.Found || row.ID != up.ID || !row.Ready {
				t.Fatalf("保存前のアバターの行 = %+v（返事の id %d）", row, up.ID)
			}
			if row.CT != tt.want {
				t.Errorf("content_type = %q、ほしいのは %q", row.CT, tt.want)
			}
			stored, ok := e.store.Get(row.Key)
			if !ok {
				t.Fatalf("置き場に %q がない", row.Key)
			}
			img, format := prfDecodeImage(t, stored)
			if b := img.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
				t.Errorf("置き場の画像 = %v、256×256 のはず", b)
			}
			if "image/"+format != row.CT {
				t.Errorf("置き場の形 %q と content_type %q が違う", format, row.CT)
			}
			if bytes.Equal(stored, tt.data) {
				t.Errorf("元のファイルがそのまま残っている（新しく書き出すはず。Q-201）")
			}
		})
	}
	t.Run("元のファイルは残さない：置き場には 1 つだけ", func(t *testing.T) {
		e2 := newPrfEnv(t)
		p := e2.person(t)
		e2.mustUpload(t, p, prfPNG(40, 40))
		if n := len(e2.store.Keys()); n != 1 {
			t.Errorf("置き場のファイル = %d 個、1 個のはず", n)
		}
	})
	t.Run("見本：本人が見られる・256×256・Content-Type", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfJPEG(50, 30))
		rec := e.preview(t, p, up.ID, "?user="+itoa(p.id))
		if rec.Code != http.StatusOK {
			t.Fatalf("見本 = %d（%s）", rec.Code, rec.Body.String())
		}
		row := e.upRow(t, p.id)
		if ct := rec.Header().Get("Content-Type"); ct != row.CT {
			t.Errorf("Content-Type = %q、ほしいのは %q", ct, row.CT)
		}
		if img, _ := prfDecodeImage(t, rec.Body.Bytes()); img.Bounds().Dx() != 256 || img.Bounds().Dy() != 256 {
			t.Errorf("見本の大きさ = %v", img.Bounds())
		}
	})
}

// 次のアップロードは、前の画像に触らない（Q-908）：どちらの見本も読め、どちらでも保存できる。
func TestProfileAvatarUploadKeepsPrevious(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	p := e.person(t)
	first := e.mustUpload(t, p, prfPNG(20, 20))
	second := e.mustUpload(t, p, prfJPEG(20, 20))
	rows := e.upRows(t, p.id)
	if len(rows) != 2 || rows[0].ID != first.ID || rows[1].ID != second.ID || !rows[0].Ready || !rows[1].Ready {
		t.Fatalf("行 = %+v、ほしいのは、使える %d と %d", rows, first.ID, second.ID)
	}
	for _, r := range rows {
		if e.queued(t, r.Key) {
			t.Errorf("%d の名前が file_deletions に入っている", r.ID)
		}
		if rec := e.preview(t, p, r.ID, ""); rec.Code != http.StatusOK {
			t.Errorf("%d の見本 = %d", r.ID, rec.Code)
		}
	}
	// 先に選んだほうで保存しても、あとから選んだほうは残り、続けて保存できる。
	e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": first.ID}})
	e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": second.ID}})
	if e.row(t, p.id).UploadID != second.ID || len(e.upRows(t, p.id)) != 0 {
		t.Errorf("保存のあと：users = %+v・行 = %+v", e.row(t, p.id), e.upRows(t, p.id))
	}
}

// =====================================================================
// 場面の表 5：保存前のアバターを保存する・外す・消す（F-03・db-design「avatar_uploads」）
// =====================================================================

func TestProfileAvatarSave(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする

	t.Run("保存：users に入り、avatar_uploads から消え、file_deletions には入らない", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfPNG(30, 30))
		upr := e.upRow(t, p.id)
		before := e.row(t, p.id)
		got := e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": up.ID}})
		after := e.row(t, p.id)
		if after.Key != upr.Key || after.CT != upr.CT || after.UploadID != up.ID {
			t.Errorf("users = %+v、アップロード = %+v", after, upr)
		}
		if e.upRow(t, p.id).Found {
			t.Errorf("保存したのに avatar_uploads に行が残っている")
		}
		if e.queued(t, upr.Key) {
			t.Errorf("今のアバターの名前が file_deletions に入っている")
		}
		if after.Version != before.Version+1 || got.Version != after.Version {
			t.Errorf("version = %d・DB %d、ほしいのは %d", got.Version, after.Version, before.Version+1)
		}
		wantURL := "/api/users/" + itoa(p.id) + "/avatar?v=" + strconv.FormatInt(got.Version, 10)
		if got.AvatarURL == nil || *got.AvatarURL != wantURL {
			t.Errorf("avatar_url = %v、ほしいのは %q", got.AvatarURL, wantURL)
		}
		// 画像の読み出し：Content-Type・Cache-Control。v は見ない。
		for _, q := range []string{"?v=" + strconv.FormatInt(got.Version, 10) + "&user=" + itoa(p.id), "?v=999", ""} {
			rec := e.avatar(t, p, p.id, q)
			if rec.Code != http.StatusOK {
				t.Fatalf("アバター %q = %d（%s）", q, rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); ct != upr.CT {
				t.Errorf("Content-Type = %q、ほしいのは %q", ct, upr.CT)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "private, no-cache, no-transform" {
				t.Errorf("Cache-Control = %q", cc)
			}
			if img, _ := prfDecodeImage(t, rec.Body.Bytes()); img.Bounds().Dx() != 256 {
				t.Errorf("アバターの大きさ = %v", img.Bounds())
			}
		}
	})

	t.Run("新しいアバターを保存すると、前のアバターが file_deletions に入る", func(t *testing.T) {
		p := e.person(t)
		a := e.mustUpload(t, p, prfPNG(30, 30))
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": a.ID}})
		oldKey := e.row(t, p.id).Key
		b := e.mustUpload(t, p, prfJPEG(30, 30))
		newKey := e.upRow(t, p.id).Key
		if e.queued(t, oldKey) {
			t.Errorf("保存する前から、今のアバターの名前が待ち行列に入っている")
		}
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": b.ID}})
		if !e.queued(t, oldKey) {
			t.Errorf("前のアバターが file_deletions に入っていない")
		}
		if e.queued(t, newKey) || e.row(t, p.id).Key != newKey {
			t.Errorf("新しいアバターの扱いが違う")
		}
	})

	t.Run("画像を外す（remove）：アバターが空になり file_deletions に入る", func(t *testing.T) {
		p := e.person(t)
		a := e.mustUpload(t, p, prfPNG(30, 30))
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": a.ID}})
		oldKey := e.row(t, p.id).Key
		before := e.row(t, p.id)
		got := e.mustSave(t, p, map[string]any{"avatar": map[string]any{"remove": true}})
		after := e.row(t, p.id)
		if got.AvatarURL != nil || after.Key != "" || after.CT != "" {
			t.Errorf("外れていない: 返事 %+v・DB %+v", got, after)
		}
		if !e.queued(t, oldKey) {
			t.Errorf("外したアバターが file_deletions に入っていない")
		}
		if after.Version != before.Version+1 {
			t.Errorf("version = %d、ほしいのは %d", after.Version, before.Version+1)
		}
		if rec := e.avatar(t, p, p.id, ""); rec.Code != http.StatusNotFound {
			t.Errorf("外したあとのアバター = %d、404 のはず", rec.Code)
		}
		// 外したあとに、前のアップロードの番号でもう一度保存しても、黙って戻らない。
		prfWantErr(t, "外したあとの古い番号", e.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": a.ID}}),
			http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
	})

	t.Run("同じ upload_id で 2 回保存：2 回目も 200 で何も変えない", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfPNG(30, 30))
		again := prfWithVersion(t, map[string]any{"avatar": map[string]any{"upload_id": up.ID}}, e.row(t, p.id).Version)
		first := prfDecode(t, call(t, e.h, http.MethodPost, "/api/me/profile", again, p.c, expectHeader(p.id)))
		rowAfter1 := e.row(t, p.id)
		second := prfDecode(t, call(t, e.h, http.MethodPost, "/api/me/profile", again, p.c, expectHeader(p.id)))
		if rowAfter2 := e.row(t, p.id); rowAfter2 != rowAfter1 {
			t.Errorf("2 回目で DB が変わった: %+v → %+v", rowAfter1, rowAfter2)
		}
		if second.Version != first.Version || second.AvatarURL == nil || *second.AvatarURL != *first.AvatarURL {
			t.Errorf("2 回目の返事 %+v が 1 回目 %+v と違う", second, first)
		}
	})

	// 使えなくなったアップロード → 409 avatar_upload_unavailable。ほかの欄も変えない。
	unavailable := []struct {
		name  string
		setup func(t *testing.T, p prfP) int64 // 保存に使う番号を返す
	}{
		{"もうない番号", func(t *testing.T, p prfP) int64 { return 987654321 }},
		{"ほかの人のアップロード", func(t *testing.T, p prfP) int64 {
			return e.mustUpload(t, e.person(t), prfPNG(10, 10)).ID
		}},
		{"あとから選んだ画像を保存したあとの、古い番号（Q-909）", func(t *testing.T, p prfP) int64 {
			old := e.mustUpload(t, p, prfPNG(10, 10)).ID
			e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": e.mustUpload(t, p, prfPNG(11, 11)).ID}})
			return old
		}},
		{"自分で delete した番号", func(t *testing.T, p prfP) int64 {
			up := e.mustUpload(t, p, prfPNG(10, 10))
			if rec := e.deleteUpload(t, p, up.ID); rec.Code != http.StatusNoContent {
				t.Fatalf("delete = %d", rec.Code)
			}
			return up.ID
		}},
		{"ready でない行（置き場に入れ終わっていない）", func(t *testing.T, p prfP) int64 {
			id, _ := e.insertUpload(t, p, false, "0 seconds")
			return id
		}},
	}
	for _, tt := range unavailable {
		t.Run("使えない："+tt.name, func(t *testing.T) {
			p := e.person(t)
			id := tt.setup(t, p)
			before := e.row(t, p.id)
			rec := e.save(t, p, map[string]any{"display_name": "同時に変えたい名前", "avatar": map[string]any{"upload_id": id}})
			prfWantErr(t, tt.name, rec, http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
			if after := e.row(t, p.id); after != before {
				t.Errorf("断ったのに users が変わった（ほかの欄も変えない）: %+v → %+v", before, after)
			}
		})
	}
}

func TestProfileAvatarDelete(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	t.Run("delete：204・行が消え・名前が file_deletions に入る・2 回目も 204", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfPNG(10, 10))
		key := e.upRow(t, p.id).Key
		if rec := e.deleteUpload(t, p, up.ID); rec.Code != http.StatusNoContent {
			t.Fatalf("1 回目 = %d（%s）", rec.Code, rec.Body.String())
		}
		if e.upRow(t, p.id).Found || !e.queued(t, key) {
			t.Errorf("行が消えていない、または待ち行列に入っていない")
		}
		if rec := e.deleteUpload(t, p, up.ID); rec.Code != http.StatusNoContent {
			t.Errorf("2 回目 = %d、204 のはず", rec.Code)
		}
	})
	t.Run("ほかの人のアップロードを delete：204 だが何もしない", func(t *testing.T) {
		a, b := e.person(t), e.person(t)
		up := e.mustUpload(t, a, prfPNG(10, 10))
		if rec := e.deleteUpload(t, b, up.ID); rec.Code != http.StatusNoContent {
			t.Fatalf("= %d", rec.Code)
		}
		if row := e.upRow(t, a.id); !row.Found || row.ID != up.ID || e.queued(t, row.Key) {
			t.Errorf("a のアップロードが消えた: %+v", row)
		}
	})
	t.Run("ない番号を delete：204", func(t *testing.T) {
		p := e.person(t)
		if rec := e.deleteUpload(t, p, 987654321); rec.Code != http.StatusNoContent {
			t.Errorf("= %d", rec.Code)
		}
	})
	t.Run("保存済みの番号を delete：204 だが今のアバターは残る", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfPNG(10, 10))
		e.mustSave(t, p, map[string]any{"avatar": map[string]any{"upload_id": up.ID}})
		key := e.row(t, p.id).Key
		if rec := e.deleteUpload(t, p, up.ID); rec.Code != http.StatusNoContent {
			t.Fatalf("= %d", rec.Code)
		}
		if e.row(t, p.id).Key != key || e.queued(t, key) {
			t.Errorf("今のアバターが消えた・待ち行列に入った")
		}
		if rec := e.avatar(t, p, p.id, ""); rec.Code != http.StatusOK {
			t.Errorf("アバター = %d", rec.Code)
		}
	})
}

// 見本の見られる人：本人だけ。ない・ほかの人・ready でない＝404。
func TestProfileAvatarPreviewAccess(t *testing.T) {
	e := newPrfEnv(t)
	a, b := e.person(t), e.person(t)
	up := e.mustUpload(t, a, prfPNG(10, 10))
	t.Run("本人は見られる", func(t *testing.T) {
		if rec := e.preview(t, a, up.ID, ""); rec.Code != http.StatusOK {
			t.Errorf("= %d", rec.Code)
		}
	})
	t.Run("ほかの人は 404 not_found（同じ作業場所でも）", func(t *testing.T) {
		wid, cid := e.workspace(t, a)
		e.join(t, wid, cid, b)
		prfWantErr(t, "他人", e.preview(t, b, up.ID, ""), http.StatusNotFound, "not_found", "")
	})
	t.Run("ない番号は 404", func(t *testing.T) {
		prfWantErr(t, "ない", e.preview(t, a, 987654321, ""), http.StatusNotFound, "not_found", "")
	})
	t.Run("ready でない行は 404", func(t *testing.T) {
		c := e.person(t)
		id, _ := e.insertUpload(t, c, false, "0 seconds")
		prfWantErr(t, "ready なし", e.preview(t, c, id, ""), http.StatusNotFound, "not_found", "")
	})
	t.Run("?user= が違う：409 user_changed", func(t *testing.T) {
		prfWantErr(t, "user 違い", e.preview(t, a, up.ID, "?user="+itoa(b.id)), http.StatusConflict, "user_changed", "")
	})
	t.Run("?user= が壊れている：400 bad_request", func(t *testing.T) {
		prfWantErr(t, "user 壊れ", e.preview(t, a, up.ID, "?user=abc"), http.StatusBadRequest, "bad_request", "")
	})
	t.Run("ログインしていない：401 unauthenticated", func(t *testing.T) {
		prfWantErr(t, "未ログイン", e.preview(t, prfP{}, up.ID, ""), http.StatusUnauthorized, "unauthenticated", "")
	})
}

// =====================================================================
// 場面の表 6：見られる人（Q-206）
// =====================================================================

func TestProfileVisibility(t *testing.T) {
	e := newPrfEnv(t)
	// ws1：A（オーナー）・B（active）・C（やめた）・D（キックされた）。
	// ws2：F（オーナー）・A（入って、やめた）。E は誰とも一緒になっていない。
	a, b, c, d, f, x := e.person(t), e.person(t), e.person(t), e.person(t), e.person(t), e.person(t)
	wid1, cid1 := e.workspace(t, a)
	e.join(t, wid1, cid1, b)
	e.join(t, wid1, cid1, c)
	e.join(t, wid1, cid1, d)
	e.leave(t, wid1, c)
	e.kick(t, wid1, a, d)
	wid2, cid2 := e.workspace(t, f)
	e.join(t, wid2, cid2, a)
	e.leave(t, wid2, a)
	people := map[string]prfP{"A": a, "B": b, "C": c, "D": d, "F": f, "E": x}
	for n, p := range people { // 全員にアバターと名前を付ける（見られるかを、アバターの 404 でも確かめる）
		up := e.mustUpload(t, p, prfPNG(10, 10))
		e.mustSave(t, p, map[string]any{"display_name": "名前" + n, "avatar": map[string]any{"upload_id": up.ID}})
	}
	cells := []struct {
		viewer, target string
		visible        bool
	}{
		{"A", "A", true},
		{"A", "B", true},
		{"A", "C", true}, // やめた人は見える
		{"A", "D", true}, // キックされた人は見える
		{"B", "A", true},
		{"B", "C", true},
		{"B", "D", true},
		{"A", "E", false}, // 一緒になったことがない
		{"E", "A", false},
		{"E", "E", true},
		{"C", "C", true},  // やめた本人は、自分は見える
		{"C", "A", false}, // 自分がやめたワークスペースだけで一緒だった人は見えない
		{"C", "B", false},
		{"C", "D", false},
		{"D", "A", false}, // キックされた人も同じ
		{"D", "B", false},
		{"D", "C", false},
		{"A", "F", false}, // A は ws2 をやめた：ws2 だけで一緒だった F は見えない
		{"F", "A", true},  // F は ws2 に active で、A は ws2 に入っていた
		{"B", "F", false},
		{"F", "B", false},
	}
	for _, tt := range cells {
		t.Run(tt.viewer+" が "+tt.target+" を見る", func(t *testing.T) {
			v, target := people[tt.viewer], people[tt.target]
			list := prfDecodeList(t, e.profiles(t, v, target.id))
			_, got := list[target.id]
			if got != tt.visible {
				t.Errorf("名簿に入っている = %v、ほしいのは %v", got, tt.visible)
			}
			if got && list[target.id].DisplayName != "名前"+tt.target {
				t.Errorf("名前 = %q", list[target.id].DisplayName)
			}
			img := e.avatar(t, v, target.id, "?user="+itoa(v.id))
			if tt.visible && img.Code != http.StatusOK {
				t.Errorf("アバター = %d（%s）", img.Code, img.Body.String())
			}
			if !tt.visible {
				prfWantErr(t, "アバター", img, http.StatusNotFound, "not_found", "")
			}
		})
	}
	t.Run("ない番号は、見られない人と同じ返し（名簿に入らない・アバターは 404）", func(t *testing.T) {
		list := prfDecodeList(t, e.profiles(t, a, 987654321, b.id))
		if _, ok := list[987654321]; ok || len(list) != 1 {
			t.Errorf("名簿 = %v", list)
		}
		prfWantErr(t, "ない人のアバター", e.avatar(t, a, 987654321, ""), http.StatusNotFound, "not_found", "")
	})
	t.Run("見られない人の返事の形が、ない番号と同じ", func(t *testing.T) {
		r1 := e.avatar(t, a, x.id, "")
		r2 := e.avatar(t, a, 987654321, "")
		if r1.Code != r2.Code || r1.Body.String() != r2.Body.String() {
			t.Errorf("見られない人 %d %s、ない番号 %d %s（ある・ないを分けない）", r1.Code, r1.Body.String(), r2.Code, r2.Body.String())
		}
	})
	t.Run("アバターのない人は、見られる人でも 404", func(t *testing.T) {
		n := e.person(t)
		wid, cid := e.workspace(t, a)
		e.join(t, wid, cid, n)
		prfWantErr(t, "なし", e.avatar(t, a, n.id, ""), http.StatusNotFound, "not_found", "")
	})
	t.Run("同じ番号の重なりは 1 つ", func(t *testing.T) {
		rec := e.profiles(t, a, b.id, b.id, b.id, a.id)
		var body struct {
			Profiles []prfProfile `json:"profiles"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != 200 {
			t.Fatalf("%d %s", rec.Code, rec.Body.String())
		}
		if len(body.Profiles) != 2 {
			t.Errorf("人数 = %d、2 のはず（B と A が 1 つずつ）", len(body.Profiles))
		}
	})
	t.Run("名簿の人は 1 人分ずつ全部の欄を持つ", func(t *testing.T) {
		list := prfDecodeList(t, e.profiles(t, a, b.id))
		p := list[b.id]
		if p.LoginID == "" || p.Version < 2 || p.AvatarURL == nil {
			t.Errorf("B = %+v", p)
		}
	})
}

func TestProfilesIDsValidation(t *testing.T) {
	e := newPrfEnv(t)
	p := e.person(t)
	many := func(n int) string {
		parts := make([]string, n)
		for i := range parts {
			parts[i] = strconv.Itoa(900000000 + i)
		}
		return strings.Join(parts, ",")
	}
	tests := []struct {
		name  string
		query string
		want  int
	}{
		{"ids がない", "", 400},
		{"0 個（空）", "?ids=", 400},
		{"101 個", "?ids=" + many(101), 400},
		{"100 個は通る", "?ids=" + many(100), 200},
		{"1 個は通る", "?ids=" + itoa(p.id), 200},
		{"数でない", "?ids=abc", 400},
		{"数と数でないものが混ざる", "?ids=" + itoa(p.id) + ",x", 400},
		// 機能定義書 F-03「名簿の読み直しの番号」（あとから設計書に足した決まり）。
		{"空の要素 1,,2", "?ids=" + itoa(p.id) + ",," + itoa(p.id+1), 400},
		{"0 の番号", "?ids=0", 400},
		{"負の番号", "?ids=-1", 400},
		{"重なりを 1 つにすると 100 個なら通る（101 個書いてある）", "?ids=" + many(100) + "," + strconv.Itoa(900000000), 200},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := call(t, e.h, http.MethodGet, "/api/users/profiles"+tt.query, nil, p.c, expectHeader(p.id))
			if rec.Code != tt.want {
				t.Fatalf("ステータス = %d、ほしいのは %d（%s）", rec.Code, tt.want, rec.Body.String())
			}
			if tt.want == 400 {
				prfWantErr(t, tt.name, rec, 400, "bad_request", "")
			}
		})
	}
}

// =====================================================================
// 場面の表 7：C-12・C-11・よそのサイト
// =====================================================================

func TestProfileUnauthenticatedAndUserChanged(t *testing.T) {
	e := newPrfEnv(t)
	a, b := e.person(t), e.person(t)
	up := e.mustUpload(t, a, prfPNG(10, 10))

	// ログインしていない＝401（画像もふくむ。POST は入力が壊れていても 401）。
	unauth := []struct {
		name, method, path string
		body               any
	}{
		{"GET me/profile", "GET", "/api/me/profile", nil},
		{"GET users/profiles", "GET", "/api/users/profiles?ids=1", nil},
		{"POST me/profile", "POST", "/api/me/profile", map[string]any{"display_name": "x"}},
		{"POST me/profile（壊れた本体）", "POST", "/api/me/profile", "これは JSON ではない"},
		{"POST me/profile/settle", "POST", "/api/me/profile/settle", map[string]any{"base_version": 1, "display_name": "x"}},
		{"POST avatar-uploads", "POST", "/api/me/avatar-uploads", nil},
		{"GET avatar-uploads/{id}", "GET", "/api/me/avatar-uploads/" + itoa(up.ID), nil},
		{"POST avatar-uploads/{id}/delete", "POST", "/api/me/avatar-uploads/" + itoa(up.ID) + "/delete", nil},
		{"GET users/{id}/avatar", "GET", "/api/users/" + itoa(a.id) + "/avatar?v=1", nil},
	}
	for _, tt := range unauth {
		t.Run("401："+tt.name, func(t *testing.T) {
			rec := call(t, e.h, tt.method, tt.path, tt.body, nil, nil)
			prfWantErr(t, tt.name, rec, http.StatusUnauthorized, "unauthenticated", "")
		})
	}
	if !e.upRow(t, a.id).Found {
		t.Errorf("401 の呼び出しで、アップロードが消えた")
	}

	// 人が変わっている＝409 user_changed。何も変えない。
	wrong := expectHeader(b.id) // 画面は b のつもり。ログインしているのは a。
	t.Run("409：保存は何も変えない", func(t *testing.T) {
		before := e.row(t, a.id)
		// 締めも、人がちがえば、版を進めない（進むと、本人の保存が断られる）。
		for _, path := range []string{"/api/me/profile", "/api/me/profile/settle"} {
			rec := call(t, e.h, http.MethodPost, path, map[string]any{"base_version": before.Version, "display_name": "前の人の入れた名前"}, a.c, wrong)
			prfWantErr(t, path, rec, http.StatusConflict, "user_changed", "")
		}
		if after := e.row(t, a.id); after != before {
			t.Errorf("DB が変わった")
		}
		if b2 := e.row(t, b.id); b2.Name == "前の人の入れた名前" {
			t.Errorf("b の名前が変わった")
		}
	})
	t.Run("409：アップロードは何も作らない", func(t *testing.T) {
		n := len(e.store.Keys())
		rec := e.rawReq(t, http.MethodPost, "/api/me/avatar-uploads", bytes.NewReader(prfPNG(10, 10)), a.c, wrong)
		prfWantErr(t, "アップロード", rec, http.StatusConflict, "user_changed", "")
		if len(e.store.Keys()) != n || e.upRow(t, a.id).ID != up.ID {
			t.Errorf("置き場・行が変わった")
		}
		if e.upRow(t, b.id).Found {
			t.Errorf("b の保存前のアバターができた")
		}
	})
	t.Run("409：delete は何も消さない", func(t *testing.T) {
		rec := call(t, e.h, http.MethodPost, "/api/me/avatar-uploads/"+itoa(up.ID)+"/delete", nil, a.c, wrong)
		prfWantErr(t, "delete", rec, http.StatusConflict, "user_changed", "")
		if !e.upRow(t, a.id).Found {
			t.Errorf("消えた")
		}
	})
	t.Run("409：GET me/profile・名簿", func(t *testing.T) {
		prfWantErr(t, "me", call(t, e.h, http.MethodGet, "/api/me/profile", nil, a.c, wrong), http.StatusConflict, "user_changed", "")
		prfWantErr(t, "名簿", call(t, e.h, http.MethodGet, "/api/users/profiles?ids="+itoa(a.id), nil, a.c, wrong), http.StatusConflict, "user_changed", "")
	})
	t.Run("409：画像の ?user= が違う", func(t *testing.T) {
		prfWantErr(t, "見本", e.preview(t, a, up.ID, "?user="+itoa(b.id)), http.StatusConflict, "user_changed", "")
		prfWantErr(t, "アバター", e.avatar(t, a, a.id, "?v=1&user="+itoa(b.id)), http.StatusConflict, "user_changed", "")
	})
	t.Run("番号の形が壊れている：400 bad_request", func(t *testing.T) {
		rec := call(t, e.h, http.MethodPost, "/api/me/profile", map[string]any{"base_version": 1, "display_name": "x"}, a.c, map[string]string{"X-RaiseChat-User": "abc"})
		prfWantErr(t, "壊れた番号", rec, http.StatusBadRequest, "bad_request", "")
	})
	t.Run("番号がない呼び出しは比べずに通る", func(t *testing.T) {
		if rec := call(t, e.h, http.MethodGet, "/api/me/profile", nil, a.c, nil); rec.Code != http.StatusOK {
			t.Errorf("= %d", rec.Code)
		}
		if rec := e.avatar(t, a, a.id, ""); rec.Code != http.StatusNotFound { // a にはまだアバターがない
			t.Errorf("アバター（番号なし）= %d", rec.Code)
		}
	})
	t.Run("よそのサイトからの POST は 403 cross_origin で、何も変えない", func(t *testing.T) {
		before := e.row(t, a.id)
		for _, path := range []string{"/api/me/profile", "/api/me/profile/settle", "/api/me/avatar-uploads/" + itoa(up.ID) + "/delete"} {
			rec := call(t, e.h, http.MethodPost, path, map[string]any{"base_version": before.Version, "display_name": "悪い名前"}, a.c, map[string]string{"Sec-Fetch-Site": "cross-site"})
			prfWantErr(t, path, rec, http.StatusForbidden, "cross_origin", "")
		}
		rec := e.rawReq(t, http.MethodPost, "/api/me/avatar-uploads", bytes.NewReader(prfPNG(10, 10)), a.c, map[string]string{"Origin": "https://warui.example"})
		prfWantErr(t, "アップロード", rec, http.StatusForbidden, "cross_origin", "")
		if e.row(t, a.id) != before || e.upRow(t, a.id).ID != up.ID {
			t.Errorf("何かが変わった")
		}
	})
}

// =====================================================================
// 場面の表 8：すぐ届く知らせ profile（Q-199・2.1）
// =====================================================================

type prfEvent struct {
	Type           string `json:"type"`
	UserID         int64  `json:"user_id"`
	ConversationID int64  `json:"conversation_id"`
}

type prfListener struct {
	name string
	ch   chan prfEvent
	done chan struct{}
}

// listen は、その人の札で /ws につなぎ、hello が届くまで待つ。
func (e prfEnv) listen(t *testing.T, name string, p prfP) *prfListener {
	t.Helper()
	header := http.Header{}
	header.Set("Cookie", cookieHeader(p.c))
	dctx, dcancel := context.WithTimeout(context.Background(), testwait.GiveUp) // 見切り（合否ではない）
	defer dcancel()
	url := "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/ws?user=" + itoa(p.id)
	conn, _, err := websocket.Dial(dctx, url, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatalf("%s: つなげません: %v", name, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	l := &prfListener{name: name, ch: make(chan prfEvent, 256), done: make(chan struct{})}
	t.Cleanup(func() { cancel(); _ = conn.CloseNow() })
	go func() {
		defer close(l.done)
		for {
			_, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var ev prfEvent
			if json.Unmarshal(data, &ev) == nil {
				l.ch <- ev
			}
		}
	}()
	deadline := testwait.After() // 見切り（合否ではない）
	for {
		select {
		case ev := <-l.ch:
			if ev.Type == realtime.TypeHello {
				return l
			}
		case <-deadline:
			t.Fatalf("%s: hello が見切り（合否ではない）まで届きません", name)
		}
	}
}

// flush は、たまっている知らせを捨てる（ping の分もふくむ）。
func (l *prfListener) flush() {
	for {
		select {
		case <-l.ch:
		default:
			return
		}
	}
}

// wantProfile は、profile（user_id が uid）が届くまで待つ。ping 以外のほかの知らせ（resync など）が先に来たら失敗。
func (l *prfListener) wantProfile(t *testing.T, uid int64) {
	t.Helper()
	deadline := testwait.After() // 見切り（合否ではない）
	for {
		select {
		case ev := <-l.ch:
			if ev.Type == realtime.TypePing {
				continue
			}
			if ev.Type != "profile" || ev.UserID != uid {
				t.Errorf("%s: profile(%d) のはずが %+v が届いた", l.name, uid, ev)
				return
			}
			return
		case <-l.done:
			t.Errorf("%s: 線が閉じられた", l.name)
			return
		case <-deadline:
			t.Errorf("%s: profile(%d) が見切り（合否ではない）まで届かない", l.name, uid)
			return
		}
	}
}

// prfMarker は、「目印」の知らせを全員に配り、その番号を返す（番号は呼ぶたびに違う負の数）。
// 知らせは線ごとに届いた順に並ぶので、目印より前に配られた知らせは、目印が届いた時点で全部届いている。
func (e prfEnv) prfMarker() int64 {
	return rtBroadcastMarker(e.hub)
}

// untilMarker は、目印 marker が届くまで読み、その前に来た ping・目印以外の知らせを返す。
// ほかの目印（前の場面で配って、この線では読まなかったもの）は、知らせとして数えずに読み飛ばす。
// 時間では決めない（Q-268）：目印が届けば「来なかった」と言える。見切りは、止まりつづけないためだけのもの。
func (l *prfListener) untilMarker(t *testing.T, marker int64) []prfEvent {
	t.Helper()
	var got []prfEvent
	giveUp := testwait.After() // 見切り（合否ではない）
	for {
		select {
		case ev := <-l.ch:
			if ev.Type == realtime.TypeChannels && ev.ConversationID == marker {
				return got
			}
			if ev.Type == realtime.TypeChannels && ev.ConversationID < 0 {
				continue // ほかの目印（本物の会話の番号は正の数）
			}
			if ev.Type != realtime.TypePing {
				got = append(got, ev)
			}
		case <-l.done:
			t.Errorf("%s: 目印を待っている間に線が閉じられた", l.name)
			return got
		case <-giveUp:
			t.Errorf("%s: 目印が見切り（合否ではない）まで届かない", l.name)
			return got
		}
	}
}

// wantNone は、目印 marker が届くまでに、ping 以外の知らせが届かないことを確かめる。
func (l *prfListener) wantNone(t *testing.T, marker int64) {
	t.Helper()
	for _, ev := range l.untilMarker(t, marker) {
		t.Errorf("%s: 届かないはずの知らせが届いた: %+v", l.name, ev)
	}
}

func TestProfileNotify(t *testing.T) {
	e := newPrfEnv(t)
	// 本人 S のいるワークスペース：
	//   ws1：S（オーナー）・B（active）・L（やめた）・K（キックされた）
	//   ws2：Z（オーナー）・S（入って、やめた）・Z2（active）・Z3（入って、やめた）
	//   ws3：O（よその人。S とは関係がない）
	s, b, l, k, z, z2, z3, o := e.person(t), e.person(t), e.person(t), e.person(t), e.person(t), e.person(t), e.person(t), e.person(t)
	wid1, cid1 := e.workspace(t, s)
	e.join(t, wid1, cid1, b)
	e.join(t, wid1, cid1, l)
	e.join(t, wid1, cid1, k)
	e.leave(t, wid1, l)
	e.kick(t, wid1, s, k)
	wid2, cid2 := e.workspace(t, z)
	e.join(t, wid2, cid2, s)
	e.join(t, wid2, cid2, z2)
	e.join(t, wid2, cid2, z3)
	e.leave(t, wid2, s)
	e.leave(t, wid2, z3)
	e.workspace(t, o)

	listeners := []*prfListener{
		e.listen(t, "本人のタブ 1", s),
		e.listen(t, "本人のタブ 2（ほかのタブ）", s),
		e.listen(t, "B（同じ ws1 の active）", b),
		e.listen(t, "Z2（S が入っていた ws2 の active）", z2),
		e.listen(t, "L（ws1 をやめた人）", l),
		e.listen(t, "K（ws1 でキックされた人）", k),
		e.listen(t, "Z3（ws2 をやめた人）", z3),
		e.listen(t, "O（よその人）", o),
		e.listen(t, "Z（ws2 のオーナー：S は ws2 をやめた）", z),
	}
	// Z は active のオーナーで、S は ws2 に入っていた人なので、受け取る側。
	// （listeners[:4] に append すると、元の並びの 4 番目を上書きして、やめた人 L の線が見られなくなる。別の並びに写してから足す）
	receivers := append(append([]*prfListener{}, listeners[:4]...), listeners[8])
	nots := listeners[4:8]

	type action struct {
		name   string
		run    func(t *testing.T)
		notify bool
	}
	var uploadID int64
	actions := []action{
		{"表示名を変えた保存", func(t *testing.T) { e.mustSave(t, s, map[string]any{"display_name": "新しい名前"}) }, true},
		{"ステータスを変えた保存", func(t *testing.T) {
			e.mustSave(t, s, map[string]any{"status_emoji": "🍜", "status_text": "昼ごはん"})
		}, true},
		{"何も変わらなかった保存（同じ値）", func(t *testing.T) { e.mustSave(t, s, map[string]any{"display_name": "新しい名前"}) }, false},
		{"断られた保存（入力の間違い）", func(t *testing.T) { e.save(t, s, map[string]any{"display_name": ""}) }, false},
		{"アバターのアップロードだけ（まだ保存していない）", func(t *testing.T) { uploadID = e.mustUpload(t, s, prfPNG(10, 10)).ID }, false},
		{"アバターを保存", func(t *testing.T) { e.mustSave(t, s, map[string]any{"avatar": map[string]any{"upload_id": uploadID}}) }, true},
		{"同じアップロードの 2 回目の保存（何も変わらない）", func(t *testing.T) { e.mustSave(t, s, map[string]any{"avatar": map[string]any{"upload_id": uploadID}}) }, false},
		{"アバターを外す", func(t *testing.T) { e.mustSave(t, s, map[string]any{"avatar": map[string]any{"remove": true}}) }, true},
		{"締めて、版が進んだだけ（値は変わらない）", func(t *testing.T) {
			if rec := e.settle(t, s, e.row(t, s.id).Version, map[string]any{"display_name": "入らない名前"}); rec.Code != http.StatusOK {
				t.Fatal(rec.Code, rec.Body.String())
			}
		}, false},
		{"版が古くて断られた保存", func(t *testing.T) {
			if rec := e.saveAt(t, s, 1, map[string]any{"display_name": "入らない名前"}); rec.Code != http.StatusConflict {
				t.Fatal(rec.Code, rec.Body.String())
			}
		}, false},
	}
	for _, a := range actions {
		t.Run(a.name, func(t *testing.T) {
			for _, li := range listeners {
				li.flush()
			}
			a.run(t)
			if a.notify {
				for _, li := range receivers {
					li.wantProfile(t, s.id)
				}
				// 届いたときには、DB に確定している（知らせを受けて読み直すと、新しい版が読める）。
				want := e.row(t, s.id).Version
				list := prfDecodeList(t, e.profiles(t, b, s.id))
				if list[s.id].Version != want {
					t.Errorf("知らせのあとに読んだ版 = %d、DB は %d", list[s.id].Version, want)
				}
			}
			// 待たずに、目印を配って、全員の線に目印が届くまでを見る（目印より前に来なかったら、来なかったと言える）。
			marker := e.prfMarker()
			for _, li := range receivers {
				if a.notify {
					li.untilMarker(t, marker) // 届く側：目印まで読み進めるだけ（次の場面に目印を持ち越さない）
				} else {
					li.wantNone(t, marker)
				}
			}
			for _, li := range nots {
				li.wantNone(t, marker)
			}
		})
	}
}

// =====================================================================
// 場面の表 9：同時（C-08・db-design「5. 同時に起きたときの決まり」）
// =====================================================================

func TestProfileRaceTwoSaves(t *testing.T) {
	e := newPrfEnv(t)
	for round := 0; round < 8; round++ {
		p := e.person(t)
		start := e.row(t, p.id)
		n1, n2 := "甲"+strconv.Itoa(round), "乙"+strconv.Itoa(round)
		res := memRace(t, "保存 2 つ",
			func() *httptest.ResponseRecorder {
				return e.save(t, p, map[string]any{"display_name": n1, "status_emoji": "🍜"})
			},
			func() *httptest.ResponseRecorder {
				return e.save(t, p, map[string]any{"display_name": n2, "status_text": "文" + strconv.Itoa(round)})
			},
		)
		var got [2]prfProfile
		for i, rec := range res {
			got[i] = prfDecode(t, rec)
		}
		after := e.row(t, p.id)
		if after.Version != start.Version+2 {
			t.Errorf("round %d: version = %d、ほしいのは %d（2 つとも変えたので 2 進む）", round, after.Version, start.Version+2)
		}
		// 送った欄ごとに後勝ち：送らなかった欄は、相手の分が残る（混ざらない）。
		if after.Emoji != "🍜" || after.Text != "文"+strconv.Itoa(round) {
			t.Errorf("round %d: 絵文字・文 = %q・%q（それぞれ送った 1 つだけのはず）", round, after.Emoji, after.Text)
		}
		// 名前は後に確定した方（version の大きい返事）の名前。
		last := got[0]
		if got[1].Version > last.Version {
			last = got[1]
		}
		if after.Name != last.DisplayName || (after.Name != n1 && after.Name != n2) {
			t.Errorf("round %d: 名前 = %q、後の返事は %q", round, after.Name, last.DisplayName)
		}
		if got[0].Version == got[1].Version {
			t.Errorf("round %d: 2 つの返事の version が同じ %d", round, got[0].Version)
		}
	}
}

func TestProfileRaceUploads(t *testing.T) {
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	// Q-908：どちらも使える。どちらの順で終わっても、消えない。
	t.Run("同じ人のアップロード 2 つが同時：2 つとも 201 で、2 つとも残る", func(t *testing.T) {
		p := e.person(t)
		res := memRace(t, "アップロード 2 つ",
			func() *httptest.ResponseRecorder { return e.upload(t, p, prfPNG(20, 20)) },
			func() *httptest.ResponseRecorder { return e.upload(t, p, prfJPEG(20, 20)) },
		)
		for i, r := range res {
			if r.Code != http.StatusCreated {
				t.Errorf("%d 番目 = %d（%s）", i, r.Code, r.Body.String())
			}
		}
		if rows := e.upRows(t, p.id); len(rows) != 2 || !rows[0].Ready || !rows[1].Ready {
			t.Errorf("行 = %+v、ほしいのは、使える行が 2 つ", rows)
		}
		e.wantNoOrphans(t, "アップロード 2 つ")
	})
	// 版を入れ替えている間だけ起きる：古いサーバーが、置き場に入れている途中の A の行を消し（前の決まり Q-230）、
	// 片づけがその名前を（まだファイルがないので何も消さずに）外したあとで A が入れ終わる。A は 409 で終わり、
	// 入れたファイルは、行にも待ち行列にもない「誰も持っていないファイル」になってはいけない。
	t.Run("入れている間に行が消えたら 409 で、入れ終えたファイルは置き場に残り続けない", func(t *testing.T) {
		p := e.person(t)
		var mu sync.Mutex
		var firstKey string
		entered := make(chan struct{})
		release := make(chan struct{})
		e.store.BeforePut = func(key string) {
			mu.Lock()
			first := firstKey == ""
			if first {
				firstKey = key
			}
			mu.Unlock()
			if first {
				close(entered)
				<-release
			}
		}
		t.Cleanup(func() { e.store.BeforePut = nil })
		resA := make(chan *httptest.ResponseRecorder, 1)
		go func() { resA <- e.upload(t, p, prfPNG(20, 20)) }()
		// A が置き場の手前で止まるのを待つ。手前で返事をしたら（DB につなげないなど）「着いた」は来ないので、
		// 待ち続けずに理由を出して落とす（PC が重いときに、何も言わずに 10 分止まっていた）。
		select {
		case <-entered:
		case ra := <-resA:
			t.Fatalf("A が置き場の手前で止まる前に返事をしました: %d（%s）", ra.Code, ra.Body.String())
		case <-testwait.After():
			// 落とす前に、A を放して返事を待つ（テストが終わったあとに、裏の流れが t を使わないように）。
			close(release)
			select {
			case <-resA:
			case <-testwait.After():
			}
			t.Fatal("A が見切り（合否ではない）まで置き場の手前に着きません")
		}
		b := e.mustUpload(t, p, prfJPEG(20, 20))
		// 古いサーバーが A の行を消し、片づけが A の名前を処理した（ファイルはまだないので、消すものがないまま外した）のと同じにする。
		e.exec(t, `DELETE FROM avatar_uploads WHERE object_key = $1`, firstKey)
		e.exec(t, `DELETE FROM file_deletions WHERE object_key = $1`, firstKey)
		close(release)
		ra := <-resA
		prfWantErr(t, "行が消えたアップロード", ra, http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
		row := e.upRow(t, p.id)
		if !row.Found || !row.Ready || row.ID != b.ID {
			t.Errorf("残った行 = %+v、ほしいのは ready の %d", row, b.ID)
		}
		e.wantNoOrphans(t, "行が消えたアップロード")
	})
	t.Run("置き場に入れている人が何人いても、次の人を断らない（受け付ける数は絞らない。Q-233 の「4 つまで」をやめた）", func(t *testing.T) {
		const n = 6
		people := make([]prfP, n)
		for i := range people {
			people[i] = e.person(t)
		}
		entered := make(chan struct{}, n)
		release := make(chan struct{})
		e.store.BeforePut = func(string) {
			entered <- struct{}{}
			<-release
		}
		t.Cleanup(func() { e.store.BeforePut = nil })
		// 6 人のアップロードを、置き場に入れる手前で止める。
		results := make(chan *httptest.ResponseRecorder, n)
		for i := 0; i < n; i++ {
			go func(p prfP) { results <- e.upload(t, p, prfPNG(20, 20)) }(people[i])
		}
		// 6 つとも置き場の手前で止まるのを待つ。1 つでも手前で返事をしたら（DB につなげないなど）、
		// 最後の「着いた」は来ないので、待ち続けずに理由を出して落とす（PC が重いときに、何も言わずに 10 分止まっていた）。
		// 落とす前に、止めている残りを放して返事を待つ（テストが終わったあとに、裏の流れが t を使わないように）。
		var releaseOnce sync.Once
		free := func() { releaseOnce.Do(func() { close(release) }) }
		received := 0
		fail := func(format string, args ...any) {
			t.Helper()
			free()
			for received < n {
				select {
				case <-results:
					received++
				case <-testwait.After():
					received = n
				}
			}
			t.Fatalf(format, args...)
		}
		for got := 0; got < n; {
			select {
			case <-entered:
				got++
			case r := <-results:
				received++
				fail("%d 人目が置き場の手前で止まる前に返事をしました: %d（%s）", got+1, r.Code, r.Body.String())
			case <-testwait.After():
				fail("見切り（合否ではない）まで待っても、置き場の手前に着いたのが %d 人です（%d 人のはず）", got, n)
			}
		}
		free()
		for i := 0; i < n; i++ {
			if r := <-results; r.Code != http.StatusCreated {
				t.Errorf("止めていたアップロード = %d（%s）", r.Code, r.Body.String())
			}
		}
		e.wantNoOrphans(t, "同時に 6 人")
	})
	t.Run("次のアップロードが置き場で失敗しても、前の保存前のアバターは残り、保存できる", func(t *testing.T) {
		p := e.person(t)
		first := e.mustUpload(t, p, prfPNG(20, 20))
		e.store.FailPut = true
		rec := e.upload(t, p, prfJPEG(20, 20))
		e.store.FailPut = false
		if rec.Code < 500 {
			t.Fatalf("置き場が止まっているのに %d（%s）", rec.Code, rec.Body.String())
		}
		row := e.upRow(t, p.id)
		if !row.Found || !row.Ready || row.ID != first.ID {
			t.Fatalf("残った行 = %+v、ほしいのは前の %d", row, first.ID)
		}
		if r := e.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": first.ID}}); r.Code != http.StatusOK {
			t.Fatalf("前のアップロードで保存 = %d（%s）", r.Code, r.Body.String())
		}
		e.wantNoOrphans(t, "次が失敗")
	})
	t.Run("保存とアップロードが同時：止まらず、保存は通り、新しい画像も残る", func(t *testing.T) {
		for round := 0; round < 6; round++ {
			p := e.person(t)
			first := e.mustUpload(t, p, prfPNG(20, 20))
			res := memRace(t, "保存とアップロード",
				func() *httptest.ResponseRecorder {
					return e.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": first.ID}})
				},
				func() *httptest.ResponseRecorder { return e.upload(t, p, prfJPEG(20, 20)) },
			)
			if res[1].Code != http.StatusCreated {
				t.Errorf("round %d: アップロード = %d（%s）", round, res[1].Code, res[1].Body.String())
			}
			// アップロードは前の画像に触らないので、保存はいつも通る。新しい画像も残る。
			if row := e.row(t, p.id); res[0].Code != http.StatusOK || row.UploadID != first.ID || row.Key == "" {
				t.Errorf("round %d: 保存 = %d（%s）・users = %+v", round, res[0].Code, res[0].Body.String(), row)
			}
			if rows := e.upRows(t, p.id); len(rows) != 1 || !rows[0].Ready || rows[0].ID == first.ID {
				t.Errorf("round %d: 行 = %+v、ほしいのは、新しい画像の 1 つ", round, rows)
			}
			e.wantNoOrphans(t, "保存とアップロード")
		}
	})
	t.Run("保存と「画像を外す」の delete が同時：止まらない", func(t *testing.T) {
		p := e.person(t)
		up := e.mustUpload(t, p, prfPNG(20, 20))
		res := memRace(t, "保存と delete",
			func() *httptest.ResponseRecorder {
				return e.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": up.ID}})
			},
			func() *httptest.ResponseRecorder { return e.deleteUpload(t, p, up.ID) },
		)
		if res[1].Code != http.StatusNoContent {
			t.Errorf("delete = %d", res[1].Code)
		}
		if res[0].Code != http.StatusOK && res[0].Code != http.StatusConflict {
			t.Errorf("保存 = %d", res[0].Code)
		}
		if row := e.row(t, p.id); (res[0].Code == http.StatusOK) != (row.Key != "") {
			t.Errorf("保存 %d なのに users = %+v", res[0].Code, row)
		}
		e.wantNoOrphans(t, "保存と delete")
	})
}

// =====================================================================
// 場面の表 10：24 時間の片づけ（db-design「avatar_uploads」・F-03「同時」）
// =====================================================================

// prfCleanup は、24 時間たった avatar_uploads を消して file_deletions に入れる片づけを、消すものがなくなるまで動かす。
// 片づけは、添付と同じ 1 時間ごとの片づけの中の message.Service.CleanupAvatarUploads（24 時間＝UnsentLifetime）。
// 1 回では古い順に 500 個までしか消さないので、前の回のテストの残りがたまっていると、自分の行まで届かない。
// 本番の片づけ（runUnsentCleanup）と同じく、続けて動かす。
var prfCleanup = func(ctx context.Context, e prfEnv) error {
	svc := message.NewService(e.pool)
	for range 10000 {
		n, err := svc.CleanupAvatarUploads(ctx, message.UnsentLifetime)
		if err != nil || n == 0 {
			return err
		}
	}
	return errors.New("保存しなかったアバターの片づけが、10000 回続けても終わりません")
}

func prfRequireCleanup(t *testing.T) {
	t.Helper()
	if prfCleanup == nil {
		t.Skip("TODO: 24 時間の片づけの関数の名前が設計書にない。作る側が決まったら prfCleanup に入れる")
	}
}

func TestProfileCleanup24h(t *testing.T) {
	prfRequireCleanup(t)
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	old, fresh := e.person(t), e.person(t)
	oldID, oldKey := e.insertUpload(t, old, true, "25 hours")
	freshID, freshKey := e.insertUpload(t, fresh, true, "23 hours")
	// 入れかけの行（置き場に入れたあと、サーバーが落ちた）も、24 時間で消える。
	half := e.person(t)
	_, halfKey := e.insertUpload(t, half, false, "25 hours")
	if err := e.store.Put(context.Background(), halfKey, strings.NewReader("x"), 1, "image/jpeg"); err != nil {
		t.Fatal(err)
	}
	if err := prfCleanup(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	if e.upRow(t, old.id).Found || !e.queued(t, oldKey) {
		t.Errorf("24 時間たったものが消えていない・待ち行列に入っていない")
	}
	if e.upRow(t, half.id).Found || !e.queued(t, halfKey) {
		t.Errorf("入れかけの行が消えていない・ファイルの名前が待ち行列に入っていない")
	}
	if row := e.upRow(t, fresh.id); !row.Found || row.ID != freshID || e.queued(t, freshKey) {
		t.Errorf("まだ新しいものが消えた")
	}
	prfWantErr(t, "片づけられた番号で保存", e.save(t, old, map[string]any{"avatar": map[string]any{"upload_id": oldID}}),
		http.StatusConflict, "avatar_upload_unavailable", prfMsgUnavailable)
}

// 保存と片づけが同時：片づけが先なら「使えなくなった」で断る。保存が先なら片づけは消さない。
func TestProfileRaceSaveAndCleanup(t *testing.T) {
	prfRequireCleanup(t)
	e := newPrfEnv(t)
	lockDeletionQueue(t, e.pool) // 待ち行列を確かめるので、片づけのテストと 1 つずつにする
	for round := 0; round < 6; round++ {
		p := e.person(t)
		id, key := e.insertUpload(t, p, true, "25 hours")
		res := memRace(t, "保存と片づけ",
			func() *httptest.ResponseRecorder {
				return e.save(t, p, map[string]any{"avatar": map[string]any{"upload_id": id}})
			},
			func() *httptest.ResponseRecorder {
				if err := prfCleanup(context.Background(), e); err != nil {
					t.Error(err)
				}
				return httptest.NewRecorder()
			},
		)
		row := e.row(t, p.id)
		switch res[0].Code {
		case http.StatusOK:
			if row.Key != key || e.queued(t, key) {
				t.Errorf("round %d: 保存が先のはずが users = %+v・待ち行列 %v", round, row, e.queued(t, key))
			}
		case http.StatusConflict:
			if row.Key != "" || !e.queued(t, key) {
				t.Errorf("round %d: 片づけが先のはずが users = %+v・待ち行列 %v", round, row, e.queued(t, key))
			}
		default:
			t.Errorf("round %d: 保存 = %d", round, res[0].Code)
		}
	}
}

// アバターの画像も、範囲が 2 つ以上なら、全部を返す（L-176・Q-782）。
func TestProfileAvatarRanges(t *testing.T) {
	e := newPrfEnv(t)
	p := e.person(t)
	up := e.mustUpload(t, p, prfPNG(40, 40))
	path := "/api/me/avatar-uploads/" + itoa(up.ID) + "?user=" + itoa(p.id)
	whole := e.rawReq(t, http.MethodGet, path, nil, p.c, nil)
	if whole.Code != http.StatusOK || whole.Body.Len() < 20 {
		t.Fatalf("全部：%d・%d バイト", whole.Code, whole.Body.Len())
	}
	if rec := e.rawReq(t, http.MethodGet, path, nil, p.c, map[string]string{"Range": "bytes=2-4"}); rec.Code != http.StatusPartialContent || rec.Body.Len() != 3 {
		t.Errorf("範囲 1 つ：%d・%d バイト", rec.Code, rec.Body.Len())
	}
	if rec := e.rawReq(t, http.MethodGet, path, nil, p.c, map[string]string{"Range": "bytes=0-1,5-9"}); rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), whole.Body.Bytes()) {
		t.Errorf("範囲 2 つ：%d・%d バイト", rec.Code, rec.Body.Len())
	}
}
