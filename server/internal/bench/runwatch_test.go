package bench

// 確かめる決まり：DB 設計書 7.7「L-70 つなぎ」の表 J（回の記録 `runWatch`。表 G・Q-571 の ①②⑤）。
// 表 J の 1 行 1 本以上：
//   - Measure（準備を終える・2 回目からは何もしない）／Begin（待ち +1・今の時刻を返す）／End（待ち −1・失敗の決め方と種類の文字）
//   - Fail（返事でない失敗・待ちは変えない）／失敗の行き先（段 × 出来事の全マス）／Stop（2 回目は何もしない）
//   - First・PrepFail（At・InFlight）／Timeline（並び・0 の秒を出さない・MaxInFlight・P95）／ScreenRetries（境目）／同時に呼ぶ
//
// 時間では待たない。時計は偽の now（ns の整数）を渡し、テストが「今」を手で決める。
// 時刻は、ゼロ時点からの ns（`at`）で渡す。time.Time の Add・Sub・Unix 系は使わない（Q-276）。
//
// 【読みとった前提（設計書に細かく書かれていない所）。問い番号は報告の「問い」に対応】
//   - 問い 2：段（準備・温まり・測る・片づけ）は「その呼び出しの時点の時計」で決まる、と読んだ。このテストは、
//     呼び出しの前に時計を引数の end（Fail なら at）に合わせるので、「引数の時刻で決まる」読みでも同じ結果になる。
//   - 問い 2：温まりと測るの境目は、ちょうど start+warmup が「測る」。Stop(at) のちょうどの時刻は「片づけ」。
//   - 問い 3：`Collapsed() bool` を足す（表 J の「失敗の行き先」に名前だけ出てくる）。
//   - 問い 4：End の −1 を先にしてから、失敗の InFlight（そのときの全部の行の返事待ちの合計）を取る。
//   - 問い 5：aborted の End が 1 秒ごとの様子の「打った数」に入るかは書かれていない。このテストは、aborted の End が
//     成功・失敗に数えられないこと（OK・Failed が 0）だけを見て、Started は見ない。
//   - 問い 6：準備の失敗（PrepFail）の At は、Measure(start) を呼んだあとに読むと「失敗の時刻 − start」（負になる）と読んだ。

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// 時刻の作り方：ミリ秒（整数）を ns にして at() へ。
const rwMs = int64(ms)

func rwAt(msec int64) time.Time { return at(msec * rwMs) }

// 段の判定に使う、決まった時刻（ミリ秒）。start=100 秒・温まり 5 秒・片づけに入る Stop=120 秒。
const (
	rwStartMs  = 100_000
	rwWarmMs   = 5_000
	rwStopMs   = 120_000
	rwPrepMs   = 90_000  // 準備（Measure より前）に使う時刻
	rwWarmAtMs = 102_000 // 温まり
	rwMeasMs   = 110_000 // 測る
	rwCleanMs  = 130_000 // 片づけ（Stop のあと）
)

type rwFx struct {
	t  *testing.T
	w  *runWatch
	ns atomic.Int64
}

func rwNew(t *testing.T) *rwFx {
	t.Helper()
	f := &rwFx{t: t}
	f.w = newRunWatch(func() time.Time { return at(f.ns.Load()) })
	return f
}

// set は、時計を msec ミリ秒に合わせる。
func (f *rwFx) set(msec int64) { f.ns.Store(msec * rwMs) }

// setNs は、時計を ns に合わせる（ちょうど 1ns の境目を作るため）。
func (f *rwFx) setNs(ns int64) { f.ns.Store(ns) }

// measure は、Measure を呼ぶ。warmup の長さは、ここだけで作って渡す（長さを渡す所を 1 か所にする）。
func (f *rwFx) measure(startMs, warmupMs int64) {
	f.w.Measure(rwAt(startMs), l70Ms(int(warmupMs)))
}

// stop・stopNs は、時計をその時刻に合わせて Stop を呼ぶ（Stop は鍵の中で時計を読む＝Q-576）。
func (f *rwFx) stop(ms int64) {
	f.set(ms)
	f.w.Stop()
}

func (f *rwFx) stopNs(ns int64) {
	f.setNs(ns)
	f.w.Stop()
}

func (f *rwFx) begin(row string, nowMs int64) time.Time {
	f.set(nowMs)
	return f.w.Begin(row)
}

// end は、時計を end に合わせてから End を呼ぶ。
func (f *rwFx) end(row string, beganMs, endMs int64, status int, err error, abort abortKind) {
	f.set(endMs)
	f.w.End(row, rwAt(beganMs), rwAt(endMs), status, err, abort)
}

func (f *rwFx) fail(row, kind string, atMs int64) {
	f.set(atMs)
	f.w.Fail(row, kind, rwAt(atMs))
}

// rwSum は、1 秒ごとの様子の全部の合計。
func rwSum(tl []WatchSecond) (started, ok, failed int) {
	for _, s := range tl {
		started += s.Started
		ok += s.OK
		failed += s.Failed
	}
	return
}

// rwFind は、秒と行で 1 つ探す。なければ（false）。
func rwFind(tl []WatchSecond, secN int, row string) (WatchSecond, bool) {
	for _, s := range tl {
		if s.Sec == secN && s.Row == row {
			return s, true
		}
	}
	return WatchSecond{}, false
}

func rwGet(m map[string]int, k string) int { return m[k] }

// ---- 失敗の決め方と種類の文字（End の行） ----

