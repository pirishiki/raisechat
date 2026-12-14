package auth

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/redisconn"
	"github.com/pirishiki/raisechat/server/internal/testredis"
)

// このファイルは、ログインを間違えた回数の置き場を Redis にしたあとの「Redis 特有の場面」のテスト。
// 根拠は、機能定義書 F-02、DB 設計書 3.1、要件定義書 Q-51・Q-52・Q-53。

// 擬似的な「届かない」を作る部品（redis.Hook）。スイッチが入っている間だけ、命令がエラーになる。
type switchHook struct {
	down      atomic.Bool // true の間は、すべての命令が届かない
	failEval  atomic.Bool // true の間は、台本（EVAL・EVALSHA）だけが届かない
	downAfter atomic.Bool // true なら、記録を読んだ（HGETALL が成功した）直後に down を入れる
}

var errSwitchDown = errors.New("擬似的に Redis へ届かない")

func (h *switchHook) DialHook(next redis.DialHook) redis.DialHook {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if h.down.Load() {
			return nil, errSwitchDown
		}
		return next(ctx, network, addr)
	}
}

func (h *switchHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		name := cmd.Name()
		if h.down.Load() || (h.failEval.Load() && (name == "eval" || name == "evalsha")) {
			return errSwitchDown
		}
		err := next(ctx, cmd)
		// 「記録を読んだあと、書く前に届かなくなる」場面を作る。
		if err == nil && name == "hgetall" && h.downAfter.Load() {
			h.down.Store(true)
		}
		return err
	}
}

func (h *switchHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return func(ctx context.Context, cmds []redis.Cmder) error {
		if h.down.Load() {
			return errSwitchDown
		}
		return next(ctx, cmds)
	}
}

// newHookedService は、普通の Service に、スイッチつきの部品を付けて返す。
func newHookedService(t *testing.T) (*Service, *switchHook, *pgxpool.Pool) {
	t.Helper()
	svc, _, pool := newTestService(t)
	h := &switchHook{}
	svc.failures.rdb.AddHook(h)
	return svc, h, pool
}

