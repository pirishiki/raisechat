package db

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io/fs"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pressly/goose/v3"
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

// 00010（メッセージの編集・削除）：今ある行の sent_body_sha256 を、今の本文から作る・戻せる・もう一度上げられる（Q-98）。
// 上げ下げは、ほかのテストが使う public の表に触れないよう、専用のスキーマ（表の置き場）の中だけで行う。
func TestMigrate00010BackfillAndRollback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	admin, err := Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()

	// 拡張（pg_bigm）は、先に public に置いておく。
	// まだない新しい DB でこのテストが最初に動くと、00001 の CREATE EXTENSION が、探す場所の先頭＝専用スキーマに拡張を作る。
	// すると最後の DROP SCHEMA ... CASCADE が拡張ごと消し、並んで動くほかのテストが public に作った索引まで巻きこむ。
	if _, err := admin.Exec(ctx, "CREATE EXTENSION IF NOT EXISTS pg_bigm SCHEMA public"); err != nil {
		t.Fatal(err)
	}

	// 専用のスキーマ。名前は一時的なもので、最後に必ず消す。
	const schema = "mig00010_test"
	if _, err := admin.Exec(ctx, "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	defer func() {
		// ctx が切れていても消せるよう、新しい ctx を使う。
		_, _ = admin.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
	}()

	// この接続は、専用スキーマを先頭に探す（表も goose の記録表も、ここにできる）。
	// 拡張（pg_bigm）の関数は public にあるので、public も後ろに残す。
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema + ",public"
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	files, err := fs.Sub(migrationFiles, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	sqlDB := stdlib.OpenDBFromPool(pool)
	defer closeQuietly(sqlDB)
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, files)
	if err != nil {
		t.Fatal(err)
	}

	// 00009 まで（00010 の前の形）。
	if _, err := provider.UpTo(ctx, 9); err != nil {
		t.Fatalf("00009 まで上げられません: %v", err)
	}
	if hasColumn(ctx, t, pool, schema, "messages", "sent_body_sha256") {
		t.Fatal("00009 の時点で sent_body_sha256 がもうある")
	}

	// 00010 より前の形のまま、行を入れる。日本語・絵文字・改行・空白・1 文字・長い文・消した行（空の本文）。
	bodies := []string{
		"明日の文化祭の準備、集合は何時？",
		"絵文字 😀👨‍👩‍👧 と 𠮷野家（4 バイトの漢字）",
		"1 行目\n2 行目\r\n3 行目\n",
		"  前後に空白  ",
		"a",
		"長い文" + string(bytes.Repeat([]byte("あ"), 3999)),
		"", // 消したメッセージの本文は空（F-13「削除のあと」）
	}
	var userID, convID int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO users (login_id, password_hash, display_name) VALUES ('mig00010', 'x', 'a') RETURNING id`).Scan(&userID); err != nil {
		t.Fatal(err)
	}
	var wsID int64
	if err := pool.QueryRow(ctx,
		`INSERT INTO workspaces (name, owner_id, created_by, client_key) VALUES ('w', $1, $1, 'mig00010-workspace-key') RETURNING id`, userID).Scan(&wsID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx,
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', 'c', false) RETURNING id`, wsID).Scan(&convID); err != nil {
		t.Fatal(err)
	}
	ids := make([]int64, len(bodies))
	for i, b := range bodies {
		deleted := "NULL"
		if b == "" {
			deleted = "now()"
		}
		if err := pool.QueryRow(ctx,
			`INSERT INTO messages (conversation_id, seq, user_id, body, client_key, deleted_at)
			 VALUES ($1, $2, $3, $4, $5, `+deleted+`) RETURNING id`,
			convID, i+1, userID, b, "mig00010-message-key-"+string(rune('a'+i))).Scan(&ids[i]); err != nil {
			t.Fatalf("%d 行目（%q）を入れられません: %v", i, b, err)
		}
	}

	// 指紋が、Go の sha256 と同じか（バイトまで）を確かめる。
	checkHashes := func(label string) {
		t.Helper()
		for i, b := range bodies {
			want := sha256.Sum256([]byte(b))
			var got []byte
			if err := pool.QueryRow(ctx, `SELECT sent_body_sha256 FROM messages WHERE id = $1`, ids[i]).Scan(&got); err != nil {
				t.Fatalf("%s: %d 行目の指紋を読めません: %v", label, i, err)
			}
			if !bytes.Equal(got, want[:]) {
				t.Errorf("%s: %d 行目（%q）の指紋 = %x、Go の sha256 は %x", label, i, b, got, want)
			}
			var seq int64
			if err := pool.QueryRow(ctx, `SELECT change_seq FROM messages WHERE id = $1`, ids[i]).Scan(&seq); err != nil || seq != 0 {
				t.Errorf("%s: %d 行目の change_seq = %d（%v）、ほしいのは 0", label, i, seq, err)
			}
		}
		var last int64
		if err := pool.QueryRow(ctx, `SELECT last_change FROM conversations WHERE id = $1`, convID).Scan(&last); err != nil || last != 0 {
			t.Errorf("%s: last_change = %d（%v）、ほしいのは 0", label, last, err)
		}
	}

	// 00010 に上げる。
	if _, err := provider.UpTo(ctx, 10); err != nil {
		t.Fatalf("00010 に上げられません: %v", err)
	}
	checkHashes("上げたあと")

	// 00010 を戻す：列が全部なくなり、行は残る。
	if _, err := provider.Down(ctx); err != nil {
		t.Fatalf("00010 を戻せません: %v", err)
	}
	for _, c := range [][2]string{{"messages", "sent_body_sha256"}, {"messages", "change_seq"}, {"conversations", "last_change"}} {
		if hasColumn(ctx, t, pool, schema, c[0], c[1]) {
			t.Errorf("戻したのに %s.%s が残っている", c[0], c[1])
		}
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages`).Scan(&n); err != nil || n != len(bodies) {
		t.Errorf("戻したあとのメッセージ = %d 行（%v）、ほしいのは %d", n, err, len(bodies))
	}

	// もう一度上げる：同じ結果になる。
	if _, err := provider.UpTo(ctx, 10); err != nil {
		t.Fatalf("もう一度 00010 に上げられません: %v", err)
	}
	checkHashes("上げ直したあと")
}

// hasColumn は、そのスキーマの表に、その列があるかを返す。
func hasColumn(ctx context.Context, t *testing.T, pool *pgxpool.Pool, schema, table, column string) bool {
	t.Helper()
	var n int
	if err := pool.QueryRow(ctx,
		`SELECT count(*) FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
		schema, table, column).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n > 0
}
