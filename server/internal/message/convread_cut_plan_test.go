package message

// 件数で切ってから、返信の数などを付ける（L-92。DB 設計書の 5.7）。答えは、付けてから切っても同じなので、
// ほかのテストでは崩れに気づけない。だから、DB が本当に動かした計画（EXPLAIN ANALYZE）で、数えた回数を見る。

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

// ccData は、表 1 のデータの形。会話 1 が、読む会話。
type ccData struct {
	name       string
	convs      int  // 会話の数
	small      int  // 会話 1 のほかの、会話 1 つの発言の数
	big        int  // 会話 1 の本流の発言の数
	dead       int  // 会話 1 の本流の、10 件に何件が削除済みか
	thread     int  // 番号 50 の発言に付く返信の数
	short      int  // 番号 51 からの、返信が 2 件ずつ付く発言の数
	few        bool // 返信がほとんど全部、1 つの親のもの（数えるために、表を 1 回だけ全部読むのは正しい）
	stats      bool // 統計があるか
	deadThread bool // 長いスレッドの返信も、10 件に 9 件が削除済みか
	deadShort  int  // どの読みにも入るように散らした 390 件の発言（ccFill の spread）に付く、削除済みの返信の数（1 件あたり）
	liveShort  int  // その 390 件に付く、残っている返信の数（1 件あたり）
	churn      bool // 小さいデータで計画を使い回したあとに、大きくなったか（統計は古いまま）
}

var ccDatas = []ccData{
	{name: "D1", convs: 50, small: 450, big: 450, thread: 2, short: 390, stats: true},
	{name: "D2", convs: 50, small: 400, big: 400, thread: 4000, short: 10, stats: true},
	{name: "D3", convs: 3000, small: 5, big: 20000, thread: 2, short: 390, stats: true},
	{name: "D4", convs: 3000, small: 5, big: 20000, dead: 1, thread: 2, short: 390, stats: true},
	{name: "D5", convs: 3000, small: 5, big: 20000, dead: 9, thread: 4000, short: 10, stats: true},
	{name: "D6", convs: 5, small: 60, big: 60, dead: 1, thread: 60, short: 5},
	{name: "D7", convs: 3000, small: 5, big: 20000, dead: 1, thread: 4000, short: 10},
	{name: "D8", convs: 3000, small: 5, big: 20000, thread: 4000, short: 390, stats: true, deadThread: true},
	{name: "D9", convs: 3000, small: 5, big: 20000, dead: 1, thread: 4000, short: 390, churn: true},
	{name: "D10", convs: 2, small: 100, big: 2000, dead: 5, thread: 20000, short: 1, stats: true, few: true},
	{name: "D11", convs: 50, small: 400, big: 2000, dead: 9, thread: 2, short: 390, stats: true, deadShort: 50},
	{name: "D12", convs: 3000, small: 5, big: 20000, dead: 9, thread: 2, short: 390, stats: true, deadShort: 5, liveShort: 3},
	{name: "D13", convs: 2, small: 100, big: 2000, dead: 5, thread: 20000, short: 1},
	{name: "D14", convs: 50, small: 400, big: 450, thread: 500, short: 390, stats: true, liveShort: 100},
}

func TestConvReadCutsFirst(t *testing.T) {
	for _, d := range ccDatas {
		t.Run(d.name, func(t *testing.T) {
			t.Parallel()
			ccRun(t, d)
		})
	}
}

var ccTables = []string{"users", "workspaces", "workspace_members", "conversations", "conversation_members", "messages", "reactions", "mentions", "attachments"}

