package bench

import (
	"context"
	"encoding/csv"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// ServerOptions は、子のサーバーの起動の設定（DB 設計書の 7.1）。
type ServerOptions struct {
	Exe         string // 組み立てたサーバーの exe
	DatabaseURL string // DB のつなぎ先（中継を挟むなら中継の所）
	RedisURL    string
	Listen      string // 例：127.0.0.1:8095
	PoolConns   int    // DB の接続の数（本番に寄せるなら 4）
	Procs       int    // GOMAXPROCS（本番に寄せるなら 1）
	LogPath     string // サーバーの記録の書き先
	ExtraEnv    []string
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

// BuildServer は、server/cmd/server を組み立てて exe の道を返す（dir に置く）。
// serverDir は server フォルダー（go.mod のある所）。
func BuildServer(ctx context.Context, serverDir, dir string) (string, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	name := "raisechat-server"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	exe := filepath.Join(dir, name)
	cmd := exec.CommandContext(ctx, "go", "build", "-o", exe, "./cmd/server")
	cmd.Dir = serverDir
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("サーバーを組み立てられません: %w\n%s", err, out)
	}
	return exe, nil
}

// withPoolConns は、DB のつなぎ先に pool_max_conns を足す（前からあれば置き換える）。
func withPoolConns(databaseURL string, n int) (string, error) {
	u, err := url.Parse(databaseURL)
	if err != nil {
		return "", err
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
	cmd.Env = append(os.Environ(),
		"DATABASE_URL="+dbURL,
		"REDIS_URL="+o.RedisURL,
		"LISTEN_ADDR="+o.Listen,
		"COOKIE_SECURE=false",
		"GOMAXPROCS="+strconv.Itoa(o.Procs),
	)
	cmd.Env = append(cmd.Env, o.ExtraEnv...)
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
