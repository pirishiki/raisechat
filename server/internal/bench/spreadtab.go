package bench

import (
	"context"
	"sync"
	"time"
)

// spreadRange は、知らせで読み直すまでに待つ長さの範囲（MinMs〜MinMs+WidthMs−1 ミリ秒）。
type spreadRange struct{ MinMs, WidthMs int }

// spreadRanges は、-jitter の幅を画面の部品ごとの範囲に分ける（Q-584。200 なら、会話の列 0〜99・未読 100〜199・ほか 0〜199）。
// 0 なら、どの部品もずらさない。
func spreadRanges(jitterMs int) (pane, unread, other spreadRange) {
	half := jitterMs / 2
	return spreadRange{0, half}, spreadRange{half, jitterMs - half}, spreadRange{0, jitterMs}
}

// SpreadTab は、画面の「知らせで読み直すとき、ずらして・1 本ずつ・途中に来たら終わってからもう 1 回」
// （web/src/lib/spreadReader.ts。L-70・Q-579〜Q-586）のまね。順番の決まりは中の UnreadTab が持ち、
// ここは速さの起点（まだ答えていない、いちばん早い知らせの時刻）だけを足す。
type SpreadTab struct {
	tab *UnreadTab
	now func() time.Time

	mu      sync.Mutex
	pending time.Time
}

// NewSpreadTab は、ずらす形の部品を作る。fetch の since は、その読みが答える、いちばん早い知らせの時刻（なければ 0）。
// ctx・fetch が nil、幅が範囲の外なのは呼ぶ側のまちがいなので panic。now が nil なら time.Now。
func NewSpreadTab(ctx context.Context, fetch func(c context.Context, since time.Time) error, now func() time.Time, o JitterOptions) *SpreadTab {
	if fetch == nil {
		panic("SpreadTab: fetch が nil です")
	}
	if now == nil {
		now = time.Now
	}
	t := &SpreadTab{now: now}
	tab, err := NewUnreadTabJitter(ctx, func(c context.Context) error {
		// 読み始めに起点を取って空にする（まとめる形の数え方＝K4）。このあとに来た知らせは、次の読みの起点になる。
		t.mu.Lock()
		since := t.pending
		t.pending = time.Time{}
		t.mu.Unlock()
		return fetch(c, since)
	}, o)
	if err != nil {
		panic(err)
	}
	t.tab = tab
	return t
}

// OnEvent は、読み直しの知らせを 1 つ受ける（受ける種類かは呼ぶ側が決める）。
func (t *SpreadTab) OnEvent() {
	t.mu.Lock()
	if t.pending.IsZero() {
		t.pending = t.now()
	}
	t.mu.Unlock()
	// 中の UnreadTab が受ける種類に合わせて "resync" で渡す。
	t.tab.OnEvent("resync")
}

// Wait は、読みが止まるまで待つ。
func (t *SpreadTab) Wait() { t.tab.Wait() }

// Fetches は、始めた読みの数。
func (t *SpreadTab) Fetches() int { return t.tab.Fetches() }

// SpreadRoster は、名簿のずらす形のまね（web/src/lib/roster.tsx の reader。Q-585）。
// resync のあとずらして待ち、覚えた人を 100 人ずつ順に読む。読んでいる途中の resync は、終わってからもう 1 回。
type SpreadRoster struct {
	tab *SpreadTab

	mu    sync.Mutex
	pages int
}

// NewSpreadRoster は、名簿のずらす形を作る。fetch の ctx からは、RosterTab と同じく RosterSince・RosterLast を取り出せる。
// o.OnDrop は、止める合図で最後まで打たずに終わった読み 1 回ごとに呼ぶ。
func NewSpreadRoster(ctx context.Context, ids []int64, fetch func(c context.Context, ids []int64) error, now func() time.Time, o JitterOptions) *SpreadRoster {
	if fetch == nil {
		panic("SpreadRoster: fetch が nil です")
	}
	ids = append([]int64(nil), ids...)
	r := &SpreadRoster{}
	r.tab = NewSpreadTab(ctx, func(c context.Context, since time.Time) error {
		c = context.WithValue(c, rosterSinceKey{}, since)
		var failed error
		for i := 0; i < len(ids); i += rosterBatch {
			if c.Err() != nil {
				// 途中のページで止めた：残りを打たずに終わる読みを 1 回数える（最初のページの前に止まったときも同じ）。
				if o.OnDrop != nil {
					o.OnDrop()
				}
				return c.Err()
			}
			end := min(i+rosterBatch, len(ids))
			r.mu.Lock()
			r.pages++
			r.mu.Unlock()
			// 失敗しても残りのページは打つ（画面と同じ。聞き直しの待ちはまねない＝K12）。
			if err := fetch(context.WithValue(c, rosterLastKey{}, end == len(ids)), ids[i:end]); err != nil && failed == nil {
				failed = err
			}
		}
		return failed
	}, now, o)
	return r
}

// OnResync は、resync を 1 つ受ける。
func (r *SpreadRoster) OnResync() { r.tab.OnEvent() }

// Wait は、読みが止まるまで待つ。
func (r *SpreadRoster) Wait() { r.tab.Wait() }

// Pages は、打ったページ（HTTP）の数（V9）。
func (r *SpreadRoster) Pages() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.pages
}
