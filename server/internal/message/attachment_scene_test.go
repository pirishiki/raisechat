package message

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/image/webp"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/workspace"
)

// かたまり 14（画像・動画の添付）のサービスの場面のテスト。根拠は設計書だけ：
//   機能定義書 F-16・F-13（添付に関わる行）・F-33「削除のあと」・F-32「キックのあと」、
//   DB 設計書の attachments・file_deletions と「5. 同時に起きたときの決まり」の添付の行、要件定義書 Q-178〜Q-190。
// 作りのプログラム（attachment.go・cleanup.go など）は読まずに書いている。作りに合わせて直さないこと。
// 場面の番号（ア 2・イ 9 など）は、テストの依頼で決めた番号で、各テストの上のコメントに書いた。
//
// edOpen・edNewWorld・edHolder・tNewUser・tJoinWorkspace・tJoinConversation・tKey・tCount・tMsgCount・tLastSeq・tAddChannel・
// dmsNew・dmsSameSet・tWantValidation・wantMsgEmpty は、既存のテストのものをそのまま使う。
// このファイルで足す名前は、ほかと重ならないよう atc で始める。

// --- 道具 ---

type atcEnv struct {
	svc   *Service
	ws    *workspace.Service
	pool  *pgxpool.Pool
	w     edWorld
	store *storage.Memory
}

func atcNew(t *testing.T, public bool) atcEnv {
	t.Helper()
	svc, ws, pool := edOpen(t)
	store := storage.NewMemory()
	svc.SetStore(store)
	return atcEnv{svc: svc, ws: ws, pool: pool, w: edNewWorld(t, ws, pool, public), store: store}
}

// atcQueueKey は、file_deletions（消す待ち行列）・CleanupUnsent は DB 全体で 1 つの表・動きなので、
// それを数える・動かすテストが、ほかのパッケージのテストと同時に走って食い合わないよう、DB の助言ロックで 1 つずつにする。
const atcQueueKey = 8800160001

func (e atcEnv) lockQueue(t *testing.T) {
	t.Helper()
	atcLockQueue(t, e.pool)
}

func atcLockQueue(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := context.Background()
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, int64(atcQueueKey)); err != nil {
		conn.Release()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = conn.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, int64(atcQueueKey))
		conn.Release()
	})
}

// --- ファイルの作り方 ---

func atcRGBA(w, h int) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x * 7), G: uint8(y * 11), B: 128, A: 255})
		}
	}
	return img
}

func atcPNG(w, h int) []byte {
	var b bytes.Buffer
	if err := png.Encode(&b, atcRGBA(w, h)); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func atcJPEG(w, h int) []byte {
	var b bytes.Buffer
	if err := jpeg.Encode(&b, atcRGBA(w, h), nil); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func atcGIF(w, h int) []byte {
	var b bytes.Buffer
	if err := gif.Encode(&b, atcRGBA(w, h), nil); err != nil {
		panic(err)
	}
	return b.Bytes()
}

// atcWebP は、1x1 の WebP（ロスレス）。Go には WebP を作る部品がないので、よく知られた最小のものを使う。
func atcWebP(t *testing.T) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
	if err != nil {
		t.Fatal(err)
	}
	if cfg, err := webp.DecodeConfig(bytes.NewReader(b)); err != nil || cfg.Width != 1 || cfg.Height != 1 {
		t.Fatalf("テスト用の WebP が読めません（テストの道具の不具合）: %v %+v", err, cfg)
	}
	return b
}

// atcPNGPadded は、全体が total バイトちょうどの、有効な PNG（IHDR のあとに、使われない私用の補助チャンクを足す）。
func atcPNGPadded(total int) []byte {
	base := atcPNG(8, 8)
	const ihdrEnd = 8 + 25
	pad := total - len(base) - 12
	if pad < 0 {
		panic("total が小さすぎます")
	}
	chunk := make([]byte, 0, pad+12)
	chunk = binary.BigEndian.AppendUint32(chunk, uint32(pad))
	chunk = append(chunk, "prVt"...)
	chunk = append(chunk, make([]byte, pad)...)
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	out := make([]byte, 0, total)
	out = append(out, base[:ihdrEnd]...)
	out = append(out, chunk...)
	out = append(out, base[ihdrEnd:]...)
	return out
}

var (
	atcMP4Head  = []byte("\x00\x00\x00\x20ftypisom\x00\x00\x02\x00isomiso2avc1mp41")
	atcWebMHead = []byte("\x1A\x45\xDF\xA3\x9F\x42\x86\x81\x01\x42\x82\x84webm\x42\x87")
	atcHEICHead = []byte("\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic")
)

func atcMP4(extra int) []byte {
	return append(append([]byte{}, atcMP4Head...), bytes.Repeat([]byte{7}, extra)...)
}
func atcWebM(extra int) []byte {
	return append(append([]byte{}, atcWebMHead...), bytes.Repeat([]byte{7}, extra)...)
}

// atcZeros は、n バイトのゼロを返す読み手（大きいファイルを、メモリーに作らずに渡す）。
type atcZeros struct{ n int64 }

func (z *atcZeros) Read(p []byte) (int, error) {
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

// atcJPEGExif は、JPEG の APP1 に EXIF（撮った場所の代わりの目印の文字と、向きの印）を入れたもの。
func atcJPEGExif(w, h, orientation int, mark string) []byte {
	base := atcJPEG(w, h)
	var tiff []byte
	tiff = append(tiff, 'I', 'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00)
	tiff = binary.LittleEndian.AppendUint16(tiff, 2)
	// 機械の名前（0x010F）：文字なので、値は IFD のあとに置く（オフセットは 8 + 2 + 12*2 + 4 = 38）
	tiff = binary.LittleEndian.AppendUint16(tiff, 0x010F)
	tiff = binary.LittleEndian.AppendUint16(tiff, 2)
	tiff = binary.LittleEndian.AppendUint32(tiff, uint32(len(mark)+1))
	tiff = binary.LittleEndian.AppendUint32(tiff, 38)
	// 向き（0x0112）
	tiff = binary.LittleEndian.AppendUint16(tiff, 0x0112)
	tiff = binary.LittleEndian.AppendUint16(tiff, 3)
	tiff = binary.LittleEndian.AppendUint32(tiff, 1)
	tiff = binary.LittleEndian.AppendUint16(tiff, uint16(orientation))
	tiff = append(tiff, 0, 0)
	tiff = append(tiff, 0, 0, 0, 0) // 次の IFD はない
	tiff = append(tiff, mark...)
	tiff = append(tiff, 0)
	payload := append([]byte("Exif\x00\x00"), tiff...)
	seg := []byte{0xFF, 0xE1}
	seg = binary.BigEndian.AppendUint16(seg, uint16(len(payload)+2))
	seg = append(seg, payload...)
	out := append([]byte{}, base[:2]...)
	out = append(out, seg...)
	out = append(out, base[2:]...)
	return out
}

// atcJPEGOrientation は、JPEG の APP1 の EXIF から向きの印を読む（なければ found が false）。
func atcJPEGOrientation(b []byte) (orientation int, found bool) {
	i := 2
	for i+4 <= len(b) && b[i] == 0xFF {
		marker := b[i+1]
		if marker == 0xDA || marker == 0xD9 {
			return 0, false
		}
		n := int(binary.BigEndian.Uint16(b[i+2:]))
		if i+2+n > len(b) {
			return 0, false
		}
		payload := b[i+4 : i+2+n]
		if marker == 0xE1 && bytes.HasPrefix(payload, []byte("Exif\x00\x00")) {
			t := payload[6:]
			if len(t) < 8 {
				return 0, false
			}
			var o binary.ByteOrder = binary.LittleEndian
			if t[0] == 'M' {
				o = binary.BigEndian
			}
			ifd := int(o.Uint32(t[4:]))
			if ifd+2 > len(t) {
				return 0, false
			}
			cnt := int(o.Uint16(t[ifd:]))
			for k := 0; k < cnt; k++ {
				p := ifd + 2 + 12*k
				if p+12 > len(t) {
					break
				}
				if o.Uint16(t[p:]) == 0x0112 {
					return int(o.Uint16(t[p+8:])), true
				}
			}
		}
		i += 2 + n
	}
	return 0, false
}

// --- 呼び出し ---

func (e atcEnv) upIn(user, conv int64, name string, data []byte, wd, ht *int) (Attachment, error) {
	return e.svc.Upload(context.Background(), user, e.w.wsID, conv, UploadInput{FileName: name, Body: bytes.NewReader(data), Width: wd, Height: ht})
}

func (e atcEnv) upErr(user int64, name string, data []byte) error {
	_, err := e.upIn(user, e.w.convID, name, data, nil, nil)
	return err
}

func (e atcEnv) up(t *testing.T, user int64, name string, data []byte) Attachment {
	t.Helper()
	a, err := e.upIn(user, e.w.convID, name, data, nil, nil)
	if err != nil {
		t.Fatalf("アップロードできません（%s）: %v", name, err)
	}
	return a
}

// png は、小さい PNG をアップロードする。
func (e atcEnv) png(t *testing.T, user int64) Attachment {
	t.Helper()
	return e.up(t, user, "p.png", atcPNG(6, 4))
}

func (e atcEnv) pngs(t *testing.T, user int64, n int) []Attachment {
	t.Helper()
	out := make([]Attachment, n)
	for i := range out {
		out[i] = e.png(t, user)
	}
	return out
}

func atcIDs(as []Attachment) []int64 {
	out := make([]int64, 0, len(as))
	for _, a := range as {
		out = append(out, a.ID)
	}
	return out
}

func atcMsgIDs(m Message) []int64 { return atcIDs(m.Attachments) }

func (e atcEnv) sendKey(user int64, body, key string, ids []int64) (Sent, error) {
	return e.svc.SendWithAttachments(context.Background(), user, e.w.wsID, e.w.convID, 0, body, key, ids, MentionInput{})
}

func (e atcEnv) send(t *testing.T, user int64, body string, ids ...int64) Message {
	t.Helper()
	s, err := e.sendKey(user, body, tKey(), ids)
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	return s.Message
}

func (e atcEnv) edit(user, msgID int64, body string, base int64, ids ...int64) (Edited, error) {
	return e.svc.EditWithAttachments(context.Background(), user, e.w.wsID, e.w.convID, msgID, body, base, ids, MentionInput{})
}

func (e atcEnv) mustEdit(t *testing.T, user, msgID int64, body string, base int64, ids ...int64) Edited {
	t.Helper()
	got, err := e.edit(user, msgID, body, base, ids...)
	if err != nil {
		t.Fatalf("編集できません: %v", err)
	}
	return got
}

func (e atcEnv) open(user, id int64) ([]byte, error) {
	f, err := e.svc.OpenAttachment(context.Background(), user, id)
	if err != nil {
		return nil, err
	}
	defer f.Object.Close()
	return io.ReadAll(f.Object)
}

// --- DB の中身 ---

func (e atcEnv) exists(t *testing.T, id int64) bool {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE id = $1`, id) == 1
}

func (e atcEnv) msgOf(t *testing.T, id int64) *int64 {
	t.Helper()
	var m *int64
	if err := e.pool.QueryRow(context.Background(), `SELECT message_id FROM attachments WHERE id = $1`, id).Scan(&m); err != nil {
		t.Fatalf("添付 %d の行が読めません: %v", id, err)
	}
	return m
}

func (e atcEnv) objKey(t *testing.T, id int64) string {
	t.Helper()
	var k string
	if err := e.pool.QueryRow(context.Background(), `SELECT object_key FROM attachments WHERE id = $1`, id).Scan(&k); err != nil {
		t.Fatalf("添付 %d の行が読めません: %v", id, err)
	}
	return k
}

func (e atcEnv) queued(t *testing.T, key string) bool {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1`, key) == 1
}

func (e atcEnv) age(t *testing.T, id int64, hours int) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE attachments SET created_at = created_at - make_interval(hours => $2) WHERE id = $1`, id, hours); err != nil {
		t.Fatal(err)
	}
}

func (e atcEnv) rowsInConv(t *testing.T, conv int64) int {
	t.Helper()
	return tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE conversation_id = $1`, conv)
}

