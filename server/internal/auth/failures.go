package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	mathrand "math/rand/v2"
	"strconv"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// ログインを間違えた記録を、Redis（レディス）に置く部分。
// 持ち方と守り方の決まりは、DB 設計書の「3.1 Redis に置くもの」。

// DefaultRedisPrefix は、Redis に置く記録の名前の頭。
const DefaultRedisPrefix = "raisechat:"

const (
	// 順番の札の期限。札を持った処理が、返さないまま止まってしまっても（サーバーが落ちた、など）、
	// これだけたてば Redis が札を消し、その ID のログインがまた進めるようになる。
	defaultTurnTTL = 30 * time.Second
	// 札を取ってから、結果を書くまでに使える長さ。札の期限より短くする。
	// パスワードの計算の順番待ちや DB の返事がこれより遅いときは、札の期限が切れる前に、あきらめて札を返す。
	defaultTurnHold = 20 * time.Second
	// 順番の札を待つ長さ。これだけ待っても取れなければ、「今はログインできません」とする。
	defaultTurnWait = 10 * time.Second
	// 札が取れなかったとき、取り直すまでの間。
	turnPollInterval = 20 * time.Millisecond
	// Redis に 1 回頼むときに待つ長さ（やり直しの分も入れた、全部の長さ）。
	redisStepTimeout = 5 * time.Second
	// 札を返すときに待つ長さ。返せなくても、札は期限で消えるので、長くは待たない。
	turnReleaseTimeout = 2 * time.Second
)

// 札を返せなかったとき、返し直すまでの間（返し直しは、この数だけ）。
// 返せないままだと、同じ ID のログインが札の期限まで待たされ、待つ長さをこえると「今はログインできません」になる。
// 札を返す台本は何回届いても同じ結果なので、返し直しても困らない。
// 間は、前の返す頼みの失敗が戻ってから数える（最初の失敗が戻ってから、0.1 秒・0.6 秒・2.6 秒あたり。
// 頼みが 2 秒の待ちで失敗したときは、その分あとにずれる）。
// 多くのログインが同時に返し直しても、同じ瞬間に Redis へ集まらないよう、間に少しばらつきを足す（turnReleaseJitter）。
var turnReleaseRetryDelays = []time.Duration{100 * time.Millisecond, 500 * time.Millisecond, 2 * time.Second}

// 返し直しの間に足すばらつきの上限（間の、この割合まで）。
const turnReleaseJitter = 0.5

// 同時に動かす返し直しの数の上限（1 つの札の置き場ごと）。
// Redis が遅いときに返し直しが増えすぎて、Redis をもっと遅くしないため。
// 枠がいっぱいのときは返し直さずに記録だけ残す（札は期限で消える）。
const turnReleaseRetrySlots = 32

// ErrLoginUnavailable は、間違いの数を確かめられない・書けないので、今はログインさせられないとき
// （機能定義書の F-02「Redis に届かないとき」）。
// パスワードが合っていても通さない。通すと、「5 回間違えたら止める」が効かない時間ができる。
var ErrLoginUnavailable = errors.New("今はログインを確かめられません")

// unavailable は、Redis の失敗を ErrLoginUnavailable に包む（元の理由は、ログに残せるように付けておく）。
func unavailable(what string, err error) error {
	// 元の理由も %w で包む（打ち切りが原因かを、reqctx.LogFailure が errors.Is で見分けるため。機能定義書 2.5）。
	return fmt.Errorf("%w（%s）: %w", ErrLoginUnavailable, what, err)
}

