package profile

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pirishiki/raisechat/server/internal/slots"
)

// アップロードの順番（Q-211・Q-230）の場面。DB を使わず、順番だけを確かめる。

// a1・a2：同じ人の次が来たら、前のものを打ち切る。ほかの人は打ち切らない。受け付ける数は絞らない。
func TestUploadGateSameUserSupersedes(t *testing.T) {
	g := NewUploadGate()
	ctxA, leaveA := g.enter(context.Background(), 7)
	ctxOther, leaveOther := g.enter(context.Background(), 8)
	ctxB, leaveB := g.enter(context.Background(), 7)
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
	_, leaveC := g.enter(context.Background(), 7)
	if !errors.Is(context.Cause(ctxB), errSuperseded) {
		t.Fatalf("前のものが終わったあと、新しいほうの印が消えていた: cause = %v", context.Cause(ctxB))
	}
	leaveB()
	leaveC()
	leaveOther()
	if len(g.byUser) != 0 {
		t.Fatalf("終えたのに残っている: byUser=%d", len(g.byUser))
	}
}

// a4・P14：順番が来なければ「混み合っています」。先に次のアップロードに打ち切られていれば、そちらを返す。
func TestReceiveAvatarBusy(t *testing.T) {
	g := newUploadGate(0) // 待つ長さ 0：来たときには、もう上限
	s := &Service{gate: g}
	if _, _, err := s.receiveAvatar(context.Background(), strings.NewReader("x")); !errors.Is(err, ErrUploadBusy) {
		t.Fatalf("err = %v", err)
	}
	ctx, leave := g.enter(context.Background(), 1)
	defer leave()
	_, leaveNext := g.enter(context.Background(), 1)
	defer leaveNext()
	if _, _, err := s.receiveAvatar(ctx, strings.NewReader("x")); !errors.Is(err, context.Canceled) {
		t.Fatalf("打ち切られたあと: err = %v", err)
	}
	if used, waiting := g.Turn().Count(); used != 0 || waiting != 0 {
		t.Fatalf("順番が残っている: 使っている %d・待っている %d", used, waiting)
	}
}

// 作るのは 1 枚ずつ（Q-211）。2 枚目は、ちょうど 15 秒待っても順番が来なければ断る（中だけで進む時計で見る）。
func TestUploadGateDefaultWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := NewUploadGate()
		if err := g.turn.Take(t.Context()); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		if err := g.turn.Take(t.Context()); !errors.Is(err, slots.ErrBusy) || time.Since(start) != 15*time.Second {
			t.Fatalf("2 枚目 = %v（%v 待った）、ほしいのは 15 秒で ErrBusy", err, time.Since(start))
		}
	})
}
