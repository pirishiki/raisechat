package profile

import (
	"errors"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/media"
)

// アバターを作る途中で panic が起きても、順番の札を返す（Q-211）。
// 返さないと、そのあと全員のアップロードが順番待ちで止まり続ける。
func TestMakeAvatarHeldReturnsSlotOnPanic(t *testing.T) {
	orig := makeAvatarFunc
	t.Cleanup(func() { makeAvatarFunc = orig })
	makeAvatarFunc = func([]byte) ([]byte, string, error) { panic("読み手の不具合（テスト）") }

	s := &Service{makeAvatar: make(chan struct{}, 1)}
	s.makeAvatar <- struct{}{} // Upload と同じく、札を取ってから呼ぶ
	out, ct, err := s.makeAvatarHeld([]byte("x"))
	if !errors.Is(err, media.ErrUnsupported) || out != nil || ct != "" {
		t.Fatalf("panic のとき = %v・%q・%v、ほしいのは ErrUnsupported", out, ct, err)
	}
	select {
	case s.makeAvatar <- struct{}{}:
	default:
		t.Fatal("札が返っていない（次のアップロードが止まる）")
	}
}
