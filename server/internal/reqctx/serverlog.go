package reqctx

import (
	"bytes"
	"log"
	"log/slog"
	"regexp"
)

// サーバーの仕組み（net/http）が自分で書く記録から、接続元の IP アドレスを伏せる（機能定義書の A-20・Q-375）。
//
// net/http は、受け口がパニックしたとき（「http: panic serving 203.0.113.5:51234: …」）や、
// 接続の失敗のときに、相手の IP アドレスとポートを記録に書く。プライバシーポリシーは
// 「このサービスのプログラムでは IP アドレスを記録しない」と書いているので、ここで伏せてから記録する。

var (
	// IPv4（1.2.3.4、ポートつきも）と、角かっこの IPv6（[::1]:8080 など）。
	// IPv6 は角かっこつきだけを伏せる。net/http が書く相手の住所は、いつも「住所:ポート」の形（RemoteAddr）で、
	// IPv6 ならかならず角かっこが付くため。角かっこのない IPv6 まで探すと、時刻（12:34:56）なども伏せてしまう。
	// 角かっこのない IPv6 を書く記録を足すときは、ここも直す。
	ipv4Pattern = regexp.MustCompile(`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`)
	ipv6Pattern = regexp.MustCompile(`\[[0-9A-Fa-f:.%a-zA-Z]*:[0-9A-Fa-f:.%a-zA-Z]*\](?::\d+)?`)
)

// MaskAddresses は、文の中の IP アドレス（とポート）を *** に替える。
func MaskAddresses(s string) string {
	s = ipv6Pattern.ReplaceAllString(s, maskedSegment)
	return ipv4Pattern.ReplaceAllString(s, maskedSegment)
}

type maskedWriter struct{}

func (maskedWriter) Write(p []byte) (int, error) {
	slog.Warn(MaskAddresses(string(bytes.TrimRight(p, "\n"))))
	return len(p), nil
}

// NewServerErrorLog は、http.Server の ErrorLog に入れる記録の口を返す（IP アドレスを伏せて、Warn で書く）。
func NewServerErrorLog() *log.Logger {
	return log.New(maskedWriter{}, "", 0)
}
