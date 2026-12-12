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

// gpsMark は、テストで「撮った場所」の代わりに EXIF・XMP・文字の箱へ入れる印。外したあとに残っていないことを見る。
const gpsMark = "GPS-35.6812N-139.7671E"

// exifTIFF は、向きの印と、撮った場所の代わりの文字を持つ EXIF の本体（小さい桁が先の形）を作る。
func exifTIFF(orientation int) []byte {
	var b bytes.Buffer
	b.WriteString("II")
	_ = binary.Write(&b, binary.LittleEndian, uint16(42))
	_ = binary.Write(&b, binary.LittleEndian, uint32(8))
	// 項目 2 つ：向き（0x0112）と、機械の名前（0x0110。ASCII。中身は下に置く）。
	_ = binary.Write(&b, binary.LittleEndian, uint16(2))
	_ = binary.Write(&b, binary.LittleEndian, []uint16{0x0110, 2})
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(gpsMark)+1))
	_ = binary.Write(&b, binary.LittleEndian, uint32(8+2+24+4))
	_ = binary.Write(&b, binary.LittleEndian, []uint16{0x0112, 3})
	_ = binary.Write(&b, binary.LittleEndian, uint32(1))
	_ = binary.Write(&b, binary.LittleEndian, []uint16{uint16(orientation), 0})
	_ = binary.Write(&b, binary.LittleEndian, uint32(0))
	b.WriteString(gpsMark)
	b.WriteByte(0)
	return b.Bytes()
}

func testImage(w, h int) image.Image {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, color.RGBA{uint8(x * 10), uint8(y * 10), 128, 255})
		}
	}
	return img
}

// jpegWithExif は、横 4・縦 2 の JPEG に、EXIF（向き＋撮った場所の印）・XMP・コメントの箱を足したものを作る。
func jpegWithExif(t *testing.T, orientation int) []byte {
	t.Helper()
	var plain bytes.Buffer
	if err := jpeg.Encode(&plain, testImage(4, 2), nil); err != nil {
		t.Fatal(err)
	}
	d := plain.Bytes()
	seg := func(marker byte, payload []byte) []byte {
		l := len(payload) + 2
		return append([]byte{0xFF, marker, byte(l >> 8), byte(l)}, payload...)
	}
	var out bytes.Buffer
	out.Write(d[:2])
	out.Write(seg(0xE1, append([]byte("Exif\x00\x00"), exifTIFF(orientation)...)))
	out.Write(seg(0xE1, []byte("http://ns.adobe.com/xap/1.0/\x00<x>"+gpsMark+"</x>")))
	out.Write(seg(0xFE, []byte("comment "+gpsMark)))
	out.Write(d[2:])
	return out.Bytes()
}

func pngChunk(typ string, data []byte) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.BigEndian, uint32(len(data)))
	b.WriteString(typ)
	b.Write(data)
	_ = binary.Write(&b, binary.BigEndian, crc32.ChecksumIEEE(append([]byte(typ), data...)))
	return b.Bytes()
}

// pngWithExif は、横 4・縦 2 の PNG に、eXIf と文字の箱を足したものを作る（IHDR のすぐあとに入れる）。
func pngWithExif(t *testing.T, orientation int) []byte {
	t.Helper()
	var plain bytes.Buffer
	if err := png.Encode(&plain, testImage(4, 2)); err != nil {
		t.Fatal(err)
	}
	d := plain.Bytes()
	ihdrEnd := 8 + 12 + 13
	var out bytes.Buffer
	out.Write(d[:ihdrEnd])
	out.Write(pngChunk("eXIf", exifTIFF(orientation)))
	out.Write(pngChunk("tEXt", []byte("Comment\x00"+gpsMark)))
	out.Write(pngChunk("iTXt", []byte("XML:com.adobe.xmp\x00\x00\x00\x00\x00<x>"+gpsMark+"</x>")))
	out.Write(d[ihdrEnd:])
	return out.Bytes()
}

// 1×1 の WebP（ロスレス VP8L）。よく使われる最小の見本。
const tinyWebPBase64 = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=="

