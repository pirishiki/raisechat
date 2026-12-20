package bench

// 確かめる決まり：DB 設計書 7.7「S2 の数え方・片づけ・旗・入口の表」の
//   - 表 2（S2 の片づけの道・8 行）：P-normal・P-dial1・P-dialN・P-parent・P-close5・P-twice・P-slow・P-recancel を 1 行 1 本
//   - 表 1 の下の箇条書き（fetch の中で since・began・返事の時刻・stopped を正しく渡すか）
//   - 表 4 の S2(…, jitterMs) の行（−1・1・1001 はエラー・線をつなぐ前に返す。0・2・1000 は受ける）
//
// 時間では待たない。線（s2Line）・つなぐ関数（dial）・読み（fetch）・時計（now）は偽物を渡す。
// 待つ所はチャンネルだけ（見切りは testwait.After のみ）。finish の待ちの上限を「すぐ過ぎる」にしたいときは 0 を渡す
// （読みが ctx の終わりまで戻らないので、上限の道に必ず入る）。

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// s2Long は、「全部終わる」場面で finish に渡す待ちの上限（上限の道に入らない長さ）。
const s2Long = time.Minute

var errS2Dial = errors.New("つなげない（偽）")

// s2FakeLine は、偽の線。Closed・Close を数える。
type s2FakeLine struct {
	f          *s2Fake
	closed     atomic.Bool
	closeCalls atomic.Int64
}

func (l *s2FakeLine) Closed() bool { return l.closed.Load() }

func (l *s2FakeLine) Close() {
	if l.f.onClose != nil {
		l.f.onClose(l)
	}
	l.closeCalls.Add(1)
	l.closed.Store(true)
}

// serverClose は、サーバーに閉じられた（ReasonSlow）まねをする。こちらの Close は数えない。
func (l *s2FakeLine) serverClose() { l.closed.Store(true) }

// s2Fake は、S2 のタブの外側（dial・fetch・now）の偽物と、その記録。
type s2Fake struct {
	t *testing.T

	// dial の決まり
	failDialAt int    // n 本目（1 から）で失敗する。0 なら失敗しない
	beforeFail func() // 失敗を返す直前に呼ぶ（つないだ線の知らせ・読みを動かすため）
	onClose    func(l *s2FakeLine)
	dialCalls  atomic.Int64

	// fetch の決まり
	fetchFn    func(ctx context.Context, tok string) (int, error)
	fetchCalls atomic.Int64
	inflight   atomic.Int64
	started    chan struct{} // fetch が入るたびに 1 つ送る（読み始めを待つため）

	// 時計：now を呼ぶたびに script の次の値を返す（尽きたら、最後の値から 1 秒ずつ進める）
	script []time.Duration
	nowN   atomic.Int64

	mu       sync.Mutex
	lines    []*s2FakeLine
	ons      []func(WSEvent)
	ctxs     []context.Context // fetch に渡された ctx
	startErr []error           // fetch に入った時点の ctx.Err()
	toks     map[string]int    // token ごとの fetch の数
}

func newS2Fake(t *testing.T) *s2Fake {
	return &s2Fake{t: t, started: make(chan struct{}, 4096), toks: map[string]int{}, script: []time.Duration{sec},
		fetchFn: func(context.Context, string) (int, error) { return okStatus, nil }}
}

func (f *s2Fake) deps() s2Deps { return s2Deps{dial: f.dial, fetch: f.fetch, now: f.now} }

func (f *s2Fake) now() time.Time {
	n := int(f.nowN.Add(1))
	if n <= len(f.script) {
		return at(int64(f.script[n-1]))
	}
	return at(int64(f.script[len(f.script)-1]) + int64(n-len(f.script))*int64(sec))
}

func (f *s2Fake) dial(_ context.Context, _ string, on func(WSEvent)) (s2Line, error) {
	n := f.dialCalls.Add(1)
	if f.failDialAt > 0 && int(n) == f.failDialAt {
		if f.beforeFail != nil {
			f.beforeFail()
		}
		return nil, errS2Dial
	}
	l := &s2FakeLine{f: f}
	f.mu.Lock()
	f.lines = append(f.lines, l)
	f.ons = append(f.ons, on)
	f.mu.Unlock()
	return l, nil
}

