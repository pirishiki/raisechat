package httpapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 故障が記録に残らない・見つからない扱いになる（docs/matrix-hidden-failures.md）を、1 マス 1 本で動かす。
// テストの名前の終わりが、表の行/列。a の表は internal/profile、r1 は internal/auth のテスト。

var errHf = errors.New("故障（テスト）")

func hfProbe(ctx context.Context) *cxProbe { return ctx.Value(cxProbeKey{}).(*cxProbe) }

// hfKillAt は、part を中身に持つ文を送る直前に、去る（leave）・DB の線を切る（kill）。
func hfKillAt(part string, leave, kill bool) cxPlan {
	return func(p *cxProbe) {
		p.onStart = func(_ int, sql string, _ context.Context, conn *pgx.Conn) {
			if !strings.Contains(sql, part) {
				return
			}
			if leave {
				p.cancel()
			}
			if kill {
				_ = conn.PgConn().Conn().Close()
			}
		}
	}
}

// hfS3 は、本物の置き場の部品（minio-go）を、まねた置き場につないだもの。answer は、場所を聞く頼みのほかに答える。
func hfS3(t *testing.T, answer http.HandlerFunc) *storage.S3 {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("location") {
			_, _ = io.WriteString(w, `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LocationConstraint>`)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		answer(w, r)
	}))
	t.Cleanup(srv.Close)
	s, err := storage.Open(storage.Config{Endpoint: srv.URL, AccessKey: "a", SecretKey: "b", Bucket: "bkt"})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// hfHang は、相手が去ってから、頼みが切られるまで答えない置き場。
func hfHang(leave func()) http.HandlerFunc {
	return func(_ http.ResponseWriter, r *http.Request) {
		leave()
		select {
		case <-r.Context().Done():
		case <-testwait.After(): // 見切り（合否ではない）
		}
	}
}

// hfDown は、いつも 500 を返し、2 回目の頼み（部品の送り直し）で相手が去る置き場。
func hfDown(leave func()) http.HandlerFunc {
	n := 0
	return func(w http.ResponseWriter, _ *http.Request) {
		if n++; n == 2 {
			leave()
		}
		w.WriteHeader(http.StatusInternalServerError)
	}
}

// hfHead は、あることだけを答え、中身を読む頼みは get に任せる置き場。
func hfHead(get http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			get(w, r)
			return
		}
		w.Header().Set("Content-Length", "1000")
		w.Header().Set("ETag", `"x"`)
		w.Header().Set("Last-Modified", time.Unix(0, 0).UTC().Format(http.TimeFormat))
	}
}

// hfObject は、読むと read を呼ぶファイル。
type hfObject struct {
	storage.Object
	read func() error
}

func (o hfObject) Read([]byte) (int, error) { return 0, o.read() }

type hfWant struct{ code, errs, warns int }

func (e cxEnv) hfCheck(t *testing.T, res cxResult, want hfWant) {
	t.Helper()
	l := e.logs()
	if res.rec.Code != want.code || l.errs != want.errs || l.warn != want.warns {
		t.Errorf("番号 %d・Error %d・Warn %d、ほしいのは %+v（%s）\n%s", res.rec.Code, l.errs, l.warn, want, res.rec.Body.String(), e.log.Dump())
	}
	if (l.info == 1) != (want.code == 499) {
		t.Errorf("打ち切りの Info が %d 件", l.info)
	}
}

// ---- 検索