func webpChunk(name string, data []byte) []byte {
	var b bytes.Buffer
	b.WriteString(name)
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(data)))
	b.Write(data)
	if len(data)%2 == 1 {
		b.WriteByte(0)
	}
	return b.Bytes()
}

// webpWithExif は、1×1 の WebP を VP8X（広げた形）にして、EXIF と XMP の箱を足したものを作る。
func webpWithExif(t *testing.T, orientation int) []byte {
	t.Helper()
	tiny, err := base64.StdEncoding.DecodeString(tinyWebPBase64)
	if err != nil {
		t.Fatal(err)
	}
	vp8l := tiny[12:]
	// VP8X：印（EXIF 0x08・XMP 0x04）、予約 3 バイト、横−1・縦−1（3 バイトずつ）。
	vp8x := []byte{0x0C, 0, 0, 0, 0, 0, 0, 0, 0, 0}
	var body bytes.Buffer
	body.Write(webpChunk("VP8X", vp8x))
	body.Write(vp8l)
	body.Write(webpChunk("EXIF", append([]byte("Exif\x00\x00"), exifTIFF(orientation)...)))
	body.Write(webpChunk("XMP ", []byte("<x>"+gpsMark+"</x>")))
	var out bytes.Buffer
	out.WriteString("RIFF")
	_ = binary.Write(&out, binary.LittleEndian, uint32(body.Len()+4))
	out.WriteString("WEBP")
	out.Write(body.Bytes())
	return out.Bytes()
}

func TestSniff(t *testing.T) {
	var gifBuf bytes.Buffer
	if err := gif.Encode(&gifBuf, testImage(2, 2), nil); err != nil {
		t.Fatal(err)
	}
	tiny, _ := base64.StdEncoding.DecodeString(tinyWebPBase64)
	mp4 := append([]byte{0, 0, 0, 0x20}, []byte("ftypisom\x00\x00\x02\x00isomiso2avc1mp41")...)
	webm := []byte{0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'm', 0x42, 0x87}
	mkv := []byte{0x1A, 0x45, 0xDF, 0xA3, 0xA3, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a'}
	mov := append([]byte{0, 0, 0, 0x14}, []byte("ftypqt  \x00\x00\x02\x00qt  ")...)
	heic := append([]byte{0, 0, 0, 0x18}, []byte("ftypheic\x00\x00\x00\x00mif1heic")...)

	cases := []struct {
		name        string
		head        []byte
		kind, ctype string
	}{
		{"JPEG", jpegWithExif(t, 1), KindImage, "image/jpeg"},
		{"PNG", pngWithExif(t, 1), KindImage, "image/png"},
		{"GIF", gifBuf.Bytes(), KindImage, "image/gif"},
		{"WebP", tiny, KindImage, "image/webp"},
		{"MP4", mp4, KindVideo, "video/mp4"},
		{"WebM", webm, KindVideo, "video/webm"},
		{"Matroska は断る", mkv, "", ""},
		{"QuickTime（MOV）は断る", mov, "", ""},
		{"HEIC は断る", heic, "", ""},
		{"SVG は断る", []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), "", ""},
		{"文字は断る", []byte("hello.png のふりをした文字"), "", ""},
		{"空は断る", nil, "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			kind, ctype, err := Sniff(c.head)
			if c.kind == "" {
				if !errors.Is(err, ErrUnsupported) {
					t.Fatalf("断るはずが %q %q %v", kind, ctype, err)
				}
				return
			}
			if err != nil || kind != c.kind || ctype != c.ctype {
				t.Fatalf("got %q %q %v, want %q %q", kind, ctype, err, c.kind, c.ctype)
			}
		})
	}
}

