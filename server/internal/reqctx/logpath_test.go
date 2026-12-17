package reqctx_test

import (
	"context"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
)

// Q-367・機能定義書 A-20「記録の中の合言葉」：サーバーの記録に URL の道を書くときの、招待リンクの合言葉の伏せ方。
// 根拠は設計書だけ（作りの中身には合わせない）。
//
// 決まりと、このファイルのテストの対応：
//   - 呼び出しの形（r.Pattern）がわかるとき、伏せる値の所だけ *** にする：TestLogPathMasksOnlyMaskedParams
//   - 伏せるのは {token} だけ（番号と {uploadKey} は伏せない）：TestPathParamsOnlyTokenIsMasked
//   - 呼び出しの形が分からないとき（Pattern が空）：/api/〇〇 より先の段を、番号の形（数字だけで 19 けたまで）をのぞいて全部伏せる：TestLogPathWithoutPattern
//   - server.go の {…} が全部 PathParams にあり、理由が空でなく、server.go にない名前が PathParams にあれば落ちる：TestServerRoutesParamsAreAllDecided・TestParamsCheckCatchesBreakage
//   - 打ち切りの記録は LogPath を通る（本物の受け口で、記録の path に合言葉が残らない）：TestCancelledLogDoesNotLeakInviteToken
//   - 記録に生の URL の道を書かない（ソースの検査）：TestNoRawPathInLogs

const secret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE"

// routed は、pattern で登録した受け口に、path の呼び出しを流して、受け口の中の LogPath の答えを返す（Pattern は本物の ServeMux が入れる）。
func routed(t *testing.T, pattern, path string) string {
	t.Helper()
	var got string
	mux := http.NewServeMux()
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		got = reqctx.LogPath(r)
	})
	method := http.MethodGet
	if i := strings.Index(pattern, " "); i > 0 {
		method = pattern[:i]
	}
	req := httptest.NewRequest(method, path, nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if got == "" {
		t.Fatalf("受け口が呼ばれなかった（%s %s）：%d", pattern, path, rec.Code)
	}
	return got
}

func TestLogPathMasksOnlyMaskedParams(t *testing.T) {
	cases := []struct {
		name, pattern, path, want string
	}{
		{"招待の {token}（確かめ）は *** になる", "GET /api/invites/{token}", "/api/invites/" + secret, "/api/invites/***"},
		{"招待の {token}（参加）は、後ろの段はそのまま", "POST /api/invites/{token}/join", "/api/invites/" + secret + "/join", "/api/invites/***/join"},
		{"{id} はそのまま", "GET /api/workspaces/{id}", "/api/workspaces/12", "/api/workspaces/12"},
		{"{id}・{conversationID}・{messageID} はそのまま", "GET /api/workspaces/{id}/conversations/{conversationID}/messages/{messageID}", "/api/workspaces/3/conversations/7/messages/99", "/api/workspaces/3/conversations/7/messages/99"},
		{"{inviteID} はそのまま（招待の番号であって、合言葉ではない）", "POST /api/workspaces/{id}/invites/{inviteID}/revoke", "/api/workspaces/3/invites/5/revoke", "/api/workspaces/3/invites/5/revoke"},
		{"{uploadKey} は伏せない（ログインした本人にしか効かない）", "POST /api/attachment-uploads/{uploadKey}/cancel", "/api/attachment-uploads/abcDEF0123456789abcd/cancel", "/api/attachment-uploads/abcDEF0123456789abcd/cancel"},
		{"{userID}・{uploadID}・{attachmentID} はそのまま", "POST /api/me/avatar-uploads/{uploadID}/delete", "/api/me/avatar-uploads/8/delete", "/api/me/avatar-uploads/8/delete"},
		{"{userID} はそのまま", "GET /api/users/{userID}/avatar", "/api/users/4/avatar", "/api/users/4/avatar"},
		{"{attachmentID} はそのまま", "GET /api/attachments/{attachmentID}", "/api/attachments/21", "/api/attachments/21"},
		{"値のない道（/api/health）はそのまま", "GET /api/health", "/api/health", "/api/health"},
		{"方法（GET など）のない形でも、{token} は伏せる", "/api/invites/{token}", "/api/invites/" + secret, "/api/invites/***"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := routed(t, c.pattern, c.path)
			if got != c.want {
				t.Errorf("LogPath = %q、%q のはず", got, c.want)
			}
			if strings.Contains(got, secret) {
				t.Errorf("記録の道に合言葉が残っている：%q", got)
			}
		})
	}
}

