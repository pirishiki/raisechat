package bench

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// envPkgs は、環境変数を読み書きする関数を持つ標準のパッケージ。
var envPkgs = map[string]bool{"os": true, "syscall": true}

// envFuncs は、そのパッケージの、環境変数にふれる関数の名前。Getenv・LookupEnv は、名前を文字で 1 つ書いたときだけ数えられる。
// ほかは、どの名前を読むか数えられないので、製品のコードにあれば落とす。
var envFuncs = map[string]bool{
	"Getenv": true, "LookupEnv": true, "Environ": true, "ExpandEnv": true, "Expand": true,
	"Clearenv": true, "Setenv": true, "Unsetenv": true,
}

// envLibRe は、go.mod に入っていたら落とす、環境変数から設定を読むライブラリ（中で何を読むかを、この検査で数えられないため）。
var envLibRe = regexp.MustCompile(`(?m)^\s*(?:require\s+)?\S*(?:godotenv|spf13/viper|envconfig|caarlos0/env|cleanenv|knadh/koanf)\S*\s`)

// envReads は、1 つのファイルの、環境変数を読む所を構文の木で集める（import の別名・関数を値として使う所もふくむ）。
// names は文字で書いた名前、bad は数えられない読み方の場所。
func envReads(fset *token.FileSet, f *ast.File) (names, bad []string) {
	alias := map[string]bool{}
	for _, imp := range f.Imports {
		p, _ := strconv.Unquote(imp.Path.Value)
		if !envPkgs[p] {
			continue
		}
		name := path.Base(p)
		if imp.Name != nil {
			name = imp.Name.Name
		}
		switch name {
		case "_":
			continue
		case ".":
			bad = append(bad, fmt.Sprintf("%s：%q を . で読みこんでいる（Getenv をそのまま呼べるので数えられない）", fset.Position(imp.Pos()), p))
			continue
		}
		alias[name] = true
	}
	if len(alias) == 0 {
		return names, bad
	}
	isEnv := func(sel *ast.SelectorExpr) bool {
		id, ok := sel.X.(*ast.Ident)
		return ok && alias[id.Name] && envFuncs[sel.Sel.Name]
	}
	counted := map[*ast.SelectorExpr]bool{}
	// 1 回目：Getenv("名前")・LookupEnv("名前") を数える。
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || !isEnv(sel) || (sel.Sel.Name != "Getenv" && sel.Sel.Name != "LookupEnv") || len(call.Args) != 1 {
			return true
		}
		lit, ok := call.Args[0].(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return true
		}
		v, err := strconv.Unquote(lit.Value)
		if err != nil {
			return true
		}
		names = append(names, v)
		counted[sel] = true
		return true
	})
	// 2 回目：数えなかった読み方（名前が変数・関数を値として使う・Environ など）は、全部落とす。
	ast.Inspect(f, func(n ast.Node) bool {
		sel, ok := n.(*ast.SelectorExpr)
		if ok && isEnv(sel) && !counted[sel] {
			bad = append(bad, fmt.Sprintf("%s：%s.%s（どの名前を読むか数えられない）", fset.Position(sel.Pos()), sel.X.(*ast.Ident).Name, sel.Sel.Name))
		}
		return true
	})
	return names, bad
}

