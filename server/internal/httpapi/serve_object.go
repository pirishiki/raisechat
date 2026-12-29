package httpapi

import (
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/pirishiki/raisechat/server/internal/storage"
)

// serveObject は、置き場のファイルを流す。見出し（種類・ETag など）は、呼ぶ側が先に付けておく。
// http.ServeContent が、途中から読む頼み（Range）と、変わっていないかの確かめ（If-None-Match → 304）に応える。
//
// 範囲が 2 つ以上の頼み（bytes=0-1,5-9）は、範囲の指定がないものとして、全部を返す（L-176・Q-782。HTTP の決まりでは、
// 範囲の指定は無視してよい）。画面は使わない。ServeContent に任せると、1 つの頼みで置き場へ範囲の数だけ頼み、
// 別の流れ（goroutine）が読むので、置き場の故障が記録に残らないことがある。
//
// 画像には、本当の大きさを Server-Timing の size で付ける（L-179）。Firefox は、途中で切れた画像を「読めた」と言うので、
// 画面が、届いた量とこの大きさをくらべて気づく（web の lib/imageReads.ts）。304 と続きの読み（206）にも付ける。
func serveObject(w http.ResponseWriter, r *http.Request, obj storage.Object) {
	// 見出しは 2 行に分けても送れる。ServeContent が見るのは 1 行目だけなので、1 行目を見れば足りる。
	if strings.Contains(r.Header.Get("Range"), ",") {
		r = r.Clone(r.Context())
		r.Header.Del("Range")
	}
	if strings.HasPrefix(w.Header().Get("Content-Type"), "image/") {
		// 大きさは、記録（DB）の数字ではなく、いま流す実物から取る。分からなければ付けない（画面は今までどおり絵を出す）。
		// 位置は、はじめに戻す。戻せない故障は、すぐ下の ServeContent も同じ調べ方で気づき、500 を返す。
		if size, err := obj.Seek(0, io.SeekEnd); err == nil {
			if _, err := obj.Seek(0, io.SeekStart); err == nil {
				w.Header().Set("Server-Timing", fmt.Sprintf("size;dur=%d", size))
			}
		}
	}
	http.ServeContent(w, r, "", time.Time{}, obj)
}
