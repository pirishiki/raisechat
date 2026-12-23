package workspace

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/membership"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// ワークスペースを開く読み（Service.Get）を 1 つの文にしたこと（DB 設計書の 5.4・Q-593）の、作りの側の確かめ。
//   - 分けて読んでいたときと、いつも同じ答えになる（出来事を混ぜた順で）
//   - DB へ送る文は 1 つだけ（V1）
//   - 通信がどこで切れても、「見つかりません」や途中までの一覧にならず、接続も残らない（V4）
//   - 知らない種類の行・空の行の扱い（W6）
// 見る人 × 出来事の表と、中身の場面は open_scene_test.go にある。

// openReadApart は、1 つの文にする前の読み方（くらべるための手本。まとまりの中で 5 つの文に分けて読む）。
// 製品のコードを直しても、ここは合わせて直さない。並び・見える決まりを変えるときだけ、両方を直す。
func openReadApart(ctx context.Context, pool *pgxpool.Pool, userID, workspaceID int64) (Detail, error) {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return Detail{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	status, err := membership.Status(ctx, tx, workspaceID, userID, membership.NoLock)
	if err != nil {
		return Detail{}, err
	}
	if err := stateError(status); err != nil {
		return Detail{}, err
	}
	ownerID, err := membership.OwnerID(ctx, tx, workspaceID, membership.NoLock)
	if err != nil {
		return Detail{}, err
	}
	d := Detail{IsOwner: ownerID == userID}
	if err := tx.QueryRow(ctx, `SELECT id, name FROM workspaces WHERE id = $1`, workspaceID).
		Scan(&d.Workspace.ID, &d.Workspace.Name); err != nil {
		return Detail{}, err
	}
	rows, err := tx.Query(ctx,
		`SELECT c.id, c.kind, c.name, c.description, c.is_private, c.is_general,
		        cm.user_id IS NOT NULL,
		        (SELECT count(*) FROM conversation_members m WHERE m.conversation_id = c.id)
		   FROM conversations c
		   LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		  WHERE c.workspace_id = $1 AND c.kind = 'channel' AND c.deleted_at IS NULL
		    AND (cm.user_id IS NOT NULL OR NOT c.is_private OR $3)
		  ORDER BY c.is_general DESC, lower(c.name), c.name, c.id`,
		workspaceID, userID, d.IsOwner)
	if err != nil {
		return Detail{}, err
	}
	d.Conversations, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Conversation, error) {
		var c Conversation
		err := row.Scan(&c.ID, &c.Kind, &c.Name, &c.Description, &c.IsPrivate, &c.IsGeneral, &c.Joined, &c.MemberCount)
		return c, err
	})
	if err != nil {
		return Detail{}, err
	}
	if d.IsOwner {
		d.ChannelCount = len(d.Conversations)
	}
	rows, err = tx.Query(ctx,
		`SELECT c.id, u.id, u.login_id, u.display_name, COALESCE(pm.status = 'active', false)
		   FROM conversations c
		   JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2
		   JOIN users u ON u.id = CASE WHEN c.dm_user_a = $2 THEN c.dm_user_b ELSE c.dm_user_a END
		   LEFT JOIN workspace_members pm ON pm.workspace_id = c.workspace_id AND pm.user_id = u.id
		  WHERE c.workspace_id = $1 AND c.kind = 'dm' AND $2 IN (c.dm_user_a, c.dm_user_b)
		    AND (c.last_seq > 0 OR cm.opened_dm)
		  ORDER BY COALESCE(
		             (SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1),
		             c.created_at) DESC,
		           c.id DESC`,
		workspaceID, userID)
	if err != nil {
		return Detail{}, err
	}
	d.DMs, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (DM, error) {
		var m DM
		err := row.Scan(&m.ID, &m.Partner.ID, &m.Partner.LoginID, &m.Partner.DisplayName, &m.Partner.Active)
		return m, err
	})
	return d, err
}

