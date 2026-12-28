package db

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 相手が去っても、DB に頼んだ 1 文は少しだけ待つ（docs/matrix-slow-and-heavy.md の K18・表「去ったときの DB の接続」）。
//
// 「短い文」「終わらない文」は、時間ではなく鍵で作る：文は、別の接続が持つ鍵を待つ。鍵を放せば終わり、放さなければ終わらない。
// 待つ長さは、短い文では「見切りまで切れない」、終わらない文では「すぐ切れる」にして、PC の速さで結果が変わらないようにする。

type graceEnv struct {
	pool   *pgxpool.Pool // 試す接続。1 本だけ
	holder *pgxpool.Pool // 鍵を持つ側
	key    int64
	wire   *wire // 試す接続の線
}

func newGraceEnv(t *testing.T, grace time.Duration) graceEnv {
	t.Helper()
	w := &wire{}
	open := func(use bool) *pgxpool.Pool {
		cfg, err := pgxpool.ParseConfig(testdb.URL(t))
		if err != nil {
			t.Fatal(err)
		}
		cfg.MaxConns = 1
		if use {
			cfg.ConnConfig.BuildContextWatcherHandler = graceHandler(grace)
			cfg.ConnConfig.DialFunc = w.dial
		}
		sqlwatch.Attach(cfg)
		p, err := pgxpool.NewWithConfig(testwait.Context(t), cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(p.Close)
		return p
	}
	e := graceEnv{open(true), open(false), rand.Int64(), w}
	e.exec(t, e.holder, `SELECT pg_advisory_lock($1)`)
	return e
}

func (e graceEnv) exec(t *testing.T, p *pgxpool.Pool, sql string) {
	t.Helper()
	if _, err := p.Exec(testwait.Context(t), sql, e.key); err != nil {
		t.Fatal(err)
	}
}

func (e graceEnv) pid(t *testing.T) (pid uint32) {
	t.Helper()
	if err := e.pool.QueryRow(testwait.Context(t), `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

// blocked は、pid の文が鍵を待ち始めるまで待つ。
func (e graceEnv) blocked(t *testing.T, pid uint32) {
	t.Helper()
	for {
		var n int
		if err := e.holder.QueryRow(testwait.Context(t), `SELECT cardinality(pg_blocking_pids($1))`, pid).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n > 0 {
			return
		}
	}
}

// waitingCommit は、確定が鍵を待つまとまりを、確定の手前まで進める。
func (e graceEnv) waitingCommit(t *testing.T, ctx context.Context) pgx.Tx {
	t.Helper()
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// 確定の中で鍵を待つ（確定のときに動くトリガー。この接続だけの一時的な表と関数）。
	for _, sql := range []string{
		`CREATE TEMP TABLE grace_probe (key bigint)`,
		`CREATE FUNCTION pg_temp.grace_wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(NEW.key); RETURN NULL; END $$`,
		`CREATE CONSTRAINT TRIGGER grace_wait AFTER INSERT ON grace_probe DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pg_temp.grace_wait()`,
	} {
		if _, err := tx.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO grace_probe VALUES ($1)`, e.key); err != nil {
		t.Fatal(err)
	}
	return tx
}

const (
	graceLong  = testwait.GiveUp // 短い文：見切りまで待つので、鍵を放せば必ず終わる
	graceShort = time.Nanosecond // 終わらない文：すぐ切れる
)

// ends は、札が終わる 2 つの形。
var ends = []struct {
	name string
	id   string
	make func() (context.Context, func(), error)
}{
	{"相手が去る", "c1", func() (context.Context, func(), error) {
		ctx, cancel := context.WithCancel(context.Background())
		return ctx, cancel, context.Canceled
	}},
	{"期限が切れる", "c2", func() (context.Context, func(), error) {
		ctx, expire := newManualDeadline()
		return ctx, expire, context.DeadlineExceeded
	}},
}

// manualDeadline は、好きな時に「期限切れ」にできる札（本物の時計を待たない）。
type manualDeadline struct {
	context.Context
	done chan struct{}
}

func newManualDeadline() (context.Context, func()) {
	d := manualDeadline{context.Background(), make(chan struct{})}
	return d, func() { close(d.done) }
}
func (d manualDeadline) Done() <-chan struct{} { return d.done }
func (d manualDeadline) Err() error {
	select {
	case <-d.done:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

func TestLeaveGrace(t *testing.T) {
	for _, end := range ends {
		t.Run(end.id+"/D1 短い文の途中："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceLong)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			res := make(chan error, 1)
			go func() { _, err := e.pool.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, e.key); res <- err }()
			e.blocked(t, pid)
			stop()
			e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
			if err := <-res; err != nil {
				t.Errorf("終わった文が失敗になった: %v", err)
			}
			if got := e.pid(t); got != pid {
				t.Error("接続を捨てた")
			}
		})
		t.Run(end.id+"/D2 終わらない文の途中："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceShort)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			res := make(chan error, 1)
			go func() { _, err := e.pool.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, e.key); res <- err }()
			e.blocked(t, pid)
			stop()
			if err := <-res; err == nil || !(errors.Is(err, ctx.Err())) {
				t.Errorf("err = %v、ほしいのは %v", err, ctx.Err())
			}
			if got := e.pid(t); got == pid {
				t.Error("途中で切った接続を、使い続けている")
			}
		})
		t.Run(end.id+"/D3 文と文の間："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceLong)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			tx, err := e.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := tx.Exec(ctx, `SELECT 1`); err != nil {
				t.Fatal(err)
			}
			stop()
			if _, err := tx.Exec(ctx, `SELECT 1`); !errors.Is(err, ctx.Err()) {
				t.Errorf("次の文 = %v、ほしいのは送らずに %v", err, ctx.Err())
			}
			if err := Rollback(ctx, tx); err != nil {
				t.Errorf("巻き戻し = %v", err)
			}
			if got := e.pid(t); got != pid {
				t.Error("接続を捨てた")
			}
		})
		t.Run(end.id+"/D5 やめてよい確定の直前："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceLong)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			tx, err := e.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			// まとまりの最後の文の途中で去る：文は終わり、次は確定。
			res := make(chan error, 1)
			go func() { _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, e.key); res <- err }()
			e.blocked(t, pid)
			stop()
			e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
			if err := <-res; err != nil {
				t.Fatal(err)
			}
			if err := CommitOrStop(ctx, tx); !errors.Is(err, ctx.Err()) {
				t.Errorf("確定 = %v、ほしいのは送らずに %v", err, ctx.Err())
			}
			_ = Rollback(ctx, tx) // 使う所の defer と同じ
			if got := e.pid(t); got != pid {
				t.Error("接続を捨てた")
			}
		})
		t.Run(end.id+"/D6 終わらない確定："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceShort)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			tx := e.waitingCommit(t, ctx)
			res := make(chan error, 1)
			go func() { res <- CommitOrStop(ctx, tx) }()
			e.blocked(t, pid)
			stop()
			if err := <-res; !errors.Is(err, ctx.Err()) {
				t.Errorf("確定 = %v、ほしいのは %v", err, ctx.Err())
			}
			if got := e.pid(t); got == pid {
				t.Error("途中で切った接続を、使い続けている")
			}
		})
		t.Run(end.id+"/D4 やめてよい確定の途中："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceLong)
			pid := e.pid(t)
			ctx, stop, _ := end.make()
			tx := e.waitingCommit(t, ctx)
			res := make(chan error, 1)
			go func() { res <- CommitOrStop(ctx, tx) }()
			e.blocked(t, pid)
			stop()
			e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
			if err := <-res; err != nil {
				t.Errorf("確定 = %v", err)
			}
			if got := e.pid(t); got != pid {
				t.Error("接続を捨てた")
			}
			var n int
			if err := e.pool.QueryRow(testwait.Context(t), `SELECT count(*) FROM grace_probe`).Scan(&n); err != nil || n != 1 {
				t.Errorf("確定した行 = %d（%v）", n, err)
			}
		})
		t.Run(end.id+"/D0 接続を待っている："+end.name, func(t *testing.T) {
			e := newGraceEnv(t, graceLong)
			hold, err := e.pool.Acquire(testwait.Context(t))
			if err != nil {
				t.Fatal(err)
			}
			ctx, stop, _ := end.make()
			res := make(chan error, 1)
			go func() { _, err := e.pool.Exec(ctx, `SELECT 1`); res <- err }()
			stop()
			if err := <-res; !errors.Is(err, ctx.Err()) {
				t.Errorf("err = %v", err)
			}
			hold.Release()
		})
	}
}

