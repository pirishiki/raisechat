package db

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 00020（保存前のアバターを 1 人がいくつも持てる）を、行が入った DB で、上げる → 戻す → もう一度上げる。
// 戻すと、使える行は、あとから選んだ 1 つだけになる。消した行の名前は、消す待ち行列に入る（ファイルだけが残らない）。
func TestMigration00020(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	const schema = "mig00020_test"
	pool, provider := migrationSchema(ctx, t, schema)

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	strs := func(sql string) []string {
		t.Helper()
		rows, err := pool.Query(ctx, sql)
		if err != nil {
			t.Fatal(err)
		}
		out, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	want := func(what, sql string, want ...string) {
		t.Helper()
		if got := strs(sql); !slices.Equal(got, want) {
			t.Errorf("%s = %v、ほしいのは %v", what, got, want)
		}
	}
	const keys, queue = `SELECT object_key FROM avatar_uploads ORDER BY object_key`, `SELECT object_key FROM file_deletions ORDER BY object_key`

	if _, err := provider.UpTo(ctx, 19); err != nil {
		t.Fatal(err)
	}
	for i := range 3 {
		exec(`INSERT INTO users (id, login_id, password_hash, display_name) OVERRIDING SYSTEM VALUE VALUES ($1, $2, 'x', 'x')`, i+1, fmt.Sprintf("mig20%d", i+1))
	}
	put := func(user int, key string, ready bool) error {
		_, err := pool.Exec(ctx, `INSERT INTO avatar_uploads (user_id, object_key, content_type, ready) VALUES ($1, $2, 'image/png', $3)`, user, key, ready)
		return err
	}
	must := func(user int, key string, ready bool) {
		t.Helper()
		if err := put(user, key, ready); err != nil {
			t.Fatal(err)
		}
	}

	// 上げる前の形：使える行は 1 人 1 つ。
	must(1, "a1", true)
	if put(1, "a2", true) == nil {
		t.Fatal("00019 の時点で、もう 2 つ目が入る")
	}
	if _, err := provider.UpTo(ctx, 20); err != nil {
		t.Fatal(err)
	}
	want("上げたあとの行", keys, "a1")
	must(1, "a2", true)
	must(1, "a3", true)
	must(1, "a4", false)                                                                                                                 // 入れかけ（番号が大きい）
	exec(`INSERT INTO avatar_uploads (id, user_id, object_key, content_type) OVERRIDING SYSTEM VALUE VALUES (-1, 1, 'a0', 'image/png')`) // 入れかけ（番号が小さい）
	exec(`UPDATE users SET avatar_key = 'saved', avatar_content_type = 'image/png', avatar_upload_id = -2 WHERE id = 1`)                 // 保存ずみのアバター
	must(2, "b1", true)                                                                                                                  // 1 つだけの人
	must(3, "c1", false)                                                                                                                 // 入れかけだけの人

	if _, err := provider.Down(ctx); err != nil {
		t.Fatalf("戻せません: %v", err)
	}
	want("戻したあとの行", keys, "a0", "a3", "a4", "b1", "c1")
	want("戻したあとの、保存ずみのアバター", `SELECT avatar_key FROM users WHERE id = 1`, "saved")
	want("消す待ち行列", queue, "a1", "a2")
	if put(1, "a5", true) == nil {
		t.Error("戻したのに、使える行が 2 つ持てる")
	}

	if _, err := provider.UpTo(ctx, 20); err != nil {
		t.Fatalf("もう一度上げられません: %v", err)
	}
	must(1, "a5", true)
	want("上げ直したあとの行", keys, "a0", "a3", "a4", "a5", "b1", "c1")

	// サーバーが動いたまま戻す：行が入り続けていても、減らす文と索引の間に入りこまれず、成功する（LOCK TABLE）。
	stop := make(chan struct{})
	done := make(chan int)
	go func() {
		n := 0
		defer func() { done <- n }()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			if put(2, fmt.Sprintf("live-%06d", i), true) == nil {
				n++
			}
		}
	}()
	for ok := false; !ok; time.Sleep(time.Millisecond) { // 入り始めるのを待つ
		if err := pool.QueryRow(ctx, `SELECT count(*) > 20 FROM avatar_uploads WHERE user_id = 2`).Scan(&ok); err != nil {
			t.Fatal(err)
		}
	}
	_, err := provider.Down(ctx)
	close(stop)
	if n := <-done; err != nil {
		t.Errorf("行が入り続けている間に戻せません（%d 行入った）: %v", n, err)
	}
	want("使える行が 2 つ以上ある人", `SELECT user_id::text FROM avatar_uploads WHERE ready GROUP BY user_id HAVING count(*) > 1`)

	// 保存の途中（先に選んだ画像の行に鍵をかけ、これから消す）と重なっても、互いに待ち合って止まらない：保存が先に終わり、戻すのはそのあと。
	if _, err := provider.UpTo(ctx, 20); err != nil {
		t.Fatal(err)
	}
	must(3, "c2", true)
	must(3, "c3", true)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx, "SELECT 1 FROM avatar_uploads WHERE object_key = 'c2' FOR UPDATE"); err != nil {
		t.Fatal(err)
	}
	down := make(chan error, 1)
	go func() { _, err := provider.Down(ctx); down <- err }()
	// 戻す側が、この保存を待ち始めるのを待つ。
	var pid int32
	if err := tx.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pid); err != nil {
		t.Fatal(err)
	}
	for ok := false; !ok; time.Sleep(time.Millisecond) {
		if err := pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))", pid).Scan(&ok); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.Exec(ctx, "DELETE FROM avatar_uploads WHERE user_id = 3 AND ready"); err != nil {
		t.Errorf("途中の保存が失敗した: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Errorf("途中の保存を確定できない: %v", err)
	}
	if err := <-down; err != nil {
		t.Errorf("保存の途中と重なると、戻せない: %v", err)
	}
	want("戻したあとの、保存した人の行", "SELECT object_key FROM avatar_uploads WHERE user_id = 3 ORDER BY 1", "c1")

	// 戻す間は、選ぶ・保存が待つ。1 人が 1 日にためられる最大（780 個）を 10 人がためていても、画面の時間切れ（20 秒）より短く終わる。
	if _, err := provider.UpTo(ctx, 20); err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO users (id, login_id, password_hash, display_name) OVERRIDING SYSTEM VALUE SELECT 100 + n, 'mig20many' || n, 'x', 'x' FROM generate_series(1, 10) n`)
	exec(`INSERT INTO avatar_uploads (user_id, object_key, content_type, ready) SELECT 100 + 1 + n % 10, 'many-' || n, 'image/png', true FROM generate_series(1, 7800) n`)
	start := time.Now()
	if _, err := provider.Down(ctx); err != nil {
		t.Fatal(err)
	}
	took := time.Since(start)
	t.Logf("7,800 行を戻すのに %v", took)
	if took > 20*time.Second {
		t.Errorf("戻すのに %v かかった（その間、選ぶ・保存が時間切れになる）", took)
	}
}
