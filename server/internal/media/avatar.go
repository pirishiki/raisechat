package media

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"

	"golang.org/x/image/draw"
	"golang.org/x/image/webp"
)

// アバター（機能定義書の F-03、要件定義書の Q-201・Q-202・Q-209〜Q-211）。
const (
	// MaxAvatarBytes は、アバターに選べるファイルの大きさの上限（5MB）。
	MaxAvatarBytes = 5 * 1024 * 1024
	// MaxAvatarPixels は、アバターの縦×横の上限（Q-211）。絵を全部開くので、開いたときのメモリーを抑える。
	MaxAvatarPixels = 50_000_000
	// AvatarSize は、書き出すアバターの 1 辺（256×256。Q-201）。
	AvatarSize = 256
	// avatarJPEGQuality は、透明のないアバターを JPEG で書き出すときの画質。
	avatarJPEGQuality = 85
)

// ErrAvatarTooManyPixels は、縦×横が 5,000 万ピクセルをこえるとき（Q-211）。
var ErrAvatarTooManyPixels = errors.New("画像が大きすぎます")

// MakeAvatar は、選ばれた画像から 256×256 のアバターを作る。
//
// 種類は中身で確かめる（JPEG・PNG・WebP だけ）。向きの印を当て、真ん中を正方形に切り、256×256 にして、
// 透明があれば PNG、なければ JPEG で書き出す（Q-209）。新しく書き出すので、写真の情報は残らない（Q-210）。
// 動く PNG・動く WebP は 1 枚目を使う。絵を全部開くので、呼ぶ側は同時に 1 つずつにすること（Q-211）。
func MakeAvatar(data []byte) (out []byte, contentType string, err error) {
	head := data
	if len(head) > SniffLen {
		head = head[:SniffLen]
	}
	kind, ct, err := Sniff(head)
	if err != nil || kind != KindImage || ct == "image/gif" {
		return nil, "", ErrUnsupported
	}

	// 先に縦横だけを読む（絵を開く前に、大きすぎるものを断る）。
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || "image/"+format != ct || cfg.Width <= 0 || cfg.Height <= 0 {
		return nil, "", ErrUnsupported
	}
	if cfg.Width > MaxSide || cfg.Height > MaxSide {
		return nil, "", ErrTooManyPixels
	}
	if int64(cfg.Width)*int64(cfg.Height) > MaxAvatarPixels {
		return nil, "", ErrAvatarTooManyPixels
	}
	// 開いたときの量でも確かめる（形によって 1 点あたりの量がちがうため。Q-229・Q-231。avatar_budget.go）。
	est, ok := avatarDecodeBytes(data, ct, cfg)
	if !ok {
		return nil, "", ErrUnsupported
	}
	if est > MaxAvatarDecodeBytes {
		return nil, "", ErrAvatarTooManyPixels
	}

	// 向きの印は、添付の「写真の情報を消す」処理が読むものを使う（読み方を 2 つに分けない）。
	orientation := 1
	switch ct {
	case "image/jpeg":
		_, orientation, err = stripJPEG(data)
	case "image/png":
		_, orientation, err = stripPNG(data)
	case "image/webp":
		_, orientation, err = stripWebP(data)
	}
	if err != nil {
		return nil, "", ErrUnsupported
	}

	var src image.Image
	switch ct {
	case "image/jpeg":
		src, err = jpeg.Decode(bytes.NewReader(data))
	case "image/png":
		// 動く PNG（APNG）は、ふつうの PNG の読み手が 1 枚目（いつもの絵）だけを読む。
		src, err = png.Decode(bytes.NewReader(data))
	case "image/webp":
		src, err = decodeWebPFirstFrame(data, cfg.Width, cfg.Height)
	}
	if errors.Is(err, ErrAvatarTooManyPixels) {
		return nil, "", ErrAvatarTooManyPixels
	}
	if err != nil {
		return nil, "", ErrUnsupported
	}

	// 真ん中の正方形に切って 256×256 に縮め（小さい画像は引き伸ばす）、そのあとで向きの印を当てる。
	// 真ん中の正方形は、回しても裏返しても真ん中の同じ正方形なので、先に切っても結果は同じ。
	// 大きな元の絵を 1 点ずつ回すと遅いので、小さくしてから回す。色は透明をそのまま持てる NRGBA に描く。
	scaled := image.NewNRGBA(image.Rect(0, 0, AvatarSize, AvatarSize))
	draw.CatmullRom.Scale(scaled, scaled.Bounds(), src, centerSquare(src.Bounds()), draw.Src, nil)
	dst := applyOrientation(scaled, orientation)

	var buf bytes.Buffer
	if hasTransparency(dst) {
		err = png.Encode(&buf, dst)
		contentType = "image/png"
	} else {
		err = jpeg.Encode(&buf, dst, &jpeg.Options{Quality: avatarJPEGQuality})
		contentType = "image/jpeg"
	}
	if err != nil {
		return nil, "", err
	}
	return buf.Bytes(), contentType, nil
}

