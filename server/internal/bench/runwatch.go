package bench

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"
)

// 回の記録（runWatch）の段（DB 設計書 7.7「L-70 つなぎ」の表 J）。
const (
	watchPrep    = iota // 準備（Measure の前）
	watchMeasure        // 温まり・測る（start から Stop まで。温まりかは時刻で見る）
	watchStopped        // 片づけ（Stop のあと）
)

// 画面の聞き直しの最初の待ち（Q-571 の ⑤ の目安）。線は 1000ms×(0.5〜1) の短いほう、ほかは 2 秒（F19）。
const (
	retryLine  = 500 * time.Millisecond
	retryOther = 2 * time.Second
)

// rowLine は、線の崩れの行の名前（聞き直しの待ちが短い行）。
const rowLine = "線"

// abortKind は、返事 1 つが「打ち切った」か（表 J の End。V3）。
type abortKind int

const (
	abortNone      abortKind = iota // 打ち切っていない（成功か失敗）
	abortStopped                    // 止める合図で切れた
	abortRestarted                  // 打ち直しでやめた
)

// 時刻の区切り（V3）。返事は打ち始め、返事でない失敗は起きた時刻で、どこに入るかを決める。
const (
	zonePrep    = iota // start より前（準備）
	zoneWarm           // start〜from（温まり）
	zoneMeasure        // from〜片づけの始まり（測る）
	zoneAfter          // 片づけの始まり以後
)

// WatchFail は、記録した失敗 1 つ（Q-571 の ②）。
type WatchFail struct {
	At       time.Duration // start から（準備の失敗は負もある）
	Row      string
	Kind     string
	InFlight int // そのときの全部の行の返事待ちの合計
	// Err は、返事の失敗のエラーの文（返事でない失敗・status だけの失敗は空）。道具とサーバーのどちらの失敗かを見分けるため。
	Err string
}

// watchFail は、中で持つ失敗。at は起きた時刻（At は、返すときに start から数える。準備の間は start がまだないため）。
type watchFail struct {
	WatchFail
	at time.Time
}

// WatchSecond は、1 秒ごとの様子の 1 行（Q-571 の ①）。
type WatchSecond struct {
	Sec                              int
	Row                              string
	Started, OK, Failed, MaxInFlight int
	P95                              time.Duration
}

// watchCell は、1 秒 × 1 行の数。
type watchCell struct {
	started, ok, failed, maxInFlight int
	durs                             []time.Duration
}

type watchKey struct {
	sec int
	row string
}

// runWatch は、S2・S7・S8 の回の記録（崩れたか・最初の失敗・1 秒ごとの様子・聞き直しの目安）。同時に呼んでよい。
type runWatch struct {
	now func() time.Time

	mu     sync.Mutex
	phase  int
	start  time.Time
	from   time.Time // start + warmup（ここから「測る」）
	stopAt time.Time // 片づけの始まり（Stop が鍵の中で読んだ時刻。0 ならまだ。Q-576）
	// prepUntil は、準備の終わり（ふつうは start。Measure までに打ち始めた読みが start 以後なら、その最後の 1ns 後＝late）。
	// maxBegan は、Begin で取った時刻の最大。どちらも、区切りを Begin と End で同じに決めるため
	// （Begin の時刻を鍵の中で取り、区切りの時刻は、それまでに打ち始めた読みより後に置く。再レビューの指摘 3）。
	prepUntil  time.Time
	maxBegan   time.Time
	prepBumped bool
	stopBumped bool
	// late は、Measure を呼んだとき、start をもう過ぎていた印（準備の区切りを後ろへずらした。結果に出す＝Q-576）。
	late     bool
	inFlight map[string]int
	total    int
	cells    map[watchKey]*watchCell
	first    *watchFail
	prep     *watchFail
	// fails は、測るの段の失敗（聞き直しの目安に使う）。
	fails []watchFail
	// errs は、測るの段の失敗の「行・種類・エラーの文」ごとの数。
	errs map[string]int
	// cut・measured は、行ごとの「測るの段に打って止める合図で切れた数」「測るの段に打ち始めた数」（V3・V5・V9）。
	cut      map[string]int
	measured map[string]int
}