// 出来事を混ぜた順で起こし、1 つごとに、全員の答えが手本と同じかを見る（設計書 5.4 の「D の進め方」の 5：順番を混ぜる確かめ）。
// あわせて、不変条件 N2（今のメンバーでない人に何も返さない）・N3（オーナーだけが数と見えないプライベートを知る）を見る。
// 種を決めた 4 本では、合わせて、どの出来事・どの答えも本当に起きたことまで見る。毎回ちがう種の 1 本は、新しい順番を探すため（種は記録に出る）。
func TestOpenReadAgreesWithReadingApart(t *testing.T) {
	var mu sync.Mutex
	total := map[string]int{} // 出来事の成功の数と、くらべた答えの種類の数（種を決めた 4 本の合計）
	t.Run("歩く", func(t *testing.T) {
		for _, seed := range []uint64{1, 2, 3, 4} {
			t.Run(fmt.Sprintf("種%d", seed), func(t *testing.T) {
				t.Parallel()
				counts := openCompareWalk(t, seed)
				mu.Lock()
				defer mu.Unlock()
				for k, n := range counts {
					total[k] += n
				}
			})
		}
		t.Run("毎回ちがう種", func(t *testing.T) {
			t.Parallel()
			openCompareWalk(t, rand.Uint64())
		})
	})
	if t.Failed() {
		return
	}
	for _, k := range []string{ErrNotFound.Error(), ErrLeft.Error(), ErrKicked.Error(), "オーナー true・DM true", "オーナー false・DM true"} {
		total[k] += 0 // 1 回も出なかった答えも、下で見つける
	}
	for k, n := range total {
		if n == 0 {
			t.Errorf("「%s」が 1 回も起きなかった（確かめになっていない）: %v", k, total)
		}
	}
}

