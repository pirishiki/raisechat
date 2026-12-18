package bench

// 確かめる決まり：DB 設計書 7.3「作り方」・7.7「Seed」の行。
//   - plan のとおりに DB に入れる。表を空にしない（ほかのデータがあっても足すだけ）
//   - 返す Seeded に、人ごとの札（Token）。その札で認証が通る（auth.Service.Authenticate）
//   - 札の期限は製品の札の長さ＋7 日（測る間に期限の延長が起きない＝Authenticate が renewed を返さない）
//   - ワークスペース 1 つ・会話の通し番号（last_seq）と件数が合う・既読が通し番号を超えない
//
// テスト用の DB（testdb.URL）に、Custom の小さい形で入れる。ほかのパッケージのテストと同じ DB を同時に使うので、
// 表の全体の数ではなく、種まきで返った人（札から分かる番号）だけで数える。TRUNCATE・条件なしの DELETE はしない。
// 注意：この DB の名前は _test で終わる。Seed 自体は名前を見ない（名前の守りは bench の入り口の CheckName の仕事）。

import (
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testredis"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

var seedParams = auth.HashParams{MemoryKiB: 64, Time: 1, Threads: 1}

// tokensOf は、Seeded の中にある「Token」という名前の文字を全部集める（入れ子の並び・マップ・構造体の中も）。
func tokensOf(v reflect.Value, out *[]string) {
	for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return
		}
		v = v.Elem()
	}
	switch v.Kind() {
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			f := v.Field(i)
			if v.Type().Field(i).Name == "Token" && f.Kind() == reflect.String {
				*out = append(*out, f.String())
				continue
			}
			if v.Type().Field(i).IsExported() {
				tokensOf(f, out)
			}
		}
	case reflect.Slice, reflect.Array:
		for i := 0; i < v.Len(); i++ {
			tokensOf(v.Index(i), out)
		}
	case reflect.Map:
		for _, k := range v.MapKeys() {
			tokensOf(v.MapIndex(k), out)
		}
	}
}

func openSeedPool(t *testing.T) (*pgxpool.Pool, *auth.Service) {
	t.Helper()
	ctx := testwait.Context(t)
	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	rdb, prefix := testredis.New(t)
	svc, err := auth.NewService(pool, auth.NewFailureStore(rdb, prefix), seedParams, time.Now)
	if err != nil {
		t.Fatal(err)
	}
	return pool, svc
}

