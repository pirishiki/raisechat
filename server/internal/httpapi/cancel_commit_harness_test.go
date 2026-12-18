package httpapi

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/realtime"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// L-47・Q-282・Q-283：「呼び出しを通したテスト」の道具（DB 設計書 5.1「段階 × 起きたこと」の表を、1 マス 1 本で確かめる）。
// 根拠は、DB 設計書 5.1 と機能定義書 2.5 だけ。作りの中身は見ない。
//
// 打ち切りの作り方：呼び出しの札（context）に「見張り（cxProbe）」の値を入れておく。DB へ送る SQL を見る pgx の QueryTracer（cxTracer）が、
// 送ろうとしている文（TraceQueryStart）・終わった文（TraceQueryEnd）の番号を数え、狙った番号の瞬間に、見張りの中の関数を呼ぶ。
// その関数が、呼び出しの札を打ち切る（cancel）・DB のつなぎを切る（pg_terminate_backend）・札が切れるまで止まる、のどれかをする。
// 打ち切る関数は札の「値」として入っているので、確定が使う「打ち切られない札」（WithoutCancel の子）からも取り出せる。
// 段階の番号（文の並びの中の位置）は、同じ操作を 1 回、何もせずに動かして（dry run）、送った文の並びから決める。
// 文の中身（INSERT の名前など）には頼らない：「begin」「commit」の文と、その前後の位置だけで決める。
//
// 時間は待たない：確定の期限 15 秒は、db.WithCommitWindowForTests で縮める（待つのは、縮めた期限が切れるまでと、見切り＝合否に使わない）。

// 文の中身に関係なく、位置で段階を決めるための印。
type cxProbeKey struct{}
type cxIdxKey struct{}

// cxProbe は、1 つの呼び出しの SQL を見張る値。
type cxProbe struct {
	mu      sync.Mutex
	stmts   []string
	cancel  context.CancelFunc
	shrink  bool // 確定の期限 15 秒を縮める（db.WithCommitWindowForTests）
	onStart func(idx int, sql string, ctx context.Context, conn *pgx.Conn)
	onEnd   func(idx int, sql string)
}

// seq は、今までに送った文の並びのコピー。
func (p *cxProbe) seq() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.stmts...)
}

// cxTracer は、pgx の QueryTracer。札に cxProbe が入っているときだけ働く（ほかの呼び出し・前準備の SQL は見ない）。
type cxTracer struct{}

func (cxTracer) TraceQueryStart(ctx context.Context, conn *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	p, ok := ctx.Value(cxProbeKey{}).(*cxProbe)
	if !ok {
		return ctx
	}
	p.mu.Lock()
	idx := len(p.stmts)
	p.stmts = append(p.stmts, data.SQL)
	fn := p.onStart
	p.mu.Unlock()
	if fn != nil {
		fn(idx, data.SQL, ctx, conn)
	}
	return context.WithValue(ctx, cxIdxKey{}, idx)
}

func (cxTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	p, ok := ctx.Value(cxProbeKey{}).(*cxProbe)
	if !ok {
		return
	}
	idx, ok := ctx.Value(cxIdxKey{}).(int)
	if !ok {
		return
	}
	p.mu.Lock()
	fn := p.onEnd
	sql := ""
	if idx < len(p.stmts) {
		sql = p.stmts[idx]
	}
	p.mu.Unlock()
	if fn != nil {
		fn(idx, sql)
	}
}

// pgx の Batch（いくつかの文を 1 回で送る。L-65）も、1 つの文として数える（BatchTracer）。
// 始まり（TraceBatchStart）を「送ろうとしている」、終わり（TraceBatchEnd＝答えを全部読み終えて閉じた瞬間）を「終わった」とする。
// 数えないと、Batch のあとに確定が来る処理で「確定の前の最後の文」を取りちがえ、打ち切りの瞬間がずれる。
var _ pgx.BatchTracer = cxTracer{}

func (t cxTracer) TraceBatchStart(ctx context.Context, conn *pgx.Conn, data pgx.TraceBatchStartData) context.Context {
	label := fmt.Sprintf("BATCH(%d)", data.Batch.Len())
	if data.Batch.Len() > 0 {
		label += ": " + data.Batch.QueuedQueries[0].SQL
	}
	return t.TraceQueryStart(ctx, conn, pgx.TraceQueryStartData{SQL: label})
}

