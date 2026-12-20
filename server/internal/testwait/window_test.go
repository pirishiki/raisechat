package testwait

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// 試しの枠（Window。要件定義書の Q-550）の「いまの状態 × 起きた出来事」を 1 マスずつ確かめる（DB 設計書 5.1 の「検索の枠のテストの作り方」）。
// 状態：S1 生きている／S2 Expire で切れた／S3 本物の時間で切れた／S4 親が終わった（取り消し・時間切れ・まだ伝わっていない）／S5 cancel で終わった。
// 出来事：E1 Expire／E2 親が終わる／E3 本物の時間が来る／E4 cancel／E5 読む／E6 Expire をもう一度／E7 E1 と E2 が同時／E8 子の ctx を作る。
// 全マスは TestWindowMatrix（7 状態 × 6 出来事）、同時に起きる組み合わせは TestWindowExpireRacesParent・TestWindowExpireRaces。

// openWindow は、見切りの長さの枠を作る（本物の時間では、テストの間に切れない）。
func openWindow(t *testing.T, parent context.Context) (*Window, context.CancelFunc) {
	t.Helper()
	ctx, cancel := NewWindow(parent, GiveUp)
	t.Cleanup(cancel)
	w, ok := ctx.(*Window)
	if !ok {
		t.Fatalf("NewWindow が *Window を返しません: %T", ctx)
	}
	return w, cancel
}

// waitDone は、ctx の Done が閉じるのを待つ（見切りつき。合否ではない）。
func waitDone(t *testing.T, ctx context.Context, label string) {
	t.Helper()
	select {
	case <-ctx.Done():
	case <-After():
		t.Fatalf("%s: Done が閉じません", label)
	}
}

func closed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// S1 × E5：生きている枠は、Err が nil・Done は開いたまま・期限は本物の枠のもの。
func TestWindowAlive(t *testing.T) {
	w, _ := openWindow(t, context.Background())
	if err := w.Err(); err != nil {
		t.Errorf("Err = %v、ほしいのは nil", err)
	}
	if closed(w.Done()) {
		t.Error("生きているのに Done が閉じています")
	}
	if _, ok := w.Deadline(); !ok {
		t.Error("期限がありません（本物の枠の期限を見せるはず）")
	}
	if c := context.Cause(w); c != nil {
		t.Errorf("Cause = %v、ほしいのは nil", c)
	}
}

// S1 × E1 → S2、S2 × E6・E2・E4・E8：切ったら、その場で Done が閉じ、理由は DeadlineExceeded のまま変わらない。
func TestWindowExpire(t *testing.T) {
	parent, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()
	w, cancel := openWindow(t, parent)
	w.Expire()
	if !closed(w.Done()) {
		t.Fatal("Expire から戻っても Done が閉じていません")
	}
	want := func(label string) {
		t.Helper()
		if err := w.Err(); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: Err = %v、ほしいのは DeadlineExceeded", label, err)
		}
		if c := context.Cause(w); !errors.Is(c, context.DeadlineExceeded) {
			t.Errorf("%s: Cause = %v、ほしいのは DeadlineExceeded", label, c)
		}
	}
	want("切った直後")
	w.Expire()
	want("もう一度切ったあと")
	cancelParent()
	want("親が終わったあと")
	cancel()
	want("cancel のあと")

	// E8：子の ctx は、本物の枠の子と同じく、DeadlineExceeded を受け継ぐ。
	child, stop := context.WithCancel(w)
	defer stop()
	waitDone(t, child, "子")
	if err := child.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("子の Err = %v、ほしいのは DeadlineExceeded", err)
	}
	// 打ち切られない札（WithoutCancel）は、切れない。
	if err := context.WithoutCancel(w).Err(); err != nil {
		t.Errorf("WithoutCancel の Err = %v、ほしいのは nil", err)
	}
}

// E8（切る前に作った子）：子を作ってから切っても、子は DeadlineExceeded になる。
func TestWindowChildBeforeExpire(t *testing.T) {
	w, _ := openWindow(t, context.Background())
	child, stop := context.WithCancel(w)
	defer stop()
	w.Expire()
	waitDone(t, child, "子")
	if err := child.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("子の Err = %v、ほしいのは DeadlineExceeded", err)
	}
}