func (e atcEnv) bodyChangeSeq(t *testing.T, msgID int64) int64 {
	t.Helper()
	var n int64
	if err := e.pool.QueryRow(context.Background(), `SELECT body_change_seq FROM messages WHERE id = $1`, msgID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// attached は、そのメッセージに付いている添付の番号（DB の行から）。
func (e atcEnv) attached(t *testing.T, msgID int64) []int64 {
	t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT id FROM attachments WHERE message_id = $1 ORDER BY id`, msgID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		out = append(out, id)
	}
	return out
}

func atcSameIDs(got []int64, want ...int64) bool { return dmsSameSet(got, want...) }

func (e atcEnv) wantUnavailable(t *testing.T, label string, err error, ids ...int64) {
	t.Helper()
	var ue *AttachmentsUnavailableError
	if !errors.As(err, &ue) {
		t.Errorf("%s: err = %v、ほしいのは *AttachmentsUnavailableError", label, err)
		return
	}
	if !atcSameIDs(ue.IDs, ids...) {
		t.Errorf("%s: IDs = %v、ほしいのは %v（使えないものだけ）", label, ue.IDs, ids)
	}
}

// =====================================================================
// ア アップロード
// =====================================================================

// ア 2：6 種類（JPEG・PNG・GIF・WebP・MP4・WebM）が通る。置き場に入り、行は ready で、まだメッセージに付いていない。
func TestAttachUploadKinds(t *testing.T) {
	e := atcNew(t, false)
	webpData := atcWebP(t)
	cases := []struct {
		name, file  string
		data        []byte
		kind, ctype string
		w, h        int
	}{
		{"JPEG", "a.jpg", atcJPEG(30, 20), "image", "image/jpeg", 30, 20},
		{"PNG", "a.png", atcPNG(30, 20), "image", "image/png", 30, 20},
		{"GIF", "a.gif", atcGIF(30, 20), "image", "image/gif", 30, 20},
		{"WebP", "a.webp", webpData, "image", "image/webp", 1, 1},
		{"MP4", "a.mp4", atcMP4(50), "video", "video/mp4", 0, 0},
		{"WebM", "a.webm", atcWebM(50), "video", "video/webm", 0, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			a := e.up(t, e.w.a, c.file, c.data)
			if a.ID == 0 || a.Kind != c.kind || a.ContentType != c.ctype || a.FileName != c.file || a.SizeBytes <= 0 {
				t.Errorf("返ってきた添付 = %+v", a)
			}
			if c.kind == "image" {
				if a.Width == nil || a.Height == nil || *a.Width != c.w || *a.Height != c.h {
					t.Errorf("縦横 = %v・%v、ほしいのは %d・%d", a.Width, a.Height, c.w, c.h)
				}
			} else if a.Width != nil || a.Height != nil {
				t.Errorf("動画の縦横を送っていないのに %v・%v が入っている", a.Width, a.Height)
			}
			var ready bool
			var uploader, conv int64
			if err := e.pool.QueryRow(context.Background(), `SELECT ready, uploader_id, conversation_id FROM attachments WHERE id = $1`, a.ID).Scan(&ready, &uploader, &conv); err != nil {
				t.Fatal(err)
			}
			if !ready || uploader != e.w.a || conv != e.w.convID || e.msgOf(t, a.ID) != nil {
				t.Errorf("行 ready=%v uploader=%d conv=%d message_id=%v", ready, uploader, conv, e.msgOf(t, a.ID))
			}
			stored, ok := e.store.Get(e.objKey(t, a.ID))
			if !ok {
				t.Fatalf("置き場にファイルがありません")
			}
			if int64(len(stored)) != a.SizeBytes {
				t.Errorf("置き場の大きさ = %d、size_bytes = %d（写真の情報を消したあいだの大きさのはず）", len(stored), a.SizeBytes)
			}
			if c.kind == "video" && !bytes.Equal(stored, c.data) {
				t.Errorf("動画は、そのまま置き場に入るはず")
			}
		})
	}
}

// ア 3・51：名前の最後でなく、中身で種類を確かめる。形だけ似せたもの・SVG・HEIC・壊れた JPEG は断り、行も置き場のファイルも残らない。
func TestAttachUploadRejectsByContent(t *testing.T) {
	e := atcNew(t, false)
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`)
	brokenJPEG := append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}, bytes.Repeat([]byte{0x13, 0x37}, 200)...)
	cases := []struct {
		name, file string
		data       []byte
	}{
		{"名前だけ .png の文字", "photo.png", []byte("これは画像ではありません")},
		{"SVG（.svg）", "a.svg", svg},
		{"SVG（名前は .png）", "a.png", svg},
		{"HEIC（.heic）", "a.heic", atcHEICHead},
		{"HEIC（名前は .jpg）", "a.jpg", append(append([]byte{}, atcHEICHead...), bytes.Repeat([]byte{1}, 100)...)},
		{"壊れた JPEG", "a.jpg", brokenJPEG},
		{"頭だけの PNG", "a.png", atcPNG(5, 5)[:8]},
		{"途中で切れた PNG", "a.png", atcPNG(40, 40)[:60]},
		{"中身が空", "a.png", nil},
	}
	for _, c := range cases {
		err := e.upErr(e.w.a, c.file, c.data)
		if !errors.Is(err, ErrAttachmentUnsupported) {
			t.Errorf("%s: err = %v、ほしいのは ErrAttachmentUnsupported", c.name, err)
		}
	}
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("断ったのに添付の行が %d 個残っている", n)
	}
	if keys := e.store.Keys(); len(keys) != 0 {
		t.Errorf("断ったのに置き場にファイルが %d 個入った", len(keys))
	}

	// 逆に、名前が違っても中身が画像・動画なら通る（種類は中身で決まる）。
	if a := e.up(t, e.w.a, "movie.mp4", atcPNG(5, 5)); a.Kind != "image" || a.ContentType != "image/png" {
		t.Errorf("名前が .mp4 の PNG = %+v、中身どおり image/png のはず", a)
	}
	if a := e.up(t, e.w.a, "photo.png", atcMP4(20)); a.Kind != "video" || a.ContentType != "video/mp4" {
		t.Errorf("名前が .png の MP4 = %+v、中身どおり video/mp4 のはず", a)
	}
	if a := e.up(t, e.w.a, "noext", atcJPEG(5, 5)); a.ContentType != "image/jpeg" {
		t.Errorf("拡張子のない JPEG = %+v", a)
	}
}

// ア 4：画像は 10MB・動画は 100MB まで。こえたら AttachmentTooLargeError（種類つき）で断り、何も残らない。
// 10MB は「10,000,000 バイト」と「10MiB」の読み方があいまいなので、どちらの読み方でも通る 10,000,000 バイトで通ること、
// どちらの読み方でもこえる 10MiB + 1 で断られることを確かめる。
func TestAttachUploadSizeLimits(t *testing.T) {
	e := atcNew(t, false)

	// 画像：10MiB + 1 バイト（有効な PNG）。
	over := atcPNGPadded(10*1024*1024 + 1)
	err := e.upErr(e.w.a, "big.png", over)
	var te *AttachmentTooLargeError
	if !errors.As(err, &te) {
		t.Fatalf("画像 10MiB+1: err = %v、ほしいのは *AttachmentTooLargeError", err)
	}
	if te.Kind != "image" {
		t.Errorf("画像 10MiB+1: Kind = %q、ほしいのは image", te.Kind)
	}

	// 動画：100MiB + 1 バイト（頭は MP4。あとはゼロ）。
	body := io.MultiReader(bytes.NewReader(atcMP4Head), &atcZeros{n: 100*1024*1024 + 1 - int64(len(atcMP4Head))})
	_, err = e.svc.Upload(context.Background(), e.w.a, e.w.wsID, e.w.convID, UploadInput{FileName: "big.mp4", Body: body})
	te = nil
	if !errors.As(err, &te) {
		t.Fatalf("動画 100MiB+1: err = %v、ほしいのは *AttachmentTooLargeError", err)
	}
	if te.Kind != "video" {
		t.Errorf("動画 100MiB+1: Kind = %q、ほしいのは video", te.Kind)
	}

	// 動画の頭が MP4 でない 100MiB+1 の大きいもの（種類が合わないのか大きいのか、どちらで断っても何も残らないこと）。
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("断ったのに添付の行が %d 個残っている", n)
	}
	if keys := e.store.Keys(); len(keys) != 0 {
		t.Errorf("断ったのに置き場にファイルが %d 個入った", len(keys))
	}

	// 10MB（10,000,000 バイト）の有効な PNG は通る。
	ok := atcPNGPadded(10_000_000)
	a, err := e.upIn(e.w.a, e.w.convID, "ten.png", ok, nil, nil)
	if err != nil {
		t.Fatalf("10,000,000 バイトの画像: %v（10MB までは通るはず）", err)
	}
	if a.Kind != "image" {
		t.Errorf("通った添付 = %+v", a)
	}

	// 10MiB（10,485,760 バイト）ちょうど。DB の行の決まり（size_bytes は 10 * 1024 * 1024 まで）は 10MiB の読み方だが、
	// 設計書は「10MB」としか書いていない（あいまい）。置き場に入れる前の大きさが、10MiB ちょうどなら通るかを見る。
	exact := atcPNGPadded(10 * 1024 * 1024)
	if _, err := e.upIn(e.w.a, e.w.convID, "exact.png", exact, nil, nil); err != nil {
		t.Errorf("10MiB ちょうどの画像: %v（10MiB と読むなら通るはず。設計書があいまい）", err)
	}
}

// ア Q-190：画像の縦・横は、それぞれ 10,000 ピクセルまで。10,001 は断る（小さいファイルでも）。10,000 は通る。
func TestAttachUploadPixelLimit(t *testing.T) {
	e := atcNew(t, false)
	tests := []struct {
		name string
		data []byte
		ok   bool
	}{
		{"PNG 横 10,001", atcPNG(10001, 1), false},
		{"PNG 縦 10,001", atcPNG(1, 10001), false},
		{"JPEG 横 10,001", atcJPEG(10001, 1), false},
		{"JPEG 縦 10,001", atcJPEG(1, 10001), false},
		{"PNG 横 10,000", atcPNG(10000, 1), true},
		{"PNG 縦 10,000", atcPNG(1, 10000), true},
	}
	for _, c := range tests {
		err := e.upErr(e.w.a, "x.img", c.data)
		if c.ok && err != nil {
			t.Errorf("%s: err = %v、通るはず", c.name, err)
		}
		if !c.ok && !errors.Is(err, ErrAttachmentTooManyPixels) {
			t.Errorf("%s: err = %v、ほしいのは ErrAttachmentTooManyPixels", c.name, err)
		}
	}
	if n := e.rowsInConv(t, e.w.convID); n != 2 {
		t.Errorf("行 = %d 個、通った 2 つだけのはず", n)
	}
}

// ア Q-182：送っていない添付は 1 人 30 個まで。31 個目は ErrTooManyUnsent。1 つ外すとまた入る。人ごとに数える。送ったものは数えない。
func TestAttachUploadUnsentLimit(t *testing.T) {
	e := atcNew(t, false)
	first := e.pngs(t, e.w.a, 30)
	if err := e.upErr(e.w.a, "p.png", atcPNG(3, 3)); !errors.Is(err, ErrTooManyUnsent) {
		t.Fatalf("31 個目: err = %v、ほしいのは ErrTooManyUnsent", err)
	}
	if n := e.rowsInConv(t, e.w.convID); n != 30 {
		t.Errorf("断られたあとの行 = %d、30 のはず", n)
	}
	// 別の人は、別に数える。
	e.png(t, e.w.b)
	// 1 つ外すと、また入る。
	if err := e.svc.RemoveUnsent(context.Background(), e.w.a, first[0].ID); err != nil {
		t.Fatal(err)
	}
	e.png(t, e.w.a)
	if err := e.upErr(e.w.a, "p.png", atcPNG(3, 3)); !errors.Is(err, ErrTooManyUnsent) {
		t.Errorf("また 30 個になったあとの 31 個目: err = %v", err)
	}
	// 送ると、送った分は数えなくなる。
	e.send(t, e.w.a, "送る", first[1].ID, first[2].ID)
	e.png(t, e.w.a)
	e.png(t, e.w.a)
	if err := e.upErr(e.w.a, "p.png", atcPNG(3, 3)); !errors.Is(err, ErrTooManyUnsent) {
		t.Errorf("2 つ送って 2 つ足したあとの次: err = %v、ほしいのは ErrTooManyUnsent", err)
	}
}

// 読んだバイト数を数える読み口（断るときに、ファイルを読み始めていないかを見る）。
type atcCountingReader struct {
	r io.Reader
	n int64
}