func (f *s2Fake) fetch(ctx context.Context, tok string) (int, error) {
	f.inflight.Add(1)
	defer f.inflight.Add(-1)
	f.fetchCalls.Add(1)
	f.mu.Lock()
	f.ctxs = append(f.ctxs, ctx)
	f.startErr = append(f.startErr, ctx.Err())
	f.toks[tok]++
	f.mu.Unlock()
	select {
	case f.started <- struct{}{}:
	default:
	}
	return f.fetchFn(ctx, tok)
}

// blockUntilCancel は、ctx が止まるまで戻らない読み（止められたら Canceled を包んで返す）。
func blockUntilCancel(ctx context.Context, _ string) (int, error) {
	<-ctx.Done()
	return 0, fmt.Errorf("読み: %w", ctx.Err())
}

func (f *s2Fake) emit(i int, typ string) {
	f.mu.Lock()
	on := f.ons[i]
	f.mu.Unlock()
	on(WSEvent{Type: typ})
}

func (f *s2Fake) emitAll(typ string) {
	f.mu.Lock()
	ons := append([]func(WSEvent){}, f.ons...)
	f.mu.Unlock()
	for _, on := range ons {
		on(WSEvent{Type: typ})
	}
}

// waitStarted は、fetch が n 回入るのを待つ。
func (f *s2Fake) waitStarted(n int) {
	f.t.Helper()
	for i := 0; i < n; i++ {
		select {
		case <-f.started:
		case <-testwait.After():
			f.t.Fatalf("fetch が %d 回目に入らない", i+1)
		}
	}
}

func (f *s2Fake) line(i int) *s2FakeLine {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lines[i]
}

func (f *s2Fake) lineCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.lines)
}

func (f *s2Fake) fetchCtx(i int) context.Context {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ctxs[i]
}

func s2NewTally() *Tally { return NewTally(at(0), 0, okStatus) }

// s2Within は、止まったままにならないように、f を別の流れで動かして見切りまで待つ。
func s2Within(t *testing.T, what string, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	select {
	case <-done:
	case <-testwait.After():
		t.Fatalf("%s が終わらない（止まったまま）", what)
	}
}

// s2Finish は、finish を見切りつきで呼ぶ。
func s2Finish(t *testing.T, s *s2Tabs, wait time.Duration) (closed int) {
	t.Helper()
	s2Within(t, "finish", func() { closed = s.finish(wait) })
	return closed
}

// s2AssertQuiet は、片づけのあとに、タブの係が残っていないことを確かめる
// （係は止まっている・読みは動いていない・止めたあとの知らせで読みが増えない・数えた読みと偽の fetch の数が合う）。
func s2AssertQuiet(t *testing.T, s *s2Tabs, f *s2Fake) {
	t.Helper()
	for i, tab := range s.tabs {
		tab.mu.Lock()
		running := tab.running
		tab.mu.Unlock()
		if running {
			t.Errorf("タブ %d の係が残っている", i)
		}
	}
	if n := f.inflight.Load(); n != 0 {
		t.Errorf("読みが %d 本、動いたまま", n)
	}
	before, tabsBefore := f.fetchCalls.Load(), s.fetches()
	if int64(tabsBefore) != before {
		t.Errorf("タブが数えた読み %d と、偽の fetch が呼ばれた数 %d が合わない", tabsBefore, before)
	}
	f.emitAll("message") // 止めたあとの知らせ：何も起きない
	if got := f.fetchCalls.Load(); got != before || s.fetches() != tabsBefore {
		t.Errorf("片づけのあとの知らせで読みが増えた: %d → %d", before, got)
	}
	f.mu.Lock()
	ctxs := append([]context.Context{}, f.ctxs...)
	f.mu.Unlock()
	for i, c := range ctxs {
		if c.Err() == nil {
			t.Errorf("読み %d の ctx が止められていない", i)
		}
	}
}

// ---- 表 2 ----

