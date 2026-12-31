package profile

import (
	"go/ast"
	"go/parser"
	"go/token"
	"slices"
	"strings"
	"testing"
)

// failures は、Upload が返す名前のうち、故障（返事は 500 の共通の文で、受け口が Error に記録する）。断りではないので、返事を決めない。
var failures = []string{"profile.ErrStorage", "tmpfile.ErrDisk"}

// Upload が返す断りには、どれも返事（httpapi の profileHandlers.upload の case）が要る。
// 忘れると、断りなのに 500 になり、故障でない Error の記録が増えて、本物の故障が埋もれる。
// コードを読んで比べる。読み取れない書き方（errors.As・別の関数への切り出しなど）は、黙って通さずに落とす。
func TestRefusalsAnswered(t *testing.T) {
	answered := answeredRefusals(t)
	var returned []string
	for _, name := range []string{"Upload", "receiveAvatar", "makeAvatarHeld"} {
		fn, _, pkg := funcIn(t, "profile.go", name)
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			switch n := n.(type) {
			case *ast.CallExpr:
				if sel, ok := n.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Is" {
					return false // 見分けているだけで、返していない
				}
			case *ast.SelectorExpr:
				if x, ok := n.X.(*ast.Ident); ok && isErrName(n.Sel.Name) {
					returned = append(returned, x.Name+"."+n.Sel.Name)
				}
				return false
			case *ast.Ident:
				if isErrName(n.Name) {
					returned = append(returned, pkg+"."+n.Name)
				}
			}
			return true
		})
	}
	// アバターを作る部品（media.MakeAvatar）が返す断り。
	returned = append(returned, "media.ErrTooManyPixels", "media.ErrAvatarTooManyPixels")
	returned = slices.DeleteFunc(returned, func(name string) bool { return slices.Contains(failures, name) })
	slices.Sort(returned)
	if returned = slices.Compact(returned); !slices.Equal(returned, answered) {
		t.Errorf("アバターの断りと、返事を決めている所がちがいます。\n断りなら httpapi の upload に case を足し、故障なら、この検査の failures に足してください。\n"+
			"Upload が返す断り：%v\nhttpapi の upload が返事を決める物：%v", returned, answered)
	}
}

// isErrName は、決まった失敗の名前（ErrXxx）か（Errorf・ctx.Err は、ちがう）。
func isErrName(name string) bool {
	return len(name) > 3 && strings.HasPrefix(name, "Err") && name[3] >= 'A' && name[3] <= 'Z'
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