// newRunWatch の now は、Begin・Stop の鍵の中で呼ぶ。now の中で runWatch の鍵を取る関数を渡すと止まる（テストの時計は atomic だけ）。
func newRunWatch(now func() time.Time) *runWatch {
	if now == nil {
		now = time.Now
	}
	return &runWatch{now: now, inFlight: map[string]int{}, cells: map[watchKey]*watchCell{}, errs: map[string]int{},
		cut: map[string]int{}, measured: map[string]int{}}
}

// Measure は、準備を終えて温まりに入る。2 回目からは何もしない。
func (w *runWatch) Measure(start time.Time, warmup time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.phase != watchPrep {
		return
	}
	w.phase = watchMeasure
	w.start, w.from = start, start.Add(warmup)
	w.prepUntil = start
	if !w.maxBegan.IsZero() && !w.maxBegan.Before(start) {
		// start（ふつうは 1 秒先）をもう過ぎていて、そのあとに打ち始めた読みがある。その読みは Begin のとき準備に数えたので、
		// End でも準備のままにするため区切りをずらす。ずらした間の失敗は準備に回るので、黙らずに準備の失敗と印で出す（Q-576）。
		w.prepUntil = w.maxBegan.Add(time.Nanosecond)
		w.prepBumped = true
		w.late = true
		w.failLocked("回", "始まりに間に合わなかった", "", start, zonePrep)
	}
}

// Late は、Measure を呼んだとき start をもう過ぎていたか（Q-576。結果の名前に出す）。
func (w *runWatch) Late() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.late
}

// Stop は、片づけに入り、鍵の中で読んだ時刻を片づけの始まりとして覚えて返す。2 回目からは何もしない（Measure の前に呼んでも片づけに入る）。
// 時刻を呼ぶ側から受け取らないのは、呼ぶ側が時刻を取ってから鍵を取るまでの間に起きたことと、区切りが食いちがわないため（Q-576）。
func (w *runWatch) Stop() time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.phase == watchStopped {
		return w.stopAt
	}
	w.phase = watchStopped
	w.stopAt = w.now()
	if !w.maxBegan.IsZero() && !w.maxBegan.Before(w.stopAt) {
		// それまでに打ち始めた読みと同じ時刻（ns）になったときだけ、片づけの始まりを 1ns 後ろへ。Begin も鍵の中で同じ時計を読むので、
		// maxBegan が鍵の中の時刻を越えるのは、時計が同じ値を返したときだけ（ずれは 1ns。テストの時計はこのかぎりでない）。
		w.stopAt = w.maxBegan.Add(time.Nanosecond)
		w.stopBumped = true
	}
	return w.stopAt
}

// countsAt は、時刻 t に打ち始めた読みを行（Tally）に数えてよいか（片づけの始まり以後は数えない。表 G の D・再レビューの指摘 2）。
func (w *runWatch) countsAt(t time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.zoneLocked(t) != zoneAfter
}

// zoneLocked は、時刻 t がどの区切りか（V3）。Measure の前は、片づけの始まりより前なら準備。
func (w *runWatch) zoneLocked(t time.Time) int {
	if !w.stopAt.IsZero() && !t.Before(w.stopAt) {
		return zoneAfter
	}
	switch {
	case w.start.IsZero() || t.Before(w.prepUntil):
		return zonePrep
	case t.Before(w.from):
		return zoneWarm
	}
	return zoneMeasure
}

