package testwait_test

import (
	"fmt"
	"go/ast"
	"go/importer"
	"go/parser"
	"go/token"
	"go/types"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
)

// 要件定義書の Q-276：サーバーのテストで、時間で待つ・時間で合否を決める書き方は、許した一覧（timingAllowed）に
// 場所と理由つきで載っていなければ落とす。Q-274（見切りは testwait の 1 か所）・Q-275（「来ない」を時間で決めない・
// Sleep で起きるのを待たない）が、あとから崩れるのを防ぐ。
//
// 名前の文字ではなく、Go の型の情報（標準の go/types。Q-279）で、time・context のどの関数・メソッドかを決める。
// そのため、改行・import の別名・ドットの import・関数を変数に入れて呼ぶ形・変数に入れた時刻のメソッドでも見つかる。
// 見るもの（kind）：
//   - sleep・after・timer・ticker・tick・afterfunc：time.Sleep・time.After・time.NewTimer・time.NewTicker・time.Tick・time.AfterFunc
//   - since・until：time.Since・time.Until（上限で合否を決める形になりやすい。下限だけなら、理由にそう書く）
//   - add・sub：time.Time の Add・AddDate・Sub（締め切りの時刻を作ってループで比べる・かかった長さを測る形。日時の値を作るだけなら、理由にそう書く）
//   - unix：time.Time の Unix・UnixNano・UnixMilli・UnixMicro（かかった長さを整数で測る形。日時の値を作るだけなら、理由にそう書く）
//   - reset：time.Timer・time.Ticker の Reset
//   - timeout・deadline：context.WithTimeout・WithTimeoutCause・WithDeadline・WithDeadlineCause
//   - durconv：time.Duration(…) の変換と time.ParseDuration（数字や文字から時間を作ると、上の呼び出しの引数を見るだけではすり抜ける）
//   - durpass：長さを、ほかのパッケージの関数・構造体・項目へ渡す形（http.Client{Timeout: …} など。渡った先で待つ・打ち切るのに
//     使われうる）。長さの出どころは、time.Second などの単位、型が time.Duration の定数・変数・引数・項目（const d = … のあとで
//     d を渡す・手伝いが受け取った長さを渡す形）、testwait.GiveUp（そのものでも計算に混ぜたものでも）。
//     同じパッケージでも、_test.go でないファイルの型・項目・関数・パッケージの変数へ渡す形（Options{SearchTimeout: …}・
//     svc.x.turnHold = …）は数える（Q-552）。組み込みの min・max、長さの並び・表・指し先（ds[i]・[]time.Duration{d}・
//     o.m[k] = d・*p = d）、型引数つきの構造体を通して渡す形も数える。
//     同じパッケージのテストの中（表の行・自分の手伝い・くらべ・失敗の文）は数えない
//   - expnum：1e6 のような指数の数字（700*1e6 のように、時間の単位を書かずに時間を作る形）
//   - sqlwait：文字の中の pg_sleep・statement_timeout・lock_timeout・idle_in_transaction_session_timeout（SQL の中の時間。型では見えない）
// 数えないもの：time.After・time.NewTimer・時刻の Add・context.WithTimeout で、長さの引数が testwait.GiveUp「そのもの」の
// 呼び出し（見切り。合否に使わない）。GiveUp/2 のように計算に混ぜたもの、眠る・刻む形（Sleep・Ticker・Tick・Reset・AfterFunc）は
// GiveUp でも数える（見切りにならないため）。
// 見る場所：サーバーの *_test.go 全部と、testing を読みこむテスト用の手伝いのファイル（testdb・testredis・testwait など）。
// //go:build で外れるファイルも読む（手元の Windows と CI の Linux で、見る所を同じにするため）。
// 型で見る検査なので、意味（目印が全員に届くか など）は、テストの中と PR 前のレビューで守る。
// また、ほかのパッケージの中身は読まない（標準の time・context・sync だけ、本物の型を読む）ので、
// ほかのパッケージの関数が中で眠る形と、ほかのパッケージ（自分のモジュールのほかのパッケージも）が返す時刻
// （http.Cookie の Expires・invite の ExpiresAt など）の Add・Sub・Before・After、ほかのパッケージの長さの定数
// （auth.SessionLifetime など。型が分からない）をさらにほかのパッケージへ渡す形は見つからない。
// どれも、テストの中で time の関数を呼べば、そこで当たる。
// 本番のコードの長さ（名前つきで書き、Test…Durations で確かめる。Q-274）は、同じファイルの TestProductDurationsChecked が見る。

// timingHit は、見つかった 1 か所。
type timingHit struct {
	file, fn, kind string
	line           int
}

// serverRoot は、server/ のフォルダー（このファイルは server/internal/testwait にある）。
func serverRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Clean(filepath.Join(wd, "..", ".."))
}

// modulePath は、go.mod の module の名前。
func modulePath(t *testing.T, root string) string {
	t.Helper()
	src, err := os.ReadFile(filepath.Join(root, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^module\s+(\S+)`).FindSubmatch(src)
	if m == nil {
		t.Fatal("go.mod に module がありません")
	}
	return string(m[1])
}

// lightImporter は、標準の time・context・sync だけ本物の型を読み、そのほかは中身のない置きかえを返す。
// 置きかえの中の名前は分からないが、この検査が見たいのは time と context だけなので困らない
// （型の分からない式は、ただ当たらないだけ。time のものは必ず本物の型で分かる）。
type lightImporter struct {
	t    *testing.T
	std  types.Importer
	fake map[string]*types.Package
}

// sharedFset・stdImporter は、テストの間ずっと使い回す（標準のパッケージの型を毎回読み直すと遅いため）。
var (
	sharedFset = token.NewFileSet()
	stdOnce    sync.Once
	stdImp     types.Importer
)

// stdImporter は、標準のパッケージの型を読むもの。組み立て済みの型の情報（gc）を先に試し、
// 読めなければソースから読む（source。遅いが、どの環境でも読める）。
func stdImporter() types.Importer {
	stdOnce.Do(func() {
		gc := importer.ForCompiler(sharedFset, "gc", nil)
		if _, err := gc.Import("time"); err == nil {
			stdImp = gc
			return
		}
		stdImp = importer.ForCompiler(sharedFset, "source", nil)
	})
	return stdImp
}

func newLightImporter(t *testing.T) *lightImporter {
	return &lightImporter{t: t, std: stdImporter(), fake: map[string]*types.Package{}}
}

// realStd は、本物の型を読む標準のパッケージ。この検査が見分けたいものを持つものだけにする
// （net/http などまで読むと、型の情報を読むだけで 1 分近くかかるため）。
var realStd = map[string]bool{"time": true, "context": true, "sync": true}

func (im *lightImporter) Import(p string) (*types.Package, error) {
	if realStd[p] {
		// 読めないと time の呼び出しを見分けられず、検査が空振りで通ってしまうので落とす。
		pkg, err := im.std.Import(p)
		if err != nil {
			im.t.Fatalf("標準のパッケージ %s の型を読めません（検査が空振りになるので止めます）: %v", p, err)
		}
		return pkg, nil
	}
	if pkg, ok := im.fake[p]; ok {
		return pkg, nil
	}
	name := path.Base(p)
	if regexp.MustCompile(`^v[0-9]+$`).MatchString(name) {
		name = path.Base(path.Dir(p))
	}
	name = strings.TrimPrefix(name, "go-")
	pkg := types.NewPackage(p, name)
	pkg.MarkComplete()
	im.fake[p] = pkg
	return pkg, nil
}

// checkedFile は、型を確かめた 1 つのファイル。
type checkedFile struct {
	rel  string // server/ からの道（/ でつなぐ）
	file *ast.File
	fset *token.FileSet
	info *types.Info
	pkg  string // このファイルのパッケージの道（ほかのパッケージへ渡すかを見分けるため）
}

// checkFiles は、同じパッケージのファイルをまとめて型を確かめる（型の誤りは無視して、分かるところだけ使う）。
func checkFiles(im types.Importer, fset *token.FileSet, pkgPath string, files []*ast.File) *types.Info {
	info := &types.Info{
		Types:      map[ast.Expr]types.TypeAndValue{},
		Uses:       map[*ast.Ident]types.Object{},
		Defs:       map[*ast.Ident]types.Object{},
		Selections: map[*ast.SelectorExpr]*types.Selection{},
	}
	conf := types.Config{Importer: im, Error: func(error) {}}
	_, _ = conf.Check(pkgPath, fset, files, info)
	return info
}

// loadServer は、server/ の下の Go のファイルを、フォルダーとパッケージの名前ごとにまとめて型を確かめる。
// 内側のテスト（package x）は製品のファイルといっしょに確かめる（製品の関数が返す時刻の型も分かるように）。
func loadServer(t *testing.T) []checkedFile {
	t.Helper()
	root := serverRoot(t)
	mod := modulePath(t, root)
	fset := sharedFset
	im := newLightImporter(t)
	type group struct {
		dir   string
		name  string
		files []*ast.File
		rels  []string
	}
	groups := map[string]*group{}
	var order []string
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
		// //go:build で外れるファイルも読む（手元の Windows と CI の Linux で組み立てに入るファイルが違っても、
		// どちらでも同じ所を見るため。同じ名前が 2 つ出る型の誤りは無視する）。
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		f, err := parser.ParseFile(fset, p, nil, 0)
		if err != nil {
			return fmt.Errorf("%s を読めません: %w", rel, err)
		}
		dir := path.Dir(rel)
		key := dir + " " + f.Name.Name
		g, ok := groups[key]
		if !ok {
			g = &group{dir: dir, name: f.Name.Name}
			groups[key] = g
			order = append(order, key)
		}
		g.files = append(g.files, f)
		g.rels = append(g.rels, rel)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(order)
	var out []checkedFile
	for _, key := range order {
		g := groups[key]
		pkgPath := mod + "/" + g.dir
		if strings.HasSuffix(g.name, "_test") {
			pkgPath += "_test"
		}
		info := checkFiles(im, fset, pkgPath, g.files)
		for i, f := range g.files {
			out = append(out, checkedFile{rel: g.rels[i], file: f, fset: fset, info: info, pkg: pkgPath})
		}
	}
	return out
}

// reportTiming は、時間の検査で見るファイルか（*_test.go と、testing を読みこむテスト用の手伝いのファイル）。
// 手伝いのパッケージを名前の一覧で持つと、新しく足したものを見落とすので、testing を読みこむかで決める。
func reportTiming(cf checkedFile) bool {
	if strings.HasSuffix(cf.rel, "_test.go") {
		return true
	}
	for _, im := range cf.file.Imports {
		if strings.Trim(im.Path.Value, `"`) == "testing" {
			return true
		}
	}
	return false
}

