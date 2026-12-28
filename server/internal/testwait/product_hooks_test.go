package testwait_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// 要件定義書の Q-550・Q-551：検索のテスト用の口（枠の作り方・止める所）は、本番では nil。
// 本番のコード（*_test.go でなく、testing も読みこまないファイル）が、口に値を入れる・testwait を読みこむと、
// 本番の検索が試しの枠で動いてしまうので、機械で止める。
// 口の名前が出てよいのは、口を宣言する所と、受け口から製品へ渡す所だけ。

// testHookNames は、テスト用の口の名前（項目・型・関数。型の名前だけで口を作る形も見つけるため）。
// 文字をつないで名前を作る反射（"Window"+"ForTest"）は見つけられない（PR 前のレビューで見る）。
var testHookNames = map[string]bool{
	"WindowForTest": true, "PauseForTest": true,
	"searchWindowForTest": true, "searchPauseForTest": true,
	"windowForTest": true, "pauseForTest": true,
	"userLimitClockForTest": true, // 操作の回数を数える時計
	"limitPartsForTest":     true, // 枠と順番の数・本文の残りの時間
	"SearchWindow":          true, "SearchPause": true, "searchWindow": true,
}

// testHookStructs は、口を持つ構造体。名前なしの書き方（SearchInput{a, b, …}）だと口の名前が出ないので、その形も見つける。
var testHookStructs = map[string]bool{"SearchInput": true, "SearchRefreshInput": true, "Options": true, "searchHandlers": true}

// testHookAllowed は、口の名前が出てよい本番のファイル（server/ からの道）。
var testHookAllowed = map[string]bool{
	"internal/message/search.go":         true, // SearchInput の口・searchWindow・pauseForTest
	"internal/message/search_refresh.go": true, // SearchRefreshInput の口
	"internal/httpapi/server.go":         true, // Options の口（小文字。テストだけが入れられる）を受け口へ渡す
	"internal/httpapi/search.go":         true, // 受け口から製品の入力へ渡す
}

// testHelperDirs は、testing を読みこんでよいテスト用の手伝いのパッケージ（テストからだけ読む。ここは検査しない）。
// 本番のファイルに testing を 1 行足して検査を外す形を止めるため、名前で持つ（新しく足すときは、ここに理由つきで足す）。
var testHelperDirs = map[string]bool{
	"internal/sqlwatch":  true, // SQL を数える見張り
	"internal/testconn":  true, // DB との通信の故障のまね
	"internal/testdb":    true, // テスト用の DB
	"internal/testlog":   true, // 記録を受け取る手伝い
	"internal/testredis": true, // テスト用の Redis
	"internal/testwait":  true, // 見切りと試しの枠
}

// hookUse は、本番のファイルで見つかった、口の名前・testwait の読みこみ。
// misuse は、口を宣言してつなぐだけの所（testHookAllowed）でも許さない使い方（口へ値を入れる・testwait・testing の読みこみ・型の別名）。
type hookUse struct {
	line   int
	what   string
	misuse bool
}

// structName は、合成リテラルの型の名前（パッケージの名前つきなら、その名前も）を返す。型引数つき（X[T]{…}）は、型の名前の部分で見る。
func structName(typ ast.Expr) (pkg, name string) {
	switch x := typ.(type) {
	case *ast.IndexExpr:
		typ = x.X
	case *ast.IndexListExpr:
		typ = x.X
	}
	switch x := typ.(type) {
	case *ast.Ident:
		return "", x.Name
	case *ast.SelectorExpr:
		if id, ok := x.X.(*ast.Ident); ok {
			return id.Name, x.Sel.Name
		}
		return "?", x.Sel.Name
	}
	return "", ""
}

// isHookStruct は、口を持つ構造体か。Options は httpapi のものだけ（redis.Options などほかの同じ名前を落とさない）。
func isHookStruct(filename, pkg, name string) bool {
	if !testHookStructs[name] {
		return false
	}
	if name == "Options" || name == "searchHandlers" {
		return pkg == "httpapi" || pkg == "" && strings.HasPrefix(filename, "internal/httpapi/")
	}
	return true
}

// isHookPassThrough は、口の値を、別の口から運ぶだけの式か（h.windowForTest・opts.searchWindowForTest・in.WindowForTest）。
func isHookPassThrough(e ast.Expr) bool {
	sel, ok := ast.Unparen(e).(*ast.SelectorExpr)
	return ok && testHookNames[sel.Sel.Name]
}

