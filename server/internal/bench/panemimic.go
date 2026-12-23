package bench

import (
	"context"
	"sync"
	"time"
)

// AfterPage は、会話の列の「新しい分（after）」の 1 ページの返事のうち、まねに使う値。
type AfterPage struct {
	// LastMessageSeq は、そのページの最後のメッセージの seq（0 件なら 0）。
	LastMessageSeq int64
	Count          int
	HasNewer       bool
	// LastSeq は、返事の last_seq（会話の一番新しい通し番号。0 も値として使う）。
	LastSeq int64
}

// ChangesPage は、「変わったもの（changed_after）」の 1 ページの返事のうち、まねに使う値。
type ChangesPage struct {
	// MaxChangeSeq は、そのページの change_seq の最大（0 件なら 0）。
	MaxChangeSeq int64
	Count        int
	HasMore      bool
	LastSeq      int64
}

// PaneStart は、会話の列のまねの始まりの値（X1：道具が測る前に 1 回だけ読んだ値）。
type PaneStart struct {
	WorkspaceID, ConversationID int64
	SyncedSeq, ChangeCursor     int64
	SeenAfter, SeenChanges      int64
}

// PaneDeps は、会話の列のまねが外とやり取りする所。OnSeen が nil なら見ていないタブ（既読を送らない）。
// Now・Count・OnDrop は数えるための口（DB 設計書 7.7 の表 K。nil なら time.Now・呼ばない・数えない）。
type PaneDeps struct {
	After   func(c context.Context, seq int64) (AfterPage, error)
	Changes func(c context.Context, cursor int64) (ChangesPage, error)
	OnSeen  func(want int64)
	Now     func() time.Time
	// Count は、読み直し 1 回（do-while 全体）の終わりに呼ぶ。since はその読み直しの起点（なければ 0）。
	Count func(c context.Context, since, began, end time.Time, err error)
	// OnDrop は、止める合図で打たずに終わった読み直し 1 回ごとに呼ぶ。
	OnDrop func()
	// Jitter は、知らせからずらす範囲・乱数・眠り（Q-580・Q-584）。何も書かなければずらさない。中の OnDrop は使わない（上の OnDrop を使う）。
	Jitter JitterOptions
}

// PaneMimic は、会話の列（MessagePane の本流）の「知らせで新しい分・変わったものを取り直す」まね
// （MessagePane.tsx:883-1034・:1064-1109。DB 設計書 7.7「画面のまね（L-70）」の表 E）。
// 重なりの扱いは中の UnreadTab：知らせから Jitter の範囲だけずらし、読んでいる途中に来たら、終わったあとに 1 回。
type PaneMimic struct {
	start PaneStart
	d     PaneDeps

	mu                                     sync.Mutex
	synced, cursor, seenAfter, seenChanges int64
	// needAfter は、次の読み直しで新しい分（after）も聞くか（画面の needAfterRef）。
	needAfter bool
	fetches   int
	// pending は、まだ読み直しで答えていない知らせのうち、いちばん早い時刻（0 ならない）。
	pending time.Time
	tab     *UnreadTab
}

