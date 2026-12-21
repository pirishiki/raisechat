package bench

// 確かめる決まり：L-70 の差分の再レビュー（1 回目）の指摘 2・3・5（DB 設計書 7.7「L-70 レビューの直し」の V3・V12 と表 G の D）。
//   - 指摘 3：区切り（Measure・Stop）を呼ぶ側が時刻を取ったあと、鍵を取るまでに打ち始めた読みは、Begin と End で同じ区切りに入る。
//   - 指摘 2：片づけ（Stop）に入ってから打ち始めた読みは、行（Tally）に数えない。
//   - 指摘 5：道具のつなぎ先に application_name を付ける（もとの値は置きかえ、ほかの項目は残す）。

import (
	"net/url"
	"sync/atomic"
	"testing"
	"time"
)

// rv2Watch は、手で進める時計の runWatch。
func rv2Watch() (*runWatch, *atomic.Int64) {
	var ns atomic.Int64
	return newRunWatch(func() time.Time { return at(ns.Load()) }), &ns
}

// 指摘 3：Stop の at より後に打ち始めた（鍵を先に取った）読みは、測るに数えたので、返事が失敗なら崩れたにする。
func TestRunWatch_Review2_StopAfterBeginStaysMeasured(t *testing.T) {
	w, ns := rv2Watch()
	w.Measure(at(0), 0)
	ns.Store(100)
	began := w.Begin("行")
	w.Stop(at(50)) // 呼ぶ側は 50 に時刻を取ったが、鍵を取ったのは 100 の Begin のあと
	ns.Store(200)
	w.End("行", began, at(200), 500, nil, abortNone)
	if !w.Collapsed() {
		t.Errorf("測るに数えた読みの失敗が、崩れたに入らない（黙って消えた）")
	}
	if got := w.MeasuredStarts()["行"]; got != 1 {
		t.Errorf("測るの段に打ち始めた数 %d（1 のはず）", got)
	}
}

// 指摘 3：区切りを後ろへずらしたあと、同じ時刻（ns）に打ち始めた読みは、片づけに入る（測るに数えない）。
func TestRunWatch_Review2_BeginAtSameNsAfterBumpedStopIsAfter(t *testing.T) {
	w, ns := rv2Watch()
	w.Measure(at(0), 0)
	ns.Store(100)
	b1 := w.Begin("行")
	w.Stop(at(50))
	b2 := w.Begin("行") // 時計は 100 のまま
	w.End("行", b1, at(150), 200, nil, abortNone)
	w.End("行", b2, at(150), 500, nil, abortNone)
	if w.Collapsed() {
		t.Errorf("片づけに入ってから打ち始めた読みの失敗を、崩れたに数えた")
	}
	if got := w.MeasuredStarts()["行"]; got != 1 {
		t.Errorf("測るの段に打ち始めた数 %d（1 のはず）", got)
	}
	if !b2.After(b1) {
		t.Errorf("区切りのあとの打ち始め %v が、区切りの前の %v より後になっていない", b2, b1)
	}
}

// 指摘 3：Measure の start より後に（Measure の前に）打ち始めた読みは、準備のまま（崩れたにしない・PrepFail に入る）。
func TestRunWatch_Review2_BeginBeforeMeasureStaysPrep(t *testing.T) {
	w, ns := rv2Watch()
	ns.Store(100)
	began := w.Begin("行")
	w.Measure(at(50), 0) // start は 50（過去）
	ns.Store(200)
	w.End("行", began, at(200), 500, nil, abortNone)
	if w.Collapsed() {
		t.Errorf("準備に打ち始めた読みの失敗を、崩れたに数えた")
	}
	if w.PrepFail() == nil {
		t.Errorf("準備に打ち始めた読みの失敗が PrepFail に入らない（黙って消えた）")
	}
}

// 指摘 3：ずらしていないときは、時刻を寄せない（start が未来なら、それより前の打ち始めは準備のまま、時刻もそのまま）。
func TestRunWatch_Review2_NoBumpKeepsTime(t *testing.T) {
	w, ns := rv2Watch()
	w.Measure(at(1000), 0)
	ns.Store(100)
	if got := w.Begin("行"); !got.Equal(at(100)) {
		t.Errorf("打ち始めの時刻 %v（ずらしていないので 100 のまま）", got)
	}
}

// 指摘 2：Stop のあとに打ち始めた読みは、成功しても行（Tally）に数えない。
func TestWaveTabs_Review2_ReadBegunAfterStopIsNotTallied(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	f.rw.Stop(f.now())
	before := f.count("unread")
	f.line(0).emit(wtMsg(11))
	f.waitKinds(before+1, "unread")
	wtFinish(t, w, wtLong)
	if un := wtTallyOf(w, wtRowUnread); !wtEmpty(un) {
		t.Errorf("片づけに入ってから打ち始めた読みを行に数えた: %+v", un)
	}
}

// 指摘 5・Z6：application_name は置きかえ、ほかの項目（sslmode）と DB の名前は残す。
func TestToolDBURL_Review2(t *testing.T) {
	for _, tc := range []struct{ name, in string }{
		{"項目なし", "postgres://u:p@127.0.0.1:5435/raisechat_bench"},
		{"sslmode あり", "postgres://u:p@127.0.0.1:5435/raisechat_bench?sslmode=disable"},
		{"もとの application_name を置きかえる", "postgres://u:p@127.0.0.1:5435/raisechat_bench?application_name=other&sslmode=disable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ToolDBURL(tc.in)
			if err != nil {
				t.Fatalf("エラー: %v", err)
			}
			u, err := url.Parse(got)
			if err != nil {
				t.Fatalf("返した道を読めない: %v", err)
			}
			in, _ := url.Parse(tc.in)
			if u.Path != in.Path || u.Host != in.Host || u.User.String() != in.User.String() {
				t.Errorf("名前・つなぎ先が変わった: %q → %q", tc.in, got)
			}
			q := u.Query()
			if v := q["application_name"]; len(v) != 1 || v[0] != ToolAppName {
				t.Errorf("application_name %v（%q だけのはず）", v, ToolAppName)
			}
			if in.Query().Get("sslmode") != q.Get("sslmode") {
				t.Errorf("sslmode が変わった: %q → %q", in.Query().Get("sslmode"), q.Get("sslmode"))
			}
		})
	}
	if _, err := ToolDBURL("://壊れた"); err == nil {
		t.Errorf("読めない道でエラーにならない")
	}
}
