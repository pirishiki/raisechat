package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/storage"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 同時に進める数の枠（docs/matrix-slow-and-heavy.md の表「読みの枠」「送りの枠」と、行ごとの場面）。番号は、そこの番号。
// 本物のサーバーとつなぎで動かす。止めたい所で止める口（検索の口・置き場の口・本文）で場面を作るので、時間には頼らない。
// 待つ順番・番が来るのと去るのが同時（r6）・乱数で混ぜる（P11）は、internal/slots のテスト。

// shHold は、読み 1 つを、枠を取ったあと・DB を読む前で止める。
type shHold struct {
	at      chan struct{} // 着いたら閉じる
	release chan struct{} // 閉じると進む
	gone    chan struct{} // 送る側が去ったら閉じる（本文を、途中で終わらせる）
	boom    chan struct{} // 閉じると panic する
	once    sync.Once
	leave   sync.Once
}

func newShHold() *shHold {
	return &shHold{at: make(chan struct{}), release: make(chan struct{}), gone: make(chan struct{}), boom: make(chan struct{})}
}

func (h *shHold) free() { h.once.Do(func() { close(h.release) }) }

type shHoldKey struct{}

// shSQL は、送った SQL を数える。
type shSQL struct{ n atomic.Int64 }

func (s *shSQL) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	s.n.Add(1)
	return ctx
}
func (*shSQL) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

type shEnv struct {
	atxEnv
	parts  *limitParts
	srv    *httptest.Server
	client *http.Client
	sql    *shSQL
	holds  *sync.Map // 番号 → *shHold
	nextID *atomic.Int64
}

