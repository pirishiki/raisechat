package sqlwatch

import (
	"context"
	"runtime"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/multitracer"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 見張りの語の数え方（① と② が同じものを使う）。
func TestCount(t *testing.T) {
	cases := map[string]int{
		`SELECT status FROM workspace_members WHERE user_id = $1`: 1,
		`SELECT owner_id FROM workspaces WHERE id = $1`:           2,
		`SELECT * FROM "public"."WORKSPACES"`:                     1,
		`SELECT * FROM /* c */ workspaces`:                        1,
		`TRUNCATE workspaces`:                                     1,
		`GET /api/workspaces/{id}`:                                0, // URL の道は当てない
		`SELECT workspace_id FROM conversations`:                  0,
		`SELECT 1 FROM users`:                                     0,
	}
	for s, want := range cases {
		if got := Count(s); got != want {
			t.Errorf("Count(%q) = %d, want %d", s, got, want)
		}
	}
}

// 関数の名前の直し方。
func TestFuncName(t *testing.T) {
	cases := map[string]string{
		"github.com/pirishiki/raisechat/server/internal/channel.(*Service).Members":            "Service.Members",
		"github.com/pirishiki/raisechat/server/internal/channel.(*Service).Members.func1":      "Service.Members",
		"github.com/pirishiki/raisechat/server/internal/channel.(*Service).Members.func2.3":    "Service.Members",
		"github.com/pirishiki/raisechat/server/internal/workspace.activeMembers":               "activeMembers",
		"github.com/pirishiki/raisechat/server/internal/workspace.activeMembers.1":             "activeMembers",
		"github.com/pirishiki/raisechat/server/internal/message.Service.Readers":               "Service.Readers",
		"github.com/pirishiki/raisechat/server/internal/profile.(*Service).OpenAvatar.func1.1": "Service.OpenAvatar",
	}
	for in, want := range cases {
		if got := funcName(in); got != want {
			t.Errorf("funcName(%q) = %q, want %q", in, got, want)
		}
	}
}

// 呼び出し元の決め方：pgx・標準は飛ばし、最初に出てきたアプリの関数で決める。
// テストのファイル・部品・マイグレーション・見張り自身なら確かめない。
func TestCallerKey(t *testing.T) {
	const m = "github.com/pirishiki/raisechat/server/internal/"
	pgxFrame := runtime.Frame{Function: "github.com/jackc/pgx/v5.(*Conn).Query", File: "C:/go/pkg/mod/github.com/jackc/pgx/v5/conn.go"}
	cases := []struct {
		name   string
		frames []runtime.Frame
		key    string
		ok     bool
	}{
		{"本体の関数", []runtime.Frame{pgxFrame, {Function: m + "channel.(*Service).Members", File: "C:/x/server/internal/channel/service.go"}}, "channel/service.go:Service.Members", true},
		{"無名関数の中", []runtime.Frame{pgxFrame, {Function: m + "workspace.(*Service).Kick.func1", File: "/x/server/internal/workspace/members.go"}}, "workspace/members.go:Service.Kick", true},
		{"Windows の逆斜線", []runtime.Frame{{Function: m + "message.(*Service).Readers", File: `C:\x\server\internal\message\service.go`}}, "message/service.go:Service.Readers", true},
		{"テストのファイル", []runtime.Frame{pgxFrame, {Function: m + "httpapi.memSnap", File: "/x/server/internal/httpapi/members_test.go"}, {Function: m + "channel.(*Service).Members", File: "/x/server/internal/channel/service.go"}}, "", false},
		{"部品", []runtime.Frame{{Function: m + "membership.Read", File: "/x/server/internal/membership/membership.go"}, {Function: m + "channel.(*Service).Join", File: "/x/server/internal/channel/service.go"}}, "", false},
		{"マイグレーション", []runtime.Frame{{Function: m + "db.Migrate", File: "/x/server/internal/db/db.go"}}, "", false},
		{"見張り自身は、何段あっても飛ばす", []runtime.Frame{{Function: m + "sqlwatch.check", File: "/x/server/internal/sqlwatch/sqlwatch.go"}, {Function: m + "sqlwatch.Tracer.TraceQueryStart", File: "/x/server/internal/sqlwatch/sqlwatch.go"}, pgxFrame, {Function: m + "channel.(*Service).Members", File: "/x/server/internal/channel/service.go"}}, "channel/service.go:Service.Members", true},
		{"確定の入り口（db/tx.go）は、頼んだ関数を見る", []runtime.Frame{pgxFrame, {Function: m + "db.ExecToEnd", File: "/x/server/internal/db/tx.go"}, {Function: m + "auth.(*Service).Login", File: "/x/server/internal/auth/service.go"}}, "auth/service.go:Service.Login", true},
		{"確定の入り口を、テストが使った", []runtime.Frame{{Function: m + "db.ExecToEnd", File: "/x/server/internal/db/tx.go"}, {Function: m + "auth.TestLogin", File: "/x/server/internal/auth/service_test.go"}}, "", false},
		{"cmd の下のプログラム", []runtime.Frame{pgxFrame, {Function: "main.run", File: "/x/server/cmd/server/main.go"}}, "cmd/server/main.go:run", true},
		{"internal・cmd の外のアプリの関数も、黙って通さない", []runtime.Frame{{Function: "github.com/pirishiki/raisechat/server/tools.Send", File: "/x/server/tools/send.go"}}, "/x/server/tools/send.go:Send", true},
		{"アプリの外だけ", []runtime.Frame{pgxFrame}, "", false},
	}
	for _, c := range cases {
		key, ok := CallerKey(c.frames)
		if key != c.key || ok != c.ok {
			t.Errorf("%s: CallerKey = %q, %v、want %q, %v", c.name, key, ok, c.key, c.ok)
		}
	}
}

// 一覧の Via は、② が許す呼び出し元に入る。
func TestAllowedCallersIncludeVia(t *testing.T) {
	got := allowedCallers()
	for key, a := range Allowed {
		if !got[key] {
			t.Errorf("%s が許す呼び出し元に入っていない", key)
		}
		for _, v := range a.Via {
			if !got[v] {
				t.Errorf("%s の Via %s が許す呼び出し元に入っていない", key, v)
			}
		}
	}
}

// 許すかどうか（Permitted）：手伝いの関数は、持ち主の関数から呼ばれたときだけ許す。
func TestPermitted(t *testing.T) {
	cases := []struct {
		name string
		keys []string
		want bool
	}{
		{"一覧の関数が送った", []string{"workspace/members.go:activeMembers", "workspace/members.go:Service.Kick"}, true},
		{"定数を使ってよい関数（Via）が送った", []string{"profile/profile.go:Service.List"}, true},
		{"手伝いの関数を、持ち主から呼んだ", []string{"channel/service.go:queryPeople", "channel/service.go:Service.Members"}, true},
		{"手伝いの関数を、持ち主から無名関数を通して呼んだ", []string{"channel/service.go:queryPeople", "channel/service.go:Service.Members", "httpapi/channel.go:channelHandlers.members"}, true},
		{"手伝いの関数を、ほかの関数から呼んだ", []string{"channel/service.go:queryPeople", "channel/service.go:Service.Join"}, false},
		{"手伝いの関数だけ", []string{"channel/service.go:queryPeople"}, false},
		{"定数の答えを読む手伝いを、Via の関数から呼んだ", []string{"message/mention.go:applyMentionRows", "message/edit.go:readOneWith"}, true},
		{"定数の答えを読む手伝いを、ほかの関数から呼んだ", []string{"message/mention.go:applyMentionRows", "message/edit.go:Service.Edit"}, false},
		{"一覧にない関数が送った", []string{"channel/service.go:Service.Join"}, false},
		{"一覧にない関数が、一覧の関数から呼ばれて送った（送った関数で決める）", []string{"channel/service.go:Service.Join", "channel/service.go:AccessOf"}, false},
		{"空", nil, false},
	}
	for _, c := range cases {
		if got := Permitted(c.keys); got != c.want {
			t.Errorf("%s: Permitted(%v) = %v, want %v", c.name, c.keys, got, c.want)
		}
	}
}

// 呼び出しの積み重ねは、テストのファイルに出たところで止める。
func TestCallerKeysStopAtTest(t *testing.T) {
	const m = "github.com/pirishiki/raisechat/server/internal/"
	frames := []runtime.Frame{
		{Function: m + "channel.queryPeople", File: "/x/server/internal/channel/service.go"},
		{Function: m + "channel.(*Service).Members", File: "/x/server/internal/channel/service.go"},
		{Function: m + "channel.TestMembers", File: "/x/server/internal/channel/service_test.go"},
		{Function: m + "workspace.(*Service).Kick", File: "/x/server/internal/workspace/members.go"},
	}
	keys, ok := CallerKeys(frames)
	want := []string{"channel/service.go:queryPeople", "channel/service.go:Service.Members"}
	if !ok || strings.Join(keys, ",") != strings.Join(want, ",") {
		t.Errorf("CallerKeys = %v, %v、want %v", keys, ok, want)
	}
}

// otherTracer は、ほかの見張り（ログ・計測など）の代わり。
type otherTracer struct{}

func (otherTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	return ctx
}
func (otherTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// Attach は、ほかの見張りを黙って消さず、2 回呼んでも二重にしない。
func TestAttachKeepsOtherTracer(t *testing.T) {
	newCfg := func() *pgxpool.Config {
		cfg, err := pgxpool.ParseConfig("postgres://u@127.0.0.1:1/db")
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}

	// 何も付いていない → この見張りだけ
	cfg := newCfg()
	Attach(cfg)
	if _, ok := cfg.ConnConfig.Tracer.(Tracer); !ok {
		t.Fatalf("何もないとき: %T、want Tracer", cfg.ConnConfig.Tracer)
	}
	// 2 回目 → 二重にしない
	Attach(cfg)
	if _, ok := cfg.ConnConfig.Tracer.(Tracer); !ok {
		t.Fatalf("2 回目: %T、want Tracer のまま", cfg.ConnConfig.Tracer)
	}

	// ほかの見張りがある → 両方を動かす
	cfg = newCfg()
	cfg.ConnConfig.Tracer = otherTracer{}
	Attach(cfg)
	mt, ok := cfg.ConnConfig.Tracer.(*multitracer.Tracer)
	if !ok {
		t.Fatalf("ほかの見張りがあるとき: %T、want *multitracer.Tracer", cfg.ConnConfig.Tracer)
	}
	var haveOther, haveMine bool
	for _, q := range mt.QueryTracers {
		switch q.(type) {
		case otherTracer:
			haveOther = true
		case Tracer:
			haveMine = true
		}
	}
	if !haveOther || !haveMine || len(mt.QueryTracers) != 2 {
		t.Errorf("QueryTracers = %v、want ほかの見張りとこの見張りの 2 つ", mt.QueryTracers)
	}
}