// scanTiming は、server/ の下の見るファイルを全部読み、当たった場所を返す。
func scanTiming(t *testing.T) []timingHit {
	t.Helper()
	var hits []timingHit
	for _, cf := range loadServer(t) {
		if reportTiming(cf) {
			hits = append(hits, scanTimingFile(cf)...)
		}
	}
	return hits
}

// timeObjKind は、使われた名前（obj）が見る対象なら、その種類と、長さの引数の位置を返す（長さの引数がなければ -1）。
func timeObjKind(obj types.Object) (kind string, durArg int) {
	if obj == nil || obj.Pkg() == nil {
		return "", -1
	}
	fn, ok := obj.(*types.Func)
	if !ok {
		return "", -1
	}
	sig, _ := fn.Type().(*types.Signature)
	switch obj.Pkg().Path() {
	case "time":
		if sig != nil && sig.Recv() != nil {
			recv := sig.Recv().Type()
			if p, ok := recv.(*types.Pointer); ok {
				recv = p.Elem()
			}
			named, ok := recv.(*types.Named)
			if !ok {
				return "", -1
			}
			switch named.Obj().Name() + "." + fn.Name() {
			case "Time.Add":
				return "add", 0
			case "Time.AddDate":
				return "add", -1
			case "Time.Unix", "Time.UnixNano", "Time.UnixMilli", "Time.UnixMicro":
				// かかった長さを整数で測る形（Sub・Since を使わない）。日時の値を作るだけなら、理由にそう書く。
				return "unix", -1
			case "Time.Sub":
				return "sub", -1
			case "Timer.Reset", "Ticker.Reset":
				return "reset", -1
			}
			return "", -1
		}
		switch fn.Name() {
		case "Sleep":
			return "sleep", -1
		case "After":
			return "after", 0
		case "NewTimer":
			return "timer", 0
		case "NewTicker":
			return "ticker", -1
		case "Tick":
			return "tick", -1
		case "AfterFunc":
			return "afterfunc", -1
		case "Since":
			return "since", -1
		case "Until":
			return "until", -1
		case "ParseDuration":
			// "300ms" のような文字から長さを作る形（単位の名前を書かずに長さを作るので、durconv と同じに数える）。
			return "durconv", -1
		}
	case "context":
		switch fn.Name() {
		case "WithTimeout", "WithTimeoutCause":
			return "timeout", 1
		case "WithDeadline", "WithDeadlineCause":
			return "deadline", -1
		}
	}
	return "", -1
}

// calleeIdent は、呼び出しの関数の部分の名前（time.Sleep の Sleep、x.Add の Add、Sleep だけ）を返す。
func calleeIdent(fun ast.Expr) *ast.Ident {
	switch f := ast.Unparen(fun).(type) {
	case *ast.Ident:
		return f
	case *ast.SelectorExpr:
		return f.Sel
	}
	return nil
}

// isGiveUp は、式が testwait.GiveUp「そのもの」か（見切り。合否に使わない）。計算に混ぜたもの（GiveUp/2）は違う。
func isGiveUp(info *types.Info, e ast.Expr) bool {
	switch x := ast.Unparen(e).(type) {
	case *ast.SelectorExpr:
		id, ok := x.X.(*ast.Ident)
		if !ok || x.Sel.Name != "GiveUp" {
			return false
		}
		pn, ok := info.Uses[id].(*types.PkgName)
		return ok && strings.HasSuffix(pn.Imported().Path(), "/internal/testwait")
	case *ast.Ident:
		// testwait の中から使うとき。
		c, ok := info.Uses[x].(*types.Const)
		return ok && c.Name() == "GiveUp" && c.Pkg() != nil && strings.HasSuffix(c.Pkg().Path(), "/internal/testwait")
	}
	return false
}

// isDurationConv は、呼び出しが time.Duration(…) の変換か。
func isDurationConv(info *types.Info, call *ast.CallExpr) bool {
	id := calleeIdent(call.Fun)
	if id == nil {
		return false
	}
	tn, ok := info.Uses[id].(*types.TypeName)
	return ok && tn.Pkg() != nil && tn.Pkg().Path() == "time" && tn.Name() == "Duration" && info.Types[call.Fun].IsType()
}