// openCompareWalk は、種で決まる順に出来事を 150 回起こし、1 つごとにくらべる。返すのは、出来事の成功の数と、答えの種類の数。
func openCompareWalk(t *testing.T, seed uint64) map[string]int {
	w := newDMW(t)
	ctx := context.Background()
	ch := channel.NewService(w.pool)
	t.Logf("種 %d", seed)
	rnd := rand.New(rand.NewPCG(seed, 0))

	// 人は、オーナー 1・メンバー 4・まだ入っていない 1。もう 1 つのワークスペースにも、同じ人を入れて混ざらないことを見る。
	people := []int64{w.owner}
	for i := range 4 {
		people = append(people, w.member(t, fmt.Sprintf("人%d", i%2))) // 同じ表示名の人もいる
	}
	people = append(people, w.named(t, "tn", "そと"))
	second := mustCreate(t, w.svc, people[1], "もう 1 つ")
	addMember(t, w.svc, second.Workspace.ID, people[2])
	if _, err := w.svc.StartDM(ctx, people[1], second.Workspace.ID, people[2]); err != nil {
		t.Fatal(err)
	}

	// 並びがくらべられるように、はじめから DM をいくつか作っておく（1 つおきに発言あり・空）。
	for i, p := range [][2]int{{0, 1}, {0, 2}, {1, 2}, {3, 1}, {4, 0}, {3, 4}} {
		id := w.startDM(t, people[p[0]], people[p[1]])
		if i%2 == 0 {
			w.send(t, id, people[p[1]], "はじめ")
		}
	}

	names := []string{"a-b", "ab", "a_c", "AB2", "Zed", "あ", "ア", "漢字", "😀", "ａｂｃ", "10", "9"}
	owner := func() int64 {
		id, err := membership.OwnerID(ctx, w.pool, w.wid, membership.NoLock)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	one := func(list []int64) int64 { return list[rnd.IntN(len(list))] }
	// pick は、SQL で選んだ番号の中から 1 つ選ぶ（なければ 0。0 を渡した操作は断られるだけ）。
	pick := func(sql string, args ...any) int64 {
		rows, err := w.pool.Query(ctx, sql, args...)
		if err != nil {
			t.Fatal(err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			t.Fatal(err)
		}
		if len(ids) == 0 {
			return 0
		}
		return one(ids)
	}
	// 種類は引数にせず文に書く（引数にすると索引が使えず、テストの DB にたまった全部の会話を読む）。
	conv := func(kind string) int64 {
		if kind == "dm" {
			return pick(`SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'dm' ORDER BY id`, w.wid)
		}
		return pick(`SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'channel' AND deleted_at IS NULL ORDER BY id`, w.wid)
	}
	in := func(conversationID int64) int64 { // その会話に入っている人
		return pick(`SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY user_id`, conversationID)
	}
	away := func() int64 { // 今のメンバーでない人（いなければ、だれか）
		if id := pick(`SELECT id FROM users u WHERE id = ANY($2) AND NOT EXISTS (
			SELECT 1 FROM workspace_members m WHERE m.workspace_id = $1 AND m.user_id = u.id AND m.status = 'active') ORDER BY id`, w.wid, people); id != 0 {
			return id
		}
		return one(people)
	}
	// 成功でも何も変わらなかったものは errSame にして、「起きた」に数えない。
	errSame := errors.New("何も変わらなかった")
	changed := func(yes bool, err error) error {
		if err == nil && !yes {
			return errSame
		}
		return err
	}
	exec := func(sql string, args ...any) error {
		tag, err := w.pool.Exec(ctx, sql, args...)
		return changed(tag.RowsAffected() > 0, err)
	}
	// 出来事。断られるもの（やめた人の送信など）もそのまま試す。本当に変わった数を返す。
	ops := []struct {
		name string
		run  func() error
	}{
		{"チャンネルを作る", func() error {
			_, err := ch.Create(ctx, owner(), w.wid, names[rnd.IntN(len(names))], []string{"", "説明"}[rnd.IntN(2)], rnd.IntN(2) == 0, newKey(t))
			return err
		}},
		{"チャンネルを削除する", func() error { _, err := ch.Delete(ctx, owner(), w.wid, conv("channel")); return err }},
		{"チャンネルに入る", func() error {
			already, err := ch.Join(ctx, one(people), w.wid, conv("channel"))
			return changed(!already, err)
		}},
		{"チャンネルから抜ける", func() error {
			id := conv("channel")
			left, err := ch.Leave(ctx, in(id), w.wid, id)
			return changed(left, err)
		}},
		{"チャンネルに招待する", func() error {
			// 全員のチャンネルのほか（全員のチャンネルには、もうみんな入っている）。招待する人は、入っている人から選ぶ。
			id := pick(`SELECT id FROM conversations WHERE workspace_id = $1 AND kind = 'channel' AND NOT is_general AND deleted_at IS NULL ORDER BY id`, w.wid)
			already, err := ch.Invite(ctx, in(id), w.wid, id, one(people))
			return changed(!already, err)
		}},
		{"DM を始める", func() error {
			// もう始めてある DM を開いただけなら、何も変わらない。始めた人の印の数で見る。
			opened := func() int64 {
				return pick(`SELECT count(*) FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id
				              WHERE c.workspace_id = $1 AND cm.opened_dm`, w.wid)
			}
			before := opened()
			_, err := w.svc.StartDM(ctx, one(people), w.wid, one(people))
			return changed(opened() != before, err)
		}},
		{"DM に送る", func() error {
			id := conv("dm")
			_, err := w.msg.Send(ctx, in(id), w.wid, id, "本文", newKey(t))
			return err
		}},
		{"チャンネルに送る", func() error {
			_, err := w.msg.Send(ctx, one(people), w.wid, conv("channel"), "本文", newKey(t))
			return err
		}},
		// 先に始まった送信があとの番号を取った形・同じ時刻（どちらも、ふつうの操作だけでは毎回は作れないので、時刻を直す）。
		{"番号の順と時刻の順を逆にする", func() error {
			// 発言が 2 つ以上ある DM を選び、いちばん新しい番号の時刻を、どれよりも前にする。
			id := pick(`SELECT c.id FROM conversations c WHERE c.workspace_id = $1 AND c.kind = 'dm'
			              AND (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id) > 1 ORDER BY c.id`, w.wid)
			return exec(`UPDATE messages SET created_at = (SELECT min(created_at) FROM messages WHERE conversation_id = $1) - interval '1 hour'
			              WHERE conversation_id = $1 AND seq = (SELECT max(seq) FROM messages WHERE conversation_id = $1)`, id)
		}},
		{"時刻をそろえる", func() error {
			return exec(`UPDATE messages SET created_at = '2026-01-01' WHERE conversation_id = $1 AND created_at <> '2026-01-01'`, conv("dm"))
		}},
		{"キックする", func() error { _, err := w.svc.Kick(ctx, owner(), w.wid, one(people), newKey(t)); return err }},
		{"やめる", func() error { _, err := w.svc.Leave(ctx, one(people), w.wid, newKey(t)); return err }},
		{"譲る", func() error { _, err := w.svc.TransferOwner(ctx, owner(), w.wid, one(people), newKey(t)); return err }},
		{"リンクで入る・入り直す", func() error {
			// 使ったリンクは無効にする。残すと、使えるリンクの上限（10 個）に当たり、途中からだれも入り直せなくなる。
			// リンク作りと無効化は必ずできるはずなので、断られたらテストを落とす。
			c, err := w.inv.Create(ctx, owner(), w.wid, newKey(t))
			if err != nil {
				t.Fatalf("リンクを作れない: %v", err)
			}
			j, joinErr := w.inv.Join(ctx, away(), c.Invite.Token)
			if err := w.inv.Revoke(ctx, owner(), w.wid, c.Invite.ID); err != nil {
				t.Fatalf("リンクを無効にできない: %v", err)
			}
			return changed(!j.AlreadyMember, joinErr)
		}},
		{"表示名を変える", func() error {
			return exec(`UPDATE users SET display_name = $2 WHERE id = $1 AND display_name <> $2`, one(people), fmt.Sprintf("名前%d", rnd.IntN(3)))
		}},
	}
	const join, lateJoin = "リンクで入る・入り直す", "後半（75 歩目から）に入る・入り直す" // 途中から人が減る一方になっていないか
	joinAt := slices.IndexFunc(ops, func(op struct {
		name string
		run  func() error
	}) bool {
		return op.name == join
	})
	seen := map[string]int{lateJoin: 0}
	for _, op := range ops {
		seen[op.name] = 0
	}
	for step := range 150 {
		// 入り直しを多めにする（やめる・キックで、だれもいなくなるのを防ぐ）。
		i := rnd.IntN(len(ops) + 3)
		if i >= len(ops) {
			i = joinAt
		}
		if ops[i].run() == nil {
			seen[ops[i].name]++
			if i == joinAt && step >= 75 {
				seen[lateJoin]++
			}
		}
		// 12 組（人 6 × ワークスペース 2）を、3 本ずつ同時に読む（出来事はもう終わっているので、同時でも答えは変わらない）。
		type pair struct {
			want, got       Detail
			wantErr, gotErr error
		}
		wids := []int64{w.wid, second.Workspace.ID}
		pairs := make([]pair, len(wids)*len(people))
		var wg sync.WaitGroup
		slots := make(chan struct{}, 3) // 同時に読むのは 3 本まで（5 つの種が並んで動くので、DB の接続を使いすぎない）
		for k := range pairs {
			wg.Go(func() {
				slots <- struct{}{}
				defer func() { <-slots }()
				uid, wid := people[k%len(people)], wids[k/len(people)]
				pairs[k].want, pairs[k].wantErr = openReadApart(ctx, w.pool, uid, wid)
				pairs[k].got, pairs[k].gotErr = w.svc.Get(ctx, uid, wid)
			})
		}
		wg.Wait()
		for a, wid := range wids {
			for b, uid := range people {
				p := pairs[a*len(people)+b]
				want, wantErr, got, gotErr := p.want, p.wantErr, p.got, p.gotErr
				if !errors.Is(gotErr, wantErr) || !reflect.DeepEqual(got, want) {
					t.Fatalf("%d 回目「%s」のあと、人 %d・ワークスペース %d の答えがちがう（種 %d）\n1 つの文: %+v, %v\n分けて読む: %+v, %v",
						step, ops[i].name, uid, wid, seed, got, gotErr, want, wantErr)
				}
				if gotErr != nil {
					seen[gotErr.Error()]++
					if !reflect.DeepEqual(got, Detail{}) {
						t.Fatalf("断ったのに中身を返した（N2）: %+v", got)
					}
					continue
				}
				seen[fmt.Sprintf("オーナー %v・DM %v", got.IsOwner, len(got.DMs) > 1)]++
				if !got.IsOwner {
					if got.ChannelCount != 0 {
						t.Fatalf("オーナーでない人に数を返した（N3）: %+v", got)
					}
					for _, c := range got.Conversations {
						if c.IsPrivate && !c.Joined {
							t.Fatalf("オーナーでない人に、入っていないプライベートを返した（N3）: %+v", c)
						}
					}
				}
			}
		}
	}
	return seen
}

// openTracer は、DB へ送った文を覚える（1 つずつの文と、まとめて送る Batch の両方）。
type openTracer struct {
	mu   sync.Mutex
	sqls []string
	args []any // 最後の文に渡した値
	rows int64 // 最後の文で、DB が返した行の数
}

func (tr *openTracer) add(sql string) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.sqls = append(tr.sqls, sql)
}

func (tr *openTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	tr.add(data.SQL)
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.args = data.Args
	return ctx
}
func (tr *openTracer) TraceQueryEnd(_ context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.rows = data.CommandTag.RowsAffected()
}
func (tr *openTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	tr.add("BATCH")
	return ctx
}
func (tr *openTracer) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}
func (tr *openTracer) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)     {}

