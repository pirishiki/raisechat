package db_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47・Q-282・Q-284：確定の入り口（DB 設計書 5.1「確定の入り口」「作るときの名前」の表）の、決まりごとのテスト。
// 本物のテスト用 DB を使う。1 つのテストが 1 つの決まり（表の 1 行・1 つの言い回し）に当たる。
//
// 打ち切りの作り方：呼び出しの札に「見張り（probe）」の値を入れ、pgx の QueryTracer（TraceQueryStart・TraceQueryEnd）が、
// 送ろうとしている SQL の文を見て、狙った文の瞬間に、呼び出しの札を打ち切る。打ち切る関数は札の値として入っているので、
// 打ち切られない札（WithoutCancel の子）からも取り出せる。時間（15 秒）は待たない：WithCommitWindowForTests で縮める。
//
// 表のマスの一覧（名前の頭が表の行）：
//   - CommitToEnd：TestCommitToEnd*（打ち切り済み・確定を送る瞬間・確定のあとの 3 つ・期限）
//   - CommitOrStop：TestCommitOrStop*
//   - Rollback：TestRollback*
//   - ExecToEnd・ScanToEnd・ExecOrStop：TestExecToEnd*・TestScanToEnd*・TestExecOrStop*
//   - AfterCommit・KeepGoing：TestAfterCommit*・TestKeepGoing*
//   - ErrCommitWindow・WithCommitWindowForTests・CommitWindow・RollbackWindow：TestErrCommitWindow*・TestWithCommitWindowForTests*・TestWindowDurations
// 起きない（理由つき）：
//   - CommitToEnd を 2 回呼ぶ・巻き戻したあとに確定する：表に決まりがない（報告の「あいまいな所」）。
//   - 15 秒ちょうど：本物の 15 秒は待たない（Q-268）。縮めた期限が切れるのを待つことで、同じ経路を通す。

// ---- 道具 ----

type probeKey struct{}

// probe は、1 つの呼び出しの SQL を見張る値。札に入れておく。
type probe struct {
	mu      sync.Mutex
	seen    []string
	cancel  context.CancelFunc
	onStart func(ctx context.Context, sql string)
	onEnd   func(ctx context.Context, sql string)
}

func (p *probe) record(sql string) {
	p.mu.Lock()
	p.seen = append(p.seen, sql)
	p.mu.Unlock()
}

// count は、sub を含む文が何回送られたか。
func (p *probe) count(sub string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, s := range p.seen {
		if strings.Contains(s, sub) {
			n++
		}
	}
	return n
}

// probeTracer は、pgx の QueryTracer。札に probe が入っているときだけ働く。
type probeTracer struct{}

func (probeTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if p, ok := ctx.Value(probeKey{}).(*probe); ok {
		p.record(data.SQL)
		if p.onStart != nil {
			p.onStart(ctx, data.SQL)
		}
	}
	return ctx
}

func (probeTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	// 終わった文の SQL は、End では分からないので、直前の Start の文を使う。
	if p, ok := ctx.Value(probeKey{}).(*probe); ok && p.onEnd != nil {
		p.mu.Lock()
		last := ""
		if len(p.seen) > 0 {
			last = p.seen[len(p.seen)-1]
		}
		p.mu.Unlock()
		p.onEnd(ctx, last)
	}
}

// openPool は、見張りつきのテスト用のつなぎ先を作る（pgxpool.ParseConfig → Tracer → sqlwatch.Attach → NewWithConfig）。
func openPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Tracer = probeTracer{}
	sqlwatch.Attach(cfg)
	ctx := testwait.Context(t)
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// env は、テストが使う表のある DB。表は、テストごとに別の名前で作り、終わると消す（ほかのテストの表を使わない）。
type env struct {
	pool  *pgxpool.Pool
	table string
}

func newEnv(t *testing.T) env {
	t.Helper()
	pool := openPool(t)
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	table := "cxe_" + hex.EncodeToString(b)
	ctx := testwait.Context(t)
	if _, err := pool.Exec(ctx, "CREATE TABLE "+table+" (id serial PRIMARY KEY, v text UNIQUE NOT NULL)"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
		defer cancel()
		_, _ = pool.Exec(c, "DROP TABLE IF EXISTS "+table)
	})
	return env{pool: pool, table: table}
}

