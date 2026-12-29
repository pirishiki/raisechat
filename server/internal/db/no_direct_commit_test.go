package db_test

// 機械の検査（L-47・Q-282・Q-283）：呼び出しが途中で打ち切られたときの決まりを、書いてある Go のソースで守らせる。
// 作りは、membership/no_direct_sql_test.go と testwait/timing_rules_test.go と同じ（go/parser で server/ の下の、
// テストでない .go ファイルを読む。型の情報は読まないので、見つけるのは「名前の形」。すり抜ける書き方は、下の「見張りの限り」に書く）。
//
// 3 つの検査（DB 設計書 5.1「確定の入り口」・機能定義書 2.5「判定の入り口は 1 つ」「記録の入り口は 1 つ」）：
//
//	① server/internal/db の外で、確定・巻き戻し・打ち切られない札を直接作らない。
//	   tx.Commit(・tx.Rollback(・pgx.BeginFunc(・pgx.BeginTxFunc(・context.WithoutCancel( を書いたら落ちる。
//	   プール（名前に pool を含むもの・db）へ、直接 Exec・QueryRow・Query で INSERT・UPDATE・DELETE を送ったら落ちる
//	   （1 文の書きこみは db.ExecToEnd・db.ExecOrStop などを通す）。
//	② server/internal/reqctx の外で、呼び出しの札が打ち切られたかを直接見ない。
//	   ctx.Err()・r.Context().Err()・ctx.Done()・context.Cause(・errors.Is(…, context.Canceled)・errors.Is(…, context.DeadlineExceeded) を書いたら落ちる
//	   （判定は reqctx.ClientGone。作業をやめるための判定は、理由つきの除外の一覧）。
//	③ server/internal/reqctx の外で、slog の Error・Warn を書かない
//	   （slog.Error・Warn・ErrorContext・WarnContext、ロガーの値の .Error・.Warn・…Context、Log・LogAttrs で水準が slog.LevelError・LevelWarn のもの。書く口は reqctx.LogFailure）。
//
// 3 つとも、理由つきの除外の一覧（下の directTxAllowed・ctxErrAllowed・slogAllowed。ファイル・関数・当たった数・理由）を持つ。
// 一覧にない当たり・数がちがう行・理由が空の行・もう当たらない行は、どれも落ちる。
// 一覧の中身は、いまは空。製品のコードを直す人が、当たったものに理由をつけて足す（理由は、読む人が納得できる 1 文）。
//
// 見張りの限り：型を読まないので、(a) プールを別の名前の変数に入れて Exec する形（名前に pool も db も含まない）、(a2) 送る文を、関数の中の変数や Sprintf・関数の返り値で組み立てる形、(b) 札を別の名前
// （ctx で終わらない名前）に入れて Err() を呼ぶ形、(c) 別名をつけた logger の変数名が log を含まない形は、見つからない。
// import の別名（context を c として読むなど）は、import の文を見て同じものとして扱う。

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// exempt は、除外の一覧の 1 行。File は server/ からの道（internal/...）、Func は宣言の名前（メソッドは「型.名前」）。
// Count は、その関数の中で当たる所の数（足した・減らしたときに気づくため）。Why は、読む人が納得できる理由。
type exempt struct {
	File, Func string
	Count      int
	Why        string
}

