package bench

// 確かめる決まり：DB 設計書 7.7 の「NewTally」「Tally.Summary」の行（と 7.4・7.5 の記録の決まり）。
//   - 速さは done - planned（打つはずの時刻から数える）
//   - planned が start+warmup より前のものは、どの数にも入れない（ちょうどは数える）
//   - err が nil でなく status が 0 なら「つながらない」（Failed）
//   - status が expected のどれかなら速さに入れる。そうでなければ status ごとの数（Others）で、速さには入れない
//   - P50・P95・Max は期待した返事だけ。n 個を速い順に並べ、p% は順位 ceil(p/100×n) の値。0 個なら全部 0
//   - 同時に Add してよい

import (
	"errors"
	"sync"
	"testing"
)

const (
	tallyStart  int64 = 1_000_000_000
	tallyWarmup       = 5 * sec
)

// addAt は、planned（ゼロ時点からの ns）に打つはずだった返事が、lat ns 後に終わったことを足す。
func addAt(tl *Tally, plannedNs, latNs int64, status int, err error) {
	tl.Add(at(plannedNs), at(plannedNs+latNs), status, err)
}

// 数えはじめの時刻（start+warmup）。Add を使わず、整数で作る。
func warmEnd() int64 { return tallyStart + int64(tallyWarmup) }

// 0 個：全部 0（Others は空）。
func TestTally_Summary_Empty(t *testing.T) {
	s := NewTally(at(tallyStart), tallyWarmup, okStatus).Summary()
	if s.OK != 0 || s.P50 != 0 || s.P95 != 0 || s.Max != 0 || s.Failed != 0 || len(s.Others) != 0 {
		t.Fatalf("0 個のときは全部 0 のはず: %+v", s)
	}
}

// 1 個：50%・95%・最大が全部同じ値（順位 ceil(0.5)=1・ceil(0.95)=1）。
func TestTally_Summary_One(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd()+1, int64(7*ms), okStatus, nil)
	s := tl.Summary()
	if s.OK != 1 || s.P50 != 7*ms || s.P95 != 7*ms || s.Max != 7*ms {
		t.Fatalf("1 個: %+v", s)
	}
}

// 順位の式（ceil(p/100×n)）を、n = 1〜300 の全部で確かめる（整数だけで ceil を出して比べる）。
// 並べる順は、速い順でも遅い順でもなく、ばらばらにして入れる（入れた順に頼っていないことの確かめ）。
func TestTally_Summary_PercentileRank_AllN(t *testing.T) {
	for n := 1; n <= 300; n++ {
		tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
		// 速さは 1ms, 2ms, …, n ms。7 と n が互いに素でなくても全部出るよう、(i*step)%n の並べ替えを使う。
		step := coprimeStep(n)
		for i := 0; i < n; i++ {
			v := (i*step)%n + 1
			addAt(tl, warmEnd()+int64(i), int64(v)*int64(ms), okStatus, nil)
		}
		s := tl.Summary()
		rank := func(p int) int { return (p*n + 99) / 100 } // ceil(p*n/100) を整数で
		if got, want := int64(s.P50), int64(rank(50))*int64(ms); got != want {
			t.Fatalf("n=%d: P50 = %d ns, 期待 %d ns（順位 %d）", n, got, want, rank(50))
		}
		if got, want := int64(s.P95), int64(rank(95))*int64(ms); got != want {
			t.Fatalf("n=%d: P95 = %d ns, 期待 %d ns（順位 %d）", n, got, want, rank(95))
		}
		if got, want := int64(s.Max), int64(n)*int64(ms); got != want {
			t.Fatalf("n=%d: Max = %d ns, 期待 %d ns", n, got, want)
		}
		if s.OK != n {
			t.Fatalf("n=%d: OK = %d", n, s.OK)
		}
	}
}

// coprimeStep は、n と互いに素な 7 以上の数（i*step % n が 0..n-1 の並べ替えになる）。
func coprimeStep(n int) int {
	for s := 7; ; s++ {
		a, b := s, n
		for b != 0 {
			a, b = b, a%b
		}
		if a == 1 {
			return s
		}
	}
}

// 順位の端の見本：n=20 → P95 は 19 番目・n=21 → P95 は 20 番目・n=100 → 95 番目・n=2 → P50 は 1 番目。
func TestTally_Summary_PercentileRank_Examples(t *testing.T) {
	cases := []struct{ n, p50, p95 int }{
		{2, 1, 2},
		{3, 2, 3},
		{20, 10, 19},
		{21, 11, 20},
		{100, 50, 95},
		{101, 51, 96},
	}
	for _, c := range cases {
		tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
		for i := c.n; i >= 1; i-- { // 遅い順に入れる
			addAt(tl, warmEnd(), int64(i)*int64(ms), okStatus, nil)
		}
		s := tl.Summary()
		if int64(s.P50) != int64(c.p50)*int64(ms) || int64(s.P95) != int64(c.p95)*int64(ms) {
			t.Errorf("n=%d: P50=%v P95=%v, 期待 %d ms・%d ms", c.n, s.P50, s.P95, c.p50, c.p95)
		}
	}
}