// askedExecer は、文が頼まれたことを知らせる（頼む前に去ったのと区別するため）。
type askedExecer struct {
	Execer
	asked chan struct{}
}

func (a askedExecer) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	close(a.asked)
	return a.Execer.Exec(ctx, sql, args...)
}

// c4：最後までやる書きこみは、相手が去っても今までどおり最後まで。猶予が足されるのは、15 秒の期限が切れたときだけ。
func TestLeaveGraceToEnd(t *testing.T) {
	const wait = `SELECT pg_advisory_xact_lock($1)`
	t.Run("c4/D0 接続を待っている", func(t *testing.T) {
		e := newGraceEnv(t, graceShort)
		hold, err := e.pool.Acquire(testwait.Context(t))
		if err != nil {
			t.Fatal(err)
		}
		ctx, leave := context.WithCancel(context.Background())
		res := make(chan error, 1)
		asked := askedExecer{e.pool, make(chan struct{})}
		go func() { _, err := ExecToEnd(ctx, asked, `SELECT 1`); res <- err }()
		<-asked.asked
		leave()
		hold.Release()
		if err := <-res; err != nil {
			t.Errorf("最後までやらなかった: %v", err)
		}
	})
	t.Run("c4/D1 短い文の途中", func(t *testing.T) {
		e := newGraceEnv(t, graceShort) // 猶予がほぼ 0 でも、去っただけでは切れない
		pid := e.pid(t)
		ctx, leave := context.WithCancel(context.Background())
		res := make(chan error, 1)
		go func() { _, err := ExecToEnd(ctx, e.pool, wait, e.key); res <- err }()
		e.blocked(t, pid)
		leave()
		e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
		if err := <-res; err != nil {
			t.Errorf("最後までやらなかった: %v", err)
		}
		if got := e.pid(t); got != pid {
			t.Error("接続を捨てた")
		}
	})
	t.Run("c4/D2 終わらない文の途中", func(t *testing.T) {
		e := newGraceEnv(t, graceShort)
		pid := e.pid(t)
		ctx, leave := context.WithCancel(WithCommitWindowFuncForTests(context.Background(), func() time.Duration { return time.Second }))
		res := make(chan error, 1)
		go func() { _, err := ExecToEnd(ctx, e.pool, wait, e.key); res <- err }()
		e.blocked(t, pid)
		leave() // 去っても、確定の期限（ここでは縮めた 1 秒）まで待ってから切る
		err := <-res
		if !errors.Is(err, ErrCommitWindow) || errors.Is(err, context.Canceled) {
			t.Errorf("err = %v、ほしいのは ErrCommitWindow", err)
		}
	})
	t.Run("c4/D3 送る前に去った 1 文は送らない・全部済んだまとまりは確定する", func(t *testing.T) {
		e := newGraceEnv(t, graceShort)
		gone, leave := context.WithCancel(context.Background())
		tx, err := e.pool.Begin(gone)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(gone, `CREATE TEMP TABLE grace_done AS SELECT 1 AS n`); err != nil {
			t.Fatal(err)
		}
		leave()
		if err := CommitToEnd(gone, tx); err != nil {
			t.Errorf("確定 = %v", err)
		}
		if _, err := ExecToEnd(gone, e.pool, `DROP TABLE grace_done`); !errors.Is(err, context.Canceled) {
			t.Errorf("去ったあとの 1 文 = %v、ほしいのは送らずに打ち切り", err)
		}
		var n int
		if err := e.pool.QueryRow(testwait.Context(t), `SELECT n FROM grace_done`).Scan(&n); err != nil || n != 1 {
			t.Errorf("確定が残っていない: %v", err)
		}
	})
}