// Begin は、その行の返事待ちを +1 し、打ち始めの時刻を返す。打った数は、この時刻の秒に足す（V3。返事がなくても出る）。
func (w *runWatch) Begin(row string) time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	// 時刻は鍵の中で取る（Stop・Measure と区切りの前後が入れかわらないように）。
	at := w.now()
	// 区切りを打ち始めの最後より後に置いたので、区切りのあとに打ち始めた読みが、同じ時刻（ns）で区切りより前に見えないよう寄せる。
	// 寄せるのは、区切りを後ろへずらした（bumped）ときだけ（ずらしは打ち始めの最後の 1ns 後までなので、時刻のずれは 1ns 以下）。
	if w.stopBumped && w.phase == watchStopped && at.Before(w.stopAt) {
		at = w.stopAt
	} else if w.prepBumped && w.phase == watchMeasure && at.Before(w.prepUntil) {
		at = w.prepUntil
	}
	if at.After(w.maxBegan) {
		w.maxBegan = at
	}
	w.inFlight[row]++
	w.total++
	z := w.zoneLocked(at)
	if z == zoneWarm || z == zoneMeasure {
		c := w.cellLocked(row, at)
		c.started++
		c.maxInFlight = max(c.maxInFlight, w.inFlight[row])
	}
	if z == zoneMeasure {
		w.measured[row]++
	}
	return at
}

// End は、返事 1 つ。どこに入るかは打ち始め（began）で決める（V3：測るの段に打った読みは、返事が片づけの間でも数える）。
// abort のある返事（止める合図で切れた・打ち直しでやめた）は失敗に数えない。
func (w *runWatch) End(row string, began, end time.Time, status int, err error, abort abortKind) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.inFlight[row] > 0 {
		w.inFlight[row]--
		w.total--
	}
	z := w.zoneLocked(began)
	// 1 秒ごとの様子の成功・失敗・速さは返事の秒に足す（打った時刻が温まり・測るの読みだけ）。
	var c *watchCell
	if z == zoneWarm || z == zoneMeasure {
		c = w.cellLocked(row, end)
		c.maxInFlight = max(c.maxInFlight, w.inFlight[row])
	}
	if abort != abortNone {
		if abort == abortStopped && z == zoneMeasure {
			// 測るの段に打って、片づけで打ち切った読み：速さに入らないので、別に数えて目立たせる。
			w.cut[row]++
		}
		return
	}
	// 失敗は、status が期待のものでない（0 もふくむ）か、エラーがある（形が合わないなど。V4）。
	if err != nil || !slices.Contains(okStatuses, status) {
		if c != nil {
			c.failed++
		}
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		w.failLocked(row, failKind(status, err), msg, end, z)
		return
	}
	if c != nil {
		c.ok++
		c.durs = append(c.durs, max(end.Sub(began), 0))
	}
}

// Fail は、返事でない失敗（線が崩れた・知らせの数が期待とずれた・サーバー発の resync）。
func (w *runWatch) Fail(row, kind string, at time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	z := w.zoneLocked(at)
	if z == zoneWarm || z == zoneMeasure {
		w.cellLocked(row, at).failed++
	}
	w.failLocked(row, kind, "", at, z)
}

// failKind は、失敗の種類の文字（表 J）。
func failKind(status int, err error) string {
	switch {
	case errors.Is(err, errBadShape):
		return "形が合わない"
	case errors.Is(err, context.DeadlineExceeded):
		return "期限切れ"
	case status == 0:
		return "つながらない"
	default:
		return fmt.Sprintf("status %d", status)
	}
}

// failLocked は、区切りごとの失敗の行き先（表 J）：準備は PrepFail だけ、温まりは 1 秒ごとの様子だけ、測るは崩れた。
func (w *runWatch) failLocked(row, kind, msg string, at time.Time, z int) {
	f := watchFail{WatchFail: WatchFail{Row: row, Kind: kind, InFlight: w.total, Err: msg}, at: at}
	switch z {
	case zonePrep:
		if w.prep == nil {
			w.prep = &f
		}
	case zoneMeasure:
		if w.first == nil {
			w.first = &f
		}
		w.fails = append(w.fails, f)
		w.errs[row+"・"+kind+"・"+errSample(msg)]++
	}
}

// cellLocked は、1 秒ごとの様子の 1 マス（入れるかは呼ぶ側が区切りで決める。秒は start からの経過の切り捨て）。
func (w *runWatch) cellLocked(row string, at time.Time) *watchCell {
	k := watchKey{sec: int(at.Sub(w.start) / time.Second), row: row}
	c := w.cells[k]
	if c == nil {
		c = &watchCell{}
		w.cells[k] = c
	}
	return c
}

