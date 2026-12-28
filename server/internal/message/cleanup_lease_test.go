package message

import (
	"context"
	"fmt"
	"github.com/pirishiki/raisechat/server/internal/db"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 片づけの「処理中の期限」（file_deletions.locked_until）と、起動直後の片づけのテスト（PR #25 のレビューの直し）。
// 根拠：DB 設計書の file_deletions、機能定義書 F-16「片づけ」。

// atcQueueRaw は、待ち行列に名前を 1 つ入れる。
func atcQueueRaw(t *testing.T, e atcEnv, key string) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(), `INSERT INTO file_deletions (object_key, locked_until) VALUES ($1, NULL)`, key); err != nil {
		t.Fatal(err)
	}
}

// atcQueueFirst は、待ち行列に名前を 1 つ、いちばん古い日付（1970 年）で入れる。片づけは古い順に取るので、
// 1 回の片づけで必ず取られる（ほかのテストの行や前の回の残りが、先に 100 個以上並んでいても）。
// 1 回の片づけで何が起きるかを確かめるテストで使う。
func atcQueueFirst(t *testing.T, e atcEnv, key string) {
	t.Helper()
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO file_deletions (object_key, created_at, locked_until) VALUES ($1, '1970-01-01', NULL)`, key); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE object_key = $1`, key)
	})
}

// 置き場から消している間、待ち行列の行の鍵を持たない。アップロードの入れ直し（db.RequeueFile。期限を新しくする）は待たずに入り、
// その行は片づけに消されずに残って、10 分たったあとに消える。
func TestFileDeletionNoLockDuringRemove(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	k := "atc-lease-" + tKey()
	atcQueueFirst(t, e, k)
	var stepErr error
	e.store.BeforeRemove = func(key string) {
		if key != k {
			return
		}
		// 入れ直しは、本番と同じく日付を今の時刻にする（いちばん古い日付のままにはならない）。
		// 鍵を持っていれば、ここで待たされて期限切れになる。
		ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		_, stepErr = db.RequeueFile(ctx, e.pool, k)
	}
	if _, err := e.svc.ProcessFileDeletions(context.Background()); err != nil {
		t.Fatal(err)
	}
	e.store.BeforeRemove = nil
	if stepErr != nil {
		t.Fatalf("消している途中の入れ直しが待たされた（鍵を持ったまま置き場を待っている？）: %v", stepErr)
	}
	if !e.queued(t, k) {
		t.Fatal("消している途中に入れ直した名前が、待ち行列から消えた（入れ直しのあとに置かれたファイルが残り続ける）")
	}
	// 入れ直した名前は 10 分待つ。たったあとは、今の時刻なので、ほかの行のうしろに並ぶ。届くまで続ける。
	e.waited(t, k)
	e.mustDrainDeletions(t, context.Background(), k)
	if e.queued(t, k) {
		t.Error("次の回にも、入れ直した名前が消えない")
	}
}

// 期限の間の行は、ほかの片づけが取らない。期限が切れたら（サーバーが途中で止まった、など）取って消す。
func TestFileDeletionLeaseSkipsAndExpires(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	k := "atc-lease-" + tKey()
	atcQueueRaw(t, e, k)
	if _, err := e.pool.Exec(ctx, `UPDATE file_deletions SET locked_until = clock_timestamp() + interval '10 minutes' WHERE object_key = $1`, k); err != nil {
		t.Fatal(err)
	}
	// 待ち行列の終わりまで回す（自分の行の順番が来ても、飛ばすことを確かめる）。
	e.mustDrainDeletions(t, ctx, k)
	if !e.queued(t, k) {
		t.Fatal("ほかの片づけが処理中（期限の間）の行を消した")
	}
	for _, r := range e.store.Removed {
		if r == k {
			t.Fatal("期限の間の行のファイルを、置き場から消しに行った")
		}
	}
	if _, err := e.pool.Exec(ctx, `UPDATE file_deletions SET locked_until = clock_timestamp() - interval '1 second' WHERE object_key = $1`, k); err != nil {
		t.Fatal(err)
	}
	e.mustDrainDeletions(t, ctx, k)
	if e.queued(t, k) {
		t.Error("期限が切れた行が、消えない")
	}
}

