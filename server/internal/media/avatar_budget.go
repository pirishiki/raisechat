package media

import (
	"image"
	"image/color"
)

// アバターを開くときのメモリーの見積もり（要件定義書の Q-231。Q-211・Q-229 の考えを、全部の形に広げたもの）。
//
// 縦×横の上限（5,000 万ピクセル）だけでは、形によって開いたときの量が何倍にもなる
// （進行式の JPEG は 1 点あたり最大 15 バイト、CMYK の JPEG は 8 バイト、16 ビットの PNG は 8 バイト）。
// 公開先（Render の 512MB）でサーバーごと止まらないよう、開く前に「開いたときに作る絵の量」を見積もり、
// MaxAvatarDecodeBytes をこえるものは、縦×横が大きすぎるときと同じ断りにする。
// 見積もりは、Go の読み手（image/jpeg・image/png・x/image/webp）が実際に作るものに合わせてある。

// MaxAvatarDecodeBytes は、アバターを開くときに作ってよい絵の量の上限（約 200MB。8 ビットの RGBA で 5,000 万ピクセル分）。
const MaxAvatarDecodeBytes = 200_000_000

// avatarDecodeBytes は、data を開いたときに作る絵の量（バイト）を見積もる。読めない頭なら ok=false。
// 動く WebP は、ここでは全体の絵の分だけを数え、1 枚目の分は decodeWebPFirstFrame が足して確かめる。
func avatarDecodeBytes(data []byte, contentType string, cfg image.Config) (n int64, ok bool) {
	pixels := int64(cfg.Width) * int64(cfg.Height)
	switch contentType {
	case "image/jpeg":
		return jpegDecodeBytes(data)
	case "image/png":
		// 1 点あたりのバイト数の 10 倍（小数を使わないため）。
		per10 := pngBytesPerPixel10(cfg.ColorModel)
		n = pixels * per10 / 10
		// インターレース（Adam7）は、7 回に分けた絵を作ってから 1 枚にまとめるので、最大で 2 倍を見込む。
		// IHDR の 13 バイトの最後（ファイルの 28 バイト目）がインターレースの印。
		if len(data) > 28 && data[28] == 1 {
			n *= 2
		}
		return n, true
	case "image/webp":
		if _, animated := firstANMF(data); animated {
			// 全体の絵（NRGBA）。1 枚目の分は、開く直前に足して確かめる。
			return pixels * 4, true
		}
		if len(data) < 12 {
			return 0, false
		}
		return pixels * webpBytesPerPixel10(data[12:]) / 10, true
	}
	return 0, false
}

// pngBytesPerPixel10 は、png.Decode が作る絵の、1 点あたりのバイト数の 10 倍。
func pngBytesPerPixel10(m color.Model) int64 {
	switch m {
	case color.GrayModel:
		return 10
	case color.Gray16Model:
		return 20
	case color.RGBAModel, color.NRGBAModel:
		return 40
	case color.RGBA64Model, color.NRGBA64Model:
		return 80
	}
	if _, paletted := m.(color.Palette); paletted {
		return 10
	}
	// 知らない形は、一番大きい 16 ビットの RGBA と見る。
	return 80
}

// webpBytesPerPixel10 は、WebP の 1 枚の絵（箱の並び）を開いたときの、1 点あたりのバイト数の 10 倍。
//   - VP8L（形を変えずに縮める形）：NRGBA の 4 バイト
//   - VP8（形を少し変える形）：YCbCr 4:2:0 の 1.5 バイト
//   - VP8＋ALPH（透明あり）：NYCbCrA の 2.5 バイトに、透明さを開くための一時の分（形を変えない縮め方なら NRGBA の 4 バイト
//     と透明さの 1 バイト）を足した 7.5 バイト
func webpBytesPerPixel10(chunks []byte) int64 {
	switch {
	case hasChunk(chunks, "VP8L"):
		return 40
	case hasChunk(chunks, "ALPH"):
		return 75
	default:
		return 15
	}
}