func TestHiddenSearch(t *testing.T) {
	var pause func(ctx context.Context, step int) error
	e := newCxEnvCfg(t, testServerConfig{opts: srchWindowOpts(func(ctx context.Context, step int) error { return pause(ctx, step) })})
	o := e.ownerP()
	tok := srchTok(t)
	id := edxSend(t, e.memEnv, o, e.pub, tok).ID
	places := map[string]cxCase{
		"s1": {method: http.MethodGet, path: srchPath(e.memEnv, srchQ(tok)), who: o},
		"s2": {method: http.MethodGet, path: e.base() + "/messages?" + srfIDs(id), who: o},
	}
	// do は、順に「枠を切る（w）」「去る（g）」をしてから、故障か、札の終わりを返す。
	do := func(t *testing.T, c cxCase, order string, fault bool) cxResult {
		pause = func(ctx context.Context, step int) error {
			if step != 1 {
				return nil
			}
			for _, x := range order {
				if x == 'w' {
					if err := testwait.ExpireWindow(ctx); err != nil {
						t.Error(err)
					}
				} else {
					hfProbe(ctx).cancel()
				}
				<-ctx.Done()
			}
			if fault {
				return errHf
			}
			return ctx.Err()
		}
		return e.exec(t, c, false, nil)
	}
	for place, c := range places {
		for _, s := range []struct {
			name, order string
			fault       bool
			want        hfWant
			body        string
		}{
			{"E1", "", true, hfWant{500, 1, 0}, "internal"},
			{"E2", "g", false, hfWant{499, 0, 0}, ""},
			{"E3", "w", false, hfWant{503, 0, 0}, "search_timeout"},
			{"E4", "w", true, hfWant{500, 1, 0}, "internal"},
			{"E5", "g", true, hfWant{499, 1, 0}, ""},
			{"E6", "wg", false, hfWant{499, 0, 0}, ""},
			{"E7", "wg", true, hfWant{499, 1, 0}, ""}, // P3
		} {
			t.Run(place+"/"+s.name, func(t *testing.T) {
				res := do(t, c, s.order, s.fault)
				e.hfCheck(t, res, s.want)
				if !strings.Contains(res.rec.Body.String(), s.body) {
					t.Errorf("中身 = %s", res.rec.Body.String())
				}
			})
		}
		t.Run("P7/"+place, func(t *testing.T) {
			// 並びは全部、同じ数ずつ。順番だけを混ぜる（どれかが 1 回も起きない、をなくす）。
			orders := []string{"", "w", "g", "wg", "gw"}
			for _, i := range rand.Perm(60) {
				order := orders[i%5]
				fault := order == "" || i%2 == 0
				do(t, c, order, fault)
				if l := e.logs(); (l.errs > 0) != fault || l.warn > 0 {
					t.Fatalf("順番 %q・故障 %v：Error %d・Warn %d", order, fault, l.errs, l.warn)
				}
			}
		})
	}
	// 答えを読み終えたあとで枠が切れても、成功で返す。
	t.Run("B1", func(t *testing.T) {
		// 切る所は、文の番号ではなく「確定」の文そのもので選ぶ。番号は回ごとに変わる：前の回の枠が空くのを待つと、
		// 待ったあとにログインを確かめ直す文が 1 つ増える（L-187）。
		var window context.Context
		pause = func(ctx context.Context, step int) error { window = ctx; return nil }
		commits := 0
		res := e.exec(t, places["s1"], false, func(p *cxProbe) {
			p.onEnd = func(_ int, sql string) {
				if strings.ToLower(sql) == "commit" {
					commits++
					if err := testwait.ExpireWindow(window); err != nil {
						t.Error(err)
					}
				}
			}
		})
		if window == nil {
			t.Fatalf("検索が始まる前に終わりました：%d %s", res.rec.Code, res.rec.Body.String())
		}
		// 枠は、検索が終わったあとの後始末でも終わる（Canceled）。自分が切った「時間切れ」だと分かる形で見る。
		if commits != 1 || !errors.Is(window.Err(), context.DeadlineExceeded) {
			t.Errorf("読み終えたあとに枠が切れていません（確定 %d 回・枠の終わり %v）", commits, window.Err())
		}
		e.hfCheck(t, res, hfWant{200, 0, 0})
	})
}

// ---- 置き場

// hfPlace は、置き場の表の場所 1 つ。
type hfPlace struct {
	name string
	// mk は、呼び出しと、残った行の数の見方（入れる場所だけ）。
	mk  func(t *testing.T, e cxEnv) (cxCase, func() int)
	put bool
	// table は、行の表と番号の列。change は、開く途中で行が消える・変わる。
	change []string
	none   hfWant // ファイルがない
}

