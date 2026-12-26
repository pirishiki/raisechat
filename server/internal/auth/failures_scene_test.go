package auth

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"slices"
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
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// このファイルは、ログインを間違えた回数の置き場を Redis にしたあとの「Redis 特有の場面」のテスト。
// 根拠は、機能定義書 F-02、DB 設計書 3.1、要件定義書 Q-51・Q-52・Q-53。

// 擬似的な「届かない」を作る部品（redis.Hook）。スイッチが入っている間だけ、命令がエラーになる。
type switchHook struct {
	down      atomic.Bool // true の間は、すべての命令が届かない
	failEval  atomic.Bool // true の間は、台本（EVAL・EVALSHA）だけが届かない
	downAfter atomic.Bool // true なら、記録を読んだ（HGETALL が成功した）直後に down を入れる
	// 0 より大きい間は、台本をその回数だけ届かなくし、届かなくするたびに 1 減らす（0 になれば自動で戻る）。
	// 「少し眠ってから戻す」と、遅い PC で返し直しまで届かなくなるので、時間ではなく回数で戻す（要件定義書の Q-275）。
	failEvalN atomic.Int32
	// nil でなければ、記録を読んだ（HGETALL が成功した）直後に呼ぶ。サービスを動かし始める前に入れる。
	// Login が「記録を読み終えて、次（計算の順番待ち）へ進む」瞬間を、時間ではなく出来事で知るため。
	onRead func()
}

// takeEvalFailure は、回数で届かなくする分が残っていれば 1 減らして true を返す。
func (h *switchHook) takeEvalFailure() bool {
	for {
		n := h.failEvalN.Load()
		if n <= 0 {
			return false
		}
		if h.failEvalN.CompareAndSwap(n, n-1) {
			return true
		}
	}
}

// turnBusyWatch は、順番の札で断られたログインを、合言葉ごとに数える見張り（製品の onTurnBusy の口に付ける）。
type turnBusyWatch struct {
	mu      sync.Mutex
	refused map[string]int // 合言葉ごとの、断られた回数
	changed chan struct{}  // 断られるたびに 1 つ入れる（受け取りそこねても、次の見直しで数を読むので困らない）
}

// watchTurnBusy は、svc に見張りを付けて返す。
// テストの終わりに外さない：svc はテストごとに作るので残っても困らない。外すと、まだ動いている Login が
// 口を読むのと書き換えが重なる（-race で落ちる。PR 前のレビュー）。
func watchTurnBusy(t *testing.T, svc *Service) *turnBusyWatch {
	t.Helper()
	w := &turnBusyWatch{refused: map[string]int{}, changed: make(chan struct{}, 1)}
	svc.failures.onTurnBusy = func(token string) {
		w.mu.Lock()
		w.refused[token]++
		w.mu.Unlock()
		select {
		case w.changed <- struct{}{}:
		default:
		}
	}
	return w
}

// waitUntil は、ok が真になるまで、断られるたびに数を見直して待つ（見切りは testwait。合否には使わない）。
// 待っている最中に、終わってはいけない処理が終わったら（stopIfDone から届いたら）、すぐ落とす。
func (w *turnBusyWatch) waitUntil(t *testing.T, what string, ok func(refused map[string]int) bool, stopIfDone <-chan error) {
	t.Helper()
	giveUp := testwait.After()
	for {
		w.mu.Lock()
		done := ok(w.refused)
		snapshot := len(w.refused)
		w.mu.Unlock()
		if done {
			return
		}
		select {
		case <-w.changed:
		case err := <-stopIfDone:
			t.Fatalf("札が返る前に Login が終わりました（順番を待っていない）: err = %v", err)
		case <-giveUp:
			t.Fatalf("%s まで来ません（断られた合言葉は %d 個）", what, snapshot)
		}
	}
}

// waitWaiters は、別々のログインが n 人以上、札で断られて順番を待ち始めるまで待つ。
func (w *turnBusyWatch) waitWaiters(t *testing.T, n int, stopIfDone <-chan error) {
	t.Helper()
	w.waitUntil(t, "順番を待ち始めたログインが "+strconv.Itoa(n)+" 人", func(r map[string]int) bool { return len(r) >= n }, stopIfDone)
}