// rows は、値 v の行が何行あるか（確かめるための読み取り。別の札で読む）。
func (e env) rows(t *testing.T, v string) int {
	t.Helper()
	var n int
	if err := e.pool.QueryRow(testwait.Context(t), "SELECT count(*) FROM "+e.table+" WHERE v = $1", v).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (e env) insertSQL(marker string) string {
	return "/* " + marker + " */ INSERT INTO " + e.table + " (v) VALUES ($1)"
}

// request は、見張りつきで、あとから打ち切れる呼び出しの札を作る。
func request(t *testing.T) (context.Context, *probe) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	p := &probe{cancel: cancel}
	return context.WithValue(ctx, probeKey{}, p), p
}

// cancelOn は、sql が marker を含む文の Start の瞬間に、呼び出しの札を打ち切る見張りを入れる。
func (p *probe) cancelAtStart(marker string) {
	p.onStart = func(_ context.Context, sql string) {
		if strings.Contains(sql, marker) {
			p.cancel()
		}
	}
}

// blockUntilDone は、marker を含む文の Start で、その文の札（期限つき）が切れるまで止まる。
// 縮めた確定の期限が切れるのを待つため（見切りは testwait。合否には使わない）。
func (p *probe) blockAtStart(marker string) {
	p.onStart = func(ctx context.Context, sql string) {
		if strings.Contains(sql, marker) {
			select {
			case <-ctx.Done():
			case <-testwait.After(): // 見切り（合否ではない）
			}
		}
	}
}

// 縮めた確定の期限。本物の 15 秒を待たない。
const shortWindow = 30 * time.Millisecond

// shorten は、確定の期限を縮めた札を返す（db.WithCommitWindowForTests）。
// 長さをほかのパッケージへ渡す形なので、timing_allowed_test.go に理由つきで置いてある。
func shorten(ctx context.Context) context.Context {
	return db.WithCommitWindowForTests(ctx, shortWindow)
}

// keepFor は、打ち切られない札を見切りと同じ長さで作る（db.KeepGoing）。timing_allowed_test.go に理由つきで置いてある。
func keepFor(ctx context.Context) (context.Context, context.CancelFunc) {
	return db.KeepGoing(ctx, testwait.GiveUp)
}

// watched は、reqctx.Watch を通した受け口の中で fn を動かす（「確定を始めた時刻」の入れ物を使うテスト用）。
// fn には、Watch が入れ物を入れた呼び出しの札が渡る。
func watched(t *testing.T, base context.Context, fn func(ctx context.Context)) {
	t.Helper()
	h := reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fn(r.Context())
		w.WriteHeader(http.StatusNoContent)
	}))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(base, http.MethodPost, "/api/x", nil))
}

// beginInsert は、tx を始めて、値 v を入れる（まだ確定しない）。
func (e env) beginInsert(t *testing.T, ctx context.Context, marker, v string) pgx.Tx {
	t.Helper()
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, e.insertSQL(marker), v); err != nil {
		t.Fatal(err)
	}
	return tx
}

// ---- 表の定数 ----

// TestWindowDurations は、db.CommitWindow（15 秒）・db.RollbackWindow（5 秒）・db.LeaveGrace（0.1 秒。Q-742）の値（Q-284）。
func TestWindowDurations(t *testing.T) {
	if db.CommitWindow != 15*time.Second {
		t.Errorf("db.CommitWindow = %v、ほしいのは 15 秒", db.CommitWindow)
	}
	if db.RollbackWindow != 5*time.Second {
		t.Errorf("db.RollbackWindow = %v、ほしいのは 5 秒", db.RollbackWindow)
	}
	if db.LeaveGrace != 100*time.Millisecond {
		t.Errorf("db.LeaveGrace = %v、ほしいのは 0.1 秒", db.LeaveGrace)
	}
	// 15 秒は、止めるときに呼び出しを待つ 20 秒より短い（DB 設計書 5.1「15 秒は、止めるときに…」）。
	if db.CommitWindow >= 20*time.Second {
		t.Errorf("確定の期限 %v が、止めるときの待ち 20 秒より短くない", db.CommitWindow)
	}
}

// ---- CommitToEnd ----

