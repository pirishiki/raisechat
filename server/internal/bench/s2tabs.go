package bench

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// s2Line は、S2 が持つ /ws の線 1 本（本物は *WS。テストでは偽の線を渡す）。
type s2Line interface {
	Closed() bool
	Close()
}

// s2Deps は、S2 のタブが外とやり取りする所（DB 設計書 7.7 の表 2 をテストで確かめるため、差しかえられるようにした）。
type s2Deps struct {
	// dial は、token の人の /ws に 1 本つなぎ、知らせを on に渡す。
	dial func(ctx context.Context, token string, on func(WSEvent)) (s2Line, error)
	// fetch は、token の人の GET /api/unread を 1 回打ち、status を返す（読めないときは 0 とエラー）。
	fetch func(ctx context.Context, token string) (int, error)
	// now は、今の時刻（nil なら time.Now）。知らせの時刻・読みを始めた時刻・返事の時刻に使う。
	now func() time.Time
	// sleep は、タブがずらす長さだけ眠る関数（nil なら UnreadTab の既定の SleepWait。テストで眠り中を確実に作るため）。
	sleep func(ctx context.Context, d time.Duration) bool
}

// s2Tabs は、S2 の「タブを作る・つなぐ・数える・片づける」の部分（DB 設計書 7.7 の表 2）。
type s2Tabs struct {
	stopTabs context.CancelFunc
	tabs     []*UnreadTab
	lines    []s2Line
	// aborted は、測り終えて打たなかった・打つ途中で切った読み直し（読み 1 回ごと。つながらないに入れない）。
	aborted atomic.Int64
	// drained は、drain の待ちの goroutine が終わったら閉じる（drain を呼ぶ前は nil）。片づけでその終わりも待つ。
	drained chan struct{}
	once    sync.Once
}

// openS2Tabs は、人ごとに tabs 本のタブを作って /ws につなぐ。途中でつなげなかったら、
// それまでに作ったタブ・線を片づけてからエラーを返す（表 2 の P-dial1・P-dialN）。
// 返した s2Tabs は、使い終わったら finish か shutdown で必ず片づける。
func openS2Tabs(ctx context.Context, tokens []string, tabs, jitterMs int, unread *Tally, d s2Deps) (*s2Tabs, error) {
	if err := CheckUnreadJitterMs(jitterMs); err != nil {
		return nil, err
	}
	now := d.now
	if now == nil {
		now = time.Now
	}
	// タブの係は、親の ctx（Ctrl+C・stepCtx）では止めない（表 2 の P-parent）。止めるのは shutdown の stopTabs だけ。
	tabCtx, stop := context.WithCancel(context.WithoutCancel(ctx))
	s := &s2Tabs{stopTabs: stop}
	for _, tok := range tokens {
		for range tabs {
			// pending は、まだ読み直しで答えていない知らせのうち、いちばん早く届いた時刻（0 ならない）。
			var pmu sync.Mutex
			var pending time.Time
			tab, err := NewUnreadTabJitter(tabCtx, func(c context.Context) error {
				pmu.Lock()
				since := pending
				pending = time.Time{}
				pmu.Unlock()
				began := now()
				st, err := d.fetch(c, tok)
				// 打ち切りかどうかは「止める合図が出ていて、この失敗の原因がその合図か」で見る
				// （合図より前に本当に失敗した読みを、打ち切りに入れないため。PR 前のレビューの指摘 1）。
				stopped := s2Stopped(c, err)
				countS2Read(unread, &s.aborted, stopped, since, began, now(), st, err)
				return err
			}, JitterOptions{WidthMs: jitterMs, Sleep: d.sleep, OnDrop: func() { s.aborted.Add(1) }})
			if err != nil {
				// 起きない：幅は先頭の CheckUnreadJitterMs で確かめ、ctx も fetch も nil でないため（DB 設計書 7.7 の表 2 の P-newtab）。
				// 念のため、作ったものを片づけてから返す。
				s.shutdown()
				return nil, err
			}
			// 作ったタブは、線をつなぐ前に名簿に入れる（つなぐのに失敗しても、片づけで必ず止めて待つため）。
			s.tabs = append(s.tabs, tab)
			w, err := d.dial(ctx, tok, func(ev WSEvent) {
				if reloadEvents[ev.Type] {
					pmu.Lock()
					if pending.IsZero() {
						pending = now()
					}
					pmu.Unlock()
				}
				tab.OnEvent(ev.Type)
			})
			if err != nil {
				s.shutdown()
				return nil, fmt.Errorf("/ws につなげません（%d 本目）: %w", len(s.lines)+1, err)
			}
			s.lines = append(s.lines, w)
		}
	}
	return s, nil
}