// 置き場で消せなかった行は、期限を空に戻す（直ったら、次の回にすぐ試せる）。
func TestFileDeletionFailureClearsLease(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	k := "atc-lease-" + tKey()
	atcQueueFirst(t, e, k)
	tried := false
	e.store.BeforeRemove = func(key string) {
		if key == k {
			tried = true
		}
	}
	e.store.SetFail(false, false, true)
	_, _ = e.svc.ProcessFileDeletions(context.Background())
	e.store.SetFail(false, false, false)
	e.store.BeforeRemove = nil
	if !tried {
		t.Fatal("片づけが、自分の名前を消しに行っていない（確かめになっていない）")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1 AND locked_until IS NULL`, k); n != 1 {
		t.Errorf("消せなかった行に期限が残っている（または行がない）: %d", n)
	}
}

// 片づけのループは、起動してすぐに 1 回動く（1 時間より短い間隔で起動し直しが続いても、送らなかった添付が片づく）。
func TestCleanupLoopRunsAtStart(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	old := e.png(t, e.w.a)
	e.age(t, old.ID, 25)
	ko := e.objKey(t, old.ID)
	// もう 10 分たった名前（いま片づく行の名前は、10 分たってからなので、この回では消えない）。
	ripe := "atc-ripe-" + tKey()
	atcQueueRaw(t, e, ripe)
	if err := e.store.Put(context.Background(), ripe, strings.NewReader("x"), 1, "image/png"); err != nil {
		t.Fatal(err)
	}
	// 刻みの 1 回では片づかないよう、刻みを見切りよりずっと長くする（起動してすぐの 1 回だけを見る）。
	e.svc.fileCleanupEvery, e.svc.unsentCleanupEvery = 24*time.Hour, 24*time.Hour
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		e.svc.RunCleanupLoop(ctx)
		close(done)
	}()
	defer func() {
		cancel()
		<-done
	}()
	deadline := time.Now().Add(testwait.GiveUp)
	for time.Now().Before(deadline) {
		if !e.exists(t, old.ID) && !e.queued(t, ripe) {
			if _, ok := e.store.Get(ripe); ok {
				t.Fatal("待ち行列から消えたのに、置き場のファイルが残っている")
			}
			if !e.queued(t, ko) {
				t.Fatal("行が消えたのに、名前が待ち行列にない（10 分待つはず）")
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Errorf("起動から見切り（合否ではない）まで待っても片づけが動かない（行がある %v・待ち行列にある %v）", e.exists(t, old.ID), e.queued(t, ripe))
}

// 片づけのループの刻みは、本番では置き場が 1 分、送らなかった添付が 1 時間（F-16「片づけ」）。
// テストは刻みを変えて動かすので、既定の長さは、ここで確かめる。
func TestCleanupLoopDefaultIntervals(t *testing.T) {
	s := NewService(nil)
	if s.fileCleanupEvery != time.Minute || s.unsentCleanupEvery != time.Hour {
		t.Errorf("刻み = %v・%v、ほしいのは 1m0s・1h0m0s", s.fileCleanupEvery, s.unsentCleanupEvery)
	}
	// 本番の長さそのもの（要件定義書の Q-274。テストは刻みを変えて動かし、持ち時間には当たらないので、数として見る）。
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"置き場から消す刻み（定数）", fileCleanupInterval, time.Minute},
		{"送らなかった添付を消す刻み（定数）", unsentCleanupInterval, time.Hour},
		{"送らなかった添付を残す長さ", UnsentLifetime, 24 * time.Hour},
		{"入れ終わっていない添付を残す長さ（Q-287）", StuckUploadLifetime, time.Hour},
		{"置き場で 1 つ消すのを待つ長さ", fileDeletionTimeout, 30 * time.Second},
		{"取った行の処理中の期限", fileDeletionLease, time.Hour},
		{"終わりの文の持ち時間", fileDeletionEndTimeout, 10 * time.Second},
		{"アップロードの失敗で行を消す長さ", uploadFailCleanupTimeout, 10 * time.Second},
		{"入れ終わる前に消えた行の名前を消す長さ", uploadDiscardTimeout, 30 * time.Second},
		{"ファイルがなかったときに行を読み直す長さ", fileRecheckTimeout, 5 * time.Second},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、ほしいのは %v", c.name, c.got, c.want)
		}
	}
}

// 置き場から消している途中に ctx が切れても（サーバーを止めた など）、消せた行は待ち行列から外し、
// 消せなかった行は期限を空に戻す（期限の 1 時間、誰にも取られずに止まらない）。
func TestFileDeletionCtxCancelledMidway(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	good, bad := "atc-ctx-a-"+tKey(), "atc-ctx-b-"+tKey()
	atcQueueFirst(t, e, good)
	atcQueueFirst(t, e, bad)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	e.store.RemoveFails = func(key string) bool { return key == bad }
	e.store.BeforeRemove = func(string) { cancel() }
	_, _ = e.svc.ProcessFileDeletions(ctx)
	e.store.BeforeRemove = nil
	e.store.RemoveFails = nil
	if e.queued(t, good) {
		t.Error("消せた名前が、ctx が切れたせいで待ち行列に残った")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE object_key = $1 AND locked_until IS NULL`, bad); n != 1 {
		t.Error("消せなかった名前の期限が、ctx が切れたせいで空に戻らない")
	}
}