func (c *atcCountingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// ア Q-182：30 個ある人のアップロードは、ファイルを読み始める前に断る（大きい動画を全部受け取ってから断らない）。
func TestAttachUploadUnsentLimitBeforeReading(t *testing.T) {
	e := atcNew(t, false)
	e.pngs(t, e.w.a, 30)
	body := &atcCountingReader{r: bytes.NewReader(atcMP4(1 << 20))}
	_, err := e.svc.Upload(context.Background(), e.w.a, e.w.wsID, e.w.convID, UploadInput{FileName: "v.mp4", Body: body})
	if !errors.Is(err, ErrTooManyUnsent) {
		t.Fatalf("err = %v、ほしいのは ErrTooManyUnsent", err)
	}
	if body.n != 0 {
		t.Errorf("断る前に %d バイト読んだ（読み始める前に断るはず）", body.n)
	}
}

// ア Q-182：アップロードの途中（ready が false）のものも数える。
func TestAttachUploadUnsentCountsInProgress(t *testing.T) {
	e := atcNew(t, false)
	e.pngs(t, e.w.a, 29)
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready)
		 VALUES ($1, $2, 'image', 'image/png', 10, $3, 'wip.png', 1, 1, false)`, e.w.convID, e.w.a, "atc-wip-"+tKey()); err != nil {
		t.Fatal(err)
	}
	if err := e.upErr(e.w.a, "p.png", atcPNG(3, 3)); !errors.Is(err, ErrTooManyUnsent) {
		t.Errorf("途中のものを入れて 30 個のあとの 1 個: err = %v、ほしいのは ErrTooManyUnsent", err)
	}
}

// ア Q-182・C-08：同時にアップロードしても 30 個をこえない（同じ人の 40 個を同時に）。
func TestAttachUploadUnsentLimitConcurrent(t *testing.T) {
	e := atcNew(t, false)
	const n = 40
	errs := make([]error, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			errs[i] = e.upErr(e.w.a, "p.png", atcPNG(3, 3))
		}(i)
	}
	close(start)
	wg.Wait()
	ok := 0
	for i, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ErrTooManyUnsent):
		default:
			t.Errorf("%d 番目: err = %v（通るか ErrTooManyUnsent のはず）", i, err)
		}
	}
	if ok != 30 {
		t.Errorf("通ったのは %d 個、30 個のはず", ok)
	}
	if rows := tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, e.w.a); rows != 30 {
		t.Errorf("送っていない行 = %d、30 個のはず", rows)
	}
	if keys := len(e.store.Keys()); keys != 30 {
		t.Errorf("置き場のファイル = %d 個、30 個のはず", keys)
	}
}

// ア Q-183：動画の縦横は、1〜10,000 の数かだけを確かめる。0・10,001・片方だけは ErrBadAttachmentInput。送らない・正しい数は通る。
func TestAttachUploadVideoDims(t *testing.T) {
	e := atcNew(t, false)
	ip := func(n int) *int { return &n }
	bad := []struct {
		name string
		w, h *int
	}{
		{"横 0", ip(0), ip(10)},
		{"縦 0", ip(10), ip(0)},
		{"横 10,001", ip(10001), ip(10)},
		{"縦 10,001", ip(10), ip(10001)},
		{"横だけ", ip(10), nil},
		{"縦だけ", nil, ip(10)},
		{"マイナス", ip(-1), ip(10)},
	}
	for _, c := range bad {
		_, err := e.upIn(e.w.a, e.w.convID, "a.mp4", atcMP4(30), c.w, c.h)
		if !errors.Is(err, ErrBadAttachmentInput) {
			t.Errorf("%s: err = %v、ほしいのは ErrBadAttachmentInput", c.name, err)
		}
	}
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("断ったのに行が %d 個残っている", n)
	}
	for _, c := range []struct{ w, h int }{{1, 1}, {1920, 1080}, {10000, 10000}} {
		a, err := e.upIn(e.w.a, e.w.convID, "a.webm", atcWebM(30), ip(c.w), ip(c.h))
		if err != nil {
			t.Errorf("%dx%d: %v", c.w, c.h, err)
			continue
		}
		if a.Width == nil || a.Height == nil || *a.Width != c.w || *a.Height != c.h {
			t.Errorf("%dx%d の返事の縦横 = %v・%v", c.w, c.h, a.Width, a.Height)
		}
	}
	if a, err := e.upIn(e.w.a, e.w.convID, "a.mp4", atcMP4(30), nil, nil); err != nil || a.Width != nil || a.Height != nil {
		t.Errorf("縦横なし: %+v %v（空のまま通るはず）", a, err)
	}
}

// ア（CleanFileName）：ファイル名の道（フォルダー）・制御文字は外れ、255 文字に切られる。
func TestAttachUploadFileName(t *testing.T) {
	e := atcNew(t, false)
	data := atcPNG(4, 4)
	tests := []struct {
		name, in, want string
	}{
		{"スラッシュの道", "../../etc/photo.png", "photo.png"},
		{"フォルダー", "a/b/photo.png", "photo.png"},
		{"Windows の道", `C:\Users\x\photo.png`, "photo.png"},
		{"制御文字", "ph\x00o\x07t\x1fo.png", "photo.png"},
		{"日本語", "写真 1.png", "写真 1.png"},
	}
	for _, c := range tests {
		a := e.up(t, e.w.a, c.in, data)
		if a.FileName != c.want {
			t.Errorf("%s: 返ってきた名前 = %q、ほしいのは %q", c.name, a.FileName, c.want)
		}
		var fromDB string
		if err := e.pool.QueryRow(context.Background(), `SELECT file_name FROM attachments WHERE id = $1`, a.ID).Scan(&fromDB); err != nil {
			t.Fatal(err)
		}
		if fromDB != c.want {
			t.Errorf("%s: DB の名前 = %q、ほしいのは %q", c.name, fromDB, c.want)
		}
	}
	for _, c := range []struct{ name, in string }{
		{"ASCII 300 文字", strings.Repeat("a", 296) + ".png"},
		{"日本語 300 文字", strings.Repeat("あ", 300)},
	} {
		a := e.up(t, e.w.a, c.in, data)
		if n := utf8.RuneCountInString(a.FileName); n != 255 {
			t.Errorf("%s: 返ってきた名前は %d 文字、255 文字のはず", c.name, n)
		}
		var fromDB string
		if err := e.pool.QueryRow(context.Background(), `SELECT file_name FROM attachments WHERE id = $1`, a.ID).Scan(&fromDB); err != nil {
			t.Fatal(err)
		}
		if n := utf8.RuneCountInString(fromDB); n != 255 {
			t.Errorf("%s: DB の名前は %d 文字、255 文字のはず", c.name, n)
		}
	}
}

// ア（CleanFileName）：長い名前は、絵文字の途中で切らない（L-27。通知の本文と同じ names.CutRunes）。
func TestCleanFileNameKeepsEmojiWhole(t *testing.T) {
	family := "👨‍👩‍👧‍👦" // 番号では 7 つ
	got := CleanFileName(strings.Repeat("あ", 252) + family + ".png")
	if want := strings.Repeat("あ", 252); got != want {
		t.Errorf("切った名前の終わり = %q、家族の絵文字の手前で切れるはず", got[len(want)-3:])
	}
}

// ア（写真の情報）44・45：EXIF の目印が置き場のファイルから消え、向きの印は残り、縦横は向きの印 6・8 で入れ替わる（1・3 は入れ替えない）。
// 絵は描き直さない（置き場のファイルの縦横は元のまま）。
func TestAttachUploadStripsExif(t *testing.T) {
	const mark = "GPS-TEST-MARK"
	for _, c := range []struct {
		orient int
		swap   bool
	}{{6, true}, {8, true}, {1, false}, {3, false}} {
		e := atcNew(t, false)
		data := atcJPEGExif(40, 20, c.orient, mark)
		if !bytes.Contains(data, []byte(mark)) {
			t.Fatal("道具の不具合：目印が入っていない")
		}
		if o, ok := atcJPEGOrientation(data); !ok || o != c.orient {
			t.Fatalf("道具の不具合：向き = %d %v", o, ok)
		}
		a := e.up(t, e.w.a, "photo.jpg", data)
		wantW, wantH := 40, 20
		if c.swap {
			wantW, wantH = 20, 40
		}
		if a.Width == nil || a.Height == nil || *a.Width != wantW || *a.Height != wantH {
			t.Errorf("向き %d: 縦横 = %v・%v、ほしいのは %d・%d", c.orient, a.Width, a.Height, wantW, wantH)
		}
		stored, ok := e.store.Get(e.objKey(t, a.ID))
		if !ok {
			t.Fatal("置き場にファイルがない")
		}
		if bytes.Contains(stored, []byte(mark)) {
			t.Errorf("向き %d: 置き場のファイルに EXIF の目印が残っている", c.orient)
		}
		// 向き 1（回さない）は「印がない」のと同じ意味なので、残っても消えてもよい。回す印（3・6・8）は残すはず。
		if o, ok := atcJPEGOrientation(stored); c.orient != 1 && (!ok || o != c.orient) {
			t.Errorf("向き %d: 置き場のファイルの向きの印 = %d（見つかった: %v）、向きの印は残すはず", c.orient, o, ok)
		}
		cfg, _, err := image.DecodeConfig(bytes.NewReader(stored))
		if err != nil || cfg.Width != 40 || cfg.Height != 20 {
			t.Errorf("向き %d: 置き場のファイルの絵の縦横 = %+v %v、絵は描き直さず 40x20 のまま", c.orient, cfg, err)
		}
		if int64(len(stored)) != a.SizeBytes {
			t.Errorf("向き %d: size_bytes = %d、置き場の大きさ = %d", c.orient, a.SizeBytes, len(stored))
		}
	}
}

// ア 6・44：PNG の写真の情報（eXIf チャンク）の目印も消える。
func TestAttachUploadStripsPNGExif(t *testing.T) {
	e := atcNew(t, false)
	base := atcPNG(10, 6)
	const ihdrEnd = 8 + 25
	chunk := binary.BigEndian.AppendUint32(nil, uint32(len("GPS-TEST-MARK")))
	chunk = append(chunk, "eXIf"...)
	chunk = append(chunk, "GPS-TEST-MARK"...)
	chunk = binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
	data := append(append(append([]byte{}, base[:ihdrEnd]...), chunk...), base[ihdrEnd:]...)
	a := e.up(t, e.w.a, "p.png", data)
	stored, _ := e.store.Get(e.objKey(t, a.ID))
	if bytes.Contains(stored, []byte("GPS-TEST-MARK")) {
		t.Errorf("PNG の置き場のファイルに目印が残っている")
	}
}

// ア 37（置き場に入れる途中の失敗）：行が残らず、置き場にも残らず、送っていない数も食わない（31 回失敗しても、次は通る）。
func TestAttachUploadStoreFailureLeavesNothing(t *testing.T) {
	e := atcNew(t, false)
	e.store.SetFail(true, false, false)
	for i := 0; i < 31; i++ {
		err := e.upErr(e.w.a, "p.png", atcPNG(3, 3))
		if !errors.Is(err, ErrStorage) {
			t.Fatalf("%d 回目: err = %v、ほしいのは ErrStorage", i, err)
		}
	}
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("失敗したのに行が %d 個残っている", n)
	}
	if keys := e.store.Keys(); len(keys) != 0 {
		t.Errorf("置き場に %d 個残っている", len(keys))
	}
	e.store.SetFail(false, false, false)
	e.png(t, e.w.a)
}

// ア 37（置き場に入れている途中に会話が消された）：Upload は断られ、行は残らず、置き場のファイルは待ち行列で消える。
func TestAttachUploadChannelDeletedDuringPut(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	chSvc := channel.NewService(e.pool)
	var gotKey string
	var delErr error
	e.store.BeforePut = func(key string) {
		gotKey = key
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		_, delErr = chSvc.Delete(ctx, e.w.ownerID, e.w.wsID, e.w.convID)
	}
	err := e.upErr(e.w.a, "p.png", atcPNG(5, 5))
	if delErr != nil {
		t.Fatalf("途中のチャンネルの削除ができません（アップロードが鍵を持ったまま置き場に入れている？）: %v", delErr)
	}
	if err == nil {
		t.Fatal("会話が消されたのに、アップロードが成功した")
	}
	if errors.Is(err, ErrStorage) {
		t.Errorf("err = %v、置き場の失敗ではなく、会話が消えたことで断られるはず", err)
	}
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("行が %d 個残っている", n)
	}
	e.store.BeforePut = nil
	e.mustDrainDeletions(t, context.Background(), gotKey)
	if _, ok := e.store.Get(gotKey); ok {
		t.Errorf("置き場のファイル %s が、片づけのあとも残っている", gotKey)
	}
}

// 置き場に入れている間に会話が消され、さらに入れ終わる前に片づけが先に動いた（まだないファイルを消して、
// 待ち行列の名前を外した）。それでも、入れ終わったファイルが置き場に残り続けない（Upload がその場で消す）。
// ふつうは、名前は 10 分待つので、先に外れない（TestUploadMatrix の E9/S7）。ここでは、10 分たったことにして、
// Upload の側だけでも守れることを見る。
func TestAttachUploadCleanupRanBeforePutFinished(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	chSvc := channel.NewService(e.pool)
	var gotKey string
	var stepErr error
	e.store.BeforePut = func(key string) {
		gotKey = key
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		if _, err := chSvc.Delete(ctx, e.w.ownerID, e.w.wsID, e.w.convID); err != nil {
			stepErr = err
			return
		}
		if _, err := e.pool.Exec(ctx, `UPDATE file_deletions SET locked_until = clock_timestamp() - interval '1 second' WHERE object_key = $1`, key); err != nil {
			stepErr = err
			return
		}
		// 片づけが先に動く。ファイルはまだないが、待ち行列の名前は外れる。
		if _, err := e.drainDeletions(ctx, key); err != nil {
			stepErr = err
			return
		}
		if e.queued(t, key) {
			stepErr = errors.New("先に動いた片づけで、待ち行列の名前が外れない")
		}
	}
	if err := e.upErr(e.w.a, "p.png", atcPNG(5, 5)); err == nil {
		t.Fatal("会話が消されたのに、アップロードが成功した")
	}
	e.store.BeforePut = nil
	if stepErr != nil {
		t.Fatalf("途中の削除・片づけ: %v", stepErr)
	}
	// このあと片づけが動かなくても、ファイルは残っていない。
	if _, ok := e.store.Get(gotKey); ok {
		t.Errorf("置き場のファイル %s が残っている（待ち行列にもなければ、二度と消されない）", gotKey)
	}
}

// =====================================================================
// イ 送信
// =====================================================================

// イ 9：本文が空でも、添付があれば送れる。本文も添付もないと断る（空白だけも）。
func TestAttachSendBodyOrAttachment(t *testing.T) {
	e := atcNew(t, false)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "", a1.ID)
	if m.Body != "" || len(m.Attachments) != 1 || m.Attachments[0].ID != a1.ID {
		t.Errorf("添付だけのメッセージ = %+v", m)
	}
	a2 := e.png(t, e.w.a)
	if m := e.send(t, e.w.a, " \r\n\t ", a2.ID); m.Body != "" || len(m.Attachments) != 1 {
		t.Errorf("空白と添付 = %+v", m)
	}
	before := tMsgCount(t, e.pool, e.w.convID)
	seq := tLastSeq(t, e.pool, e.w.convID)
	for _, body := range []string{"", " \t\r\n "} {
		_, err := e.sendKey(e.w.a, body, tKey(), nil)
		tWantValidation(t, err, wantMsgEmpty)
		_, err = e.sendKey(e.w.a, body, tKey(), []int64{})
		tWantValidation(t, err, wantMsgEmpty)
	}
	if tMsgCount(t, e.pool, e.w.convID) != before || tLastSeq(t, e.pool, e.w.convID) != seq {
		t.Errorf("断ったのにメッセージが入った・通し番号が進んだ")
	}
}

// イ 10：チャンネル（プライベート・パブリック）・スレッドの返信で送れ、読み込み（Latest・Get・Changes・Thread）で添付が付いて返る。
// 添付のないメッセージは、Attachments が空の並び（nil でない）。
func TestAttachSendPlacesChannelAndThread(t *testing.T) {
	for _, public := range []bool{false, true} {
		name := "プライベート"
		if public {
			name = "パブリック"
		}
		t.Run(name, func(t *testing.T) {
			e := atcNew(t, public)
			ctx := context.Background()
			plain := e.send(t, e.w.b, "添付なし")
			if plain.Attachments == nil || len(plain.Attachments) != 0 {
				t.Errorf("送った返事の添付なしの Attachments = %#v、空の並びのはず", plain.Attachments)
			}
			img := e.png(t, e.w.a)
			vid := e.up(t, e.w.a, "v.mp4", atcMP4(20))
			m := e.send(t, e.w.a, "二つ", img.ID, vid.ID)
			if !atcSameIDs(atcMsgIDs(m), img.ID, vid.ID) {
				t.Fatalf("送った返事の添付 = %v", atcMsgIDs(m))
			}
			page, err := e.svc.Latest(ctx, e.w.b, e.w.wsID, e.w.convID)
			if err != nil {
				t.Fatal(err)
			}
			if len(page.Messages) != 2 {
				t.Fatalf("Latest = %d 件", len(page.Messages))
			}
			if got := page.Messages[0]; got.ID != plain.ID || got.Attachments == nil || len(got.Attachments) != 0 {
				t.Errorf("Latest の添付なしのメッセージ = %+v", got)
			}
			if got := page.Messages[1]; !atcSameIDs(atcMsgIDs(got), img.ID, vid.ID) {
				t.Errorf("Latest の添付 = %v", atcMsgIDs(got))
			} else {
				for _, at := range got.Attachments {
					if at.ID == img.ID && (at.Kind != "image" || at.FileName != "p.png" || at.Width == nil || *at.Width != 6) {
						t.Errorf("Latest の画像の添付 = %+v", at)
					}
					if at.ID == vid.ID && (at.Kind != "video" || at.ContentType != "video/mp4") {
						t.Errorf("Latest の動画の添付 = %+v", at)
					}
				}
			}
			if got, err := e.svc.Get(ctx, e.w.b, e.w.wsID, e.w.convID, m.ID); err != nil || !atcSameIDs(atcMsgIDs(got), img.ID, vid.ID) {
				t.Errorf("Get = %v・%v", atcMsgIDs(got), err)
			}
			ch, err := e.svc.Changes(ctx, e.w.b, e.w.wsID, e.w.convID, 0)
			if err != nil {
				t.Fatal(err)
			}
			_ = ch

			// スレッドの返信：親は添付なし、返信に添付。
			parent := e.send(t, e.w.a, "親")
			ra := e.png(t, e.w.b)
			rs, err := e.svc.SendWithAttachments(ctx, e.w.b, e.w.wsID, e.w.convID, parent.ID, "", tKey(), []int64{ra.ID}, MentionInput{})
			if err != nil {
				t.Fatalf("スレッドの返信に添付を付けて送れません: %v", err)
			}
			if !atcSameIDs(atcMsgIDs(rs.Message), ra.ID) {
				t.Errorf("返信の返事の添付 = %v", atcMsgIDs(rs.Message))
			}
			tp, err := e.svc.Thread(ctx, e.w.a, e.w.wsID, e.w.convID, parent.ID)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, r := range tp.Messages {
				if r.ID == rs.Message.ID {
					found = true
					if !atcSameIDs(atcMsgIDs(r), ra.ID) {
						t.Errorf("Thread の返信の添付 = %v", atcMsgIDs(r))
					}
				}
			}
			if !found {
				t.Errorf("Thread に返信が出ない")
			}
		})
	}
}

// イ 10：DM でも送れ、読み込みで添付が返る。
func TestAttachSendPlacesDM(t *testing.T) {
	w := dmsNew(t)
	store := storage.NewMemory()
	w.svc.SetStore(store)
	ctx := context.Background()
	a, err := w.svc.Upload(ctx, w.a, w.chat.wsID, w.conv, UploadInput{FileName: "d.png", Body: bytes.NewReader(atcPNG(5, 5))})
	if err != nil {
		t.Fatalf("DM にアップロードできません: %v", err)
	}
	s, err := w.svc.SendWithAttachments(ctx, w.a, w.chat.wsID, w.conv, 0, "", tKey(), []int64{a.ID}, MentionInput{})
	if err != nil {
		t.Fatalf("DM に添付つきで送れません: %v", err)
	}
	page, err := w.svc.Latest(ctx, w.b, w.chat.wsID, w.conv)
	if err != nil || len(page.Messages) != 1 || !atcSameIDs(atcMsgIDs(page.Messages[0]), a.ID) {
		t.Fatalf("相手が読んだ DM = %+v %v", page.Messages, err)
	}
	f, err := w.svc.OpenAttachment(ctx, w.b, a.ID)
	if err != nil {
		t.Fatalf("DM の相手が添付を見られません: %v", err)
	}
	f.Object.Close()
	// DM に入っていない同じワークスペースの人（c）は、見られない・アップロードもできない。
	if _, err := w.svc.OpenAttachment(ctx, w.c, a.ID); !errors.Is(err, ErrAttachmentNotFound) {
		t.Errorf("DM の外の人が見る: err = %v、ほしいのは ErrAttachmentNotFound", err)
	}
	if _, err := w.svc.Upload(ctx, w.c, w.chat.wsID, w.conv, UploadInput{FileName: "d.png", Body: bytes.NewReader(atcPNG(5, 5))}); err == nil {
		t.Errorf("DM の外の人がアップロードできた")
	}
	_ = s
}

// イ 12：同じ合言葉の 2 回目は、1 つだけ・添付は二重に付かない・前のメッセージを返す（Replayed）。
func TestAttachSendReplay(t *testing.T) {
	e := atcNew(t, false)
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	key := tKey()
	first, err := e.sendKey(e.w.a, "本文", key, []int64{a1.ID, a2.ID})
	if err != nil || first.Replayed {
		t.Fatalf("1 回目: %v・Replayed %v", err, first.Replayed)
	}
	second, err := e.sendKey(e.w.a, "本文", key, []int64{a1.ID, a2.ID})
	if err != nil {
		t.Fatalf("2 回目: %v", err)
	}
	if !second.Replayed || second.Message.ID != first.Message.ID {
		t.Errorf("2 回目 = Replayed %v・ID %d、ほしいのは true・%d", second.Replayed, second.Message.ID, first.Message.ID)
	}
	if !atcSameIDs(atcMsgIDs(second.Message), a1.ID, a2.ID) {
		t.Errorf("2 回目の返事の添付 = %v、前と同じ 2 つのはず", atcMsgIDs(second.Message))
	}
	if n := tMsgCount(t, e.pool, e.w.convID); n != 1 {
		t.Errorf("メッセージ = %d 個", n)
	}
	if got := e.attached(t, first.Message.ID); !atcSameIDs(got, a1.ID, a2.ID) {
		t.Errorf("付いている添付の行 = %v、2 つのはず（二重に付かない）", got)
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE conversation_id = $1`, e.w.convID); n != 2 {
		t.Errorf("添付の行 = %d", n)
	}
	// 順番がちがっても「組」が同じなら、前のメッセージを返す。
	third, err := e.sendKey(e.w.a, "本文", key, []int64{a2.ID, a1.ID})
	if err != nil || !third.Replayed || third.Message.ID != first.Message.ID {
		t.Errorf("順番を変えた 3 回目 = %+v %v", third.Replayed, err)
	}
	// 添付なしの送信の 2 回目も、今までどおり。
	k2 := tKey()
	p1, _ := e.sendKey(e.w.a, "添付なし", k2, nil)
	p2, err := e.sendKey(e.w.a, "添付なし", k2, []int64{})
	if err != nil || !p2.Replayed || p2.Message.ID != p1.Message.ID {
		t.Errorf("添付なしの 2 回目（nil と空）= %+v %v", p2.Replayed, err)
	}
}

