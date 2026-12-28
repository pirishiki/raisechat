package bench

import (
	"context"
	"debug/buildinfo"
	"encoding/csv"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/pirishiki/raisechat/server/internal/connurl"
)

// ServerOptions は、子のサーバーの起動の設定（DB 設計書の 7.1）。
type ServerOptions struct {
	Exe         string // 組み立てたサーバーの exe
	DatabaseURL string // DB のつなぎ先（中継を挟むなら中継の所）
	RedisURL    string
	Listen      string // 例：127.0.0.1:8095
	PoolConns   int    // DB の接続の数（測る道具の既定は、サーバーの既定と同じ 10。Q-398）
	Procs       int    // GOMAXPROCS（本番に寄せるなら 1）
	LogPath     string // サーバーの記録の書き先
}

// ProductEnvNames は、製品のコードが os.Getenv で読む環境変数の名前の全部。
// 子のサーバーに渡す前に、シェルから受け継いだ分から消す（TestProductEnvNamesMatchCode がコードとそろっているかを見る）。
var ProductEnvNames = []string{
	"DATABASE_URL", "REDIS_URL", "LISTEN_ADDR", "COOKIE_SECURE", "USER_LIMITS",
	"STORAGE_ENDPOINT", "STORAGE_ACCESS_KEY", "STORAGE_SECRET_KEY", "STORAGE_BUCKET",
	"RAISECHAT_SQLWATCH_LOG",
	// テストの部品（testdb・testredis）が読む。製品のサーバーは使わないが、同じく渡さない。
	"RAISECHAT_TEST_DATABASE_URL", "RAISECHAT_TEST_REDIS_URL", "CI",
}

// runtimeEnvNames は、Go の動き（GC・メモリーの上限・CPU の数・調べもの用の切りかえ）を変える名前。
// シェルに入っていると、測る条件が黙って変わり、回ごとに比べられなくなるので、受け継がない。
var runtimeEnvNames = []string{"GOGC", "GOMEMLIMIT", "GODEBUG", "GOMAXPROCS", "GOTRACEBACK", "GORACE", "GOCOVERDIR", "GOFIPS140"}

// 測る用の置き場（7.2）。手元の置き場（8334）の、測る用のバケツ。シェルの値は使わない
// （ふだんの開発用のバケツ・本物の置き場の鍵が入ったシェルで動かしても、そこに書きこまないため）。
const (
	BenchStorageEndpoint = "http://127.0.0.1:8334"
	BenchStorageBucket   = "raisechat-files-bench"
)

// dropFromShell は、シェルから受け継いだ環境変数のうち、子に渡さないものか。
// Windows の環境変数の名前は大小を区別しないので、大小をそろえて比べる。
// PG で始まる名前は、pgx が DB のつなぎ方の既定（つなぎ先・パスワード・サービス・つなぐときの設定など）として読むので、全部落とす。
func dropFromShell(name string) bool {
	up := strings.ToUpper(name)
	if isPGEnv(up) {
		return true
	}
	return slices.Contains(ProductEnvNames, up) || slices.Contains(runtimeEnvNames, up)
}

func isPGEnv(name string) bool { return strings.HasPrefix(strings.ToUpper(name), "PG") }

// UnsetPGEnv は、道具自身のプロセスから PG で始まる環境変数を消す（道具の入り口の最初に呼ぶ）。
// 道具も pgx で測る DB につなぐので、シェルの PGOPTIONS（-c search_path=… など）・PGSSLMODE などが、
// 種まき・確かめの接続の設定を黙って変えないようにする。消した名前を返す（画面に出す）。
func UnsetPGEnv() []string {
	var gone []string
	for _, kv := range os.Environ() {
		name, _, ok := strings.Cut(kv, "=")
		if ok && name != "" && isPGEnv(name) {
			_ = os.Unsetenv(name)
			gone = append(gone, name)
		}
	}
	return gone
}