func TestLogPathOmitsQueryString(t *testing.T) {
	// 返すのは r.URL.Path だけ（? のあとは入らない）。
	got := routed(t, "GET /api/workspaces/{id}/search", "/api/workspaces/3/search?q=secret-word")
	if got != "/api/workspaces/3/search" {
		t.Errorf("LogPath = %q、/api/workspaces/3/search のはず", got)
	}
}

// 呼び出しの形が空のとき（行き先の表にない道・ほかのサイトからの呼び出しとして断ったとき）：
// /api/〇〇 より先の段を、番号の形（数字だけで 19 けたまで）をのぞいて全部 *** にする。
func TestLogPathWithoutPattern(t *testing.T) {
	cases := []struct {
		name, path, want string
	}{
		{"招待の合言葉（確かめ）は伏せる", "/api/invites/" + secret, "/api/invites/***"},
		{"招待の合言葉（参加）は、後ろの段も伏せる", "/api/invites/" + secret + "/join", "/api/invites/***/***"},
		{"番号の段は残し、言葉の段は伏せる", "/api/workspaces/12/conversations/7/messages", "/api/workspaces/12/***/7/***"},
		{"数字だけの 1 けた", "/api/workspaces/0", "/api/workspaces/0"},
		{"数字だけの 19 けたは残す", "/api/workspaces/1234567890123456789", "/api/workspaces/1234567890123456789"},
		{"数字だけの 20 けたは伏せる", "/api/workspaces/12345678901234567890", "/api/workspaces/***"},
		{"数字と文字が混ざった段は伏せる", "/api/workspaces/12a", "/api/workspaces/***"},
		{"/api/〇〇 だけなら、そのまま", "/api/invites", "/api/invites"},
		{"/api/〇〇 の段そのものは伏せない", "/api/health", "/api/health"},
		{"数字だけの合言葉でも、番号の形なら残す（決まりどおり）", "/api/attachment-uploads/123456/cancel", "/api/attachment-uploads/123456/***"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, c.path, nil)
			if req.Pattern != "" {
				t.Fatalf("このテストは、Pattern が空の呼び出しを作るはず：%q", req.Pattern)
			}
			got := reqctx.LogPath(req)
			if got != c.want {
				t.Errorf("LogPath(%q) = %q、%q のはず", c.path, got, c.want)
			}
			if strings.Contains(got, secret) {
				t.Errorf("記録の道に合言葉が残っている：%q", got)
			}
		})
	}
}

func TestLogPathWithoutPatternThroughMuxMiss(t *testing.T) {
	// 行き先の表にない道（本物の ServeMux が 404 を返すとき、Pattern は空）でも、合言葉は残らない。
	var got string
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {})
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mux.ServeHTTP(w, r)
		got = reqctx.LogPath(r)
	})
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/invites/"+secret+"/nothing", nil))
	if strings.Contains(got, secret) {
		t.Errorf("行き先の表にない道で、記録の道に合言葉が残っている：%q", got)
	}
}

