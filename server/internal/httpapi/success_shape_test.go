package httpapi

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// 機能定義書の C-14：画面が request() で成功と見るのは、204・JSON・画像だけ。ほかの形で成功を返すと、画面は「届かない」と出す（L-222）。
// そこで、返事をじかに書く行を全部拾い、204 のほかは、この表にある行と回数だけにする（JSON は writeJSON で返すので、拾われない）。
//
// ここで落ちたら：writeJSON か 204 で返す。どうしても別の形で返すなら、画面の isServerSuccess（web/src/api/client.ts）と C-14 も直してから、表に足す。
//
// 行の字を見るだけなので、拾えない形がある：何も書かずに終わる受け口（空の 200 になる）・返事の口を io.Writer などで受け取る関数の中・
// 表にある行はそのままで、渡す値の種類だけが変わる（アバターに画像でない物など）・ほかの package の受け口。足すときは人が見る。
var directReplies = map[string]int{
	`server.go: w.Header().Set("Content-Type", "application/json; charset=utf-8")`: 2, // writeJSON の中（500 の時と、ふつうの時）
	`server.go: w.WriteHeader(http.StatusInternalServerError)`:                     1, // writeJSON の中。JSON を作れなかった時の 500
	`server.go: w.WriteHeader(status)`:                                             1, // writeJSON の中
	`server.go: _, _ = w.Write(append(b, '\n'))`:                                   1, // writeJSON の中
	`profile.go: hd.Set("Content-Type", img.ContentType)`:                          1, // アバター。いつも画像
	`profile.go: serveObject(w, r, img.Object)`:                                    1, // アバター
	`attachment.go: hd.Set("Content-Type", f.ContentType)`:                         1, // 添付。動画もあるが、画面は request() で呼ばない
	`attachment.go: serveObject(w, r, f.Object)`:                                   1, // 添付
	`serve_object.go: http.ServeContent(w, r, "", time.Time{}, obj)`:               1, // 種類は、上の 2 つの受け口が付ける
	`realtime.go: k.ResponseWriter.WriteHeader(code)`:                              1, // /ws の切り替え。受け取った番号を、そのまま渡す
}

var (
	commentRE = regexp.MustCompile(`(?m)(^|\s)//.*$`)
	// 「(」のあとの改行。1 行にそろえてから見る。
	openRE = regexp.MustCompile(`\(\s+`)
	// 番号・種類・中身をじかに書く行と、返事の口（w）をほかの部品に渡す行（http.Redirect(w, …)・json.NewEncoder(w) など）。
	replyLineRE = regexp.MustCompile(`\.WriteHeader\(|(\.(Set|Add)\(|\[)"(?i:content-type)"|\bserveObject\(|\bw\.Write\(|\.[A-Z]\w*\(([^{}]*\W)?w[,)]|^w,`)
	// 返事の中身を書かない行：204・serveObject の始まり・次の受け口や、待ち時間・大きさ・Cookie の部品に渡すだけの物。
	// 500 の決まった文（writeJSON の中の []byte）も、成功ではないので見ない。
	notReplyRE = regexp.MustCompile(`^func serveObject\(|WriteHeader\(http\.StatusNoContent\)|\.(ServeHTTP|NewResponseController|MaxBytesReader|SetCookie)\(w[,)]|w\.Write\(\[\]byte\(.\{"code":"internal"`)
	// 返事の口の名前は w だけにする（ほかの名前だと、上の形で拾えない）。
	writerNameRE = regexp.MustCompile(`(\w+) +http\.ResponseWriter\b|(\w+) :?= w$`)
)

func TestSuccessReplyShapes(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]int{}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		src := openRE.ReplaceAllString(commentRE.ReplaceAllString(string(data), ""), "(")
		for _, line := range strings.Split(src, "\n") {
			line = strings.TrimSpace(line)
			for _, m := range writerNameRE.FindAllStringSubmatch(line, -1) {
				if m[1] != "w" {
					t.Errorf("返事の口（http.ResponseWriter）の名前は w にする：%s: %s", name, line)
				}
			}
			if replyLineRE.MatchString(line) && !notReplyRE.MatchString(line) {
				found[name+": "+line]++
			}
		}
	}
	for key, n := range found {
		if n > directReplies[key] {
			t.Errorf("204・writeJSON のほかの形で、返事を書いている（C-14。%d 回・表では %d 回）：%s", n, directReplies[key], key)
		}
	}
	// 表より少ないなら、拾えていないか、表が古い。
	for key, n := range directReplies {
		if found[key] < n {
			t.Errorf("表にある行が足りない（%d 回・表では %d 回）：%s", found[key], n, key)
		}
	}
}