func hfPlaces() []hfPlace {
	up := func(u cxUp) func(*testing.T, cxEnv) (cxCase, func() int) {
		return func(t *testing.T, e cxEnv) (cxCase, func() int) {
			c, p, _ := u.mk(t, e)
			return c, func() int { return u.rows(t, e, p.id) }
		}
	}
	return []hfPlace{
		{name: "p1", mk: up(cxAttachUp()), put: true},
		{name: "p2", mk: up(cxAvatarUp()), put: true},
		{name: "p3", mk: func(t *testing.T, e cxEnv) (cxCase, func() int) {
			c, _, _ := cxUploadCase(t, e)
			id := atxDecodeAtt(t, c.serve(e.h, context.Background())).ID
			return cxCase{method: http.MethodGet, path: "/api/attachments/" + itoa(id), who: c.who}, nil
		}, change: []string{`DELETE FROM attachments WHERE uploader_id = $1`}, none: hfWant{500, 1, 0}},
		{name: "p4", mk: func(t *testing.T, e cxEnv) (cxCase, func() int) {
			c, p, _ := cxAvatarUp().mk(t, e)
			hfAvatar(t, e, c)
			return cxCase{method: http.MethodGet, path: "/api/users/" + itoa(p.id) + "/avatar", who: p}, nil
		}, change: []string{
			`UPDATE users SET avatar_key = NULL, avatar_content_type = NULL WHERE id = $1`,
			`UPDATE users SET avatar_key = 'v/hf' || id WHERE id = $1`, // 別の画像に変わった（P5）
		}, none: hfWant{404, 1, 0}},
		{name: "p5", mk: func(t *testing.T, e cxEnv) (cxCase, func() int) {
			c, p, _ := cxAvatarUp().mk(t, e)
			return cxCase{method: http.MethodGet, path: "/api/me/avatar-uploads/" + itoa(hfUploadID(t, c.serve(e.h, context.Background()))), who: p}, nil
		}, change: []string{`DELETE FROM avatar_uploads WHERE user_id = $1`}, none: hfWant{404, 1, 0}},
	}
}

func hfUploadID(t *testing.T, rec *httptest.ResponseRecorder) int64 {
	t.Helper()
	var id int64
	if _, err := fmt.Sscanf(rec.Body.String(), `{"id":%d,`, &id); err != nil {
		t.Fatalf("アバターの返事 = %d %s", rec.Code, rec.Body.String())
	}
	return id
}

// hfAvatar は、画像を選んで保存する。
func hfAvatar(t *testing.T, e cxEnv, c cxCase) {
	t.Helper()
	id := hfUploadID(t, c.serve(e.h, context.Background()))
	if rec := call(t, e.h, http.MethodPost, "/api/me/profile", fmt.Sprintf(`{"avatar":{"upload_id":%d}}`, id), c.who.c, nil); rec.Code != 200 {
		t.Fatal(rec.Code, rec.Body.String())
	}
}

// hook は、入れる・開くの前に f を呼ぶ。f は、去る関数を受け取り、失敗を返す。
func (e cxEnv) hook(t *testing.T, f func(ctx context.Context, leave func()) error) {
	t.Helper()
	e.store.Change(func(m *storage.Memory) {
		m.PutHook = func(ctx context.Context, _ string) error { return f(ctx, hfProbe(ctx).cancel) }
		m.OpenHook = func(ctx context.Context, _ string) (storage.Object, error) { return nil, f(ctx, hfProbe(ctx).cancel) }
	})
	t.Cleanup(e.unhook)
}

func (e cxEnv) unhook() {
	e.store.Change(func(m *storage.Memory) { m.PutHook, m.OpenHook = nil, nil })
}

