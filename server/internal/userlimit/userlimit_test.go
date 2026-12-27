package userlimit

import (
	"math/rand/v2"
	"sync"
	"testing"
	"time"
)

// 場面の番号は docs/matrix-user-limits.md（段 3「状態 × 出来事：回数」と段 5）。

const (
	kSend  = "send"  // 60 回／分（1 回分は 1 秒）
	kHour  = "hour"  // 10 回／時（1 回分は 6 分）
	kOther = "other" // 120 回／分
)

var testRules = map[string]Rule{
	kSend: {60, time.Minute}, kHour: {10, time.Hour}, kOther: {120, time.Minute},
}

// fake は、手で進める時計つきの Limiter。
type fake struct {
	*Limiter
	mu sync.Mutex
	t  time.Duration
}

func newFake() *fake {
	f := &fake{}
	f.Limiter = New(testRules, func() time.Duration { f.mu.Lock(); defer f.mu.Unlock(); return f.t })
	return f
}

func (f *fake) add(d time.Duration) { f.mu.Lock(); f.t += d; f.mu.Unlock() }

// hit は、続けて n 回打って、通った回数を返す。
func (f *fake) hit(user int64, kind string, n int) (passed int) {
	for range n {
		if _, ok := f.Take(user, kind); ok {
			passed++
		}
	}
	return passed
}

// 状態を作る。残りの回数（left）も返す。S6 は「全部戻ったが、記録がまだある」。
var states = []struct {
	name string
	left int
	make func(f *fake)
}{
	{"S1満タン", 60, func(*fake) {}},
	{"S2途中", 40, func(f *fake) { f.hit(1, kSend, 20) }},
	{"S3残り1", 1, func(f *fake) { f.hit(1, kSend, 59) }},
	{"S4使い切った", 0, func(f *fake) { f.hit(1, kSend, 60) }},
	{"S5一回分戻った", 1, func(f *fake) { f.hit(1, kSend, 60); f.add(time.Second) }},
	{"S6記録だけ残る", 60, func(f *fake) { f.hit(1, kSend, 1); f.add(time.Second) }},
}

func each(t *testing.T, event string, fn func(t *testing.T, f *fake, left int)) {
	for _, s := range states {
		t.Run(event+"/"+s.name, func(t *testing.T) {
			f := newFake()
			s.make(f)
			fn(t, f, s.left)
		})
	}
}

func wantLeft(t *testing.T, f *fake, want int) {
	t.Helper()
	if got := f.hit(1, kSend, 200); got != want {
		t.Fatalf("残り = %d、ほしいのは %d", got, want)
	}
}

