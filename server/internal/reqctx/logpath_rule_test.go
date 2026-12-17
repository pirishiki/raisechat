package reqctx

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// 記録に道を書くときは、必ず LogPath を通す決まりを、機械で確かめる（機能定義書の A-20・Q-375）。
//
// 道には招待の合言葉などが入る（/invite/{token} など）。LogPath を通さずに r.URL.Path などを
// そのまま記録に書くと、合言葉が記録に残る。あとから記録を足す人が LogPath を忘れても、
// このテストが落ちて気づけるようにする。
//
// 確かめ方（型は読まず、書き方の形で見る）：
//   - 「道の入ったもの」：r.URL.Path・RawPath・RequestURI・RawQuery・EscapedPath()、r.URL（URL そのもの）、
//     受け口の引数の *http.Request（r そのもの）、そして同じ関数の中でそれらを入れた変数（x := r.URL.Path・
//     err := fmt.Errorf("%s", r.URL.Path) など。何段でも追う）。LogPath(…) の中は伏せてあるので見ない。
//   - 「記録の口」：slog・log・*slog.Logger の書き口（Info・Warn・Printf…・With など）、slog の値の作り方
//     （slog.String・slog.Any…）、この仕組みの LogFailure、標準出力・標準エラーへの fmt.Fprint…、組みこみの print・println。
//   - 記録の口の引数のどこかに「道の入ったもの」があれば落とす（fmt.Sprintf で組んでから渡しても、引数の中まで見る）。
//   - 記録ではないのに道を渡す正しい書き方は、その行か 1 つ上の行に「//logpath:ok 理由」を書けば通す（理由が空なら通さない）。

// 記録の書き口の名前。
var logCallNames = map[string]bool{
	"Debug": true, "Info": true, "Warn": true, "Error": true, "Log": true, "LogAttrs": true,
	"DebugContext": true, "InfoContext": true, "WarnContext": true, "ErrorContext": true,
	"Print": true, "Printf": true, "Println": true, "Fatal": true, "Fatalf": true, "Fatalln": true,
	"Panic": true, "Panicf": true, "Panicln": true,
	// あとの記録に毎回付く値（slog.With・logger.With・WithGroup）。
	"With": true, "WithGroup": true,
	// slog の値の作り方（slog.String("path", r.URL.Path) のように、記録の外で値を組むとき）。
	"String": true, "Any": true, "Group": true, "StringValue": true, "AnyValue": true,
	// この仕組みの記録の口（reqctx.go。Error・Warn を書くただ 1 つの口）。
	"LogFailure": true,
}

// 道そのもの（または道を含む文字）を取り出す名前。
var rawPathFields = map[string]bool{"Path": true, "RawPath": true, "RequestURI": true, "RawQuery": true, "EscapedPath": true}

// 名前が記録の口ではない（文字を組むだけ）パッケージ。fmt.Fprint… は下で別に見る。
var notLogPackages = map[string]bool{"fmt": true, "strings": true, "strconv": true, "errors": true}

// funcScope は、1 つの関数の中の「道の入った変数」と「*http.Request の引数」の名前を持つ。
type funcScope struct {
	tainted  map[string]bool
	requests map[string]bool
}

// isRequestType は、型の書き方が *http.Request か。
func isRequestType(t ast.Expr) bool {
	star, ok := t.(*ast.StarExpr)
	if !ok {
		return false
	}
	sel, ok := star.X.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "http" && sel.Sel.Name == "Request"
}

// carriesPath は、式のどこかに「道の入ったもの」があれば、その位置を返す。
// forAssign は、変数に入れる右側を見ているとき。r をほかの関数に渡しただけ（user, err := s.current(r)）では、
// 返ってくるものに道が入るとは限らないので数えない。文字を組む fmt の呼び出し（fmt.Errorf("%v", r)）だけは数える。
func carriesPath(n ast.Node, sc *funcScope, forAssign bool) (token.Pos, bool) {
	var found token.Pos
	var visit func(x ast.Node, asArg bool) bool
	visit = func(x ast.Node, asArg bool) bool {
		if found.IsValid() || x == nil {
			return false
		}
		switch e := x.(type) {
		case *ast.CallExpr:
			// LogPath(r) は伏せた道を返すので、中を見ない。
			if name := callName(e); name == "LogPath" {
				return false
			}
			visit(e.Fun, false)
			bareCounts := !forAssign || isFmtCall(e)
			for _, a := range e.Args {
				visit(a, bareCounts)
			}
			return false
		case *ast.SelectorExpr:
			if rawPathFields[e.Sel.Name] || e.Sel.Name == "URL" {
				found = e.Pos()
				return false
			}
			// r.Context()・r.Method などの「r の中のほかのもの」は、道ではない。
			if id, ok := e.X.(*ast.Ident); ok && sc.requests[id.Name] {
				return false
			}
			return visit(e.X, false)
		case *ast.Ident:
			if sc.tainted[e.Name] || (asArg && sc.requests[e.Name]) {
				found = e.Pos()
			}
			return false
		case *ast.StarExpr:
			return visit(e.X, asArg)
		case *ast.UnaryExpr:
			return visit(e.X, asArg)
		case *ast.ParenExpr:
			return visit(e.X, asArg)
		}
		ast.Inspect(x, func(y ast.Node) bool {
			if y == x {
				return true
			}
			if y == nil || found.IsValid() {
				return false
			}
			visit(y, asArg)
			return false
		})
		return false
	}
	// 一番外が r そのもの（req := r・slog.Info("x", "req", r)）なら、どちらでも数える。
	visit(n, true)
	return found, found.IsValid()
}

