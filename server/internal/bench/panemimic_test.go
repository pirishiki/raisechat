package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 E（会話の列の絞りこみ `PaneMimic`。画面の MessagePane:883-1034）と、K6（既読の送り先）・
// N1（同じタブで同時に打つ読みは 1 本以下）・N5・N6（読めた番号・変わった番号・seenAfter・seenChanges は返事でだけ進む）。
// 1 行 1 本。テストの名前は E-行（E1・E2・E2b・E3・E4・E8・E8c・E9/E5/E6・読みの中の各行）。
//
// 時間では待たない。after・changes の HTTP（PaneDeps）と OnSeen は差しかえ、テストが「いつ・何を返すか」を手で決める。
// 見切りは testwait.After だけ。
//
// 【読みとった前提（設計書に数の意味が書かれていない所）】
//   - `AfterPage.LastMessageSeq` はそのページの最後のメッセージの番号（0 件なら 0。読めた番号 Synced をこれに進める。0 件では進めない）。
//     `AfterPage.LastSeq` は返事の last_seq（画面の noteSeen('after', lastSeq) に渡す値＝seenAfter を進める）。
//   - `ChangesPage.MaxChangeSeq` は変わった番号（Cursor をこれに進める。0 件では進めない）。`ChangesPage.LastSeq` は
//     返事の last_seq（noteSeen('changes', lastSeq)＝seenChanges を進める。seenAfter より先なら after をもう 1 周）。
//   - seenAfter・seenChanges は、noteSeen で max を取って進む（戻らない）。OnSeen(want) の want は min(seenAfter, seenChanges)。
//   - `After(c, seq)` の seq は読めた番号（Synced）、`Changes(c, cursor)` の cursor は変わった番号（Cursor）。

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

type pmCall struct {
	kind string // "after" か "changes"
	arg  int64
	ctx  context.Context
	ret  chan pmRet
}
type pmRet struct {
	after   AfterPage
	changes ChangesPage
	err     error
}

type pmH struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	pane   *PaneMimic
	calls  chan *pmCall
	active atomic.Int64

	mu   sync.Mutex
	seen []int64
}

const (
	pmWS   = 1
	pmConv = 2
)

// pmStart は、読めた番号 10・変わった番号 3・seenAfter 10・seenChanges 10 で始まる会話。
var pmStart = PaneStart{WorkspaceID: pmWS, ConversationID: pmConv, SyncedSeq: 10, ChangeCursor: 3, SeenAfter: 10, SeenChanges: 10}

func pmNew(t *testing.T, start PaneStart, withSeen bool) *pmH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &pmH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, calls: make(chan *pmCall, 64)}
	d := PaneDeps{
		After: func(c context.Context, seq int64) (AfterPage, error) {
			r := h.http(c, "after", seq)
			return r.after, r.err
		},
		Changes: func(c context.Context, cursor int64) (ChangesPage, error) {
			r := h.http(c, "changes", cursor)
			return r.changes, r.err
		},
	}
	if withSeen {
		d.OnSeen = func(want int64) {
			h.mu.Lock()
			h.seen = append(h.seen, want)
			h.mu.Unlock()
		}
	}
	h.pane = NewPaneMimic(ctx, start, d)
	t.Cleanup(cancel)
	return h
}

func (h *pmH) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *pmH) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

func (h *pmH) http(c context.Context, kind string, arg int64) pmRet {
	if n := h.active.Add(1); n != 1 {
		h.errf("N1：同じタブで HTTP の読みが同時に %d 本", n)
	}
	call := &pmCall{kind: kind, arg: arg, ctx: c, ret: make(chan pmRet, 1)}
	h.calls <- call
	var r pmRet
	select {
	case r = <-call.ret:
	case <-testwait.After():
		h.errf("読みが放されなかった")
	}
	h.active.Add(-1)
	return r
}

func (h *pmH) ev(e WSEvent) { h.pane.OnEvent(e) }