// newDeadService は、同じ DB につないだまま、止まっている Redis（誰も待ち受けていないポート）を使う Service を返す。
func newDeadService(t *testing.T, pool *pgxpool.Pool) *Service {
	t.Helper()
	rdb, err := redisconn.Open("redis://127.0.0.1:1/1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	svc, err := NewService(pool, NewFailureStore(rdb, "test:dead:"), testParams, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

// sessionCount は、そのユーザー ID のログインの札（sessions の行）の数を返す。
func sessionCount(t *testing.T, pool *pgxpool.Pool, loginID string) int {
	t.Helper()
	var n int
	err := pool.QueryRow(context.Background(),
		`SELECT count(*) FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.login_id = $1`, loginID).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func wantUnavailable(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrLoginUnavailable) {
		t.Fatalf("ErrLoginUnavailable になりません: err = %v", err)
	}
}

func turnExists(t *testing.T, svc *Service, loginID string) bool {
	t.Helper()
	n, err := svc.failures.rdb.Exists(context.Background(), svc.failures.turnKey(loginID)).Result()
	if err != nil {
		t.Fatal(err)
	}
	return n > 0
}

// 場面 11：Redis が止まっている → Login は ErrLoginUnavailable。正しいパスワードでも間違ったパスワードでも同じ。
func TestScene11RedisDownLoginUnavailable(t *testing.T) {
	live, _, pool := newTestService(t)
	id := newID(t)
	mustSignup(t, live, id)
	dead := newDeadService(t, pool)

	_, _, err := dead.Login(context.Background(), id, goodPassword, "")
	wantUnavailable(t, err)
	_, _, err = dead.Login(context.Background(), id, "chigau-aikotoba", "")
	wantUnavailable(t, err)
}

// 場面 12：Redis が止まっているとき、パスワードの計算をしない。ログインの札（sessions の行）も作らない。
func TestScene12RedisDownNoVerifyNoSession(t *testing.T) {
	live, _, pool := newTestService(t)
	id := newID(t)
	mustSignup(t, live, id)
	dead := newDeadService(t, pool)

	before := sessionCount(t, pool, id)
	_, _, err := dead.Login(context.Background(), id, goodPassword, "")
	wantUnavailable(t, err)
	if n := dead.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしています: %d 回", n)
	}
	if after := sessionCount(t, pool, id); after != before {
		t.Errorf("札の数が増えました: %d -> %d", before, after)
	}
}

// 場面 13：Redis が止まっていても、もうログインしている人の Authenticate・Logout は動く。
func TestScene13RedisDownAuthenticateLogout(t *testing.T) {
	live, _, pool := newTestService(t)
	id := newID(t)
	user, session := mustSignup(t, live, id)
	dead := newDeadService(t, pool)
	ctx := context.Background()

	got, _, err := dead.Authenticate(ctx, session.Token)
	if err != nil {
		t.Fatalf("Redis が止まっていると Authenticate できません: %v", err)
	}
	if got != user {
		t.Errorf("user = %+v、ほしいのは %+v", got, user)
	}
	if err := dead.Logout(ctx, session.Token); err != nil {
		t.Fatalf("Redis が止まっていると Logout できません: %v", err)
	}
	if _, _, err := dead.Authenticate(ctx, session.Token); !errors.Is(err, ErrNoSession) {
		t.Errorf("ログアウトのあと、札が使えます: err = %v", err)
	}
}

// 場面 14：Redis が止まっていても、Signup はでき、ログインした状態になる。
func TestScene14RedisDownSignup(t *testing.T) {
	_, _, pool := newTestService(t)
	dead := newDeadService(t, pool)
	id := newID(t)

	user, session, err := dead.Signup(context.Background(), SignupInput{LoginID: id, Password: goodPassword, DisplayName: "太郎"})
	if err != nil {
		t.Fatalf("Redis が止まっていると登録できません: %v", err)
	}
	got, _, err := dead.Authenticate(context.Background(), session.Token)
	if err != nil || got != user {
		t.Errorf("登録のあと、ログインした状態になっていません: user = %+v, err = %v", got, err)
	}
}

// 場面 15：返事をしない Redis → 数秒のうちに ErrLoginUnavailable で帰る（上限は 15 秒で見る）。
func TestScene15RedisSilentLoginReturnsSoon(t *testing.T) {
	live, _, pool := newTestService(t)
	id := newID(t)
	mustSignup(t, live, id)

	// 受けるだけで、何も返さない待ち受け。
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	})

	rdb, err := redisconn.Open("redis://" + ln.Addr().String() + "/1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	svc, err := NewService(pool, NewFailureStore(rdb, "test:silent:"), testParams, time.Now)
	if err != nil {
		t.Fatal(err)
	}

	start := time.Now()
	_, _, err = svc.Login(context.Background(), id, goodPassword, "")
	elapsed := time.Since(start)
	wantUnavailable(t, err)
	if elapsed > 15*time.Second {
		t.Errorf("返事をしない Redis を待ちすぎです: %v", elapsed)
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしています: %d 回", n)
	}
}

// 場面 17：届かなかった Redis がまた届くようになる → Service を作り直さずに、次の Login が通る。
func TestScene17RedisRecovers(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	hook.down.Store(true)
	_, _, err := svc.Login(context.Background(), id, goodPassword, "")
	wantUnavailable(t, err)

	hook.down.Store(false)
	if _, _, err := svc.Login(context.Background(), id, goodPassword, ""); err != nil {
		t.Fatalf("Redis が戻っても、次のログインが通りません: %v", err)
	}
}

// 場面 18：記録を読んだあと、書く前に届かなくなる。
// 正しいパスワード：ErrLoginUnavailable で、sessions の行は増えない。
func TestScene18DownAfterReadCorrectPassword(t *testing.T) {
	svc, hook, pool := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)
	before := sessionCount(t, pool, id)

	hook.downAfter.Store(true)
	_, _, err := svc.Login(context.Background(), id, goodPassword, "")
	wantUnavailable(t, err)
	if after := sessionCount(t, pool, id); after != before {
		t.Errorf("札の数が増えました: %d -> %d", before, after)
	}
}

