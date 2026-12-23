package bench

// 確かめる決まり：DB 設計書 7.7「L-70 つなぎ」の表 K の `PaneDeps` に足すもの（`Now`・`Count`・`OnDrop`）。
//   - 起点の時刻：表 E で読み直しを頼んだ（OnEvent で読む）とき、空なら今の時刻（空のときだけ置く）。
//   - 読み直し 1 回（after の続き → changes の続き）の始めに起点を取って空にし、終わり（成功・失敗・止める合図）で Count を 1 回。
//     after の続き・changes の続き・もう 1 周があっても Count は 1 回。
//   - 読み中に来た知らせの起点は、次の読み直しへ（読み始めに空にしたあとに置かれるため）。
//   - Count が nil でも動く。Now が nil なら time.Now。
//   - OnDrop は、中の UnreadTab の OnDrop（止める合図で、打たずに終わった読み直し）。
//
// 時間では待たない。after・changes の HTTP（PaneDeps）は差しかえ、テストが「いつ・何を返すか」を手で決める（panemimic_test.go と同じ形）。
// 時計は偽の Now（ns の整数）。テストが、読みの始まる前・終わる前に時計を動かす。見切りは testwait.After だけ。
//
// 【読みとった前提。問い番号は報告の「問い」に対応】
//   - 問い 11：Count の began は「読み直し 1 回の始め」の Now()、end は「終わり」の Now()（1 回目の after を打つ前・最後の返事のあと）。
//   - 問い 11：読み直しを頼んだ知らせは、表 E で何かを頼む（trigger する）ものだけ。何もしない知らせ（読めた番号以下の message など）は、
//     起点を置かない。

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

type pcCall struct {
	kind string // "after" か "changes"
	arg  int64
	ret  chan pmRet
}

type pcCount struct {
	since, began, end time.Time
	err               error
}

type pcH struct {
	t      *testing.T
	ctx    context.Context
	cancel context.CancelFunc
	pane   *PaneMimic
	calls  chan *pcCall
	clock  atomic.Int64
	drops  atomic.Int64

	mu     sync.Mutex
	counts []pcCount
}

// pcStart は、読めた番号 10・変わった番号 3・seenAfter 0・seenChanges 0 で始まる会話（既読の送りは見ていない＝OnSeen は nil）。
var pcStart = PaneStart{WorkspaceID: pmWS, ConversationID: pmConv, SyncedSeq: 10, ChangeCursor: 3}

type pcOpts struct {
	nilCount bool
	nilNow   bool
}

func pcNew(t *testing.T, o pcOpts) *pcH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &pcH{t: t, ctx: ctx, cancel: cancel, calls: make(chan *pcCall, 64)}
	d := PaneDeps{
		After: func(c context.Context, seq int64) (AfterPage, error) {
			r := h.http("after", seq)
			return r.after, r.err
		},
		Changes: func(c context.Context, cursor int64) (ChangesPage, error) {
			r := h.http("changes", cursor)
			return r.changes, r.err
		},
		OnDrop: func() { h.drops.Add(1) },
	}
	if !o.nilNow {
		d.Now = func() time.Time { return at(h.clock.Load()) }
	}
	if !o.nilCount {
		d.Count = func(_ context.Context, since, began, end time.Time, err error) {
			h.mu.Lock()
			h.counts = append(h.counts, pcCount{since, began, end, err})
			h.mu.Unlock()
		}
	}
	h.pane = NewPaneMimic(ctx, pcStart, d)
	t.Cleanup(cancel)
	return h
}

func (h *pcH) http(kind string, arg int64) pmRet {
	call := &pcCall{kind: kind, arg: arg, ret: make(chan pmRet, 1)}
	h.calls <- call
	select {
	case r := <-call.ret:
		return r
	case <-testwait.After():
		h.t.Errorf("読みが放されなかった")
		return pmRet{}
	}
}

// at は、時計を msec ミリ秒にする。
func (h *pcH) setMs(msec int64) { h.clock.Store(msec * rwMs) }