// scanTimingFile は、型を確かめた 1 つのファイルで、当たった場所を返す。
func scanTimingFile(cf checkedFile) []timingHit {
	var hits []timingHit
	add := func(fn, kind string, pos token.Pos) {
		hits = append(hits, timingHit{file: cf.rel, fn: fn, kind: kind, line: cf.fset.Position(pos).Line})
	}
	lits := funcLitVars(cf.info, cf.file)
	for _, decl := range cf.file.Decls {
		fn := declName(decl)
		// 呼び出しとして数えた名前（あとで「呼ばずに使った名前」として二重に数えないため）。
		handled := map[*ast.Ident]bool{}
		// stack は、いま見ている所の親たち（時間の単位がどこへ渡るかを、上へたどって決めるため）。
		var stack []ast.Node
		ast.Inspect(decl, func(n ast.Node) bool {
			if n == nil {
				stack = stack[:len(stack)-1]
				return true
			}
			switch x := n.(type) {
			case *ast.CallExpr:
				if isDurationConv(cf.info, x) {
					add(fn, "durconv", x.Pos())
					break
				}
				id := calleeIdent(x.Fun)
				var kind string
				durArg := -1
				if id != nil {
					kind, durArg = timeObjKind(cf.info.Uses[id])
				}
				if kind == "" {
					// 戻り値が長さの呼び出し（func w() time.Duration の w()・c.T()）も、長さの出どころとして数える
					// （中の return の長さは、呼んだ所で先へ渡るかを見る。time 自身の計算 time.Since などは除く。L-72 の再レビュー）。
					skipSrc := false
					if id != nil {
						if obj := cf.info.Uses[id]; obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == "time" {
							skipSrc = true
						}
						if _, builtin := cf.info.Uses[id].(*types.Builtin); builtin {
							skipSrc = true // min・max は、中の長さの側で数える（二重に数えない）
						}
					}
					if tv, ok := cf.info.Types[x]; ok && tv.Type != nil && !skipSrc && holdsDuration(tv.Type) &&
						durPassed(cf.info, cf.pkg, lits, stack, x) {
						add(fn, "durpass", x.Pos())
					}
					break
				}
				handled[id] = true
				if durArg >= 0 && durArg < len(x.Args) && isGiveUp(cf.info, x.Args[durArg]) {
					break
				}
				add(fn, kind, x.Pos())
			case *ast.Ident:
				// 呼ばずに使った名前（f := time.Sleep、t.Reset を渡す など）。あとで呼べば同じく待つので数える。
				if handled[x] {
					break
				}
				if kind, _ := timeObjKind(cf.info.Uses[x]); kind != "" {
					add(fn, kind, x.Pos())
					break
				}
				// 長さの出どころ：time.Second などの単位、型が time.Duration の定数・変数・引数・項目
				// （const d = 2*time.Second のあとで d を渡す・手伝いの関数が受け取った d を渡す形）、
				// ほかのパッケージから見た testwait.GiveUp（そこでは型を読まないので、名前と import で見る）。
				if (isTimeUnit(cf.info, x) || isDurationValue(cf.info, x) || isStubGiveUp(cf.info, stack, x)) &&
					durPassed(cf.info, cf.pkg, lits, stack, x) {
					add(fn, "durpass", x.Pos())
				}
			case *ast.BasicLit:
				if x.Kind == token.FLOAT && strings.ContainsAny(x.Value, "eE") && !strings.HasPrefix(x.Value, "0x") {
					add(fn, "expnum", x.Pos())
				}
				// SQL の中の時間（DB を眠らせる・文や鍵の待ちに期限を付ける）。文字の中なので型では見えない。
				if x.Kind == token.STRING && sqlWaitWords.MatchString(x.Value) {
					add(fn, "sqlwait", x.Pos())
				}
			}
			stack = append(stack, n)
			return true
		})
	}
	return hits
}

// sqlWaitWords は、SQL の中で時間を使って待つ・打ち切る語。
var sqlWaitWords = regexp.MustCompile(`(?i)pg_sleep|statement_timeout|lock_timeout|idle_in_transaction_session_timeout`)

// funcLitVars は、そのファイルの中で、入るのが関数リテラルだけの変数（near := func(…){…} のようなテストの手伝い）を返す。
// その変数を呼ぶ形は、中身がファイルの中に見えている（中で time を呼べば検査が当たる）ので、長さを渡しても数えない。
// 入れ方を 1 つずつ並べる形（代入・range・&f…）は漏れが出るので、逆に、名前が出てくる所を全部見て、
// 「関数リテラルを入れる（name := func… ／ name = func… ／ var name = func…）」と「呼ぶ（name(…)）」のほかに
// 1 つでも出てくる変数（f = foo.Do・for _, f = range …・&f・g(f) に渡す・var f func(…) だけ書く など）は、
// 中身が分からないので返さない（L-72 の 2 回目の再レビュー）。
func funcLitVars(info *types.Info, file *ast.File) map[types.Object]bool {
	// ok は、名前の出てくる所のうち、「関数リテラルを入れる左側」と「呼ぶ所」の名前。
	ok := map[*ast.Ident]bool{}
	lit := map[types.Object]bool{}
	markLit := func(lhs, rhs ast.Expr) {
		id, isID := ast.Unparen(lhs).(*ast.Ident)
		if !isID {
			return
		}
		if _, isLit := ast.Unparen(rhs).(*ast.FuncLit); !isLit {
			return
		}
		obj := info.Defs[id]
		if obj == nil {
			obj = info.Uses[id]
		}
		if obj != nil {
			ok[id] = true
			lit[obj] = true
		}
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.AssignStmt:
			if len(x.Lhs) == len(x.Rhs) {
				for i := range x.Lhs {
					markLit(x.Lhs[i], x.Rhs[i])
				}
			}
		case *ast.ValueSpec:
			if len(x.Names) == len(x.Values) {
				for i, name := range x.Names {
					markLit(name, x.Values[i])
				}
			}
		case *ast.CallExpr:
			if id, isID := ast.Unparen(x.Fun).(*ast.Ident); isID {
				ok[id] = true
			}
		}
		return true
	})
	// 2 回目：候補の変数の名前が、ok でない所に出てきたら外す（Defs も Uses も見る。var f func(…) だけの宣言も外れる）。
	// 型の記録がない名前（型が分からない所の range の左側など）は、同じ名前の候補を全部外す（数える側に倒す）。
	ast.Inspect(file, func(n ast.Node) bool {
		id, isID := n.(*ast.Ident)
		if !isID || ok[id] {
			return true
		}
		obj := info.Defs[id]
		if obj == nil {
			obj = info.Uses[id]
		}
		if obj != nil {
			delete(lit, obj)
			return true
		}
		for o := range lit {
			if o.Name() == id.Name {
				delete(lit, o)
			}
		}
		return true
	})
	return lit
}

// isTimeUnit は、名前が time の長さの単位（time.Second など）か。
func isTimeUnit(info *types.Info, id *ast.Ident) bool {
	c, ok := info.Uses[id].(*types.Const)
	if !ok || c.Pkg() == nil || c.Pkg().Path() != "time" {
		return false
	}
	switch c.Name() {
	case "Nanosecond", "Microsecond", "Millisecond", "Second", "Minute", "Hour":
		return true
	}
	return false
}

// isDurationValue は、名前が、型が time.Duration の定数・変数（引数・構造体の項目も）か（time の単位そのものは除く）。
func isDurationValue(info *types.Info, id *ast.Ident) bool {
	obj := info.Uses[id]
	switch obj.(type) {
	case *types.Const, *types.Var:
	default:
		return false
	}
	if obj.Pkg() != nil && obj.Pkg().Path() == "time" {
		return false
	}
	return holdsDuration(obj.Type())
}

// holdsDuration は、型が time.Duration か、その並び・表・指し先か（ds []time.Duration の ds[i] を渡す形も見つけるため。L-72 のレビュー）。
func holdsDuration(typ types.Type) bool {
	for range 8 { // 入れ子の深さの上限（[]map[string]*time.Duration などでも足りる）
		typ = types.Unalias(typ)
		if named, ok := typ.(*types.Named); ok && named.Obj().Pkg() != nil && named.Obj().Pkg().Path() == "time" && named.Obj().Name() == "Duration" {
			return true
		}
		switch u := typ.Underlying().(type) {
		case *types.Slice:
			typ = u.Elem()
		case *types.Array:
			typ = u.Elem()
		case *types.Map:
			typ = u.Elem()
		case *types.Pointer:
			typ = u.Elem()
		default:
			return false
		}
	}
	return false
}