// Redis の中で、まとめて 1 回で動かす小さな台本（Lua：ルア）。
// Redis は、台本を動かしている間、ほかの命令をはさまない。
// 「確かめてから書く」の間に、ほかの処理が割りこむことがない。
//
// どの台本も、同じ頼みが 2 回届いても困らないように作る。
// Redis の返事だけが届かなかったとき、つなぐ部品は同じ頼みをもう一度送る（やり直し）。
// 1 回目がもう効いていても、2 回目が同じ答えを返すように、「済みの印」を使う。
// 済みの印は、合言葉（処理ごとの乱数）ごとの名前で、札を返すときに置き、しばらくすると Redis が消す。
var (
	// 順番の札を取る。KEYS[1]＝札、KEYS[2]＝済みの印。ARGV[1]＝自分の合言葉、ARGV[2]＝札の期限（ミリ秒）。
	// 取れたら 1、取れなければ 0。
	//   - 済みの印があるときは 0：この合言葉の処理は、もう終わっている。遅れて届いた古い頼みなので、札を置かない
	//     （置くと、持ち主のいない札が期限まで残り、その ID のログインが待たされる）。
	//   - 自分の合言葉がもう置いてあるときは 1：やり直しで 2 回届いただけ。
	acquireTurnScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
local holder = redis.call('GET', KEYS[1])
if holder == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
if holder then
  return 0
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`)

	// 札がまだ自分のものかを確かめて、期限をのばす。KEYS[1]＝札。ARGV[1]＝合言葉、ARGV[2]＝期限（ミリ秒）。
	// 自分のものなら 1、もう自分のものでなければ 0。
	renewTurnScript = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
`)

	// 間違いの記録を書いて、札を返す。
	// KEYS[1]＝札、KEYS[2]＝記録、KEYS[3]＝済みの印。
	// ARGV＝合言葉・回数・最後に間違えた時刻・止めている時刻（なければ空）・記録の期限（ミリ秒）・済みの印の期限（ミリ秒）。
	// 書けたら 1。札がもう自分のものでなければ（期限が切れて、ほかの処理に渡っていた）、何も書かずに 0。
	// 済みの印があるときは、1 回目でもう書いてあるので、何もせずに 1。
	recordFailureScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[3]) == 1 then
  return 1
end
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[2])
redis.call('HSET', KEYS[2], 'count', ARGV[2], 'last_failed_at', ARGV[3])
if ARGV[4] ~= '' then
  redis.call('HSET', KEYS[2], 'locked_until', ARGV[4])
end
redis.call('PEXPIRE', KEYS[2], ARGV[5])
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[3], '1', 'PX', ARGV[6])
return 1
`)

	// 間違いの記録を消して（ログインに成功した）、札を返す。
	// KEYS[1]＝札、KEYS[2]＝記録、KEYS[3]＝済みの印。ARGV[1]＝合言葉、ARGV[2]＝済みの印の期限（ミリ秒）。
	// 答えの決まりは、上の台本と同じ。
	clearFailureScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[3]) == 1 then
  return 1
end
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[2])
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[3], '1', 'PX', ARGV[2])
return 1
`)

	// 札を返すだけ（記録は変えない）。KEYS[1]＝札、KEYS[2]＝済みの印。ARGV[1]＝合言葉、ARGV[2]＝済みの印の期限（ミリ秒）。
	// 自分の札のときだけ消す（期限が切れてほかの処理に渡った札を、間違って消さない）。
	// 済みの印は、いつも置く（このあと遅れて届く古い頼みに、札を置かせないため）。
	releaseTurnScript = redis.NewScript(`
local released = 0
if redis.call('GET', KEYS[1]) == ARGV[1] then
  released = redis.call('DEL', KEYS[1])
end
redis.call('SET', KEYS[2], '1', 'PX', ARGV[2])
return released
`)
)

// FailureStore は、ログインを間違えた記録の置き場。
type FailureStore struct {
	rdb      redis.UniversalClient
	prefix   string
	turnTTL  time.Duration
	turnHold time.Duration
	turnWait time.Duration
	// 札が取れなかったとき、取り直すまでの間（turnPollInterval）。テストだけが 0 にする（取り消しとタイマーを同時に来させるため）。
	turnPoll time.Duration
	// 返し直しの枠。入れられたら返し直し、終わったら抜く（turnReleaseRetrySlots）。
	retrySlots chan struct{}
	// 裏で動いている返し直しの見張り（サーバーを止めるときに、起こして終わるのを待つ。Shutdown）。
	retries *releaseRetries
	// 札を返せなかった知らせ（種類ごと）。Redis が遅い間に、失敗のたびに 1 行ずつ出て記録が読めなくならないよう、
	// 1 分に 1 回までにする（releaseWarnEvery）。止めている途中の「返し直しません」は、止めるときだけで数が少ないので絞らない。
	warnRetry, warnFull, warnGiveUp, warnLastTry *logLimiter
	// 閉じたら、順番を待っているログインは待つのをやめる（StopWaiting）。
	stopWait     chan struct{}
	stopWaitOnce sync.Once
	// テストのときだけ使う口（要件定義書の Q-277）。札をほかの処理が持っていて断られるたびに、そのログインの合言葉で呼ぶ。
	// テストは、これで「順番を待ち始めた」「何人が待っている」を時間ではなく数で知る。本番では nil のままで、何もしない。
	onTurnBusy func(token string)
}