func (h *pcH) next(kind string, arg int64) *pcCall {
	h.t.Helper()
	select {
	case c := <-h.calls:
		if c.kind != kind || c.arg != arg {
			h.t.Fatalf("次の読みは %s(%d) のはずが %s(%d)", kind, arg, c.kind, c.arg)
		}
		return c
	case <-testwait.After():
		h.t.Fatalf("%s(%d) の読みが始まらない", kind, arg)
	}
	return nil
}

func (h *pcH) retAfter(c *pcCall, p AfterPage)     { c.ret <- pmRet{after: p} }
func (h *pcH) retChanges(c *pcCall, p ChangesPage) { c.ret <- pmRet{changes: p} }
func (h *pcH) retErr(c *pcCall, err error)         { c.ret <- pmRet{err: err} }

func (h *pcH) wait() { h.t.Helper(); l70Within(h.t, "PaneMimic.Wait", h.pane.Wait) }

func (h *pcH) countList() []pcCount {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]pcCount(nil), h.counts...)
}

func (h *pcH) wantNoMoreCalls() {
	h.t.Helper()
	select {
	case c := <-h.calls:
		h.t.Fatalf("読みが余分に始まった: %s(%d)", c.kind, c.arg)
	default:
	}
}

func (h *pcH) wantCount(i int, sinceMs, beganMs, endMs int64, wantErr bool) {
	h.t.Helper()
	l := h.countList()
	if i >= len(l) {
		h.t.Fatalf("Count が %d 回目に呼ばれていない（呼ばれた数 %d）", i+1, len(l))
	}
	c := l[i]
	if !c.since.Equal(rwAt(sinceMs)) || !c.began.Equal(rwAt(beganMs)) || !c.end.Equal(rwAt(endMs)) {
		h.t.Errorf("Count %d 回目: since %v・began %v・end %v（%d・%d・%d ms に当たる時刻のはず。時計は at(ms×100万 ns)）", i+1,
			c.since, c.began, c.end, sinceMs, beganMs, endMs)
	}
	if (c.err != nil) != wantErr {
		h.t.Errorf("Count %d 回目の err = %v（エラーあり %v のはず）", i+1, c.err, wantErr)
	}
}

func (h *pcH) ev(typ string, seq, change int64) {
	h.pane.OnEvent(WSEvent{Type: typ, WorkspaceID: pmWS, ConversationID: pmConv, Seq: seq, Change: change})
}

// 読み直し 1 回で Count 1 回：起点（since）は知らせの時刻、began は読み始め、end は最後の返事のあと。
func TestPaneCount_OneRead_CountedOnce(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0)
	c1 := h.next("after", 10)
	h.setMs(300)
	h.retAfter(c1, AfterPage{})
	c2 := h.next("changes", 3)
	h.setMs(400)
	h.retChanges(c2, ChangesPage{})
	h.wait()
	if n := len(h.countList()); n != 1 {
		t.Fatalf("Count が %d 回（1 回のはず）", n)
	}
	h.wantCount(0, 100, 100, 400, false)
}

// after・changes に続きのページがあっても、Count は 1 回（HTTP は 4 本）。変わったものの番号が本流より先だったときの
// 「もう 1 回」は、画面と同じく別の読み直しなので、Count も別（知らせから始まったのではないので、起点はない＝速さに入れない）。
func TestPaneCount_ManyPagesIsOneCount_FollowUpIsAnother(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0)
	// 1 周目：after 2 ページ → changes 2 ページ（last_seq 40 が seenAfter 30 より先 → もう 1 回）。
	h.retAfter(h.next("after", 10), AfterPage{LastMessageSeq: 20, Count: 10, HasNewer: true, LastSeq: 30})
	h.retAfter(h.next("after", 20), AfterPage{LastMessageSeq: 25, Count: 5, HasNewer: false, LastSeq: 30})
	h.retChanges(h.next("changes", 3), ChangesPage{MaxChangeSeq: 4, Count: 1, HasMore: true, LastSeq: 30})
	h.retChanges(h.next("changes", 4), ChangesPage{MaxChangeSeq: 4, Count: 0, HasMore: false, LastSeq: 40})
	c := h.next("after", 25)
	h.setMs(900)
	h.retAfter(c, AfterPage{Count: 0, LastSeq: 40})
	h.retChanges(h.next("changes", 4), ChangesPage{Count: 0, LastSeq: 40})
	h.wait()
	h.wantNoMoreCalls()
	if n := len(h.countList()); n != 2 {
		t.Fatalf("Count が %d 回（知らせの読みと、もう 1 回で 2 回のはず）", n)
	}
	h.wantCount(0, 100, 100, 100, false)
	if c := h.countList()[1]; !c.since.IsZero() {
		t.Errorf("もう 1 回の起点が %v（知らせではないので、なしのはず）", c.since)
	}
}