// P-normal：通常。最初の待ち → 閉じられた線を数える → shutdown → fetches・aborted・Tally。
func TestS2Tabs_P_normal(t *testing.T) {
	f := newS2Fake(t)
	f.script = []time.Duration{sec}
	unread := s2NewTally()
	s, err := openS2Tabs(testwait.Context(t), []string{"a", "b"}, 2, 0, unread, f.deps())
	if err != nil {
		t.Fatal(err)
	}
	if f.lineCount() != 4 || len(s.tabs) != 4 || len(s.lines) != 4 {
		t.Fatalf("人 2 × タブ 2 ＝ 4 本のはず: 線 %d・タブ %d", f.lineCount(), len(s.tabs))
	}
	f.emitAll("message")
	if closed := s2Finish(t, s, s2Long); closed != 0 {
		t.Errorf("閉じられた線は 0 のはずが %d", closed)
	}
	select {
	case <-s.drained:
	default:
		t.Error("finish のあと、最初の待ちの goroutine が終わっていない")
	}
	if s.fetches() != 4 || s.aborted.Load() != 0 {
		t.Errorf("読み %d・aborted %d（4・0 のはず）", s.fetches(), s.aborted.Load())
	}
	if sm := unread.Summary(); sm.OK != 4 || sm.Failed != 0 || sm.Untimed != 0 {
		t.Errorf("Tally: %+v（速さ 4 件のはず）", sm)
	}
	f.mu.Lock()
	toks := map[string]int{"a": f.toks["a"], "b": f.toks["b"]}
	f.mu.Unlock()
	if toks["a"] != 2 || toks["b"] != 2 {
		t.Errorf("token ごとの読み %v（a 2・b 2 のはず）", toks)
	}
	for i := 0; i < 4; i++ {
		if n := f.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
		}
	}
	s2AssertQuiet(t, s, f)
}

// P-dial1：DialWS が 1 本目で失敗。タブは動いていない。エラーを返す。
func TestS2Tabs_P_dial1(t *testing.T) {
	f := newS2Fake(t)
	f.failDialAt = 1
	s, err := openS2Tabs(testwait.Context(t), []string{"a", "b"}, 2, 0, s2NewTally(), f.deps())
	if s != nil || !errors.Is(err, errS2Dial) {
		t.Fatalf("s %v・err %v（nil と dial のエラーのはず）", s, err)
	}
	if f.dialCalls.Load() != 1 || f.lineCount() != 0 || f.fetchCalls.Load() != 0 {
		t.Errorf("dial %d 回・線 %d 本・読み %d 回（1・0・0 のはず）", f.dialCalls.Load(), f.lineCount(), f.fetchCalls.Load())
	}
}

// P-dialN：DialWS が最後の 1 本で失敗。つないだ線のタブが読み中・眠り中でも、止めて待って、線を全部閉じる。
func TestS2Tabs_P_dialN(t *testing.T) {
	for _, tc := range []struct {
		name   string
		jitter int
		wait   bool // 読みが始まるのを待つか（眠り中かもしれない道は待たない）
	}{
		{"読み中", 0, true},
		{"眠り中", 1000, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newS2Fake(t)
			f.fetchFn = blockUntilCancel
			f.failDialAt = 3
			// 眠り中の道は、ctx が止まるまで戻らない偽の眠りで、毎回必ず眠り中にする（眠りに入ったら slept に送る）。
			slept := make(chan struct{}, 8)
			deps := f.deps()
			if !tc.wait {
				deps.sleep = func(ctx context.Context, _ time.Duration) bool {
					slept <- struct{}{}
					<-ctx.Done()
					return false
				}
			}
			f.beforeFail = func() {
				f.emitAll("message") // つないだ 2 本のタブを動かす
				if tc.wait {
					f.waitStarted(2)
					return
				}
				for range 2 {
					select {
					case <-slept:
					case <-testwait.After():
						t.Fatal("タブが眠りに入らない")
					}
				}
			}
			s, err := openS2Tabs(testwait.Context(t), []string{"a", "b", "c"}, 1, tc.jitter, s2NewTally(), deps)
			if s != nil || !errors.Is(err, errS2Dial) {
				t.Fatalf("s %v・err %v（nil と dial のエラーのはず）", s, err)
			}
			if f.lineCount() != 2 {
				t.Fatalf("つないだ線は 2 本のはずが %d", f.lineCount())
			}
			for i := 0; i < 2; i++ {
				if n := f.line(i).closeCalls.Load(); n != 1 {
					t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
				}
			}
			if n := f.inflight.Load(); n != 0 {
				t.Errorf("読みが %d 本、動いたまま", n)
			}
			// 返ったあとの知らせで、読みが増えない（係が残っていない）。
			before := f.fetchCalls.Load()
			f.emitAll("message")
			if got := f.fetchCalls.Load(); got != before {
				t.Errorf("返ったあとに読みが増えた: %d → %d", before, got)
			}
			f.mu.Lock()
			ctxs := append([]context.Context{}, f.ctxs...)
			f.mu.Unlock()
			for i, c := range ctxs {
				if c.Err() == nil {
					t.Errorf("読み %d の ctx が止められていない", i)
				}
			}
		})
	}
}

