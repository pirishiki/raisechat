package auth

import (
	"context"
	"errors"
	"net"
	"strconv"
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

// 順番の札 C：違う ID の札が取られていても、別の ID の Login は待たない。
func TestTurnCOtherIDNotBlocked(t *testing.T) {
	svc, _, _ := newTestService(t)
	svc.failures.turnWait = 5 * time.Second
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
	if elapsed := time.Since(start); elapsed > 2*time.Second {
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
