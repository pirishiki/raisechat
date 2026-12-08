// Package auth は、登録・ログイン・ログアウト（機能定義書の F-01・F-02）を受け持つ。
package auth

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/rivo/uniseg"
	"golang.org/x/text/unicode/norm"
)

// 入力の決まり（機能定義書の F-01）。
const (
	passwordMinChars    = 8
	passwordMaxChars    = 72
	displayNameMaxChars = 30
	// 文字の数が決まりの中でも、これより大きいデータは断る。
	// 見た目の 1 文字には、飾りの記号をいくつでも重ねられるので、文字の数だけでは大きさを止められない。
	maxFieldBytes = 1024
)

// ユーザー ID の形。DB の決まり（users.login_id の CHECK）と同じ。
var loginIDPattern = regexp.MustCompile(`^[a-z0-9_]{3,20}$`)

// 入力の名前。画面は、この名前でエラーをどの入力の下に出すかを決める。
const (
	FieldLoginID     = "login_id"
	FieldPassword    = "password"
	FieldDisplayName = "display_name"
)

// 画面に出すエラーの文。
const (
	msgLoginIDFormat           = "ユーザー ID は、半角の英小文字・数字・_ で 3〜20 文字にしてください"
	msgLoginIDTaken            = "この ID はもう使われています。いま登録したところなら、ログインしてください"
	msgPasswordTooShort        = "パスワードは 8 文字以上にしてください"
	msgPasswordTooLong         = "パスワードは 72 文字までにしてください"
	msgPasswordWeak            = "よく使われるパスワードなので使えません。別のものにしてください"
	msgPasswordSameAsID        = "ユーザー ID と同じパスワードは使えません"
	msgPasswordUnassigned      = "パスワードに、使えない文字が入っています。別の文字にしてください"
	msgDisplayNameEmpty        = "表示名を入れてください"
	msgDisplayNameTooLong      = "表示名は 30 文字までにしてください"
	msgDisplayNameTooBig       = "表示名のデータが大きすぎます。絵文字や記号をへらしてください"
	msgDisplayNameTooManyMarks = "表示名に、記号を重ねすぎた文字があります"
	msgDisplayNameControl      = "表示名に、改行などの見えない文字や、空白に見える文字は使えません"
)

// FieldErrors は、入力の名前ごとのエラーの文。
type FieldErrors map[string]string

// SignupInput は、登録の入力。
type SignupInput struct {
	LoginID     string
	Password    string
	DisplayName string
}

