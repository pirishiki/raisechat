package message

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// 言葉の分け方（F-19「言葉の分け方」）を、画面と同じ表で確かめる（S-06 の N5）。
// 表は testdata/search_words.json の 1 つだけにし、画面のテスト（web/src/search.results.test.tsx の B3）も同じファイルを読む。
// こうすると、サーバーの分け方と、画面が色をつけるときの分け方がずれたら、どちらかのテストが落ちる。
func TestSplitSearchWordsSharedTable(t *testing.T) {
	raw, err := os.ReadFile("testdata/search_words.json")
	if err != nil {
		t.Fatalf("表を読めない: %v", err)
	}
	var cases []struct {
		Name  string   `json:"name"`
		Input string   `json:"input"`
		Words []string `json:"words"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatalf("表の形が違う: %v", err)
	}
	// 表が空・少なすぎると、確かめたつもりで何も確かめていないことになるので、数も見る。
	if len(cases) < 15 {
		t.Fatalf("表の行が少ない: %d 行", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			got := SplitSearchWords(c.Input)
			// 言葉が 0 個のときは、nil と空の並びを同じに扱う（表では [] と書く）。
			if len(got) == 0 && len(c.Words) == 0 {
				return
			}
			if !reflect.DeepEqual(got, c.Words) {
				t.Errorf("SplitSearchWords(%q) = %q、表は %q", c.Input, got, c.Words)
			}
		})
	}
}