// isStubGiveUp は、名前が、ほかのパッケージから見た testwait.GiveUp の GiveUp か
// （ほかのパッケージの中身は読まないので型が分からない。import の道と名前で見る）。
func isStubGiveUp(info *types.Info, stack []ast.Node, id *ast.Ident) bool {
	if len(stack) == 0 {
		return false
	}
	sel, ok := stack[len(stack)-1].(*ast.SelectorExpr)
	return ok && sel.Sel == id && info.Uses[id] == nil && isGiveUp(info, sel)
}

// logCalls は、長さを渡しても待ちにならない呼び出し（失敗の文・記録に長さを出すだけ）。
var logCalls = map[string]bool{
	"Errorf": true, "Fatalf": true, "Logf": true, "Error": true, "Fatal": true, "Log": true, "Skipf": true,
	"Sprintf": true, "Printf": true, "Println": true, "Sprint": true,
}

// durPassed は、時間の単位で作った長さが、ほかのパッケージの関数へ渡る・ほかのパッケージの構造体の項目に入るかを、
// 親を上へたどって決める（http.Client{Timeout: …}・redis の設定の項目・ほかのパッケージの関数の引数など。
// 渡った先で待つ・打ち切るのに使われうるので数える）。同じパッケージでも、製品のファイル（_test.go でない）で宣言された
// 型・項目・関数へ渡すときは、ほかのパッケージと同じに数える（Options{SearchTimeout: …}・svc.x.turnHold = … など。
// 製品の中は、テストの検査では読まないため。要件定義書の Q-552・L-72）。
// 同じパッケージのテストの手伝い・自分の表の行・長さどうしの計算・くらべ・ふつうの変数への代入は数えない
// （テストのファイルの中は、そこで time を呼べばこの検査が当たる）。上で数える time の呼び出しの引数も、二重に数えない。
func durPassed(info *types.Info, pkg string, lits map[types.Object]bool, stack []ast.Node, start ast.Node) bool {
	// other は、使われた名前（obj）が、検査で中を読まない所（ほかのパッケージ・同じパッケージの _test.go でないファイル。
	// 製品のファイルのほか、testing を読みこむ手伝いのファイルもふくむ）のものか（型が分からないものは、ほかのものとして数える）。
	other := func(obj types.Object) bool {
		if obj == nil {
			return true
		}
		if obj.Pkg() != nil && obj.Pkg().Path() != pkg {
			return true
		}
		return obj.Pos().IsValid() && !strings.HasSuffix(sharedFset.Position(obj.Pos()).Filename, "_test.go")
	}
	child := start
	for i := len(stack) - 1; i >= 0; i-- {
		switch p := stack[i].(type) {
		case *ast.BinaryExpr:
			// くらべた結果（d < time.Second・ds == nil）は真偽で、長さではないので運ばない。計算（d * 2 など）は運ぶ。
			switch p.Op {
			case token.EQL, token.NEQ, token.LSS, token.LEQ, token.GTR, token.GEQ, token.LAND, token.LOR:
				return false
			}
			child = p
			continue
		case *ast.SelectorExpr, *ast.ParenExpr, *ast.UnaryExpr, *ast.StarExpr:
			// 長さをそのまま運ぶ形（計算・指し先 *p）。
			child = p
			continue
		case *ast.IndexExpr:
			// 並びの 1 つを取り出す ds[i] は運ぶ。長さを表のキーにする m[d] は、取り出した値が長さではないので運ばない。
			if child != p.X {
				return false
			}
			child = p
			continue
		case *ast.SliceExpr:
			// 並びの一部 ds[1:] は運ぶ（添え字の側は運ばない）。
			if child != p.X {
				return false
			}
			child = p
			continue
		case *ast.CallExpr:
			if child == p.Fun {
				// 長さのメソッドで数に直す（d.Milliseconds()・d.Seconds()）・丸める（d.Round(…)）形は、結果も長さを表すので運ぶ
				// （ミリ秒の数にして、ほかのパッケージの関数へ渡す形を見落とさないため。L-72 の 2 回目の再レビュー）。
				// String() は文字なので運ばない。
				if sel, ok := ast.Unparen(p.Fun).(*ast.SelectorExpr); ok && sel.Sel.Name != "String" {
					if s, ok := info.Selections[sel]; ok && s.Kind() == types.MethodVal && holdsDuration(s.Recv()) {
						child = p
						continue
					}
				}
				return false
			}
			if isDurationConv(info, p) {
				child = p
				continue
			}
			// 数への変換（int64(d)・float64(d)）も、長さを数で表したものなので運ぶ。
			if tv, ok := info.Types[p.Fun]; ok && tv.IsType() {
				if b, ok := tv.Type.Underlying().(*types.Basic); ok && b.Info()&types.IsNumeric != 0 {
					child = p
					continue
				}
			}
			id := calleeIdent(p.Fun)
			if id == nil {
				return true // 関数の値を呼ぶ形（どこの関数か分からない）
			}
			// 関数を入れた変数・項目を呼ぶ形（f := foo.Do; f(d)・t.run(d)）：中身がどこの関数か分からないので数える
			// （L-72 の再レビュー）。関数の中の変数で、入るのが関数リテラルだけのもの（near := func(…){…}）は、
			// 中身がこのファイルに見えているので数えない（パッケージの変数は、ほかのファイルで入れ替えられうるので数える）。
			// 呼ばれている変数は関数を入れたもの（型が分からないとき＝ほかのパッケージの関数を入れたときも同じに扱う）。
			if v, ok := info.Uses[id].(*types.Var); ok {
				local := v.Pkg() != nil && v.Parent() != v.Pkg().Scope() && !v.IsField()
				if local && lits[v] {
					return false
				}
				return true
			}
			if kind, _ := timeObjKind(info.Uses[id]); kind != "" {
				return false // その呼び出しで数える
			}
			if logCalls[id.Name] {
				return false
			}
			if _, builtin := info.Uses[id].(*types.Builtin); builtin {
				if id.Name == "min" || id.Name == "max" {
					// 長さをそのまま運ぶ組み込み（min(d, time.Second) を渡す形）。
					child = p
					continue
				}
				return false // append・len など
			}
			if obj := info.Uses[id]; obj != nil && obj.Pkg() != nil && obj.Pkg().Path() == "time" {
				return false // time 自身の計算（Truncate・Round など。待つものは上の種類で数える）
			}
			return other(info.Uses[id])
		case *ast.KeyValueExpr:
			if child != p.Value {
				return false
			}
			child = p
			continue
		case *ast.CompositeLit:
			// ほかのパッケージの型の構造体か（型が分からないときは、書いてある型の名前が pkg.名前 の形かで見る）。
			if tv, ok := info.Types[p]; ok && tv.Type != nil {
				switch tv.Type.Underlying().(type) {
				case *types.Slice, *types.Array, *types.Map:
					// 長さの並び・表（[]time.Duration{d}）は、並びごと先へ渡るかを見る。
					child = p
					continue
				}
				if named, ok := types.Unalias(tv.Type).(*types.Named); ok {
					return other(named.Obj())
				}
				if _, ok := tv.Type.Underlying().(*types.Struct); ok || p.Type == nil {
					return false // 名前のない構造体（表の行など）
				}
			}
			typ := p.Type
			// 型引数つき（Options[T]{…}）は、型の名前の部分で見る。
			switch x := typ.(type) {
			case *ast.IndexExpr:
				typ = x.X
			case *ast.IndexListExpr:
				typ = x.X
			}
			if sel, ok := typ.(*ast.SelectorExpr); ok {
				if _, ok := info.Uses[sel.Sel].(*types.TypeName); ok {
					return other(info.Uses[sel.Sel])
				}
				return true
			}
			return false
		case *ast.AssignStmt:
			for i, r := range p.Rhs {
				if r == child && i < len(p.Lhs) {
					// 入れる先の元をたどる（o.m[k] = d・o.arr[i] = d・*p = d）。
					lhs := ast.Unparen(p.Lhs[i])
					deref := false
				unwrap:
					for {
						switch x := lhs.(type) {
						case *ast.IndexExpr:
							lhs = ast.Unparen(x.X)
						case *ast.StarExpr:
							deref = true
							lhs = ast.Unparen(x.X)
						default:
							break unwrap
						}
					}
					switch x := lhs.(type) {
					case *ast.SelectorExpr:
						if s, ok := info.Selections[x]; ok {
							return other(s.Obj())
						}
						// パッケージの変数（pkg.Var = …）か、型が分からない項目。
						return other(info.Uses[x.Sel])
					case *ast.Ident:
						obj, ok := info.Uses[x].(*types.Var)
						if !ok {
							return false // := で作る変数・_
						}
						// パッケージの変数（製品のファイルの defaultWait = d など）は、宣言した所で決める。
						if obj.Pkg() != nil && obj.Parent() == obj.Pkg().Scope() {
							return other(obj)
						}
						// 指し先へ入れる（*p = d）：どこを指すかは分からないので数える（テストの中の変数なら、理由をつけて許す）。
						return deref
					}
					return true // 呼び出しの結果へ入れるなど（どこへ入るか分からない）
				}
			}
			return false
		default:
			return false
		}
	}
	return false
}