// F-16「表示」：添付は、付けた順（画面で選んだ順）に並ぶ。番号（アップロードが終わった順）の順ではない。
// 編集では、送られた組の順（残した元の添付のあとに足した分、など）に並べ直す。
func TestAttachOrderIsAsAttached(t *testing.T) {
	e := atcNew(t, false)
	ctx := context.Background()
	as := e.pngs(t, e.w.a, 4) // 番号は as[0] < as[1] < as[2] < as[3]
	sameOrder := func(got []int64, want ...int64) bool { return slices.Equal(got, want) }

	// 番号の大きい順に付けて送る。
	m := e.send(t, e.w.a, "順番", as[2].ID, as[0].ID, as[1].ID)
	if got := atcMsgIDs(m); !sameOrder(got, as[2].ID, as[0].ID, as[1].ID) {
		t.Errorf("送った返事の添付の順 = %v、付けた順のはず", got)
	}
	page, err := e.svc.Latest(ctx, e.w.a, e.w.wsID, e.w.convID)
	if err != nil {
		t.Fatal(err)
	}
	if got := atcMsgIDs(page.Messages[len(page.Messages)-1]); !sameOrder(got, as[2].ID, as[0].ID, as[1].ID) {
		t.Errorf("一覧の添付の順 = %v、付けた順のはず", got)
	}

	// 編集：as[0] を外し、as[3] を足して、as[1] を前へ。
	ed := e.mustEdit(t, e.w.a, m.ID, "順番", m.ChangeSeq, as[1].ID, as[2].ID, as[3].ID)
	if got := atcMsgIDs(ed.Message); !sameOrder(got, as[1].ID, as[2].ID, as[3].ID) {
		t.Errorf("編集の返事の添付の順 = %v、送った組の順のはず", got)
	}
	got, err := e.svc.Get(ctx, e.w.a, e.w.wsID, e.w.convID, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	if ids := atcMsgIDs(got); !sameOrder(ids, as[1].ID, as[2].ID, as[3].ID) {
		t.Errorf("編集のあとに読んだ添付の順 = %v", ids)
	}
	// 付いていない添付には、何番目かがない（DB の決まり）。外した as[0] は行ごと消えている。
	if n := tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE message_id IS NULL AND position IS NOT NULL`); n != 0 {
		t.Errorf("付いていないのに何番目かがある行 = %d", n)
	}
}

// イ 13：同じ合言葉で添付の組だけちがう送信は ErrClientKeyMismatch。メッセージは増えず、新しい添付は付かない。
func TestAttachSendKeyMismatch(t *testing.T) {
	e := atcNew(t, false)
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	key := tKey()
	first, err := e.sendKey(e.w.a, "本文", key, []int64{a1.ID})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name string
		ids  []int64
	}{
		{"足した", []int64{a1.ID, a2.ID}},
		{"外した", nil},
		{"入れ替えた", []int64{a2.ID}},
	} {
		_, err := e.sendKey(e.w.a, "本文", key, c.ids)
		if !errors.Is(err, ErrClientKeyMismatch) {
			t.Errorf("%s: err = %v、ほしいのは ErrClientKeyMismatch", c.name, err)
		}
	}
	if n := tMsgCount(t, e.pool, e.w.convID); n != 1 {
		t.Errorf("メッセージ = %d 個", n)
	}
	if e.msgOf(t, a2.ID) != nil {
		t.Errorf("断られたのに a2 が付いた")
	}
	if got := e.attached(t, first.Message.ID); !atcSameIDs(got, a1.ID) {
		t.Errorf("付いている添付 = %v", got)
	}
	// 添付なしで送った合言葉に、添付を足して届いたときも断る。
	k2 := tKey()
	if _, err := e.sendKey(e.w.a, "添付なし", k2, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := e.sendKey(e.w.a, "添付なし", k2, []int64{a2.ID}); !errors.Is(err, ErrClientKeyMismatch) {
		t.Errorf("添付なしで送った合言葉に添付を足す: err = %v", err)
	}
}

// イ Q-188：送ったあとに編集で添付を変えても、最初と同じ組の 2 回目の送信は、前のメッセージを返す（使えなくなった添付の断りにしない）。
func TestAttachSendReplayAfterEditChangedAttachments(t *testing.T) {
	e := atcNew(t, false)
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	key := tKey()
	first, err := e.sendKey(e.w.a, "本文", key, []int64{a1.ID, a2.ID})
	if err != nil {
		t.Fatal(err)
	}
	e.mustEdit(t, e.w.a, first.Message.ID, "本文", first.Message.ChangeSeq, a1.ID) // a2 を外す（行が消える）
	if e.exists(t, a2.ID) {
		t.Fatal("a2 が外れていない")
	}
	again, err := e.sendKey(e.w.a, "本文", key, []int64{a1.ID, a2.ID})
	if err != nil {
		t.Fatalf("最初と同じ組の 2 回目: err = %v、前のメッセージが返るはず", err)
	}
	if !again.Replayed || again.Message.ID != first.Message.ID {
		t.Errorf("2 回目 = Replayed %v・ID %d", again.Replayed, again.Message.ID)
	}
	if !atcSameIDs(atcMsgIDs(again.Message), a1.ID) {
		t.Errorf("2 回目の返事の添付 = %v、今の組（a1 だけ）のはず", atcMsgIDs(again.Message))
	}
	if n := tMsgCount(t, e.pool, e.w.convID); n != 1 {
		t.Errorf("メッセージ = %d 個", n)
	}
}

// イ 14：使えない添付（ほかの人の・もう別のメッセージに付いた・ない番号・別の会話にアップロードした・ready でない）が 1 つでも入っていたら、
// 送信全体を断る。メッセージは増えず、通し番号も進まず、IDs には使えないものだけが入る。使える添付は、送っていないまま残る。
func TestAttachSendUnavailable(t *testing.T) {
	e := atcNew(t, false)
	// 別の会話（a・b が入っているプライベートチャンネル）。
	other := tAddChannel(t, e.pool, e.w.wsID)
	tJoinConversation(t, e.pool, other, e.w.a)
	tJoinConversation(t, e.pool, other, e.w.b)

	type setup struct {
		name  string
		build func(good Attachment) (ids []int64, bad []int64)
	}
	cases := []setup{
		{"ほかの人の添付", func(good Attachment) ([]int64, []int64) {
			x := e.png(t, e.w.b)
			return []int64{good.ID, x.ID}, []int64{x.ID}
		}},
		{"もう別のメッセージに付いた添付", func(good Attachment) ([]int64, []int64) {
			y := e.png(t, e.w.a)
			e.send(t, e.w.a, "先に付けた", y.ID)
			return []int64{y.ID, good.ID}, []int64{y.ID}
		}},
		{"ない番号", func(good Attachment) ([]int64, []int64) {
			return []int64{good.ID, 987654321}, []int64{987654321}
		}},
		{"別の会話にアップロードした添付", func(good Attachment) ([]int64, []int64) {
			z, err := e.upIn(e.w.a, other, "z.png", atcPNG(4, 4), nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			return []int64{z.ID, good.ID}, []int64{z.ID}
		}},
		{"置き場に入れ終わっていない添付（ready が false）", func(good Attachment) ([]int64, []int64) {
			var id int64
			if err := e.pool.QueryRow(context.Background(),
				`INSERT INTO attachments (conversation_id, uploader_id, kind, content_type, size_bytes, object_key, file_name, width, height, ready)
				 VALUES ($1, $2, 'image', 'image/png', 10, $3, 'wip.png', 1, 1, false) RETURNING id`,
				e.w.convID, e.w.a, "atc-wip-"+tKey()).Scan(&id); err != nil {
				t.Fatal(err)
			}
			return []int64{good.ID, id}, []int64{id}
		}},
		{"使えないものが複数", func(good Attachment) ([]int64, []int64) {
			x := e.png(t, e.w.b)
			return []int64{x.ID, good.ID, 987654322}, []int64{x.ID, 987654322}
		}},
		{"使えないものだけ", func(good Attachment) ([]int64, []int64) {
			x := e.png(t, e.w.b)
			return []int64{x.ID}, []int64{x.ID}
		}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			good := e.png(t, e.w.a)
			ids, bad := c.build(good)
			beforeMsgs := tMsgCount(t, e.pool, e.w.convID)
			beforeSeq := tLastSeq(t, e.pool, e.w.convID)
			beforeMsgOf := map[int64]*int64{}
			for _, id := range ids {
				if tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE id = $1`, id) == 1 {
					beforeMsgOf[id] = e.msgOf(t, id)
				}
			}
			_, err := e.sendKey(e.w.a, "送る", tKey(), ids)
			e.wantUnavailable(t, c.name, err, bad...)
			if n := tMsgCount(t, e.pool, e.w.convID); n != beforeMsgs {
				t.Errorf("メッセージが %d → %d 個（増えないはず）", beforeMsgs, n)
			}
			if s := tLastSeq(t, e.pool, e.w.convID); s != beforeSeq {
				t.Errorf("通し番号が %d → %d（進まないはず）", beforeSeq, s)
			}
			if m := e.msgOf(t, good.ID); m != nil {
				t.Errorf("使える添付が、断られたのに付いた（%d）", *m)
			}
			for id, was := range beforeMsgOf {
				now := e.msgOf(t, id)
				if (was == nil) != (now == nil) || (was != nil && *was != *now) {
					t.Errorf("添付 %d の message_id が %v → %v に変わった", id, was, now)
				}
			}
		})
	}
	// 断られたあと、使える添付だけで送り直せる。
	good := e.png(t, e.w.a)
	if m := e.send(t, e.w.a, "直して送る", good.ID); len(m.Attachments) != 1 {
		t.Errorf("直して送ったメッセージ = %+v", m)
	}
}