// jpegDecodeBytes は、JPEG の頭（SOF）を読み、jpeg.Decode が作るものの量を見積もる。
//
// Go の image/jpeg は、MCU（成分の間引きで決まる 8 の倍数の区切り）にそろえた大きさで、成分ごとに 1 点 1 バイトの面を作る。
// 進行式（SOF2）は、さらに成分の 64 点ごとに 64 個の int32（256 バイト）の係数を全部持つ。
// 4 成分（CMYK・YCCK）は、最後に CMYK（か RGBA）の絵（1 点 4 バイト）へ書き直す。
func jpegDecodeBytes(data []byte) (int64, bool) {
	if len(data) < 2 || data[0] != 0xFF || data[1] != 0xD8 {
		return 0, false
	}
	for p := 2; p+4 <= len(data); {
		if data[p] != 0xFF {
			return 0, false
		}
		m := data[p+1]
		switch {
		case m == 0xFF:
			// 詰め物の 0xFF。
			p++
			continue
		case m == 0x01 || (m >= 0xD0 && m <= 0xD7):
			// 中身のない印。
			p += 2
			continue
		case m == 0xDA || m == 0xD9:
			// SOF より先に絵の中身・終わりが来た：読めない。
			return 0, false
		}
		segLen := int(data[p+2])<<8 | int(data[p+3])
		if segLen < 2 || p+2+segLen > len(data) {
			return 0, false
		}
		seg := data[p+4 : p+2+segLen]
		// SOF0〜SOF15（ただし C4＝ハフマン表・C8＝予約・CC＝算術符号の表は SOF ではない）。
		if m >= 0xC0 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC {
			return sofDecodeBytes(seg, m == 0xC2 || m == 0xC6 || m == 0xCA || m == 0xCE)
		}
		p += 2 + segLen
	}
	return 0, false
}

// sofDecodeBytes は、SOF の中身（精度・高さ・幅・成分の数・成分ごとの間引き）から量を見積もる。
func sofDecodeBytes(seg []byte, progressive bool) (int64, bool) {
	if len(seg) < 6 {
		return 0, false
	}
	h := int(seg[1])<<8 | int(seg[2])
	w := int(seg[3])<<8 | int(seg[4])
	n := int(seg[5])
	if w <= 0 || h <= 0 || n < 1 || n > 4 || len(seg) < 6+3*n {
		return 0, false
	}
	hs, vs := make([]int, n), make([]int, n)
	hmax, vmax := 1, 1
	for i := 0; i < n; i++ {
		s := seg[6+3*i+1]
		hs[i], vs[i] = int(s>>4), int(s&0x0f)
		if hs[i] < 1 || vs[i] < 1 {
			return 0, false
		}
		hmax, vmax = max(hmax, hs[i]), max(vmax, vs[i])
	}
	if n == 1 {
		// 1 成分（灰色）は、間引きの印を見ずに 1×1 として読む（Go の読み手と同じ）。
		hs[0], vs[0], hmax, vmax = 1, 1, 1, 1
	}
	mxx := int64((w + 8*hmax - 1) / (8 * hmax))
	myy := int64((h + 8*vmax - 1) / (8 * vmax))
	var total int64
	for i := 0; i < n; i++ {
		blocks := mxx * myy * int64(hs[i]*vs[i])
		total += blocks * 64 // 成分の面（1 点 1 バイト）
		if progressive {
			total += blocks * 256 // 係数（64 個の int32）
		}
	}
	if n == 4 {
		total += int64(w) * int64(h) * 4 // CMYK（か RGBA）への書き直し
	}
	return total, true
}

// webpFrameDecodeBytes は、動く WebP の 1 枚目（箱の並び body、fw×fh）を開くときの量。
func webpFrameDecodeBytes(body []byte, fw, fh int) int64 {
	return int64(fw) * int64(fh) * webpBytesPerPixel10(body) / 10
}
