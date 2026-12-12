package media

import "strings"

// extensions は、中身の種類ごとの、名前の最後（拡張子）。先頭が、足すときに使うもの。
var extensions = map[string][]string{
	"image/jpeg": {".jpg", ".jpeg", ".jpe", ".jfif"},
	"image/png":  {".png"},
	"image/gif":  {".gif"},
	"image/webp": {".webp"},
	"video/mp4":  {".mp4", ".m4v"},
	"video/webm": {".webm"},
}

// DownloadName は、ダウンロードさせるときのファイル名（Q-194）。
// 名前の最後（拡張子）が中身の種類と合わなければ、中身に合わせる（中身が PNG なのに「a.jpg」なら「a.png」）。
// 合わない名前のまま保存すると、開けない・別のソフトで開くファイルになるため。
//   - 拡張子が中身と合っている（大文字・小文字は問わない）：そのまま
//   - 別の拡張子が付いている：その拡張子を置き換える
//   - 拡張子がない（点がない・先頭の点だけ・最後が点）：後ろに足す
//
// 画面の「保存」（web/src/api/attachments.ts の downloadName）も、同じ決まりで名前を作る。
func DownloadName(fileName, contentType string) string {
	exts, ok := extensions[contentType]
	if !ok {
		return fileName
	}
	dot := strings.LastIndex(fileName, ".")
	// 先頭の点（「.hidden」）・最後の点（「a.」）は、拡張子と見ない。
	if dot <= 0 || dot == len(fileName)-1 {
		return strings.TrimRight(fileName, ".") + exts[0]
	}
	ext := strings.ToLower(fileName[dot:])
	for _, e := range exts {
		if ext == e {
			return fileName
		}
	}
	return fileName[:dot] + exts[0]
}
