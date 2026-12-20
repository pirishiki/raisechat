package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/realtime"
)

// 機能定義書の C-12：ログインが要らない呼び出しのほかは、何よりも先にログインを確かめる。
// このファイルは、server.go に登録した全部の行き先を、ログインなしで呼んで確かめる（Q-261〜Q-267）。
//
// ログインが要らない行き先の一覧の本体は、機能定義書の「2.3 ログインが要らない呼び出し」の表（Q-267）。
// テストはその表を読む。表にない行き先は、足したときに自動で「ログインが要る」として試される。

// publicRoutesSection は、一覧の表がある節の見出し。
const publicRoutesSection = "### 2.3 ログインが要らない呼び出し"

// 表の 1 行：| `GET /api/health` | 理由 |
var publicRouteRowRE = regexp.MustCompile("^\\| `([^`]+)` \\| (.*) \\|$")

// loadPublicRoutes は、機能定義書の表から、ログインが要らない行き先と理由を読む。
// 節がない・行がない・形の崩れた行・同じ行き先の 2 回目があれば落とす（読めないまま「ログインが要る」扱いにしない）。
func loadPublicRoutes(t *testing.T) map[string]string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "docs", "features.md")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("機能定義書を読めません: %v", err)
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	start := -1
	for i, l := range lines {
		if strings.HasPrefix(l, publicRoutesSection) {
			start = i
			break
		}
	}
	if start < 0 {
		t.Fatalf("機能定義書に %q の節がありません", publicRoutesSection)
	}
	routes := map[string]string{}
	for _, l := range lines[start+1:] {
		if strings.HasPrefix(l, "#") {
			break // 次の節
		}
		if !strings.HasPrefix(l, "|") {
			continue
		}
		// 見出しの行と区切りの行は飛ばす。
		if strings.HasPrefix(l, "| 呼び出し |") || strings.HasPrefix(l, "| ---") {
			continue
		}
		m := publicRouteRowRE.FindStringSubmatch(l)
		if m == nil {
			t.Errorf("機能定義書 2.3 の行の形が違います（| `GET /...` | 理由 | の形にする）：%s", l)
			continue
		}
		if _, dup := routes[m[1]]; dup {
			t.Errorf("機能定義書 2.3 に %q が 2 回あります", m[1])
		}
		routes[m[1]] = m[2]
	}
	if len(routes) == 0 {
		t.Fatal("機能定義書 2.3 の表から、行き先を 1 つも読めませんでした")
	}
	return routes
}

// route は、server.go から読んだ行き先 1 つ。
type route struct {
	method  string
	pattern string // "GET /api/..." の形のまま
	path    string // 方法を除いた "/api/..."
}

// 行き先の形。方法（GET・POST など）の付いていない登録は、どの方法でも呼べてしまうので許さない。
var routePatternRE = regexp.MustCompile(`^(GET|POST|PUT|PATCH|DELETE) (/\S*)$`)

// 番号の場所（{id} など）。{name...} のような残り全部を受ける形は、下の値の表で扱えないので知らない名前として落とす。
var placeholderRE = regexp.MustCompile(`\{([^}]*)\}`)