// P-parent：親の ctx が終わっても係は止まらず（tabCtx は WithoutCancel）、そのあとの知らせで読む。通常と同じ shutdown。
func TestS2Tabs_P_parent(t *testing.T) {
	f := newS2Fake(t)
	f.script = []time.Duration{sec}
	parent, cancel := cancelledContext(t)
	unread := s2NewTally()
	s, err := openS2Tabs(parent, []string{"a"}, 1, 0, unread, f.deps())
	if err != nil {
		t.Fatal(err)
	}
	f.emit(0, "message")
	f.waitStarted(1)
	cancel() // Ctrl+C・stepCtx
	if parent.Err() == nil {
		t.Fatal("親の ctx が止まっていない")
	}
	f.emit(0, "message") // 親が終わったあとの知らせ
	f.waitStarted(1)
	f.mu.Lock()
	second := f.startErr[len(f.startErr)-1]
	f.mu.Unlock()
	if second != nil {
		t.Errorf("親の ctx が終わったあとの読みの ctx が止まっている: %v", second)
	}
	if closed := s2Finish(t, s, s2Long); closed != 0 {
		t.Errorf("閉じられた線は 0 のはずが %d", closed)
	}
	if s.fetches() != 2 {
		t.Errorf("読みは 2 回（親が終わる前と後）のはずが %d", s.fetches())
	}
	if n := f.line(0).closeCalls.Load(); n != 1 {
		t.Errorf("線の Close が %d 回（1 回のはず）", n)
	}
	s2AssertQuiet(t, s, f)
}

// P-close5：線を閉じ始めたとき、どのタブも読んでいない・止める合図が出ている・finish の待ちの goroutine が終わっている。
// 閉じる間（1 本 5 秒まで）に知らせが来ても、読みは動かない。
func TestS2Tabs_P_close5(t *testing.T) {
	f := newS2Fake(t)
	f.fetchFn = blockUntilCancel
	var s *s2Tabs
	var firstClose sync.Once
	f.onClose = func(*s2FakeLine) {
		firstClose.Do(func() {
			if n := f.inflight.Load(); n != 0 {
				t.Errorf("線を閉じ始めたとき、読みが %d 本動いている", n)
			}
			f.mu.Lock()
			ctxs := append([]context.Context{}, f.ctxs...)
			f.mu.Unlock()
			if len(ctxs) != 2 {
				t.Errorf("読みの ctx が %d 個（2 個のはず）", len(ctxs))
			}
			for i, c := range ctxs {
				if c.Err() == nil {
					t.Errorf("線を閉じ始めたとき、読み %d に止める合図が出ていない", i)
				}
			}
			select {
			case <-s.drained:
			default:
				t.Error("線を閉じ始めたとき、finish の待ちの goroutine が終わっていない")
			}
			before := f.fetchCalls.Load()
			f.emitAll("message") // 閉じている間に来た知らせ
			if got := f.fetchCalls.Load(); got != before {
				t.Errorf("線を閉じている間に読みが増えた: %d → %d", before, got)
			}
		})
	}
	var err error
	s, err = openS2Tabs(testwait.Context(t), []string{"a", "b"}, 1, 0, s2NewTally(), f.deps())
	if err != nil {
		t.Fatal(err)
	}
	f.emitAll("message")
	f.waitStarted(2)
	// 読みが ctx の終わりまで戻らないので、待ちの上限 0 で必ず上限の道（打ち切り）に入る。
	s2Finish(t, s, 0)
	for i := 0; i < 2; i++ {
		if n := f.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
		}
	}
	if s.aborted.Load() != 2 {
		t.Errorf("読み中に切られた読みは 2 のはずが %d", s.aborted.Load())
	}
	s2AssertQuiet(t, s, f)
}

