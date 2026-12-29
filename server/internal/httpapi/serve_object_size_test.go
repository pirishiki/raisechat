package httpapi

import (
	"errors"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
)

// brokenSeek は、大きさを調べられない（終わりへ移れない）ファイル。
type brokenSeek struct{ countedObject }

func (o *brokenSeek) Seek(offset int64, whence int) (int64, error) {
	if whence == io.SeekEnd {
		return 0, errors.New("置き場が答えない")
	}
	return o.countedObject.Seek(offset, whence)
}

// 画像には、いつも全部の大きさを付ける（続きの読み・304・頭だけ、でも）。動画と、大きさが分からないときは付けない（L-179）。
func TestServeObjectSize(t *testing.T) {
	const body = "0123456789"
	for _, c := range []struct {
		name, method, kind string
		head               map[string]string
		broken             bool
		code               int
		body, timing       string
	}{
		{"画像", "GET", "image/png", nil, false, 200, body, "size;dur=10"},
		{"画像・続きの読み", "GET", "image/webp", map[string]string{"Range": "bytes=4-"}, false, 206, "456789", "size;dur=10"},
		{"画像・範囲 2 つ", "GET", "image/gif", map[string]string{"Range": "bytes=1-2,5-6"}, false, 200, body, "size;dur=10"},
		{"画像・変わっていない", "GET", "image/jpeg", map[string]string{"If-None-Match": `"x"`}, false, 304, "", "size;dur=10"},
		{"画像・頭だけ", "HEAD", "image/png", nil, false, 200, "", "size;dur=10"},
		{"動画", "GET", "video/mp4", nil, false, 200, body, ""},
		{"画像・大きさが分からない", "GET", "image/png", nil, true, 500, "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := httptest.NewRequest(c.method, "/", nil)
			for k, v := range c.head {
				r.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			w.Header().Set("ETag", `"x"`)
			w.Header().Set("Content-Type", c.kind)
			counted := countedObject{Reader: strings.NewReader(body)}
			if c.broken {
				serveObject(w, r, &brokenSeek{counted})
			} else {
				serveObject(w, r, &counted)
			}
			got := w.Body.String()
			if c.broken {
				got = "" // 断りの文は、部品が決める
			}
			if w.Code != c.code || got != c.body || w.Header().Get("Server-Timing") != c.timing {
				t.Errorf("番号 %d・中身 %q・見出し %q、ほしいのは %d・%q・%q", w.Code, got, w.Header().Get("Server-Timing"), c.code, c.body, c.timing)
			}
		})
	}
}
