package media

import (
	"bytes"
	"encoding/binary"
	"errors"
	"hash/crc32"
)

// 写真の情報（EXIF：撮った場所・機械の名前・日時など）を消す（Q-184）。
//
// 絵の部分（圧縮されたデータ）には触らず、ファイルの「付け足しの箱」だけを外す。描き直さないので、画質は落ちない。
// 向きの印（EXIF の Orientation。1〜8）だけは残す。消すと、スマホで縦に撮った写真が横倒しに見えるため。
// 残すときは、元の EXIF をそのまま残さず、向きの印 1 つだけの小さい EXIF を作り直して入れる
// （元の EXIF の中の、ほかの情報を確実に落とすため）。

var errBroken = errors.New("ファイルの形が壊れています")

// exifHeader は、JPEG の APP1 の箱の頭に付く印。
var exifHeader = []byte("Exif\x00\x00")

// tiffOrientation は、EXIF の本体（TIFF の形）から向きの印を読む。読めなければ 1（回さない）。
func tiffOrientation(t []byte) int {
	if len(t) < 8 {
		return 1
	}
	var bo binary.ByteOrder
	switch string(t[:2]) {
	case "II":
		bo = binary.LittleEndian
	case "MM":
		bo = binary.BigEndian
	default:
		return 1
	}
	if bo.Uint16(t[2:4]) != 42 {
		return 1
	}
	// 最初の項目の一覧（IFD0）の場所。ここに Orientation（番号 0x0112）がある。
	off := uint64(bo.Uint32(t[4:8]))
	if off+2 > uint64(len(t)) {
		return 1
	}
	n := int(bo.Uint16(t[off : off+2]))
	p := int(off) + 2
	for i := range n {
		// 1 項目は 12 バイト：番号（2）・型（2）・数（4）・値（4）。
		e := p + 12*i
		if e+12 > len(t) {
			return 1
		}
		// 型 3 は SHORT（2 バイトの数）。値の場所の頭 2 バイトに入っている。
		if bo.Uint16(t[e:e+2]) == 0x0112 && bo.Uint16(t[e+2:e+4]) == 3 {
			if v := int(bo.Uint16(t[e+8 : e+10])); v >= 1 && v <= 8 {
				return v
			}
			return 1
		}
	}
	return 1
}

// minimalTIFF は、向きの印 1 つだけの EXIF の本体（TIFF の形・大きい桁が先）を作る。
func minimalTIFF(orientation int) []byte {
	b := []byte{
		'M', 'M', 0x00, 0x2A, // 並びの印と、TIFF の印 42
		0x00, 0x00, 0x00, 0x08, // IFD0 は 8 バイト目から
		0x00, 0x01, // 項目は 1 つ
		0x01, 0x12, // 番号 0x0112（Orientation）
		0x00, 0x03, // 型 3（SHORT）
		0x00, 0x00, 0x00, 0x01, // 数 1
		0x00, byte(orientation), 0x00, 0x00, // 値（頭 2 バイト）
		0x00, 0x00, 0x00, 0x00, // 次の IFD はない
	}
	return b
}