// loadRoutes は、server.go を Go の文法として読み（go/parser＝ゴー・パーサー）、mux.HandleFunc の登録を全部取り出す。
// 文字の検索にしないのは、コメントにした行（// mux.HandleFunc(...)）を一覧に入れないため。
// あわせて、読み落としが起きる書き方があれば、黙って通さずに落とす（Q-264）：
//   - HandleFunc・Handle・NewServeMux を「その場で呼ぶ」以外の形で使う（reg := mux.HandleFunc など）
//   - 受け手が mux でない登録（http.HandleFunc など。別の受け口に入り、このテストの一覧と食いちがう）
//   - Handle での登録・server.go のほかのファイルでの登録・行き先が "..." のじかの書き方でない・方法がない
func loadRoutes(t *testing.T) []route {
	t.Helper()

	// server/ の下の、テストでない Go のファイルを全部読む（cmd/ などで別に登録していないかも見るため）。
	root := filepath.Join("..", "..")
	serverFile, err := filepath.Abs("server.go")
	if err != nil {
		t.Fatal(err)
	}
	var routes []route
	seen := map[string]bool{}
	muxCount := 0
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == "node_modules" || strings.HasPrefix(d.Name(), ".") && path != root {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		abs, err := filepath.Abs(path)
		if err != nil {
			return err
		}
		isServer := abs == serverFile
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}

		// 1 回目：「その場で呼んでいる」名前（呼び出しの関数の部分の X.Name）を集める。
		calls := map[*ast.SelectorExpr]*ast.CallExpr{}
		ast.Inspect(file, func(n ast.Node) bool {
			if call, ok := n.(*ast.CallExpr); ok {
				if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
					calls[sel] = call
				}
			}
			return true
		})

		// 2 回目：HandleFunc・Handle・NewServeMux という名前の使われ方を、全部確かめる。
		ast.Inspect(file, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			name := sel.Sel.Name
			if name != "HandleFunc" && name != "Handle" && name != "NewServeMux" {
				return true
			}
			pos := fset.Position(sel.Pos())
			call, called := calls[sel]
			if !called {
				// 変数に入れて、あとで呼ぶ形。何の行き先を登録したか、このテストには読めない。
				t.Errorf("%s：%s を、その場で呼ぶ以外の形で使っています（変数に入れるなど）。mux.%s(\"GET /...\", ...) の形で呼んでください", pos, name, name)
				return true
			}
			recv, _ := sel.X.(*ast.Ident)
			switch name {
			case "NewServeMux":
				// 行き先の集まりは server.go に 1 つだけ。2 つ目を作ると、このテストが見ない行き先ができる。
				if !isServer || recv == nil || recv.Name != "http" {
					t.Errorf("%s：server.go の http.NewServeMux() のほかに、行き先の集まりを作っています", pos)
				}
				muxCount++
			case "Handle":
				// Handle(パターン, http.Handler) は、包んだ係の中身が読めないので許さない（HandleFunc で登録する）。
				t.Errorf("%s：Handle で登録しています。このテストが読めるように mux.HandleFunc で登録してください", pos)
			case "HandleFunc":
				if !isServer {
					t.Errorf("%s：server.go のほかで HandleFunc を呼んでいます。行き先は server.go に登録してください", pos)
					return true
				}
				if recv == nil || recv.Name != "mux" {
					// http.HandleFunc などは、NewHandler が返す受け口とは別の所に入る。
					t.Errorf("%s：mux でないものの HandleFunc を呼んでいます。行き先は mux.HandleFunc で登録してください", pos)
					return true
				}
				if len(call.Args) != 2 {
					t.Errorf("%s：HandleFunc の引数が 2 つではありません", pos)
					return true
				}
				lit, ok := call.Args[0].(*ast.BasicLit)
				if !ok || lit.Kind != token.STRING {
					// 変数や組み立てた文字だと、何の行き先か読めない。
					t.Errorf("%s：行き先が \"...\" のじかの書き方ではありません", pos)
					return true
				}
				pattern, err := strconv.Unquote(lit.Value)
				if err != nil {
					t.Errorf("%s：行き先を読めません: %v", pos, err)
					return true
				}
				m := routePatternRE.FindStringSubmatch(pattern)
				if m == nil {
					t.Errorf("%s：行き先 %q に方法（GET・POST など）が付いていないか、形が違います", pos, pattern)
					return true
				}
				if seen[pattern] {
					t.Errorf("%s：行き先 %q を 2 回登録しています", pos, pattern)
				}
				seen[pattern] = true
				routes = append(routes, route{method: m[1], pattern: pattern, path: m[2]})
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if muxCount != 1 {
		t.Errorf("server.go の NewServeMux が %d 個（1 個のはず）", muxCount)
	}
	if len(routes) == 0 {
		t.Fatal("server.go から行き先を 1 つも読めませんでした（読み方が書き方と合っていません）")
	}
	return routes
}

// splitRoutes は、読んだ行き先を、ログインが要るものと要らないものに分ける。
// 機能定義書 2.3 の表の行が server.go にないとき・理由が空のときは落とす。
func splitRoutes(t *testing.T, routes []route) (login, public []route) {
	t.Helper()
	publicRoutes := loadPublicRoutes(t)
	found := map[string]bool{}
	for _, r := range routes {
		if _, ok := publicRoutes[r.pattern]; ok {
			found[r.pattern] = true
			public = append(public, r)
			continue
		}
		login = append(login, r)
	}
	for p, reason := range publicRoutes {
		if !found[p] {
			t.Errorf("機能定義書 2.3 の %q が server.go にありません（消した・名前を変えたなら表も直す）", p)
		}
		if strings.TrimSpace(reason) == "" {
			t.Errorf("機能定義書 2.3 の %q に理由がありません", p)
		}
	}
	if len(login) == 0 {
		t.Fatal("ログインが要る行き先が 1 つもありません")
	}
	return login, public
}

// fillPath は、番号の場所に値を入れる。知らない名前の場所があれば落とす（黙って試さないことを防ぐ）。
func fillPath(t *testing.T, r route, values map[string]string) string {
	t.Helper()
	return placeholderRE.ReplaceAllStringFunc(r.path, func(m string) string {
		name := placeholderRE.FindStringSubmatch(m)[1]
		v, ok := values[name]
		if !ok {
			t.Fatalf("%s：番号の場所 {%s} に入れる値がありません。route_auth_test.go の placeholderNames と値の表に足してください", r.pattern, name)
		}
		return v
	})
}

// placeholderNames は、番号の場所の名前の一覧。値の表（routeAuthEnv の existing・missingValues・brokenValues）は、
// どれもこの名前を全部持つ（TestRouteAuthPlaceholderTables と newRouteAuthEnv で確かめる）。
var placeholderNames = []string{"id", "conversationID", "messageID", "attachmentID", "uploadKey", "uploadID", "userID", "inviteID", "token"}

// missingValues は、ない番号。形は正しい（番号の形・合言葉の形）。
var missingValues = map[string]string{
	"id": "999999999999", "conversationID": "999999999999", "messageID": "999999999999",
	"attachmentID": "999999999999", "uploadKey": "kmissingmissingmissing00", "uploadID": "999999999999",
	"userID": "999999999999", "inviteID": "999999999999", "token": "missing-token-0000000000000000",
}

// brokenValues は、形の壊れた値（場面 3：入力の確かめより先に 401 か）。
var brokenValues = map[string]string{
	"id": "abc", "conversationID": "abc", "messageID": "abc", "attachmentID": "abc",
	"uploadKey": "x", "uploadID": "abc", "userID": "abc", "inviteID": "abc", "token": "x",
}

// routeAuthEnv は、このテストのための本物のデータと、それぞれの番号。
// 準備は、添付のテストの newAtxEnv（オーナー・ワークスペース・general まで作る）をそのまま使う。
type routeAuthEnv struct {
	atxEnv
	other   *http.Cookie
	otherID int64
	// 番号の場所に入れる値（本物のデータの番号）。
	existing map[string]string
	// 「変わっていないか」を見る SQL。表の名前ごと。
	snapshotSQL map[string]string
}

// slowSubqueryRE は、写しの問い合わせに使わない書き方（L-84・Q-553）。
// 「IN (SELECT」「IN (WITH」と、副問い合わせの形の「= ANY (SELECT」「= SOME (SELECT」（SOME は ANY と同じ意味）を、
// 大文字小文字・空白・改行のちがいも含めて見つける。
// \b で、JOIN (SELECT …) のような語の途中の IN は数えない。= ANY(ARRAY(SELECT …)) は当たらない。
var slowSubqueryRE = regexp.MustCompile(`(?i)\bIN\s*\(\s*(SELECT|WITH)\b|=\s*(ANY|SOME)\s*\(\s*(SELECT|WITH)\b`)

// snapshotEmptyOK は、準備のあとでも行がない（ないのが正しい）表と、その理由。
var snapshotEmptyOK = map[string]string{
	"member_actions": "準備では、キック・やめる・オーナーを譲るをしない",
	"upload_cancels": "準備では、アップロードを取り消さない",
	"file_deletions": "準備では、添付もアバターも消さない（置き場のファイルを消す予定ができない）",
}

// snapshotSkip は、「変わっていないか」を見ない表と、その理由。
var snapshotSkip = map[string]string{
	"goose_db_version": "DB の変更の番号の記録。呼び出しでは変わらない",
}

func newRouteAuthEnv(t *testing.T) routeAuthEnv {
	t.Helper()
	a := newAtxEnv(t)
	base := a.base()
	conv := base + "/conversations/" + itoa(a.cid)

	// もう 1 人を、メンバーにする（キック・オーナーを譲る・DM の相手として、本物の番号で呼ぶため。Q-265）。
	other := a.member(t)
	var otherLogin string
	if err := a.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, other.id).Scan(&otherLogin); err != nil {
		t.Fatal(err)
	}

	// メンションつきのメッセージ（mentions の行ができる）。
	rec := call(t, a.h, http.MethodPost, conv+"/messages", map[string]any{
		"body": "確かめ @" + otherLogin, "client_key": wsKey(t), "mentions": []string{otherLogin},
	}, a.owner, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("送る = %d（%s）", rec.Code, rec.Body.String())
	}
	var sent struct {
		Message struct {
			ID int64 `json:"id"`
		} `json:"message"`
	}
	mustDecode(t, rec, &sent)
	mid := itoa(sent.Message.ID)

	// リアクション（reactions の行）・既読（conversation_members の位置）・DM（会話と会話のメンバーの行）。
	if rec := call(t, a.h, http.MethodPost, conv+"/messages/"+mid+"/reactions/add", map[string]string{"emoji": rxxThumbs}, other.c, nil); rec.Code >= 300 {
		t.Fatalf("リアクション = %d（%s）", rec.Code, rec.Body.String())
	}
	var lastSeq int64
	if err := a.pool.QueryRow(context.Background(), `SELECT last_seq FROM conversations WHERE id = $1`, a.cid).Scan(&lastSeq); err != nil {
		t.Fatal(err)
	}
	if rec := call(t, a.h, http.MethodPost, conv+"/read", map[string]int64{"seq": lastSeq}, other.c, nil); rec.Code >= 300 {
		t.Fatalf("既読 = %d（%s）", rec.Code, rec.Body.String())
	}
	if rec := call(t, a.h, http.MethodPost, base+"/dms", map[string]int64{"user_id": other.id}, a.owner, nil); rec.Code != http.StatusOK {
		t.Fatalf("DM = %d（%s）", rec.Code, rec.Body.String())
	}

	// 添付（合言葉つき）・招待・アバターのアップロード。返事は、今あるテストの読み取りの道具で読む。
	uploadKey := wsKey(t)
	att := atxDecodeAtt(t, a.uploadReq(t, a.owner, a.cid, "a.png", bytes.NewReader(atxPNG(4, 4)), "&key="+uploadKey))

	rec = call(t, a.h, http.MethodPost, base+"/invites", map[string]string{"client_key": wsKey(t)}, a.owner, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("招待を作る = %d（%s）", rec.Code, rec.Body.String())
	}
	var invBody ivCreateBody
	mustDecode(t, rec, &invBody)

	rec = prfEnv{h: a.h}.rawReq(t, http.MethodPost, "/api/me/avatar-uploads", bytes.NewReader(atxPNG(8, 8)), a.owner, nil)
	if rec.Code != http.StatusCreated {
		t.Fatalf("アバターのアップロード = %d（%s）", rec.Code, rec.Body.String())
	}
	var avatar struct {
		ID int64 `json:"id"`
	}
	mustDecode(t, rec, &avatar)

	// 見る範囲：テストの 2 人と、その 2 人に関わるワークスペース・会話の行（Q-265）。
	// 2 人に結びつかない新しい行は、人の番号の列がどれも本物の人を指す決まり（外部キー）なので、
	// ログインなし（人の番号がない）の呼び出しでは作れず失敗する。その失敗は 401 でない答えとして見える。
	//
	// 番号の一覧（wss・convs・msgs）は「IN (SELECT …)」ではなく「= ANY(ARRAY(SELECT …))」で書く（L-84・Q-553）。
	// 「列 IN (SELECT …) OR 列 IN (…)」の形だと、PostgreSQL は、下の SELECT の行の見積もりが大きいとき（テストの DB に
	// 行がたまったとき）に、下の SELECT を一度だけ読んで覚えることをやめ、外の表の 1 行ごとに読み直す。
	// 行の数のかけ算で遅くなり、手元で測ると 1 本 170 秒かかった。
	// ARRAY(SELECT …) は、問い合わせのはじめに一度だけ配列を作り、外の表は索引で引く。
	// 配列は問い合わせのたびに作るので、呼び出しで増えた行も写しに入る。
	// どの場所も肯定の条件（NOT がない）なので、NULL や空の一覧でも、意味は IN と同じ（NOT を付けるなら、NULL で意味が変わるので別に確かめる）。
	users := "(" + itoa(a.ownerID) + "," + itoa(other.id) + ")"
	wss := "ARRAY(SELECT id FROM workspaces WHERE id = " + itoa(a.wid) + " OR owner_id IN " + users + " OR created_by IN " + users + ")"
	convs := "ARRAY(SELECT id FROM conversations WHERE workspace_id = ANY(" + wss + ") OR dm_user_a IN " + users + " OR dm_user_b IN " + users + ")"
	msgs := "ARRAY(SELECT id FROM messages WHERE conversation_id = ANY(" + convs + ") OR user_id IN " + users + ")"
	// anyOf は、「列 = ANY(番号の一覧)」の右側を作る。
	anyOf := func(list string) string { return " = ANY(" + list + ")" }
	e := routeAuthEnv{
		atxEnv: a, other: other.c, otherID: other.id,
		existing: map[string]string{
			"id":             itoa(a.wid),
			"conversationID": itoa(a.cid),
			"messageID":      mid,
			"attachmentID":   itoa(att.ID),
			"uploadKey":      uploadKey,
			"uploadID":       itoa(avatar.ID),
			"userID":         itoa(other.id),
			"inviteID":       itoa(invBody.Invite.ID),
			"token":          invBody.Invite.Token,
		},
		snapshotSQL: map[string]string{
			"users":                "SELECT * FROM users WHERE id IN " + users,
			"sessions":             "SELECT * FROM sessions WHERE user_id IN " + users,
			"workspaces":           "SELECT * FROM workspaces WHERE id" + anyOf(wss),
			"workspace_members":    "SELECT * FROM workspace_members WHERE workspace_id" + anyOf(wss) + " OR user_id IN " + users,
			"conversations":        "SELECT * FROM conversations WHERE id" + anyOf(convs),
			"conversation_members": "SELECT * FROM conversation_members WHERE conversation_id" + anyOf(convs) + " OR user_id IN " + users,
			"messages":             "SELECT * FROM messages WHERE id" + anyOf(msgs),
			"invites":              "SELECT * FROM invites WHERE workspace_id" + anyOf(wss) + " OR created_by IN " + users,
			"member_actions":       "SELECT * FROM member_actions WHERE workspace_id" + anyOf(wss) + " OR user_id IN " + users + " OR target_id IN " + users,
			"reactions":            "SELECT * FROM reactions WHERE message_id" + anyOf(msgs) + " OR user_id IN " + users,
			"attachments":          "SELECT * FROM attachments WHERE conversation_id" + anyOf(convs) + " OR uploader_id IN " + users,
			"upload_cancels":       "SELECT * FROM upload_cancels WHERE uploader_id IN " + users,
			"file_deletions": "SELECT * FROM file_deletions WHERE object_key" + anyOf("ARRAY("+
				"SELECT object_key FROM attachments WHERE conversation_id"+anyOf(convs)+" OR uploader_id IN "+users+
				" UNION SELECT object_key FROM avatar_uploads WHERE user_id IN "+users+")"),
			"mentions":       "SELECT * FROM mentions WHERE conversation_id" + anyOf(convs) + " OR user_id IN " + users,
			"avatar_uploads": "SELECT * FROM avatar_uploads WHERE user_id IN " + users,
		},
	}
	// 写しの問い合わせに「IN (SELECT」を戻さない（上の L-84 の説明のとおり、DB に行がたまるとかけ算で遅くなるため）。
	// CI は空の DB で動くので遅さそのものは見えず、この書き方の確かめが防ぎになる。
	for table, q := range e.snapshotSQL {
		if m := slowSubqueryRE.FindString(q); m != "" {
			t.Errorf("snapshotSQL の %s に %q があります。= ANY(ARRAY(SELECT …)) で書く（L-84・Q-553）", table, m)
		}
	}
	// ある番号の表も、番号の場所の名前を全部持つ。
	if len(e.existing) != len(placeholderNames) {
		t.Fatalf("existing の数 = %d、placeholderNames は %d", len(e.existing), len(placeholderNames))
	}
	for _, p := range placeholderNames {
		v, ok := e.existing[p]
		// 空や 0 は、作った返事を読みちがえたしるし（空のまま試すと、行き先そのものが変わってしまう）。
		if !ok || v == "" || v == "0" {
			t.Fatalf("existing の %s = %q（作った返事を読めていません）", p, v)
		}
	}
	// 作ったはずの行が、本当にある（ない行は、変わりようがないので確かめにならない）。
	// 見る表は全部（snapshotSQL の全部）。行がないはずの表だけを、理由つきで snapshotEmptyOK に載せる。
	// 問い合わせの書きかえで見る範囲が狭まったら（行がもれたら）、ここで落ちる。
	for table := range snapshotEmptyOK {
		if _, ok := e.snapshotSQL[table]; !ok {
			t.Errorf("snapshotEmptyOK の %s が snapshotSQL にありません（名前を変えた・消したなら一覧も直す）", table)
		}
	}
	for table := range e.snapshotSQL {
		if _, empty := snapshotEmptyOK[table]; empty {
			continue
		}
		var n int
		if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM (`+e.snapshotSQL[table]+`) x`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			t.Fatalf("準備のあとで、表 %s にテストの行がありません", table)
		}
	}
	return e
}

// snapshot（スナップショット＝その時の写し）は、見る範囲の行を、表ごとに JSON の文にして返す（並びは中身の文で決める）。
func (e routeAuthEnv) snapshot(t *testing.T) map[string]string {
	t.Helper()
	out := map[string]string{}
	for table, q := range e.snapshotSQL {
		var s string
		err := e.pool.QueryRow(context.Background(),
			`SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text), '[]')::text FROM (`+q+`) x`).Scan(&s)
		if err != nil {
			t.Fatalf("%s を読めません: %v", table, err)
		}
		out[table] = s
	}
	return out
}

func (e routeAuthEnv) wantSameSnapshot(t *testing.T, what string, before map[string]string) {
	t.Helper()
	after := e.snapshot(t)
	for table, b := range before {
		if after[table] != b {
			t.Errorf("%sのあとで、表 %s の中身が変わりました（Q-263）\n前：%s\nあと：%s", what, table, b, after[table])
		}
	}
}

// checkSnapshotCoversAllTables は、DB の全部の表が「見る」か「見ない（理由つき）」のどちらか 1 つに入っているかを確かめる。
// 新しい表を足して、ここに入れ忘れると落ちる（Q-263 の確かめから漏れないように）。
func (e routeAuthEnv) checkSnapshotCoversAllTables(t *testing.T) {
	t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	tables := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		tables[name] = true
		_, watched := e.snapshotSQL[name]
		_, skipped := snapshotSkip[name]
		if !watched && !skipped {
			t.Errorf("表 %s が、変わっていないかの確かめ（snapshotSQL）にも、見ない表（snapshotSkip）にも入っていません", name)
		}
		if watched && skipped {
			t.Errorf("表 %s が、snapshotSQL と snapshotSkip の両方に入っています（どちらか 1 つにする）", name)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	// 逆向き：一覧に、もうない表（打ちまちがい・名前を変えた表）が残っていない。
	for _, list := range []map[string]string{e.snapshotSQL, snapshotSkip} {
		for name := range list {
			if !tables[name] {
				t.Errorf("一覧の表 %s が DB にありません（名前を変えた・消したなら一覧も直す）", name)
			}
		}
	}
}

func mustDecode(t *testing.T, rec *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		t.Fatalf("返事が JSON ではありません: %v（%s）", err, rec.Body.String())
	}
}

// wantUnauthenticated は、返事が C-12 の 401 と同じかを確かめる。
// 正しい返事は、writeUnauthenticated に書かせて作る（文をテストに書き写さない。Q-262）。
func wantUnauthenticated(t *testing.T, what string, rec *httptest.ResponseRecorder, method string) {
	t.Helper()
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("%s = %d（%s）、401 のはず（C-12）", what, rec.Code, strings.TrimSpace(rec.Body.String()))
		return
	}
	// 返事をためさせない見張り（noStore）が、どの行き先にも効いているか（場面 13）。
	// Cache-Control（キャッシュ・コントロール）が no-store（ノー・ストア）なら、ブラウザやあいだの仕組みはためない。
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("%s：Cache-Control = %q、no-store のはず", what, got)
	}
	if method == http.MethodHead {
		return
	}
	want := httptest.NewRecorder()
	writeUnauthenticated(want)
	if rec.Body.String() != want.Body.String() {
		t.Errorf("%s：本文 = %s、%s のはず（ほかのものを返さない）", what, rec.Body.String(), want.Body.String())
	}
	if got, w := rec.Header().Get("Content-Type"), want.Header().Get("Content-Type"); got != w {
		t.Errorf("%s：Content-Type = %q、%q のはず", what, got, w)
	}
}

// testFuncNames は、このパッケージのテストのファイルにある Test で始まる関数の名前を集める。
func testFuncNames(t *testing.T) map[string]bool {
	t.Helper()
	fset := token.NewFileSet()
	files, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, f := range files {
		file, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range file.Decls {
			if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv == nil && strings.HasPrefix(fn.Name.Name, "Test") {
				names[fn.Name.Name] = true
			}
		}
	}
	return names
}

// 場面 5・6・10・12・17・20：行き先の一覧が読めて、表と server.go が合っている。DB は使わない。
func TestRouteAuthTableMatchesServer(t *testing.T) {
	login, public := splitRoutes(t, loadRoutes(t))
	// 番号の場所の名前が、どれも値の表にあるか（実際に入れてみる）。
	values := map[string]string{}
	for _, name := range placeholderNames {
		values[name] = "1"
	}
	for _, r := range append(login, public...) {
		fillPath(t, r, values)
	}
	// 理由の中で名前を挙げたテストが、本当にある（名前を変えたら、理由も直す）。
	names := testFuncNames(t)
	testNameRE := regexp.MustCompile(`Test[A-Za-z0-9_]+`)
	for p, reason := range loadPublicRoutes(t) {
		for _, n := range testNameRE.FindAllString(reason, -1) {
			if !names[n] {
				t.Errorf("機能定義書 2.3 の %q の理由にあるテスト %s がありません", p, n)
			}
		}
	}
}

// L-84・Q-553：写しの問い合わせの書き方の確かめ（slowSubqueryRE）が、遅い形を見つけ、速い形を見のがすか。DB は使わない。
func TestRouteAuthSlowSubqueryRE(t *testing.T) {
	for _, q := range []string{
		"WHERE id IN (SELECT id FROM x)",
		"WHERE id in (select id FROM x)",
		"WHERE id IN  (SELECT id FROM x)",
		"WHERE id IN(SELECT id FROM x)",
		"WHERE id IN ( SELECT id FROM x)",
		"WHERE id IN (\n\tSELECT id FROM x)",
		"WHERE id IN (WITH a AS (SELECT 1) SELECT * FROM a)",
		"WHERE id = ANY (SELECT id FROM x)",
		"WHERE id=ANY(SELECT id FROM x)",
		"WHERE id = SOME (SELECT id FROM x)",
		"WHERE id = some(with a AS (SELECT 1) SELECT * FROM a)",
	} {
		if !slowSubqueryRE.MatchString(q) {
			t.Errorf("遅い形を見のがした：%q", q)
		}
	}
	for _, q := range []string{
		"WHERE id = ANY(ARRAY(SELECT id FROM x))",
		"WHERE id IN (1,2)",
		"FROM a JOIN (SELECT id FROM x) b ON true",
		"WHERE login_id = 'IN (SELECTED)'",
	} {
		if slowSubqueryRE.MatchString(q) {
			t.Errorf("速い形を誤って見つけた：%q", q)
		}
	}
}

func TestRouteAuthPlaceholderTables(t *testing.T) {
	for name, table := range map[string]map[string]string{"missingValues": missingValues, "brokenValues": brokenValues} {
		if len(table) != len(placeholderNames) {
			t.Errorf("%s の数 = %d、placeholderNames は %d", name, len(table), len(placeholderNames))
		}
		for _, p := range placeholderNames {
			if _, ok := table[p]; !ok {
				t.Errorf("%s に %s がありません", name, p)
			}
		}
	}
}

// 場面 1・3・8・11・13・19・Q-263：札なしで、ログインが要る行き先を全部呼ぶ。
func TestRouteAuthWithoutSession(t *testing.T) {
	e := newRouteAuthEnv(t)
	e.checkSnapshotCoversAllTables(t)
	login, _ := splitRoutes(t, loadRoutes(t))
	before := e.snapshot(t)

	valueSets := []struct {
		name   string
		values map[string]string
	}{
		{"ある番号", e.existing},
		{"ない番号", missingValues},
		{"壊れた番号", brokenValues},
	}
	// 「この人のつもり」の印（C-11）。壊れていても、別の人でも、ログインの確かめが先。
	headerSets := []struct {
		name    string
		headers map[string]string
		query   string
	}{
		{"印なし", nil, ""},
		{"壊れた印", map[string]string{expectedUserHeader: "abc"}, "?user=abc"},
		{"別の人の印", map[string]string{expectedUserHeader: itoa(e.otherID)}, "?user=" + itoa(e.otherID)},
	}
	for _, r := range login {
		for _, vs := range valueSets {
			path := fillPath(t, r, vs.values)
			for _, hs := range headerSets {
				// 本文：送らない・壊れた JSON（入力の読み取りより先に 401 か）。
				bodies := []any{nil}
				if r.method != http.MethodGet {
					bodies = append(bodies, "{")
				}
				for _, b := range bodies {
					what := fmt.Sprintf("%s（%s・%s・本文 %v）", r.pattern, vs.name, hs.name, b)
					wantUnauthenticated(t, what, call(t, e.h, r.method, path+hs.query, b, nil, hs.headers), r.method)
				}
				// GET の行き先は HEAD（ヘッド＝返事の頭だけ）でも呼べる（Go の仕組み）。HEAD でも 401 か（場面 11）。
				if r.method == http.MethodGet {
					rec := call(t, e.h, http.MethodHead, path+hs.query, nil, nil, hs.headers)
					wantUnauthenticated(t, "HEAD "+r.path+"（"+vs.name+"・"+hs.name+"）", rec, http.MethodHead)
				}
			}
		}
	}
	e.wantSameSnapshot(t, "ログインなしの呼び出し", before)
}

// 場面 2・14：使えない札（でたらめ・ログアウト済み・期限切れ）でも 401。ブラウザの札を消す指示が付く。
func TestRouteAuthWithUnusableSession(t *testing.T) {
	e := newRouteAuthEnv(t)
	login, _ := splitRoutes(t, loadRoutes(t))

	// ログアウトした人の札。
	out := signup(t, e.h, newID(t))
	if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, out, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("ログアウト = %d", rec.Code)
	}
	// 期限の切れた札（DB の期限を過去にする）。
	expLogin := newID(t)
	exp := signup(t, e.h, expLogin)
	if _, err := e.pool.Exec(context.Background(),
		`UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, wsUserID(t, e.pool, expLogin)); err != nil {
		t.Fatal(err)
	}
	cookies := []struct {
		name string
		c    *http.Cookie
	}{
		{"でたらめの札", &http.Cookie{Name: e.owner.Name, Value: "not-a-real-session-token"}},
		{"ログアウト済みの札", out},
		{"期限切れの札", exp},
	}
	before := e.snapshot(t)
	for _, r := range login {
		path := fillPath(t, r, e.existing)
		for _, ck := range cookies {
			what := r.pattern + "（" + ck.name + "）"
			rec := call(t, e.h, r.method, path, nil, ck.c, nil)
			wantUnauthenticated(t, what, rec, r.method)
			cleared := false
			for _, c := range rec.Result().Cookies() {
				if c.Name == e.owner.Name && c.MaxAge < 0 {
					cleared = true
				}
			}
			if !cleared {
				t.Errorf("%s：ブラウザの札を消す指示がありません", what)
			}
		}
	}
	e.wantSameSnapshot(t, "使えない札の呼び出し", before)
}

