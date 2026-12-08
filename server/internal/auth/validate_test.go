package auth

import (
	"strings"
	"testing"
)

// 家族の絵文字。いくつもの絵文字がつながって、見た目は 1 文字になる。
const familyEmoji = "👨\u200D👩\u200D👧\u200D👦"

func TestNormalizeLoginID(t *testing.T) {
	tests := []struct{ in, want string }{
		{"Taro_1", "taro_1"},
		{"  taro  ", "taro"},
		{"TARO", "taro"},
		// 全角は半角に直さない（形の確かめで断る）。
		{"Ｔaro", "Ｔaro"},
		// ケルビンの記号（K に見える別の文字）。小文字にすると半角の k になるが、直さない。
		{"\u212Aaro", "\u212Aaro"},
	}
	for _, tt := range tests {
		if got := NormalizeLoginID(tt.in); got != tt.want {
			t.Errorf("NormalizeLoginID(%q) = %q、ほしいのは %q", tt.in, got, tt.want)
		}
	}
}

func TestValidateSignupLoginID(t *testing.T) {
	tests := []struct {
		name   string
		in     string
		wantOK bool
	}{
		{"3 文字", "abc", true},
		{"20 文字", strings.Repeat("a", 20), true},
		{"数字と _", "a_1", true},
		{"大文字は小文字に直して通る", "Taro_1", true},
		{"2 文字", "ab", false},
		{"21 文字", strings.Repeat("a", 21), false},
		{"空", "", false},
		{"空白だけ", "   ", false},
		{"記号", "taro-1", false},
		{"全角", "ｔａｒｏ", false},
		{"日本語", "たろう", false},
		{"とちゅうの空白", "ta ro", false},
		{"改行つき", "taro\n", true}, // 前後の空白として取る
		{"とちゅうの改行", "ta\nro", false},
		{"K に見える別の文字", "\u212Aaro", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, errs := validateSignup(SignupInput{LoginID: tt.in, Password: "nagai-aikotoba-1", DisplayName: "太郎"})
			_, hasErr := errs[FieldLoginID]
			if hasErr == tt.wantOK {
				t.Errorf("ID %q: エラー = %v、通るはず = %v", tt.in, errs, tt.wantOK)
			}
		})
	}
}

func TestValidateSignupPassword(t *testing.T) {
	tests := []struct {
		name    string
		in      string
		wantMsg string // 空なら通る
	}{
		{"8 文字", "xk3!vq9z", ""},
		{"72 文字", strings.Repeat("xk3!vq9z", 9), ""},
		{"日本語 8 文字", "あいことばは山と川", ""},
		{"絵文字 8 個", strings.Repeat(familyEmoji, 8), ""},
		{"前後の空白も文字として数える（6 文字＋空白 2）", " xk3!vq ", ""},
		{"7 文字", "xk3!vq9", msgPasswordTooShort},
		{"空", "", msgPasswordTooShort},
		{"絵文字 7 個（データは長いが 7 文字）", strings.Repeat(familyEmoji, 7), msgPasswordTooShort},
		{"73 文字", strings.Repeat("xk3!vq9z", 9) + "a", msgPasswordTooLong},
		{"72 文字以内だがデータが大きすぎる", "abcdefg" + "a" + strings.Repeat("\u0301", 600), msgPasswordTooLong},
		{"よくあるパスワード", "password", msgPasswordWeak},
		{"よくあるパスワード（大文字まじり）", "PassWord", msgPasswordWeak},
		{"よくあるパスワード（数字）", "12345678", msgPasswordWeak},
		{"ID と同じ", "taro_12345", msgPasswordSameAsID},
		{"ID と同じ（大文字まじり）", "Taro_12345", msgPasswordSameAsID},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, errs := validateSignup(SignupInput{LoginID: "taro_12345", Password: tt.in, DisplayName: "太郎"})
			if got := errs[FieldPassword]; got != tt.wantMsg {
				t.Errorf("エラー = %q、ほしいのは %q", got, tt.wantMsg)
			}
		})
	}
}

func TestValidateSignupPasswordIsNotTrimmed(t *testing.T) {
	clean, errs := validateSignup(SignupInput{LoginID: "taro", Password: "  aikotoba-1  ", DisplayName: "太郎"})
	if len(errs) != 0 {
		t.Fatalf("エラー = %v", errs)
	}
	if clean.Password != "  aikotoba-1  " {
		t.Errorf("パスワードが変わりました: %q", clean.Password)
	}
}