// Collapsed は、測るの段に失敗が 1 つでもあったか（Q-570）。
func (w *runWatch) Collapsed() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.first != nil
}

// First は、測るの段の最初の失敗（なければ nil）。
func (w *runWatch) First() *WatchFail {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.first == nil {
		return nil
	}
	return w.withAtLocked(*w.first)
}

// PrepFail は、準備の段の最初の失敗（なければ nil）。
func (w *runWatch) PrepFail() *WatchFail {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.prep == nil {
		return nil
	}
	return w.withAtLocked(*w.prep)
}

// Timeline は、1 秒ごとの様子（秒の小さい順・同じ秒は行の名前の順。打った・成功・失敗が全部 0 の秒は出さない）。
func (w *runWatch) Timeline() []WatchSecond {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make([]WatchSecond, 0, len(w.cells))
	for k, c := range w.cells {
		if c.started == 0 && c.ok == 0 && c.failed == 0 {
			continue
		}
		out = append(out, WatchSecond{Sec: k.sec, Row: k.row, Started: c.started, OK: c.ok, Failed: c.failed,
			MaxInFlight: c.maxInFlight, P95: p95Of(c.durs)})
	}
	slices.SortFunc(out, func(a, b WatchSecond) int {
		if a.Sec != b.Sec {
			return a.Sec - b.Sec
		}
		switch {
		case a.Row < b.Row:
			return -1
		case a.Row > b.Row:
			return 1
		}
		return 0
	})
	return out
}

// ScreenRetries は、画面なら打っていたはずの聞き直しの目安（Q-571 の ⑤）：測るの段の失敗ごとに、
// その行の最初の聞き直しの待ちを足した時刻が end 以前なら 1。
func (w *runWatch) ScreenRetries(end time.Time) map[string]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := map[string]int{}
	for _, f := range w.fails {
		wait := retryOther
		if f.Row == rowLine {
			wait = retryLine
		}
		if !f.at.Add(wait).After(end) {
			out[f.Row]++
		}
	}
	return out
}

// p95Of は、速さの 95%（Tally と同じ近いほうの順位。0 件なら 0）。
func p95Of(durs []time.Duration) time.Duration {
	if len(durs) == 0 {
		return 0
	}
	sorted := slices.Clone(durs)
	slices.Sort(sorted)
	return rank(sorted, 95)
}

// withAtLocked は、失敗の At を start から数えて返す（Measure の前は 0）。
func (w *runWatch) withAtLocked(f watchFail) *WatchFail {
	out := f.WatchFail
	if !w.start.IsZero() {
		out.At = f.at.Sub(w.start)
	}
	return &out
}

// errSample は、エラーの文を、まとめて数えられる形に短くする（番号の入った道・ポートの番号はちがっても同じ失敗なので、数字を # にする）。
func errSample(msg string) string {
	b := []rune(msg)
	for i, r := range b {
		if r >= '0' && r <= '9' {
			b[i] = '#'
		}
	}
	if len(b) > 160 {
		b = append(b[:160], '…')
	}
	return string(b)
}

// Errors は、測るの段の失敗の「行・種類・エラーの文」ごとの数（写し）。
func (w *runWatch) Errors() map[string]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make(map[string]int, len(w.errs))
	for k, v := range w.errs {
		out[k] = v
	}
	return out
}

// CutInMeasure は、行ごとの「測るの段に打って、止める合図で切れた数」（写し。V3）。
func (w *runWatch) CutInMeasure() map[string]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return maps.Clone(w.cut)
}

// MeasuredStarts は、行ごとの「測るの段に打ち始めた数」（写し。V5・V9）。
func (w *runWatch) MeasuredStarts() map[string]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return maps.Clone(w.measured)
}

// String は、失敗 1 つを項目の名前つきで（summary.md 用。V15）。
func (f WatchFail) String() string {
	s := fmt.Sprintf("時刻 %v・行 %s・種類 %s・返事待ち %d", f.At, f.Row, f.Kind, f.InFlight)
	if f.Err != "" {
		s += "・文 " + f.Err
	}
	return s
}