// releaseWarnLimiters は、札を返せなかった知らせの見張りを全部返す（止めるときに、省いた数を書き出すため）。
func (f *FailureStore) releaseWarnLimiters() []*logLimiter {
	return []*logLimiter{f.warnRetry, f.warnFull, f.warnGiveUp, f.warnLastTry}
}

// 札を返せなかった知らせを出す間（同じ種類は、この間に 1 回まで）。
const releaseWarnEvery = time.Minute

// logLimiter は、同じ知らせ（msg）を出しすぎないための見張り。every の間に 1 回だけ出し、その間に省いた数は、
// 次に出す知らせに skipped として書く（どれだけ起きたかは分かる）。次が来ないまま止めるときは、flush で書き出す。
// いくつもの流れから同時に呼んでよい。
type logLimiter struct {
	msg     string
	mu      sync.Mutex
	every   time.Duration
	last    time.Time
	skipped int
	// flush のあとは true。止めたあとに来た知らせは、次がないので絞らずに毎回出す（黙って消さない）。
	flushed bool
}

func newLogLimiter(every time.Duration, msg string) *logLimiter {
	return &logLimiter{msg: msg, every: every}
}

// flush は、省いたままの数があれば、知らせを 1 行出して書き出す（サーバーを止めるとき。次の知らせが来ないため）。
func (l *logLimiter) flush() {
	l.mu.Lock()
	skipped := l.skipped
	l.skipped = 0
	l.flushed = true
	l.mu.Unlock()
	if skipped > 0 {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, l.msg+"（止める前の 1 分に省いた数）", nil, "skipped", skipped)
	}
}

// warn は、間を過ぎていれば知らせを出し、過ぎていなければ数だけ数える。
func (l *logLimiter) warn(args ...any) {
	msg := l.msg
	l.mu.Lock()
	now := time.Now()
	if !l.flushed && !l.last.IsZero() && now.Sub(l.last) < l.every {
		l.skipped++
		l.mu.Unlock()
		return
	}
	skipped := l.skipped
	l.skipped = 0
	l.last = now
	l.mu.Unlock()
	if skipped > 0 {
		args = append(args, "skipped", skipped)
	}
	// 呼び出しの外（裏の返し直し）から呼ばれるので、呼び出しの札は持たない。
	reqctx.LogFailure(context.Background(), slog.LevelWarn, msg, nil, args...)
}

// releaseRetries は、裏で動いている返し直しの見張り。
//
// 止める（stop）と、眠っている返し直しはすぐ起きて最後に 1 回だけ返し、終わる。止めたあとは、新しい返し直しを始めない。
// 数える（wg）のを足すのは、止めていないのを鍵（mu）の中で確かめてからだけ。だから、止めて待ち始めたあとに
// 数が増えることはない（sync.WaitGroup の決まり：待っている間に 0 から足してはいけない）。
type releaseRetries struct {
	mu      sync.Mutex
	stopped bool
	stop    chan struct{}
	wg      sync.WaitGroup
	// まだ終わっていない返し直しの数（mu で守る）。Shutdown が「期限と終わりが同時」のときに、
	// 終わったかどうかを正しく答えるために数える（wg は、数を読めないため）。
	active int
}

// begin は、返し直しを 1 つ始めてよいかを答える（止めていなければ数に足す）。true なら、終わったら end を呼ぶ。
func (r *releaseRetries) begin() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped {
		return false
	}
	r.wg.Add(1)
	r.active++
	return true
}

func (r *releaseRetries) end() {
	r.mu.Lock()
	r.active--
	r.mu.Unlock()
	r.wg.Done()
}

// sleep は、d だけ眠る。止められたら、すぐ起きて true を返す。
func (r *releaseRetries) sleep(d time.Duration) (stopping bool) {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		// 時間と止める合図が同時に来て、時間が選ばれたときも、止められていれば true にする
		// （false にすると、止めたあとの「最後に 1 回だけ」が 2 回になり、最後の周では知らせの種類もずれる）。
		select {
		case <-r.stop:
			return true
		default:
			return false
		}
	case <-r.stop:
		return true
	}
}

