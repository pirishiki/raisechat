// Package media は、添付のファイルの中身を確かめる（機能定義書の F-16）。
//
//   - 種類は、名前の最後（拡張子）ではなく、ファイルの頭の中身で決める（Sniff）。
//   - 画像は、中身を読んで縦横が分かることまで確かめ、写真の情報（EXIF）を消す（PrepareImage。Q-184）。
//
// DB や置き場には触らない（決まった入力に決まった答えを返すだけ）ので、ここだけでテストできる。
package media

import (
	"bytes"
	"errors"
	"image"
	"net/http"

	// 縦横を読むための、画像の形ごとの読み手を登録する（image.DecodeConfig が使う）。
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"

	_ "golang.org/x/image/webp"
)

// 種類（DB の attachments.kind と同じ）。
const (
	KindImage = "image"
	KindVideo = "video"
)

// 大きさの上限（F-16。DB の決まりと同じ）。
const (
	MaxImageBytes = 10 * 1024 * 1024
	MaxVideoBytes = 100 * 1024 * 1024
	// MaxSide は、縦・横それぞれの上限（Q-190）。動画の縦横（画面が測って送る。Q-183）にも使う。
	MaxSide = 10000
)

// SniffLen は、種類を見分けるのに読む、ファイルの頭の長さ。
const SniffLen = 512

// ErrUnsupported は、使えない種類のファイル（「この種類のファイルは添付できません。」）。
var ErrUnsupported = errors.New("この種類のファイルは添付できません")

// ErrTooManyPixels は、画像の縦か横が 10,000 ピクセルをこえるとき（Q-190）。
var ErrTooManyPixels = errors.New("縦か横が大きすぎます")

// MaxBytes は、その種類の大きさの上限を返す。
func MaxBytes(kind string) int64 {
	if kind == KindVideo {
		return MaxVideoBytes
	}
	return MaxImageBytes
}

// Sniff は、ファイルの頭（SniffLen バイトまで）から、種類と、中身で確かめた形を返す。
// 使えない種類なら ErrUnsupported。
func Sniff(head []byte) (kind, contentType string, err error) {
	// net/http の見分け方は、決まった並びのバイト（画像・動画の頭に必ずある印）を見る。拡張子は見ない。
	switch http.DetectContentType(head) {
	case "image/jpeg":
		return KindImage, "image/jpeg", nil
	case "image/png":
		return KindImage, "image/png", nil
	case "image/gif":
		return KindImage, "image/gif", nil
	case "image/webp":
		return KindImage, "image/webp", nil
	case "video/mp4":
		return KindVideo, "video/mp4", nil
	case "video/webm":
		// WebM と Matroska（.mkv）は、頭の印が同じ。中の「文書の種類」が webm のものだけを受ける
		// （.mkv は、ブラウザによって再生できないため）。
		if isWebM(head) {
			return KindVideo, "video/webm", nil
		}
	}
	return "", "", ErrUnsupported
}

// isWebM は、EBML（WebM・Matroska の入れ物の形）の頭にある DocType が "webm" かを見る。
// DocType は、印 0x42 0x82、長さ（0x84＝4 バイト）、"webm" の並びで書かれる。
func isWebM(head []byte) bool {
	n := min(len(head), 64)
	return bytes.Contains(head[:n], []byte{0x42, 0x82, 0x84, 'w', 'e', 'b', 'm'})
}

// Image は、確かめたあとの画像。
type Image struct {
	// Data は、写真の情報を消したあとのファイル（置き場に入れるもの）。
	Data []byte
	// Width・Height は、向きの印で入れ替えたあとの縦横（画面に出す形。Q-184）。
	Width, Height int
}

// PrepareImage は、画像の中身を確かめて、写真の情報を消したものと縦横を返す（Q-184）。
// contentType は、Sniff で決めた形。中身を読む部品が、同じ形と分からなければ ErrUnsupported。
func PrepareImage(data []byte, contentType string) (Image, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || "image/"+format != contentType || cfg.Width <= 0 || cfg.Height <= 0 {
		// 頭だけ似せた壊れた画像・読めない画像は、種類が合わないものと同じに断る。
		return Image{}, ErrUnsupported
	}
	if cfg.Width > MaxSide || cfg.Height > MaxSide {
		return Image{}, ErrTooManyPixels
	}

	var out []byte
	orientation := 1
	switch contentType {
	case "image/jpeg":
		out, orientation, err = stripJPEG(data)
	case "image/png":
		out, orientation, err = stripPNG(data)
	case "image/webp":
		out, orientation, err = stripWebP(data)
	default:
		// GIF は、撮った場所などを持たないので、そのまま（F-16「写真の情報」）。
		out = data
	}
	if err != nil {
		return Image{}, ErrUnsupported
	}

	w, h := cfg.Width, cfg.Height
	// 向きの印 5〜8 は、90 度か 270 度回して見せる。画面に出る形は、縦と横が入れ替わる。
	if orientation >= 5 && orientation <= 8 {
		w, h = h, w
	}
	return Image{Data: out, Width: w, Height: h}, nil
}
