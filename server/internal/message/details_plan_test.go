package message

// メッセージを、付ける情報つきで読む文の計画（DB 設計書の 5.8・L-90）。答えは、数え方を変えても同じなので、ほかのテストでは崩れに
// 気づけない。だから、DB が本当に動かした計画（EXPLAIN ANALYZE）で、読んだ行の数と、計画の使い回しを見る。

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// dpTracer は、付ける情報を読む文と、渡した値を覚える（まとめて送る文もふくむ）。
type dpTracer struct {
	mu   sync.Mutex
	seen []dpQuery
}

type dpQuery struct {
	sql  string
	args []any
}

func (tr *dpTracer) add(sql string, args []any) {
	for _, s := range []string{"client_key", "FROM reactions", "FROM mentions", "FROM attachments"} {
		if strings.Contains(sql, s) {
			tr.mu.Lock()
			tr.seen = append(tr.seen, dpQuery{sql, args})
			tr.mu.Unlock()
			return
		}
	}
}
func (tr *dpTracer) take() []dpQuery {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	got := tr.seen
	tr.seen = nil
	return got
}
func (tr *dpTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, q pgx.TraceQueryStartData) context.Context {
	if q.SQL != "" && !strings.HasPrefix(q.SQL, "EXPLAIN") && !strings.HasPrefix(q.SQL, "INSERT") {
		tr.add(q.SQL, q.Args)
	}
	return ctx
}
func (tr *dpTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}
func (tr *dpTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	return ctx
}
func (tr *dpTracer) TraceBatchQuery(_ context.Context, _ *pgx.Conn, q pgx.TraceBatchQueryData) {
	tr.add(q.SQL, q.Args)
}
func (tr *dpTracer) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData) {}

// dpData は、表 4 のデータの形。
type dpData struct {
	ccData
	extra func(exec func(sql string, args ...any))
}

func dpDatas() []dpData {
	var all []dpData
	for _, d := range ccDatas {
		all = append(all, dpData{d, nil})
	}
	base := ccData{convs: 3000, small: 5, big: 20000, thread: 4000, short: 10, stats: true}
	named := func(name string, d ccData) ccData { d.name = name; return d }
	small := ccData{convs: 50, small: 100, big: 1000, thread: 200, short: 10, stats: true}
	const mention = `INSERT INTO mentions (message_id, user_id, by_name, by_channel, conversation_id, seq) `
	return append(all,
		// 見る人（1）が、会話 1 の全部で呼ばれている。
		dpData{named("M1", base), func(exec func(string, ...any)) {
			exec(mention + `SELECT id, 1, false, true, conversation_id, seq FROM messages WHERE conversation_id = 1 AND deleted_at IS NULL ON CONFLICT DO NOTHING`)
		}},
		// 見る人が、ほかの会話で大量に呼ばれている。
		dpData{named("M2", base), func(exec func(string, ...any)) {
			exec(mention + `SELECT id, 1, false, true, conversation_id, seq FROM messages WHERE conversation_id <> 1 AND deleted_at IS NULL ON CONFLICT DO NOTHING`)
		}},
		// 会話 1 の全部のメッセージに、@channel の宛先が 100 人。
		dpData{named("M3", small), func(exec func(string, ...any)) {
			exec(mention + `SELECT m.id, u, false, true, m.conversation_id, m.seq FROM messages m, generate_series(1, 100) u WHERE m.conversation_id = 1 AND m.deleted_at IS NULL ON CONFLICT DO NOTHING`)
		}},
		// 番号 50 に、20 種類 × 100 人のリアクション。
		dpData{named("M4", small), func(exec func(string, ...any)) {
			exec(`INSERT INTO reactions (message_id, user_id, emoji) SELECT 50, u, 'e' || k FROM generate_series(1, 100) u, generate_series(1, 20) k ON CONFLICT DO NOTHING`)
		}},
	)
}

// dpAsk は、1 つの読み方。asks を順に使い回して読む（番号の並びでは、数を 1・20・100 と変える）。
type dpAsk struct {
	name  string
	ids   [][]int64 // 番号の並び。1 件・会話の列では使わない
	one   int64
	page  *crAsk
	quiet bool // 読む行に、残っている返信のある行が 1 つもない（N3）
	// 計画の使い回しは見ない。いつも 1 件だけの並びでは、DB が「そのつど立てるほうが安い」と決めるデータが 4 つある（5.8 の N4）。
	replan bool
}

