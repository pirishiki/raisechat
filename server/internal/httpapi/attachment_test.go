package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// かたまり 14（画像・動画の添付）の受け口のテスト。根拠は設計書だけ：
//   機能定義書 F-16・F-13・F-33・F-32、DB 設計書の attachments・file_deletions と「5. 同時に起きたときの決まり」、
//   要件定義書 Q-178〜Q-190、依頼書の「呼び出しの形（HTTP）」。
// 作った側のプログラム（httpapi/attachment.go・message.go）は読まずに書いている。作りに合わせて直さないこと。
// 場面の番号（ア 2・エ 22 など）は、テストの依頼で決めた番号。
//
// newFailureStore・newID・signup・call・wsKey・wsMustCreate・wsUserID・wsCount・itoa・msgPath・expectHeader は、
// 既存のテストのものをそのまま使う。このファイルで足す名前は、ほかと重ならないよう atx で始める。

// atxQueueKey は、message パッケージのテスト（atcQueueKey）と同じ値。file_deletions（消す待ち行列）は DB 全体で 1 つなので、
// それを数える・動かすテストどうしが、パッケージをまたいで食い合わないよう、DB の助言ロックで 1 つずつにする。
const atxQueueKey = 8800160001

// atxEnv は、置き場（メモリー）つきの受け口と、オーナー 1 人のワークスペース（general はパブリック）。
type atxEnv struct {
	h       http.Handler
	pool    *pgxpool.Pool
	store   *storage.Memory
	owner   *http.Cookie
	ownerID int64
	wid     int64
	cid     int64 // general（パブリック）
}

type atxPerson struct {
	c  *http.Cookie
	id int64
}

func newAtxEnv(t *testing.T) atxEnv {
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
	authSvc, err := auth.NewService(pool, newFailureStore(t), auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	store := storage.NewMemory()
	msg := message.NewService(pool)
	msg.SetStore(store)
	hub := realtime.NewHub()
	t.Cleanup(hub.Shutdown)
	h := NewHandler(pool, authSvc, workspace.NewService(pool), msg, invite.NewService(pool), channel.NewService(pool), hub, Options{})
	id := newID(t)
	c := signup(t, h, id)
	created := wsMustCreate(t, h, c, "添付のテスト")
	return atxEnv{h: h, pool: pool, store: store, owner: c, ownerID: wsUserID(t, pool, id), wid: created.Workspace.ID, cid: created.GeneralConversationID}
}

func (e atxEnv) lockQueue(t *testing.T) {
	t.Helper()
	lockDeletionQueue(t, e.pool)
}

// lockDeletionQueue は、消す待ち行列（file_deletions）と 24 時間の片づけを使うテストを、パッケージをまたいで 1 つずつにする
// （atxQueueKey）。待ち行列に入ったか・残っているかを確かめるテストも取る。取らないと、message のテストの片づけが、
// その間に名前を待ち行列から外してしまう（片づけは、ほかのテストの名前も古い順に取る）。テストが終わると外れる。
func lockDeletionQueue(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	conn, err := pool.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(context.Background(), `SELECT pg_advisory_lock($1)`, int64(atxQueueKey)); err != nil {
		conn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, int64(atxQueueKey))
		conn.Release()
	})
}

func (e atxEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func (e atxEnv) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	return wsCount(t, e.pool, sql, args...)
}

func (e atxEnv) base() string { return "/api/workspaces/" + itoa(e.wid) }

// member は、ワークスペースと general に入っている人（招待リンクの参加と同じ形）。
func (e atxEnv) member(t *testing.T) atxPerson {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	uid := wsUserID(t, e.pool, id)
	e.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, uid)
	e.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.cid, uid)
	return atxPerson{c, uid}
}

// outsider は、どのワークスペースにも入っていない人。
func (e atxEnv) outsider(t *testing.T) atxPerson {
	t.Helper()
	id := newID(t)
	c := signup(t, e.h, id)
	return atxPerson{c, wsUserID(t, e.pool, id)}
}

// channel は、チャンネルを SQL で作り、指定の人を入れる（オーナーも入れる）。
func (e atxEnv) channel(t *testing.T, private bool, members ...atxPerson) int64 {
	t.Helper()
	var id int64
	if err := e.pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, $3) RETURNING id`,
		e.wid, "c"+wsKey(t)[:10], private).Scan(&id); err != nil {
		t.Fatal(err)
	}
	e.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, id, e.ownerID)
	for _, m := range members {
		e.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, id, m.id)
	}
	return id
}

func (e atxEnv) kick(t *testing.T, p atxPerson) {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, e.base()+"/members/"+itoa(p.id)+"/kick", map[string]string{"client_key": wsKey(t)}, e.owner, expectHeader(e.ownerID))
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("キックのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

func (e atxEnv) leave(t *testing.T, p atxPerson) {
	t.Helper()
	rec := call(t, e.h, http.MethodPost, e.base()+"/leave", map[string]string{"client_key": wsKey(t)}, p.c, expectHeader(p.id))
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("やめるのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
}

// --- ファイルの作り方 ---

func atxPNG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x * 7), G: uint8(y * 11), B: 128, A: 255})
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func atxJPEGExif(w, h, orientation int, mark string) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, nil); err != nil {
		panic(err)
	}
	base := b.Bytes()
	var tiff []byte
	tiff = append(tiff, 'I', 'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00)
	tiff = binary.LittleEndian.AppendUint16(tiff, 2)
	tiff = binary.LittleEndian.AppendUint16(tiff, 0x010F)
	tiff = binary.LittleEndian.AppendUint16(tiff, 2)
	tiff = binary.LittleEndian.AppendUint32(tiff, uint32(len(mark)+1))
	tiff = binary.LittleEndian.AppendUint32(tiff, 38)
	tiff = binary.LittleEndian.AppendUint16(tiff, 0x0112)
	tiff = binary.LittleEndian.AppendUint16(tiff, 3)
	tiff = binary.LittleEndian.AppendUint32(tiff, 1)
	tiff = binary.LittleEndian.AppendUint16(tiff, uint16(orientation))
	tiff = append(tiff, 0, 0)
	tiff = append(tiff, 0, 0, 0, 0)
	tiff = append(tiff, mark...)
	tiff = append(tiff, 0)
	payload := append([]byte("Exif\x00\x00"), tiff...)
	seg := []byte{0xFF, 0xE1}
	seg = binary.BigEndian.AppendUint16(seg, uint16(len(payload)+2))
	seg = append(seg, payload...)
	out := append([]byte{}, base[:2]...)
	out = append(out, seg...)
	return append(out, base[2:]...)
}

func atxPNGPadded(total int) []byte {
	base := atxPNG(8, 8)
	const ihdrEnd = 8 + 25
	pad := total - len(base) - 12
	chunk := make([]byte, 0, pad+12)
	chunk = binary.BigEndian.AppendUint32(chunk, uint32(pad))
	chunk = append(chunk, "prVt"...)
	chunk = append(chunk, make([]byte, pad)...)
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	out := append([]byte{}, base[:ihdrEnd]...)
	out = append(out, chunk...)
	return append(out, base[ihdrEnd:]...)
}

var (
	atxMP4Head  = []byte("\x00\x00\x00\x20ftypisom\x00\x00\x02\x00isomiso2avc1mp41")
	atxHEICHead = []byte("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic")
)

func atxMP4(extra int) []byte {
	out := append([]byte{}, atxMP4Head...)
	for i := 0; i < extra; i++ {
		out = append(out, byte(i%251))
	}
	return out
}

type atxZeros struct{ n int64 }

func (z *atxZeros) Read(p []byte) (int, error) {
	if z.n <= 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > z.n {
		p = p[:z.n]
	}
	for i := range p {
		p[i] = 0
	}
	z.n -= int64(len(p))
	return len(p), nil
}

// --- 呼び出し ---

type atxAtt struct {
	ID          int64  `json:"id"`
	Kind        string `json:"kind"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	FileName    string `json:"file_name"`
	Width       *int   `json:"width"`
	Height      *int   `json:"height"`
}

