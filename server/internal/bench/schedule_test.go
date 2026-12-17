package bench

// 確かめる決まり：DB 設計書 7.7 の「Schedule」の行（7.4「打つはずの時刻」を n 個）。
//   - start、start+interval、… を n 個。n が 0 以下なら空。
//   - interval が 0 以下は使えない（panic にしない。エラーか空）。

import (
	"testing"
	"time"
)

const schedStart int64 = 5_000_000_000

// n = 1・2・多数：i 番目がちょうど start + i*interval（足しこみの誤差がたまらない）。
func TestSchedule_Values(t *testing.T) {
	interval := 500 * ms
	for _, n := range []int{1, 2, 3, 10, 10000} {
		got := Schedule(at(schedStart), interval, n)
		if len(got) != n {
			t.Fatalf("n=%d: 長さ %d", n, len(got))
		}
		for i, g := range got {
			if want := at(schedStart + int64(i)*int64(interval)); !g.Equal(want) {
				t.Fatalf("n=%d: %d 番目 = %v, 期待 %v", n, i, g, want)
			}
		}
	}
}

// n が 0 以下は空（長さ 0）。負の値でも panic しない。
func TestSchedule_NonPositiveN_IsEmpty(t *testing.T) {
	for _, n := range []int{0, -1, -1000} {
		if got := Schedule(at(schedStart), 10*ms, n); len(got) != 0 {
			t.Errorf("n=%d: 空のはずが %d 個", n, len(got))
		}
	}
}

// interval が 0 以下：panic しない。返ってくるなら空（ScheduleErr があるときはそちらがエラーを返す形でもよい）。
func TestSchedule_NonPositiveInterval_NoPanicAndEmpty(t *testing.T) {
	for _, iv := range []time.Duration{0, -1, -10 * ms} {
		func() {
			defer func() {
				if r := recover(); r != nil {
					t.Errorf("interval=%d で panic した: %v", iv, r)
				}
			}()
			got := Schedule(at(schedStart), iv, 5)
			if len(got) != 0 {
				t.Errorf("interval=%d: 空のはずが %d 個", iv, len(got))
			}
		}()
	}
}

// interval が 1ns（いちばん細かい正の値）：重ならずに 1ns ずつ進む。
func TestSchedule_OneNanosecondInterval(t *testing.T) {
	got := Schedule(at(schedStart), 1, 4)
	for i, g := range got {
		if !g.Equal(at(schedStart + int64(i))) {
			t.Fatalf("%d 番目 = %v", i, g)
		}
	}
	if len(got) != 4 {
		t.Fatalf("長さ %d", len(got))
	}
}

// 同じ引数なら毎回同じ（時計を見ていない）。
func TestSchedule_Deterministic(t *testing.T) {
	a := Schedule(at(schedStart), 3*ms, 20)
	b := Schedule(at(schedStart), 3*ms, 20)
	for i := range a {
		if !a[i].Equal(b[i]) {
			t.Fatalf("%d 番目が毎回違う", i)
		}
	}
}