// 取った行は、古い順（created_at、同じなら名前の順）に消しに行く。UPDATE の RETURNING は返す順が決まって
// いないので、並べ直さないと、止める合図で打ち切ったときに古い名前が残る（2026-12-19、上のテストが CI で揺れて見つけた）。
//
// 返す順は、DB が選ぶ結合のやり方で変わる。入れ子の結合なら、たまたま picked の順（古い順）になり、並べ直さなくても通る。
// そこで、このテストの片づけは「入れ子・並べて合わせる結合を使わない」設定のつなぎで動かし、ハッシュ結合にする。
// ハッシュ結合では、表を頭から読んだ順（表の中に置かれた順）に返りやすい。行を 1 つの文で、新しい行から先に入れて、
// 置かれた順を日付の順と逆にする。名前の順も日付の順と逆にする（名前だけで並べても、置かれた順のままでも、通らない）。
// 置かれた順は DB 次第なので、送った文の形も見る（下）。
func TestFileDeletionRemovesOldestFirst(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	const n = 30
	prefix := "atc-order-" + tKey() + "-"
	// 古い順にほしい名前。i が小さいほど古く、名前は古いほど大きい番号。最後に、同じ日付の 2 つ（名前の順）。
	want := make([]string, 0, n+2)
	for i := 0; i < n; i++ {
		want = append(want, fmt.Sprintf("%s%02d", prefix, n-i))
	}
	want = append(want, prefix+"same-a", prefix+"same-b")
	// 入れる順は、ほしい順の逆（新しい行・名前の大きい行から先）。1 つの文なので、たいてい表の中に続けて置かれる。
	keys := make([]string, 0, len(want))
	days := make([]int32, 0, len(want))
	for i := len(want) - 1; i >= 0; i-- {
		keys = append(keys, want[i])
		days = append(days, int32(min(i, n)))
	}
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})
	if _, err := e.pool.Exec(context.Background(),
		`INSERT INTO file_deletions (object_key, created_at, locked_until)
		 SELECT k, timestamptz '1970-01-01' + make_interval(days => d), NULL
		   FROM unnest($1::text[], $2::int[]) WITH ORDINALITY AS x(k, d, o)
		  ORDER BY o`, keys, days); err != nil {
		t.Fatal(err)
	}
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["enable_nestloop"] = "off"
	cfg.ConnConfig.RuntimeParams["enable_mergejoin"] = "off"
	// 表の中の置き場所は、消した行の空きに入ることがあり、いつも逆順になるとは限らない（直す前のコードで 10 回中 7 回落ちた）。
	// そこで、送った取る文そのものも見る：最後が「古い順・同じなら名前の順」で並べる形か（並べ直しを消す・名前の順を
	// 消す、どちらの直し忘れも毎回見つける）。
	tr := &claimSQLTracer{}
	cfg.ConnConfig.Tracer = tr
	sqlwatch.Attach(cfg) // ほかのテストのつなぎと同じく、見張りも付ける（先に付けた tr は残る）
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	svc := NewService(pool)
	svc.SetStore(e.store)
	var got []string
	e.store.BeforeRemove = func(key string) {
		if strings.HasPrefix(key, prefix) {
			got = append(got, key)
		}
	}
	_, perr := svc.ProcessFileDeletions(context.Background())
	e.store.BeforeRemove = nil
	if perr != nil {
		// 止める合図も置き場の失敗もないので、失敗は DB につながらないなど。原因の文を出して止める（並びの話にしない）。
		t.Fatalf("片づけが失敗した: %v", perr)
	}
	if !slices.Equal(got, want) {
		t.Errorf("消しに行った順が古い順でない\n得た: %v\nほしい: %v", got, want)
	}
	claim := tr.claimSQL()
	if claim == "" {
		t.Fatal("取る文（WITH picked AS MATERIALIZED）が送られていない（確かめになっていない）")
	}
	// 空白・改行をそろえてから、文の最後を見る。
	tail := strings.Join(strings.Fields(claim), " ")
	if !strings.HasSuffix(tail, "FROM claimed ORDER BY created_at, object_key") {
		t.Errorf("取る文の最後で、古い順・同じなら名前の順に並べていない:\n%s", tail)
	}
}