// serverEnv は、子のサーバーに渡す環境変数を作る。
// シェルからは、子の起動に要るもの（PATH・SystemRoot・Windows のフォルダーの印「=C:=…」など）だけを受け継ぎ、
// 製品が読む設定・Go の動きを変える名前・DB のつなぎ方を変える名前は消してから、測る用の決まった値を足す。
// 丸ごと受け継ぐと、サーバーに新しい設定を足したとき、シェルの値が黙って子に渡るため（PR #45 のレビュー）。
func serverEnv(base []string, o ServerOptions, dbURL string) []string {
	env := make([]string, 0, len(base)+10)
	for _, kv := range base {
		name, _, ok := strings.Cut(kv, "=")
		// 「=C:=C:\…」のように = で始まるもの（name が空）は、Windows のフォルダーの印なので残す。
		if ok && name != "" && dropFromShell(name) {
			continue
		}
		env = append(env, kv)
	}
	return append(env,
		"DATABASE_URL="+dbURL,
		"REDIS_URL="+o.RedisURL,
		"LISTEN_ADDR="+o.Listen,
		"COOKIE_SECURE=false",
		// 測るときは、1 人の札でたくさん打ち（同時にも）、たくさんつなぐ。上限に当たると、断る速さを測ってしまう。
		"USER_LIMITS=off",
		"GOMAXPROCS="+strconv.Itoa(o.Procs),
		"STORAGE_ENDPOINT="+BenchStorageEndpoint,
		"STORAGE_ACCESS_KEY=raisechat-local",
		"STORAGE_SECRET_KEY=raisechat-local-secret",
		"STORAGE_BUCKET="+BenchStorageBucket,
	)
}

// startWait は、子のサーバーが待ち受けを始めるまで待つ上限（マイグレーションもふくむ）。
const startWait = 60 * time.Second

// healthPoll は、起動を確かめる間隔。
const healthPoll = 200 * time.Millisecond

// stopWait は、止める合図を送ってから、子が終わるのを待つ上限（過ぎたらプロセスを終わらせる）。
const stopWait = 10 * time.Second

// Child は、起動した子のサーバー。
type Child struct {
	cmd *exec.Cmd
	log *os.File
	// exited は、子のプロセスが終わったら閉じる（閉じた channel は何回読んでもすぐ返るので、
	// Alive を同時に何回呼んでも、取り合いで「動いている」と見まちがえない。再レビューの指摘 1）。
	exited  chan struct{}
	exitErr error // exited を閉じる前に入れる
}

// buildEnvNames は、組み立てに効く環境変数のうち、シェルから受け継がないもの（buildEnv が消す）。
// 入っていると、32bit・別の CPU の段・実験の機能・cgo・-race などの作りを、黙って測ってしまうため。
var buildEnvNames = []string{"GOOS", "GOARCH", "GOAMD64", "GOARM", "GOARM64", "GO386", "GOEXPERIMENT", "GOFLAGS", "GOFIPS140"}