// openPoolWith は、設定を変えた別の束を作る（製品と同じ見張りも付ける）。
func openPoolWith(t *testing.T, change func(*pgxpool.Config)) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	change(cfg)
	// 空いていた接続の確かめ（ping）をしない。1 秒より長く空くと pgx が ping を送り、通信を切る・離れるテストの数え方に混ざる
	// （ping には呼び出し元の打ち切りが届かないので、離れるテストでは、接続をつかんだまま待ちつづける）。
	cfg.ShouldPing = func(context.Context, pgxpool.ShouldPingParams) bool { return false }
	sqlwatch.Attach(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// V1：どの立場の人が開いても、DB へ送るのは 1 つの文だけ（まとまりの始め・確定もない）。
// W4：今のメンバーでない人には、DB がチャンネル・DM の行を返さない（席の 1 行だけ）。返しても Go の側が断るので、
// 答えだけを見ていると崩れに気づけない。だから、返った行の数を見る。
func TestOpenReadSendsOneStatement(t *testing.T) {
	w := newDMW(t)
	ctx := context.Background()
	member, left, kicked, never := w.member(t, "メンバー"), w.member(t, "やめた"), w.member(t, "キック"), w.named(t, "tn", "そと")
	w.send(t, w.startDM(t, member, w.owner), member, "こんにちは")
	// やめる・キックの前に、見えうるものを増やしておく（SQL の絞り忘れがあれば、席の 1 行より多く返って分かる）。
	if _, err := channel.NewService(w.pool).Create(ctx, w.owner, w.wid, "もう 1 つ", "", false, newKey(t)); err != nil {
		t.Fatal(err)
	}
	w.startDM(t, left, member)
	w.startDM(t, kicked, member)
	w.leave(t, left)
	w.kick(t, kicked)

	tr := &openTracer{}
	svc := NewService(openPoolWith(t, func(cfg *pgxpool.Config) { cfg.ConnConfig.Tracer = tr }))
	for _, c := range []struct {
		name string
		uid  int64
		want error
		rows int64
	}{
		{"オーナー", w.owner, nil, 3}, // チャンネル 2 つと、DM
		{"メンバー", member, nil, 3},  // 相手が始めただけの DM は入らない
		{"やめた人", left, ErrLeft, 1},
		{"キックされた人", kicked, ErrKicked, 1},
		{"入ったことがない人", never, ErrNotFound, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr.mu.Lock()
			tr.sqls = nil
			tr.mu.Unlock()
			if _, err := svc.Get(ctx, c.uid, w.wid); !errors.Is(err, c.want) {
				t.Fatalf("err = %v、ほしいのは %v", err, c.want)
			}
			tr.mu.Lock()
			defer tr.mu.Unlock()
			if tr.rows != c.rows {
				t.Errorf("DB が %d 行返した、ほしいのは %d 行", tr.rows, c.rows)
			}
			if len(tr.sqls) != 1 {
				t.Fatalf("DB へ %d 回送った、ほしいのは 1 回:\n%s", len(tr.sqls), strings.Join(tr.sqls, "\n---\n"))
			}
			// 読むだけの文であること。送った文を、読むだけのまとまりの中でもう 1 度送り、DB に確かめさせる
			// （書きこみや行の鍵がまざると、DB が断る。前は Get 自身が読むだけのまとまりで守っていた）。
			tx, err := w.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			if _, err := tx.Exec(ctx, tr.sqls[0], tr.args...); err != nil {
				t.Errorf("読むだけのまとまりで送れない文になった: %v", err)
			}
		})
	}
}