// stripJPEG は、JPEG から写真の情報の箱を外す。返すのは、外したあとのファイルと、元の向きの印。
//
// JPEG は「印（0xFF と番号）＋長さ＋中身」の箱が並び、SOS（0xFFDA）のあとに絵のデータが続く。
// 段々に細かくなる JPEG（プログレッシブ）は、SOS と絵のデータの組が何回も続き、その間にも箱が入る。
// 最後は EOI（0xFFD9。絵の終わりの印）。どこにあっても、次の箱を外す：
//   - APP1（0xFFE1）：EXIF と XMP（撮った場所・機械・日時・編集ソフトの記録など）
//   - APP13（0xFFED）：IPTC（撮った人・場所の文字など）
//   - COM（0xFFFE）：自由な文字
//   - APP2（0xFFE2）のうち MPF：後ろに付けた別の絵（おまけの小さい絵など）の場所の表。下で後ろを捨てるので、表も外す
//
// EOI より後ろは、全部捨てる（Q-192）。カメラ・スマホは、ここに別の JPEG（おまけの小さい絵・深さの絵など）を
// 付けることがあり、その中にも EXIF（撮った場所など）が入っているため。絵そのものは EOI までで全部。
//
// そのほか（APP0 の JFIF・APP2 の色の情報 ICC・APP14 の色の決まりなど、絵を読むのに要る箱）は残す。
func stripJPEG(d []byte) ([]byte, int, error) {
	if len(d) < 4 || d[0] != 0xFF || d[1] != 0xD8 {
		return nil, 1, errBroken
	}
	orientation := 1
	foundExif := false
	// head：最初の SOS より前の箱（APP0 は先頭に出すので別に持つ）。tail：最初の SOS から EOI まで。
	var app0, head [][]byte
	var tail bytes.Buffer
	inScans := false
	ended := false
	i := 2
	for !ended {
		if i >= len(d) {
			if !inScans {
				return nil, 1, errBroken
			}
			// EOI がないまま終わった（途中で切れたファイル）。後ろに何もないので、そのまま返す。
			break
		}
		if i+2 > len(d) || d[i] != 0xFF {
			return nil, 1, errBroken
		}
		marker := d[i+1]
		// keep：箱を残すときの書き先（最初の SOS の前は head、あとは tail）。
		keep := func(seg []byte) {
			if inScans {
				tail.Write(seg)
			} else {
				head = append(head, seg)
			}
		}
		switch {
		case marker == 0xFF:
			// 詰め物の 0xFF。1 つ進めて、次を見る。
			i++
			continue
		case marker == 0xD9:
			if !inScans {
				// 絵がないまま終わった。
				return nil, 1, errBroken
			}
			// 絵の終わり。ここで切る（後ろは捨てる）。
			tail.Write(d[i : i+2])
			ended = true
			continue
		case marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7):
			// 長さを持たない印。
			keep(d[i : i+2])
			i += 2
			continue
		}
		if i+4 > len(d) {
			return nil, 1, errBroken
		}
		l := int(d[i+2])<<8 | int(d[i+3])
		if l < 2 || i+2+l > len(d) {
			return nil, 1, errBroken
		}
		seg := d[i : i+2+l]
		payload := d[i+4 : i+2+l]
		next := i + 2 + l
		switch {
		case marker == 0xDA:
			// SOS。箱のあとに、絵のデータが続く。データの中の 0xFF は、0x00（データの 0xFF）か
			// RST（0xD0〜0xD7。区切り直しの印）が後ろに付く。それ以外の印が来たら、データの終わり。
			inScans = true
			tail.Write(seg)
			j := next
			for j < len(d) {
				if d[j] == 0xFF && j+1 < len(d) {
					m := d[j+1]
					if m != 0x00 && (m < 0xD0 || m > 0xD7) {
						break
					}
				}
				j++
			}
			tail.Write(d[next:j])
			i = j
			continue
		case marker == 0xE1:
			// 最初の EXIF から向きの印だけを読む。箱は、EXIF も XMP も外す。
			if !foundExif && bytes.HasPrefix(payload, exifHeader) {
				foundExif = true
				orientation = tiffOrientation(payload[len(exifHeader):])
			}
		case marker == 0xED || marker == 0xFE:
			// 外す。
		case marker == 0xE2 && bytes.HasPrefix(payload, mpfHeader):
			// 外す（後ろに付けた絵の表。後ろは捨てる）。
		case marker == 0xE0 && !inScans:
			app0 = append(app0, seg)
		default:
			keep(seg)
		}
		i = next
	}

	var out bytes.Buffer
	out.Grow(len(d))
	out.Write(d[:2])
	// JFIF（APP0）は先頭に置く決まりなので、作り直した EXIF より前に書く。
	for _, s := range app0 {
		out.Write(s)
	}
	if orientation != 1 {
		body := append(append([]byte{}, exifHeader...), minimalTIFF(orientation)...)
		l := len(body) + 2
		out.Write([]byte{0xFF, 0xE1, byte(l >> 8), byte(l)})
		out.Write(body)
	}
	for _, s := range head {
		out.Write(s)
	}
	out.Write(tail.Bytes())
	return out.Bytes(), orientation, nil
}

// mpfHeader は、APP2 の箱のうち、後ろに付けた別の絵の表（MPF）の頭に付く印。
var mpfHeader = []byte("MPF\x00")

// pngSignature は、PNG の頭の 8 バイト。
var pngSignature = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}

