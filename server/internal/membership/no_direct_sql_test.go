package membership_test

// 機械の検査（Q-273 の①）：membership の外で、メンバーの行（workspace_members）・オーナー（owner_id）・
// ワークスペースの表（workspaces）を、理由なしに読み書きしていないことを、書いてある文字列で確かめる。
// 見張る語と、理由つきの一覧は internal/sqlwatch にあり、テストのあいだ DB に送った SQL を見る②（sqlwatch.Tracer）と同じものを使う。
//
// 作り（PR 前のレビュー・差分の再レビューで、SQL の形を正規表現で見る作りに、すり抜けが何度も見つかったため、ユーザーと決めて変えた）：
//   - server/ の下の、membership・sqlwatch 以外の、テストでない .go ファイルを読み、見張りの語を含む文字列がある関数・定数を、全部見つける。
//     語：workspace_members・owner_id・workspaces（workspaces は URL の /workspaces の形だけ除く）。SQL の書き方は見ないので、
//     引用符・スキーマ名・コメント・AS・カンマ・USING・TRUNCATE・SELECT * などの書き方によらない。
//   - 見つかったものは、理由と「当たった文字列の数」を書いた一覧 sqlwatch.Allowed に載っていなければ落とす。
//     数がちがっても落とす（許しを受けた関数に、あとから別の読み込みを足したときに気づくため）。
//   - 語が文字列のつなぎで分かれていても見つけるため、宣言ごとに文字列をつないで探す。ファイル全体でつないだときの
//     当たりが、宣言ごとの合計より多ければ（宣言をまたいで分けたとき）、"(ファイル全体)" として落とす。
//   - 構造体のタグ（json:"owner_id" など）は見ない。
//   - 一覧に載っているのに、もう当たらない関数（古い許可）、理由が空の行も落とす。
//   - マイグレーション（db/migrations/*.sql）の関数・ビュー・トリガー・ポリシーなどの中で当たるのも落とす
//     （DB の中に、部品を通らない読み方を作らないため）。表を作る・変える文・索引は見ない。
//   - DB へのつなぎを作る関数（pgxpool.New・NewWithConfig・pgx.Connect）は、テストのファイルも含めて、
//     同じ関数の中で sqlwatch.Attach を呼んでいなければ落とす（② の見張りの付け忘れを防ぐ）。
//   - ① で見つけられないのは、語をばらばらにして組み立てる形（宣言の順を逆にする・3 つに分ける・実行中に作る）。
//     それは② が、テストが通る処理なら、送った SQL で見つける。両方をすり抜けるのは「わざと組み立てて、テストも通らない」
//     処理だけで、それは決まり（表・列の名前を文字列の中で分けて書かない）と PR 前のレビューで守る。

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
)

// watchCount は、s の中の見張りに当たる所の数（本体は sqlwatch.Count）。
func watchCount(s string) int { return sqlwatch.Count(s) }

// containsWatched は、s が見張りに当たるかを返す。
func containsWatched(s string) bool { return watchCount(s) > 0 }

// reOpensPool は、DB へのつなぎを作る呼び出し。
var reOpensPool = regexp.MustCompile(`\b(pgxpool\.New|pgxpool\.NewWithConfig|pgx\.Connect|pgx\.ConnectConfig)\(`)

// rePgConn は、pgx の下の層（PgConn）を使う所。状態を見るだけのもの（TxStatus・PID・IsClosed）は当てない。
var rePgConn = regexp.MustCompile(`\.PgConn\(\)(\s*$|\.[^TPI]|\.(T[^x]|P[^I]|I[^s])|[^.])`)

func TestPgConnIsCaught(t *testing.T) {
	for src, want := range map[string]bool{
		"c.PgConn().Exec(ctx, sql)":        true,
		"c.PgConn().ExecParams(ctx, sql)":  true,
		"c.PgConn().Prepare(ctx, n, s, p)": true,
		"pc := c.PgConn()\n":               true,
		"send(c.PgConn(), sql)":            true,
		"st := c.PgConn().TxStatus()":      false,
		"c.PgConn().PID()":                 false,
		"c.PgConn().IsClosed()":            false,
	} {
		if got := rePgConn.MatchString(src); got != want {
			t.Errorf("%q: 当たり %v、ほしいのは %v", src, got, want)
		}
	}
}

