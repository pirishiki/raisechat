package bench

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// screenRequestWait は、画面の呼び出しの期限（web/src/api/client.ts:77 の REQUEST_TIMEOUT_MS。K10・F19）。
const screenRequestWait = 20 * time.Second

// quietFor は、準備の落ち着き待ちで「静か」が続く長さ（ずらす幅の上限 1 秒＋0.5 秒。DB 設計書 7.7 の表 L）。
const quietFor = 1500 * time.Millisecond

// readyPoll は、準備の落ち着き待ちで見る間隔。
const readyPoll = 50 * time.Millisecond

// prepCap は、準備（hello・最初の既読・落ち着き）の上限。
const prepCap = 60 * time.Second

// 回の行の名前（K5）。
const (
	rowUnreadMsg  = "未読（知らせ起点）"
	rowUnreadRead = "未読（既読起点）"
	rowPane       = "会話の列"
	rowWorkspace  = "ワークスペース"
	rowList       = "ワークスペース一覧"
	rowRoster     = "名簿"
	rowRead       = "既読の送信"
)

// waveReadRows は、タブが数える行（並びは結果に書く順）。
var waveReadRows = []string{rowUnreadMsg, rowUnreadRead, rowPane, rowWorkspace, rowList, rowRoster, rowRead}

// waveRows は、行ごとの数える入れ物。
// wait・answer は、t の速さに入った読みの内訳（L-88・Q-592）：待ち（知らせ → 打ち始め。わざとずらす分と、前の読みの終わりを待つ分）と、
// 答え（打ち始め → 返事）。どの読みも「待ち＋答え＝速さ」で、数は t の成功と同じ。
type waveRows struct{ t, wait, answer map[string]*Tally }

func newWaveRows(start time.Time, warmup time.Duration) *waveRows {
	r := &waveRows{t: map[string]*Tally{}, wait: map[string]*Tally{}, answer: map[string]*Tally{}}
	for _, name := range waveReadRows {
		r.t[name] = NewTally(start, warmup, okStatuses...)
		r.wait[name] = NewTally(start, warmup, okStatuses...)
		r.answer[name] = NewTally(start, warmup, okStatuses...)
	}
	return r
}

// split は、読み 1 回を待ちと答えに分けて数える。速さに入らない読み（知らせの時刻がない・期待しない返事）は数えない。
// 温まりの間かは、行と同じく知らせの時刻（since）で決める（行と内訳で、入る読みがずれないように）。
func (r *waveRows) split(row string, since, began, end time.Time, status int, err error) {
	if since.IsZero() || !slices.Contains(okStatuses, status) {
		return
	}
	r.wait[row].AddSince(since, since, began, status, err)
	r.answer[row].AddSince(since, began, end, status, err)
}

// splitText は、行ごとの内訳の文（ミリ秒）。1 件もない行は出さない。
func (r *waveRows) splitText() map[string]string {
	out := map[string]string{}
	for _, row := range waveReadRows {
		w, a := r.wait[row].Summary(), r.answer[row].Summary()
		if w.OK == 0 {
			continue
		}
		out[row] = fmt.Sprintf("待ち 50%% %.1f・95%% %.1f／答え 50%% %.1f・95%% %.1f",
			millis(w.P50), millis(w.P95), millis(a.P50), millis(a.P95))
	}
	return out
}

// discardRows は、準備の間の「捨てる入れ物」（どの返事も、温まりより前として数えない）。
func discardRows() *waveRows { return newWaveRows(time.Unix(math.MaxInt32, 0), 0) }

// wavePerson は、タブを持つ人 1 人。Roster は名簿のまねが覚えている人（X4）。
type wavePerson struct {
	Token  string
	Roster []int64
}

// waveSetup は、タブの集まりの作り方（DB 設計書 7.7 の表 L）。
type waveSetup struct {
	Start    PaneStart
	People   []wavePerson
	Tabs     int
	JitterMs int
}

// waveDeps は、タブの集まりが外とやり取りする所（テストで差しかえる）。
type waveDeps struct {
	Dial      func(c context.Context, token string, on func(WSEvent), closed func(error)) (s2Line, error)
	Do        func(c context.Context, token, method, path string, body any) (int, []byte, error)
	Now       func() time.Time
	Sleep     func(c context.Context, d time.Duration) bool
	Rand      func(n int) int
	AfterFunc func(d time.Duration, f func()) (stop func() bool)
}