// End の失敗の決め方：okStatuses（200・201・204）は成功。それ以外（0 もふくむ）は失敗。種類は、期限切れ → 「期限切れ」、
// status 0 → 「つながらない」、ほか → 「status 500」の形。測るの段で 1 つ目の失敗を First に残して確かめる。
func TestRunWatch_End_FailureKinds(t *testing.T) {
	wrapped := fmt.Errorf("読み: %w", context.DeadlineExceeded)
	cases := []struct {
		name     string
		status   int
		err      error
		wantFail bool
		wantKind string
	}{
		{"200 は成功", 200, nil, false, ""},
		{"201 は成功", 201, nil, false, ""},
		{"204 は成功", 204, nil, false, ""},
		{"status 500", 500, nil, true, "status 500"},
		{"status 404", 404, nil, true, "status 404"},
		{"status 429", 429, nil, true, "status 429"},
		{"status 202（okStatuses にない）", 202, nil, true, "status 202"},
		{"期限切れ（status 0）", 0, context.DeadlineExceeded, true, "期限切れ"},
		{"期限切れ（包んだエラー）", 0, wrapped, true, "期限切れ"},
		{"つながらない（status 0・エラーあり）", 0, errors.New("接続できない"), true, "つながらない"},
		{"つながらない（status 0・エラーなし）", 0, nil, true, "つながらない"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := rwNew(t)
			f.measure(rwStartMs, rwWarmMs)
			f.begin("行", rwMeasMs)
			f.end("行", rwMeasMs, rwMeasMs+50, c.status, c.err, abortNone)
			first := f.w.First()
			if !c.wantFail {
				if first != nil || f.w.Collapsed() {
					t.Fatalf("成功なのに失敗に数えた: First=%+v Collapsed=%v", first, f.w.Collapsed())
				}
				_, ok, failed := rwSum(f.w.Timeline())
				if ok != 1 || failed != 0 {
					t.Errorf("1 秒ごとの様子: 成功 %d・失敗 %d（1・0 のはず）", ok, failed)
				}
				return
			}
			if first == nil || !f.w.Collapsed() {
				t.Fatalf("失敗なのに崩れた・First にならない: First=%+v Collapsed=%v", first, f.w.Collapsed())
			}
			if first.Kind != c.wantKind || first.Row != "行" {
				t.Errorf("First = {Row %q・Kind %q}、ほしいのは {行・%q}", first.Row, first.Kind, c.wantKind)
			}
			_, ok, failed := rwSum(f.w.Timeline())
			if ok != 0 || failed != 1 {
				t.Errorf("1 秒ごとの様子: 成功 %d・失敗 %d（0・1 のはず）", ok, failed)
			}
		})
	}
}

// aborted の End は、失敗にも成功にも数えない（status が 500 でも・0 でも）。
func TestRunWatch_End_AbortedIsNotFailure(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		err    error
	}{
		{"status 0・Canceled", 0, context.Canceled},
		{"status 500", 500, nil},
		{"status 0・打ち直しでやめた", 0, ErrRestarted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := rwNew(t)
			f.measure(rwStartMs, rwWarmMs)
			f.begin("行", rwMeasMs)
			abort := abortStopped
			if errors.Is(tc.err, ErrRestarted) {
				abort = abortRestarted
			}
			f.end("行", rwMeasMs, rwMeasMs+30, tc.status, tc.err, abort)
			if f.w.First() != nil || f.w.Collapsed() {
				t.Errorf("aborted を失敗に数えた: First=%+v Collapsed=%v", f.w.First(), f.w.Collapsed())
			}
			_, ok, failed := rwSum(f.w.Timeline())
			if ok != 0 || failed != 0 {
				t.Errorf("aborted が成功 %d・失敗 %d に入った（問い 5）", ok, failed)
			}
		})
	}
}

// ---- 失敗の行き先：段 × 出来事の全マス ----

// 段（準備・温まり・測る・片づけ）×（End の成功・失敗 3 種・aborted・Fail）。
//   - 準備：PrepFail に最初の 1 つ（崩れたにはしない）。1 秒ごとの様子は空。
//   - 温まり：1 秒ごとの様子にだけ出す（First・PrepFail・崩れたにはしない）。
//   - 測る：崩れた・最初の 1 つを First に。
//   - 片づけ：何もしない（N4）。1 秒ごとの様子も変えない。
func TestRunWatch_FailureDestination_PhaseByEvent(t *testing.T) {
	type phase struct {
		name  string
		endMs int64
	}
	phases := []phase{
		{"準備", rwPrepMs},
		{"温まり", rwWarmAtMs},
		{"測る", rwMeasMs},
		{"片づけ", rwCleanMs},
	}
	type event struct {
		name string
		run  func(f *rwFx, row string, endMs int64)
		// 失敗として数えるものか（1 秒ごとの様子の Failed・各行き先の対象）。
		failing bool
		kind    string
		okEvent bool // 成功の End か
	}
	events := []event{
		{"End 成功", func(f *rwFx, row string, e int64) { f.end(row, e-50, e, 200, nil, abortNone) }, false, "", true},
		{"End status 500", func(f *rwFx, row string, e int64) { f.end(row, e-50, e, 500, nil, abortNone) }, true, "status 500", false},
		{"End 期限切れ", func(f *rwFx, row string, e int64) { f.end(row, e-50, e, 0, context.DeadlineExceeded, abortNone) }, true, "期限切れ", false},
		{"End つながらない", func(f *rwFx, row string, e int64) { f.end(row, e-50, e, 0, errors.New("x"), abortNone) }, true, "つながらない", false},
		{"End aborted", func(f *rwFx, row string, e int64) { f.end(row, e-50, e, 0, context.Canceled, abortStopped) }, false, "", false},
		{"Fail", func(f *rwFx, row string, e int64) { f.fail(row, "線が崩れた", e) }, true, "線が崩れた", false},
	}
	for _, ph := range phases {
		for _, ev := range events {
			t.Run(ph.name+"×"+ev.name, func(t *testing.T) {
				f := rwNew(t)
				// 準備の段は Measure の前、温まり・測るは Measure のあと、片づけは Stop のあとに起こす。
				if ph.name != "準備" {
					f.measure(rwStartMs, rwWarmMs)
				}
				if ph.name == "片づけ" {
					f.set(rwStopMs)
					f.stop(rwStopMs)
				}
				ev.run(f, "行", ph.endMs)
				if ph.name == "準備" {
					f.measure(rwStartMs, rwWarmMs) // 読む前に start を決める（問い 6）
				}
				started, ok, failed := rwSum(f.w.Timeline())
				_ = started
				first, prep := f.w.First(), f.w.PrepFail()

				// 1 秒ごとの様子：温まり・測るだけ。
				wantOK, wantFailed := 0, 0
				if ph.name == "温まり" || ph.name == "測る" {
					if ev.okEvent {
						wantOK = 1
					}
					if ev.failing {
						wantFailed = 1
					}
				}
				if ok != wantOK || failed != wantFailed {
					t.Errorf("1 秒ごとの様子: 成功 %d・失敗 %d（%d・%d のはず）", ok, failed, wantOK, wantFailed)
				}

				// First・崩れた：測る × 失敗だけ。
				wantFirst := ph.name == "測る" && ev.failing
				if (first != nil) != wantFirst || f.w.Collapsed() != wantFirst {
					t.Errorf("First=%+v・Collapsed=%v（%v のはず）", first, f.w.Collapsed(), wantFirst)
				}
				if first != nil && (first.Kind != ev.kind || first.Row != "行") {
					t.Errorf("First = {Row %q・Kind %q}、ほしいのは {行・%q}", first.Row, first.Kind, ev.kind)
				}

				// PrepFail：準備 × 失敗だけ。
				wantPrep := ph.name == "準備" && ev.failing
				if (prep != nil) != wantPrep {
					t.Errorf("PrepFail=%+v（あるか %v のはず）", prep, wantPrep)
				}
				if prep != nil && (prep.Kind != ev.kind || prep.Row != "行") {
					t.Errorf("PrepFail = {Row %q・Kind %q}、ほしいのは {行・%q}", prep.Row, prep.Kind, ev.kind)
				}
			})
		}
	}
}

