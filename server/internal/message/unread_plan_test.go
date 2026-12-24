package message

// 未読の読みを 1 回だけの計算にしたこと（L-91）の、計画の側の確かめ（場面の一覧の表 3・T9）。
// 人 13 × データ 4 の全部で、中身（素直に数えた答えと同じか）・計算の回数・計画の使い回し・索引を見る。
// 共有のテスト用の DB の統計は、ほかのテストで変わるので使わず、この接続だけに見える一時表に決まったデータを作る。

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	upSpaces   = 60
	upChannels = 480 // ワークスペースごとに 8 つ
	upDMs      = 60  // ワークスペースごとに 1 つ
)

// upPeople は、表 3 の行。番号は利用者の番号。
var upPeople = []struct {
	name string
	id   int64
}{
	{"人1", 1}, {"人2", 2}, {"人3", 3}, {"人4a", 4}, {"人4b", 5}, {"人5", 6}, {"人6", 7},
	{"人7", 8}, {"人8", 9}, {"人9", 10}, {"人10", 11}, {"人11", 12}, {"人12", 13},
}

type upData struct {
	name             string
	messages         int    // 本流の発言
	conv             string // 発言 g の会話の番号
	mention          string // 宛先の人
	replies          int    // 1 つの長いスレッドの返信
	mine             int    // 人12 の返信
	analyze, indexed bool
	early            bool   // 空のときに一度だけ統計を取る（古い統計）
	schema           string // 空なら一時表。並列の計画・たくさんの接続を見るときは、自分だけのスキーマ
}

var upDatas = []upData{
	{"かたよりなし", 24000, `1 + g % 480`, `1 + (g / 2) % 40`, 40, 600, true, true, false, ""},
	{"ゆるい", 24000, `1 + floor(480 * power((g % 4800) / 4800.0, 3))::int`, `1 + floor(40 * power(((g / 2) % 1000) / 1000.0, 3))::int`, 600, 2000, true, true, false, ""},
	{"極端", 24000, `CASE WHEN g % 10 < 8 THEN 1 ELSE 1 + (g / 10) % 480 END`, `CASE WHEN g % 40 = 0 THEN 1 + (g / 40) % 40 ELSE 7 END`, 4000, 4000, true, true, false, ""},
	{"小さい表・統計なし", 1500, `1 + g % 480`, `1 + (g / 2) % 40`, 130, 60, false, false, false, ""},
}

type upWorld struct {
	pool *pgxpool.Pool
	tr   *crTracer
	svc  *Service
	d    upData
}

func (w *upWorld) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := w.pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
}