// TestCommitToEndAlreadyCancelled は、確定を呼ぶ前にもう打ち切られていても（D1 の ② の形）、確定する。
func TestCommitToEndAlreadyCancelled(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	tx := e.beginInsert(t, ctx, "ce1", "a")
	p.cancel()
	defer db.Rollback(ctx, tx)
	if err := db.CommitToEnd(ctx, tx); err != nil {
		t.Fatalf("打ち切られたあとの CommitToEnd = %v（確定は最後までやる）", err)
	}
	if e.rows(t, "a") != 1 {
		t.Error("確定したはずの行がありません")
	}
}

// TestCommitToEndCancelledWhileSending は、確定（commit）を送る瞬間に打ち切られても（D1 の ③a）、確定して nil を返す。
func TestCommitToEndCancelledWhileSending(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	tx := e.beginInsert(t, ctx, "ce2", "a")
	defer db.Rollback(ctx, tx)
	p.onStart = func(_ context.Context, sql string) {
		if strings.EqualFold(strings.TrimSpace(sql), "commit") {
			p.cancel()
		}
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		t.Fatalf("CommitToEnd = %v", err)
	}
	if p.count("commit") == 0 && p.count("COMMIT") == 0 {
		t.Error("前提：commit が見張りに見えていません")
	}
	if e.rows(t, "a") != 1 {
		t.Error("確定を送る瞬間に打ち切ったのに、確定していません")
	}
}

// TestCommitToEndNormal は、打ち切られなければ、ふつうに確定する。
func TestCommitToEndNormal(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tx := e.beginInsert(t, ctx, "ce3", "a")
	defer db.Rollback(ctx, tx)
	if err := db.CommitToEnd(ctx, tx); err != nil {
		t.Fatal(err)
	}
	if e.rows(t, "a") != 1 {
		t.Error("確定していません")
	}
}

// TestCommitToEndWindowExpired は、確定が期限に終わらなかったとき（D1 の ③c）、db.ErrCommitWindow を返す。
// このエラーは打ち切り（Canceled・DeadlineExceeded）を含まない（相手がいなくても Error を書くため）。
// 相手が生きている場合と、同時に去っている場合の両方で同じ。
func TestCommitToEndWindowExpired(t *testing.T) {
	for _, gone := range []bool{false, true} {
		name := "相手が生きている"
		if gone {
			name = "同時に相手も去った"
		}
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			ctx, p := request(t)
			ctx = shorten(ctx)
			tx := e.beginInsert(t, ctx, "ce4", "a")
			defer db.Rollback(ctx, tx)
			p.onStart = func(c context.Context, sql string) {
				if strings.EqualFold(strings.TrimSpace(sql), "commit") {
					if gone {
						p.cancel()
					}
					select {
					case <-c.Done(): // 縮めた期限が切れるまで、確定を止める
					case <-testwait.After(): // 見切り（合否ではない）
					}
				}
			}
			err := db.CommitToEnd(ctx, tx)
			if !errors.Is(err, db.ErrCommitWindow) {
				t.Fatalf("CommitToEnd = %v、ほしいのは ErrCommitWindow", err)
			}
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				t.Errorf("ErrCommitWindow が打ち切り（Canceled・DeadlineExceeded）を含んでいます: %v", err)
			}
		})
	}
}

// ---- CommitOrStop ----

// TestCommitOrStopCancelledBefore は、やめてよい確定：打ち切られていたら確定しない（打ち切りのエラーを返し、行は残らない）。
func TestCommitOrStopCancelledBefore(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	tx := e.beginInsert(t, ctx, "co1", "a")
	defer db.Rollback(ctx, tx)
	p.cancel()
	err := db.CommitOrStop(ctx, tx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("CommitOrStop = %v、ほしいのは打ち切り（context.Canceled）", err)
	}
	if e.rows(t, "a") != 0 {
		t.Error("やめてよい確定が、打ち切られたのに確定しています")
	}
}

// TestCommitOrStopNormal は、打ち切られなければ、ふつうに確定する。
func TestCommitOrStopNormal(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tx := e.beginInsert(t, ctx, "co2", "a")
	defer db.Rollback(ctx, tx)
	if err := db.CommitOrStop(ctx, tx); err != nil {
		t.Fatal(err)
	}
	if e.rows(t, "a") != 1 {
		t.Error("確定していません")
	}
}

// ---- Rollback ----