// c5：待っている間に DB との線が切れたら、「打ち切り」ではなく故障として返る（記録が残る。機能定義書 2.5）。
func TestLeaveGraceServerGone(t *testing.T) {
	stmt := func(e graceEnv, ctx context.Context) error {
		_, err := e.pool.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, e.key)
		return err
	}
	for _, how := range []string{"DB が閉じる", "線だけが切れる"} {
		for _, where := range []string{"D1 文の途中", "D4 確定の途中"} {
			t.Run("c5/"+where+"："+how, func(t *testing.T) {
				e := newGraceEnv(t, graceLong)
				pid := e.pid(t)
				ctx, leave := context.WithCancel(context.Background())
				defer leave()
				run := func() error { return stmt(e, ctx) }
				if where[:2] == "D4" {
					tx := e.waitingCommit(t, ctx)
					run = func() error { return CommitOrStop(ctx, tx) }
				}
				res := make(chan error, 1)
				go func() { res <- run() }()
				e.blocked(t, pid)
				leave()
				if how == "線だけが切れる" {
					e.wire.last().Conn.Close()
				} else if _, err := e.holder.Exec(testwait.Context(t), `SELECT pg_terminate_backend($1)`, int32(pid)); err != nil {
					t.Fatal(err)
				}
				if err := <-res; err == nil || errors.Is(err, context.Canceled) {
					t.Errorf("err = %v、ほしいのは DB の故障", err)
				}
				if got := e.pid(t); got == pid {
					t.Error("切れた接続を使い続けている")
				}
			})
		}
	}
}

