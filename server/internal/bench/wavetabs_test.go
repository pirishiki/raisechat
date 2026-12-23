package bench

// 確かめる決まり：DB 設計書 7.7「L-70 つなぎ」の表 I（タブ 1 つの配り方）・表 L（`waveTabs` の作り方と片づけ）と、
// 「表 2：S2 の片づけの道」（P-normal〜P-recancel。表 L のとおり、タブ＝screenTab・線＝ScreenLine と読みかえる）。
//
//   - 表 I の各マス（知らせの種類 × どの部品が何を打つか）／未読の行の分け方／measure の前の返事は数えない
//   - 既読の送信（1 人の最初のタブだけ・送り終わりで未読がもう 1 回）／打ち直しでやめた読みは失敗にしない
//   - ready（hello・静かな時間・cap・崩れた線・準備の失敗）／seen・expect（K9）／どの HTTP にも期限 20 秒（K10）
//   - 表 2 の P-normal・P-dial1・P-dialN・P-parent・P-close5・P-twice・P-slow・P-limit・P-recancel（P-newtab は起きないので除く）
//
// 時間では待たない。線（Dial）・HTTP（Do）・時計（Now）・眠り（Sleep）・乱数（Rand）・待ち（AfterFunc）は偽物を渡す。
// 待つ所はチャンネルと testwait.After だけ。
//
// 【ready の速い確かめ方】ready の「静かな時間 quietFor（1.5 秒）」と「見る間隔 0.05 秒」は、本体の待ちが要る所。
// 偽の Sleep は「渡された長さだけ偽の時計を進めて、すぐ true を返す」ので、ready が Now と Sleep（waveDeps）で時間を測るなら、
// 本物の時間を待たずに終わる。cap を短くする（quietFor より短い 1 秒・全員 hello でない 0.1 秒）と、エラーになる道も速く確かめられる。
// ready が本物の時計で測る作りなら、このテストは数秒かかるが、合否は変わらない（問い 13）。
//
// 【線・タブの中身の取り出し口（問い 1）】waveTabs の中の数（行ごとの Tally・打ち切った数・やめた数）の取り出し口は、設計書に名前がない。
// このファイルの「取り出し口」の 4 つの関数（wtTallyOf・wtAbortedOf・wtRestartsOf・wtFetchesOf）だけに集め、名前が違えばここだけ直す。
// 行の名前は 設計書 K5 の文字（「未読（知らせ起点）」など）。runWatch の行の名前も同じ文字と読んだ。
//
// 【読みとった前提。問い番号は報告の「問い」に対応】
//   - 問い 14：measure(start, warm) の温まりは、このファイルでは 0（start 以後の返事を数える）。S2・S7・S8 は warmup（5 秒）を渡す。
//   - 問い 15：形が読めない返事（200 で本文が JSON でない）は、「失敗」に数える（status はそのまま）と読んだ。
//   - 問い 16：openWaveTabs が返すエラーは、Dial のエラーを %w で包む（errors.Is で見つかる）。
//   - 問い 17：waveDeps.AfterFunc は、線（ScreenLine）の hello・無音の待ちに使う。偽は「鳴らない待ち」を返す。
//   - 問い 18：P-limit の打ち切り数は、読み 1 回ごとに 1：未読 1・会話の列 1・ワークスペース 1・一覧 1・名簿 1＝5。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// rwSumRow は、行 row の、1 秒ごとの様子の合計。
func rwSumRow(tl []WatchSecond, row string) (started, ok, failed int) {
	for _, s := range tl {
		if s.Row == row {
			started += s.Started
			ok += s.OK
			failed += s.Failed
		}
	}
	return
}

// ---- 行の名前（設計書 K5） ----

const (
	wtRowUnread     = "未読（知らせ起点）"
	wtRowUnreadRead = "未読（既読起点）"
	wtRowPane       = "会話の列"
	wtRowWS         = "ワークスペース"
	wtRowList       = "ワークスペース一覧"
	wtRowRoster     = "名簿"
	wtRowRead       = "既読の送信"
)

// ---- 取り出し口（問い 1。名前が違えばここだけ直す） ----

func wtTallyOf(w *waveTabs, row string) Summary { return w.rows.Load().t[row].Summary() }
func wtAbortedOf(w *waveTabs) int               { return int(w.aborted.Load()) }
func wtRestartsOf(w *waveTabs) int              { return int(w.restarts.Load()) }
func wtFetchesOf(w *waveTabs) int               { return w.fetches() }

// ---- 偽の線 ----

var (
	errWtDial        = errors.New("つなげない（偽）")
	errWtServerClose = errors.New("サーバーに閉じられた（偽）")
	errWtSelfClose   = errors.New("自分で閉じた（偽）")
)

type wtLine struct {
	fx         *wtFx
	idx        int
	token      string
	on         func(WSEvent)
	closedCb   func(error)
	closed     atomic.Bool
	closeCalls atomic.Int64
	// emitMu は、同じ線に知らせを同時に渡さない鍵（本物の線は 1 本の読み手が順に渡す。再レビュー 2 回目の指摘 4）。
	emitMu sync.Mutex
}

func (l *wtLine) Closed() bool { return l.closed.Load() }

func (l *wtLine) Close() {
	if l.fx.onClose != nil {
		l.fx.onClose(l)
	}
	l.closeCalls.Add(1)
	if l.closed.Swap(true) {
		return
	}
	// 本物の WS は、閉じると読む流れが終わり closed(err) が（別の流れで）呼ばれる。道具が自分で閉じても呼ばれる（N9 はそれを数えないこと）。
	l.fx.bg.Add(1)
	go func() {
		defer l.fx.bg.Done()
		l.closedCb(errWtSelfClose)
	}()
}

// serverClose は、サーバーに閉じられた（ReasonSlow など）まね。こちらの Close は呼ばない。
func (l *wtLine) serverClose() {
	l.closed.Store(true)
	l.closedCb(errWtServerClose)
}

func (l *wtLine) emit(ev WSEvent) {
	l.emitMu.Lock()
	defer l.emitMu.Unlock()
	l.on(ev)
}

// ---- 偽の HTTP ----

type wtCall struct {
	kind, token, method, path string
	body                      []byte
	ctx                       context.Context
	deadlineOK                bool
	ctxErrAtEntry             error
}

// wtHold は、その種類の最初の 1 本を、release まで返さない（arrived は、その 1 本が入ったら閉じる）。
type wtHold struct {
	kind    string
	arrived chan struct{}
	release chan struct{}
	once    sync.Once
	relOnce sync.Once
	taken   atomic.Bool
}

// wtWorkspaceRe は、GET /api/workspaces/{id}。
var wtWorkspaceRe = regexp.MustCompile(`^/api/workspaces/\d+$`)

// wtKind は、道（method と path）から、どの部品の読みかを決める。
func wtKind(method, path string) string {
	switch {
	case method == "GET" && path == "/api/unread":
		return "unread"
	case method == "GET" && strings.Contains(path, "/messages?after="):
		return "after"
	case method == "GET" && strings.Contains(path, "/messages?changed_after="):
		return "changes"
	case method == "GET" && path == "/api/workspaces":
		return "list"
	case method == "GET" && wtWorkspaceRe.MatchString(path):
		return "workspace"
	case method == "GET" && strings.HasPrefix(path, "/api/users/profiles?ids="):
		return "profiles"
	case method == "POST" && strings.HasSuffix(path, "/read"):
		return "read"
	}
	return "?"
}

// 偽の会話の始まり：ワークスペース 7・会話 9・読めた番号 10・変わった番号 3・seenAfter 0・seenChanges 0（既読は最初は送らない）。
var wtPaneStart = PaneStart{WorkspaceID: 7, ConversationID: 9, SyncedSeq: 10, ChangeCursor: 3}

type wtFx struct {
	t     *testing.T
	nowNs atomic.Int64
	// stepNs は、Do が呼ばれるたびに時計を進める長さ（ns）。
	stepNs int64
	rw     *runWatch
	parent context.Context
	cancel context.CancelFunc

	// dial の決まり
	failDialAt     int
	beforeDialFail func()
	onClose        func(l *wtLine)
	dialCalls      atomic.Int64

	// sleep の決まり（nil なら、時計を進めてすぐ true）
	sleepFn func(c context.Context, d time.Duration) bool
	sleeps  atomic.Int64

	// do の決まり
	lastSeq  atomic.Int64
	blockAll atomic.Bool
	inflight atomic.Int64
	// override は、既定の返事を置きかえる（handled が true なら、その返事を使う）。読み書きは mu の中（setOverride）。
	override func(c *wtCall) (handled bool, status int, body string, err error)
	// wt・held は、偽の眠りが「止めていない読みが終わるまで」待つため（held は止めどころ・blockAll で止めている読みの数）。
	wt   atomic.Pointer[waveTabs]
	held atomic.Int64

	notify chan struct{}
	bg     sync.WaitGroup
	// startedAt は、このテストの始まり（期限の確かめ：期限は、これより前にはならない）。
	startedAt time.Time

	mu    sync.Mutex
	lines []*wtLine
	calls []*wtCall
	holds []*wtHold
}

func wtNew(t *testing.T) *wtFx {
	t.Helper()
	f := &wtFx{t: t, stepNs: 10 * rwMs, notify: make(chan struct{}, 1), startedAt: time.Now()}
	f.nowNs.Store(1_000 * rwMs) // 1 秒から始める
	f.rw = newRunWatch(f.now)
	f.parent, f.cancel = context.WithCancel(context.Background())
	t.Cleanup(f.cancel)
	return f
}

func (f *wtFx) now() time.Time { return at(f.nowNs.Load()) }