// changes だけの読み（message_changed）も Count 1 回。起点は知らせの時刻。
func TestPaneCount_ChangesOnlyRead(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(150)
	h.ev("message_changed", 0, 4)
	c := h.next("changes", 3)
	h.setMs(220)
	h.retChanges(c, ChangesPage{})
	h.wait()
	h.wantCount(0, 150, 150, 220, false)
	if n := len(h.countList()); n != 1 {
		t.Errorf("Count が %d 回（1 回のはず）", n)
	}
}

// 読み始めに起点を取って空にする：読み中に来た知らせの起点は次の読み直しへ。起点は空のときだけ置く（同じ読み中の 2 つ目は置きかえない）。
// 読み中の知らせは message_changed（needAfter を立てない）にして、次の読み直しを changes だけにする。
func TestPaneCount_EventDuringRead_BelongsToNextRead(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0) // 起点 100
	h.retAfter(h.next("after", 10), AfterPage{})
	c := h.next("changes", 3)
	h.setMs(150)
	h.ev("message_changed", 0, 4) // 読み中：起点 150 が次の読み直しへ
	h.setMs(170)
	h.ev("message_changed", 0, 5) // 同じ読み中の 2 つ目：起点は置きかえない（空のときだけ）
	h.setMs(200)
	h.retChanges(c, ChangesPage{})
	// 1 回目の読み直しが終わった → 2 回目は ずらさず すぐ（changes だけ）。began は 200。
	c2 := h.next("changes", 3)
	h.setMs(300)
	h.retChanges(c2, ChangesPage{})
	h.wait()
	h.wantNoMoreCalls()
	if n := len(h.countList()); n != 2 {
		t.Fatalf("Count が %d 回（読み直し 2 回で 2 回のはず）", n)
	}
	h.wantCount(0, 100, 100, 200, false)
	h.wantCount(1, 150, 200, 300, false)
}

// 何もしない知らせ（読めた番号以下の message・別の会話）は、起点を置かない。次に読み直しを頼んだ知らせの時刻が起点になる。
func TestPaneCount_IgnoredEventsDoNotSetSince(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0)
	h.retAfter(h.next("after", 10), AfterPage{})
	c := h.next("changes", 3)
	h.setMs(170)
	h.ev("message", 5, 0) // 読めた番号（10）以下：何もしない
	h.pane.OnEvent(WSEvent{Type: "message", WorkspaceID: pmWS, ConversationID: pmConv + 1, Seq: 99})
	h.pane.OnEvent(WSEvent{Type: "read", WorkspaceID: pmWS, ConversationID: pmConv, Seq: 3})
	h.setMs(200)
	h.retChanges(c, ChangesPage{})
	h.wait()
	h.wantNoMoreCalls() // 何もしない知らせで、読み直しが増えない
	h.setMs(400)
	h.ev("message_changed", 0, 4)
	h.retChanges(h.next("changes", 3), ChangesPage{})
	h.wait()
	if n := len(h.countList()); n != 2 {
		t.Fatalf("Count が %d 回（2 回のはず）", n)
	}
	h.wantCount(1, 400, 400, 400, false) // 起点は 400（170 の知らせは置かない）
}