// buildEnv は、サーバーを組み立てるときの環境変数を作る。組み立てに効く名前（buildEnvNames・CGO_ で始まる名前）を
// 消し、この PC の OS と CPU の種類を決めて足す。cgo は切る（この PC の既定も 0 で、7.6 の測りも CGO_ENABLED=0 の作り。
// C のコンパイラーがある PC でも同じ作りにそろえる）。
func buildEnv(base []string) []string {
	env := make([]string, 0, len(base)+3)
	for _, kv := range base {
		name, _, ok := strings.Cut(kv, "=")
		up := strings.ToUpper(name)
		if ok && name != "" && (slices.Contains(buildEnvNames, up) || strings.HasPrefix(up, "CGO_")) {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "GOOS="+runtime.GOOS, "GOARCH="+runtime.GOARCH, "CGO_ENABLED=0")
}

// checkBuild は、組み立てた exe の作りの記録（debug/buildinfo）を見て、測るのに向かない作りなら止める。
// 環境変数を消しても、`go env -w` で書いた GOFLAGS（-race・-gcflags など）は効いたままなので、できた物で確かめる。
// 返す文は、結果の条件に書く（回ごとに同じ作りかを見られるように）。
func checkBuild(settings []debug.BuildSetting) (string, error) {
	var notes []string
	for _, s := range settings {
		switch s.Key {
		case "-race", "-asan", "-msan":
			if s.Value == "true" {
				return "", fmt.Errorf("サーバーが %s つきで組み立てられました（go env GOFLAGS を空にする）", s.Key)
			}
		case "-gcflags", "-cover", "-covermode", "-coverpkg":
			return "", fmt.Errorf("サーバーが %s=%s で組み立てられました（go env GOFLAGS を空にする）", s.Key, s.Value)
		case "GOOS", "GOARCH":
			want := runtime.GOOS
			if s.Key == "GOARCH" {
				want = runtime.GOARCH
			}
			if s.Value != want {
				return "", fmt.Errorf("サーバーが %s=%s で組み立てられました（この PC は %s）", s.Key, s.Value, want)
			}
		case "CGO_ENABLED", "GOAMD64", "GOEXPERIMENT", "-tags", "-ldflags":
			notes = append(notes, s.Key+"="+s.Value)
		}
	}
	return strings.Join(notes, " "), nil
}

// BuildServer は、server/cmd/server を組み立てて exe の道と、作りの記録（結果の条件に書く文）を返す（dir に置く）。
// serverDir は server フォルダー（go.mod のある所）。
func BuildServer(ctx context.Context, serverDir, dir string) (string, string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", err
	}
	name := "raisechat-server"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	exe := filepath.Join(dir, name)
	cmd := exec.CommandContext(ctx, "go", "build", "-o", exe, "./cmd/server")
	cmd.Dir = serverDir
	cmd.Env = buildEnv(os.Environ())
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", "", fmt.Errorf("サーバーを組み立てられません: %w\n%s", err, out)
	}
	info, err := buildinfo.ReadFile(exe)
	if err != nil {
		return "", "", fmt.Errorf("組み立てたサーバーの作りの記録を読めません: %w", err)
	}
	note, err := checkBuild(info.Settings)
	if err != nil {
		return "", "", err
	}
	return exe, note, nil
}

// withPoolConns は、DB のつなぎ先に pool_max_conns を足す（前からあれば置き換える）。
func withPoolConns(databaseURL string, n int) (string, error) {
	u, err := url.Parse(databaseURL)
	if err != nil {
		return "", connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前")
	}
	q := u.Query()
	q.Set("pool_max_conns", strconv.Itoa(n))
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// StartServer は、子のサーバーを起動し、/api/health が 200 を返すまで待つ。
func StartServer(ctx context.Context, o ServerOptions) (*Child, error) {
	dbURL, err := withPoolConns(o.DatabaseURL, o.PoolConns)
	if err != nil {
		return nil, err
	}
	// 待ち受けの番号が空いているかを先に見る。前の回の子が残っている・2 本目の道具が動いているときに、
	// 自分の子が待ち受けられずに落ち、別のサーバーの /api/health を見て、別のサーバーを測ってしまうのを防ぐ。
	ln, err := net.Listen("tcp", o.Listen)
	if err != nil {
		return nil, fmt.Errorf("待ち受けの %s が使われています（前の回のサーバーが残っていないか見る）: %w", o.Listen, err)
	}
	_ = ln.Close()
	logf, err := os.Create(o.LogPath)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(o.Exe)
	cmd.Env = serverEnv(os.Environ(), o, dbURL)
	// 大量の記録が画面に出て数字に混ざらないよう、ファイルへ書く（7.1）。
	cmd.Stdout = logf
	cmd.Stderr = logf
	if err := cmd.Start(); err != nil {
		_ = logf.Close()
		return nil, fmt.Errorf("サーバーを起動できません: %w", err)
	}
	c := &Child{cmd: cmd, log: logf, exited: make(chan struct{})}
	go func() {
		c.exitErr = cmd.Wait()
		close(c.exited)
	}()

	wctx, cancel := context.WithTimeout(ctx, startWait)
	defer cancel()
	health := "http://" + o.Listen + "/api/health"
	for {
		req, _ := http.NewRequestWithContext(wctx, http.MethodGet, health, nil)
		res, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = res.Body.Close()
			// 返事が来ても、自分の子がもう止まっていれば、別のサーバーが答えている。
			if res.StatusCode == http.StatusOK && c.Alive() {
				return c, nil
			}
		}
		select {
		case <-c.exited:
			_ = logf.Close()
			return nil, fmt.Errorf("サーバーが起動の途中で止まりました（記録は %s）: %v", o.LogPath, c.exitErr)
		case <-wctx.Done():
			c.Stop()
			// 親の ctx（Ctrl+C など）で止まったのか、起動を待つ時間が切れたのかを分けて伝える。
			if ctx.Err() != nil {
				return nil, fmt.Errorf("止める合図で、サーバーの起動待ちを中断しました: %w", ctx.Err())
			}
			return nil, fmt.Errorf("サーバーが %v たっても起動しません（記録は %s）", startWait, o.LogPath)
		case <-time.After(healthPoll):
		}
	}
}