func (f *wtFx) deps() waveDeps {
	return waveDeps{
		Dial:      f.dial,
		Do:        f.do,
		Now:       f.now,
		Sleep:     f.sleep,
		Rand:      func(n int) int { return n / 2 },
		AfterFunc: func(time.Duration, func()) func() bool { return func() bool { return true } },
	}
}

func (f *wtFx) dial(_ context.Context, token string, on func(WSEvent), closed func(error)) (s2Line, error) {
	n := f.dialCalls.Add(1)
	if f.failDialAt > 0 && int(n) == f.failDialAt {
		if f.beforeDialFail != nil {
			f.beforeDialFail()
		}
		return nil, errWtDial
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	l := &wtLine{fx: f, idx: len(f.lines), token: token, on: on, closedCb: closed}
	f.lines = append(f.lines, l)
	return l, nil
}

func (f *wtFx) sleep(c context.Context, d time.Duration) bool {
	f.sleeps.Add(1)
	if f.sleepFn != nil {
		return f.sleepFn(c, d)
	}
	f.settle(c)
	f.nowNs.Add(int64(d))
	runtime.Gosched()
	return c.Err() == nil
}

// settle は、止めていない読み（タブが打って、偽の HTTP がまだ返していないもの）が返るまで待つ。
// 偽の時計は眠りのたびに進むので、待たないと、-race などで遅い CI では、読みの途中のまま ready の 10 秒（偽の時間）が
// 過ぎてしまう（2026-12-23 の PR #58 の CI で出た）。上限は見切り（testwait.After）で、合否には使わない。
func (f *wtFx) settle(c context.Context) {
	w := f.wt.Load()
	if w == nil {
		return
	}
	giveUp := testwait.After()
	for w.inflight.Load() > f.held.Load() {
		select {
		case <-c.Done():
			return
		case <-giveUp:
			return
		default:
			runtime.Gosched()
		}
	}
}

// deadlineOK は、ctx に「作ったあとの時刻 + 20 秒」の期限がついているか（K10。画面と同じ 20 秒）。
// 期限は、このテストの始まり + 20 秒より前にはならず、Do に入った今 + 20 秒より後にもならない。
func (f *wtFx) deadlineOK(c context.Context) bool {
	dl, ok := c.Deadline()
	if !ok {
		return false
	}
	return !dl.Before(f.startedAt.Add(screenRequestWait)) && !dl.After(time.Now().Add(screenRequestWait))
}

// setOverride は、既定の返事の置きかえを差しかえる（タブの読みと同時に起きるので鍵の中で）。
func (f *wtFx) setOverride(fn func(c *wtCall) (bool, int, string, error)) {
	f.mu.Lock()
	f.override = fn
	f.mu.Unlock()
}

func (f *wtFx) do(c context.Context, token, method, path string, body any) (int, []byte, error) {
	f.inflight.Add(1)
	defer f.inflight.Add(-1)
	var b []byte
	if body != nil {
		b, _ = json.Marshal(body)
	}
	call := &wtCall{kind: wtKind(method, path), token: token, method: method, path: path, body: b, ctx: c,
		deadlineOK: f.deadlineOK(c), ctxErrAtEntry: c.Err()}
	f.mu.Lock()
	f.calls = append(f.calls, call)
	// 取り消し済みの ctx の読みは、サーバーに届かないので止めどころ（hold）を取らない（取ると、その止めどころが届かないまま残る）。
	if call.ctxErrAtEntry != nil {
		f.mu.Unlock()
		f.nowNs.Add(f.stepNs)
		return 0, nil, fmt.Errorf("読み: %w", context.Cause(c))
	}
	var hold *wtHold
	for _, h := range f.holds {
		if h.kind == call.kind && !h.taken.Swap(true) {
			hold = h
			break
		}
	}
	f.mu.Unlock()
	select {
	case f.notify <- struct{}{}:
	default:
	}
	f.nowNs.Add(f.stepNs)
	// 本物の net/http は、取り消し済みの ctx ではすぐエラー（止めた理由を包む）を返す（再レビューの指摘 4）。
	if c.Err() != nil {
		return 0, nil, fmt.Errorf("読み: %w", context.Cause(c))
	}
	if hold != nil {
		hold.once.Do(func() { close(hold.arrived) })
		f.held.Add(1)
		defer f.held.Add(-1)
		select {
		case <-hold.release:
		case <-c.Done():
			return 0, nil, fmt.Errorf("読み: %w", context.Cause(c)) // 本物の HTTP（net/http）と同じに、止めた理由（context.Cause）だけを包む。理由をつけて止めると context.Canceled は包まない（2026-12-22 の S7 の測りで確かめた）
		case <-testwait.After():
			f.t.Errorf("止めた読みが放されなかった")
		}
	}
	if f.blockAll.Load() {
		f.held.Add(1)
		defer f.held.Add(-1)
		select {
		case <-c.Done():
			return 0, nil, fmt.Errorf("読み: %w", context.Cause(c)) // 本物の HTTP（net/http）と同じに、止めた理由（context.Cause）だけを包む。理由をつけて止めると context.Canceled は包まない（2026-12-22 の S7 の測りで確かめた）
		case <-testwait.After():
			f.t.Errorf("止めた読みが放されなかった")
		}
	}
	f.mu.Lock()
	ov := f.override
	f.mu.Unlock()
	if ov != nil {
		if handled, st, body, err := ov(call); handled {
			return st, []byte(body), err
		}
	}
	return f.route(call)
}

// route は、既定の返事（読みが全部うまくいく）。after・changes の last_seq は lastSeq（既定 0）。
func (f *wtFx) route(c *wtCall) (int, []byte, error) {
	seq := f.lastSeq.Load()
	switch c.kind {
	case "unread":
		return 200, []byte(`{"workspaces":[]}`), nil
	case "after":
		return 200, []byte(fmt.Sprintf(`{"messages":[],"has_older":false,"has_newer":false,"last_change":0,"last_seq":%d}`, seq)), nil
	case "changes":
		return 200, []byte(fmt.Sprintf(`{"messages":[],"has_more":false,"last_change":0,"last_seq":%d}`, seq)), nil
	case "workspace":
		return 200, []byte(`{}`), nil
	case "list":
		return 200, []byte(`{"workspaces":[]}`), nil
	case "profiles":
		return 200, []byte(`{"profiles":[]}`), nil
	case "read":
		return 200, []byte(`{"read_seq":0}`), nil
	}
	return 404, nil, nil
}

// hold は、kind の最初の 1 本を release まで返さないようにする。
func (f *wtFx) hold(kind string) *wtHold {
	h := &wtHold{kind: kind, arrived: make(chan struct{}), release: make(chan struct{})}
	f.mu.Lock()
	f.holds = append(f.holds, h)
	f.mu.Unlock()
	f.t.Cleanup(h.releaseNow)
	return h
}

// releaseNow は、止めていた読みを放す（何回呼んでもよい）。
func (h *wtHold) releaseNow() { h.relOnce.Do(func() { close(h.release) }) }

// rwMeasure は、runWatch の段を、いま（温まり 0）から測るにする。waveTabs.measure も runWatch.Measure を呼ぶが、
// 2 回目は何もしないので、失敗を「測るの段」で受けたいテストは、先にこれを呼ぶ（問い 14：温まりは 0 と読んだ）。
func (f *wtFx) rwMeasure() { f.rw.Measure(f.now(), 0) }

func (f *wtFx) waitArrived(h *wtHold) {
	f.t.Helper()
	select {
	case <-h.arrived:
	case <-testwait.After():
		f.t.Fatalf("%s の読みが始まらない", h.kind)
	}
}

// ---- 数える・待つ ----

func (f *wtFx) callsOf(kind string) []*wtCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*wtCall
	for _, c := range f.calls {
		if c.kind == kind {
			out = append(out, c)
		}
	}
	return out
}

func (f *wtFx) count(kind string) int { return len(f.callsOf(kind)) }

func (f *wtFx) allCalls() []*wtCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*wtCall(nil), f.calls...)
}

// waitUntil は、pred が true になるまで待つ（Do が呼ばれるたびに起こされる。見切りは testwait）。
func (f *wtFx) waitUntil(what string, pred func() bool) {
	f.t.Helper()
	for {
		if pred() {
			return
		}
		select {
		case <-f.notify:
		case <-testwait.After():
			f.t.Fatalf("%s にならない", what)
		}
	}
}

// waitKinds は、各 kind が n 回以上打たれるまで待つ。
func (f *wtFx) waitKinds(n int, kinds ...string) {
	f.t.Helper()
	for _, k := range kinds {
		f.waitUntil(fmt.Sprintf("%s の読みが %d 回", k, n), func() bool { return f.count(k) >= n })
	}
}

func (f *wtFx) line(i int) *wtLine {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lines[i]
}

func (f *wtFx) lineCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.lines)
}

// hello は、i 本目の線に hello を届ける。
func (f *wtFx) hello(i int) { f.line(i).emit(WSEvent{Type: "hello"}) }

func (f *wtFx) helloAll() {
	for i := 0; i < f.lineCount(); i++ {
		f.hello(i)
	}
}

// ---- 作る ----

// wtPeople は、n 人分の人（token は "a"・"b"・…。名簿は人ごとに 1〜2 人）。
func wtPeople(n int) []wavePerson {
	var out []wavePerson
	for i := 0; i < n; i++ {
		out = append(out, wavePerson{Token: string(rune('a' + i)), Roster: []int64{int64(10*i + 1), int64(10*i + 2)}})
	}
	return out
}

func wtSetup(people []wavePerson, tabs, jitterMs int) waveSetup {
	return waveSetup{Start: wtPaneStart, People: people, Tabs: tabs, JitterMs: jitterMs}
}