// 最初の 1 つだけを残す（2 つ目以降の失敗で First・PrepFail を置きかえない）。
func TestRunWatch_FirstAndPrepFail_KeepOnlyTheFirst(t *testing.T) {
	f := rwNew(t)
	f.fail("行 A", "最初の準備の失敗", rwPrepMs)
	f.fail("行 B", "2 つ目の準備の失敗", rwPrepMs+10)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("行 C", "最初の測るの失敗", rwMeasMs)
	f.fail("行 D", "2 つ目の測るの失敗", rwMeasMs+10)
	if p := f.w.PrepFail(); p == nil || p.Row != "行 A" || p.Kind != "最初の準備の失敗" {
		t.Errorf("PrepFail = %+v（最初の 1 つのはず）", p)
	}
	if p := f.w.First(); p == nil || p.Row != "行 C" || p.Kind != "最初の測るの失敗" {
		t.Errorf("First = %+v（最初の 1 つのはず）", p)
	}
}

// 何もなければ nil。
func TestRunWatch_FirstAndPrepFail_NilWhenNone(t *testing.T) {
	f := rwNew(t)
	if f.w.First() != nil || f.w.PrepFail() != nil || f.w.Collapsed() {
		t.Fatal("何も起きていないのに、First・PrepFail・Collapsed がある")
	}
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwMeasMs)
	f.end("行", rwMeasMs, rwMeasMs+10, 200, nil, abortNone)
	if f.w.First() != nil || f.w.PrepFail() != nil || f.w.Collapsed() {
		t.Fatal("成功だけなのに、First・PrepFail・Collapsed がある")
	}
	if len(f.w.ScreenRetries(rwAt(rwStopMs))) != 0 {
		t.Error("失敗がないのに ScreenRetries がある")
	}
}

// First.At は start からの長さ（温まりの終わりからではない）。Fail の at でも End の end でも同じ。
func TestRunWatch_First_At_IsFromStart(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("行", "x", rwStartMs+6_500)
	if p := f.w.First(); p == nil || p.At != l70Ms(6_500) {
		t.Errorf("First = %+v（At は start から 6.5 秒のはず）", p)
	}
	g := rwNew(t)
	g.measure(rwStartMs, rwWarmMs)
	g.begin("行", rwStartMs+7_000)
	g.end("行", rwStartMs+7_000, rwStartMs+7_250, 500, nil, abortNone)
	if p := g.w.First(); p == nil || p.At != l70Ms(7_250) {
		t.Errorf("First = %+v（End の At は end の時刻＝ start から 7.25 秒のはず。問い 7）", p)
	}
}

// PrepFail.At：準備なら負もある（問い 6）。start より 3 秒前の失敗 → -3 秒。
func TestRunWatch_PrepFail_At_CanBeNegative(t *testing.T) {
	f := rwNew(t)
	f.fail("行", "x", rwStartMs-3_000)
	f.measure(rwStartMs, rwWarmMs)
	p := f.w.PrepFail()
	if p == nil {
		t.Fatal("PrepFail がない")
	}
	if p.At != -l70Ms(3_000) {
		t.Errorf("At = %v（start より 3 秒前なので -3 秒のはず）", p.At)
	}
}

// First・PrepFail の InFlight は、そのときの「全部の行」の返事待ちの合計。
// Fail は返事待ちを変えない。End は先に −1（aborted でも）。問い 4。
func TestRunWatch_InFlight_IsSumOfAllRows(t *testing.T) {
	t.Run("測る：End の失敗", func(t *testing.T) {
		f := rwNew(t)
		f.measure(rwStartMs, rwWarmMs)
		f.begin("A", rwMeasMs)
		f.begin("A", rwMeasMs+1)
		f.begin("B", rwMeasMs+2)
		f.end("A", rwMeasMs, rwMeasMs+10, 500, nil, abortNone)
		// 3 本待ち → この End で 1 本減って 2 本。
		if p := f.w.First(); p == nil || p.InFlight != 2 {
			t.Errorf("First = %+v（InFlight は 2 のはず）", p)
		}
	})
	t.Run("測る：Fail は待ちを変えない・aborted は −1", func(t *testing.T) {
		f := rwNew(t)
		f.measure(rwStartMs, rwWarmMs)
		f.begin("A", rwMeasMs)
		f.begin("B", rwMeasMs+1)
		f.begin("B", rwMeasMs+2)
		f.end("B", rwMeasMs+1, rwMeasMs+5, 0, context.Canceled, abortStopped) // aborted で −1 → 2 本
		f.fail("A", "線が崩れた", rwMeasMs+6)                                      // Fail は変えない → InFlight 2
		if p := f.w.First(); p == nil || p.InFlight != 2 {
			t.Errorf("First = %+v（InFlight は 2 のはず）", p)
		}
	})
	t.Run("準備：PrepFail", func(t *testing.T) {
		f := rwNew(t)
		f.begin("A", rwPrepMs)
		f.begin("B", rwPrepMs+1)
		f.end("A", rwPrepMs, rwPrepMs+10, 500, nil, abortNone)
		f.measure(rwStartMs, rwWarmMs)
		if p := f.w.PrepFail(); p == nil || p.InFlight != 1 {
			t.Errorf("PrepFail = %+v（InFlight は 1 のはず）", p)
		}
	})
}

// ---- Measure・Stop・Begin ----

// Measure は 2 回目からは何もしない（start・warmup は最初の値のまま）。
func TestRunWatch_Measure_SecondCallDoesNothing(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.measure(0, 0) // 2 回目：効かない。効くと 102 秒が「測る」になる
	f.fail("行", "x", rwWarmAtMs)
	if f.w.First() != nil || f.w.Collapsed() {
		t.Errorf("2 回目の Measure で段が変わった: First=%+v", f.w.First())
	}
	_, _, failed := rwSum(f.w.Timeline())
	if failed != 1 {
		t.Errorf("温まりの失敗が 1 秒ごとの様子に出ない: 失敗 %d", failed)
	}
	// 秒は最初の start（100 秒）からの経過：102 秒 → 秒 2。
	if _, ok := rwFind(f.w.Timeline(), 2, "行"); !ok {
		t.Errorf("秒 2 の行がない（2 回目の Measure で start が変わった？）: %+v", f.w.Timeline())
	}
}