// 写真の情報を外したあと：撮った場所の印が残らない・向きの印は残る・絵として読める・縦横は向きで入れ替わる。
func TestPrepareImageStripsMetadata(t *testing.T) {
	cases := []struct {
		name  string
		make  func(*testing.T, int) []byte
		ctype string
		w, h  int
	}{
		{"JPEG", jpegWithExif, "image/jpeg", 4, 2},
		{"PNG", pngWithExif, "image/png", 4, 2},
		{"WebP", webpWithExif, "image/webp", 1, 1},
	}
	for _, c := range cases {
		for _, orientation := range []int{1, 3, 6, 8} {
			t.Run(c.name, func(t *testing.T) {
				in := c.make(t, orientation)
				if !bytes.Contains(in, []byte(gpsMark)) {
					t.Fatal("テストの見本に印が入っていない")
				}
				got, err := PrepareImage(in, c.ctype)
				if err != nil {
					t.Fatalf("向き %d：%v", orientation, err)
				}
				if bytes.Contains(got.Data, []byte(gpsMark)) {
					t.Fatalf("向き %d：撮った場所の印が残っている", orientation)
				}
				// 外したあとも、同じ形の画像として読める。
				cfg, format, err := image.DecodeConfig(bytes.NewReader(got.Data))
				if err != nil || "image/"+format != c.ctype {
					t.Fatalf("向き %d：外したあとに読めない %v %q", orientation, err, format)
				}
				if _, _, err := image.Decode(bytes.NewReader(got.Data)); err != nil {
					t.Fatalf("向き %d：絵として読めない %v", orientation, err)
				}
				// 向きの印が、作り直した EXIF に残っている。
				gotOrientation := readOrientation(t, got.Data, c.ctype)
				if gotOrientation != orientation {
					t.Fatalf("向きの印 %d、want %d", gotOrientation, orientation)
				}
				wantW, wantH := c.w, c.h
				if orientation >= 5 {
					wantW, wantH = c.h, c.w
				}
				if got.Width != wantW || got.Height != wantH || cfg.Width != c.w {
					t.Fatalf("向き %d：縦横 %dx%d、want %dx%d", orientation, got.Width, got.Height, wantW, wantH)
				}
			})
		}
	}
}