func TestValidateSignupDisplayName(t *testing.T) {
	tests := []struct {
		name    string
		in      string
		want    string // 直したあとの表示名（通るとき）
		wantMsg string
	}{
		{"1 文字", "あ", "あ", ""},
		{"30 文字", strings.Repeat("あ", 30), strings.Repeat("あ", 30), ""},
		{"絵文字 30 個", strings.Repeat(familyEmoji, 30), strings.Repeat(familyEmoji, 30), ""},
		{"前後の空白は取る", "  太郎  ", "太郎", ""},
		{"全角の空白も取る", "　太郎　", "太郎", ""},
		{"とちゅうの空白は残す", "山田 太郎", "山田 太郎", ""},
		{"空白を取ると 30 文字", " " + strings.Repeat("あ", 30) + " ", strings.Repeat("あ", 30), ""},
		{"HTML のタグは文字として通る", "<b>太郎</b>", "<b>太郎</b>", ""},
		{"空", "", "", msgDisplayNameEmpty},
		{"空白だけ", "   ", "", msgDisplayNameEmpty},
		{"全角の空白だけ", "　　", "", msgDisplayNameEmpty},
		{"幅のない空白だけ", "\u200B\u200B", "", msgDisplayNameControl},
		{"31 文字", strings.Repeat("あ", 31), "", msgDisplayNameTooLong},
		{"30 文字以内だがデータが大きすぎる", "a" + strings.Repeat("\u0301", 600), "", msgDisplayNameTooBig},
		{"とちゅうの改行", "太\n郎", "", msgDisplayNameControl},
		{"タブ", "太\t郎", "", msgDisplayNameControl},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clean, errs := validateSignup(SignupInput{LoginID: "taro", Password: "nagai-aikotoba-1", DisplayName: tt.in})
			if got := errs[FieldDisplayName]; got != tt.wantMsg {
				t.Fatalf("エラー = %q、ほしいのは %q", got, tt.wantMsg)
			}
			if tt.wantMsg == "" && clean.DisplayName != tt.want {
				t.Errorf("表示名 = %q、ほしいのは %q", clean.DisplayName, tt.want)
			}
		})
	}
}

// まちがいがいくつもあれば、全部を一度に返す。
func TestValidateSignupReturnsAllErrors(t *testing.T) {
	_, errs := validateSignup(SignupInput{LoginID: "a", Password: "short", DisplayName: " "})
	for _, field := range []string{FieldLoginID, FieldPassword, FieldDisplayName} {
		if errs[field] == "" {
			t.Errorf("%s のエラーがありません: %v", field, errs)
		}
	}
}