// ccFill は、この接続だけに見える一時表（本物と同じ名前）に、決まったデータを入れる。
// ほかのテストと統計を分けるため（TestConvReadPlansWithSkewedData と同じやり方）。
func ccFill(exec func(sql string, args ...any), d ccData, had ccData) {
	const insert = `INSERT INTO messages (id, conversation_id, seq, user_id, parent_id, body, client_key, sent_body_sha256, change_seq, deleted_at) OVERRIDING SYSTEM VALUE
		SELECT id, conv, seq, 1 + id % 100, parent, CASE WHEN dead THEN '' ELSE 'b' END, 'keykeykeykeykeykey' || id, CASE WHEN dead THEN NULL ELSE sha256('b') END, change, CASE WHEN dead THEN now() END
		  FROM (`
	const end = `) x (id, conv, seq, parent, dead, change) ORDER BY md5(id::text)` // 置き場の並びを、番号の順にしない
	exec(insert+`SELECT g, 1, g, NULL::bigint, g % 10 < $2::int AND g NOT BETWEEN 50 AND 450, g FROM generate_series($3::int + 1, $1::int) g`+end, d.big, d.dead, had.big)
	exec(insert+`SELECT 1000000 + g, 2 + g % ($1::int - 1), g, NULL::bigint, false, g FROM generate_series(($1::int - 1) * $3::int + 1, ($1::int - 1) * $2::int) g`+end, d.convs, d.small, had.small)
	exec(insert+`SELECT 2000000 + g, 1, 2000000 + g, 50, $2::bool AND g % 10 < 9, 2000000 + g FROM generate_series($3::int + 1, $1::int) g`+end, d.thread, d.deadThread, had.thread)
	exec(insert+`SELECT 3000000 + g, 1, 3000000 + g, 51 + g % $1::int, false, 3000000 + g FROM generate_series(2 * $2::int + 1, 2 * $1::int) g`+end, d.short, had.short)
	// 390 件の散らし方：古い側（番号 11〜49）・まん中・新しい側。どの読みの 1 ページにも入る。
	// 発言が少ない形では、新しい側の 390 件（1 ページが、全部返信の多い親になる）。
	spread := fmt.Sprintf(`CASE WHEN g %% 390 < 39 THEN 11 + g %% 390 WHEN g %% 390 < 214 THEN %d + g %% 390 ELSE %d + g %% 390 END`, d.big/2-87-39, d.big-175-214)
	if d.big < 900 {
		spread = fmt.Sprintf(`%d + g %% 390`, d.big-389)
	}
	if d.deadShort > 0 {
		exec(insert+`SELECT 4000000 + g, 1, 4000000 + g, `+spread+`, true, 4000000 + g FROM generate_series(1, 390 * $1::int) g`+end, d.deadShort)
	}
	if d.liveShort > 0 {
		exec(insert+`SELECT 5000000 + g, 1, 5000000 + g, `+spread+`, false, 5000000 + g FROM generate_series(1, 390 * $1::int) g`+end, d.liveShort)
	}
	exec(`INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq)
	      SELECT id, 1 + id / 2 % 100, true, false, conversation_id, seq FROM messages WHERE id % 2 = 0 AND deleted_at IS NULL ON CONFLICT DO NOTHING`)
	exec(`INSERT INTO reactions (message_id, user_id, emoji) SELECT id, 1 + id % 7, '👍' FROM messages WHERE id % 5 = 0 AND deleted_at IS NULL ON CONFLICT DO NOTHING`)
}