// tryOpen は、openWaveTabs を呼ぶ（成功したら、テストの終わりに必ず片づける）。
func (f *wtFx) tryOpen(s waveSetup) (*waveTabs, error) {
	f.t.Helper()
	w, err := openWaveTabs(f.parent, s, f.rw, f.deps())
	if err == nil {
		f.wt.Store(w)
		f.t.Cleanup(w.shutdown)
	}
	return w, err
}

func (f *wtFx) open(s waveSetup) *waveTabs {
	f.t.Helper()
	w, err := f.tryOpen(s)
	if err != nil {
		f.t.Fatalf("openWaveTabs: %v", err)
	}
	return w
}

// wtFinish は、finish を見切りつきで呼ぶ（長さを渡す所を、ここ 1 か所にする）。
// wtLong は、「全部終わる」場面で finish に渡す待ちの上限（上限の道に入らない長さ。前の s2tabs_test.go の wtLong と同じ役目）。
const wtLong = time.Minute

func wtFinish(t *testing.T, w *waveTabs, wait time.Duration) (closed int) {
	t.Helper()
	l70Within(t, "finish", func() { closed = w.finish(wait) })
	return closed
}

// wtReady は、ready を呼ぶ（長さを渡す所を、ここ 1 か所にする）。
func wtReady(t *testing.T, w *waveTabs, capD time.Duration) error {
	t.Helper()
	var err error
	l70Within(t, "ready", func() {
		// 偽の時計では、ready が「打っている読みが 0」を見ている間にも、部品が次の読みを打つ手前にいることがある
		// （知らせを受けて動き出したが、まだ HTTP を打っていない）。部品が全部休むまで、ready をやり直す
		// （2026-12-23 に負荷の下で、ready のあとに会話の列の読みが始まって落ちた）。部品が休まなければ l70Within が落とす。
		for {
			err = w.ready(testwait.Context(t), capD)
			if err != nil || !wtBusy(w) {
				return
			}
			runtime.Gosched()
		}
	})
	return err
}

// wtBusy は、どれかのタブの部品が動いているか（読みの途中・次の読みの手前・眠りの途中）。
func wtBusy(w *waveTabs) bool {
	for _, t := range w.tabs {
		for _, u := range []*UnreadTab{t.unread, t.pane.tab} {
			u.mu.Lock()
			busy := u.running
			u.mu.Unlock()
			if busy {
				return true
			}
		}
		for _, l := range []any{t.wsTab, t.list, t.roster} {
			if wtPartBusy(l) {
				return true
			}
		}
		if t.reads != nil {
			t.reads.mu.Lock()
			busy := t.reads.running > 0
			t.reads.mu.Unlock()
			if busy {
				return true
			}
		}
	}
	return false
}

// wtPartBusy は、ワークスペース・一覧・名簿の部品が動いているか（ずらす形・直す前の形のどちらでも）。
func wtPartBusy(part any) bool {
	switch p := part.(type) {
	case *LatestTab:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.running > 0
	case *RosterTab:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.running > 0
	case *SpreadTab:
		p.tab.mu.Lock()
		defer p.tab.mu.Unlock()
		return p.tab.running
	case *SpreadRoster:
		return wtPartBusy(p.tab)
	}
	panic(fmt.Sprintf("知らない部品 %T", part))
}

func wtEmpty(s Summary) bool {
	return s.OK == 0 && s.Failed == 0 && s.Untimed == 0 && len(s.Others) == 0
}

// ---- 知らせの作り方 ----

func wtMsg(seq int64) WSEvent {
	return WSEvent{Type: "message", WorkspaceID: 7, ConversationID: 9, Seq: seq}
}

func wtChanged(change int64) WSEvent {
	return WSEvent{Type: "message_changed", WorkspaceID: 7, ConversationID: 9, Change: change}
}

// wtKinds は、表 I の「部品」の種類（読みの種類）。
var wtKinds = []string{"unread", "after", "changes", "workspace", "list", "profiles"}

// ================= 表 I：知らせの種類ごとの配り方 =================

// 1 マス 1 本：hello（最初の resync）のあと、読みが落ち着くのを待ち（各部品の読みが 1 回ずつ）、知らせを 1 つ届けて、
// 片づけで全部の読みを終わらせてから、種類ごとの読みの数を見る。
//   - "up"：増える（2 回以上）／"same"：増えない（1 回のまま）／"any"：1 回以上（同じ読みの中に入ることがある）。
//
// 数は「増えない」を厳しく、「増える」を「1 回以上増えた」だけにする（読み中の知らせが、同じ読みの「もう 1 周」に入ることがあるため）。
func TestWaveTabs_TableI_EventToParts(t *testing.T) {
	cases := []struct {
		name string
		ev   WSEvent
		up   []string
		any  []string
	}{
		{"message（同じ会話・seq が読めた番号より先）", wtMsg(11), []string{"unread", "after"}, []string{"changes"}},
		{"message（seq が読めた番号以下）", wtMsg(10), []string{"unread"}, nil},
		{"message（別の会話）", WSEvent{Type: "message", WorkspaceID: 7, ConversationID: 99, Seq: 50}, []string{"unread"}, nil},
		{"message_changed（change が変わった番号より先）", wtChanged(4), []string{"unread", "changes"}, nil},
		{"message_changed（change が変わった番号以下）", wtChanged(3), []string{"unread"}, nil},
		{"channels（同じワークスペース）", WSEvent{Type: "channels", WorkspaceID: 7}, []string{"unread", "workspace"}, nil},
		{"channels（別のワークスペース：ワークスペースは打たない）", WSEvent{Type: "channels", WorkspaceID: 8}, []string{"unread"}, nil},
		{"members（同じワークスペース）", WSEvent{Type: "members", WorkspaceID: 7}, []string{"unread", "workspace", "list"}, nil},
		{"members（別のワークスペース：一覧だけ）", WSEvent{Type: "members", WorkspaceID: 8}, []string{"unread", "list"}, nil},
		{"resync（サーバー発）", WSEvent{Type: "resync"}, []string{"unread", "after", "changes", "workspace", "list", "profiles"}, nil},
		{"read（未読だけ）", WSEvent{Type: "read", WorkspaceID: 7, ConversationID: 9, Seq: 5}, []string{"unread"}, nil},
		// 線が捨てる知らせ：どの部品も読まない（E9b・K3）。
		{"ping", WSEvent{Type: "ping"}, nil, nil},
		{"notify（まねない・X7）", WSEvent{Type: "notify", WorkspaceID: 7, ConversationID: 9}, nil, nil},
		{"profile（まねない・X7）", WSEvent{Type: "profile", UserID: 1}, nil, nil},
		{"message（seq が 0＝番号が 1 未満）", WSEvent{Type: "message", WorkspaceID: 7, ConversationID: 9, Seq: 0}, nil, nil},
		{"知らない種類", WSEvent{Type: "unknown-type"}, nil, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := wtNew(t)
			w := f.open(wtSetup(wtPeople(1), 1, 0))
			f.hello(0)
			f.waitKinds(1, wtKinds...) // hello：全部の部品が 1 回ずつ読む
			f.line(0).emit(c.ev)
			if len(c.up) > 0 {
				// 増えるはずの読みを待ってから片づける（増える読みの数の見切りは testwait）。
				for _, k := range c.up {
					f.waitUntil(k+" の読みが増える", func() bool { return f.count(k) >= 2 })
				}
			}
			wtFinish(t, w, wtLong)
			isUp := map[string]bool{}
			for _, k := range c.up {
				isUp[k] = true
			}
			isAny := map[string]bool{}
			for _, k := range c.any {
				isAny[k] = true
			}
			for _, k := range wtKinds {
				got := f.count(k)
				switch {
				case isUp[k]:
					if got < 2 {
						t.Errorf("%s の読み %d 回（hello の 1 回に足して、増えるはず）", k, got)
					}
				case isAny[k]:
					if got < 1 {
						t.Errorf("%s の読み %d 回", k, got)
					}
				default:
					if got != 1 {
						t.Errorf("%s の読み %d 回（hello の 1 回のまま、増えないはず）", k, got)
					}
				}
			}
		})
	}
}