// Shutdown は、裏で動いている札の返し直しを止める。眠っているものはすぐ起こして最後に 1 回だけ返させ、
// 全部が終わるのを ctx が終わるまで待つ。終わりきったら true。止めたあとに札を返せなかったときは、返し直さない。
// サーバーを止めるとき、Redis との接続を閉じる前に呼ぶ（閉じてからでは、返し直しが届かず、札が期限まで残る）。
// 2 回呼んでもよい。
func (f *FailureStore) Shutdown(ctx context.Context) bool {
	r := f.retries
	r.mu.Lock()
	if !r.stopped {
		r.stopped = true
		close(r.stop)
	}
	r.mu.Unlock()
	done := make(chan struct{})
	go func() {
		r.wg.Wait()
		close(done)
	}()
	finished := true
	select {
	case <-done:
	case <-ctx.Done():
		// 期限と終わりが同時に来て、期限が選ばれたときは、数で決める（全部終わっていれば true）。
		// done を閉じる流れがまだ動いていなくても、数は end の時点で減っているので正しく答えられる。
		r.mu.Lock()
		finished = r.active == 0
		r.mu.Unlock()
	}
	// 省いたままの知らせの数を書き出す（このあとは次の知らせが来ないので、書かないと記録から黙って消える）。
	for _, l := range f.releaseWarnLimiters() {
		l.flush()
	}
	return finished
}

// StopWaiting は、同じ ID の順番を待っているログインに、待つのをやめさせる（待たずに「今はログインできません」を返す）。
// このあとに来たログインも、札が空いていなければ待たない（空いていれば取って進む）。2 回呼んでもよい。
//
// サーバーを止めるとき、呼び出しを止める（http.Server.Shutdown）より前に呼ぶ。待ったままだと、止めるときの待ち
// （10 秒）に間に合わず、Redis が先に閉じる。そのあとで札を取って返そうとしても届かず、札が期限（30 秒）まで残って、
// 入れかえで動いているほかのサーバーで、その ID のログインが「今はログインできません」になる。
// 待っていたログインは札を持っていないので、返さなくてよい。利用者がもう一度押せば、新しいサーバーで入れる。
func (f *FailureStore) StopWaiting() {
	f.stopWaitOnce.Do(func() { close(f.stopWait) })
}

// NewFailureStore は、間違いの記録の置き場を作る。
// prefix は、記録の名前の頭（普通は DefaultRedisPrefix。テストでは、テストごとに別の頭を渡す）。
func NewFailureStore(rdb redis.UniversalClient, prefix string) *FailureStore {
	return &FailureStore{
		rdb:         rdb,
		prefix:      prefix,
		turnTTL:     defaultTurnTTL,
		turnHold:    defaultTurnHold,
		turnWait:    defaultTurnWait,
		turnPoll:    turnPollInterval,
		retrySlots:  make(chan struct{}, turnReleaseRetrySlots),
		retries:     &releaseRetries{stop: make(chan struct{})},
		stopWait:    make(chan struct{}),
		warnRetry:   newLogLimiter(releaseWarnEvery, "順番の札を返せませんでした。少し待って返し直します"),
		warnFull:    newLogLimiter(releaseWarnEvery, "順番の札を返せませんでした。返し直しの枠がいっぱいなので、札は期限で消えます"),
		warnGiveUp:  newLogLimiter(releaseWarnEvery, "順番の札を返し直せませんでした。札は期限で消えます"),
		warnLastTry: newLogLimiter(releaseWarnEvery, "止める前の最後の返し直しも失敗しました。札は期限で消えます"),
	}
}

// 名前の中の { } は、Redis を何台かに分けて使う形（クラスター）にしたときのための印。
// { } の中が同じ名前は、同じ台に置かれる。札と記録が同じ台にないと、1 つの台本で両方を扱えない。
func (f *FailureStore) recordKey(loginID string) string {
	return f.prefix + "login:fail:{" + loginID + "}"
}

func (f *FailureStore) turnKey(loginID string) string {
	return f.prefix + "login:turn:{" + loginID + "}"
}