// centerSquare は、絵の真ん中の正方形（短い辺に合わせる）を返す（Q-202）。
func centerSquare(b image.Rectangle) image.Rectangle {
	side := min(b.Dx(), b.Dy())
	x := b.Min.X + (b.Dx()-side)/2
	y := b.Min.Y + (b.Dy()-side)/2
	return image.Rect(x, y, x+side, y+side)
}

// hasTransparency は、透明・半透明の点が 1 つでもあるか。
func hasTransparency(img *image.NRGBA) bool {
	// NRGBA は 1 点 4 バイト（赤・緑・青・透明さ）。4 つ目が 255 でなければ透けている。
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0xff {
			return true
		}
	}
	return false
}

// applyOrientation は、向きの印（EXIF の Orientation 1〜8）のとおりに絵を回す・裏返す。
// 印の番号の意味（見せるときにする変換）：
//
//	1 そのまま / 2 左右反転 / 3 180 度 / 4 上下反転 /
//	5 左上と右下を結ぶ線で裏返す / 6 右に 90 度 / 7 右上と左下を結ぶ線で裏返す / 8 左に 90 度
func applyOrientation(src *image.NRGBA, orientation int) *image.NRGBA {
	if orientation < 2 || orientation > 8 {
		return src
	}
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	dw, dh := w, h
	if orientation >= 5 {
		// 5〜8 は、縦と横が入れ替わる。
		dw, dh = h, w
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			// 元の (x, y) が、変換したあとどこに来るか。
			var nx, ny int
			switch orientation {
			case 2:
				nx, ny = w-1-x, y
			case 3:
				nx, ny = w-1-x, h-1-y
			case 4:
				nx, ny = x, h-1-y
			case 5:
				nx, ny = y, x
			case 6:
				nx, ny = h-1-y, x
			case 7:
				nx, ny = h-1-y, w-1-x
			case 8:
				nx, ny = y, w-1-x
			}
			dst.SetNRGBA(nx, ny, src.NRGBAAt(b.Min.X+x, b.Min.Y+y))
		}
	}
	return dst
}