// TestProductEnvNamesMatchCode は、子に渡す前に消す一覧（ProductEnvNames）が、製品のコードが読む
// 環境変数の名前と同じかを確かめる（機械の検査。DB 設計書の 7.2「子に渡す環境変数」）。
// サーバーに新しい設定を足して一覧を直し忘れると、シェルの値が黙って子に渡るので、ここで落とす。
// 構文の木で読むので、import の別名・syscall・関数を値として使う書き方も見つかり、コメント・文字列の中は数えない。
func TestProductEnvNamesMatchCode(t *testing.T) {
	found := map[string]bool{}
	var bad []string
	root := filepath.Join("..", "..")
	fset := token.NewFileSet()
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			// 道具のフォルダーは製品ではない。node_modules・結果のフォルダーに Go のコードはない。
			if rel == "internal/bench" || rel == "cmd/bench" || rel == "bench-results" || d.Name() == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		f, err := parser.ParseFile(fset, p, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		names, b := envReads(fset, f)
		for _, n := range names {
			found[n] = true
		}
		bad = append(bad, b...)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(bad) > 0 {
		t.Errorf("環境変数を、名前を文字で書かずに読んでいる・書きかえている所があります（数えられない）:\n%s", strings.Join(bad, "\n"))
	}
	if len(found) == 0 {
		t.Fatal("製品のコードから環境変数の読み方が 1 つも見つからない（探す所がまちがっている）")
	}
	var missing, extra []string
	for name := range found {
		if !slices.Contains(ProductEnvNames, name) {
			missing = append(missing, name)
		}
	}
	for _, name := range ProductEnvNames {
		if !found[name] {
			extra = append(extra, name)
		}
	}
	slices.Sort(missing)
	slices.Sort(extra)
	if len(missing) > 0 {
		t.Errorf("製品が読むのに ProductEnvNames にない（子に渡る前に消せない）: %v", missing)
	}
	if len(extra) > 0 {
		t.Errorf("ProductEnvNames にあるが製品は読まない（一覧から消す）: %v", extra)
	}

	// 環境変数から設定を読むライブラリは、中で何を読むかを数えられないので、入れたら落とす。
	mod, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	if m := envLibRe.FindAllString(string(mod), -1); len(m) > 0 {
		t.Errorf("環境変数から設定を読むライブラリが go.mod にあります（ProductEnvNames に読む名前を足し、この検査を直す）: %v", m)
	}
}

// TestEnvReads_Catches は、検査が見つけるべき書き方を、本当に見つけること（検査の検査）。
func TestEnvReads_Catches(t *testing.T) {
	cases := map[string]struct {
		src      string
		names    []string
		badCount int
	}{
		"ふつう":         {`package p; import "os"; var a = os.Getenv("A"); var _, _ = os.LookupEnv("B")`, []string{"A", "B"}, 0},
		"別名":          {`package p; import o "os"; var a = o.Getenv("A")`, []string{"A"}, 0},
		"名前が変数":       {`package p; import "os"; var n = "A"; var a = os.Getenv(n)`, nil, 1},
		"関数を値として":     {`package p; import "os"; var f = os.Getenv`, nil, 1},
		"syscall":     {`package p; import "syscall"; var a, _ = syscall.Getenv("A")`, []string{"A"}, 0},
		"syscall の全部": {`package p; import "syscall"; var e = syscall.Environ()`, nil, 1},
		"全部を読む":       {`package p; import "os"; var e = os.Environ()`, nil, 1},
		"展開":          {`package p; import "os"; var e = os.ExpandEnv("$A")`, nil, 1},
		"書きかえ":        {`package p; import "os"; func f() { _ = os.Setenv("A", "x") }`, nil, 1},
		". で読みこむ":     {`package p; import . "os"; var a = Getenv("A")`, nil, 1},
		"コメントと文字列は数えない": {`package p; import "os"; // os.Getenv("C")
var s = "os.Getenv(\"D\")"; var _ = os.Args`, nil, 0},
		"改行をはさむ": {"package p; import \"os\"; var a = os.Getenv(\n\t\"A\",\n)", []string{"A"}, 0},
	}
	for why, c := range cases {
		fset := token.NewFileSet()
		f, err := parser.ParseFile(fset, "x.go", c.src, parser.SkipObjectResolution)
		if err != nil {
			t.Fatalf("%s：%v", why, err)
		}
		names, bad := envReads(fset, f)
		if !slices.Equal(names, c.names) || len(bad) != c.badCount {
			t.Errorf("%s：名前 %v・数えられない %d のはずが、名前 %v・数えられない %v", why, c.names, c.badCount, names, bad)
		}
	}
	for _, line := range []string{"require github.com/joho/godotenv v1.5.1\n", "\tgithub.com/spf13/viper v1.19.0\n", "\tgithub.com/caarlos0/env/v11 v11.0.0 // indirect\n"} {
		if !envLibRe.MatchString(line) {
			t.Errorf("go.mod の %q を見落とした", line)
		}
	}
	if envLibRe.MatchString("\tgithub.com/jackc/pgx/v5 v5.13.0\n") {
		t.Error("関係ないライブラリを、環境変数のライブラリとみなした")
	}
}