type atxMsg struct {
	ID          int64    `json:"id"`
	Seq         int64    `json:"seq"`
	Body        string   `json:"body"`
	ChangeSeq   int64    `json:"change_seq"`
	EditedAt    *string  `json:"edited_at"`
	Deleted     bool     `json:"deleted"`
	Attachments []atxAtt `json:"attachments"`
}

func (e atxEnv) uploadReq(t *testing.T, c *http.Cookie, conv int64, name string, body io.Reader, extra string) *httptest.ResponseRecorder {
	t.Helper()
	path := e.base() + "/conversations/" + itoa(conv) + "/attachments?name=" + url.QueryEscape(name) + extra
	req := httptest.NewRequest(http.MethodPost, path, body)
	req.Header.Set("Content-Type", "application/octet-stream")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e atxEnv) upload(t *testing.T, c *http.Cookie, conv int64, name string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	return e.uploadReq(t, c, conv, name, bytes.NewReader(data), "")
}

// mustUpload は、アップロードして（201）、返った添付を返す。
func (e atxEnv) mustUpload(t *testing.T, c *http.Cookie, conv int64, name string, data []byte) atxAtt {
	t.Helper()
	rec := e.upload(t, c, conv, name, data)
	if rec.Code != http.StatusCreated {
		t.Fatalf("アップロードのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	return atxDecodeAtt(t, rec)
}

func atxDecodeAtt(t *testing.T, rec *httptest.ResponseRecorder) atxAtt {
	t.Helper()
	var b struct {
		Attachment atxAtt `json:"attachment"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || b.Attachment.ID == 0 {
		t.Fatalf("アップロードの返事 = %s（%v）", rec.Body.String(), err)
	}
	return b.Attachment
}

func (e atxEnv) get(t *testing.T, c *http.Cookie, id int64, query string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	path := "/api/attachments/" + itoa(id)
	if query != "" {
		path += "?" + query
	}
	return call(t, e.h, http.MethodGet, path, nil, c, headers)
}

func (e atxEnv) send(t *testing.T, c *http.Cookie, conv int64, body string, ids []int64) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, ""),
		map[string]any{"body": body, "client_key": wsKey(t), "attachment_ids": ids}, c, nil)
}

func (e atxEnv) mustSend(t *testing.T, c *http.Cookie, conv int64, body string, ids ...int64) atxMsg {
	t.Helper()
	rec := e.send(t, c, conv, body, ids)
	if rec.Code != http.StatusCreated {
		t.Fatalf("送るのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Message atxMsg `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Message
}

func (e atxEnv) edit(t *testing.T, c *http.Cookie, conv, mid int64, body map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodPost, msgPath(e.wid, conv, "")+"/"+itoa(mid)+"/edit", body, c, nil)
}

func (e atxEnv) list(t *testing.T, c *http.Cookie, conv int64) []atxMsg {
	t.Helper()
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, conv, ""), nil, c, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("読むのステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var b struct {
		Messages []atxMsg `json:"messages"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatal(err)
	}
	return b.Messages
}

func atxWantCode(t *testing.T, label string, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Errorf("%s: ステータス = %d、ほしいのは %d（中身: %s）", label, rec.Code, status, rec.Body.String())
		return
	}
	if got := decodeError(t, rec).Code; got != code {
		t.Errorf("%s: code = %q、ほしいのは %q", label, got, code)
	}
}

func atxHasAtt(m atxMsg, ids ...int64) bool {
	if len(m.Attachments) != len(ids) {
		return false
	}
	want := map[int64]bool{}
	for _, id := range ids {
		want[id] = true
	}
	for _, a := range m.Attachments {
		if !want[a.ID] {
			return false
		}
	}
	return true
}

// =====================================================================
// ア アップロード
// =====================================================================

// ア 2・Q-178：アップロード → 201 と {"attachment":{…}}。中身は置き場に入る。
func TestAttachHTTPUploadBasic(t *testing.T) {
	e := newAtxEnv(t)
	data := atxPNG(12, 8)
	rec := e.upload(t, e.owner, e.cid, "my photo.png", data)
	if rec.Code != http.StatusCreated {
		t.Fatalf("ステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	a := atxDecodeAtt(t, rec)
	if a.Kind != "image" || a.ContentType != "image/png" || a.FileName != "my photo.png" || a.Width == nil || *a.Width != 12 || a.Height == nil || *a.Height != 8 {
		t.Errorf("返ってきた添付 = %+v", a)
	}
	var key string
	if err := e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, a.ID).Scan(&key); err != nil {
		t.Fatal(err)
	}
	stored, ok := e.store.Get(key)
	if !ok || int64(len(stored)) != a.SizeBytes {
		t.Errorf("置き場 = %v・大きさ %d、size_bytes = %d", ok, len(stored), a.SizeBytes)
	}
	// 動画：縦横を一緒に送る（Q-183）。
	rec = e.uploadReq(t, e.owner, e.cid, "v.mp4", bytes.NewReader(atxMP4(100)), "&width=1920&height=1080")
	if rec.Code != http.StatusCreated {
		t.Fatalf("動画のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	v := atxDecodeAtt(t, rec)
	if v.Kind != "video" || v.ContentType != "video/mp4" || v.Width == nil || *v.Width != 1920 || v.Height == nil || *v.Height != 1080 {
		t.Errorf("動画の返事 = %+v", v)
	}
	// 縦横なしの動画。
	v2 := e.mustUpload(t, e.owner, e.cid, "v.mp4", atxMP4(100))
	if v2.Width != nil || v2.Height != nil {
		t.Errorf("縦横なしの動画の返事 = %+v", v2)
	}
}

// ア 3・51・Q-190・4・Q-182・Q-183：断りの状態と code。
func TestAttachHTTPUploadRefusals(t *testing.T) {
	e := newAtxEnv(t)
	owner := e.owner
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`)

	// 422 attachment_unsupported
	for name, data := range map[string][]byte{
		"名前だけ .png の文字": []byte("これは画像ではありません"),
		"SVG":           svg,
		"HEIC":          atxHEICHead,
		"壊れた JPEG":      append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 'J', 'F', 'I', 'F', 0}, bytes.Repeat([]byte{0x13, 0x37}, 100)...),
	} {
		atxWantCode(t, name, e.upload(t, owner, e.cid, "a.png", data), http.StatusUnprocessableEntity, "attachment_unsupported")
	}
	// 422 attachment_too_many_pixels
	atxWantCode(t, "横 10,001", e.upload(t, owner, e.cid, "a.png", atxPNG(10001, 1)), http.StatusUnprocessableEntity, "attachment_too_many_pixels")
	atxWantCode(t, "縦 10,001", e.upload(t, owner, e.cid, "a.png", atxPNG(1, 10001)), http.StatusUnprocessableEntity, "attachment_too_many_pixels")
	if rec := e.upload(t, owner, e.cid, "a.png", atxPNG(10000, 1)); rec.Code != http.StatusCreated {
		t.Errorf("横 10,000 = %d（通るはず）", rec.Code)
	}
	// 413 attachment_too_large（画像 10MiB + 1・動画 100MiB + 1）
	atxWantCode(t, "画像 10MiB+1", e.upload(t, owner, e.cid, "big.png", atxPNGPadded(10*1024*1024+1)), http.StatusRequestEntityTooLarge, "attachment_too_large")
	vbody := io.MultiReader(bytes.NewReader(atxMP4Head), &atxZeros{n: 100*1024*1024 + 1 - int64(len(atxMP4Head))})
	atxWantCode(t, "動画 100MiB+1", e.uploadReq(t, owner, e.cid, "big.mp4", vbody, ""), http.StatusRequestEntityTooLarge, "attachment_too_large")
	// 400 bad_request：動画の縦横の形。
	for _, q := range []string{"&width=0&height=10", "&width=10&height=0", "&width=10001&height=10", "&width=10&height=10001", "&width=10", "&height=10", "&width=abc&height=10", "&width=-1&height=10"} {
		atxWantCode(t, "動画の縦横 "+q, e.uploadReq(t, owner, e.cid, "a.mp4", bytes.NewReader(atxMP4(30)), q), http.StatusBadRequest, "bad_request")
	}
	// 404：ない会話・ほかの会話番号・ほかのワークスペースの人。
	atxWantCode(t, "ない会話", e.upload(t, owner, 987654321, "a.png", atxPNG(3, 3)), http.StatusNotFound, "not_found")
	out := e.outsider(t)
	atxWantCode(t, "ワークスペースの外の人", e.upload(t, out.c, e.cid, "a.png", atxPNG(3, 3)), http.StatusNotFound, "not_found")
	m := e.member(t)
	priv := e.channel(t, true)
	atxWantCode(t, "入っていないプライベート", e.upload(t, m.c, priv, "a.png", atxPNG(3, 3)), http.StatusNotFound, "not_found")
	// 403 not_joined：入っていないパブリック。
	pub := e.channel(t, false)
	atxWantCode(t, "入っていないパブリック", e.upload(t, m.c, pub, "a.png", atxPNG(3, 3)), http.StatusForbidden, "not_joined")
	// 断った分は、行も置き場のファイルも増やさない（通した 1 つだけ）。
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE uploader_id IN ($1, $2)`, e.ownerID, m.id); n != 1 {
		t.Errorf("行 = %d 個（通した 1 つだけのはず）", n)
	}
	if n := len(e.store.Keys()); n != 1 {
		t.Errorf("置き場のファイル = %d 個（通した 1 つだけのはず）", n)
	}
	// 410 channel_deleted：削除されたチャンネル。
	delChan := e.channel(t, false, m)
	if rec := call(t, e.h, http.MethodPost, e.base()+"/conversations/"+itoa(delChan)+"/delete", nil, e.owner, nil); rec.Code >= 300 {
		t.Fatalf("チャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	atxWantCode(t, "削除されたチャンネル", e.upload(t, m.c, delChan, "a.png", atxPNG(3, 3)), http.StatusGone, "channel_deleted")
}

// ア Q-182：送っていない添付は 30 個まで → 409 too_many_unsent_attachments。外すとまた入る。
func TestAttachHTTPUnsentLimit(t *testing.T) {
	e := newAtxEnv(t)
	var first atxAtt
	for i := 0; i < 30; i++ {
		a := e.mustUpload(t, e.owner, e.cid, "p.png", atxPNG(3, 3))
		if i == 0 {
			first = a
		}
	}
	atxWantCode(t, "31 個目", e.upload(t, e.owner, e.cid, "p.png", atxPNG(3, 3)), http.StatusConflict, "too_many_unsent_attachments")
	if rec := call(t, e.h, http.MethodPost, "/api/attachments/"+itoa(first.ID)+"/delete", nil, e.owner, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("外す = %d", rec.Code)
	}
	if rec := e.upload(t, e.owner, e.cid, "p.png", atxPNG(3, 3)); rec.Code != http.StatusCreated {
		t.Errorf("1 つ外したあと = %d（%s）", rec.Code, rec.Body.String())
	}
}

// ア 44・45：EXIF の目印が置き場のファイルから消え、向き 6 で、返事の width・height が入れ替わる。
func TestAttachHTTPExif(t *testing.T) {
	e := newAtxEnv(t)
	const mark = "GPS-TEST-MARK"
	a := e.mustUpload(t, e.owner, e.cid, "photo.jpg", atxJPEGExif(40, 20, 6, mark))
	if a.Width == nil || a.Height == nil || *a.Width != 20 || *a.Height != 40 {
		t.Errorf("返事の縦横 = %v・%v、向き 6 なので 20・40 のはず", a.Width, a.Height)
	}
	var key string
	if err := e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, a.ID).Scan(&key); err != nil {
		t.Fatal(err)
	}
	stored, _ := e.store.Get(key)
	if bytes.Contains(stored, []byte(mark)) {
		t.Errorf("置き場のファイルに EXIF の目印が残っている")
	}
	// 見るときの中身にも、目印はない。
	rec := e.get(t, e.owner, a.ID, "", nil)
	if rec.Code != http.StatusOK || bytes.Contains(rec.Body.Bytes(), []byte(mark)) {
		t.Errorf("見たときの中身：ステータス %d・目印あり %v", rec.Code, bytes.Contains(rec.Body.Bytes(), []byte(mark)))
	}
}

// =====================================================================
// エ 見る
// =====================================================================

// エ 25：見るときのヘッダー（Content-Type・nosniff・private, no-cache・ETag・Content-Disposition に元の名前）。download=1 で attachment。
// 名前の最後（拡張子）が中身と合わないときは、中身に合わせる（Q-194）。
func TestAttachHTTPViewHeaders(t *testing.T) {
	e := newAtxEnv(t)
	for _, c := range []struct{ name, file, want string }{
		{"ふつう", "photo.png", "photo.png"},
		{"空白あり", "my photo.png", "my photo.png"},
		{"日本語", "写真 1.png", "写真 1.png"},
		{"拡張子が中身と違う", "photo.jpg", "photo.png"},
		{"拡張子がない", "photo", "photo.png"},
	} {
		t.Run(c.name, func(t *testing.T) {
			data := atxPNG(9, 5)
			a := e.mustUpload(t, e.owner, e.cid, c.file, data)
			rec := e.get(t, e.owner, a.ID, "", nil) // 送る前でも、本人は見られる
			if rec.Code != http.StatusOK {
				t.Fatalf("ステータス = %d（%s）", rec.Code, rec.Body.String())
			}
			var key string
			_ = e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, a.ID).Scan(&key)
			stored, _ := e.store.Get(key)
			if !bytes.Equal(rec.Body.Bytes(), stored) {
				t.Errorf("中身が置き場のものと違う")
			}
			h := rec.Header()
			if h.Get("Content-Type") != "image/png" {
				t.Errorf("Content-Type = %q", h.Get("Content-Type"))
			}
			if h.Get("X-Content-Type-Options") != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q", h.Get("X-Content-Type-Options"))
			}
			if h.Get("Cache-Control") != "private, no-cache" {
				t.Errorf("Cache-Control = %q、ほしいのは private, no-cache", h.Get("Cache-Control"))
			}
			if h.Get("ETag") == "" {
				t.Errorf("ETag がない")
			}
			cd, params, err := mime.ParseMediaType(h.Get("Content-Disposition"))
			if err != nil || params["filename"] != c.want {
				t.Errorf("Content-Disposition = %q（%v）、名前 %q が入るはず", h.Get("Content-Disposition"), err, c.want)
			}
			if cd == "attachment" {
				t.Errorf("download なしなのに attachment")
			}
			dl := e.get(t, e.owner, a.ID, "download=1", nil)
			if dl.Code != http.StatusOK {
				t.Fatalf("download=1 のステータス = %d", dl.Code)
			}
			cd2, params2, err := mime.ParseMediaType(dl.Header().Get("Content-Disposition"))
			if err != nil || cd2 != "attachment" || params2["filename"] != c.want {
				t.Errorf("download=1 の Content-Disposition = %q（%v）", dl.Header().Get("Content-Disposition"), err)
			}
			if dl.Header().Get("X-Content-Type-Options") != "nosniff" || dl.Header().Get("Cache-Control") != "private, no-cache" {
				t.Errorf("download=1 でもヘッダーは同じはず")
			}
		})
	}
}

// エ 21：Range で途中から読める（206・Content-Range）。
func TestAttachHTTPViewRange(t *testing.T) {
	e := newAtxEnv(t)
	data := atxMP4(3000)
	a := e.mustUpload(t, e.owner, e.cid, "v.mp4", data)
	e.mustSend(t, e.owner, e.cid, "動画", a.ID)
	total := len(data)

	rec := e.get(t, e.owner, a.ID, "", map[string]string{"Range": "bytes=10-19"})
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("ステータス = %d、ほしいのは 206", rec.Code)
	}
	if !bytes.Equal(rec.Body.Bytes(), data[10:20]) {
		t.Errorf("途中の中身が合わない")
	}
	if got := rec.Header().Get("Content-Range"); got != "bytes 10-19/"+strconv.Itoa(total) {
		t.Errorf("Content-Range = %q", got)
	}
	rec = e.get(t, e.owner, a.ID, "", map[string]string{"Range": "bytes=-8"})
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), data[total-8:]) {
		t.Errorf("末尾 8 バイト：%d・%d バイト", rec.Code, rec.Body.Len())
	}
	rec = e.get(t, e.owner, a.ID, "", map[string]string{"Range": "bytes=" + strconv.Itoa(total-5) + "-"})
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), data[total-5:]) {
		t.Errorf("途中から最後まで：%d・%d バイト", rec.Code, rec.Body.Len())
	}
	// Range なしは全部。
	rec = e.get(t, e.owner, a.ID, "", nil)
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), data) {
		t.Errorf("全部：%d・%d バイト", rec.Code, rec.Body.Len())
	}
	// 読めない人には、Range つきでも 404。
	out := e.outsider(t)
	if rec := e.get(t, out.c, a.ID, "", map[string]string{"Range": "bytes=0-9"}); rec.Code != http.StatusNotFound {
		t.Errorf("読めない人の Range = %d", rec.Code)
	}
}

// エ 22・23：見られる人・見られない人（404）。ログインしていない人も 404。送る前は本人だけ。消したメッセージの添付は 404。
func TestAttachHTTPViewPermissions(t *testing.T) {
	e := newAtxEnv(t)
	insider := e.member(t)
	nonJoined := e.member(t)
	kicked := e.member(t)
	left := e.member(t)
	outsider := e.outsider(t)
	priv := e.channel(t, true, insider, kicked, left)
	pub := e.channel(t, false, insider, kicked, left)

	privAtt := e.mustUpload(t, e.owner, priv, "p.png", atxPNG(4, 4))
	privMsg := e.mustSend(t, e.owner, priv, "プライベート", privAtt.ID)
	pubAtt := e.mustUpload(t, e.owner, pub, "q.png", atxPNG(4, 4))
	e.mustSend(t, e.owner, pub, "パブリック", pubAtt.ID)
	e.kick(t, kicked)
	e.leave(t, left)

	status := func(c *http.Cookie, id int64) int { return e.get(t, c, id, "", nil).Code }

	// 見られる人。
	for name, c := range map[string]*http.Cookie{"オーナー": e.owner, "会話に入っている人": insider.c} {
		if s := status(c, privAtt.ID); s != http.StatusOK {
			t.Errorf("プライベートの添付を %s が見る = %d", name, s)
		}
		if s := status(c, pubAtt.ID); s != http.StatusOK {
			t.Errorf("パブリックの添付を %s が見る = %d", name, s)
		}
	}
	// 23：入っていないパブリックは見られる。
	if s := status(nonJoined.c, pubAtt.ID); s != http.StatusOK {
		t.Errorf("入っていないパブリックの添付 = %d、見られるはず", s)
	}
	// 22：見られない人。
	for name, c := range map[string]*http.Cookie{
		"入っていないプライベート": nonJoined.c,
		"キックされた人":      kicked.c,
		"やめた人":         left.c,
		"ワークスペースの外の人":  outsider.c,
	} {
		if s := status(c, privAtt.ID); s != http.StatusNotFound {
			t.Errorf("プライベートの添付を %s が見る = %d、404 のはず", name, s)
		}
	}
	for name, c := range map[string]*http.Cookie{"キックされた人": kicked.c, "やめた人": left.c, "ワークスペースの外の人": outsider.c} {
		if s := status(c, pubAtt.ID); s != http.StatusNotFound {
			t.Errorf("パブリックの添付を %s が見る = %d、404 のはず", name, s)
		}
	}
	// ない番号。
	if s := status(e.owner, 987654321); s != http.StatusNotFound {
		t.Errorf("ない番号 = %d", s)
	}
	// 送る前の添付は、アップロードした本人だけ。
	unsent := e.mustUpload(t, insider.c, priv, "u.png", atxPNG(4, 4))
	if s := status(insider.c, unsent.ID); s != http.StatusOK {
		t.Errorf("送る前の添付を本人が見る = %d", s)
	}
	for name, c := range map[string]*http.Cookie{"オーナー": e.owner} {
		if s := status(c, unsent.ID); s != http.StatusNotFound {
			t.Errorf("送る前の添付を %s が見る = %d、404 のはず", name, s)
		}
	}
	// 消したメッセージの添付は、見られない。
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, priv, "")+"/"+itoa(privMsg.ID)+"/delete", nil, e.owner, nil)
	if rec.Code != http.StatusNoContent && rec.Code != http.StatusOK {
		t.Fatalf("削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	if s := status(e.owner, privAtt.ID); s != http.StatusNotFound {
		t.Errorf("消したメッセージの添付 = %d、404 のはず", s)
	}
}

// エ 22（ログインしていない人）：F-16「見られる人」・Q-191。ログインしていない人には、送った添付・送る前の添付・ない番号の
// どれでも、探す前に 401 を返す（ほかの呼び出しと同じ。番号によって答えが変わらないので、あることは分からない）。
func TestAttachHTTPViewNotLoggedIn(t *testing.T) {
	e := newAtxEnv(t)
	a := e.mustUpload(t, e.owner, e.cid, "p.png", atxPNG(4, 4))
	e.mustSend(t, e.owner, e.cid, "見る", a.ID)
	unsent := e.mustUpload(t, e.owner, e.cid, "u.png", atxPNG(4, 4))
	for name, id := range map[string]int64{"送った添付": a.ID, "送る前の添付": unsent.ID, "ない番号": 987654321} {
		if s := e.get(t, nil, id, "", nil).Code; s != http.StatusUnauthorized {
			t.Errorf("ログインしていない人が %s を見る = %d、401 のはず（設計書 F-16「見られる人」・Q-191。番号によって答えを変えない）", name, s)
		}
	}
}

// エ 39（キック・やめたあと）：その人が前に送った添付は、残った人が今までどおり見られる。
func TestAttachHTTPSentByLeftStillVisible(t *testing.T) {
	e := newAtxEnv(t)
	for _, state := range []string{"kicked", "left"} {
		x := e.member(t)
		stay := e.member(t)
		a := e.mustUpload(t, x.c, e.cid, "x.png", atxPNG(4, 4))
		unsent := e.mustUpload(t, x.c, e.cid, "y.png", atxPNG(4, 4))
		e.mustSend(t, x.c, e.cid, "出ていく前", a.ID)
		if state == "kicked" {
			e.kick(t, x)
		} else {
			e.leave(t, x)
		}
		if s := e.get(t, stay.c, a.ID, "", nil).Code; s != http.StatusOK {
			t.Errorf("%s：残った人が見る = %d", state, s)
		}
		if s := e.get(t, x.c, a.ID, "", nil).Code; s != http.StatusNotFound {
			t.Errorf("%s：出ていった人が見る = %d", state, s)
		}
		if s := e.get(t, x.c, unsent.ID, "", nil).Code; s != http.StatusNotFound {
			t.Errorf("%s：出ていった人が自分の送っていない添付を見る = %d", state, s)
		}
		atxWantCode(t, state+"：アップロード", e.upload(t, x.c, e.cid, "a.png", atxPNG(3, 3)), http.StatusNotFound, "not_found")
		if rec := e.send(t, x.c, e.cid, "送る", []int64{unsent.ID}); rec.Code != http.StatusNotFound {
			t.Errorf("%s：送信 = %d、404 のはず", state, rec.Code)
		}
	}
}

// エ 24：置き場が止まっていると、見るのが失敗する（5xx。404 ではない）。直れば見られる。
func TestAttachHTTPViewStoreDown(t *testing.T) {
	e := newAtxEnv(t)
	a := e.mustUpload(t, e.owner, e.cid, "p.png", atxPNG(4, 4))
	e.mustSend(t, e.owner, e.cid, "見る", a.ID)
	e.store.SetFail(false, true, false)
	rec := e.get(t, e.owner, a.ID, "", nil)
	if rec.Code < 500 {
		t.Errorf("置き場が止まっているときのステータス = %d、5xx のはず", rec.Code)
	}
	e.store.SetFail(false, false, false)
	if rec := e.get(t, e.owner, a.ID, "", nil); rec.Code != http.StatusOK {
		t.Errorf("直ったあと = %d", rec.Code)
	}
}

// =====================================================================
// イ・オ 送信と編集
// =====================================================================

// イ 9・10・11・14：送信の JSON。返事・読み込みに attachments。使えない添付は 409 attachment_unavailable、11 個は 422 too_many_attachments。
func TestAttachHTTPSend(t *testing.T) {
	e := newAtxEnv(t)
	other := e.member(t)
	a1 := e.mustUpload(t, e.owner, e.cid, "a.png", atxPNG(5, 4))
	a2 := e.mustUpload(t, e.owner, e.cid, "b.mp4", atxMP4(40))

	// 本文が空でも、添付だけで送れる。
	m := e.mustSend(t, e.owner, e.cid, "", a1.ID, a2.ID)
	if m.Body != "" || !atxHasAtt(m, a1.ID, a2.ID) {
		t.Errorf("送った返事 = %+v", m)
	}
	// 本文も添付もない → 422 validation。
	for _, ids := range [][]int64{nil, {}} {
		rec := e.send(t, e.owner, e.cid, "", ids)
		atxWantCode(t, "本文も添付もない", rec, http.StatusUnprocessableEntity, "validation")
	}
	// 添付のないメッセージの返事は、attachments が空の並び（null ではない）。
	plain := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]any{"body": "ふつう", "client_key": wsKey(t)}, e.owner, nil)
	if plain.Code != http.StatusCreated || !strings.Contains(plain.Body.String(), `"attachments":[]`) {
		t.Errorf("添付なしの送信の返事 = %d %s、\"attachments\":[] が入るはず", plain.Code, plain.Body.String())
	}
	// 読み込みに出る。
	msgs := e.list(t, other.c, e.cid)
	if len(msgs) != 2 || !atxHasAtt(msgs[0], a1.ID, a2.ID) || len(msgs[1].Attachments) != 0 {
		t.Errorf("読み込み = %+v", msgs)
	}
	if !strings.Contains(call(t, e.h, http.MethodGet, msgPath(e.wid, e.cid, ""), nil, other.c, nil).Body.String(), `"attachments":[]`) {
		t.Errorf("読み込みの、添付なしのメッセージに \"attachments\":[] がない")
	}
	// 409：使えない添付。
	good := e.mustUpload(t, e.owner, e.cid, "g.png", atxPNG(5, 4))
	theirs := e.mustUpload(t, other.c, e.cid, "t.png", atxPNG(5, 4))
	before := e.count(t, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.cid)
	rec := e.send(t, e.owner, e.cid, "使えない", []int64{good.ID, theirs.ID, a1.ID, 987654321})
	if rec.Code != http.StatusConflict {
		t.Fatalf("使えない添付のステータス = %d（%s）", rec.Code, rec.Body.String())
	}
	var body struct {
		Code          string  `json:"code"`
		AttachmentIDs []int64 `json:"attachment_ids"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	got := map[int64]bool{}
	for _, id := range body.AttachmentIDs {
		got[id] = true
	}
	if body.Code != "attachment_unavailable" || len(got) != 3 || !got[theirs.ID] || !got[a1.ID] || !got[987654321] || got[good.ID] {
		t.Errorf("409 の中身 = %s（使えない 3 つだけが入るはず）", rec.Body.String())
	}
	if e.count(t, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.cid) != before {
		t.Errorf("断ったのにメッセージが入った")
	}
	// 422：11 個。
	ids := make([]int64, 0, 11)
	for i := 0; i < 11; i++ {
		ids = append(ids, e.mustUpload(t, e.owner, e.cid, "m.png", atxPNG(3, 3)).ID)
	}
	atxWantCode(t, "11 個", e.send(t, e.owner, e.cid, "多い", ids), http.StatusUnprocessableEntity, "too_many_attachments")
	if m := e.mustSend(t, e.owner, e.cid, "10 個", ids[:10]...); len(m.Attachments) != 10 {
		t.Errorf("10 個の返事 = %d 個", len(m.Attachments))
	}
}