// doneKey は、済みの印の名前。合言葉ごとに別の名前になる。
func (f *FailureStore) doneKey(loginID, token string) string {
	return f.prefix + "login:done:{" + loginID + "}:" + token
}

// doneTTL は、済みの印を残す長さ。札の期限の 2 倍。
// 遅れて届く古い頼みは、つなぐ部品が待つ長さ（数秒）のうちに届くので、これで足りる。
func (f *FailureStore) doneTTL() time.Duration {
	return 2 * f.turnTTL
}

// failureRecord は、1 つの ID の間違いの記録。
type failureRecord struct {
	// 続けて間違えた回数。記録がなければ 0。
	count int
	// 最後に間違えた時刻。記録がなければゼロの時刻。
	lastFailedAt time.Time
	// この時刻までログインを受け付けない。止めていなければゼロの時刻。
	lockedUntil time.Time
}

// loginTurn は、取った順番の札。持っている間、同じ ID のほかのログインは待つ。
type loginTurn struct {
	store   *FailureStore
	loginID string
	// 自分の合言葉。札に書いてあるのがこれなら、札はまだ自分のもの。
	token string
	// 結果を書いて札を返したあとは true。あとから release を呼んでも、何もしない。
	done bool
}

// begin は、その ID の順番の札を取り、今の間違いの記録を読む。
// 札は、recordFailure・clear・release のどれかで返す。
func (f *FailureStore) begin(ctx context.Context, loginID string) (*loginTurn, failureRecord, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return nil, failureRecord{}, fmt.Errorf("乱数を作れません: %w", err)
	}
	turn := &loginTurn{store: f, loginID: loginID, token: hex.EncodeToString(raw)}
	turnKeys := []string{f.turnKey(loginID), f.doneKey(loginID, turn.token)}

	deadline := time.Now().Add(f.turnWait)
	for {
		got, err := f.runScript(ctx, acquireTurnScript, turnKeys, turn.token, f.turnTTL.Milliseconds())
		if err != nil {
			// 返事が届かなかっただけで、札は取れていたかもしれない。残っていれば返す。
			turn.release()
			return nil, failureRecord{}, unavailable("順番の札を取れません", err)
		}
		if got == 1 {
			break
		}
		if f.onTurnBusy != nil {
			f.onTurnBusy(turn.token)
		}
		// 待つ長さの確かめより先に、相手がいるかを見る。待つ長さがちょうど切れたのと取り消しが重なっても、
		// 取り消しのまま返す（「Redis に届かない」の 503 にしない）。
		if err := ctx.Err(); err != nil {
			return nil, failureRecord{}, err
		}
		if !time.Now().Before(deadline) {
			return nil, failureRecord{}, unavailable("順番の札を取れません", errors.New("待つ長さをこえました"))
		}
		if err := f.waitRetry(ctx); err != nil {
			return nil, failureRecord{}, err
		}
	}

	stepCtx, cancel := context.WithTimeout(ctx, redisStepTimeout)
	defer cancel()
	fields, err := f.rdb.HGetAll(stepCtx, f.recordKey(loginID)).Result()
	if err != nil {
		turn.release()
		return nil, failureRecord{}, unavailable("間違いの記録を読めません", err)
	}
	rec, err := parseFailureRecord(fields)
	if err != nil {
		// 読めない記録を「記録なし」として通さない（通すと、止めていた ID がまた試せてしまう）。
		turn.release()
		return nil, failureRecord{}, unavailable("間違いの記録が読めない形です", err)
	}
	return turn, rec, nil
}

// waitRetry は、札を取り直す前に turnPoll だけ待つ。待てたら nil。相手がいなくなったら取り消しのまま、
// サーバーを止め始めたら（StopWaiting）ErrLoginUnavailable を返す。
// 取り消し・止める合図・タイマーのうち 2 つ以上が同時に来ると、select はどれかを気まぐれに選ぶ。
// どれが選ばれても、取り消しがいちばん先（相手がいないなら、そのことをそのまま返す。取り消した ctx で
// Redis へ頼んで「Redis に届かない」の 503 にしない）、次が止める合図、になるようにする。
func (f *FailureStore) waitRetry(ctx context.Context) error {
	timer := time.NewTimer(f.turnPoll)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		// 待っている間に、相手がいなくなった。
		return ctx.Err()
	case <-f.stopWait:
		// サーバーを止め始めた。札を持っていないので、返さずに終わる（StopWaiting）。
		if err := ctx.Err(); err != nil {
			return err
		}
		return unavailable("順番の札を取れません", errors.New("サーバーを止めています"))
	case <-timer.C:
		if err := ctx.Err(); err != nil {
			return err
		}
		// タイマーと止める合図が同時なら、止める合図のほうにする（もう 1 回 Redis へ頼まない）。
		select {
		case <-f.stopWait:
			return unavailable("順番の札を取れません", errors.New("サーバーを止めています"))
		default:
			return nil
		}
	}
}

