package profile

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testdb"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// アバターの「次が来た」（docs/matrix-hidden-failures.md の表の a1〜a6）。次が来ても、前のものは打ち切られず、自分の結果を
// そのまま返すか（置きかえると、裏で起きた故障が記録に残らない）。次のものの行に触らないか。
// 記録は、返した失敗を見て受け口がする（httpapi の writeInternalError）。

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
	ends := func(err error) setup {
		return setup{mk: func(next func()) ([]byte, string, error) { next(); return nil, "", err }}
	}
	for _, r := range []struct {
		name string
		s    setup
		is   error // nil なら、DB の故障（決まった名前がない）
	}{
		{"a2 一時ファイル", ends(fmt.Errorf("%w（書く）", tmpfile.ErrDisk)), tmpfile.ErrDisk},
		{"番号を取る", setup{sql: "SELECT nextval"}, nil},
		{"a3 行を入れる", setup{sql: "INSERT INTO avatar_uploads"}, nil},
		{"a4 置き場", setup{put: func(_ context.Context, next func()) error { next(); return fault }}, fault},
		{"a5 使えるようにする", setup{sql: "SET ready = true"}, nil},
		{"a6 大きすぎる", setup{body: func(next func()) io.Reader {
			return io.MultiReader(readFunc(func([]byte) (int, error) { next(); return 0, io.EOF }), bytes.NewReader(make([]byte, media.MaxAvatarBytes+1)))
		}}, ErrAvatarTooLarge},
		{"a6 本文が切れた", setup{body: func(next func()) io.Reader { return brokenBody{next} }}, ErrBadBody},
		{"a6 種類", ends(media.ErrUnsupported), media.ErrUnsupported},
		{"a6 点の数", ends(media.ErrTooManyPixels), media.ErrTooManyPixels},
		{"a6 アバターの点の数", ends(media.ErrAvatarTooManyPixels), media.ErrAvatarTooManyPixels},
	} {
		t.Run(r.name, func(t *testing.T) {
			uid := e.person(t)
			store := storage.NewMemory()
			svc := NewService(pool, store)
			var nextID int64
			// 次は、別の順番を持つ Service で送る（前が順番を持ったままでも進めるように）。途中で割りこんで、最後まで終える。
			next := func() {
				now := makeAvatarFunc
				makeAvatarFunc = made
				defer func() { makeAvatarFunc = now }()
				up, err := NewService(pool, storage.NewMemory()).Upload(testwait.Context(t), uid, bytes.NewReader(e.pic))
				if err != nil {
					t.Errorf("次 = %v", err)
				}
				nextID = up.ID
			}
			tr.part, tr.after = r.s.sql, next
			if r.s.put != nil {
				store.PutHook = func(ctx context.Context, _ string) error { return r.s.put(ctx, next) }
			}
			makeAvatarFunc = made
			if r.s.mk != nil {
				makeAvatarFunc = func([]byte) ([]byte, string, error) { return r.s.mk(next) }
			}
			var body io.Reader = bytes.NewReader(e.pic)
			if r.s.body != nil {
				body = r.s.body(next)
			}
			_, err := svc.Upload(testwait.Context(t), uid, body)
			if nextID == 0 {
				t.Fatal("次が来る所を通っていない")
			}
			if err == nil || errors.Is(err, ErrUploadUnavailable) || (r.is != nil && !errors.Is(err, r.is)) {
				t.Errorf("前 = %v、ほしいのは、前に起きた失敗そのもの（%v）", err, r.is)
			}
			// どこで失敗しても、作る順番と、並べている数は戻る（戻らないと、その人は起動し直すまで選べなくなる。K8）。
			if used, waiting := svc.gate.turn.Count(); used != 0 || waiting != 0 || svc.gate.making.Keys() != 0 {
				t.Errorf("残っている: 作っている %d・待っている %d・数のある人 %d", used, waiting, svc.gate.making.Keys())
			}
			// 前の行は残らず、次の行は使えるまま。
			if ready, n := e.rows(t, uid); ready != nextID || n != 1 {
				t.Errorf("使える行 %d・行 %d、ほしいのは次の %d だけ", ready, n, nextID)
			}
		})
	}
}

type readFunc func([]byte) (int, error)

func (f readFunc) Read(p []byte) (int, error) { return f(p) }
