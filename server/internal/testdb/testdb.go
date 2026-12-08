// Package testdb は、テスト用の DB のつなぎ先を、安全を確かめてから渡す。
// テストからだけ使う。
package testdb

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
)

// URL は、テスト用の DB のつなぎ先を返す。
// 手元でふつうに使う DB（DATABASE_URL）とは別の名前にしてある。
// テストが、使っている DB をまちがって書きかえないようにするため。
func URL(t testing.TB) string {
	t.Helper()
	databaseURL := os.Getenv("RAISECHAT_TEST_DATABASE_URL")
	if databaseURL == "" {
		// CI では、DB のテストが黙って飛ばされて「全部通った」ように見えるのを防ぐ。
		if os.Getenv("CI") != "" {
			t.Fatal("CI なのに RAISECHAT_TEST_DATABASE_URL がありません")
		}
		t.Skip("RAISECHAT_TEST_DATABASE_URL がないので、DB を使うテストを飛ばします")
	}
	// まちがって、ふだんの DB のつなぎ先を入れてしまったときに止める。
	// テスト用の DB は、名前が _test で終わるものだけにする。
	if err := CheckName(databaseURL); err != nil {
		t.Fatal(err)
	}
	return databaseURL
}

// CheckName は、つなぎ先の DB の名前が _test で終わるかを確かめる。
func CheckName(databaseURL string) error {
	u, err := url.Parse(databaseURL)
	if err != nil {
		return fmt.Errorf("RAISECHAT_TEST_DATABASE_URL を読めません: %w", err)
	}
	name := strings.TrimPrefix(u.Path, "/")
	if !strings.HasSuffix(name, "_test") {
		return fmt.Errorf("RAISECHAT_TEST_DATABASE_URL の DB の名前 %q が _test で終わっていません（ふだんの DB をテストで書きかえないための確かめ）", name)
	}
	return nil
}