// parseFailureRecord は、Redis から読んだ項目を記録に直す。項目が 1 つもなければ、記録なし（回数 0）。
func parseFailureRecord(fields map[string]string) (failureRecord, error) {
	if len(fields) == 0 {
		return failureRecord{}, nil
	}
	count, err := strconv.Atoi(fields["count"])
	if err != nil || count < 0 {
		return failureRecord{}, fmt.Errorf("count が数ではありません: %q", fields["count"])
	}
	lastFailed, err := strconv.ParseInt(fields["last_failed_at"], 10, 64)
	if err != nil {
		return failureRecord{}, fmt.Errorf("last_failed_at が数ではありません: %q", fields["last_failed_at"])
	}
	rec := failureRecord{count: count, lastFailedAt: time.UnixMicro(lastFailed)}
	if v, ok := fields["locked_until"]; ok {
		locked, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return failureRecord{}, fmt.Errorf("locked_until が数ではありません: %q", v)
		}
		rec.lockedUntil = time.UnixMicro(locked)
	}
	return rec, nil
}

// renew は、札がまだ自分のものかを確かめて、期限をのばす。パスワードを確かめる直前に呼ぶ。
// 札がもう自分のものでなければ（順番待ちや DB の返事が遅くて、期限が切れた）、エラーを返す。
// このとき、呼ぶ側はパスワードを確かめない（札を持たない処理が確かめると、同じ ID を 2 つの処理が同時に試せてしまう）。
func (t *loginTurn) renew(ctx context.Context) error {
	f := t.store
	mine, err := f.runScript(ctx, renewTurnScript, []string{f.turnKey(t.loginID)}, t.token, f.turnTTL.Milliseconds())
	if err != nil {
		return unavailable("順番の札を確かめられません", err)
	}
	if mine != 1 {
		return unavailable("順番の札を確かめられません", errors.New("順番の札の期限が切れていました"))
	}
	return nil
}

// recordFailure は、間違いの記録を書いて、札を返す。keep は、記録を残しておく長さ（過ぎると Redis が消す）。
func (t *loginTurn) recordFailure(ctx context.Context, rec failureRecord, keep time.Duration) error {
	lockedUntil := ""
	if !rec.lockedUntil.IsZero() {
		lockedUntil = strconv.FormatInt(ceilMicro(rec.lockedUntil), 10)
	}
	f := t.store
	// 札を返すところまで、この 1 回でやり切る。途中で失敗しても、あとの release がもう一度返そうとする。
	wrote, err := f.runScript(ctx, recordFailureScript,
		[]string{f.turnKey(t.loginID), f.recordKey(t.loginID), f.doneKey(t.loginID, t.token)},
		t.token, rec.count, ceilMicro(rec.lastFailedAt), lockedUntil, keep.Milliseconds(), f.doneTTL().Milliseconds())
	if err != nil {
		return unavailable("間違いの記録を書けません", err)
	}
	if wrote != 1 {
		return unavailable("間違いの記録を書けません", errors.New("順番の札の期限が切れていました"))
	}
	t.done = true
	return nil
}

// clear は、間違いの記録を消して（ログインに成功した）、札を返す。
func (t *loginTurn) clear(ctx context.Context) error {
	f := t.store
	cleared, err := f.runScript(ctx, clearFailureScript,
		[]string{f.turnKey(t.loginID), f.recordKey(t.loginID), f.doneKey(t.loginID, t.token)},
		t.token, f.doneTTL().Milliseconds())
	if err != nil {
		return unavailable("間違いの記録を消せません", err)
	}
	if cleared != 1 {
		return unavailable("間違いの記録を消せません", errors.New("順番の札の期限が切れていました"))
	}
	t.done = true
	return nil
}

