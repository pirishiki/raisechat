package bench

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// TestDelayProxy_ChunkDelaysOverlap は、かたまりごとの遅れが並んで進むかを確かめる（PR 前のレビューの指摘 5）。
// 1 つ目のかたまりの遅れが終わる前に、2 つ目のかたまりの遅れも始まること。順に寝る作りだと、2 つ目の wait は
// 1 つ目が終わるまで呼ばれず、大きい返事ほど遅れが足されて遅く見える。
// 時間では待たない：wait は門（gate）が開くまで止まる差しかえで、呼ばれた回数を見る。
func TestDelayProxy_ChunkDelaysOverlap(t *testing.T) {
	gate := make(chan struct{})
	var mu sync.Mutex
	called := 0
	calls := make(chan struct{}, 8)
	wait := func(ctx context.Context, d time.Duration) bool {
		mu.Lock()
		called++
		mu.Unlock()
		calls <- struct{}{}
		select {
		case <-gate:
			return true
		case <-ctx.Done():
			return false
		}
	}
	s := newSink(t)
	_, addr := newProxy(t, s.addr, 3*ms, wait)
	c := dial(t, addr)

	// 1 つ目のかたまり。wait が呼ばれる（門は閉じたまま）。
	if _, err := c.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-calls:
	case <-testwait.After():
		t.Fatal("1 つ目のかたまりで wait が呼ばれない")
	}
	// 2 つ目のかたまり。1 つ目の遅れが終わっていなくても、2 つ目の wait が呼ばれる。
	if _, err := c.Write([]byte("b")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-calls:
	case <-testwait.After():
		t.Fatal("1 つ目の遅れが終わるまで、2 つ目のかたまりの遅れが始まらない（遅れが足されて遅く見える）")
	}
	// 門を開けると、順番どおり両方届く。
	close(gate)
	if got := string(s.waitBytes(t, 2)); got != "ab" {
		t.Fatalf("届いた中身 %q、ほしいのは \"ab\"", got)
	}
}
