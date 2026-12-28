package profile

import (
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"testing"
)

// 「故障ではない失敗」（断り）は、2 か所に手で書いてある：次のアバターが来た時に記録しない一覧（expectedWhenSuperseded）と、
// 断りごとの返事を決める所（httpapi の profileHandlers.upload）。片方だけに足すと、故障でないのに Error が出て、本物の故障が埋もれる。
// コードを読んで、同じ集まりかを比べる。
func TestRefusalListsMatch(t *testing.T) {
	listed := errorNames(t, "profile.go", "expectedWhenSuperseded", func(n ast.Node) []ast.Expr {
		if lit, ok := n.(*ast.CompositeLit); ok {
			return lit.Elts
		}
		return nil
	})
	// 断りではなく、「打ち切られただけ」の印。返事は決めない。
	for _, mark := range []string{"context.Canceled", "profile.errSuperseded"} {
		i := slices.Index(listed, mark)
		if i < 0 {
			t.Fatalf("expectedWhenSuperseded に %s がありません：%v", mark, listed)
		}
		listed = slices.Delete(listed, i, i+1)
	}
	answered := errorNames(t, "../httpapi/profile.go", "upload", func(n ast.Node) []ast.Expr {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 2 {
			return nil
		}
		if f, ok := call.Fun.(*ast.SelectorExpr); !ok || f.Sel.Name != "Is" {
			return nil
		}
		return call.Args[1:]
	})
	if len(listed) == 0 || !slices.Equal(listed, answered) {
		t.Errorf("アバターの断りの一覧が、2 か所でちがいます。両方に同じものを書いてください。\nexpectedWhenSuperseded（記録しない）：%v\nhttpapi の upload（返事を決める）：%v", listed, answered)
	}
}

// errorNames は、file の関数 fn の中で pick が選んだエラーの名前を、「パッケージ.名前」にそろえ、並べて返す。
func errorNames(t *testing.T, file, fn string, pick func(ast.Node) []ast.Expr) []string {
	t.Helper()
	f, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	found := 0
	for _, d := range f.Decls {
		decl, ok := d.(*ast.FuncDecl)
		if !ok || decl.Name.Name != fn {
			continue
		}
		found++
		ast.Inspect(decl.Body, func(n ast.Node) bool {
			for _, e := range pick(n) {
				switch e := e.(type) {
				case *ast.Ident:
					names = append(names, f.Name.Name+"."+e.Name)
				case *ast.SelectorExpr:
					names = append(names, e.X.(*ast.Ident).Name+"."+e.Sel.Name)
				default:
					t.Fatalf("%s の %s に、名前でないエラーがあります（%T）。この検査では比べられません", file, fn, e)
				}
			}
			return true
		})
	}
	if found != 1 {
		t.Fatalf("%s に関数 %s が %d 個あります（名前を変えたら、この検査も直す）", file, fn, found)
	}
	slices.Sort(names)
	return slices.Compact(names)
}