// claimSQLTracer は、片づけが送った取る文（WITH picked AS MATERIALIZED）を覚える。
type claimSQLTracer struct {
	mu  sync.Mutex
	sql string
}

func (c *claimSQLTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if strings.Contains(data.SQL, "WITH picked AS MATERIALIZED") {
		c.mu.Lock()
		c.sql = data.SQL
		c.mu.Unlock()
	}
	return ctx
}

func (c *claimSQLTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (c *claimSQLTracer) claimSQL() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sql
}

// 消せない名前が 1 回に取る数（100）以上たまっても、同じ回の片づけで、うしろの名前に順番が回る。
func TestFileDeletionFailedDoNotStarve(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	prefix := "atc-bad-" + tKey() + "-"
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO file_deletions (object_key, created_at, locked_until)
		 SELECT $1 || g, clock_timestamp() - interval '1 day', NULL FROM generate_series(1, $2::int) g`, prefix, fileDeletionBatch+5); err != nil {
		t.Fatal(err)
	}
	good := "atc-good-" + tKey()
	atcQueueRaw(t, e, good)
	e.store.RemoveFails = func(key string) bool { return strings.HasPrefix(key, prefix) }
	e.svc.runFileDeletions(ctx)
	e.store.RemoveFails = nil
	if e.queued(t, good) {
		t.Error("消せない名前のうしろの名前が、片づけで消えない")
	}
	if n := tCount(t, e.pool, `SELECT count(*) FROM file_deletions WHERE starts_with(object_key, $1) AND locked_until IS NULL`, prefix); n != fileDeletionBatch+5 {
		t.Errorf("消せなかった名前（期限が空のもの）= %d、%d のはず", n, fileDeletionBatch+5)
	}
	if _, err := e.pool.Exec(ctx, `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix); err != nil {
		t.Fatal(err)
	}
}

// 1 回に取るのは 100 個まで（期限を付ける行も 100 個まで。取りすぎると「100 × 30 秒 < 期限」の前提がくずれる）。
func TestFileDeletionClaimsAtMostBatch(t *testing.T) {
	e := atcNew(t, false)
	e.lockQueue(t)
	ctx := context.Background()
	prefix := "atc-cap-" + tKey() + "-"
	if _, err := e.pool.Exec(ctx,
		`INSERT INTO file_deletions (object_key, created_at, locked_until)
		 SELECT $1 || g, clock_timestamp() - interval '1 day', NULL FROM generate_series(1, $2::int) g`, prefix, fileDeletionBatch+50); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = e.pool.Exec(context.Background(), `DELETE FROM file_deletions WHERE starts_with(object_key, $1)`, prefix)
	})
	// 期限を付けた行の数は、置き場で最初の 1 つを消す前（行を消す前）に数える。前の回の残りで、もう期限の間の行は
	// 引いておく（ほかの片づけは鍵（lockQueue）で動かないので、この間に期限を付けるのは、この片づけだけ）。
	// 片づけが付ける期限（1 時間）だけを数える。入れたばかりの名前の待ち（10 分）は数えない。
	const leasedSQL = `SELECT count(*) FROM file_deletions WHERE locked_until > clock_timestamp() + interval '30 minutes'`
	leasedBefore := tCount(t, e.pool, leasedSQL)
	leased := -1
	e.store.BeforeRemove = func(string) {
		if leased < 0 {
			leased = tCount(t, e.pool, leasedSQL) - leasedBefore
		}
	}
	_, claimed, _, err := e.svc.processFileDeletions(ctx, nil)
	e.store.BeforeRemove = nil
	if err != nil {
		t.Fatal(err)
	}
	if claimed != fileDeletionBatch || leased != fileDeletionBatch {
		t.Errorf("取った数 = %d・期限を付けた行 = %d、どちらも %d のはず", claimed, leased, fileDeletionBatch)
	}
}