// 同じ値がいくつもあっても順位で決まる。
func TestTally_Summary_Duplicates(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	for i := 0; i < 10; i++ {
		addAt(tl, warmEnd(), int64(5*ms), okStatus, nil)
	}
	s := tl.Summary()
	if s.P50 != 5*ms || s.P95 != 5*ms || s.Max != 5*ms || s.OK != 10 {
		t.Fatalf("同じ値: %+v", s)
	}
}

// 速さは done - planned（打つはずの時刻から）。done が planned より遅れた分も入る。
func TestTally_LatencyIsDoneMinusPlanned(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	// 打つはずの時刻 = warmEnd()+100、終わった時刻 = warmEnd()+100+250ms。
	tl.Add(at(warmEnd()+100), at(warmEnd()+100+int64(250*ms)), okStatus, nil)
	s := tl.Summary()
	if s.Max != 250*ms {
		t.Fatalf("速さは done-planned = 250ms のはず: %v", s.Max)
	}
}

// 温まりの境目：start+warmup より前は数えない・ちょうどは数える・1ns 前は数えない。
func TestTally_Warmup_Boundary(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd()-1, int64(1*ms), okStatus, nil)  // 1ns 前：数えない
	addAt(tl, tallyStart, int64(2*ms), okStatus, nil)   // start ちょうど：温まりの中なので数えない
	addAt(tl, warmEnd(), int64(3*ms), okStatus, nil)    // ちょうど：数える
	addAt(tl, warmEnd()+1, int64(4*ms), okStatus, nil)  // 1ns 後：数える
	addAt(tl, tallyStart-5, int64(9*ms), okStatus, nil) // start より前：数えない
	s := tl.Summary()
	if s.OK != 2 || s.Max != 4*ms {
		t.Fatalf("数えるのは 2 個（3ms・4ms）のはず: %+v", s)
	}
}

// 温まりの中の返事は、期待しない status・つながらないも含めて、どの数にも入らない。
func TestTally_Warmup_NotInAnyCount(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd()-1, int64(1*ms), 429, nil)
	addAt(tl, warmEnd()-1, int64(1*ms), 500, nil)
	addAt(tl, warmEnd()-1, 0, 0, errors.New("つながらない"))
	addAt(tl, warmEnd()-1, int64(1*ms), okStatus, nil)
	s := tl.Summary()
	if s.OK != 0 || s.Failed != 0 || len(s.Others) != 0 || s.Max != 0 {
		t.Fatalf("温まりの中はどの数にも入らないはず: %+v", s)
	}
}

// warmup が 0 のとき：start ちょうどから数える。
func TestTally_Warmup_Zero(t *testing.T) {
	tl := NewTally(at(tallyStart), 0, okStatus)
	addAt(tl, tallyStart-1, int64(1*ms), okStatus, nil)
	addAt(tl, tallyStart, int64(2*ms), okStatus, nil)
	s := tl.Summary()
	if s.OK != 1 || s.Max != 2*ms {
		t.Fatalf("warmup 0: %+v", s)
	}
}

// 期待しない status は status ごとの数に入り、速さには入らない（429・401 の速い返事で速く見えるのを防ぐ。7.5）。
func TestTally_UnexpectedStatus_CountedNotTimed(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd(), int64(100*ms), okStatus, nil)
	for i := 0; i < 3; i++ {
		addAt(tl, warmEnd(), 1, 429, nil) // とても速い期待しない返事
	}
	addAt(tl, warmEnd(), 1, 401, nil)
	addAt(tl, warmEnd(), 1, 500, nil)
	addAt(tl, warmEnd(), 1, 500, nil)
	s := tl.Summary()
	if s.OK != 1 || s.P50 != 100*ms || s.P95 != 100*ms || s.Max != 100*ms {
		t.Fatalf("速さは期待した返事だけで出すはず: %+v", s)
	}
	if s.Others[429] != 3 || s.Others[401] != 1 || s.Others[500] != 2 || len(s.Others) != 3 {
		t.Fatalf("Others が違う: %v", s.Others)
	}
	if s.Failed != 0 {
		t.Fatalf("Failed は 0 のはず: %d", s.Failed)
	}
}

