package reqctx_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// TestMaskAddresses は、IP アドレス（ポートつき・IPv6）を伏せ、ほかの文は残すことを確かめる（Q-375）。
func TestMaskAddresses(t *testing.T) {
	cases := []struct{ in, want string }{
		{"http: panic serving 203.0.113.5:51234: boom", "http: panic serving ***: boom"},
		{"http: TLS handshake error from [2001:db8::1]:443: EOF", "http: TLS handshake error from ***: EOF"},
		{"from [::1]:8080", "from ***"},
		{"from 10.0.0.1 and 192.168.1.20:80", "from *** and ***"},
		{"no address here 2026-12-17", "no address here 2026-12-17"},
		// 角かっこのない IPv6 は伏せない（net/http の住所はいつも角かっこつき。時刻を伏せないため。serverlog.go の前提）。
		// 角かっこのない IPv6 を書く記録を足すときは、ここが変わるように直す。
		{"at 12:34:56 from 2001:db8::1", "at 12:34:56 from 2001:db8::1"},
	}
	for _, c := range cases {
		if got := reqctx.MaskAddresses(c.in); got != c.want {
			t.Errorf("MaskAddresses(%q) = %q、%q のはず", c.in, got, c.want)
		}
	}
}

// TestServerErrorLogHidesPeerAddress は、本物の http.Server で受け口がパニックしたとき、
// 記録に相手の IP アドレスが残らないことを確かめる。
func TestServerErrorLogHidesPeerAddress(t *testing.T) {
	lg := testlog.Capture(t)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("わざと")
	}))
	srv.Config.ErrorLog = reqctx.NewServerErrorLog()
	srv.Start()
	defer srv.Close()
	if resp, err := http.Get(srv.URL); err == nil {
		resp.Body.Close()
	}
	srv.Close()
	dump := lg.Dump()
	if !strings.Contains(dump, "panic serving ***") {
		t.Fatalf("パニックの記録に *** がありません\n%s", dump)
	}
	if strings.Contains(dump, "127.0.0.1") {
		t.Errorf("記録に IP アドレスが残っています\n%s", dump)
	}
}