// openCutConn は、決めたバイト数を読んだところで切れる通信（DB・通信の故障のまね）。limit が負なら切れない。
type openCutConn struct {
	net.Conn
	left *atomic.Int64
	read *atomic.Int64
}

var errOpenCut = errors.New("テスト：通信が切れた")

func (c *openCutConn) Read(b []byte) (int, error) {
	left := c.left.Load()
	if left == 0 {
		_ = c.Close()
		return 0, errOpenCut
	}
	if left > 0 && int64(len(b)) > left {
		b = b[:left]
	}
	n, err := c.Conn.Read(b)
	c.read.Add(int64(n))
	if left > 0 {
		c.left.Add(-int64(n))
	}
	return n, err
}

// V4：返事のどこで通信が切れても、エラーになる。「見つかりません」・「退出になりました」・途中までの一覧にはならない。
// 切れたあとも、つかんだままの接続は残らない（束は 1 本だけなので、残れば次の読みが進まない）。
func TestOpenReadCutAnywhere(t *testing.T) {
	w := newDMW(t)
	ctx := context.Background()
	member := w.member(t, "メンバー")
	for i := range 5 {
		if _, err := channel.NewService(w.pool).Create(ctx, w.owner, w.wid, fmt.Sprintf("ch%d", i), "説明", false, newKey(t)); err != nil {
			t.Fatal(err)
		}
		w.send(t, w.startDM(t, member, w.member(t, fmt.Sprintf("相手%d", i))), member, "こんにちは")
	}

	var left, read atomic.Int64
	left.Store(-1)
	pool := openPoolWith(t, func(cfg *pgxpool.Config) {
		cfg.MaxConns = 1
		dial := cfg.ConnConfig.DialFunc
		cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := dial(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &openCutConn{Conn: c, left: &left, read: &read}, nil
		}
	})
	svc := NewService(pool)
	// 切れない読み。接続を作り、文の準備も済ませておく（切るのは、答えの行だけになるように）。
	// 束は 1 本だけなので、前の切れた読みが接続をつかんだままなら、ここが進まず、見切りで落ちる。
	get := func() Detail {
		t.Helper()
		left.Store(-1)
		ctx, cancel := context.WithTimeout(ctx, testwait.GiveUp)
		defer cancel()
		d, err := svc.Get(ctx, member, w.wid)
		if err != nil {
			t.Fatalf("切れていないのに開けない: %v", err)
		}
		return d
	}
	get()
	read.Store(0)
	want := get()
	total := read.Load()
	if len(want.Conversations) != 6 || len(want.DMs) != 5 || total < 200 {
		t.Fatalf("用意がちがう: チャンネル %d・DM %d・返事 %d バイト", len(want.Conversations), len(want.DMs), total)
	}
	cuts := 0
	for at := int64(0); at < total; at += 7 { // 行の中でも境目でも切れるように、半端な数ずつ進める
		get()
		left.Store(at)
		d, err := svc.Get(ctx, member, w.wid)
		if err == nil {
			t.Fatalf("%d バイトで切れたのに、成功を返した: %+v", at, d)
		}
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrLeft) || errors.Is(err, ErrKicked) {
			t.Fatalf("%d バイトで切れたのが、「%v」になった（画面が覚えた場所を消す）", at, err)
		}
		if !errors.Is(err, errOpenCut) {
			t.Fatalf("%d バイトで切れた訳が、エラーから分からない: %v", at, err)
		}
		if !reflect.DeepEqual(d, Detail{}) {
			t.Fatalf("%d バイトで切れたのに、中身を返した: %+v", at, d)
		}
		cuts++
	}
	if !reflect.DeepEqual(get(), want) {
		t.Error("切れたあとの読み直しが、前と同じでない")
	}
	t.Logf("返事 %d バイトを %d か所で切った", total, cuts)
}

