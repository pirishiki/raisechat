// Package testwait は、サーバーのテストが使う「止まらないための見切り」を 1 か所にまとめる（要件定義書の Q-274）。
//
// 見切りは、壊れたときに待ちつづけないための時間で、合否には使わない。
// うまくいけばすぐ終わる待ちにだけ使うので、長くしてもテストは遅くならない。
// 「来ない」を時間で決めることや、Sleep で何かが起きるのを待つことには使わない（Q-275）。
// あわせて、時間の枠のテスト用の置きかえ（Window・NewWindow・ExpireWindow。Q-550）も持つ。本物の時間を待たずに、ねらった所で枠を切るため。
// 本番のコードからは使わない（テストのファイルからだけ読む。product_hooks_test.go が見張る）。
package testwait

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// GiveUp は、どのテストでも同じ見切りの長さ。重い PC でも正しい作りが落ちないよう、十分に長くしてある。
const GiveUp = 60 * time.Second

// After は、見切りが来たら閉じる道を返す（select の中で「止まらないため」にだけ使う）。
func After() <-chan time.Time {
	return time.After(GiveUp)
}

// Context は、見切りつきの ctx を返す。テストが終わると自動で取り消す。
func Context(t testing.TB) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), GiveUp)
	t.Cleanup(cancel)
	return ctx
}

// Window は、時間の枠（検索の 5 秒など）のテスト用の置きかえ（要件定義書の Q-550）。
// 本物の枠（context.WithTimeout）を中に持ち、Expire で「今、時間が切れた」にする。
// 本物の時間が過ぎるのを待たずに、ねらった所で枠を切るために使う（短い枠にすると、遅い PC では、
// 枠の中で成功しないといけない文まで打ち切られて落ちるため。L-72）。
// 切れた理由は、本物の枠と同じく、最初に決まったもののまま変わらない。
// 本物の枠とちがう所（テストは、これに頼らない）：
//   - 親が終わったとき、外の Done が閉じるのは別の流れ（AfterFunc）なので、親の cancel から戻った直後は、まだ Err が nil のことがある。
//     親を終わらせたあとに理由を見るテストは、先に <-Done() を待つ。
//   - Expire のあとも、Deadline は本物の枠の期限（先の時刻）のまま（期限が過ぎたかを Deadline で見る所は、検索の道にない。
//     DB 設計書 5.1「検索の枠のテストの作り方」の F2）。
type Window struct {
	// Context は、中の ctx（本物の枠の子）。Deadline・Value は、ここのものをそのまま見せる。
	context.Context
	parent context.Context
	cut    context.CancelCauseFunc

	// done は、外に見せる Done。中の ctx の Done をそのまま見せない理由：Go の context は、親の Done が
	// 中の ctx と同じだと、子（WithCancel(w) など）を中の ctx に直接つなぎ、子の Err が中の理由（Canceled）になる。
	// 別の道にすると、子は親（w）の Err を受け継ぐ（Expire なら DeadlineExceeded。本物の枠の子と同じ）。
	done      chan struct{}
	closeOnce sync.Once

	mu      sync.Mutex
	expired bool
}

// NewWindow は、親 parent の下に、長さ d の本物の枠と、それを Expire で切れる置きかえを作る。
// 形は context.WithTimeout と同じ（製品の「枠の作り方」の口に、そのまま渡せる）。
func NewWindow(parent context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	// 本物の枠：Deadline を本物と同じにし、Expire しなくても長さ d で切れる（ふつうの検索と同じ）。
	timed, stopTimed := context.WithTimeout(parent, d)
	return newWindow(parent, timed, stopTimed)
}

// newWindow は、本物の時間の部分（timed：親の子で、時間が来たら DeadlineExceeded で終わる ctx）を受け取って枠を作る。
// テストでは、本物の時間を待たずに「時間が来た」を起こす timed を渡す（このパッケージのテストの全マスの表のため）。
func newWindow(parent, timed context.Context, stopTimed context.CancelFunc) (context.Context, context.CancelFunc) {
	inner, cut := context.WithCancelCause(timed)
	w := &Window{Context: inner, parent: parent, cut: cut, done: make(chan struct{})}
	// 親が終わった・本物の時間が来た・cancel を呼んだ、のどれでも、中の ctx が終わったら外の Done も閉じる。
	context.AfterFunc(inner, w.closeDone)
	return w, func() {
		cut(context.Canceled)
		stopTimed()
	}
}

func (w *Window) closeDone() { w.closeOnce.Do(func() { close(w.done) }) }

// Done は、枠が終わったら閉じる道。
func (w *Window) Done() <-chan struct{} { return w.done }

// Expire は、枠を「時間が切れた」にする。何回呼んでもよい。
// 親（呼び出し元）か枠が先に終わっていたら、何もしない（先に決まった理由のまま。本物の ctx と同じ）。
func (w *Window) Expire() {
	w.mu.Lock()
	defer w.mu.Unlock()
	// 親を直接見るのは、親が終わってから中の ctx へ伝わるまでの間（別の流れで伝わることがある）に、理由を上書きしないため。
	if w.expired || w.Context.Err() != nil || w.parent.Err() != nil {
		return
	}
	// 見たあとに親が終わることもある（親の取り消しは、この鍵の外で起きる）。切ったあとで、中の ctx の理由が
	// 自分の切った印かを見て、自分が先だったときだけ「切った」にする（Err と Cause が食いちがわないように）。
	w.cut(errExpired)
	if context.Cause(w.Context) != errExpired {
		return // 親か本物の時間が先だった。外の Done は、中の ctx が終わったのを見て閉じる（NewWindow の AfterFunc）
	}
	w.expired = true
	// 自分が切ったときは、Expire から戻ったときには、もう Done が閉じている（本物の cancel と同じ）。
	// 先に親か本物の時間で終わっていたとき（上の return）は、外の Done は AfterFunc が閉じる。
	w.closeDone()
}

// errExpired は、Expire で切ったときの印（Cause で見える。DeadlineExceeded を包むので、errors.Is では時間切れに見える）。
var errExpired = fmt.Errorf("試しの枠を切りました: %w", context.DeadlineExceeded)

// Err は、終わった理由。Done が閉じるまでは nil（context の決まり）。
// Expire で切ったときは context.DeadlineExceeded（本物の枠の時間切れと同じ）。それ以外は中の ctx の理由
// （本物の時間切れ・親の理由・cancel の Canceled）。WithCancelCause の Err は切った理由に関わらず Canceled なので、ここで置きかえる。
func (w *Window) Err() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	select {
	case <-w.done:
	default:
		return nil
	}
	if w.expired {
		return context.DeadlineExceeded
	}
	return w.Context.Err()
}

// ExpireWindow は、ctx が NewWindow の枠そのものなら切る。違えば error を返す
// （製品が枠の作り方の口を使っていない・テストが口を付け忘れた、を見つけるため。黙って本物の時間を待たない）。
// 製品が枠を WithValue などで包んでから口に渡す作りに変わったときも、ここで error になる（そのときは、包まれた中から枠を探す形に直す）。
func ExpireWindow(ctx context.Context) error {
	w, ok := ctx.(*Window)
	if !ok {
		return errors.New("時間の枠が testwait.NewWindow で作られていません（枠の作り方の口が使われていません）")
	}
	w.Expire()
	return nil
}
