package db

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io/fs"
	"strings"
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

	// 日本語の部分一致が、2 文字でも 1 文字でも正しく当たる（DB 設計書の V-01・「検索」）。
	// 探す言葉の中の \ と % と _ は、「何にでも当たる記号」ではなく、ただの文字として扱う。
	// 逃がす順番が大事：先に \ を \\ にしてから % と _ を逃がす（逆にすると、足した \ をもう一度逃がしてしまう）。
	tests := []struct {
		body string
		word string
		want bool
	}{
		{searchBody, "集合", true},
		{searchBody, "祭", true},
		{searchBody, "100%", true},
		{searchBody, "解散", false},
		{searchBody, "%", true},
		{searchBody, "_", false},
		// 英字は、大文字と小文字を区別しない（本文も言葉も小文字に直して比べる）。
		{searchBody, "ok", true},
		{searchBody, "OK", true},
		// \ もただの文字。逃がさないと、「\%」が「% という文字」の意味に変わってしまう。
		{`C:\temp\%`, `\%`, true},
		{`C:\temp\%`, `\`, true},
		{searchBody, `\`, false},
		{`a_b`, `_`, true},
		{`axb`, `a_b`, false},
	}
	for _, tt := range tests {
		var got bool
		if err := pool.QueryRow(ctx, "SELECT "+likeContainsSQL("lower($1::text)", "$2::text"), tt.body, tt.word).Scan(&got); err != nil {
			t.Fatalf("%q の検索に失敗: %v", tt.word, err)
		}
		if got != tt.want {
			t.Errorf("%q を %q で探した結果 = %v、ほしいのは %v", tt.body, tt.word, got, tt.want)
		}
	}
}

// 検索のテストに使う本文。
const searchBody = "明日の文化祭の準備、集合は何時？ 出席は 100% です OK"

// likeContainsSQL は、「本文（target）に、探す言葉（word）がそのまま入っているか」を確かめる SQL の式を作る。
// 探す言葉は小文字に直し、\ % _ をただの文字にして、前後に % を付ける。DB 設計書の「検索」の決まりをそのまま SQL にしたもの。
// 逃がしの文字（ESCAPE '\'）をはっきり書き、ほかの条件（AND など）と並べてもくずれないよう全体を括弧で包む。
//
// target と word には、SQL の穴（$1 など）か列の名前だけを渡す。入力した言葉そのものを渡さない（SQL として読まれてしまう）。
// 言葉は、穴に入れて別に送る。
// これはテストの中の関数で、本物のコードからは使えない。検索を作るかたまり 16 で本物のコードに移し、テストと共有する
// （同じ決まりを 2 か所に書いて、ずれないようにするため）。
func likeContainsSQL(target, word string) string {
	return `(` + target + ` LIKE '%' || replace(replace(replace(lower(` + word + `), '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\')`
}

// 検索の拡張は pg_trgm だけで、索引は pg_trgm で作られ、DB の文字の設定が日本語を索引に入れられる（V-01・要件定義書の Q-197）。
// 前の形（pg_bigm）が残っていないことも確かめる（00016 の入れ替え）。
func TestSearchIndexUsesTrgm(t *testing.T) {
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

	var trgm, bigm int
	if err := pool.QueryRow(ctx,
		`SELECT count(*) FILTER (WHERE extname = 'pg_trgm'), count(*) FILTER (WHERE extname = 'pg_bigm') FROM pg_extension`).Scan(&trgm, &bigm); err != nil {
		t.Fatal(err)
	}
	if trgm != 1 || bigm != 0 {
		t.Errorf("拡張：pg_trgm = %d 個、pg_bigm = %d 個。ほしいのは 1 個と 0 個", trgm, bigm)
	}

	var defs []string
	rows, err := pool.Query(ctx, `SELECT indexname || ' ' || indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'messages' AND indexdef LIKE '% USING gin %'`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var d string
		if err := rows.Scan(&d); err != nil {
			t.Fatal(err)
		}
		defs = append(defs, d)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(defs) != 1 || !strings.HasPrefix(defs[0], "messages_body_trgm_idx ") || !strings.Contains(defs[0], "gin_trgm_ops") {
		t.Fatalf("messages の検索の索引 = %q、ほしいのは messages_body_trgm_idx（gin_trgm_ops）の 1 つだけ", defs)
	}

	// 日本語が索引に入る文字の設定か：pg_trgm は、DB の文字の設定（ロケール）が「文字」と見なすものだけで 3 文字の組を作る。
	// ロケール C では日本語から組が 1 つもできず、検索は毎回全部の本文を読む（結果は正しいが遅い。V-01）。
	// 計画（EXPLAIN）では見分けられない（C でも「索引で全部を拾ってから確かめ直す」形になる）ので、組ができるかを直接見る。
	var grams int
	if err := pool.QueryRow(ctx, `SELECT cardinality(show_trgm(lower('東京タワー')))`).Scan(&grams); err != nil {
		t.Fatal(err)
	}
	if grams == 0 {
		var ctype string
		_ = pool.QueryRow(ctx, `SELECT datctype FROM pg_database WHERE datname = current_database()`).Scan(&ctype)
		t.Errorf("日本語から 3 文字の組ができません（この DB の文字の設定 = %q）。C.UTF-8 か en_US.UTF-8 などで作り直してください", ctype)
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

	// 拡張（pg_trgm）は、先に public に置いておく。
	// まだない新しい DB でこのテストが最初に動くと、00001 の CREATE EXTENSION が、探す場所の先頭＝専用スキーマに拡張を作る。
	// すると最後の DROP SCHEMA ... CASCADE が拡張ごと消し、並んで動くほかのテストが public に作った索引まで巻きこむ。
	// 置くのは、ほかのテストと同じ Migrate で（public の表を全部作る）。Migrate は DB の鍵で 1 つずつ動くので、
	// まっさらな DB で、ほかのパッケージのテストの Migrate と同時に拡張を作って「同じ名前がもうある」でぶつかることがない
	// （CREATE EXTENSION IF NOT EXISTS は、同時に 2 つ動くと片方が失敗しうる）。
	if err := Migrate(ctx, admin); err != nil {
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
	// 拡張（pg_trgm）の部品は public にあるので、public も後ろに残す。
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