func TestMatrix(t *testing.T) {
	each(t, "E1操作が1つ", func(t *testing.T, f *fake, left int) {
		wait, ok := f.Take(1, kSend)
		if ok != (left > 0) {
			t.Fatalf("通った = %v、残りは %d だった", ok, left)
		}
		if !ok && wait != time.Second {
			t.Fatalf("待つ長さ = %v、ほしいのは 1 秒", wait)
		}
		wantLeft(t, f, max(left-1, 0))
	})
	each(t, "E2同時に2つ", func(t *testing.T, f *fake, left int) {
		var wg sync.WaitGroup
		var mu sync.Mutex
		passed := 0
		for range 2 {
			wg.Go(func() {
				if _, ok := f.Take(1, kSend); ok {
					mu.Lock()
					passed++
					mu.Unlock()
				}
			})
		}
		wg.Wait()
		if passed != min(left, 2) {
			t.Fatalf("通った数 = %d、残りは %d だった", passed, left)
		}
	})
	each(t, "E3一回分たつ", func(t *testing.T, f *fake, left int) {
		f.add(time.Second)
		wantLeft(t, f, min(left+1, 60))
	})
	each(t, "E4期間ちょうど", func(t *testing.T, f *fake, _ int) {
		f.add(time.Minute)
		wantLeft(t, f, 60)
	})
	each(t, "E5別の種類", func(t *testing.T, f *fake, left int) {
		if got := f.hit(1, kOther, 200); got != 120 {
			t.Fatalf("別の種類が通った数 = %d", got)
		}
		wantLeft(t, f, left)
	})
	each(t, "E6別の人", func(t *testing.T, f *fake, left int) {
		if got := f.hit(2, kSend, 200); got != 60 {
			t.Fatalf("別の人が通った数 = %d", got)
		}
		wantLeft(t, f, left)
	})
	each(t, "E7続けて100回", func(t *testing.T, f *fake, left int) {
		if got := f.hit(1, kSend, 100); got != left {
			t.Fatalf("通った数 = %d、残りは %d だった", got, left)
		}
		if wait, ok := f.Take(1, kSend); ok || wait != time.Second {
			t.Fatalf("断りのあとの待つ長さ = %v（通った = %v）。延びてはいけない", wait, ok)
		}
	})
	each(t, "E8片づけ", func(t *testing.T, f *fake, left int) {
		f.mu.Lock()
		now := f.t
		f.mu.Unlock()
		f.Limiter.mu.Lock()
		f.sweepLocked(now)
		f.Limiter.mu.Unlock()
		if want := map[bool]int{true: 0, false: 1}[left == 60]; f.size() != want {
			t.Fatalf("記録の数 = %d、ほしいのは %d", f.size(), want)
		}
		wantLeft(t, f, left)
	})
	each(t, "E10起動し直し", func(t *testing.T, _ *fake, _ int) {
		wantLeft(t, newFake(), 60)
	})
}

// 本番の長さ（片づけの間隔）。
func TestLimiterDurations(t *testing.T) {
	if sweepEvery != time.Minute {
		t.Errorf("片づけの間隔 = %v", sweepEvery)
	}
}

// BenchmarkSweep は、1 万人分の記録の片づけにかかる長さ（その間、ほかの人の数えるのを待たせる）。
func BenchmarkSweep(b *testing.B) {
	for b.Loop() {
		b.StopTimer()
		f := newFake()
		for u := range int64(10000) {
			f.Take(u, kSend)
		}
		f.add(sweepEvery)
		b.StartTimer()
		f.Take(1, kSend)
	}
}

// E9：PC の時計を直しても変わらない。Clock は time.Since（単調時計）で測る。ここでは、進むことと戻らないことだけを見る
// （PC の時計は、テストから直せない）。
func TestClockIsMonotonic(t *testing.T) {
	c := Clock()
	before := c()
	for range 1000 {
		now := c()
		if now < before || now < 0 {
			t.Fatalf("時計が戻った：%v → %v", before, now)
		}
		before = now
	}
}

// 守5：書いた長さだけ待てば通り、1 ナノ秒足りなければ通らない（境目）。
func TestWaitIsExact(t *testing.T) {
	for kind, r := range testRules {
		f := newFake()
		f.add(1234567 * time.Nanosecond)
		f.hit(1, kind, r.Limit)
		wait, ok := f.Take(1, kind)
		if ok || wait != r.step() {
			t.Fatalf("%s：wait = %v ok = %v、ほしいのは %v", kind, wait, ok, r.step())
		}
		f.add(wait - 1)
		if _, ok := f.Take(1, kind); ok {
			t.Fatalf("%s：1 ナノ秒早いのに通った", kind)
		}
		f.add(1)
		if _, ok := f.Take(1, kind); !ok {
			t.Fatalf("%s：書いた長さだけ待ったのに断られた", kind)
		}
	}
}

// T4：使い切ったあと 1 秒ごとに打っても、続く 1 分で通るのは上限の 2 倍以下。
func TestAtMostTwicePerPeriod(t *testing.T) {
	f := newFake()
	passed := f.hit(1, kSend, 60)
	for range 59 {
		f.add(time.Second)
		passed += f.hit(1, kSend, 5)
	}
	if passed > 120 || passed != 119 {
		t.Fatalf("1 分で通った数 = %d", passed)
	}
}