func newShEnv(t *testing.T, bodyTime time.Duration, off bool) shEnv {
	t.Helper()
	parts, sql, holds := &limitParts{bodyTime: bodyTime}, &shSQL{}, &sync.Map{}
	pause := func(ctx context.Context, step int) error {
		h, _ := ctx.Value(shHoldKey{}).(*shHold)
		if h == nil || step != 1 {
			return nil
		}
		close(h.at)
		select {
		case <-h.release:
			return nil
		case <-h.boom:
			panic(http.ErrAbortHandler) // Go のサーバーが、記録を出さずに受け止める panic
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	opts := srchWindowOpts(pause)
	opts.limitPartsForTest, opts.UserLimitsOff = parts, off
	e := newAtxEnvWith(t, testServerConfig{opts: opts, tracer: sql})
	inner := e.h
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h, ok := holds.Load(r.Header.Get("X-Test-Hold")); ok {
			r = r.WithContext(context.WithValue(r.Context(), shHoldKey{}, h))
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)
	client := &http.Client{Transport: &http.Transport{}}
	t.Cleanup(client.CloseIdleConnections)
	return shEnv{atxEnv: e, parts: parts, srv: srv, client: client, sql: sql, holds: holds, nextID: &atomic.Int64{}}
}

// shCall は、送っている呼び出し 1 つ。
type shCall struct {
	*shHold
	cancel context.CancelFunc
	done   chan struct{}
	code   int // 0 なら、返事が届かなかった
	header http.Header
	body   []byte
	err    error // 返事が届かなかった理由
}

// wait は、終わるまで待って、番号を確かめる（0 なら、返事が届かずに終わったこと）。
func (c *shCall) wait(t *testing.T, what string, code int) {
	t.Helper()
	select {
	case <-c.done:
	case <-testwait.After():
		t.Fatalf("%s：終わらない", what)
	}
	if c.code != code {
		t.Fatalf("%s = %d（%s・%v）、ほしいのは %d", what, c.code, bytes.TrimSpace(c.body), c.err, code)
	}
}

func (c *shCall) arrived(t *testing.T, what string) {
	t.Helper()
	select {
	case <-c.at:
	case <-c.done:
		t.Fatalf("%s：止める所に着く前に終わった（%d %s）", what, c.code, c.body)
	case <-testwait.After():
		t.Fatalf("%s：進まない", what)
	}
}

func (e shEnv) do(t *testing.T, c *http.Cookie, method, path string, body io.Reader, length int64, hold *shHold) *shCall {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, method, e.srv.URL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.ContentLength = length
	}
	if c != nil {
		req.AddCookie(c)
	}
	if hold == nil {
		hold = newShHold()
	}
	id := strconv.FormatInt(e.nextID.Add(1), 10)
	e.holds.Store(id, hold)
	req.Header.Set("X-Test-Hold", id)
	stop := cancel
	cancel = func() { hold.leave.Do(func() { close(hold.gone) }); stop() }
	call := &shCall{shHold: hold, cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(call.done)
		res, err := e.client.Do(req)
		if err != nil {
			call.err = err
			return
		}
		defer func() { _ = res.Body.Close() }()
		call.code, call.header = res.StatusCode, res.Header
		call.body, _ = io.ReadAll(res.Body)
	}()
	t.Cleanup(func() { cancel(); hold.free(); <-call.done })
	return call
}

// read は、読み（検索）を 1 つ送る。枠を取ったあとで止まる。
func (e shEnv) read(t *testing.T, c *http.Cookie) *shCall {
	t.Helper()
	return e.do(t, c, http.MethodGet, e.base()+"/search?q=test", nil, 0, nil)
}

func shUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	giveUp := testwait.After()
	for !ok() {
		select {
		case <-giveUp:
			t.Fatalf("%s：見切りまでにならない", what)
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

func (e shEnv) wantReads(t *testing.T, id int64, used, waiting int) {
	t.Helper()
	shUntil(t, fmt.Sprintf("読みの枠が %d・待ちが %d", used, waiting), func() bool {
		u, w := e.parts.reads.Count(id)
		return u == used && w == waiting
	})
}

func (e shEnv) wantSends(t *testing.T, used int) {
	t.Helper()
	shUntil(t, fmt.Sprintf("送りの枠が %d", used), func() bool { u, _ := e.parts.sends.Count(e.ownerID); return u == used })
}

// ---- 読みの枠

type shReadState struct {
	name          string
	used, waiting int
}

var shReadStates = []shReadState{{"S0", 0, 0}, {"S2", 2, 0}, {"S3", 3, 0}, {"SW", 3, 1}}

// fillReads は、オーナーの読みを、その状態まで送る。
func (e shEnv) fillReads(t *testing.T, s shReadState) (used, waiting []*shCall) {
	t.Helper()
	for i := range s.used {
		c := e.read(t, e.owner)
		c.arrived(t, "使っている読み")
		used = append(used, c)
		e.wantReads(t, e.ownerID, i+1, 0)
	}
	for i := range s.waiting {
		waiting = append(waiting, e.read(t, e.owner))
		e.wantReads(t, e.ownerID, s.used, i+1)
	}
	return used, waiting
}

func shFinish(t *testing.T, calls ...*shCall) {
	t.Helper()
	for _, c := range calls {
		c.free()
	}
	for _, c := range calls {
		c.wait(t, "放した呼び出し", http.StatusOK)
	}
}

// noIdle は、H13：全部終わると、人ごとの記録も残らない。
func (e shEnv) noIdle(t *testing.T) {
	t.Helper()
	shUntil(t, "人ごとの記録が消える", func() bool { return e.parts.reads.Keys() == 0 && e.parts.sends.Keys() == 0 })
}

func TestReadSlotMatrix(t *testing.T) {
	e := newShEnv(t, 0, false)
	search := e.base() + "/search?q=test"
	for _, s := range shReadStates {
		free := max(0, 3-s.used) // まだ空いている枠
		each := func(name string, f func(t *testing.T, used, waiting []*shCall)) {
			t.Run(name+"/"+s.name, func(t *testing.T) {
				// 新しいつなぎで始める。使い回したつなぎが切れると、Go の送る側が、同じ GET を自分で送り直す（r9 が 2 回来る）。
				e.client.CloseIdleConnections()
				used, waiting := e.fillReads(t, s)
				f(t, used, waiting)
				if t.Failed() {
					return
				}
				for _, c := range append(used, waiting...) {
					c.free()
				}
				e.noIdle(t)
			})
		}
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			each(map[string]string{"GET": "r1", "HEAD": "r14"}[method], func(t *testing.T, used, waiting []*shCall) {
				before := e.sql.n.Load()
				c := e.do(t, e.owner, method, search, nil, 0, nil)
				if free > 0 {
					c.arrived(t, "新しい読み")
					e.wantReads(t, e.ownerID, s.used+1, 0)
				} else {
					e.wantReads(t, e.ownerID, 3, s.waiting+1)
					// ログインの確かめの 1 文のほかは、DB に行かない。
					if n := e.sql.n.Load() - before; n != 1 {
						t.Errorf("待っているのに SQL を %d つ送った（1 つのはず）", n)
					}
				}
				shFinish(t, append(append(used, waiting...), c)...)
			})
		}
		each("r2", func(t *testing.T, used, waiting []*shCall) {
			a, b := e.read(t, e.owner), e.read(t, e.owner)
			go1 := min(free, 2)
			e.wantReads(t, e.ownerID, s.used+go1, s.waiting+2-go1)
			shFinish(t, append(append(used, waiting...), a, b)...)
		})
		if s.used > 0 {
			next := func(t *testing.T, waiting []*shCall) {
				if s.waiting == 0 {
					e.wantReads(t, e.ownerID, s.used-1, 0)
					return
				}
				waiting[0].arrived(t, "待っていた読み")
				e.wantReads(t, e.ownerID, 3, 0)
			}
			each("r3", func(t *testing.T, used, waiting []*shCall) {
				shFinish(t, used[0])
				next(t, waiting)
			})
			each("r4・r13", func(t *testing.T, used, waiting []*shCall) {
				start := time.Now()
				used[0].cancel()
				used[0].wait(t, "去った読み", 0)
				next(t, waiting)
				// 0.1 秒おいてから返す（下限だけを見る）。
				if d := time.Since(start); d < goneReadRest {
					t.Errorf("去ってから %v で返した（%v おくはず）", d, goneReadRest)
				}
			})
			each("r9", func(t *testing.T, used, waiting []*shCall) {
				close(used[0].boom)
				used[0].wait(t, "panic した読み", 0) // 返事は届かない
				next(t, waiting)
			})
		}
		if s.waiting > 0 {
			each("r5・r13", func(t *testing.T, used, waiting []*shCall) {
				before := e.sql.n.Load()
				last := e.read(t, e.owner)
				e.wantReads(t, e.ownerID, 3, 2)
				waiting[0].cancel()
				e.wantReads(t, e.ownerID, 3, 1)
				if n := e.sql.n.Load() - before; n != 1 { // last のログインの確かめ
					t.Errorf("待っているだけなのに SQL を %d つ送った（1 つのはず）", n)
				}
				// P1：抜けた人を飛ばして、次の人が進む。
				shFinish(t, used[0])
				last.arrived(t, "次の人")
				shFinish(t, last)
			})
			each("P2", func(t *testing.T, used, waiting []*shCall) {
				for _, c := range used {
					c.cancel()
				}
				waiting[0].arrived(t, "待っていた読み")
				e.wantReads(t, e.ownerID, 1, 0)
			})
		}
		each("r7", func(t *testing.T, _, _ []*shCall) {
			p := e.member(t)
			c := e.read(t, p.c)
			c.arrived(t, "別の人の読み")
			e.wantReads(t, e.ownerID, s.used, s.waiting)
			e.wantReads(t, p.id, 1, 0)
			shFinish(t, c)
		})
		each("r8", func(t *testing.T, _, _ []*shCall) {
			body := fmt.Sprintf(`{"body":"x","client_key":%q}`, wsKey(t))
			c := e.do(t, e.owner, http.MethodPost, e.base()+"/conversations/"+itoa(e.cid)+"/messages", strings.NewReader(body), int64(len(body)), nil)
			c.wait(t, "送信", http.StatusCreated)
			e.wantReads(t, e.ownerID, s.used, s.waiting)
		})
		each("r15", func(t *testing.T, used, waiting []*shCall) {
			// 残りの DB の接続を全部使う。
			var conns []*pgxpool.Conn
			for e.pool.Stat().AcquiredConns() < e.pool.Config().MaxConns {
				conn, err := e.pool.Acquire(testwait.Context(t))
				if err != nil {
					t.Fatal(err)
				}
				conns = append(conns, conn)
			}
			c := e.read(t, e.owner)
			e.wantReads(t, e.ownerID, s.used, s.waiting) // ログインの確かめが済むまで、枠は取らない
			for _, conn := range conns {
				conn.Release()
			}
			if free > 0 {
				c.arrived(t, "接続が空いたあとの読み")
				e.wantReads(t, e.ownerID, s.used+1, 0)
			} else {
				e.wantReads(t, e.ownerID, 3, s.waiting+1)
			}
			shFinish(t, append(append(used, waiting...), c)...)
		})
	}
}

// r11・H5・r12・P4：待っている間のログアウト・キック。
func TestReadSlotAfterWaiting(t *testing.T) {
	e := newShEnv(t, 0, false)
	// login は、同じ人の新しい札を作る（読みを止めておく札とは別の札で待たせるため）。
	person := func(t *testing.T) (id int64, hold, wait *http.Cookie) {
		t.Helper()
		login := newID(t)
		hold = signup(t, e.h, login)
		id = wsUserID(t, e.pool, login)
		e.exec(t, `INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, id)
		rec := call(t, e.h, http.MethodPost, "/api/login", map[string]string{"login_id": login, "password": goodPassword}, nil, nil)
		if wait = sessionCookie(rec); wait == nil {
			t.Fatalf("ログインし直せない: %d %s", rec.Code, rec.Body.String())
		}
		return id, hold, wait
	}
	for _, c := range []struct {
		name   string
		act    func(t *testing.T, id int64, wait *http.Cookie)
		code   int
		cookie bool // 返事に、札の期限をのばす指示が付くか
	}{
		{"何もしない（札の期限がのびる）", func(*testing.T, int64, *http.Cookie) {}, http.StatusOK, true},
		{"r11・H5 ログアウト", func(t *testing.T, _ int64, wait *http.Cookie) {
			if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, wait, nil); rec.Code != http.StatusNoContent {
				t.Fatalf("ログアウト = %d", rec.Code)
			}
		}, http.StatusUnauthorized, false},
		{"r12 キック", func(t *testing.T, id int64, wait *http.Cookie) { e.kick(t, atxPerson{c: wait, id: id}) }, http.StatusNotFound, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			id, hold, wait := person(t)
			var used []*shCall
			for range 3 {
				u := e.read(t, hold)
				u.arrived(t, "使っている読み")
				used = append(used, u)
			}
			// 次の確かめで、期限をのばす指示（Set-Cookie）が付くようにする。
			e.exec(t, `UPDATE sessions SET expires_at = now() + interval '1 day' WHERE user_id = $1`, id)
			w := e.read(t, wait)
			e.wantReads(t, id, 3, 1)
			c.act(t, id, wait)
			w.free()
			used[0].free()
			w.wait(t, "待っていた読み", c.code)
			if got := len(w.header.Values("Set-Cookie")) > 0; got != c.cookie {
				t.Errorf("Cookie の指示 = %v", w.header.Values("Set-Cookie"))
			}
			if c.code == http.StatusUnauthorized {
				var b errorResponse
				if json.Unmarshal(w.body, &b) != nil || b.Code != codeUnauthenticated {
					t.Errorf("返事 = %s", w.body)
				}
			}
			for _, u := range used {
				u.free()
			}
			e.noIdle(t)
		})
	}
}

// H30・P15：待ったあとの確かめ直しで DB が失敗すると 500・Error。枠は返り、Cookie に触らない。
func TestReadSlotRecheckFails(t *testing.T) {
	b, parts := &ulBreaker{}, &limitParts{}
	e := newAtxEnvWith(t, testServerConfig{opts: Options{limitPartsForTest: parts}, tracer: b})
	for range 3 {
		_, _ = parts.reads.Wait(t.Context(), e.ownerID)
	}
	e.exec(t, `UPDATE sessions SET expires_at = now() + interval '1 day' WHERE user_id = $1`, e.ownerID)
	logs := testlog.Capture(t)
	res := make(chan *httptest.ResponseRecorder, 1)
	go func() { res <- call(t, e.h, http.MethodGet, "/api/workspaces", nil, e.owner, nil) }()
	shUntil(t, "待つ", func() bool { _, w := parts.reads.Count(e.ownerID); return w == 1 })
	only := "SELECT EXISTS (SELECT 1 FROM sessions"
	b.only.Store(&only)
	parts.reads.Release(e.ownerID)
	rec := <-res
	b.only.Store(nil)
	if rec.Code != http.StatusInternalServerError || len(rec.Header().Values("Set-Cookie")) != 0 {
		t.Fatalf("返事 = %d・Cookie の指示 = %v", rec.Code, rec.Header().Values("Set-Cookie"))
	}
	if n := len(logs.AtLevel(slog.LevelError)); n != 1 {
		t.Errorf("Error の記録 = %d 個\n%s", n, logs.Dump())
	}
	if used, _ := parts.reads.Count(e.ownerID); used != 2 {
		t.Errorf("使っている数 = %d、ほしいのは 2", used)
	}
	if rec := call(t, e.h, http.MethodGet, "/api/workspaces", nil, e.owner, nil); rec.Code != http.StatusOK {
		t.Errorf("次の読み = %d", rec.Code)
	}
}

// H1・H2・H3：読み込みの受け口は、全部が 2 つの表のどちらかにあり、表のとおりに待つ・待たない。
func TestReadSlotTablesCoverRoutes(t *testing.T) {
	parts := &limitParts{}
	e := newAtxEnvWith(t, testServerConfig{opts: Options{limitPartsForTest: parts}})
	for range 3 {
		_, _ = parts.reads.Wait(t.Context(), e.ownerID)
	}
	slotted, unslotted := 0, 0
	for _, r := range loadRoutes(t) {
		if r.method != http.MethodGet {
			continue
		}
		reason, free := unslottedReads[r.pattern]
		if slottedReads[r.pattern] == free || free && reason == "" {
			t.Errorf("%s は、slottedReads か unslottedReads（理由つき）の、どちらか 1 つだけに入れてください", r.pattern)
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		req := httptest.NewRequestWithContext(ctx, r.method, fillPath(t, r, missingValues), nil)
		req.AddCookie(e.owner)
		rec, done := httptest.NewRecorder(), make(chan struct{})
		go func() { defer close(done); e.h.ServeHTTP(rec, req) }()
		if free {
			unslotted++
			select {
			case <-done:
			case <-testwait.After():
				t.Errorf("%s が待っている", r.pattern)
			}
		} else {
			slotted++
			shUntil(t, r.pattern+" が待つ", func() bool { _, w := parts.reads.Count(e.ownerID); return w == 1 })
		}
		cancel()
		<-done
	}
	if slotted != 14 || unslotted != 7 {
		t.Errorf("枠を使う %d 個・使わない %d 個、一覧では 14・7", slotted, unslotted)
	}
	if len(slottedReads) != slotted || len(unslottedReads) != unslotted {
		t.Errorf("表に、もうない受け口が残っている（%d・%d）", len(slottedReads), len(unslottedReads))
	}
}

// H4：検索の 5 秒は、枠を取ってから数え始める（待っている間は、時間の枠を作らない）。
func TestReadSlotSearchWindowStartsAfterWait(t *testing.T) {
	var made atomic.Int64
	parts := &limitParts{}
	e := newAtxEnvWith(t, testServerConfig{opts: Options{limitPartsForTest: parts, searchWindowForTest: func(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
		made.Add(1)
		return testwait.NewWindow(ctx, d)
	}}})
	for range 3 {
		_, _ = parts.reads.Wait(t.Context(), e.ownerID)
	}
	res := make(chan *httptest.ResponseRecorder, 1)
	go func() { res <- call(t, e.h, http.MethodGet, e.base()+"/search?q=test", nil, e.owner, nil) }()
	shUntil(t, "待つ", func() bool { _, w := parts.reads.Count(e.ownerID); return w == 1 })
	if made.Load() != 0 {
		t.Error("待っているうちに、5 秒を数え始めた")
	}
	parts.reads.Release(e.ownerID)
	if rec := <-res; rec.Code != http.StatusOK || made.Load() != 1 {
		t.Errorf("検索 = %d・時間の枠 %d 個", rec.Code, made.Load())
	}
}

// H12：返事を受け取らない相手がいても、書き始めた時に枠が返る（書き終わりを待たない）。
func TestReadSlotReturnedWhenWritingStarts(t *testing.T) {
	parts := &limitParts{}
	e := newAtxEnvWith(t, testServerConfig{opts: Options{limitPartsForTest: parts}})
	w := &shStuckWriter{header: http.Header{}, writing: make(chan struct{}), release: make(chan struct{})}
	req := httptest.NewRequest(http.MethodGet, "/api/workspaces", nil)
	req.AddCookie(e.owner)
	done := make(chan struct{})
	go func() { defer close(done); e.h.ServeHTTP(w, req) }()
	<-w.writing
	if used, _ := parts.reads.Count(e.ownerID); used != 0 {
		t.Errorf("書いている間も枠を %d つ使っている", used)
	}
	close(w.release)
	<-done
}

// shStuckWriter は、本文を書く所で止まる返事。
type shStuckWriter struct {
	header           http.Header
	writing, release chan struct{}
	once             sync.Once
}

func (w *shStuckWriter) Header() http.Header { return w.header }
func (w *shStuckWriter) WriteHeader(int)     {}
func (w *shStuckWriter) Write(p []byte) (int, error) {
	w.once.Do(func() { close(w.writing) })
	<-w.release
	return len(p), nil
}

// H21：ログインしていない・人が替わったタブは、枠を使わずに断る（枠が埋まっていても待たない）。
func TestSlotsNotUsedBeforeUserCheck(t *testing.T) {
	parts := &limitParts{}
	e := newAtxEnvWith(t, testServerConfig{opts: Options{limitPartsForTest: parts}})
	for range 3 {
		_, _ = parts.reads.Wait(t.Context(), e.ownerID)
	}
	for range 10 {
		parts.sends.Try(e.ownerID)
	}
	upload := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png"
	for _, c := range []struct {
		name   string
		cookie *http.Cookie
		header map[string]string
		code   int
	}{{"ログインしていない", nil, nil, 401}, {"人が替わった", e.owner, expectHeader(e.ownerID + 1), 409}} {
		if rec := call(t, e.h, http.MethodGet, "/api/workspaces", nil, c.cookie, c.header); rec.Code != c.code {
			t.Errorf("%s：読み = %d", c.name, rec.Code)
		}
		if rec := call(t, e.h, http.MethodPost, upload, "x", c.cookie, c.header); rec.Code != c.code {
			t.Errorf("%s：アップロード = %d", c.name, rec.Code)
		}
	}
}

// H22：本文を付けた GET は、去ってもサーバーが気づかない。番が来たら進んで終わり、枠は返る。
func TestReadSlotGetWithBody(t *testing.T) {
	e := newShEnv(t, 0, false)
	used, _ := e.fillReads(t, shReadState{"S3", 3, 0})
	c := e.do(t, e.owner, http.MethodGet, e.base()+"/search?q=test", strings.NewReader("abc"), 3, nil)
	e.wantReads(t, e.ownerID, 3, 1)
	c.free()
	c.cancel()
	c.wait(t, "去った GET", 0)
	e.wantReads(t, e.ownerID, 3, 1) // 画面はもういないが、列に残っている
	used[0].free()
	select {
	case <-c.at: // 番が来て、ふつうの読みとして進んだ
	case <-testwait.After():
		t.Fatal("去った GET の番が来ない")
	}
	for _, u := range used {
		u.free()
	}
	e.noIdle(t)
}

// shutdown は、サーバーを止め始める。新しいつなぎを受けなくなった（もう止め始めている）のを見てから戻る。done は、止まり終わるまで待つ。
func (e shEnv) shutdown(t *testing.T) (done func()) {
	t.Helper()
	down := make(chan error, 1)
	go func() { down <- e.srv.Config.Shutdown(testwait.Context(t)) }()
	shUntil(t, "止め始める", func() bool {
		conn, err := net.Dial("tcp", e.srv.Listener.Addr().String())
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	})
	return func() {
		t.Helper()
		if err := <-down; err != nil {
			t.Errorf("止められない: %v", err)
		}
	}
}

// r10・u18：サーバーを止めるとき、進んでいるもの・待っているものは、終わりまで進む。
func TestSlotsShutdown(t *testing.T) {
	for i, s := range shReadStates {
		sends := []int{0, 9, 10, 1}[i]
		t.Run(fmt.Sprintf("r10・u18/%s・U%d", s.name, sends), func(t *testing.T) {
			e := newShEnv(t, 0, false)
			used, waiting := e.fillReads(t, s)
			var ups []*shCall
			for range sends {
				c := e.send1(t, e.owner, "png", nil)
				c.arrived(t, "アップロード")
				ups = append(ups, c)
			}
			e.wantSends(t, sends)
			done := e.shutdown(t)
			shFinish(t, append(used, waiting...)...)
			for _, c := range ups {
				c.free()
				c.wait(t, "アップロード", http.StatusCreated)
			}
			done()
			e.noIdle(t)
		})
	}
}

// H6・u16 の一部：USER_LIMITS=off なら、枠を作らない。
func TestSlotsOff(t *testing.T) {
	e := newShEnv(t, 0, true)
	if e.parts.reads != nil || e.parts.sends != nil {
		t.Fatal("枠がある")
	}
	var calls []*shCall
	for range 5 {
		c := e.read(t, e.owner)
		c.arrived(t, "読み")
		calls = append(calls, c)
	}
	shFinish(t, calls...)
	var sends []*shCall
	for range 12 {
		sends = append(sends, e.send1(t, e.owner, "png", nil))
	}
	for _, c := range sends {
		c.arrived(t, "アップロード")
	}
	for _, c := range sends {
		c.free()
		c.wait(t, "アップロード", http.StatusCreated)
	}
	// 本文を待つ時間は、外れない。
	e = newShEnv(t, 300*time.Millisecond, true)
	shSilent(t, e, "枠を外した時に黙る", http.MethodPost, "/api/me/profile", "", e.owner)
}

// ---- 送りの枠

// shBody は、頭だけ送って止まる本文。放すと残りを送る。
type shBody struct {
	hold *shHold
	head io.Reader
	rest io.Reader
	once sync.Once
}

func (b *shBody) Read(p []byte) (int, error) {
	if n, err := b.head.Read(p); err == nil {
		return n, nil
	}
	b.once.Do(func() { close(b.hold.at) })
	select {
	case <-b.hold.gone:
		return 0, context.Canceled
	case <-b.hold.release:
	}
	select {
	case <-b.hold.gone: // 去ったあとに放しても、残りは送らない
		return 0, context.Canceled
	default:
	}
	return b.rest.Read(p)
}

// shHead は、止まる前に送る量。Go の送る側は 4KB たまるまで送らないので、それより多くする（すぐサーバーに着くように）。shSize は全体。
const shHead, shSize = 8000, 10000

// send1 は、アップロードを 1 つ送り、本文の途中で止める。kind は png・mp4・avatar。
func (e shEnv) send1(t *testing.T, c *http.Cookie, kind string, data []byte) *shCall {
	t.Helper()
	return e.sendTo(t, c, e.cid, kind, data, "")
}

func (e shEnv) sendTo(t *testing.T, c *http.Cookie, conv int64, kind string, data []byte, extra string) *shCall {
	t.Helper()
	if data == nil {
		data = map[string][]byte{"png": atxPNGPadded(shSize), "mp4": atxMP4(shSize), "avatar": atxPNGPadded(shSize)}[kind]
	}
	path := e.base() + "/conversations/" + itoa(conv) + "/attachments?name=a." + kind + extra
	if kind == "avatar" {
		path = "/api/me/avatar-uploads"
	}
	hold := newShHold()
	return e.do(t, c, http.MethodPost, path, &shBody{hold: hold, head: bytes.NewReader(data[:shHead]), rest: bytes.NewReader(data[shHead:])}, int64(len(data)), hold)
}

func shWantCode(t *testing.T, what string, c *shCall, status int, code string) {
	t.Helper()
	c.wait(t, what, status)
	var b errorResponse
	if json.Unmarshal(c.body, &b) != nil || b.Code != code {
		t.Fatalf("%s の返事 = %s、ほしいのは %s", what, c.body, code)
	}
}

func (e shEnv) rows(t *testing.T) int {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM attachments WHERE uploader_id = $1`, e.ownerID)
}

func TestSendSlotMatrix(t *testing.T) {
	for _, s := range []struct {
		name string
		used int
	}{{"U0", 0}, {"U9", 9}, {"U10", 10}} {
		// 送っているものの最後の 1 つが、場面の主役。
		each := func(name, kind string, f func(t *testing.T, e shEnv, last *shCall)) {
			t.Run(name+"/"+s.name+"/"+kind, func(t *testing.T) {
				e := newShEnv(t, 0, false)
				var last *shCall
				var all []*shCall
				for i := range s.used {
					k := "png"
					if i == s.used-1 && kind != "" {
						k = kind
					}
					last = e.send1(t, e.owner, k, nil)
					last.arrived(t, "送っているもの")
					e.wantSends(t, i+1)
					all = append(all, last)
				}
				f(t, e, last)
				if t.Failed() {
					return
				}
				for _, c := range all {
					c.free()
				}
				e.noIdle(t)
			})
		}
		full := s.used == 10
		newOne := func(name, kind string) {
			each(name, "", func(t *testing.T, e shEnv, _ *shCall) {
				c := e.send1(t, e.owner, kind, nil)
				if full {
					c.free()
					shWantCode(t, "11 個目", c, http.StatusTooManyRequests, codeTooManyUploads)
					if n := e.rows(t); n != 0 {
						t.Errorf("断ったのに行が %d つ", n)
					}
					return
				}
				c.arrived(t, "新しいアップロード")
				e.wantSends(t, s.used+1)
				c.free()
				c.wait(t, "新しいアップロード", http.StatusCreated)
			})
		}
		newOne("u1", "png")
		newOne("u1動画", "mp4")
		newOne("u10", "avatar")
		each("u2", "", func(t *testing.T, e shEnv, _ *shCall) {
			// 受けたものは置き場で止めておく（断るほうが返事をするまで、枠が空かないように）。
			release := make(chan struct{})
			let := sync.OnceFunc(func() { close(release) })
			defer let()
			e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { <-release } })
			calls := []*shCall{e.send1(t, e.owner, "png", nil), e.send1(t, e.owner, "png", nil)}
			e.wantSends(t, min(10, s.used+2))
			for _, c := range calls {
				c.free()
			}
			denied := max(0, s.used+2-10)
			shUntil(t, "断るほうの返事", func() bool {
				n := 0
				for _, c := range calls {
					select {
					case <-c.done:
						n++
					default:
					}
				}
				return n == denied
			})
			let()
			got := map[int]int{}
			for _, c := range calls {
				<-c.done
				got[c.code]++
			}
			if got[429] != denied || got[201] != 2-denied {
				t.Errorf("結果 = %v、ほしいのは断り %d", got, denied)
			}
			e.store.Change(func(m *storage.Memory) { m.BeforePut = nil })
		})
		each("u7", "", func(t *testing.T, e shEnv, _ *shCall) {
			p := e.member(t)
			c := e.send1(t, p.c, "png", nil)
			c.arrived(t, "別の人")
			c.free()
			c.wait(t, "別の人", http.StatusCreated)
			e.wantSends(t, s.used)
		})
		each("u8", "", func(t *testing.T, e shEnv, _ *shCall) {
			for path, code := range map[string]int{
				e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png":                     422,
				e.base() + "/conversations/" + missingValues["conversationID"] + "/attachments?name=a.png": 404,
				"/api/me/avatar-uploads": 415,
			} {
				e.do(t, e.owner, http.MethodPost, path, http.NoBody, 0, nil).wait(t, "空の呼び出し "+path, code)
			}
			e.wantSends(t, s.used)
		})
		each("u9", "", func(t *testing.T, e shEnv, _ *shCall) {
			path := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.png"
			for range 200 - s.used {
				if rec := call(t, e.h, http.MethodPost, path, nil, e.owner, nil); rec.Code != 422 {
					t.Fatalf("空の呼び出し = %d", rec.Code)
				}
			}
			c := e.send1(t, e.owner, "png", nil)
			c.free()
			shWantCode(t, "回数も使い切ったあと", c, http.StatusTooManyRequests, codeRateLimited)
			e.wantSends(t, s.used)
		})
		each("u11前", "", func(t *testing.T, e shEnv, _ *shCall) {
			key := wsKey(t)
			e.do(t, e.owner, http.MethodPost, "/api/attachment-uploads/"+key+"/cancel", http.NoBody, 0, nil).wait(t, "取り消し", 204)
			c := e.sendTo(t, e.owner, e.cid, "png", nil, "&key="+key)
			c.free()
			if full {
				shWantCode(t, "取り消したアップロード", c, 429, codeTooManyUploads)
				return
			}
			c.wait(t, "取り消したアップロード", 404)
			e.wantSends(t, s.used)
		})
		if s.used == 0 {
			continue
		}
		for _, kind := range []string{"png", "mp4", "avatar"} {
			ends := func(name string, code int, act func(t *testing.T, e shEnv, last *shCall)) {
				each(name, kind, func(t *testing.T, e shEnv, last *shCall) {
					act(t, e, last)
					last.free()
					last.wait(t, "終わり", code)
					e.wantSends(t, s.used-1)
					// 次は受ける。
					c := e.send1(t, e.owner, "png", nil)
					c.arrived(t, "次のアップロード")
					c.free()
					c.wait(t, "次のアップロード", 201)
				})
			}
			ends("u3", 201, func(*testing.T, shEnv, *shCall) {})
			ends("u4", 0, func(_ *testing.T, _ shEnv, last *shCall) { last.cancel() })
			ends("u13", 201, func(t *testing.T, e shEnv, _ *shCall) {
				if rec := call(t, e.h, http.MethodPost, "/api/logout", nil, e.owner, nil); rec.Code != 204 {
					t.Fatal(rec.Code)
				}
				// 次のアップロードのために、同じ札を戻す。
				e.relogin(t)
			})
			each("u6", kind, func(t *testing.T, e shEnv, last *shCall) {
				e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { panic(http.ErrAbortHandler) } })
				last.free()
				last.wait(t, "panic", 0)
				e.store.Change(func(m *storage.Memory) { m.BeforePut = nil })
				e.wantSends(t, s.used-1)
			})
			each("u14", kind, func(t *testing.T, e shEnv, last *shCall) {
				e.store.Change(func(m *storage.Memory) { m.FailPut = true })
				last.free()
				last.wait(t, "置き場の失敗", 500)
				e.store.Change(func(m *storage.Memory) { m.FailPut = false })
				e.wantSends(t, s.used-1)
				if n := e.rows(t) + e.count(t, `SELECT count(*) FROM avatar_uploads WHERE user_id = $1`, e.ownerID); n != 0 {
					t.Errorf("行が %d つ残った", n)
				}
			})
			each("u15", kind, func(t *testing.T, e shEnv, last *shCall) {
				at, release := make(chan struct{}), make(chan struct{})
				e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { close(at); <-release } })
				last.free()
				<-at
				last.cancel()
				<-last.done
				e.wantSends(t, s.used) // 画面はあきらめたが、サーバーはまだ終えていない
				e.store.Change(func(m *storage.Memory) { m.BeforePut = nil })
				close(release)
				e.wantSends(t, s.used-1)
			})
			each("u17・a5", kind, func(t *testing.T, e shEnv, last *shCall) {
				logs := testlog.Capture(t)
				// 一時ファイルは、本文の頭が届いたらすぐに作る。だから、失敗を仕掛けてから送り直す。
				last.free()
				last.wait(t, "場所を空ける", 201)
				rows := e.rows(t)
				shNoTemp(t)
				last = e.send1(t, e.owner, kind, nil)
				last.free()
				last.wait(t, "一時ファイルを作れない", 500)
				e.wantSends(t, s.used-1)
				if n := len(logs.AtLevel(slog.LevelError)); n != 1 {
					t.Errorf("Error の記録 = %d 個\n%s", n, logs.Dump())
				}
				if n := e.rows(t); n != rows {
					t.Errorf("行が %d から %d に変わった", rows, n)
				}
			})
		}
		each("u11途中", "", func(t *testing.T, e shEnv, last *shCall) {
			for _, after := range []bool{false, true} { // 行を入れる前・入れたあと
				last.free()
				last.wait(t, "場所を空ける", 201)
				key := wsKey(t)
				last = e.sendTo(t, e.owner, e.cid, "png", nil, "&key="+key)
				last.arrived(t, "取り消されるもの")
				cancel := func() {
					if rec := call(t, e.h, http.MethodPost, "/api/attachment-uploads/"+key+"/cancel", nil, e.owner, nil); rec.Code != 204 {
						t.Errorf("取り消し = %d", rec.Code)
					}
				}
				if after {
					e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { cancel() } })
				} else {
					cancel()
				}
				last.free()
				last.wait(t, "取り消されたアップロード", 404)
				e.store.Change(func(m *storage.Memory) { m.BeforePut = nil })
				e.wantSends(t, s.used-1)
				if !after {
					last = e.send1(t, e.owner, "png", nil)
				}
			}
		})
	}
}

