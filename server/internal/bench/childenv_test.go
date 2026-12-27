package bench

import (
	"os"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"testing"
)

// envValues は、環境変数の一覧から name の値を全部返す（Windows と同じく、名前の大小は見ない）。
func envValues(env []string, name string) []string {
	var out []string
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok && k != "" && strings.EqualFold(k, name) {
			out = append(out, v)
		}
	}
	return out
}

// TestServerEnv_IgnoresShell は、道具を動かすシェルに、ふだん・本物のつなぎ先や、測る条件を変える値が
// 入っていても、子のサーバーには測る用の決まった値だけが渡ることを確かめる（PR #45 の Claude のレビューの必須の直し）。
func TestServerEnv_IgnoresShell(t *testing.T) {
	shell := []string{
		"PATH=C:\\Windows", "SystemRoot=C:\\Windows", "=C:=C:\\work", // 子の起動に要るものは残す
		"STORAGE_ENDPOINT=https://real.example.com", "STORAGE_ACCESS_KEY=REAL", "STORAGE_SECRET_KEY=REAL-SECRET",
		"STORAGE_BUCKET=raisechat-files-local", "storage_bucket=lower-case-on-windows",
		"DATABASE_URL=postgres://prod/raisechat", "REDIS_URL=redis://prod:6379/0", "LISTEN_ADDR=0.0.0.0:80",
		"COOKIE_SECURE=true", "USER_LIMITS=on", "RAISECHAT_SQLWATCH_LOG=C:\\sql.log", "CI=true",
		"RAISECHAT_TEST_DATABASE_URL=postgres://x/raisechat_test", "RAISECHAT_TEST_REDIS_URL=redis://x/1",
		"PGHOST=prod.example.com", "PGPASSWORD=secret", "PGSERVICE=prod", "PGOPTIONS=-c search_path=other",
		"GOGC=off", "GOMEMLIMIT=10MiB", "GODEBUG=gctrace=1", "GOMAXPROCS=16",
	}
	o := ServerOptions{Listen: "127.0.0.1:8095", RedisURL: "redis://127.0.0.1:1234/0", Procs: 1}
	env := serverEnv(shell, o, "postgres://raisechat:raisechat-local@127.0.0.1:1235/raisechat_bench?pool_max_conns=4")

	want := map[string]string{
		"STORAGE_ENDPOINT":   BenchStorageEndpoint,
		"STORAGE_ACCESS_KEY": "raisechat-local",
		"STORAGE_SECRET_KEY": "raisechat-local-secret",
		"STORAGE_BUCKET":     BenchStorageBucket,
		"DATABASE_URL":       "postgres://raisechat:raisechat-local@127.0.0.1:1235/raisechat_bench?pool_max_conns=4",
		"REDIS_URL":          "redis://127.0.0.1:1234/0",
		"LISTEN_ADDR":        "127.0.0.1:8095",
		"COOKIE_SECURE":      "false",
		"USER_LIMITS":        "off",
		"GOMAXPROCS":         "1",
		"PATH":               "C:\\Windows",
		"SystemRoot":         "C:\\Windows",
	}
	for name, v := range want {
		if got := envValues(env, name); !slices.Equal(got, []string{v}) {
			t.Errorf("%s：%q だけのはずが %q", name, v, got)
		}
	}
	gone := []string{"RAISECHAT_SQLWATCH_LOG", "CI", "RAISECHAT_TEST_DATABASE_URL", "RAISECHAT_TEST_REDIS_URL",
		"PGHOST", "PGPASSWORD", "PGSERVICE", "PGOPTIONS", "GOGC", "GOMEMLIMIT", "GODEBUG"}
	for _, name := range gone {
		if got := envValues(env, name); len(got) != 0 {
			t.Errorf("%s：消すはずが %q が残った", name, got)
		}
	}
	if !slices.Contains(env, "=C:=C:\\work") {
		t.Error("Windows のフォルダーの印（=C:=…）を消してしまった")
	}
}

// TestBenchStorageIsLocalBench は、測る用の置き場が手元の、名前が -bench で終わるバケツであること。
func TestBenchStorageIsLocalBench(t *testing.T) {
	if !strings.HasPrefix(BenchStorageEndpoint, "http://127.0.0.1:") {
		t.Errorf("置き場のつなぎ先 %q が手元ではない", BenchStorageEndpoint)
	}
	if !strings.HasSuffix(BenchStorageBucket, "-bench") {
		t.Errorf("置き場のバケツ %q が -bench で終わらない", BenchStorageBucket)
	}
}