// TestRollbackWithCancelledContext は、巻き戻しは、呼び出しの札が打ち切られていても、最後までやる（行は残らず、鍵も放される）。
func TestRollbackWithCancelledContext(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	tx := e.beginInsert(t, ctx, "rb1", "a")
	p.cancel()
	db.Rollback(ctx, tx)
	if e.rows(t, "a") != 0 {
		t.Error("巻き戻したのに行が残っています")
	}
	// 鍵が放されている：同じ値を別の接続から入れても、待たずに入る（巻き戻されていなければ、重なりの判定で待つ）。
	// 巻き戻されていなければ、重なりの判定で待つので、見切り（合否ではない）つきの札で入れる。
	ctx2, _ := request(t)
	guarded, cancelGuard := context.WithTimeout(ctx2, testwait.GiveUp)
	defer cancelGuard()
	tx2 := e.beginInsert(t, guarded, "rb1b", "a")
	defer db.Rollback(ctx2, tx2)
}

// TestRollbackAfterCommitIsNoop は、もう確定したあとに呼んでも何もしない（defer db.Rollback で使うため）。確定を取り消さない。
func TestRollbackAfterCommitIsNoop(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tx := e.beginInsert(t, ctx, "rb2", "a")
	if err := db.CommitToEnd(ctx, tx); err != nil {
		t.Fatal(err)
	}
	db.Rollback(ctx, tx)
	if e.rows(t, "a") != 1 {
		t.Error("確定のあとの Rollback が、確定を取り消しました")
	}
}

// TestRollbackTwiceIsNoop は、もう巻き戻したあとに呼んでも何もしない（2 回呼んでも壊れない）。
func TestRollbackTwiceIsNoop(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tx := e.beginInsert(t, ctx, "rb3", "a")
	db.Rollback(ctx, tx)
	db.Rollback(ctx, tx)
	if e.rows(t, "a") != 0 {
		t.Error("巻き戻したのに行が残っています")
	}
}

// TestRollbackKeepsConnection は、打ち切られた札で巻き戻しても、DB との接続を捨てない（接続の作り直しが増えない。DB 設計書 5.1）。
// 打ち切られた札のまま pgx に巻き戻させると、接続を捨てて作り直す。くり返しても新しい接続が増えないことで見る。
func TestRollbackKeepsConnection(t *testing.T) {
	e := newEnv(t)
	// 接続を 1 本作っておく（作り始めの増え方を数えない）。
	warm, _ := request(t)
	if _, err := e.pool.Exec(warm, "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	before := e.pool.Stat().NewConnsCount()
	for i := range 5 {
		ctx, p := request(t)
		tx := e.beginInsert(t, ctx, "rb4", "r"+string(rune('a'+i)))
		p.cancel()
		db.Rollback(ctx, tx)
	}
	if after := e.pool.Stat().NewConnsCount(); after != before {
		t.Errorf("巻き戻しで接続が %d 本作り直されました（捨てていないはず）", after-before)
	}
}

// ---- ExecToEnd ----

// TestExecToEndCancelledBeforeSending は、送る前に打ち切られていたら、送らずに ctx.Err() を返す（D2 の ①）。
func TestExecToEndCancelledBeforeSending(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	p.cancel()
	_, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ee1"), "a")
	if err != ctx.Err() {
		t.Fatalf("ExecToEnd = %v、ほしいのは ctx.Err()（%v）", err, ctx.Err())
	}
	if p.count("ee1") != 0 {
		t.Error("打ち切られていたのに、文を DB に送りました")
	}
	if e.rows(t, "a") != 0 {
		t.Error("行が入っています")
	}
}

// TestExecToEndCancelledWhileSending は、送り始めたら最後までやる：文を送る瞬間に打ち切られても、書きこみは終わる（D2 の ③）。
func TestExecToEndCancelledWhileSending(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	p.cancelAtStart("ee2")
	tag, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ee2"), "a")
	if err != nil {
		t.Fatalf("ExecToEnd = %v", err)
	}
	if tag.RowsAffected() != 1 {
		t.Errorf("RowsAffected = %d、ほしいのは 1", tag.RowsAffected())
	}
	if e.rows(t, "a") != 1 {
		t.Error("送り始めた文が、打ち切りで途中でやめになりました")
	}
}

// TestExecToEndInsideTx は、tx の中の 1 文にも使える（q は pgx.Tx でもよい）。
func TestExecToEndInsideTx(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Rollback(ctx, tx)
	if _, err := db.ExecToEnd(ctx, tx, e.insertSQL("ee3"), "a"); err != nil {
		t.Fatal(err)
	}
	if err := db.CommitToEnd(ctx, tx); err != nil {
		t.Fatal(err)
	}
	if e.rows(t, "a") != 1 {
		t.Error("確定していません")
	}
}

// TestExecToEndDBErrorIsNotWindow は、DB の本当の失敗（重なり）は、そのまま返す（ErrCommitWindow にしない）。
func TestExecToEndDBErrorIsNotWindow(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	if _, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ee4"), "a"); err != nil {
		t.Fatal(err)
	}
	_, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ee4"), "a")
	if err == nil {
		t.Fatal("同じ値の 2 回目が成功しました（重なりのはず）")
	}
	if errors.Is(err, db.ErrCommitWindow) || errors.Is(err, context.Canceled) {
		t.Errorf("DB の失敗が、期限・打ち切りのエラーになっています: %v", err)
	}
}