// productHookUses は、1 つのファイルの中身から、口の名前（名前・文字の中）と、テスト用の手伝い（testwait・testconn など）の読みこみを探す。
// product が false（テストのファイル・testHelperDirs の手伝い）なら、何も返さない。
func productHookUses(filename string, src []byte) (uses []hookUse, product bool, err error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, false, err
	}
	if strings.HasSuffix(filename, "_test.go") || testHelperDirs[path.Dir(filename)] {
		return nil, false, nil
	}
	for _, im := range f.Imports {
		p, _ := strconv.Unquote(im.Path.Value)
		// 別名・ドット・_ の読みこみも、道で見る。
		for dir := range testHelperDirs {
			// sqlwatch だけは、本番の db.go も読みこむ（見張りの口を DB の接続に付けるため）。
			if dir != "internal/sqlwatch" && strings.HasSuffix(p, "/"+dir) {
				uses = append(uses, hookUse{fset.Position(im.Pos()).Line, path.Base(dir) + " の読みこみ", true})
			}
		}
		if p == "testing" {
			uses = append(uses, hookUse{fset.Position(im.Pos()).Line, "testing の読みこみ（テスト用の手伝いの一覧 testHelperDirs にないファイル）", true})
		}
	}
	ast.Inspect(f, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.TypeSpec:
			// 型の別名（type In = message.SearchInput）を作ると、名前なしの書き方を名前で見つけられないので止める。
			if x.Assign.IsValid() {
				if pkg, name := structName(x.Type); isHookStruct(filename, pkg, name) {
					uses = append(uses, hookUse{fset.Position(x.Pos()).Line, "口を持つ構造体の型の別名 " + name, true})
				}
			}
		case *ast.CompositeLit:
			pkg, name := structName(x.Type)
			if isHookStruct(filename, pkg, name) {
				for _, el := range x.Elts {
					if _, keyed := el.(*ast.KeyValueExpr); !keyed {
						uses = append(uses, hookUse{fset.Position(x.Pos()).Line, "名前なしの " + name + "{…}", true})
						break
					}
				}
			}
		case *ast.KeyValueExpr:
			// 口の項目に、運ぶだけでない値（関数・nil 以外の名前など）を入れる形。宣言してつなぐ所でも許さない。
			if key, ok := x.Key.(*ast.Ident); ok && testHookNames[key.Name] && !isHookPassThrough(x.Value) {
				uses = append(uses, hookUse{fset.Position(x.Pos()).Line, "口 " + key.Name + " に値を入れる", true})
			}
		case *ast.AssignStmt:
			// 口へあとから入れる形（opts.searchWindowForTest = …・in.WindowForTest = …）。
			for _, l := range x.Lhs {
				if sel, ok := ast.Unparen(l).(*ast.SelectorExpr); ok && testHookNames[sel.Sel.Name] {
					uses = append(uses, hookUse{fset.Position(x.Pos()).Line, "口 " + sel.Sel.Name + " へ入れる", true})
				}
			}
		case *ast.Ident:
			if testHookNames[x.Name] {
				uses = append(uses, hookUse{fset.Position(x.Pos()).Line, x.Name, false})
			}
		case *ast.BasicLit:
			// 反射（FieldByName("WindowForTest") など）で入れる形も、名前の文字で見る。
			if x.Kind == token.STRING {
				for name := range testHookNames {
					if strings.Contains(x.Value, name) {
						uses = append(uses, hookUse{fset.Position(x.Pos()).Line, "文字の中の " + name, true})
					}
				}
			}
		}
		return true
	})
	return uses, true, nil
}