// 場面 18：違うパスワード → ErrInvalidCredentials ではなく ErrLoginUnavailable。
func TestScene18DownAfterReadWrongPassword(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	hook.downAfter.Store(true)
	err := failLogin(svc, id)
	if errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("書けなかったのに「違います」と答えています（間違いの数が数えられていないのに）: %v", err)
	}
	wantUnavailable(t, err)

	// Redis が戻ったあと、間違いが数えられたことになっていない（記録がない）。
	hook.down.Store(false)
	hook.downAfter.Store(false)
	if _, exists := readFailure(t, svc, id); exists {
		t.Error("書けなかったはずの記録が残っています")
	}
}

// 順番の札 A：ほかの処理が同じ ID の札を持っている間、Login は待つ。札が返ると進む。
func TestTurnAWaitsWhileHeld(t *testing.T) {
	svc, _, pool := newTestService(t)
	svc.failures.turnWait = 5 * time.Second
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, id, goodPassword, "")
		done <- err
	}()

	select {
	case err := <-done:
		t.Fatalf("札が返る前に Login が進みました: err = %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	// 待っている間は、パスワードの計算もしていない（遅い機械で、たまたま終わっていないだけ、ではないことを見る）。
	if n := svc.verifyCount.Load(); n != 0 {
		t.Fatalf("札が返る前に、パスワードの計算をしています: %d 回", n)
	}
	turn.release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("札が返ったあとの Login が通りません: %v", err)
		}
	case <-time.After(4 * time.Second):
		// 次に揺れたときに原因を分けられるよう、札の持ち主・パスワードの計算の回数・ログインの札（sessions）の数を出す
		// （2026-12-13 に CI で 1 回落ちた）。
		//   札がテストのまま：札を返す処理が失敗した（返し直しも届かなかった）。
		//   札が Login：Login が札を取ったあと（パスワードの計算・DB）で遅い。
		//   札がなし・計算 0 回：札を取り直す前で遅い。
		//   札がなし・計算 1 回・sessions 0：Login が記録を消して札を返したあと、sessions を入れる DB で遅い。
		t.Fatalf("札が返ったのに、Login が進みません（札の持ち主：%s、パスワードの計算：%d 回、sessions：%d 行）",
			turnOwner(t, svc, id, turn.token), svc.verifyCount.Load(), sessionCount(t, pool, id))
	}
}

// turnOwner は、その ID の順番の札を今だれが持っているかを、テストの失敗の知らせ用の言葉で返す。
func turnOwner(t *testing.T, svc *Service, loginID, testToken string) string {
	t.Helper()
	got, err := svc.failures.rdb.Get(context.Background(), svc.failures.turnKey(loginID)).Result()
	switch {
	case errors.Is(err, redis.Nil):
		return "なし"
	case err != nil:
		return "読めない（" + err.Error() + "）"
	case got == testToken:
		return "テストのまま"
	default:
		return "Login"
	}
}

// 順番の札 A2：札を返す処理が 1 回届かなかった（混雑・つなぎ直しの瞬間）。少し待って返し直すので、
// 同じ ID のログインは、札の期限（30 秒）まで待たされずに進む（DB 設計書「3.1 Redis に置くもの」の「札を返せなかったとき」）。
func TestTurnA2ReleaseRetriesAfterFailure(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	svc.failures.turnWait = 3 * time.Second
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	// 札を返す台本だけが届かない瞬間に返す。
	hook.failEval.Store(true)
	turn.release()
	if !turnExists(t, svc, id) {
		t.Fatal("台本が届かないのに、札が消えています（失敗を作れていない）")
	}
	// すぐに届くようになる（最初の返し直しより前）。
	time.Sleep(30 * time.Millisecond)
	hook.failEval.Store(false)

	start := time.Now()
	if _, _, err := svc.Login(ctx, id, goodPassword, ""); err != nil {
		t.Fatalf("札を返し直さず、Login が札を取れませんでした（%v 待った）: %v", time.Since(start), err)
	}
	if waited := time.Since(start); waited > 2*time.Second {
		t.Errorf("Login が %v 待たされました（返し直しは 0.1 秒後のはず）", waited)
	}
}