// decodeWebPFirstFrame は、WebP を開く。動く WebP なら 1 枚目を、絵全体の大きさ（canvas）の上に置いて返す。
//
// x/image/webp は動く WebP（ANMF の箱）を読めないので、1 枚目の箱の中身から、動かない WebP を組み立て直して読む。
// 動く WebP の作り：RIFF＋"WEBP" の中に VP8X（絵全体の大きさ・印）・ANIM・ANMF（1 枚ずつ）が並ぶ。
// ANMF の中身は、16 バイトの頭（置く場所 X/2・Y/2・幅−1・高さ−1・表示の長さ・印。どれも小さい桁が先）のあとに、
// 1 枚の絵の箱（ALPH＋VP8、または VP8L）が続く。
func decodeWebPFirstFrame(data []byte, canvasW, canvasH int) (image.Image, error) {
	frame, ok := firstANMF(data)
	if !ok {
		// 動かない WebP。
		return webp.Decode(bytes.NewReader(data))
	}
	if len(frame) < 16 {
		return nil, ErrUnsupported
	}
	u24 := func(b []byte) int { return int(b[0]) | int(b[1])<<8 | int(b[2])<<16 }
	fx, fy := u24(frame[0:3])*2, u24(frame[3:6])*2
	fw, fh := u24(frame[6:9])+1, u24(frame[9:12])+1
	body := frame[16:]

	// 開く前に、1 枚目の大きさを確かめる（Q-229）。全体の大きさ（VP8X）だけを見ると、
	// 全体を 1×1 にして、1 枚目に大きな絵を入れたものが上限をすり抜けるため。
	// 全体からはみ出す・縦横が 10,000 をこえる 1 枚目は、壊れた画像として断る。
	if fw > MaxSide || fh > MaxSide || fx+fw > canvasW || fy+fh > canvasH {
		return nil, ErrUnsupported
	}
	// 動く WebP は、全体の絵（NRGBA）と 1 枚目の絵を同時に持つので、2 つの量を足して上限と比べる（Q-231）。
	if int64(canvasW)*int64(canvasH)*4+webpFrameDecodeBytes(body, fw, fh) > MaxAvatarDecodeBytes {
		return nil, ErrAvatarTooManyPixels
	}

	// 1 枚の絵の箱から、動かない WebP を組み立てる。ALPH があれば、VP8X（透明ありの印）を前に付ける。
	var still bytes.Buffer
	still.WriteString("WEBP")
	if hasChunk(body, "ALPH") {
		vp8x := make([]byte, 10)
		vp8x[0] = 1 << 4 // 透明あり
		putU24 := func(b []byte, v int) { b[0], b[1], b[2] = byte(v), byte(v>>8), byte(v>>16) }
		putU24(vp8x[4:7], fw-1)
		putU24(vp8x[7:10], fh-1)
		writeChunk(&still, "VP8X", vp8x)
	}
	still.Write(body)
	var file bytes.Buffer
	file.WriteString("RIFF")
	_ = binary.Write(&file, binary.LittleEndian, uint32(still.Len()))
	file.Write(still.Bytes())

	// 箱の頭に書いた大きさ（fw・fh）と、絵の中身の大きさが同じかを、開く前に確かめる。
	// 中身（VP8・VP8L）の大きさは別に書かれていて、頭とちがう大きな絵を入れられるため。
	inner, err := webp.DecodeConfig(bytes.NewReader(file.Bytes()))
	if err != nil || inner.Width != fw || inner.Height != fh {
		return nil, ErrUnsupported
	}
	img, err := webp.Decode(bytes.NewReader(file.Bytes()))
	if err != nil {
		return nil, err
	}
	// 1 枚目が絵全体を覆わないこともあるので、透明な全体の上に、決まった場所へ置く。
	canvas := image.NewNRGBA(image.Rect(0, 0, canvasW, canvasH))
	draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.Transparent), image.Point{}, draw.Src)
	r := image.Rect(fx, fy, fx+fw, fy+fh)
	draw.Draw(canvas, r, img, img.Bounds().Min, draw.Over)
	return canvas, nil
}

// firstANMF は、WebP の中の最初の ANMF の箱の中身を返す（なければ false）。
func firstANMF(data []byte) ([]byte, bool) {
	if len(data) < 12 || string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return nil, false
	}
	for p := 12; p+8 <= len(data); {
		name := string(data[p : p+4])
		size := int(binary.LittleEndian.Uint32(data[p+4 : p+8]))
		start := p + 8
		if size < 0 || start+size > len(data) {
			return nil, false
		}
		if name == "ANMF" {
			return data[start : start+size], true
		}
		// 箱の中身は偶数バイトにそろえてある（奇数なら 1 バイト足してある）。
		p = start + size + size%2
	}
	return nil, false
}

// hasChunk は、箱の並びの中に、その名前の箱があるか。
func hasChunk(body []byte, want string) bool {
	for p := 0; p+8 <= len(body); {
		size := int(binary.LittleEndian.Uint32(body[p+4 : p+8]))
		if string(body[p:p+4]) == want {
			return true
		}
		p += 8 + size + size%2
	}
	return false
}

// writeChunk は、「名前（4）＋長さ（4。小さい桁が先）＋中身（偶数バイトにそろえる）」の箱を書く。
func writeChunk(w *bytes.Buffer, name string, payload []byte) {
	w.WriteString(name)
	_ = binary.Write(w, binary.LittleEndian, uint32(len(payload)))
	w.Write(payload)
	if len(payload)%2 == 1 {
		w.WriteByte(0)
	}
}
