package profile

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/slots"
)

// アップロードの順番（Q-211）と、1 人が並べる数（K8）の場面。DB を使わず、順番だけを確かめる。

// 表ウ2 の p1（作る順番は空き）：自分の数が 0〜2 なら作り、3 なら、順番が空いていても断る。終わると、順番も数も元に戻る。
func TestMakingLimitTurnFree(t *testing.T) {
	for n := range 4 {
		g := NewUploadGate()
		s := &Service{gate: g}
		for range n {
			if !g.making.Try(7) {
				t.Fatal("前準備の数を取れない")
			}
		}
		want := media.ErrUnsupported // 絵ではないので、作る所まで行けばこれ
		if n == 3 {
			want = ErrTooManyMaking
		}
		if _, _, err := s.receiveAvatar(t.Context(), 7, strings.NewReader("x")); !errors.Is(err, want) {
			t.Errorf("自分の数 %d：%v、ほしいのは %v", n, err, want)
		}
		for range n {
			g.making.Release(7)
		}
		if used, waiting := g.turn.Count(); used != 0 || waiting != 0 || g.making.Keys() != 0 {
			t.Errorf("自分の数 %d：終わったのに、順番 %d・待ち %d・数のある人 %d が残った", n, used, waiting, g.making.Keys())
		}
	}
}

// K8：1 人が順番に並べるのは 3 つまで。4 つ目は待たずに断り、前の 3 つは打ち切らない。ほかの人は並べる。終わったら、また並べる。
func TestMakingLimitPerUser(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := NewUploadGate()
		s := &Service{gate: g}
		if err := g.turn.Take(t.Context()); err != nil { // だれかが作っている
			t.Fatal(err)
		}
		start := func(ctx context.Context, user int64) chan error {
			res := make(chan error, 1)
			go func() {
				_, _, err := s.receiveAvatar(ctx, user, strings.NewReader("x")) // 絵ではないので、作る所まで行けば ErrUnsupported
				res <- err
			}()
			synctest.Wait()
			return res
		}
		wantWaiting := func(n int) {
			t.Helper()
			if _, waiting := g.turn.Count(); waiting != n {
				t.Fatalf("待っている数 = %d、ほしいのは %d", waiting, n)
			}
		}
		leaveCtx, leave := context.WithCancel(t.Context())
		first := []chan error{start(t.Context(), 7), start(t.Context(), 7), start(leaveCtx, 7)}
		wantWaiting(3)
		before := time.Now()
		if err := <-start(t.Context(), 7); !errors.Is(err, ErrTooManyMaking) || time.Since(before) != 0 {
			t.Fatalf("4 つ目 = %v（%v 待った）、ほしいのは、待たずに ErrTooManyMaking", err, time.Since(before))
		}
		wantWaiting(3) // 前の 3 つは、並んだまま
		other := start(t.Context(), 8)
		wantWaiting(4)
		// 1 つが去ると、その分だけまた並べる。
		leave()
		if err := <-first[2]; !errors.Is(err, context.Canceled) {
			t.Fatalf("去ったもの = %v", err)
		}
		again := start(t.Context(), 7)
		wantWaiting(4)
		if err := <-start(t.Context(), 7); !errors.Is(err, ErrTooManyMaking) {
			t.Fatalf("去った分より多く並べた: %v", err)
		}
		g.turn.Give()
		for i, c := range []chan error{first[0], first[1], other, again} {
			if err := <-c; !errors.Is(err, media.ErrUnsupported) {
				t.Errorf("%d 番目 = %v、ほしいのは、作る所まで進むこと", i, err)
			}
		}
		if n := g.making.Keys(); n != 0 {
			t.Errorf("終わったのに、数が残っている人が %d 人", n)
		}
	})
}

// 数えるのは、受け取り終え、空と大きさの断りを通ってから。断られるものは、数に入れない。
func TestMakingLimitCountsAfterChecks(t *testing.T) {
	g := NewUploadGate()
	s := &Service{gate: g}
	for range maxMakingPerUser {
		g.making.Try(7)
	}
	if _, _, err := s.receiveAvatar(t.Context(), 7, strings.NewReader("")); !errors.Is(err, media.ErrUnsupported) {
		t.Errorf("空 = %v", err)
	}
	if _, _, err := s.receiveAvatar(t.Context(), 7, bytes.NewReader(make([]byte, media.MaxAvatarBytes+1))); !errors.Is(err, ErrAvatarTooLarge) {
		t.Errorf("大きすぎる = %v", err)
	}
}

// a4・P14：順番が来なければ「混み合っています」。先に相手が去っていれば、そちらを返す。どちらも、数と順番を返す。
func TestReceiveAvatarBusy(t *testing.T) {
	g := newUploadGate(0) // 待つ長さ 0：来たときには、もう上限
	s := &Service{gate: g}
	if _, _, err := s.receiveAvatar(context.Background(), 1, strings.NewReader("x")); !errors.Is(err, ErrUploadBusy) {
		t.Fatalf("err = %v", err)
	}
	ctx, leave := context.WithCancel(context.Background())
	leave()
	if _, _, err := s.receiveAvatar(ctx, 1, strings.NewReader("x")); !errors.Is(err, context.Canceled) {
		t.Fatalf("去ったあと: err = %v", err)
	}
	if used, waiting := g.Turn().Count(); used != 0 || waiting != 0 || g.making.Keys() != 0 {
		t.Fatalf("残っている: 使っている %d・待っている %d・数のある人 %d", used, waiting, g.making.Keys())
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