// PID は、子のサーバーのプロセスの番号。
func (c *Child) PID() int { return c.cmd.Process.Pid }

// Alive は、子のサーバーがまだ動いているか。
func (c *Child) Alive() bool {
	select {
	case <-c.exited:
		return false
	default:
		return true
	}
}

// Stop は、子のサーバーを止める。Windows は止める合図を送れないので、プロセスを終わらせる。
// 合図を送っても stopWait のうちに終わらなければ、プロセスを終わらせる（道具が止まったままにならないため）。
func (c *Child) Stop() {
	if c.Alive() {
		if runtime.GOOS == "windows" {
			_ = c.cmd.Process.Kill()
		} else {
			_ = c.cmd.Process.Signal(os.Interrupt)
			select {
			case <-c.exited:
			case <-time.After(stopWait):
				_ = c.cmd.Process.Kill()
			}
		}
		<-c.exited
	}
	_ = c.log.Close()
}

// MemoryBytes は、子のサーバーが今使っているメモリー（Windows はワーキングセット、ほかは RSS）。
func (c *Child) MemoryBytes(ctx context.Context) (int64, error) {
	pid := c.PID()
	if runtime.GOOS == "windows" {
		out, err := exec.CommandContext(ctx, "tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/FO", "CSV", "/NH").Output()
		if err != nil {
			return 0, err
		}
		return parseTasklistMemory(string(out))
	}
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			f := strings.Fields(line)
			if len(f) >= 2 {
				kb, err := strconv.ParseInt(f[1], 10, 64)
				return kb * 1024, err
			}
		}
	}
	return 0, fmt.Errorf("メモリーの量を読めません")
}

// parseTasklistMemory は、tasklist の CSV の 5 つ目（"12,345 K"）を、バイトにする。
func parseTasklistMemory(out string) (int64, error) {
	rec, err := csv.NewReader(strings.NewReader(strings.TrimSpace(out))).Read()
	if err != nil || len(rec) < 5 {
		return 0, fmt.Errorf("tasklist の返事を読めません: %q", out)
	}
	s := strings.TrimSpace(rec[4])
	s = strings.TrimSuffix(s, "K")
	s = strings.TrimSpace(strings.NewReplacer(",", "", ".", "", " ", "", " ", "").Replace(s))
	kb, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("tasklist のメモリーの量を読めません: %q", rec[4])
	}
	return kb * 1024, nil
}