// isFmtCall は、fmt の呼び出し（Sprintf・Errorf など、渡したものを文字にするもの）か。
func isFmtCall(c *ast.CallExpr) bool {
	sel, ok := c.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "fmt"
}

// callName は、呼び出しの名前（f(…) の f、x.f(…) の f）を返す。
func callName(c *ast.CallExpr) string {
	switch f := c.Fun.(type) {
	case *ast.Ident:
		return f.Name
	case *ast.SelectorExpr:
		return f.Sel.Name
	}
	return ""
}

// isLogCall は、呼び出しが記録の口か。
func isLogCall(c *ast.CallExpr) bool {
	switch f := c.Fun.(type) {
	case *ast.Ident:
		// 組みこみの print・println（標準エラーに書く）。
		return f.Name == "print" || f.Name == "println"
	case *ast.SelectorExpr:
		pkg, _ := f.X.(*ast.Ident)
		if pkg != nil && pkg.Name == "fmt" && strings.HasPrefix(f.Sel.Name, "Fprint") && len(c.Args) > 0 {
			// 標準出力・標準エラーに書く fmt.Fprint… は、記録と同じ（Render の記録に残る）。
			if w, ok := c.Args[0].(*ast.SelectorExpr); ok {
				if p, ok := w.X.(*ast.Ident); ok && p.Name == "os" && (w.Sel.Name == "Stdout" || w.Sel.Name == "Stderr") {
					return true
				}
			}
			return false
		}
		if pkg != nil && notLogPackages[pkg.Name] {
			return false
		}
		return logCallNames[f.Sel.Name]
	}
	return false
}

// scopeOf は、関数の引数の *http.Request と、道の入った変数を集める（入れた変数をまた入れる、を何段でも追う）。
func scopeOf(typ *ast.FuncType, body *ast.BlockStmt) *funcScope {
	sc := &funcScope{tainted: map[string]bool{}, requests: map[string]bool{}}
	if typ != nil && typ.Params != nil {
		for _, f := range typ.Params.List {
			if isRequestType(f.Type) {
				for _, n := range f.Names {
					sc.requests[n.Name] = true
				}
			}
		}
	}
	if body == nil {
		return sc
	}
	// 変数が増えなくなるまで、代入を読み直す。
	for changed := true; changed; {
		changed = false
		mark := func(lhs []ast.Expr, rhs []ast.Expr) {
			for i, l := range lhs {
				id, ok := l.(*ast.Ident)
				if !ok || id.Name == "_" || sc.tainted[id.Name] {
					continue
				}
				// a, b := f(x) のように右が 1 つのときは、右を全部の左に当てる。
				var r ast.Expr
				if len(rhs) == len(lhs) {
					r = rhs[i]
				} else if len(rhs) == 1 {
					r = rhs[0]
				}
				if r == nil {
					continue
				}
				if _, bad := carriesPath(r, sc, true); bad {
					sc.tainted[id.Name] = true
					changed = true
				}
			}
		}
		ast.Inspect(body, func(x ast.Node) bool {
			switch s := x.(type) {
			case *ast.AssignStmt:
				mark(s.Lhs, s.Rhs)
			case *ast.ValueSpec:
				lhs := make([]ast.Expr, len(s.Names))
				for i, n := range s.Names {
					lhs[i] = n
				}
				mark(lhs, s.Values)
			}
			return true
		})
	}
	return sc
}

// allowedLines は、「//logpath:ok 理由」を書いた行の番号（その行と次の行を許す）。
func allowedLines(fset *token.FileSet, file *ast.File) map[int]bool {
	ok := map[int]bool{}
	for _, g := range file.Comments {
		for _, c := range g.List {
			text := strings.TrimSpace(strings.TrimPrefix(c.Text, "//"))
			if reason, found := strings.CutPrefix(text, "logpath:ok"); found && strings.TrimSpace(reason) != "" {
				line := fset.Position(c.Pos()).Line
				ok[line] = true
				ok[line+1] = true
			}
		}
	}
	return ok
}