// S1 × E2 → S4、S4 × E1：親が先に取り消されたら、理由は Canceled のまま。あとで切っても変わらない。
func TestWindowParentCanceledFirst(t *testing.T) {
	parent, cancelParent := context.WithCancel(context.Background())
	w, _ := openWindow(t, parent)
	cancelParent()
	waitDone(t, w, "枠")
	w.Expire()
	if err := w.Err(); !errors.Is(err, context.Canceled) {
		t.Errorf("Err = %v、ほしいのは Canceled（先に決まった親の理由）", err)
	}
	if w.expired {
		t.Error("親が先に終わったのに、切ったことになっています")
	}
}

// endedParent は、終わった（Err が返る）が、そのことがまだ子へ伝わっていない親（自作の ctx で、子へ伝わるのが別の流れになる間）。
type endedParent struct{ context.Context }

func (endedParent) Err() error { return context.Canceled }

// S4 の手前（親は終わったが、まだ伝わっていない）× E1：切ったことにしない（伝わったあとに、親の理由が残るように）。
func TestWindowParentEndedNotYetPropagated(t *testing.T) {
	w, _ := openWindow(t, endedParent{context.Background()})
	w.Expire()
	if w.expired {
		t.Error("親がもう終わっているのに、切ったことになっています（あとで親の理由が上書きされます）")
	}
}

// S4（親の期限切れ）× E1：親が先に時間切れになったら、理由は親の DeadlineExceeded。切っても、切ったことにならない。
// 親の時間切れは、本物の時間を待たずに作るため、切った試しの枠を親にする。
func TestWindowParentDeadlineFirst(t *testing.T) {
	parent, _ := openWindow(t, context.Background())
	parent.Expire()
	w, _ := openWindow(t, parent)
	waitDone(t, w, "枠")
	w.Expire()
	if err := w.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("Err = %v、ほしいのは DeadlineExceeded（親の理由）", err)
	}
	if w.expired {
		t.Error("親が先に終わったのに、切ったことになっています")
	}
}

// S1 × E3 → S3、S3 × E1：本物の時間が先に来たら（長さ 0 の枠は、作ったときにもう切れている）、理由は DeadlineExceeded。
func TestWindowRealTimeFirst(t *testing.T) {
	ctx, cancel := NewWindow(context.Background(), 0)
	defer cancel()
	w := ctx.(*Window)
	waitDone(t, w, "枠")
	w.Expire()
	if err := w.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("Err = %v、ほしいのは DeadlineExceeded", err)
	}
	if w.expired {
		t.Error("本物の時間が先に来たのに、切ったことになっています")
	}
}

// S1 × E4 → S5、S5 × E1：cancel が先なら、理由は Canceled のまま。
func TestWindowCancelFirst(t *testing.T) {
	w, cancel := openWindow(t, context.Background())
	cancel()
	waitDone(t, w, "枠")
	w.Expire()
	if err := w.Err(); !errors.Is(err, context.Canceled) {
		t.Errorf("Err = %v、ほしいのは Canceled", err)
	}
}

