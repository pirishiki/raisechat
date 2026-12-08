package auth

import (
	_ "embed"
	"strings"
	"sync"
)

// よく使われるパスワードの一覧（8 文字以上のものだけ。7 文字以下は長さの決まりで断るので入れていない）。
// 元は SecLists の 10k-most-common.txt。利用条件は weak_passwords.LICENSE.txt にある。
//
//go:embed weak_passwords.txt
var weakPasswordsText string

// 一覧を、探しやすい形（集合）にしたもの。最初に使うときに 1 回だけ作る。
var weakPasswords = sync.OnceValue(func() map[string]struct{} {
	set := make(map[string]struct{})
	for _, line := range strings.Split(weakPasswordsText, "\n") {
		// Windows で取り出すと行の終わりに \r が付くことがあるので、取る。
		if word := strings.TrimSpace(line); word != "" {
			set[word] = struct{}{}
		}
	}
	return set
})

// isWeakPassword は、よく使われるパスワードかどうかを返す。
// 大文字と小文字は区別しない（Password1 も password1 と同じに扱う）。
func isWeakPassword(password string) bool {
	_, found := weakPasswords()[strings.ToLower(password)]
	return found
}