// P-limit：finish の待ちが上限を過ぎる（読みが終わらない）。shutdown で切られた読みは打ち切りに 1 回ずつ数え、
// Tally には入れない。眠り中で打たなかった読みも打ち切りに入る。どちらも閉じられた線には数えない。
func TestS2Tabs_P_limit(t *testing.T) {
	f := newS2Fake(t)
	f.fetchFn = blockUntilCancel
	slept := make(chan struct{}, 8)
	deps := f.deps()
	// タブ b だけ眠り中にする（a は幅 0 の道と同じく、すぐ読む）。眠りの関数はタブの数だけ呼ばれるので、
	// 1 回目（先に動いたタブ）は眠らずに true、2 回目は ctx が止まるまで眠る。
	var calls atomic.Int64
	deps.sleep = func(ctx context.Context, _ time.Duration) bool {
		if calls.Add(1) == 1 {
			return true
		}
		slept <- struct{}{}
		<-ctx.Done()
		return false
	}
	unread := s2NewTally()
	s, err := openS2Tabs(testwait.Context(t), []string{"a", "b"}, 1, 1000, unread, deps)
	if err != nil {
		t.Fatal(err)
	}
	f.emitOne(0, "message")
	f.waitStarted(1)
	f.emitOne(1, "message")
	select {
	case <-slept:
	case <-testwait.After():
		t.Fatal("タブ b が眠りに入らない")
	}
	if closed := s2Finish(t, s, 0); closed != 0 {
		t.Errorf("閉じられた線 %d（0 のはず。自分で閉じた線は数えない）", closed)
	}
	if got := s.aborted.Load(); got != 2 {
		t.Errorf("打ち切り %d（読み中に切った 1 ＋ 眠り中で打たなかった 1 ＝ 2 のはず）", got)
	}
	if sum := unread.Summary(); sum.OK != 0 || sum.Failed != 0 || sum.Untimed != 0 || len(sum.Others) != 0 {
		t.Errorf("打ち切った読みが Tally に入った: %+v", sum)
	}
	if got := s.fetches(); got != 1 {
		t.Errorf("打った回数 %d（1 のはず）", got)
	}
	s2AssertQuiet(t, s, f)
}

// P-twice：S2 を続けて 2 回（tabs=1 のあと tabs=3）。前の回の係・goroutine は残らない。
func TestS2Tabs_P_twice(t *testing.T) {
	f1 := newS2Fake(t)
	f1.fetchFn = blockUntilCancel
	s1, err := openS2Tabs(testwait.Context(t), []string{"a"}, 1, 0, s2NewTally(), f1.deps())
	if err != nil {
		t.Fatal(err)
	}
	f1.emitAll("message")
	f1.waitStarted(1)
	s2Finish(t, s1, 0)

	f2 := newS2Fake(t)
	unread2 := s2NewTally()
	s2, err := openS2Tabs(testwait.Context(t), []string{"a"}, 3, 0, unread2, f2.deps())
	if err != nil {
		t.Fatal(err)
	}
	f2.emitAll("message")
	if closed := s2Finish(t, s2, s2Long); closed != 0 {
		t.Errorf("2 回目の閉じられた線は 0 のはずが %d", closed)
	}
	if s2.fetches() != 3 || len(s2.tabs) != 3 {
		t.Errorf("2 回目：読み %d・タブ %d（3・3 のはず）", s2.fetches(), len(s2.tabs))
	}
	// 2 回目のあと、1 回目のタブの読みが増えない。
	before1 := f1.fetchCalls.Load()
	f1.emitAll("message")
	f2.emitAll("message")
	if got := f1.fetchCalls.Load(); got != before1 || before1 != 1 {
		t.Errorf("1 回目の読み: 前 %d・後 %d（1 のまま）", before1, got)
	}
	s2AssertQuiet(t, s1, f1)
	s2AssertQuiet(t, s2, f2)
	for i := 0; i < f1.lineCount(); i++ {
		if n := f1.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("1 回目の線 %d の Close が %d 回", i, n)
		}
	}
}