// relogin は、ログアウトで消した札の行を、同じ札で戻す（テストの中で、同じ Cookie を使い続けるため）。
func (e shEnv) relogin(t *testing.T) {
	t.Helper()
	e.exec(t, `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (encode(sha256(convert_to($1, 'UTF8')), 'hex'), $2, now() + interval '20 days')`, e.owner.Value, e.ownerID)
}

// shNoTemp は、一時ファイルを作れないようにする（置き場を、ないフォルダーにする）。
func shNoTemp(t *testing.T) { shTempDir(t, t.TempDir()+"/nai") }

func shTempDir(t *testing.T, dir string) {
	t.Helper()
	for _, k := range []string{"TMPDIR", "TMP", "TEMP"} { // Linux は TMPDIR、Windows は TMP
		t.Setenv(k, dir)
	}
}

// u12：送っている途中の、キック・会話の削除（行を入れる前・入れたあと）。
func TestSendSlotKickAndDelete(t *testing.T) {
	for _, c := range []struct {
		name  string
		after bool
		kick  bool
		code  int
	}{
		{"行を入れる前にキック", false, true, 404}, {"行を入れる前に削除", false, false, 404},
		{"行を入れたあとにキック", true, true, 201}, {"行を入れたあとに削除", true, false, 404},
	} {
		for _, others := range []int{8, 9} { // ほかに送っているもの（自分を入れて U9・U10）
			t.Run(fmt.Sprintf("u12/U%d %s", others+1, c.name), func(t *testing.T) {
				e := newShEnv(t, 0, false)
				p := e.member(t)
				conv := e.channel(t, false, p)
				for range others {
					e.parts.sends.Try(p.id)
				}
				call1 := e.sendTo(t, p.c, conv, "png", nil, "")
				call1.arrived(t, "アップロード")
				act := func() {
					if c.kick {
						e.kick(t, p)
						return
					}
					rec := call(t, e.h, http.MethodPost, e.base()+"/conversations/"+itoa(conv)+"/delete", map[string]string{"client_key": wsKey(t)}, e.owner, nil)
					if rec.Code >= 300 {
						t.Errorf("削除 = %d %s", rec.Code, rec.Body.String())
					}
				}
				if c.after {
					e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { act() } })
				} else {
					act()
				}
				call1.free()
				<-call1.done
				if call1.code != c.code && !(c.code == 404 && call1.code == 410) {
					t.Errorf("返事 = %d（%s）、ほしいのは %d", call1.code, call1.body, c.code)
				}
				shUntil(t, "枠が返る", func() bool { u, _ := e.parts.sends.Count(p.id); return u == others })
				for range others {
					e.parts.sends.Release(p.id)
				}
				e.noIdle(t)
			})
		}
	}
}