// readOrientation は、外したあとのファイルにある向きの印を読む（なければ 1）。
func readOrientation(t *testing.T, d []byte, ctype string) int {
	t.Helper()
	var err error
	var o int
	switch ctype {
	case "image/jpeg":
		_, o, err = stripJPEG(d)
	case "image/png":
		_, o, err = stripPNG(d)
	case "image/webp":
		_, o, err = stripWebP(d)
	}
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestPrepareImageRejects(t *testing.T) {
	good := jpegWithExif(t, 1)
	t.Run("頭だけ JPEG で中身が壊れている", func(t *testing.T) {
		if _, err := PrepareImage(good[:20], "image/jpeg"); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("中身と形が食いちがう", func(t *testing.T) {
		if _, err := PrepareImage(good, "image/png"); !errors.Is(err, ErrUnsupported) {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("横が 10,001 ピクセル", func(t *testing.T) {
		var b bytes.Buffer
		// 1 行だけの PNG（小さいファイルでも、縦横は大きい）。
		if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, MaxSide+1, 1))); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareImage(b.Bytes(), "image/png"); !errors.Is(err, ErrTooManyPixels) {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("10,000 ピクセルちょうどは通る", func(t *testing.T) {
		var b bytes.Buffer
		if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, MaxSide, 1))); err != nil {
			t.Fatal(err)
		}
		if _, err := PrepareImage(b.Bytes(), "image/png"); err != nil {
			t.Fatalf("got %v", err)
		}
	})
}

// GIF はそのまま（写真の情報を持たない）。
func TestPrepareImageGIFUnchanged(t *testing.T) {
	var b bytes.Buffer
	if err := gif.Encode(&b, testImage(3, 5), nil); err != nil {
		t.Fatal(err)
	}
	got, err := PrepareImage(b.Bytes(), "image/gif")
	if err != nil || !bytes.Equal(got.Data, b.Bytes()) || got.Width != 3 || got.Height != 5 {
		t.Fatalf("got %v %dx%d", err, got.Width, got.Height)
	}
}

// jpegSeg は、JPEG の箱（印＋長さ＋中身）を作る。
func jpegSeg(marker byte, payload []byte) []byte {
	l := len(payload) + 2
	return append([]byte{0xFF, marker, byte(l >> 8), byte(l)}, payload...)
}

// samePixels は、2 つの JPEG を絵として読み、全部の点が同じかを見る（絵のデータを壊していないことの確かめ）。
func samePixels(t *testing.T, a, b []byte) {
	t.Helper()
	ia, err := jpeg.Decode(bytes.NewReader(a))
	if err != nil {
		t.Fatalf("元の絵が読めない：%v", err)
	}
	ib, err := jpeg.Decode(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("外したあとの絵が読めない：%v", err)
	}
	if ia.Bounds() != ib.Bounds() {
		t.Fatalf("大きさが変わった %v → %v", ia.Bounds(), ib.Bounds())
	}
	for y := ia.Bounds().Min.Y; y < ia.Bounds().Max.Y; y++ {
		for x := ia.Bounds().Min.X; x < ia.Bounds().Max.X; x++ {
			if ia.At(x, y) != ib.At(x, y) {
				t.Fatalf("(%d,%d) の色が変わった", x, y)
			}
		}
	}
}

// Q-192：絵の終わりの印（EOI）より後ろに付いた別の JPEG（中に EXIF）と、その場所の表（MPF）を外す。
// 色の情報（ICC の APP2）は残す。
func TestStripJPEGTrailingData(t *testing.T) {
	base := jpegWithExif(t, 6)
	icc := jpegSeg(0xE2, []byte("ICC_PROFILE\x00\x01\x01color"))
	mpf := jpegSeg(0xE2, []byte("MPF\x00II*\x00"+gpsMark))
	var in bytes.Buffer
	in.Write(base[:2])
	in.Write(icc)
	in.Write(mpf)
	in.Write(base[2:])
	// 後ろに、もう 1 つの JPEG（おまけの小さい絵。中に撮った場所）を付ける。
	in.Write(jpegWithExif(t, 1))
	in.WriteString("trailer " + gpsMark)

	out, o, err := stripJPEG(in.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if o != 6 {
		t.Fatalf("向き %d、want 6", o)
	}
	if bytes.Contains(out, []byte(gpsMark)) {
		t.Fatal("撮った場所の印が残っている")
	}
	if bytes.Contains(out, []byte("MPF\x00")) {
		t.Fatal("後ろの絵の表（MPF）が残っている")
	}
	if !bytes.Contains(out, icc) {
		t.Fatal("色の情報（ICC）が消えた")
	}
	if !bytes.HasSuffix(out, []byte{0xFF, 0xD9}) {
		t.Fatal("EOI で終わっていない")
	}
	samePixels(t, base, out)
}

// 絵のデータのあと・EOI の前（段々に細かくなる JPEG のスキャンの間と同じ場所）に入った EXIF・XMP・コメントも外す。
// 許可の一覧にある箱（ここでは Adobe の APP14）は残し、知らない APP15 は外す。
func TestStripJPEGBetweenScans(t *testing.T) {
	base := jpegWithExif(t, 1)
	eoi := len(base) - 2
	if base[eoi] != 0xFF || base[eoi+1] != 0xD9 {
		t.Fatal("見本が EOI で終わっていない")
	}
	keep := jpegSeg(0xEE, []byte("Adobe\x00\x64\x00\x00\x00\x00\x01"))
	var in bytes.Buffer
	in.Write(base[:eoi])
	in.Write(jpegSeg(0xE1, append([]byte("Exif\x00\x00"), exifTIFF(3)...)))
	in.Write(jpegSeg(0xE1, []byte("http://ns.adobe.com/xap/1.0/\x00"+gpsMark)))
	in.Write(jpegSeg(0xFE, []byte(gpsMark)))
	in.Write(jpegSeg(0xED, []byte("Photoshop 3.0\x00"+gpsMark)))
	in.Write(jpegSeg(0xEF, []byte("unknown "+gpsMark)))
	in.Write(keep)
	in.Write(base[eoi:])

	out, o, err := stripJPEG(in.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	// 向きは、最初の SOS より前の EXIF（なし＝1）から読む。スキャンの間の EXIF の向きでは変えない。
	if o != 1 {
		t.Fatalf("向き %d、want 1", o)
	}
	if bytes.Contains(out, []byte(gpsMark)) {
		t.Fatal("スキャンの間の撮った場所の印が残っている")
	}
	if !bytes.Contains(out, keep) {
		t.Fatal("残すはずの箱が消えた")
	}
	samePixels(t, base, out)
}

// 付け足しの箱は許可の一覧だけを残す（Q-192）：
//   - APP0 の JFIF は残すが、中の小さい絵（切り取る前の絵が残っていることがある）は外す
//   - APP0 の JFXX（小さい JPEG を丸ごと持てる）・APP3〜APP12・APP15・ICC でない APP2（FlashPix など）は外す
//   - APP2 の ICC・APP14 の Adobe は残す
func TestStripJPEGAppAllowList(t *testing.T) {
	base := jpegWithExif(t, 1)
	// JFIF：版 1.1・単位 1・細かさ 72×72・小さい絵 2×1（RGB で 6 バイト。中身に撮った場所の印を入れておく）。
	thumb := []byte(gpsMark[:6])
	jfif := append([]byte("JFIF\x00\x01\x01\x01\x00\x48\x00\x48\x02\x01"), thumb...)
	jfxx := append([]byte("JFXX\x00\x10"), jpegWithExif(t, 1)...)
	icc := jpegSeg(0xE2, []byte("ICC_PROFILE\x00\x01\x01color"))
	adobe := jpegSeg(0xEE, []byte("Adobe\x00\x64\x00\x00\x00\x00\x01"))
	var in bytes.Buffer
	in.Write(base[:2])
	in.Write(jpegSeg(0xE0, jfif))
	in.Write(jpegSeg(0xE0, jfxx))
	in.Write(icc)
	in.Write(jpegSeg(0xE2, []byte("FPXR\x00"+gpsMark)))
	for m := byte(0xE3); m <= 0xEC; m++ {
		in.Write(jpegSeg(m, []byte("Meta "+gpsMark)))
	}
	in.Write(adobe)
	in.Write(jpegSeg(0xEF, []byte("other "+gpsMark)))
	in.Write(base[2:])

	out, _, err := stripJPEG(in.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(out, []byte(gpsMark)) || bytes.Contains(out, thumb) {
		t.Fatal("撮った場所の印（小さい絵・知らない箱の中）が残っている")
	}
	if bytes.Contains(out, []byte("JFXX")) {
		t.Fatal("JFXX が残っている")
	}
	// JFIF は先頭に、小さい絵の横と縦を 0 にした 14 バイトの中身で残る。
	wantJFIF := jpegSeg(0xE0, []byte("JFIF\x00\x01\x01\x01\x00\x48\x00\x48\x00\x00"))
	if !bytes.HasPrefix(out[2:], wantJFIF) {
		t.Fatalf("JFIF が小さい絵なしの形で先頭に残っていない：% x", out[2:min(len(out), 2+len(wantJFIF))])
	}
	if !bytes.Contains(out, icc) || !bytes.Contains(out, adobe) {
		t.Fatal("色の情報（ICC・Adobe）が消えた")
	}
	for _, s := range []string{"Meta ", "other ", "FPXR"} {
		if bytes.Contains(out, []byte(s)) {
			t.Fatalf("外すはずの箱（%q）が残っている", s)
		}
	}
	samePixels(t, base, out)
}

// 絵のデータの中の 0xFF 0x00（データの 0xFF）と区切り直しの印（RST）は、箱の始まりと見まちがえずにそのまま写す。
// 途中で切れた（EOI のない）ファイルは、後ろに何もないので、そのまま通す。
func TestStripJPEGScanDataKept(t *testing.T) {
	var plain bytes.Buffer
	// 点ごとに色を変えた大きめの絵（データに 0xFF が出やすい）。
	if err := jpeg.Encode(&plain, testImage(64, 48), &jpeg.Options{Quality: 100}); err != nil {
		t.Fatal(err)
	}
	base := plain.Bytes()
	if !bytes.Contains(base, []byte{0xFF, 0x00}) {
		t.Skip("見本のデータに 0xFF 0x00 が出なかった")
	}
	out, _, err := stripJPEG(base)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(out, base) {
		t.Fatal("外す箱がないのに、中身が変わった")
	}

	cut := base[:len(base)-2]
	out, _, err = stripJPEG(cut)
	if err != nil {
		t.Fatalf("EOI のないファイル：%v", err)
	}
	if !bytes.Equal(out, cut) {
		t.Fatal("EOI のないファイルの中身が変わった")
	}
}