// E7：切るのと親の取り消しが同時でも、理由はどちらか 1 つに決まり、そのあと変わらない。切ったことになったら DeadlineExceeded。
// どちらが先になるかは運なので、何回も繰り返す（-race でも見る）。
func TestWindowExpireRacesParent(t *testing.T) {
	for i := range 200 {
		parent, cancelParent := context.WithCancel(context.Background())
		w, _ := openWindow(t, parent)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); w.Expire() }()
		go func() { defer wg.Done(); cancelParent() }()
		wg.Wait()
		waitDone(t, w, "枠")
		first, second := w.Err(), w.Err()
		if first != second {
			t.Fatalf("%d 回目：理由が変わりました（%v → %v）", i+1, first, second)
		}
		if !errors.Is(first, context.DeadlineExceeded) && !errors.Is(first, context.Canceled) {
			t.Fatalf("%d 回目：Err = %v", i+1, first)
		}
		w.mu.Lock()
		expired := w.expired
		w.mu.Unlock()
		if expired && !errors.Is(first, context.DeadlineExceeded) {
			t.Fatalf("%d 回目：切ったのに Err = %v", i+1, first)
		}
		// Err と Cause（と子の Err）は食いちがわない（どちらが先でも同じ理由）。
		if c := context.Cause(w); !errors.Is(c, first) {
			t.Fatalf("%d 回目：Err = %v なのに Cause = %v", i+1, first, c)
		}
		child, stop := context.WithCancel(w)
		waitDone(t, child, "子")
		if err := child.Err(); err != first {
			t.Fatalf("%d 回目：Err = %v なのに子の Err = %v", i+1, first, err)
		}
		stop()
	}
}

// fakeTimed は、本物の時間を待たずに「時間が来た」を起こせる、枠の本物の時間の部分（親の子。親が終わったら、親の理由で終わる）。
// 全マスの表で、どの状態にも「本物の時間が来る」を起こすために使う（本物の時間は、TestWindowRealTimeFirst などで見る）。
// 中に、親の子の WithCancelCause（own）を持つ。「時間が来た」は own を印 errFired で切って起こし、親の取り消しとどちらが先かは
// own が 1 つに決める（先に決まった方が own の理由になる）。Cause は own から出るので、Err と食いちがわない
// （own を別の WithCancel にすると、時間が来たあとに親が終わったとき、Cause だけ親の理由になる）。
type fakeTimed struct {
	context.Context // own（値・期限・Cause は、ここから見せる）
	done            chan struct{}
	cut             context.CancelCauseFunc
	mu              sync.Mutex
	err             error
}

// errFired は、fakeTimed で「時間が来た」の印（本物の時間切れと同じく DeadlineExceeded として見える）。
var errFired = fmt.Errorf("試しの時間が来ました: %w", context.DeadlineExceeded)

func newFakeTimed(parent context.Context) (*fakeTimed, context.CancelFunc) {
	own, cut := context.WithCancelCause(parent)
	f := &fakeTimed{Context: own, done: make(chan struct{}), cut: cut}
	context.AfterFunc(own, func() {
		// own の理由が自分の印なら時間切れ、そうでなければ親の理由（own は親の Err を受け継ぐ）。
		if context.Cause(own) == errFired {
			f.end(context.DeadlineExceeded)
			return
		}
		f.end(own.Err())
	})
	return f, func() { cut(context.Canceled) }
}

// end は、先に決まった理由のまま、1 回だけ終わる。
func (f *fakeTimed) end(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return
	}
	f.err = err
	close(f.done)
}

// fire は「本物の時間が来た」を起こす（先に終わっていたら何もしない。本物の WithTimeout と同じ）。
func (f *fakeTimed) fire() { f.cut(errFired) }

func (f *fakeTimed) Done() <-chan struct{} { return f.done }

func (f *fakeTimed) Err() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.err
}

// notYetParent は、終わった（Err が返る）が、それがまだ子へ伝わっていない親（伝わるのは propagate を呼んだとき）。
type notYetParent struct {
	context.Context
	done chan struct{}
}

func (p notYetParent) Done() <-chan struct{} { return p.done }
func (notYetParent) Err() error              { return context.Canceled }