// イ 12・13：同じ合言葉の 2 回目（同じ組）は同じメッセージが返り、組がちがうと断る（Q-188）。
func TestAttachHTTPSendReplay(t *testing.T) {
	e := newAtxEnv(t)
	a1 := e.mustUpload(t, e.owner, e.cid, "a.png", atxPNG(5, 4))
	a2 := e.mustUpload(t, e.owner, e.cid, "b.png", atxPNG(5, 4))
	key := wsKey(t)
	post := func(ids []int64) *httptest.ResponseRecorder {
		return call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]any{"body": "本文", "client_key": key, "attachment_ids": ids}, e.owner, nil)
	}
	first := post([]int64{a1.ID})
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目 = %d（%s）", first.Code, first.Body.String())
	}
	second := post([]int64{a1.ID})
	if second.Code != http.StatusOK && second.Code != http.StatusCreated {
		t.Fatalf("2 回目 = %d（%s）", second.Code, second.Body.String())
	}
	var m1, m2 struct {
		Message atxMsg `json:"message"`
	}
	_ = json.Unmarshal(first.Body.Bytes(), &m1)
	_ = json.Unmarshal(second.Body.Bytes(), &m2)
	if m1.Message.ID != m2.Message.ID || !atxHasAtt(m2.Message, a1.ID) {
		t.Errorf("2 回目 = %+v、前と同じメッセージ・同じ添付のはず", m2.Message)
	}
	if n := e.count(t, `SELECT count(*) FROM messages WHERE conversation_id = $1`, e.cid); n != 1 {
		t.Errorf("メッセージ = %d 個", n)
	}
	if rec := post([]int64{a1.ID, a2.ID}); rec.Code < 400 {
		t.Errorf("組がちがう 2 回目 = %d（%s）、断られるはず", rec.Code, rec.Body.String())
	}
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE id = $1 AND message_id IS NOT NULL`, a2.ID); n != 0 {
		t.Errorf("断られたのに a2 が付いた")
	}
}

// オ 26〜28・Q-99・30：編集の JSON。attachment_ids は「保存したあとの組」。付けなければ添付は変えない。
func TestAttachHTTPEdit(t *testing.T) {
	e := newAtxEnv(t)
	a1 := e.mustUpload(t, e.owner, e.cid, "a.png", atxPNG(5, 4))
	a2 := e.mustUpload(t, e.owner, e.cid, "b.png", atxPNG(5, 4))
	m := e.mustSend(t, e.owner, e.cid, "本文", a1.ID)

	decode := func(rec *httptest.ResponseRecorder) (atxMsg, bool) {
		t.Helper()
		if rec.Code != http.StatusOK {
			t.Fatalf("編集のステータス = %d（%s）", rec.Code, rec.Body.String())
		}
		var b struct {
			Message atxMsg `json:"message"`
			Changed bool   `json:"changed"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
			t.Fatal(err)
		}
		return b.Message, b.Changed
	}
	// 添付を足す（本文は同じ）。
	got, changed := decode(e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "本文", "base": m.ChangeSeq, "attachment_ids": []int64{a1.ID, a2.ID}}))
	if !changed || !atxHasAtt(got, a1.ID, a2.ID) || got.EditedAt == nil || got.ChangeSeq <= m.ChangeSeq {
		t.Errorf("足す: changed %v・%+v", changed, got)
	}
	// attachment_ids を付けない：本文だけ直す。添付は変わらない。
	got2, changed := decode(e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "直した", "base": got.ChangeSeq}))
	if !changed || got2.Body != "直した" || !atxHasAtt(got2, a1.ID, a2.ID) {
		t.Errorf("本文だけ: changed %v・%+v（添付は変わらないはず）", changed, got2)
	}
	// 同じ内容（Q-99）。
	got3, changed := decode(e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "直した", "base": got2.ChangeSeq, "attachment_ids": []int64{a2.ID, a1.ID}}))
	if changed || got3.ChangeSeq != got2.ChangeSeq {
		t.Errorf("同じ内容: changed %v・版 %d → %d", changed, got2.ChangeSeq, got3.ChangeSeq)
	}
	// 外す（a1 を外す）。
	got4, changed := decode(e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "直した", "base": got3.ChangeSeq, "attachment_ids": []int64{a2.ID}}))
	if !changed || !atxHasAtt(got4, a2.ID) {
		t.Errorf("外す: changed %v・%+v", changed, got4)
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, a1.ID) != 0 {
		t.Errorf("外した添付の行が残っている")
	}
	if s := e.get(t, e.owner, a1.ID, "", nil).Code; s != http.StatusNotFound {
		t.Errorf("外した添付を見る = %d、404 のはず", s)
	}
	// 本文を空にしても添付が残れば保存できる。本文も添付もないと 422。
	if g, _ := decode(e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "", "base": got4.ChangeSeq, "attachment_ids": []int64{a2.ID}})); g.Body != "" || !atxHasAtt(g, a2.ID) {
		t.Errorf("本文を空にして添付を残す = %+v", g)
	}
	cur := e.list(t, e.owner, e.cid)[0]
	atxWantCode(t, "本文も添付もない", e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "", "base": cur.ChangeSeq, "attachment_ids": []int64{}}), http.StatusUnprocessableEntity, "validation")
	// 11 個（足したあとの合計）→ 422 too_many_attachments。
	var ids []int64
	for i := 0; i < 11; i++ {
		ids = append(ids, e.mustUpload(t, e.owner, e.cid, "m.png", atxPNG(3, 3)).ID)
	}
	atxWantCode(t, "11 個", e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "x", "base": cur.ChangeSeq, "attachment_ids": ids}), http.StatusUnprocessableEntity, "too_many_attachments")
	// 使えない添付 → 409 attachment_unavailable。
	rec := e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "x", "base": cur.ChangeSeq, "attachment_ids": []int64{a2.ID, 987654321}})
	atxWantCode(t, "使えない添付", rec, http.StatusConflict, "attachment_unavailable")
	// 古い版 → 409（添付が変わったあと、同じ本文でも）。
	stale := e.edit(t, e.owner, e.cid, m.ID, map[string]any{"body": "直した", "base": got2.ChangeSeq, "attachment_ids": []int64{a1.ID, a2.ID}})
	if stale.Code != http.StatusConflict {
		t.Errorf("古い版の保存 = %d（%s）、409 のはず", stale.Code, stale.Body.String())
	}
}