// P17：去った人の文が終わったあと、接続に付けた期限が残らない（残ると、次に使う人の文が切れる）。
func TestLeaveGraceDeadlineCleared(t *testing.T) {
	e := newGraceEnv(t, graceLong)
	pid := e.pid(t)
	ctx, leave := context.WithCancel(context.Background())
	res := make(chan error, 1)
	go func() { _, err := e.pool.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, e.key); res <- err }()
	e.blocked(t, pid)
	before := e.wire.last().sets()
	leave()
	e.wire.last().waitSet(t, before)
	e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
	if err := <-res; err != nil {
		t.Fatal(err)
	}
	if d := e.wire.last().deadline(); !d.IsZero() {
		t.Errorf("期限が残っている: %v", d)
	}
}

// wire は、DB との線を包み、付けられた期限を覚える。
type wire struct {
	mu    sync.Mutex
	conns []*wireConn
}

type wireConn struct {
	net.Conn
	mu  sync.Mutex
	d   time.Time
	n   int
	set chan struct{}
}

func (w *wire) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	var d net.Dialer
	c, err := d.DialContext(ctx, network, addr)
	if err != nil {
		return nil, err
	}
	wc := &wireConn{Conn: c, set: make(chan struct{}, 1)}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.conns = append(w.conns, wc)
	return wc, nil
}

func (w *wire) last() *wireConn {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.conns[len(w.conns)-1]
}

func (c *wireConn) SetDeadline(d time.Time) error {
	c.mu.Lock()
	c.d = d
	c.n++
	c.mu.Unlock()
	select {
	case c.set <- struct{}{}:
	default:
	}
	return c.Conn.SetDeadline(d)
}