// waitRetried は、どれか 1 つのログインが n 回以上断られるまで待つ（1 回断られたあとも、あきらめずに見直し続けている証拠）。
func (w *turnBusyWatch) waitRetried(t *testing.T, n int, stopIfDone <-chan error) {
	t.Helper()
	w.waitUntil(t, "同じログインが "+strconv.Itoa(n)+" 回断られる", func(r map[string]int) bool {
		for _, c := range r {
			if c >= n {
				return true
			}
		}
		return false
	}, stopIfDone)
}

// longWait は、「待ってはいけない」を確かめるテストで、まちがった作りが待つ長さ。見切り（testwait の 60 秒）より
// ずっと長くするので、待つ作りは必ず見切りで落ち、正しい作りは、PC がどれだけ混んでも見切りまでに返ればよい
// （本物の時計で「何秒以内」と線を引かない。要件定義書の Q-686）。
const longWait time.Duration = 10 * testwait.GiveUp

// makeTurnsLong は、順番の札の 3 つの長さ（待つ・持てる・期限）を longWait 以上にする。newTestService が、どのテストにも使う。
// ふだんの長さ（10 秒・20 秒・30 秒）のままだと、PC が混んでその間止まった時に、正しい作りでもあきらめたり、
// 札が消えたりして落ちる。長さを見るテストは、使う長さだけを自分で縮める。ふだんの長さは TestTurnDefaultDurations が見る。
func makeTurnsLong(f *FailureStore) {
	f.turnWait = longWait
	f.turnHold = longWait
	f.turnTTL = 2 * longWait // 待つ・持てる長さより長くする（製品と同じ。先に札が消えると、待つ作りも通ってしまう）
}

// wantBeforeGiveUp は、見切りの ctx が切れる前に帰ってきたかを見る。見切りが Redis の返事待ちの最中に切れると、
// いつまでも待つ作りでも ErrLoginUnavailable が返る（正しい作りと同じ答えになる）ので、答えだけでは見分けられない。
func wantBeforeGiveUp(t *testing.T, giveUp context.Context) {
	t.Helper()
	if giveUp.Err() != nil {
		t.Fatal("見切りまで帰ってきませんでした（待ち続けています）")
	}
}

// deadlineHook は、Redis への頼みごとに、名前と、頼んだ時に残っていた期限を記録する部品（redis.Hook）。
type deadlineHook struct {
	mu    sync.Mutex
	calls []redisCall
}

type redisCall struct {
	name string
	left time.Duration // 期限までの残り。期限が付いていなければ -1
}

func (h *deadlineHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (h *deadlineHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		c := redisCall{name: cmd.Name(), left: -1}
		if d, ok := ctx.Deadline(); ok {
			c.left = max(0, time.Until(d))
		}
		h.mu.Lock()
		h.calls = append(h.calls, c)
		h.mu.Unlock()
		return next(ctx, cmd)
	}
}