func TestProductDoesNotUseTestHooks(t *testing.T) {
	root := serverRoot(t)
	products := 0
	seenAllowed := map[string]bool{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if name := d.Name(); name == "node_modules" || name == "testdata" || strings.HasPrefix(name, ".") && p != root {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(p, ".go") {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		src, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		uses, product, err := productHookUses(rel, src)
		if err != nil {
			return err
		}
		if !product {
			return nil
		}
		products++
		if testHookAllowed[rel] {
			if len(uses) > 0 {
				seenAllowed[rel] = true
			}
			// 許したファイルでも、口を宣言して運ぶだけ。値を入れる・testwait や testing を読みこむ・型の別名は許さない。
			for _, u := range uses {
				if u.misuse {
					t.Errorf("%s:%d: 口を宣言してつなぐ所で、許さない使い方をしています（%s。口は本番では nil）", rel, u.line, u.what)
				}
			}
			return nil
		}
		for _, u := range uses {
			t.Errorf("%s:%d: 本番のコードが、テスト用の口（%s）を使っています（Q-550・Q-551。口は本番では nil）", rel, u.line, u.what)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// 空振り（読む場所をまちがえて 0 件で通る）を防ぐ。
	if products < 20 {
		t.Errorf("読んだ本番のファイルが %d 個しかありません（読む場所がずれていませんか）", products)
	}
	// 許したファイルに口がなくなったら、一覧から消す（古い許しを残さない）。
	for rel := range testHookAllowed {
		if !seenAllowed[rel] {
			t.Errorf("%s に口の名前がありません。testHookAllowed から消してください", rel)
		}
	}
}

// 口を宣言してつなぐ所（testHookAllowed）で許すのは、運ぶだけの形。値を入れる形は、そこでも落とす（misuse）。
func TestProductHookAllowedFileMisuse(t *testing.T) {
	cases := []struct {
		name, src string
		misuse    bool
	}{
		{"運ぶだけ", "package httpapi\nfunc F() { in := message.SearchInput{Timeout: h.timeout, WindowForTest: h.windowForTest}; _ = in }\n", false},
		{"既定の値を入れる", "package httpapi\nfunc (o Options) withDefaults() Options { o.searchWindowForTest = f; return o }\n", true},
		{"関数を作って入れる", "package httpapi\nfunc F() { _ = message.SearchInput{WindowForTest: func(ctx, d) (ctx, c) { return nil, nil }} }\n", true},
		{"名前で別の値を入れる", "package httpapi\nfunc F() { _ = &searchHandlers{windowForTest: makeWindow} }\n", true},
		{"testwait を読みこむ", "package httpapi\nimport \"github.com/p/server/internal/testwait\"\nvar _ = testwait.NewWindow\n", true},
	}
	for _, c := range cases {
		uses, _, err := productHookUses("internal/httpapi/server.go", []byte(c.src))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		got := false
		for _, u := range uses {
			got = got || u.misuse
		}
		if got != c.misuse {
			t.Errorf("%s: 許さない使い方を見つけた = %v（%v）、ほしいのは %v", c.name, got, uses, c.misuse)
		}
	}
}

// 壊したときに落ちるか：見つけたい書き方と、見つけなくてよい書き方。
func TestProductHookCheckCatches(t *testing.T) {
	cases := []struct {
		name, file, src string
		want            bool
	}{
		{"口に値を入れる", "internal/x/a.go", "package x\nvar in = message.SearchInput{WindowForTest: f}\n", true},
		{"あとから項目に入れる", "internal/x/a.go", "package x\nfunc F() { in.PauseForTest = f }\n", true},
		{"小文字の口", "internal/x/a.go", "package x\nvar o = Options{searchWindowForTest: f}\n", true},
		{"反射で入れる", "internal/x/a.go", "package x\nvar n = \"WindowForTest\"\n", true},
		{"testwait を読みこむ", "internal/x/a.go", "package x\nimport \"github.com/p/server/internal/testwait\"\nvar _ = testwait.NewWindow\n", true},
		{"testwait を別名で読みこむ", "internal/x/a.go", "package x\nimport tw \"github.com/p/server/internal/testwait\"\nvar _ = tw.NewWindow\n", true},
		{"testwait をドットで読みこむ", "internal/x/a.go", "package x\nimport . \"github.com/p/server/internal/testwait\"\nvar _ = NewWindow\n", true},
		{"testwait を _ で読みこむ", "internal/x/a.go", "package x\nimport _ \"github.com/p/server/internal/testwait\"\n", true},
		{"testconn を読みこむ", "internal/x/a.go", "package x\nimport \"github.com/p/server/internal/testconn\"\nvar _ = testconn.New\n", true},
		{"testdb を読みこむ", "internal/x/a.go", "package x\nimport \"github.com/p/server/internal/testdb\"\nvar _ = testdb.Open\n", true},
		{"sqlwatch は本番も読みこむ", "internal/db/db.go", "package db\nimport \"github.com/p/server/internal/sqlwatch\"\nvar _ = sqlwatch.Allowed\n", false},
		{"テストのファイル", "internal/x/a_test.go", "package x\nvar in = SearchInput{WindowForTest: f}\n", false},
		{"一覧にあるテスト用の手伝い", "internal/testdb/a.go", "package testdb\nimport \"testing\"\nvar in = SearchInput{WindowForTest: f}\nvar _ testing.TB\n", false},
		{"本番のファイルに testing を足して外そうとする", "internal/x/a.go", "package x\nimport \"testing\"\nvar _ testing.TB\n", true},
		{"型の別名を作ってから名前なしで書く", "internal/x/a.go", "package x\ntype In = message.SearchInput\nvar in = In{nil, 0}\n", true},
		{"型引数つきの名前なし", "internal/httpapi/a.go", "package httpapi\nvar o = Options[int]{false, 0}\n", true},
		{"ほかのパッケージの同じ名前の Options", "internal/x/a.go", "package x\nvar o = redis.Options{\"a\", 1}\n", false},
		{"型の名前だけで口を作る", "internal/x/a.go", "package x\nvar w message.SearchWindow = nil\n", true},
		{"名前なしの SearchInput", "internal/x/a.go", "package x\nvar in = message.SearchInput{nil, 0, 0, nil, 0, nil, f}\n", true},
		{"名前なしの Options", "internal/httpapi/a.go", "package httpapi\nvar o = Options{false, 0, 0, 0, nil, f}\n", true},
		{"名前なしの httpapi.Options", "cmd/server/main.go", "package main\nvar o = httpapi.Options{false, 0, 0, 0, nil, f}\n", true},
		{"名前つきの Options", "internal/x/a.go", "package x\nvar o = Options{CookieSecure: true}\n", false},
		{"関係のない名前", "internal/x/a.go", "package x\nvar windowFor = 1\n", false},
	}
	for _, c := range cases {
		uses, _, err := productHookUses(c.file, []byte(c.src))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := len(uses) > 0; got != c.want {
			t.Errorf("%s: 見つけた = %v（%v）、ほしいのは %v", c.name, got, uses, c.want)
		}
	}
}
