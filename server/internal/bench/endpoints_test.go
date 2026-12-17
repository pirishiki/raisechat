package bench

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// TestS3CoversAllRoutes は、S3 の表が server.go の受け口と 1 対 1 かを見る（DB 設計書の 7.4「49 の受け口を全部」）。
// 受け口を足したのに S3 に足し忘れると、その受け口の速さが測られないまま「遅い所はない」と決めてしまうため。
func TestS3CoversAllRoutes(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "httpapi", "server.go"))
	if err != nil {
		t.Fatal(err)
	}
	server := map[string]bool{}
	for _, m := range regexp.MustCompile(`HandleFunc\("([A-Z]+ [^"]+)"`).FindAllStringSubmatch(string(src), -1) {
		server[m[1]] = true
	}
	if len(server) == 0 {
		t.Fatal("server.go から受け口を 1 つも拾えません（拾い方が壊れている）")
	}

	r := &s3{env: Env{Seed: Seeded{People: []SeededPerson{{}, {}}, Channels: []int64{1}}}}
	covered := map[string]string{}
	for _, rt := range r.routes() {
		p, ok := routePatterns[rt.name]
		if !ok {
			t.Errorf("S3 の %q に、server.go の形の対応（routePatterns）がありません", rt.name)
			continue
		}
		if prev, dup := covered[p]; dup {
			t.Errorf("%q を 2 つの行（%q と %q）が測っています", p, prev, rt.name)
		}
		covered[p] = rt.name
	}
	for p := range server {
		if _, ok := covered[p]; !ok {
			t.Errorf("server.go の受け口 %q を、S3 が測っていません", p)
		}
	}
	for p := range covered {
		if !server[p] {
			t.Errorf("S3 が測る %q は、server.go にありません", p)
		}
	}
	if len(routePatterns) != len(r.routes()) {
		t.Errorf("routePatterns が %d 個、S3 の表が %d 個（使っていない対応が残っている）", len(routePatterns), len(r.routes()))
	}
}

// TestParseTasklistMemory は、Windows の tasklist の返事から、メモリーの量を読む（S4）。
func TestParseTasklistMemory(t *testing.T) {
	cases := []struct {
		in   string
		want int64
		ok   bool
	}{
		{`"raisechat-server.exe","1234","Console","1","12,345 K"` + "\r\n", 12345 * 1024, true},
		{`"a.exe","1","Console","1","987 K"`, 987 * 1024, true},
		{`"a.exe","1","Console","1","1.234 K"`, 1234 * 1024, true},
		{`情報: 指定された条件に一致するタスクは実行されていません。`, 0, false},
		{``, 0, false},
	}
	for _, c := range cases {
		got, err := parseTasklistMemory(c.in)
		if (err == nil) != c.ok || got != c.want {
			t.Errorf("parseTasklistMemory(%q) = %d, %v（ほしいのは %d・読めるか %v）", c.in, got, err, c.want, c.ok)
		}
	}
}
