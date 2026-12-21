package bench

import (
	"math"
	"slices"
	"sync"
	"time"
)

// Schedule は、打つはずの時刻を n 個返す（start、start+interval、…）。DB 設計書の 7.4「返事を待たない一定の間隔」。
// n が 0 以下、interval が 0 以下のときは空を返す（0 の間隔で全部を同じ時刻に打つ、という形は使わない）。
func Schedule(start time.Time, interval time.Duration, n int) []time.Time {
	if n <= 0 || interval <= 0 {
		return nil
	}
	out := make([]time.Time, n)
	for i := range out {
		out[i] = start.Add(time.Duration(i) * interval)
	}
	return out
}

// Tally は、返事を数える入れ物（DB 設計書の 7.5）。同時に呼んでよい。
type Tally struct {
	from     time.Time // これより前に打つはずだったものは、温まりとして数えない
	expected map[int]bool

	mu      sync.Mutex
	ok      []time.Duration
	others  map[int]int
	failed  int
	untimed int // 速さを測らない成功の数（Q-491）
}

// NewTally は、数える入れ物を作る。start＋warmup より前に打つはずだったものは数えない。
// expected は、その回で期待した返事の status（速さはこれだけで出す）。
func NewTally(start time.Time, warmup time.Duration, expected ...int) *Tally {
	t := &Tally{from: start.Add(warmup), expected: map[int]bool{}, others: map[int]int{}}
	for _, s := range expected {
		t.expected[s] = true
	}
	return t
}

// Add は、返事 1 つを数える。速さは「打つはずだった時刻（planned）」から返事（done）まで。
// 遅れて打った分も遅さに入れる（返事を待ってから打つ形で、遅い数字が隠れるのを防ぐ）。
func (t *Tally) Add(planned, done time.Time, status int, err error) {
	t.AddSince(planned, planned, done, status, err)
}

// AddSince は、数えるか（温まりの前は数えない）を window で決め、速さは origin から done まで（V10）。
// 順に打つ操作の 2 つ目からは、window に「その回の打つはずの時刻」、origin に「前の操作が終わった時刻」を渡す
// （温まりの境目で、同じ回の操作が行ごとに入ったり入らなかったりしないように）。
func (t *Tally) AddSince(window, origin, done time.Time, status int, err error) {
	if window.Before(t.from) {
		return
	}
	planned := origin
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case status == 0:
		// 返事の status がない＝つながらない・読めなかった（err があってもなくても）。
		t.failed++
	case t.expected[status]:
		// 返事のほうが先の時刻になる（時計が戻った）ときは 0 にする（負の速さを入れない）。
		t.ok = append(t.ok, max(done.Sub(planned), 0))
	default:
		// 期待しない返事は、速さに入れない（429・401 の速い断りで、速く見えるのを防ぐ）。
		t.others[status]++
	}
}

// AddUntimed は、速さを測らない返事 1 つを数える（知らせの時刻がない読み。Q-491）。
// started（打ち始めた時刻）が温まりの間なら数えない。失敗・期待しない返事は Add と同じ数に入れ、
// 期待した返事は速さに入れず Untimed に 1 足す（失敗が黙って消えないように）。
func (t *Tally) AddUntimed(started time.Time, status int, err error) {
	if started.Before(t.from) {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	switch {
	case status == 0:
		t.failed++
	case t.expected[status]:
		t.untimed++
	default:
		t.others[status]++
	}
}

// Summary は、数えた結果。
type Summary struct {
	OK      int
	P50     time.Duration
	P95     time.Duration
	Max     time.Duration
	Others  map[int]int
	Failed  int
	Untimed int // 速さを測らない成功の数（Q-491）
}

// Summary は、今までに数えたものをまとめる。
// 50%・95% は近いほうの順位で出す：n 個を速い順に並べ、p% は順位 ceil(p/100×n)（1 から数える）の値。
func (t *Tally) Summary() Summary {
	t.mu.Lock()
	defer t.mu.Unlock()
	s := Summary{OK: len(t.ok), Others: map[int]int{}, Failed: t.failed, Untimed: t.untimed}
	for k, v := range t.others {
		s.Others[k] = v
	}
	if len(t.ok) == 0 {
		return s
	}
	sorted := slices.Clone(t.ok)
	slices.Sort(sorted)
	s.P50 = rank(sorted, 50)
	s.P95 = rank(sorted, 95)
	s.Max = sorted[len(sorted)-1]
	return s
}

// rank は、速い順に並んだ sorted の、p% の値（近いほうの順位）。
func rank(sorted []time.Duration, p int) time.Duration {
	// 整数で ceil(p×n/100) を出す（小数のずれで、順位が 1 つずれないように）。
	n := len(sorted)
	r := (p*n + 99) / 100
	r = max(r, 1)
	r = min(r, n)
	return sorted[r-1]
}

// millis は、記録用に、ミリ秒の小数（小数 1 けた）に直す。
func millis(d time.Duration) float64 {
	// マイクロ秒を 100 で割って丸め、10 で割る（0.1 ミリ秒の単位）。
	return math.Round(float64(d.Microseconds())/100) / 10
}
