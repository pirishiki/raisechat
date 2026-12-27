package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 終わりのない本文を、何かを変える受け口の全部に送って、どこかで必ず止まることを確かめる（docs/matrix-user-limits.md の段 4 の G3）。

// endlessBody は、終わりのない本文。測る側の歯止めとして、cap で止める（ためないので、メモリーは増えない）。
type endlessBody struct {
	// n は、読まれた量。返事を受け取ったあとも、通信の部品が裏で読み続けることがあるので、同時に触ってよい形で持つ。
	n   atomic.Int64
	cap int64
}

var errProbeCap = errors.New("歯止めまで読まれた")

func (b *endlessBody) Read(p []byte) (int, error) {
	if b.n.Load() >= b.cap {
		return 0, errProbeCap
	}
	for i := range p {
		p[i] = 'a'
	}
	b.n.Add(int64(len(p)))
	return len(p), nil
}

// G3：全部の「変える受け口」に終わりのない本文を送り、何 MB で止まるか（ログインあり・なし）。
func TestEndlessBodyStopsEverywhere(t *testing.T) {
	e := newRouteAuthEnv(t)
	srv := httptest.NewServer(e.h)
	defer srv.Close()
	const probeCap = 150 << 20
	for _, login := range []bool{false, true} {
		for _, r := range loadRoutes(t) {
			if r.method != http.MethodPost || (login && r.path == "/api/logout") {
				continue
			}
			values := missingValues
			if r.path == "/api/workspaces/{id}/conversations/{conversationID}/attachments" {
				values = e.existing
			}
			body := &endlessBody{cap: probeCap}
			ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
			req, err := http.NewRequestWithContext(ctx, r.method, srv.URL+fillPath(t, r, values), body)
			if err != nil {
				t.Fatal(err)
			}
			if login {
				req.AddCookie(e.owner)
			}
			res, err := http.DefaultTransport.RoundTrip(req)
			if err == nil {
				_ = res.Body.Close()
			}
			cancel()
			if errors.Is(err, errProbeCap) || errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("止まらない：%s（ログイン=%v）", r.pattern, login)
			}
		}
	}
}