// release は、札を返す。もう返していれば、何もしない。
// 返せなくても、エラーにしない。呼んだ処理（ログインの返事）は待たせずに、裏で少し待って返し直す
// （turnReleaseRetryDelays）。それでも返せなければ、札は期限で消える。その間、同じ ID のログインが待つ。
func (t *loginTurn) release() {
	if t.done {
		return
	}
	t.done = true
	// 裏の処理が、あとで書き換わるかもしれない欄（テストが期限を変える、など）を読まないよう、
	// 返すのに要る値は、ここで全部取り出しておく。
	f := t.store
	req := releaseRequest{
		rdb:     f.rdb,
		keys:    []string{f.turnKey(t.loginID), f.doneKey(t.loginID, t.token)},
		token:   t.token,
		doneTTL: f.doneTTL().Milliseconds(),
	}
	err := req.try()
	if err == nil || errors.Is(err, redis.ErrClosed) {
		// 接続を閉じたあと（サーバーを止めた・テストの後片づけ）は、返し直しても届かないので、何もしない。
		return
	}
	// 「その ID のログインが、しばらく待たされた」原因を、あとで追えるように残す。ID そのものは書かない。
	retries := f.retries
	if !retries.begin() {
		reqctx.LogFailure(context.Background(), slog.LevelWarn, "順番の札を返せませんでした。サーバーを止めている途中なので返し直しません。札は期限で消えます", err)
		return
	}
	slots := f.retrySlots
	select {
	case slots <- struct{}{}:
	default:
		// 知らせを先に出してから、数を減らす（減らしたあとだと、止めるときの書き出し（Shutdown）が先に済み、
		// この知らせが数えられたまま書かれないことがある）。
		f.warnFull.warn("error", err)
		retries.end()
		return
	}
	f.warnRetry.warn("error", err)
	// 間の一覧と知らせの見張りも、ここで取り出しておく（裏の処理が、テストの書き換えと重ならないように）。
	delays := turnReleaseRetryDelays
	giveUp, lastTry := f.warnGiveUp, f.warnLastTry
	go func() {
		defer retries.end()
		defer func() { <-slots }()
		last := err
		for i, delay := range delays {
			// 間に 0〜turnReleaseJitter 割のばらつきを足す。止められたら、すぐ起きて最後に 1 回だけ返す。
			stopping := retries.sleep(delay + time.Duration(mathrand.Float64()*turnReleaseJitter*float64(delay)))
			last = req.try()
			if last == nil || errors.Is(last, redis.ErrClosed) {
				return
			}
			if stopping {
				lastTry.warn("error", last)
				return
			}
			slog.Debug("順番の札の返し直しに失敗しました", "attempt", i+1, "error", last)
		}
		giveUp.warn("error", last)
	}()
}

// releaseRequest は、札を返す頼みに要る値（裏で返し直すときも、同じものを使う）。
type releaseRequest struct {
	rdb     redis.UniversalClient
	keys    []string
	token   string
	doneTTL int64
}

// try は、札を 1 回返してみる（自分の合言葉の札だけを消し、済みの印を置く。何回届いても同じ結果）。
func (r releaseRequest) try() error {
	// 元の ctx が終わっていても（相手がいなくなった、など）、札は返す。
	ctx, cancel := context.WithTimeout(context.Background(), turnReleaseTimeout)
	defer cancel()
	return releaseTurnScript.Run(ctx, r.rdb, r.keys, r.token, r.doneTTL).Err()
}

// runScript は、台本を動かして、返ってきた数を返す。
func (f *FailureStore) runScript(ctx context.Context, script *redis.Script, keys []string, args ...any) (int64, error) {
	stepCtx, cancel := context.WithTimeout(ctx, redisStepTimeout)
	defer cancel()
	return script.Run(stepCtx, f.rdb, keys, args...).Int64()
}

// ceilMicro は、時刻をマイクロ秒に直す。端数は切り上げる
// （切り捨てると、止めている時刻・数え直す時刻が、決めた長さよりほんの少し早く来てしまう）。
func ceilMicro(t time.Time) int64 {
	micro := t.UnixMicro()
	if t.Nanosecond()%1000 != 0 {
		micro++
	}
	return micro
}
