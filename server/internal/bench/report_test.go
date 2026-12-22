package bench

// 確かめる決まり：Q-574 の V14（Result.Write は Files の名前を全部確かめてから書き始める）・V15（ActivityStats・WatchFail は
// 項目の名前つきで出す＝String()）。1 マス 1 本。時間は使わない。
//
// 【仮】何が「悪い名前」かは設計書に書かれていない。フォルダーの外へ出る名前（「..」を含む）・フォルダーの区切りを含む名前・空の名前を
// 悪い名前と仮に置いた（報告の「決まっていない所」）。String() の項目の名前の文字（英語の項目名か日本語の言い方か）も決まっていないので、
// 候補のどれかが出ていればよいことにした。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// V14：悪い名前が 1 つでもあれば、何も書かない（result.json も summary.md も、ほかの良い名前のファイルも）。
func TestResultWrite_V14_BadFileNameWritesNothing(t *testing.T) {
	bad := map[string]string{
		"フォルダーの外へ出る":   "../evil.csv",
		"途中に .. を含む":   "a/../../evil.csv",
		"フォルダーの区切りを含む": "sub/timeline.csv",
		"空の名前":         "",
	}
	for label, name := range bad {
		t.Run(label, func(t *testing.T) {
			dir := t.TempDir()
			r := Result{Name: "s2", Lines: []Line{{Name: "行", Summary: Summary{OK: 1}}},
				Files: map[string][]byte{"timeline.csv": []byte("a,b\n"), name: []byte("x")}}
			if err := r.Write(dir); err == nil {
				t.Fatalf("悪い名前 %q でエラーにならない", name)
			}
			ents, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			if len(ents) != 0 {
				var names []string
				for _, e := range ents {
					names = append(names, e.Name())
				}
				t.Errorf("エラーなのに %v が書かれた（何も書かないはず。V14）", names)
			}
			// フォルダーの外にも書かれていない。
			if _, err := os.Stat(filepath.Join(filepath.Dir(dir), "evil.csv")); err == nil {
				t.Errorf("フォルダーの外に evil.csv が書かれた")
			}
		})
	}
}

// 良い名前だけなら、result.json・summary.md・Files が全部書かれる（対照）。
func TestResultWrite_V14_GoodNamesAreAllWritten(t *testing.T) {
	dir := t.TempDir()
	r := Result{Name: "s2", Lines: []Line{{Name: "行", Summary: Summary{OK: 1}}},
		Files: map[string][]byte{"timeline.csv": []byte("a,b\n"), "extra.txt": []byte("x")}}
	if err := r.Write(dir); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"result.json", "summary.md", "timeline.csv", "extra.txt"} {
		if _, err := os.Stat(filepath.Join(dir, n)); err != nil {
			t.Errorf("%s が書かれていない: %v", n, err)
		}
	}
}

// V15：ActivityStats は項目の名前つきで出す。数字だけ並ばない。
func TestActivityStats_V15_StringHasItemNames(t *testing.T) {
	a := ActivityStats{Samples: 41, MaxActive: 7, MeanActive: 2.5, MaxIdleInTx: 3, MaxWait: map[string]int{"Lock": 4, "IO": 2}}
	s := a.String()
	for item, cands := range map[string][]string{
		"Samples":     {"Samples", "回", "サンプル", "読んだ"},
		"MaxActive":   {"MaxActive", "active", "動いている", "実行中", "最大"},
		"MeanActive":  {"MeanActive", "平均"},
		"MaxIdleInTx": {"MaxIdleInTx", "idle in transaction", "トランザクション"},
		"MaxWait":     {"MaxWait", "wait", "待ち"},
	} {
		if !rwHasAny(s, cands) {
			t.Errorf("項目 %s の名前（%v のどれか）が出ていない: %q", item, cands, s)
		}
	}
	// 値も出る。待ちの型の名前（Lock・IO）も出る。
	for _, v := range []string{"41", "7", "2.5", "3", "Lock", "IO"} {
		if !strings.Contains(s, v) {
			t.Errorf("値 %q が出ていない: %q", v, s)
		}
	}
}

// 空の ActivityStats（pool が nil のとき）でも、落ちずに文字を返す。
func TestActivityStats_V15_EmptyStringDoesNotPanic(t *testing.T) {
	var a ActivityStats
	_ = a.String()
}

// V15：WatchFail は項目の名前つきで出す（時刻・行・種類・返事待ち・エラーの文）。
func TestWatchFail_V15_StringHasItemNames(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.begin("行 X", rwMeasMs)
	f.end("行 X", rwMeasMs, rwMeasMs+10, 0, errBadShapeForTest(), abortNone)
	p := f.w.First()
	if p == nil {
		t.Fatalf("First がない")
	}
	s := p.String()
	for item, cands := range map[string][]string{
		"At":       {"At", "時刻", "秒", "ms"},
		"Row":      {"Row", "行"},
		"Kind":     {"Kind", "種類"},
		"InFlight": {"InFlight", "返事待ち", "待ち"},
	} {
		if !rwHasAny(s, cands) {
			t.Errorf("項目 %s の名前（%v のどれか）が出ていない: %q", item, cands, s)
		}
	}
	for _, v := range []string{"行 X", "形が合わない"} {
		if !strings.Contains(s, v) {
			t.Errorf("値 %q が出ていない: %q", v, s)
		}
	}
}

// 返事でない失敗（Fail。エラーの文が空）でも String() は落ちない。
func TestWatchFail_V15_StringWithoutErrText(t *testing.T) {
	f := rwNew(t)
	f.measure(rwStartMs, rwWarmMs)
	f.fail("線", "閉じられた", rwMeasMs)
	p := f.w.First()
	if p == nil || !strings.Contains(p.String(), "閉じられた") {
		t.Errorf("String() に種類が出ない: %v", p)
	}
}

func rwHasAny(s string, cands []string) bool {
	for _, c := range cands {
		if strings.Contains(s, c) {
			return true
		}
	}
	return false
}

// errBadShapeForTest は、「形が合わない」の失敗を作るための errBadShape（設計書 V4 の名前）。
func errBadShapeForTest() error { return errBadShape }