// イ 11：添付は 1 メッセージに 10 個まで。11 個は ErrTooManyAttachments で断り、何も付かない。10 個は通る。
func TestAttachSendTooMany(t *testing.T) {
	e := atcNew(t, false)
	as := e.pngs(t, e.w.a, 11)
	ids := atcIDs(as)
	before := tMsgCount(t, e.pool, e.w.convID)
	if _, err := e.sendKey(e.w.a, "多い", tKey(), ids); !errors.Is(err, ErrTooManyAttachments) {
		t.Fatalf("11 個: err = %v、ほしいのは ErrTooManyAttachments", err)
	}
	if tMsgCount(t, e.pool, e.w.convID) != before {
		t.Errorf("断ったのにメッセージが入った")
	}
	for _, id := range ids {
		if e.msgOf(t, id) != nil {
			t.Errorf("断ったのに添付 %d が付いた", id)
		}
	}
	m := e.send(t, e.w.a, "10 個", ids[:10]...)
	if len(m.Attachments) != 10 {
		t.Errorf("10 個のメッセージの添付 = %d 個", len(m.Attachments))
	}
}

// =====================================================================
// ウ 片づけと送信
// =====================================================================

// ウ 15：24 時間たって片づけで消えた添付で送ると断られる。消えた行のファイルの名前は待ち行列に入る。
func TestAttachSendAfterCleanup(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	key := e.objKey(t, a.ID)
	e.age(t, a.ID, 25)
	if n := e.mustDrainUnsent(t, context.Background(), a.ID); n < 1 {
		t.Fatalf("CleanupUnsent が消した数 = %d", n)
	}
	if e.exists(t, a.ID) {
		t.Fatal("25 時間たった送っていない添付が消えていない")
	}
	if !e.queued(t, key) {
		t.Errorf("消した添付のファイルの名前が待ち行列にない")
	}
	_, err := e.sendKey(e.w.a, "遅かった", tKey(), []int64{a.ID})
	e.wantUnavailable(t, "片づけのあとの送信", err, a.ID)
	if tMsgCount(t, e.pool, e.w.convID) != 0 {
		t.Errorf("断られたのにメッセージが入った")
	}
	e.waited(t, key)
	e.mustDrainDeletions(t, context.Background(), key)
	if _, ok := e.store.Get(key); ok {
		t.Errorf("片づけのあとも、置き場にファイルが残っている")
	}
}

// ウ 16（送信が先）：送ったあとの添付は、24 時間をこえていても片づけで消えない（ファイルも待ち行列に入らない）。
func TestAttachCleanupLeavesSent(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "付ける", a.ID)
	e.age(t, a.ID, 48)
	e.mustDrainUnsent(t, context.Background(), a.ID)
	if !e.exists(t, a.ID) || e.queued(t, e.objKey(t, a.ID)) {
		t.Errorf("送ったあとの添付が片づけで消えた・待ち行列に入った")
	}
	if got, err := e.svc.Get(context.Background(), e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil || len(got.Attachments) != 1 {
		t.Errorf("メッセージの添付 = %+v %v", got.Attachments, err)
	}
}

// ウ 16（鍵）：送信が添付の行の鍵を持っている間、片づけはその行を飛ばす（待たず、消さない）。送信が終われば次の回で消せる。
func TestAttachCleanupSkipsRowLockedBySend(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	e.age(t, a.ID, 25)
	h := edNewHolder(t, e.pool, `SELECT 1 FROM attachments WHERE id = $1 FOR UPDATE`, a.ID)
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	// 消した数は数えない（ほかのテストの古い行も消すため）。自分の行が残っていることで確かめる。
	if _, err := e.drainUnsent(ctx, a.ID); err != nil {
		t.Fatalf("鍵を持たれた行がある間の CleanupUnsent: %v（待たずに飛ばすはず）", err)
	}
	if !e.exists(t, a.ID) {
		t.Errorf("鍵を持たれた行を、片づけが消した")
	}
	h.rollback(t)
	n, err := e.drainUnsent(context.Background(), a.ID)
	if err != nil || n < 1 || e.exists(t, a.ID) {
		t.Errorf("鍵が外れたあとの CleanupUnsent = %d・%v・行が残っている %v", n, err, e.exists(t, a.ID))
	}
}

type atcSendOut struct {
	sent Sent
	err  error
}

func (e atcEnv) goSend(user int64, ids []int64) chan atcSendOut {
	ch := make(chan atcSendOut, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		s, err := e.svc.SendWithAttachments(ctx, user, e.w.wsID, e.w.convID, 0, "送る", tKey(), ids, MentionInput{})
		ch <- atcSendOut{s, err}
	}()
	return ch
}

// atcStart は、送信を始め、それが h の鍵を待ち始めたのが見えるまで待つ（見方は edHolder と同じ lockorder の決まり）。
// 始める前に、始めてよいかを確かめる（決まり (a)）。送信は h の見張りに足すので、落とすときは返るのを待ってから落とす。
func atcStart(t *testing.T, h *edHolder, e atcEnv, user int64, ids []int64, what string) <-chan atcSendOut {
	t.Helper()
	h.begin(t, what)
	ch := edWatch(h, (<-chan atcSendOut)(e.goSend(user, ids)))
	h.waitSeen(t, what, func() (string, bool) {
		if len(ch) == 0 {
			return "", false
		}
		r := <-ch
		return fmt.Sprintf("err = %v。添付の行に鍵（FOR UPDATE）をかけて読んでいない", r.err), true
	})
	return ch
}

func atcRecv(t *testing.T, ch <-chan atcSendOut, what string) atcSendOut {
	t.Helper()
	select {
	case r := <-ch:
		return r
	case <-testwait.After():
		t.Fatalf("%s: 見切り（合否ではない）まで終わりません", what)
		return atcSendOut{}
	}
}

// ウ 16（片づけが先）：片づけが行の鍵を持っている間に送信が来て、片づけが行を消して確定したら、送信は「使えなくなった添付」で断られる。
func TestAttachSendAfterRowDeletedWhileWaiting(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	key := e.objKey(t, a.ID)
	h := edNewHolder(t, e.pool, `SELECT 1 FROM attachments WHERE id = $1 FOR UPDATE`, a.ID)
	ch := atcStart(t, h, e, e.w.a, []int64{a.ID}, "送信")
	if _, err := h.tx.Exec(context.Background(), `DELETE FROM attachments WHERE id = $1`, a.ID); err != nil {
		t.Fatal(err)
	}
	h.commit(t)
	r := atcRecv(t, ch, "送信")
	e.wantUnavailable(t, "片づけが先", r.err, a.ID)
	if tMsgCount(t, e.pool, e.w.convID) != 0 {
		t.Errorf("「送れなかった」のにメッセージが入った")
	}
	if !e.queued(t, key) {
		t.Errorf("消えた行のファイルの名前が待ち行列にない")
	}
}

// ウ 16（送信が先）：送信が添付の行を待っている間に、鍵を持っていた側が何も変えずに終わったら、送信はそのまま付けられる。
func TestAttachSendWinsWhenLockReleased(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a := e.png(t, e.w.a)
	h := edNewHolder(t, e.pool, `SELECT 1 FROM attachments WHERE id = $1 FOR UPDATE`, a.ID)
	ch := atcStart(t, h, e, e.w.a, []int64{a.ID}, "送信")
	h.rollback(t)
	r := atcRecv(t, ch, "送信")
	if r.err != nil {
		t.Fatalf("送信: %v", r.err)
	}
	if m := e.msgOf(t, a.ID); m == nil || *m != r.sent.Message.ID {
		t.Errorf("添付の message_id = %v、メッセージ %d に付くはず", m, r.sent.Message.ID)
	}
	if e.queued(t, e.objKey(t, a.ID)) {
		t.Errorf("送れたのに、添付のファイルが消す待ち行列に入っている")
	}
}

// ウ 16（同時）：期限切れの添付への送信と片づけを、同時に何度も動かす。どちらが先でも、
// 「送れたのに添付がない」「消したのにメッセージに付いた」にならない。
func TestAttachSendCleanupRace(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	// 先に、たまっている古い行（前の回の残り）を片づけておく。同時に動かす片づけは 1 回だけなので、古い行が
	// 500 個より多く先に並んでいると、自分の行（25 時間前）まで届かない。片づけたあとに 24 時間をこえる行は、
	// 自分の行より新しいので、自分の行が先に取られる（古い順に取る）。25 時間前より古い行を作るのは、
	// 鍵（lockQueue）を持つテストだけなので、この間には増えない。
	e.mustDrainUnsent(t, context.Background())
	sent, refused := 0, 0
	for round := 0; round < 25; round++ {
		a := e.png(t, e.w.a)
		key := e.objKey(t, a.ID)
		e.age(t, a.ID, 25)
		beforeMsgs := tMsgCount(t, e.pool, e.w.convID)
		start := make(chan struct{})
		var wg sync.WaitGroup
		var r atcSendOut
		var cerr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			r.sent, r.err = e.sendKey(e.w.a, "競争", tKey(), []int64{a.ID})
		}()
		go func() {
			defer wg.Done()
			<-start
			_, cerr = e.svc.CleanupUnsent(context.Background(), 24*time.Hour)
		}()
		close(start)
		wg.Wait()
		if cerr != nil {
			t.Fatalf("%d 回目: CleanupUnsent: %v", round, cerr)
		}
		if r.err == nil {
			sent++
			if !e.exists(t, a.ID) {
				t.Errorf("%d 回目: 送れたのに添付の行がない", round)
				continue
			}
			if m := e.msgOf(t, a.ID); m == nil || *m != r.sent.Message.ID {
				t.Errorf("%d 回目: 送れたのに添付が付いていない", round)
			}
			if e.queued(t, key) {
				t.Errorf("%d 回目: メッセージに付いた添付のファイルが、消す待ち行列に入った", round)
			}
			if len(r.sent.Message.Attachments) != 1 {
				t.Errorf("%d 回目: 返事の添付が %d 個", round, len(r.sent.Message.Attachments))
			}
		} else {
			refused++
			e.wantUnavailable(t, "送れなかった回", r.err, a.ID)
			if e.exists(t, a.ID) {
				t.Errorf("%d 回目: 送れなかったのに行が残っている（片づけが消したはず）", round)
			}
			if !e.queued(t, key) {
				t.Errorf("%d 回目: 消えた行のファイルの名前が待ち行列にない", round)
			}
			if got := tMsgCount(t, e.pool, e.w.convID); got != beforeMsgs {
				t.Errorf("%d 回目: 送れなかったのにメッセージが増えた", round)
			}
		}
	}
	t.Logf("送れた %d 回・断られた %d 回", sent, refused)
}

// =====================================================================
// エ 見る
// =====================================================================

type atcViewers struct {
	member, kicked, left, nonMember, outsider int64
}

// atcMakeViewers は、メンバー（会話に入っている）・キック済み・やめた・ワークスペースにいるが会話に入っていない人・ほかのワークスペースの人を作る。
func (e atcEnv) viewers(t *testing.T) atcViewers {
	t.Helper()
	ctx := context.Background()
	var v atcViewers
	for _, p := range []*int64{&v.member, &v.kicked, &v.left} {
		u := tNewUser(t, e.pool)
		tJoinWorkspace(t, e.pool, e.w.wsID, u)
		tJoinConversation(t, e.pool, e.w.convID, u)
		*p = u
	}
	if _, err := e.ws.Kick(ctx, e.w.ownerID, e.w.wsID, v.kicked, tKey()); err != nil {
		t.Fatal(err)
	}
	if _, err := e.ws.Leave(ctx, v.left, e.w.wsID, tKey()); err != nil {
		t.Fatal(err)
	}
	v.nonMember = tNewUser(t, e.pool)
	tJoinWorkspace(t, e.pool, e.w.wsID, v.nonMember)
	v.outsider = tNewUser(t, e.pool)
	return v
}