// statusError は、期待しない status の返事（会話の列の読みを失敗で止めるため）。
type statusError struct{ status int }

func (e statusError) Error() string { return fmt.Sprintf("status %d", e.status) }

// errBadShape は、返事の形が読めないとき。
var errBadShape = errors.New("返事の形が合わない")

// noticeReader は、知らせで読み直す部品（ワークスペース・一覧）。
type noticeReader interface {
	OnEvent()
	Wait()
	Fetches() int
}

// rosterReader は、名簿の部品。
type rosterReader interface {
	OnResync()
	Wait()
	Pages() int
}

// screenTab は、1 つのタブ（画面のまね全部。DB 設計書 7.7 の表 I）。
type screenTab struct {
	ws     int64
	unread *UnreadTab
	pane   *PaneMimic
	// wsTab・list・roster は、ずらす幅があれば今の画面の形（SpreadTab・SpreadRoster）、
	// 0 なら L-70 を直す前の形（すぐ打ち直す LatestTab・並んで走る RosterTab）。直す前と後を同じ道具でくらべるため。
	wsTab  noticeReader
	list   noticeReader
	roster rosterReader
	reads  *ReadSender // 1 人の最初のタブだけ（ほかは nil）

	mu sync.Mutex
	// pending は、未読のまだ答えていない知らせのうち、いちばん早い時刻。byRead は、その知らせが read か。
	pending time.Time
	byRead  bool
	// since・sinceRead は、今の読みの起点（take が置く）。
	since     time.Time
	sinceRead bool
}

// mark は、未読の起点を置く（空のときだけ）。
func (t *screenTab) mark(now time.Time, byRead bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.pending.IsZero() {
		t.pending, t.byRead = now, byRead
	}
}

// take は、未読の読み始めに起点を取って空にする（未読の部品の鍵の中で呼ばれる＝JitterOptions.OnStart）。
func (t *screenTab) take() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.since, t.sinceRead = t.pending, t.byRead
	t.pending, t.byRead = time.Time{}, false
}

// taken は、今の読みの起点。
func (t *screenTab) taken() (time.Time, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.since, t.sinceRead
}

// on は、線から来た知らせを部品に配る（表 I）。鍵を持ったまま HTTP を待たない（部品は自分の流れで打つ）。
func (t *screenTab) on(now func() time.Time, ev WSEvent) {
	switch ev.Type {
	case "message", "message_changed", "channels", "members", "resync":
		t.unread.onEvent(ev.Type, func() { t.mark(now(), false) })
	case "read":
		t.unread.onEventNow(func() { t.mark(now(), true) })
	}
	t.pane.OnEvent(ev)
	switch ev.Type {
	case "channels", "members":
		if ev.WorkspaceID == t.ws {
			t.wsTab.OnEvent()
		}
	case "resync":
		t.wsTab.OnEvent()
	}
	if ev.Type == "members" || ev.Type == "resync" {
		t.list.OnEvent()
	}
	if ev.Type == "resync" {
		t.roster.OnResync()
	}
}

// wait は、全部の部品の読みの終わりを待つ（N11）。会話の列 → 既読 → 未読の順：会話の列の読みが既読を頼み、
// 既読の送り終わりが未読を読ませるので、頼む側が終わってから頼まれる側を待つ（止める合図のあとは、どの部品も新しく打たない）。
func (t *screenTab) wait() {
	t.pane.Wait()
	if t.reads != nil {
		t.reads.Wait()
	}
	t.unread.Wait()
	t.wsTab.Wait()
	t.list.Wait()
	t.roster.Wait()
}

// fetches は、そのタブが打った HTTP の数。
func (t *screenTab) fetches() int {
	// 名簿はページ（HTTP）の数で数える（V9）。
	n := t.unread.Fetches() + t.pane.Fetches() + t.wsTab.Fetches() + t.list.Fetches() + t.roster.Pages()
	if t.reads != nil {
		n += t.reads.Posts()
	}
	return n
}

