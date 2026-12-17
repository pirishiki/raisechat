package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// TestLogPathThroughRealHandler は、本物の受け口の重なり（reqctx.Watch・noStore・よそのサイトの守り・行き先の表）を通したとき、
// 打ち切りの記録に招待の合言葉が残らないことを確かめる（Q-367。PR 前のレビュー：素の行き先の表だけのテストでは、
// あいだの部品が呼び出しを写し直したときに、形（Pattern）が記録に届かなくなっても気づけない）。
func TestLogPathThroughRealHandler(t *testing.T) {
	const secret = "SECRETtokenSECRETtokenSECRETtokenSECRETtok"
	cases := []struct {
		name, method, path string
		headers            map[string]string
	}{
		// 行き先の表が形を入れる道（ログインなしで断られる）。
		{"確かめ（GET）", http.MethodGet, "/api/invites/" + secret, nil},
		// よその守りが、行き先の表より先に断る道（形がない）。
		{"よそのサイトからの参加（POST）", http.MethodPost, "/api/invites/" + secret + "/join",
			map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}},
		// 行き先の表にない道（画面の招待の道がこのサーバーに届いた）。
		{"画面の招待の道", http.MethodGet, "/invite/" + secret, nil},
	}
	h := NewHandler(fakePinger{}, nil, nil, nil, nil, nil, realtime.NewHub(), Options{})
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			lg := testlog.Capture(t)
			// 呼び出しの前に打ち切っておく（断りを書いたあとも打ち切られているので、見張りが Info を書く）。
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			req := httptest.NewRequestWithContext(ctx, c.method, c.path, nil)
			for k, v := range c.headers {
				req.Header.Set(k, v)
			}
			func() {
				defer func() { _ = recover() }()
				h.ServeHTTP(httptest.NewRecorder(), req)
			}()
			dump := lg.Dump()
			if !strings.Contains(dump, "path") {
				t.Fatalf("打ち切りの記録がありません（このテストが何も確かめていない）\n%s", dump)
			}
			if strings.Contains(dump, secret) {
				t.Errorf("記録に合言葉が残っています\n%s", dump)
			}
		})
	}
}

// TestLogPathKeepsPatternThroughRealHandler は、本物の重なりを通しても、行き先の表が入れた形（Pattern）が記録の口に届き、
// 伏せない段（変わらない語・番号）がそのまま残ることを確かめる。形が届かないと、形のない道の決まり（2 段より先の語を全部伏せる）になり、
// 「/api/workspaces/3/***」と出る。
func TestLogPathKeepsPatternThroughRealHandler(t *testing.T) {
	h := NewHandler(fakePinger{}, nil, nil, nil, nil, nil, realtime.NewHub(), Options{})
	lg := testlog.Capture(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	func() {
		defer func() { _ = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, http.MethodGet, "/api/workspaces/3/conversations/9/messages", nil))
	}()
	dump := lg.Dump()
	if !strings.Contains(dump, "/api/workspaces/3/conversations/9/messages") {
		t.Errorf("記録の道が、形のとおりに残っていません（形が記録の口に届いていない）\n%s", dump)
	}
}