// エ 22・23・送る前の添付：読める人（会話に入っている人。入っていないパブリックチャンネルのメンバーも）だけが見られ、中身が読める。
// 読めない人（入っていないプライベート・ほかのワークスペースの人・キックされた・やめた）・ない番号は ErrAttachmentNotFound。
func TestAttachOpenWhoCanSee(t *testing.T) {
	for _, public := range []bool{false, true} {
		name := "プライベート"
		if public {
			name = "パブリック"
		}
		t.Run(name, func(t *testing.T) {
			e := atcNew(t, public)
			v := e.viewers(t)
			data := atcPNG(9, 7)
			a := e.up(t, e.w.a, "see.png", data)
			m := e.send(t, e.w.a, "見て", a.ID)
			if len(m.Attachments) != 1 {
				t.Fatal("添付が付いていない")
			}
			for _, ok := range []struct {
				name string
				user int64
			}{{"書いた人", e.w.a}, {"会話に入っているほかの人", e.w.b}, {"オーナー", e.w.ownerID}, {"あとから入った人", v.member}} {
				got, err := e.open(ok.user, a.ID)
				if err != nil {
					t.Errorf("%s: %v（見られるはず）", ok.name, err)
					continue
				}
				stored, _ := e.store.Get(e.objKey(t, a.ID))
				if !bytes.Equal(got, stored) {
					t.Errorf("%s: 読めた中身が置き場のものと違う", ok.name)
				}
			}
			// 23：入っていないパブリックチャンネルは、ワークスペースのメンバーなら見られる。プライベートは見られない。
			_, err := e.open(v.nonMember, a.ID)
			if public && err != nil {
				t.Errorf("入っていないパブリックチャンネルのメンバー: %v（見られるはず）", err)
			}
			if !public && !errors.Is(err, ErrAttachmentNotFound) {
				t.Errorf("入っていないプライベートのメンバー: err = %v、ほしいのは ErrAttachmentNotFound", err)
			}
			// 22
			for _, ng := range []struct {
				name string
				user int64
			}{{"ほかのワークスペースの人", v.outsider}, {"キックされた人", v.kicked}, {"やめた人", v.left}} {
				if _, err := e.open(ng.user, a.ID); !errors.Is(err, ErrAttachmentNotFound) {
					t.Errorf("%s: err = %v、ほしいのは ErrAttachmentNotFound", ng.name, err)
				}
			}
			if _, err := e.open(e.w.a, 987654321); !errors.Is(err, ErrAttachmentNotFound) {
				t.Errorf("ない番号: err = %v", err)
			}
		})
	}
}

// エ（送る前）：送る前の添付は、アップロードした本人だけが見られる（同じ会話の人でも見られない）。送ると、読める人に見える。
func TestAttachOpenUnsentOnlyUploader(t *testing.T) {
	e := atcNew(t, true)
	a := e.png(t, e.w.a)
	if _, err := e.open(e.w.a, a.ID); err != nil {
		t.Errorf("アップロードした本人: %v", err)
	}
	for name, u := range map[string]int64{"同じ会話の人": e.w.b, "オーナー": e.w.ownerID} {
		if _, err := e.open(u, a.ID); !errors.Is(err, ErrAttachmentNotFound) {
			t.Errorf("%s: err = %v、送る前の添付は本人以外には見つからないはず", name, err)
		}
	}
	e.send(t, e.w.a, "送る", a.ID)
	if _, err := e.open(e.w.b, a.ID); err != nil {
		t.Errorf("送ったあとの同じ会話の人: %v", err)
	}
}

// エ（消したあと）：消したメッセージの添付・消したチャンネルの添付は、見られない。
func TestAttachOpenAfterDeletes(t *testing.T) {
	e := atcNew(t, false)
	a := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "消す", a.ID)
	if _, err := e.svc.Delete(context.Background(), e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil {
		t.Fatal(err)
	}
	for name, u := range map[string]int64{"書いた人": e.w.a, "ほかの人": e.w.b} {
		if _, err := e.open(u, a.ID); !errors.Is(err, ErrAttachmentNotFound) {
			t.Errorf("消したメッセージの添付（%s）: err = %v", name, err)
		}
	}
	// 消したメッセージ（返信が残っている親）の添付も見られない。
	p := e.png(t, e.w.a)
	parent := e.send(t, e.w.a, "親", p.ID)
	if _, err := e.svc.SendWithAttachments(context.Background(), e.w.b, e.w.wsID, e.w.convID, parent.ID, "返信", tKey(), nil, MentionInput{}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Delete(context.Background(), e.w.a, e.w.wsID, e.w.convID, parent.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.open(e.w.b, p.ID); !errors.Is(err, ErrAttachmentNotFound) {
		t.Errorf("返信が残る親の添付: err = %v、消えているはず", err)
	}
	// チャンネルを消したあと。
	c := e.png(t, e.w.a)
	e.send(t, e.w.a, "もう一つ", c.ID)
	if _, err := channel.NewService(e.pool).Delete(context.Background(), e.w.ownerID, e.w.wsID, e.w.convID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.open(e.w.b, c.ID); !errors.Is(err, ErrAttachmentNotFound) {
		t.Errorf("消したチャンネルの添付: err = %v", err)
	}
}

// エ 24：置き場が止まっていると、見るのが失敗する（ErrStorage。「見つかりません」ではない）。直れば見られる。
func TestAttachOpenStoreDown(t *testing.T) {
	e := atcNew(t, false)
	a := e.png(t, e.w.a)
	e.send(t, e.w.a, "見る", a.ID)
	e.store.SetFail(false, true, false)
	_, err := e.open(e.w.b, a.ID)
	if !errors.Is(err, ErrStorage) {
		t.Errorf("置き場が止まっている: err = %v、ほしいのは ErrStorage", err)
	}
	e.store.SetFail(false, false, false)
	if _, err := e.open(e.w.b, a.ID); err != nil {
		t.Errorf("直ったあと: %v", err)
	}
}

// エ 21：OpenAttachment が返す Object は、途中から読める（Seek で途中へ飛べる）。
func TestAttachOpenSeekable(t *testing.T) {
	e := atcNew(t, false)
	data := atcMP4(500)
	a := e.up(t, e.w.a, "v.mp4", data)
	e.send(t, e.w.a, "動画", a.ID)
	f, err := e.svc.OpenAttachment(context.Background(), e.w.b, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Object.Close()
	if _, err := f.Object.Seek(100, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 20)
	if _, err := io.ReadFull(f.Object, buf); err != nil || !bytes.Equal(buf, data[100:120]) {
		t.Errorf("途中から読んだ中身が合わない: %v", err)
	}
}

// =====================================================================
// オ 編集
// =====================================================================

// オ 26：編集で添付を足す・外す・両方。外したものは行が消え、file_deletions に名前が入る。（編集済み）が付き、版が進む。
func TestAttachEditAddRemove(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID, a2.ID)
	k1, k2 := e.objKey(t, a1.ID), e.objKey(t, a2.ID)

	// 足すだけ（本文は同じ）：添付が変わったので、変わった扱い。
	a3 := e.png(t, e.w.a)
	got := e.mustEdit(t, e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID, a2.ID, a3.ID)
	if !got.Changed || got.Message.EditedAt == nil || !atcSameIDs(atcMsgIDs(got.Message), a1.ID, a2.ID, a3.ID) {
		t.Fatalf("足す: %+v", got)
	}
	if got.Message.ChangeSeq <= m.ChangeSeq || got.Message.ChangeSeq != int64(edLastChange(t, e.pool, e.w.convID)) {
		t.Errorf("足す: ChangeSeq = %d・last_change = %d", got.Message.ChangeSeq, edLastChange(t, e.pool, e.w.convID))
	}
	if b := e.bodyChangeSeq(t, m.ID); b != got.Message.ChangeSeq {
		t.Errorf("足す: body_change_seq = %d、ChangeSeq = %d（添付が変わったときも本文の版を進める）", b, got.Message.ChangeSeq)
	}
	if e.attached(t, m.ID)[0] != a1.ID || len(e.attached(t, m.ID)) != 3 {
		t.Errorf("足したあとの行 = %v", e.attached(t, m.ID))
	}

	// 外すだけ：行が消え、名前が待ち行列に入る。
	got = e.mustEdit(t, e.w.a, m.ID, "本文", got.Message.ChangeSeq, a1.ID, a3.ID)
	if !got.Changed || !atcSameIDs(atcMsgIDs(got.Message), a1.ID, a3.ID) {
		t.Fatalf("外す: %+v", got)
	}
	if e.exists(t, a2.ID) || !e.queued(t, k2) {
		t.Errorf("外した a2：行が残っている %v・待ち行列にある %v", e.exists(t, a2.ID), e.queued(t, k2))
	}
	if !e.exists(t, a1.ID) || e.queued(t, k1) {
		t.Errorf("残した a1 が消えた・待ち行列に入った")
	}

	// 両方（本文も変える）。
	a4 := e.png(t, e.w.a)
	k3 := e.objKey(t, a3.ID)
	last := got.Message.ChangeSeq
	got = e.mustEdit(t, e.w.a, m.ID, "新しい本文", last, a1.ID, a4.ID)
	if !got.Changed || got.Message.Body != "新しい本文" || !atcSameIDs(atcMsgIDs(got.Message), a1.ID, a4.ID) {
		t.Fatalf("両方: %+v", got)
	}
	if e.exists(t, a3.ID) || !e.queued(t, k3) {
		t.Errorf("外した a3 の行・待ち行列")
	}
	if got.Message.ChangeSeq <= last {
		t.Errorf("版が進んでいない")
	}
	// 読み込みにも反映される。
	one, err := e.svc.Get(ctx, e.w.b, e.w.wsID, e.w.convID, m.ID)
	if err != nil || !atcSameIDs(atcMsgIDs(one), a1.ID, a4.ID) || one.EditedAt == nil {
		t.Errorf("読み込み = %v・%v", atcMsgIDs(one), err)
	}
	// Changes にも、直したメッセージが添付つきで出る。
	page, err := e.svc.Changes(ctx, e.w.b, e.w.wsID, e.w.convID, last)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, pm := range page.Messages {
		if pm.ID == m.ID {
			found = true
			if !atcSameIDs(atcMsgIDs(pm), a1.ID, a4.ID) {
				t.Errorf("Changes の添付 = %v", atcMsgIDs(pm))
			}
		}
	}
	if !found {
		t.Errorf("Changes に直したメッセージが出ない")
	}
	// 片づけ：待ち行列の名前が置き場から消える。
	e.waited(t, k2, k3)
	e.mustDrainDeletions(t, ctx, k2, k3)
	for _, k := range []string{k2, k3} {
		if _, ok := e.store.Get(k); ok {
			t.Errorf("外した添付のファイル %s が置き場に残っている", k)
		}
	}
	if _, ok := e.store.Get(k1); !ok {
		t.Errorf("残した添付のファイルが置き場から消えた")
	}
}

// オ 27：足したあとの合計が 11 個になる編集は ErrTooManyAttachments。何も変わらない。10 個ちょうどは通る。
func TestAttachEditTooMany(t *testing.T) {
	e := atcNew(t, false)
	as := e.pngs(t, e.w.a, 10)
	m := e.send(t, e.w.a, "10 個", atcIDs(as)...)
	extra := e.png(t, e.w.a)
	last := edLastChange(t, e.pool, e.w.convID)
	_, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, append(atcIDs(as), extra.ID)...)
	if !errors.Is(err, ErrTooManyAttachments) {
		t.Fatalf("11 個: err = %v、ほしいのは ErrTooManyAttachments", err)
	}
	if e.msgOf(t, extra.ID) != nil || len(e.attached(t, m.ID)) != 10 {
		t.Errorf("断ったのに添付が変わった")
	}
	if edLastChange(t, e.pool, e.w.convID) != last {
		t.Errorf("断ったのに last_change が進んだ")
	}
	// 1 つ外して 1 つ足せば、10 個ちょうどで通る。
	ids := append(atcIDs(as)[1:], extra.ID)
	got := e.mustEdit(t, e.w.a, m.ID, "本文", m.ChangeSeq, ids...)
	if !got.Changed || len(got.Message.Attachments) != 10 {
		t.Errorf("10 個ちょうど: %+v", got)
	}
}

// オ 26（足す添付の確かめ）：足す添付は、送信と同じ確かめを通る。使えないものが入っていたら断り、外す予定だったものも外れない。
func TestAttachEditAddUnavailable(t *testing.T) {
	e := atcNew(t, false)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)
	other := e.png(t, e.w.b)
	elsewhereMsg := e.send(t, e.w.b, "ほかのメッセージ", e.png(t, e.w.b).ID)
	taken := elsewhereMsg.Attachments[0]
	last := edLastChange(t, e.pool, e.w.convID)
	for _, c := range []struct {
		name string
		bad  []int64
	}{
		{"ほかの人の添付", []int64{other.ID}},
		{"別のメッセージに付いた添付", []int64{taken.ID}},
		{"ない番号", []int64{987654323}},
	} {
		_, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, append([]int64{}, c.bad...)...) // a1 を外して、使えない添付を足す
		e.wantUnavailable(t, c.name, err, c.bad...)
		if !e.exists(t, a1.ID) || e.msgOf(t, a1.ID) == nil || *e.msgOf(t, a1.ID) != m.ID {
			t.Errorf("%s: 断ったのに a1 が外れた", c.name)
		}
		if edLastChange(t, e.pool, e.w.convID) != last {
			t.Errorf("%s: 断ったのに last_change が進んだ", c.name)
		}
	}
	if m2 := e.msgOf(t, taken.ID); m2 == nil || *m2 != elsewhereMsg.ID {
		t.Errorf("別のメッセージの添付が奪われた")
	}
}