// 3 つの検査の、理由つきの除外の一覧。
var (
	// ① 確定の入り口の外で、プールに直接書く所。どれも定期的な片づけ（呼び出しではない。DB 設計書 5.1 の表の「除外」）。
	// 止めるときに止まるのが正しく、途中で切られても、期限のあとに次の片づけが取り直す。
	directTxAllowed = []exempt{
		{"internal/auth/service.go", "Service.Cleanup", 1, "期限の切れた札を消す定期的な片づけ。呼び出しではなく、切られても次の回に消す"},
		{"internal/lockorder/lockorder.go", "Holder.Close", 1, "テストだけが使う、鍵の順を決める道具の部品（L-85）。鍵を持つ tx を戻して、待っている呼び出しを解く。呼び出しではない"},
		{"internal/lockorder/lockorder.go", "Holder.Commit", 1, "テストだけが使う、鍵の順を決める道具の部品（L-85）。確定の前の確かめ (b) のあとで、鍵を持つ tx を確定する。呼び出しではない"},
		{"internal/storage/storage.go", "S3.EnsureBucket", 1, "DB の確定ではない。起動の時に置き場の入れ物を作れたかを、もとの期限や止める合図とは別の 2 秒で確かめる（docs/matrix-patrol.md の K7）"},
		{"internal/message/cleanup.go", "Service.CleanupAvatarUploads", 1, "保存しなかったアバターの定期的な片づけ。切られても次の回に消す"},
		{"internal/message/cleanup.go", "Service.CleanupStuckUploads", 1, "入れ終わらないまま 1 時間たった添付の定期的な片づけ（Q-287）。切られても次の回に消す"},
		{"internal/message/cleanup.go", "Service.CleanupUnsent", 1, "送らなかった添付の定期的な片づけ。切られても次の回に消す"},
		{"internal/message/cleanup.go", "Service.CleanupUploadCancels", 1, "取り消しの記録の定期的な片づけ。切られても次の回に消す"},
		{"internal/message/cleanup.go", "Service.processFileDeletions", 3, "消す待ち行列の定期的な片づけ（取る UPDATE … RETURNING（WITH の中に入れ、外の SELECT で古い順に並べる 1 文）・期限を戻す UPDATE・消せた行の DELETE）。取った行は期限（1 時間）のあとに取り直され、終わりの 2 文は止めている途中でも db.KeepGoing の札で動く"},
	}
	// ② 呼び出しの札を直接見る所のうち、「相手がいなくなったか」の判定ではなく、作業をやめるための流れの判定・
	// 呼び出しでない処理（起動・止める・片づけ）・サーバーが自分で決めた期限を見る所。
	ctxErrAllowed = []exempt{
		{"cmd/server/main.go", "serve", 1, "起動と止める合図。呼び出しの札ではない"},
		{"cmd/server/main.go", "stoppedEarly", 1, "起動の途中の失敗が、止める合図のあとかを見る。呼び出しの札ではない（docs/matrix-patrol.md の K8）"},
		{"internal/connurl/connurl.go", "failure.Error", 2, "外の部品（DB・Redis・置き場）につなげなかった失敗の、種類の文を選ぶだけ。呼び出しの札は見ない（要件定義書の L-175）"},
		{"internal/patrol/patrol.go", "wait", 2, "見回りの、次の声かけまでの待ち。止まる時に切れる札を見る"},
		{"internal/patrol/patrol.go", "watch.round", 1, "サーバーが止まり始めたあとに返った声かけの結果は、何も書かない（docs/matrix-patrol.md の K5）。呼び出しの札ではない"},
		{"internal/auth/failures.go", "FailureStore.Shutdown", 1, "止めるときの待ちの期限。呼び出しではない"},
		{"internal/auth/failures.go", "FailureStore.begin", 1, "札を取る前から終わっていたら頼まずに返す流れの判定（返すエラーで 499 か 503 を決めるのは reqctx）"},
		{"internal/auth/failures.go", "FailureStore.waitRetry", 4, "札を取り直すまで待つ間に、止める合図・タイマー・札の終わりのどれが来たかで流れを分ける"},
		{"internal/auth/service.go", "Service.Login", 2, "札を持って待てる上限（サーバーの期限）に当たったかを、自分の札の期限で見る。相手がいなくなったかは reqctx.ClientGone で見ている"},
		{"internal/auth/service.go", "Service.acquireSlot", 3, "パスワードの計算の順番を待つ間に終わったら順番を取らない流れの判定"},
		{"internal/auth/service.go", "runLoop", 1, "定期的な片づけを止める合図"},
		{"internal/auth/service.go", "sleepCtx", 2, "定期的な片づけの待ち"},
		{"internal/db/tx.go", "CommitOrStop", 1, "確定の入り口：打ち切られていたら、送らずに巻き戻す（送ると pgx が接続を捨てる。DB 設計書 5.1・Q-742）"},
		{"internal/db/tx.go", "ExecToEnd", 1, "確定の入り口：送る前に打ち切られていたら送らない（DB 設計書 5.1）"},
		{"internal/db/tx.go", "ScanToEnd", 1, "確定の入り口：送る前に打ち切られていたら送らない（DB 設計書 5.1）"},
		{"internal/db/tx.go", "windowErr", 2, "確定の入り口：自分の 15 秒の期限が切れたかを見る（相手の判定ではない）"},
		{"internal/httpapi/realtime.go", "realtimeHandlers.serve", 5, "乗っ取ったあとの線の見張り：線が閉じると切れる札を見る（呼び出しの札は乗っ取ったあとは切れない。機能定義書 2.5）。札の確かめの失敗は、線が切れていて打ち切りを含む時だけ黙る（故障は書く。Q-746）"},
		{"internal/message/cleanup.go", "Service.processFileDeletions", 1, "定期的な片づけを止める合図のあとは、置き場から消しに行かない（Warn を書かないのは reqctx.WatchStop と LogFailure の入り口に任せる）"},
		{"internal/message/cleanup.go", "Service.runFileDeletions", 1, "定期的な片づけを止める合図"},
		{"internal/message/cleanup.go", "Service.runUnsentCleanup", 4, "定期的な片づけを止める合図"},
		{"internal/message/cleanup.go", "cleanupLoop", 3, "定期的な片づけを止める合図"},
		{"internal/message/search.go", "Service.Search", 1, "検索の 5 秒（サーバーの期限）が切れたせいかは endedByWindow で見る。相手がいなくなったかは reqctx.ClientGone で見て、重なったときは呼び出しの札の打ち切り（ctx.Err）を返す（Q-288）"},
		{"internal/message/search.go", "endedByWindow", 4, "検索が、サーバーの期限（5 秒の枠）が切れたせいで終わったかを見る（検索と読み直し）。枠の中では、時間切れも打ち切りも枠のせい。相手がいなくなったかの判定ではない（Q-744）"},
		{"internal/message/search_refresh.go", "Service.RefreshSearch", 1, "検索の 5 秒（サーバーの期限）が切れたせいかは endedByWindow で見る。相手がいなくなったかは reqctx.ClientGone で見て、重なったときは呼び出しの札の打ち切り（ctx.Err）を返す（Q-288）"},
		{"internal/profile/profile.go", "Service.Upload", 1, "同じ人の次のアップロードで打ち切られた（context.Cause）かを見る流れの判定"},
		{"internal/slots/slots.go", "Slots.Wait", 4, "同時に進める枠を待つ間に終わったら、枠を取らない（取っていたら次へ渡す）流れの判定"},
		{"internal/slots/slots.go", "Turn.Take", 1, "画像を確かめる・アバターを作る順番を待つ間に終わったら、順番を取らない流れの判定"},
		{"internal/profile/profile.go", "Service.upload", 1, "ready の確定のあとで切られていたら、行を消して返す流れの判定（DB 設計書 5.1 の D4）"},
		{"internal/realtime/hub.go", "Hub.Wait", 1, "止めるときに線の終わりを待つ期限。呼び出しではない"},
		{"internal/storage/read.go", "waitedObject.late", 1, "置き場から読む 1 回 15 秒の上限（サーバーの期限）で切れたかを、自分の札で見て、その理由を返すだけ。相手がいなくなったかは、呼び出し元が reqctx で見る（docs/matrix-storage-read.md の K2）"},
		{"internal/storage/storage.go", "S3.Put", 3, "置き場へ送る 30 秒の上限（サーバーの期限）で終わったか、送る元のファイルを読めなかったかを、自分の札で見て、記録の文を選ぶだけ。相手がいなくなったかは、呼び出し元が reqctx で見る（docs/matrix-large-upload.md の K2）"},
		{"internal/testwait/testwait.go", "Window.Err", 1, "テストの試しの枠（Q-550。本番は testwait を読みこまない＝testwait の TestProductDoesNotUseTestHooks）が、自分の中の枠の理由を返す。呼び出しの判定ではない"},
		{"internal/testwait/testwait.go", "Window.Expire", 2, "テストの試しの枠が、中の枠と親（呼び出し元）が先に終わっていたら切らない（先に決まった理由を上書きしない。Q-550 の K3）。呼び出しの判定ではない"},
	}
	// ③ Error・Warn を reqctx.LogFailure の外で書く所：なし。
	slogAllowed []exempt
	// ④ やめてよい確定・1 文（打ち切られた札のまま）を使う所。書く操作は「最後までやる」が決まりなので、
	// ここに足すときは、やめても害がない理由を書く（DB 設計書 5.1 の表）。
	stopAllowed = []exempt{
		{"internal/channel/service.go", "Service.Members", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/invite/service.go", "Service.List", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/message/attachment.go", "Service.OpenAttachment", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/message/attachment.go", "Service.Upload", 1, "添付を ready にする 1 文：打ち切りは「やめて」か「去った」で、行を消して終わるのが正しい"},
		{"internal/message/edit.go", "Service.Get", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/message/lockfree.go", "Service.readIfStillNoop", 1, "読むだけのまとまり（何も変えない操作の確かめ直し。読むだけで始める。確定しても何も変わらない。Q-391）"},
		{"internal/message/search.go", "Service.search", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/message/search_refresh.go", "Service.refreshSearch", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/message/service.go", "Service.replay", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/profile/profile.go", "Service.upload", 3, "アバターを ready にするまとまり：呼び出しが切られていたら確定しない（確定してしまったら、すぐ消す）"},
		{"internal/workspace/dm.go", "Service.People", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
		{"internal/workspace/members.go", "Service.Members", 1, "読むだけのまとまり（読むだけで始める。確定しても何も変わらない）"},
	}
)

// 検査の名前。
const (
	checkTx    = "確定・巻き戻し・打ち切られない札を直接作る"
	checkPool  = "プールへ直接、書きこみの SQL を送る"
	checkCtx   = "呼び出しの札が打ち切られたかを直接見る"
	checkSlogE = "slog の Error・Warn を直接書く"
	checkStop  = "やめてよい確定・1 文（db.CommitOrStop・db.ExecOrStop）を使う"
)

// hit は、当たった所 1 つ。
type hit struct {
	check string
	fn    string
	line  int
}

// UPDATE は、表に別名を付けた形（UPDATE file_deletions f SET・UPDATE ONLY t AS x SET）も見つける。
var reWriteSQL = regexp.MustCompile(`(?is)\b(insert\s+into|update\s+(only\s+)?[\w."]+(\s+(as\s+)?\w+)?\s+set|delete\s+from|merge\s+into|truncate)\b`)

// importNames は、ファイルの import を「ファイルの中の名前 → 道」にする（別名つきも。ドット・空白の import は入れない）。
func importNames(f *ast.File) map[string]string {
	m := map[string]string{}
	for _, imp := range f.Imports {
		p, err := strconv.Unquote(imp.Path.Value)
		if err != nil {
			continue
		}
		name := ""
		if imp.Name != nil {
			name = imp.Name.Name
		} else {
			parts := strings.Split(p, "/")
			name = parts[len(parts)-1]
			// github.com/jackc/pgx/v5 のように、末尾が版の番号なら、その前の名前を使う。
			if regexp.MustCompile(`^v\d+$`).MatchString(name) && len(parts) >= 2 {
				name = parts[len(parts)-2]
			}
		}
		if name == "." || name == "_" {
			continue
		}
		m[name] = p
	}
	return m
}

// pkgCall は、n が「パッケージ.関数」の呼び出し（または参照）なら、パッケージの道と関数名を返す（別名は import を見て直す）。
func pkgSel(n ast.Node, imports map[string]string) (path, name string, ok bool) {
	sel, isSel := n.(*ast.SelectorExpr)
	if !isSel {
		return "", "", false
	}
	id, isID := sel.X.(*ast.Ident)
	if !isID {
		return "", "", false
	}
	p, found := imports[id.Name]
	if !found {
		return "", "", false
	}
	return p, sel.Sel.Name, true
}

// lastName は、式の「いちばん後ろの名前」を小文字で返す（s.pool → pool、r.Context() → context()、ctx → ctx）。
func lastName(e ast.Expr) string {
	switch x := e.(type) {
	case *ast.Ident:
		return strings.ToLower(x.Name)
	case *ast.SelectorExpr:
		return strings.ToLower(x.Sel.Name)
	case *ast.CallExpr:
		if s := lastName(x.Fun); s != "" {
			return s + "()"
		}
	case *ast.ParenExpr:
		return lastName(x.X)
	case *ast.StarExpr:
		return lastName(x.X)
	}
	return ""
}

// stringsOf は、式の中の文字列（つなぎ・定数の名前も）を集める。SQL を見るため。
// consts の名前は、同じパッケージの定数が「名前」、ほかのパッケージの定数が「パッケージの名前.名前」。
func stringsOf(e ast.Expr, consts map[string]string) string {
	switch x := e.(type) {
	case *ast.BasicLit:
		if x.Kind == token.STRING {
			if s, err := strconv.Unquote(x.Value); err == nil {
				return s
			}
			return x.Value
		}
	case *ast.BinaryExpr:
		return stringsOf(x.X, consts) + stringsOf(x.Y, consts)
	case *ast.ParenExpr:
		return stringsOf(x.X, consts)
	case *ast.Ident:
		return consts[x.Name]
	case *ast.SelectorExpr:
		if p, ok := x.X.(*ast.Ident); ok {
			return consts[p.Name+"."+x.Sel.Name]
		}
	}
	return ""
}

// dirConsts は、フォルダーごとの、文字列の定数・変数（つないだ中身まで開いたもの）。
// 定数が、あとのファイルや別のパッケージの定数を使っていても開けるよう、変わらなくなるまでくり返す。
type dirConsts map[string]map[string]string

// lookup は、dir のファイルから見える名前（同じパッケージの「名前」と、ほかのパッケージの「パッケージの名前.名前」）を返す。
func (dc dirConsts) lookup(dir string) map[string]string {
	out := map[string]string{}
	for d, m := range dc {
		for name, s := range m {
			if d == dir {
				out[name] = s
			} else {
				// 同じ名前のパッケージが 2 つあれば（cmd/bench と internal/bench）、両方をつなぐ。どちらかの書きこみを見落とさない。
				out[filepath.Base(d)+"."+name] += " " + s
			}
		}
	}
	return out
}

// newDirConsts は、フォルダー → 読んだファイル から、全部の定数を集める。
func newDirConsts(files map[string][]*ast.File) dirConsts {
	dc := dirConsts{}
	for range 20 { // 定数が定数を使う深さの上限（いまは 2 段。同じ名前どうしで、いつまでも変わりつづけるのを止める）
		next := dirConsts{}
		for dir, list := range files {
			known := dc.lookup(dir)
			next[dir] = map[string]string{}
			for _, f := range list {
				for name, s := range fileConsts(f, known) {
					next[dir][name] = s
				}
			}
		}
		same := maps.EqualFunc(dc, next, func(a, b map[string]string) bool { return maps.Equal(a, b) })
		dc = next
		if same {
			break
		}
	}
	return dc
}

// fileConsts は、ファイルの、文字列の定数・変数（const x = "…"）を集める。known は、ほかのファイルの分かっている定数。
func fileConsts(f *ast.File, known map[string]string) map[string]string {
	m := map[string]string{}
	all := maps.Clone(known)
	if all == nil {
		all = map[string]string{}
	}
	for _, d := range f.Decls {
		gd, ok := d.(*ast.GenDecl)
		if !ok {
			continue
		}
		for _, sp := range gd.Specs {
			vs, ok := sp.(*ast.ValueSpec)
			if !ok {
				continue
			}
			for i, n := range vs.Names {
				if i < len(vs.Values) {
					m[n.Name] = stringsOf(vs.Values[i], all)
					all[n.Name] = m[n.Name]
				}
			}
		}
	}
	return m
}

// declName は、トップレベルの宣言の名前（メソッドは「型.名前」。定数・変数はまとめて「名前,名前」）。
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

// isLevelErrOrWarn は、式が slog.LevelError・slog.LevelWarn（import の別名も）かを返す。
func isLevelErrOrWarn(e ast.Expr, imports map[string]string) bool {
	p, name, ok := pkgSel(e, imports)
	return ok && p == "log/slog" && (name == "LevelError" || name == "LevelWarn")
}

// scanSource は、1 つの .go ファイルの中身を読み、4 つの検査に当たる所を返す。known は、ほかのファイルの定数（なければ nil）。
func scanSource(filename string, src []byte, known map[string]string) ([]hit, error) {
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, filename, src, 0)
	if err != nil {
		return nil, err
	}
	imports := importNames(f)
	consts := maps.Clone(known)
	if consts == nil {
		consts = map[string]string{}
	}
	// 別名をつけて import したパッケージの定数も、別名で見つける。
	for name, p := range imports {
		if base := p[strings.LastIndex(p, "/")+1:]; base != name {
			for key, s := range known {
				if rest, ok := strings.CutPrefix(key, base+"."); ok {
					consts[name+"."+rest] = s
				}
			}
		}
	}
	maps.Copy(consts, fileConsts(f, consts))
	var hits []hit
	for _, decl := range f.Decls {
		fn := declName(decl)
		add := func(check string, pos token.Pos) {
			hits = append(hits, hit{check, fn, fset.Position(pos).Line})
		}
		ast.Inspect(decl, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			// --- 「パッケージ.関数」の形 ---
			if p, name, ok := pkgSel(call.Fun, imports); ok {
				switch {
				case p == "github.com/jackc/pgx/v5" && (name == "BeginFunc" || name == "BeginTxFunc"):
					add(checkTx, call.Pos())
				case p == "github.com/pirishiki/raisechat/server/internal/db" && (name == "CommitOrStop" || name == "ExecOrStop"):
					// やめてよいは、使う所ごとに理由を書く決まり（DB 設計書 5.1）。書く操作に使っていないかを一覧で見る。
					add(checkStop, call.Pos())
				case p == "context" && name == "WithoutCancel":
					add(checkTx, call.Pos())
				case p == "context" && name == "Cause":
					add(checkCtx, call.Pos())
				case p == "errors" && name == "Is" && len(call.Args) == 2:
					if q, nm, ok2 := pkgSel(call.Args[1], imports); ok2 && q == "context" && (nm == "Canceled" || nm == "DeadlineExceeded") {
						add(checkCtx, call.Pos())
					}
				case p == "log/slog":
					switch name {
					case "Error", "Warn", "ErrorContext", "WarnContext":
						add(checkSlogE, call.Pos())
					case "Log", "LogAttrs":
						// slog.Log(ctx, level, …)・slog.LogAttrs(ctx, level, …)：水準が Error・Warn のものだけ。
						if len(call.Args) >= 2 && isLevelErrOrWarn(call.Args[1], imports) {
							add(checkSlogE, call.Pos())
						}
					}
				}
				return true
			}
			// --- 「値.メソッド」の形 ---
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			recv := lastName(sel.X)
			switch sel.Sel.Name {
			case "Commit", "Rollback":
				if strings.HasSuffix(recv, "tx") || recv == "transaction" {
					add(checkTx, call.Pos())
				}
			case "Exec", "QueryRow", "Query":
				if strings.Contains(recv, "pool") || recv == "db" {
					var all strings.Builder
					for _, a := range call.Args {
						all.WriteString(stringsOf(a, consts))
						all.WriteString(" ")
					}
					if reWriteSQL.MatchString(all.String()) {
						add(checkPool, call.Pos())
					}
				}
			case "Err", "Done":
				if len(call.Args) == 0 && (strings.HasSuffix(recv, "ctx") || recv == "context" || recv == "context()") {
					add(checkCtx, call.Pos())
				}
			case "Error", "Warn", "ErrorContext", "WarnContext":
				if strings.Contains(recv, "log") {
					add(checkSlogE, call.Pos())
				}
			case "Log", "LogAttrs":
				if strings.Contains(recv, "log") && len(call.Args) >= 2 && isLevelErrOrWarn(call.Args[1], imports) {
					add(checkSlogE, call.Pos())
				}
			}
			return true
		})
	}
	return hits, nil
}

// checkList は、歩いて見つけた当たり（"ファイル:関数" → 数）と一覧を突き合わせ、落とす理由を全部返す。
//   - 一覧にない当たり
//   - 一覧の数と実際の数がちがう
//   - 理由が空
//   - 一覧にあるのに、もう当たらない
func checkList(label string, list []exempt, seen map[string]int) []string {
	var out []string
	allowed := map[string]exempt{}
	for _, e := range list {
		key := e.File + ":" + e.Func
		if _, dup := allowed[key]; dup {
			out = append(out, label+": 一覧に同じ行が 2 つあります: "+key)
		}
		allowed[key] = e
	}
	for key, n := range seen {
		e, ok := allowed[key]
		switch {
		case !ok:
			out = append(out, fmt.Sprintf("%s: %s に %d か所当たりました（直すか、理由と数を一覧に足すこと）", label, key, n))
		case e.Count != n:
			out = append(out, fmt.Sprintf("%s: %s は一覧の数 %d なのに、当たりは %d か所です（足した・減らしたなら、理由を見直して数を直すこと）", label, key, e.Count, n))
		}
	}
	for key, e := range allowed {
		if strings.TrimSpace(e.Why) == "" {
			out = append(out, label+": 一覧の "+key+" に理由が書いてありません")
		}
		if _, ok := seen[key]; !ok {
			out = append(out, label+": 一覧の "+key+" は、もう当たりません（一覧から消すこと）")
		}
	}
	sort.Strings(out)
	return out
}

// readDirConsts は、root の下の、テストでない .go を全部読んで、フォルダーごとの定数を集める。
func readDirConsts(root string) (dirConsts, error) {
	files := map[string][]*ast.File{}
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		f, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return err
		}
		files[filepath.Dir(path)] = append(files[filepath.Dir(path)], f)
		return nil
	})
	return newDirConsts(files), err
}