// scanPoolOpens は、1 つの .go ファイルの中で、DB へのつなぎを作るのに、同じ宣言の中で sqlwatch.Attach を
// 呼んでいない宣言の名前を返す（② の見張りの付け忘れ。テストのファイルも見る）。
// pgxpool.New・pgx.Connect・pgx.ConnectConfig は Attach（pgxpool.Config に付ける）を付けられないので、いつも落とす
// （つなぎは pgxpool.ParseConfig → sqlwatch.Attach → pgxpool.NewWithConfig の形で作る）。
func scanPoolOpens(filename string, src []byte) ([]string, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, err
	}
	var bad []string
	for _, decl := range f.Decls {
		// 文字列の中の「pgxpool.New(」は数えないよう、文字ではなく Go の関数の呼び出し（パッケージ名.関数名）で見る。
		var opens []string
		attached := false
		ast.Inspect(decl, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			pkg, ok := sel.X.(*ast.Ident)
			if !ok {
				return true
			}
			name := pkg.Name + "." + sel.Sel.Name
			switch {
			case name == "sqlwatch.Attach":
				attached = true
			case reOpensPool.MatchString(name + "("):
				opens = append(opens, name)
			}
			return true
		})
		for _, name := range opens {
			if name != "pgxpool.NewWithConfig" || !attached {
				bad = append(bad, declName(decl))
				break
			}
		}
	}
	return bad, nil
}

// declName は、トップレベルの宣言の名前を返す（メソッドは "型.名前"。定数・変数はまとめて "名前,名前"）。
func declName(decl ast.Decl) string {
	switch d := decl.(type) {
	case *ast.FuncDecl:
		if d.Recv != nil && len(d.Recv.List) > 0 {
			t := d.Recv.List[0].Type
			if s, ok := t.(*ast.StarExpr); ok {
				t = s.X
			}
			if id, ok := t.(*ast.Ident); ok {
				return id.Name + "." + d.Name.Name
			}
		}
		return d.Name.Name
	case *ast.GenDecl:
		var names []string
		for _, spec := range d.Specs {
			switch s := spec.(type) {
			case *ast.ValueSpec:
				for _, n := range s.Names {
					names = append(names, n.Name)
				}
			case *ast.TypeSpec:
				names = append(names, s.Name.Name)
			}
		}
		if len(names) == 0 {
			return "(import)"
		}
		return strings.Join(names, ",")
	}
	return "(?)"
}

// hit は、見張りに当たった宣言 1 つ：名前と、当たった文字列の数。
type hit struct {
	name string
	n    int
}

// scanGoSource は、1 つの .go ファイルの中身を読み、見張りに当たる宣言と、その中で当たった文字列の数を返す。
// 数は、1 つの文字列で当たったものの数（語を文字列のつなぎで分けて、宣言の中でつないで初めて当たるときは、それも 1 と数える）。
// ファイル全体でつないだときの当たりが、宣言ごとの当たりの合計より多いとき（宣言をまたいで語を分けたとき）は、
// ほかの宣言が当たっていても "(ファイル全体)" を返す。
func scanGoSource(filename string, src []byte) ([]hit, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, err
	}
	var hits []hit
	var fileAll strings.Builder
	declSum := 0
	for _, decl := range f.Decls {
		// 構造体のタグは、文字列の中身として数えない。
		tags := map[*ast.BasicLit]bool{}
		ast.Inspect(decl, func(n ast.Node) bool {
			if fld, ok := n.(*ast.Field); ok && fld.Tag != nil {
				tags[fld.Tag] = true
			}
			return true
		})
		var declAll strings.Builder
		lits := 0 // 1 つの文字列で当たったものの数
		ast.Inspect(decl, func(n ast.Node) bool {
			lit, ok := n.(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING || tags[lit] {
				return true
			}
			s, err := strconv.Unquote(lit.Value)
			if err != nil {
				s = lit.Value
			}
			if containsWatched(s) {
				lits++
			}
			// 文字列のあいだに空白を 1 つはさむ（"FROM" + "workspaces" のようなつなぎでも、表の名前の形を見られるように）。
			// 語そのもの（workspace_members・owner_id）は、空白なしでつないだもので別に数える（下の declJoined）。
			declAll.WriteString(s)
			declAll.WriteString("\x00")
			return true
		})
		// 語の分け書き（"owner_" + "id"）を見つけるため、区切りなしでもつなぐ。表の名前は区切りを空白にして見る。
		declJoined := strings.ReplaceAll(declAll.String(), "\x00", "")
		declSpaced := strings.ReplaceAll(declAll.String(), "\x00", " ")
		c := max(watchCount(declJoined), watchCount(declSpaced))
		declSum += c
		fileAll.WriteString(declAll.String())
		if c > 0 {
			hits = append(hits, hit{declName(decl), max(lits, 1)})
		}
	}
	fileJoined := strings.ReplaceAll(fileAll.String(), "\x00", "")
	fileSpaced := strings.ReplaceAll(fileAll.String(), "\x00", " ")
	if max(watchCount(fileJoined), watchCount(fileSpaced)) > declSum {
		hits = append(hits, hit{"(ファイル全体)", 1})
	}
	return hits, nil
}