// finish は、通常の終わり方（表 2 の P-normal）：打っている読み直し（ずらして待っている分もふくむ）が終わるのを
// wait まで待ち、閉じられた線を数えてから shutdown する。閉じられた線の数を返す。
// 送り終えたあとに呼ぶので、新しい知らせはもう来ない。wait を過ぎても終わらない分だけを、shutdown で打ち切る。
func (s *s2Tabs) finish(wait time.Duration) (closed int) {
	allDone := make(chan struct{})
	s.drained = make(chan struct{})
	go func() {
		defer close(s.drained)
		for _, t := range s.tabs {
			t.Wait()
		}
		close(allDone)
	}()
	select {
	case <-allDone:
	case <-time.After(wait):
	}
	// 閉じられた線は、片づけで自分が閉じる前に数える（自分で閉じた線まで数えないため。表 2 の P-slow）。
	for _, l := range s.lines {
		if l.Closed() {
			closed++
		}
	}
	s.shutdown()
	return closed
}

// shutdown は、どの戻り方（途中の失敗もふくむ）でも 1 回だけ動く片づけ（表 2 の P-recancel）。
// 止める合図 → 全タブの Wait → finish の待ちの goroutine の終わり → 線を全部閉じる、の順。
// 止めるのを先にするのは、線を閉じる間（1 本 5 秒まで）に読みが動き続けないようにするため（表 2 の P-close5。
// 止めたあとの知らせは OnEvent が何もしないので、順番で数は変わらない）。
func (s *s2Tabs) shutdown() {
	s.once.Do(func() {
		s.stopTabs()
		for _, t := range s.tabs {
			t.Wait()
		}
		if s.drained != nil {
			<-s.drained
		}
		for _, l := range s.lines {
			l.Close()
		}
	})
}

// fetches は、全タブが打った読みの数（shutdown のあとに呼ぶと、もう変わらない）。
func (s *s2Tabs) fetches() int {
	n := 0
	for _, t := range s.tabs {
		n += t.Fetches()
	}
	return n
}

// CheckUnreadJitterMs は、S2 のずらす幅の決まり（0 か 2〜MaxUnreadJitterMs）。旗 -jitter と S2 の両方がこれを呼ぶ
// （入口ごとに決まりがずれないように。PR 前のレビューの指摘 7）。1 は乱数がいつも 0 で 0 と同じなので、紛らわしく断る。
// UnreadTab そのもの（NewUnreadTabJitter）は部品なので、0〜MaxUnreadJitterMs を受ける（DB 設計書 7.7 の表 4）。
func CheckUnreadJitterMs(ms int) error {
	if ms != 0 && (ms < 2 || ms > MaxUnreadJitterMs) {
		return fmt.Errorf("未読のずらす幅は 0 か 2〜%d（整数の ms）にしてください（%d）", MaxUnreadJitterMs, ms)
	}
	return nil
}

// countS2Read は、S2 の読み 1 回の返事を数える（DB 設計書 7.7 の「S2 の数え方」の表 1）。
// ① 止める合図で切れた読み（stopped）→ 打ち切り。② 知らせの時刻があれば速さとして Add（since から end まで）。
// ③ なければ成否だけ AddUntimed（知らせの時刻がない、もう 1 回の読み。Q-491）。温まりの間かは Tally が決める。
func countS2Read(unread *Tally, aborted *atomic.Int64, stopped bool, since, began, end time.Time, status int, err error) {
	if stopped {
		aborted.Add(1)
		return
	}
	if !since.IsZero() {
		unread.Add(since, end, status, err)
		return
	}
	unread.AddUntimed(began, status, err)
}

// s2Stopped は、読み 1 回が「止める合図で切れた」か（DB 設計書 7.7 の表 1 の前提）：止める合図が出ていて（c.Err() != nil）、
// 失敗の原因がその合図（errors.Is(err, context.Canceled)）のときだけ true。合図より前に本当に失敗した読み・期限切れは false。
func s2Stopped(c context.Context, err error) bool {
	return c.Err() != nil && errors.Is(err, context.Canceled)
}
