package db

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// testDatabaseURL は、テスト用の DB のつなぎ先を返す。
// 手元でふつうに使う DB（DATABASE_URL）とは別の名前にしてある。
// テストが、使っている DB をまちがって書きかえないようにするため。
func testDatabaseURL(t *testing.T) string {
	t.Helper()
	url := os.Getenv("RAISECHAT_TEST_DATABASE_URL")
	if url == "" {
		// CI では、DB のテストが黙って飛ばされて「全部通った」ように見えるのを防ぐ。
		if os.Getenv("CI") != "" {
			t.Fatal("CI なのに RAISECHAT_TEST_DATABASE_URL がありません")
		}
		t.Skip("RAISECHAT_TEST_DATABASE_URL がないので、DB を使うテストを飛ばします")
	}
	// まちがって、ふだんの DB のつなぎ先を入れてしまったときに止める。
	// テスト用の DB は、名前が _test で終わるものだけにする。
	if err := checkTestDatabaseName(url); err != nil {
		t.Fatal(err)
	}
	return url
}

// checkTestDatabaseName は、つなぎ先の DB の名前が _test で終わるかを確かめる。
func checkTestDatabaseName(databaseURL string) error {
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

func TestCheckTestDatabaseName(t *testing.T) {
	tests := []struct {
		url    string
		wantOK bool
	}{
		{"postgres://u:p@127.0.0.1:5434/raisechat_test", true},
		{"postgres://u:p@127.0.0.1:5434/raisechat_test?sslmode=disable", true},
		{"postgres://u:p@127.0.0.1:5434/raisechat", false},
		{"postgres://u:p@127.0.0.1:5434/", false},
		{"postgres://u:p@127.0.0.1:5434/raisechat?options=_test", false},
	}
	for _, tt := range tests {
		err := checkTestDatabaseName(tt.url)
		if (err == nil) != tt.wantOK {
			t.Errorf("%s: err = %v、通るはず = %v", tt.url, err, tt.wantOK)
		}
	}
}

func TestMigrate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := Open(ctx, testDatabaseURL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	// 2 回動かしても失敗しない（サーバーは起動のたびに動かすため）。
	for i := 1; i <= 2; i++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatalf("%d 回目のマイグレーションに失敗: %v", i, err)
		}
	}

	// 日本語の部分一致が、2 文字でも 1 文字でも正しく当たる（DB 設計書の V-01）。
	// likequery は pg_bigm の関数で、入力の % や _ を「ただの文字」として扱う形に直す。
	tests := []struct {
		word string
		want bool
	}{
		{"集合", true},
		{"祭", true},
		{"100%", true},
		{"解散", false},
		{"%", true},
		{"_", false},
	}
	const body = "明日の文化祭の準備、集合は何時？ 出席は 100% です"
	for _, tt := range tests {
		var got bool
		if err := pool.QueryRow(ctx, "SELECT $1::text LIKE likequery($2::text)", body, tt.word).Scan(&got); err != nil {
			t.Fatalf("%q の検索に失敗: %v", tt.word, err)
		}
		if got != tt.want {
			t.Errorf("%q で探した結果 = %v、ほしいのは %v", tt.word, got, tt.want)
		}
	}
}