// 場面 9：ログインを確かめられない（DB が止まった）ときは 500。401 にも 200 にもしない（C-12）。
// 札なしで呼ぶと 401 になることも確かめる。これで、500 が「札の確かめ」から出たこと
// （札の確かめより前に DB を使う所がないこと）が分かる。
func TestRouteAuthWhenSessionCannotBeChecked(t *testing.T) {
	e := newRouteAuthEnv(t)
	login, _ := splitRoutes(t, loadRoutes(t))

	h, downPool, hub := newHandlerPoolHub(t, Options{}, time.Now)
	t.Cleanup(hub.Shutdown)
	// つなぎ先を閉じて、DB が止まったのと同じにする（札を確かめる問い合わせが失敗する）。
	downPool.Close()

	for _, r := range login {
		path := fillPath(t, r, e.existing)
		wantUnauthenticated(t, r.pattern+"（DB が止まった・札なし）", call(t, h, r.method, path, nil, nil, nil), r.method)
		rec := call(t, h, r.method, path, nil, e.owner, nil)
		if rec.Code != http.StatusInternalServerError {
			t.Errorf("%s（DB が止まった・札あり）= %d（%s）、500 のはず", r.pattern, rec.Code, strings.TrimSpace(rec.Body.String()))
		}
	}
}