// openHangConn は、決めたバイト数を読んだところで相手が離れる通信。離れたあと、pgx が通信を打ち切る（期限を過去にする）まで待ってから
// 続きを読む。だから、打ち切りより先に答えが届ききってしまうことはない。
type openHangConn struct {
	net.Conn
	h *openHang
}

type openHang struct {
	left   atomic.Int64 // 負なら離れない
	mu     sync.Mutex
	leave  func()        // 離れる（読みの札を打ち切る）
	halted chan struct{} // pgx が通信を打ち切ったら閉じる
}

func (h *openHang) arm(at int64, leave func()) {
	h.mu.Lock()
	h.leave, h.halted = leave, make(chan struct{})
	h.mu.Unlock()
	h.left.Store(at)
}

func (c *openHangConn) SetDeadline(at time.Time) error {
	err := c.Conn.SetDeadline(at)
	c.h.mu.Lock()
	defer c.h.mu.Unlock()
	if c.h.left.Load() == 0 && c.h.halted != nil {
		close(c.h.halted)
		c.h.halted = nil
	}
	return err
}

func (c *openHangConn) Read(b []byte) (int, error) {
	left := c.h.left.Load()
	if left == 0 {
		c.h.mu.Lock()
		leave, halted := c.h.leave, c.h.halted
		c.h.mu.Unlock()
		if halted != nil {
			leave()
			select {
			case <-halted:
			case <-testwait.After():
				return 0, errors.New("テスト：離れたのに、通信が打ち切られない")
			}
		}
	}
	if left > 0 && int64(len(b)) > left {
		b = b[:left]
	}
	n, err := c.Conn.Read(b)
	if left > 0 {
		c.h.left.Add(-int64(n))
	}
	return n, err
}

