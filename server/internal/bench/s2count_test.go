package bench

// 確かめる決まり：DB 設計書 7.7「S2 の数え方・片づけ・旗・入口の表」の表 1（S2 の読みの返事の数え方・32 マス）と、
// 7.7 の「NewTally」「Tally.Summary」の行の `AddUntimed`・`Untimed`（Q-491）。
//   - 表 1 は `countS2Read(unread, aborted, stopped, since, began, end, status, err)` を、32 マス 1 つずつ（名前は K-返事-warmup-止める合図-pending。
//     返事は ok・other・fail・cancel の 4 種類。stopped は「止める合図が出ていて、失敗の原因がその合図（Canceled）」）
//   - AddUntimed：started が start+warmup より前なら数えない。status 0 は Failed・期待しない status は Others・期待した返事は Untimed（速さに入れない）
//   - Untimed は、0 のときも JSON に出る
//
// 時間では待たない。時刻は「ゼロ時点からの ns」を引数で渡して作る。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	k2Start  int64 = 1_000_000_000
	k2Warmup       = 5 * sec
)

// k2At は、温まりの前（before）か、あと（after）の時刻。温まりの終わりは k2Start + k2Warmup。
func k2At(after bool, extraNs int64) time.Time {
	if after {
		return at(k2Start + int64(k2Warmup) + int64(sec) + extraNs)
	}
	return at(k2Start + int64(sec) + extraNs)
}

type k2Row struct {
	name                       string
	resp                       string // ok・other・fail・cancel
	status                     int
	err                        error
	after, ctxDone, hasPending bool
	// 期待する数え方
	wantAborted, wantOK, wantUntimed, wantOthers, wantFailed int
	// 表 1 が「起きない」とする行（cancel で、止める合図がまだ出ていない）。来たら打ち切りには入れず、本当の失敗と同じに数える。
	impossible bool
}

// k2Rows は、表 1 の 32 マス（返事 4 種類 × warmup 2 × 止める合図 2 × pending 2）。「数え方」の列を 1 マスずつ写した。
func k2Rows() []k2Row {
	var rows []k2Row
	resps := []struct {
		name   string
		status int
		err    error
	}{
		{"ok", okStatus, nil},
		{"other", 429, nil},
		{"fail", 0, errors.New("読めない")}, // Canceled ではない本当の失敗
		{"cancel", 0, fmt.Errorf("読み: %w", context.Canceled)},
	}
	for _, r := range resps {
		for _, after := range []bool{false, true} {
			for _, done := range []bool{false, true} {
				for _, pending := range []bool{true, false} {
					row := k2Row{resp: r.name, status: r.status, err: r.err, after: after, ctxDone: done, hasPending: pending}
					w, d, p := "before", "live", "p"
					if after {
						w = "after"
					}
					if done {
						d = "done"
					}
					if !pending {
						p = "n"
					}
					row.name = "K-" + r.name + "-" + w + "-" + d + "-" + p
					switch {
					case r.name == "cancel" && done:
						row.wantAborted = 1 // 読み中に切られた読み。Tally には入れない（warmup の前でも）
					case !after:
						// 温まりの間：数えない
					case r.name == "ok" && pending:
						row.wantOK = 1
					case r.name == "ok":
						row.wantUntimed = 1
					case r.name == "other":
						row.wantOthers = 1
					case r.name == "fail", r.name == "cancel":
						// fail は止める合図が出ていても Failed。cancel で合図がまだ（起きない行）も、打ち切りには入れず Failed。
						row.wantFailed = 1
					}
					row.impossible = r.name == "cancel" && !done
					rows = append(rows, row)
				}
			}
		}
	}
	return rows
}

// k2Stopped は、waveTabs の部品の読み（L-70 より前は openS2Tabs の fetch）が countS2Read に渡す stopped と同じ決まり（設計書の表 1 の前提）：
// 止める合図が出ていて、失敗の原因がその合図（errors.Is(err, context.Canceled)）。
// 写しがずれないように、本体の s2Stopped を、止める合図の出た ctx・出ていない ctx で呼ぶ。
func k2Stopped(row k2Row) bool {
	c, cancel := context.WithCancel(context.Background())
	defer cancel()
	if row.ctxDone {
		cancel()
	}
	return s2Stopped(c, row.err)
}