// 場面 4・16：ログインが要らない行き先は、札なしでも 401 にならない。中のログインの道も確かめる。
func TestRouteAuthPublicRoutes(t *testing.T) {
	e := newRouteAuthEnv(t)
	_, public := splitRoutes(t, loadRoutes(t))
	for _, r := range public {
		rec := call(t, e.h, r.method, fillPath(t, r, missingValues), "{", nil, nil)
		if rec.Code == http.StatusUnauthorized || rec.Code >= 500 {
			t.Errorf("%s（札なし）= %d（%s）。ログインが要らない行き先なので 401 にも失敗にもならないはず", r.pattern, rec.Code, strings.TrimSpace(rec.Body.String()))
		}
	}

	// 招待のプレビュー：札がないのに「この人のつもり」の印が付いていれば 401（ほかのタブでログアウトした）。
	preview := "/api/invites/" + e.existing["token"]
	wantUnauthenticated(t, "招待のプレビュー（札なし・印あり）", call(t, e.h, http.MethodGet, preview, nil, nil, map[string]string{expectedUserHeader: itoa(e.ownerID)}), http.MethodGet)
	// 印のない札なしのプレビューは、ワークスペースの名前を返す（ログインしていない人にも見せる）。
	if rec := call(t, e.h, http.MethodGet, preview, nil, nil, nil); rec.Code != http.StatusOK {
		t.Errorf("招待のプレビュー（札なし・印なし）= %d（%s）", rec.Code, rec.Body.String())
	}
	// ログアウト：印が付いていても、札がなければ 204（もうログアウトしている）。
	if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, nil, map[string]string{expectedUserHeader: itoa(e.ownerID)}); rec.Code != http.StatusNoContent {
		t.Errorf("ログアウト（札なし・印あり）= %d（%s）、204 のはず", rec.Code, rec.Body.String())
	}
}

