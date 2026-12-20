package db_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 期限をテスト用に変える 2 つの入り口（db.WithCommitWindowForTests・db.WithCommitWindowFuncForTests）は、製品のコードから呼ばない
// （DB 設計書 5.1「作るときの名前」）。呼ぶと、確定の期限 15 秒が変わり、長さ 0 を返す関数なら全部の確定が期限切れになる。
// 名前の決まりだけでは守れないので、server/ の下の、テストでない .go を全部読んで、この 2 つの名前を使っていたら落とす。
// 入り口を通らずに、札へ直接入れる形（鍵 windowKey を internal/db の中で使う）も、同じく落とす。
//
// 置いてよいのは、作っている所（internal/db/tx.go）の、下の一覧の所だけ。ファイルを丸ごと許すと、tx.go の製品の関数
// （CommitToEnd など）が呼ぶ形を見落とすので、「どの関数の中の、どの名前か」まで決める。

var windowForTestsNames = map[string]bool{
	"WithCommitWindowForTests":     true,
	"WithCommitWindowFuncForTests": true,
}

// windowKeyName は、札に長さの関数を入れる鍵の名前。internal/db の中でだけ見る（ほかのパッケージからは書けない名前）。
const windowKeyName = "windowKey"

// windowForTestsFile は、作っている所。windowForTestsAllowed は、その中で使ってよい「関数の名前 + 使う名前」。
const windowForTestsFile = "internal/db/tx.go"

var windowForTestsAllowed = map[string]bool{
	"WithCommitWindowForTests WithCommitWindowFuncForTests": true, // 長さを 1 つ渡す形は、関数を渡す形を包む
	"WithCommitWindowFuncForTests windowKey":                true, // 札に入れる
	"commitWindow windowKey":                                true, // 札から取り出す
}

// windowUse は、名前を使っている所 1 つ。
type windowUse struct {
	line int
	fn   string // 使っている所を囲む関数の名前（関数の外なら空）
	name string
}

// windowForTestsUses は、src の中で、上の名前を「使っている」所を返す（関数・型として作っている所は数えない）。
// withKey が true なら、鍵 windowKey も見る。
func windowForTestsUses(filename string, src []byte, withKey bool) ([]windowUse, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, err
	}
	var uses []windowUse
	watched := func(name string) bool {
		return windowForTestsNames[name] || (withKey && name == windowKeyName)
	}
	// collect は、node の中の名前を集める。skip は、作っている所の名前（数えない）。
	collect := func(node ast.Node, fn string, skip *ast.Ident) {
		ast.Inspect(node, func(n ast.Node) bool {
			// 呼び出しだけでなく、変数に入れる・ほかの名前で包む・別名やドットで取りこむ形も見つけるため、名前の出てくる所を全部見る。
			if id, ok := n.(*ast.Ident); ok && id != skip && watched(id.Name) {
				uses = append(uses, windowUse{line: fset.Position(id.Pos()).Line, fn: fn, name: id.Name})
			}
			return true
		})
	}
	for _, d := range f.Decls {
		switch d := d.(type) {
		case *ast.FuncDecl:
			collect(d, d.Name.Name, d.Name)
		case *ast.GenDecl:
			for _, s := range d.Specs {
				if ts, ok := s.(*ast.TypeSpec); ok {
					collect(ts, "", ts.Name) // 型として作っている所の名前は数えない
					continue
				}
				collect(s, "", nil)
			}
		}
	}
	return uses, nil
}

// windowForTestsBad は、rel のファイルの uses のうち、置いてはいけないものを返す。
func windowForTestsBad(rel string, uses []windowUse) []windowUse {
	var bad []windowUse
	for _, u := range uses {
		if rel == windowForTestsFile && windowForTestsAllowed[u.fn+" "+u.name] {
			continue
		}
		bad = append(bad, u)
	}
	return bad
}