// waveTabs は、S2・S7・S8 のタブの集まり（表 L。片づけの道は表 2 と同じ）。
type waveTabs struct {
	s      waveSetup
	watch  *runWatch
	d      waveDeps
	tabCtx context.Context

	stopTabs context.CancelFunc
	tabs     []*screenTab
	lines    []*ScreenLine
	rows     atomic.Pointer[waveRows]
	// aborted は、止める合図で切れた・打たずに終わった読み（どの行も）。restarts は、打ち直しでやめた読み。
	aborted, restarts atomic.Int64
	// inflight は、全部の部品の、返事を待っている HTTP の数（準備の落ち着き待ちに使う）。
	inflight atomic.Int64

	mu   sync.Mutex
	base []map[string]int // measure のときの線ごとの Counts

	drained chan struct{}
	once    sync.Once
}

// openWaveTabs は、人ごとに Tabs 本のタブを作って線をつなぐ。つなげなかったら、作ったものを片づけてからエラー（P-dial1・P-dialN）。
// 返した waveTabs は、finish か shutdown で必ず片づける。
func openWaveTabs(ctx context.Context, s waveSetup, w *runWatch, d waveDeps) (*waveTabs, error) {
	if d.Dial == nil || d.Do == nil || w == nil {
		panic("openWaveTabs: Dial・Do・runWatch が nil です")
	}
	if err := CheckUnreadJitterMs(s.JitterMs); err != nil {
		return nil, err
	}
	if s.Tabs <= 0 {
		return nil, errors.New("タブの数は 1 以上にしてください")
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	// タブの係は、親の ctx（Ctrl+C・stepCtx）では止めない（表 2 の P-parent）。止めるのは shutdown の stopTabs だけ。
	tabCtx, stop := context.WithCancel(context.WithoutCancel(ctx))
	wt := &waveTabs{s: s, watch: w, d: d, tabCtx: tabCtx, stopTabs: stop}
	wt.rows.Store(discardRows())
	for _, p := range s.People {
		for i := range s.Tabs {
			t, err := wt.newTab(p, i == 0)
			if err != nil {
				wt.shutdown()
				return nil, err
			}
			// タブは、線をつなぐ前に名簿に入れる（つなぐのに失敗しても、片づけで必ず止めて待つため）。
			wt.tabs = append(wt.tabs, t)
			tok := p.Token
			line := NewScreenLine(tabCtx, LineDeps{
				Dial: func(c context.Context, on func(WSEvent), closed func(error)) (s2Line, error) {
					return d.Dial(c, tok, on, closed)
				},
				Now: d.Now, AfterFunc: d.AfterFunc, Rand: d.Rand,
				OnCollapse: func(why string, at time.Time) { w.Fail(rowLine, why, at) },
			}, func(ev WSEvent) { t.on(d.Now, ev) })
			wt.lines = append(wt.lines, line)
			if err := line.Open(); err != nil {
				wt.shutdown()
				return nil, fmt.Errorf("/ws につなげません（%d 本目）: %w", len(wt.lines), err)
			}
		}
	}
	return wt, nil
}

// newTab は、タブ 1 つの部品を作る（表 I）。watching は、その人の最初のタブ（既読を送る）。
func (wt *waveTabs) newTab(p wavePerson, watching bool) (*screenTab, error) {
	st := wt.s.Start
	t := &screenTab{ws: st.WorkspaceID}
	tok := p.Token
	drop := func() { wt.aborted.Add(1) }
	paneRange, unreadRange, otherRange := spreadRanges(wt.s.JitterMs)
	jitter := func(r spreadRange) JitterOptions {
		return JitterOptions{MinMs: r.MinMs, WidthMs: r.WidthMs, Rand: wt.d.Rand, Sleep: wt.d.Sleep, OnDrop: drop}
	}

	uo := jitter(unreadRange)
	uo.OnStart = t.take
	unread, err := NewUnreadTabJitter(wt.tabCtx, func(c context.Context) error {
		since, byRead := t.taken()
		row := rowUnreadMsg
		if byRead && !since.IsZero() {
			row = rowUnreadRead
		}
		status, _, began, end, err := wt.do(c, tok, http.MethodGet, "/api/unread", nil, row, nil)
		wt.tally(row, c, since, began, end, status, err)
		return err
	}, uo)
	if err != nil {
		return nil, err
	}
	t.unread = unread

	if watching {
		path := fmt.Sprintf("/api/workspaces/%d/conversations/%d/read", st.WorkspaceID, st.ConversationID)
		t.reads = NewReadSender(wt.tabCtx, func(c context.Context, seq int64) error {
			status, _, began, end, err := wt.do(c, tok, http.MethodPost, path, map[string]any{"seq": seq}, rowRead, nil)
			// 既読の送信の速さは、呼んだ時刻（打ち始め）から返事まで（K4）。
			wt.tally(rowRead, c, began, began, end, status, err)
			return err
		}, func() { t.unread.OnEventNow() })
	}

	mp := messagesPath(st.WorkspaceID, st.ConversationID)
	var onSeen func(int64)
	if t.reads != nil {
		onSeen = t.reads.Request
	}
	t.pane = NewPaneMimic(wt.tabCtx, st, PaneDeps{
		After: func(c context.Context, seq int64) (AfterPage, error) {
			var page AfterPage
			err := wt.getJSON(c, tok, mp+"?after="+strconv.FormatInt(seq, 10), func(b []byte) error {
				var r struct {
					Messages []struct {
						Seq int64 `json:"seq"`
					} `json:"messages"`
					HasNewer *bool `json:"has_newer"`
					LastSeq  int64 `json:"last_seq"`
				}
				if json.Unmarshal(b, &r) != nil || r.HasNewer == nil {
					return errBadShape
				}
				page = AfterPage{Count: len(r.Messages), HasNewer: *r.HasNewer, LastSeq: r.LastSeq}
				if n := len(r.Messages); n > 0 {
					page.LastMessageSeq = r.Messages[n-1].Seq
				}
				return nil
			})
			return page, err
		},
		Changes: func(c context.Context, cursor int64) (ChangesPage, error) {
			var page ChangesPage
			err := wt.getJSON(c, tok, mp+"?changed_after="+strconv.FormatInt(cursor, 10), func(b []byte) error {
				var r struct {
					Messages []struct {
						ChangeSeq int64 `json:"change_seq"`
					} `json:"messages"`
					HasMore *bool `json:"has_more"`
					LastSeq int64 `json:"last_seq"`
				}
				if json.Unmarshal(b, &r) != nil || r.HasMore == nil {
					return errBadShape
				}
				page = ChangesPage{Count: len(r.Messages), HasMore: *r.HasMore, LastSeq: r.LastSeq}
				for _, m := range r.Messages {
					page.MaxChangeSeq = max(page.MaxChangeSeq, m.ChangeSeq)
				}
				return nil
			})
			return page, err
		},
		OnSeen: onSeen,
		Now:    wt.d.Now,
		Count: func(c context.Context, since, began, end time.Time, err error) {
			wt.tally(rowPane, c, since, began, end, statusOf(err), err)
		},
		OnDrop: drop,
		Jitter: jitter(paneRange),
	})

	latest := func(row, path string) noticeReader {
		if wt.s.JitterMs > 0 {
			return NewSpreadTab(wt.tabCtx, func(c context.Context, since time.Time) error {
				status, _, began, end, err := wt.do(c, tok, http.MethodGet, path, nil, row, nil)
				wt.tally(row, c, since, began, end, status, err)
				return err
			}, wt.d.Now, jitter(otherRange))
		}
		return NewLatestTab(wt.tabCtx, func(c context.Context, since time.Time) func(bool) {
			status, _, began, end, err := wt.do(c, tok, http.MethodGet, path, nil, row, nil)
			// 数えるかは、LatestTab が鍵の中で決めた counted で決める（V1・表 B2）。
			return func(counted bool) { wt.tallyLatest(row, c, counted, since, began, end, status, err) }
		}, wt.d.Now)
	}
	t.wsTab = latest(rowWorkspace, fmt.Sprintf("/api/workspaces/%d", st.WorkspaceID))
	t.list = latest(rowList, "/api/workspaces")

	profiles := func(c context.Context, ids []int64) error {
		parts := make([]string, len(ids))
		for i, id := range ids {
			parts[i] = strconv.FormatInt(id, 10)
		}
		status, _, began, end, err := wt.do(c, tok, http.MethodGet, "/api/users/profiles?ids="+strings.Join(parts, ","), nil, rowRoster, nil)
		// 速さは flush の最後のページだけ（起点は flush を始めた理由の resync。表 I）。途中のページは成否だけ。
		since := time.Time{}
		if RosterLast(c) {
			since = RosterSince(c)
		}
		wt.tally(rowRoster, c, since, began, end, status, err)
		return err
	}
	if wt.s.JitterMs > 0 {
		t.roster = NewSpreadRoster(wt.tabCtx, p.Roster, profiles, wt.d.Now, jitter(otherRange))
	} else {
		// 名簿の 0ms の待ちは本物の待ち（AfterFunc は線の hello・無音・つなぎ直しの待ちだけに使う＝表 L）。
		t.roster = NewRosterTab(wt.tabCtx, p.Roster, profiles, RosterOptions{Now: wt.d.Now, OnDrop: drop})
	}
	return t, nil
}

// statusOf は、会話の列の読み直し 1 回の status（成功は 200、期待しない返事はその status、ほかは 0）。
func statusOf(err error) int {
	var se statusError
	switch {
	case err == nil:
		return http.StatusOK
	case errors.As(err, &se):
		return se.status
	}
	// 形の読めない返事・つながらない・止める合図は 0（失敗に数える。止める合図かは tally が先に見る）。
	return 0
}

// getJSON は、会話の列の 1 ページを読む。期待しない status は statusError、形が読めなければ errBadShape。
// 形の確かめは do の中で、回の記録に返事を渡す前にする（成功と失敗の両方に入れないため。V4）。
func (wt *waveTabs) getJSON(c context.Context, tok, path string, parse func([]byte) error) error {
	status, _, _, _, err := wt.do(c, tok, http.MethodGet, path, nil, rowPane, func(status int, body []byte) error {
		if !slices.Contains(okStatuses, status) {
			// status の失敗は回の記録が status で見る。
			return nil
		}
		if parse(body) != nil {
			// 返事は 200 でも、形が読めなければ画面は失敗として扱う。
			return errBadShape
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !slices.Contains(okStatuses, status) {
		return statusError{status}
	}
	return nil
}

// classify は、読み 1 回が「止める合図で切れた」か「打ち直しでやめた」か（N3：両方なら止める合図を先に見る）。
// どちらも、エラーが本当に取り消し（context.Canceled）のときだけ（返事が届いてからやめられた読みは、成功・失敗のまま。V1）。
func (wt *waveTabs) classify(c context.Context, err error) (stopped, restarted bool) {
	// 止める合図はタブの ctx で見る（読みの ctx は打ち直しでもやめられるため）。決まりは S2 の表 1 と同じ s2Stopped。
	if s2Stopped(wt.tabCtx, err) {
		return true, false
	}
	// 本物の HTTP（net/http）は、理由をつけて止めた読みに、その理由（ErrRestarted）を包んだエラーを返す
	// （context.Canceled は包まない。2026-12-22 の S7 の測りで確かめた）。どちらの形でも「取り消し」と見る。
	restarted = c.Err() != nil && errors.Is(context.Cause(c), ErrRestarted) &&
		(errors.Is(err, ErrRestarted) || errors.Is(err, context.Canceled))
	return false, restarted
}

// do は、HTTP を 1 本（期限は画面と同じ 20 秒）打ち、回の記録に打ち始めと返事を渡す。
// check は返事の形の確かめ（nil なら見ない）。回の記録に渡す前に見て、合わなければ err にする（V4）。
func (wt *waveTabs) do(c context.Context, tok, method, path string, body any, row string,
	check func(status int, body []byte) error) (int, []byte, time.Time, time.Time, error) {
	wt.inflight.Add(1)
	// 打ち始めの時刻は回の記録と同じもの（打った数を、その秒に足すため。V3）。
	began := wt.watch.Begin(row)
	rctx, cancel := context.WithTimeout(c, screenRequestWait)
	status, resp, err := wt.d.Do(rctx, tok, method, path, body)
	cancel()
	end := wt.d.Now()
	if err == nil && check != nil {
		err = check(status, resp)
	}
	abort := abortNone
	switch stopped, restarted := wt.classify(c, err); {
	case stopped:
		abort = abortStopped
	case restarted:
		abort = abortRestarted
	}
	wt.watch.End(row, began, end, status, err, abort)
	wt.inflight.Add(-1)
	return status, resp, began, end, err
}

// tally は、読み 1 回を行に数える（countS2Read の決まり）。打ち直す形の読みは tallyLatest。
func (wt *waveTabs) tally(row string, c context.Context, since, began, end time.Time, status int, err error) {
	stopped, _ := wt.classify(c, err)
	// 片づけに入ってから打ち始めた読みは、行に数えない（表 G の D。返事が成功でも失敗でも）。
	// 打ち切った読みの数は、片づけの分もふくめて数える（タブが打った HTTP の数と同じ範囲にする＝Q-577）。
	if !wt.watch.countsAt(began) {
		if stopped {
			wt.aborted.Add(1)
		}
		return
	}
	r := wt.rows.Load()
	countS2Read(r.t[row], &wt.aborted, stopped, since, began, end, status, err)
	if !stopped {
		r.split(row, since, began, end, status, err)
	}
}

// tallyLatest は、打ち直す形の読み 1 回を数える（表 B2）。counted は LatestTab が鍵の中で決めた「数える読みか」。
func (wt *waveTabs) tallyLatest(row string, c context.Context, counted bool, since, began, end time.Time, status int, err error) {
	stopped, restarted := wt.classify(c, err)
	// 片づけに入ってから打ち始めた読みは行に数えない。打ち切った・打ち直しでやめた数は、片づけの分もふくめる（Q-577）。
	if !wt.watch.countsAt(began) {
		// 下の switch と同じ順で見る。数える読み（counted）と失敗の返事は、片づけの分は行に入れないので何もしない。
		switch {
		case stopped:
			wt.aborted.Add(1)
		case counted:
		case restarted:
			wt.restarts.Add(1)
		case err != nil || !slices.Contains(okStatuses, status):
		default:
			wt.restarts.Add(1)
		}
		return
	}
	r := wt.rows.Load()
	t := r.t[row]
	switch {
	case stopped:
		// 止める合図を先に見る（N3）。
		wt.aborted.Add(1)
	case counted:
		countS2Read(t, &wt.aborted, false, since, began, end, status, err)
		r.split(row, since, began, end, status, err)
	case restarted:
		// FX-取り消し：返事の前にやめた。
		wt.restarts.Add(1)
	case err != nil || !slices.Contains(okStatuses, status):
		// FX-失敗：返事は失敗で届いていた。打ち直しに紛れさせず、失敗として数える（崩れた）。
		countS2Read(t, &wt.aborted, false, since, began, end, status, err)
	default:
		// FX-成功：返事は成功で届いたが、鍵を取る前に打ち直された。新しい読みが同じ起点に答えるので、やめたに 1。
		wt.restarts.Add(1)
	}
}

// measure は、準備を終えて、行の入れ物を入れかえ（start・warmup）、回の記録を温まりに進め、線ごとの数を控える。
func (wt *waveTabs) measure(start time.Time, warm time.Duration) {
	wt.rows.Store(newWaveRows(start, warm))
	wt.watch.Measure(start, warm)
	base := make([]map[string]int, len(wt.lines))
	for i, l := range wt.lines {
		base[i] = l.Counts()
	}
	wt.mu.Lock()
	wt.base = base
	wt.mu.Unlock()
}

// ready は、準備の落ち着き待ち（X1）：全部の線が hello を受け、返事待ちが 0 の状態が quietFor 続いたら nil。
// cap を過ぎた・崩れた線がある・準備の失敗があればエラー。
func (wt *waveTabs) ready(ctx context.Context, limit time.Duration) error {
	deadline := wt.d.Now().Add(limit)
	// 見る間隔の眠りは、差しかえた眠り（テストは偽の時計を進める）か SleepWait。
	sleep := wt.d.Sleep
	if sleep == nil {
		sleep = SleepWait
	}
	var quietSince time.Time
	for {
		// 止める合図（Ctrl+C）は、差しかえた眠りが ctx を見なくても、毎回先に見る。
		if err := ctx.Err(); err != nil {
			return err
		}
		if f := wt.watch.PrepFail(); f != nil {
			return fmt.Errorf("準備で崩れた（%s・%s）", f.Row, f.Kind)
		}
		hellos := true
		for _, l := range wt.lines {
			if c, why := l.Collapsed(); c {
				return fmt.Errorf("準備で崩れた（線・%s）", why)
			}
			if l.Counts()["hello"] < 1 {
				hellos = false
			}
		}
		now := wt.d.Now()
		if hellos && wt.inflight.Load() == 0 {
			if quietSince.IsZero() {
				quietSince = now
			}
			if now.Sub(quietSince) >= quietFor {
				return nil
			}
		} else {
			quietSince = time.Time{}
		}
		if !now.Before(deadline) {
			return fmt.Errorf("準備が %v で落ち着きません", limit)
		}
		if !sleep(ctx, readyPoll) {
			return ctx.Err()
		}
	}
}

// seen は、measure のときの控えを引いた、知らせの種類ごとの数の最小（全部の線で）。
func (wt *waveTabs) seen() map[string]int {
	diffs := wt.diffs()
	if len(diffs) == 0 {
		return map[string]int{}
	}
	keys := map[string]bool{}
	for _, d := range diffs {
		for k := range d {
			keys[k] = true
		}
	}
	out := map[string]int{}
	for k := range keys {
		// その線になかった種類は 0 と見る（map の空の値）。
		low := diffs[0][k]
		for _, d := range diffs[1:] {
			low = min(low, d[k])
		}
		out[k] = low
	}
	return out
}

// expect は、measure のときの控えを引いた typ の数が want でない線の数（K9）。
func (wt *waveTabs) expect(typ string, want int) (bad int) {
	for _, d := range wt.diffs() {
		if d[typ] != want {
			bad++
		}
	}
	return bad
}

// droppedTotal は、measure のときの控えを引いた、捨てた知らせ（dropped:*）の理由ごとの、全部の線の合計（V8）。
func (wt *waveTabs) droppedTotal() map[string]int {
	out := map[string]int{}
	for _, d := range wt.diffs() {
		for k, v := range d {
			if strings.HasPrefix(k, "dropped:") && v > 0 {
				out[k] += v
			}
		}
	}
	return out
}

// seenMax は、measure のときの控えを引いた typ の数の、線ごとの最大。
func (wt *waveTabs) seenMax(typ string) int {
	n := 0
	for _, d := range wt.diffs() {
		n = max(n, d[typ])
	}
	return n
}

func (wt *waveTabs) diffs() []map[string]int {
	wt.mu.Lock()
	base := wt.base
	wt.mu.Unlock()
	out := make([]map[string]int, len(wt.lines))
	for i, l := range wt.lines {
		d := l.Counts()
		if i < len(base) {
			for k, v := range base[i] {
				d[k] -= v
			}
		}
		out[i] = d
	}
	return out
}

// finish は、通常の終わり方（表 2 の P-normal）：部品の読みが終わるのを wait まで待ち、崩れた線を数えてから shutdown。
func (wt *waveTabs) finish(wait time.Duration) (collapsed int) {
	allDone := make(chan struct{})
	wt.drained = make(chan struct{})
	go func() {
		defer close(wt.drained)
		for _, t := range wt.tabs {
			t.wait()
		}
		close(allDone)
	}()
	select {
	case <-allDone:
	case <-time.After(wait):
	}
	// 崩れた線は、片づけで自分が閉じる前に数える（自分で閉じた線まで数えないため。表 2 の P-slow・N9）。
	for _, l := range wt.lines {
		if c, _ := l.Collapsed(); c {
			collapsed++
		}
	}
	wt.shutdown()
	return collapsed
}

// shutdown は、どの戻り方でも 1 回だけ動く片づけ（表 2 の P-recancel）：止める合図 → 全タブの wait →
// finish の待ちの goroutine の終わり → 線を全部閉じる。
func (wt *waveTabs) shutdown() {
	wt.once.Do(func() {
		wt.stopTabs()
		for _, t := range wt.tabs {
			t.wait()
		}
		if wt.drained != nil {
			<-wt.drained
		}
		for _, l := range wt.lines {
			l.Close()
		}
	})
}

// fetches は、全タブが打った HTTP の数。
func (wt *waveTabs) fetches() int {
	n := 0
	for _, t := range wt.tabs {
		n += t.fetches()
	}
	return n
}

// collapseReasons は、崩れた線の理由ごとの数。
func (wt *waveTabs) collapseReasons() map[string]int {
	out := map[string]int{}
	for _, l := range wt.lines {
		if c, why := l.Collapsed(); c {
			out[why]++
		}
	}
	return out
}
