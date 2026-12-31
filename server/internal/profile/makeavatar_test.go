package profile

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// アバターを作る途中で panic が起きても、順番を返し、記録を残す（Q-211）。
// 返さないと、そのあと全員のアップロードが順番待ちで止まり続ける。
func TestMakeAvatarHeldReturnsTurnOnPanic(t *testing.T) {
	orig := makeAvatarFunc
	t.Cleanup(func() { makeAvatarFunc = orig })
	makeAvatarFunc = func([]byte) ([]byte, string, error) { panic("読み手の不具合（テスト）") }
	logs := testlog.Capture(t)

	s := &Service{gate: NewUploadGate()}
	out, ct, err := s.receiveAvatar(context.Background(), 1, strings.NewReader("x"))
	if !errors.Is(err, media.ErrUnsupported) || out != nil || ct != "" {
		t.Fatalf("panic のとき = %v・%q・%v、ほしいのは ErrUnsupported", out, ct, err)
	}
	if used, _ := s.gate.turn.Count(); used != 0 {
		t.Fatal("順番が返っていない（次のアップロードが止まる）")
	}
	if s.gate.making.Keys() != 0 {
		t.Fatal("並べている数が戻っていない（その人が、あと 2 つしか並べなくなる）")
	}
	if n := len(logs.Find(slog.LevelError, "アバターを作る途中で panic しました")); n != 1 {
		t.Fatalf("panic の Error の記録が %d 個（1 個のはず）:\n%s", n, logs.Dump())
	}
}

// a5：順番を取ったあとに一時ファイルを読めなければ、サーバーの失敗として返し、順番を返す。
func TestMakeAvatarHeldDiskError(t *testing.T) {
	s := &Service{gate: NewUploadGate()}
	file, _, err := tmpfile.Receive(strings.NewReader("x"), 10)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	if err := s.gate.turn.Take(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.makeAvatarHeld(context.Background(), file); !errors.Is(err, tmpfile.ErrDisk) {
		t.Fatalf("err = %v", err)
	}
	if used, _ := s.gate.turn.Count(); used != 0 {
		t.Fatal("順番が返っていない")
	}
}