// プールへ直接送る書きこみは、文が、同じパッケージのほかのファイル・ほかのパッケージの定数にあっても見つける
// （前は同じファイルの定数しか追わず、ほかのファイルへ移すと見つからなかった）。
func TestPoolWriteThroughConstsElsewhere(t *testing.T) {
	parse := func(src string) *ast.File {
		f, err := parser.ParseFile(token.NewFileSet(), "x.go", src, 0)
		if err != nil {
			t.Fatal(err)
		}
		return f
	}
	consts := newDirConsts(map[string][]*ast.File{
		"internal/x": {parse("package x\nconst whole = head + ` WHERE id = $1`"), parse("package x\nconst head = `DELETE FROM a`\nconst read = `SELECT 1`")},
		"internal/y": {parse("package y\nimport \"m/x\"\nconst Far = `WITH d AS (` + x.Gone + `) SELECT 1`\nconst Read = `SELECT 2`\nconst Del = `DELETE FROM b`")},
		"internal/z": {parse("package z\nconst Other = 1"), parse("package z\nconst whole = `SELECT 3`")},
	}).lookup("internal/x")
	for arg, want := range map[string]int{"whole": 1, "`WITH a AS (` + whole + `) SELECT 1`": 1, "read": 0, "y.Read": 0, "z.whole": 0, "y.Del": 1} {
		hits, err := scanSource("x.go", []byte("package x\n"+catchHeader+"func f() { _, _ = s.pool.Query(ctx, "+arg+") }\n"), consts)
		if err != nil {
			t.Fatal(err)
		}
		if len(hits) != want {
			t.Errorf("%s: 当たり %v、ほしいのは %d 件", arg, hits, want)
		}
	}
	aliased, err := scanSource("x.go", []byte("package x\nimport why \"m/y\"\nfunc f() { _, _ = s.pool.Exec(ctx, why.Del) }\n"), consts)
	if err != nil || len(aliased) != 1 {
		t.Errorf("別名で import した定数: 当たり %v・%v、ほしいのは 1 件", aliased, err)
	}
	far := newDirConsts(map[string][]*ast.File{
		"internal/x": {parse("package x\nconst Gone = `DELETE FROM a RETURNING id`")},
		"internal/y": {parse("package y\nconst Far = `WITH d AS (` + x.Gone + `) SELECT 1`")},
	}).lookup("internal/w")
	if got := far["y.Far"]; !reWriteSQL.MatchString(got) {
		t.Errorf("別のパッケージの定数を使う定数を開けない: %q", got)
	}
}