// 見えない文字・空に見える文字。
// ソースに見えない文字をそのまま書くと読めないので、番号から作る。
func TestValidateSignupDisplayNameInvisible(t *testing.T) {
	r := func(code rune) string { return string(code) }
	tests := []struct {
		name    string
		in      string
		wantMsg string
	}{
		{"文字の並びを右から左に変える文字（U+202E）", "太郎" + r(0x202E) + "admin", msgDisplayNameControl},
		{"向きを分ける文字（U+2066）", r(0x2066) + "太郎", msgDisplayNameControl},
		{"左から右の印（U+200E）", "太郎" + r(0x200E), msgDisplayNameControl},
		{"幅のない空白（U+200B）がとちゅうにある", "太" + r(0x200B) + "郎", msgDisplayNameControl},
		{"データの頭の印（U+FEFF）", r(0xFEFF) + "太郎", msgDisplayNameControl},
		{"ハングルのうめ草（U+3164）だけ", r(0x3164) + r(0x3164), msgDisplayNameControl},
		{"ハングルのうめ草（U+115F・U+1160・U+FFA0）だけ", r(0x115F) + r(0x1160) + r(0xFFA0), msgDisplayNameControl},
		{"点のない点字（U+2800）だけ", r(0x2800), msgDisplayNameControl},
		{"絵文字の見た目を選ぶ文字（U+FE0F）だけ", r(0xFE0F), msgDisplayNameControl},
		{"上に重ねる飾り（U+0301）だけ", r(0x0301), msgDisplayNameEmpty},
		{"絵文字をつなぐ文字（U+200D）だけ", r(0x200D), msgDisplayNameControl},
		// 通るもの。
		{"家族の絵文字（U+200D でつなぐ）", familyEmoji, ""},
		{"ハートの絵文字（U+FE0F つき）", r(0x2764) + r(0xFE0F), ""},
		{"イングランドの旗（U+E0067 などを使う）", r(0x1F3F4) + r(0xE0067) + r(0xE0062) + r(0xE0065) + r(0xE006E) + r(0xE0067) + r(0xE007F), ""},
		{"見える文字の後ろの、うめ草の文字", "太郎" + r(0x3164), msgDisplayNameControl},
		{"アラビア文字", r(0x0645) + r(0x0631) + r(0x062D) + r(0x0628) + r(0x0627), ""},
		{"数字だけ", "123", ""},
		{"記号だけ", "★", ""},
		{"キーキャップの絵文字（1 + U+FE0F + U+20E3）", "1" + r(0xFE0F) + r(0x20E3), ""},
		{"肌の色つきの絵文字", r(0x1F44D) + r(0x1F3FD), ""},
		{"国旗（日本）", r(0x1F1EF) + r(0x1F1F5), ""},
		{"にじの旗（U+FE0F と U+200D を使う）", r(0x1F3F3) + r(0xFE0F) + r(0x200D) + r(0x1F308), ""},
		{"ペルシャ語（文字の間の U+200C）", r(0x0645) + r(0x06CC) + r(0x200C) + r(0x062E) + r(0x0648), ""},
		{"ヒンディー語（重ねる印のあとの U+200C）", r(0x0915) + r(0x094D) + r(0x200C) + r(0x0937), ""},
		{"ヒンディー語（U+200D でつなぐ）", r(0x0915) + r(0x094D) + r(0x200D) + r(0x0937), ""},
		{"濁点を重ねた文字", "か" + r(0x3099), ""},
		// 空に見える文字（追加分）。
		{"場所取りの文字（U+FFFC）だけ", r(0xFFFC), msgDisplayNameControl},
		{"頭のない音符（U+1D159）だけ", r(0x1D159), msgDisplayNameControl},
		// 見える文字のそばに、見えない文字を隠して付ける。
		{"旗でないところのタグ文字", "太郎" + r(0xE0061) + r(0xE0064) + r(0xE006D), msgDisplayNameControl},
		{"旗のあと、別の文字をはさんだタグ文字", r(0x1F3F4) + "a" + r(0xE0067), msgDisplayNameControl},
		{"名前の頭の U+200D", r(0x200D) + "太郎", msgDisplayNameControl},
		{"名前の終わりの U+200D", "太郎" + r(0x200D), msgDisplayNameControl},
		{"空白のとなりの U+200D", "太郎 " + r(0x200D) + "次郎", msgDisplayNameControl},
		{"名前の終わりの U+200C", "太郎" + r(0x200C), msgDisplayNameControl},
		{"絵文字のあとの U+200C", r(0x1F600) + r(0x200C) + "a", msgDisplayNameControl},
		{"見た目を選ぶ印が 2 つ続く", r(0x2764) + r(0xFE0F) + r(0xFE0F), msgDisplayNameControl},
		{"空白のあとの見た目を選ぶ印", "太郎 " + r(0xFE0F), msgDisplayNameControl},
		{"漢字用の見た目を選ぶ印（U+E0100）が頭にある", r(0xE0100) + "太郎", msgDisplayNameControl},
		{"見えないつなぎの印（U+034F）", "太" + r(0x034F) + "郎", msgDisplayNameControl},
		{"やわらかいハイフン（U+00AD）", "太" + r(0x00AD) + "郎", msgDisplayNameControl},
		{"アラビア文字の向きの印（U+061C）", "太郎" + r(0x061C), msgDisplayNameControl},
		{"モンゴル語の母音の区切り（U+180E）", "太" + r(0x180E) + "郎", msgDisplayNameControl},
		{"見えないかけ算の印など（U+2060〜U+2064）", "太" + r(0x2060) + r(0x2062) + r(0x2064) + "郎", msgDisplayNameControl},
		{"漢字の見た目を選ぶ印（U+E0100）は、漢字のあとなら通る", "葛" + r(0xE0100), ""},
		// つなぐ印（U+200D）を続けて隠す。
		{"U+200D が 2 つ続く", "a" + r(0x200D) + r(0x200D) + "b", msgDisplayNameControl},
		{"U+200D が 340 個続く", "a" + strings.Repeat(r(0x200D), 340) + "b", msgDisplayNameControl},
		{"U+200D と U+200C が続く", "a" + r(0x200D) + r(0x200C) + "b", msgDisplayNameControl},
		{"U+200C が 2 つ続く", "a" + r(0x200C) + r(0x200C) + "b", msgDisplayNameControl},
		// 旗のあとのタグ文字は、決まった 3 つの旗の並びだけ。
		{"スコットランドの旗", r(0x1F3F4) + r(0xE0067) + r(0xE0062) + r(0xE0073) + r(0xE0063) + r(0xE0074) + r(0xE007F), ""},
		{"ウェールズの旗", r(0x1F3F4) + r(0xE0067) + r(0xE0062) + r(0xE0077) + r(0xE006C) + r(0xE0073) + r(0xE007F), ""},
		{"旗を 2 つ並べる", strings.Repeat(r(0x1F3F4)+r(0xE0067)+r(0xE0062)+r(0xE0065)+r(0xE006E)+r(0xE0067)+r(0xE007F), 2), ""},
		{"旗のあとに、決まっていない並びのタグ文字", r(0x1F3F4) + r(0xE0068) + r(0xE0065) + r(0xE006C) + r(0xE006C) + r(0xE006F) + r(0xE007F), msgDisplayNameControl},
		{"旗のあとにタグ文字を 200 個", r(0x1F3F4) + strings.Repeat(r(0xE0061), 200), msgDisplayNameControl},
		{"旗の並びの終わりの印のあとに、またタグ文字", r(0x1F3F4) + r(0xE0067) + r(0xE0062) + r(0xE0065) + r(0xE006E) + r(0xE0067) + r(0xE007F) + r(0xE0061), msgDisplayNameControl},
		{"旗のあとに終わりの印だけ", r(0x1F3F4) + r(0xE007F), msgDisplayNameControl},
		{"旗の並びがとちゅうで終わる", r(0x1F3F4) + r(0xE0067) + r(0xE0062), msgDisplayNameControl},
		{"黒い旗だけ", r(0x1F3F4), ""},
		{"海賊の旗（黒い旗 + U+200D + どくろ）", r(0x1F3F4) + r(0x200D) + r(0x2620) + r(0xFE0F), ""},
		// 見える文字に、見えない印をたくさん重ねる。
		{"モンゴル語の見た目を選ぶ印を 300 個", "a" + strings.Repeat(r(0x180B), 300), msgDisplayNameControl},
		{"モンゴル語の文字のあとの見た目を選ぶ印 1 つ", r(0x1820) + r(0x180B), ""},
		{"クメール語の見えない母音の印", "a" + r(0x17B4) + r(0x17B5), msgDisplayNameControl},
		{"重ねる印が 8 つ", "x" + strings.Repeat(r(0x0301), 8), ""},
		{"重ねる印が 9 つ", "x" + strings.Repeat(r(0x0301), 9), msgDisplayNameTooManyMarks},
		{"重ねる印が 28 個", "x" + strings.Repeat(r(0x0301), 28), msgDisplayNameTooManyMarks},
		// いろいろな国の文字が、まちがって断られないこと。
		{"韓国語の字母を並べたもの", r(0x1100) + r(0x1161), ""},
		{"韓国語", "김민준", ""},
		{"ベトナム語（記号を 2 つ重ねる）", "Nguyễn", ""},
		{"ベトナム語（ばらして入れた形）", "e" + r(0x0302) + r(0x0303), ""},
		{"タイ語（母音と声調の記号つき）", r(0x0E19) + r(0x0E49) + r(0x0E33), ""},
		{"ヘブライ語", r(0x05E9) + r(0x05DC) + r(0x05D5) + r(0x05DD), ""},
		{"半角カナの濁点", "ｶﾞ", ""},
		{"マラヤーラム語の古い書き方（終わりの U+200D。前が母音を消す印）", r(0x0D28) + r(0x0D4D) + r(0x200D), ""},
		{"ハートと火の絵文字", r(0x2764) + r(0xFE0F) + r(0x200D) + r(0x1F525), ""},
		{"目とふきだしの絵文字", r(0x1F441) + r(0xFE0F) + r(0x200D) + r(0x1F5E8) + r(0xFE0F), ""},
		{"性別つきの絵文字", r(0x26F9) + r(0x1F3FD) + r(0x200D) + r(0x2642) + r(0xFE0F), ""},
		{"アポストロフィつきの名前", "O'Brien", ""},
		{"中黒つきの名前", "ア・イ", ""},
		// 長さの確かめの順番。
		{"31 文字で、見えない文字も入っている", strings.Repeat("あ", 30) + r(0x200B) + "あ", msgDisplayNameTooLong},
		{"30 文字以内だが、絵文字でデータが 1,024 バイトをこえる", strings.Repeat(r(0x1F469)+r(0x1F3FD)+r(0x200D)+r(0x2764)+r(0xFE0F)+r(0x200D)+r(0x1F48B)+r(0x200D)+r(0x1F468)+r(0x1F3FC), 30), msgDisplayNameTooBig},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, errs := validateSignup(SignupInput{LoginID: "taro", Password: "nagai-aikotoba-1", DisplayName: tt.in})
			if got := errs[FieldDisplayName]; got != tt.wantMsg {
				t.Errorf("エラー = %q、ほしいのは %q", got, tt.wantMsg)
			}
		})
	}
}

