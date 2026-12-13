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
	"time"

	"github.com/redis/go-redis/v9"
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
	return fmt.Errorf("%w（%s）: %v", ErrLoginUnavailable, what, err)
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
	// 返し直しの枠。入れられたら返し直し、終わったら抜く（turnReleaseRetrySlots）。
	retrySlots chan struct{}
}

// NewFailureStore は、間違いの記録の置き場を作る。
// prefix は、記録の名前の頭（普通は DefaultRedisPrefix。テストでは、テストごとに別の頭を渡す）。
func NewFailureStore(rdb redis.UniversalClient, prefix string) *FailureStore {
	return &FailureStore{
		rdb:        rdb,
		prefix:     prefix,
		turnTTL:    defaultTurnTTL,
		turnHold:   defaultTurnHold,
		turnWait:   defaultTurnWait,
		retrySlots: make(chan struct{}, turnReleaseRetrySlots),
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
		if !time.Now().Before(deadline) {
			return nil, failureRecord{}, unavailable("順番の札を取れません", errors.New("待つ長さをこえました"))
		}
		timer := time.NewTimer(turnPollInterval)
		select {
		case <-ctx.Done():
			// 待っている間に、相手がいなくなった。
			timer.Stop()
			return nil, failureRecord{}, ctx.Err()
		case <-timer.C:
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
	slots := f.retrySlots
	select {
	case slots <- struct{}{}:
	default:
		slog.Warn("順番の札を返せませんでした。返し直しの枠がいっぱいなので、札は期限で消えます", "error", err)
		return
	}
	slog.Warn("順番の札を返せませんでした。少し待って返し直します", "error", err)
	go func() {
		defer func() { <-slots }()
		last := err
		for i, delay := range turnReleaseRetryDelays {
			// 間に 0〜turnReleaseJitter 割のばらつきを足す。
			time.Sleep(delay + time.Duration(mathrand.Float64()*turnReleaseJitter*float64(delay)))
			last = req.try()
			if last == nil || errors.Is(last, redis.ErrClosed) {
				return
			}
			slog.Debug("順番の札の返し直しに失敗しました", "attempt", i+1, "error", last)
		}
		slog.Warn("順番の札を返し直せませんでした。札は期限で消えます", "error", last)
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
