package bench

import (
	"context"
	"sync"
)

// reloadEvents は、画面が未読を読み直す知らせの種類（web/src/unread/UnreadProvider.tsx と同じ）。
var reloadEvents = map[string]bool{
	"message": true, "message_changed": true, "read": true, "channels": true, "members": true, "resync": true,
}

// UnreadTab は、画面の 1 タブの「未読の読み直し」のまね（DB 設計書の 7.4 の S2・7.7）。
// 1 タブで同時に打つのは 1 本だけ。打っている途中に知らせが来たら、終わったあとに 1 回だけ打ち直す
// （途中に何回来ても 1 回）。画面と同じ重さで、サーバーに読み直しが届くようにするため。
type UnreadTab struct {
	fetch func(context.Context) error
	ctx   context.Context

	mu       sync.Mutex
	inFlight bool
	again    bool
	fetches  int
	idle     *sync.Cond
}

// NewUnreadTab は、タブを作る。fetch は GET /api/unread を 1 回打つ処理。
func NewUnreadTab(fetch func(context.Context) error) *UnreadTab {
	return NewUnreadTabContext(context.Background(), fetch)
}

// NewUnreadTabContext は、ctx が終わったら新しく打たないタブを作る（測る回を途中で止めるとき）。
func NewUnreadTabContext(ctx context.Context, fetch func(context.Context) error) *UnreadTab {
	t := &UnreadTab{fetch: fetch, ctx: ctx}
	t.idle = sync.NewCond(&t.mu)
	return t
}

// OnEvent は、知らせ 1 つを受け取る。読み直す種類なら読み直す（途中なら、終わったあとに 1 回）。
func (t *UnreadTab) OnEvent(eventType string) {
	if !reloadEvents[eventType] {
		return
	}
	t.mu.Lock()
	if t.inFlight {
		t.again = true
		t.mu.Unlock()
		return
	}
	if t.ctx.Err() != nil {
		t.mu.Unlock()
		return
	}
	t.inFlight = true
	t.fetches++
	t.mu.Unlock()
	go t.loop()
}

// loop は、1 本打ち、途中に知らせが来ていれば、もう 1 本打つ。打つものがなくなったら終わる。
func (t *UnreadTab) loop() {
	for {
		// 失敗しても、画面のように間を空けて聞き直すことはしない（測る回の中では、失敗は Tally が数える）。
		_ = t.fetch(t.ctx)
		t.mu.Lock()
		if t.again && t.ctx.Err() == nil {
			t.again = false
			t.fetches++
			t.mu.Unlock()
			continue
		}
		t.again = false
		t.inFlight = false
		t.idle.Broadcast()
		t.mu.Unlock()
		return
	}
}

// Wait は、打っているもの（打ち直しもふくむ）が全部終わるのを待つ。
func (t *UnreadTab) Wait() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for t.inFlight {
		t.idle.Wait()
	}
}

// Fetches は、打った回数。
func (t *UnreadTab) Fetches() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.fetches
}