// k2Speed は、pending ありの行で、返事の時刻を since から何 ms 後にするか（began より後ろ。速さの測り始めの見分けに使う）。
const k2Speed = 7 * ms

// callK2 は、1 マス分の返事を countS2Read に渡す（時刻の渡し方は、pending あり＝since に時刻・なし＝時刻の 0）。
func callK2(unread *Tally, aborted *atomic.Int64, row k2Row) {
	var since time.Time
	if row.hasPending {
		since = k2At(row.after, 0)
	}
	began := k2At(row.after, int64(ms))    // 読みを始めた時刻（since より後）
	end := k2At(row.after, int64(k2Speed)) // 返事の時刻
	countS2Read(unread, aborted, k2Stopped(row), since, began, end, row.status, row.err)
}

// 表 1：32 マスを、1 マス 1 本で（「起きない」の行も、表に書いてある数え方で 1 本ずつ）。
func TestCountS2Read_Table1(t *testing.T) {
	rows := k2Rows()
	if len(rows) != 32 {
		t.Fatalf("表 1 は 32 マスのはずが %d", len(rows))
	}
	names := map[string]bool{}
	impossible := 0
	for _, row := range rows {
		if names[row.name] {
			t.Fatalf("マスの名前が重なっている: %s", row.name)
		}
		names[row.name] = true
		if row.impossible {
			impossible++
		}
	}
	// 「起きない」は、cancel で止める合図がまだの行：warmup 2 × pending 2 ＝ 4 マス（表の番号どおり）。
	if impossible != 4 {
		t.Fatalf("「起きない」の行は 4 マスのはずが %d", impossible)
	}
	for _, row := range rows {
		t.Run(row.name, func(t *testing.T) {
			unread := NewTally(at(k2Start), k2Warmup, okStatus)
			var aborted atomic.Int64
			callK2(unread, &aborted, row)
			s := unread.Summary()
			sumOthers := 0
			for _, n := range s.Others {
				sumOthers += n
			}
			if int(aborted.Load()) != row.wantAborted {
				t.Errorf("aborted %d（%d のはず）", aborted.Load(), row.wantAborted)
			}
			if s.OK != row.wantOK || s.Untimed != row.wantUntimed || sumOthers != row.wantOthers || s.Failed != row.wantFailed {
				t.Errorf("速さ %d・Untimed %d・Others %v・Failed %d（%d・%d・%d・%d のはず）",
					s.OK, s.Untimed, s.Others, s.Failed, row.wantOK, row.wantUntimed, row.wantOthers, row.wantFailed)
			}
			if row.wantOthers == 1 && s.Others[row.status] != 1 {
				t.Errorf("Others[%d] が 1 のはずが %v", row.status, s.Others)
			}
			// 速さを測らない返事は、速さの数字を動かさない。
			if s.OK == 0 && (s.P50 != 0 || s.P95 != 0 || s.Max != 0) {
				t.Errorf("速さが 0 個なのに P50・P95・最大が 0 でない: %+v", s)
			}
			// 速さは「知らせの時刻（since）から返事の時刻（end）まで」（読み始め began からではない）。
			if row.wantOK == 1 && s.P50 != k2Speed {
				t.Errorf("速さ %v（since から end の %v のはず）", s.P50, k2Speed)
			}
		})
	}
}