// TestNoDirectCommitOrCancelChecks は、server/ の下の、テストでない .go を全部読んで、3 つの検査をかける。
func TestNoDirectCommitOrCancelChecks(t *testing.T) {
	root := filepath.Join("..", "..") // テストは internal/db で動くので、../.. が server/
	seenTx := map[string]int{}
	seenCtx := map[string]int{}
	seenSlog := map[string]int{}
	seenStop := map[string]int{}
	consts, err := readDirConsts(root)
	if err != nil {
		t.Fatal(err)
	}

	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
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
		// 製品のコードだけを見る（テストのファイルは対象外）。
		if !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		src, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		hits, err := scanSource(path, src, consts.lookup(filepath.Dir(path)))
		if err != nil {
			return err
		}
		inDB := strings.HasPrefix(rel, "internal/db/")
		inReqctx := strings.HasPrefix(rel, "internal/reqctx/")
		// 測る道具（cmd/bench・internal/bench）は本番に入らないので、①②だけ外す（③④は道具にもかける）。
		// 外す範囲が本番に漏れないことは、testwait の TestProductDoesNotImportBench で見る（Q-381）。
		inBench := isBenchToolPath(rel)
		for _, h := range hits {
			key := rel + ":" + h.fn
			switch h.check {
			case checkTx, checkPool:
				if !inDB && !inBench {
					seenTx[key]++
				}
			case checkCtx:
				if !inReqctx && !inBench {
					seenCtx[key]++
				}
			case checkStop:
				if !inDB {
					seenStop[key]++
				}
			case checkSlogE:
				if !inReqctx {
					seenSlog[key]++
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	found = append(found, checkList("① 確定の入り口（server/internal/db）の外", directTxAllowed, seenTx)...)
	found = append(found, checkList("② 打ち切りの判定の入り口（server/internal/reqctx）の外", ctxErrAllowed, seenCtx)...)
	found = append(found, checkList("③ 記録の入り口（server/internal/reqctx の LogFailure）の外", slogAllowed, seenSlog)...)
	found = append(found, checkList("④ やめてよい確定・1 文を使う所", stopAllowed, seenStop)...)
	for _, s := range found {
		t.Error(s)
	}
}

// catchHeader は、見本のソースの頭に付ける import（実物のファイルと同じ名前で読んでいる形）。
const catchHeader = "import (\n\t\"context\"\n\t\"errors\"\n\t\"log/slog\"\n\t\"github.com/jackc/pgx/v5\"\n)\n"

// TestNoDirectCommitChecksCatches は、検査そのものが、すり抜けやすい書き方も見つけ、関係のないものを落とさないことを確かめる
// （小さな文字列のソースを読ませる）。
func TestNoDirectCommitChecksCatches(t *testing.T) {
	bad := []struct {
		name, body, check string
	}{
		// ① 確定・巻き戻し・打ち切られない札
		{"tx.Commit", `func f(tx pgx.Tx) { _ = tx.Commit(ctx) }`, checkTx},
		{"tx.Rollback", `func f(tx pgx.Tx) { _ = tx.Rollback(ctx) }`, checkTx},
		{"defer tx.Rollback", `func f(tx pgx.Tx) { defer tx.Rollback(ctx) }`, checkTx},
		{"構造体の中の tx", `func (s *S) f() { _ = s.tx.Commit(ctx) }`, checkTx},
		{"名前が tx で終わる値", `func f(myTx pgx.Tx) { _ = myTx.Commit(ctx) }`, checkTx},
		{"pgx.BeginFunc", `func f() { _ = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error { return nil }) }`, checkTx},
		{"pgx.BeginTxFunc", `func f() { _ = pgx.BeginTxFunc(ctx, pool, pgx.TxOptions{}, func(tx pgx.Tx) error { return nil }) }`, checkTx},
		{"context.WithoutCancel", `func f() { c := context.WithoutCancel(ctx); _ = c }`, checkTx},
		{"context を別名で読む", "import c \"context\"\nfunc f() { x := c.WithoutCancel(ctx); _ = x }", checkTx},
		{"pgx を別名で読む", "import p \"github.com/jackc/pgx/v5\"\nfunc f() { _ = p.BeginFunc(ctx, pool, nil) }", checkTx},
		// ① プールへの直接の書きこみ
		{"pool.Exec の INSERT", "func f() { _, _ = pool.Exec(ctx, `INSERT INTO a (x) VALUES ($1)`, 1) }", checkPool},
		{"s.pool.Exec の UPDATE", "func (s *S) f() { _, _ = s.pool.Exec(ctx, `UPDATE a SET x = 1`) }", checkPool},
		{"pool.QueryRow の DELETE … RETURNING", "func f() { _ = pool.QueryRow(ctx, `DELETE FROM a WHERE id = $1 RETURNING id`, 1) }", checkPool},
		{"pool.Query の INSERT … RETURNING", "func f() { _, _ = pool.Query(ctx, `INSERT INTO a DEFAULT VALUES RETURNING id`) }", checkPool},
		// ④ やめてよい（一覧で数える）
		{"db.CommitOrStop", "import d \"github.com/pirishiki/raisechat/server/internal/db\"\nfunc f() { _ = d.CommitOrStop(ctx, tx) }", checkStop},
		{"db.ExecOrStop", "import \"github.com/pirishiki/raisechat/server/internal/db\"\nfunc f() { _, _ = db.ExecOrStop(ctx, pool, `SELECT 1`) }", checkStop},
		{"WITH で書く", "func f() { _, _ = pool.Exec(ctx, `WITH x AS (SELECT 1) INSERT INTO a SELECT * FROM x`) }", checkPool},
		// 表に別名を付けた UPDATE（PR 前の確かめで、片づけの 2 文がすり抜けていたのを見つけた）
		{"別名つきの UPDATE", "func (s *S) f() { _, _ = s.pool.Exec(ctx, `UPDATE file_deletions f SET locked_until = NULL`) }", checkPool},
		{"AS つきの UPDATE", "func f() { _, _ = pool.Exec(ctx, `UPDATE ONLY a AS x SET y = 1`) }", checkPool},
		{"MERGE", "func f() { _, _ = pool.Exec(ctx, `MERGE INTO a USING b ON a.id = b.id WHEN MATCHED THEN DELETE`) }", checkPool},
		{"TRUNCATE", "func f() { _, _ = pool.Exec(ctx, `TRUNCATE a`) }", checkPool},
		{"定数に入れた SQL", "const q = `DELETE FROM a`\nfunc f() { _, _ = pool.Exec(ctx, q) }", checkPool},
		{"文字列をつないだ SQL", "func f() { _, _ = pool.Exec(ctx, \"UPDATE a \"+\"SET x = 1\") }", checkPool},
		{"db という名前のプール", "func f() { _, _ = db.Exec(ctx, `delete from a`) }", checkPool},
		// ② 札が打ち切られたかを直接見る
		{"ctx.Err", `func f() { if ctx.Err() != nil { return } }`, checkCtx},
		{"r.Context().Err", `func f(r *http.Request) { _ = r.Context().Err() }`, checkCtx},
		{"名前が ctx で終わる札", `func f(reqCtx context.Context) { _ = reqCtx.Err() }`, checkCtx},
		{"構造体の中の ctx", `func (s *S) f() { _ = s.ctx.Err() }`, checkCtx},
		{"ctx.Done", `func f() { select { case <-ctx.Done(): } }`, checkCtx},
		{"r.Context().Done", `func f(r *http.Request) { <-r.Context().Done() }`, checkCtx},
		{"context.Cause", `func f() { _ = context.Cause(ctx) }`, checkCtx},
		{"errors.Is Canceled", `func f(err error) bool { return errors.Is(err, context.Canceled) }`, checkCtx},
		{"errors.Is DeadlineExceeded", `func f(err error) bool { return errors.Is(err, context.DeadlineExceeded) }`, checkCtx},
		{"errors.Is（context を別名で）", "import c \"context\"\nfunc f(err error) bool { return errors.Is(err, c.Canceled) }", checkCtx},
		// ③ slog の Error・Warn
		{"slog.Error", `func f() { slog.Error("x") }`, checkSlogE},
		{"slog.Warn", `func f() { slog.Warn("x") }`, checkSlogE},
		{"slog.ErrorContext", `func f() { slog.ErrorContext(ctx, "x") }`, checkSlogE},
		{"slog.WarnContext", `func f() { slog.WarnContext(ctx, "x") }`, checkSlogE},
		{"slog を別名で", "import l \"log/slog\"\nfunc f() { l.Error(\"x\") }", checkSlogE},
		{"logger.Error", `func f() { logger.Error("x") }`, checkSlogE},
		{"s.logger.Warn", `func (s *S) f() { s.logger.Warn("x") }`, checkSlogE},
		{"slog.Log で Error", `func f() { slog.Log(ctx, slog.LevelError, "x") }`, checkSlogE},
		{"slog.Log で Warn", `func f() { slog.Log(ctx, slog.LevelWarn, "x") }`, checkSlogE},
		{"slog.LogAttrs で Error", `func f() { slog.LogAttrs(ctx, slog.LevelError, "x") }`, checkSlogE},
		{"logger.Log で Error", `func f() { logger.Log(ctx, slog.LevelError, "x") }`, checkSlogE},
		{"slog.Log を別名の水準で", "import l \"log/slog\"\nfunc f() { l.Log(ctx, l.LevelError, \"x\") }", checkSlogE},
	}
	for _, c := range bad {
		hits, err := scanSource("x.go", []byte("package x\n"+catchHeader+c.body+"\n"), nil)
		if err != nil {
			t.Fatalf("%s: 読めない: %v", c.name, err)
		}
		found := false
		for _, h := range hits {
			if h.check == c.check {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: 見つけられない（%s）: %s", c.name, c.check, c.body)
		}
	}

	good := []struct{ name, body string }{
		{"db の入り口を使う", `func f(tx pgx.Tx) { _ = db.CommitToEnd(ctx, tx); defer db.Rollback(ctx, tx) }`},
		{"1 文の入り口", "func f() { _, _ = db.ExecToEnd(ctx, pool, `INSERT INTO a DEFAULT VALUES`) }"},
		{"プールで読むだけ", "func f() { _ = pool.QueryRow(ctx, `SELECT 1`) }"},
		{"プールで FOR UPDATE の SELECT", "func f() { _ = pool.QueryRow(ctx, `SELECT id FROM a FOR UPDATE`) }"},
		{"tx の中の書きこみ（Exec）", "func f(tx pgx.Tx) { _, _ = tx.Exec(ctx, `INSERT INTO a DEFAULT VALUES`) }"},
		{"tx の中の ON CONFLICT DO UPDATE", "func f(tx pgx.Tx) { _, _ = tx.Exec(ctx, `INSERT INTO a (x) VALUES (1) ON CONFLICT (x) DO UPDATE SET y = 1`) }"},
		{"tx でない値の Commit", `func f(b *Batch) { _ = b.Commit() }`},
		{"reqctx.ClientGone", `func f() { if reqctx.ClientGone(ctx) { return } }`},
		{"札を渡すだけ", `func f() { g(ctx) }`},
		{"札以外の Err", `func f(rows pgx.Rows) { _ = rows.Err() }`},
		{"札以外の Done", `func f(wg *sync.WaitGroup) { wg.Wait() }`},
		{"errors.Is の別のエラー", `func f(err error) bool { return errors.Is(err, io.EOF) }`},
		{"slog.Info", `func f() { slog.Info("x") }`},
		{"slog.Debug", `func f() { slog.Debug("x") }`},
		{"slog.Log で Info", `func f() { slog.Log(ctx, slog.LevelInfo, "x") }`},
		{"reqctx.LogFailure", `func f() { reqctx.LogFailure(ctx, slog.LevelError, "x", err) }`},
		{"testing の t.Error", `func f(t *testing.T) { t.Error("x"); t.Fatal("y") }`},
		{"文字列の中の語", "func f() { _ = \"tx.Commit( slog.Error( ctx.Err() INSERT INTO\" }"},
		{"コメントの中の語", "// tx.Commit(ctx) slog.Error(\"x\") ctx.Err()\nfunc f() {}"},
	}
	for _, c := range good {
		hits, err := scanSource("x.go", []byte("package x\n"+catchHeader+c.body+"\n"), nil)
		if err != nil {
			t.Fatalf("%s: 読めない: %v", c.name, err)
		}
		if len(hits) != 0 {
			t.Errorf("%s: 関係のないものを落としている（%v）: %s", c.name, hits, c.body)
		}
	}
}

// TestNoDirectCommitChecksNameAndCount は、宣言の名前（メソッドは「型.名前」）と、数え方を確かめる。
func TestNoDirectCommitChecksNameAndCount(t *testing.T) {
	src := "package x\n" + catchHeader +
		"func (s *Svc) Get() { _ = s.tx.Commit(ctx); _ = s.tx.Rollback(ctx) }\n" +
		"func f() { slog.Error(\"a\"); slog.Warn(\"b\") }\n"
	hits, err := scanSource("x.go", []byte(src), nil)
	if err != nil {
		t.Fatal(err)
	}
	count := map[string]int{}
	for _, h := range hits {
		count[h.check+"/"+h.fn]++
	}
	want := map[string]int{checkTx + "/Svc.Get": 2, checkSlogE + "/f": 2}
	if fmt.Sprint(count) != fmt.Sprint(want) {
		t.Errorf("数 = %v、ほしいのは %v", count, want)
	}
}

// TestCheckListCatches は、一覧との突き合わせ（checkList）そのものを確かめる。
func TestCheckListCatches(t *testing.T) {
	list := []exempt{
		{"internal/a/a.go", "Ok", 1, "理由"},
		{"internal/a/a.go", "Count", 1, "理由"},
		{"internal/a/a.go", "NoWhy", 1, "  "},
		{"internal/a/a.go", "Unused", 1, "理由"},
		{"internal/a/a.go", "Dup", 1, "理由"},
		{"internal/a/a.go", "Dup", 1, "理由"},
	}
	seen := map[string]int{
		"internal/a/a.go:Ok": 1, "internal/a/a.go:Count": 2, "internal/a/a.go:NoWhy": 1,
		"internal/a/a.go:New": 1, "internal/a/a.go:Dup": 1,
	}
	got := strings.Join(checkList("検査", list, seen), "\n")
	for _, want := range []string{
		"internal/a/a.go:Count は一覧の数 1 なのに、当たりは 2 か所",
		"internal/a/a.go:NoWhy に理由が書いてありません",
		"internal/a/a.go:Unused は、もう当たりません",
		"internal/a/a.go:New に 1 か所当たりました",
		"同じ行が 2 つあります: internal/a/a.go:Dup",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("「%s」で落とさない。出たもの:\n%s", want, got)
		}
	}
	if strings.Contains(got, "a.go:Ok") {
		t.Errorf("正しい行を落としている:\n%s", got)
	}
	// 一覧が空で、当たりもなければ、何も落とさない。
	if out := checkList("検査", nil, map[string]int{}); len(out) != 0 {
		t.Errorf("空の一覧と当たりなしで落ちた: %v", out)
	}
}

// isBenchToolPath は、server/ からの道 rel が、測る道具のフォルダー（cmd/bench・internal/bench）の中か。
// testwait の benchToolDirs と同じ 2 つ（パッケージが別なので、ここにも書く。似た名前のフォルダーは外さない）。
func isBenchToolPath(rel string) bool {
	return strings.HasPrefix(rel, "cmd/bench/") || strings.HasPrefix(rel, "internal/bench/")
}

// TestIsBenchToolPath は、外すのが道具のフォルダーちょうどだけかを確かめる。
func TestIsBenchToolPath(t *testing.T) {
	for rel, want := range map[string]bool{
		"cmd/bench/main.go": true, "internal/bench/seed.go": true,
		"cmd/benchx/main.go": false, "internal/benchmark/a.go": false, "internal/db/tx.go": false,
	} {
		if got := isBenchToolPath(rel); got != want {
			t.Errorf("isBenchToolPath(%q) = %v、ほしいのは %v", rel, got, want)
		}
	}
}
