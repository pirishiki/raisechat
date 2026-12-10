package db

import (
	"context"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testdb"
)

func TestMigrate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := Open(ctx, testdb.URL(t))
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

// DB の決まり（D-03）：プログラムの確かめをすり抜けても、DB が止める。
func TestAuthTableConstraints(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if err := Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}

	// 入れたものを残さないよう、最後に全部取り消す。
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	bad := []struct {
		name string
		sql  string
	}{
		{"大文字の ID", "INSERT INTO users (login_id, password_hash, display_name) VALUES ('Taro', 'x', 'a')"},
		{"2 文字の ID", "INSERT INTO users (login_id, password_hash, display_name) VALUES ('ab', 'x', 'a')"},
		{"空の表示名", "INSERT INTO users (login_id, password_hash, display_name) VALUES ('dbtest_ok_1', 'x', '')"},
		// ログインを間違えた回数の表は、なくした（Redis に移した。要件定義書の Q-52）。
		{"なくした表 login_failures", "INSERT INTO login_failures (login_id, fail_count, last_failed_at) VALUES ('dbtest_ok_2', 0, now())"},
		{"いないユーザーの札", "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('dbtest', -1, now())"},
	}
	for _, tt := range bad {
		// 失敗した文のあとも同じトランザクションを使えるよう、文ごとに区切り（セーブポイント）を作る。
		sp, err := tx.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sp.Exec(ctx, tt.sql); err == nil {
			t.Errorf("%s が入ってしまいました", tt.name)
		}
		_ = sp.Rollback(ctx)
	}

	// 同じ ID は 2 つ入らない。
	const insert = "INSERT INTO users (login_id, password_hash, display_name) VALUES ('dbtest_dup', 'x', 'a')"
	if _, err := tx.Exec(ctx, insert); err != nil {
		t.Fatalf("1 つ目が入りません: %v", err)
	}
	if _, err := tx.Exec(ctx, insert); err == nil {
		t.Error("同じ ID が 2 つ入ってしまいました")
	}
}