func (cxTracer) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}

func (t cxTracer) TraceBatchEnd(ctx context.Context, conn *pgx.Conn, data pgx.TraceBatchEndData) {
	t.TraceQueryEnd(ctx, conn, pgx.TraceQueryEndData{Err: data.Err})
}

// ---------------------------------------------------------------------------------------------
// 文の並びの形（どの位置が begin・commit・最後か）
// ---------------------------------------------------------------------------------------------

// cxShape は、1 回の呼び出しが送った文の並びと、その中の目印の位置。
type cxShape struct {
	seq     []string
	begin   int   // 最初の begin の位置（なければ -1）
	commits []int // commit の位置（全部）
	last    int   // 最後の文の位置
}

func cxShapeOf(seq []string) cxShape {
	s := cxShape{begin: -1, last: len(seq) - 1, seq: seq}
	for i, q := range seq {
		l := strings.ToLower(strings.TrimSpace(q))
		switch {
		case s.begin < 0 && strings.HasPrefix(l, "begin"):
			s.begin = i
		case l == "commit":
			s.commits = append(s.commits, i)
		}
	}
	return s
}

func (s cxShape) hasTx() bool { return s.begin >= 0 && len(s.commits) > 0 }

// write は、書きこみを確定させる文の位置：tx があれば最初の commit、なければ（1 文だけの書きこみ）最後の文。
func (s cxShape) write() int {
	if s.hasTx() {
		return s.commits[0]
	}
	return s.last
}

// ---------------------------------------------------------------------------------------------
// 環境と、1 回の呼び出し
// ---------------------------------------------------------------------------------------------

// cxEnv は、見張りつきの受け口・DB のつなぎ・記録の取り出し。
type cxEnv struct {
	memEnv
	admin *pgxpool.Pool // つなぎを切る・確かめるための、別のつなぎ（サーバーの束とは別）
	log   *testlog.Log
}

func newCxEnv(t *testing.T) cxEnv {
	t.Helper()
	return newCxEnvCfg(t, testServerConfig{})
}

// newCxEnvCfg は、組み立ての違い（止まった Redis など）を渡せる newCxEnv。見張り（tracer）は、いつも付ける。
func newCxEnvCfg(t *testing.T, cfg testServerConfig) cxEnv {
	t.Helper()
	cfg.tracer = cxTracer{}
	e := memEnv{chnEnv: chnEnv{newRTEnvWith(t, cfg)}}.fresh(t)
	return cxEnv{memEnv: e, admin: memLockPool(t), log: testlog.Capture(t)}
}

// fresh は、新しいワークスペース（同じサーバー・同じ DB・同じ記録の取り出し）。
func (e cxEnv) fresh(t *testing.T) cxEnv {
	t.Helper()
	n := e
	n.memEnv = e.memEnv.fresh(t)
	return n
}

// shapeOf は、操作の形を知るため、新しい前準備で 1 回、何もせずに動かして、文の並びの形を返す。
func (e cxEnv) shapeOf(t *testing.T, op cxOp) cxShape {
	t.Helper()
	en := e.fresh(t)
	sh := en.dry(t, op.make(t, en))
	t.Logf("%s が送った文の並び（begin=%d・commit=%v・最後=%d）:\n  %s", op.name, sh.begin, sh.commits, sh.last, strings.Join(sh.seq, "\n  "))
	return sh
}

// terminate は、conn の DB 側のつなぎを切る（DB の本当の失敗を作る）。切れるのを待ってから返る（最大 5 秒。DB 側の待ち）。
func (e cxEnv) terminate(t *testing.T, conn *pgx.Conn) {
	t.Helper()
	pid := int32(conn.PgConn().PID())
	var ok bool
	if err := e.admin.QueryRow(context.Background(), `SELECT pg_terminate_backend($1, 5000)`, pid).Scan(&ok); err != nil {
		t.Errorf("つなぎを切れません: %v", err)
	}
}

// cxCase は、1 つの操作（呼び出し 1 つ）と、その結果の見方。
type cxCase struct {
	method, path string
	body         []byte
	ctype        string
	who          memP // 押した人（札）。c が nil なら札なし
	expectUser   bool // 「期待するユーザー」のヘッダーを付ける

	okCode    int           // 成功の番号
	state     func() string // 見える結果（確定すると変わる）
	others    []memP        // 確定すれば知らせが届くはずの「ほかの人」
	ownTab    bool          // 本人のほかのタブにも届くはずか
	lineKey   string        // 札の線（ログアウトで閉じるもの）の札の印。空なら見ない
	retryOK   func(committed bool, code int) bool
	retrySame bool // 確定済みなら、やり直しで結果（state）が変わらないこと
}

