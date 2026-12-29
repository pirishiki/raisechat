package storage

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// 置き場が、頭の答えた大きさより短い中身を返して、ふつうに終わっても、故障として Error が 1 行残る（表の E17。Q-788）。
// 正しく終わる頼み（範囲・終わりから・長さなし）では、残らない。
func TestReadShort(t *testing.T) {
	for _, c := range []struct {
		name       string
		send       int
		chunked    bool
		rng        string
		errs, code int
	}{
		{"E17/S3", 60000, false, "", 1, 200}, {"長さなし/E17/S3", 60000, true, "", 1, 200}, {"E17/S2", 0, false, "", 1, 200},
		{"ちょうど", 100000, false, "", 0, 200}, {"ちょうど・長さなし", 100000, true, "", 0, 200}, {"長すぎる", 120000, true, "", 0, 200},
		{"範囲", 100, false, "bytes=100-199", 0, 206}, {"範囲・短い", 50, false, "bytes=100-199", 1, 206}, {"終わりの範囲", 100, false, "bytes=-100", 0, 206}, {"E17/S4", 32 << 20, false, "", 1, 200},
	} {
		t.Run(c.name, func(t *testing.T) {
			log := testlog.Capture(t)
			back := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Query().Has("location") {
					_, _ = io.WriteString(w, `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>`)
					return
				}
				w.Header().Set("ETag", `"x"`)
				w.Header().Set("Last-Modified", "Mon, 28 Dec 2026 00:00:00 GMT")
				if r.Method == http.MethodHead {
					size := 100000
					if c.name == "E17/S4" {
						size = 64 << 20
					}
					w.Header().Set("Content-Length", strconv.Itoa(size))
					return
				}
				if !c.chunked {
					w.Header().Set("Content-Length", strconv.Itoa(c.send))
				}
				if r.Header.Get("Range") != "" {
					w.WriteHeader(206)
				}
				_, _ = w.Write(make([]byte, c.send))
			}))
			defer back.Close()
			s, err := Open(Config{Endpoint: back.URL, AccessKey: "a", SecretKey: "b", Bucket: "bucket"})
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan struct{})
			front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(done)
				reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					o, err := s.Open(r.Context(), "k")
					if err != nil {
						t.Error(err)
						return
					}
					defer func() { _ = o.Close() }()
					w.Header().Set("Content-Type", "video/mp4")
					http.ServeContent(w, r, "", time.Time{}, o)
				})).ServeHTTP(w, r)
			}))
			defer front.Close()
			req, _ := http.NewRequest("GET", front.URL, nil)
			if c.rng != "" {
				req.Header.Set("Range", c.rng)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			if c.name == "E17/S4" {
				_, _ = io.CopyN(io.Discard, res.Body, 1<<10)
				time.Sleep(time.Second) // 相手が受け取りを止めている
				select {
				case <-done:
					t.Error("止まっている間に終わった")
				default:
				}
			}
			n, err := io.Copy(io.Discard, res.Body)
			<-done
			got := len(log.AtLevel(slog.LevelError))
			t.Log(res.StatusCode, n, err, log.Dump())
			if c.errs == 1 && !strings.Contains(log.Dump(), "バイトで終わりました") {
				t.Error("記録の文がちがう")
			}
			if got != c.errs || res.StatusCode != c.code || (err == nil) != (c.errs == 0) {
				t.Errorf("Error %d（ほしいのは %d）", got, c.errs)
			}
		})
	}
}