// TestWindowForTestsNotUsedInProduct は、製品のコードが、期限をテスト用に変える入り口を使っていないこと。
func TestWindowForTestsNotUsedInProduct(t *testing.T) {
	root := filepath.Join("..", "..") // テストは internal/db で動くので、../.. が server/
	files := 0
	sawOwn := false
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if rel == "node_modules" {
				return filepath.SkipDir // Go ではない
			}
			return nil
		}
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		files++
		src, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		uses, err := windowForTestsUses(path, src, strings.HasPrefix(rel, "internal/db/"))
		if err != nil {
			return err
		}
		if rel == windowForTestsFile {
			// 許した 3 つが、本当にそこにあること（名前を変えたのに一覧が古いまま、を見つける）。
			seen := map[string]bool{}
			for _, u := range uses {
				seen[u.fn+" "+u.name] = true
			}
			for k := range windowForTestsAllowed {
				if !seen[k] {
					t.Errorf("%s：許している使い方「%s」が見つかりません（一覧が古い）", rel, k)
				}
			}
			sawOwn = true
		}
		for _, u := range windowForTestsBad(rel, uses) {
			t.Errorf("%s:%d：製品のコードが、期限をテスト用に変える名前 %s を使っています（関数 %q の中。テストからだけ使う）", rel, u.line, u.name, u.fn)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// 読む場所をまちがえて「0 個読んで通った」にならないように、読んだ数と、作っている所を読んだことを見る。
	if files < 20 {
		t.Fatalf("読んだ製品のファイルが %d 個しかありません（server/ を読めていない）", files)
	}
	if !sawOwn {
		t.Fatalf("%s を読んでいません", windowForTestsFile)
	}
}

// TestWindowForTestsCheckCatches は、上の検査が、使い方の形を見つけること（検査そのもののテスト）。
func TestWindowForTestsCheckCatches(t *testing.T) {
	const own = windowForTestsFile
	cases := []struct {
		name string
		rel  string
		src  string
		want int
	}{
		{"呼ぶ", "internal/x/a.go", "package p\nimport \"x/db\"\nfunc F(c any) { db.WithCommitWindowForTests(c, 0) }\n", 1},
		{"関数の形を呼ぶ", "internal/x/a.go", "package p\nimport \"x/db\"\nfunc F(c any) { db.WithCommitWindowFuncForTests(c, nil) }\n", 1},
		{"変数に入れてから呼ぶ", "internal/x/a.go", "package p\nimport \"x/db\"\nfunc F(c any) { f := db.WithCommitWindowFuncForTests; f(c, nil) }\n", 1},
		{"別名で取りこんで呼ぶ", "internal/x/a.go", "package p\nimport d \"x/db\"\nfunc F(c any) { d.WithCommitWindowForTests(c, 0) }\n", 1},
		{"ドットで取りこんで呼ぶ", "internal/x/a.go", "package p\nimport . \"x/db\"\nfunc F(c any) { WithCommitWindowForTests(c, 0) }\n", 1},
		{"関数の外の変数に入れる", "internal/x/a.go", "package p\nimport \"x/db\"\nvar f = db.WithCommitWindowFuncForTests\n", 1},
		{"関係ない名前", "internal/x/a.go", "package p\nimport \"x/db\"\nfunc F(c any) { db.AfterCommit(c) }\n", 0},
		{"作っている所：許した 3 つだけ", own, "package db\ntype windowKey struct{}\nfunc WithCommitWindowForTests() { WithCommitWindowFuncForTests() }\nfunc WithCommitWindowFuncForTests() { _ = windowKey{} }\nfunc commitWindow() { _ = windowKey{} }\n", 0},
		{"作っている所：製品の関数が呼ぶ", own, "package db\nfunc WithCommitWindowForTests() {}\nfunc CommitToEnd() { WithCommitWindowForTests() }\n", 1},
		{"作っている所：製品の関数が鍵を使う", own, "package db\ntype windowKey struct{}\nfunc toEnd() { _ = windowKey{} }\n", 1},
		{"作っている所：関数を渡す形が、長さの形を呼ぶ（逆向き）", own, "package db\nfunc WithCommitWindowForTests() {}\nfunc WithCommitWindowFuncForTests() { WithCommitWindowForTests() }\n", 1},
		{"db のほかのファイルが鍵を直接使う", "internal/db/other.go", "package db\nfunc F() { _ = windowKey{} }\n", 1},
		{"db のほかのファイルが入り口を呼ぶ", "internal/db/other.go", "package db\nfunc F() { WithCommitWindowFuncForTests() }\n", 1},
		{"ほかのパッケージの同じ名前の鍵は別のもの", "internal/x/a.go", "package p\ntype windowKey struct{}\nfunc F() { _ = windowKey{} }\n", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			uses, err := windowForTestsUses(tc.rel, []byte(tc.src), strings.HasPrefix(tc.rel, "internal/db/"))
			if err != nil {
				t.Fatal(err)
			}
			if bad := windowForTestsBad(tc.rel, uses); len(bad) != tc.want {
				t.Errorf("見つけた数 = %d（%v）、ほしいのは %d", len(bad), bad, tc.want)
			}
		})
	}
}