// P-slow：線がサーバーに閉じられた。その線のタブには知らせが来ない。閉じられた線の数に 1（自分で閉じる前に数える）。
func TestS2Tabs_P_slow(t *testing.T) {
	for _, n := range []int{0, 1, 2, 3} {
		t.Run(fmt.Sprintf("閉じられた線 %d 本", n), func(t *testing.T) {
			f := newS2Fake(t)
			s, err := openS2Tabs(testwait.Context(t), []string{"a", "b", "c"}, 1, 0, s2NewTally(), f.deps())
			if err != nil {
				t.Fatal(err)
			}
			for i := 0; i < n; i++ {
				f.line(i).serverClose()
			}
			for i := n; i < 3; i++ { // 閉じられていない線にだけ知らせが来る
				f.emit(i, "message")
			}
			if closed := s2Finish(t, s, s2Long); closed != n {
				t.Errorf("閉じられた線 %d のはずが %d", n, closed)
			}
			if s.fetches() != 3-n {
				t.Errorf("読み %d（知らせが来た %d のはず）", s.fetches(), 3-n)
			}
			for i := 0; i < 3; i++ {
				if c := f.line(i).closeCalls.Load(); c != 1 {
					t.Errorf("線 %d の Close が %d 回（1 回のはず。閉じられた線も片づけでは Close する）", i, c)
				}
			}
			s2AssertQuiet(t, s, f)
		})
	}
	// 読んでいる最中に閉じられたタブは、今の読みを終えて止まる（読みは捨てず数える）。
	t.Run("読み中に閉じられた", func(t *testing.T) {
		f := newS2Fake(t)
		release := make(chan struct{})
		f.fetchFn = func(ctx context.Context, _ string) (int, error) {
			select {
			case <-release:
				return okStatus, nil
			case <-ctx.Done():
				return 0, fmt.Errorf("読み: %w", ctx.Err())
			}
		}
		unread := s2NewTally()
		s, err := openS2Tabs(testwait.Context(t), []string{"a", "b"}, 1, 0, unread, f.deps())
		if err != nil {
			t.Fatal(err)
		}
		f.emit(0, "message")
		f.waitStarted(1)
		f.line(0).serverClose()
		close(release)
		if closed := s2Finish(t, s, s2Long); closed != 1 {
			t.Errorf("閉じられた線 1 のはずが %d", closed)
		}
		if sm := unread.Summary(); sm.OK != 1 || s.aborted.Load() != 0 {
			t.Errorf("今の読みは終えて数える: %+v・aborted %d", sm, s.aborted.Load())
		}
		s2AssertQuiet(t, s, f)
	})
}

// P-recancel：stopTabs が defer・shutdown から何度も呼ばれる。cancel は何度でも同じ。shutdown は 1 回だけ動く。
func TestS2Tabs_P_recancel(t *testing.T) {
	t.Run("finish の前後に何度も", func(t *testing.T) {
		f := newS2Fake(t)
		s, err := openS2Tabs(testwait.Context(t), []string{"a"}, 2, 0, s2NewTally(), f.deps())
		if err != nil {
			t.Fatal(err)
		}
		f.emitAll("message")
		s.stopTabs()
		s.stopTabs()
		s2Finish(t, s, s2Long)
		s2Within(t, "shutdown", func() {
			s.shutdown()
			s.shutdown()
			s.stopTabs()
		})
		for i := 0; i < 2; i++ {
			if n := f.line(i).closeCalls.Load(); n != 1 {
				t.Errorf("線 %d の Close が %d 回（何度呼んでも 1 回のはず）", i, n)
			}
		}
		s2AssertQuiet(t, s, f)
	})
	t.Run("finish なしの shutdown（defer）を 3 回", func(t *testing.T) {
		f := newS2Fake(t)
		f.fetchFn = blockUntilCancel
		s, err := openS2Tabs(testwait.Context(t), []string{"a"}, 2, 0, s2NewTally(), f.deps())
		if err != nil {
			t.Fatal(err)
		}
		f.emitAll("message")
		f.waitStarted(2)
		s2Within(t, "shutdown", func() {
			s.shutdown()
			s.shutdown()
			s.shutdown()
		})
		for i := 0; i < 2; i++ {
			if n := f.line(i).closeCalls.Load(); n != 1 {
				t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
			}
		}
		s2AssertQuiet(t, s, f)
	})
}

