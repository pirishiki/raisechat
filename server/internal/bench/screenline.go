package bench

import (
	"context"
	"sync"
	"time"
)

// 画面の /ws の期限（web/src/realtime/connection.ts:77-82）。
const (
	lineHelloTimeout   = 20 * time.Second
	lineSilenceTimeout = 25 * time.Second
	// lineReconnectBaseMs は、つなぎ直しの 1 回目の目安（RECONNECT_STEPS_MS[0]）。待ちはこの 50〜100%（N8）。
	lineReconnectBaseMs = 1000
)

// 線の崩れた理由（DB 設計書 7.7「L-70 決まりの補い」）。
const (
	lineClosed       = "closed"
	lineHelloLate    = "hello-timeout"
	lineSilence      = "silence"
	lineDial         = "dial"
	lineRoundOverlap = "round-overlap"
)

// LineDeps は、ScreenLine が外とやり取りする所（テストで差しかえる）。
type LineDeps struct {
	// Dial は /ws に 1 本つなぐ。on に知らせを渡し、線が閉じたら closed を 1 回呼ぶ（自分で閉じたときも）。
	Dial func(c context.Context, on func(WSEvent), closed func(error)) (s2Line, error)
	Now  func() time.Time
	// AfterFunc は d のあとに f を呼ぶ待ちを置き、やめる関数を返す（nil なら time.AfterFunc）。
	AfterFunc func(d time.Duration, f func()) (stop func() bool)
	// Rand は 0〜n−1 を返す乱数（nil なら math/rand/v2）。
	Rand func(n int) int
	// HelloTimeout・SilenceTimeout が 0 なら 20 秒・25 秒。
	HelloTimeout, SilenceTimeout time.Duration
	// OnCollapse は、崩れたときに 1 回呼ぶ（nil なら呼ばない。回の記録 runWatch に渡すため）。線の鍵の中で呼ぶので、すぐ返すこと。
	OnCollapse func(why string, at time.Time)
}

// 線の状態（表 F）。
type lineState int

const (
	lineT0 lineState = iota // hello 前
	lineT1                  // つながっている
	lineT2                  // S8 で閉じて待っている
	lineT3                  // S8 でつないでいる（hello 前）
	lineTC                  // 崩れた
	lineTD                  // 片づけ中
)

// ScreenLine は、画面の /ws の線（connection.ts）のうち、うまくいっている間の動きのまね（K3・K12。
// DB 設計書 7.7「画面のまね（L-70）」の表 F）。hello 前の知らせは捨て、hello で on に resync を渡し、ping・番号の合わない
// 知らせを捨てる。閉じられた・期限切れ・つなげないは「崩れた」にして、つなぎ直さない（画面の自動のつなぎ直しはまねない）。
type ScreenLine struct {
	ctx context.Context
	d   LineDeps
	on  func(WSEvent)

	mu    sync.Mutex
	state lineState
	// gen は線の世代。自分で閉じた線・崩れた線から遅れて届く知らせ・閉じた合図・古い待ちを見分けて捨てる。
	gen  int
	line s2Line
	// helloStop・silenceStop・waitStop は、今の待ちをやめる関数。
	helloStop, silenceStop, waitStop func() bool
	counts                           map[string]int
	collapsed                        bool
	reason                           string
	closedAt                         time.Time
	rts                              []time.Duration
}