// TestExecToEndWindowExpired は、1 文が期限に終わらなかったとき、ErrCommitWindow（打ち切りを含まない）を返す。
func TestExecToEndWindowExpired(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	ctx = shorten(ctx)
	p.blockAtStart("ee5")
	_, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ee5"), "a")
	if !errors.Is(err, db.ErrCommitWindow) {
		t.Fatalf("ExecToEnd = %v、ほしいのは ErrCommitWindow", err)
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("ErrCommitWindow が打ち切りを含んでいます: %v", err)
	}
}

// ---- ScanToEnd ----

// TestScanToEndCancelledBeforeSending は、ExecToEnd と同じ：送る前に打ち切られていたら送らずに ctx.Err()。
func TestScanToEndCancelledBeforeSending(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	p.cancel()
	var id int64
	err := db.ScanToEnd(ctx, e.pool, e.insertSQL("se1")+" RETURNING id", []any{"a"}, &id)
	if err != ctx.Err() {
		t.Fatalf("ScanToEnd = %v、ほしいのは ctx.Err()", err)
	}
	if p.count("se1") != 0 || e.rows(t, "a") != 0 {
		t.Error("打ち切られていたのに、送った・行が入った")
	}
}

// TestScanToEndCancelledWhileSending は、送り始めたら最後までやる：行が入り、RETURNING の値も読み取れる。
func TestScanToEndCancelledWhileSending(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	p.cancelAtStart("se2")
	var id int64
	if err := db.ScanToEnd(ctx, e.pool, e.insertSQL("se2")+" RETURNING id", []any{"a"}, &id); err != nil {
		t.Fatalf("ScanToEnd = %v", err)
	}
	if id == 0 || e.rows(t, "a") != 1 {
		t.Errorf("id = %d、行 = %d", id, e.rows(t, "a"))
	}
}

// TestScanToEndNoRows は、行が 1 つも返らないとき、pgx.ErrNoRows を返す（QueryRow と同じ）。
func TestScanToEndNoRows(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	var id int64
	err := db.ScanToEnd(ctx, e.pool, "UPDATE "+e.table+" SET v = 'x' WHERE id = -1 RETURNING id", nil, &id)
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("ScanToEnd = %v、ほしいのは pgx.ErrNoRows", err)
	}
}

// TestScanToEndWindowExpired は、期限に終わらなかったら ErrCommitWindow（打ち切りを含まない）。
func TestScanToEndWindowExpired(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	ctx = shorten(ctx)
	p.blockAtStart("se3")
	var id int64
	err := db.ScanToEnd(ctx, e.pool, e.insertSQL("se3")+" RETURNING id", []any{"a"}, &id)
	if !errors.Is(err, db.ErrCommitWindow) || errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("ScanToEnd = %v、ほしいのは打ち切りを含まない ErrCommitWindow", err)
	}
}

// ---- ExecOrStop ----

// TestExecOrStopCancelled は、やめてよい 1 文：打ち切られていたら、送らずにやめる（打ち切りのエラー）。
func TestExecOrStopCancelled(t *testing.T) {
	e := newEnv(t)
	ctx, p := request(t)
	p.cancelAtStart("eo1") // 送る文の Start で打ち切る（札はもう切れている）
	_, err := db.ExecOrStop(ctx, e.pool, e.insertSQL("eo1"), "a")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ExecOrStop = %v、ほしいのは打ち切り", err)
	}
	if e.rows(t, "a") != 0 {
		t.Error("やめてよい 1 文が、打ち切られたのに入りました")
	}
}