// request は、呼び出しの札 ctx つきの要求を作る。
func (c cxCase) request(ctx context.Context) *http.Request {
	var r io.Reader = http.NoBody
	if c.body != nil {
		r = bytes.NewReader(c.body)
	}
	req := httptest.NewRequestWithContext(ctx, c.method, c.path, r)
	if c.ctype != "" {
		req.Header.Set("Content-Type", c.ctype)
	}
	if c.who.c != nil {
		req.AddCookie(c.who.c)
		if c.expectUser {
			for k, v := range expectHeader(c.who.id) {
				req.Header.Set(k, v)
			}
		}
	}
	return req
}

// serve は、1 回流して、返事を返す。
func (c cxCase) serve(h http.Handler, ctx context.Context) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, c.request(ctx))
	return rec
}

// cxResult は、1 回の呼び出しの結果。
type cxResult struct {
	rec    *httptest.ResponseRecorder
	stmts  []string
	events map[string][]realtime.Event // 見張りの名前 → 届いた知らせ
	lines  map[string]*realtime.Subscriber
}

// cxWindow は、縮めた確定の期限。本物の 15 秒を待たない。
const cxWindow = 30 * time.Millisecond

// cxShorten は、確定の期限を縮めた札を返す。長さをほかのパッケージへ渡す形なので、timing_allowed_test.go に理由つきで置いてある。
func cxShorten(ctx context.Context) context.Context {
	return db.WithCommitWindowForTests(ctx, cxWindow)
}

// cxPlan は、見張りに入れる動き。nil なら何もしない。
type cxPlan func(p *cxProbe)

// exec は、c を 1 回流す。plan で打ち切りなどを仕込む。pre が true なら、呼ぶ前に打ち切る。
// 知らせは、Hub の登録（others・ownTab）で受け取って、返事が返ったあとに、たまっているものを取り出す
// （サーバーは返事を書く前に知らせを配り終める。Q-275）。
func (e cxEnv) exec(t *testing.T, c cxCase, pre bool, plan cxPlan) cxResult {
	t.Helper()
	ctx0, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := &cxProbe{cancel: cancel}
	ctx := context.WithValue(ctx0, cxProbeKey{}, p)
	if plan != nil {
		plan(p)
	}
	if p.shrink {
		ctx = cxShorten(ctx)
	}
	subs := map[string]*realtime.Subscriber{}
	for _, o := range c.others {
		name := "other-" + itoa(o.id)
		subs[name] = e.hub.Subscribe(o.id, "cx-"+name)
	}
	if c.ownTab {
		subs["own-tab"] = e.hub.Subscribe(c.who.id, "cx-own-tab")
	}
	lines := map[string]*realtime.Subscriber{}
	if c.lineKey != "" {
		lines["line"] = e.hub.Subscribe(c.who.id, c.lineKey)
	}
	defer func() {
		for _, s := range subs {
			e.hub.Unsubscribe(s)
		}
		for _, s := range lines {
			e.hub.Unsubscribe(s)
		}
	}()
	if pre {
		cancel()
	}
	e.log.Reset()
	rec := c.serve(e.h, ctx)
	res := cxResult{rec: rec, stmts: p.seq(), events: map[string][]realtime.Event{}, lines: lines}
	for name, s := range subs {
		res.events[name] = cxDrain(s)
	}
	return res
}

// cxDrain は、たまっている知らせを、待たずに全部取り出す。
func cxDrain(s *realtime.Subscriber) []realtime.Event {
	var out []realtime.Event
	for {
		select {
		case ev := <-s.Events():
			out = append(out, ev)
		default:
			return out
		}
	}
}

// ---------------------------------------------------------------------------------------------
// 段階の置き方
// ---------------------------------------------------------------------------------------------

// cancelAtStart は、idx 番目の文を送る瞬間（Start）に、呼び出しの札を打ち切る。
func cxCancelAtStart(idx int) cxPlan {
	return func(p *cxProbe) {
		p.onStart = func(i int, _ string, _ context.Context, _ *pgx.Conn) {
			if i == idx {
				p.cancel()
			}
		}
	}
}