func TestHiddenStorage(t *testing.T) {
	e := newCxEnv(t)
	for _, p := range hfPlaces() {
		run := func(name string, want hfWant, f func(t *testing.T, ctx context.Context, leave func()) error) {
			t.Run(name, func(t *testing.T) {
				c, rows := p.mk(t, e)
				e.hook(t, func(ctx context.Context, leave func()) error { return f(t, ctx, leave) })
				e.hfCheck(t, e.exec(t, c, false, nil), want)
				if rows != nil && rows() != 0 {
					t.Errorf("行が %d つ残った", rows())
				}
			})
		}
		// 本物の部品に、まねた置き場へ頼ませる。
		real := func(t *testing.T, ctx context.Context, answer http.HandlerFunc) error {
			s := hfS3(t, answer)
			if p.put {
				return s.Put(ctx, "k", strings.NewReader("abc"), 3, "image/png")
			}
			_, err := s.Open(ctx, "k")
			return err
		}
		run(p.name+"/F1", hfWant{500, 1, 0}, func(*testing.T, context.Context, func()) error { return errHf })
		run(p.name+"/F2", hfWant{499, 0, 0}, func(t *testing.T, ctx context.Context, leave func()) error {
			return real(t, ctx, hfHang(leave))
		})
		run(p.name+"/F3", hfWant{499, 0, 0}, func(t *testing.T, ctx context.Context, leave func()) error {
			// 開く時は、本文のない番号（HEAD）で確かめるので、同じ形で落ちる。
			return real(t, ctx, hfDown(leave))
		})
		run(p.name+"/F4", hfWant{499, 1, 0}, func(_ *testing.T, _ context.Context, leave func()) error { leave(); return errHf })
		if p.put {
			continue
		}
		run(p.name+"/F5", p.none, func(*testing.T, context.Context, func()) error { return storage.ErrNotFound })
		run("B7/"+p.name, p.none, func(t *testing.T, ctx context.Context, _ func()) error {
			err := real(t, ctx, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404) })
			if !errors.Is(err, storage.ErrNotFound) {
				t.Errorf("入れ物がない時の失敗 = %v", err)
			}
			return err
		})
		run("B6/"+p.name, hfWant{499, 1, 0}, func(_ *testing.T, _ context.Context, leave func()) error { leave(); return storage.ErrNotFound })
		run("B5/"+p.name, hfWant{500, 1, 0}, func(_ *testing.T, ctx context.Context, _ func()) error {
			hfProbe(ctx).onStart = func(_ int, _ string, _ context.Context, conn *pgx.Conn) { _ = conn.PgConn().Conn().Close() }
			return storage.ErrNotFound
		})
		for i, sql := range p.change {
			for _, gone := range []bool{false, true} {
				code := 404
				if gone {
					code = 499
				}
				t.Run(fmt.Sprintf("B2/%s-%d-%v", p.name, i, gone), func(t *testing.T) {
					c, _ := p.mk(t, e)
					e.hook(t, func(_ context.Context, leave func()) error {
						if gone {
							leave()
						}
						if _, err := e.admin.Exec(context.Background(), sql, c.who.id); err != nil {
							t.Error(err)
						}
						return storage.ErrNotFound
					})
					e.hfCheck(t, e.exec(t, c, false, nil), hfWant{code, 0, 0})
				})
			}
		}
	}
	// 読み直しの期限（5 秒）が切れる。
	t.Run("B5/期限", func(t *testing.T) {
		c, _ := hfPlaces()[3].mk(t, e)
		e.hook(t, func(ctx context.Context, _ func()) error {
			hfProbe(ctx).onStart = func(_ int, _ string, ctx context.Context, _ *pgx.Conn) { <-ctx.Done() }
			return storage.ErrNotFound
		})
		e.hfCheck(t, e.exec(t, c, false, nil), hfWant{500, 1, 0})
	})

	// p6：200 を書き始めたあと。
	stream := func(name string, errs int, open func(t *testing.T, ctx context.Context, leave func()) (storage.Object, error)) {
		t.Run("p6/"+name, func(t *testing.T) {
			c, _ := hfPlaces()[2].mk(t, e)
			e.store.Change(func(m *storage.Memory) {
				m.OpenHook = func(ctx context.Context, _ string) (storage.Object, error) { return open(t, ctx, hfProbe(ctx).cancel) }
			})
			t.Cleanup(e.unhook)
			e.hfCheck(t, e.exec(t, c, false, nil), hfWant{200, errs, 0})
		})
	}
	reads := func(read func(ctx context.Context, leave func()) error) func(*testing.T, context.Context, func()) (storage.Object, error) {
		return func(t *testing.T, ctx context.Context, leave func()) (storage.Object, error) {
			m := storage.NewMemory()
			if err := m.Put(ctx, "k", strings.NewReader("abc"), 3, ""); err != nil {
				t.Error(err)
			}
			obj, err := m.Open(ctx, "k")
			return hfObject{obj, func() error { return read(ctx, leave) }}, err
		}
	}
	remote := func(get func(leave func()) http.HandlerFunc) func(*testing.T, context.Context, func()) (storage.Object, error) {
		return func(t *testing.T, ctx context.Context, leave func()) (storage.Object, error) {
			return hfS3(t, hfHead(get(leave))).Open(ctx, "k")
		}
	}
	stream("F1", 1, reads(func(context.Context, func()) error { return errHf }))
	stream("F2", 0, remote(hfHang))
	stream("F3", 0, remote(hfDown))
	stream("F4", 1, reads(func(_ context.Context, leave func()) error { leave(); return errHf }))
	stream("F5", 1, remote(func(func()) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404) }
	}))

	// P2：前のアバターの置き場が故障 → 次が来て、入れ終わる → 前のものが失敗で返る。次だけが残る。
	t.Run("P2", func(t *testing.T) {
		c, rows := hfPlaces()[1].mk(t, e)
		var once sync.Once
		var second int64
		e.store.Change(func(m *storage.Memory) {
			m.PutHook = func(context.Context, string) (err error) {
				once.Do(func() { // 次のものは、ここを素通りする
					err = errHf
					e.unhook()
					second = hfUploadID(t, c.serve(e.h, context.Background()))
				})
				return err
			}
		})
		t.Cleanup(e.unhook)
		e.hfCheck(t, e.exec(t, c, false, nil), hfWant{409, 1, 0})
		if rows() != 1 {
			t.Errorf("行 = %d、ほしいのは、次のものの 1 つ", rows())
		}
		open := cxCase{method: http.MethodGet, path: "/api/me/avatar-uploads/" + itoa(second), who: c.who}
		e.hfCheck(t, e.exec(t, open, false, nil), hfWant{200, 0, 0})
	})

	// P1：故障が返って去る → 直ってから、同じ人がもう一度送る。
	t.Run("P1", func(t *testing.T) {
		c, rows := hfPlaces()[0].mk(t, e)
		e.hook(t, func(_ context.Context, leave func()) error { leave(); return errHf })
		e.hfCheck(t, e.exec(t, c, false, nil), hfWant{499, 1, 0})
		e.unhook()
		c.path += "2"
		e.hfCheck(t, e.exec(t, c, false, nil), hfWant{201, 0, 0})
		if rows() != 1 {
			t.Errorf("行 = %d", rows())
		}
	})
}

