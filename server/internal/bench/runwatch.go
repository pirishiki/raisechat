package bench

import (
	"context"
	"errors"
	"fmt"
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

	mu       sync.Mutex
	phase    int
	start    time.Time
	from     time.Time // start + warmup（ここから「測る」）
	inFlight map[string]int
	total    int
	cells    map[watchKey]*watchCell
	first    *watchFail
	prep     *watchFail
	// fails は、測るの段の失敗（聞き直しの目安に使う）。
	fails []watchFail
	// errs は、測るの段の失敗の「行・種類・エラーの文」ごとの数。
	errs map[string]int
}

func newRunWatch(now func() time.Time) *runWatch {
	if now == nil {
		now = time.Now
	}
	return &runWatch{now: now, inFlight: map[string]int{}, cells: map[watchKey]*watchCell{}, errs: map[string]int{}}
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
}

// Stop は、片づけに入る。2 回目からは何もしない（Measure の前に呼んでも片づけに入る）。
func (w *runWatch) Stop(time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.phase = watchStopped
}

// Begin は、その行の返事待ちを +1 し、打ち始めの時刻を返す（打った数は End で足す）。
func (w *runWatch) Begin(row string) time.Time {
	at := w.now()
	w.mu.Lock()
	defer w.mu.Unlock()
	w.inFlight[row]++
	w.total++
	if c := w.cellLocked(row, at); c != nil {
		c.maxInFlight = max(c.maxInFlight, w.inFlight[row])
	}
	return at
}

// End は、返事 1 つ。aborted（止める合図で切れた・打ち直しでやめた）は失敗に数えない。
func (w *runWatch) End(row string, began, end time.Time, status int, err error, aborted bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.inFlight[row] > 0 {
		w.inFlight[row]--
		w.total--
	}
	c := w.cellLocked(row, end)
	if c != nil {
		c.maxInFlight = max(c.maxInFlight, w.inFlight[row])
	}
	// 打った数は、返事が来たときに打ち始めの秒へ足す（表 J。返事のない読みは返事待ちの数に出る）。
	if sc := w.cellLocked(row, began); sc != nil {
		sc.started++
	}
	if aborted {
		return
	}
	if !slices.Contains(okStatuses, status) {
		if c != nil {
			c.failed++
		}
		msg := ""
		if err != nil {
			msg = err.Error()
		}
		w.failLocked(row, failKind(status, err), msg, end)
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
	if c := w.cellLocked(row, at); c != nil {
		c.failed++
	}
	w.failLocked(row, kind, "", at)
}

// failKind は、失敗の種類の文字（表 J）。
func failKind(status int, err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "期限切れ"
	case status == 0:
		return "つながらない"
	default:
		return fmt.Sprintf("status %d", status)
	}
}

// failLocked は、段ごとの失敗の行き先（表 J）：準備は PrepFail だけ、温まりは 1 秒ごとの様子だけ、測るは崩れた。
func (w *runWatch) failLocked(row, kind, msg string, at time.Time) {
	f := watchFail{WatchFail: WatchFail{Row: row, Kind: kind, InFlight: w.total, Err: msg}, at: at}
	switch {
	case w.phase == watchPrep:
		if w.prep == nil {
			w.prep = &f
		}
	case w.phase == watchMeasure && !at.Before(w.from):
		if w.first == nil {
			w.first = &f
		}
		w.fails = append(w.fails, f)
		w.errs[row+"・"+kind+"・"+errSample(msg)]++
	}
}

// cellLocked は、1 秒ごとの様子に足す所（温まり・測るの段だけ。ほかは nil）。
func (w *runWatch) cellLocked(row string, at time.Time) *watchCell {
	if w.phase != watchMeasure || at.Before(w.start) {
		return nil
	}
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
