package media

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"testing"
)

// 開いたときの量の上限（Q-231）の場面。
// 頭だけを手で作った画像を使う：上限をこえるものは開く前に断るので、中身は要らない。
// 上限の内側のものは、頭を通ったあと中身がないので「使えない種類」になる（＝量の上限では断っていない）。

// budgetPNGHead は、IHDR だけの PNG（縦横・ビットの深さ・色の形・インターレースの印）。
func budgetPNGHead(w, h int, depth, colorType, interlace byte) []byte {
	ihdr := binary.BigEndian.AppendUint32(nil, uint32(w))
	ihdr = binary.BigEndian.AppendUint32(ihdr, uint32(h))
	ihdr = append(ihdr, depth, colorType, 0, 0, interlace)
	out := []byte("\x89PNG\r\n\x1a\n")
	out = append(out, pngChunk("IHDR", ihdr)...)
	out = append(out, pngChunk("IEND", nil)...)
	return out
}

// budgetJPEGHead は、SOF だけの JPEG。comps は成分ごとの間引き（上 4 ビットが横、下 4 ビットが縦）。
func budgetJPEGHead(marker byte, w, h int, comps ...byte) []byte {
	sof := []byte{8, byte(h >> 8), byte(h), byte(w >> 8), byte(w), byte(len(comps))}
	for i, s := range comps {
		sof = append(sof, byte(i+1), s, 0)
	}
	out := []byte{0xFF, 0xD8}
	out = append(out, jpegSeg(marker, sof)...)
	// 3・4 成分は、Go の読み手が色の形を決めるために SOS（絵の中身の始まり）まで読むので、空の SOS を置く。
	return append(out, 0xFF, 0xDA, 0x00, 0x02, 0xFF, 0xD9)
}

// budgetWebPHead は、VP8X の頭と、中身の箱（名前だけ）を並べた動かない WebP。
func budgetWebPHead(w, h int, alpha bool, boxes ...string) []byte {
	x := make([]byte, 10)
	if alpha {
		x[0] = 0x10
	}
	x[4], x[5], x[6] = byte(w-1), byte((w-1)>>8), byte((w-1)>>16)
	x[7], x[8], x[9] = byte(h-1), byte((h-1)>>8), byte((h-1)>>16)
	var body bytes.Buffer
	body.WriteString("WEBP")
	body.Write(webpChunk("VP8X", x))
	for _, name := range boxes {
		body.Write(webpChunk(name, []byte{0, 0}))
	}
	out := []byte("RIFF")
	out = binary.LittleEndian.AppendUint32(out, uint32(body.Len()))
	return append(out, body.Bytes()...)
}

func TestAvatarDecodeBudget(t *testing.T) {
	cases := []struct {
		name string
		data []byte
		// over は「開いたときの量が上限をこえて断る」。false なら量の上限では断らない。
		over bool
	}{
		// PNG：16 ビットの RGBA は 1 点 8 バイト → 2,500 万点まで。
		{"16 ビットの RGBA の PNG・5000×5000（ちょうど）", budgetPNGHead(5000, 5000, 16, 6, 0), false},
		{"16 ビットの RGBA の PNG・5001×5000", budgetPNGHead(5001, 5000, 16, 6, 0), true},
		// 16 ビットの灰色は 1 点 2 バイトなので、同じ大きさでも通る。
		{"16 ビットの灰色の PNG・5001×5000", budgetPNGHead(5001, 5000, 16, 0, 0), false},
		// 8 ビットの RGBA は 1 点 4 バイト、インターレースなら 2 倍。
		{"8 ビットの RGBA の PNG・5001×5000", budgetPNGHead(5001, 5000, 8, 6, 0), false},
		{"インターレースの 8 ビットの RGBA の PNG・5000×5000（ちょうど）", budgetPNGHead(5000, 5000, 8, 6, 1), false},
		{"インターレースの 8 ビットの RGBA の PNG・5001×5000", budgetPNGHead(5001, 5000, 8, 6, 1), true},

		// JPEG：進行式の 4:2:0（Y 2×2・Cb・Cr 1×1）は 16×16 ごとに 6 ブロック×320 バイト＝1 点 7.5 バイト。
		{"進行式の 4:2:0 の JPEG・5000×5000", budgetJPEGHead(0xC2, 5000, 5000, 0x22, 0x11, 0x11), false},
		{"進行式の 4:2:0 の JPEG・5200×5200", budgetJPEGHead(0xC2, 5200, 5200, 0x22, 0x11, 0x11), true},
		// 同じ大きさでも、ふつうの（基本の）JPEG は係数を持たないので通る。
		{"基本の 4:2:0 の JPEG・5200×5200", budgetJPEGHead(0xC0, 5200, 5200, 0x22, 0x11, 0x11), false},
		// CMYK（4 成分）は面の 4 バイト＋書き直しの 4 バイト＝1 点 8 バイト。
		{"CMYK の JPEG・5000×5000（ちょうど）", budgetJPEGHead(0xC0, 5000, 5000, 0x11, 0x11, 0x11, 0x11), false},
		{"CMYK の JPEG・5001×5000", budgetJPEGHead(0xC0, 5001, 5000, 0x11, 0x11, 0x11, 0x11), true},

		// WebP：VP8＋ALPH は 1 点 7.5 バイト、VP8 だけなら 1.5 バイト。
		{"透明つきの WebP・5000×5000", budgetWebPHead(5000, 5000, true, "ALPH", "VP8 "), false},
		{"透明つきの WebP・5200×5200", budgetWebPHead(5200, 5200, true, "ALPH", "VP8 "), true},
		{"透明なしの WebP・5200×5200", budgetWebPHead(5200, 5200, false, "VP8 "), false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			// 頭が正しく読めること（読めないと、量を確かめる前に断られて、場面にならない）。
			if _, _, err := image.DecodeConfig(bytes.NewReader(c.data)); err != nil {
				t.Fatalf("頭が読めない: %v", err)
			}
			_, _, err := MakeAvatar(c.data)
			if c.over && !errors.Is(err, ErrAvatarTooManyPixels) {
				t.Fatalf("上限をこえたのに断らない: err = %v", err)
			}
			if !c.over && errors.Is(err, ErrAvatarTooManyPixels) {
				t.Fatalf("上限の内側なのに、大きすぎると断った")
			}
		})
	}
}

// 本物の 16 ビットの灰色の PNG（2,500 万点をこえる）を、最後まで作れること。
func TestMakeAvatar16BitGrayPasses(t *testing.T) {
	data := avEncodePNG(t, image.NewGray16(image.Rect(0, 0, 5001, 5000)))
	if _, _, err := MakeAvatar(data); err != nil {
		t.Fatalf("16 ビットの灰色の 5001×5000 が断られた: %v", err)
	}
}