// カ（外す）：POST /api/attachments/{id}/delete は、いつも 204。自分の送っていない添付だけが消える。
func TestAttachHTTPRemove(t *testing.T) {
	e := newAtxEnv(t)
	e.lockQueue(t)
	other := e.member(t)
	mine := e.mustUpload(t, e.owner, e.cid, "a.png", atxPNG(4, 4))
	sent := e.mustUpload(t, e.owner, e.cid, "b.png", atxPNG(4, 4))
	e.mustSend(t, e.owner, e.cid, "送った", sent.ID)
	theirs := e.mustUpload(t, other.c, e.cid, "c.png", atxPNG(4, 4))
	del := func(c *http.Cookie, id int64) int {
		return call(t, e.h, http.MethodPost, "/api/attachments/"+itoa(id)+"/delete", nil, c, nil).Code
	}
	var key string
	_ = e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, mine.ID).Scan(&key)

	if s := del(e.owner, mine.ID); s != http.StatusNoContent {
		t.Fatalf("自分の送っていない添付を外す = %d", s)
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, mine.ID) != 0 {
		t.Errorf("行が残っている")
	}
	if e.count(t, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, key) != 1 {
		t.Errorf("ファイルの名前が消す待ち行列にない")
	}
	if s := e.get(t, e.owner, mine.ID, "", nil).Code; s != http.StatusNotFound {
		t.Errorf("外したあとに見る = %d", s)
	}
	for name, c := range map[string]struct {
		cookie *http.Cookie
		id     int64
	}{
		"2 回目":    {e.owner, mine.ID},
		"送った添付":   {e.owner, sent.ID},
		"ほかの人の添付": {e.owner, theirs.ID},
		"ない番号":    {e.owner, 987654321},
	} {
		if s := del(c.cookie, c.id); s != http.StatusNoContent {
			t.Errorf("%s = %d、いつも 204 のはず", name, s)
		}
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = ANY($1)`, []int64{sent.ID, theirs.ID}) != 2 {
		t.Errorf("送った添付・ほかの人の添付が消えた")
	}
	if e.count(t, `SELECT count(*) FROM attachments WHERE id = $1 AND message_id IS NOT NULL`, sent.ID) != 1 {
		t.Errorf("送った添付が外れた")
	}
}

// カ 32・33：メッセージを消す・チャンネルを消すと、添付は見られなくなり、ファイルの名前が待ち行列に入る（HTTP から）。
func TestAttachHTTPDeletes(t *testing.T) {
	e := newAtxEnv(t)
	e.lockQueue(t)
	m := e.member(t)
	conv := e.channel(t, false, m)
	sent := e.mustUpload(t, e.owner, conv, "a.png", atxPNG(4, 4))
	msg := e.mustSend(t, e.owner, conv, "消す", sent.ID)
	unsent := e.mustUpload(t, m.c, conv, "b.png", atxPNG(4, 4))
	keyOf := func(id int64) string {
		var k string
		if err := e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, id).Scan(&k); err != nil {
			t.Fatal(err)
		}
		return k
	}
	ks, ku := keyOf(sent.ID), keyOf(unsent.ID)
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, conv, "")+"/"+itoa(msg.ID)+"/delete", nil, e.owner, nil)
	if rec.Code >= 300 {
		t.Fatalf("メッセージの削除 = %d", rec.Code)
	}
	if e.count(t, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, ks) != 1 || e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, sent.ID) != 0 {
		t.Errorf("メッセージの削除：行・待ち行列")
	}
	if rec := call(t, e.h, http.MethodPost, e.base()+"/conversations/"+itoa(conv)+"/delete", nil, e.owner, nil); rec.Code >= 300 {
		t.Fatalf("チャンネルの削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	if e.count(t, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, ku) != 1 || e.count(t, `SELECT count(*) FROM attachments WHERE id = $1`, unsent.ID) != 0 {
		t.Errorf("チャンネルの削除（送っていない添付）：行・待ち行列")
	}
	if s := e.get(t, m.c, unsent.ID, "", nil).Code; s != http.StatusNotFound {
		t.Errorf("消したチャンネルの添付を見る = %d", s)
	}
}

// ア 6（まとめ）：base64 の WebP（最小）も、HTTP から通る。
func TestAttachHTTPWebP(t *testing.T) {
	e := newAtxEnv(t)
	data, err := base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
	if err != nil {
		t.Fatal(err)
	}
	a := e.mustUpload(t, e.owner, e.cid, "a.webp", data)
	if a.ContentType != "image/webp" || a.Kind != "image" {
		t.Errorf("WebP = %+v", a)
	}
	rec := e.get(t, e.owner, a.ID, "", nil)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/webp" {
		t.Errorf("WebP を見る = %d・%q", rec.Code, rec.Header().Get("Content-Type"))
	}
}

// ア 41（HTTP）：DM でもアップロードでき、相手がやめたあとは、アップロードが 409 dm_partner_gone。残った人は、過去の添付を見られる。
func TestAttachHTTPDM(t *testing.T) {
	e := newAtxEnv(t)
	a := e.member(t)
	b := e.member(t)
	rec := call(t, e.h, http.MethodPost, e.base()+"/dms", map[string]any{"user_id": b.id}, a.c, expectHeader(a.id))
	if rec.Code != http.StatusOK {
		t.Fatalf("DM を始める = %d（%s）", rec.Code, rec.Body.String())
	}
	var started struct {
		ConversationID int64 `json:"conversation_id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &started); err != nil || started.ConversationID == 0 {
		t.Fatalf("返事 = %s", rec.Body.String())
	}
	dm := started.ConversationID
	att := e.mustUpload(t, a.c, dm, "d.png", atxPNG(4, 4))
	e.mustSend(t, a.c, dm, "", att.ID)
	if s := e.get(t, b.c, att.ID, "", nil).Code; s != http.StatusOK {
		t.Errorf("DM の相手が見る = %d", s)
	}
	third := e.member(t)
	if s := e.get(t, third.c, att.ID, "", nil).Code; s != http.StatusNotFound {
		t.Errorf("DM の外の人が見る = %d、404 のはず", s)
	}
	e.leave(t, b)
	if s := e.get(t, a.c, att.ID, "", nil).Code; s != http.StatusOK {
		t.Errorf("相手がやめたあと、残った人が見る = %d", s)
	}
	atxWantCode(t, "相手がやめたあとのアップロード", e.upload(t, a.c, dm, "d.png", atxPNG(4, 4)), http.StatusConflict, "dm_partner_gone")
}

