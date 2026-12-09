package names

import "testing"

// Clean の「前後の空白」の決まり。
// 画面も、同じ決まりで名前をそろえてから、送信の合言葉を引く（web/src/lib/newWorkspaceDraft.ts の draftKeyName）。
// 食いちがうと、サーバーには同じ名前なのに、画面が別の送信と見て、同じ名前のワークスペースが 2 つできる。
// こちらを変えたら、画面のテスト（newWorkspaceDraft.test.ts）の同じ文字も変えること。
func TestCleanTrimsSameSpacesAsScreen(t *testing.T) {
	trimmed := []struct {
		name string
		r    rune
	}{
		{"タブ", 0x09},
		{"改行", 0x0A},
		{"次の行（NEL）", 0x85},
		{"切れない空白", 0xA0},
		{"全角の空白", 0x3000},
		{"行の区切り", 0x2028},
	}
	for _, tt := range trimmed {
		in := string(tt.r) + "開発" + string(tt.r)
		if got := Clean(in); got != "開発" {
			t.Errorf("%s：Clean(%q) = %q、ほしいのは「開発」", tt.name, in, got)
		}
	}

	kept := []struct {
		name string
		r    rune
	}{
		{"幅のない空白（BOM）", 0xFEFF},
		{"幅ゼロの空白", 0x200B},
	}
	for _, tt := range kept {
		in := string(tt.r) + "開発"
		if got := Clean(in); got != in {
			t.Errorf("%s：Clean(%q) = %q、ほしいのは、そのまま", tt.name, in, got)
		}
	}

	if got := Clean("開発  チーム"); got != "開発  チーム" {
		t.Errorf("中の空白：Clean = %q、ほしいのは、そのまま", got)
	}
	// 「か」＋濁点 は、1 文字の「が」にそろえる。
	if got := Clean(string(rune(0x304B)) + string(rune(0x3099))); got != string(rune(0x304C)) {
		t.Errorf("NFC：Clean = %q、ほしいのは「が」", got)
	}
}