// Stop は 2 回目からは何もしない（片づけに入った時刻は最初のまま）。
func TestRunWatch_Stop_SecondCallDoesNothing(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.set(rwStopMs + 60_000)
	f.stop(rwStopMs + 60_000)
	// 片づけに入ったまま。測るに戻らない。
	f.fail("行", "x", rwStopMs+10)
	f.end("行", rwStopMs, rwStopMs+10, 500, nil, abortNone)
	if f.w.First() != nil || f.w.Collapsed() {
		t.Errorf("Stop のあとの失敗を数えた: First=%+v", f.w.First())
	}
	if len(f.w.Timeline()) != 0 {
		t.Errorf("Stop のあとの失敗が 1 秒ごとの様子に入った: %+v", f.w.Timeline())
	}
}

// 片づけの前に起きた失敗は残る（Stop は前の記録を消さない）。
func TestRunWatch_Stop_KeepsEarlierRecords(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("行", "x", rwMeasMs)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	if f.w.First() == nil || !f.w.Collapsed() || len(f.w.Timeline()) != 1 {
		t.Errorf("Stop で前の記録が消えた: First=%+v・Timeline=%+v", f.w.First(), f.w.Timeline())
	}
}

// Begin は今の時刻を返す。時計が nil なら time.Now。
func TestRunWatch_Begin_ReturnsNow(t *testing.T) {
	f := rwNew(t)
	f.set(123_456)
	if got := f.w.Begin("行"); !got.Equal(rwAt(123_456)) {
		t.Errorf("Begin = %v（時計の今のはず）", got)
	}
	w := newRunWatch(nil)
	before := time.Now()
	got := w.Begin("行")
	after := time.Now()
	if got.Before(before) || got.After(after) {
		t.Errorf("now が nil のとき time.Now のはずが、%v（%v〜%v の外）", got, before, after)
	}
}

// ---- Timeline ----

// 並び（秒の小さい順・同じ秒は行の名前の順）と、打った数（began の秒）・成功と失敗（end の秒）。
func TestRunWatch_Timeline_OrderAndSeconds(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	// 行 "b"：秒 3 に成功。
	f.begin("b", rwStartMs+3_400)
	f.end("b", rwStartMs+3_400, rwStartMs+3_500, 200, nil, abortNone)
	// 行 "a"：秒 3 に成功。
	f.begin("a", rwStartMs+3_000)
	f.end("a", rwStartMs+3_000, rwStartMs+3_900, 200, nil, abortNone)
	// 行 "a"：秒 1 に失敗。
	f.begin("a", rwStartMs+1_000)
	f.end("a", rwStartMs+1_000, rwStartMs+1_200, 500, nil, abortNone)
	// 行 "c"：秒 2 に打って、秒 3 に成功（打った数は began の秒、成功は end の秒）。
	f.begin("c", rwStartMs+2_950)
	f.end("c", rwStartMs+2_950, rwStartMs+3_050, 200, nil, abortNone)

	tl := f.w.Timeline()
	var order []string
	for _, s := range tl {
		order = append(order, fmt.Sprintf("%d:%s", s.Sec, s.Row))
	}
	want := []string{"1:a", "2:c", "3:a", "3:b", "3:c"}
	if fmt.Sprint(order) != fmt.Sprint(want) {
		t.Fatalf("並び %v、ほしいのは %v", order, want)
	}
	if s, _ := rwFind(tl, 1, "a"); s.Started != 1 || s.Failed != 1 || s.OK != 0 {
		t.Errorf("秒 1 a: %+v（打った 1・失敗 1）", s)
	}
	if s, _ := rwFind(tl, 2, "c"); s.Started != 1 || s.OK != 0 {
		t.Errorf("秒 2 c: %+v（打った 1 だけ。成功は end の秒＝秒 3）", s)
	}
	if s, _ := rwFind(tl, 3, "c"); s.OK != 1 || s.Started != 0 {
		t.Errorf("秒 3 c: %+v（成功 1 だけ）", s)
	}
	if s, _ := rwFind(tl, 3, "a"); s.Started != 1 || s.OK != 1 {
		t.Errorf("秒 3 a: %+v（打った 1・成功 1）", s)
	}
}

// 秒は start からの経過を切り捨てる（温まりの終わりからではない）。1.999 秒 → 秒 1、2.0 秒 → 秒 2。
func TestRunWatch_Timeline_SecondIsTruncatedFromStart(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwStartMs+1_900)
	f.end("行", rwStartMs+1_900, rwStartMs+1_999, 200, nil, abortNone)
	f.begin("行", rwStartMs+2_000)
	f.end("行", rwStartMs+2_000, rwStartMs+2_000, 200, nil, abortNone)
	tl := f.w.Timeline()
	if s, ok := rwFind(tl, 1, "行"); !ok || s.OK != 1 {
		t.Errorf("1.999 秒は秒 1 のはず: %+v", tl)
	}
	if s, ok := rwFind(tl, 2, "行"); !ok || s.OK != 1 {
		t.Errorf("2.000 秒は秒 2 のはず: %+v", tl)
	}
}

// 打った・成功・失敗のどれも 0 の秒は出さない（返事待ちだけある秒も出さない）。
func TestRunWatch_Timeline_ZeroSecondsAreNotListed(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	if len(f.w.Timeline()) != 0 {
		t.Fatalf("何もないのに Timeline がある: %+v", f.w.Timeline())
	}
	// 打ち始めただけ（End なし）：V3（Q-574）で、打った数は Begin の秒に足す（返事がなくても出る）。成功・失敗は 0。
	f.begin("行", rwStartMs+4_000)
	if tl := f.w.Timeline(); len(tl) != 1 || tl[0].Sec != 4 || tl[0].Started != 1 || tl[0].OK != 0 || tl[0].Failed != 0 {
		t.Errorf("Begin だけの秒：打った 1・成功 0・失敗 0 の 1 件のはずが %+v（V3：返事がなくても出る）", tl)
	}
	// 飛んだ秒（秒 1〜3 に何もない）も出さない。返事待ちだけある秒（秒 4 の読みが秒 5・6 の間も戻らない）も出さない。
	f.begin("行", rwStartMs+5_000)
	f.begin("行", rwStartMs+7_000)
	f.end("行", rwStartMs+5_000, rwStartMs+5_010, 200, nil, abortNone)
	for _, s := range f.w.Timeline() {
		if s.Started == 0 && s.OK == 0 && s.Failed == 0 {
			t.Errorf("0 の秒を出した: %+v", s)
		}
	}
}

