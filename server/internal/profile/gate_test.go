package profile

import (
	"context"
	"errors"
	"testing"
)

// アップロードの札（Q-233）の場面。DB を使わず、札だけを確かめる。

func TestUploadGateLimit(t *testing.T) {
	g := newUploadGate(2)
	_, leave1, err := g.enter(context.Background(), 1)
	if err != nil {
		t.Fatalf("1 つ目: %v", err)
	}
	_, leave2, err := g.enter(context.Background(), 2)
	if err != nil {
		t.Fatalf("2 つ目: %v", err)
	}
	// いっぱい：待たずに断る。
	if _, _, err := g.enter(context.Background(), 3); !errors.Is(err, ErrUploadBusy) {
		t.Fatalf("いっぱいのときの 3 つ目: err = %v", err)
	}
	// 1 つ終われば、また受け付ける。
	leave1()
	_, leave3, err := g.enter(context.Background(), 3)
	if err != nil {
		t.Fatalf("空いたあとの 3 つ目: %v", err)
	}
	leave2()
	leave3()
	if n := len(g.inFlight); n != 0 {
		t.Fatalf("全部終えたのに札が %d 個残っている", n)
	}
}

func TestUploadGateSameUserSupersedes(t *testing.T) {
	g := newUploadGate(4)
	ctxA, leaveA, err := g.enter(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	ctxOther, leaveOther, err := g.enter(context.Background(), 8)
	if err != nil {
		t.Fatal(err)
	}
	ctxB, leaveB, err := g.enter(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	// 同じ人の前のアップロードは、新しいものが来た印で打ち切られる。
	if !errors.Is(context.Cause(ctxA), errSuperseded) {
		t.Fatalf("前のアップロードが打ち切られていない: cause = %v", context.Cause(ctxA))
	}
	// ほかの人・新しいほうは、そのまま。
	if ctxOther.Err() != nil || ctxB.Err() != nil {
		t.Fatalf("打ち切ってはいけないものが打ち切られた: other=%v B=%v", ctxOther.Err(), ctxB.Err())
	}
	// 前のものが終わっても、新しいほうの印は消さない（このあと 3 つ目が来たら、新しいほうを打ち切れるように）。
	leaveA()
	_, leaveC, err := g.enter(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	if !errors.Is(context.Cause(ctxB), errSuperseded) {
		t.Fatalf("前のものが終わったあと、新しいほうの印が消えていた: cause = %v", context.Cause(ctxB))
	}
	leaveB()
	leaveC()
	leaveOther()
	if len(g.byUser) != 0 || len(g.inFlight) != 0 {
		t.Fatalf("終えたのに残っている: byUser=%d inFlight=%d", len(g.byUser), len(g.inFlight))
	}
}

func TestUploadGateDefaultSize(t *testing.T) {
	if got := cap(NewUploadGate().inFlight); got != MaxAvatarUploadsInFlight || MaxAvatarUploadsInFlight != 4 {
		t.Fatalf("受け付ける数 = %d（決まりは 4。Q-233）", got)
	}
}
