// bench は、RaiseChat の速さを測る道具（DB 設計書の「7. 速さの測り方」・要件定義書の Q-378〜Q-381）。
// 製品ではない。CI では動かさない。つなぐ DB の名前が _bench で終わらなければ、何もせずに止まる。
//
// 使い方（server フォルダーで。入れ物は docker compose --profile bench up -d db-bench redis-bench）：
//
//	go run ./cmd/bench -do seed -scale normal
//	go run ./cmd/bench -do s1,s2,s3,s4
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"maps"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/bench"
	"github.com/pirishiki/raisechat/server/internal/connurl"
	"github.com/pirishiki/raisechat/server/internal/db"
)

type options struct {
	dbURL, redisURL, out, bin, scale, do, senders, tabs, wsCounts, only string
	seed                                                                int64
	conns, procs, reacts, jitter                                        int
	delay, duration, hold                                               time.Duration
	listen                                                              string
}

func main() {
	var o options
	flag.StringVar(&o.dbURL, "db", "postgres://raisechat:raisechat-local@127.0.0.1:5435/raisechat_bench?sslmode=disable", "測る DB（名前は _bench で終わること）")
	flag.StringVar(&o.redisURL, "redis", "redis://127.0.0.1:6381/0", "測る Redis")
	flag.StringVar(&o.out, "out", "bench-results", "結果を書くフォルダー")
	flag.StringVar(&o.bin, "bin", filepath.Join(os.TempDir(), "raisechat-bench"), "組み立てたサーバーの exe を置くフォルダー")
	flag.StringVar(&o.scale, "scale", "normal", "種データの規模（normal＝50 人・max＝200 人）")
	flag.Int64Var(&o.seed, "seed", 1, "種データの形を決める数（同じなら同じ形）")
	flag.StringVar(&o.do, "do", "s1,s2,s3,s4", "やること（seed・s1〜s8 をカンマでつなぐ。s5＝返信の送信・s6＝リアクションが続く中の送信・s7＝一覧の波・s8＝つなぎ直しの波は既定に入れない。s2・s7・s8 は 1 つの種で 1 回だけ・1 回の実行に 1 つだけ＝Q-572）")
	flag.IntVar(&o.reacts, "reacts", 10, "S6 の、全体で 1 秒に打つリアクションの回数")
	flag.IntVar(&o.jitter, "jitter", 200, "S2・S7・S8 で、知らせを受けてから画面の部品が読み直すまでずらす幅（整数の ms。200 なら会話の列 0〜99・未読 100〜199・ほか 0〜199＝画面と同じ。0 でずらさない＝直す前の形。0 か 2〜1000。Q-454・Q-584）")
	flag.StringVar(&o.senders, "senders", "1,10,50", "S1 の送る人の数")
	flag.StringVar(&o.tabs, "tabs", "3", "S2・S7・S8 の 1 人のタブの数（1 つだけ。1 タブと 3 タブをくらべるときは、種をまき直して 2 回動かす。Q-572）")
	flag.StringVar(&o.wsCounts, "ws", "50,200,600", "S4 の /ws の本数")
	flag.StringVar(&o.only, "only", "", "S3 で、名前にこの文字を含む受け口だけを測る")
	flag.IntVar(&o.conns, "conns", db.DefaultMaxConns, "サーバーの DB の接続の数（既定はサーバーの既定と同じ。Q-389・Q-398）")
	flag.IntVar(&o.procs, "procs", 1, "サーバーの GOMAXPROCS（本番に寄せるなら 1）")
	flag.DurationVar(&o.delay, "delay", 0, "DB・Redis までの片道の遅れ（例：1ms・5ms）")
	flag.DurationVar(&o.duration, "duration", 30*time.Second, "S1・S2・S5〜S8 の長さ")
	flag.DurationVar(&o.hold, "hold", 30*time.Second, "S4 で線を保つ長さ")
	flag.StringVar(&o.listen, "listen", "127.0.0.1:8095", "子のサーバーの待ち受け")
	flag.Parse()
	// 道具自身の DB の接続が、シェルの PG… で黙って変わらないよう、最初に消す（DB 設計書の 7.2）。
	if gone := bench.UnsetPGEnv(); len(gone) > 0 {
		fmt.Fprintln(os.Stderr, "シェルの次の値は使いません:", strings.Join(gone, " "))
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, o); err != nil {
		fmt.Fprintln(os.Stderr, "止めます:", err)
		os.Exit(1)
	}
}