// openAcquireTracer は、接続を取りに行くたびに知らせる。
type openAcquireTracer struct {
	openTracer
	started chan struct{}
}

func (tr *openAcquireTracer) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	select {
	case tr.started <- struct{}{}:
	default:
	}
	return ctx
}
func (tr *openAcquireTracer) TraceAcquireEnd(context.Context, *pgxpool.Pool, pgxpool.TraceAcquireEndData) {
}

// V4：読む前・接続を待つ間・答えを読む途中のどこで相手が離れても、打ち切りだと分かるエラーを返す（「見つかりません」にしない。5.1 の D5）。
// そのあとの読みも進む（束は 1 本だけなので、接続をつかんだままなら進まない）。
func TestOpenReadCanceled(t *testing.T) {
	w := newDMW(t)
	w.send(t, w.startDM(t, w.owner, w.member(t, "相手")), w.owner, "こんにちは")
	canceled := func(t *testing.T, where string, d Detail, err error) {
		t.Helper()
		if !errors.Is(err, context.Canceled) || !reflect.DeepEqual(d, Detail{}) {
			t.Fatalf("%s：Get = %+v, %v、ほしいのは空と context.Canceled", where, d, err)
		}
	}
	// 離れたあとも開ける。
	open := func(t *testing.T, svc *Service) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		if d, err := svc.Get(ctx, w.owner, w.wid); err != nil || len(d.Conversations) != 1 || len(d.DMs) != 1 {
			t.Fatalf("離れたあとの読みが進まない: %+v, %v", d, err)
		}
	}

	t.Run("読む前", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		d, err := w.svc.Get(ctx, w.owner, w.wid)
		canceled(t, "読む前", d, err)
	})

	t.Run("接続を待つ間", func(t *testing.T) {
		tr := &openAcquireTracer{started: make(chan struct{}, 1)}
		pool := openPoolWith(t, func(cfg *pgxpool.Config) { cfg.MaxConns = 1; cfg.ConnConfig.Tracer = tr })
		held, err := pool.Acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		defer held.Release()
		<-tr.started // 上の Acquire の分
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		type answer struct {
			d   Detail
			err error
		}
		done := make(chan answer, 1)
		svc := NewService(pool)
		go func() {
			d, err := svc.Get(ctx, w.owner, w.wid)
			done <- answer{d, err}
		}()
		select {
		case <-tr.started: // 接続を取りに行った（1 本しかない接続はここが持っているので、もらえないまま離れることになる）
		case <-testwait.After():
			t.Fatal("接続を取りに行かない")
		}
		cancel()
		select {
		case a := <-done:
			canceled(t, "接続を待つ間", a.d, a.err)
		case <-testwait.After():
			t.Fatal("離れたのに、接続を待ちつづけている")
		}
		held.Release()
		open(t, svc)
	})

	t.Run("答えを読む途中", func(t *testing.T) {
		h := &openHang{}
		h.left.Store(-1)
		svc := NewService(openPoolWith(t, func(cfg *pgxpool.Config) {
			cfg.MaxConns = 1
			dial := cfg.ConnConfig.DialFunc
			cfg.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
				c, err := dial(ctx, network, addr)
				if err != nil {
					return nil, err
				}
				return &openHangConn{Conn: c, h: h}, nil
			}
		}))
		for _, at := range []int64{0, 3, 40, 90, 150} { // 答えが来る前・行の頭・行の途中
			open(t, svc) // 接続を作り、文の準備も済ませておく
			ctx, cancel := context.WithCancel(context.Background())
			h.arm(at, cancel)
			d, err := svc.Get(ctx, w.owner, w.wid)
			cancel()
			if h.left.Load() != 0 {
				t.Fatalf("%d バイトまで届かず、離れる場面にならなかった", at)
			}
			canceled(t, fmt.Sprintf("%d バイト読んだところ", at), d, err)
			h.left.Store(-1)
		}
		open(t, svc)
	})
}

