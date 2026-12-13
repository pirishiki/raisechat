package media

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
)

// かたまり 15（プロフィール）の media.MakeAvatar の単体テスト。
// 根拠は設計書だけ：機能定義書 F-03「アバター画像」「アバターの作り方」、要件定義書 Q-201・Q-202・Q-209・Q-210・Q-211、
// 呼び出しの形（api15.md）の「サーバーの中の部品」。
// 作る側のプログラム（media/avatar.go）はまだない。作りに合わせて直さないこと。
// このファイルで足す名前は、ほかと重ならないよう av で始める。
// 同じパッケージの media_test.go の道具（tinyWebPBase64・webpWithExif・exifTIFF・gpsMark）を使う。

// avNear は、色が (r,g,b) に近いか（JPEG は少しずれるので、各 48 まで許す）。
func avNear(c color.Color, r, g, b uint8) bool {
	cr, cg, cb, _ := c.RGBA()
	d := func(a uint32, w uint8) bool {
		x := int(a >> 8)
		y := int(w)
		if x < y {
			x, y = y, x
		}
		return x-y <= 48
	}
	return d(cr, r) && d(cg, g) && d(cb, b)
}

var (
	avRed    = color.NRGBA{255, 0, 0, 255}
	avGreen  = color.NRGBA{0, 255, 0, 255}
	avBlue   = color.NRGBA{0, 0, 255, 255}
	avYellow = color.NRGBA{255, 255, 0, 255}
)

// avRGBA は、透明なところのない（RGBA 型の）絵を作る。
func avRGBA(w, h int, at func(x, y int) color.NRGBA) *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, at(x, y))
		}
	}
	return img
}

func avEncodePNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func avEncodeJPEG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// avMake は MakeAvatar を呼び、できた画像を開いて返す。失敗したら、その場で止める。
func avMake(t *testing.T, data []byte) (img image.Image, contentType string, raw []byte) {
	t.Helper()
	out, ct, err := MakeAvatar(data)
	if err != nil {
		t.Fatalf("MakeAvatar が失敗: %v", err)
	}
	img, format, err := image.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("できた画像が開けません: %v", err)
	}
	// 返した種類と、実際の書き出しの形が合っていること。
	if (ct == "image/png") != (format == "png") || (ct == "image/jpeg") != (format == "jpeg") {
		t.Errorf("contentType = %q だが、実際の形は %q", ct, format)
	}
	if ct != "image/png" && ct != "image/jpeg" {
		t.Errorf("contentType = %q（image/jpeg か image/png のはず。Q-201）", ct)
	}
	return img, ct, out
}

// avWithOrientation は、JPEG に EXIF（向きの印＋撮った場所の代わりの印）の箱を足す。
func avWithOrientation(t *testing.T, jpg []byte, orientation int) []byte {
	t.Helper()
	payload := append([]byte("Exif\x00\x00"), exifTIFF(orientation)...)
	seg := []byte{0xFF, 0xE1, byte((len(payload) + 2) >> 8), byte(len(payload) + 2)}
	seg = append(seg, payload...)
	out := append([]byte{}, jpg[:2]...)
	out = append(out, seg...)
	return append(out, jpg[2:]...)
}

type avChunk struct {
	typ  string
	data []byte
}

func avSplitPNG(t *testing.T, b []byte) []avChunk {
	t.Helper()
	var out []avChunk
	p := 8
	for p < len(b) {
		n := int(binary.BigEndian.Uint32(b[p:]))
		out = append(out, avChunk{string(b[p+4 : p+8]), b[p+8 : p+8+n]})
		p += 12 + n
	}
	return out
}

func avJoinPNG(chunks []avChunk) []byte {
	out := []byte("\x89PNG\r\n\x1a\n")
	for _, c := range chunks {
		out = binary.BigEndian.AppendUint32(out, uint32(len(c.data)))
		body := append([]byte(c.typ), c.data...)
		out = append(out, body...)
		out = binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(body))
	}
	return out
}

// =====================================================================
// 場面 × 期待の表（1 マス 1 テスト）
// =====================================================================