// knownSteps は、-do に書ける手順の名前。
var knownSteps = map[string]bool{"seed": true, "s1": true, "s2": true, "s3": true, "s4": true, "s5": true, "s6": true, "s7": true, "s8": true}

// seedFile は、種まきの結果のファイル（seed.json）の中身。条件をそろえて比べるため、規模と種の数も書く。
type seedFile struct {
	Scale  string       `json:"scale"`
	Seed   int64        `json:"seed"`
	Seeded bench.Seeded `json:"seeded"`
}

// validate は、DB に触る前に、全部の指定を確かめる（まちがった指定で、黙って何もしない・消してから止まる、をなくす）。
func validate(o options) (map[string]bool, error) {
	// 守り（7.2）：名前が _bench で終わらない DB と、測る専用でない入れ物には、何もしない。
	if err := bench.CheckName(o.dbURL); err != nil {
		return nil, err
	}
	if err := bench.CheckContainers(o.dbURL, o.redisURL); err != nil {
		return nil, err
	}
	steps := map[string]bool{}
	var list []string
	for _, s := range strings.Split(o.do, ",") {
		s = strings.TrimSpace(s)
		if !knownSteps[s] {
			return nil, fmt.Errorf("-do に知らない手順 %q があります（seed・s1〜s8 をカンマでつなぐ）", s)
		}
		steps[s] = true
		list = append(list, s)
	}
	// 種の既読を書きかえる回（s2・s7・s8）は、1 回の実行で 1 つだけ（表 H・Q-572）。
	if err := bench.CheckWaveDo(list); err != nil {
		return nil, err
	}
	if o.scale != "normal" && o.scale != "max" {
		return nil, fmt.Errorf("-scale は normal か max にしてください（%q）", o.scale)
	}
	for _, f := range []struct{ name, v string }{{"-senders", o.senders}, {"-tabs", o.tabs}, {"-ws", o.wsCounts}} {
		if _, err := ints(f.v); err != nil {
			return nil, fmt.Errorf("%s: %w", f.name, err)
		}
	}
	// -tabs に 2 つ以上の数があると、2 回目が使った種を測る（表 H・Q-572）。s2・s7・s8 を測らないときも確かめる
	// （-reacts と同じく、あとで足したときに初めて知ることがないように）。
	if tabs, _ := ints(o.tabs); len(tabs) != 1 {
		return nil, fmt.Errorf("-tabs は 1 つの数にしてください（%q。1 タブと 3 タブをくらべるときは、種をまき直して 2 回動かす。Q-572）", o.tabs)
	}
	if o.conns <= 0 || o.procs <= 0 {
		return nil, errors.New("-conns と -procs は 1 以上にしてください")
	}
	// S6 の打つ回数は、S6 を測らないときも確かめる（打ちまちがいを、あとで s6 を足したときに初めて知ることがないように）。
	if o.reacts <= 0 {
		return nil, errors.New("-reacts は 1 以上にしてください")
	}
	// S2 のずらす幅も、S2 を測らないときも確かめる（-reacts と同じ理由）。決まりは S2 と同じ関数（0 か 2〜1000）。
	if err := bench.CheckUnreadJitterMs(o.jitter); err != nil {
		return nil, fmt.Errorf("-jitter: %w", err)
	}
	if o.delay < 0 || o.duration <= bench.MinDuration || o.hold <= 0 {
		return nil, fmt.Errorf("-delay は 0 以上、-duration は %v より長く、-hold は 0 より長くしてください（短いと、全部が温まりになり 0 件の結果になる）", bench.MinDuration)
	}
	// -only の打ちまちがいは、種まき・S1 を測り終えたあとの S3 で初めて分かると時間が無駄になるので、先に当てる。
	if err := bench.CheckOnly(o.only); err != nil {
		return nil, err
	}
	// 子のサーバーは COOKIE_SECURE=false で、種の札が使える。手元の機械の外から入れないよう、待ち受けは手元だけ。
	if err := bench.CheckLocalListen(o.listen); err != nil {
		return nil, err
	}
	return steps, nil
}