// checkSource は、1 つのファイルの中身だけで型を確かめる（検査の見本を試すため）。
func checkSource(t *testing.T, rel string, src []byte) checkedFile {
	t.Helper()
	fset := sharedFset
	f, err := parser.ParseFile(fset, rel, src, 0)
	if err != nil {
		t.Fatalf("%s を読めません: %v", rel, err)
	}
	info := checkFiles(newLightImporter(t), fset, "example.com/p", []*ast.File{f})
	return checkedFile{rel: rel, file: f, fset: fset, info: info, pkg: "example.com/p"}
}

// scanTimingSource は、1 つのファイルの中身を読んで、当たった場所を返す（壊したときに落ちるかの確かめに使う）。
func scanTimingSource(t *testing.T, rel string, src []byte) []timingHit {
	t.Helper()
	return scanTimingFile(checkSource(t, rel, src))
}

// declName は、宣言の名前（メソッドは「型.名前」。関数の外は「(top)」）。
func declName(decl ast.Decl) string {
	fd, ok := decl.(*ast.FuncDecl)
	if !ok {
		return "(top)"
	}
	if fd.Recv != nil && len(fd.Recv.List) > 0 {
		typ := fd.Recv.List[0].Type
		if star, ok := typ.(*ast.StarExpr); ok {
			typ = star.X
		}
		if id, ok := typ.(*ast.Ident); ok {
			return id.Name + "." + fd.Name.Name
		}
	}
	return fd.Name.Name
}

// timingKey は、許しの一覧の鍵（ファイル・関数・種類）。
func timingKey(file, fn, kind string) string { return file + " " + fn + " " + kind }

func TestTimingRules(t *testing.T) {
	hits := scanTiming(t)
	got := map[string][]int{}
	for _, h := range hits {
		k := timingKey(h.file, h.fn, h.kind)
		got[k] = append(got[k], h.line)
	}
	allowed := map[string]timingAllow{}
	for _, a := range timingAllowed {
		k := timingKey(a.File, a.Func, a.Kind)
		if _, dup := allowed[k]; dup {
			t.Errorf("許しが 2 回書かれています：%s", k)
		}
		allowed[k] = a
		if strings.TrimSpace(a.Reason) == "" {
			t.Errorf("許しに理由がありません：%s", k)
		}
	}
	var keys []string
	for k := range got {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var missing []string
	for _, k := range keys {
		a, ok := allowed[k]
		if !ok {
			missing = append(missing, fmt.Sprintf("{%q, %q, %q, %d, \"\"}, // 行 %v", strings.Fields(k)[0], strings.Fields(k)[1], strings.Fields(k)[2], len(got[k]), got[k]))
			continue
		}
		if a.Count != len(got[k]) {
			t.Errorf("%s：当たった数 = %d（行 %v）、一覧の数 = %d。数が変わったら、理由を読み直して一覧を直す", k, len(got[k]), got[k], a.Count)
		}
	}
	if len(missing) > 0 {
		t.Errorf("時間で待つ・時間で合否を決める書き方が、許しの一覧（timing_allowed_test.go）にありません（要件定義書の Q-274〜Q-276）。\n"+
			"直し方：「来ない」は目印・その場で見る、鍵の待ちは pg_blocking_pids、止まらないための待ちは testwait。\n"+
			"どうしても要るものだけ、理由をつけて一覧に足す：\n%s", strings.Join(missing, "\n"))
	}
	for k := range allowed {
		if _, ok := got[k]; !ok {
			t.Errorf("もう当たらない許しがあります（一覧から消す）：%s", k)
		}
	}
}

// isDurationType は、型が time.Duration か、その並び（[]time.Duration）か。
func isDurationType(typ types.Type) bool {
	if s, ok := types.Unalias(typ).(*types.Slice); ok {
		typ = s.Elem()
	}
	named, ok := types.Unalias(typ).(*types.Named)
	return ok && named.Obj().Pkg() != nil && named.Obj().Pkg().Path() == "time" && named.Obj().Name() == "Duration"
}

// productDurationIssues は、製品のファイル（テストでも、testing を読みこむ手伝いでもないもの）の長さの書き方を調べ、
// 決まりに合わない所を返す（要件定義書の Q-274）。
//   - time の単位（time.Second など）は、パッケージの const・var の宣言の中にだけ書く（名前のない長さを置かない）。
//   - 型が time.Duration（またはその並び）のパッケージの const・var は、同じフォルダーのテストの
//     Test…Durations・Test…Intervals の中で名前を出して確かめる（本番の長さは、テストで変える・動かさないので、数として見る）。
func productDurationIssues(files []checkedFile) []string {
	// checkedNames は、フォルダーごとの、Test…Durations・Test…Intervals の中に出てくる名前。
	checkedNames := map[string]map[string]bool{}
	for _, cf := range files {
		if !strings.HasSuffix(cf.rel, "_test.go") {
			continue
		}
		dir := path.Dir(cf.rel)
		for _, decl := range cf.file.Decls {
			fd, ok := decl.(*ast.FuncDecl)
			if !ok || fd.Recv != nil || !strings.HasPrefix(fd.Name.Name, "Test") ||
				!(strings.HasSuffix(fd.Name.Name, "Durations") || strings.HasSuffix(fd.Name.Name, "Intervals")) {
				continue
			}
			if checkedNames[dir] == nil {
				checkedNames[dir] = map[string]bool{}
			}
			ast.Inspect(fd, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok {
					checkedNames[dir][id.Name] = true
				}
				return true
			})
		}
	}
	var issues []string
	for _, cf := range files {
		// 測る道具の製品のファイルは、本番に入らないので外す（bench_tool_test.go の benchToolDirs・Q-381）。
		if reportTiming(cf) || isBenchTool(cf.rel) {
			continue
		}
		dir := path.Dir(cf.rel)
		for _, decl := range cf.file.Decls {
			gd, isGen := decl.(*ast.GenDecl)
			if isGen && (gd.Tok == token.CONST || gd.Tok == token.VAR) {
				// パッケージの const・var：長さの型なら、テストで名前を出して確かめているかを見る。
				for _, spec := range gd.Specs {
					vs := spec.(*ast.ValueSpec)
					for _, name := range vs.Names {
						obj := cf.info.Defs[name]
						if obj == nil || name.Name == "_" || !isDurationType(obj.Type()) {
							continue
						}
						if !checkedNames[dir][name.Name] {
							issues = append(issues, fmt.Sprintf("%s：本番の長さ %s を、同じフォルダーの Test…Durations・Test…Intervals で確かめていません", cf.rel, name.Name))
						}
					}
				}
				continue
			}
			// 関数の中など：time の単位を直に書いたら、名前のない長さ。
			ast.Inspect(decl, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok && isTimeUnit(cf.info, id) {
					issues = append(issues, fmt.Sprintf("%s:%d（%s）：長さを名前のない数で書いています。パッケージの const にして、Test…Durations で確かめる",
						cf.rel, cf.fset.Position(id.Pos()).Line, declName(decl)))
				}
				return true
			})
		}
	}
	sort.Strings(issues)
	return issues
}