// まだ何の文字にも割り当てられていない番号の文字は、パスワードに使えない。
func TestValidateSignupPasswordUnassigned(t *testing.T) {
	r := func(code rune) string { return string(code) }
	tests := []struct {
		name    string
		in      string
		wantMsg string
	}{
		{"割り当てのない番号（U+0378）", "aikotoba-" + r(0x0378), msgPasswordUnassigned},
		{"割り当てのない番号（U+E0080）", "aikotoba-" + r(0xE0080), msgPasswordUnassigned},
		// 割り当てのある文字は、種類を問わず通る。
		{"絵文字", "aikotoba-" + r(0x1F600), ""},
		{"自分用の番号（U+E000）", "aikotoba-" + r(0xE000), ""},
		{"タブと改行", "aiko\ttoba\n-1", ""},
		{"幅のない空白", "aikotoba-" + r(0x200B), ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, errs := validateSignup(SignupInput{LoginID: "taro", Password: tt.in, DisplayName: "太郎"})
			if got := errs[FieldPassword]; got != tt.wantMsg {
				t.Errorf("エラー = %q、ほしいのは %q", got, tt.wantMsg)
			}
		})
	}
}

// 一覧が読めていること（空の一覧だと、何でも通ってしまう）。
func TestWeakPasswordListIsLoaded(t *testing.T) {
	if n := len(weakPasswords()); n < 1000 {
		t.Fatalf("よくあるパスワードの一覧が %d 件しかありません", n)
	}
	for word := range weakPasswords() {
		if word != strings.TrimSpace(word) || word != strings.ToLower(word) {
			t.Fatalf("一覧に、空白つきか大文字の語があります: %q", word)
		}
	}
}