// hello（最初の resync）：全部の部品（未読・会話の列・ワークスペース・一覧・名簿）が 1 回ずつ読む。名簿は人の名簿（カンマでつなぐ）。
func TestWaveTabs_TableI_HelloReadsEveryPartOnce(t *testing.T) {
	f := wtNew(t)
	people := []wavePerson{{Token: "a", Roster: []int64{3, 1, 2}}}
	w := f.open(wtSetup(people, 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	wtFinish(t, w, wtLong)
	for _, k := range wtKinds {
		if got := f.count(k); got != 1 {
			t.Errorf("%s の読み %d 回（hello で 1 回のはず）", k, got)
		}
	}
	if p := f.callsOf("profiles"); len(p) == 1 && p[0].path != "/api/users/profiles?ids=3,1,2" {
		t.Errorf("名簿の道 %q（/api/users/profiles?ids=3,1,2：カンマでつなぐ・覚えた順）", p[0].path)
	}
	if u := f.callsOf("unread"); len(u) == 1 && (u[0].path != "/api/unread" || u[0].method != "GET") {
		t.Errorf("未読の読み %s %s", u[0].method, u[0].path)
	}
	if ws := f.callsOf("workspace"); len(ws) == 1 && ws[0].path != "/api/workspaces/7" {
		t.Errorf("ワークスペースの道 %q（/api/workspaces/7）", ws[0].path)
	}
	if a := f.callsOf("after"); len(a) == 1 && a[0].path != "/api/workspaces/7/conversations/9/messages?after=10" {
		t.Errorf("新しい分の道 %q（…/messages?after=10）", a[0].path)
	}
	if c := f.callsOf("changes"); len(c) == 1 && c[0].path != "/api/workspaces/7/conversations/9/messages?changed_after=3" {
		t.Errorf("変わった分の道 %q（…/messages?changed_after=3）", c[0].path)
	}
}

// 人ごとの token で読む：人 2 人 × タブ 2 本なら、各人の token で 2 回ずつ未読を読む。名簿は人ごとの人。
func TestWaveTabs_TableI_TokenAndRosterPerPerson(t *testing.T) {
	f := wtNew(t)
	people := []wavePerson{{Token: "a", Roster: []int64{1, 2}}, {Token: "b", Roster: []int64{7}}}
	w := f.open(wtSetup(people, 2, 0))
	if f.lineCount() != 4 {
		t.Fatalf("人 2 × タブ 2 ＝ 線 4 本のはずが %d 本", f.lineCount())
	}
	f.helloAll()
	f.waitKinds(4, "unread")
	f.waitKinds(4, "profiles")
	wtFinish(t, w, wtLong)
	tokens := map[string]int{}
	for _, c := range f.callsOf("unread") {
		tokens[c.token]++
	}
	if tokens["a"] != 2 || tokens["b"] != 2 {
		t.Errorf("未読の token ごとの数 %v（a 2・b 2 のはず）", tokens)
	}
	paths := map[string]int{}
	for _, c := range f.callsOf("profiles") {
		paths[c.token+" "+c.path]++
	}
	if paths["a /api/users/profiles?ids=1,2"] != 2 || paths["b /api/users/profiles?ids=7"] != 2 {
		t.Errorf("名簿の読み %v（人ごとの名簿で 2 回ずつ）", paths)
	}
}

// 名簿が 101 人：100 人ずつ順に 2 回（X4）。
func TestWaveTabs_TableI_RosterOver100Pages(t *testing.T) {
	f := wtNew(t)
	var ids []int64
	for i := int64(1); i <= 101; i++ {
		ids = append(ids, i)
	}
	w := f.open(wtSetup([]wavePerson{{Token: "a", Roster: ids}}, 1, 0))
	f.hello(0)
	f.waitKinds(2, "profiles")
	wtFinish(t, w, wtLong)
	p := f.callsOf("profiles")
	if len(p) != 2 {
		t.Fatalf("名簿の読み %d 回（100 人 + 1 人の 2 回のはず）", len(p))
	}
	if n := strings.Count(p[0].path, ",") + 1; n != 100 {
		t.Errorf("1 回目の人数 %d（100 人のはず）", n)
	}
	if !strings.HasSuffix(p[1].path, "ids=101") {
		t.Errorf("2 回目の道 %q（ids=101 のはず）", p[1].path)
	}
}

// read：未読はすぐ読む＝眠らない（OnEventNow）。message は眠る（ずらす幅があるとき）。
func TestWaveTabs_TableI_ReadDoesNotSleepButMessageDoes(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 1000))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	n0 := f.sleeps.Load()
	if n0 < 1 {
		t.Fatalf("ずらす幅 1000 なのに、hello の読みが眠っていない（眠り %d 回）", n0)
	}
	f.line(0).emit(WSEvent{Type: "read", WorkspaceID: 7, ConversationID: 9, Seq: 5})
	f.waitUntil("read で未読がもう 1 回", func() bool { return f.count("unread") >= 2 })
	// read のあとは、眠りが増えていない（すぐ読む）。
	if n := f.sleeps.Load(); n != n0 {
		t.Errorf("read の知らせで眠った（眠り %d → %d 回）", n0, n)
	}
	// read の読みが終わるまで待つ（読み中に来た message は「もう 1 回」に入り、眠らないため）。静かになるのを待つ ready を、その合図に使う。
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	n1 := f.sleeps.Load() // ready の見る間隔の眠りも数えているので、message の前の数を取り直す
	f.line(0).emit(wtMsg(11))
	f.waitUntil("message で未読がもう 1 回", func() bool { return f.count("unread") >= 3 })
	if n := f.sleeps.Load(); n <= n1 {
		t.Errorf("message の知らせで眠っていない（眠り %d 回のまま）", n)
	}
	wtFinish(t, w, wtLong)
}

// ================= 既読の送信 =================

// 会話の列の読みの返事（messages・has_newer・has_more・last_seq）から AfterPage・ChangesPage を作る：
// after は最後のメッセージの seq を読めた番号に、changes は change_seq の最大を変わった番号にして、続きを打つ。
// 読み終えたら、既読（POST …/read）を min(seenAfter, seenChanges) まで送る（中身 {"seq": N}）。
func TestWaveTabs_ReplyShapesFeedPaneAndRead(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	// hello の読み直しが終わってから数え始める（終わる前に知らせを届けると、会話の列の 2 周目が混ざる。2026-12-23 に負荷の下で出た）。
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	base := len(f.allCalls())
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		switch c.path {
		case "/api/workspaces/7/conversations/9/messages?after=10":
			return true, 200, `{"messages":[{"seq":11,"change_seq":0},{"seq":12,"change_seq":0}],"has_newer":true,"last_seq":12}`, nil
		case "/api/workspaces/7/conversations/9/messages?after=12":
			return true, 200, `{"messages":[],"has_newer":false,"last_seq":12}`, nil
		case "/api/workspaces/7/conversations/9/messages?changed_after=3":
			return true, 200, `{"messages":[{"seq":5,"change_seq":5},{"seq":6,"change_seq":7}],"has_more":true,"last_seq":12}`, nil
		case "/api/workspaces/7/conversations/9/messages?changed_after=7":
			return true, 200, `{"messages":[],"has_more":false,"last_seq":12}`, nil
		}
		return false, 0, "", nil
	})
	f.line(0).emit(wtMsg(11))
	f.waitKinds(1, "read")
	wtFinish(t, w, wtLong)
	var pane []string
	for _, c := range f.allCalls()[base:] {
		if c.kind == "after" || c.kind == "changes" {
			pane = append(pane, c.path[strings.Index(c.path, "/messages"):])
		}
	}
	want := []string{"/messages?after=10", "/messages?after=12", "/messages?changed_after=3", "/messages?changed_after=7"}
	if fmt.Sprint(pane) != fmt.Sprint(want) {
		t.Errorf("会話の列の読みの順 %v、ほしいのは %v", pane, want)
	}
	reads := f.callsOf("read")
	if len(reads) != 1 {
		t.Fatalf("既読の送信 %d 回（1 回のはず）", len(reads))
	}
	if reads[0].path != "/api/workspaces/7/conversations/9/read" {
		t.Errorf("既読の道 %q", reads[0].path)
	}
	var body map[string]any
	if err := json.Unmarshal(reads[0].body, &body); err != nil || body["seq"] != float64(12) {
		t.Errorf("既読の中身 %s（{\"seq\":12} のはず）", reads[0].body)
	}
}

// 既読の送信は 1 人の最初のタブだけ（タブ 0）。タブ 2 本でも、同じ番号の既読は 1 回だけ。
func TestWaveTabs_ReadIsSentOnlyByTab0(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 2, 0))
	f.helloAll()
	f.waitKinds(2, "unread", "after", "changes")
	f.lastSeq.Store(12) // これから読む会話の列は last_seq 12：既読を送る番号になる
	f.line(0).emit(wtMsg(11))
	f.line(1).emit(wtMsg(11))
	f.waitKinds(1, "read")
	wtFinish(t, w, wtLong)
	if n := f.count("read"); n != 1 {
		t.Errorf("既読の送信 %d 回（タブ 0 の 1 回だけのはず）", n)
	}
	// 2 本のタブとも、会話の列は読んでいる（既読を送らないだけ）。
	if n := f.count("after"); n < 4 {
		t.Errorf("新しい分の読み %d 回（hello 2 回 + message 2 回以上のはず）", n)
	}
}

// 既読の数え方（行「既読の送信」）と、送り終わりで未読がもう 1 回（起点の時刻なし＝知らせ起点の行の AddUntimed）。
// 未読の最初の読みを止めて（hold）、その間に既読の POST が終わるようにする＝送り終わりの「もう 1 回」が必ず別の読みになる。
func TestWaveTabs_ReadSentThenUnreadReadsAgain(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	f.lastSeq.Store(12)
	h := f.hold("unread")
	// 会話の列の最初の読みも止める：既読の POST（とその送り終わり）が、未読が読み始めたあとに来るようにする。
	// 止めないと、送り終わりが未読の読み始めより先に来たとき、表 A の WStart×now のとおり同じ読みにまとまり、
	// 「送り終わりのもう 1 回」が別の読みにならない（決まりどおりの動きで、テストの順番の思いこみだった）。
	ha := f.hold("after")
	f.line(0).emit(wtMsg(11))
	f.waitArrived(h) // 未読の読みが 1 本、止まっている（読み始めた）
	f.waitArrived(ha)
	ha.releaseNow()
	f.waitKinds(1, "read")
	h.releaseNow()
	wtFinish(t, w, wtLong)
	if n := f.count("unread"); n < 3 {
		t.Errorf("未読の読み %d 回（hello・message・既読の送り終わりの 3 回以上のはず）", n)
	}
	un := wtTallyOf(w, wtRowUnread)
	if un.OK != 1 || un.Untimed != 1 {
		t.Errorf("行 %s: OK %d・Untimed %d（message の読み 1 回が速さ・送り終わりの読み 1 回が Untimed のはず）", wtRowUnread, un.OK, un.Untimed)
	}
	if rd := wtTallyOf(w, wtRowRead); rd.OK != 1 || rd.Failed != 0 {
		t.Errorf("行 %s: OK %d・失敗 %d（POST 1 本の速さのはず）", wtRowRead, rd.OK, rd.Failed)
	}
	if ur := wtTallyOf(w, wtRowUnreadRead); !wtEmpty(ur) {
		t.Errorf("行 %s に数えた: %+v（既読の知らせはなかった）", wtRowUnreadRead, ur)
	}
}