// TestExecOrStopNormal は、打ち切られなければふつうに入る。
func TestExecOrStopNormal(t *testing.T) {
	e := newEnv(t)
	ctx, _ := request(t)
	tag, err := db.ExecOrStop(ctx, e.pool, e.insertSQL("eo2"), "a")
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("ExecOrStop = %v・%d 行", err, tag.RowsAffected())
	}
}

// ---- AfterCommit・KeepGoing ----

// deadlineIsNowPlus は、mk が返す札の期限が「作る前の時刻 + want」以上、「作ったあとの時刻 + want」以下かを確かめる。
// 値を前後の時刻ではさむので、遅い PC でも正しい作りは外れない（Q-268。TestRunLoop と同じ形）。
func deadlineIsNowPlus(t *testing.T, name string, want time.Duration, mk func() context.Context) {
	t.Helper()
	before := time.Now()
	ctx := mk()
	after := time.Now()
	dl, ok := ctx.Deadline()
	if !ok {
		t.Errorf("%s: 期限がありません", name)
		return
	}
	if dl.Before(before.Add(want)) || dl.After(after.Add(want)) {
		t.Errorf("%s: 期限が「作る前＋%v」〜「作ったあと＋%v」の間にありません", name, want, want)
	}
}

// TestAfterCommitNotCancellable は、AfterCommit の札は、元の呼び出しの札が打ち切られても切れない。
func TestAfterCommitNotCancellable(t *testing.T) {
	ctx, p := request(t)
	after, cancel := db.AfterCommit(ctx)
	defer cancel()
	p.cancel()
	if err := after.Err(); err != nil {
		t.Errorf("元の札を打ち切ったら、AfterCommit の札も切れました: %v", err)
	}
	// 札の値は残る（打ち切る関数を、確定の札からも取り出せる）。
	if after.Value(probeKey{}) == nil {
		t.Error("元の札の値が、AfterCommit の札から取り出せません")
	}
	// 返した cancel で、自分の札は終わる（片づけ）。
	cancel()
	if err := after.Err(); !errors.Is(err, context.Canceled) {
		t.Errorf("cancel を呼んだあとの Err = %v、ほしいのは Canceled", err)
	}
}

// TestAfterCommitDeadlineWithoutCommit は、確定をまだ始めていなければ、期限は「今から 15 秒」。
func TestAfterCommitDeadlineWithoutCommit(t *testing.T) {
	deadlineIsNowPlus(t, "確定を始めていない AfterCommit", db.CommitWindow, func() context.Context {
		c, cancel := db.AfterCommit(context.Background())
		t.Cleanup(cancel)
		return c
	})
}

// TestAfterCommitDeadlineFromCommitStart は、期限は「この呼び出しでいちばん新しく確定を始めた時刻から 15 秒」。
// 確定を始めたあとに作った AfterCommit の期限は、始めていない呼び出しの AfterCommit の期限より前（同じ長さで、始めた時刻が前だから）。
// Watch を通った札だけが、始めた時刻の入れ物を持つ。
func TestAfterCommitDeadlineFromCommitStart(t *testing.T) {
	e := newEnv(t)
	for _, via := range []string{"CommitToEnd", "ExecToEnd", "ScanToEnd"} {
		t.Run(via, func(t *testing.T) {
			watched(t, context.Background(), func(ctx context.Context) {
				switch via {
				case "CommitToEnd":
					tx := e.beginInsert(t, ctx, "ac1", "k-"+via)
					defer db.Rollback(ctx, tx)
					if err := db.CommitToEnd(ctx, tx); err != nil {
						t.Fatal(err)
					}
				case "ExecToEnd":
					if _, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ac1"), "k-"+via); err != nil {
						t.Fatal(err)
					}
				case "ScanToEnd":
					var id int64
					if err := db.ScanToEnd(ctx, e.pool, e.insertSQL("ac1")+" RETURNING id", []any{"k-" + via}, &id); err != nil {
						t.Fatal(err)
					}
				}
				started, cancel := db.AfterCommit(ctx)
				defer cancel()
				fresh, cancel2 := db.AfterCommit(context.Background())
				defer cancel2()
				d1, ok1 := started.Deadline()
				d2, ok2 := fresh.Deadline()
				if !ok1 || !ok2 {
					t.Fatal("期限がありません")
				}
				if !d1.Before(d2) {
					t.Errorf("確定を始めた時刻から数えるはずが、今から数えています（%s のあとの AfterCommit の期限が、今から数えたものより前でない）", via)
				}
			})
		})
	}
}