// expected が複数：どれも速さに入る。ほかは入らない。
func TestTally_MultipleExpected(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus, createdStatus)
	addAt(tl, warmEnd(), int64(10*ms), okStatus, nil)
	addAt(tl, warmEnd(), int64(20*ms), createdStatus, nil)
	addAt(tl, warmEnd(), int64(30*ms), 204, nil)
	s := tl.Summary()
	if s.OK != 2 || s.Max != 20*ms || s.Others[204] != 1 {
		t.Fatalf("expected が 2 つ: %+v", s)
	}
}

// expected を 1 つも渡さないとき：どの status も期待した返事にならず、全部 Others へ。
func TestTally_NoExpected_AllOthers(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup)
	addAt(tl, warmEnd(), int64(5*ms), okStatus, nil)
	s := tl.Summary()
	if s.OK != 0 || s.Max != 0 || s.Others[okStatus] != 1 {
		t.Fatalf("expected なし: %+v", s)
	}
}

// つながらない（err が nil でなく status が 0）：Failed に数え、速さにも Others にも入れない。
func TestTally_Failed(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd(), int64(1*ms), 0, errors.New("connection refused"))
	addAt(tl, warmEnd(), int64(1*ms), 0, errors.New("EOF"))
	addAt(tl, warmEnd(), int64(50*ms), okStatus, nil)
	s := tl.Summary()
	if s.Failed != 2 || s.OK != 1 || s.Max != 50*ms || len(s.Others) != 0 {
		t.Fatalf("つながらない: %+v", s)
	}
}

// 期待する status が 0 でない限り、status 0 を期待した返事に数えない（err があれば Failed）。
func TestTally_StatusZeroWithErr_IsFailedEvenIfLatencySmall(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd(), 1, 0, errors.New("x"))
	s := tl.Summary()
	if s.Failed != 1 || s.OK != 0 || s.P95 != 0 {
		t.Fatalf("%+v", s)
	}
}

// Summary は何度呼んでも同じ。呼んだあとに Add しても続けて数える（途中の結果を書くとき）。
func TestTally_Summary_Repeatable_AndContinues(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	addAt(tl, warmEnd(), int64(10*ms), okStatus, nil)
	a, b := tl.Summary(), tl.Summary()
	if a.OK != b.OK || a.Max != b.Max || a.P50 != b.P50 {
		t.Fatalf("2 回呼んで違う: %+v / %+v", a, b)
	}
	addAt(tl, warmEnd(), int64(90*ms), okStatus, nil)
	c := tl.Summary()
	if c.OK != 2 || c.Max != 90*ms {
		t.Fatalf("Summary のあとに足した分が数えられていない: %+v", c)
	}
}

// 同時に Add：多数の goroutine から足しても、数も順位も崩れない（go test -race で見張る）。
func TestTally_ConcurrentAdd(t *testing.T) {
	const workers = 64
	const perWorker = 50 // 合計 3200 件：速さ 1ms〜3200ms が 1 つずつ
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			<-start
			for i := 0; i < perWorker; i++ {
				v := int64(w*perWorker + i + 1)
				addAt(tl, warmEnd()+v, v*int64(ms), okStatus, nil)
				// 期待しない返事とつながらないも、同時に混ぜる。
				addAt(tl, warmEnd()+v, 1, 429, nil)
				addAt(tl, warmEnd()+v, 1, 0, errors.New("x"))
				// 温まりの中も混ぜる（数えない）。
				addAt(tl, tallyStart, 1, okStatus, nil)
			}
		}(w)
	}
	close(start)
	wg.Wait()
	n := workers * perWorker
	s := tl.Summary()
	if s.OK != n {
		t.Fatalf("OK = %d, 期待 %d", s.OK, n)
	}
	if s.Others[429] != n || len(s.Others) != 1 {
		t.Fatalf("Others = %v", s.Others)
	}
	if s.Failed != n {
		t.Fatalf("Failed = %d, 期待 %d", s.Failed, n)
	}
	if int64(s.Max) != int64(n)*int64(ms) {
		t.Fatalf("Max = %v", s.Max)
	}
	if want := int64((50*n+99)/100) * int64(ms); int64(s.P50) != want {
		t.Fatalf("P50 = %v, 期待 %d ns", s.P50, want)
	}
	if want := int64((95*n+99)/100) * int64(ms); int64(s.P95) != want {
		t.Fatalf("P95 = %v, 期待 %d ns", s.P95, want)
	}
}