// cxCancelAtEnd は、idx 番目の文が終わった瞬間（End）に、呼び出しの札を打ち切る。
func cxCancelAtEnd(idx int) cxPlan {
	return func(p *cxProbe) {
		p.onEnd = func(i int, _ string) {
			if i == idx {
				p.cancel()
			}
		}
	}
}

// cxKillAtStart は、idx 番目の文を送る瞬間に、DB のつなぎを切る（DB の本当の失敗）。
func (e cxEnv) killAtStart(t *testing.T, idx int) cxPlan {
	return func(p *cxProbe) {
		p.onStart = func(i int, _ string, _ context.Context, conn *pgx.Conn) {
			if i == idx {
				e.terminate(t, conn)
			}
		}
	}
}

// cxBlockUntilDone は、idx 番目の文の Start で、その文の札（期限つき）が切れるまで止まる。
// 縮めた確定の期限が切れるのを待つため。見切りは testwait（合否には使わない）。gone が true なら、止まる前に呼び出しの札も打ち切る。
func cxBlockAtStart(idx int, gone bool) cxPlan {
	return func(p *cxProbe) {
		p.onStart = func(i int, _ string, ctx context.Context, _ *pgx.Conn) {
			if i != idx {
				return
			}
			if gone {
				p.cancel()
			}
			select {
			case <-ctx.Done():
			case <-testwait.After(): // 見切り（合否ではない）
			}
		}
	}
}

// dry は、何もせずに 1 回動かして、送った文の並びの形を返す（成功することも確かめる）。
func (e cxEnv) dry(t *testing.T, c cxCase) cxShape {
	t.Helper()
	res := e.exec(t, c, false, nil)
	if res.rec.Code != c.okCode {
		t.Fatalf("前準備（何もせずに 1 回）の返事 = %d（%s）、ほしいのは %d", res.rec.Code, res.rec.Body.String(), c.okCode)
	}
	return cxShapeOf(res.stmts)
}

// ---------------------------------------------------------------------------------------------
// 記録の確かめ
// ---------------------------------------------------------------------------------------------

const cxMsgCancelled = "呼び出しが途中で打ち切られました"

// cxLogs は、記録の数。
type cxLogs struct{ info, warn, errs int }

func (e cxEnv) logs() cxLogs {
	return cxLogs{
		info: len(e.log.Find(slog.LevelInfo, cxMsgCancelled)),
		warn: len(e.log.AtLevel(slog.LevelWarn)),
		errs: len(e.log.AtLevel(slog.LevelError)),
	}
}

// wantGone は、打ち切りで 499 になった呼び出しの記録：Info が 1 つ（method・path・status 付き）、Warn・Error はなし。
func (e cxEnv) wantGone(t *testing.T, label string) {
	t.Helper()
	got := e.log.Find(slog.LevelInfo, cxMsgCancelled)
	if len(got) != 1 {
		t.Errorf("%s：打ち切りの Info = %d 件、ほしいのは 1 件\n%s", label, len(got), e.log.Dump())
	} else {
		a := got[0].Attrs
		if a["method"] == "" || a["path"] == "" || a["status"] == "" {
			t.Errorf("%s：Info の属性（method・path・status）が足りません: %v", label, a)
		}
	}
	if n := len(e.log.AtLevel(slog.LevelWarn)) + len(e.log.AtLevel(slog.LevelError)); n != 0 {
		t.Errorf("%s：相手が去っただけなのに Warn・Error が %d 件\n%s", label, n, e.log.Dump())
	}
}

// wantNoFailure は、Warn・Error が 1 つもないこと（成功した呼び出し）。
func (e cxEnv) wantNoFailure(t *testing.T, label string) {
	t.Helper()
	if n := len(e.log.AtLevel(slog.LevelWarn)) + len(e.log.AtLevel(slog.LevelError)); n != 0 {
		t.Errorf("%s：成功したのに Warn・Error が %d 件\n%s", label, n, e.log.Dump())
	}
}

// wantError は、Error が 1 件以上あること（本当の失敗は、相手がいなくても記録する）。
func (e cxEnv) wantError(t *testing.T, label string) {
	t.Helper()
	if len(e.log.AtLevel(slog.LevelError)) == 0 {
		t.Errorf("%s：Error の記録がありません\n%s", label, e.log.Dump())
	}
}
