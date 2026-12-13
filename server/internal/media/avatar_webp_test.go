package media

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"testing"
)

// 動く WebP は 1 枚目を使う（Q-210）。見本は ffmpeg で作った、1 枚目が赤・2 枚目が青の 40×30 の動く WebP。
// x/image/webp は動く WebP を読めないので、1 枚目の箱から組み立て直す処理（decodeWebPFirstFrame）を通る。
//   - anim_red_blue.webp：VP8L（形を変えずに縮める形）
//   - anim_lossy.webp：VP8（形を少し変えて縮める形）
//   - anim_alpha.webp：VP8＋ALPH（1 枚目が半透明の赤）
func TestMakeAvatarAnimatedWebPUsesFirstFrame(t *testing.T) {
	tests := []struct {
		file      string
		wantType  string
		wantAlpha bool
	}{
		{"anim_red_blue.webp", "image/jpeg", false},
		{"anim_lossy.webp", "image/jpeg", false},
		{"anim_alpha.webp", "image/png", true},
	}
	for _, tt := range tests {
		t.Run(tt.file, func(t *testing.T) {
			data, err := os.ReadFile("testdata/" + tt.file)
			if err != nil {
				t.Fatal(err)
			}
			out, ct, err := MakeAvatar(data)
			if err != nil {
				t.Fatalf("作れませんでした: %v", err)
			}
			if ct != tt.wantType {
				t.Fatalf("種類 = %s、want %s", ct, tt.wantType)
			}
			var img image.Image
			if ct == "image/png" {
				img, err = png.Decode(bytes.NewReader(out))
			} else {
				img, err = jpeg.Decode(bytes.NewReader(out))
			}
			if err != nil {
				t.Fatal(err)
			}
			if b := img.Bounds(); b.Dx() != AvatarSize || b.Dy() != AvatarSize {
				t.Fatalf("大きさ = %v", b)
			}
			// 真ん中の点が、1 枚目の赤（青ではない）。形を少し変える縮め方なので、色は幅を持たせて比べる。
			// RGBA() は透明さを掛けた値を返すので、掛けていない色（NRGBA）に直して比べる。
			c := color.NRGBAModel.Convert(img.At(AvatarSize/2, AvatarSize/2)).(color.NRGBA)
			if c.R < 180 || c.G > 60 || c.B > 60 {
				t.Fatalf("真ん中の色 = (%d,%d,%d)、1 枚目の赤ではない", c.R, c.G, c.B)
			}
			if tt.wantAlpha && c.A > 200 {
				t.Fatalf("半透明のはずが、透明さ = %d", c.A)
			}
		})
	}
}

// 動く WebP の 1 枚目の大きさを、開く前に確かめる（Q-229）。
// 全体の大きさ（VP8X）だけを見ていると、全体を小さく書き、1 枚目に大きな絵を入れたものが、
// 5,000 万ピクセルの上限をすり抜けて、大きなメモリーを使う。見本（40×30）の頭の数字を書き換えて確かめる。
func TestMakeAvatarAnimatedWebPFrameChecks(t *testing.T) {
	base, err := os.ReadFile("testdata/anim_red_blue.webp")
	if err != nil {
		t.Fatal(err)
	}
	// putU24 は、3 バイト（小さい桁が先）の数を書く。
	putU24 := func(b []byte, v int) { b[0], b[1], b[2] = byte(v), byte(v>>8), byte(v>>16) }
	// anmfAt は、最初の ANMF の箱の中身の始まりの位置。
	anmfAt := func(d []byte) int {
		for p := 12; p+8 <= len(d); {
			size := int(d[p+4]) | int(d[p+5])<<8 | int(d[p+6])<<16 | int(d[p+7])<<24
			if string(d[p:p+4]) == "ANMF" {
				return p + 8
			}
			p += 8 + size + size%2
		}
		t.Fatal("ANMF が見つからない")
		return 0
	}
	if string(base[12:16]) != "VP8X" {
		t.Fatal("見本の最初の箱が VP8X ではない")
	}
	// VP8X の中身は 20 バイト目から：印（4）・全体の幅−1（3）・全体の高さ−1（3）。
	setCanvas := func(d []byte, w, h int) { putU24(d[24:27], w-1); putU24(d[27:30], h-1) }
	// ANMF の中身：X/2（3）・Y/2（3）・幅−1（3）・高さ−1（3）・…。
	setFrame := func(d []byte, w, h int) { a := anmfAt(d); putU24(d[a+6:a+9], w-1); putU24(d[a+9:a+12], h-1) }

	tests := []struct {
		name   string
		change func(d []byte)
		want   error
	}{
		// 頭の幅（20）と中身の絵の幅（40）がちがう。
		{"1 枚目の頭と中身の大きさがちがう", func(d []byte) { setFrame(d, 20, 30) }, ErrUnsupported},
		// 全体を 1×1 にして、1 枚目（40×30）が全体からはみ出す。
		{"1 枚目が全体からはみ出す", func(d []byte) { setCanvas(d, 1, 1) }, ErrUnsupported},
		// 全体 6000×6000（3,600 万）＋ 1 枚目 4000×4000（1,600 万）＝ 5,200 万。
		{"全体と 1 枚目を足すと 5,000 万をこえる", func(d []byte) { setCanvas(d, 6000, 6000); setFrame(d, 4000, 4000) }, ErrAvatarTooManyPixels},
		// 1 枚目の幅が 10,000 をこえる（全体は 10,000 以内の大きさにしておく）。
		{"1 枚目の幅が 10,000 をこえる", func(d []byte) { setCanvas(d, 10000, 1); setFrame(d, 10001, 1) }, ErrUnsupported},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			d := bytes.Clone(base)
			tt.change(d)
			out, ct, err := MakeAvatar(d)
			if !errors.Is(err, tt.want) {
				t.Fatalf("err = %v、ほしいのは %v", err, tt.want)
			}
			if len(out) != 0 || ct != "" {
				t.Errorf("断ったのに返った: %d バイト・%q", len(out), ct)
			}
		})
	}
}

// 16 ビットの PNG などの「開いたときの量」の上限（Q-231）は avatar_budget_test.go。