// 場面 15：よそのサイトからの、ログインなしの POST は、ログインの確かめより先に 403 で断る。
func TestRouteAuthCrossOriginBeforeLogin(t *testing.T) {
	login, _ := splitRoutes(t, loadRoutes(t))
	// 守りは DB を使わない。札もないので、処理の中身は呼ばれない（中身の部品は空にしておく）。
	h := NewHandler(fakePinger{}, nil, nil, nil, nil, nil, realtime.NewHub(), Options{})
	// Origin（オリジン＝送り元のサイト）と Sec-Fetch-Site で、よそのサイトのページからの呼び出しにする。
	headers := map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}
	n := 0
	for _, r := range login {
		if r.method == http.MethodGet {
			continue
		}
		n++
		rec := callRecovering(t, h, r.method, fillPath(t, r, missingValues), headers)
		if rec == nil {
			continue
		}
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), codeCrossOrigin) {
			t.Errorf("%s（よそのサイトから）= %d（%s）、403 %s のはず", r.pattern, rec.Code, rec.Body.String(), codeCrossOrigin)
		}
	}
	if n == 0 {
		t.Fatal("POST の行き先が 1 つもありません")
	}
}

// callRecovering は、空の部品のまま処理の中身まで進んでパニックしたとき、パッケージ全部を止めずに、この 1 件の失敗にする。
func callRecovering(t *testing.T, h http.Handler, method, path string, headers map[string]string) (rec *httptest.ResponseRecorder) {
	t.Helper()
	defer func() {
		if p := recover(); p != nil {
			t.Errorf("%s %s：守りを通りぬけて、処理の中身まで進みました（%v）", method, path, p)
			rec = nil
		}
	}()
	return call(t, h, method, path, nil, nil, headers)
}