// reMigrationObject は、マイグレーションの中の、関数・ビュー・トリガーなど「中で読む」ものを作る文の始まり。
// CREATE と種類のあいだに来る語（OR REPLACE・TEMP・TEMPORARY・RECURSIVE・MATERIALIZED・CONSTRAINT など）は、何でも 4 つまで許す。
// DO ブロックの中の EXECUTE 'CREATE VIEW ...' も、文字の並びとして当たる。
var reMigrationObject = regexp.MustCompile(`(?i)\bCREATE\s+(?:\w+\s+){0,4}?(VIEW|FUNCTION|PROCEDURE|RULE|TRIGGER|POLICY)\b`)

// reStatementStart は、次の文の始まり（行の頭の CREATE・ALTER・DROP・goose の印）。
var reStatementStart = regexp.MustCompile(`(?im)^\s*(CREATE|ALTER|DROP|--\s*\+goose)\b`)

// scanMigration は、マイグレーション 1 つの中で、関数・ビューなどの文が見張りに当たれば、その文の頭を返す。
func scanMigration(src string) []string {
	var hits []string
	for _, loc := range reMigrationObject.FindAllStringIndex(src, -1) {
		rest := src[loc[1]:]
		end := len(rest)
		if next := reStatementStart.FindStringIndex(rest); next != nil {
			end = next[0]
		}
		if containsWatched(rest[:end]) {
			hits = append(hits, src[loc[0]:loc[1]])
		}
	}
	return hits
}

// checkAllowed は、歩いて見つけた当たり（"ファイル:名前" → 当たった文字列の数）と一覧を突き合わせ、落とす理由を全部返す。
//   - 一覧にない当たり
//   - 一覧の数と、実際の数がちがう（許しを受けた関数に、読み込みを足した・減らした）
//   - 理由が空
//   - 一覧にあるのに、もう当たらない（古い許可）
func checkAllowed(allowed map[string]sqlwatch.Allow, seen map[string]int) []string {
	var found []string
	for key, n := range seen {
		a, ok := allowed[key]
		switch {
		case !ok:
			found = append(found, key+": workspace_members・owner_id・workspaces の表を使っている（membership を使うか、理由と数を allowed に書くこと）")
		case a.N != n:
			found = append(found, key+": allowed の数は "+strconv.Itoa(a.N)+" なのに、当たった文字列は "+strconv.Itoa(n)+"（読み込みを足した・減らしたなら、理由を見直して数を直すこと）")
		}
	}
	for key, a := range allowed {
		if strings.TrimSpace(a.Why) == "" {
			found = append(found, key+": allowed に理由が書いていない")
		}
		if _, ok := seen[key]; !ok {
			found = append(found, key+": allowed にあるのに、もう当たらない（許可を消すこと）")
		}
	}
	sort.Strings(found)
	return found
}

// ---- 検査そのもののテスト（レビューで見つかった、すり抜ける書き方を全部入れる） ----