func run(ctx context.Context, o options) error {
	steps, err := validate(o)
	if err != nil {
		return err
	}
	// 2 本目の道具が同じ入れ物で同時に動くと、種まきの作り直しがもう一方の回を切り、数も混ざる。
	// 入れ物の管理用の DB で鍵を取り、取れなければ止まる（鍵は、道具が終わる・落ちると外れる）。
	unlock, err := lockRun(ctx, o.dbURL)
	if err != nil {
		return err
	}
	defer unlock()

	seedPath := filepath.Join(o.out, "seed.json")
	if steps["seed"] {
		if err := doSeed(ctx, o, seedPath); err != nil {
			return err
		}
	}
	if !needsMeasure(steps) {
		return nil
	}
	b, err := os.ReadFile(seedPath)
	if err != nil {
		return fmt.Errorf("種まきの結果 %s を読めません（先に -do seed を動かす）: %w", seedPath, err)
	}
	var sf seedFile
	if err := json.Unmarshal(b, &sf); err != nil || len(sf.Seeded.People) == 0 || len(sf.Seeded.Channels) == 0 {
		return fmt.Errorf("種まきの結果 %s の形が合いません（-do seed でまき直す）", seedPath)
	}
	// seed.json が、いまの DB の種と同じかを確かめる（別の回の seed.json で、ない人の札を打たないため）。
	if err := checkSeedMatches(ctx, o.dbURL, sf.Seeded); err != nil {
		return err
	}
	// 種の既読を書きかえる回（s2・s7・s8）は、まだ使っていない種でだけ測る（表 H・K13）。
	if wave := waveStep(steps); wave != "" {
		if err := bench.CheckSeedUnused(o.out); err != nil {
			return err
		}
	}
	// 送る人の数を使う手順（S1・S5・S6）は、種の人数より多くは選べない（測る前に断る。L-65 で S5・S6 を足した）。
	if steps["s1"] || steps["s5"] || steps["s6"] {
		senders, _ := ints(o.senders)
		for _, k := range senders {
			if k > len(sf.Seeded.People) {
				return fmt.Errorf("-senders の %d が、種の人数 %d より多い（-scale max でまくか、数を減らす）", k, len(sf.Seeded.People))
			}
		}
	}
	return measure(ctx, o, sf, steps)
}

// lockRun は、測る入れ物の管理用の DB（postgres）で、道具 1 本だけが取れる鍵を取る。
func lockRun(ctx context.Context, dbURL string) (func(), error) {
	pool, err := db.Open(ctx, adminURL(dbURL))
	if err != nil {
		return nil, fmt.Errorf("DB の入れ物につなげません: %w", err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		pool.Close()
		return nil, err
	}
	var got bool
	// 鍵の番号は、この道具だけが使う決まった数（ほかの仕組みは advisory lock を使っていない）。
	if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock($1)`, benchLockKey).Scan(&got); err != nil || !got {
		conn.Release()
		pool.Close()
		if err != nil {
			return nil, err
		}
		return nil, errors.New("ほかの測る道具が、同じ入れ物で動いています（終わってからもう一度）")
	}
	return func() {
		// つなぎを閉じれば鍵も外れる。止める合図のあとでも外せるよう、合図から切り離す。
		_, _ = conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock($1)`, benchLockKey)
		conn.Release()
		pool.Close()
	}, nil
}