// ================= 未読の行の分け方・measure の前の返事 =================

// 起点が read なら「既読起点」の行、それ以外は「知らせ起点」の行。1 つの知らせが 1 つの行にだけ入る。
func TestWaveTabs_UnreadRowSplit(t *testing.T) {
	for _, tc := range []struct {
		name         string
		ev           WSEvent
		wantRow      string
		wantOtherRow string
	}{
		{"read は既読起点の行", WSEvent{Type: "read", WorkspaceID: 7, ConversationID: 9, Seq: 5}, wtRowUnreadRead, wtRowUnread},
		{"message は知らせ起点の行", wtMsg(11), wtRowUnread, wtRowUnreadRead},
		{"channels も知らせ起点の行", WSEvent{Type: "channels", WorkspaceID: 7}, wtRowUnread, wtRowUnreadRead},
		{"members も知らせ起点の行", WSEvent{Type: "members", WorkspaceID: 7}, wtRowUnread, wtRowUnreadRead},
		{"resync も知らせ起点の行", WSEvent{Type: "resync"}, wtRowUnread, wtRowUnreadRead},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := wtNew(t)
			w := f.open(wtSetup(wtPeople(1), 1, 0))
			f.hello(0)
			f.waitKinds(1, wtKinds...)
			if err := wtReady(t, w, 10*sec); err != nil {
				t.Fatalf("ready: %v", err)
			}
			w.measure(f.now(), 0)
			f.line(0).emit(tc.ev)
			wtFinish(t, w, wtLong)
			got := wtTallyOf(w, tc.wantRow)
			if got.OK != 1 || got.Failed != 0 || got.Untimed != 0 {
				t.Errorf("行 %s: %+v（速さ 1 件のはず）", tc.wantRow, got)
			}
			if other := wtTallyOf(w, tc.wantOtherRow); !wtEmpty(other) {
				t.Errorf("別の行 %s に数えた: %+v", tc.wantOtherRow, other)
			}
		})
	}
}

// measure の前の返事は、どの行にも数えない（捨てる入れ物）。start を、返事の前の時刻にして measure しても、前の返事は入らない。
// 1 秒ごとの様子（runWatch）にも出ない。
func TestWaveTabs_RepliesBeforeMeasureAreNotCounted(t *testing.T) {
	f := wtNew(t)
	people := []wavePerson{{Token: "a", Roster: []int64{1, 2}}}
	w := f.open(wtSetup(people, 1, 0))
	earlyStart := f.now() // 返事より前の時刻。ここから数える入れ物なら、前の返事が入ってしまう
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	f.line(0).emit(wtMsg(11))
	f.waitKinds(2, "unread")
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(earlyStart, 0)
	wtFinish(t, w, wtLong)
	for _, row := range []string{wtRowUnread, wtRowUnreadRead, wtRowPane, wtRowWS, wtRowList, wtRowRoster, wtRowRead} {
		if s := wtTallyOf(w, row); !wtEmpty(s) {
			t.Errorf("measure の前の返事を行 %s に数えた: %+v", row, s)
		}
	}
	if tl := f.rw.Timeline(); len(tl) != 0 {
		t.Errorf("measure の前の返事が 1 秒ごとの様子に出た: %+v", tl)
	}
}

// measure のあとの resync で、全部の行に 1 つずつ数える（名簿は 1 ページ＝最後のページ）。
func TestWaveTabs_ResyncAfterMeasureFillsEveryRow(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	f.line(0).emit(WSEvent{Type: "resync"})
	wtFinish(t, w, wtLong)
	for _, row := range []string{wtRowUnread, wtRowPane, wtRowWS, wtRowList, wtRowRoster} {
		if s := wtTallyOf(w, row); s.OK != 1 || s.Failed != 0 {
			t.Errorf("行 %s: %+v（速さ 1 件のはず）", row, s)
		}
	}
}

// 名簿の読み 1 本：最後のページ（RosterLast）だけ速さ、ほかのページは成否だけ（Untimed）。
func TestWaveTabs_RosterOnlyLastPageIsTimed(t *testing.T) {
	f := wtNew(t)
	var ids []int64
	for i := int64(1); i <= 101; i++ {
		ids = append(ids, i)
	}
	w := f.open(wtSetup([]wavePerson{{Token: "a", Roster: ids}}, 1, 0))
	f.hello(0)
	f.waitKinds(2, "profiles")
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	f.line(0).emit(WSEvent{Type: "resync"})
	wtFinish(t, w, wtLong)
	if s := wtTallyOf(w, wtRowRoster); s.OK != 1 || s.Untimed != 1 || s.Failed != 0 {
		t.Errorf("行 %s: %+v（最後のページ 1 件が速さ・1 ページ目 1 件が Untimed のはず）", wtRowRoster, s)
	}
}

// ================= 失敗・やめた読み・期限 =================

// 失敗（status 500）は、その行の Tally（Others）と runWatch（崩れた・最初の失敗：行・種類）に出る。測るの段だけ。
func TestWaveTabs_FailureReachesTallyAndRunWatch(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "workspace" {
			return true, 500, "", nil
		}
		return false, 0, "", nil
	})
	f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
	wtFinish(t, w, wtLong)
	if s := wtTallyOf(w, wtRowWS); s.Others[500] != 1 || s.OK != 0 {
		t.Errorf("行 %s: %+v（status 500 が 1 件のはず）", wtRowWS, s)
	}
	first := f.rw.First()
	if first == nil || !f.rw.Collapsed() {
		t.Fatalf("崩れたにならない: First=%+v Collapsed=%v", first, f.rw.Collapsed())
	}
	if first.Row != wtRowWS || first.Kind != "status 500" {
		t.Errorf("First = {%q・%q}（{%s・status 500} のはず）", first.Row, first.Kind, wtRowWS)
	}
}

// つながらない（status 0・エラー）は「つながらない」。
func TestWaveTabs_ConnectionErrorIsFailure(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "unread" {
			return true, 0, "", errors.New("接続できない（偽）")
		}
		return false, 0, "", nil
	})
	f.line(0).emit(wtMsg(11))
	wtFinish(t, w, wtLong)
	if s := wtTallyOf(w, wtRowUnread); s.Failed != 1 {
		t.Errorf("行 %s: %+v（失敗 1 件のはず）", wtRowUnread, s)
	}
}

// 形が読めない返事（会話の列の after が 200 で JSON でない）は、失敗に数える（問い 15）。
func TestWaveTabs_UnreadableReplyShapeIsFailure(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "after" {
			return true, 200, `{"messages": 形が合わない`, nil
		}
		return false, 0, "", nil
	})
	f.line(0).emit(wtMsg(11))
	wtFinish(t, w, wtLong)
	if f.rw.First() == nil || !f.rw.Collapsed() {
		t.Errorf("形が読めない返事を失敗にしていない（問い 15）: First=%+v", f.rw.First())
	}
	// V4（Q-574）：種類は「形が合わない」。行の Tally は status 0（つながらないと同じ失敗）で、成功に入れない。
	if first := f.rw.First(); first != nil && (first.Row != wtRowPane || first.Kind != "形が合わない") {
		t.Errorf("First = {%q・%q}（{%s・形が合わない} のはず。V4）", first.Row, first.Kind, wtRowPane)
	}
	if s := wtTallyOf(w, wtRowPane); s.OK != 0 || s.Failed != 1 {
		t.Errorf("行 %s: %+v（成功 0・失敗 1 のはず。200 のまま成功に入れない＝V4）", wtRowPane, s)
	}
	// 1 秒ごとの様子でも、成功と失敗の両方に入らない（失敗だけ）。
	for _, sec := range f.rw.Timeline() {
		if sec.Row == wtRowPane && (sec.OK != 0) {
			t.Errorf("1 秒ごとの様子で、形が合わない返事が成功にも入った: %+v（V4）", sec)
		}
	}
	if _, _, failed := rwSumRow(f.rw.Timeline(), wtRowPane); failed != 1 {
		t.Errorf("1 秒ごとの様子の失敗が %d（1 のはず。V4）", failed)
	}
}

// 打ち直しでやめた読みは「やめた」に数え、runWatch の失敗にしない（表 B2 の FX-取り消し。理由が ErrRestarted のときだけ「やめた」を渡す）。ワークスペース（打ち直す形）の読みを止めている間に、
// もう 1 つ channels が来る → 前の読みを ErrRestarted でやめ、すぐ新しい読み。
func TestWaveTabs_RestartedReadIsNotAFailure(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	h := f.hold("workspace")
	f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7}) // 読み 1：止まる
	f.waitArrived(h)
	f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7}) // 読み 2：読み 1 をやめて打ち直す
	f.waitKinds(3, "workspace")                               // hello・止めた読み・打ち直した読み
	wtFinish(t, w, wtLong)
	if f.rw.First() != nil || f.rw.Collapsed() {
		t.Errorf("打ち直しでやめた読みを失敗にした: First=%+v", f.rw.First())
	}
	if n := wtRestartsOf(w); n != 1 {
		t.Errorf("やめた数 %d（1 のはず）", n)
	}
	if s := wtTallyOf(w, wtRowWS); s.Failed != 0 || len(s.Others) != 0 || s.OK != 1 {
		t.Errorf("行 %s: %+v（打ち直した読みの 1 件だけが速さ。やめた読みは数えない）", wtRowWS, s)
	}
	// 1 秒ごとの様子：やめた読みは、成功にも失敗にも入らない（打った数には入る＝V3）。
	if started, ok, failed := rwSumRow(f.rw.Timeline(), wtRowWS); ok != 1 || failed != 0 || started < 2 {
		t.Errorf("1 秒ごとの様子 %s：打った %d・成功 %d・失敗 %d（打った 2 以上・成功 1・失敗 0 のはず）", wtRowWS, started, ok, failed)
	}
}

