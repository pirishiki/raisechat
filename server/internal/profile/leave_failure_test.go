package profile

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// cutTracer は、アバターを「使える」にする文の直前に DB との線を切り、その失敗のあとで相手が去ったことにする。
type cutTracer struct {
	leave context.CancelFunc
	fired bool
}

type cutKey struct{}

func (c *cutTracer) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if c.fired || !strings.Contains(d.SQL, "avatar_uploads SET ready = true") {
		return ctx
	}
	c.fired = true
	_ = conn.PgConn().Conn().Close()
	return context.WithValue(ctx, cutKey{}, true)
}

func (c *cutTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if ctx.Value(cutKey{}) != nil {
		c.leave()
	}
}

// c5：DB の故障と、相手が去るのが重なっても、故障を「打ち切り」に置きかえない（置きかえると、記録に残らない。機能定義書 2.5）。
func TestAvatarFailureNotHiddenByLeaving(t *testing.T) {
	e := newMakingEnv(t)
	close(e.going)
	uid := e.person(t)
	ctx, leave := context.WithCancel(testwait.Context(t))
	defer leave()
	tr := &cutTracer{leave: leave}
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Tracer = tr
	db.UseLeaveGrace(cfg)
	sqlwatch.Attach(cfg)
	pool, err := pgxpool.NewWithConfig(testwait.Context(t), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	r := <-makingEnv{s: NewService(pool, storage.NewMemory()), pic: e.pic}.upload(ctx, uid)
	if !tr.fired {
		t.Fatal("線を切る所を通っていない")
	}
	if r.err == nil || errors.Is(r.err, context.Canceled) {
		t.Errorf("err = %v、ほしいのは DB の故障", r.err)
	}
	if _, n := e.rows(t, uid); n != 0 {
		t.Errorf("使わない行が %d 個残った", n)
	}
}
