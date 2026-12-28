package profile

import (
	"testing"
	"time"
)

// 呼び出しが切られても続ける後始末の持ち時間を、数として確かめる（要件定義書の Q-274）。
// テストはこの長さに当たらない（後始末はすぐ終わる）ので、長さが黙って変わっても、ほかのテストは落ちない。
func TestProfileDurations(t *testing.T) {
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"アップロードの失敗で行を消す長さ", uploadFailCleanupTimeout, 10 * time.Second},
		{"入れ終わる前に消えた行の名前を消す長さ", uploadDiscardTimeout, 30 * time.Second},
		{"ファイルがなかったときに行を読み直す長さ", fileRecheckTimeout, 5 * time.Second},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、ほしいのは %v", c.name, c.got, c.want)
		}
	}
}