// u5・b2：送っている途中で黙ると、見切って枠を返す（本物のつなぎと、残りの時間を縮めた受け口で）。
func TestSendSlotGivenUp(t *testing.T) {
	for _, others := range []int{8, 9} { // ほかに送っているもの（自分を入れて U9・U10）
		for _, kind := range []string{"png", "mp4", "avatar"} {
			t.Run(fmt.Sprintf("u5/U%d/%s", others+1, kind), func(t *testing.T) {
				e := newShEnv(t, 300*time.Millisecond, false)
				for range others {
					e.parts.sends.Try(e.ownerID)
				}
				// 放さなくても、見切られて終わる（返事が届くか、つなぎが切れるかは、どちらもある）。
				<-e.send1(t, e.owner, kind, nil).done
				e.wantSends(t, others)
				if n := e.rows(t) + e.avatarRows(t); n != 0 {
					t.Errorf("行が %d つ残った", n)
				}
				if used, _ := e.parts.imageTurn.Count(); used != 0 {
					t.Error("確かめの順番を持ったまま")
				}
			})
		}
	}
}

// u16：断るアップロードの本文が 100MB あっても、読み捨ててから 429 が届く。
func TestSendSlotDrainsBigBody(t *testing.T) {
	e := newShEnv(t, 0, false)
	for range 10 {
		e.parts.sends.Try(e.ownerID)
	}
	for path, size := range map[string]int64{
		e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a.mp4": media.MaxVideoBytes,
		"/api/me/avatar-uploads": media.MaxAvatarBytes,
	} {
		shWantCode(t, "断るもの", e.do(t, e.owner, http.MethodPost, path, &atxZeros{n: size}, size, nil), 429, codeTooManyUploads)
		// 通信の部品によっては、読み捨てなくても 429 が届いてしまうので、最後まで読んだことも直に見る。
		body := &endlessBody{cap: size}
		req := httptest.NewRequest(http.MethodPost, path, body)
		req.ContentLength = size
		req.AddCookie(e.owner)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		if rec.Code != http.StatusTooManyRequests || body.n.Load() < size {
			t.Errorf("%s = %d・読んだ量 %d、ほしいのは 429・%d", path, rec.Code, body.n.Load(), size)
		}
	}
}