// 状態 × 出来事の全マス（DB 設計書 5.1 の表）。状態を作ってから出来事を起こし、理由（Err）・Cause・子の Err がそろうか、
// 決まった理由が変わらないかを見る。上の 1 本ずつのテストは、このうち順番の大事なマスを、名前をつけて見たもの。
func TestWindowMatrix(t *testing.T) {
	type built struct {
		w            *Window
		cancel       context.CancelFunc
		cancelParent func()
		fire         func()
		// propagate は、親の終わりを枠へ伝える（「まだ伝わっていない」状態だけ。ほかは nil）。
		propagate func()
	}
	// open は、本物の時間の部分を fakeTimed にした枠を作る。
	open := func(t *testing.T, parent context.Context) (*Window, context.CancelFunc, func()) {
		t.Helper()
		ft, stop := newFakeTimed(parent)
		ctx, cancel := newWindow(parent, ft, stop)
		t.Cleanup(cancel)
		return ctx.(*Window), cancel, ft.fire
	}
	states := []struct {
		name  string
		build func(t *testing.T) built
		want  error // 状態を作ったあとの理由（nil は生きている・まだ伝わっていない）
	}{
		{"生きている", func(t *testing.T) built {
			p, cp := context.WithCancel(context.Background())
			w, c, fire := open(t, p)
			return built{w, c, cp, fire, nil}
		}, nil},
		{"Expire で切れた", func(t *testing.T) built {
			p, cp := context.WithCancel(context.Background())
			w, c, fire := open(t, p)
			w.Expire()
			return built{w, c, cp, fire, nil}
		}, context.DeadlineExceeded},
		{"親が取り消された", func(t *testing.T) built {
			p, cp := context.WithCancel(context.Background())
			w, c, fire := open(t, p)
			cp()
			return built{w, c, cp, fire, nil}
		}, context.Canceled},
		{"親が時間切れ", func(t *testing.T) built {
			base, cp := context.WithCancel(context.Background())
			pw, _ := openWindow(t, base)
			pw.Expire()
			w, c, fire := open(t, pw)
			return built{w, c, cp, fire, nil}
		}, context.DeadlineExceeded},
		{"本物の時間で切れた", func(t *testing.T) built {
			p, cp := context.WithCancel(context.Background())
			w, c, fire := open(t, p)
			fire()
			return built{w, c, cp, fire, nil}
		}, context.DeadlineExceeded},
		{"cancel で終わった", func(t *testing.T) built {
			p, cp := context.WithCancel(context.Background())
			w, c, fire := open(t, p)
			c()
			return built{w, c, cp, fire, nil}
		}, context.Canceled},
		{"親は終わったが、まだ伝わっていない", func(t *testing.T) built {
			np := notYetParent{Context: context.Background(), done: make(chan struct{})}
			var once sync.Once
			propagate := func() { once.Do(func() { close(np.done) }) }
			t.Cleanup(propagate)
			w, c, fire := open(t, np)
			return built{w, c, propagate, fire, propagate}
		}, nil},
	}
	events := []struct {
		name string
		do   func(b built)
		// alive は、生きている枠に起こしたときの理由（終わった枠では、状態の理由のまま）。
		alive error
		// notYet は、親の終わりがまだ伝わっていない枠に起こし、そのあと伝わったときの理由。
		// 伝わる前に決まるのは、cancel（Canceled）と本物の時間（DeadlineExceeded）だけ。Expire は親が終わっているので切らない。
		notYet error
	}{
		{"Expire", func(b built) { b.w.Expire() }, context.DeadlineExceeded, context.Canceled},
		{"Expire をもう一度", func(b built) { b.w.Expire(); b.w.Expire() }, context.DeadlineExceeded, context.Canceled},
		// 親が終わっている状態に親の取り消しが来ても、何もしない（親は 1 回しか終わらない）。
		{"親が取り消される", func(b built) { b.cancelParent() }, context.Canceled, context.Canceled},
		{"本物の時間が来る", func(b built) { b.fire() }, context.DeadlineExceeded, context.DeadlineExceeded},
		{"cancel", func(b built) { b.cancel() }, context.Canceled, context.Canceled},
		{"読むだけ", func(built) {}, nil, context.Canceled},
	}
	for _, s := range states {
		for _, ev := range events {
			t.Run(s.name+"×"+ev.name, func(t *testing.T) {
				b := s.build(t)
				if s.want != nil {
					waitDone(t, b.w, "状態")
				}
				ev.do(b)
				want := s.want
				if b.propagate != nil {
					// 出来事を起こしてから、親の終わりを伝える（伝わったあとも、先に決まった理由は変わらない）。
					if ev.name == "Expire" || ev.name == "Expire をもう一度" {
						if b.w.expired {
							t.Error("親がもう終わっているのに、切ったことになっています")
						}
					}
					b.propagate()
					want = ev.notYet
				} else if want == nil {
					want = ev.alive
				}
				if want == nil {
					if err := b.w.Err(); err != nil {
						t.Fatalf("Err = %v、ほしいのは nil（生きている）", err)
					}
					child, stop := context.WithCancel(b.w)
					defer stop()
					if err := child.Err(); err != nil {
						t.Errorf("生きている枠の子の Err = %v", err)
					}
					return
				}
				waitDone(t, b.w, "出来事のあと")
				if err := b.w.Err(); err != want {
					t.Errorf("Err = %v、ほしいのは %v", err, want)
				}
				if c := context.Cause(b.w); !errors.Is(c, want) {
					t.Errorf("Cause = %v、ほしいのは %v", c, want)
				}
				// 子の ctx を作る（出来事のあとに作る子も、親と同じ理由）。
				child, stop := context.WithCancel(b.w)
				defer stop()
				waitDone(t, child, "子")
				if err := child.Err(); err != want {
					t.Errorf("子の Err = %v、ほしいのは %v", err, want)
				}
			})
		}
	}
}

