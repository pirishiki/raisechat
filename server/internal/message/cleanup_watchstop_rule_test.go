package message

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// TestCleanupFuncsStartWithWatchStop は、片づけ（cleanup.go）の中で記録の口 reqctx.LogFailure を呼ぶ関数が、
// 最初の文で `ctx = reqctx.WatchStop(ctx)` をしているかを見る機械の検査（機能定義書 2.5・DB 設計書 5.1 の
// 「片づけ（定期的な処理）× 観点」）。呼び忘れると、止める合図で打ち切られた失敗の Warn が、止めるたびに並ぶ。
// 新しい片づけを足したときの呼び忘れを、書いた時点で見つけるためのもの（L-47 の差分の再レビュー 2 回目の指摘 F）。
func TestCleanupFuncsStartWithWatchStop(t *testing.T) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, "cleanup.go", nil, 0)
	if err != nil {
		t.Fatalf("cleanup.go を読めません: %v", err)
	}
	checked := 0
	for _, d := range f.Decls {
		fn, ok := d.(*ast.FuncDecl)
		if !ok || fn.Body == nil || !callsLogFailure(fn.Body) {
			continue
		}
		checked++
		if !startsWithWatchStop(fn.Body) {
			t.Errorf("cleanup.go の %s は reqctx.LogFailure を呼ぶのに、最初の文が `ctx = reqctx.WatchStop(ctx)` ではありません（%s）",
				fn.Name.Name, fset.Position(fn.Pos()))
		}
	}
	// 検査が何も見ていない（関数の名前や形が変わって当たらなくなった）ときに、黙って通らないようにする。
	if checked == 0 {
		t.Fatal("cleanup.go に reqctx.LogFailure を呼ぶ関数が 1 つも見つかりません。検査の当て方を見直してください")
	}
}

// callsLogFailure は、本体の中に reqctx.LogFailure の呼び出しがあるかを返す（中の関数リテラルも含む）。
func callsLogFailure(body *ast.BlockStmt) bool {
	found := false
	ast.Inspect(body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok && isSelector(call.Fun, "reqctx", "LogFailure") {
			found = true
		}
		return !found
	})
	return found
}

// startsWithWatchStop は、最初の文が `ctx = reqctx.WatchStop(ctx)` かを返す。
func startsWithWatchStop(body *ast.BlockStmt) bool {
	if len(body.List) == 0 {
		return false
	}
	as, ok := body.List[0].(*ast.AssignStmt)
	if !ok || as.Tok != token.ASSIGN || len(as.Lhs) != 1 || len(as.Rhs) != 1 {
		return false
	}
	lhs, ok := as.Lhs[0].(*ast.Ident)
	if !ok || lhs.Name != "ctx" {
		return false
	}
	call, ok := as.Rhs[0].(*ast.CallExpr)
	if !ok || !isSelector(call.Fun, "reqctx", "WatchStop") || len(call.Args) != 1 {
		return false
	}
	arg, ok := call.Args[0].(*ast.Ident)
	return ok && arg.Name == "ctx"
}

func isSelector(e ast.Expr, pkg, name string) bool {
	sel, ok := e.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != name {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == pkg
}