// H31：長さを書かずに分けて送る、空の本文も、枠を使う。
func TestSendSlotChunkedEmpty(t *testing.T) {
	e := newShEnv(t, 0, false)
	for range 10 {
		e.parts.sends.Try(e.ownerID)
	}
	c := e.do(t, e.owner, http.MethodPost, "/api/me/avatar-uploads", io.MultiReader(strings.NewReader("")), -1, nil)
	shWantCode(t, "分けて送る空の本文", c, 429, codeTooManyUploads)
}

// H7：どの終わり方でも、一時ファイルが残らない。
func TestUploadLeavesNoTempFiles(t *testing.T) {
	dir := t.TempDir()
	e := newShEnv(t, 0, false)
	shTempDir(t, dir)
	broken := append(append([]byte{}, atxPNG(8, 8)[:40]...), make([]byte, shSize)...)
	for _, kind := range []string{"png", "mp4", "avatar"} {
		unreadable := map[string]int{"png": 422, "mp4": 422, "avatar": 415}[kind]
		tooBig := map[string][]byte{"png": atxPNGPadded(media.MaxImageBytes + 1), "mp4": atxMP4(media.MaxVideoBytes + 1), "avatar": atxPNGPadded(media.MaxAvatarBytes + 1)}[kind]
		for _, c := range []struct {
			name string
			data []byte
			act  func(c *shCall)
			code int
		}{
			{"成功", nil, func(*shCall) {}, 201},
			{"壊れた画像", broken, func(*shCall) {}, unreadable},
			{"大きすぎる", tooBig, func(*shCall) {}, 413},
			{"去った", nil, func(c *shCall) { c.cancel() }, 0},
			{"置き場の失敗", nil, func(*shCall) { e.store.Change(func(m *storage.Memory) { m.FailPut = true }) }, 500},
			{"panic", nil, func(*shCall) {
				e.store.Change(func(m *storage.Memory) { m.BeforePut = func(string) { panic(http.ErrAbortHandler) } })
			}, 0},
		} {
			call1 := e.send1(t, e.owner, kind, c.data)
			call1.arrived(t, "アップロード")
			c.act(call1)
			call1.free()
			<-call1.done
			e.noIdle(t)
			e.store.Change(func(m *storage.Memory) { m.FailPut, m.BeforePut = false, nil })
			if call1.code != c.code {
				t.Errorf("%s・%s = %d（%s）", kind, c.name, call1.code, call1.body)
			}
			if list, err := os.ReadDir(dir); err != nil || len(list) != 0 {
				t.Errorf("%s・%s：一時ファイルが %d 個残った（%v）", kind, c.name, len(list), err)
			}
		}
	}
}

