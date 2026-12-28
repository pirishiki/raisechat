package profile

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"slices"
	"strings"
	"testing"
)

// failuresWithReply は、故障なのに upload が返事を決めているもの（「パッケージ.名前」）。記録は要るので、expectedWhenSuperseded には足さない。
var failuresWithReply = []string{}

// 「故障ではない失敗」（断り）は、2 か所に手で書いてある：次のアバターが来た時に記録しない一覧（expectedWhenSuperseded）と、
// 断りごとの返事を決める所（httpapi の profileHandlers.upload）。片方だけに足すと、故障でないのに Error が出て、本物の故障が埋もれる。
// コードを読んで、同じ集まりかを比べる。読み取れない書き方（errors.As・別の関数への切り出しなど）は、黙って通さずに落とす。
func TestRefusalListsMatch(t *testing.T) {
	listed := listedRefusals(t)
	// 断りではなく、「打ち切られただけ」の印。返事は決めない。
	for _, mark := range []string{"context.Canceled", "profile.errSuperseded"} {
		i := slices.Index(listed, mark)
		if i < 0 {
			t.Fatalf("expectedWhenSuperseded に %s がありません：%v", mark, listed)
		}
		listed = slices.Delete(listed, i, i+1)
	}
	answered := slices.DeleteFunc(answeredRefusals(t), func(name string) bool { return slices.Contains(failuresWithReply, name) })
	wantPlainUse(t)
	if len(listed) == 0 || !slices.Equal(listed, answered) {
		t.Errorf("アバターの断りの一覧が、2 か所でちがいます。\n"+
			"断り（故障ではない）なら、両方に同じものを書いてください。\n"+
			"故障に返事を付けたのなら、expectedWhenSuperseded には足さず（足すと故障が記録に残らない）、この検査の failuresWithReply に足してください。\n"+
			"expectedWhenSuperseded（記録しない）：%v\nhttpapi の upload（返事を決める）：%v", listed, answered)
	}
}

// listedRefusals は、expectedWhenSuperseded の一覧の名前を返す。一覧のほかの部分は、下の形ちょうどでなければ落とす。
func listedRefusals(t *testing.T) []string {
	t.Helper()
	fn, fset, pkg := funcIn(t, "profile.go", "expectedWhenSuperseded")
	var names []string
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if lit, ok := n.(*ast.CompositeLit); ok {
			for _, e := range lit.Elts {
				names = append(names, errorName(t, pkg, e))
			}
			lit.Elts = nil
		}
		return true
	})
	var b bytes.Buffer
	if err := printer.Fprint(&b, fset, fn.Body); err != nil {
		t.Fatal(err)
	}
	// 一覧のどれかなら true を返すだけの形。
	const shape = `{ for _, expected := range []error{} { if errors.Is(err, expected) { return true } } return false }`
	if got := strings.Join(strings.Fields(b.String()), " "); got != shape {
		t.Fatalf("expectedWhenSuperseded が「一覧のどれかなら true」だけの形ではないので、比べられません：\n%s", got)
	}
	slices.Sort(names)
	return names
}

// answeredRefusals は、upload が errors.Is で見分けて返事を決めている名前を返す。err をほかの形で使っていたら落とす。
func answeredRefusals(t *testing.T) []string {
	t.Helper()
	fn, fset, pkg := funcIn(t, "../httpapi/profile.go", "upload")
	var names []string
	results := 0                 // Upload の結果を err で受けている所
	known := map[ast.Expr]bool{} // 読み取れる形で使われている err
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.AssignStmt: // up, err := …Upload(…)
			for _, l := range n.Lhs {
				known[l] = true
			}
			if call, ok := n.Rhs[0].(*ast.CallExpr); ok && len(n.Lhs) == 2 {
				sel, isSel := call.Fun.(*ast.SelectorExpr)
				got, isName := n.Lhs[1].(*ast.Ident)
				if isSel && sel.Sel.Name == "Upload" && isName && got.Name == "err" {
					results++
				}
			}
		case *ast.BinaryExpr: // err != nil
			if y, ok := n.Y.(*ast.Ident); ok && n.Op == token.NEQ && y.Name == "nil" {
				known[n.X] = true
			}
		case *ast.CallExpr:
			if sel, ok := n.Fun.(*ast.SelectorExpr); ok && len(n.Args) == 2 && sel.Sel.Name == "Is" {
				if x, ok := sel.X.(*ast.Ident); ok && x.Name == "errors" {
					known[n.Args[0]] = true
					names = append(names, errorName(t, pkg, n.Args[1]))
				}
			}
			if f, ok := n.Fun.(*ast.Ident); ok && f.Name == "writeInternalError" { // 故障として記録する
				known[n.Args[len(n.Args)-1]] = true
			}
		}
		return true
	})
	if results != 1 {
		t.Fatalf("httpapi の upload が、Upload の失敗を err という名前で 1 回だけ受ける形ではないので、比べられません（%d 回）", results)
	}
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok && id.Name == "err" && !known[id] {
			t.Errorf("%s：err の使い方を読み取れません。断りを見分けるなら errors.Is(err, 名前) で書き、ほかの使い方なら、この検査の known に形を足してください", fset.Position(id.Pos()))
		}
		return true
	})
	slices.Sort(names)
	return slices.Compact(names)
}

// wantPlainUse は、Upload が expectedWhenSuperseded の答えだけで記録するかを決めていることを確かめる
// （条件に別の失敗を足すと、一覧に出ないまま、故障の記録が消える）。
func wantPlainUse(t *testing.T) {
	t.Helper()
	fn, fset, _ := funcIn(t, "profile.go", "Upload")
	plain := 0
	ast.Inspect(fn.Body, func(n ast.Node) bool {
		if s, ok := n.(*ast.IfStmt); ok {
			var b bytes.Buffer
			if err := printer.Fprint(&b, fset, s.Cond); err != nil {
				t.Fatal(err)
			}
			if b.String() == "!expectedWhenSuperseded(err)" {
				plain++
			}
		}
		return true
	})
	if plain != 1 {
		t.Errorf("Upload に「if !expectedWhenSuperseded(err)」ちょうどの条件が %d 個あります（1 個のはず）。記録しない失敗は、条件ではなく expectedWhenSuperseded の一覧に足してください", plain)
	}
}

func funcIn(t *testing.T, file, name string) (*ast.FuncDecl, *token.FileSet, string) {
	t.Helper()
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, file, nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var found []*ast.FuncDecl
	for _, d := range f.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok && fn.Name.Name == name {
			found = append(found, fn)
		}
	}
	if len(found) != 1 {
		t.Fatalf("%s に関数 %s が %d 個あります（名前を変えたら、この検査も直す）", file, name, len(found))
	}
	return found[0], fset, f.Name.Name
}

// errorName は、エラーの名前を「パッケージ.名前」にそろえる。
func errorName(t *testing.T, pkg string, e ast.Expr) string {
	t.Helper()
	switch e := e.(type) {
	case *ast.Ident:
		return pkg + "." + e.Name
	case *ast.SelectorExpr:
		if x, ok := e.X.(*ast.Ident); ok {
			return x.Name + "." + e.Sel.Name
		}
	}
	t.Fatalf("名前でないエラーがあるので、比べられません（%T）", e)
	return ""
}