func TestPasswordHash(t *testing.T) {
	params := HashParams{MemoryKiB: 64, Time: 1, Threads: 1}
	hash, err := hashPassword("aikotoba-1", params)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=64,t=1,p=1$") {
		t.Errorf("形がちがいます: %s", hash)
	}
	if strings.Contains(hash, "aikotoba") {
		t.Error("元のパスワードが入っています")
	}

	if ok, err := verifyPassword(hash, "aikotoba-1"); err != nil || !ok {
		t.Errorf("正しいパスワードが合いません: ok=%v err=%v", ok, err)
	}
	if ok, err := verifyPassword(hash, "aikotoba-2"); err != nil || ok {
		t.Errorf("ちがうパスワードが合いました: ok=%v err=%v", ok, err)
	}

	// 同じパスワードでも、毎回ちがう結果になる（塩がちがうため）。
	again, err := hashPassword("aikotoba-1", params)
	if err != nil {
		t.Fatal(err)
	}
	if again == hash {
		t.Error("2 回とも同じ結果になりました")
	}

	// こわれた文字は「合わない」ではなくエラーにする。
	// 後ろにごみが付いたもの・数字の書き方がちがうものも、読めたことにしない。
	for _, tweak := range [][2]string{{"$v=19$", "$v=19junk$"}, {"$m=64,", "$m=064,"}, {"p=1$", "p=1 $"}, {"t=1,", "t=+1,"}} {
		tampered := strings.Replace(hash, tweak[0], tweak[1], 1)
		if tampered == hash {
			t.Fatalf("置きかえる場所 %q がありません: %s", tweak[0], hash)
		}
		if _, err := verifyPassword(tampered, "aikotoba-1"); err == nil {
			t.Errorf("書きかえた文字 %q がエラーになりません", tampered)
		}
	}
	for _, broken := range []string{"", "plain", "$argon2id$v=19$m=262145,t=1,p=1$YQ$YQ", "$argon2id$v=19$m=64,t=1,p=1$", "$bcrypt$v=19$m=64,t=1,p=1$YQ$YQ", "$argon2id$v=19$m=99999999,t=1,p=1$YQ$YQ", "$argon2id$v=19$m=64,t=0,p=1$YQ$YQ"} {
		if _, err := verifyPassword(broken, "x"); err == nil {
			t.Errorf("こわれた文字 %q がエラーになりません", broken)
		}
	}
}