// TestProductDurationsChecked は、本番で使う長さが、名前つきで、テストで数として確かめられているかを見る（Q-274）。
// 前は、テストで変えた長さの本番の値を確かめ忘れる、という指摘が 2 回続いたので、機械の検査にした。
func TestProductDurationsChecked(t *testing.T) {
	for _, s := range productDurationIssues(loadServer(t)) {
		t.Error(s)
	}
}

// TestProductDurationsCheckedCatches は、上の検査が、名前のない長さと、確かめていない長さを見つけるかを、見本で確かめる。
func TestProductDurationsCheckedCatches(t *testing.T) {
	prod := checkSource(t, "p/p.go", []byte("package p\nimport \"time\"\nconst wait = 2 * time.Second\nvar steps = []time.Duration{time.Second}\nconst checked = time.Minute\n"+
		"func F() { _ = 3 * time.Second }\n"))
	test := checkSource(t, "p/p_test.go", []byte("package p\nimport \"testing\"\nfunc TestDefaultDurations(t *testing.T) { _ = checked }\n"))
	got := strings.Join(productDurationIssues([]checkedFile{prod, test}), "\n")
	for _, want := range []string{"本番の長さ wait を", "本番の長さ steps を", "p/p.go:6（F）：長さを名前のない数で"} {
		if !strings.Contains(got, want) {
			t.Errorf("「%s」を見つけられません。見つけたもの：\n%s", want, got)
		}
	}
	if strings.Contains(got, "checked") {
		t.Errorf("確かめている長さまで数えています：\n%s", got)
	}
}

// asyncAllow は、TestPublishBeforeResponse の許しの 1 つ（数と理由）。
type asyncAllow struct {
	count  int
	reason string
}

// TestPublishBeforeResponse は、目印で「来ない」を確かめる形（Q-275 の ②）の前提を守る。
// 前提：サーバーは、呼び出しを扱う処理の中で、返事を書く前に知らせを配り終える。返事のあとに別の流れで配るように
// 変わると、遅れて届く知らせを目印が追い越し、テストが見逃す。そこで、知らせを配る httpapi と realtime の
// 製品のコードで、別の流れを始める書き方（go 文・time.AfterFunc・context.AfterFunc・WaitGroup.Go や errgroup の
// Go・TryGo）は、下の許し（数と理由つき）のほかは落とす。
func TestPublishBeforeResponse(t *testing.T) {
	allowedGo := map[string]asyncAllow{
		"internal/httpapi/realtime.go realtimeHandlers.serve go":                  {2, "1 つ目は、WebSocket の線から読み続ける流れ（画面からの閉じる合図・決まり違反の送信を受け取る）。2 つ目は、「聞こえる？」の返事を待つ流れ（待つだけ。1 本の線に 1 つまで）。どちらも知らせは配らない"},
		"internal/httpapi/user_slots.go authHandlers.takeReadSlot time.AfterFunc": {1, "去った読み込みの枠を、0.1 秒おいて返すだけ。知らせは配らない"},
	}
	got := map[string][]int{}
	for _, cf := range loadServer(t) {
		dir := path.Dir(cf.rel)
		if dir != "internal/httpapi" && dir != "internal/realtime" || strings.HasSuffix(cf.rel, "_test.go") {
			continue
		}
		for _, h := range scanAsyncFile(cf) {
			k := h.file + " " + h.fn + " " + h.kind
			got[k] = append(got[k], h.line)
		}
	}
	for k, lines := range got {
		a, ok := allowedGo[k]
		if !ok {
			t.Errorf("%s（行 %v）：別の流れを始めています。知らせは、返事を書く前に、呼び出しを扱う処理の中で配る（Q-275 の ② の前提）。"+
				"知らせを配らない流れなら、数と理由をつけて TestPublishBeforeResponse の許しに足す", k, lines)
			continue
		}
		if a.count != len(lines) {
			t.Errorf("%s：当たった数 = %d（行 %v）、許しの数 = %d。理由を読み直して許しを直す", k, len(lines), lines, a.count)
		}
	}
	for k := range allowedGo {
		if _, ok := got[k]; !ok {
			t.Errorf("もう当たらない許しがあります（消す）：%s", k)
		}
	}
}

// scanAsyncFile は、別の流れを始める書き方の場所を返す。
func scanAsyncFile(cf checkedFile) []timingHit {
	var hits []timingHit
	add := func(fn, kind string, pos token.Pos) {
		hits = append(hits, timingHit{file: cf.rel, fn: fn, kind: kind, line: cf.fset.Position(pos).Line})
	}
	for _, decl := range cf.file.Decls {
		fn := declName(decl)
		ast.Inspect(decl, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.GoStmt:
				add(fn, "go", x.Pos())
			case *ast.CallExpr:
				id := calleeIdent(x.Fun)
				if id == nil {
					return true
				}
				if obj, ok := cf.info.Uses[id].(*types.Func); ok && obj.Pkg() != nil && obj.Name() == "AfterFunc" &&
					(obj.Pkg().Path() == "time" || obj.Pkg().Path() == "context") {
					add(fn, obj.Pkg().Path()+".AfterFunc", x.Pos())
					return true
				}
				// WaitGroup.Go・errgroup の Go・TryGo。errgroup は中身を読まないので、型ではなくメソッドの名前で見る
				// （名前が同じほかのメソッドも当たるが、そのときは許しに理由を書く）。
				if sel, ok := ast.Unparen(x.Fun).(*ast.SelectorExpr); ok && (sel.Sel.Name == "Go" || sel.Sel.Name == "TryGo") {
					add(fn, "Go", x.Pos())
				}
			}
			return true
		})
	}
	return hits
}