func (h *pmH) next(kind string, arg int64) *pmCall {
	h.t.Helper()
	select {
	case c := <-h.calls:
		if c.kind != kind || c.arg != arg {
			h.errf("次の読みは %s(%d) のはずが %s(%d)", kind, arg, c.kind, c.arg)
		}
		return c
	case <-testwait.After():
		h.fatalf("%s(%d) の読みが始まらない", kind, arg)
	}
	return nil
}

func (h *pmH) retAfter(c *pmCall, p AfterPage)     { c.ret <- pmRet{after: p} }
func (h *pmH) retChanges(c *pmCall, p ChangesPage) { c.ret <- pmRet{changes: p} }
func (h *pmH) retErr(c *pmCall, err error)         { c.ret <- pmRet{err: err} }
func (h *pmH) wait()                               { h.t.Helper(); l70Within(h.t, "PaneMimic.Wait", h.pane.Wait) }
func (h *pmH) seenVals() []int64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]int64(nil), h.seen...)
}
func (h *pmH) wantFetches(n int)  { h.t.Helper(); h.wantInt("Fetches", h.pane.Fetches(), n) }
func (h *pmH) wantSynced(n int64) { h.t.Helper(); h.wantInt("Synced", int(h.pane.Synced()), int(n)) }
func (h *pmH) wantCursor(n int64) { h.t.Helper(); h.wantInt("Cursor", int(h.pane.Cursor()), int(n)) }
func (h *pmH) wantInt(what string, got, want int) {
	h.t.Helper()
	if got != want {
		h.errf("%s が %d（%d のはず）", what, got, want)
	}
}

func (h *pmH) wantSeen(want ...int64) {
	h.t.Helper()
	got := h.seenVals()
	if !rsSame(got, want) {
		h.errf("OnSeen の値が %v（%v のはず）", got, want)
	}
}

// settleAuto は、これ以上の読みを（空の返事で）受けて、タブが止まるまで待つ。受けた after・changes の数を返す
// （打ち直しの作りで足される読みの数を、決めつけずに数えるため）。lastSeq は、空の返事の last_seq。
func (h *pmH) settleAuto(lastSeq int64) (afters, changes int) {
	h.t.Helper()
	done := make(chan struct{})
	go func() { h.pane.Wait(); close(done) }()
	for {
		select {
		case c := <-h.calls:
			if c.kind == "after" {
				afters++
				h.retAfter(c, pmAfterPage(0, 0, false, lastSeq))
			} else {
				changes++
				h.retChanges(c, pmChangesPage(0, 0, false, lastSeq))
			}
		case <-done:
			return afters, changes
		case <-testwait.After():
			h.fatalf("タブが止まらない")
		}
	}
}

// noCall は、新しい読みが始まっていないこと（Fetches とチャンネル）を確かめる。
func (h *pmH) noCall(wantFetches int) {
	h.t.Helper()
	h.wait()
	h.wantFetches(wantFetches)
	select {
	case c := <-h.calls:
		h.errf("新しい読み %s(%d) が始まった", c.kind, c.arg)
		h.calls <- c
	default:
	}
}

// 返事の見本。
func pmAfterPage(lastMsg int64, count int, newer bool, lastSeq int64) AfterPage {
	return AfterPage{LastMessageSeq: lastMsg, Count: count, HasNewer: newer, LastSeq: lastSeq}
}
func pmChangesPage(maxChange int64, count int, more bool, lastSeq int64) ChangesPage {
	return ChangesPage{MaxChangeSeq: maxChange, Count: count, HasMore: more, LastSeq: lastSeq}
}

func pmMsg(conv, seq int64) WSEvent {
	return WSEvent{Type: "message", WorkspaceID: pmWS, ConversationID: conv, Seq: seq}
}
func pmChanged(conv, change int64) WSEvent {
	return WSEvent{Type: "message_changed", WorkspaceID: pmWS, ConversationID: conv, Change: change}
}