// 「数が全部合う」式：返った fetch の数 ＝ aborted ＋ warmup の前で数えなかった分 ＋ 速さ ＋ Untimed ＋ Others ＋ Failed。
func TestCountS2Read_EveryReplyCountedExactlyOnce(t *testing.T) {
	unread := NewTally(at(k2Start), k2Warmup, okStatus)
	var aborted atomic.Int64
	skipped := 0 // warmup の前で、数えなかった分（aborted に入るものは除く）
	rows := k2Rows()
	for _, row := range rows {
		callK2(unread, &aborted, row)
		if !row.after && !k2Stopped(row) {
			skipped++
		}
	}
	s := unread.Summary()
	others := 0
	for _, n := range s.Others {
		others += n
	}
	got := int(aborted.Load()) + skipped + s.OK + s.Untimed + others + s.Failed
	if got != len(rows) {
		t.Fatalf("返った %d 件が、数えた合計 %d（aborted %d・温まり %d・速さ %d・Untimed %d・Others %d・Failed %d）と合わない",
			len(rows), got, aborted.Load(), skipped, s.OK, s.Untimed, others, s.Failed)
	}
}

// 続けて呼ぶ（同じ入れ物に何件も）と、1 件ずつの数え方の足し算になる。
func TestCountS2Read_SumsAcrossCalls(t *testing.T) {
	unread := NewTally(at(k2Start), k2Warmup, okStatus)
	var aborted atomic.Int64
	for i := 0; i < 5; i++ {
		callK2(unread, &aborted, k2Row{status: okStatus, after: true, hasPending: false})
		// 止める合図で切れた読み（Canceled）は打ち切り。
		callK2(unread, &aborted, k2Row{status: 0, err: fmt.Errorf("x: %w", context.Canceled), after: true, ctxDone: true})
		// 止める合図は出ていても、本当の失敗（Canceled でない）は打ち切りにしない。
		callK2(unread, &aborted, k2Row{status: 0, err: errors.New("x"), after: true, ctxDone: true, hasPending: true})
	}
	s := unread.Summary()
	if s.Untimed != 5 || aborted.Load() != 5 || s.OK != 0 || s.Failed != 5 {
		t.Fatalf("Untimed %d・aborted %d・OK %d・Failed %d（5・5・0・5 のはず）", s.Untimed, aborted.Load(), s.OK, s.Failed)
	}
}

// ---- AddUntimed・Untimed ----

func TestAddUntimed_BeforeWarmupNotCounted_AtBoundaryCounted(t *testing.T) {
	from := k2Start + int64(k2Warmup)
	tl := NewTally(at(k2Start), k2Warmup, okStatus)
	tl.AddUntimed(at(from-1), okStatus, nil) // 温まりの間：数えない
	tl.AddUntimed(at(from-1), 429, nil)
	tl.AddUntimed(at(from-1), 0, errors.New("x"))
	if s := tl.Summary(); s.Untimed != 0 || s.Failed != 0 || len(s.Others) != 0 || s.OK != 0 {
		t.Fatalf("温まりの間は、どの数にも入れない: %+v", s)
	}
	tl.AddUntimed(at(from), okStatus, nil) // ちょうどは数える
	if s := tl.Summary(); s.Untimed != 1 {
		t.Fatalf("start+warmup ちょうどは数える: Untimed %d", s.Untimed)
	}
}

func TestAddUntimed_ByStatus(t *testing.T) {
	after := at(k2Start + int64(k2Warmup) + int64(sec))
	tl := NewTally(at(k2Start), k2Warmup, okStatus, createdStatus)
	tl.AddUntimed(after, okStatus, nil)
	tl.AddUntimed(after, createdStatus, nil)
	tl.AddUntimed(after, 429, nil)
	tl.AddUntimed(after, 429, nil)
	tl.AddUntimed(after, 500, nil)
	tl.AddUntimed(after, 0, nil)               // status 0 は、err がなくても「つながらない」
	tl.AddUntimed(after, 0, errors.New("切れた")) // err があっても同じ
	s := tl.Summary()
	if s.Untimed != 2 || s.Failed != 2 || s.Others[429] != 2 || s.Others[500] != 1 || len(s.Others) != 2 {
		t.Fatalf("Untimed %d・Failed %d・Others %v（2・2・{429:2, 500:1} のはず）", s.Untimed, s.Failed, s.Others)
	}
	// 速さには入れない。
	if s.OK != 0 || s.P50 != 0 || s.P95 != 0 || s.Max != 0 {
		t.Fatalf("AddUntimed は速さに入れない: %+v", s)
	}
}