func TestScanFindsEveryForm(t *testing.T) {
	bad := map[string]string{
		"素直な 1 人分":         "func f() { q(`SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`) }",
		"オーナーかを WHERE で見る": "func f() { q(`SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2`) }",
		"INSERT の中の読み込み":   "func f() { q(`INSERT INTO x SELECT 1 FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND status='active'`) }",
		"UPDATE の EXISTS":  "func f() { q(`UPDATE x SET a = 1 WHERE EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id = $1)`) }",
		"JOIN の別名に AS":     "func f() { q(`SELECT 1 FROM c JOIN workspace_members AS wm ON wm.user_id = $1`) }",
		"JOIN に別名なし":       "func f() { q(`SELECT 1 FROM c JOIN workspace_members ON workspace_members.user_id = $1`) }",
		"カンマでつなぐ":          "func f() { q(`SELECT 1 FROM workspaces w, workspace_members m WHERE m.user_id=$2 AND m.workspace_id = w.id`) }",
		"スキーマ名・引用符":        "func f() { q(`SELECT 1 FROM public.\"WORKSPACE_MEMBERS\" WHERE user_id = $1`) }",
		"JOIN 先の owner_id": "func f() { q(`SELECT w.owner_id FROM conversations c JOIN workspaces w ON w.id = c.workspace_id WHERE c.id=$1`) }",
		"値の向きが逆":           "func f() { q(`SELECT 1 FROM workspace_members WHERE $2 = user_id AND $1 = workspace_id`) }",
		"文字列のつなぎ":          "func f() { q(\"SELECT 1 FROM workspace_members WHERE workspace_id = $1\" + \" AND user_id = $2\") }",
		"語をつなぎで分ける":        "func f() { q(\"SELECT 1 FROM workspace_\" + \"members WHERE user_id = $1\") }",
		"定数の表の名前と Sprintf": "const tbl = \"workspace_members\"\nfunc f() { q(fmt.Sprintf(\"SELECT 1 FROM %s WHERE user_id = $1\", tbl)) }",
		"宣言をまたいで語を分ける":     "const a = \"owner_\"\nconst b = \"id\"\nfunc f() { q(\"SELECT \" + a + b + \" FROM users\") }",
		"メソッドの中":           "func (s *S) f() { q(`SELECT owner_id FROM workspaces WHERE id = $1`) }",
		"\" で囲んだ文字列":       "func f() { q(\"SELECT owner_id FROM workspaces WHERE id = $1\") }",
		// 差分の再レビューで見つかったもの（A-3：語を書かずに owner_id を読む）
		"SELECT * で workspaces": "func f() { q(`SELECT * FROM workspaces WHERE id = $1`) }",
		"w.* で JOIN":            "func f() { q(`SELECT w.* FROM conversations c JOIN workspaces w ON w.id = c.workspace_id`) }",
		"RETURNING *":           "func f() { q(`UPDATE workspaces SET name = $2 WHERE id = $1 RETURNING *`) }",
		"カンマで workspaces":       "func f() { q(`SELECT x.* FROM conversations c, workspaces x WHERE x.id = c.workspace_id`) }",
		"かっこ・スキーマ・引用符":          "func f() { q(`SELECT * FROM (public.\"workspaces\") w`) }",
		"表の名前をつなぎで分ける":          "func f() { q(\"SELECT * FROM\" + \" workspaces WHERE id = $1\") }",
		"表の名前を定数で":              "const tbl = \"workspaces\"\nfunc f() { q(\"SELECT * FROM \" + tbl) }",
		// 2 回目の差分の再レビューで見つかったもの（語で見る形にしたので、どれも当たる）
		"引用符つきのスキーマ名":    "func f() { q(`SELECT * FROM \"public\".\"workspaces\" WHERE id = $1`) }",
		"コメントをはさむ":       "func f() { q(`SELECT * FROM /* c */ workspaces/* d */ WHERE id = $1`) }",
		"行のコメントをはさむ":     "func f() { q(\"SELECT * FROM -- x\\n workspaces\") }",
		"DELETE の USING": "func f() { q(`DELETE FROM invites i USING workspaces w WHERE w.id = i.workspace_id RETURNING w.*`) }",
		"TRUNCATE・LOCK":  "func f() { q(`TRUNCATE workspaces`); q(`LOCK workspaces`) }",
		"別名つきの表の名前だけの定数": "const tbl = \"workspaces w\"\nfunc f() { q(\"SELECT w.* FROM \" + tbl) }",
		"大文字":            "func f() { q(`SELECT * FROM WORKSPACES`) }",
	}
	for name, body := range bad {
		hits, err := scanGoSource("x.go", []byte("package x\n"+body+"\n"))
		if err != nil {
			t.Fatalf("%s: 読めない: %v", name, err)
		}
		if len(hits) == 0 {
			t.Errorf("%s: 見つけられない: %s", name, body)
		}
	}
	good := map[string]string{
		"関係のない SQL":       "func f() { q(`SELECT id FROM users WHERE id = $1`) }",
		"構造体のタグ":          "type T struct { OwnerID int64 `json:\"owner_id\"`; W []int `json:\"workspaces\"` }",
		"コメントの中だけ":        "// workspace_members と owner_id と FROM workspaces\nfunc f() {}",
		"名前だけ（文字列でない）":    "func f() { ownerID := 1; workspaces := 2; _, _ = ownerID, workspaces }",
		"URL の道":          "func f() { mux.HandleFunc(\"GET /api/workspaces/{id}\", h) }",
		"workspace_id の列": "func f() { q(`SELECT workspace_id FROM conversations WHERE id = $1`) }",
	}
	for name, body := range good {
		hits, err := scanGoSource("x.go", []byte("package x\n"+body+"\n"))
		if err != nil {
			t.Fatalf("%s: 読めない: %v", name, err)
		}
		if len(hits) != 0 {
			t.Errorf("%s: 関係のないものを落としている（%v）: %s", name, hits, body)
		}
	}
}