// ---- 失敗のあとの片づけの文

func TestHiddenCleanupStatement(t *testing.T) {
	e := newCxEnv(t)
	lockDeletionQueue(t, e.pool)
	for _, r := range []struct {
		name, sql string
		place     int
		drop      string // 入れている間に行が消える（使わない）
		code      int
	}{
		{"r2", "DELETE FROM attachments WHERE", 0, "", 500},
		{"r3", "DELETE FROM avatar_uploads WHERE", 1, "", 500},
		{"r4", "DELETE FROM avatar_uploads WHERE", 1, `DELETE FROM avatar_uploads WHERE user_id = $1`, 409},
	} {
		for _, s := range []struct {
			name        string
			leave, kill bool
		}{{"G1", false, true}, {"G2", true, false}, {"G3", true, true}} {
			t.Run(r.name+"/"+s.name, func(t *testing.T) {
				c, rows := hfPlaces()[r.place].mk(t, e)
				e.hook(t, func(ctx context.Context, leave func()) error {
					if r.drop != "" {
						_, err := e.admin.Exec(context.Background(), r.drop, c.who.id)
						return err
					}
					if s.leave { // 去ったことで入れるのが終わる
						leave()
						return ctx.Err()
					}
					return errHf
				})
				want := hfWant{code: r.code}
				if s.leave {
					want.code = 499
				} else if r.drop == "" {
					want.errs = 1 // 元の故障
				}
				left := 0
				if s.kill {
					want.warns = 1
					if r.drop == "" {
						left = 1
					}
				}
				e.hfCheck(t, e.exec(t, c, false, hfKillAt(r.sql, s.leave, s.kill)), want)
				if rows() != left {
					t.Errorf("行 = %d、ほしいのは %d", rows(), left)
				}
			})
		}
	}
	// 片づけの文が、鍵を待って期限（10 秒）をこえる。待つ間のまね：文を送る前に、札が切れるまで止める。
	t.Run("B3", func(t *testing.T) {
		c, _ := hfPlaces()[0].mk(t, e)
		e.hook(t, func(context.Context, func()) error { return errHf })
		e.hfCheck(t, e.exec(t, c, false, func(p *cxProbe) {
			p.onStart = func(_ int, sql string, ctx context.Context, _ *pgx.Conn) {
				if strings.Contains(sql, "DELETE FROM attachments WHERE") {
					<-ctx.Done()
				}
			}
		}), hfWant{500, 1, 1})
	})
	// P4：置き場も DB も故障して残った行を、定期の片づけが消す。
	t.Run("P4", func(t *testing.T) {
		c, rows := hfPlaces()[0].mk(t, e)
		e.hook(t, func(context.Context, func()) error { return errHf })
		e.hfCheck(t, e.exec(t, c, false, hfKillAt("DELETE FROM attachments WHERE", false, true)), hfWant{500, 1, 1})
		e.unhook()
		if _, err := e.admin.Exec(context.Background(), `UPDATE attachments SET created_at = now() - interval '2 hours' WHERE uploader_id = $1`, c.who.id); err != nil {
			t.Fatal(err)
		}
		svc := message.NewService(e.pool)
		svc.SetStore(e.store)
		if _, err := svc.CleanupStuckUploads(context.Background(), time.Hour); err != nil {
			t.Fatal(err)
		}
		if rows() != 0 {
			t.Errorf("行が %d つ残った", rows())
		}
	})
}