// 行の組み立て（W6）：空の行は数えない・状態が先・知らない種類は黙って飛ばさない。
func TestOpenDetailOf(t *testing.T) {
	text := func(s string) pgtype.Text { return pgtype.Text{String: s, Valid: true} }
	seat := seatRow{status: "active", isOwner: true, workspace: Workspace{ID: 5, Name: "名前"}}
	with := func(kind string) seatRow {
		r := seat
		r.kind, r.id = text(kind), pgtype.Int8{Int64: 9, Valid: true}
		return r
	}

	d, err := detailOf([]seatRow{seat})
	if want := (Detail{Workspace: seat.workspace, IsOwner: true, Conversations: []Conversation{}, DMs: []DM{}}); err != nil || !reflect.DeepEqual(d, want) {
		t.Errorf("見えるものがないとき = %+v, %v、ほしいのは %+v", d, err, want)
	}
	d, err = detailOf([]seatRow{with("channel"), with("dm")})
	if err != nil || len(d.Conversations) != 1 || len(d.DMs) != 1 || d.ChannelCount != 1 {
		t.Errorf("チャンネル 1・DM 1 = %+v, %v（DM は数に入れない）", d, err)
	}
	if d, err := detailOf([]seatRow{with("channel"), with("note")}); err == nil || !strings.Contains(err.Error(), "note") || !reflect.DeepEqual(d, Detail{}) {
		t.Errorf("知らない種類 = %+v, %v、種類の名前の入ったエラーのはず", d, err)
	}
	for status, want := range map[string]error{"left": ErrLeft, "kicked": ErrKicked} {
		r := with("channel") // SQL が絞り忘れて中身が付いてきても、返さない（N2）
		r.status = status
		if d, err := detailOf([]seatRow{r}); !errors.Is(err, want) || !reflect.DeepEqual(d, Detail{}) {
			t.Errorf("%s = %+v, %v、ほしいのは空と %v", status, d, err, want)
		}
	}
}