// rawPathLogs は、ファイルの中で、記録の口に道の入ったものを渡している所の行を全部返す。
func rawPathLogs(fset *token.FileSet, file *ast.File) []int {
	allowed := allowedLines(fset, file)
	var hits []int
	check := func(typ *ast.FuncType, body *ast.BlockStmt) {
		if body == nil {
			return
		}
		sc := scopeOf(typ, body)
		ast.Inspect(body, func(x ast.Node) bool {
			call, ok := x.(*ast.CallExpr)
			if !ok || !isLogCall(call) {
				return true
			}
			for _, arg := range call.Args {
				if pos, bad := carriesPath(arg, sc, false); bad {
					line := fset.Position(pos).Line
					if !allowed[fset.Position(call.Pos()).Line] && !allowed[line] {
						hits = append(hits, line)
					}
				}
			}
			return true
		})
	}
	for _, d := range file.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok {
			check(fn.Type, fn.Body)
		}
	}
	// 関数の中の関数（func(w http.ResponseWriter, r *http.Request) {…}）は、その引数でも見る。
	ast.Inspect(file, func(x ast.Node) bool {
		if lit, ok := x.(*ast.FuncLit); ok {
			check(lit.Type, lit.Body)
		}
		return true
	})
	sort.Ints(hits)
	// 外の関数と中の関数の両方で同じ所を見つけたときは 1 つにする。
	out := hits[:0]
	for i, h := range hits {
		if i == 0 || h != hits[i-1] {
			out = append(out, h)
		}
	}
	return out
}

func TestLogCallsUseLogPath(t *testing.T) {
	root := filepath.Join("..", "..")
	fset := token.NewFileSet()
	read := map[string]bool{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
		if err != nil {
			return err
		}
		read[filepath.ToSlash(path)] = true
		for _, line := range rawPathLogs(fset, file) {
			t.Errorf("%s:%d：記録に道をそのまま書いている。reqctx.LogPath(r) を通す（合言葉が記録に残るため。Q-375）。記録でないなら、その行の上に「//logpath:ok 理由」", path, line)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// 探す場所がずれて、記録を書く大事なファイルを読まずに通らないように、代表のファイルを読んだかを確かめる。
	for _, must := range []string{
		"../../cmd/server/main.go",
		"../../internal/httpapi/server.go",
		"../../internal/reqctx/reqctx.go",
		"../../internal/reqctx/logpath.go",
		"../../internal/auth/failures.go",
	} {
		if !read[must] {
			t.Errorf("%s を読んでいない。探す場所がずれている", must)
		}
	}
}

// 確かめ方そのものが、決まりを破る書き方を見つけ、正しい書き方を落とさないことを確かめる。
func TestLogPathRuleCatchesRawPath(t *testing.T) {
	src := `package x
func f(w http.ResponseWriter, r *http.Request, logger *slog.Logger) {
	slog.Info("a", "path", r.URL.Path)
	logger.Warn("b", slog.String("uri", r.RequestURI))
	log.Printf("c %s", r.URL.String())
	p := r.URL.Path
	q := p
	slog.Info("d", "p", q)
	reqctx.LogFailure(r.Context(), slog.LevelError, "e", nil, "path", r.URL.EscapedPath())
	l := slog.With("p", r.URL.RawQuery)
	slog.Info("f", "u", r.URL)
	slog.Info("g", "u", *r.URL)
	slog.Info("h", "req", r)
	err := fmt.Errorf("i %v", r)
	reqctx.LogFailure(r.Context(), slog.LevelWarn, "i", err)
	fmt.Fprintf(os.Stderr, "j %s", r.URL.Path)
	slog.Info(fmt.Sprintf("k %s", r.URL.Path))
	println(r.RequestURI)
	slog.Info("ok1", "path", reqctx.LogPath(r))
	slog.Info("ok2", "method", r.Method, "ctx", r.Context())
	_ = fmt.Sprintf("%s", r.URL.Path)
	http.Error(w, "ok3", 400)
	fmt.Fprintf(w, "%s", r.URL.Path)
	//logpath:ok 記録ではなく、テストの見本
	slog.Info("ok4", "p", r.URL.Path)
	//logpath:ok
	slog.Info("l", "p", r.URL.Path)
	go func() { slog.Info("m", "p", p) }()
	_ = l
}

func g(r *http.Request) {
	ok := reqctx.LogPath(r)
	slog.Info("ok5", "p", ok)
	user, err := current(r)
	slog.Info("ok6", "user", user.ID, "error", err)
	name := strings.TrimPrefix(r.URL.Path, "/api/")
	slog.Info("n", "name", name)
}`
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "x.go", src, parser.ParseComments)
	if err != nil {
		t.Fatal(err)
	}
	got := rawPathLogs(fset, file)
	// 見つけてほしい行：a(3)・b(4)・c(5)・d(8)・e(9)・With(10)・f(11)・g(12)・h(13)・i(15)・j(16)・k(17)・println(18)・
	// 理由のない ok(27)・中の関数(28)・道から組んだ変数(38)。ok1〜ok6 は見つけない
	// （r をほかの関数に渡して返ってきた user・err は、道が入るとは限らないので数えない）。
	want := []int{3, 4, 5, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 27, 28, 38}
	if len(got) != len(want) {
		t.Fatalf("見つけた行 = %v、ほしいのは %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("見つけた行 = %v、ほしいのは %v", got, want)
		}
	}
}
