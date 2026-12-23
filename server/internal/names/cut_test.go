package names

import (
	"strings"
	"testing"
)

// CutRunes：上限をこえた文を、見た目の 1 文字の境目で切る（表 2.6「切れ目」）。
func TestCutRunes(t *testing.T) {
	family := "👨‍👩‍👧‍👦"                         // 番号では 7 つ
	marks := "a" + strings.Repeat("\u0301", 20) // 1 文字に印を 20 個重ねた（番号では 21）
	cases := []struct {
		name, in string
		limit    int
		want     string
		cut      bool
	}{
		{"空", "", 5, "", false},
		{"上限ちょうど", "あいうえお", 5, "あいうえお", false},
		{"上限＋1", "あいうえおか", 5, "あいうえお", true},
		{"つながった絵文字が上限をまたぐ", "あい" + family, 5, "あい", true},
		{"つながった絵文字がちょうど入る", "あい" + family + "う", 9, "あい" + family, true},
		{"肌の色の手前で切らない", "あいうえ👍🏽", 5, "あいうえ", true},
		{"旗（地域の記号 2 つ）を割らない", "あいうえ🇯🇵", 5, "あいうえ", true},
		{"濁点を離さない", "あいうえか\u3099", 5, "あいうえ", true},
		{"最初の 1 文字だけで上限をこえるときは番号で切る", marks, 5, marks[:1+4*2], true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, cut := CutRunes(c.in, c.limit)
			if got != c.want || cut != c.cut {
				t.Errorf("CutRunes = %q, %v、ほしいのは %q, %v", got, cut, c.want, c.cut)
			}
		})
	}
}