func upOpen(t *testing.T, d upData) *upWorld {
	t.Helper()
	w := &upWorld{tr: &crTracer{}, d: d}
	kind := `TEMP TABLE `
	home := "pg_temp"
	w.pool = crPool(t, func(cfg *pgxpool.Config) {
		cfg.MaxConns, cfg.ConnConfig.Tracer = 1, w.tr
		if d.schema != "" {
			cfg.MaxConns, cfg.ConnConfig.Tracer = 10, nil // 本番と同じ 10 本
			cfg.ConnConfig.RuntimeParams["search_path"] = d.schema + ", public"
		}
	})
	if d.schema != "" {
		kind, home = `TABLE `+d.schema+`.`, d.schema
		w.exec(t, `DROP SCHEMA IF EXISTS `+d.schema+` CASCADE`) // 途中で止まった前の回の残り
		w.exec(t, `CREATE SCHEMA `+d.schema)
		t.Cleanup(func() { w.exec(t, `DROP SCHEMA `+d.schema+` CASCADE`) })
	}
	w.svc = NewService(w.pool)
	tables := []string{"workspace_members", "conversations", "conversation_members", "messages", "mentions"}
	for _, name := range tables {
		w.exec(t, `CREATE `+kind+name+` (LIKE public.`+name+` INCLUDING ALL)`)
	}
	w.exec(t, `DROP INDEX `+home+`.messages_lower_idx`) // 検索の索引は使わない（作るのに時間がかかるだけ）

	if d.early {
		w.analyze(t)
	}
	// ワークスペース：60 に入っている人・1 つだけ（人2）・なし（人3）・1 つやめた（人8）・全部やめた（人9）。
	// ほかの人（14〜400）は 1 つだけ。DB の見積もり（1 人あたりの数）が小さくなり、60 に入っている人で外れる。
	// この外れがないと、未読の計算がワークスペースの数だけやり直されること（L-91）は起きない。
	w.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status)
	  SELECT s, u, CASE WHEN u = 10 OR (u = 9 AND s = 1) THEN 'left' ELSE 'active' END
	    FROM generate_series(1, 60) s, generate_series(1, 400) u
	   WHERE u <> 3 AND (u <> 2 OR s = 2) AND (u < 14 OR s = 1 + u % 60)`)
	// 会話：番号とワークスペースの番号は、逆の順（並びを見るため）
	w.exec(t, `INSERT INTO conversations (id, workspace_id, kind, name, is_private) OVERRIDING SYSTEM VALUE
	  SELECT g, 60 - (g - 1) % 60, 'channel', 'c' || g, false FROM generate_series(1, 480) g`)
	// DM：ワークスペース s に、人8・人9 の DM（s = 1、2）と、人1 とほかの人の DM
	w.exec(t, `INSERT INTO conversations (id, workspace_id, kind, is_private, dm_user_a, dm_user_b) OVERRIDING SYSTEM VALUE
	  SELECT 480 + s, s, 'dm', true, CASE s WHEN 1 THEN 9 WHEN 2 THEN 10 ELSE 1 END, 20 FROM generate_series(1, 60) s`)
	// チャンネルの行：やめたワークスペースの分はない
	w.exec(t, `INSERT INTO conversation_members (conversation_id, user_id)
	  SELECT c.id, m.user_id FROM conversations c JOIN workspace_members m ON m.workspace_id = c.workspace_id AND m.status = 'active' WHERE c.kind = 'channel'`)
	w.exec(t, `INSERT INTO conversation_members (conversation_id, user_id)
	  SELECT id, unnest(ARRAY[dm_user_a, dm_user_b]) FROM conversations WHERE kind = 'dm'`)

	const insert = `INSERT INTO messages (id, conversation_id, seq, user_id, parent_id, body, client_key, sent_body_sha256, deleted_at) OVERRIDING SYSTEM VALUE `
	add := func(sel, from string, args ...any) { // sel は「番号, 会話, 書いた人, 親」
		w.exec(t, insert+`SELECT id, conv, id, who, par, 'b', 'keykeykeykeykeykey' || id, CASE WHEN id % 50 = 0 THEN NULL ELSE sha256('b') END, CASE WHEN id % 50 = 0 THEN now() END
		  FROM (SELECT `+sel+` FROM `+from+`) x (id, conv, who, par)`, args...)
	}
	const other = `14 + (g / 7) % 27`
	// 親（会話 1 と 2。人7 が 1 と 101 番、人11 が 2 番を書く）
	add(`g, 1 + g % 2, CASE g WHEN 1 THEN 8 WHEN 101 THEN 8 WHEN 2 THEN 12 ELSE `+other+` END, NULL::bigint`, `generate_series(1, 200) g`)
	// 本流。3 割は人10（自分の発言がとても多い人）
	add(`1000 + g, `+d.conv+`, CASE WHEN g % 10 < 3 THEN 11 ELSE `+other+` END, NULL::bigint`, `generate_series(1, $1::int) g`, d.messages)
	// 長いスレッド（親は人7）・人11 が親のスレッド・人12 がたくさん返信したスレッドと、そこへのほかの人の返信
	add(`100000 + g, 2, `+other+`, 1::bigint`, `generate_series(1, $1::int) g`, d.replies)
	add(`110000 + g, 1, `+other+`, 2::bigint`, `generate_series(1, 5) g`)
	add(`120000 + g, 1 + (1 + g % 199) % 2, 13, 1 + g % 199`, `generate_series(1, $1::int) g`, d.mine)
	add(`130000 + g, 1 + (1 + g % 199) % 2, `+other+`, 1 + g % 199`, `generate_series(1, 300) g`)
	// DM の発言（相手＝20 が書く）と、関わっていないスレッドの返信
	add(`140000 + g, 481 + g % 60, 20, NULL::bigint`, `generate_series(1, 240) g`)
	add(`141000 + g, 481 + g % 60, 20, 140000 + (g - 1) % 60 + 1`, `generate_series(1, 60) g`)
	w.exec(t, `INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	  SELECT id, `+d.mention+`, true, false, conversation_id, seq FROM (SELECT *, id AS g FROM messages WHERE id % 2 = 0 AND id < 140000) m`)
	w.exec(t, `INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	  SELECT m.id, c.dm_user_a, true, false, m.conversation_id, m.seq FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.kind = 'dm'`)

	// 人4b：どの会話にも、最後に自分の発言が 1 件あり、その手前まで読んだ（新しい分はあるが、未読 0）
	w.exec(t, `UPDATE conversations c SET last_seq = coalesce((SELECT max(seq) FROM messages WHERE conversation_id = c.id), 0)`)
	w.exec(t, `UPDATE conversation_members cm SET last_read_seq = c.last_seq FROM conversations c WHERE c.id = cm.conversation_id AND cm.user_id = 5`)
	add(`200000 + g, g, 5, NULL::bigint`, `generate_series(1, 480) g`)
	w.exec(t, `UPDATE conversations c SET last_seq = (SELECT max(seq) FROM messages WHERE conversation_id = c.id) WHERE kind = 'channel'`)
	// 人4a：全部読んだ。ほかの人（14〜40）は、途中まで。人1 は、会話ごとに 0・途中・最後
	w.exec(t, `UPDATE conversation_members cm SET last_read_seq = c.last_seq FROM conversations c WHERE c.id = cm.conversation_id AND cm.user_id = 4`)
	w.exec(t, `UPDATE conversation_members cm SET last_read_seq = CASE cm.conversation_id % 5 WHEN 0 THEN c.last_seq WHEN 1 THEN 0 ELSE c.last_seq / 2 END
	  FROM conversations c WHERE c.id = cm.conversation_id AND (cm.user_id = 1 OR cm.user_id >= 14)`)
	if d.analyze {
		w.analyze(t)
	}
	return w
}

func (w *upWorld) analyze(t *testing.T) {
	t.Helper()
	w.exec(t, `ANALYZE workspace_members, conversations, conversation_members, messages, mentions`)
}

// naive は、決まり（F-41・F-42）を 1 件ずつ当てて数えた答え。製品の文は使わない。
func (w *upWorld) naive(t *testing.T) func(user int64) []UnreadWorkspace {
	t.Helper()
	return upNaive(t, w.pool, nil)
}

// upNaive の spaces は、見るワークスペース（空なら全部）。
func upNaive(t *testing.T, pool *pgxpool.Pool, spaces []int64) func(user int64) []UnreadWorkspace {
	t.Helper()
	inside := `workspace_id = ANY ($1)`
	if spaces == nil {
		inside = `$1::bigint[] IS NULL`
	}
	convIn := `conversation_id IN (SELECT id FROM conversations WHERE ` + inside + `)`
	ctx := context.Background()
	type msg struct {
		ID, Conv, Seq, Who int64
		Par                *int64
		Gone               bool
	}
	type conv struct {
		ID, Space int64
		Kind      string
		Last      int64
	}
	type member struct{ Conv, User, Read int64 }
	get := func(sql string) pgx.Rows {
		rows, err := pool.Query(ctx, sql, spaces)
		if err != nil {
			t.Fatal(err)
		}
		return rows
	}
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	msgs, err := pgx.CollectRows(get(`SELECT id, conversation_id, seq, user_id, parent_id, deleted_at IS NOT NULL FROM messages WHERE `+convIn+` ORDER BY seq`), pgx.RowToStructByPos[msg])
	must(err)
	convs, err := pgx.CollectRows(get(`SELECT id, workspace_id, kind, last_seq FROM conversations WHERE deleted_at IS NULL AND `+inside+` ORDER BY workspace_id, id`), pgx.RowToStructByPos[conv])
	must(err)
	members, err := pgx.CollectRows(get(`SELECT conversation_id, user_id, last_read_seq FROM conversation_members WHERE `+convIn), pgx.RowToStructByPos[member])
	must(err)
	joined, err := pgx.CollectRows(get(`SELECT workspace_id, user_id FROM workspace_members WHERE status = 'active' AND `+inside+` ORDER BY workspace_id`), pgx.RowToStructByPos[struct{ Space, User int64 }])
	must(err)
	named, err := pgx.CollectRows(get(`SELECT message_id, user_id FROM mentions WHERE `+convIn), pgx.RowToStructByPos[struct{ Msg, User int64 }])
	must(err)
	byConv, author, replied, isNamed, read := map[int64][]msg{}, map[int64]int64{}, map[[2]int64]bool{}, map[[2]int64]bool{}, map[[2]int64]int64{}
	for _, m := range msgs {
		byConv[m.Conv] = append(byConv[m.Conv], m)
		author[m.ID] = m.Who
		if m.Par != nil {
			replied[[2]int64{*m.Par, m.Who}] = true
		}
	}
	for _, n := range named {
		isNamed[[2]int64{n.Msg, n.User}] = true
	}
	for _, m := range members {
		read[[2]int64{m.Conv, m.User}] = m.Read
	}
	return func(user int64) []UnreadWorkspace {
		out := []UnreadWorkspace{}
		for _, s := range joined {
			if s.User != user {
				continue
			}
			one := UnreadWorkspace{WorkspaceID: s.Space, Conversations: []UnreadConversation{}}
			for _, c := range convs {
				at, in := read[[2]int64{c.ID, user}]
				if c.Space != s.Space || !in {
					continue
				}
				un, mn := 0, 0
				for _, m := range byConv[c.ID] {
					if m.Seq <= at || m.Who == user || m.Gone {
						continue
					}
					counts := m.Par == nil || author[*m.Par] == user || replied[[2]int64{*m.Par, user}]
					if counts {
						un++
					}
					if isNamed[[2]int64{m.ID, user}] && (c.Kind == "channel" || !counts) {
						mn++
					}
				}
				if un+mn > 0 {
					one.Conversations = append(one.Conversations, UnreadConversation{ConversationID: c.ID, Kind: c.Kind,
						Count: min(un, 100), MentionCount: min(mn, 100), ReadSeq: at, LastSeq: c.Last})
				}
			}
			out = append(out, one)
		}
		return out
	}
}

// 計画の 1 つの段（EXPLAIN の JSON）。
type upNode struct {
	Type     string  `json:"Node Type"`
	Relation string  `json:"Relation Name"`
	Alias    string  `json:"Alias"`
	Cond     string  `json:"Index Cond"`
	CTE      string  `json:"CTE Name"`
	Subplan  string  `json:"Subplan Name"`
	Loops    float64 `json:"Actual Loops"`
	Plans    []upNode
}

func (n upNode) walk(f func(upNode)) {
	f(n)
	for _, p := range n.Plans {
		p.walk(f)
	}
}

func (w *upWorld) read(t *testing.T, where string, user int64, want []UnreadWorkspace) {
	t.Helper()
	got, err := w.svc.Unread(context.Background(), user)
	if err != nil {
		t.Fatalf("%s：%v", where, err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s：答えが、素直に数えた答えとちがう\n 答え %.600v\n ほしい %.600v", where, got, want)
	}
}

// reused は、いま準備してある未読の文の、使い回し・立て直しの回数。
func (w *upWorld) reused(t *testing.T) (name string, reuse, rebuild int) {
	t.Helper()
	if err := w.pool.QueryRow(context.Background(), `SELECT name, generic_plans, custom_plans FROM pg_prepared_statements WHERE statement LIKE 'WITH replied%'`).
		Scan(&name, &reuse, &rebuild); err != nil {
		t.Fatal(err)
	}
	return name, reuse, rebuild
}

func (w *upWorld) forget(t *testing.T) {
	t.Helper()
	conn, err := w.pool.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	if err := conn.Conn().DeallocateAll(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestUnreadPlans(t *testing.T) {
	for _, d := range upDatas {
		t.Run(d.name, func(t *testing.T) {
			t.Parallel()
			w := upOpen(t, d)
			naive := w.naive(t)
			for _, p := range upPeople {
				t.Run(p.name+"/"+d.name, func(t *testing.T) { w.person(t, p.name, p.id, naive(p.id)) })
			}
			if d.name == "極端" {
				t.Run("T9", func(t *testing.T) {
					w.forget(t)
					for range 12 {
						w.read(t, "人1", 1, naive(1))
					}
					w.read(t, "同じ接続で人2", 2, naive(2))
					w.read(t, "同じ接続で人3", 3, naive(3))
					w.analyze(t)
					w.read(t, "ANALYZE のあとの人1", 1, naive(1))
					_, before, built := w.reused(t)
					for range 6 {
						w.read(t, "ANALYZE のあとの人1", 1, naive(1))
					}
					if _, after, again := w.reused(t); after != before+6 || again != built {
						t.Errorf("ANALYZE のあと：使い回し %d→%d・立て直し %d→%d、ほしいのは使い回しだけ 6 回ふえること", before, after, built, again)
					}
				})
			}
		})
	}
}

func (w *upWorld) person(t *testing.T, name string, user int64, want []UnreadWorkspace) {
	ctx := context.Background()
	w.forget(t)
	for range 12 { // DB は、はじめの 5 回は必ず立て直し、そのあと見積もりをくらべて決める
		w.read(t, name, user, want)
	}
	stmt, reuse, rebuild := w.reused(t)
	if reuse != 7 || rebuild != 5 {
		t.Errorf("使い回し %d 回・立て直し %d 回、ほしいのは 7 回と 5 回", reuse, rebuild)
	}
	// 行のある会話の数（計算の回数の上限）と、新しい分のある会話の数
	var rows, fresh int
	if err := w.pool.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE c.last_seq > cm.last_read_seq)
	  FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id WHERE cm.user_id = $1`, user).Scan(&rows, &fresh); err != nil {
		t.Fatal(err)
	}
	args := fmt.Sprint(user)
	if strings.Contains(w.lastUnread(t), "$2") {
		args += ", 100"
	}
	for _, mode := range []string{"force_generic_plan", "force_custom_plan"} {
		w.exec(t, `SET plan_cache_mode = `+mode)
		w.read(t, name+"・"+mode, user, want)
		var raw []byte
		if err := w.pool.QueryRow(ctx, fmt.Sprintf(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) EXECUTE %s (%s)`, pgx.Identifier{stmt}.Sanitize(), args), pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		w.exec(t, `RESET plan_cache_mode`)
		var plan []struct{ Plan upNode }
		if err := json.Unmarshal(raw, &plan); err != nil {
			t.Fatal(err)
		}
		// 未読（u）とメンション（mc）を数える段は、messages・mentions を読む段の上の Aggregate。会話 1 つにつき多くて 1 回。
		counted := 0
		plan[0].Plan.walk(func(n upNode) {
			if n.Type != "Aggregate" || n.Subplan != "" || !reads(n, "mn", "m") {
				return
			}
			counted++
			if int(n.Loops) > fresh || int(n.Loops) > rows {
				t.Errorf("%s：計算のやり直し：未読の計算が %.0f 回、ほしいのは会話の数（%d）まで", mode, n.Loops, fresh)
			}
		})
		if counted != 2 {
			t.Fatalf("%s：数える段が %d 個見つかった、ほしいのは 2 個（テストの見方が合わない）\n%s", mode, counted, raw)
		}
		if w.d.indexed && mode == "force_generic_plan" {
			conds := map[string][]string{}
			plan[0].Plan.walk(func(n upNode) {
				if strings.HasPrefix(n.Type, "Index") {
					conds[n.Relation+"/"+n.Alias] = append(conds[n.Relation+"/"+n.Alias], n.Cond)
				}
				for _, p := range n.Plans { // まとめて読む形（Bitmap）では、条件は、表の名前がない下の段にある
					if n.Type == "Bitmap Heap Scan" && p.Type == "Bitmap Index Scan" {
						conds[n.Relation+"/"+n.Alias] = append(conds[n.Relation+"/"+n.Alias], p.Cond)
					}
				}
			})
			has := func(key string, words ...string) {
				if !slices.ContainsFunc(conds[key], func(c string) bool {
					return !slices.ContainsFunc(words, func(x string) bool { return !strings.Contains(c, x) })
				}) {
					t.Errorf("「%s」を、索引の条件 %v で読んでいない：%v", key, words, conds)
				}
			}
			has("messages/m", "conversation_id = ", "seq > ")
			has("mentions/mn", "user_id = ", "conversation_id = ", "seq > ")
		}
	}
}

func reads(n upNode, alias ...string) bool {
	found := false
	n.walk(func(x upNode) { found = found || (x.Relation != "" && slices.Contains(alias, x.Alias)) })
	return found
}

func (w *upWorld) lastUnread(t *testing.T) string {
	t.Helper()
	var sql string
	if err := w.pool.QueryRow(context.Background(), `SELECT statement FROM pg_prepared_statements WHERE statement LIKE 'WITH replied%'`).Scan(&sql); err != nil {
		t.Fatal(err)
	}
	return sql
}

// 表 6：動かすだけでは見つからない書き方の戻りを、DB へ送る文で見る。
func TestUnreadShape(t *testing.T) {
	tr := &crTracer{}
	svc := NewService(crPool(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = tr }))
	if _, err := svc.Unread(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if len(tr.sqls) != 1 {
		t.Fatalf("送った文が %d 個", len(tr.sqls))
	}
	sql := strings.Join(strings.Fields(tr.sqls[0]), " ")
	inner := sql[strings.Index(sql, "unread AS"):strings.LastIndex(sql, "SELECT ws.workspace_id")]
	for name, bad := range map[string]bool{
		"V1": !strings.Contains(sql, "unread AS MATERIALIZED ("),
		"V2": strings.Contains(strings.ReplaceAll(sql, "(SELECT $1::bigint)", ""), "$1"),
		"V3": strings.Contains(sql, "$2") || strings.Count(sql, fmt.Sprintf("LIMIT %d", UnreadCountLimit)) != 2,
		"V4": strings.Contains(inner, "JOIN ws"),
	} {
		t.Run(name, func(t *testing.T) {
			if bad {
				t.Errorf("文の書き方が、元に戻っている\n%s", sql)
			}
		})
	}
}