// 温まりの段のものも、1 秒ごとの様子に出る（温まり・測るのとき）。準備・片づけは出ない。
func TestRunWatch_Timeline_OnlyWarmAndMeasure(t *testing.T) {
	f := rwNew(t)
	f.begin("行", rwPrepMs)
	f.end("行", rwPrepMs, rwPrepMs+10, 200, nil, abortNone) // 準備
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwWarmAtMs)
	f.end("行", rwWarmAtMs, rwWarmAtMs+10, 200, nil, abortNone) // 温まり
	f.begin("行", rwMeasMs)
	f.end("行", rwMeasMs, rwMeasMs+10, 200, nil, abortNone) // 測る
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.begin("行", rwCleanMs)
	f.end("行", rwCleanMs, rwCleanMs+10, 200, nil, abortNone) // 片づけ
	_, ok, _ := rwSum(f.w.Timeline())
	if ok != 2 {
		t.Errorf("成功の合計 %d（温まりと測るの 2 だけのはず）: %+v", ok, f.w.Timeline())
	}
}

// MaxInFlight：その秒に Begin・End したときの、その行の返事待ちの最大。行ごとに数える。
func TestRunWatch_Timeline_MaxInFlight(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	// 行 m：秒 7 に 3 本待ち（1・2・3）。
	t1 := f.begin("m", rwStartMs+7_000)
	t2 := f.begin("m", rwStartMs+7_050)
	t3 := f.begin("m", rwStartMs+7_100)
	// 行 n：秒 7 に 1 本だけ（行ごと：m の 3 本は混ざらない）。
	tn := f.begin("n", rwStartMs+7_120)
	f.end("m", rwStartMs+7_000, rwStartMs+7_200, 200, nil, abortNone)
	f.begin("m", rwStartMs+7_250) // 2→3 に戻る
	f.end("m", rwStartMs+7_050, rwStartMs+7_300, 200, nil, abortNone)
	f.end("m", rwStartMs+7_100, rwStartMs+7_400, 200, nil, abortNone)
	f.end("n", rwStartMs+7_120, rwStartMs+7_500, 200, nil, abortNone)
	// 7_250 に打った m も秒 7 のうちに返す（返さないと秒 8 に返事待ちが 1 本残り、秒 8 の最大が 2 になる）。
	f.end("m", rwStartMs+7_250, rwStartMs+7_600, 200, nil, abortNone)
	_, _, _ = t1, t2, t3
	_ = tn
	tl := f.w.Timeline()
	if s, ok := rwFind(tl, 7, "m"); !ok || s.MaxInFlight != 3 {
		t.Errorf("秒 7 の m: %+v（MaxInFlight 3 のはず）", s)
	}
	if s, ok := rwFind(tl, 7, "n"); !ok || s.MaxInFlight != 1 {
		t.Errorf("秒 7 の n: %+v（MaxInFlight 1 のはず。行ごと）", s)
	}
	// 秒 8：Begin→End が 1 本だけ → 1。
	f.begin("m", rwStartMs+8_000)
	f.end("m", rwStartMs+8_000, rwStartMs+8_050, 200, nil, abortNone)
	if s, ok := rwFind(f.w.Timeline(), 8, "m"); !ok || s.MaxInFlight != 1 {
		t.Errorf("秒 8 の m: %+v（MaxInFlight 1 のはず）", s)
	}
}

// P95：その秒・その行の成功の速さ（end − began）の 95%（近いほうの順位）。20 件 1〜20ms → 19ms。
// 失敗・aborted は速さに入れない。
func TestRunWatch_Timeline_P95(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	base := int64(rwStartMs + 4_000)
	for i := int64(1); i <= 20; i++ {
		f.begin("行", base)
		f.end("行", base, base+i, 200, nil, abortNone)
	}
	// 速さに入らないもの：失敗（とても遅い）・aborted（とても遅い）。
	f.begin("行", base)
	f.end("行", base, base+900, 500, nil, abortNone)
	f.begin("行", base)
	f.end("行", base, base+900, 0, context.Canceled, abortStopped)
	s, ok := rwFind(f.w.Timeline(), 4, "行")
	if !ok {
		t.Fatalf("秒 4 がない: %+v", f.w.Timeline())
	}
	if s.OK != 20 || s.Failed != 1 {
		t.Errorf("秒 4: 成功 %d・失敗 %d（20・1 のはず）", s.OK, s.Failed)
	}
	if s.P95 != l70Ms(19) {
		t.Errorf("P95 = %v（19ms のはず。失敗・aborted を混ぜていないか）", s.P95)
	}
}

// ---- ScreenRetries（⑤ 目安） ----

// 測るの段の失敗（End・Fail の両方）ごとに、画面の聞き直しの最初の待ち（行「線」は 500ms、ほかは 2 秒）を
// 足した時刻が end 以前なら、その行に 1。境目：ちょうど end で数え、1ns 過ぎで数えない。
func TestRunWatch_ScreenRetries_Boundary(t *testing.T) {
	const fail = rwMeasMs * rwMs // 失敗の時刻（ns）
	cases := []struct {
		name   string
		row    string
		viaEnd bool
		delay  int64 // ns
	}{
		{"線（Fail）は 500ms", "線", false, 500 * rwMs},
		{"線（End）は 500ms", "線", true, 500 * rwMs},
		{"会話の列（Fail）は 2 秒", "会話の列", false, 2_000 * rwMs},
		{"会話の列（End）は 2 秒", "会話の列", true, 2_000 * rwMs},
		{"未読（End）は 2 秒", "未読（知らせ起点）", true, 2_000 * rwMs},
	}
	for _, c := range cases {
		for _, d := range []struct {
			name  string
			endNs int64
			want  int
		}{
			{"ちょうど end で数える", fail + c.delay, 1},
			{"end の 1ns 手前なら数えない", fail + c.delay - 1, 0},
			{"end が 1ns 過ぎでも数える", fail + c.delay + 1, 1},
		} {
			t.Run(c.name+"/"+d.name, func(t *testing.T) {
				f := rwNew(t)
				f.measure(rwStartMs, rwWarmMs)
				if c.viaEnd {
					f.setNs(fail)
					f.w.End(c.row, at(fail-1), at(fail), 500, nil, abortNone)
				} else {
					f.setNs(fail)
					f.w.Fail(c.row, "x", at(fail))
				}
				got := f.w.ScreenRetries(at(d.endNs))
				if rwGet(got, c.row) != d.want {
					t.Errorf("ScreenRetries[%q] = %d（%d のはず）: %v", c.row, rwGet(got, c.row), d.want, got)
				}
			})
		}
	}
}