// asked は、i 回目に読む番号（会話の列は、件数で切る前の余分の行があるので、返信のない親のスレッドだけ）。
func (a dpAsk) asked(i int) []int64 {
	switch {
	case a.ids != nil:
		return a.ids[i%len(a.ids)]
	case a.page == nil:
		return []int64{a.one}
	case a.quiet:
		return []int64{a.page.par}
	}
	return nil
}

func dpRead(ctx context.Context, svc *Service, a dpAsk, i int) (any, error) {
	switch {
	case a.page != nil:
		return crRead(ctx, svc, *a.page)
	case a.ids != nil:
		hits, err := svc.RefreshSearch(ctx, 1, 1, dsAgain(a.ids[i%len(a.ids)]...))
		list := []Message{}
		for _, h := range hits {
			list = append(list, h.Message)
		}
		return list, err
	default:
		return svc.Get(ctx, 1, 1, 1, a.one)
	}
}

// dpWant は、手本（1 つずつ分けて読む）の答え。
func dpWant(ctx context.Context, pool *pgxpool.Pool, a dpAsk, i int) (any, error) {
	if a.page != nil {
		return crApart(ctx, pool, *a.page)
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if a.ids == nil {
		return apartOne(ctx, tx, 1, 1, a.one)
	}
	list := []Message{}
	for _, id := range a.ids[i%len(a.ids)] {
		m, err := apartOne(ctx, tx, 1, 1, id)
		if err != nil {
			return nil, err
		}
		list = append(list, m)
	}
	return list, nil
}

func TestDetailsPlans(t *testing.T) {
	for _, d := range dpDatas() {
		t.Run(d.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			span := func(from, n, step int64) (ids []int64) {
				for i := range n {
					ids = append(ids, from+i*step)
				}
				return ids
			}
			big := int64(d.big)
			// 返信の多いほう：長いスレッドか、2 件ずつの短いスレッド。
			from, replies := int64(2000001), min(100, int64(d.thread))
			if 2*d.short > d.thread {
				from, replies = 3000001, min(100, int64(2*d.short))
			}
			rows := map[string][]dpAsk{
				"1件": {{name: "長いスレッドの親", one: 50}, {name: "短いスレッドの親", one: 51}, {name: "返信なし", one: 10, quiet: true}, {name: "返信", one: 2000001, quiet: true}},
				"番号の並び": {
					{name: "新しい順", ids: [][]int64{{big - 1}, span(big, 20, -1), span(big, min(100, big-1), -1)}},
					{name: "返信のある親と混ぜて", ids: [][]int64{{50}, span(41, min(19, big-41), 1), span(min(big, 140), min(100, big-1), -1)}},
					{name: "返信だけ", ids: [][]int64{{from}, span(from, min(20, replies), 1), span(from+replies-1, replies, -1)}, quiet: true},
					{name: "1 件だけをくり返す", ids: [][]int64{{from}}, quiet: true, replan: slices.Contains([]string{"D7", "D11", "D12", "D13"}, d.name)},
				},
				"開く": {{name: "開く", page: &crAsk{op: convShapeLatest, user: 1, ws: 1, conv: 1}}, {name: "前", page: &crAsk{op: convShapeBefore, user: 1, ws: 1, conv: 1, at: 90}}},
				"スレッド": {{name: "長い", page: &crAsk{op: convShapeThread, user: 1, ws: 1, conv: 1, par: 50}}, {name: "短い", page: &crAsk{op: convShapeThread, user: 1, ws: 1, conv: 1, par: 51}},
					{name: "返信なし", page: &crAsk{op: convShapeThread, user: 1, ws: 1, conv: 1, par: 10}, quiet: true}},
			}
			tr := &dpTracer{}
			pool, svc := ccOpen(t, d.ccData, tr, func(svc *Service) {
				for _, a := range []dpAsk{{one: 50}, {ids: [][]int64{{50}, {50, 51, 10}}}, {page: rows["開く"][0].page}, {page: rows["スレッド"][0].page}} {
					for i := range 8 {
						if _, err := dpRead(ctx, svc, a, i); err != nil {
							t.Fatal(err)
						}
					}
				}
			}, d.extra)
			var size float64
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages`).Scan(&size); err != nil {
				t.Fatal(err)
			}
			for _, path := range []string{"1件", "番号の並び", "開く", "スレッド"} {
				t.Run(path, func(t *testing.T) {
					for _, a := range rows[path] {
						dpCheck(t, pool, svc, tr, d, a, size)
					}
				})
			}
		})
	}
}

// dpCheck は、1 つの読み方を同じ接続でくり返し、答え（N1）・計画の使い回し（N4）・本当に動いた計画（N2・N3）を見る。
func dpCheck(t *testing.T, pool *pgxpool.Pool, svc *Service, tr *dpTracer, d dpData, a dpAsk, size float64) {
	t.Helper()
	ctx := context.Background()
	fail := func(format string, args ...any) {
		t.Helper()
		t.Errorf("%s："+format, append([]any{a.name}, args...)...)
	}
	if !d.churn { // churn は、前に作った計画のまま読むところを見るので、忘れさせない
		if err := pool.AcquireFunc(ctx, func(c *pgxpool.Conn) error { return c.Conn().DeallocateAll(ctx) }); err != nil {
			t.Fatal(err)
		}
	}
	first := 6 // DB は、はじめの 5 回は必ず立て直す（番号の並びは 3 つを順に使うので、3 の倍数にする）
	if d.churn {
		first = 60 // 小さかったときの安い見積もりとくらべるので、落ち着くまでに、もう何十回か立て直す（5.7）
	}
	var last any
	read := func(from, n int) []dpQuery {
		t.Helper()
		var seen []dpQuery
		for i := from; i < from+n; i++ {
			tr.take()
			got, err := dpRead(ctx, svc, a, i)
			if err != nil {
				t.Fatalf("%s：%v", a.name, err)
			}
			seen, last = tr.take(), got
			if i >= from+n-3 {
				want, err := dpWant(ctx, pool, a, i)
				if err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(got, want) {
					fail("答えが、手本とちがう\n%+v\n%+v", got, want)
				}
			}
		}
		return seen
	}
	plansOf := func(sql string) (name string, generic, custom int) {
		t.Helper()
		if err := pool.QueryRow(ctx, `SELECT name, generic_plans, custom_plans FROM pg_prepared_statements WHERE statement = $1`, sql).Scan(&name, &generic, &custom); err != nil {
			t.Fatalf("%s：%v\n%s", a.name, err, sql)
		}
		return name, generic, custom
	}
	before := map[string][2]int{}
	for _, q := range read(0, first) {
		_, g, c := plansOf(q.sql)
		before[q.sql] = [2]int{g, c}
	}
	seen := read(first, 9)
	i0 := first + 8 // 最後に読んだ回
	if len(seen) != 1 {
		fail("中身を読む文が %d 本（1 本のはず。N5）", len(seen))
	}
	var counted float64
	for _, q := range seen {
		name, g, c := plansOf(q.sql)
		// N4：落ち着いたあとは、計画を使い回す。
		if b := before[q.sql]; !a.replan && (g-b[0] < 9 || c != b[1]) {
			fail("落ち着いたあとの 9 回で、使い回し %d 回・立て直し %d 回", g-b[0], c-b[1])
		}
		var vals []string
		for _, v := range q.args {
			vals = append(vals, dpLiteral(t, v))
		}
		var raw []byte
		if err := pool.QueryRow(ctx, fmt.Sprintf(`EXPLAIN (ANALYZE, VERBOSE, COSTS OFF, TIMING OFF, FORMAT JSON) EXECUTE %s (%s)`,
			pgx.Identifier{name}.Sanitize(), strings.Join(vals, ",")), pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
			t.Fatal(err)
		}
		var plans []struct{ Plan ccNode }
		if err := json.Unmarshal(raw, &plans); err != nil || len(plans) != 1 {
			t.Fatalf("計画を読めない: %v", err)
		}
		parts := map[string]ccNode{}
		var all, picked, counting, asking float64 // メッセージの表を読んだ行：全部・行を選ぶ所・返信を数える所・残る返信があるかを見る所
		sum := func(n ccNode) (rows float64) {
			n.walk(func(n ccNode) {
				if n.Relation == "messages" || strings.HasPrefix(n.Index, "messages_") {
					rows += (n.Rows + n.Removed) * n.Loops
				}
			})
			return rows
		}
		plans[0].Plan.walk(func(n ccNode) {
			if n.Type == "Aggregate" && strings.Contains(strings.Join(n.Output, " "), "count(") && n.Relation == "" && dpReads(n, "messages") {
				counted += n.Loops
			}
			if strings.HasPrefix(n.Subplan, "CTE ") {
				parts[strings.TrimPrefix(n.Subplan, "CTE ")] = n
			}
			if read := sum(ccNode{Relation: n.Relation, Index: n.Index, Rows: n.Rows, Removed: n.Removed, Loops: n.Loops}); read > size {
				fail("1 つの段で、メッセージを %v 行読んだ（表は %v 行）", read, size)
			}
		})
		all, picked = sum(plans[0].Plan), sum(parts["page"])
		counting, asking = sum(parts["rc"])+sum(parts["rm"]), sum(parts["roots"])
		if testing.Verbose() {
			t.Logf("%s：全部で %v 行・選ぶ %v・一覧 roots %v・数える rc %v・自分宛て rm %v", a.name, all, picked, asking, sum(parts["rc"]), sum(parts["rm"]))
		}
		for _, p := range []string{"roots", "rc", "re", "me", "rm", "att"} {
			n, ok := parts[p]
			if !ok || n.Loops > 1 {
				fail("まとめ %s を %v 回計算した（1 回だけの形になっているか = %v）", p, n.Loops, ok)
			}
			if rows := parts["page"].Rows; n.Rows > rows {
				fail("まとめ %s が、選んだ %v 行より多い %v 行を作った", p, rows, n.Rows)
			}
		}
		// R3：数える相手（roots）は、残っている返信がある行だけ。
		if want := dpRoots(last); want >= 0 && int(parts["roots"].Rows) != want {
			fail("数える相手が %v 行（返信のある行は %d 行）", parts["roots"].Rows, want)
		}
		// N3：返信のある行がなければ、数えるためには 1 行も読まない。
		if a.quiet && counting != 0 {
			fail("返信のある行がないのに、数えるためにメッセージを %v 行読んだ", counting)
		}
		// N3：残る返信があるかを見る所も、読む行に付いた返信（削除済みもふくむ）より多くは読まない。索引と表で 2 回数える計画があるので 2 倍まで。
		if ids := a.asked(i0); ids != nil {
			var under float64
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE parent_id = ANY($1)`, ids).Scan(&under); err != nil {
				t.Fatal(err)
			}
			if asking > 2*under+1 { // +1 は、DB が 1 回あたりの行数を小数 2 けたに丸める分
				fail("残る返信があるかを見るのに、メッセージを %v 行読んだ（付いている返信は %v 行）", asking, under)
			}
		}
		if a.quiet && len(parts) == 0 {
			fail("数える所が分かれていない（メッセージを全部で %v 行読んだ）", all)
		}
	}
	// N2：返信の数を数えるのは、1 回の読みで 1 回だけ。
	if counted > 1 {
		fail("返信の数を %v 回数えた", counted)
	}
}

