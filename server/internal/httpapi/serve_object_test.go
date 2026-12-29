package httpapi

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// countedObject は、読む位置を変えた回数を数えるファイル。
type countedObject struct {
	*strings.Reader
	starts int // 終わりから大きさを調べる分と、はじめに戻る分をのぞいた、位置の移動
}

func (o *countedObject) Seek(offset int64, whence int) (int64, error) {
	if whence == io.SeekStart && offset > 0 {
		o.starts++
	}
	return o.Reader.Seek(offset, whence)
}
func (*countedObject) Close() error { return nil }

// 範囲が 2 つ以上の頼みには、全部を返す（置き場へ、範囲の数だけ頼まない。L-176）。ほかの頼み方は、今までどおり。
func TestServeObjectRanges(t *testing.T) {
	const body = "0123456789"
	for _, c := range []struct {
		name, method string
		head         map[string]string
		code         int
		body         string
		starts       int
	}{
		{"範囲なし", "GET", nil, 200, body, 0},
		{"範囲 1 つ", "GET", map[string]string{"Range": "bytes=2-4"}, 206, "234", 1},
		{"終わりから", "GET", map[string]string{"Range": "bytes=-3"}, 206, "789", 1},
		{"最初の 1 バイト（画面の聞き直し）", "GET", map[string]string{"Range": "bytes=0-0"}, 206, "0", 0},
		{"満たせない範囲", "GET", map[string]string{"Range": "bytes=50-"}, 416, "", 0},
		{"範囲 2 つ", "GET", map[string]string{"Range": "bytes=1-2,5-6"}, 200, body, 0},
		{"範囲 3 つ・逆の順", "GET", map[string]string{"Range": "bytes=-1, 3-4 ,0-0"}, 200, body, 0},
		{"変わっていない", "GET", map[string]string{"If-None-Match": `"x"`}, 304, "", 0},
		{"変わっていない・範囲 2 つ", "GET", map[string]string{"If-None-Match": `"x"`, "Range": "bytes=1-2,5-6"}, 304, "", 0},
		{"頭だけ", "HEAD", nil, 200, "", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(c.method, "/", nil)
			for k, v := range c.head {
				r.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			w.Header().Set("ETag", `"x"`)
			w.Header().Set("Content-Type", "video/mp4")
			o := &countedObject{Reader: strings.NewReader(body)}
			serveObject(w, r, o)
			got := w.Body.String()
			if c.code == http.StatusRequestedRangeNotSatisfiable {
				got = "" // 断りの文は、部品が決める
			}
			if w.Code != c.code || got != c.body || o.starts != c.starts {
				t.Errorf("番号 %d・中身 %q・移動 %d、ほしいのは %d・%q・%d", w.Code, got, o.starts, c.code, c.body, c.starts)
			}
			if v := c.head["Range"]; r.Header.Get("Range") != v {
				t.Errorf("呼び出しの見出しを書きかえた：%q → %q", v, r.Header.Get("Range"))
			}
		})
	}
}