// NewScreenLine は、線のまねを作る。つなぐのは Open。
func NewScreenLine(ctx context.Context, d LineDeps, on func(WSEvent)) *ScreenLine {
	if ctx == nil || d.Dial == nil || on == nil {
		panic("ScreenLine: ctx・Dial・on が nil です")
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.AfterFunc == nil {
		d.AfterFunc = func(dd time.Duration, f func()) func() bool { return time.AfterFunc(dd, f).Stop }
	}
	if d.Rand == nil {
		d.Rand = defaultRand
	}
	if d.HelloTimeout == 0 {
		d.HelloTimeout = lineHelloTimeout
	}
	if d.SilenceTimeout == 0 {
		d.SilenceTimeout = lineSilenceTimeout
	}
	return &ScreenLine{ctx: ctx, d: d, on: on, counts: map[string]int{}}
}

// Open は、最初につなぐ（T0）。つなげなければ崩れたにして、エラーを返す。
func (s *ScreenLine) Open() error {
	s.mu.Lock()
	if s.state != lineT0 || s.line != nil || s.collapsed {
		s.mu.Unlock()
		return nil
	}
	g := s.newGenLocked()
	s.mu.Unlock()
	return s.dial(g, lineT0)
}

// newGenLocked は、世代を進め、前の世代の待ちを全部やめる。
func (s *ScreenLine) newGenLocked() int {
	s.gen++
	s.stopTimersLocked()
	return s.gen
}

func (s *ScreenLine) stopTimersLocked() {
	for _, st := range []*func() bool{&s.helloStop, &s.silenceStop, &s.waitStop} {
		if *st != nil {
			(*st)()
			*st = nil
		}
	}
}

// dial は、世代 g の線をつなぐ（鍵の外で。本物の線は、つないでいる間にも知らせを渡してくるため）。
// hello の待ちは、つなぎ始めから数える（画面と同じ）。
func (s *ScreenLine) dial(g int, st lineState) error {
	s.mu.Lock()
	if g != s.gen {
		s.mu.Unlock()
		return nil
	}
	s.state = st
	s.helloStop = s.d.AfterFunc(s.d.HelloTimeout, func() { s.timeout(g, lineHelloLate) })
	s.mu.Unlock()
	l, err := s.d.Dial(s.ctx, func(ev WSEvent) { s.handle(g, ev) }, func(error) { s.closedCb(g) })
	s.mu.Lock()
	if err != nil {
		if g == s.gen {
			s.collapseLocked(lineDial)
		}
		s.mu.Unlock()
		return err
	}
	if g != s.gen {
		// つないでいる間に、片づけ・崩れた。この線は使わない。
		s.mu.Unlock()
		l.Close()
		return nil
	}
	s.line = l
	s.mu.Unlock()
	return nil
}

// handle は、世代 g の線から知らせが 1 つ届いたとき。
func (s *ScreenLine) handle(g int, ev WSEvent) {
	s.mu.Lock()
	if g != s.gen || (s.state != lineT0 && s.state != lineT1 && s.state != lineT3) {
		s.mu.Unlock()
		return
	}
	if ev.Type == "hello" {
		if s.state == lineT1 {
			// 起きない：サーバーは 1 本の線に hello を 1 回だけ送る（F21）。来ても使わない。
			s.mu.Unlock()
			return
		}
		s.counts["hello"]++
		if s.state == lineT3 {
			s.rts = append(s.rts, s.d.Now().Sub(s.closedAt))
		}
		if s.helloStop != nil {
			s.helloStop()
			s.helloStop = nil
		}
		s.state = lineT1
		s.armSilenceLocked(g)
		s.mu.Unlock()
		s.on(WSEvent{Type: "resync"})
		return
	}
	if s.state != lineT1 {
		// hello の前に届いたものは使わない（connection.ts:286-289）。
		s.counts["dropped:before-hello"]++
		s.mu.Unlock()
		return
	}
	// 何か届いた。線は生きている。
	s.armSilenceLocked(g)
	if ev.Type == "ping" {
		s.counts["dropped:ping"]++
		s.mu.Unlock()
		return
	}
	if !ValidEvent(ev) {
		s.counts["dropped:invalid"]++
		s.mu.Unlock()
		return
	}
	if ev.Type == "notify" || ev.Type == "profile" {
		// まねない知らせ（X7）：画面では、読み直しをしない部品（通知・名簿の 1 人）だけが受ける。部品には渡さない。
		s.counts["dropped:unused"]++
		s.mu.Unlock()
		return
	}
	s.counts[ev.Type]++
	s.mu.Unlock()
	s.on(ev)
}

func (s *ScreenLine) armSilenceLocked(g int) {
	if s.silenceStop != nil {
		s.silenceStop()
	}
	s.silenceStop = s.d.AfterFunc(s.d.SilenceTimeout, func() { s.timeout(g, lineSilence) })
}

// closedCb は、世代 g の線が閉じたとき。自分で閉じた線は世代が進んでいるので数えない（N9）。
func (s *ScreenLine) closedCb(g int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if g != s.gen {
		return
	}
	if s.state == lineT0 || s.state == lineT1 || s.state == lineT3 {
		s.collapseLocked(lineClosed)
	}
}

func (s *ScreenLine) timeout(g int, kind string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if g != s.gen {
		return
	}
	if (kind == lineHelloLate && (s.state == lineT0 || s.state == lineT3)) || (kind == lineSilence && s.state == lineT1) {
		s.collapseLocked(kind)
	}
}

// collapseLocked は、崩れたにする（理由は最初の 1 つ。一度立ったら消えない）。その線はもう使わない。
func (s *ScreenLine) collapseLocked(why string) {
	if s.ctx.Err() != nil {
		// 片づけ（線の ctx が終わったあと）に起きた崩れは、自分で止めたので崩れたにしない（V7。表 F の × C）。
		s.state = lineTD
		s.newGenLocked()
		return
	}
	first := !s.collapsed
	s.collapsed = true
	if s.reason == "" {
		s.reason = why
	}
	if first && s.d.OnCollapse != nil {
		s.d.OnCollapse(why, s.d.Now())
	}
	s.state = lineTC
	s.newGenLocked()
}

// Reconnect は、S8 の 1 回：自分で閉じ、1000ms ×（0.5〜1）待ってつなぎ直す。
// つないでいる途中（T3）で次の回が来たら、次の回までにつなぎ直せなかったので崩れた（表 F の T3×E15）。
func (s *ScreenLine) Reconnect() {
	s.mu.Lock()
	switch s.state {
	case lineT0, lineT1:
	case lineT3:
		s.collapseLocked(lineRoundOverlap)
		s.mu.Unlock()
		return
	default:
		// T2（起きない：待ちは最大 1 秒、回は 10 秒ごと）・TC（つなぎ直さない）・TD。
		s.mu.Unlock()
		return
	}
	g := s.newGenLocked()
	s.closedAt = s.d.Now()
	old := s.line
	s.line = nil
	s.state = lineT2
	wait := time.Duration(lineReconnectBaseMs/2+s.d.Rand(lineReconnectBaseMs/2)) * time.Millisecond
	s.waitStop = s.d.AfterFunc(wait, func() { s.waitDone(g) })
	s.mu.Unlock()
	// 線を閉じるのは鍵の外（本物の線は、閉じ終わるまで読む流れを待ち、その流れが知らせを渡しに鍵を取りに来るため）。
	if old != nil {
		old.Close()
	}
}

func (s *ScreenLine) waitDone(g int) {
	s.mu.Lock()
	if g != s.gen || s.state != lineT2 {
		s.mu.Unlock()
		return
	}
	s.waitStop = nil
	s.mu.Unlock()
	_ = s.dial(g, lineT3)
}

// Collapsed は、崩れたかと、その理由。
func (s *ScreenLine) Collapsed() (bool, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.collapsed, s.reason
}

// Counts は、受けた知らせの種類ごとの数（写し）。
func (s *ScreenLine) Counts() map[string]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]int, len(s.counts))
	for k, v := range s.counts {
		out[k] = v
	}
	return out
}

// ReconnectTimes は、S8 で閉じてから hello までの長さ（回ごと）。
func (s *ScreenLine) ReconnectTimes() []time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]time.Duration(nil), s.rts...)
}

// Close は、片づけ（TD）。2 回呼んでよい。
func (s *ScreenLine) Close() {
	s.mu.Lock()
	s.newGenLocked()
	old := s.line
	s.line = nil
	s.state = lineTD
	s.mu.Unlock()
	if old != nil {
		old.Close()
	}
}