// 表 B2 の FX-成功（V1・Z1）：返事は成功で返ったが、鍵を取る前に打ち直された読み。行（Tally）にはやめたとして数えず、
// runWatch の 1 秒ごとの様子には成功として出る（同じ起点には新しい読みが答える）。失敗にも崩れたにもしない。
func TestWaveTabs_RestartedReadWithSuccessfulReply_B2_FXSuccess(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	var first atomic.Bool
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "workspace" && !first.Swap(true) {
			// 最初の読みの返事を作ったあと、返す前に 2 つ目の channels（鍵を取る前の R）。返事は成功のまま返す。
			f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
			return true, 200, "{}", nil
		}
		return false, 0, "", nil
	})
	f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
	f.waitKinds(3, "workspace") // hello・最初の読み・打ち直した読み
	wtFinish(t, w, wtLong)
	if f.rw.First() != nil || f.rw.Collapsed() {
		t.Errorf("成功で返った読みを失敗にした: First=%+v", f.rw.First())
	}
	if s := wtTallyOf(w, wtRowWS); s.OK != 1 || s.Failed != 0 || len(s.Others) != 0 {
		t.Errorf("行 %s: %+v（速さは新しい読みの 1 件だけ。同じ起点を 2 回数えない）", wtRowWS, s)
	}
	if n := wtRestartsOf(w); n != 1 {
		t.Errorf("やめた数 %d（1 のはず）", n)
	}
	if _, ok, failed := rwSumRow(f.rw.Timeline(), wtRowWS); ok != 2 || failed != 0 {
		t.Errorf("1 秒ごとの様子 %s：成功 %d・失敗 %d（返事が成功だった 2 本とも成功 2・失敗 0 のはず。Z1：行の数とずれるのは決まり）", wtRowWS, ok, failed)
	}
}

// 表 B2 の FX-失敗（V1）：返事は失敗で返ったが、鍵を取る前に打ち直された読み。失敗に数える（崩れた。打ち直しに紛れて消えない）。
func TestWaveTabs_RestartedReadWithFailedReply_B2_FXFailure(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	var first atomic.Bool
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "workspace" && !first.Swap(true) {
			f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
			return true, 500, "", nil
		}
		return false, 0, "", nil
	})
	f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
	f.waitKinds(3, "workspace")
	wtFinish(t, w, wtLong)
	if p := f.rw.First(); p == nil || !f.rw.Collapsed() || p.Row != wtRowWS || p.Kind != "status 500" {
		t.Errorf("本当の失敗が打ち直しに紛れて消えた: First=%+v Collapsed=%v", p, f.rw.Collapsed())
	}
	if s := wtTallyOf(w, wtRowWS); s.Others[500] != 1 || s.OK != 1 {
		t.Errorf("行 %s: %+v（失敗 500 が 1・新しい読みの成功が 1 のはず）", wtRowWS, s)
	}
}

// V9：「タブが打った HTTP」に、名簿のページもふくめる。
func TestWaveTabs_V9_FetchesIncludesRosterPages(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	wtFinish(t, w, wtLong)
	if f.count("profiles") == 0 {
		t.Fatalf("名簿の読みが打たれていない（前提）")
	}
	if got, want := wtFetchesOf(w), len(f.allCalls()); got != want {
		t.Errorf("fetches() = %d（打った HTTP の全部 %d のはず。名簿のページ %d 本をふくむ。V9）", got, want, f.count("profiles"))
	}
}

// どの HTTP にも期限（20 秒・K10）がついている。既読の POST も。
func TestWaveTabs_EveryRequestHasTheScreenDeadline(t *testing.T) {
	f := wtNew(t)
	f.lastSeq.Store(12) // hello の会話の列の読みが既読（POST）まで進むように
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, append([]string{"read"}, wtKinds...)...)
	wtFinish(t, w, wtLong)
	seen := map[string]bool{}
	for _, c := range f.allCalls() {
		seen[c.kind] = true
		if !c.deadlineOK {
			t.Errorf("%s %s に、20 秒の期限がない（または範囲の外）", c.method, c.path)
		}
	}
	for _, k := range append([]string{"read"}, wtKinds...) {
		if !seen[k] {
			t.Errorf("%s の読みが 1 つもなく、期限を確かめられない", k)
		}
	}
}

// 知らせを受ける処理は、鍵を持ったまま HTTP を待たない（N10）。HTTP が全部止まっていても、hello・知らせの受け取りは戻る。
func TestWaveTabs_EventHandlingDoesNotWaitForHTTP(t *testing.T) {
	f := wtNew(t)
	f.blockAll.Store(true)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	l70Within(t, "hello の受け取り", func() { f.helloAll() })
	f.waitKinds(1, "unread", "after", "workspace", "list", "profiles") // 会話の列は after で止まる（changes は打たれない）
	l70Within(t, "知らせの受け取り", func() {
		f.line(0).emit(wtMsg(11))
		f.line(0).emit(WSEvent{Type: "channels", WorkspaceID: 7})
		f.line(1).emit(WSEvent{Type: "read", WorkspaceID: 7, ConversationID: 9, Seq: 1})
	})
	wtFinish(t, w, 0)
}

// ================= 渡す値の確かめ・nil の扱い =================

// ずらす幅の確かめ（CheckUnreadJitterMs）は先頭で、線をつなぐ前。−1・1・1001 はエラー、0・2・1000 は受ける。
func TestWaveTabs_JitterCheckedBeforeDial(t *testing.T) {
	for _, j := range []int{-1, 1, 1001} {
		t.Run(fmt.Sprintf("幅 %d はエラー", j), func(t *testing.T) {
			f := wtNew(t)
			w, err := f.tryOpen(wtSetup(wtPeople(2), 2, j))
			if err == nil || w != nil {
				t.Fatalf("w %v・err %v（エラーのはず）", w, err)
			}
			if n := f.dialCalls.Load(); n != 0 {
				t.Errorf("線をつなぐ前に返すはずが、Dial が %d 回", n)
			}
		})
	}
	for _, j := range []int{0, 2, 1000} {
		t.Run(fmt.Sprintf("幅 %d は受ける", j), func(t *testing.T) {
			f := wtNew(t)
			if _, err := f.tryOpen(wtSetup(wtPeople(1), 1, j)); err != nil {
				t.Fatalf("エラー: %v", err)
			}
		})
	}
}

// Do・Dial が nil なのは呼ぶ側のまちがい（panic）。ほかが nil なら既定（time.Now・SleepWait・rand.N・time.AfterFunc）で動く。
func TestWaveTabs_NilDeps(t *testing.T) {
	f := wtNew(t)
	mustPanic := func(name string, d waveDeps) {
		t.Helper()
		defer func() {
			if recover() == nil {
				t.Errorf("%s が nil なのに panic しない", name)
			}
		}()
		_, _ = openWaveTabs(f.parent, wtSetup(wtPeople(1), 1, 0), f.rw, d)
	}
	d := f.deps()
	noDo := d
	noDo.Do = nil
	mustPanic("Do", noDo)
	noDial := d
	noDial.Dial = nil
	mustPanic("Dial", noDial)

	// Do・Dial だけ渡す：既定で動く（hello で未読を 1 回読む）。
	only := waveDeps{Dial: f.dial, Do: f.do}
	w, err := openWaveTabs(f.parent, wtSetup(wtPeople(1), 1, 200), newRunWatch(nil), only)
	if err != nil {
		t.Fatalf("Do・Dial だけで openWaveTabs: %v", err)
	}
	t.Cleanup(w.shutdown)
	f.hello(f.lineCount() - 1) // panic の確かめで線ができていても、いま作った最後の線
	f.waitKinds(1, "unread")
	wtFinish(t, w, wtLong)
}

// ================= ready（X1 の落ち着き待ち） =================

// 全部の線が hello を受け、返事待ちが 0 で quietFor 続いたら nil。
func TestWaveTabs_Ready_OK(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	f.helloAll()
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Errorf("ready = %v（nil のはず）", err)
	}
}

// 線が 1 本でも hello を受けていなければ、cap を過ぎてエラー。
func TestWaveTabs_Ready_ErrorWhenSomeLineHasNoHello(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	f.hello(0) // 線 1 は hello がまだ
	if err := wtReady(t, w, l70Ms(100)); err == nil {
		t.Error("hello を受けていない線があるのに、ready が nil")
	}
	f.hello(1)
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Errorf("全部の線が hello を受けたあとの ready = %v（nil のはず）", err)
	}
}

// 静かな時間（quietFor＝1.5 秒）が続く前に cap（1 秒）を過ぎたらエラー（cap を短くして、エラーになる道を速く確かめる）。
func TestWaveTabs_Ready_ErrorWhenCapIsShorterThanQuietTime(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	if err := wtReady(t, w, 1*sec); err == nil {
		t.Error("cap（1 秒）が quietFor（1.5 秒）より短いのに、ready が nil")
	}
}

// 崩れた線（サーバーに閉じられた）があればエラー。
func TestWaveTabs_Ready_ErrorWhenALineCollapsed(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	f.helloAll()
	f.line(1).serverClose()
	if err := wtReady(t, w, 60*sec); err == nil {
		t.Error("崩れた線があるのに、ready が nil")
	}
}