// 順番の札 A3：返し直しの枠がいっぱい（Redis が遅くて、返し直しがたまっている）。
// 新しい返し直しは始めず（Redis にもっと頼みを集めない）、札は期限で消えるのにまかせる。
func TestTurnA3ReleaseRetrySlotsFull(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	// 枠を全部ふさぐ（ほかの返し直しが動いている形）。
	for range cap(svc.failures.retrySlots) {
		svc.failures.retrySlots <- struct{}{}
	}
	// 後片づけでは、残っている枠だけを抜く（返し直しが動いて先に抜いていても、止まって待たない）。
	t.Cleanup(func() {
		for {
			select {
			case <-svc.failures.retrySlots:
			default:
				return
			}
		}
	})

	hook.failEval.Store(true)
	turn.release()
	hook.failEval.Store(false)
	// 返し直していれば、0.1〜0.15 秒後に札が消える。その 2 倍以上待っても、残ったままのはず。
	time.Sleep(400 * time.Millisecond)
	if !turnExists(t, svc, id) {
		t.Error("枠がいっぱいなのに、返し直しています")
	}
	if n := len(svc.failures.retrySlots); n != cap(svc.failures.retrySlots) {
		t.Errorf("枠の数が変わりました: %d", n)
	}
}

// 順番の札 A4：接続を閉じたあと（サーバーを止めた・テストの後片づけ）に札を返す。
// 返し直しても届かないので、返し直しを始めない（枠を使わない）。
func TestTurnA4ReleaseAfterClosedNoRetry(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	turn, _, err := svc.failures.begin(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	closed, err := redisconn.Open(testredis.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	_ = closed.Close()
	live := svc.failures.rdb
	svc.failures.rdb = closed
	turn.release()
	svc.failures.rdb = live

	if n := len(svc.failures.retrySlots); n != 0 {
		t.Errorf("閉じた接続で、返し直しを始めました（枠：%d）", n)
	}
}

// setRetryDelays は、返し直しの間を、このテストの間だけ変える（auth のテストは並列に動かさない）。
func setRetryDelays(t *testing.T, delays ...time.Duration) {
	t.Helper()
	saved := turnReleaseRetryDelays
	turnReleaseRetryDelays = delays
	t.Cleanup(func() { turnReleaseRetryDelays = saved })
}

// 順番の札 A5：サーバーを止めるとき（Shutdown）、眠っている返し直しをすぐ起こして最後に 1 回返し、終わるのを待つ。
// 待たずに Redis を閉じると、札が期限（30 秒）まで残り、入れかえで動いているほかのサーバーで、
// その ID のログインが「今はログインできません」になる（Claude のレビュー、PR #32）。
func TestTurnA5ShutdownFlushesRetries(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	// 返し直しは 10 秒眠る。Shutdown が起こさなければ、下の 3 秒では返せない。
	setRetryDelays(t, 10*time.Second)
	id := newID(t)
	mustSignup(t, svc, id)

	turn, _, err := svc.failures.begin(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	hook.failEval.Store(true)
	turn.release()
	hook.failEval.Store(false)
	if !turnExists(t, svc, id) {
		t.Fatal("台本が届かないのに、札が消えています（失敗を作れていない）")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := time.Now()
	if !svc.failures.Shutdown(ctx) {
		t.Errorf("Shutdown が、返し直しの終わりを待ちきれませんでした（%v）", time.Since(start))
	}
	if turnExists(t, svc, id) {
		t.Error("止めたあとも、札が残っています（眠っている返し直しを起こしていない）")
	}
}

// 順番の札 A6：止めたあとに札を返せなかったときは、返し直しを始めない（もう待つ人がいない。Redis もすぐ閉じる）。
func TestTurnA6ReleaseAfterShutdownNoRetry(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	turn, _, err := svc.failures.begin(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if !svc.failures.Shutdown(context.Background()) {
		t.Fatal("返し直しがないのに、Shutdown が待ちきれませんでした")
	}
	hook.failEval.Store(true)
	turn.release()
	hook.failEval.Store(false)
	if n := len(svc.failures.retrySlots); n != 0 {
		t.Errorf("止めたあとに、返し直しを始めました（枠：%d）", n)
	}
}

// 順番の札 A8：サーバーを止め始めたら（StopWaiting）、同じ ID の順番を待っているログインは、待たずに
// 「今はログインできません」を返す。待ったままだと、止めるときの待ち（10 秒）に間に合わず、Redis が先に閉じて、
// あとで取った札を返せず期限まで残る（Opus のレビュー、2026-12-14。ユーザーが C に決めた）。パスワードの計算はしない。
func TestTurnA8StopWaitingEndsTurnWait(t *testing.T) {
	svc, _, _ := newTestService(t)
	// 待ちの期限は長くし、「すぐ返る」の線はその半分にする。
	// まちがった作りなら期限まで待つので、半分の線ではっきり分かれ、重い PC で少し遅れても落ちない。
	svc.failures.turnWait = 20 * time.Second
	quick := svc.failures.turnWait / 2
	requireTurnOutlivesWait(t, svc)
	id := newID(t)
	mustSignup(t, svc, id)

	turn, _, err := svc.failures.begin(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(context.Background(), id, goodPassword, "")
		done <- err
	}()
	// 待ち始めるまで少し置く。
	time.Sleep(100 * time.Millisecond)
	start := time.Now()
	svc.failures.StopWaiting()
	select {
	case err := <-done:
		wantUnavailable(t, err)
		if waited := time.Since(start); waited > quick {
			t.Errorf("止め始めてから %v 待ちました（すぐ返すはず）", waited)
		}
	case <-time.After(quick):
		t.Fatal("止め始めたのに、ログインが順番を待ち続けています")
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしました: %d 回", n)
	}
	// 2 回呼んでもよい。止めたあとに来たログインも、待たずに返す。
	svc.failures.StopWaiting()
	start = time.Now()
	_, _, err = svc.Login(context.Background(), id, goodPassword, "")
	wantUnavailable(t, err)
	if waited := time.Since(start); waited > quick {
		t.Errorf("止めたあとのログインが %v 待ちました", waited)
	}
}

// lockedBuffer は、いくつもの流れから同時に書かれてもよい、記録の受け皿。
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) lines(substr string) []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []string
	for _, l := range strings.Split(b.buf.String(), "\n") {
		if strings.Contains(l, substr) {
			out = append(out, l)
		}
	}
	return out
}

// captureLogs は、このテストの間だけ、サーバーの記録（slog）を受け皿に書く。
func captureLogs(t *testing.T) *lockedBuffer {
	t.Helper()
	b := &lockedBuffer{}
	saved := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(b, nil)))
	t.Cleanup(func() { slog.SetDefault(saved) })
	return b
}

// 順番の札 A7：返し直しの枠がいっぱいの間、札を返せなかった知らせは、1 分に 1 回まで（Redis が遅い間に、
// 失敗のたびに 1 行ずつ出て、記録が読めなくならない。Claude のレビュー、PR #32）。
// 省いた数は、次に出す知らせに書く（どれだけ起きたかは分かる）。
func TestTurnA7FullWarnLimited(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	logs := captureLogs(t)
	for range cap(svc.failures.retrySlots) {
		svc.failures.retrySlots <- struct{}{}
	}
	t.Cleanup(func() {
		for {
			select {
			case <-svc.failures.retrySlots:
			default:
				return
			}
		}
	})
	const full = "返し直しの枠がいっぱい"
	failOnce := func() {
		t.Helper()
		id := newID(t)
		turn, _, err := svc.failures.begin(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		hook.failEval.Store(true)
		turn.release()
		hook.failEval.Store(false)
	}

	for range 3 {
		failOnce()
	}
	if got := logs.lines(full); len(got) != 1 {
		t.Fatalf("枠がいっぱいの知らせ = %d 行、1 分の間は 1 行のはず: %v", len(got), got)
	}
	// 間を過ぎたら、また出す。そのとき、省いた 2 回を書く。
	svc.failures.warnFull.every = 50 * time.Millisecond
	time.Sleep(60 * time.Millisecond)
	failOnce()
	got := logs.lines(full)
	if len(got) != 2 {
		t.Fatalf("間を過ぎたあとの知らせ = %d 行、2 行のはず: %v", len(got), got)
	}
	if !strings.Contains(got[1], "skipped=2") {
		t.Errorf("省いた数が書かれていません: %s", got[1])
	}

	// 次の知らせが来ないまま止めるときは、省いた数を書き出してから終わる（記録から黙って消えない）。
	svc.failures.warnFull.every = time.Hour
	failOnce()
	failOnce()
	if !svc.failures.Shutdown(context.Background()) {
		t.Fatal("返し直しがないのに、Shutdown が待ちきれませんでした")
	}
	got = logs.lines(full)
	if len(got) != 3 || !strings.Contains(got[2], "止める前の 1 分に省いた数") || !strings.Contains(got[2], "skipped=2") {
		t.Errorf("止めるときに、省いた数を書き出していません: %v", got)
	}
	// 書き出したあとに来た知らせは、絞らずに毎回出す（次がないので、絞ると黙って消える）。
	// 止めたあとの release は、枠の道の前に「止めている途中」の道へ進むので、見張りを直接呼んで確かめる
	// （止めるときの 5 秒で待ちきれずに残った返し直しが、あとで出す知らせの形）。
	svc.failures.warnFull.warn("error", "止めたあと 1")
	svc.failures.warnFull.warn("error", "止めたあと 2")
	if got = logs.lines(full); len(got) != 5 {
		t.Errorf("止めたあとの知らせ = %d 行、5 行のはず（毎回出す）: %v", len(got), got)
	}
}

// 順番の札 B：札が返らないまま turnWait を過ぎる → ErrLoginUnavailable。パスワードの計算はしていない。
func TestTurnBWaitTimeout(t *testing.T) {
	svc, _, _ := newTestService(t)
	svc.failures.turnWait = 200 * time.Millisecond
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()

	start := time.Now()
	_, _, err = svc.Login(ctx, id, goodPassword, "")
	elapsed := time.Since(start)
	wantUnavailable(t, err)
	if elapsed < 150*time.Millisecond || elapsed > 5*time.Second {
		t.Errorf("待った長さが turnWait から外れています: %v", elapsed)
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしています: %d 回", n)
	}
}

// requireTurnOutlivesWait は、テストが持つ札の期限（turnTTL）が、待ちの期限（turnWait）より長いことを確かめる。
// 短いと、まちがった作りでも、待っている間に持ち主の札が期限で消えて先へ進めてしまい、
// 「期限まで待つ」まちがいと「すぐ返る」正しさを見分けられなくなる。
func requireTurnOutlivesWait(t *testing.T, svc *Service) {
	t.Helper()
	if svc.failures.turnTTL <= svc.failures.turnWait {
		t.Fatalf("札の期限 %s が、待ちの期限 %s より長くありません（テストの前提がくずれています）", svc.failures.turnTTL, svc.failures.turnWait)
	}
}

// 順番の札 C：違う ID の札が取られていても、別の ID の Login は待たない。
func TestTurnCOtherIDNotBlocked(t *testing.T) {
	svc, _, _ := newTestService(t)
	// A8 と同じく、待ちの期限は長くし、「待っていない」の線はその半分にする（重い PC で少し遅れても落ちない）。
	svc.failures.turnWait = 20 * time.Second
	requireTurnOutlivesWait(t, svc)
	idA, idB := newID(t), newID(t)
	mustSignup(t, svc, idA)
	mustSignup(t, svc, idB)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, idA)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()

	start := time.Now()
	if _, _, err := svc.Login(ctx, idB, goodPassword, ""); err != nil {
		t.Fatalf("別の ID の Login が通りません: %v", err)
	}
	if elapsed := time.Since(start); elapsed > svc.failures.turnWait/2 {
		t.Errorf("別の ID の札を待ったようです: %v", elapsed)
	}
}

// 順番の札 D：札を持ったまま期限が切れ、ほかの処理に札が渡ったあと、古い処理は結果を書けない。
func TestTurnDStaleTurnCannotWrite(t *testing.T) {
	svc, _, _ := newTestService(t)
	svc.failures.turnTTL = 200 * time.Millisecond
	ctx := context.Background()

	// 書く（recordFailure）ほう。
	id := newID(t)
	old, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond) // 期限切れ
	newer, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatalf("期限が切れたあと、札を取れません: %v", err)
	}
	stale := failureRecord{count: 4, lastFailedAt: time.Now(), lockedUntil: time.Time{}}
	if err := old.recordFailure(ctx, stale, time.Hour); err == nil {
		t.Error("古い処理が記録を書けました")
	}
	if _, exists := readFailure(t, svc, id); exists {
		t.Error("古い処理の中身で記録が書かれています")
	}
	newer.release()

	// 消す（clear）ほう。新しい処理が書いた記録を、古い処理が消せない。
	id2 := newID(t)
	old2, _, err := svc.failures.begin(ctx, id2)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond)
	newer2, _, err := svc.failures.begin(ctx, id2)
	if err != nil {
		t.Fatal(err)
	}
	defer newer2.release()
	nowMicro := strconv.FormatInt(time.Now().UnixMicro(), 10)
	if err := svc.failures.rdb.HSet(ctx, svc.failures.recordKey(id2), "count", "2", "last_failed_at", nowMicro).Err(); err != nil {
		t.Fatal(err)
	}
	if err := old2.clear(ctx); err == nil {
		t.Error("古い処理が記録を消せました")
	}
	if rec, exists := readFailure(t, svc, id2); !exists || rec.count != 2 {
		t.Errorf("新しい処理の記録が消えたか変わりました: exists = %v, rec = %+v", exists, rec)
	}
}