// ---- 表 E：絞りこみ ----

func TestPaneMimic_Filter(t *testing.T) {
	t.Run("E-init", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.wantSynced(10)
		h.wantCursor(3)
		h.wantFetches(0)
		h.wait()
	})
	t.Run("E-E1-newerMessage", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 11)) // needAfter=true、OnEvent → after から、続けて changes
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(11, 1, false, 11))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 11))
		h.noCall(2)
		h.wantSynced(11)
		h.wantCursor(3)
		// noteSeen のたび：after を最後まで読んだ時＝min(11, 10)、changes を最後まで読んだ時＝min(11, 11)。
		h.wantSeen(10, 11)
	})
	t.Run("E-E2-oldMessage", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 10)) // seq ≦ 読めた：何もしない
		h.ev(pmMsg(pmConv, 3))
		h.noCall(0)
		h.wantSeen()
	})
	t.Run("E-E2b-otherConversation", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv+1, 99)) // 別の会話：何もしない
		h.noCall(0)
	})
	t.Run("E-E3-newerChange", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 4)) // OnEvent（needAfter は立てない＝changes から）
		c := h.next("changes", 3)
		h.retChanges(c, pmChangesPage(4, 1, false, 10))
		h.noCall(1) // after は打たない
		h.wantCursor(4)
		h.wantSynced(10)
		h.wantSeen(10)
	})
	t.Run("E-E4-oldChange", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 3)) // change ≦ 変わった番号：何もしない
		h.ev(pmChanged(pmConv, 1))
		h.ev(pmChanged(pmConv+1, 99)) // 別の会話の message_changed も何もしない
		h.noCall(0)
	})
	t.Run("E-E8-resync", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(WSEvent{Type: "resync"}) // needAfter=true、OnEvent
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(0, 0, false, 10))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 10))
		h.noCall(2)
		h.wantSynced(10) // 0 件では読めた番号を進めない（0 に戻さない）
	})
	t.Run("E-E8c-serverResync", func(t *testing.T) {
		// サーバーから来た resync（知らせる相手を調べられなかった印）も、hello の resync と同じ扱い：after から。
		h := pmNew(t, pmStart, true)
		h.ev(WSEvent{Type: "resync"})
		c := h.next("after", 10)      // 1 つ目の読みが始まってから、2 つ目を入れる（始まる前なら 1 回に入ってしまう）
		h.ev(WSEvent{Type: "resync"}) // 読みの途中の 2 つ目：終わったあとに 1 回だけ打ち直し（after から）
		h.ev(WSEvent{Type: "resync"}) // 何回来ても 1 回
		h.retAfter(c, pmAfterPage(0, 0, false, 10))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 10))
		afters, changes := h.settleAuto(10)
		// after は合わせて 2 回（最初と、途中に来た分の打ち直し 1 回）。changes は、打ち直しの作りによって 1〜2 回足される。
		if afters != 1 || changes < 1 || changes > 2 {
			h.errf("最初の後に after が %d 回（1 回のはず）・changes が %d 回（1〜2 回のはず）", afters, changes)
		}
		h.wantFetches(2 + afters + changes)
	})
	t.Run("E-E9-E5-E6-ignored", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(WSEvent{Type: "read", WorkspaceID: pmWS, ConversationID: pmConv, Seq: 99})
		h.ev(WSEvent{Type: "channels", WorkspaceID: pmWS})
		h.ev(WSEvent{Type: "members", WorkspaceID: pmWS})
		h.ev(WSEvent{Type: "ping"})
		h.ev(WSEvent{Type: "profile", UserID: 5})
		h.noCall(0)
	})
}

// ---- 表 E：読みの中 ----