// dpReads は、その段の下で、table を読んでいるか。
func dpReads(n ccNode, table string) (yes bool) {
	n.walk(func(n ccNode) { yes = yes || n.Relation == table })
	return yes
}

// dpLiteral は、渡した値を SQL に書ける形にする。
func dpLiteral(t *testing.T, v any) string {
	t.Helper()
	switch v := v.(type) {
	case []int64:
		s := make([]string, len(v))
		for i, n := range v {
			s[i] = strconv.FormatInt(n, 10)
		}
		return "'{" + strings.Join(s, ",") + "}'"
	case pgtype.Int8:
		return strconv.FormatInt(v.Int64, 10)
	case string:
		return "'" + v + "'"
	default:
		s := fmt.Sprint(v)
		if slices.Contains([]string{"<nil>", ""}, s) {
			return "NULL"
		}
		return s
	}
}

// dpRoots は、答えの中の、返信が 1 件以上ある行の数。会話の列の読みは、件数で切る前の余分の行があるので見ない（-1）。
func dpRoots(got any) int {
	list, ok := got.([]Message)
	if m, one := got.(Message); one {
		list, ok = []Message{m}, true
	}
	if !ok {
		return -1
	}
	n := 0
	for _, m := range list {
		if m.ReplyCount > 0 {
			n++
		}
	}
	return n
}