// 順番の札 E：Login が終わったあと、Redis に順番の札が残っていない（成功・違います・止めています）。
func TestTurnEReleasedAfterLogin(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()

	// 成功。
	okID := newID(t)
	mustSignup(t, svc, okID)
	if _, _, err := svc.Login(ctx, okID, goodPassword, ""); err != nil {
		t.Fatal(err)
	}
	if turnExists(t, svc, okID) {
		t.Error("成功のあと、札が残っています")
	}

	// 違います。
	badID := newID(t)
	mustSignup(t, svc, badID)
	wantInvalid(t, failLogin(svc, badID))
	if turnExists(t, svc, badID) {
		t.Error("「違います」のあと、札が残っています")
	}

	// 止めています（5 回間違えたあと）。
	lockID := newID(t)
	mustSignup(t, svc, lockID)
	for i := 0; i < maxLoginFailures; i++ {
		_ = failLogin(svc, lockID)
	}
	wantLocked(t, failLogin(svc, lockID))
	if turnExists(t, svc, lockID) {
		t.Error("「止めています」のあと、札が残っています")
	}
}

// 順番の札 E（届かない）：台本だけが届かない（Redis 自体は動いている）とき、Login は ErrLoginUnavailable で、札が残らない。
func TestTurnEReleasedAfterWriteFailure(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	hook.failEval.Store(true)
	err := failLogin(svc, id)
	hook.failEval.Store(false)
	wantUnavailable(t, err)
	if turnExists(t, svc, id) {
		t.Error("書けなかったあと、札が残っています")
	}
}

// 読めない記録：形のおかしい中身は、「記録なし」として通さず、ErrLoginUnavailable にする。
func TestUnreadableRecordIsUnavailable(t *testing.T) {
	nowMicro := strconv.FormatInt(time.Now().UnixMicro(), 10)
	cases := []struct {
		name   string
		fields map[string]any
	}{
		{"count が数でない", map[string]any{"count": "abc", "last_failed_at": nowMicro}},
		{"last_failed_at が数でない", map[string]any{"count": "1", "last_failed_at": "abc"}},
		{"locked_until が数でない", map[string]any{"count": "1", "last_failed_at": nowMicro, "locked_until": "abc"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			svc, _, _ := newTestService(t)
			id := newID(t)
			mustSignup(t, svc, id)
			ctx := context.Background()
			if err := svc.failures.rdb.HSet(ctx, svc.failures.recordKey(id), c.fields).Err(); err != nil {
				t.Fatal(err)
			}
			_, _, err := svc.Login(ctx, id, goodPassword, "")
			wantUnavailable(t, err)
			if n := svc.verifyCount.Load(); n != 0 {
				t.Errorf("読めない記録なのに、パスワードの計算をしています: %d 回", n)
			}
		})
	}
}