// 同時に起きる組み合わせ（Expire × ほかの出来事）。どの回も、理由は 1 つに決まって変わらず、Err・Cause・子の Err がそろう。
func TestWindowExpireRaces(t *testing.T) {
	others := []struct {
		name string
		make func(t *testing.T) (*Window, func())
	}{
		{"cancel", func(t *testing.T) (*Window, func()) {
			w, c := openWindow(t, context.Background())
			return w, c
		}},
		{"Expire", func(t *testing.T) (*Window, func()) {
			w, _ := openWindow(t, context.Background())
			return w, w.Expire
		}},
		{"本物の時間（1 ナノ秒の枠）", func(t *testing.T) (*Window, func()) {
			ctx, c := NewWindow(context.Background(), time.Nanosecond)
			t.Cleanup(c)
			return ctx.(*Window), func() {}
		}},
	}
	for _, o := range others {
		t.Run(o.name, func(t *testing.T) {
			for i := range 200 {
				w, other := o.make(t)
				var wg sync.WaitGroup
				wg.Add(2)
				go func() { defer wg.Done(); w.Expire() }()
				go func() { defer wg.Done(); other() }()
				wg.Wait()
				waitDone(t, w, "枠")
				first, second := w.Err(), w.Err()
				if first != second || first == nil {
					t.Fatalf("%d 回目：理由が決まりません（%v → %v）", i+1, first, second)
				}
				if c := context.Cause(w); !errors.Is(c, first) {
					t.Fatalf("%d 回目：Err = %v なのに Cause = %v", i+1, first, c)
				}
				child, stop := context.WithCancel(w)
				waitDone(t, child, "子")
				if err := child.Err(); err != first {
					t.Fatalf("%d 回目：Err = %v なのに子の Err = %v", i+1, first, err)
				}
				stop()
			}
		})
	}
}

// E5（Value）：親の値をそのまま見せる（記録の番号など、reqctx が ctx に入れた値が届く）。
func TestWindowValue(t *testing.T) {
	type key struct{}
	w, _ := openWindow(t, context.WithValue(context.Background(), key{}, "あ"))
	if got := w.Value(key{}); got != "あ" {
		t.Errorf("Value = %v、ほしいのは あ", got)
	}
}

// ExpireWindow：試しの枠でない ctx には error を返す（口の付け忘れを見つける）。試しの枠なら切る。
func TestExpireWindow(t *testing.T) {
	if err := ExpireWindow(context.Background()); err == nil {
		t.Error("試しの枠でない ctx なのに、error を返しません")
	}
	w, _ := openWindow(t, context.Background())
	if err := ExpireWindow(w); err != nil {
		t.Fatalf("試しの枠なのに error: %v", err)
	}
	if !errors.Is(w.Err(), context.DeadlineExceeded) {
		t.Errorf("Err = %v、ほしいのは DeadlineExceeded", w.Err())
	}
}