// TestAfterCommitDeadlineKeepsFirstStart は、「最初に」確定を始めた時刻：2 回目に確定・1 文を始めても、期限は動かない。
// TestAfterCommitDeadlineFollowsLatestStart は、2 回目の書きこみのあとは、2 回目を始めた時刻から数え直す
// （札の期限をのばす 1 文のあとに鍵を長く待った書く操作でも、確定のあとの調べに 15 秒が残る。PR 前のレビューの指摘）。
func TestAfterCommitDeadlineFollowsLatestStart(t *testing.T) {
	e := newEnv(t)
	watched(t, context.Background(), func(ctx context.Context) {
		if _, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ac2"), "first"); err != nil {
			t.Fatal(err)
		}
		a, cancelA := db.AfterCommit(ctx)
		defer cancelA()
		if _, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("ac2"), "second"); err != nil {
			t.Fatal(err)
		}
		b, cancelB := db.AfterCommit(ctx)
		defer cancelB()
		da, _ := a.Deadline()
		dbl, _ := b.Deadline()
		if !dbl.After(da) {
			t.Errorf("2 回目の書きこみのあとで、期限が延びていません（いちばん新しく始めた時刻から数えるはず）: 1 回目 %v・2 回目 %v", da, dbl)
		}
	})
}

// TestKeepGoingNotCancellable は、KeepGoing の札は、元の札が打ち切られても切れず、値は残り、期限は「今＋d」。
func TestKeepGoingNotCancellable(t *testing.T) {
	ctx, p := request(t)
	k, cancel := keepFor(ctx)
	defer cancel()
	p.cancel()
	if err := k.Err(); err != nil {
		t.Errorf("元の札を打ち切ったら、KeepGoing の札も切れました: %v", err)
	}
	if k.Value(probeKey{}) == nil {
		t.Error("元の札の値が、KeepGoing の札から取り出せません")
	}
	deadlineIsNowPlus(t, "KeepGoing", testwait.GiveUp, func() context.Context {
		c, cancel2 := keepFor(context.Background())
		t.Cleanup(cancel2)
		return c
	})
	cancel()
	if err := k.Err(); !errors.Is(err, context.Canceled) {
		t.Errorf("cancel を呼んだあとの Err = %v、ほしいのは Canceled", err)
	}
}

// ---- ErrCommitWindow・WithCommitWindowForTests ----

// TestErrCommitWindowIsNotCancellation は、ErrCommitWindow は打ち切りを含まない（相手がいなくても Error を書くため）。
func TestErrCommitWindowIsNotCancellation(t *testing.T) {
	if db.ErrCommitWindow == nil || db.ErrCommitWindow.Error() == "" {
		t.Fatal("ErrCommitWindow に文がありません")
	}
	if errors.Is(db.ErrCommitWindow, context.Canceled) || errors.Is(db.ErrCommitWindow, context.DeadlineExceeded) {
		t.Error("ErrCommitWindow が、打ち切りを含んでいます")
	}
}

// TestWithCommitWindowForTestsShrinks は、WithCommitWindowForTests が、AfterCommit の期限を縮め、元の札は変えない。
func TestWithCommitWindowForTestsShrinks(t *testing.T) {
	base := context.Background()
	short := shorten(base)
	a, cancelA := db.AfterCommit(short)
	defer cancelA()
	b, cancelB := db.AfterCommit(base)
	defer cancelB()
	da, _ := a.Deadline()
	dbl, _ := b.Deadline()
	if !da.Before(dbl) {
		t.Error("縮めた札の AfterCommit の期限が、縮めていない札のものより前でありません")
	}
	// 元の札は、縮まらない（本番の 15 秒のまま）。
	deadlineIsNowPlus(t, "縮めていない元の札の AfterCommit", db.CommitWindow, func() context.Context {
		c, cancel := db.AfterCommit(base)
		t.Cleanup(cancel)
		return c
	})
}

