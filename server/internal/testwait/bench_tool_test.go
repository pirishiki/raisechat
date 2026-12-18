package testwait_test

import (
	"fmt"
	"sort"
	"strings"
	"testing"
)

// benchToolDirs は、速さを測る道具（DB 設計書の「7. 速さの測り方」・要件定義書の Q-381）のフォルダー。
// 道具は手元で人が動かすだけで、本番のサーバーには入らない。そこで、本番のサーバーの決まりを守るための
// 2 つの検査（本番の長さの検査 TestProductDurationsChecked と、internal/db の TestNoDirectCommitOrCancelChecks の ①②）から、
// このフォルダーの製品のファイルを外す。道具のテスト（*_test.go）は、ほかと同じく時間の検査（TestTimingRules）を受ける。
// 外した範囲が本番に漏れないことは、下の TestProductDoesNotImportBench で見る。
var benchToolDirs = []string{"cmd/bench/", "internal/bench/"}

// isBenchTool は、server/ からの道 rel が、測る道具のフォルダーの中か。
func isBenchTool(rel string) bool {
	for _, d := range benchToolDirs {
		if strings.HasPrefix(rel, d) {
			return true
		}
	}
	return false
}

// benchImportIssues は、測る道具のフォルダーの外のファイル（テストもふくむ）が、道具のパッケージを読みこんでいる所を返す。
// 読みこむと、検査から外したコードが、本番のサーバーやほかのパッケージに入ってしまうため。
func benchImportIssues(files []checkedFile) []string {
	var issues []string
	for _, cf := range files {
		if isBenchTool(cf.rel) {
			continue
		}
		for _, im := range cf.file.Imports {
			p := strings.Trim(im.Path.Value, `"`)
			// 道具のパッケージは internal/bench（とその下）。cmd/bench は main なので読みこめない。
			if strings.HasSuffix(p, "/internal/bench") || strings.Contains(p, "/internal/bench/") {
				issues = append(issues, fmt.Sprintf("%s：測る道具のパッケージ %s を読みこんでいます（道具は本番に入れない。Q-381）", cf.rel, p))
			}
		}
	}
	sort.Strings(issues)
	return issues
}

// TestProductDoesNotImportBench は、測る道具のパッケージを、道具のフォルダーの外から読みこんでいないかを見る。
func TestProductDoesNotImportBench(t *testing.T) {
	for _, s := range benchImportIssues(loadServer(t)) {
		t.Error(s)
	}
}

// TestProductDoesNotImportBenchCatches は、上の検査が、外から読みこむ所を見つけ、道具の中は数えないかを、見本で確かめる。
func TestProductDoesNotImportBenchCatches(t *testing.T) {
	bad := checkSource(t, "internal/httpapi/x.go", []byte("package httpapi\nimport _ \"github.com/pirishiki/raisechat/server/internal/bench\"\n"))
	badTest := checkSource(t, "internal/message/x_test.go", []byte("package message\nimport _ \"github.com/pirishiki/raisechat/server/internal/bench/sub\"\n"))
	inside := checkSource(t, "cmd/bench/main.go", []byte("package main\nimport _ \"github.com/pirishiki/raisechat/server/internal/bench\"\n"))
	similar := checkSource(t, "internal/httpapi/y.go", []byte("package httpapi\nimport _ \"github.com/pirishiki/raisechat/server/internal/benchmark\"\n"))
	got := strings.Join(benchImportIssues([]checkedFile{bad, badTest, inside, similar}), "\n")
	for _, want := range []string{"internal/httpapi/x.go：", "internal/message/x_test.go："} {
		if !strings.Contains(got, want) {
			t.Errorf("「%s」を見つけられません。見つけたもの：\n%s", want, got)
		}
	}
	for _, notWant := range []string{"cmd/bench/main.go", "internal/httpapi/y.go"} {
		if strings.Contains(got, notWant) {
			t.Errorf("数えてはいけない %s まで数えています：\n%s", notWant, got)
		}
	}
	// 外すのは道具のフォルダーちょうどだけ（名前が似たフォルダーは外さない）。
	for rel, want := range map[string]bool{
		"cmd/bench/main.go": true, "internal/bench/seed.go": true,
		"cmd/benchx/main.go": false, "internal/benchmark/a.go": false, "cmd/server/main.go": false,
	} {
		if got := isBenchTool(rel); got != want {
			t.Errorf("isBenchTool(%q) = %v、ほしいのは %v", rel, got, want)
		}
	}
}

// TestProductDurationsSkipsBenchTool は、本番の長さの検査が、道具の製品のファイルだけを外し、
// 道具のテストのファイルは外さない（時間の検査の対象のまま）ことを、見本で確かめる。
func TestProductDurationsSkipsBenchTool(t *testing.T) {
	tool := checkSource(t, "internal/bench/a.go", []byte("package bench\nimport \"time\"\nconst wait = time.Second\nfunc F() { _ = 3 * time.Second }\n"))
	prod := checkSource(t, "internal/benchmark/a.go", []byte("package benchmark\nimport \"time\"\nconst wait = time.Second\n"))
	got := strings.Join(productDurationIssues([]checkedFile{tool, prod}), "\n")
	if strings.Contains(got, "internal/bench/a.go") {
		t.Errorf("道具のファイルまで数えています：\n%s", got)
	}
	if !strings.Contains(got, "internal/benchmark/a.go") {
		t.Errorf("名前が似た製品のフォルダーを外しています：\n%s", got)
	}
	if !reportTiming(checkSource(t, "internal/bench/a_test.go", []byte("package bench\n"))) {
		t.Error("道具のテストのファイルが、時間の検査の対象から外れています")
	}
}