// 同時に Add と Summary を呼んでもよい（途中の結果を書くときに、測りが止まらない）。
func TestTally_ConcurrentAddAndSummary(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				addAt(tl, warmEnd(), int64(i+1)*int64(ms), okStatus, nil)
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				_ = tl.Summary()
			}
		}()
	}
	wg.Wait()
	if s := tl.Summary(); s.OK != 8*200 {
		t.Fatalf("OK = %d", s.OK)
	}
}

// ---- V10・Z7（Q-574）：Tally.AddSince(window, origin, done, status, err) ----
// 温まりかどうかは window（その回の打つはずの時刻 planned）で決め、速さは origin（前の操作が終わった時刻）から done まで。
// Add(planned, done, …) は AddSince(planned, planned, done, …) と同じ。

// 温まりの境目：window が start+warmup ちょうどなら数える・1ns 前なら数えない。origin は境目に関係しない（Z7：2 つの時系列）。
func TestTally_AddSince_V10_WindowDecidesWarmupOriginDecidesLatency(t *testing.T) {
	const lat = int64(7 * ms)
	cases := []struct {
		name       string
		window     int64
		origin     int64
		wantCounts bool
	}{
		{"window がちょうど境目・origin は同じ", warmEnd(), warmEnd(), true},
		{"window が境目の 1ns 前・origin は同じ", warmEnd() - 1, warmEnd() - 1, false},
		// 時系列 1：window は温まりの中・origin は温まりのあと（origin だけで決めると数えてしまう）
		{"window が温まりの中・origin が温まりのあと", warmEnd() - 1, warmEnd() + int64(2*ms), false},
		// 時系列 2：window は温まりのあと・origin は温まりの中（origin だけで決めると数えない）
		{"window が温まりのあと・origin が温まりの中", warmEnd(), warmEnd() - int64(3*ms), true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
			done := max(c.window, c.origin) + lat
			tl.AddSince(at(c.window), at(c.origin), at(done), okStatus, nil)
			s := tl.Summary()
			if c.wantCounts {
				if s.OK != 1 {
					t.Fatalf("数えるはずが OK=%d", s.OK)
				}
				want := done - c.origin
				if int64(s.P50) != want || int64(s.Max) != want {
					t.Errorf("速さは done - origin = %d のはずが P50 %d・Max %d（done - window ではない）", want, int64(s.P50), int64(s.Max))
				}
			} else if s.OK != 0 || s.Failed != 0 || len(s.Others) != 0 {
				t.Fatalf("温まりなのでどの数にも入らないはずが %+v", s)
			}
		})
	}
}

// 失敗・期待しない返事も、window で温まりを決める。
func TestTally_AddSince_V10_FailureAndOthersFollowWindow(t *testing.T) {
	tl := NewTally(at(tallyStart), tallyWarmup, okStatus)
	// 温まり（window が 1ns 前）：失敗も期待しない返事も数えない。
	tl.AddSince(at(warmEnd()-1), at(warmEnd()+int64(ms)), at(warmEnd()+int64(2*ms)), 0, errors.New("x"))
	tl.AddSince(at(warmEnd()-1), at(warmEnd()-1), at(warmEnd()+int64(2*ms)), 500, nil)
	if s := tl.Summary(); s.Failed != 0 || len(s.Others) != 0 {
		t.Fatalf("温まりの失敗・返事を数えた: %+v", s)
	}
	// 境目ちょうど：数える。
	tl.AddSince(at(warmEnd()), at(warmEnd()-int64(ms)), at(warmEnd()+int64(2*ms)), 0, errors.New("x"))
	tl.AddSince(at(warmEnd()), at(warmEnd()), at(warmEnd()+int64(2*ms)), 500, nil)
	if s := tl.Summary(); s.Failed != 1 || s.Others[500] != 1 {
		t.Fatalf("境目ちょうどの失敗 1・500 が 1 のはずが %+v", s)
	}
}

// Add は AddSince(planned, planned, …) と同じ。
func TestTally_AddSince_V10_AddIsAddSinceWithPlannedTwice(t *testing.T) {
	a := NewTally(at(tallyStart), tallyWarmup, okStatus)
	b := NewTally(at(tallyStart), tallyWarmup, okStatus)
	for i := int64(0); i < 20; i++ {
		planned := warmEnd() - 5 + i
		done := planned + (i+1)*int64(ms)
		a.Add(at(planned), at(done), okStatus, nil)
		b.AddSince(at(planned), at(planned), at(done), okStatus, nil)
	}
	if sa, sb := a.Summary(), b.Summary(); sa.OK != sb.OK || sa.P50 != sb.P50 || sa.P95 != sb.P95 || sa.Max != sb.Max {
		t.Fatalf("Add と AddSince(planned, planned) が違う: %+v / %+v", sa, sb)
	}
}
