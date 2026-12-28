package profile

import (
	"context"
	"errors"
	"testing"
)

// アバターを作る順番：空きと取り消しが同時なら、取り消しを返し、順番は持たない（要件定義書の Q-281）。
// 順番の部品（internal/slots）の中の「番が来るのと同時」は、そちらの TestReadyAndGoneTogether が見る。
func TestTakeAvatarTurnCancelledWhenAlsoFree(t *testing.T) {
	turn := NewUploadGate().Turn()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := turn.Take(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v、ほしいのは取り消し", err)
	}
	if used, waiting := turn.Count(); used != 0 || waiting != 0 {
		t.Fatalf("取り消したのに、順番を持ったまま（使っている %d・待っている %d）", used, waiting)
	}
	// 取り消していなければ、順番を取れる。
	if err := turn.Take(context.Background()); err != nil {
		t.Fatalf("空いているのに取れません: %v", err)
	}
	if used, _ := turn.Count(); used != 1 {
		t.Fatalf("取れたのに、順番の数が %d", used)
	}
}
