package profile

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// アバターの「次が来た」（docs/matrix-hidden-failures.md の表の a1〜a6）。前のものの裏で起きた故障が、記録に残るか。
// 次のアバターは、順番（UploadGate）に入るだけのもので代える。次が本当に成功することは、httpapi のテストで見ている。

// nextTracer は、part を中身に持つ文の DB の線を切り、文が失敗して終わった所で after を呼ぶ。
type nextTracer struct {
	part  string
	after func()
}

type nextKey struct{}

func (n *nextTracer) TraceQueryStart(ctx context.Context, conn *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if n.part == "" || !strings.Contains(d.SQL, n.part) {
		return ctx
	}
	n.part = ""
	_ = conn.PgConn().Conn().Close()
	return context.WithValue(ctx, nextKey{}, true)
}

func (n *nextTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if ctx.Value(nextKey{}) != nil {
		n.after()
	}
}

// brokenBody は、読むと next を呼んで失敗する本文。
type brokenBody struct{ next func() }

func (b brokenBody) Read([]byte) (int, error) {
	b.next()
	return 0, errors.New("本文が途中で切れた")
}

func TestNextAvatarFailures(t *testing.T) {
	e := newMakingEnv(t)
	close(e.going)
	made := makeAvatarFunc
	fault := errors.New("故障（テスト）")
	tr := &nextTracer{}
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

	type setup struct {
		sql  string                                       // 線を切る文
		put  func(ctx context.Context, next func()) error // 置き場に入れる所
		mk   func(next func()) ([]byte, string, error)    // アバターを作る所
		body func(next func()) io.Reader                  // 本文
	}
	// run は、前のものを 1 回送る。next は、次が来た（leave なら、続けて去った）ことにする。
	run := func(t *testing.T, s setup, leave bool) (code int, lg *testlog.Log) {
		t.Helper()
		uid := e.person(t)
		store := storage.NewMemory()
		svc := NewService(pool, store)
		ctx, gone := context.WithCancel(testwait.Context(t))
		defer gone()
		came := false
		next := func() {
			came = true
			_, out := svc.gate.enter(context.Background(), uid)
			out()
			if leave {
				gone()
			}
		}
		tr.part, tr.after = s.sql, next
		if s.put != nil {
			store.PutHook = func(ctx context.Context, _ string) error { return s.put(ctx, next) }
		}
		makeAvatarFunc = made
		if s.mk != nil {
			makeAvatarFunc = func([]byte) ([]byte, string, error) { return s.mk(next) }
		}
		var body io.Reader = bytes.NewReader(e.pic)
		if s.body != nil {
			body = s.body(next)
		}
		lg = testlog.Capture(t)
		rec := httptest.NewRecorder()
		reqctx.Watch(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, err := svc.Upload(r.Context(), uid, body)
			if !errors.Is(err, ErrUploadUnavailable) {
				t.Errorf("err = %v、ほしいのは「使えなくなった」", err)
			}
			w.WriteHeader(http.StatusConflict)
		})).ServeHTTP(rec, httptest.NewRequestWithContext(ctx, http.MethodPost, "/", nil))
		if !came {
			t.Fatal("次が来る所を通っていない")
		}
		if _, n := e.rows(t, uid); n != 0 {
			t.Errorf("行が %d つ残った", n)
		}
		return rec.Code, lg
	}

	ends := func(err error) setup {
		return setup{mk: func(next func()) ([]byte, string, error) { next(); return nil, "", err }}
	}
	for _, r := range []struct {
		name   string
		s      setup
		record bool
	}{
		{"a1", setup{put: func(ctx context.Context, next func()) error { next(); return ctx.Err() }}, false},
		// 置き場の場所をまだ聞いていない時は、打ち切りの印がなく、「次が来た」の印だけが返る。
		{"a1", setup{put: func(ctx context.Context, next func()) error {
			next()
			return fmt.Errorf("場所: %w", context.Cause(ctx))
		}}, false},
		{"a2", ends(fmt.Errorf("%w（書く）", tmpfile.ErrDisk)), true},
		{"a3", setup{sql: "INSERT INTO avatar_uploads"}, true},
		{"a4", setup{put: func(_ context.Context, next func()) error { next(); return fault }}, true},
		{"a5", setup{sql: "SET ready = true"}, true},
		{"a6", setup{body: func(next func()) io.Reader {
			return io.MultiReader(readFunc(func([]byte) (int, error) { next(); return 0, io.EOF }), bytes.NewReader(make([]byte, media.MaxAvatarBytes+1)))
		}}, false},
		{"a6", setup{body: func(next func()) io.Reader { return brokenBody{next} }}, false},
		{"a6", ends(media.ErrUnsupported), false},
		{"a6", ends(media.ErrTooManyPixels), false},
		{"a6", ends(media.ErrAvatarTooManyPixels), false},
		{"a6", ends(ErrUploadBusy), false},
		{"a6", ends(ErrUploadUnavailable), false},
	} {
		for _, leave := range []bool{false, true} {
			col, want := "N1", http.StatusConflict
			if leave {
				col, want = "N2", reqctx.StatusClientClosed
			}
			t.Run(r.name+"/"+col, func(t *testing.T) {
				code, lg := run(t, r.s, leave)
				if code != want {
					t.Errorf("番号 = %d、ほしいのは %d", code, want)
				}
				errs, warns := len(lg.AtLevel(slog.LevelError)), len(lg.AtLevel(slog.LevelWarn))
				if (errs == 1) != r.record || errs > 1 || warns != 0 {
					t.Errorf("Error %d・Warn %d、書くはず = %v\n%s", errs, warns, r.record, lg.Dump())
				}
			})
		}
	}

	// P7：故障・次が来る・去るの順番を混ぜる。故障なら必ず 1 件、故障でなければ 0 件。
	t.Run("P7", func(t *testing.T) {
		for _, i := range rand.Perm(40) { // 8 通りを 5 回ずつ
			broken, faultFirst, leave := i&1 == 0, i&2 == 0, i&4 == 0
			_, lg := run(t, setup{put: func(ctx context.Context, next func()) error {
				if broken && faultFirst { // 故障が先に決まってから、次が来る
					defer next()
					return fault
				}
				next()
				if broken {
					return fault
				}
				return context.Cause(ctx)
			}}, leave)
			if n := len(lg.AtLevel(slog.LevelError)); (n == 1) != broken || n > 1 {
				t.Fatalf("故障 %v・去る %v：Error %d\n%s", broken, leave, n, lg.Dump())
			}
		}
	})
}

type readFunc func([]byte) (int, error)

func (f readFunc) Read(p []byte) (int, error) { return f(p) }
