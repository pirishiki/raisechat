package db

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
)

// 機械の検査（docs/matrix-slow-and-heavy.md の H32）：DB につなぐ所は、テストも、相手が去ったときの待ち（LeaveGrace）を付ける。
// 付け忘れたテストは、途中で切る場面で、本番と違う動き（接続が捨てられる・終わった文が失敗になる）を確かめてしまう。
//
// server/ の下の全部の .go を読み、
//   - pgxpool.NewWithConfig( を呼ぶ関数の中に、UseLeaveGrace( か、待つ長さを自分で決める graceHandler( があること
//   - 設定を渡せない pgxpool.New(・pgx.Connect(・pgx.ConnectConfig( を使わないこと
// を確かめる。型は読まないので、別名の import と、関数の値として渡す形は見つからない。

// missingGrace は、src の中で決まりに合わない所を「行番号の文」で返す。
func missingGrace(fset *token.FileSet, file *ast.File) (bad []token.Position) {
	for _, d := range file.Decls {
		var opens []token.Pos
		has := false
		ast.Inspect(d, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			name := ""
			switch f := call.Fun.(type) {
			case *ast.Ident:
				name = f.Name
			case *ast.SelectorExpr:
				name = f.Sel.Name
				if x, ok := f.X.(*ast.Ident); ok {
					switch x.Name + "." + name {
					case "pgxpool.NewWithConfig":
						opens = append(opens, call.Pos())
					case "pgxpool.New", "pgx.Connect", "pgx.ConnectConfig":
						bad = append(bad, fset.Position(call.Pos()))
					}
				}
			}
			if name == "UseLeaveGrace" || name == "graceHandler" {
				has = true
			}
			return true
		})
		if !has {
			for _, p := range opens {
				bad = append(bad, fset.Position(p))
			}
		}
	}
	return bad
}

func TestEveryPoolUsesLeaveGrace(t *testing.T) {
	seen := 0
	err := filepath.WalkDir(filepath.Join("..", ".."), func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") {
			return err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		seen++
		for _, p := range missingGrace(fset, file) {
			t.Errorf("%s：DB につなぐのに db.UseLeaveGrace を付けていない（本番と違う動きになる）", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if seen < 100 {
		t.Fatalf("読んだファイルが %d 個しかない。場所がちがう", seen)
	}
}

// 検査そのものが、付け忘れを見つけるか。
func TestMissingGraceFinds(t *testing.T) {
	for _, c := range []struct {
		name, body string
		want       int
	}{
		{"付けた", `UseLeaveGrace(cfg); pgxpool.NewWithConfig(ctx, cfg)`, 0},
		{"外の名前で付けた", `db.UseLeaveGrace(cfg); pgxpool.NewWithConfig(ctx, cfg)`, 0},
		{"付け忘れ", `pgxpool.NewWithConfig(ctx, cfg)`, 1},
		{"中の関数で付け忘れ", `func() { pgxpool.NewWithConfig(ctx, cfg) }()`, 1},
		{"設定を渡せない形", `UseLeaveGrace(cfg); pgxpool.New(ctx, url)`, 1},
		{"1 本だけつなぐ", `pgx.Connect(ctx, url)`, 1},
	} {
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, "x.go", "package x\nfunc f() { "+c.body+" }", 0)
		if err != nil {
			t.Fatal(err)
		}
		if got := len(missingGrace(fset, file)); got != c.want {
			t.Errorf("%s：%d 個、ほしいのは %d 個", c.name, got, c.want)
		}
	}
}