// TestBuildEnv_IgnoresShell は、組み立てに効くシェルの値（32bit・別の OS・cgo・GOFLAGS など）を消し、
// この PC の OS と CPU の種類で組み立てること（PR #45 の差分の再レビュー）。
func TestBuildEnv_IgnoresShell(t *testing.T) {
	shell := []string{"PATH=x", "GOARCH=386", "goos=linux", "GOAMD64=v3", "GOEXPERIMENT=foo",
		"CGO_ENABLED=1", "CGO_CFLAGS=-O0", "GOFLAGS=-race", "GO386=softfloat", "GOCACHE=C:/cache"}
	env := buildEnv(shell)
	want := map[string]string{"GOOS": runtime.GOOS, "GOARCH": runtime.GOARCH, "CGO_ENABLED": "0", "PATH": "x", "GOCACHE": "C:/cache"}
	for name, v := range want {
		if got := envValues(env, name); !slices.Equal(got, []string{v}) {
			t.Errorf("%s：%q だけのはずが %q", name, v, got)
		}
	}
	for _, name := range []string{"GOAMD64", "GOEXPERIMENT", "CGO_CFLAGS", "GOFLAGS", "GO386"} {
		if got := envValues(env, name); len(got) != 0 {
			t.Errorf("%s：消すはずが %q が残った", name, got)
		}
	}
}

// TestCheckBuild は、go env -w の GOFLAGS などで、測るのに向かない作りになったら止めること。
func TestCheckBuild(t *testing.T) {
	ok := []debug.BuildSetting{{Key: "-compiler", Value: "gc"}, {Key: "CGO_ENABLED", Value: "0"},
		{Key: "GOARCH", Value: runtime.GOARCH}, {Key: "GOOS", Value: runtime.GOOS}, {Key: "GOAMD64", Value: "v1"}}
	note, err := checkBuild(ok)
	if err != nil {
		t.Fatalf("ふつうの作りを止めた: %v", err)
	}
	if !strings.Contains(note, "CGO_ENABLED=0") || !strings.Contains(note, "GOAMD64=v1") {
		t.Errorf("条件に書く文に、作りが入っていない: %q", note)
	}
	if _, err := checkBuild(append(slices.Clone(ok), debug.BuildSetting{Key: "-race", Value: "false"})); err != nil {
		t.Errorf("-race=false を止めた: %v", err)
	}
	bad := map[string]debug.BuildSetting{
		"race":    {Key: "-race", Value: "true"},
		"asan":    {Key: "-asan", Value: "true"},
		"msan":    {Key: "-msan", Value: "true"},
		"gcflags": {Key: "-gcflags", Value: "all=-N -l"},
		"cover":   {Key: "-cover", Value: "true"},
		"別の OS":   {Key: "GOOS", Value: "plan9"},
		"別の CPU":  {Key: "GOARCH", Value: "386"},
	}
	for why, s := range bad {
		if _, err := checkBuild(append(slices.Clone(ok), s)); err == nil {
			t.Errorf("%s：止めるはずが通した", why)
		}
	}
}

// TestUnsetPGEnv は、道具自身のプロセスから PG… を消すこと（道具の DB の接続を、シェルの値で変えない）。
func TestUnsetPGEnv(t *testing.T) {
	t.Setenv("PGOPTIONS", "-c search_path=other")
	t.Setenv("PGSSLMODE", "require")
	t.Setenv("RAISECHAT_BENCH_KEEP", "x")
	gone := UnsetPGEnv()
	for _, name := range []string{"PGOPTIONS", "PGSSLMODE"} {
		if _, ok := os.LookupEnv(name); ok {
			t.Errorf("%s が残った", name)
		}
		if !slices.ContainsFunc(gone, func(g string) bool { return strings.EqualFold(g, name) }) {
			t.Errorf("消した名前の一覧に %s がない: %v", name, gone)
		}
	}
	if _, ok := os.LookupEnv("RAISECHAT_BENCH_KEEP"); !ok {
		t.Error("PG で始まらない名前まで消した")
	}
}