// 準備の失敗（runWatch.PrepFail）があればエラー（準備で崩れた）。
func TestWaveTabs_Ready_ErrorWhenPrepFailed(t *testing.T) {
	f := wtNew(t)
	f.setOverride(func(c *wtCall) (bool, int, string, error) {
		if c.kind == "unread" {
			return true, 500, "", nil
		}
		return false, 0, "", nil
	})
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	if err := wtReady(t, w, 60*sec); err == nil {
		t.Error("準備で失敗した読みがあるのに、ready が nil")
	}
	if f.rw.PrepFail() == nil {
		t.Error("準備の失敗が runWatch.PrepFail に残っていない")
	}
}

// 返事待ちが 0 にならなければ（読みが止まったまま）、cap を過ぎてエラー。
func TestWaveTabs_Ready_ErrorWhileARequestIsInFlight(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	h := f.hold("workspace")
	f.hello(0)
	f.waitArrived(h)
	if err := wtReady(t, w, 2*sec); err == nil {
		t.Error("読みが止まったままなのに、ready が nil")
	}
}

// ================= seen・expect（K9） =================

// measure のときの控えを引いた差の最小（seen）と、期待とずれた線の数（expect）。
func TestWaveTabs_SeenAndExpect(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(3), 1, 0))
	f.helloAll()
	// measure の前に、message を 1 回ずつ（控えに入る分）。
	for i := 0; i < 3; i++ {
		f.line(i).emit(wtMsg(11))
	}
	f.waitKinds(3, "unread")
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	w.measure(f.now(), 0)
	// measure のあと：線 0・1 に message 3 回、線 2 に 2 回。read を線 0 にだけ 1 回。
	for n := int64(0); n < 3; n++ {
		f.line(0).emit(wtMsg(20 + n))
		f.line(1).emit(wtMsg(20 + n))
		if n < 2 {
			f.line(2).emit(wtMsg(20 + n))
		}
	}
	f.line(0).emit(WSEvent{Type: "read", WorkspaceID: 7, ConversationID: 9, Seq: 1})

	seen := w.seen()
	if seen["message"] != 2 {
		t.Errorf("seen[message] = %d（3・3・2 の最小 2 のはず。measure の前の 1 回は引く）", seen["message"])
	}
	if seen["hello"] != 0 {
		t.Errorf("seen[hello] = %d（hello は measure の前に届いたので 0 のはず）", seen["hello"])
	}
	if seen["read"] != 0 {
		t.Errorf("seen[read] = %d（線 0 だけ 1 回。最小は 0 のはず）", seen["read"])
	}
	for _, tc := range []struct {
		typ  string
		want int
		bad  int
	}{
		{"message", 3, 1},  // 線 2 だけ 2 回でずれ
		{"message", 2, 2},  // 線 0・1 が 3 回でずれ
		{"hello", 0, 0},    // 全員ちょうど
		{"channels", 1, 3}, // 全員 0 回でずれ
		{"read", 0, 1},     // 線 0 だけ 1 回でずれ
	} {
		if bad := w.expect(tc.typ, tc.want); bad != tc.bad {
			t.Errorf("expect(%q, %d) = %d（ずれた線 %d のはず）", tc.typ, tc.want, bad, tc.bad)
		}
	}
	wtFinish(t, w, wtLong)
}

// ================= 表 2：片づけの道 =================

// wtAssertQuiet は、片づけのあとに、読みが動いていないことと、止めたあとの知らせで読みが増えないことを確かめる。
func wtAssertQuiet(t *testing.T, f *wtFx) {
	t.Helper()
	if n := f.inflight.Load(); n != 0 {
		t.Errorf("読みが %d 本、動いたまま", n)
	}
	before := len(f.allCalls())
	for i := 0; i < f.lineCount(); i++ {
		f.line(i).emit(wtMsg(99))
		f.line(i).emit(WSEvent{Type: "resync"})
	}
	if after := len(f.allCalls()); after != before {
		t.Errorf("片づけのあとの知らせで読みが増えた: %d → %d", before, after)
	}
}

// P-normal：通常。最初の待ち → 閉じられた線を数える（0）→ shutdown → 線は 1 本 1 回ずつ閉じる。
func TestWaveTabs_P_normal(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 2, 0))
	if f.lineCount() != 4 {
		t.Fatalf("人 2 × タブ 2 ＝ 線 4 本のはずが %d 本", f.lineCount())
	}
	f.helloAll()
	f.waitKinds(4, "unread")
	if closed := wtFinish(t, w, wtLong); closed != 0 {
		t.Errorf("閉じられた線は 0 のはずが %d", closed)
	}
	for i := 0; i < 4; i++ {
		if n := f.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
		}
	}
	if n := wtFetchesOf(w); n < 4 {
		t.Errorf("読みの数 %d（4 つのタブが 1 回ずつ以上読んだはず）", n)
	}
	wtAssertQuiet(t, f)
}

// P-dial1：Dial が 1 本目で失敗。タブは動いていない。エラーを返す（Dial のエラーを包む）。
func TestWaveTabs_P_dial1(t *testing.T) {
	f := wtNew(t)
	f.failDialAt = 1
	w, err := f.tryOpen(wtSetup(wtPeople(2), 2, 0))
	if w != nil || !errors.Is(err, errWtDial) {
		t.Fatalf("w %v・err %v（nil と Dial のエラーのはず。問い 16）", w, err)
	}
	if f.dialCalls.Load() != 1 || f.lineCount() != 0 || len(f.allCalls()) != 0 {
		t.Errorf("Dial %d 回・線 %d 本・読み %d 回（1・0・0 のはず）", f.dialCalls.Load(), f.lineCount(), len(f.allCalls()))
	}
}

// P-dialN：Dial が最後の 1 本で失敗。つないだ線のタブが読み中・眠り中でも、止めて待って、つないだ線を全部閉じる。
func TestWaveTabs_P_dialN(t *testing.T) {
	for _, tc := range []struct {
		name   string
		jitter int
	}{
		{"読み中", 0},
		{"眠り中", 1000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := wtNew(t)
			f.blockAll.Store(true) // 読みは、止める合図が出るまで戻らない
			f.failDialAt = 3
			slept := make(chan struct{}, 16)
			if tc.jitter > 0 {
				// 眠りは、止める合図が出るまで戻らない偽。眠りに入ったら slept に送る。
				f.sleepFn = func(c context.Context, _ time.Duration) bool {
					slept <- struct{}{}
					select {
					case <-c.Done():
					case <-testwait.After():
					}
					return false
				}
			}
			f.beforeDialFail = func() {
				f.hello(0)
				f.hello(1)
				if tc.jitter == 0 {
					f.waitKinds(2, "unread")
					return
				}
				for range 2 {
					select {
					case <-slept:
					case <-testwait.After():
						t.Error("タブが眠りに入らない")
						return
					}
				}
			}
			w, err := f.tryOpen(wtSetup(wtPeople(3), 1, tc.jitter))
			if w != nil || !errors.Is(err, errWtDial) {
				t.Fatalf("w %v・err %v（nil と Dial のエラーのはず）", w, err)
			}
			for i := 0; i < 2; i++ {
				if n := f.line(i).closeCalls.Load(); n != 1 {
					t.Errorf("つないだ線 %d の Close が %d 回（1 回のはず）", i, n)
				}
			}
			if n := f.inflight.Load(); n != 0 {
				t.Errorf("読みが %d 本、動いたまま（止まって Wait が返るはず）", n)
			}
		})
	}
}

// P-parent：親の ctx が終わっても（Ctrl+C・stepCtx）、タブの係は止まらない。知らせで読む。止まるのは shutdown のときだけ。
func TestWaveTabs_P_parent(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	f.cancel() // 親の ctx を切る
	n := f.count("unread")
	f.line(0).emit(wtMsg(11))
	f.waitUntil("親を切ったあとも未読を読む", func() bool { return f.count("unread") > n })
	for _, c := range f.callsOf("unread")[n:] {
		if c.ctxErrAtEntry != nil {
			t.Errorf("親を切ったあとの読みの ctx が止まっている: %v（タブは親で止めない）", c.ctxErrAtEntry)
		}
	}
	if closed := wtFinish(t, w, wtLong); closed != 0 {
		t.Errorf("閉じられた線 %d（0 のはず）", closed)
	}
}

// P-close5：線を閉じ始めたとき、どのタブも読んでいない・読みの止める合図が出ている（閉じる間に読みが動かない）。
// 線 1 本の Close が 5 秒かかっても、読みの数は変わらない（Close の中で見る）。
func TestWaveTabs_P_close5(t *testing.T) {
	f := wtNew(t)
	f.blockAll.Store(true)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	f.helloAll()
	f.waitKinds(2, "unread", "workspace", "list")
	var once sync.Once
	var inflightAtClose atomic.Int64
	inflightAtClose.Store(-1)
	var liveCtx atomic.Int64
	var callsAtClose, callsAfterClose atomic.Int64
	f.onClose = func(*wtLine) {
		once.Do(func() {
			inflightAtClose.Store(f.inflight.Load())
			n := 0
			for _, c := range f.allCalls() {
				if c.ctx.Err() == nil {
					n++
				}
			}
			liveCtx.Store(int64(n))
			callsAtClose.Store(int64(len(f.allCalls())))
		})
	}
	wtFinish(t, w, 0) // 読みは止まったまま → 上限の道（打ち切る）
	callsAfterClose.Store(int64(len(f.allCalls())))
	if n := inflightAtClose.Load(); n != 0 {
		t.Errorf("線を閉じ始めたとき、読みが %d 本動いていた（0 のはず。-1 は Close が呼ばれていない）", n)
	}
	if n := liveCtx.Load(); n != 0 {
		t.Errorf("線を閉じ始めたとき、止める合図が出ていない読みが %d 本", n)
	}
	if callsAtClose.Load() != callsAfterClose.Load() {
		t.Errorf("線を閉じる間に読みが増えた: %d → %d", callsAtClose.Load(), callsAfterClose.Load())
	}
}

