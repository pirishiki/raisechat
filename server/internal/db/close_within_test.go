package db

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"testing"
	"time"
)

func TestCloseWaitDurations(t *testing.T) {
	if CloseWait != 5*time.Second {
		t.Errorf("DB の接続を閉じるのを待つ長さ = %v、ほしいのは 5s", CloseWait)
	}
}

// directCloses は、pool.Close() を直接呼ぶ所と、値として渡す所（CloseWithin(pool.Close, …)）を数える。
func directCloses(file *ast.File) (direct, passed int) {
	called := map[ast.Expr]bool{}
	ast.Inspect(file, func(n ast.Node) bool {
		if c, ok := n.(*ast.CallExpr); ok {
			called[c.Fun] = true
		}
		s, ok := n.(*ast.SelectorExpr)
		if !ok || s.Sel.Name != "Close" {
			return true
		}
		if x, ok := s.X.(*ast.Ident); ok && x.Name == "pool" {
			if called[s] {
				direct++
			} else {
				passed++
			}
		}
		return true
	})
	return direct, passed
}

// どの終わり方でも、DB を閉じる待ちに上限があるか（docs/matrix-patrol.md の K6・B10）。
// 直接閉じると、黙った DB で 20 秒ほど待つ。待って確かめるとテストが遅くなるので、書き方で確かめる。
func TestPoolIsClosedWithin(t *testing.T) {
	for _, path := range []string{"db.go", filepath.Join("..", "..", "cmd", "server", "main.go")} {
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		if direct, passed := directCloses(file); direct != 0 || passed != 1 {
			t.Errorf("%s：直接閉じる所 %d・上限つきで閉じる所 %d、ほしいのは 0 と 1", path, direct, passed)
		}
	}
}

// 検査そのものが、直接閉じる所を見つけるか。
func TestDirectClosesFinds(t *testing.T) {
	for body, want := range map[string][2]int{"pool.Close()": {1, 0}, "defer pool.Close()": {1, 0}, "CloseWithin(pool.Close, w)": {0, 1}, "other.Close()": {0, 0}} {
		file, err := parser.ParseFile(token.NewFileSet(), "x.go", "package x\nfunc f() { "+body+" }", 0)
		if err != nil {
			t.Fatal(err)
		}
		if direct, passed := directCloses(file); direct != want[0] || passed != want[1] {
			t.Errorf("%s = %d・%d、ほしいのは %v", body, direct, passed, want)
		}
	}
}