// ---- 添付の「読めるか」の確かめ

func TestHiddenCanRead(t *testing.T) {
	e := newCxEnv(t)
	for _, r := range []struct {
		name string
		sql  []string // 見られなくする（$1 は人、$2 は会話）
		kill bool
		code int
	}{
		{"c1", nil, false, 200},
		{"c2", []string{`UPDATE workspace_members SET status = 'kicked' WHERE user_id = $1 AND $2::bigint > 0`}, false, 404},
		{"c2", []string{`UPDATE workspace_members SET status = 'left' WHERE user_id = $1 AND $2::bigint > 0`}, false, 404},
		{"c2", []string{`DELETE FROM conversation_members WHERE user_id = $1 AND conversation_id = $2`,
			`UPDATE conversations SET is_private = true, is_general = false WHERE id = $2 AND $1::bigint > 0`}, false, 404},
		{"c3", []string{`UPDATE conversations SET deleted_at = now(), is_general = false WHERE id = $2 AND $1::bigint > 0`}, false, 404},
		{"c4", nil, true, 500},
		{"c5", []string{`UPDATE workspace_members SET status = 'kicked' WHERE user_id = $1 AND $2::bigint > 0`}, true, 500},
	} {
		en := e.fresh(t)
		c, _ := hfPlaces()[2].mk(t, en)
		first := en.exec(t, c, false, nil)
		if first.rec.Code >= 500 { // 失敗した回の文を、手本にしない
			t.Fatalf("前の回 = %d %s\n%s", first.rec.Code, first.rec.Body.String(), en.log.Dump())
		}
		seq := first.stmts
		at := -1
		for i, sql := range seq {
			if strings.Contains(sql, "FROM attachments a") {
				at = i + 1 // 行を読む文の次が、読めるかの文
			}
		}
		for _, sql := range r.sql {
			if _, err := en.admin.Exec(context.Background(), sql, c.who.id, en.cid); err != nil {
				t.Fatal(err)
			}
		}
		for _, leave := range []bool{false, true} {
			col, want := "C1", hfWant{code: r.code}
			if leave {
				col, want.code = "C2", 499
			}
			if r.kill {
				want.errs = 1
			}
			t.Run(r.name+"/"+col, func(t *testing.T) {
				plan := hfKillAt(seq[at], leave && !r.kill, r.kill)
				if leave && r.kill { // 文が DB の故障で失敗してから去る（先に去ると、DB に頼まないので故障にならない）
					kill := plan
					plan = func(p *cxProbe) {
						kill(p)
						p.onEnd = func(_ int, sql string) {
							if sql == seq[at] {
								p.cancel()
							}
						}
					}
				}
				res := en.exec(t, c, false, plan)
				en.hfCheck(t, res, want)
				if r.code == 404 && !leave && !strings.Contains(res.rec.Body.String(), `"code":"not_found"`) {
					t.Errorf("中身 = %s", res.rec.Body.String())
				}
			})
		}
	}
}