// TestWithCommitWindowFuncForTestsAsksEachTime は、WithCommitWindowFuncForTests が、札を作るたびに f に長さを聞く（L-71）。
// f が 15 秒を返した回の札は本番と同じ期限、0 を返した回の札は、作った時からもう切れている（本物の時間は待たない）。
func TestWithCommitWindowFuncForTestsAsksEachTime(t *testing.T) {
	asked := 0
	expire := false
	ctx := db.WithCommitWindowFuncForTests(context.Background(), func() time.Duration {
		asked++
		if expire {
			return 0
		}
		return db.CommitWindow
	})
	deadlineIsNowPlus(t, "f が 15 秒を返した回", db.CommitWindow, func() context.Context {
		c, cancel := db.AfterCommit(ctx)
		t.Cleanup(cancel)
		return c
	})
	if asked != 1 {
		t.Errorf("1 枚目の札で f を聞いた回数 = %d、ほしいのは 1", asked)
	}
	expire = true
	c, cancel := db.AfterCommit(ctx)
	defer cancel()
	if asked != 2 {
		t.Errorf("2 枚目の札までに f を聞いた回数 = %d、ほしいのは 2（札を作るたびに聞く）", asked)
	}
	if err := c.Err(); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("f が 0 を返した回の札の Err = %v、ほしいのは、作った時からもう切れている（DeadlineExceeded）", err)
	}
}

// TestWithCommitWindowFuncForTestsNotAskedByRollbackOrKeepGoing は、巻き戻しの札・KeepGoing の札を作るときは、f に聞かないこと。
// 聞くのは「最後までやる札」「確定のあとの札」だけ（DB 設計書 5.1「期限切れのテストの作り方」の道具の表）。
// f が 0 を返す間でも、巻き戻しは自分の 5 秒で送られ、まとまりの中の行は残らない。
func TestWithCommitWindowFuncForTestsNotAskedByRollbackOrKeepGoing(t *testing.T) {
	e := newEnv(t)
	base, _ := request(t)
	asked := 0
	ctx := db.WithCommitWindowFuncForTests(base, func() time.Duration {
		asked++
		return 0
	})
	k, cancel := db.KeepGoing(ctx, time.Minute)
	defer cancel()
	if err := k.Err(); err != nil {
		t.Errorf("KeepGoing の札の Err = %v、ほしいのは nil（f の長さ 0 を使わない）", err)
	}
	tx := e.beginInsert(t, ctx, "wr1", "r")
	if err := db.Rollback(ctx, tx); err != nil {
		t.Errorf("Rollback = %v、ほしいのは nil（f の長さ 0 を使わず、自分の期限で送る）", err)
	}
	if asked != 0 {
		t.Errorf("f を聞いた回数 = %d、ほしいのは 0（巻き戻し・KeepGoing は聞かない）", asked)
	}
	if n := e.rows(t, "r"); n != 0 {
		t.Errorf("巻き戻したのに行が残っています（%d 行）", n)
	}
}

// TestWithCommitWindowFuncForTestsExpiredDoesNotWrite は、f が 0 を返した回の「最後までやる 1 文・確定」は、
// ErrCommitWindow（打ち切りを含まない）で終わり、行は入らない。同じ札で f が 15 秒を返す回は、ふつうに入る。
func TestWithCommitWindowFuncForTestsExpiredDoesNotWrite(t *testing.T) {
	e := newEnv(t)
	base, _ := request(t)
	expire := true
	ctx := db.WithCommitWindowFuncForTests(base, func() time.Duration {
		if expire {
			return 0
		}
		return db.CommitWindow
	})
	_, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("wf1"), "a")
	if !errors.Is(err, db.ErrCommitWindow) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		t.Fatalf("切れた札の ExecToEnd = %v、ほしいのは打ち切りを含まない ErrCommitWindow", err)
	}
	tx := e.beginInsert(t, ctx, "wf2", "b")
	defer db.Rollback(ctx, tx)
	if err := db.CommitToEnd(ctx, tx); !errors.Is(err, db.ErrCommitWindow) {
		t.Fatalf("切れた札の CommitToEnd = %v、ほしいのは ErrCommitWindow", err)
	}
	if e.rows(t, "a") != 0 || e.rows(t, "b") != 0 {
		t.Errorf("切れた札なのに行が入りました（a = %d・b = %d）", e.rows(t, "a"), e.rows(t, "b"))
	}
	expire = false
	if _, err := db.ExecToEnd(ctx, e.pool, e.insertSQL("wf3"), "c"); err != nil {
		t.Fatalf("15 秒の回の ExecToEnd = %v", err)
	}
	if e.rows(t, "c") != 1 {
		t.Error("15 秒の回の行が入っていません")
	}
}