// P-twice：S2 を続けて 2 回（tabs=1 のあと tabs=3）。前の回の係・goroutine は残らない。
func TestWaveTabs_P_twice(t *testing.T) {
	f := wtNew(t)
	w1 := f.open(wtSetup(wtPeople(1), 1, 0))
	f.hello(0)
	f.waitKinds(1, wtKinds...)
	wtFinish(t, w1, wtLong)
	if n := f.inflight.Load(); n != 0 {
		t.Fatalf("1 回目のあと、読みが %d 本、動いたまま", n)
	}
	w2 := f.open(wtSetup(wtPeople(1), 3, 0))
	if f.lineCount() != 4 {
		t.Fatalf("線 %d 本（1 回目 1 本 + 2 回目 3 本のはず）", f.lineCount())
	}
	for i := 1; i < 4; i++ {
		f.hello(i)
	}
	f.waitKinds(4, "unread")
	// 1 回目の線に知らせを届けても、1 回目のタブは読まない。2 回目のタブの読みはまだ動いていることがあるので、
	// 全体の HTTP の数ではなく、1 回目のタブの数で見る（全体で見ると、2 回目の読みが遅れて入っただけで落ちる）。
	n1 := wtFetchesOf(w1)
	f.line(0).emit(wtMsg(11))
	if got := wtFetchesOf(w1); got != n1 {
		t.Errorf("1 回目の線の知らせで、1 回目のタブの読みが増えた: %d → %d", n1, got)
	}
	wtFinish(t, w2, wtLong)
	wtAssertQuiet(t, f)
}

// P-slow：線がサーバーに閉じられた。閉じられた線の数に 1（こちらで閉じる前に数える）。自分で閉じた線は数えない。
func TestWaveTabs_P_slow(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(3), 1, 0))
	f.helloAll()
	f.waitKinds(3, "unread")
	f.line(1).serverClose()
	if closed := wtFinish(t, w, wtLong); closed != 1 {
		t.Errorf("閉じられた線 %d（サーバーに閉じられた 1 本だけのはず。こちらが閉じた 2 本は数えない）", closed)
	}
	// ほかの線は、こちらで 1 回ずつ閉じた。
	for _, i := range []int{0, 2} {
		if n := f.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
		}
	}
}

// P-slow（片づけのあとの closed の合図）：自分で閉じた線の closed が、片づけのあとに届いても、数は変わらない（N4・N9）。
func TestWaveTabs_P_slow_SelfCloseSignalIsNotCounted(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 1, 0))
	f.helloAll()
	f.waitKinds(2, "unread")
	if err := wtReady(t, w, 10*sec); err != nil {
		t.Fatalf("ready: %v", err)
	}
	f.rwMeasure()
	w.measure(f.now(), 0)
	if closed := wtFinish(t, w, wtLong); closed != 0 {
		t.Fatalf("閉じられた線 %d（0 のはず）", closed)
	}
	l70Within(t, "closed の合図", f.bg.Wait) // 偽の線が別の流れで呼ぶ closed(err) が全部終わるのを待つ
	// 自分で閉じた線の closed の合図は、崩れた（runWatch の失敗）にならない。
	if f.rw.First() != nil || f.rw.Collapsed() {
		t.Errorf("自分で閉じた線の合図で崩れた扱いになった: First=%+v", f.rw.First())
	}
}

// P-limit：finish の待ちが上限を過ぎる（読みが終わらない）。閉じられた線を数えてから shutdown。
// stopTabs で切れた読みは、読み 1 回ごとに aborted+1（Tally・runWatch の失敗には入れない）。自分で閉じた線は数えない。
func TestWaveTabs_P_limit(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	f.rwMeasure()
	w.measure(f.now(), 0)
	f.blockAll.Store(true)
	f.hello(0)
	f.waitKinds(1, "unread", "after", "workspace", "list", "profiles") // 読み中が 5 本（会話の列は after で止まる）
	closed := wtFinish(t, w, 0)
	if closed != 0 {
		t.Errorf("閉じられた線 %d（0 のはず。自分で閉じた線は数えない）", closed)
	}
	if n := wtAbortedOf(w); n != 5 {
		t.Errorf("打ち切った数 %d（未読・会話の列・ワークスペース・一覧・名簿の 5 本のはず。問い 18）", n)
	}
	for _, row := range []string{wtRowUnread, wtRowPane, wtRowWS, wtRowList, wtRowRoster} {
		if s := wtTallyOf(w, row); !wtEmpty(s) {
			t.Errorf("打ち切った読みを行 %s の Tally に入れた: %+v", row, s)
		}
	}
	if f.rw.First() != nil || f.rw.Collapsed() {
		t.Errorf("打ち切った読みを失敗にした: First=%+v", f.rw.First())
	}
}

// P-limit（眠り中）：眠ったまま打たなかった読みも、読み 1 回ごとに aborted+1（OnDrop）。
func TestWaveTabs_P_limit_SleepingReadIsAborted(t *testing.T) {
	f := wtNew(t)
	slept := make(chan struct{}, 4)
	f.sleepFn = func(c context.Context, _ time.Duration) bool {
		slept <- struct{}{}
		select {
		case <-c.Done():
		case <-testwait.After():
		}
		return false
	}
	f.blockAll.Store(true)
	w := f.open(wtSetup(wtPeople(1), 1, 1000))
	f.hello(0)
	select {
	case <-slept:
	case <-testwait.After():
		t.Fatal("未読が眠りに入らない")
	}
	wtFinish(t, w, 0)
	// 5 つの部品（会話の列・未読・ワークスペース・一覧・名簿）が、どれも眠ったまま＝5（L-70 で全部をずらした）。
	if n := wtAbortedOf(w); n != 5 {
		t.Errorf("打ち切った数 %d（眠り中の 5 のはず）", n)
	}
	for _, k := range wtKinds {
		if f.count(k) != 0 {
			t.Errorf("眠ったままの %s が打たれた（%d 回）", k, f.count(k))
		}
	}
}

// P-recancel：shutdown は何度呼んでも（同時でも）1 回だけ動く。線の Close は 1 本 1 回。
func TestWaveTabs_P_recancel(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(2), 2, 0))
	f.helloAll()
	f.waitKinds(4, "unread")
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.shutdown()
		}()
	}
	l70Within(t, "shutdown の同時呼び出し", wg.Wait)
	w.shutdown()
	for i := 0; i < f.lineCount(); i++ {
		if n := f.line(i).closeCalls.Load(); n != 1 {
			t.Errorf("線 %d の Close が %d 回（1 回のはず）", i, n)
		}
	}
	wtAssertQuiet(t, f)
}

// ================= 線の崩れ → 回の記録（表 J の Fail。担当の報告の「足したほうがよい場面」1） =================

// 測るの段にサーバーに閉じられた線は、回の記録で崩れた（行「線」・種類 "closed"）。準備の段なら PrepFail だけ。
func TestWaveTabs_CollapseReachesRunWatch(t *testing.T) {
	t.Run("測るの段", func(t *testing.T) {
		f := wtNew(t)
		w := f.open(wtSetup(wtPeople(2), 1, 0))
		f.helloAll()
		f.waitKinds(2, "unread")
		if err := wtReady(t, w, 10*sec); err != nil {
			t.Fatalf("ready: %v", err)
		}
		w.measure(f.now(), 0)
		f.line(1).serverClose()
		if !f.rw.Collapsed() {
			t.Fatal("閉じられた線があるのに、崩れたになっていない")
		}
		if first := f.rw.First(); first == nil || first.Row != rowLine || first.Kind != lineClosed {
			t.Errorf("最初の失敗 %+v（行 %q・種類 %q のはず）", first, rowLine, lineClosed)
		}
		wtFinish(t, w, wtLong)
	})
	t.Run("準備の段", func(t *testing.T) {
		f := wtNew(t)
		w := f.open(wtSetup(wtPeople(2), 1, 0))
		f.helloAll()
		f.waitKinds(2, "unread")
		f.line(0).serverClose()
		if f.rw.Collapsed() {
			t.Error("準備の段の崩れで、崩れたになった（PrepFail だけのはず）")
		}
		if p := f.rw.PrepFail(); p == nil || p.Row != rowLine {
			t.Errorf("準備の失敗 %+v（行 %q のはず）", p, rowLine)
		}
		if err := wtReady(t, w, 10*sec); err == nil {
			t.Error("準備で線が崩れたのに ready が nil")
		}
		wtFinish(t, w, wtLong)
	})
}

// ready に渡した ctx が切れたら、ctx のエラーで戻る（落ち着くまで待ち続けない）。
func TestWaveTabs_Ready_CtxCanceled(t *testing.T) {
	f := wtNew(t)
	w := f.open(wtSetup(wtPeople(1), 1, 0))
	// hello を送らない：落ち着かないまま、ctx を切る。
	c, cancel := context.WithCancel(testwait.Context(t))
	cancel()
	var err error
	l70Within(t, "ready", func() { err = w.ready(c, time.Hour) })
	if !errors.Is(err, context.Canceled) {
		t.Errorf("ready = %v（context.Canceled のはず）", err)
	}
	wtFinish(t, w, wtLong)
}
