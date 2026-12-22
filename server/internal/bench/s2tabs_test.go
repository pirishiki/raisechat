package bench

// 確かめる決まり：DB 設計書 7.7 の表 4 の S2(…, jitterMs) の行（−1・1・1001 はエラー。0・2・1000 は受ける）。
// 未読だけのタブの集まり（s2Tabs）の表 2 のテストは、L-70 で waveTabs に置きかえたので wavetabs_test.go に移した（K14）。

import (
	"fmt"
	"testing"
)

// −1・1・1001 はエラー（旗 -jitter・S2・S7・S8・openWaveTabs が同じ関数を呼ぶ）。0・2・1000 は受ける。
func TestS2Entry_JitterTable(t *testing.T) {
	for _, tc := range []struct {
		v      int
		accept bool
	}{
		{-1, false}, {1, false}, {1001, false}, {-1000, false}, {2000, false},
		{0, true}, {2, true}, {1000, true}, {200, true},
	} {
		t.Run(fmt.Sprintf("jitter %d", tc.v), func(t *testing.T) {
			if err := CheckUnreadJitterMs(tc.v); (err == nil) != tc.accept {
				t.Errorf("CheckUnreadJitterMs(%d) = %v（受ける %v のはず）", tc.v, err, tc.accept)
			}
		})
	}
}