// ---- 線の札の確かめ

func TestHiddenSessionCheck(t *testing.T) {
	for _, r := range []struct {
		name  string
		check int
		warn  bool
	}{{"w1", 1, false}, {"w2", 2, true}} {
		for _, s := range []struct {
			name             string
			cut, fail, stall bool
			record           bool
		}{
			{r.name + "/G1", false, true, false, true},
			{r.name + "/G2", true, false, false, false},
			{r.name + "/G3", true, true, false, true},
			{"B4/" + r.name, false, false, true, true}, // 札の確かめの 3 秒が切れる
		} {
			t.Run(s.name, func(t *testing.T) {
				e := newRTEnvWith(t, testServerConfig{opts: Options{SessionCheckInterval: 20 * time.Millisecond}, tracer: cxTracer{}})
				lg := testlog.Capture(t)
				l := e.wcOpen(t, wcOpts{cookie: e.c, holdCheck: r.check, failCheck: s.fail})
				<-l.held
				switch {
				case s.cut:
					_, _ = l.out.Close(), l.in.Close() // 線が切れると、確かめの札も切れて、止まっていた文が進む
				case !s.stall:
					close(l.letGo)
				}
				level := slog.LevelError
				if r.warn {
					level = slog.LevelWarn
				}
				if r.warn && !s.cut { // 次の回でまた確かめるので、線は開いたまま。
					until := testwait.After()
					for len(lg.AtLevel(level)) == 0 {
						select {
						case <-until:
							t.Fatal("記録が出ません")
						case <-time.After(time.Millisecond):
						}
					}
					l.wantOpen(t, e.hub)
					_, _ = l.out.Close(), l.in.Close()
				}
				l.waitDone(t)
				n, all := len(lg.AtLevel(level)), len(lg.AtLevel(slog.LevelError))+len(lg.AtLevel(slog.LevelWarn))
				if (n == 1) != s.record || n != all {
					t.Errorf("記録 = %d（全部で %d）、書くはず = %v\n%s", n, all, s.record, lg.Dump())
				}
				if s.name == "w1/G1" && (len(l.codes()) != 1 || l.codes()[0] != 1011) {
					t.Errorf("閉じる番号 = %v", l.codes())
				}
			})
		}
	}
}

// P6：次のアバターが来て、止める合図も来る。合図は処理中の呼び出しを切らないので、前は 409、次は 201。記録なし。
func TestHiddenAvatarNextAndStop(t *testing.T) {
	e := newShEnv(t, 0, false)
	lg := testlog.Capture(t)
	a := e.send1(t, e.owner, "avatar", nil)
	a.arrived(t, "前のもの")
	e.wantSends(t, 1)
	b := e.send1(t, e.owner, "avatar", nil)
	b.arrived(t, "次のもの")
	e.wantSends(t, 2)
	done := e.shutdown(t)
	a.free()
	shWantCode(t, "前のもの", a, http.StatusConflict, codeAvatarUploadUnavailable)
	b.free()
	b.wait(t, "次のもの", 201)
	done()
	if n := len(lg.AtLevel(slog.LevelError)) + len(lg.AtLevel(slog.LevelWarn)); n != 0 {
		t.Errorf("記録が %d 件\n%s", n, lg.Dump())
	}
}
