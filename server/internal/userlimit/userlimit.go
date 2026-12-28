// Package userlimit は、ログインした人ごとの操作の回数を、サーバーのメモリーで数える
// （機能定義書の「2.6 操作の回数と、同時に進める数の上限」。場面の一覧は docs/matrix-user-limits.md）。
//
// 数え方：はじめは満タンで、上限の回数まで続けてできる。使った分は「期間÷上限」ごとに 1 回ずつ戻る。
// 「毎分 0 秒に 0 へ戻す」形にしないのは、境目の前後で 2 倍通り、待つ時間も長くなるため。
//
// サーバーを起動し直すと、満タンに戻る。サーバーを 2 台にすると、台ごとに数える（要件定義書の L-09）。
package userlimit

import (
	"sync"
	"time"
)

// sweepEvery は、満タンに戻った記録を片づける間隔。
const sweepEvery = time.Minute

// Rule は、1 種類の操作の上限（Period の間に Limit 回）。
type Rule struct {
	Limit  int
	Period time.Duration
}

// step は、1 回分が戻るまでの長さ。
func (r Rule) step() time.Duration { return r.Period / time.Duration(r.Limit) }

// key は、数える単位（人 × 種類）。
type key struct {
	userID int64
	kind   string
}

// Limiter は、回数を数える入れ物。いくつの流れから同時に呼んでもよい。
type Limiter struct {
	rules map[string]Rule
	now   func() time.Duration

	mu sync.Mutex
	// fullAt は、人 × 種類ごとの「満タンに戻る時刻」。記録がなければ満タン。
	// 残りの回数ではなく時刻を 1 つ持つので、時間がたった分を足して回る仕組みが要らない。
	fullAt  map[key]time.Duration
	sweptAt time.Duration
}

// Clock は、作った時からたった長さを返す時計を作る。PC の時計を直しても動かない（単調時計）。
func Clock() func() time.Duration {
	start := time.Now()
	return func() time.Duration { return time.Since(start) }
}

// New は、種類ごとの上限から Limiter を作る。now は、たった長さを返す時計（ふつうは Clock()）。
func New(rules map[string]Rule, now func() time.Duration) *Limiter {
	return &Limiter{rules: rules, now: now, fullAt: make(map[key]time.Duration)}
}

// Take は、1 回分を使う。使えなければ何も変えずに false と、使えるようになるまでの長さを返す。
func (l *Limiter) Take(userID int64, kind string) (wait time.Duration, ok bool) {
	r, known := l.rules[kind]
	if !known {
		// 種類の書きまちがいを、上限なしで通さない（表との突き合わせのテストが、先に見つける）。
		panic("userlimit: 知らない種類です: " + kind)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	// 時刻は鍵の中で読む。外で読むと、先に読んだ人があとから鍵を取り、時刻が戻って見える。
	now := l.now()
	if now-l.sweptAt >= sweepEvery {
		l.sweepLocked(now)
	}
	k := key{userID, kind}
	// 1 回使うと、満タンに戻る時刻が 1 回分だけ先へのびる。それが「今から期間 1 つ分」をこえるなら、もう残っていない。
	next := max(l.fullAt[k], now) + r.step()
	if over := next - (now + r.Period); over > 0 {
		return over, false
	}
	l.fullAt[k] = next
	return 0, true
}

// size は、持っている記録の数（テストで片づけを見る）。
func (l *Limiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.fullAt)
}

// sweepLocked は、満タンに戻った記録を消す。l.mu を持っているときに呼ぶ。
func (l *Limiter) sweepLocked(now time.Duration) {
	for k, at := range l.fullAt {
		if at <= now {
			delete(l.fullAt, k)
		}
	}
	l.sweptAt = now
}