// existingUserIDs は、種まきの前から DB にいる人の番号（先頭から最大 200 人）。
func existingUserIDs(t *testing.T, pool *pgxpool.Pool) []int64 {
	t.Helper()
	rows, err := pool.Query(testwait.Context(t), `SELECT id FROM users ORDER BY id LIMIT 200`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	return ids
}

func TestSeed_Custom_InsertsAndTokensAuthenticate(t *testing.T) {
	pool, svc := openSeedPool(t)
	ctx := testwait.Context(t)

	// 7.7：表を空にしない。種まきの前にいた人・札・会話が、そのまま残る。
	beforeUsers := existingUserIDs(t, pool)
	var beforeSessions, beforeConvs int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions`).Scan(&beforeSessions); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM conversations`).Scan(&beforeConvs); err != nil {
		t.Fatal(err)
	}

	const people, bigMsgs, smallCh = 6, 12, 4
	plan := Plan(Custom{People: people, BigMessages: bigMsgs, SmallChannels: smallCh, SmallMaxMembers: 4, SmallMaxMessages: 5}, 11)
	seeded, err := Seed(ctx, pool, plan)
	if err != nil {
		t.Fatalf("Seed: %v", err)
	}

	// 札：人数ぶん・重ならない。
	var tokens []string
	tokensOf(reflect.ValueOf(seeded), &tokens)
	if len(tokens) != people {
		t.Fatalf("札の数 %d, 期待 %d（Seeded に Token がない・多すぎる）", len(tokens), people)
	}
	uniq := map[string]bool{}
	for _, tk := range tokens {
		if tk == "" || uniq[tk] {
			t.Fatalf("札が空か重なっている: %q", tk)
		}
		uniq[tk] = true
	}

	// 札で Authenticate が通る。人は全員別。期限の延長は起きない（製品の札の長さ＋7 日で入っている）。
	userIDs := map[int64]bool{}
	var ids []int64
	for _, tk := range tokens {
		u, renewed, err := svc.Authenticate(ctx, tk)
		if err != nil {
			t.Fatalf("札が通らない: %v", err)
		}
		if renewed != nil {
			t.Fatalf("測る間に期限の延長（1 時間に 1 回の書き）が起きてしまう：札の期限が製品の札の長さより先になっていない（renewed=%v）", *renewed)
		}
		if userIDs[u.ID] {
			t.Fatalf("同じ人に札が 2 つ: %d", u.ID)
		}
		userIDs[u.ID] = true
		ids = append(ids, u.ID)
	}
	// 同じ札をもう一度通しても同じ人（認証は読むだけ）。
	if u, _, err := svc.Authenticate(ctx, tokens[0]); err != nil || !userIDs[u.ID] {
		t.Fatalf("2 回目の認証: %v / %v", u, err)
	}
	// ちがう札は通らない。
	if _, _, err := svc.Authenticate(ctx, tokens[0]+"x"); err == nil {
		t.Fatal("ちがう札が通ってしまった")
	}

	// 前からあったデータが残っている。
	afterUsers := existingUserIDs(t, pool)
	have := map[int64]bool{}
	for _, id := range afterUsers {
		have[id] = true
	}
	for _, id := range beforeUsers {
		if !have[id] {
			t.Fatalf("種まきの前からいた人 %d が消えた（表を空にしてはいけない）", id)
		}
	}
	var afterSessions, afterConvs int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions`).Scan(&afterSessions); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM conversations`).Scan(&afterConvs); err != nil {
		t.Fatal(err)
	}
	// 同時に動くほかのテストが増やすことはあっても、減ることはない（足すだけ）。
	if afterSessions < beforeSessions+people || afterConvs < beforeConvs+1+smallCh {
		t.Fatalf("足されていない/減った: sessions %d→%d, conversations %d→%d", beforeSessions, afterSessions, beforeConvs, afterConvs)
	}

	// ワークスペースは 1 つ：全員が同じワークスペースの active なメンバー。
	var workspaces, members int
	if err := pool.QueryRow(ctx,
		`SELECT count(DISTINCT workspace_id), count(*) FROM workspace_members WHERE user_id = ANY($1) AND status = 'active'`,
		ids).Scan(&workspaces, &members); err != nil {
		t.Fatal(err)
	}
	if workspaces != 1 || members != people {
		t.Fatalf("ワークスペース %d 個・メンバー %d 件（期待 1 個・%d 件）", workspaces, members, people)
	}
	var wsID int64
	if err := pool.QueryRow(ctx, `SELECT workspace_id FROM workspace_members WHERE user_id = $1`, ids[0]).Scan(&wsID); err != nil {
		t.Fatal(err)
	}

	// チャンネルは、大きい 1 つ＋小さい smallCh 以上（#general が別に作られることもあるので「以上」）。
	var channels int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM conversations WHERE workspace_id = $1 AND kind = 'channel'`, wsID).Scan(&channels); err != nil {
		t.Fatal(err)
	}
	if channels < 1+smallCh {
		t.Fatalf("チャンネルが足りない: %d（期待 %d 以上）", channels, 1+smallCh)
	}

	// 全員が入る会話があり、本流のメッセージが BigMessages 件以上（返信は別）。
	var bigConv int64
	var bigMain int
	err = pool.QueryRow(ctx, `
		SELECT c.id, (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.parent_id IS NULL)
		  FROM conversations c
		 WHERE c.workspace_id = $1 AND c.kind = 'channel'
		   AND (SELECT count(*) FROM conversation_members cm WHERE cm.conversation_id = c.id) = $2
		 ORDER BY 2 DESC LIMIT 1`, wsID, people).Scan(&bigConv, &bigMain)
	if err != nil {
		t.Fatalf("全員が入る大きいチャンネルが見つからない: %v", err)
	}
	if bigMain < bigMsgs {
		t.Fatalf("大きいチャンネルの本流のメッセージ %d 件（期待 %d 以上）", bigMain, bigMsgs)
	}

	// 通し番号：どの会話も last_seq とメッセージ数が合い、seq は 1..last_seq が 1 つずつ。既読は通し番号を超えない。
	rows, err := pool.Query(ctx, `
		SELECT c.id, c.last_seq,
		       (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id),
		       (SELECT count(DISTINCT m.seq) FROM messages m WHERE m.conversation_id = c.id),
		       (SELECT coalesce(max(m.seq), 0) FROM messages m WHERE m.conversation_id = c.id),
		       (SELECT coalesce(max(cm.last_read_seq), 0) FROM conversation_members cm WHERE cm.conversation_id = c.id)
		  FROM conversations c WHERE c.workspace_id = $1`, wsID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, lastSeq, cnt, distinct, maxSeq, maxRead int64
		if err := rows.Scan(&id, &lastSeq, &cnt, &distinct, &maxSeq, &maxRead); err != nil {
			t.Fatal(err)
		}
		if lastSeq != cnt || distinct != cnt || maxSeq != lastSeq {
			t.Errorf("会話 %d の通し番号が崩れている: last_seq=%d 件数=%d 別々の seq=%d 最大 seq=%d", id, lastSeq, cnt, distinct, maxSeq)
		}
		if maxRead > lastSeq {
			t.Errorf("会話 %d の既読 %d が通し番号 %d を超えている", id, maxRead, lastSeq)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
}

// 小さい形の別の組み合わせでも通る：小さいチャンネル 0 個・大きいチャンネル 0 件・人 2 人。
func TestSeed_Custom_EdgeShapes(t *testing.T) {
	pool, svc := openSeedPool(t)
	ctx := testwait.Context(t)
	shapes := []Custom{
		{People: 2, BigMessages: 0, SmallChannels: 0, SmallMaxMembers: 2, SmallMaxMessages: 0},
		{People: 2, BigMessages: 1, SmallChannels: 3, SmallMaxMembers: 20, SmallMaxMessages: 0},
		{People: 3, BigMessages: 5, SmallChannels: 2, SmallMaxMembers: 3, SmallMaxMessages: 4},
	}
	for i, sh := range shapes {
		seeded, err := Seed(ctx, pool, Plan(sh, int64(100+i)))
		if err != nil {
			t.Fatalf("形 %d (%+v): %v", i, sh, err)
		}
		var tokens []string
		tokensOf(reflect.ValueOf(seeded), &tokens)
		if len(tokens) != sh.People {
			t.Fatalf("形 %d: 札 %d 枚, 期待 %d", i, len(tokens), sh.People)
		}
		sort.Strings(tokens)
		for _, tk := range tokens {
			if _, _, err := svc.Authenticate(ctx, tk); err != nil {
				t.Fatalf("形 %d: 札が通らない: %v", i, err)
			}
		}
	}
}

// 同じ plan を 2 回続けて入れても、1 回目の人・札を壊さない（2 回目は成功してもエラーでもよいが、1 回目は通り続ける）。
func TestSeed_SecondCall_DoesNotBreakFirst(t *testing.T) {
	pool, svc := openSeedPool(t)
	ctx := testwait.Context(t)
	plan := Plan(Custom{People: 3, BigMessages: 2, SmallChannels: 1, SmallMaxMembers: 3, SmallMaxMessages: 1}, 21)
	first, err := Seed(ctx, pool, plan)
	if err != nil {
		t.Fatalf("1 回目: %v", err)
	}
	var tokens []string
	tokensOf(reflect.ValueOf(first), &tokens)
	_, _ = Seed(ctx, pool, plan) // 2 回目：結果は問わない（人の ID が重なってエラーでも、足して成功でもよい）
	for _, tk := range tokens {
		if _, _, err := svc.Authenticate(ctx, tk); err != nil {
			t.Fatalf("2 回目の種まきのあとで 1 回目の札が通らない: %v", err)
		}
	}
}

// ctx が先に終わっているとき：エラーで返り、panic しない（途中で止まっても、足した分は消さない＝残るだけ）。
func TestSeed_CanceledContext_ReturnsError(t *testing.T) {
	pool, _ := openSeedPool(t)
	ctx, cancel := cancelledContext(t)
	cancel()
	_, err := Seed(ctx, pool, Plan(Custom{People: 3, BigMessages: 2, SmallChannels: 1, SmallMaxMembers: 3, SmallMaxMessages: 1}, 31))
	if err == nil {
		t.Fatal("ctx が終わっているのにエラーにならない")
	}
}