// benchLockKey は、lockRun の鍵の番号。
const benchLockKey = 1919_0001

// adminURL は、同じ入れ物の管理用の DB（postgres）へのつなぎ先。名前の守り（CheckName）で、後ろの部分で
// 名前を変える書き方は断ってあるので、道を替えるだけでよい。
func adminURL(dbURL string) string {
	u, err := url.Parse(dbURL)
	if err != nil {
		return dbURL
	}
	admin := *u
	admin.Path = "/postgres"
	return admin.String()
}

// checkSeedMatches は、seed.json の大きいチャンネル（そのワークスペースの）と人が、いまの DB にあるかを確かめる
// （ワークスペースの表は membership の部品の外で読まない決まり＝Q-273 なので、会話の表で見る）。
func checkSeedMatches(ctx context.Context, dbURL string, s bench.Seeded) error {
	pool, err := db.Open(ctx, dbURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	return bench.CheckSeeded(ctx, pool, s)
}

// doSeed は、測る DB を作り直し、最新の版まで上げてから、種をまく（7.2・7.3）。
func doSeed(ctx context.Context, o options, seedPath string) error {
	// 作り直す前に、前の seed.json を消す。種まきが途中で止まっても、古い seed.json で測らないように。
	if err := os.Remove(seedPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("前の seed.json を消せません: %w", err)
	}
	if err := recreate(ctx, o.dbURL); err != nil {
		return err
	}
	pool, err := db.Open(ctx, o.dbURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := db.Migrate(ctx, pool); err != nil {
		return err
	}
	scale := bench.Normal
	if o.scale == "max" {
		scale = bench.Max
	}
	began := time.Now()
	seeded, err := bench.Seed(ctx, pool, bench.Plan(scale, o.seed))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(o.out, 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(seedFile{Scale: o.scale, Seed: o.seed, Seeded: seeded}, "", "  ")
	if err != nil {
		return err
	}
	fmt.Printf("種まきが終わりました（%s・%d 人・%v）\n", o.scale, len(seeded.People), time.Since(began).Round(time.Second))
	return os.WriteFile(seedPath, b, 0o600)
}

// recreate は、測る DB を消して作り直す。消すのは _bench で終わる名前だけ（守りをもう一度通す）。
func recreate(ctx context.Context, dbURL string) error {
	if err := bench.CheckName(dbURL); err != nil {
		return err
	}
	u, err := url.Parse(dbURL)
	if err != nil {
		return connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前")
	}
	name := strings.TrimPrefix(u.Path, "/")
	// つなぎは製品と同じ入り口（db.Open）で作る。テストの見張り（sqlwatch・Q-273）を付ける決まりの検査
	// （membership の TestNoDirectMembershipSQL）に、道具も合わせるため。
	conn, err := db.Open(ctx, adminURL(dbURL))
	if err != nil {
		return fmt.Errorf("DB の入れ物につなげません: %w", err)
	}
	defer conn.Close()
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := conn.Exec(ctx, "DROP DATABASE IF EXISTS "+ident+" WITH (FORCE)"); err != nil {
		return fmt.Errorf("測る DB を消せません: %w", err)
	}
	if _, err := conn.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		return fmt.Errorf("測る DB を作れません: %w", err)
	}
	return nil
}

// measure は、子のサーバーを起動して、決めた回を順に測る。回ごとに結果のフォルダーを作る。
func measure(ctx context.Context, o options, sf seedFile, steps map[string]bool) error {
	serverDir, err := os.Getwd()
	if err != nil {
		return err
	}
	exe, buildNote, err := bench.BuildServer(ctx, serverDir, o.bin)
	if err != nil {
		return err
	}
	stamp := time.Now().Format("20060102-150405")
	runDir := filepath.Join(o.out, stamp)
	logPath := filepath.Join(runDir, "server.log")
	if err := os.MkdirAll(runDir, 0o755); err != nil {
		return err
	}

	// DB・Redis の前に、遅らせる中継を挟む（遅れが 0 でも挟み、条件をそろえる）。
	dbAddr, redisAddr, err := hosts(o.dbURL, o.redisURL)
	if err != nil {
		return err
	}
	dbProxy, err := bench.NewDelayProxy("127.0.0.1:0", dbAddr, o.delay, bench.SleepWait)
	if err != nil {
		return err
	}
	defer func() { _ = dbProxy.Close() }()
	redisProxy, err := bench.NewDelayProxy("127.0.0.1:0", redisAddr, o.delay, bench.SleepWait)
	if err != nil {
		return err
	}
	defer func() { _ = redisProxy.Close() }()

	child, err := bench.StartServer(ctx, bench.ServerOptions{
		Exe: exe, DatabaseURL: swapHost(o.dbURL, dbProxy.Addr()), RedisURL: swapHost(o.redisURL, redisProxy.Addr()),
		Listen: o.listen, PoolConns: o.conns, Procs: o.procs, LogPath: logPath,
	})
	if err != nil {
		return err
	}
	defer child.Stop()
	childStarted := time.Now()

	// 道具のつなぎには名前を付け、DB の様子・鍵の見張りから除く（子のサーバーのつなぎは変えない＝7.1。V12）。
	toolURL, err := bench.ToolDBURL(o.dbURL)
	if err != nil {
		return err
	}
	pool, err := db.Open(ctx, toolURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	env := bench.Env{Client: bench.NewClient("http://" + o.listen), Seed: sf.Seeded, Pool: pool, Child: child, LogPath: logPath}

	// 条件（7.5）：毎回同じ条件かを見られるように、規模・種・コミット・その回の前の DB の中身も書く。
	base := map[string]string{
		"規模": sf.Scale, "種の数": strconv.FormatInt(sf.Seed, 10), "種の人数": strconv.Itoa(len(sf.Seeded.People)),
		"DB の接続": strconv.Itoa(o.conns), "GOMAXPROCS": strconv.Itoa(o.procs), "道具の GOMAXPROCS": strconv.Itoa(runtime.GOMAXPROCS(0)),
		"片道の遅れ": o.delay.String(), "Go の版": runtime.Version(), "この PC の CPU": strconv.Itoa(runtime.NumCPU()),
		"コミット": commitID(ctx), "サーバーの作り": buildNote,
		"片づけ": "添付の片づけ（1 分ごと）は、どの回とも重なる（本番と同じ）。ほかの片づけは子の起動の直後に 1 回",
	}
	// do は、1 回を測って書く。測る前に、大きいチャンネルの人数と通し番号を読んで条件に足す
	// （前の回が人やメッセージを足していくので、くらべる回どうしの中身のちがいが分かるように）。
	// stepCtx は、1 回分の合図。止める合図（Ctrl+C）か、子のサーバーが止まったら終わる（7.5：新しく打つのをやめ、
	// 打っている途中のものを待ってから、途中の印をつけて書く）。
	stepCtx := func(parent context.Context) (context.Context, context.CancelFunc) {
		c, cancel := context.WithCancel(parent)
		go func() {
			defer cancel()
			for c.Err() == nil {
				if !child.Alive() {
					return
				}
				bench.SleepWait(c, childPoll)
			}
		}()
		return c, cancel
	}
	do := func(name string, f func(context.Context) (bench.Result, error)) error {
		conds := maps.Clone(base)
		var members, lastSeq int64
		if err := pool.QueryRow(ctx,
			`SELECT (SELECT count(*) FROM conversation_members WHERE conversation_id = $1), (SELECT last_seq FROM conversations WHERE id = $1)`,
			sf.Seeded.Channels[0]).Scan(&members, &lastSeq); err == nil {
			conds["大きいチャンネルの人数（測る前）"] = strconv.FormatInt(members, 10)
			conds["大きいチャンネルの通し番号（測る前）"] = strconv.FormatInt(lastSeq, 10)
		} else {
			conds["大きいチャンネルの人数（測る前）"] = "読めませんでした: " + err.Error()
			conds["大きいチャンネルの通し番号（測る前）"] = "読めませんでした"
		}
		started := time.Now()
		sctx, stopStep := stepCtx(ctx)
		r, err := f(sctx)
		stopStep()
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		r.Started, r.Finished = started, time.Now()
		addStepConds(conds, name, o)
		r.Conditions = conds
		// 場面の一覧の C「定期的な処理と重なる」：子のサーバーの片づけは、起動の直後に 1 回ずつ動き、
		// 添付の片づけは 1 分ごと（本番と同じなので、どの回とも重なる）、ほかは 1 時間ごと・24 時間ごと。
		// 子の起動から 1 時間をまたいだ回には、印をつける（成功した片づけは記録に何も書かないので、時間で見る）。
		if r.Finished.Sub(childStarted) >= hourlyCleanup {
			r.Conditions["1 時間ごとの片づけと重なったかもしれない"] = "はい"
		}
		if !child.Alive() {
			r.Partial = true
			r.Name += "（サーバーが途中で止まった）"
		}
		dir := filepath.Join(runDir, name)
		if err := r.Write(dir); err != nil {
			return err
		}
		fmt.Printf("%s を書きました：%s\n", r.Name, filepath.Join(dir, "summary.md"))
		return nil
	}

	senders, _ := ints(o.senders)
	tabs, _ := ints(o.tabs)
	wsCounts, _ := ints(o.wsCounts)
	type step struct {
		name string
		f    func(context.Context) (bench.Result, error)
	}
	var list []step
	if steps["s1"] {
		for _, k := range senders {
			list = append(list, step{fmt.Sprintf("s1-senders%d", k), func(c context.Context) (bench.Result, error) { return bench.S1(c, env, k, o.duration) }})
		}
	}
	if steps["s5"] {
		for _, k := range senders {
			list = append(list, step{fmt.Sprintf("s5-reply-senders%d", k), func(c context.Context) (bench.Result, error) { return bench.S5(c, env, k, o.duration) }})
		}
	}
	if steps["s6"] {
		for _, k := range senders {
			list = append(list, step{fmt.Sprintf("s6-react%d-senders%d", o.reacts, k), func(c context.Context) (bench.Result, error) { return bench.S6(c, env, k, o.reacts, o.duration) }})
		}
	}
	if steps["s3"] {
		list = append(list, step{"s3-endpoints", func(c context.Context) (bench.Result, error) { return bench.S3(c, env, o.only) }})
	}
	if steps["s4"] {
		for _, n := range wsCounts {
			list = append(list, step{fmt.Sprintf("s4-ws%d", n), func(c context.Context) (bench.Result, error) { return bench.S4(c, env, n, o.hold) }})
		}
	}
	// 種の既読を書きかえる回は、書いた順にかかわらず、ほかの回を全部測ったあと（表 H・Q-572）。-tabs は 1 つだけ（validate）。
	waves := map[string]func(context.Context, bench.Env, int, time.Duration, int) (bench.Result, error){"s2": bench.S2, "s7": bench.S7, "s8": bench.S8}
	if wave := waveStep(steps); wave != "" {
		run, t := waves[wave], tabs[0]
		list = append(list, step{fmt.Sprintf("%s-tabs%d", wave, t), func(c context.Context) (bench.Result, error) {
			// 種を書きかえ始める前に「使った」と書く（途中で止めた・落ちたときも、使った種で測り直さないように。表 H）。
			if err := bench.MarkSeedUsed(o.out, wave); err != nil {
				return bench.Result{}, err
			}
			return run(c, env, t, o.duration, o.jitter)
		}})
	}
	for _, s := range list {
		if err := do(s.name, s.f); err != nil {
			return err
		}
		if ctx.Err() != nil {
			return nil
		}
		if !child.Alive() {
			return fmt.Errorf("子のサーバーが止まったので、あとの回は測りません（記録は %s）", logPath)
		}
	}
	return nil
}

// childPoll は、子のサーバーが動いているかを見る間隔。
const childPoll = 500 * time.Millisecond

// commitID は、測った道具とサーバーのコミット（変更が残っていれば「＋変更あり」）。読めなければ「不明」。
func commitID(ctx context.Context) string {
	out, err := exec.CommandContext(ctx, "git", "rev-parse", "--short", "HEAD").Output()
	if err != nil {
		return "不明"
	}
	id := strings.TrimSpace(string(out))
	if st, err := exec.CommandContext(ctx, "git", "status", "--porcelain").Output(); err == nil && len(strings.TrimSpace(string(st))) > 0 {
		id += "＋変更あり"
	}
	return id
}

// hourlyCleanup は、子のサーバーの 1 時間ごとの片づけの間隔（message の unsentCleanupInterval・
// auth の cleanupRetryInterval と同じ 1 時間）。
const hourlyCleanup = time.Hour

func hosts(dbURL, redisURL string) (string, string, error) {
	d, err := url.Parse(dbURL)
	if err != nil {
		return "", "", connurl.Unreadable("DATABASE_URL", "postgres://利用者:パスワード@場所:ポート/名前")
	}
	r, err := url.Parse(redisURL)
	if err != nil {
		return "", "", connurl.Unreadable("REDIS_URL", "redis://利用者:パスワード@場所:ポート/番号")
	}
	if _, _, err := net.SplitHostPort(d.Host); err != nil {
		return "", "", errors.New("DB のつなぎ先には、ポートの番号まで書いてください")
	}
	if _, _, err := net.SplitHostPort(r.Host); err != nil {
		return "", "", errors.New("Redis のつなぎ先には、ポートの番号まで書いてください")
	}
	return d.Host, r.Host, nil
}

// swapHost は、つなぎ先の host:port を、中継の所に置き換える。
func swapHost(raw, hostport string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	u.Host = hostport
	return u.String()
}

// ints は、カンマでつないだ 1 以上の数を読む。読めないもの・0 以下があればエラー（黙って飛ばさない）。
func ints(s string) ([]int, error) {
	var out []int
	for _, f := range strings.Split(s, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(f))
		if err != nil || n <= 0 {
			return nil, fmt.Errorf("%q は 1 以上の数ではありません", f)
		}
		out = append(out, n)
	}
	return out, nil
}

// needsMeasure は、種まきのほかに、子のサーバーを起動して測る手順が入っているか。
// knownSteps の seed 以外の全部を見る（手順を足したときに、ここを直し忘れて「測らずに黙って終わる」ことがないように。
// 前は s1〜s4 だけを見ていて、-do s5,s6 が種まきだけで終わった。L-65）。
func needsMeasure(steps map[string]bool) bool {
	for s := range knownSteps {
		if s != "seed" && steps[s] {
			return true
		}
	}
	return false
}

// addStepConds は、回ごとに足す条件（DB 設計書 7.7 の表 3 の最後の行）。S2・S7・S8 の回（名前が s2-・s7-・s8- で始まる）だけ、
// ずらす幅を書く（0 と 200 をあとで見分けるため。Q-454。S7・S8 も同じ画面のまねを使う＝L-70）。未読だけをずらしていた前の結果（「未読の揺らし（ms）」）と見分けるため、名前を変えた。r.Conditions は main がまとめて入れるので、回の中では書かない。
func addStepConds(conds map[string]string, name string, o options) {
	if strings.HasPrefix(name, "s2-") || strings.HasPrefix(name, "s7-") || strings.HasPrefix(name, "s8-") {
		conds["画面の読み直しの揺らし（ms）"] = strconv.Itoa(o.jitter)
	}
}

// waveStep は、-do に入っている、種の既読を書きかえる回（s2・s7・s8）の名前（なければ空。validate で 1 つだけにしてある）。
func waveStep(steps map[string]bool) string {
	for _, w := range []string{"s2", "s7", "s8"} {
		if steps[w] {
			return w
		}
	}
	return ""
}