// ---- 表 1 の下の箇条書き：fetch の中の受け渡し ----

// 速さは「知らせの時刻から返事の時刻まで」（読み始めからではない）。知らせの時刻・読み始め・返事の時刻は別々の値。
func TestS2Fetch_SpeedIsFromNoticeToReply(t *testing.T) {
	f := newS2Fake(t)
	// now の呼ばれる順：知らせ（100ms）→ 読み始め（250ms）→ 返事（700ms）。
	f.script = []time.Duration{100 * ms, 250 * ms, 700 * ms}
	unread := s2NewTally()
	s, err := openS2Tabs(testwait.Context(t), []string{"a"}, 1, 0, unread, f.deps())
	if err != nil {
		t.Fatal(err)
	}
	f.emit(0, "message")
	s2Finish(t, s, s2Long)
	sm := unread.Summary()
	if sm.OK != 1 || sm.Untimed != 0 {
		t.Fatalf("速さ 1 件のはずが %+v", sm)
	}
	if sm.P50 != 600*ms {
		t.Errorf("速さ %v（知らせから返事まで 600ms のはず。読み始めからなら 450ms）", sm.P50)
	}
}

// pending なしの読み（読み中に知らせの印だけ立って始まる、もう 1 回）は Untimed。速さは測らない。
func TestS2Fetch_NoPendingIsUntimed(t *testing.T) {
	f := newS2Fake(t)
	release := make(chan struct{})
	f.fetchFn = func(ctx context.Context, _ string) (int, error) {
		select {
		case <-release:
			return okStatus, nil
		case <-ctx.Done():
			return 0, fmt.Errorf("読み: %w", ctx.Err())
		}
	}
	// 1 回目：知らせ 100ms・読み始め 250ms・返事 700ms。2 回目（pending なし）：読み始め 800ms・返事 900ms。
	f.script = []time.Duration{100 * ms, 250 * ms, 700 * ms, 800 * ms, 900 * ms}
	unread := s2NewTally()
	s, err := openS2Tabs(testwait.Context(t), []string{"a"}, 1, 0, unread, f.deps())
	if err != nil {
		t.Fatal(err)
	}
	f.emit(0, "message")
	f.waitStarted(1)
	// 読み中に、pending を書かない「もう 1 回」の印だけが立つ（設計書の「pending の流れ」の②だけが先に来た形）。
	s.tabs[0].OnEvent("message")
	close(release)
	s2Finish(t, s, s2Long)
	sm := unread.Summary()
	if sm.OK != 1 || sm.Untimed != 1 || sm.Failed != 0 || len(sm.Others) != 0 {
		t.Fatalf("速さ 1・Untimed 1 のはずが %+v", sm)
	}
	if sm.P50 != 600*ms || sm.Max != 600*ms {
		t.Errorf("速さに入るのは 1 回目だけ（600ms）のはずが P50 %v・最大 %v", sm.P50, sm.Max)
	}
	if s.fetches() != 2 {
		t.Errorf("読みは 2 回（知らせは黙って消えない）のはずが %d", s.fetches())
	}
}