// TestTimingRulesCatches は、検査そのものが、すり抜けやすい書き方を本当に見つけるかを確かめる（壊した形の見本）。
func TestTimingRulesCatches(t *testing.T) {
	cases := []struct {
		name, src, want string
	}{
		{"眠る", "package p\nimport \"time\"\nfunc F() { time.Sleep(300 * time.Millisecond) }\n", "sleep"},
		{"改行をはさむ", "package p\nimport \"time\"\nfunc F() { time.\n\tSleep(\n\t\t1) }\n", "sleep"},
		{"import の別名", "package p\nimport tm \"time\"\nfunc F() { <-tm.After(3 * tm.Second) }\n", "after"},
		{"ドットの import", "package p\nimport . \"time\"\nfunc F() { Sleep(Second) }\n", "sleep"},
		{"関数を変数に入れる", "package p\nimport \"time\"\nfunc F() { s := time.Sleep; s(1) }\n", "sleep"},
		{"来ないを時間で", "package p\nimport \"time\"\nfunc F(c chan int) { select { case <-c: case <-time.After(300 * time.Millisecond): } }\n", "after"},
		{"締め切りのループ", "package p\nimport \"time\"\nfunc F() { d := time.Now().Add(3 * time.Second); _ = d }\n", "add"},
		{"変数に入れた時刻の Add", "package p\nimport \"time\"\nfunc F() { n := time.Now(); for time.Now().Before(n.Add(time.Second)) {} }\n", "add"},
		{"かかった長さを Sub で測る", "package p\nimport \"time\"\nfunc F(s time.Time) bool { return time.Now().Sub(s) > time.Second }\n", "sub"},
		{"上限で測る", "package p\nimport \"time\"\nfunc F(s time.Time) bool { return time.Since(s) > time.Second }\n", "since"},
		{"タイマーを掛け直す", "package p\nimport \"time\"\nfunc F(x *time.Timer) { x.Reset(time.Second) }\n", "reset"},
		{"刻みを掛け直す", "package p\nimport \"time\"\nfunc F(x *time.Ticker) { x.Reset(time.Second) }\n", "reset"},
		{"単位なしの時間", "package p\nfunc G(d int64) {}\nfunc F() { G(700 * 1e6) }\n", "expnum"},
		{"数字から時間", "package p\nimport \"time\"\nfunc F(n int) time.Duration { return time.Duration(n) }\n", "durconv"},
		{"ctx の期限", "package p\nimport (\"context\"; \"time\")\nfunc F() { _, c := context.WithTimeout(context.Background(), 5*time.Second); c() }\n", "timeout"},
		{"ctx の期限（理由つき）", "package p\nimport (\"context\"; \"time\")\nfunc F() { _, c := context.WithTimeoutCause(context.Background(), 5*time.Second, nil); c() }\n", "timeout"},
		{"ctx の別名", "package p\nimport (cx \"context\"; \"time\")\nfunc F() { _, c := cx.WithDeadline(cx.Background(), time.Now()); c() }\n", "deadline"},
		{"ctx の締め切り（理由つき）", "package p\nimport (\"context\"; \"time\")\nfunc F() { _, c := context.WithDeadlineCause(context.Background(), time.Now(), nil); c() }\n", "deadline"},
		{"タイマー", "package p\nimport \"time\"\nfunc F() { time.NewTimer(time.Second).Stop() }\n", "timer"},
		{"見直しの間", "package p\nimport \"time\"\nfunc F() { time.NewTicker(time.Second).Stop() }\n", "ticker"},
		{"あとで呼ぶ", "package p\nimport \"time\"\nfunc F() { time.AfterFunc(time.Second, func() {}) }\n", "afterfunc"},
		{"見切りでも 60 秒を数字で書く", "package p\nimport \"time\"\nfunc F() { <-time.After(60 * time.Second) }\n", "after"},
		{"見切りを計算に混ぜる", "package p\nimport (\"time\"; \"example.com/x/internal/testwait\")\nfunc F() { <-time.After(testwait.GiveUp / 2) }\n", "after"},
		{"見切りの長さで眠る", "package p\nimport (\"time\"; \"example.com/x/internal/testwait\")\nfunc F() { time.Sleep(testwait.GiveUp) }\n", "sleep"},
		{"見切りの長さで刻む", "package p\nimport (\"time\"; \"example.com/x/internal/testwait\")\nfunc F() { time.NewTicker(testwait.GiveUp).Stop() }\n", "ticker"},
		{"日をずらす", "package p\nimport \"time\"\nfunc F(s time.Time) time.Time { return s.AddDate(0, 0, 1) }\n", "add"},
		{"整数で長さを測る", "package p\nimport \"time\"\nfunc F(s time.Time) bool { return time.Now().UnixNano()-s.UnixNano() > 1 }\n", "unix"},
		{"SQL で眠る", "package p\nconst q = `SELECT pg_sleep(0.3)`\n", "sqlwait"},
		{"SQL で文に期限", "package p\nconst q = \"SET LOCAL statement_timeout = '300ms'\"\n", "sqlwait"},
		{"ほかのパッケージの構造体に長さ", "package p\nimport (\"net/http\"; \"time\")\nvar c = http.Client{Timeout: 300 * time.Millisecond}\n", "durpass"},
		{"ほかのパッケージの関数に長さ", "package p\nimport (\"net/http\"; \"time\")\nvar h = http.TimeoutHandler(nil, 2*time.Second, \"\")\n", "durpass"},
		{"ほかのパッケージの項目に長さ", "package p\nimport (\"net/http\"; \"time\")\nfunc F(s *http.Server) { s.ReadTimeout = time.Second }\n", "durpass"},
		{"見切りを時刻の引き算に使う", "package p\nimport (\"time\"; \"example.com/x/internal/testwait\")\nfunc F() { _ = time.Now().Add(-testwait.GiveUp) }\n", "add"},
		{"定数に入れた長さをほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\nconst d = 300 * time.Millisecond\nvar c = http.Client{Timeout: d}\n", "durpass"},
		{"変数に入れた長さをほかのパッケージの関数へ", "package p\nimport (\"net/http\"; \"time\")\nfunc F() { d := 2 * time.Second; _ = http.TimeoutHandler(nil, d, \"\") }\n", "durpass"},
		{"手伝いが受け取った長さをほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\nfunc h(d time.Duration) http.Client { return http.Client{Timeout: d} }\nfunc F() { _ = h(time.Second) }\n", "durpass"},
		{"見切りの計算をほかのパッケージへ", "package p\nimport (\"net/http\"; \"example.com/x/internal/testwait\")\nvar c = http.Client{Timeout: testwait.GiveUp / 2}\n", "durpass"},
		{"見切りそのものをほかのパッケージへ", "package p\nimport (\"net/http\"; \"example.com/x/internal/testwait\")\nvar c = http.Client{Timeout: testwait.GiveUp}\n", "durpass"},
		{"max を通してほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\nfunc F(d time.Duration) http.Client { return http.Client{Timeout: max(d, time.Second)} }\n", "durpass"},
		{"長さの並びの 1 つをほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\nfunc F(ds []time.Duration) http.Client { return http.Client{Timeout: ds[0]} }\n", "durpass"},
		{"長さの並びの合成リテラルをほかのパッケージの関数へ", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { foo.Do([]time.Duration{time.Second}...) }\n", "durpass"},
		{"指し先へ入れる", "package p\nimport \"time\"\nfunc F(p *time.Duration) { *p = time.Second }\n", "durpass"},
		{"型引数つきのほかのパッケージの構造体", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nvar o = foo.Options[int]{Wait: time.Second}\n", "durpass"},
		{"文字から長さ", "package p\nimport \"time\"\nfunc F() { d, _ := time.ParseDuration(\"300ms\"); _ = d }\n", "durconv"},
		{"ほかのパッケージの関数を変数に入れて呼ぶ", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { f := foo.Do; f(time.Second) }\n", "durpass"},
		{"関数の項目を呼ぶ", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\ntype T struct{ run func(time.Duration) }\nfunc F() { t := T{run: foo.Do}; t.run(time.Second) }\n", "durpass"},
		{"関数リテラルのあとで range で入れ替えた変数", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { fs := []func(time.Duration){foo.Do}; f := func(time.Duration) {}; for _, f = range fs {}; f(time.Second) }\n", "durpass"},
		{"関数リテラルのあとで、型の分からない range で入れ替えた変数", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { f := func(time.Duration) {}; for _, f = range foo.Fs {}; f(time.Second) }\n", "durpass"},
		{"関数リテラルの変数をほかへ渡す", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { f := func(time.Duration) {}; foo.Set(&f); f(time.Second) }\n", "durpass"},
		{"ミリ秒の数にしてほかのパッケージへ", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F(d time.Duration) { foo.Do(d.Milliseconds()) }\n", "durpass"},
		{"整数に変換してほかのパッケージへ", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { foo.Do(int64(time.Second)) }\n", "durpass"},
		{"関数リテラルのあとで入れ替えた変数", "package p\nimport (\"example.com/x/internal/foo\"; \"time\")\nfunc F() { f := func(time.Duration) {}; f = foo.Do; f(time.Second) }\n", "durpass"},
		{"長さを返す手伝いの結果をほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\nfunc w() time.Duration { return time.Second }\nvar c = http.Client{Timeout: w()}\n", "durpass"},
		{"長さを返すメソッドの結果をほかのパッケージへ", "package p\nimport (\"net/http\"; \"time\")\ntype C struct{}\nfunc (C) T() time.Duration { return time.Second }\nfunc F(c C) http.Client { return http.Client{Timeout: c.T()} }\n", "durpass"},
	}
	for _, c := range cases {
		hits := scanTimingSource(t, "x_test.go", []byte(c.src))
		found := false
		for _, h := range hits {
			if h.kind == c.want {
				found = true
			}
		}
		if !found {
			t.Errorf("%s：%s を見つけられません（当たり %v）", c.name, c.want, hits)
		}
	}
	// 見切り（testwait.GiveUp そのものを渡す）は数えない。
	ok := "package p\nimport (\"context\"; \"time\"; \"example.com/x/internal/testwait\")\nfunc F() { _, c := context.WithTimeout(context.Background(), testwait.GiveUp); c(); _ = time.Now().Add(testwait.GiveUp); <-time.After((testwait.GiveUp)) }\n"
	if hits := scanTimingSource(t, "x_test.go", []byte(ok)); len(hits) != 0 {
		t.Errorf("見切りを数えています：%v", hits)
	}
	// 同じパッケージの中で長さを扱うもの（表の行・自分の手伝い・自分の型の項目・くらべ・失敗の文・time 自身の計算）は数えない。
	local := "package p\nimport \"time\"\ntype O struct{ D time.Duration }\nfunc h(time.Duration) {}\n" +
		"func F(t interface{ Errorf(string, ...any) }, o *O) { _ = []struct{ d time.Duration }{{time.Second}}; h(time.Second); o.D = time.Second; _ = O{D: time.Minute}; " +
		"if o.D != 5*time.Second { t.Errorf(\"%v\", time.Second) }; _ = time.Now().Truncate(time.Second); " +
		"const k = time.Second; h(k); var d time.Duration = k; o.D = d; t.Errorf(\"%v\", d) }\n"
	if hits := scanTimingSource(t, "x_test.go", []byte(local)); len(hits) != 0 {
		t.Errorf("同じパッケージの中の長さを数えています：%v", hits)
	}
	// 数えすぎないこと：長さを表のキーにする（m[d] の値は長さではない）・入るのが関数リテラルだけの手伝いを呼ぶ・
	// 長さを返す手伝いの結果を自分の中で使う・time 自身の計算の結果を失敗の文に出す（L-72 の再レビュー）。
	notPassed := "package p\nimport (\"strconv\"; \"time\")\n" +
		"func w() time.Duration { return time.Second }\n" +
		"func F(m map[time.Duration]int, s time.Time, t interface{ Errorf(string, ...any) }) { _ = strconv.Itoa(m[time.Second]); " +
		"near := func(a, b time.Duration) bool { return a < b }; _ = near(time.Second, w()); d := w(); _ = d; t.Errorf(\"%v\", time.Since(s).Round(time.Second)) }\n" +
		"func G(d time.Duration, ds []time.Duration, ok func(bool)) { _ = strconv.FormatBool(d < time.Second); _ = strconv.FormatBool(ds == nil); _ = strconv.Quote(d.String()) }\n"
	for _, h := range scanTimingSource(t, "x_test.go", []byte(notPassed)) {
		if h.kind == "durpass" {
			t.Errorf("渡っていない長さを数えています：%v", h)
		}
	}
	// 同じ中身でも、型・項目・関数が製品のファイル（_test.go でない）にあれば数える（Q-552。Options{SearchTimeout: …} の形）。
	// 数えるのは、h(time.Second)・o.D = time.Second・O{D: time.Minute}・h(k)・o.D = d の 5 か所（名前のない表の行・くらべ・失敗の文・
	// time 自身の計算・ふつうの変数への代入は、製品のファイルでも数えない）。
	n := 0
	for _, h := range scanTimingSource(t, "x.go", []byte(local)) {
		if h.kind != "durpass" {
			t.Errorf("製品の型へ渡す見本で、durpass ではない当たり：%v", h)
			continue
		}
		n++
	}
	if n != 5 {
		t.Errorf("製品の型・項目・関数へ渡す長さ = %d か所、ほしいのは 5 か所", n)
	}
	// 本来の形：型・項目・関数・パッケージの変数は製品のファイルにあり、使うのはテストのファイル（2 つのファイルを同じパッケージで確かめる）。
	prodSrc := "package p\nimport \"time\"\ntype Options struct{ Wait time.Duration; M map[string]time.Duration }\nvar DefaultWait time.Duration\nfunc Run(time.Duration) {}\n"
	testSrc := "package p\nimport \"time\"\nfunc TestX() { _ = Options{Wait: time.Second}; DefaultWait = time.Second; Run(time.Second); var o Options; o.Wait = time.Second; o.M[\"a\"] = time.Second; " +
		"m := map[string]time.Duration{}; m[\"a\"] = time.Second; _ = []struct{ d time.Duration }{{time.Second}}; local := time.Second; _ = local }\n"
	pf, err := parser.ParseFile(sharedFset, "internal/p/p.go", prodSrc, 0)
	if err != nil {
		t.Fatal(err)
	}
	tf, err := parser.ParseFile(sharedFset, "internal/p/p_test.go", testSrc, 0)
	if err != nil {
		t.Fatal(err)
	}
	info := checkFiles(newLightImporter(t), sharedFset, "example.com/p", []*ast.File{pf, tf})
	twoHits := scanTimingFile(checkedFile{rel: "internal/p/p_test.go", file: tf, fset: sharedFset, info: info, pkg: "example.com/p"})
	// 数えるのは、Options{Wait: …}・DefaultWait = …・Run(…)・o.Wait = …・o.M["a"] = … の 5 か所。テストの中の表・変数・名前のない表の行は数えない。
	if len(twoHits) != 5 {
		t.Errorf("製品のファイルの型などをテストのファイルで使う形 = %d か所（%v）、ほしいのは 5 か所", len(twoHits), twoHits)
	}
	// 名前が同じでも、time のものでなければ数えない（型で見ているか）。
	other := "package p\ntype C struct{}\nfunc (C) Sleep(int) {}\nfunc (C) Add(int) int { return 0 }\nfunc F(c C) { c.Sleep(1); _ = c.Add(1) }\n"
	if hits := scanTimingSource(t, "x_test.go", []byte(other)); len(hits) != 0 {
		t.Errorf("time ではない同じ名前を数えています：%v", hits)
	}
	// 製品のコードで、返事のあとに別の流れで配る形を見つける。
	async := "package p\nimport (tm \"time\"; \"context\"; \"sync\")\n" +
		"func (h *H) F(ctx context.Context, wg *sync.WaitGroup) { go h.publish(); tm.AfterFunc(0, h.publish); context.AfterFunc(ctx, h.publish); wg.Go(h.publish) }\n" +
		"type H struct{}\nfunc (h *H) publish() {}\n"
	kinds := map[string]bool{}
	for _, h := range scanAsyncFile(checkSource(t, "x.go", []byte(async))) {
		kinds[h.kind] = true
	}
	for _, want := range []string{"go", "time.AfterFunc", "context.AfterFunc", "Go"} {
		if !kinds[want] {
			t.Errorf("別の流れ %s を見つけられません：%v", want, kinds)
		}
	}
}

// timingAllow は、許しの一覧の 1 行。
type timingAllow struct {
	File, Func, Kind string
	Count            int
	Reason           string
}