func (c *wireConn) sets() int { c.mu.Lock(); defer c.mu.Unlock(); return c.n }

func (c *wireConn) deadline() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.d }

// waitSet は、期限が付くまで待つ。
func (c *wireConn) waitSet(t *testing.T, before int) {
	t.Helper()
	for c.sets() == before {
		select {
		case <-c.set:
		case <-testwait.Context(t).Done():
			t.Fatal("期限が付かない")
		}
	}
}

// H35：初めて使う文は、下ごしらえ（Prepare）と実行の 2 往復。下ごしらえの途中で去ったら、実行は送らない。接続は残る。
func TestLeaveGraceDuringPrepare(t *testing.T) {
	e := newGraceEnv(t, graceLong)
	pid := e.pid(t)
	table := fmt.Sprintf("grace_prepare_%d", e.key)
	if _, err := e.holder.Exec(testwait.Context(t), "CREATE TABLE "+table+" (n int)"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = e.pool.Exec(testwait.Context(t), "DROP TABLE IF EXISTS "+table) })
	// 表ごと鍵をかけると、下ごしらえが待つ。
	lock, err := e.holder.Begin(testwait.Context(t))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lock.Exec(testwait.Context(t), "LOCK TABLE "+table+" IN ACCESS EXCLUSIVE MODE"); err != nil {
		t.Fatal(err)
	}
	ctx, leave := context.WithCancel(context.Background())
	res := make(chan error, 1)
	go func() { _, err := e.pool.Exec(ctx, "INSERT INTO "+table+" VALUES ($1)", 1); res <- err }()
	for n := 0; n == 0; {
		if err := lock.QueryRow(testwait.Context(t), `SELECT cardinality(pg_blocking_pids($1))`, pid).Scan(&n); err != nil {
			t.Fatal(err)
		}
	}
	leave()
	if err := lock.Rollback(testwait.Context(t)); err != nil {
		t.Fatal(err)
	}
	if err := <-res; !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v、ほしいのは打ち切り", err)
	}
	var n int
	if err := e.holder.QueryRow(testwait.Context(t), "SELECT count(*) FROM "+table).Scan(&n); err != nil || n != 0 {
		t.Errorf("書きこまれた行 = %d（%v）、ほしいのは 0", n, err)
	}
	if got := e.pid(t); got != pid {
		t.Error("接続を捨てた")
	}
}

// H36：まとめて送った文（SendBatch）は、全部で 1 つの文と同じ。途中で去っても、間に合えば全部終わり、接続は残る。
func TestLeaveGraceDuringBatch(t *testing.T) {
	e := newGraceEnv(t, graceLong)
	pid := e.pid(t)
	ctx, leave := context.WithCancel(context.Background())
	b := &pgx.Batch{}
	b.Queue(`SELECT pg_advisory_xact_lock($1)`, e.key)
	b.Queue(`SELECT 1`)
	res := make(chan error, 1)
	go func() { res <- e.pool.SendBatch(ctx, b).Close() }()
	e.blocked(t, pid)
	leave()
	e.exec(t, e.holder, `SELECT pg_advisory_unlock($1)`)
	if err := <-res; err != nil {
		t.Errorf("まとめて送った文 = %v", err)
	}
	if got := e.pid(t); got != pid {
		t.Error("接続を捨てた")
	}
}

// 本番の接続（Open）が、決めた長さで待つ。
func TestOpenUsesLeaveGrace(t *testing.T) {
	pool, err := Open(testwait.Context(t), testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	h, ok := pool.Config().ConnConfig.BuildContextWatcherHandler(&pgconn.PgConn{}).(*pgconn.DeadlineContextWatcherHandler)
	if !ok || h.DeadlineDelay != 100*time.Millisecond {
		t.Fatalf("%+v", h)
	}
}