// つなぎを作るのに見張りを付けていない関数を見つける（scanPoolOpens）。
func TestScanPoolOpens(t *testing.T) {
	cases := []struct {
		name string
		body string
		bad  bool
	}{
		{"ParseConfig → Attach → NewWithConfig", "func f() { cfg, _ := pgxpool.ParseConfig(u); sqlwatch.Attach(cfg); p, _ := pgxpool.NewWithConfig(ctx, cfg); _ = p }", false},
		{"Attach なしの NewWithConfig", "func f() { cfg, _ := pgxpool.ParseConfig(u); p, _ := pgxpool.NewWithConfig(ctx, cfg); _ = p }", true},
		{"pgxpool.New", "func f() { p, _ := pgxpool.New(ctx, u); _ = p }", true},
		{"Attach を呼んでいても pgxpool.New", "func f() { sqlwatch.Attach(cfg); p, _ := pgxpool.New(ctx, u); _ = p }", true},
		{"pgx.Connect", "func f() { c, _ := pgx.Connect(ctx, u); _ = c }", true},
		{"pgx.ConnectConfig", "func f() { c, _ := pgx.ConnectConfig(ctx, cc); _ = c }", true},
		{"別の関数で Attach しても、作る関数で呼んでいなければ落とす", "func a() { sqlwatch.Attach(cfg) }\nfunc f() { p, _ := pgxpool.NewWithConfig(ctx, cfg); _ = p }", true},
		{"つなぎを作らない", "func f() { _ = db.Open(ctx, u) }", false},
	}
	for _, c := range cases {
		bad, err := scanPoolOpens("x.go", []byte("package x\n"+c.body+"\n"))
		if err != nil {
			t.Fatalf("%s: 読めない: %v", c.name, err)
		}
		if (len(bad) > 0) != c.bad {
			t.Errorf("%s: 落とした関数 = %v、落とすべきか = %v", c.name, bad, c.bad)
		}
	}
}

