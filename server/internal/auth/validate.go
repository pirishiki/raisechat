// Package auth は、登録・ログイン・ログアウト（機能定義書の F-01・F-02）を受け持つ。
package auth

import (
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"github.com/pirishiki/raisechat/server/internal/names"
)

// 入力の決まり（機能定義書の F-01）。
const (
	passwordMinChars    = 8
	passwordMaxChars    = 72
	displayNameMaxChars = 30
	// 文字の数が決まりの中でも、これより大きいデータは断る（名前の決まりと同じ大きさ）。
	maxFieldBytes = names.MaxBytes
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
	msgLoginIDTaken            = "この ID はもう使われています。今登録したところなら、ログインしてください"
	msgLoginIDReserved         = "このユーザー ID は使えません。別のものにしてください"
	msgPasswordTooShort        = "パスワードは 8 文字以上にしてください"
	msgPasswordTooLong         = "パスワードは 72 文字までにしてください"
	msgPasswordWeak            = "よく使われるパスワードなので使えません。別のものにしてください"
	msgPasswordSameAsID        = "ユーザー ID と同じパスワードは使えません"
	msgPasswordUnassigned      = "パスワードに、使えない文字が入っています。別の文字にしてください"
	msgDisplayNameEmpty        = "表示名を入れてください"
	msgDisplayNameTooLong      = "表示名は 30 文字までにしてください"
	msgDisplayNameTooBig       = "表示名のデータが大きすぎます。絵文字や記号を減らしてください"
	msgDisplayNameTooManyMarks = "表示名に、記号を重ねすぎた文字があります"
	msgDisplayNameControl      = "表示名に、改行などの見えない文字や、空白に見える文字は使えません"
)

// ReservedLoginIDChannel は、登録で使えないユーザー ID（@channel と区別がつかなくなるため。Q-172）。
const ReservedLoginIDChannel = "channel"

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

// validateSignup は、登録の入力を直して確かめる。
// 間違いがいくつもあれば、全部を一度に返す（1 つ直すたびに次のエラーが出る、とならないように）。
func validateSignup(in SignupInput) (SignupInput, FieldErrors) {
	errs := FieldErrors{}
	clean := SignupInput{
		LoginID:     NormalizeLoginID(in.LoginID),
		Password:    NormalizePassword(in.Password),
		DisplayName: names.Clean(in.DisplayName),
	}

	if !ValidLoginID(clean.LoginID) {
		errs[FieldLoginID] = msgLoginIDFormat
	} else if clean.LoginID == ReservedLoginIDChannel {
		// @channel（チャンネルの全員宛て）と区別がつかなくなるので、登録では使わせない（F-01・Q-172）。
		// ログインは止めない（この決まりより前に登録した人が、入れなくならないように）。
		errs[FieldLoginID] = msgLoginIDReserved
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

	chars := names.CountChars(password)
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

// checkDisplayName は、表示名（前後の空白を取ったあと）が決まりに合わないときに、その理由を返す。
// 文字の確かめそのものは、ワークスペースの名前と同じ部品（names）を使う。ここでは、出す文だけを決める。
func checkDisplayName(name string) string {
	switch names.Check(name, displayNameMaxChars) {
	case names.OK:
		return ""
	case names.Empty:
		return msgDisplayNameEmpty
	case names.TooLong:
		return msgDisplayNameTooLong
	case names.TooBig:
		return msgDisplayNameTooBig
	case names.TooManyMarks:
		return msgDisplayNameTooManyMarks
	default:
		// names.Invisible と、あとから理由が足されたとき。通してしまわないように、断る側に入れる。
		return msgDisplayNameControl
	}
}

// isAssigned は、その番号が何かの文字として割り当てられているかを返す
// （Go の持っている Unicode の表にあるか）。
func isAssigned(r rune) bool {
	return unicode.In(r, unicode.L, unicode.M, unicode.N, unicode.P, unicode.S, unicode.Z, unicode.Cc, unicode.Cf, unicode.Co, unicode.Cs)
}

// CheckDisplayName は、表示名（names.Clean で直したあと）が決まりに合わないときに、画面に出す理由を返す
// （合えば空）。プロフィールの保存（F-03）も、登録（F-01）と同じ決まり・同じ文を使う。
func CheckDisplayName(name string) string {
	return checkDisplayName(name)
}

// ステータスの文（F-03）の決まり：0〜50 文字。文字の決まりは表示名と同じで、空でもよい。
const statusTextMaxChars = 50

// 断るときの文は、表示名の文の「表示名」を「ステータス」に替えたもの（F-03「ステータスの文」）。
const (
	msgStatusTextTooLong      = "ステータスは 50 文字までにしてください"
	msgStatusTextTooBig       = "ステータスのデータが大きすぎます。絵文字や記号を減らしてください"
	msgStatusTextTooManyMarks = "ステータスに、記号を重ねすぎた文字があります"
	msgStatusTextControl      = "ステータスに、改行などの見えない文字や、空白に見える文字は使えません"
)

// CheckStatusText は、ステータスの文（names.Clean で直したあと）が決まりに合わないときに、理由を返す（合えば空）。
func CheckStatusText(text string) string {
	if text == "" {
		// 空は「ステータスの文なし」。
		return ""
	}
	switch names.Check(text, statusTextMaxChars) {
	case names.OK:
		return ""
	case names.TooLong:
		return msgStatusTextTooLong
	case names.TooBig:
		return msgStatusTextTooBig
	case names.TooManyMarks:
		return msgStatusTextTooManyMarks
	default:
		// names.Invisible（見える文字がない・見えない文字が入っている）と、あとから足された理由。断る側に入れる。
		return msgStatusTextControl
	}
}
