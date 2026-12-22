package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 H（種と入り口）と K13（種は 1 回だけ使う）。
// `CheckWaveDo(do []string) error`・`MarkSeedUsed(dir, run string) error`・`CheckSeedUnused(dir string) error`。
// 1 マス 1 本。テストの名前は H-場面。
//   - 1 回の -do に s2・s7・s8 のうち 2 つ以上 → 測る前に止める（エラー）。s1・s3〜s6 は数えない（今のまま）。
//   - 種をまいたあと 1 回目の s2・s7・s8 → 測る（CheckSeedUnused が nil）。種を書きかえ始める前に MarkSeedUsed で seed.json に使った回を書く（表 H）。
//   - 使った種（seed.json の `used_by` が空でない）で s2・s7・s8 → 測らずに止める（エラー。「種をまき直してください」）。
//
// 時間にも DB にも触らない。seed.json は t.TempDir() の中に、テストが書く。
//
// 【読みとった前提】seed.json は cmd/bench の seedFile（scale・seed・seeded）に `used_by` を足した JSON。
// MarkSeedUsed は、ほかの項目を変えずに `used_by` を空でない値にする（値の型は決まっていないので、空でないことだけを見る）。
// 次のものは設計書に決まりがなく、確かめていない：seed.json がない・壊れているとき、同じ -do に同じ名前が 2 回あるとき、
// 2 回目の MarkSeedUsed（別の回の名前）で used_by がどうなるか。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckWaveDo(t *testing.T) {
	cases := []struct {
		name    string
		do      []string
		wantErr bool
	}{
		{"H-do-s2", []string{"s2"}, false},
		{"H-do-s7", []string{"s7"}, false},
		{"H-do-s8", []string{"s8"}, false},
		{"H-do-none", nil, false},
		{"H-do-empty", []string{}, false},
		{"H-do-s2+s7", []string{"s2", "s7"}, true},
		{"H-do-s2+s8", []string{"s2", "s8"}, true},
		{"H-do-s7+s8", []string{"s7", "s8"}, true},
		{"H-do-s8+s2-order", []string{"s8", "s2"}, true},
		{"H-do-s2+s7+s8", []string{"s2", "s7", "s8"}, true},
		{"H-do-s2+s7-withOthers", []string{"seed", "s1", "s2", "s3", "s7"}, true},
		{"H-do-s1+s3", []string{"s1", "s3"}, false},
		{"H-do-s1-s6", []string{"s1", "s2", "s3", "s4", "s5", "s6"}, false},
		{"H-do-seed+s2", []string{"seed", "s2"}, false},
		{"H-do-seed+s7+s1", []string{"seed", "s1", "s7"}, false},
		{"H-do-s1-s6-without-waves", []string{"s1", "s3", "s4", "s5", "s6"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := CheckWaveDo(c.do)
			if c.wantErr && err == nil {
				t.Errorf("CheckWaveDo(%v) がエラーを返さない（s2・s7・s8 のうち 2 つ以上）", c.do)
			}
			if !c.wantErr && err != nil {
				t.Errorf("CheckWaveDo(%v) がエラー: %v", c.do, err)
			}
		})
	}
}

// writeSeedJSON は、種まきの結果の見本（cmd/bench の seedFile と同じ形）を dir/seed.json に書く。extra は足す項目。
func writeSeedJSON(t *testing.T, extra map[string]any) string {
	t.Helper()
	dir := t.TempDir()
	m := map[string]any{
		"scale": "normal",
		"seed":  42,
		"seeded": map[string]any{
			"WorkspaceID": 7,
			"Channels":    []int64{11, 12},
		},
	}
	for k, v := range extra {
		m[k] = v
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "seed.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

func readSeedJSON(t *testing.T, dir string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "seed.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("seed.json が JSON でなくなった: %v\n%s", err, b)
	}
	return m
}

// 種をまいたあと 1 回目：使った回がないので、測る（nil）。used_by が「ない・空の文字・空の並び・null」でも、使っていない。
func TestCheckSeedUnused_FirstTime(t *testing.T) {
	cases := []struct {
		name  string
		extra map[string]any
	}{
		{"H-seed-fresh-noUsedBy", nil},
		{"H-seed-fresh-usedByEmptyString", map[string]any{"used_by": ""}},
		{"H-seed-fresh-usedByEmptyList", map[string]any{"used_by": []string{}}},
		{"H-seed-fresh-usedByNull", map[string]any{"used_by": nil}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := writeSeedJSON(t, c.extra)
			if err := CheckSeedUnused(dir); err != nil {
				t.Errorf("使っていない種なのにエラー: %v", err)
			}
		})
	}
}

// 使った種：used_by が空でなければ、測らずに止める（エラー）。文に「種をまき直してください」の趣旨がある。
func TestCheckSeedUnused_Used(t *testing.T) {
	cases := []struct {
		name  string
		extra map[string]any
	}{
		{"H-seed-used-string", map[string]any{"used_by": "s2"}},
		{"H-seed-used-list", map[string]any{"used_by": []string{"s7"}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dir := writeSeedJSON(t, c.extra)
			err := CheckSeedUnused(dir)
			if err == nil {
				t.Fatalf("使った種なのにエラーを返さない")
			}
			if !strings.Contains(err.Error(), "まき直") {
				t.Errorf("エラーの文に「種をまき直してください」の趣旨がない: %v", err)
			}
		})
	}
}

// 書きかえ始める前に使った回を書く：MarkSeedUsed のあと、CheckSeedUnused はエラー。seed.json のほかの項目は変わらない。
func TestMarkSeedUsed(t *testing.T) {
	for _, run := range []string{"s2", "s7", "s8"} {
		t.Run("H-mark-"+run, func(t *testing.T) {
			dir := writeSeedJSON(t, nil)
			before := readSeedJSON(t, dir)
			if err := CheckSeedUnused(dir); err != nil {
				t.Fatalf("書く前は使っていないはずが: %v", err)
			}
			if err := MarkSeedUsed(dir, run); err != nil {
				t.Fatalf("MarkSeedUsed がエラー: %v", err)
			}
			if err := CheckSeedUnused(dir); err == nil {
				t.Errorf("使った回を書いたのに、使っていない種のまま")
			}
			after := readSeedJSON(t, dir)
			ub, ok := after["used_by"]
			if !ok || ub == nil || ub == "" {
				t.Fatalf("used_by が空のまま: %v", after)
			}
			if b, _ := json.Marshal(ub); !strings.Contains(string(b), run) {
				t.Errorf("used_by に使った回 %q がない: %s", run, b)
			}
			for _, k := range []string{"scale", "seed", "seeded"} {
				bb, _ := json.Marshal(before[k])
				ab, _ := json.Marshal(after[k])
				if string(bb) != string(ab) {
					t.Errorf("seed.json の %s が変わった: %s → %s", k, bb, ab)
				}
			}
		})
	}
	t.Run("H-mark-twice-staysUsed", func(t *testing.T) {
		dir := writeSeedJSON(t, nil)
		if err := MarkSeedUsed(dir, "s2"); err != nil {
			t.Fatal(err)
		}
		if err := MarkSeedUsed(dir, "s2"); err != nil {
			t.Fatalf("2 回目の MarkSeedUsed がエラー: %v", err)
		}
		if err := CheckSeedUnused(dir); err == nil {
			t.Errorf("2 回書いたあと、使っていない種に戻った")
		}
	})
}