// 名前の付け方と、数の数え方。
func TestScanNamesAndCounts(t *testing.T) {
	cases := []struct {
		name string
		body string
		want []hit
	}{
		{"メソッドは「型.名前」", "func (s *Svc) Get() { q(`SELECT owner_id FROM workspaces`) }", []hit{{"Svc.Get", 1}}},
		{"1 つの関数に読み込みが 2 つ", "func f() { q(`SELECT owner_id FROM workspaces`); q(`SELECT 1 FROM workspace_members`) }", []hit{{"f", 2}}},
		{"つなぎで分けた 1 つは 1 と数える", "func f() { q(\"SELECT 1 FROM workspace_\" + \"members\") }", []hit{{"f", 1}}},
		{"定数はその名前", "const visible = `SELECT 1 FROM workspace_members`", []hit{{"visible", 1}}},
		// 差分の再レビューで見つかったもの（A-1）：同じファイルに、ほかに当たる関数があっても、宣言をまたぐ分け書きを見つける。
		{"ほかに当たる関数がある同じファイルで、宣言をまたいで分ける",
			"func ok() { q(`SELECT 1 FROM workspace_members`) }\nconst a = \"owner_\"\nconst b = \"id\"\nfunc f() { q(\"SELECT \" + a + b + \" FROM users\") }",
			[]hit{{"ok", 1}, {"(ファイル全体)", 1}}},
	}
	for _, c := range cases {
		got, err := scanGoSource("x.go", []byte("package x\n"+c.body+"\n"))
		if err != nil {
			t.Fatalf("%s: 読めない: %v", c.name, err)
		}
		if fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// 一覧との突き合わせ（checkAllowed）そのもののテスト。
func TestCheckAllowed(t *testing.T) {
	list := map[string]sqlwatch.Allow{
		"a.go:Ok":     {N: 1, Why: "理由"},
		"a.go:Count":  {N: 1, Why: "理由"},
		"a.go:NoWhy":  {N: 1, Why: "  "},
		"a.go:Unused": {N: 1, Why: "理由"},
	}
	seen := map[string]int{"a.go:Ok": 1, "a.go:Count": 2, "a.go:NoWhy": 1, "a.go:New": 1}
	got := strings.Join(checkAllowed(list, seen), "\n")
	for _, want := range []string{"a.go:Count: allowed の数は 1 なのに、当たった文字列は 2", "a.go:NoWhy: allowed に理由が書いていない", "a.go:Unused: allowed にあるのに", "a.go:New: workspace_members"} {
		if !strings.Contains(got, want) {
			t.Errorf("「%s」で落とさない。出たもの:\n%s", want, got)
		}
	}
	if strings.Contains(got, "a.go:Ok") {
		t.Errorf("正しい行を落としている:\n%s", got)
	}
}

func TestScanMigration(t *testing.T) {
	bad := []string{
		"CREATE VIEW active_members AS SELECT * FROM workspace_members WHERE status = 'active';",
		"CREATE OR REPLACE FUNCTION is_owner(w bigint, u bigint) RETURNS boolean AS $$\n  SELECT owner_id = u FROM workspaces WHERE id = w;\n$$ LANGUAGE sql;",
		"CREATE TRIGGER t AFTER UPDATE ON workspace_members FOR EACH ROW EXECUTE FUNCTION f();",
		"create materialized view v as select owner_id from workspaces;",
		// 差分の再レビューで見つかったもの（A-2）
		"CREATE CONSTRAINT TRIGGER t AFTER INSERT ON workspace_members DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f();",
		"CREATE TEMP VIEW v AS SELECT * FROM workspace_members;",
		"CREATE TEMPORARY VIEW v AS SELECT owner_id FROM workspaces;",
		"CREATE RECURSIVE VIEW v (id) AS SELECT user_id FROM workspace_members;",
		"CREATE OR REPLACE RECURSIVE VIEW v (id) AS SELECT user_id FROM workspace_members;",
		"DO $$ BEGIN EXECUTE 'CREATE VIEW v AS SELECT * FROM workspaces'; END $$;",
		"CREATE POLICY p ON conversations USING (EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id = 1));",
	}
	for _, src := range bad {
		if len(scanMigration(src)) == 0 {
			t.Errorf("マイグレーションの中の読み方を見つけられない: %s", src)
		}
	}
	good := []string{
		"CREATE TABLE workspace_members (workspace_id bigint, user_id bigint);",
		"ALTER TABLE workspaces ADD COLUMN owner_id bigint;",
		"CREATE INDEX ON workspace_members (user_id);",
		"CREATE UNIQUE INDEX i ON workspaces (owner_id);",
		"CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;\nCREATE TABLE workspace_members (id bigint);",
	}
	for _, src := range good {
		if hits := scanMigration(src); len(hits) != 0 {
			t.Errorf("表を作る・変える文を落としている（%v）: %s", hits, src)
		}
	}
}

// ---- ファイルを歩く検査 ----

// TestNoDirectMembershipSQL は、server/ の下を歩いて、一覧にない場所で見張りに当たっていないかを見る。
func TestNoDirectMembershipSQL(t *testing.T) {
	root := filepath.Join("..", "..") // テストは internal/membership で動くので、../.. が server/
	var found []string
	seen := map[string]int{}
	decls := map[string]string{} // "ファイル:名前" → 宣言の中で使っている名前（Via・Helpers の確かめ用）
	parts := map[string]string{} // "置き場:名前" → SQL の部品（定数・変数と、文字列だけを返す関数）の中で使っている名前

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
		// 部品の本体と見張りは、語を書いてよい（つなぎの付け忘れの検査だけはする）。
		ownWords := strings.HasPrefix(rel, "internal/membership/") || strings.HasPrefix(rel, "internal/sqlwatch/")
		if strings.HasSuffix(rel, ".go") {
			// つなぎを作るのに見張りを付けていない関数（テストのファイルも見る）。
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			bad, err := scanPoolOpens(path, src)
			if err != nil {
				return err
			}
			for _, name := range bad {
				found = append(found, rel+":"+name+": DB へのつなぎを、sqlwatch.Attach を付けずに作っている（pgxpool.ParseConfig → sqlwatch.Attach → pgxpool.NewWithConfig の形にすること）")
			}
		}
		switch {
		case ownWords, strings.HasSuffix(rel, "_test.go"):
			return nil
		case strings.HasSuffix(rel, ".go"):
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if rePgConn.Match(src) {
				found = append(found, rel+": PgConn() から直接送っている（動いた SQL の見張り② に届かない。pgx の Query・Exec・SendBatch を使うこと）")
			}
			hits, err := scanGoSource(path, src)
			if err != nil {
				return err
			}
			for _, h := range hits {
				seen[strings.TrimPrefix(rel, "internal/")+":"+h.name] += h.n
			}
			if err := collectDecls(path, strings.TrimPrefix(rel, "internal/"), src, decls, parts); err != nil {
				return err
			}
		case strings.HasSuffix(rel, ".sql"):
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, h := range scanMigration(string(src)) {
				found = append(found, rel+": "+h+" の中で workspace_members・owner_id・workspaces の表を使っている（DB の中に部品を通らない読み方を作らないこと）")
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	found = append(found, checkAllowed(sqlwatch.Allowed, seen)...)
	found = append(found, checkViaHelpers(sqlwatch.Allowed, decls, parts)...)
	for _, s := range found {
		t.Error(s)
	}
}

// collectDecls は、1 つのファイルの宣言を、"ファイル:名前" → 中身の文字（コメントを除く Go の書き方）の形で decls に足す。
// SQL を組み立てるだけの部品（定数・変数と、文字列だけを返す関数）は、同じ中身を "置き場:名前" の形で parts にも足す。
func collectDecls(path, rel string, src []byte, decls, parts map[string]string) error {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, src, 0) // コメントは読まない（コメントの中の名前を「使っている」と数えない）
	if err != nil {
		return err
	}
	for _, decl := range f.Decls {
		var idents strings.Builder
		// 宣言の中で使っている名前（関数・定数）を、空白で区切って並べる。
		ast.Inspect(decl, func(n ast.Node) bool {
			if id, ok := n.(*ast.Ident); ok {
				idents.WriteString(" " + id.Name + " ")
			}
			return true
		})
		decls[rel+":"+declName(decl)] = idents.String()
		dir := rel[:strings.LastIndex(rel, "/")+1]
		switch d := decl.(type) {
		case *ast.GenDecl:
			for _, spec := range d.Specs {
				if v, ok := spec.(*ast.ValueSpec); ok {
					for _, name := range v.Names {
						parts[dir+":"+name.Name] = idents.String()
					}
				}
			}
		case *ast.FuncDecl:
			if r := d.Type.Results; d.Recv == nil && r != nil && len(r.List) == 1 && len(r.List[0].Names) == 0 {
				if id, ok := r.List[0].Type.(*ast.Ident); ok && id.Name == "string" {
					parts[dir+":"+d.Name.Name] = idents.String()
				}
			}
		}
	}
	return nil
}

// usesPart は、body（宣言の中で使っている名前）が、name をじかに使うか、同じ置き場の SQL の部品（parts）をたどった先で使うか。
// SQL を送る関数はたどらない（たどると、送る関数を呼んだだけの関数も「使っている」になり、古い Via に気づけない）。
func usesPart(body, dir, name string, parts map[string]string, seen map[string]bool) bool {
	for _, id := range strings.Fields(body) {
		if id == name {
			return true
		}
		if part, ok := parts[dir+":"+id]; ok && !seen[id] {
			seen[id] = true
			if usesPart(part, dir, name, parts, seen) {
				return true
			}
		}
	}
	return false
}

// checkViaHelpers は、一覧の Via・Helpers に書いた関数が、本当にあるか・本当にその形で使っているかを確かめる
// （書き違えや古い名前が残ると、② の許しがゆるむため）。
//   - Via の関数は、ある。そして、その定数を使っている（SQL を組み立てる部品を通して使うのもよい。例：readMessages → readMessagesSQL → detailParts）
//   - Helpers の関数は、ある。そして、持ち主の関数が、その名前を呼んでいる
func checkViaHelpers(allowed map[string]sqlwatch.Allow, decls, parts map[string]string) []string {
	var found []string
	short := func(key string) string { // "channel/service.go:Service.Members" → "Members"
		name := key[strings.LastIndex(key, ":")+1:]
		return name[strings.LastIndex(name, ".")+1:]
	}
	for key, a := range allowed {
		for _, v := range a.Via {
			body, ok := decls[v]
			switch {
			case !ok:
				found = append(found, key+": Via の "+v+" という関数がない")
			case !usesPart(body, v[:strings.LastIndex(v, "/")+1], short(key), parts, map[string]bool{}):
				found = append(found, key+": Via の "+v+" が、その定数を使っていない（Via を消すこと）")
			}
		}
		for _, h := range a.Helpers {
			if _, ok := decls[h]; !ok {
				found = append(found, key+": Helpers の "+h+" という関数がない")
				continue
			}
			if !strings.Contains(decls[key], " "+short(h)+" ") {
				found = append(found, key+": Helpers の "+h+" を、この関数が呼んでいない（Helpers を消すこと）")
			}
		}
	}
	sort.Strings(found)
	return found
}

// TestCheckViaHelpers は、一覧の Via・Helpers の確かめが、古い名前・使っていない関数を見つけるかを、作り物で見る。
func TestCheckViaHelpers(t *testing.T) {
	src := `package a
const part = "x"
var whole = "WITH " + join("y")
func join(s string) string { return s + part }
func direct() error { return send(part) }
func through() error { return send(whole) }
func caller() error { return through() }
func other() error { return send("z") }
func loop() string { return loop() }
func looped() error { return send(loop()) }
`
	decls, parts := map[string]string{}, map[string]string{}
	if err := collectDecls("a.go", "a/a.go", []byte(src), decls, parts); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, key string
		a         sqlwatch.Allow
		ok        bool
	}{
		{"じかに使う", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:direct"}}, true},
		{"部品を通して使う", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:through"}}, true},
		{"使う関数を呼んだだけ", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:caller"}}, false},
		{"使っていない", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:other"}}, false},
		{"自分を呼ぶ部品だけを使う（止まる）", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:looped"}}, false},
		{"ない関数", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:gone"}}, false},
		{"手伝いを呼ぶ", "a/a.go:caller", sqlwatch.Allow{Helpers: []string{"a/a.go:through"}}, true},
		{"手伝いを呼んでいない", "a/a.go:other", sqlwatch.Allow{Helpers: []string{"a/a.go:through"}}, false},
		{"定数の手伝いは、使う関数が呼んでいても認めない", "a/a.go:part", sqlwatch.Allow{Via: []string{"a/a.go:direct"}, Helpers: []string{"a/a.go:send"}}, false},
	} {
		if found := checkViaHelpers(map[string]sqlwatch.Allow{c.key: c.a}, decls, parts); (len(found) == 0) != c.ok {
			t.Errorf("%s：%v", c.name, found)
		}
	}
}