func TestPaneMimic_InsideRead(t *testing.T) {
	t.Run("E-read-afterPaging", func(t *testing.T) {
		// after は has_newer が false か 0 件まで。読めた番号は返事のたびに進む。noteSeen after は最後に 1 回だけ。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 70))
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(60, 50, true, 70))
		c2 := h.next("after", 60) // 続きは、進んだ読めた番号から
		h.wantSynced(60)
		h.wantSeen() // まだ最後まで読んでいない：OnSeen は呼ばない
		h.retAfter(c2, pmAfterPage(70, 10, false, 70))
		c3 := h.next("changes", 3)
		h.retChanges(c3, pmChangesPage(3, 0, false, 70))
		h.noCall(3)
		h.wantSynced(70)
		h.wantSeen(10, 70)
	})
	t.Run("E-read-afterEmptyPageStops", func(t *testing.T) {
		// has_newer が true でも 0 件なら、そこで止める（終わらない読みにならない）。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 11))
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(0, 0, true, 10))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 10))
		h.noCall(2)
		h.wantSynced(10)
	})
	t.Run("E-read-changesPaging", func(t *testing.T) {
		// changes は has_more が false か 0 件まで。変わった番号は返事のたびに進む。noteSeen changes は最後に 1 回だけ。
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 90))
		c := h.next("changes", 3)
		h.retChanges(c, pmChangesPage(50, 50, true, 10))
		c2 := h.next("changes", 50)
		h.wantCursor(50)
		h.wantSeen()
		h.retChanges(c2, pmChangesPage(90, 3, false, 10))
		h.noCall(2)
		h.wantCursor(90)
		h.wantSeen(10)
	})
	t.Run("E-read-changesEmptyPageStops", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 4))
		c := h.next("changes", 3)
		h.retChanges(c, pmChangesPage(0, 0, true, 10))
		h.noCall(1)
		h.wantCursor(3)
	})
	t.Run("E-read-anotherRound", func(t *testing.T) {
		// changes の last_seq が seenAfter より先なら、after をもう 1 周（返信だけが入ったときの既読を進めるため）。
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 4))
		c := h.next("changes", 3)
		h.retChanges(c, pmChangesPage(4, 1, false, 99)) // 99 ＞ seenAfter 10
		c2 := h.next("after", 10)                       // もう 1 周（needAfter=true）
		h.retAfter(c2, pmAfterPage(0, 0, false, 99))
		c3 := h.next("changes", 4)
		h.retChanges(c3, pmChangesPage(4, 0, false, 99))
		h.noCall(3) // OnSeen の並びは、下の E-read-anotherRound-onSeen で厳密に確かめる
	})
	t.Run("E-read-stopBeforeNextPage", func(t *testing.T) {
		// 止める合図を続きの前に見る：has_newer が true の返事が止める合図のあとに届いても、続きの after・changes は打たない。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 70))
		c := h.next("after", 10)
		h.cancel()
		h.retAfter(c, pmAfterPage(60, 50, true, 70))
		h.noCall(1)
		h.wantSeen() // 止めたあとは OnSeen（既読の頼み）を呼ばない
	})
	t.Run("E-read-failedAfterStops", func(t *testing.T) {
		// 失敗した読みはそこで止める。needAfter は戻す（画面 :939 と同じ）。聞き直しの待ちはまねない。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 11))
		c := h.next("after", 10)
		h.retErr(c, errLtFail)
		h.noCall(1) // changes は打たない。聞き直しもしない
		h.wantSeen()
		// needAfter が戻っているので、次の message_changed の読みは、changes からではなく after から始まる。
		h.ev(pmChanged(pmConv, 4))
		c2 := h.next("after", 10)
		h.retAfter(c2, pmAfterPage(11, 1, false, 11))
		c3 := h.next("changes", 3)
		h.retChanges(c3, pmChangesPage(4, 1, false, 11))
		h.noCall(3)
		h.wantSynced(11)
		h.wantCursor(4)
	})
	t.Run("E-read-failedChangesStops", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 4))
		c := h.next("changes", 3)
		h.retErr(c, errLtFail)
		h.noCall(1)
		h.wantCursor(3) // 失敗では変わった番号を進めない（N6）
		// changes だけの頼みだったので、needAfter は立っていない：次の message_changed も changes から。
		h.ev(pmChanged(pmConv, 4))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(4, 1, false, 10))
		h.noCall(2)
	})
	t.Run("E-read-numbersMoveOnlyByReply", func(t *testing.T) {
		// N6：読めた番号・変わった番号は返事でだけ進む。知らせを受けただけ・失敗では進まない。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 50))
		c := h.next("after", 10)
		h.wantSynced(10)
		h.retErr(c, errLtFail)
		h.noCall(1)
		h.wantSynced(10)
		h.wantCursor(3)
	})
	t.Run("E-read-eventDuringRead", func(t *testing.T) {
		// 読みの途中に来た知らせは、終わったあとに 1 回だけ打ち直す（中の UnreadTab は幅 0。何回来ても 1 回）。
		h := pmNew(t, pmStart, true)
		h.ev(pmMsg(pmConv, 11))
		c := h.next("after", 10)
		h.ev(pmMsg(pmConv, 12))
		h.ev(pmMsg(pmConv, 13))
		h.retAfter(c, pmAfterPage(11, 1, false, 11))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 11))
		c3 := h.next("after", 11) // 打ち直し 1 回目：読めた番号は進んでいる
		h.retAfter(c3, pmAfterPage(13, 2, false, 13))
		afters, changes := h.settleAuto(13)
		// 打ち直しは 1 回だけ：after はこれ以上打たない。changes は、打ち直しの作りによって 1〜2 回足される。
		if afters != 0 || changes < 1 || changes > 2 {
			h.errf("打ち直しのあとに after が %d 回（0 回のはず）・changes が %d 回（1〜2 回のはず）", afters, changes)
		}
		h.wantFetches(3 + afters + changes)
		h.wantSynced(13)
	})
	t.Run("E-read-onSeenNil", func(t *testing.T) {
		// 見ていないタブ（OnSeen が nil）：既読の頼みを出さない。落ちない。
		h := pmNew(t, pmStart, false)
		h.ev(pmMsg(pmConv, 11))
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(11, 1, false, 11))
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 11))
		h.noCall(2)
		h.wantSynced(11)
	})
	t.Run("E-read-onSeenValueIsMin", func(t *testing.T) {
		// OnSeen の値は min(seenAfter, seenChanges)。seenAfter・seenChanges は max で進み、戻らない。
		start := pmStart
		start.SeenAfter = 10
		start.SeenChanges = 20
		h := pmNew(t, start, true)
		h.ev(pmMsg(pmConv, 15))
		c := h.next("after", 10)
		h.retAfter(c, pmAfterPage(15, 1, false, 15)) // seenAfter=15 → min(15, 20)=15
		c2 := h.next("changes", 3)
		h.retChanges(c2, pmChangesPage(3, 0, false, 12)) // seenChanges=max(20, 12)=20（戻らない）→ min(15, 20)=15
		h.noCall(2)
		h.wantSeen(15, 15)
	})
}

// ---- 表 E のあと：数字の並びを厳密に確かめる（another round の OnSeen の並び）----

func TestPaneMimic_OnSeenSequenceInAnotherRound(t *testing.T) {
	t.Run("E-read-anotherRound-onSeen", func(t *testing.T) {
		h := pmNew(t, pmStart, true)
		h.ev(pmChanged(pmConv, 4))
		c := h.next("changes", 3)
		h.retChanges(c, pmChangesPage(4, 1, false, 99)) // seenChanges=99 → min(10, 99)=10
		c2 := h.next("after", 10)
		h.retAfter(c2, pmAfterPage(0, 0, false, 99)) // seenAfter=99 → min(99, 99)=99
		c3 := h.next("changes", 4)
		h.retChanges(c3, pmChangesPage(4, 0, false, 99)) // seenChanges=99 のまま → min(99, 99)=99
		h.noCall(3)
		h.wantSeen(10, 99, 99)
	})
}