// K14：数える時に、前の片づけから 1 分以上たっていたら、満タンに戻った記録をまとめて消す。
func TestSweepWhenCounting(t *testing.T) {
	f := newFake()
	const people = 10000
	for u := range int64(people) {
		f.Take(u+10, kSend)
	}
	f.Take(5, kHour) // まだ満タンに戻らない記録
	if f.size() != people+1 {
		t.Fatalf("記録の数 = %d", f.size())
	}
	f.add(sweepEvery - 1)
	f.Take(1, kSend)
	if f.size() != people+2 {
		t.Fatalf("1 分たつ前に片づけた：%d", f.size())
	}
	f.add(1)
	f.Take(2, kSend)
	if f.size() != 3 { // 人 5（1 時間の種類）・人 1・人 2
		t.Fatalf("片づけのあとの記録の数 = %d、ほしいのは 3", f.size())
	}
	if got := f.hit(5, kHour, 20); got != 9 {
		t.Fatalf("片づけで、まだ戻っていない人の残りが変わった：%d", got)
	}
}

// 知らない種類は、黙って通さずに止める（種類の書きまちがいが、上限なしにならないように）。
func TestUnknownKindPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("知らない種類が通った")
		}
	}()
	newFake().Take(1, "typo")
}

// T9：3 人 × 3 種類の「打つ・待つ・片づけ」を乱数で混ぜ、守1・守2・守5 を毎回見る。
// 正しい答えは、別の数え方（残りの回数を足し引きする素朴な形）で作る。
func TestRandomMix(t *testing.T) {
	for seed := range uint64(20) {
		rng := rand.New(rand.NewPCG(seed, 1))
		f := newFake()
		kinds := []string{kSend, kHour, kOther}
		type bucket struct {
			used time.Duration // 使った分を、戻るのにかかる長さで表す
			pass []time.Duration
		}
		model := map[key]*bucket{}
		for u := int64(1); u <= 3; u++ {
			for _, k := range kinds {
				model[key{u, k}] = &bucket{}
			}
		}
		for range 10000 {
			switch rng.IntN(10) {
			case 0:
				d := time.Duration(rng.Int64N(int64(3 * time.Second)))
				if rng.IntN(20) == 0 {
					d = time.Duration(rng.Int64N(int64(10 * time.Minute)))
				}
				f.add(d)
				for _, b := range model {
					b.used = max(b.used-d, 0)
				}
			case 1:
				f.Limiter.mu.Lock()
				f.sweepLocked(f.t)
				f.Limiter.mu.Unlock()
			default:
				k := key{int64(rng.IntN(3) + 1), kinds[rng.IntN(3)]}
				r, b := testRules[k.kind], model[k]
				wantOK := b.used+r.step() <= r.Period
				wait, ok := f.Take(k.userID, k.kind)
				if ok != wantOK {
					t.Fatalf("seed %d %v：通った = %v、ほしいのは %v", seed, k, ok, wantOK)
				}
				if !ok {
					if want := b.used + r.step() - r.Period; wait != want || wait <= 0 {
						t.Fatalf("seed %d %v：待つ長さ = %v、ほしいのは %v", seed, k, wait, want)
					}
					continue
				}
				b.used += r.step()
				b.pass = append(b.pass, f.t)
				n := 0
				for i := len(b.pass) - 1; i >= 0 && f.t-b.pass[i] < r.Period; i-- {
					n++
				}
				if n > 2*r.Limit {
					t.Fatalf("seed %d %v：1 期間に %d 回通った", seed, k, n)
				}
			}
		}
	}
}

// 同時に打っても、通るのは上限ちょうど。
func TestConcurrentExactLimit(t *testing.T) {
	f := newFake()
	var wg sync.WaitGroup
	var mu sync.Mutex
	passed := 0
	for range 50 {
		wg.Go(func() {
			n := f.hit(1, kSend, 10)
			mu.Lock()
			passed += n
			mu.Unlock()
		})
	}
	wg.Wait()
	if passed != 60 {
		t.Fatalf("通った数 = %d", passed)
	}
}