// オ 28：本文も添付もない形にはできない（ValidationError。何も変わらない）。本文を空にしても添付が残れば保存できる。
func TestAttachEditEmptyForms(t *testing.T) {
	e := atcNew(t, false)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)
	last := edLastChange(t, e.pool, e.w.convID)

	for _, body := range []string{"", "  \r\n "} {
		_, err := e.edit(e.w.a, m.ID, body, m.ChangeSeq)
		tWantValidation(t, err, wantMsgEmpty)
	}
	if !e.exists(t, a1.ID) || edLastChange(t, e.pool, e.w.convID) != last {
		t.Errorf("断ったのに、添付が外れた・版が進んだ")
	}
	got := e.mustEdit(t, e.w.a, m.ID, "", m.ChangeSeq, a1.ID)
	if !got.Changed || got.Message.Body != "" || len(got.Message.Attachments) != 1 {
		t.Errorf("本文を空にして添付を残す: %+v", got)
	}
	// 添付だけのメッセージに本文を足して、添付を全部外す。
	got = e.mustEdit(t, e.w.a, m.ID, "本文だけ", got.Message.ChangeSeq)
	if !got.Changed || got.Message.Body != "本文だけ" || len(got.Message.Attachments) != 0 || got.Message.Attachments == nil {
		t.Errorf("添付を全部外す: %+v", got)
	}
	if e.exists(t, a1.ID) {
		t.Errorf("外した添付の行が残っている")
	}
	// 本文が空・添付なしの形は、添付だけのメッセージからも作れない。
	a2 := e.png(t, e.w.a)
	m2 := e.send(t, e.w.a, "", a2.ID)
	if _, err := e.edit(e.w.a, m2.ID, " ", m2.ChangeSeq); err == nil {
		t.Errorf("添付だけのメッセージを、本文も添付もない形に編集できた")
	}
	if !e.exists(t, a2.ID) {
		t.Errorf("断ったのに添付が外れた")
	}
}

// オ 29：編集の「キャンセル」（足しかけた添付を RemoveUnsent で外す）で、足しかけたものだけが消え、今付いているものは残る。
func TestAttachEditCancelRemovesAddedOnly(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)
	added := e.png(t, e.w.a)
	k := e.objKey(t, added.ID)
	if err := e.svc.RemoveUnsent(context.Background(), e.w.a, added.ID); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, added.ID) || !e.queued(t, k) {
		t.Errorf("足しかけた添付：行が残っている %v・待ち行列にある %v", e.exists(t, added.ID), e.queued(t, k))
	}
	if !e.exists(t, a1.ID) || e.queued(t, e.objKey(t, a1.ID)) {
		t.Errorf("今付いている添付が消えた")
	}
	// 消えた添付を足そうとした保存は、使えなくなった添付で断られる。
	_, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID, added.ID)
	e.wantUnavailable(t, "キャンセル後の保存", err, added.ID)
}

// オ 30：ほかの画面で添付を変えたあとに、古い版で保存すると EditConflictError（本文が同じでも）。
// 同じ保存をもう一度押した（同じ版・同じ組）のは、成功で何も変えない。
func TestAttachEditStaleVersion(t *testing.T) {
	e := atcNew(t, false)
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)

	// タブ 1：a2 を足して保存。
	first := e.mustEdit(t, e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID, a2.ID)
	if !first.Changed {
		t.Fatal("1 回目が変わっていない")
	}
	last := edLastChange(t, e.pool, e.w.convID)
	// タブ 2：古い版（0）・本文は同じ・古い組（a1 だけ）で保存。
	_, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID)
	var ce *EditConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("古い版・同じ本文・古い組: err = %v、ほしいのは *EditConflictError", err)
	}
	if len(e.attached(t, m.ID)) != 2 || edLastChange(t, e.pool, e.w.convID) != last {
		t.Errorf("断ったのに、添付が変わった・版が進んだ")
	}
	// 古い版で、本文も変えて、添付をもっと外そうとしても断る。
	if _, err := e.edit(e.w.a, m.ID, "別の本文", m.ChangeSeq); !errors.As(err, &ce) {
		t.Errorf("古い版・別の本文: err = %v", err)
	}
	if len(e.attached(t, m.ID)) != 2 {
		t.Errorf("断ったのに添付が外れた")
	}
	// 2 回押し：同じ版・同じ組・同じ本文を、もう一度送る → 成功で何も変えない。
	again, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID, a2.ID)
	if err != nil {
		t.Fatalf("同じ保存の 2 回押し: %v", err)
	}
	if again.Changed || edLastChange(t, e.pool, e.w.convID) != last {
		t.Errorf("2 回押し: Changed = %v・last_change が進んだ", again.Changed)
	}
	// 今の版で保存すれば通る。
	if _, err := e.edit(e.w.a, m.ID, "本文", first.Message.ChangeSeq, a1.ID); err != nil {
		t.Errorf("今の版: %v", err)
	}
}

// オ Q-99：本文も添付の組も今と同じなら、何も変えない（Changed が false・（編集済み）を付けない・版も進めない）。組の並びはちがっていてもよい。
func TestAttachEditNoChange(t *testing.T) {
	e := atcNew(t, false)
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID, a2.ID)
	last := edLastChange(t, e.pool, e.w.convID)
	for _, ids := range [][]int64{{a1.ID, a2.ID}, {a2.ID, a1.ID}} {
		got := e.mustEdit(t, e.w.a, m.ID, "本文", m.ChangeSeq, ids...)
		if got.Changed || got.Message.EditedAt != nil {
			t.Errorf("同じ内容の保存: Changed = %v・EditedAt = %v", got.Changed, got.Message.EditedAt)
		}
		if edLastChange(t, e.pool, e.w.convID) != last || got.Message.ChangeSeq != m.ChangeSeq {
			t.Errorf("同じ内容の保存で、版が進んだ")
		}
		if len(e.attached(t, m.ID)) != 2 {
			t.Errorf("添付が変わった")
		}
	}
}

// オ 31：編集中にメッセージが消されたら ErrMessageDeleted。足そうとした添付は付かないまま（送っていない状態で残る）。
func TestAttachEditAfterDelete(t *testing.T) {
	e := atcNew(t, false)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)
	add := e.png(t, e.w.a)
	if _, err := e.svc.Delete(context.Background(), e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil {
		t.Fatal(err)
	}
	_, err := e.edit(e.w.a, m.ID, "本文", m.ChangeSeq, a1.ID, add.ID)
	if !errors.Is(err, ErrMessageDeleted) {
		t.Fatalf("消えたメッセージの編集: err = %v、ほしいのは ErrMessageDeleted", err)
	}
	if !e.exists(t, add.ID) || e.msgOf(t, add.ID) != nil {
		t.Errorf("足そうとした添付が、消えた・付いた")
	}
	if e.exists(t, a1.ID) {
		t.Errorf("消したメッセージの添付が復活した")
	}
}

// オ（編集できる人）：ほかの人のメッセージの添付は、編集では外せない・足せない（既存の ErrNotAllowed 相当）。
func TestAttachEditByOthers(t *testing.T) {
	e := atcNew(t, false)
	a1 := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "本文", a1.ID)
	_, err := e.edit(e.w.b, m.ID, "本文", m.ChangeSeq)
	if err == nil {
		t.Errorf("ほかの人が、添付を全部外す編集ができた")
	}
	if !e.exists(t, a1.ID) || len(e.attached(t, m.ID)) != 1 {
		t.Errorf("ほかの人の編集で添付が外れた")
	}
}

// =====================================================================
// カ 消す・片づける
// =====================================================================