// H9：大きさちょうどは通り、1 バイト多いと 413（0 バイトは、TestSendSlotMatrix の u8 が見る）。
func TestUploadSizeEdges(t *testing.T) {
	e := newShEnv(t, 0, false)
	att := e.base() + "/conversations/" + itoa(e.cid) + "/attachments?name=a"
	mp4 := func(n int64) io.Reader {
		return io.MultiReader(bytes.NewReader(atxMP4Head), &atxZeros{n: n - int64(len(atxMP4Head))})
	}
	png := func(n int64) io.Reader { return bytes.NewReader(atxPNGPadded(int(n))) }
	for _, c := range []struct {
		name, path string
		body       func(int64) io.Reader
		limit      int64
		code       string
	}{
		{"画像", att, png, media.MaxImageBytes, codeAttachmentTooLarge},
		{"動画", att, mp4, media.MaxVideoBytes, codeAttachmentTooLarge},
		{"アバター", "/api/me/avatar-uploads", png, media.MaxAvatarBytes, codeAvatarTooLarge},
	} {
		e.do(t, e.owner, http.MethodPost, c.path, c.body(c.limit), c.limit, nil).wait(t, c.name+" ちょうど", 201)
		shWantCode(t, c.name+" ＋1", e.do(t, e.owner, http.MethodPost, c.path, c.body(c.limit+1), c.limit+1, nil), 413, c.code)
	}
}