// 「線」だけが 500ms。ほかの行は 500ms 後では数えない（2 秒まで待つ）。
func TestRunWatch_ScreenRetries_OnlyLineRowIsShort(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("線", "x", rwMeasMs)
	f.fail("名簿", "x", rwMeasMs)
	got := f.w.ScreenRetries(rwAt(rwMeasMs + 500))
	if rwGet(got, "線") != 1 || rwGet(got, "名簿") != 0 {
		t.Errorf("500ms 後：線 %d（1）・名簿 %d（0）", rwGet(got, "線"), rwGet(got, "名簿"))
	}
	got = f.w.ScreenRetries(rwAt(rwMeasMs + 2_000))
	if rwGet(got, "線") != 1 || rwGet(got, "名簿") != 1 {
		t.Errorf("2 秒後：線 %d（1）・名簿 %d（1）", rwGet(got, "線"), rwGet(got, "名簿"))
	}
}

// 失敗ごとに 1：同じ行の失敗 2 つで 2。測るの段の失敗だけ（温まり・準備・片づけ・成功・aborted は数えない）。
func TestRunWatch_ScreenRetries_CountsOnlyMeasuringFailures(t *testing.T) {
	f := rwNew(t)
	f.fail("準備の行", "x", rwPrepMs)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("温まりの行", "x", rwWarmAtMs)
	f.begin("測る", rwMeasMs)
	f.end("測る", rwMeasMs, rwMeasMs+10, 500, nil, abortNone)
	f.fail("測る", "x", rwMeasMs+20)
	f.begin("成功", rwMeasMs)
	f.end("成功", rwMeasMs, rwMeasMs+10, 200, nil, abortNone)
	f.begin("中止", rwMeasMs)
	f.end("中止", rwMeasMs, rwMeasMs+10, 0, context.Canceled, abortStopped)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.fail("片づけの行", "x", rwCleanMs)
	got := f.w.ScreenRetries(rwAt(rwCleanMs + 60_000))
	want := map[string]int{"測る": 2}
	if len(got) != 1 || rwGet(got, "測る") != want["測る"] {
		for _, k := range []string{"準備の行", "温まりの行", "成功", "中止", "片づけの行"} {
			if rwGet(got, k) != 0 {
				t.Errorf("数えてはいけない行 %q を数えた", k)
			}
		}
		t.Errorf("ScreenRetries = %v（測る 2 だけのはず）", got)
	}
}

// ---- 同時に呼ぶ ----

// どれも同時に呼んでよい（鍵 1 つ）。-race で見る。合計が合うこと。
func TestRunWatch_Concurrent(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.set(rwMeasMs)
	const g, n = 16, 50
	var wg sync.WaitGroup
	for i := 0; i < g; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < n; j++ {
				began := f.w.Begin("行")
				f.w.End("行", began, rwAt(rwMeasMs), 200, nil, abortNone)
				f.w.Fail("別", "x", rwAt(rwMeasMs))
				_ = f.w.First()
				_ = f.w.Timeline()
				_ = f.w.ScreenRetries(rwAt(rwMeasMs))
			}
		}()
	}
	l70Within(t, "runWatch の同時呼び出し", wg.Wait)
	_, ok, failed := rwSum(f.w.Timeline())
	if ok != g*n || failed != g*n {
		t.Errorf("合計 成功 %d・失敗 %d（%d・%d のはず）", ok, failed, g*n, g*n)
	}
}

// =====================================================================
// Q-574・Q-575（V3・V4・V5・V9・Z3）：End の新しい形（abort abortKind）と、段を「打ち始め（began）」で決める形
// =====================================================================
//
// 【読みとった前提と、決まっていない所（報告の「決まっていない所」）】
//   - 仮：Timeline に、片づけの段に打ち始めた読み（began ≧ Stop の at）を入れるか。V3 の文は「began が start 以上なら、end が片づけの間でも足す」
//     と「それ以後＝数えない」が食いちがう。ここでは「入れない」（既存の 片づけ のテストを残す）と仮に置いた。
//   - 仮：Errors() の鍵の形は書かれていない。「行」「種類」「エラーの文（数字は #）」が全部 1 つの鍵に入ると読み、strings.Contains で見る。
//   - 仮：CutInMeasure・MeasuredStarts は、鍵が行の名前。0 の行は map に出なくてよい（rwGet で見る）。

func rwNs(msec int64) int64 { return msec * rwMs }

// beginNs は、時計を ns に合わせて Begin する。
func (f *rwFx) beginNs(row string, ns int64) time.Time {
	f.setNs(ns)
	return f.w.Begin(row)
}

// endNs は、began・end（どちらも ns）で End を呼ぶ。
func (f *rwFx) endNs(row string, beganNs, endNs int64, status int, err error, abort abortKind) {
	f.setNs(endNs)
	f.w.End(row, at(beganNs), at(endNs), status, err, abort)
}

// V3：返事の段は、打ち始め（began）で決める。境目ちょうどと 1ns 前後。返事は片づけの間に返る（end は片づけの中）。
//
//	準備（began < start）→ PrepFail に最初の 1 つ（崩れたにしない）
//	温まり（start ≦ began < from）→ 1 秒ごとの様子にだけ
//	測る（from ≦ began < Stop の at）→ 崩れた・First
//	片づけ（at ≦ began）→ 何もしない
func TestRunWatch_V3_PhaseIsDecidedByBegan_Boundaries(t *testing.T) {
	start, from, stop := rwNs(rwStartMs), rwNs(rwStartMs+rwWarmMs), rwNs(rwStopMs)
	cases := []struct {
		name      string
		began     int64
		wantPrep  bool
		wantFirst bool
	}{
		{"start の 1ns 前（準備）", start - 1, true, false},
		{"start ちょうど（温まり）", start, false, false},
		{"from の 1ns 前（温まり）", from - 1, false, false},
		{"from ちょうど（測る）", from, false, true},
		{"Stop の at の 1ns 前（測る）", stop - 1, false, true},
		{"Stop の at ちょうど（片づけ）", stop, false, false},
		{"Stop の at の 1ns 後（片づけ）", stop + 1, false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := rwNew(t)
			f.measure(rwStartMs, rwWarmMs)
			// 片づけの始まり以後に打ち始める読みは、Stop のあとに Begin する（本物の時間の順。Stop より先に Begin した読みは、
			// 区切りを後ろへずらして測るに数える＝差分の再レビューの指摘 3。それは l70_review2_test.go で確かめる）。
			if c.began >= stop {
				f.stopNs(stop)
				f.beginNs("行", c.began)
			} else {
				f.beginNs("行", c.began)
				// 準備の began は、Measure の前に打った読みのこと：Begin は Measure のあとでも began を引数で渡せる。
				f.stopNs(stop) // 返事は片づけの間に返る
			}
			f.endNs("行", c.began, stop+rwNs(5_000), 500, nil, abortNone)
			first, prep := f.w.First(), f.w.PrepFail()
			if (first != nil) != c.wantFirst || f.w.Collapsed() != c.wantFirst {
				t.Errorf("First=%+v・Collapsed=%v（%v のはず）", first, f.w.Collapsed(), c.wantFirst)
			}
			if (prep != nil) != c.wantPrep {
				t.Errorf("PrepFail=%+v（あるか %v のはず）", prep, c.wantPrep)
			}
		})
	}
}