// ccOpen は、形 d のデータを持つ、接続 1 本の置き場を作る。warm は、churn の形で、小さいうちに計画を使い回すところまで読みを進める。
// extra は、統計を取る前に足すデータ（nil でよい）。
func ccOpen(t *testing.T, d ccData, tr pgx.QueryTracer, warm func(svc *Service), extra func(exec func(sql string, args ...any))) (*pgxpool.Pool, *Service) {
	t.Helper()
	ctx := context.Background()
	pool := crPool(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr })
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%v\n%s", err, sql)
		}
	}
	for _, name := range ccTables {
		exec(`CREATE TEMP TABLE ` + name + ` (LIKE public.` + name + ` INCLUDING ALL)`)
	}
	exec(`INSERT INTO users (id, login_id, password_hash, display_name) OVERRIDING SYSTEM VALUE SELECT g, 'user' || g, 'x', 'n' || g FROM generate_series(1, 100) g`)
	exec(`INSERT INTO workspace_members (workspace_id, user_id, status) SELECT 1, g, 'active' FROM generate_series(1, 100) g`)
	exec(`INSERT INTO conversations (id, workspace_id, kind, name, description, is_private, is_general, last_seq, last_change)
	      OVERRIDING SYSTEM VALUE SELECT g, 1, 'channel', 'c' || g, '', false, false, 9000000, 9000000 FROM generate_series(1, $1::int) g`, d.convs)
	exec(`INSERT INTO conversation_members (conversation_id, user_id) SELECT c, u FROM generate_series(1, $1::int) c, generate_series(1, 100, 10) u`, d.convs)
	fill := d
	if d.churn { // はじめは小さい。統計を取り、あとで本当の大きさにする
		fill.small, fill.big, fill.thread, fill.short = 1, 60, 2, 5
	}
	ccFill(exec, fill, ccData{})
	if extra != nil {
		extra(exec)
	}
	if d.stats || d.churn {
		for _, name := range ccTables {
			exec(`ANALYZE ` + name)
		}
	}
	svc := NewService(pool)
	if d.churn {
		warm(svc)
		ccFill(exec, d, fill) // 足すだけ（消して入れ直すと、DB が表の大きさを忘れて、統計なしと同じになる）
		// 使い回していた計画を、DB に作り直させる（ほかの仕事の知らせでも、ときどき起きる。いつも起こして、結果を揺らさない）。
		exec(`ALTER TABLE messages ALTER COLUMN body SET STATISTICS -1`)
	}
	return pool, svc
}

func ccRun(t *testing.T, d ccData) {
	tr := &crTracer{}
	pool, svc := ccOpen(t, d, tr, func(svc *Service) {
		// 小さいうちに、どの読みも計画を使い回すところまで進める。
		for op := convShapeLatest; op <= convShapeChanges; op++ {
			for range 8 {
				if _, err := crRead(context.Background(), svc, crAsk{op: op, user: 1, ws: 1, conv: 1, par: 50, at: 30}); err != nil {
					t.Fatal(err)
				}
			}
		}
	}, nil)

	for op := convShapeLatest; op <= convShapeChanges; op++ {
		t.Run(convShapeOpNames[op], func(t *testing.T) {
			for _, to := range [][2]int64{{1, 50}, {1, 51}, {1, 10}, {2, 1000000 + int64(d.convs-1)}} { // 長いスレッド・短いスレッド・返信のない発言・小さい会話
				conv, par := to[0], to[1]
				thread := op >= convShapeThread && op <= convShapeThreadAfter
				if !thread && conv == 1 && par != 50 {
					continue
				}
				for _, at := range []int64{0, int64(d.big) / 2, 2000000 + int64(d.thread)/2, convViewerNoID} { // 全部より前・本流の途中・返信の途中・全部より後
					if (op == convShapeLatest || op == convShapeThread) && at != 0 {
						continue
					}
					ccCheck(t, pool, svc, tr, d, crAsk{op: op, user: 1, ws: 1, conv: conv, par: par, at: at})
				}
			}
		})
	}
}

// ccNode は、EXPLAIN の計画の 1 段。
type ccNode struct {
	Type      string   `json:"Node Type"`
	Relation  string   `json:"Relation Name"`
	Index     string   `json:"Index Name"`
	Subplan   string   `json:"Subplan Name"`
	IndexCond string   `json:"Index Cond"`
	Filter    string   `json:"Filter"`
	Output    []string `json:"Output"`
	Alias     string   `json:"Alias"`
	Removed   float64  `json:"Rows Removed by Filter"`
	Rows      float64  `json:"Actual Rows"`
	Loops     float64  `json:"Actual Loops"`
	Plans     []ccNode `json:"Plans"`
}

func (n ccNode) walk(f func(ccNode)) {
	f(n)
	for _, p := range n.Plans {
		p.walk(f)
	}
}