// 失敗（after がエラー）でも Count を 1 回。エラーを渡す。起点は使い切るので、次の読み直しは新しい知らせの時刻。
func TestPaneCount_FailureIsCountedWithError(t *testing.T) {
	h := pcNew(t, pcOpts{})
	boom := errors.New("読めない（偽）")
	h.setMs(100)
	h.ev("message", 11, 0)
	c := h.next("after", 10)
	h.setMs(180)
	h.retErr(c, boom)
	h.wait()
	l := h.countList()
	if len(l) != 1 || !errors.Is(l[0].err, boom) {
		t.Fatalf("Count = %+v（エラーつきの 1 回のはず）", l)
	}
	h.wantCount(0, 100, 100, 180, true)
	// 次の知らせで読み直す（失敗のあとも動く）。起点は新しい時刻。
	h.setMs(500)
	h.ev("message", 12, 0)
	h.retAfter(h.next("after", 10), AfterPage{})
	h.retChanges(h.next("changes", 3), ChangesPage{})
	h.wait()
	h.wantCount(1, 500, 500, 500, false)
}

// 止める合図で切れた読みも Count を 1 回（エラーは Canceled）。打ち直しの読み直しが残っていなければ OnDrop は 0。
func TestPaneCount_StopSignalIsCounted(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0)
	c := h.next("after", 10)
	h.setMs(160)
	h.cancel()
	h.retErr(c, context.Canceled)
	h.wait()
	l := h.countList()
	if len(l) != 1 || !errors.Is(l[0].err, context.Canceled) {
		t.Fatalf("Count = %+v（Canceled つきの 1 回のはず）", l)
	}
	if h.drops.Load() != 0 {
		t.Errorf("OnDrop %d 回（打ち切った読みは Count に数えた。打たずに終わった読み直しはない＝0 のはず）", h.drops.Load())
	}
}

// 止める合図で、打たずに終わった読み直しは OnDrop（読み中に来た知らせの「もう 1 回」が、止める合図で始まらなかった）。
// その読み直しは Count を呼ばない。
func TestPaneCount_OnDropWhenAgainIsNotStarted(t *testing.T) {
	h := pcNew(t, pcOpts{})
	h.setMs(100)
	h.ev("message", 11, 0)
	c := h.next("after", 10)
	h.setMs(120)
	h.ev("message_changed", 0, 4) // 読み中：終わったあとにもう 1 回の読み直しが要る
	h.setMs(160)
	h.cancel()
	h.retErr(c, context.Canceled)
	h.wait()
	if n := len(h.countList()); n != 1 {
		t.Errorf("Count が %d 回（打った 1 回だけのはず。打たずに終わった読み直しは数えない）", n)
	}
	if h.drops.Load() != 1 {
		t.Errorf("OnDrop %d 回（1 回のはず）", h.drops.Load())
	}
	h.wantNoMoreCalls()
}

// Count が nil でも動く（呼ぶ側が使わなければ今のまま）。
func TestPaneCount_NilCountStillWorks(t *testing.T) {
	h := pcNew(t, pcOpts{nilCount: true})
	h.setMs(100)
	h.ev("message", 11, 0)
	h.retAfter(h.next("after", 10), AfterPage{})
	h.retChanges(h.next("changes", 3), ChangesPage{})
	h.wait()
	if h.pane.Fetches() != 2 {
		t.Errorf("Fetches = %d（2 のはず）", h.pane.Fetches())
	}
}

// Now が nil なら time.Now。起点・began・end が、実際の時刻の順（since ≦ began ≦ end）で渡る。
func TestPaneCount_NilNowUsesWallClock(t *testing.T) {
	h := pcNew(t, pcOpts{nilNow: true})
	before := time.Now()
	h.ev("message", 11, 0)
	h.retAfter(h.next("after", 10), AfterPage{})
	h.retChanges(h.next("changes", 3), ChangesPage{})
	h.wait()
	after := time.Now()
	l := h.countList()
	if len(l) != 1 {
		t.Fatalf("Count が %d 回（1 回のはず）", len(l))
	}
	c := l[0]
	if c.since.IsZero() || c.since.Before(before) || c.began.Before(c.since) || c.end.Before(c.began) || c.end.After(after) {
		t.Errorf("時刻の順がおかしい: since %v・began %v・end %v（%v〜%v）", c.since, c.began, c.end, before, after)
	}
}