// V3・Q-575：片づけの間に返った、測るの段に打った読みの失敗は、崩れた・First・Errors に入る。1 秒ごとの様子は end の秒（Z3：
// Stop より後の秒）に出る。
func TestRunWatch_V3_FailureReturnedDuringCleanupCountsAsMeasured(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwMeasMs)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.end("行", rwMeasMs, rwStopMs+3_500, 500, nil, abortNone) // 片づけの 3.5 秒に返事（500）
	if p := f.w.First(); p == nil || p.Row != "行" || p.Kind != "status 500" || !f.w.Collapsed() {
		t.Fatalf("片づけの間に返った失敗が崩れたに入らない（Q-575）: First=%+v Collapsed=%v", p, f.w.Collapsed())
	}
	total := 0
	for _, n := range f.w.Errors() {
		total += n
	}
	if total != 1 {
		t.Errorf("Errors の合計 %d（1 のはず）: %v", total, f.w.Errors())
	}
	// Z3：end の秒（start から 23 秒＝120000+3500−100000 の切り捨て）に失敗 1。
	if s, ok := rwFind(f.w.Timeline(), 23, "行"); !ok || s.Failed != 1 {
		t.Errorf("Stop より後の秒 23 に失敗 1 が出ない: %+v", f.w.Timeline())
	}
	// 打った数は Begin の秒（秒 10）。
	if s, ok := rwFind(f.w.Timeline(), 10, "行"); !ok || s.Started != 1 {
		t.Errorf("打った数が Begin の秒 10 に出ない: %+v", f.w.Timeline())
	}
}

// V3・Z3：片づけの間に返った成功も、速さ・成功は end の秒に出る（began が温まり・測るのとき）。準備に打った読みは足さない。
func TestRunWatch_V3_ReplyAfterStopIsPlacedAtEndSecond(t *testing.T) {
	f := rwNew(t)
	f.begin("準備", rwPrepMs) // 準備に打った読み
	f.measure(rwStartMs, rwWarmMs)
	f.begin("温まり", rwWarmAtMs)
	f.begin("測る", rwMeasMs)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.end("準備", rwPrepMs, rwStopMs+1_000, 200, nil, abortNone)
	f.end("温まり", rwWarmAtMs, rwStopMs+2_000, 200, nil, abortNone)
	f.end("測る", rwMeasMs, rwStopMs+2_500, 200, nil, abortNone)
	tl := f.w.Timeline()
	if _, ok := rwFind(tl, 21, "準備"); ok {
		t.Errorf("準備に打った読みの返事を足した: %+v", tl)
	}
	if s, ok := rwFind(tl, 22, "温まり"); !ok || s.OK != 1 {
		t.Errorf("温まりに打った読みの成功が end の秒 22 に出ない: %+v", tl)
	}
	if s, ok := rwFind(tl, 22, "測る"); !ok || s.OK != 1 {
		t.Errorf("測るに打った読みの成功が end の秒 22 に出ない: %+v", tl)
	}
}

// V3：打った数は Begin の秒に足す（返事がなくても・End が別の秒でも）。段は Begin の時刻で決まり、準備・片づけの Begin は出ない。
func TestRunWatch_V3_StartedCountedAtBeginSecond(t *testing.T) {
	f := rwNew(t)
	f.begin("準備", rwPrepMs)
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwStartMs+2_950) // 秒 2
	f.begin("行", rwStartMs+2_990) // 秒 2・返事なし
	f.end("行", rwStartMs+2_950, rwStartMs+4_100, 200, nil, abortNone)
	f.set(rwStopMs)
	f.stop(rwStopMs)
	f.begin("片づけ", rwCleanMs)
	tl := f.w.Timeline()
	if s, ok := rwFind(tl, 2, "行"); !ok || s.Started != 2 {
		t.Errorf("秒 2 の打った数が 2 でない: %+v", tl)
	}
	if s, ok := rwFind(tl, 4, "行"); !ok || s.OK != 1 || s.Started != 0 {
		t.Errorf("秒 4：成功 1 だけ（打った数は Begin の秒）のはずが %+v", tl)
	}
	for _, row := range []string{"準備", "片づけ"} {
		for _, s := range tl {
			if s.Row == row {
				t.Errorf("%s の Begin が 1 秒ごとの様子に出た: %+v", row, s)
			}
		}
	}
}

// V3・V9：MeasuredStarts は、測るの段に打ち始めた数（行ごと）。境目ちょうどと 1ns 前後。
func TestRunWatch_V3_MeasuredStarts_Boundaries(t *testing.T) {
	start, from, stop := rwNs(rwStartMs), rwNs(rwStartMs+rwWarmMs), rwNs(rwStopMs)
	f := rwNew(t)
	f.beginNs("準備", start-5) // Measure の前
	f.measure(rwStartMs, rwWarmMs)
	f.beginNs("温まり", from-1)
	f.beginNs("測る前", from-2)
	f.beginNs("測る", from)
	f.beginNs("測る", stop-1)
	f.stopNs(stop)
	f.beginNs("片づけ", stop)
	f.beginNs("片づけ", stop+1)
	got := f.w.MeasuredStarts()
	if rwGet(got, "測る") != 2 || rwGet(got, "温まり") != 0 || rwGet(got, "測る前") != 0 || rwGet(got, "準備") != 0 || rwGet(got, "片づけ") != 0 {
		t.Errorf("MeasuredStarts = %v（測る 2 だけのはず）", got)
	}
}