// カ 32：メッセージを消すと、添付の行が消え、ファイルの名前が待ち行列に入る（返信が残る親も）。送っていない別の添付は消えない。
func TestAttachDeleteMessage(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	unsent := e.png(t, e.w.a)
	m := e.send(t, e.w.a, "消す", a1.ID, a2.ID)
	k1, k2 := e.objKey(t, a1.ID), e.objKey(t, a2.ID)
	if _, err := e.svc.Delete(ctx, e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{a1.ID, a2.ID} {
		if e.exists(t, id) {
			t.Errorf("添付 %d の行が残っている", id)
		}
	}
	if !e.queued(t, k1) || !e.queued(t, k2) {
		t.Errorf("待ち行列に名前がない：%v・%v", e.queued(t, k1), e.queued(t, k2))
	}
	if !e.exists(t, unsent.ID) {
		t.Errorf("送っていない別の添付まで消えた")
	}
	got, err := e.svc.Get(ctx, e.w.a, e.w.wsID, e.w.convID, m.ID)
	if err != nil || !got.Deleted || len(got.Attachments) != 0 {
		t.Errorf("消したあとの読み込み = %+v %v", got, err)
	}
	// 2 回目の削除（2 回押し）は、成功のまま。
	if _, err := e.svc.Delete(ctx, e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil {
		t.Errorf("2 回目の削除: %v", err)
	}
	// 片づけで、置き場から消える。
	e.waited(t, k1, k2)
	e.mustDrainDeletions(t, ctx, k1, k2)
	for _, k := range []string{k1, k2} {
		if _, ok := e.store.Get(k); ok {
			t.Errorf("置き場にファイル %s が残っている", k)
		}
	}
}

// カ 32：スレッドの返信を消すと、その添付も消える。親の添付は残る。
func TestAttachDeleteReply(t *testing.T) {
	e := atcNew(t, false)
	pa := e.png(t, e.w.a)
	parent := e.send(t, e.w.a, "親", pa.ID)
	ra := e.png(t, e.w.b)
	rs, err := e.svc.SendWithAttachments(context.Background(), e.w.b, e.w.wsID, e.w.convID, parent.ID, "", tKey(), []int64{ra.ID}, MentionInput{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.Delete(context.Background(), e.w.b, e.w.wsID, e.w.convID, rs.Message.ID); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, ra.ID) || !e.exists(t, pa.ID) {
		t.Errorf("返信の添付が残る %v・親の添付が消えた %v", e.exists(t, ra.ID), !e.exists(t, pa.ID))
	}
}

// カ 33：チャンネルを消すと、送った添付も送っていない添付も（その会話にアップロードした分すべて）消え、名前が待ち行列に入る。
// ほかの会話の添付は消えない。
func TestAttachDeleteChannel(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	sentA := e.png(t, e.w.a)
	e.send(t, e.w.a, "送った", sentA.ID)
	unsentA, unsentB := e.png(t, e.w.a), e.png(t, e.w.b)
	// 返信の添付も。
	parent := e.send(t, e.w.a, "親")
	replyAtt := e.png(t, e.w.b)
	if _, err := e.svc.SendWithAttachments(ctx, e.w.b, e.w.wsID, e.w.convID, parent.ID, "", tKey(), []int64{replyAtt.ID}, MentionInput{}); err != nil {
		t.Fatal(err)
	}
	// ほかの会話。
	other := tAddChannel(t, e.pool, e.w.wsID)
	tJoinConversation(t, e.pool, other, e.w.a)
	keep, err := e.upIn(e.w.a, other, "keep.png", atcPNG(4, 4), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	mine := []Attachment{sentA, unsentA, unsentB, replyAtt}
	keys := map[int64]string{}
	for _, a := range mine {
		keys[a.ID] = e.objKey(t, a.ID)
	}
	if _, err := channel.NewService(e.pool).Delete(ctx, e.w.ownerID, e.w.wsID, e.w.convID); err != nil {
		t.Fatal(err)
	}
	for _, a := range mine {
		if e.exists(t, a.ID) {
			t.Errorf("添付 %d（%s）の行が残っている", a.ID, a.FileName)
		}
		if !e.queued(t, keys[a.ID]) {
			t.Errorf("添付 %d の名前が待ち行列にない", a.ID)
		}
	}
	if n := e.rowsInConv(t, e.w.convID); n != 0 {
		t.Errorf("その会話の添付の行が %d 個残っている", n)
	}
	if !e.exists(t, keep.ID) || e.queued(t, e.objKey(t, keep.ID)) {
		t.Errorf("ほかの会話の添付が消えた・待ち行列に入った")
	}
	mineKeys := make([]string, 0, len(keys))
	for _, k := range keys {
		mineKeys = append(mineKeys, k)
	}
	e.waited(t, mineKeys...)
	e.mustDrainDeletions(t, ctx, mineKeys...)
	for _, a := range mine {
		if _, ok := e.store.Get(keys[a.ID]); ok {
			t.Errorf("置き場に添付 %d のファイルが残っている", a.ID)
		}
	}
	if _, ok := e.store.Get(e.objKey(t, keep.ID)); !ok {
		t.Errorf("ほかの会話のファイルが消えた")
	}
	// 2 回目の削除（2 回押し）は成功のまま。
	if _, err := channel.NewService(e.pool).Delete(ctx, e.w.ownerID, e.w.wsID, e.w.convID); err != nil {
		t.Errorf("2 回目の削除: %v", err)
	}
}

// カ 34：置き場が止まっていると、ProcessFileDeletions は名前を待ち行列に残す（ファイルも残る）。直れば次の回に消える。
func TestAttachProcessStoreDown(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	a1, a2 := e.png(t, e.w.a), e.png(t, e.w.a)
	m := e.send(t, e.w.a, "消す", a1.ID, a2.ID)
	k1, k2 := e.objKey(t, a1.ID), e.objKey(t, a2.ID)
	if _, err := e.svc.Delete(ctx, e.w.a, e.w.wsID, e.w.convID, m.ID); err != nil {
		t.Fatal(err)
	}
	e.store.SetFail(false, false, true)
	// 待ち行列の終わりまで回す（自分の名前を、置き場で消しに行ったことを確かめる）。
	var tried []string
	e.store.BeforeRemove = func(key string) {
		if key == k1 || key == k2 {
			tried = append(tried, key)
		}
	}
	e.waited(t, k1, k2)
	_, _ = e.drainDeletions(ctx, k1, k2)
	e.store.BeforeRemove = nil
	if len(tried) != 2 {
		t.Errorf("置き場が止まっている間に、自分の名前を消しに行っていない（%v）", tried)
	}
	if !e.queued(t, k1) || !e.queued(t, k2) {
		t.Errorf("置き場が止まっているのに、待ち行列から名前が消えた（%v・%v）。次の回に試せない", e.queued(t, k1), e.queued(t, k2))
	}
	if _, ok := e.store.Get(k1); !ok {
		t.Errorf("置き場が止まっているのに、ファイルが消えた")
	}
	e.store.SetFail(false, false, false)
	n, err := e.drainDeletions(ctx, k1, k2)
	if err != nil || n < 2 {
		t.Errorf("直ったあとの ProcessFileDeletions = %d・%v、2 個以上消すはず", n, err)
	}
	if e.queued(t, k1) || e.queued(t, k2) {
		t.Errorf("直ったあとも待ち行列に残っている")
	}
	for _, k := range []string{k1, k2} {
		if _, ok := e.store.Get(k); ok {
			t.Errorf("直ったあとも置き場に %s が残っている", k)
		}
	}
}

// カ 35：25 時間前の送っていない添付は CleanupUnsent で消え、名前が待ち行列に入る。23 時間前のもの・送ったもの（古くても）は消えない。
func TestAttachCleanupUnsent(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	old, young, sent := e.png(t, e.w.a), e.png(t, e.w.a), e.png(t, e.w.a)
	e.send(t, e.w.a, "送った", sent.ID)
	e.age(t, old.ID, 25)
	e.age(t, young.ID, 23)
	e.age(t, sent.ID, 48)
	ko := e.objKey(t, old.ID)
	if n := e.mustDrainUnsent(t, context.Background(), old.ID); n < 1 {
		t.Fatalf("CleanupUnsent が消した数 = %d", n)
	}
	if e.exists(t, old.ID) || !e.queued(t, ko) {
		t.Errorf("25 時間前のもの：行が残っている %v・待ち行列にある %v", e.exists(t, old.ID), e.queued(t, ko))
	}
	if !e.exists(t, young.ID) || e.queued(t, e.objKey(t, young.ID)) {
		t.Errorf("23 時間前のものが消えた")
	}
	if !e.exists(t, sent.ID) || e.queued(t, e.objKey(t, sent.ID)) {
		t.Errorf("送った添付が消えた")
	}
	// 23 時間前のものを数えるぶんは、まだ残っている（送っていない数に入る）。
	if n := tCount(t, e.pool, `SELECT count(*) FROM attachments WHERE uploader_id = $1 AND message_id IS NULL`, e.w.a); n != 1 {
		t.Errorf("送っていない添付 = %d 個、1 個のはず", n)
	}
}

// カ 36：ProcessFileDeletions を何回・同時に動かしても、失敗にならず、二重に数えない（数の合計 = 待ち行列にあった数）。
func TestAttachProcessConcurrent(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	// 数は、自分で入れた名前だけで確かめる（DB 全体の数は、ほかのパッケージのテストが同時に入れる行で変わる）。
	const mine = 300
	prefix := "atc-" + tKey() + "-"
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO file_deletions (object_key, locked_until) SELECT $1 || g, NULL FROM generate_series(1, $2::int) g`, prefix, mine); err != nil {
		t.Fatal(err)
	}
	const workers = 4
	totals := make([]int, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			for round := 0; round < 100; round++ {
				n, err := e.svc.ProcessFileDeletions(context.Background())
				if err != nil {
					errs[i] = err
					return
				}
				if n == 0 {
					return
				}
				totals[i] += n
			}
		}(i)
	}
	close(start)
	wg.Wait()
	sum := 0
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Errorf("%d 番目の呼び出しが失敗: %v", i, errs[i])
		}
		sum += totals[i]
	}
	if after := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE starts_with(object_key, $1)`, prefix); after != 0 {
		t.Errorf("待ち行列に自分の名前が %d 個残っている", after)
	}
	// 二重に数えない：置き場で消した回数（同じ名前を 2 回消していない）と、数えた合計がそろう。
	removed := map[string]int{}
	for _, k := range e.store.Removed {
		removed[k]++
	}
	own := 0
	for k, c := range removed {
		// 2 回消したかは、自分の名前だけで見る（ほかのテストは、同じ名前を途中でもう一度入れることがある）。
		if !strings.HasPrefix(k, prefix) {
			continue
		}
		own++
		if c != 1 {
			t.Errorf("%s を置き場で %d 回消した（二重に扱った）", k, c)
		}
	}
	if own != mine {
		t.Errorf("置き場で消した自分の名前 = %d 個、%d 個のはず（数え落とした）", own, mine)
	}
	// 合計には、ほかのテストの名前も入るので、ちょうどの数とは比べない。
	// 少なすぎ：自分の名前だけで mine 個あった。多すぎ：待ち行列から外した数は、置き場で消した回数をこえない
	// （消せた行だけを外すため。ほかのテストの名前が混ざっても成り立つ）。
	if sum < mine {
		t.Errorf("数えた合計 = %d、自分の名前だけで %d 個あった（数え落とした）", sum, mine)
	}
	if sum > len(e.store.Removed) {
		t.Errorf("数えた合計 = %d、置き場で消した回数 = %d（多く数えた）", sum, len(e.store.Removed))
	}
}

// カ 36（鍵）：ほかが鍵を持っている待ち行列の行は飛ばす（待たず、消さず、失敗にしない）。鍵が外れたら次の回で消える。
func TestAttachProcessSkipsLockedRows(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	k1, k2 := "atc-lock-"+tKey(), "atc-lock-"+tKey()
	for _, k := range []string{k1, k2} {
		if _, err := e.pool.Exec(context.Background(), `INSERT INTO file_deletions (object_key, locked_until) VALUES ($1, NULL)`, k); err != nil {
			t.Fatal(err)
		}
	}
	h := edNewHolder(t, e.pool, `SELECT 1 FROM file_deletions WHERE object_key = ANY($1) FOR UPDATE`, []string{k1, k2})
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	// 待ち行列の終わりまで回す（自分の行の順番が来ても、飛ばすことを確かめる）。
	if _, err := e.drainDeletions(ctx, k1, k2); err != nil {
		t.Fatalf("鍵を持たれた行がある間: %v（飛ばして成功のはず）", err)
	}
	if !e.queued(t, k1) || !e.queued(t, k2) {
		t.Errorf("鍵を持たれた行が消えた")
	}
	for _, r := range e.store.Removed {
		if r == k1 || r == k2 {
			t.Errorf("鍵を持たれた行のファイルを、置き場から消しに行った")
		}
	}
	h.rollback(t)
	e.mustDrainDeletions(t, context.Background(), k1, k2)
	if e.queued(t, k1) || e.queued(t, k2) {
		t.Errorf("鍵が外れたあとも残っている")
	}
}

// カ（RemoveUnsent）：自分の送っていない添付だけを消す。送った添付・ほかの人の添付・ない番号には何もせず、いつも成功する（2 回目も）。
func TestAttachRemoveUnsent(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	mine := e.png(t, e.w.a)
	sent := e.png(t, e.w.a)
	e.send(t, e.w.a, "送った", sent.ID)
	theirs := e.png(t, e.w.b)
	km := e.objKey(t, mine.ID)

	if err := e.svc.RemoveUnsent(ctx, e.w.a, mine.ID); err != nil {
		t.Fatal(err)
	}
	if e.exists(t, mine.ID) || !e.queued(t, km) {
		t.Errorf("自分の送っていない添付：行が残る %v・待ち行列にある %v", e.exists(t, mine.ID), e.queued(t, km))
	}
	if err := e.svc.RemoveUnsent(ctx, e.w.a, mine.ID); err != nil {
		t.Errorf("2 回目: %v（いつも成功のはず）", err)
	}
	if err := e.svc.RemoveUnsent(ctx, e.w.a, sent.ID); err != nil {
		t.Errorf("送った添付: %v", err)
	}
	if !e.exists(t, sent.ID) || e.msgOf(t, sent.ID) == nil {
		t.Errorf("送った添付が外れた")
	}
	if err := e.svc.RemoveUnsent(ctx, e.w.a, theirs.ID); err != nil {
		t.Errorf("ほかの人の添付: %v", err)
	}
	if !e.exists(t, theirs.ID) {
		t.Errorf("ほかの人の添付が消えた")
	}
	if err := e.svc.RemoveUnsent(ctx, e.w.a, 987654324); err != nil {
		t.Errorf("ない番号: %v", err)
	}
}

// =====================================================================
// キ キック・やめた
// =====================================================================

// キ 38・39：キックされた・やめた人は、アップロードも送信もできず、その会話の添付（自分の送っていない分も）を見られない。
// その人が前に送った添付は、残った人が今までどおり見られる。送っていなかった添付は、24 時間の片づけで消える。
func TestAttachKickedAndLeft(t *testing.T) {
	for _, state := range []string{"kicked", "left"} {
		t.Run(state, func(t *testing.T) {
			e := atcNew(t, false)
			e.lockQueue(t)
			ctx := context.Background()
			x := tNewUser(t, e.pool)
			tJoinWorkspace(t, e.pool, e.w.wsID, x)
			tJoinConversation(t, e.pool, e.w.convID, x)
			sentAtt := e.png(t, x)
			m := e.send(t, x, "出ていく前に送った", sentAtt.ID)
			unsent := e.png(t, x)
			if state == "kicked" {
				if _, err := e.ws.Kick(ctx, e.w.ownerID, e.w.wsID, x, tKey()); err != nil {
					t.Fatal(err)
				}
			} else if _, err := e.ws.Leave(ctx, x, e.w.wsID, tKey()); err != nil {
				t.Fatal(err)
			}
			before := tMsgCount(t, e.pool, e.w.convID)
			// 38：アップロード・送信ができない。
			if err := e.upErr(x, "p.png", atcPNG(3, 3)); !errors.Is(err, ErrNotFound) {
				t.Errorf("アップロード: err = %v、ほしいのは ErrNotFound（ほかと同じ「見つかりません」）", err)
			}
			if _, err := e.sendKey(x, "もう送れない", tKey(), []int64{unsent.ID}); !errors.Is(err, ErrNotFound) {
				t.Errorf("送信: err = %v、ほしいのは ErrNotFound", err)
			}
			if tMsgCount(t, e.pool, e.w.convID) != before || e.msgOf(t, unsent.ID) != nil {
				t.Errorf("断られたのに、メッセージが入った・添付が付いた")
			}
			// 編集で添付を足す・外すこともできない。
			if _, err := e.edit(x, m.ID, "直す", m.ChangeSeq); err == nil {
				t.Errorf("出ていった人が、前のメッセージの添付を編集で外せた")
			}
			if !e.exists(t, sentAtt.ID) {
				t.Errorf("出ていった人の編集で添付が外れた")
			}
			// 38：見られない（自分の送った分も、送っていない分も）。
			for name, id := range map[string]int64{"自分が送った添付": sentAtt.ID, "自分の送っていない添付": unsent.ID} {
				if _, err := e.open(x, id); !errors.Is(err, ErrAttachmentNotFound) {
					t.Errorf("%s: err = %v、ほしいのは ErrAttachmentNotFound", name, err)
				}
			}
			// 39：残った人は見られる。
			if _, err := e.open(e.w.b, sentAtt.ID); err != nil {
				t.Errorf("残った人が、出ていった人の送った添付を見る: %v", err)
			}
			got, err := e.svc.Get(ctx, e.w.b, e.w.wsID, e.w.convID, m.ID)
			if err != nil || len(got.Attachments) != 1 {
				t.Errorf("残った人の読み込み = %+v %v", got.Attachments, err)
			}
			// 送っていなかった添付は、24 時間の片づけで消える。
			e.age(t, unsent.ID, 25)
			e.mustDrainUnsent(t, ctx, unsent.ID)
			if e.exists(t, unsent.ID) {
				t.Errorf("送っていなかった添付が、24 時間のあとも残っている")
			}
			if !e.exists(t, sentAtt.ID) {
				t.Errorf("送った添付が片づけで消えた")
			}
		})
	}
}

// キ 41：DM の相手がやめた・キックされた：残った人は過去の添付（自分のも相手のも）を見られるが、アップロード・添付つきの送信は ErrPartnerGone。
func TestAttachDMPartnerGone(t *testing.T) {
	for _, state := range []string{"left", "kicked"} {
		t.Run(state, func(t *testing.T) {
			w := dmsNew(t)
			w.svc.SetStore(storage.NewMemory())
			ctx := context.Background()
			up := func(user int64) Attachment {
				a, err := w.svc.Upload(ctx, user, w.chat.wsID, w.conv, UploadInput{FileName: "d.png", Body: bytes.NewReader(atcPNG(5, 5))})
				if err != nil {
					t.Fatalf("DM にアップロードできません: %v", err)
				}
				return a
			}
			aAtt, bAtt, pending := up(w.a), up(w.b), up(w.a)
			for _, p := range []struct {
				u  int64
				id int64
			}{{w.a, aAtt.ID}, {w.b, bAtt.ID}} {
				if _, err := w.svc.SendWithAttachments(ctx, p.u, w.chat.wsID, w.conv, 0, "", tKey(), []int64{p.id}, MentionInput{}); err != nil {
					t.Fatal(err)
				}
			}
			w.gone(t, w.b, state)
			open := func(user, id int64) error {
				f, err := w.svc.OpenAttachment(ctx, user, id)
				if err == nil {
					f.Object.Close()
				}
				return err
			}
			if err := open(w.a, aAtt.ID); err != nil {
				t.Errorf("残った人が自分の送った添付を見る: %v", err)
			}
			if err := open(w.a, bAtt.ID); err != nil {
				t.Errorf("残った人が、出ていった相手の送った添付を見る: %v", err)
			}
			if _, err := w.svc.Upload(ctx, w.a, w.chat.wsID, w.conv, UploadInput{FileName: "d.png", Body: bytes.NewReader(atcPNG(5, 5))}); !errors.Is(err, ErrPartnerGone) {
				t.Errorf("残った人のアップロード: err = %v、ほしいのは ErrPartnerGone", err)
			}
			before := tMsgCount(t, w.pool, w.conv)
			if _, err := w.svc.SendWithAttachments(ctx, w.a, w.chat.wsID, w.conv, 0, "", tKey(), []int64{pending.ID}, MentionInput{}); !errors.Is(err, ErrPartnerGone) {
				t.Errorf("残った人の添付つきの送信: err = %v、ほしいのは ErrPartnerGone", err)
			}
			if tMsgCount(t, w.pool, w.conv) != before {
				t.Errorf("断られたのにメッセージが入った")
			}
			// 出ていった人は、見られない・アップロードできない。
			if err := open(w.b, bAtt.ID); !errors.Is(err, ErrAttachmentNotFound) {
				t.Errorf("出ていった人が見る: err = %v、ほしいのは ErrAttachmentNotFound", err)
			}
			if _, err := w.svc.Upload(ctx, w.b, w.chat.wsID, w.conv, UploadInput{FileName: "d.png", Body: bytes.NewReader(atcPNG(5, 5))}); err == nil {
				t.Errorf("出ていった人がアップロードできた")
			}
		})
	}
}