func TestPathParamsOnlyTokenIsMasked(t *testing.T) {
	// 伏せるのは {token} だけ。ほかは、伏せない理由（Reason）つき。
	masked := []string{}
	for name, p := range reqctx.PathParams {
		if p.Mask {
			masked = append(masked, name)
		}
		if strings.TrimSpace(p.Reason) == "" {
			t.Errorf("%s の Reason が空", name)
		}
	}
	sort.Strings(masked)
	if len(masked) != 1 || masked[0] != "token" {
		t.Errorf("伏せる名前 = %v、[token] だけのはず", masked)
	}
	for _, name := range []string{"id", "conversationID", "messageID", "inviteID", "userID", "uploadID", "attachmentID", "uploadKey"} {
		p, ok := reqctx.PathParams[name]
		if !ok {
			t.Errorf("%s が PathParams にない", name)
			continue
		}
		if p.Mask {
			t.Errorf("%s は伏せないはず", name)
		}
	}
}

// ---- server.go の {…} と PathParams の突き合わせ ----

var braceName = regexp.MustCompile(`\{([A-Za-z_][A-Za-z0-9_]*)(?:\.\.\.)?\}`)
var handleCall = regexp.MustCompile(`\.Handle(?:Func)?\(\s*"([^"]+)"`)

