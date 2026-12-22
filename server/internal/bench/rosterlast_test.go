package bench

// 確かめる決まり：DB 設計書 7.7「L-70 つなぎ」の表 K の `RosterLast(c context.Context) bool`（名簿の fetch に渡す ctx の印）。
//   - その flush の最後のページなら true。
//   - 1 ページの flush（100 人まで）は true。101 人の flush は、1 ページ目 false・2 ページ目 true。
//   - （表 I の「名簿の読み 1 本」の使い方）最後のページだけ起点から返事までを速さに数える。
//
// 時間では待たない。0ms の待ち（After0）は差しかえ、テストが手で起こす（rostertab_test.go と同じ形）。
//
// 【読みとった前提。問い番号は報告の「問い」に対応】
//   - 問い 12：RosterLast は、flush の外（RosterTab が作っていない ctx）では false を返す。
//   - 問い 12：flush の 2 本が並んで走るとき、RosterLast は flush ごとに別（片方の最後のページが、もう片方の印にならない）。

import (
	"context"
	"sync"
	"testing"
)

type rlFx struct {
	t    *testing.T
	tab  *RosterTab
	mu   sync.Mutex
	last []bool   // fetch が呼ばれた順の RosterLast
	size []int    // fetch が受けた人数
	fire []func() // After0 で受けた「待ちが終わったとき」の関数
}

func rlNew(t *testing.T, n int) *rlFx {
	t.Helper()
	fx := &rlFx{t: t}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	fx.tab = NewRosterTab(ctx, rsRange(0, n), func(c context.Context, ids []int64) error {
		fx.mu.Lock()
		fx.last = append(fx.last, RosterLast(c))
		fx.size = append(fx.size, len(ids))
		fx.mu.Unlock()
		return nil
	}, RosterOptions{After0: func(f func()) {
		fx.mu.Lock()
		fx.fire = append(fx.fire, f)
		fx.mu.Unlock()
	}})
	return fx
}

// run は、resync を 1 つ受けて、待ちを終わらせ、flush が終わるまで進める。
func (fx *rlFx) run() {
	fx.t.Helper()
	fx.tab.OnResync()
	fx.mu.Lock()
	f := fx.fire[len(fx.fire)-1]
	fx.mu.Unlock()
	f() // flush は、この呼び出しの中で（同じ流れで）全ページを打つ
	l70Within(fx.t, "RosterTab.Wait", fx.tab.Wait)
}

func (fx *rlFx) want(sizes []int, last []bool) {
	fx.t.Helper()
	fx.mu.Lock()
	defer fx.mu.Unlock()
	if len(fx.last) != len(last) {
		fx.t.Fatalf("fetch %d 回（人数 %v・RosterLast %v）、ほしいのは %d 回（人数 %v・%v）", len(fx.last), fx.size, fx.last, len(last), sizes, last)
	}
	for i := range last {
		if fx.last[i] != last[i] || fx.size[i] != sizes[i] {
			fx.t.Errorf("%d ページ目: 人数 %d・RosterLast %v（人数 %d・%v のはず）", i+1, fx.size[i], fx.last[i], sizes[i], last[i])
		}
	}
}

// 1 ページ（50 人）の flush は最後のページ → true。
func TestRosterLast_OnePage(t *testing.T) {
	fx := rlNew(t, 50)
	fx.run()
	fx.want([]int{50}, []bool{true})
}

// 100 人ちょうども 1 ページ → true（境目）。
func TestRosterLast_Exactly100IsOnePage(t *testing.T) {
	fx := rlNew(t, 100)
	fx.run()
	fx.want([]int{100}, []bool{true})
}

// 101 人の flush：1 ページ目（100 人）は false、2 ページ目（1 人）は true。
func TestRosterLast_101People(t *testing.T) {
	fx := rlNew(t, 101)
	fx.run()
	fx.want([]int{100, 1}, []bool{false, true})
}

// 200 人ちょうど：2 ページ（100・100）、最後の 1 つだけ true。
func TestRosterLast_Exactly200IsTwoPages(t *testing.T) {
	fx := rlNew(t, 200)
	fx.run()
	fx.want([]int{100, 100}, []bool{false, true})
}

// 201 人：3 ページ（100・100・1）、最後の 1 つだけ true。
func TestRosterLast_201People(t *testing.T) {
	fx := rlNew(t, 201)
	fx.run()
	fx.want([]int{100, 100, 1}, []bool{false, false, true})
}

// flush が 2 回（resync 2 回）あっても、毎回、最後のページが true（前の flush の印を引きずらない）。
func TestRosterLast_EachFlushHasItsOwnLastPage(t *testing.T) {
	fx := rlNew(t, 101)
	fx.run()
	fx.run()
	fx.want([]int{100, 1, 100, 1}, []bool{false, true, false, true})
}

// 名簿の外の ctx（RosterTab が作っていない）では false（問い 12）。
func TestRosterLast_PlainContextIsFalse(t *testing.T) {
	if RosterLast(context.Background()) {
		t.Error("名簿の外の ctx で true を返した")
	}
}