func (h *deadlineHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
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
		isEval := name == "eval" || name == "evalsha"
		if h.down.Load() || (isEval && (h.failEval.Load() || h.takeEvalFailure())) {
			return errSwitchDown
		}
		err := next(ctx, cmd)
		// 「記録を読んだあと、書く前に届かなくなる」場面を作る。
		if err == nil && name == "hgetall" && h.downAfter.Load() {
			h.down.Store(true)
		}
		if err == nil && name == "hgetall" && h.onRead != nil {
			h.onRead()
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

// 場面 15：返事をしない Redis → 数秒のうちに ErrLoginUnavailable で帰る。
// 帰るまでの長さは測らない（PC が混むとタイマーが遅れ、正しい作りでも落ちた。L-136）。待とうとした長さで見る：
// Redis への頼みは「札を取る」「札を返す」の 2 回だけで、期限は 5 秒と 2 秒（合わせて 7 秒まで）。
// 期限が効く設定になっているかは、redisconn のテストが見る。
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
	calls := &deadlineHook{}
	rdb.AddHook(calls)
	// 裏の返し直しはしない（混んだ PC で、下で数える前に 3 回目の頼みが入らないように）。
	setRetryDelays(t)
	svc, err := NewService(pool, NewFailureStore(rdb, "test:silent:"), testParams, time.Now)
	if err != nil {
		t.Fatal(err)
	}

	// ctx は、いつまでも帰らない作りで止まらないための見切り。
	giveUp := testwait.Context(t)
	_, _, err = svc.Login(giveUp, id, goodPassword, "")
	wantBeforeGiveUp(t, giveUp)
	wantUnavailable(t, err)
	calls.mu.Lock()
	got := slices.Clone(calls.calls)
	calls.mu.Unlock()
	// つなぎ始めの挨拶（hello）は、つなぐ部品が頼みの中で送るもので、その頼みと同じ期限で切れる。数えるのは製品の頼みだけ。
	got = slices.DeleteFunc(got, func(c redisCall) bool { return c.name == "hello" })
	limits := []time.Duration{5 * time.Second, 2 * time.Second}
	if len(got) != len(limits) {
		t.Fatalf("Redis への頼み = %v、札を取る・返すの 2 回のはず", got)
	}
	for i, limit := range limits {
		// 残りは、頼むまでに遅れた分だけ短くなる。長くなることはないので、混んだ PC でも正しい作りは落ちない。
		if got[i].left < 0 || got[i].left > limit {
			t.Errorf("%d 回目の頼み（%s）の期限 = %v、%v 以下のはず（-1ns は、期限なし）", i+1, got[i].name, got[i].left, limit)
		}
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
	busy := watchTurnBusy(t, svc)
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

	// 時間で「進まなかった」を決めない（要件定義書の Q-275）。札で断られて待ち始めたのを数で見る。
	// 札を無視して進む作りなら、断られる前に Login が終わるので、すぐ落ちる。
	// 2 回断られるまで待つ：1 回断られただけでは、そのあと見直しを続けているか（1 回であきらめていないか）が分からない。
	busy.waitRetried(t, 2, done)
	// 待っている間は、パスワードの計算もしていない。
	if n := svc.verifyCount.Load(); n != 0 {
		t.Fatalf("札が返る前に、パスワードの計算をしています: %d 回", n)
	}
	select {
	case err := <-done:
		t.Fatalf("札が返る前に Login が終わりました: err = %v", err)
	default:
	}
	turn.release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("札が返ったあとの Login が通りません: %v", err)
		}
	case <-testwait.After(): // 見切り（合否ではない）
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
	// 返し直さない作りなら、札は期限まで残るので、Login は見切りの期限切れになる。返し直せば通る。
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	// 札を返す台本が、次の 1 回だけ届かない（返し直しの 1 回目からは届く。眠って戻すと、遅い PC で返し直しも落ちる）。
	hook.failEvalN.Store(1)
	turn.release()
	if !turnExists(t, svc, id) {
		t.Fatal("台本が届かないのに、札が消えています（失敗を作れていない）")
	}
	if n := hook.failEvalN.Load(); n != 0 {
		t.Fatalf("届かなくする回数が残っています: %d（失敗を作れていない）", n)
	}

	if _, _, err := svc.Login(testwait.Context(t), id, goodPassword, ""); err != nil {
		t.Fatalf("札を返し直さず、Login が札を取れませんでした: %v", err)
	}
}

// 順番の札 A3：返し直しの枠がいっぱい（Redis が遅くて、返し直しがたまっている）。
// 新しい返し直しは始めず（Redis にもっと頼みを集めない）、札は期限で消えるのにまかせる。
func TestTurnA3ReleaseRetrySlotsFull(t *testing.T) {
	svc, hook, _ := newHookedService(t)
	// 返し直しの間は見切りの長さにする（自然には起きない）。返し直しを始めてしまっていれば、
	// 下の Shutdown が眠りを起こして最後に 1 回返すので、札が消えて落ちる。時間で待たずに区切れる（要件定義書の Q-275）。
	setRetryDelays(t, testwait.GiveUp)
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
	if n := len(svc.failures.retrySlots); n != cap(svc.failures.retrySlots) {
		t.Errorf("枠の数が変わりました: %d", n)
	}
	// 始めた返し直しがあれば、起こして最後に 1 回返させ、終わるまで待つ。
	if !svc.failures.Shutdown(testwait.Context(t)) {
		t.Fatal("Shutdown が、返し直しの終わりを待ちきれませんでした")
	}
	if !turnExists(t, svc, id) {
		t.Error("枠がいっぱいなのに、返し直しています")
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

// 順番の札の決まりの長さ（DB 設計書「3.1 Redis に置くもの」・機能定義書の Q-51）。
// テストは時間で合否を決めないよう、長さを変えたり札を消したりして動かす（要件定義書の Q-268）。
// そのため、本番で使う長さそのものは、ここで数として確かめる（PR 前のレビュー）。
func TestTurnDefaultDurations(t *testing.T) {
	f := NewFailureStore(nil, "durations:") // newTestService は長さを変えるので使わない
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"札の期限", f.turnTTL, 30 * time.Second},
		{"札の期限（定数）", defaultTurnTTL, 30 * time.Second},
		{"札を取ってから結果を書くまで", f.turnHold, 20 * time.Second},
		{"札を取ってから結果を書くまで（定数）", defaultTurnHold, 20 * time.Second},
		{"札を待つ長さ", f.turnWait, 10 * time.Second},
		{"札を待つ長さ（定数）", defaultTurnWait, 10 * time.Second},
		// 取り直しの間。0 になると、断られるたびに休みなく Redis へ頼み続ける（どのテストも自分で値を入れるので、ここで見る）。
		{"札の取り直しの間", f.turnPoll, 20 * time.Millisecond},
		{"札の取り直しの間（定数）", turnPollInterval, 20 * time.Millisecond},
		{"Redis への 1 回の頼み", redisStepTimeout, 5 * time.Second},
		{"最初に返すときに待つ長さ", turnReleaseTimeout, 2 * time.Second},
		{"返し直しの知らせを省く間", releaseWarnEvery, time.Minute},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、ほしいのは %v", c.name, c.got, c.want)
		}
	}
	if want := []time.Duration{100 * time.Millisecond, 500 * time.Millisecond, 2 * time.Second}; !slices.Equal(turnReleaseRetryDelays, want) {
		t.Errorf("返し直しの間 = %v、ほしいのは %v", turnReleaseRetryDelays, want)
	}
	if turnReleaseJitter != 0.5 {
		t.Errorf("返し直しのばらつき = %v、ほしいのは 0.5（最大 5 割）", turnReleaseJitter)
	}
	// 返し直しの数の上限（DB 設計書 3.1：すでに 32 動いているときは、新しい返し直しを始めない）。
	if turnReleaseRetrySlots != 32 || cap(f.retrySlots) != 32 {
		t.Errorf("返し直しの枠 = %d（作った枠 %d）、ほしいのは 32", turnReleaseRetrySlots, cap(f.retrySlots))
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
	// 返し直しは longWait だけ眠る。Shutdown が起こさなければ、見切りまでに返せない。
	setRetryDelays(t, longWait)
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

	if !svc.failures.Shutdown(testwait.Context(t)) {
		t.Error("Shutdown が、返し直しの終わりを待ちきれませんでした（眠っている返し直しを起こしていない）")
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
	// 待ちの長さは見切りよりずっと長い（newTestService）ので、待ち続けるまちがった作りは、見切りで落ちる。
	busy := watchTurnBusy(t, svc)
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
	// 待ち始めたのを数で見てから止める（眠って待つと、遅い PC では待ち始める前に止めてしまい、
	// 「待っている最中に起こす」を確かめられない。要件定義書の Q-275）。
	busy.waitWaiters(t, 1, done)
	svc.failures.StopWaiting()
	select {
	case err := <-done:
		wantUnavailable(t, err)
	case <-testwait.After():
		t.Fatal("止め始めたのに、ログインが順番を待ち続けています")
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしました: %d 回", n)
	}
	// 2 回呼んでもよい。止めたあとに来たログインも、待たずに返す。
	svc.failures.StopWaiting()
	giveUp := testwait.Context(t)
	_, _, err = svc.Login(giveUp, id, goodPassword, "")
	wantBeforeGiveUp(t, giveUp)
	wantUnavailable(t, err)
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

	giveUp := testwait.Context(t)
	start := time.Now()
	_, _, err = svc.Login(giveUp, id, goodPassword, "")
	elapsed := time.Since(start)
	wantBeforeGiveUp(t, giveUp)
	wantUnavailable(t, err)
	// 下限だけを見る：製品は、計り始め（start）よりあとに「今＋turnWait」を締め切りにするので、正しい作りは turnWait より
	// 早くは返らない（同じ単調な時計で測る。要件定義書の Q-268 の下限）。
	if elapsed < svc.failures.turnWait {
		t.Errorf("turnWait（%v）より早くあきらめました: %v", svc.failures.turnWait, elapsed)
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしています: %d 回", n)
	}
}

// 順番の札 C：違う ID の札が取られていても、別の ID の Login は待たない。
func TestTurnCOtherIDNotBlocked(t *testing.T) {
	svc, _, _ := newTestService(t)
	// 待ちの長さは見切りよりずっと長い（newTestService）ので、別の ID の札を待つまちがった作りは、見切りの期限切れで落ちる。
	idA, idB := newID(t), newID(t)
	mustSignup(t, svc, idA)
	mustSignup(t, svc, idB)
	ctx := context.Background()

	turn, _, err := svc.failures.begin(ctx, idA)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()

	if _, _, err := svc.Login(testwait.Context(t), idB, goodPassword, ""); err != nil {
		t.Fatalf("別の ID の Login が通りません（期限切れなら、別の ID の札を待っています）: %v", err)
	}
}

// 順番の札 D0：札には必ず期限が付く（新しく取る・同じ合言葉で取り直す・のばす、の 3 か所）。期限がないと、
// 札を返さないまま止まった処理の札が永遠に残り、その ID はずっとログインできない（DB 設計書 3.1）。
// D・期限切れのテストは札を消して期限切れを作るので、期限を付けることそのものは、ここで確かめる（PR 前のレビュー）。
// 時計に頼らない：先に期限を半分に縮めてから台本を動かし、その長さより長くのびたかを見る。
// 札の期限も縮めた長さも、見切りよりずっと長くするので、PC がどれだけ混んでも、頼みと頼みの間で札は切れない（Q-686）。
func TestTurnD0TurnHasTTL(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	key := svc.failures.turnKey(id)
	const shrunk = longWait
	pttl := func(what string) time.Duration {
		t.Helper()
		d, err := svc.failures.rdb.PTTL(ctx, key).Result()
		if err != nil {
			t.Fatal(err)
		}
		if d <= 0 {
			t.Fatalf("%s：札の期限がありません（PTTL = %v）", what, d)
		}
		if d > svc.failures.turnTTL {
			t.Fatalf("%s：札の期限 %v が、決めた長さ %v より長い", what, d, svc.failures.turnTTL)
		}
		return d
	}
	shrink := func() {
		t.Helper()
		if err := svc.failures.rdb.PExpire(ctx, key, shrunk).Err(); err != nil {
			t.Fatal(err)
		}
	}

	// ① 新しく取る（SET … PX）。
	turn, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()
	pttl("新しく取ったとき")

	// ② 同じ合言葉で取り直す（つなぐ部品のやり直しで、同じ頼みがもう一度届いた。PEXPIRE）。
	shrink()
	if got := scriptResult(t, svc, func(ctx context.Context) (int64, error) {
		return svc.failures.runScript(ctx, acquireTurnScript, []string{key, svc.failures.doneKey(id, turn.token)}, turn.token, svc.failures.turnTTL.Milliseconds())
	}); got != 1 {
		t.Fatalf("同じ合言葉の取り直し = %d、ほしいのは 1", got)
	}
	if d := pttl("同じ合言葉で取り直したとき"); d <= shrunk {
		t.Errorf("同じ合言葉で取り直しても、期限がのびていません（%v）", d)
	}

	// ③ のばす（renew。PEXPIRE）。
	shrink()
	if err := turn.renew(ctx); err != nil {
		t.Fatal(err)
	}
	if d := pttl("のばしたとき"); d <= shrunk {
		t.Errorf("のばしても、期限がのびていません（%v）", d)
	}
}

// 順番の札 D：札を持ったまま期限が切れ、ほかの処理に札が渡ったあと、古い処理は結果を書けない。
func TestTurnDStaleTurnCannotWrite(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	// 期限切れは、期限を短くして眠るのではなく、Redis の札を消して作る（要件定義書の Q-275）。
	// 眠る形だと、遅い PC では新しい処理の札まで期限で切れ、「ほかの処理に札が渡った」場面にならない。
	// 札の期限は見切りよりずっと長い（newTestService）ので、新しい処理の札はテストの間ずっと残る。
	expire := func(loginID string) {
		t.Helper()
		if err := svc.failures.rdb.Del(ctx, svc.failures.turnKey(loginID)).Err(); err != nil {
			t.Fatal(err)
		}
	}

	// 書く（recordFailure）ほう。
	id := newID(t)
	old, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	expire(id)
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
	expire(id2)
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