// stripPNG は、PNG から写真の情報の箱を外す。
//
// PNG は「長さ（4）＋種類（4）＋中身＋確かめの数（CRC。4）」の箱が並ぶ。次を外す：
//   - eXIf：EXIF
//   - tEXt・zTXt・iTXt：自由な文字（XMP もここに入る）
//   - tIME：最後に直した日時
//
// 向きの印があれば、向きだけの eXIf を作り直して、最初の箱（IHDR）のすぐあとに入れる。
func stripPNG(d []byte) ([]byte, int, error) {
	if !bytes.HasPrefix(d, pngSignature) {
		return nil, 1, errBroken
	}
	orientation := 1
	var chunks [][]byte
	i := len(pngSignature)
	for i < len(d) {
		if i+12 > len(d) {
			return nil, 1, errBroken
		}
		l := int(binary.BigEndian.Uint32(d[i : i+4]))
		if l < 0 || i+12+l > len(d) {
			return nil, 1, errBroken
		}
		typ := string(d[i+4 : i+8])
		chunk := d[i : i+12+l]
		switch typ {
		case "eXIf":
			if orientation == 1 {
				orientation = tiffOrientation(d[i+8 : i+8+l])
			}
		case "tEXt", "zTXt", "iTXt", "tIME":
			// 外す。
		default:
			chunks = append(chunks, chunk)
		}
		i += 12 + l
		if typ == "IEND" {
			break
		}
	}
	if len(chunks) == 0 || string(chunks[0][4:8]) != "IHDR" {
		return nil, 1, errBroken
	}

	var out bytes.Buffer
	out.Grow(len(d))
	out.Write(pngSignature)
	out.Write(chunks[0])
	if orientation != 1 {
		data := minimalTIFF(orientation)
		var head [8]byte
		binary.BigEndian.PutUint32(head[:4], uint32(len(data)))
		copy(head[4:], "eXIf")
		out.Write(head[:])
		out.Write(data)
		// CRC は、種類と中身から計算する。
		crc := crc32.ChecksumIEEE(append([]byte("eXIf"), data...))
		var tail [4]byte
		binary.BigEndian.PutUint32(tail[:], crc)
		out.Write(tail[:])
	}
	for _, c := range chunks[1:] {
		out.Write(c)
	}
	return out.Bytes(), orientation, nil
}

// stripWebP は、WebP から写真の情報の箱を外す。
//
// WebP は "RIFF"＋大きさ＋"WEBP" の入れ物の中に、「名前（4）＋長さ（4。小さい桁が先）＋中身（偶数バイトにそろえる）」の
// 箱が並ぶ。EXIF・XMP を持てるのは、最初の箱が VP8X（広げた形）のものだけ。次を外す：
//   - EXIF：EXIF
//   - "XMP "：XMP
//
// VP8X の「この箱がある」の印も直す。向きの印があれば、向きだけの EXIF を最後に入れ、印を立てる。
func stripWebP(d []byte) ([]byte, int, error) {
	if len(d) < 12 || string(d[:4]) != "RIFF" || string(d[8:12]) != "WEBP" {
		return nil, 1, errBroken
	}
	orientation := 1
	var chunks [][]byte
	i := 12
	for i < len(d) {
		if i+8 > len(d) {
			return nil, 1, errBroken
		}
		l := int(binary.LittleEndian.Uint32(d[i+4 : i+8]))
		padded := l + l%2
		if l < 0 || i+8+l > len(d) {
			return nil, 1, errBroken
		}
		end := min(i+8+padded, len(d))
		name := string(d[i : i+4])
		switch name {
		case "EXIF":
			payload := d[i+8 : i+8+l]
			// 書いた道具によって、頭に "Exif\0\0" が付くものと付かないものがある。
			payload = bytes.TrimPrefix(payload, exifHeader)
			if orientation == 1 {
				orientation = tiffOrientation(payload)
			}
		case "XMP ":
			// 外す。
		default:
			chunks = append(chunks, d[i:end])
		}
		i = end
	}
	if len(chunks) == 0 {
		return nil, 1, errBroken
	}
	// VP8X でない（簡単な形の）WebP は、写真の情報を持てない。
	extended := string(chunks[0][:4]) == "VP8X"
	if extended && len(chunks[0]) < 9 {
		return nil, 1, errBroken
	}

	var body bytes.Buffer
	body.Grow(len(d))
	for n, c := range chunks {
		if n == 0 && extended {
			vp8x := append([]byte{}, c...)
			// 印の場所（中身の 1 バイト目）。0x08 が EXIF、0x04 が XMP。
			flags := vp8x[8] &^ 0x0C
			if orientation != 1 {
				flags |= 0x08
			}
			vp8x[8] = flags
			body.Write(vp8x)
			continue
		}
		body.Write(c)
	}
	if extended && orientation != 1 {
		data := minimalTIFF(orientation)
		var head [8]byte
		copy(head[:4], "EXIF")
		binary.LittleEndian.PutUint32(head[4:], uint32(len(data)))
		body.Write(head[:])
		body.Write(data)
		if len(data)%2 == 1 {
			body.WriteByte(0)
		}
	} else if !extended {
		orientation = 1
	}

	var out bytes.Buffer
	out.Grow(body.Len() + 12)
	out.WriteString("RIFF")
	var size [4]byte
	binary.LittleEndian.PutUint32(size[:], uint32(body.Len()+4))
	out.Write(size[:])
	out.WriteString("WEBP")
	out.Write(body.Bytes())
	return out.Bytes(), orientation, nil
}