// 種類・大きさの断り（ErrUnsupported・ErrTooManyPixels・ErrAvatarTooManyPixels）。
func TestMakeAvatarRefusals(t *testing.T) {
	var g bytes.Buffer
	if err := gif.Encode(&g, avRGBA(4, 4, func(x, y int) color.NRGBA { return avRed }), nil); err != nil {
		t.Fatal(err)
	}
	brokenJPEG := append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 'J', 'F', 'I', 'F', 0}, bytes.Repeat([]byte{0x13, 0x37}, 100)...)
	brokenPNG := avEncodePNG(t, avRGBA(8, 8, func(x, y int) color.NRGBA { return avRed }))
	brokenPNG = brokenPNG[:len(brokenPNG)/2]
	heic := append([]byte{0, 0, 0, 0x18}, []byte("ftypheic\x00\x00\x00\x00mif1heic")...)
	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`)

	tests := []struct {
		name string
		data []byte
		want error
	}{
		{"GIF", g.Bytes(), ErrUnsupported},
		{"SVG", svg, ErrUnsupported},
		{"HEIC", heic, ErrUnsupported},
		{"名前だけ .png の別物（文字）", []byte("これは画像ではありません"), ErrUnsupported},
		{"壊れた JPEG（頭だけ JPEG）", brokenJPEG, ErrUnsupported},
		{"途中で切れた PNG", brokenPNG, ErrUnsupported},
		{"空", nil, ErrUnsupported},
		{"横 10,001", avPNGGray(t, 10001, 1), ErrTooManyPixels},
		{"縦 10,001", avPNGGray(t, 1, 10001), ErrTooManyPixels},
		// Q-211：縦×横が 5,000 万をこえる（縦・横はそれぞれ 10,000 以内）。
		{"5,000 万 + 10,000（10000×5001）", avPNGGray(t, 10000, 5001), ErrAvatarTooManyPixels},
		{"5,000 万 + 1 に近い（7072×7072）", avPNGGray(t, 7072, 7072), ErrAvatarTooManyPixels},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			out, ct, err := MakeAvatar(tt.data)
			if !errors.Is(err, tt.want) {
				t.Fatalf("err = %v、ほしいのは %v", err, tt.want)
			}
			if len(out) != 0 || ct != "" {
				t.Errorf("断ったのに out・contentType が返った: %d バイト・%q", len(out), ct)
			}
			// 縦・横の断りと、全体の断りは別の印（文が違うため）。
			if tt.want == ErrAvatarTooManyPixels && errors.Is(err, ErrTooManyPixels) {
				t.Errorf("全体の断りが、縦横の断りの印でもある")
			}
		})
	}
}

// avPNGGray は、同じ色（灰色 1 色）の大きな PNG を小さいファイルで作る。
func avPNGGray(t *testing.T, w, h int) []byte {
	t.Helper()
	return avEncodePNG(t, image.NewGray(image.Rect(0, 0, w, h)))
}

// 上限の「ちょうど」は通る：横 10,000・ちょうど 5,000 万（10000×5000）。
func TestMakeAvatarLimitsExactlyPass(t *testing.T) {
	tests := []struct {
		name string
		w, h int
	}{
		{"横 10,000 × 縦 1", 10000, 1},
		{"縦 10,000 × 横 1", 1, 10000},
		{"ちょうど 5,000 万（10000×5000）", 10000, 5000},
		{"ちょうど 5,000 万（縦長 5000×10000）", 5000, 10000},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			img, _, _ := avMake(t, avPNGGray(t, tt.w, tt.h))
			if b := img.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
				t.Errorf("大きさ = %v", b)
			}
		})
	}
}

// 定数の値（呼び出しの形のとおり）。
func TestAvatarConstants(t *testing.T) {
	if MaxAvatarBytes != 5*1024*1024 {
		t.Errorf("MaxAvatarBytes = %d", MaxAvatarBytes)
	}
	if MaxAvatarPixels != 50_000_000 {
		t.Errorf("MaxAvatarPixels = %d", MaxAvatarPixels)
	}
}

// 通る種類（JPEG・PNG・WebP）は、どれも 256×256 になる。
func TestMakeAvatarAcceptedKinds(t *testing.T) {
	src := avRGBA(64, 48, func(x, y int) color.NRGBA { return avGreen })
	webp, err := base64.StdEncoding.DecodeString(tinyWebPBase64)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name string
		data []byte
	}{
		{"JPEG", avEncodeJPEG(t, src)},
		{"PNG", avEncodePNG(t, src)},
		{"WebP（1×1）", webp},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			img, _, _ := avMake(t, tt.data)
			if b := img.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
				t.Errorf("大きさ = %v、ほしいのは 256×256", b)
			}
		})
	}
}

// 横長・縦長は真ん中を切る（短い辺に合わせる）。左右・上下の端の色が、真ん中の色になる。
func TestMakeAvatarCenterCrop(t *testing.T) {
	wide := avRGBA(300, 100, func(x, y int) color.NRGBA { // 左が赤・真ん中が緑・右が青
		switch {
		case x < 100:
			return avRed
		case x < 200:
			return avGreen
		}
		return avBlue
	})
	tall := avRGBA(100, 300, func(x, y int) color.NRGBA { // 上が赤・真ん中が緑・下が青
		switch {
		case y < 100:
			return avRed
		case y < 200:
			return avGreen
		}
		return avBlue
	})
	tests := []struct {
		name string
		src  image.Image
		pts  [][2]int
	}{
		{"横長（左右の端が真ん中の色）", wide, [][2]int{{3, 128}, {252, 128}, {128, 3}, {128, 252}}},
		{"縦長（上下の端が真ん中の色）", tall, [][2]int{{128, 3}, {128, 252}, {3, 128}, {252, 128}}},
	}
	for _, tt := range tests {
		for _, form := range []string{"png", "jpeg"} {
			t.Run(tt.name+"・元は "+form, func(t *testing.T) {
				var data []byte
				if form == "png" {
					data = avEncodePNG(t, tt.src)
				} else {
					data = avEncodeJPEG(t, tt.src)
				}
				img, _, _ := avMake(t, data)
				if b := img.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
					t.Fatalf("大きさ = %v", b)
				}
				for _, p := range tt.pts {
					if c := img.At(p[0], p[1]); !avNear(c, 0, 255, 0) {
						t.Errorf("(%d,%d) = %v、緑のはず（切れていない）", p[0], p[1], c)
					}
				}
			})
		}
	}
}

// 小さい画像は 256 まで引き伸ばす（4 つの隅の色が残る）。
func TestMakeAvatarSmallIsStretched(t *testing.T) {
	src := avRGBA(16, 16, func(x, y int) color.NRGBA {
		switch {
		case x < 8 && y < 8:
			return avRed
		case x >= 8 && y < 8:
			return avGreen
		case x < 8:
			return avBlue
		}
		return avYellow
	})
	img, _, _ := avMake(t, avEncodePNG(t, src))
	if b := img.Bounds(); b.Dx() != 256 || b.Dy() != 256 {
		t.Fatalf("大きさ = %v、ほしいのは 256×256", b)
	}
	for _, c := range []struct {
		x, y    int
		r, g, b uint8
	}{{10, 10, 255, 0, 0}, {245, 10, 0, 255, 0}, {10, 245, 0, 0, 255}, {245, 245, 255, 255, 0}} {
		if got := img.At(c.x, c.y); !avNear(got, c.r, c.g, c.b) {
			t.Errorf("(%d,%d) = %v", c.x, c.y, got)
		}
	}
}

// 向きの印は、書き出す前に絵を回して当てる（Q-210）。
func TestMakeAvatarOrientation(t *testing.T) {
	// 元は 40×20：左半分が赤・右半分が青。
	base := avEncodeJPEG(t, avRGBA(40, 20, func(x, y int) color.NRGBA {
		if x < 20 {
			return avRed
		}
		return avBlue
	}))
	t.Run("向きの印なし：切ったあとも左が赤・右が青", func(t *testing.T) {
		img, _, _ := avMake(t, base)
		if !avNear(img.At(50, 128), 255, 0, 0) || !avNear(img.At(200, 128), 0, 0, 255) {
			t.Errorf("左 = %v・右 = %v", img.At(50, 128), img.At(200, 128))
		}
	})
	t.Run("向きの印 6（90 度）：上が赤・下が青になる", func(t *testing.T) {
		img, _, _ := avMake(t, avWithOrientation(t, base, 6))
		if !avNear(img.At(128, 40), 255, 0, 0) || !avNear(img.At(128, 215), 0, 0, 255) {
			t.Errorf("上 = %v・下 = %v（回っていない）", img.At(128, 40), img.At(128, 215))
		}
	})
	t.Run("向きの印 3（180 度）：左が青・右が赤になる", func(t *testing.T) {
		img, _, _ := avMake(t, avWithOrientation(t, base, 3))
		if !avNear(img.At(50, 128), 0, 0, 255) || !avNear(img.At(200, 128), 255, 0, 0) {
			t.Errorf("左 = %v・右 = %v", img.At(50, 128), img.At(200, 128))
		}
	})
}

// 透明があれば PNG、なければ JPEG（Q-209）。
func TestMakeAvatarOutputKind(t *testing.T) {
	half := image.NewNRGBA(image.Rect(0, 0, 20, 20)) // 左半分が透明・右半分が赤
	for y := 0; y < 20; y++ {
		for x := 10; x < 20; x++ {
			half.SetNRGBA(x, y, avRed)
		}
	}
	allOpaqueNRGBA := image.NewNRGBA(image.Rect(0, 0, 20, 20)) // 透明の通り道（アルファ）はあるが、全部不透明
	for y := 0; y < 20; y++ {
		for x := 0; x < 20; x++ {
			allOpaqueNRGBA.SetNRGBA(x, y, avBlue)
		}
	}
	tests := []struct {
		name string
		data []byte
		want string
	}{
		{"透明なところがある PNG", avEncodePNG(t, half), "image/png"},
		{"透明なところがない PNG（RGBA）", avEncodePNG(t, avRGBA(20, 20, func(x, y int) color.NRGBA { return avRed })), "image/jpeg"},
		{"アルファの通り道はあるが全部不透明な PNG", avEncodePNG(t, allOpaqueNRGBA), "image/jpeg"},
		{"JPEG", avEncodeJPEG(t, avRGBA(20, 20, func(x, y int) color.NRGBA { return avRed })), "image/jpeg"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, ct, _ := avMake(t, tt.data)
			if ct != tt.want {
				t.Errorf("contentType = %q、ほしいのは %q", ct, tt.want)
			}
		})
	}
	t.Run("透明なところは、書き出したあとも透明のまま", func(t *testing.T) {
		img, ct, _ := avMake(t, avEncodePNG(t, half))
		if ct != "image/png" {
			t.Fatalf("contentType = %q", ct)
		}
		if _, _, _, a := img.At(10, 128).RGBA(); a>>8 > 32 {
			t.Errorf("左（透明なところ）のアルファ = %d", a>>8)
		}
		if _, _, _, a := img.At(245, 128).RGBA(); a>>8 < 220 {
			t.Errorf("右（赤）のアルファ = %d", a>>8)
		}
	})
}

// 撮った場所などの写真の情報が、書き出した画像に残らない（Q-201）。
func TestMakeAvatarDropsMetadata(t *testing.T) {
	jpg := avWithOrientation(t, avEncodeJPEG(t, avRGBA(20, 20, func(x, y int) color.NRGBA { return avRed })), 1)

	plain := avEncodePNG(t, avRGBA(20, 20, func(x, y int) color.NRGBA { return avRed }))
	ch := avSplitPNG(t, plain)
	text := avChunk{"tEXt", []byte("Comment\x00" + gpsMark)}
	withText := avJoinPNG(append([]avChunk{ch[0], text}, ch[1:]...))

	tests := []struct {
		name string
		data []byte
	}{
		{"JPEG の EXIF", jpg},
		{"PNG の文字の箱（tEXt）", withText},
		{"WebP の EXIF・XMP", webpWithExif(t, 1)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if !bytes.Contains(tt.data, []byte(gpsMark)) {
				t.Fatalf("テストの元に印が入っていません（テストの作りの間違い）")
			}
			_, _, out := avMake(t, tt.data)
			if bytes.Contains(out, []byte(gpsMark)) || bytes.Contains(out, []byte("Exif")) || bytes.Contains(out, []byte("tEXt")) {
				t.Errorf("書き出した画像に、元の情報が残っている")
			}
		})
	}
}

// 動く PNG は 1 枚目だけを使う。
func TestMakeAvatarAnimatedPNGFirstFrame(t *testing.T) {
	red := avSplitPNG(t, avEncodePNG(t, avRGBA(8, 8, func(x, y int) color.NRGBA { return avRed })))
	blue := avSplitPNG(t, avEncodePNG(t, avRGBA(8, 8, func(x, y int) color.NRGBA { return avBlue })))
	u32 := func(vs ...uint32) []byte {
		var b []byte
		for _, v := range vs {
			b = binary.BigEndian.AppendUint32(b, v)
		}
		return b
	}
	fctl := func(seq uint32) []byte {
		b := u32(seq, 8, 8, 0, 0)
		return append(b, 0, 1, 0, 10, 0, 0) // 時間 1/10・消し方 0・重ね方 0
	}
	var idatRed, idatBlue []byte
	for _, c := range red {
		if c.typ == "IDAT" {
			idatRed = append(idatRed, c.data...)
		}
	}
	for _, c := range blue {
		if c.typ == "IDAT" {
			idatBlue = append(idatBlue, c.data...)
		}
	}
	apng := avJoinPNG([]avChunk{
		red[0],
		{"acTL", u32(2, 0)},
		{"fcTL", fctl(0)},
		{"IDAT", idatRed}, // 1 枚目（赤）
		{"fcTL", fctl(1)},
		{"fdAT", append(u32(2), idatBlue...)}, // 2 枚目（青）
		{"IEND", nil},
	})
	img, _, _ := avMake(t, apng)
	if c := img.At(128, 128); !avNear(c, 255, 0, 0) {
		t.Errorf("真ん中 = %v、1 枚目の赤のはず", c)
	}
}

// 先にできた画像を、入力が書き換えられていないこと（入力のバイト列を壊さない）。
func TestMakeAvatarDoesNotModifyInput(t *testing.T) {
	data := avEncodePNG(t, avRGBA(30, 20, func(x, y int) color.NRGBA { return avRed }))
	before := append([]byte{}, data...)
	avMake(t, data)
	if !bytes.Equal(before, data) {
		t.Errorf("入力のバイト列が書き換えられた")
	}
}
