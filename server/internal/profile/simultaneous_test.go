package profile

import (
	"context"
	"errors"
	"testing"
)

// アバターを作る順番：空きと取り消しが同時なら、取り消しを返し、順番は持たない（要件定義書の Q-281）。
// select は、受け取れる枝が 2 つあると気まぐれに選ぶので、空きが選ばれても作り始めないかを、何度もくり返して見る
// （先に取り消しを済ませ、空きもある形にしてから呼ぶ。時計は使わない）。
func TestTakeAvatarTurnCancelledWhenAlsoFree(t *testing.T) {
	s := &Service{makeAvatar: make(chan struct{}, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := range 200 {
		if err := s.takeAvatarTurn(ctx); !errors.Is(err, context.Canceled) {
			t.Fatalf("%d 回目：err = %v、ほしいのは取り消し", i+1, err)
		}
		if n := len(s.makeAvatar); n != 0 {
			t.Fatalf("%d 回目：取り消したのに、順番を %d つ持ったまま（ほかの人のアップロードが止まる）", i+1, n)
		}
	}
	// 取り消していなければ、順番を取れる。
	if err := s.takeAvatarTurn(context.Background()); err != nil {
		t.Fatalf("空いているのに取れません: %v", err)
	}
	if n := len(s.makeAvatar); n != 1 {
		t.Fatalf("取れたのに、順番の数が %d", n)
	}
}