// Add の期待した返事は、Untimed を増やさない（速さに入る）。
func TestAdd_ExpectedReplyDoesNotTouchUntimed(t *testing.T) {
	tl := NewTally(at(k2Start), k2Warmup, okStatus)
	planned := k2At(true, 0)
	tl.Add(planned, k2At(true, int64(7*ms)), okStatus, nil)
	s := tl.Summary()
	if s.OK != 1 || s.Untimed != 0 || s.P50 != 7*ms {
		t.Fatalf("OK %d・Untimed %d・P50 %d ms（1・0・7 のはず）", s.OK, s.Untimed, int(s.P50/ms))
	}
}

func TestAddUntimed_Concurrent(t *testing.T) {
	tl := NewTally(at(k2Start), k2Warmup, okStatus)
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			tl.AddUntimed(k2At(true, 0), okStatus, nil)
			tl.Add(k2At(true, 0), k2At(true, int64(ms)), okStatus, nil)
		}(i)
	}
	wg.Wait()
	if s := tl.Summary(); s.Untimed != 200 || s.OK != 200 {
		t.Fatalf("Untimed %d・OK %d（200・200 のはず）", s.Untimed, s.OK)
	}
}

// Untimed は、0 のときも JSON に出る（省かない）。キーの名前は設計書にないので、大文字小文字を問わず "untimed" を含む名前で探す。
func TestUntimed_ZeroStillInJSON(t *testing.T) {
	// 1) Summary をそのまま JSON にしたとき。
	b, err := json.Marshal(Summary{})
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if v, ok := jtFindKey(m, "untimed"); !ok || v != float64(0) {
		t.Errorf("Summary の JSON に Untimed が 0 で出ていない: %s", b)
	}

	// 2) 結果のファイル（result.json）の行。
	dir := t.TempDir()
	r := Result{Name: "s2", Lines: []Line{{Name: "未読の読み直し", Summary: Summary{OK: 3}}}}
	if err := r.Write(dir); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "result.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Lines []map[string]any `json:"lines"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Lines) != 1 {
		t.Fatalf("result.json が読めない: %v %s", err, raw)
	}
	if v, ok := jtFindKey(doc.Lines[0], "untimed"); !ok || v != float64(0) {
		t.Errorf("result.json の行に Untimed が 0 で出ていない: %v", doc.Lines[0])
	}

	// 3) 値があるときは、その数が出る。
	r.Lines[0].Summary.Untimed = 4
	if err := r.Write(dir); err != nil {
		t.Fatal(err)
	}
	raw, _ = os.ReadFile(filepath.Join(dir, "result.json"))
	doc.Lines = nil
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Lines) != 1 {
		t.Fatalf("result.json が読めない: %v", err)
	}
	if v, ok := jtFindKey(doc.Lines[0], "untimed"); !ok || v != float64(4) {
		t.Errorf("Untimed 4 が出ていない: %v", doc.Lines[0])
	}
}

// 表（summary.md）にも出る：Q-491 の「速さを測らない成功」という言い方（設計書の文のまま）が、表に出る。
func TestUntimed_InMarkdownTable(t *testing.T) {
	r := Result{Name: "s2", Lines: []Line{{Name: "未読の読み直し", Summary: Summary{OK: 3, Untimed: 4}}}}
	md := r.Markdown()
	if !strings.Contains(md, "速さを測らない") {
		t.Errorf("表に「速さを測らない成功」の数が出ていない:\n%s", md)
	}
}

// jtFindKey は、名前に part（小文字）を含むキーの値を返す。
func jtFindKey(m map[string]any, part string) (any, bool) {
	for k, v := range m {
		if strings.Contains(strings.ToLower(k), part) {
			return v, true
		}
	}
	return nil, false
}