// NewPaneMimic は、会話の列のまねを作る。ctx・After・Changes が nil なのは呼ぶ側のまちがいなので panic。
func NewPaneMimic(ctx context.Context, start PaneStart, d PaneDeps) *PaneMimic {
	if d.After == nil || d.Changes == nil {
		panic("PaneMimic: After・Changes が nil です")
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	p := &PaneMimic{
		start: start, d: d,
		synced: start.SyncedSeq, cursor: start.ChangeCursor, seenAfter: start.SeenAfter, seenChanges: start.SeenChanges,
	}
	// 打たずに終わった読み直しは OnDrop で数える。失敗するのは ctx が nil・範囲がまちがいのときだけ（呼ぶ側のまちがい）。
	o := d.Jitter
	o.OnDrop = d.OnDrop
	tab, err := NewUnreadTabJitter(ctx, p.counted, o)
	if err != nil {
		panic(err)
	}
	p.tab = tab
	return p
}

// OnEvent は、知らせを 1 つ受ける（表 E の絞りこみ）。
func (p *PaneMimic) OnEvent(ev WSEvent) {
	p.mu.Lock()
	trigger := false
	switch ev.Type {
	case "message":
		// 今開いている会話に、まだ読めていない番号が入った（:1100-1106）。
		if ev.WorkspaceID == p.start.WorkspaceID && ev.ConversationID == p.start.ConversationID && ev.Seq > p.synced {
			p.needAfter = true
			trigger = true
		}
	case "message_changed":
		// 変わったものだけを聞く（:1079-1090）。
		if ev.WorkspaceID == p.start.WorkspaceID && ev.ConversationID == p.start.ConversationID && ev.Change > p.cursor {
			trigger = true
		}
	case "resync":
		p.needAfter = true
		trigger = true
	}
	if trigger && p.pending.IsZero() {
		p.pending = p.d.Now()
	}
	p.mu.Unlock()
	if trigger {
		// 中の UnreadTab の受ける種類に合わせて "message" で渡す（種類の絞りこみはここで済んでいる）。
		p.tab.OnEvent("message")
	}
}

// noteSeen は、画面の noteSeen（:529-541）と checkRead（:2905-2919）：出し終えた番号を max で進め、
// min(seenAfter, seenChanges) を OnSeen に渡す（送るかは ReadSender が決める）。
func (p *PaneMimic) noteSeen(afterSide bool, v int64) {
	p.mu.Lock()
	if afterSide {
		p.seenAfter = max(p.seenAfter, v)
	} else {
		p.seenChanges = max(p.seenChanges, v)
	}
	want := min(p.seenAfter, p.seenChanges)
	p.mu.Unlock()
	if p.d.OnSeen != nil {
		p.d.OnSeen(want)
	}
}

// counted は、読み直し 1 回の起点を取って空にし（まとめる形＝K4）、read のあとで Count を呼ぶ。
func (p *PaneMimic) counted(c context.Context) error {
	p.mu.Lock()
	since := p.pending
	p.pending = time.Time{}
	p.mu.Unlock()
	began := p.d.Now()
	err := p.read(c)
	if p.d.Count != nil {
		p.d.Count(c, since, began, p.d.Now(), err)
	}
	return err
}

// read は、読み直し 1 回（画面の refreshNew の do-while）。止める合図は続きのページの前に見る。
// 失敗したらそこで止める（新しい分を聞く印は戻す＝:939。聞き直しの待ちはまねない＝K12）。
func (p *PaneMimic) read(c context.Context) error {
	for {
		p.mu.Lock()
		wantAfter := p.needAfter
		p.needAfter = false
		p.mu.Unlock()
		for wantAfter {
			if err := c.Err(); err != nil {
				return err
			}
			p.mu.Lock()
			seq := p.synced
			p.fetches++
			p.mu.Unlock()
			page, err := p.d.After(c, seq)
			if c.Err() != nil {
				return c.Err()
			}
			if err != nil {
				p.mu.Lock()
				p.needAfter = true
				p.mu.Unlock()
				return err
			}
			if page.Count > 0 {
				p.mu.Lock()
				p.synced = page.LastMessageSeq
				p.mu.Unlock()
			}
			if !page.HasNewer || page.Count == 0 {
				p.noteSeen(true, page.LastSeq)
				break
			}
		}
		for {
			if err := c.Err(); err != nil {
				return err
			}
			p.mu.Lock()
			cur := p.cursor
			p.fetches++
			p.mu.Unlock()
			page, err := p.d.Changes(c, cur)
			if c.Err() != nil {
				return c.Err()
			}
			if err != nil {
				return err
			}
			if page.Count > 0 {
				p.mu.Lock()
				p.cursor = max(p.cursor, page.MaxChangeSeq)
				p.mu.Unlock()
			}
			if !page.HasMore || page.Count == 0 {
				p.noteSeen(false, page.LastSeq)
				// 変わったものの番号が本流の番号より先なら、本流の新しい分も 1 回聞く（:1008。途中を出していない前提＝X2）。
				p.mu.Lock()
				if page.LastSeq > p.seenAfter {
					p.needAfter = true
				}
				p.mu.Unlock()
				break
			}
		}
		p.mu.Lock()
		again := p.needAfter
		p.mu.Unlock()
		if !again {
			return nil
		}
	}
}

// Wait は、中の係が止まるまで待つ。
func (p *PaneMimic) Wait() { p.tab.Wait() }

// Fetches は、打った after・changes の HTTP の数。
func (p *PaneMimic) Fetches() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.fetches
}

// Synced は、読めた番号。
func (p *PaneMimic) Synced() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.synced
}

// Cursor は、変わった番号。
func (p *PaneMimic) Cursor() int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cursor
}