// NormalizeLoginID は、ユーザー ID を比べる形に直す（前後の空白を取り、英大文字を小文字にする）。
// 半角の A〜Z だけを小文字にする。ほかの文字（全角の Ａ や、小文字にすると半角の k になる記号など）は
// そのまま残して、形の確かめで断る。
func NormalizeLoginID(s string) string {
	b := []byte(strings.TrimSpace(s))
	for i, c := range b {
		if 'A' <= c && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// ValidLoginID は、直したあとのユーザー ID が決まりに合うかを返す。
func ValidLoginID(normalized string) bool {
	return loginIDPattern.MatchString(normalized)
}

// NormalizePassword は、パスワードを比べる形に直す。
// 前後の空白は取らない（黙って変えると、本人が思っているパスワードとずれる）。
// 同じ見た目の文字が、機械によって別のデータで送られることがある（「が」が 1 つの文字か、「か」＋濁点か）。
// どの機械から入れても同じになるよう、1 つの形（NFC）にそろえる。
func NormalizePassword(s string) string {
	return norm.NFC.String(s)
}

// countChars は、見た目の 1 文字を 1 と数える（C-09。絵文字も、家族の絵文字のようにつながったものも 1）。
func countChars(s string) int {
	return uniseg.GraphemeClusterCount(s)
}

// validateSignup は、登録の入力を直して確かめる。
// まちがいがいくつもあれば、全部を一度に返す（1 つ直すたびに次のエラーが出る、とならないように）。
func validateSignup(in SignupInput) (SignupInput, FieldErrors) {
	errs := FieldErrors{}
	clean := SignupInput{
		LoginID:     NormalizeLoginID(in.LoginID),
		Password:    NormalizePassword(in.Password),
		DisplayName: norm.NFC.String(strings.TrimSpace(in.DisplayName)),
	}

	if !ValidLoginID(clean.LoginID) {
		errs[FieldLoginID] = msgLoginIDFormat
	}

	if msg := checkPassword(clean.Password, clean.LoginID); msg != "" {
		errs[FieldPassword] = msg
	}

	if msg := checkDisplayName(clean.DisplayName); msg != "" {
		errs[FieldDisplayName] = msg
	}

	return clean, errs
}

// checkPassword は、パスワードが決まりに合わないときに、その理由を返す。合えば空の文字を返す。
func checkPassword(password, loginID string) string {
	// まだ何の文字にも割り当てられていない番号の文字は断る。
	// あとから文字として割り当てられると、そろえ方（NFC）の結果が変わることがあり、
	// 登録したときと別のデータになって、正しいパスワードでも入れなくなる。パスワードを直す方法はないので、入口で止める。
	for _, r := range password {
		if !isAssigned(r) {
			return msgPasswordUnassigned
		}
	}

	chars := countChars(password)
	switch {
	case chars < passwordMinChars:
		return msgPasswordTooShort
	case chars > passwordMaxChars || len(password) > maxFieldBytes:
		return msgPasswordTooLong
	case strings.EqualFold(password, loginID):
		return msgPasswordSameAsID
	case isWeakPassword(password):
		return msgPasswordWeak
	}
	return ""
}

// 1 つの文字に重ねられる印（濁点・声調の記号など）の数の上限。
// ふつうの書き方では 3 つほどまで。上限がないと、見える文字に見えない印を何百個も重ねて、文字を隠して運べる。
const maxMarksPerChar = 8

// 旗の絵文字として通す、見えない英数字（タグ文字）の並び。黒い旗（U+1F3F4）のすぐ後ろに置く。
// イングランド（gbeng）・スコットランド（gbsct）・ウェールズ（gbwls）の 3 つだけが、絵文字として決まっている。
var flagTagSequences = [][]rune{
	{0xE0067, 0xE0062, 0xE0065, 0xE006E, 0xE0067, 0xE007F},
	{0xE0067, 0xE0062, 0xE0073, 0xE0063, 0xE0074, 0xE007F},
	{0xE0067, 0xE0062, 0xE0077, 0xE006C, 0xE0073, 0xE007F},
}

// checkDisplayName は、表示名（前後の空白を取ったあと）が決まりに合わないときに、その理由を返す。
//
// 見えない文字は、「正しい使い方の場所に、決まった数だけあるものを通す」という考え方で確かめる。
// 「この文字はだめ」と並べるだけだと、見える文字のそばに見えない文字を隠して付けられる
// （見た目は同じで中身のちがう名前になり、なりすましや、文字を隠して運ぶのに使える）。
func checkDisplayName(name string) string {
	// 長さを先に確かめる。飾りの記号を 30 個より多く重ねた入力は、文字をそろえる処理（NFC）が
	// 見えない「つなぎ」の印（U+034F）を自動で足す。先に下の確かめをすると、本人が入れていない
	// 「見えない文字」を理由に断ることになり、何を直せばよいか分からない。
	if countChars(name) > displayNameMaxChars {
		return msgDisplayNameTooLong
	}
	if len(name) > maxFieldBytes {
		return msgDisplayNameTooBig
	}

	runes := []rune(name)
	// 旗の絵文字の一部として認めたタグ文字の場所。
	flagTag := markFlagTags(runes)
	visible := false
	// いまの文字に重ねた印の数。
	marks := 0
	for i, r := range runes {
		// 前と後ろの文字（なければ -1）。
		prev, next := rune(-1), rune(-1)
		if i > 0 {
			prev = runes[i-1]
		}
		if i < len(runes)-1 {
			next = runes[i+1]
		}

		// 重ねる印の数を数える。印でない文字が来たら、数え直す。
		if unicode.Is(unicode.M, r) {
			marks++
			if marks > maxMarksPerChar {
				return msgDisplayNameTooManyMarks
			}
		} else {
			marks = 0
		}

		switch {
		// 改行・タブなど。名前の中にあると、画面の並びがくずれる。
		case unicode.IsControl(r) || r == 0x2028 || r == 0x2029:
			return msgDisplayNameControl

		// U+200D：絵文字どうしをつなぐ（家族の絵文字など）。インドの文字の書き分けにも使う。
		// 見える文字（とその印）にはさまれているときだけ通す。続けて置く・空白のとなり・頭には置けない。
		// 終わりに置けるのは、インドの文字で、前が「母音を消す印」（ヴィラーマ）のときだけ。
		case r == 0x200D:
			if !isJoinable(prev) {
				return msgDisplayNameControl
			}
			if next < 0 {
				if !isVirama(prev) {
					return msgDisplayNameControl
				}
			} else if !isJoinable(next) {
				return msgDisplayNameControl
			}

		// U+200C：文字をつなげずに書く印。ペルシャ語・ヒンディー語などの正しい書き方に要る。
		// 文字と文字の間にあるときだけ通す。
		case r == 0x200C:
			if !isLetterOrMark(prev) || !isLetterOrMark(next) {
				return msgDisplayNameControl
			}

		// U+E0020〜U+E007F：旗の絵文字の一部。決まった 3 つの旗の並びの中にあるときだけ通す。
		// ほかの場所では、見えない英数字として文章を隠せてしまう。
		case isTagRune(r):
			if !flagTag[i] {
				return msgDisplayNameControl
			}

		// そのほかの見えない書式の文字（文字の並びを右から左に変えるもの・幅のない空白など）。
		case unicode.Is(unicode.Cf, r):
			return msgDisplayNameControl

		// 見た目を選ぶ印（絵文字の「❤️」「1️⃣」などに付く）。見える文字のすぐ後ろに 1 つだけ置ける。
		case isVariationSelector(r):
			if !isVisibleRune(prev) {
				return msgDisplayNameControl
			}

		// U+034F：見えない「つなぎ」の印。名前には要らない。
		case r == 0x034F:
			return msgDisplayNameControl

		// 空白に見える文字。どこにあっても断る
		// （「太郎」と、後ろにこの文字を付けた「太郎」が、同じ見た目の別の名前になるため）。
		case looksBlank(r):
			return msgDisplayNameControl
		}

		// 見える文字が 1 つでもあるか。空白や、幅のない文字だけの名前は、空に見えるので断る。
		if isVisibleRune(r) {
			visible = true
		}
	}
	if !visible {
		return msgDisplayNameEmpty
	}
	return ""
}

// markFlagTags は、旗の絵文字として決まっている並び（黒い旗＋決まったタグ文字 6 つ）の中の
// タグ文字の場所に、印を付けて返す。
func markFlagTags(runes []rune) []bool {
	marked := make([]bool, len(runes))
	for i, r := range runes {
		if r != 0x1F3F4 {
			continue
		}
		// 旗のすぐ後ろの並び。
		rest := runes[i+1:]
		for _, seq := range flagTagSequences {
			// 並びが入りきる長さが残っていて、1 つずつ同じなら、その場所に印を付ける。
			if len(rest) >= len(seq) && slices.Equal(rest[:len(seq)], seq) {
				for k := range seq {
					marked[i+1+k] = true
				}
				break
			}
		}
	}
	return marked
}

// isVisibleRune は、見える文字かを返す。
// 文字・数字・記号だけを「見える」と数える（上に重ねる飾りだけでは、見えるとは数えない）。
func isVisibleRune(r rune) bool {
	return r >= 0 && unicode.In(r, unicode.L, unicode.N, unicode.P, unicode.S) && !looksBlank(r)
}

// isLetterOrMark は、文字か、文字に重ねる印（濁点・母音の記号など）かを返す。
func isLetterOrMark(r rune) bool {
	return r >= 0 && unicode.In(r, unicode.L, unicode.M) && !isVariationSelector(r)
}

// isJoinable は、U+200D（つなぐ印）のとなりに置けるものかを返す。
// 見える文字と、それに付く印（重ねる印・見た目を選ぶ印）、旗の絵文字の終わりのタグ文字。
// U+200D どうし・U+200C・空白は、となりに置けない。
func isJoinable(r rune) bool {
	return isVisibleRune(r) || (r >= 0 && unicode.Is(unicode.M, r)) || r == 0xE007F
}

// isVirama は、インドの文字の「母音を消す印」（ヴィラーマ）かを返す。
// 文字ごとに別の番号があるので、文字の性質の表（重ねる順番が 9 のもの）で見分ける。
func isVirama(r rune) bool {
	return r >= 0 && norm.NFC.PropertiesString(string(r)).CCC() == 9
}

// isTagRune は、旗の絵文字の中で使う、見えない英数字（タグ文字）かを返す。
func isTagRune(r rune) bool {
	return 0xE0020 <= r && r <= 0xE007F
}

// isVariationSelector は、前の文字の見た目を選ぶ印かを返す。
func isVariationSelector(r rune) bool {
	return (0xFE00 <= r && r <= 0xFE0F) || (0xE0100 <= r && r <= 0xE01EF) ||
		// モンゴル語用の同じ役目の印。
		(0x180B <= r && r <= 0x180D) || r == 0x180F
}

// looksBlank は、文字や記号・印として割り当てられているが、何も見えない文字かを返す。
func looksBlank(r rune) bool {
	switch r {
	case 0x115F, 0x1160, 0x3164, 0xFFA0, // ハングルの「うめ草」の文字
		0x2800,         // 点が 1 つもない点字
		0xFFFC,         // 「ここに何かが入る」という場所取りの文字
		0x1D159,        // 音楽の記号の、頭のない音符
		0x17B4, 0x17B5: // クメール語の、見えない母音の印
		return true
	}
	return false
}

// isAssigned は、その番号が何かの文字として割り当てられているかを返す
// （Go の持っている Unicode の表にあるか）。
func isAssigned(r rune) bool {
	return unicode.In(r, unicode.L, unicode.M, unicode.N, unicode.P, unicode.S, unicode.Z, unicode.Cc, unicode.Cf, unicode.Co, unicode.Cs)
}