// ccCheck は、1 つの頼み方を、同じ接続で 12 回読み、答え・計画の使い回し・本当に動いた計画を見る。
func ccCheck(t *testing.T, pool *pgxpool.Pool, svc *Service, tr *crTracer, d ccData, a crAsk) {
	t.Helper()
	ctx := context.Background()
	if !d.churn { // churn は、前に作った計画のまま読むところを見るので、忘れさせない
		conn, err := pool.Acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		err = conn.Conn().DeallocateAll(ctx)
		conn.Release()
		if err != nil {
			t.Fatal(err)
		}
	}
	var got any
	var err error
	var name, sql string
	var args []any
	// read は n 回読み、この文で計画を使い回した回数・立て直した回数（はじめからの合計）を返す。
	read := func(n int) (reused, rebuilt int) {
		t.Helper()
		for range n {
			if got, err = crRead(ctx, svc, a); err != nil {
				t.Fatalf("%s：%v", a, err)
			}
		}
		tr.mu.Lock()
		sql, args = tr.sqls[len(tr.sqls)-1], tr.args
		tr.mu.Unlock()
		if err := pool.QueryRow(ctx, `SELECT name, generic_plans, custom_plans FROM pg_prepared_statements WHERE statement = $1`, sql).
			Scan(&name, &reused, &rebuilt); err != nil {
			t.Fatal(err)
		}
		return reused, rebuilt
	}
	first := 5 // DB は、はじめの 5 回は必ず立て直す
	if d.churn {
		first = 60 // 小さかったときの安い見積もりとくらべるので、落ち着くまでに、もう何十回か立て直す（測ると、多くて 47 回目まで。DB 設計書 5.7。接続 1 本につき 1 度だけ）
	}
	reused5, rebuilt5 := read(first)
	reused, rebuilt := read(7)

	// N1：分けて読んだ答えと同じ。
	want, err := crApart(ctx, pool, a)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s：答えが、分けて読んだものとちがう\n%+v\n%+v", a, got, want)
	}

	// D12：「返信が残る、削除済みの親」が、本当に答えに入っている（入らないデータでは、何も確かめたことにならない）。
	if p, ok := got.(Page); ok && d.liveShort > 0 && d.dead > 0 && a.conv == 1 && (a.op == convShapeLatest || a.at == int64(d.big)/2) {
		if !slices.ContainsFunc(p.Messages, func(m Message) bool { return m.Deleted && m.ReplyCount > 0 }) {
			t.Errorf("%s：削除済みの親が 1 件も出ていない（データの用意がちがう）", a)
		}
	}

	// N4：落ち着いたあとは、計画を使い回す。
	if reused-reused5 != 7 || rebuilt != rebuilt5 {
		t.Errorf("%s：落ち着いたあとの 7 回で、使い回し %d 回・立て直し %d 回", a, reused-reused5, rebuilt-rebuilt5)
	}

	values := strings.Trim(strings.ReplaceAll(fmt.Sprint(args), " ", ","), "[]")
	var raw []byte
	if err := pool.QueryRow(ctx, fmt.Sprintf(`EXPLAIN (ANALYZE, VERBOSE, COSTS OFF, TIMING OFF, FORMAT JSON) EXECUTE %s (%s)`,
		pgx.Identifier{name}.Sanitize(), values), pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var size float64
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages`).Scan(&size); err != nil {
		t.Fatal(err)
	}
	var plans []struct{ Plan ccNode }
	if err := json.Unmarshal(raw, &plans); err != nil || len(plans) != 1 {
		t.Fatalf("計画を読めない: %v", err)
	}
	var counted, page, most, picked float64
	var worst string
	var seq, hashed bool
	parts := map[string]ccNode{}
	var conds []string // 行を選ぶ所（page）で、messages を選ぶ索引の条件（別名 m。残っている返信を調べる r・親を決める p は入れない）
	// readRows は、その段がメッセージの行（か、その索引）を何行読んだか。
	readRows := func(n ccNode) float64 {
		if n.Relation == "messages" || strings.HasPrefix(n.Index, "messages_") {
			return (n.Rows + n.Removed) * n.Loops
		}
		return 0
	}
	plans[0].Plan.walk(func(n ccNode) {
		if n.Type == "Aggregate" && strings.Contains(strings.Join(n.Output, " "), "count(") {
			counted += n.Loops
		}
		if strings.HasPrefix(n.Subplan, "CTE ") {
			parts[strings.TrimPrefix(n.Subplan, "CTE ")] = n
		}
		if read := readRows(n); read > most {
			most, worst = read, fmt.Sprintf("%s %s %s・%v 回", n.Type, n.Alias, n.IndexCond, n.Loops)
		}
		seq = seq || n.Relation == "messages" && n.Type == "Seq Scan"
		hashed = hashed || strings.Contains(n.Filter, "hashed SubPlan")
	})
	page = parts["page"].Rows
	parts["page"].walk(func(n ccNode) {
		picked += readRows(n)
		if n.IndexCond != "" && (n.Alias == "m" || strings.HasPrefix(n.Alias, "m_") || n.Type == "Bitmap Index Scan") {
			conds = append(conds, n.IndexCond)
		}
	})
	if testing.Verbose() {
		t.Logf("%s：数えた %v・選んだ %v・選ぶのに読んだ %v 行・一番多く読んだ所 %v 行（%s）", a, counted, page, picked, most, worst)
	}
	fail := func(format string, args ...any) {
		t.Helper()
		t.Errorf("%s："+format, append([]any{a}, args...)...)
	}
	// N2：件数で切ったあとの行だけに付ける（多く読む 1 件は、まわりでは両側に 1 件ずつ。スレッドは親が 1 行加わる）。1 行ずつ数えない。
	if limit := float64(PageSize + 3); page > limit {
		fail("件数で切っていない：%v 行に付けている", page)
	}
	if counted > 1 {
		fail("返信の数を、1 行ずつ %v 回数えた", counted)
	}
	// N5：どの 1 段も、メッセージの表の大きさより多くは読まない（行ごとに表を読み直さない）。
	if most > size {
		fail("メッセージを %v 行読んだ（表は %v 行）：%s", most, size, worst)
	}
	// N3：付ける情報のまとめは、1 回だけ計算する。まとめの中でも、読んだ行ごとに、ほかの表を全部読み直さない。
	for _, p := range []string{"rc", "re", "me", "rm", "att"} {
		n, ok := parts[p]
		// N2：付ける相手は、選んだ行だけ（1 メッセージ 1 行にまとめるので、選んだ行より多ければ、余分に数えている）。
		if n.Rows > page {
			fail("まとめ %s が、選んだ %v 行より多い %v 行を作った", p, page, n.Rows)
		}
		if !ok || n.Loops > 1 {
			fail("まとめ %s を %v 回計算した（1 回だけの形になっているか = %v）", p, n.Loops, ok)
		}
		n.walk(func(n ccNode) {
			if d.stats && n.Type == "Seq Scan" && n.Loops > 1 && n.Relation != "users" {
				fail("まとめ %s の中で、%s を全部読むのを %v 回くり返した", p, n.Relation, n.Loops)
			}
		})
	}
	// R3：返信のある親の一覧を、メッセージの全部から先に作らない。
	if hashed {
		fail("返信のある親の一覧を、先に全部作っている")
	}
	// N5：統計のある表では、読む会話・スレッドの索引の条件で選ぶ。
	if d.stats {
		index := map[convShapeOp]string{convShapeLatest: "conversation_id = ", convShapeAround: "seq >= ", convShapeBefore: "seq < ", convShapeAfter: "seq > ", convShapeChanges: "change_seq > "}[a.op]
		if a.op.thread() {
			index = "parent_id = "
			// N7：スレッドの読みは、会話の大きさでは増えない（読むのは、そのスレッドの返信と、親を決める行だけ）。
			var replies float64
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE parent_id = $1`, a.par).Scan(&replies); err != nil {
				t.Fatal(err)
			}
			if picked > 2*replies+5 {
				fail("返信 %v 件のスレッドを選ぶのに、%v 行読んだ：%s", replies, picked, worst)
			}
		}
		if seq && !d.few {
			fail("メッセージの表を全部読んでいる")
		}
		if a.op == convShapeAround && !slices.ContainsFunc(conds, func(c string) bool { return strings.Contains(c, "seq < ") }) {
			fail("古い側を「seq < 」の索引の条件で選んでいない：%v", conds)
		}
		if !slices.ContainsFunc(conds, func(c string) bool { return strings.Contains(c, index) }) {
			fail("「%s」の索引の条件で選んでいない：%v", index, conds)
		}
	}
}