// V3：止める合図で切れた読み（abortStopped）のうち、測るの段に打った分だけ CutInMeasure に 1。打ち直しでやめた（abortRestarted）は入れない。
// abort のある返事は失敗に数えない・崩れたにしない。
func TestRunWatch_V3_CutInMeasure_OnlyStoppedAndOnlyMeasuredBegan(t *testing.T) {
	start, from, stop := rwNs(rwStartMs), rwNs(rwStartMs+rwWarmMs), rwNs(rwStopMs)
	_ = start
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.beginNs("温まり", from-1)
	f.beginNs("測る", from)
	f.beginNs("測る", stop-1)
	f.beginNs("やめた", from+5)
	f.stopNs(stop)
	f.beginNs("片づけ", stop)
	end := stop + rwNs(5_000)
	f.endNs("温まり", from-1, end, 0, context.Canceled, abortStopped)
	f.endNs("測る", from, end, 0, context.Canceled, abortStopped)
	f.endNs("測る", stop-1, end, 0, context.Canceled, abortStopped)
	f.endNs("やめた", from+5, end, 0, context.Canceled, abortRestarted)
	f.endNs("片づけ", stop, end, 0, context.Canceled, abortStopped)
	got := f.w.CutInMeasure()
	if rwGet(got, "測る") != 2 || rwGet(got, "温まり") != 0 || rwGet(got, "やめた") != 0 || rwGet(got, "片づけ") != 0 {
		t.Errorf("CutInMeasure = %v（測る 2 だけのはず。温まり・片づけに打った分と、やめた読みは入らない）", got)
	}
	if f.w.First() != nil || f.w.Collapsed() {
		t.Errorf("abort のある返事を失敗に数えた: First=%+v", f.w.First())
	}
	if _, ok, failed := rwSum(f.w.Timeline()); ok != 0 || failed != 0 {
		t.Errorf("abort の返事が成功 %d・失敗 %d に入った", ok, failed)
	}
}

// V4：err が errBadShape の返事は、status が 200 でも失敗（種類は「形が合わない」）。成功に入れない。
func TestRunWatch_V4_BadShapeIsFailureNotSuccess(t *testing.T) {
	for _, status := range []int{200, 0, 500} {
		t.Run(fmt.Sprintf("status %d", status), func(t *testing.T) {
			f := rwNew(t)
			f.measure(rwStartMs, rwWarmMs)
			f.begin("行", rwMeasMs)
			f.end("行", rwMeasMs, rwMeasMs+20, status, errBadShape, abortNone)
			p := f.w.First()
			if p == nil || p.Kind != "形が合わない" || !f.w.Collapsed() {
				t.Fatalf("形が合わない返事が失敗にならない: First=%+v Collapsed=%v", p, f.w.Collapsed())
			}
			if _, ok, failed := rwSum(f.w.Timeline()); ok != 0 || failed != 1 {
				t.Errorf("1 秒ごとの様子：成功 %d・失敗 %d（0・1 のはず。両方に入れない）", ok, failed)
			}
			if rwGet(f.w.CutInMeasure(), "行") != 0 {
				t.Errorf("CutInMeasure に入った")
			}
		})
	}
}

// V4：err があれば（status が 200 でも）失敗。そのほかの err は status で種類を決める。
func TestRunWatch_V4_ErrWith200IsFailure(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行", rwMeasMs)
	f.end("行", rwMeasMs, rwMeasMs+20, 200, errors.New("本文が読めない"), abortNone)
	if f.w.First() == nil || !f.w.Collapsed() {
		t.Errorf("err つきの 200 を失敗にしない: First=%+v", f.w.First())
	}
}

// Errors：測るの段の失敗を「行・種類・エラーの文」ごとに数える。文の数字は # にして、長い文は 160 文字で切る。
func TestRunWatch_Errors_DigitsBecomeHashAndLongTextIsCut(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	for i, msg := range []string{"request 123 failed after 4567 ms", "request 456 failed after 8901 ms"} {
		f.begin("行", rwMeasMs+int64(i))
		f.end("行", rwMeasMs+int64(i), rwMeasMs+50, 0, errors.New(msg), abortNone)
	}
	long := strings.Repeat("x", 300)
	f.begin("長い", rwMeasMs)
	f.end("長い", rwMeasMs, rwMeasMs+50, 0, errors.New(long), abortNone)
	// 準備・温まりの失敗は入れない。
	f.begin("温まり", rwWarmAtMs)
	f.end("温まり", rwWarmAtMs, rwWarmAtMs+5, 500, nil, abortNone)

	errs := f.w.Errors()
	var same string
	for k, n := range errs {
		if strings.ContainsAny(k, "0123456789") {
			t.Errorf("鍵に数字が残った: %q", k)
		}
		// 仮：数字 1 つずつを # にするか、数字の並びを # 1 つにするかは書かれていない。桁数が同じ 2 つの文なので、どちらでも同じ鍵になる。
		if strings.Contains(k, "request #") && strings.Contains(k, "failed after #") && strings.Contains(k, " ms") {
			same = k
			if n != 2 {
				t.Errorf("数字だけちがう 2 つが別になった: %q → %d（2 のはず）", k, n)
			}
		}
		if strings.Contains(k, "温まり") {
			t.Errorf("温まりの失敗が Errors に入った: %q", k)
		}
		if strings.Contains(k, strings.Repeat("x", 161)) {
			t.Errorf("長い文が 160 文字で切られていない（%d バイトの鍵）", len(k))
		}
	}
	if same == "" {
		t.Errorf("数字を # にした「request # failed after # ms」の形の鍵がない: %v", errs)
	}
	found := false
	for k := range errs {
		if strings.Contains(k, strings.Repeat("x", 160)) {
			found = true
		}
	}
	if !found {
		t.Errorf("長い文の最初の 160 文字が残っていない: %v", errs)
	}
}

// Errors は、返事でない失敗（Fail）をどう扱うかが書かれていない（Fail は「エラーの文」が空）。ここでは確かめない。
// 仮：Fail の失敗も、行・種類で数えられる（エラーの文は空）。

// V3：Fail は at で段を決める（返事ではないので began がない）。Stop の at の境目ちょうどと 1ns 前後。
func TestRunWatch_V3_FailPhaseIsDecidedByAt_StopBoundary(t *testing.T) {
	_, from, stop := rwNs(rwStartMs), rwNs(rwStartMs+rwWarmMs), rwNs(rwStopMs)
	for _, c := range []struct {
		name string
		at   int64
		want bool
	}{
		{"from の 1ns 前（温まり）", from - 1, false},
		{"from ちょうど（測る）", from, true},
		{"Stop の at の 1ns 前（測る）", stop - 1, true},
		{"Stop の at ちょうど（片づけ）", stop, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := rwNew(t)
			f.measure(rwStartMs, rwWarmMs)
			f.stopNs(stop)
			f.w.Fail("線", "閉じられた", at(c.at))
			if (f.w.First() != nil) != c.want || f.w.Collapsed() != c.want {
				t.Errorf("First=%+v・Collapsed=%v（%v のはず）", f.w.First(), f.w.Collapsed(), c.want)
			}
		})
	}
}