// Q-195：ログインしている人への断りは、送られた残りのファイルを読み捨ててから返す
// （読み切らずに返すと、サーバーがつなぎを切り、ブラウザが返事を読めず「通信の失敗」になる）。
// ログインしていない人の分は読み捨てない（誰でもサーバーに 100MB 読ませられるようにしない）。
func TestAttachHTTPUploadRefusalDrainsBody(t *testing.T) {
	e := newAtxEnv(t)
	m := e.member(t)
	pub := e.channel(t, false)
	priv := e.channel(t, true)
	const rest = 5 * 1024 * 1024
	cases := []struct {
		name   string
		c      *http.Cookie
		conv   int64
		head   []byte
		status int
		code   string
		drain  bool
	}{
		{"入っていないパブリック", m.c, pub, atxPNG(3, 3), http.StatusForbidden, "not_joined", true},
		{"入っていないプライベート", m.c, priv, atxPNG(3, 3), http.StatusNotFound, "not_found", true},
		{"中身が画像でも動画でもない", e.owner, e.cid, []byte("これは画像ではありません"), http.StatusUnprocessableEntity, "attachment_unsupported", true},
		{"ログインしていない", nil, e.cid, atxPNG(3, 3), http.StatusUnauthorized, "unauthenticated", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			z := &atxZeros{n: rest}
			rec := e.uploadReq(t, c.c, c.conv, "a.png", io.MultiReader(bytes.NewReader(c.head), z), "")
			atxWantCode(t, c.name, rec, c.status, c.code)
			if c.drain && z.n != 0 {
				t.Errorf("残り %d バイトを読まずに返した（読み捨てるはず）", z.n)
			}
			if !c.drain && z.n != rest {
				t.Errorf("ログインしていない人の本文を %d バイト読んだ（読まないはず）", rest-z.n)
			}
		})
	}
	// 断った分は、行も置き場のファイルも作らない。
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE uploader_id IN ($1, $2)`, e.ownerID, m.id); n != 0 {
		t.Errorf("行 = %d 個（0 のはず）", n)
	}
}

// 添付とメンションを一緒に使う（かたまり 13 と 14 をつないだ所）：
// 添付つきでメンションを送る・編集で添付を替えてもメンションは本文どおり・削除で添付とメンションの両方を消す。
func TestAttachWithMentions(t *testing.T) {
	e := newAtxEnv(t)
	loginID := newID(t)
	signup(t, e.h, loginID)
	mid := wsUserID(t, e.pool, loginID)
	e.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, mid)
	e.exec(t, `INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.cid, mid)

	a1 := e.mustUpload(t, e.owner, e.cid, "one.png", atxPNG(3, 3))
	rec := call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, ""), map[string]any{
		"body": "@" + loginID + " 見てください", "client_key": wsKey(t), "attachment_ids": []int64{a1.ID}, "mentions": []string{loginID},
	}, e.owner, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("送る = %d（%s）", rec.Code, rec.Body.String())
	}
	var sent struct {
		Message struct {
			ID          int64            `json:"id"`
			ChangeSeq   int64            `json:"change_seq"`
			Attachments []atxAtt         `json:"attachments"`
			Mentions    []map[string]any `json:"mentions"`
		} `json:"message"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	m := sent.Message
	if len(m.Attachments) != 1 || m.Attachments[0].ID != a1.ID {
		t.Fatalf("返事の添付 = %+v", m.Attachments)
	}
	if len(m.Mentions) != 1 || int64(m.Mentions[0]["id"].(float64)) != mid {
		t.Fatalf("返事の宛先 = %+v", m.Mentions)
	}
	if n := e.count(t, `SELECT count(*) FROM mentions WHERE message_id = $1 AND user_id = $2`, m.ID, mid); n != 1 {
		t.Fatalf("宛先の行 = %d", n)
	}

	// 編集：添付を替え、本文のメンションはそのまま。
	a2 := e.mustUpload(t, e.owner, e.cid, "two.png", atxPNG(4, 4))
	rec = e.edit(t, e.owner, e.cid, m.ID, map[string]any{
		"body": "@" + loginID + " 直しました", "base": m.ChangeSeq, "attachment_ids": []int64{a2.ID}, "mentions": []string{loginID},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("編集 = %d（%s）", rec.Code, rec.Body.String())
	}
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE message_id = $1`, m.ID); n != 1 {
		t.Fatalf("編集のあとの添付 = %d 個（1 のはず）", n)
	}
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE message_id = $1 AND id = $2`, m.ID, a2.ID); n != 1 {
		t.Fatal("足した添付が付いていない")
	}
	if n := e.count(t, `SELECT count(*) FROM mentions WHERE message_id = $1 AND user_id = $2`, m.ID, mid); n != 1 {
		t.Fatalf("編集のあとの宛先の行 = %d", n)
	}

	// 削除：添付とメンションの両方を消す。
	rec = call(t, e.h, http.MethodPost, msgPath(e.wid, e.cid, "")+"/"+itoa(m.ID)+"/delete", nil, e.owner, nil)
	if rec.Code >= 300 {
		t.Fatalf("削除 = %d（%s）", rec.Code, rec.Body.String())
	}
	if n := e.count(t, `SELECT count(*) FROM attachments WHERE message_id = $1`, m.ID); n != 0 {
		t.Errorf("削除のあとの添付 = %d 個", n)
	}
	if n := e.count(t, `SELECT count(*) FROM mentions WHERE message_id = $1`, m.ID); n != 0 {
		t.Errorf("削除のあとの宛先の行 = %d", n)
	}
}