// serverParams は、server.go の呼び出し（Handle・HandleFunc）の形の中の {名前} を全部拾う。
func serverParams(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "httpapi", "server.go"))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, m := range handleCall.FindAllStringSubmatch(string(b), -1) {
		for _, n := range braceName.FindAllStringSubmatch(m[1], -1) {
			seen[n[1]] = true
		}
	}
	var out []string
	for n := range seen {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// checkParams は、server.go の名前 found と一覧 table を突き合わせ、問題を文で返す（問題がなければ空）。
func checkParams(found []string, table map[string]reqctx.PathParam) []string {
	var problems []string
	inServer := map[string]bool{}
	for _, n := range found {
		inServer[n] = true
		p, ok := table[n]
		if !ok {
			problems = append(problems, n+" が PathParams にない（伏せる／伏せない（理由）を決める）")
			continue
		}
		if strings.TrimSpace(p.Reason) == "" {
			problems = append(problems, n+" の Reason が空")
		}
	}
	for n := range table {
		if !inServer[n] {
			problems = append(problems, n+" が server.go にない（古い行）")
		}
	}
	sort.Strings(problems)
	return problems
}

func TestServerRoutesParamsAreAllDecided(t *testing.T) {
	found := serverParams(t)
	if len(found) == 0 {
		t.Fatal("server.go から {…} を 1 つも拾えなかった（拾い方が合わなくなった）")
	}
	// 設計書「今は 9 つの名前」。
	want := []string{"attachmentID", "conversationID", "id", "inviteID", "messageID", "token", "uploadID", "uploadKey", "userID"}
	if strings.Join(found, ",") != strings.Join(want, ",") {
		t.Logf("server.go の名前 = %v（設計書の「今は 9 つの名前」= %v）。増減したなら、設計書も直す", found, want)
	}
	if problems := checkParams(found, reqctx.PathParams); len(problems) != 0 {
		t.Errorf("PathParams と server.go が合わない：\n  %s", strings.Join(problems, "\n  "))
	}
}

// 検査そのものが効くか：わざと崩した入力で落ちる。
func TestParamsCheckCatchesBreakage(t *testing.T) {
	real := serverParams(t)
	if len(checkParams(real, reqctx.PathParams)) != 0 {
		t.Skip("本物が合っていない（TestServerRoutesParamsAreAllDecided が落ちる）")
	}
	t.Run("server.go に一覧にない {…} を足すと落ちる", func(t *testing.T) {
		p := checkParams(append(append([]string(nil), real...), "newSecret"), reqctx.PathParams)
		if len(p) != 1 || !strings.HasPrefix(p[0], "newSecret") {
			t.Errorf("問題 = %v", p)
		}
	})
	t.Run("一覧にあって server.go にない名前があると落ちる", func(t *testing.T) {
		table := copyTable(reqctx.PathParams)
		table["ghost"] = reqctx.PathParam{Reason: "昔の名前"}
		p := checkParams(real, table)
		if len(p) != 1 || !strings.HasPrefix(p[0], "ghost") {
			t.Errorf("問題 = %v", p)
		}
	})
	t.Run("Reason が空だと落ちる", func(t *testing.T) {
		table := copyTable(reqctx.PathParams)
		table["id"] = reqctx.PathParam{Reason: ""}
		p := checkParams(real, table)
		if len(p) != 1 || !strings.HasPrefix(p[0], "id ") {
			t.Errorf("問題 = %v", p)
		}
	})
	t.Run("拾った名前が 0 個なら server.go の拾い方が壊れている（0 個のとき一覧は全部「古い行」）", func(t *testing.T) {
		if len(checkParams(nil, reqctx.PathParams)) != len(reqctx.PathParams) {
			t.Error("0 個のときは、一覧の全部が古い行になるはず")
		}
	})
}

func copyTable(in map[string]reqctx.PathParam) map[string]reqctx.PathParam {
	out := make(map[string]reqctx.PathParam, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// ---- 本物の受け口で、打ち切りの記録に合言葉が残らない ----

func TestCancelledLogDoesNotLeakInviteToken(t *testing.T) {
	const msgCancelledLocal = "呼び出しが途中で打ち切られました"
	for _, c := range []struct {
		name, pattern, path, wantPath string
	}{
		{"確かめ", "GET /api/invites/{token}", "/api/invites/" + secret, "/api/invites/***"},
		{"参加", "POST /api/invites/{token}/join", "/api/invites/" + secret + "/join", "/api/invites/***/join"},
	} {
		t.Run(c.name+"：書く前に打ち切られた", func(t *testing.T) {
			lg := testlog.Capture(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			mux := http.NewServeMux()
			mux.HandleFunc(c.pattern, func(w http.ResponseWriter, r *http.Request) {
				cancel()
				w.WriteHeader(http.StatusNotFound)
			})
			method := strings.SplitN(c.pattern, " ", 2)[0] // この表の形は、どれも方法つき
			reqctx.Watch(mux).ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, method, c.path, nil))
			got := lg.Find(slog.LevelInfo, msgCancelledLocal)
			if len(got) != 1 {
				t.Fatalf("打ち切りの記録が %d 件、1 件のはず\n%s", len(got), lg.Dump())
			}
			if got[0].Attrs["path"] != c.wantPath {
				t.Errorf("記録の path = %q、%q のはず", got[0].Attrs["path"], c.wantPath)
			}
			for _, r := range lg.Records() {
				if strings.Contains(r.String(), secret) {
					t.Errorf("記録に合言葉が残っている：%s", r)
				}
			}
		})
	}
}

// ---- 記録に生の URL の道を書かない（ソースの検査） ----

func TestNoRawPathInLogs(t *testing.T) {
	// server/internal のテスト以外の .go で、記録の属性「"path"」に r.URL.Path・RequestURI・URL.String() をそのまま渡していない。
	// （道に合言葉が入るものを全部探して同じに伏せる＝Q-367）
	raw := regexp.MustCompile(`"path"\s*,\s*[^,)]*(URL\.Path|RequestURI|URL\.String\(\)|URL\.EscapedPath\(\))`)
	root := filepath.Join("..")
	hits := 0
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		if m := raw.FindAllString(string(b), -1); len(m) > 0 {
			hits += len(m)
			t.Errorf("%s：記録の path に生の道を書いている：%v（reqctx.LogPath(r) を使う）", p, m)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// reqctx.go の "path" を書く所は、LogPath を使っている。
	b, err := os.ReadFile("reqctx.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"path"`) {
		t.Fatal(`reqctx.go に "path" を書く所がない（検査の前提が変わった）`)
	}
	for _, m := range regexp.MustCompile(`"path"\s*,\s*([^,)]*\))?`).FindAllStringSubmatch(string(b), -1) {
		if !strings.Contains(m[0], "LogPath(") {
			t.Errorf("reqctx.go の記録の path が LogPath を通っていない：%s", m[0])
		}
	}
	_ = hits
}
