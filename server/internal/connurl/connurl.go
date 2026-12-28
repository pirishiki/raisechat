// Package connurl は、DB・Redis・置き場のつなぎ先（〜://利用者:パスワード@場所/…）の書きまちがいを、
// 中身を記録に出さずに断るための決まりを持つ。
package connurl

import (
	"fmt"
	"strings"
)

// Ambiguous は、パスワードの記号がそのまま書かれていて、どこまでがパスワードか分からない形かを返す。
// 「@」「/」「?」「#」をそのまま書くと、パスワードの一部が場所や名前として読まれ、つなげないたびに記録に出てしまう。
// 正しい形なら、「@」は多くて 1 つで、最初の「/」「?」「#」より前にある。
func Ambiguous(raw string) bool {
	_, rest, ok := strings.Cut(raw, "://")
	if !ok {
		return false
	}
	place := rest
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		place = rest[:i]
	}
	n := strings.Count(rest, "@")
	return n > 1 || n != strings.Count(place, "@")
}

// Unreadable は、つなぎ先が読めない時の失敗。部品の失敗の文は、つなぎ先の一部（パスワード）をふくむことがあるので、
// 受け取らず、直し方だけを書く。name は環境変数の名前、shape は正しい形。
func Unreadable(name, shape string) error {
	return fmt.Errorf("環境変数 %s が読めません。%s の形にしてください（パスワードの中の記号は、@ なら %%40、%% なら %%25 のように書きます。秘密をふくむので、書いてあった値はここに出しません）", name, shape)
}