// 止める合図の前後で、読みの失敗の数え方が表 1 どおりになる（Failed と aborted）。
func TestS2Fetch_StopAndErrors(t *testing.T) {
	type want struct{ ok, failed, aborted, untimed int }
	cases := []struct {
		name string
		fn   func(ctx context.Context, tok string) (int, error)
		stop bool // 読みが始まってから、止める合図を出すか
		want want
	}{
		// K-fail-after-done-p：止める合図より前に本当に失敗（Canceled でない）。合図が先に来ても Failed。
		{"止める合図のあとに戻った本当の失敗は Failed", func(ctx context.Context, _ string) (int, error) {
			<-ctx.Done()
			return 0, errors.New("つながらない（Canceled ではない）")
		}, true, want{failed: 1}},
		// K-cancel-after-done-p：止める合図で切れた（Canceled）。aborted で、Tally に入れない。
		{"止める合図で切れた読みは aborted", blockUntilCancel, true, want{aborted: 1}},
		// K-ok-after-done-p：止める合図の直前に返事が届いた。成功は速さに入る。
		{"止める合図の直前に届いた成功は速さに入る", func(ctx context.Context, _ string) (int, error) {
			<-ctx.Done()
			return okStatus, nil
		}, true, want{ok: 1}},
		// K-cancel-after-live-p（起きない行）：合図が出ていないのに Canceled が来たら、打ち切りには入れず Failed。
		{"合図なしの Canceled は Failed", func(context.Context, string) (int, error) {
			return 0, fmt.Errorf("読み: %w", context.Canceled)
		}, false, want{failed: 1}},
		// K-fail-after-live-p：ふつうの失敗。
		{"合図なしの本当の失敗は Failed", func(context.Context, string) (int, error) {
			return 0, errors.New("切れた")
		}, false, want{failed: 1}},
		// K-other-after-live-p：想定外の status。
		{"想定外の status は Others", func(context.Context, string) (int, error) { return 429, nil }, false, want{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newS2Fake(t)
			f.fetchFn = tc.fn
			f.script = []time.Duration{100 * ms, 200 * ms, 300 * ms}
			unread := s2NewTally()
			s, err := openS2Tabs(testwait.Context(t), []string{"a"}, 1, 0, unread, f.deps())
			if err != nil {
				t.Fatal(err)
			}
			f.emit(0, "message")
			if tc.stop {
				f.waitStarted(1)
				s.stopTabs()
			}
			s2Finish(t, s, s2Long)
			sm := unread.Summary()
			got := want{sm.OK, sm.Failed, int(s.aborted.Load()), sm.Untimed}
			if tc.name == "想定外の status は Others" {
				if sm.Others[429] != 1 || sm.OK != 0 || sm.Failed != 0 || s.aborted.Load() != 0 {
					t.Errorf("Others[429] が 1 のはずが %+v・aborted %d", sm, s.aborted.Load())
				}
				return
			}
			if got != tc.want {
				t.Errorf("速さ・Failed・aborted・Untimed = %+v（%+v のはず）。Tally %+v", got, tc.want, sm)
			}
			if s.fetches() != 1 {
				t.Errorf("読みは 1 回のはずが %d", s.fetches())
			}
			s2AssertQuiet(t, s, f)
		})
	}
}

// ---- 表 4：S2(…, jitterMs) の入口 ----

// −1・1・1001 はエラー（CheckUnreadJitterMs と同じ決まり。線をつなぐ前に返す）。0・2・1000 は受ける。
func TestS2Entry_JitterTable(t *testing.T) {
	for _, tc := range []struct {
		v      int
		accept bool
	}{
		{-1, false}, {1, false}, {1001, false}, {-1000, false}, {2000, false},
		{0, true}, {2, true}, {1000, true}, {200, true},
	} {
		t.Run(fmt.Sprintf("jitter %d", tc.v), func(t *testing.T) {
			if err := CheckUnreadJitterMs(tc.v); (err == nil) != tc.accept {
				t.Errorf("CheckUnreadJitterMs(%d) = %v（受ける %v のはず）", tc.v, err, tc.accept)
			}
			f := newS2Fake(t)
			s, err := openS2Tabs(testwait.Context(t), []string{"a", "b"}, 2, tc.v, s2NewTally(), f.deps())
			if tc.accept {
				if err != nil || s == nil {
					t.Fatalf("受けるはずがエラー: %v", err)
				}
				if f.dialCalls.Load() != 4 {
					t.Errorf("線は 4 本つなぐはずが %d", f.dialCalls.Load())
				}
				s2Finish(t, s, s2Long)
				s2AssertQuiet(t, s, f)
				return
			}
			if err == nil || s != nil {
				t.Fatalf("エラーのはずが s %v・err %v", s, err)
			}
			if f.dialCalls.Load() != 0 {
				t.Errorf("断るのは線をつなぐ前のはずが、dial が %d 回呼ばれた", f.dialCalls.Load())
			}
		})
	}
}

// emitOne は、i 本目の線にだけ知らせを流す。
func (f *s2Fake) emitOne(i int, typ string) {
	f.mu.Lock()
	on := f.ons[i]
	f.mu.Unlock()
	on(WSEvent{Type: typ})
}
