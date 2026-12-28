package message

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/media"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
	"github.com/pirishiki/raisechat/server/internal/tmpfile"
)

// 添付の画像を確かめる順番（docs/matrix-slow-and-heavy.md の表「確かめの順番」）。DB を使わず、checkImage だけを見る。
// 受け口を通した確かめは、internal/httpapi の TestImageTurnMatrix。

func turnFile(t *testing.T) *tmpfile.File {
	t.Helper()
	f, _, err := tmpfile.Receive(strings.NewReader("元の中身"), 100)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(f.Close)
	return f
}

func withPrepare(t *testing.T, f func([]byte, string) (media.Image, error)) {
	t.Helper()
	orig := prepareImageFunc
	prepareImageFunc = f
	t.Cleanup(func() { prepareImageFunc = orig })
}

// 守5：同時にメモリーに載せるのは 2 枚まで。
func TestImageCheckTwoAtATime(t *testing.T) {
	var now, most, left atomic.Int64
	left.Store(200)
	s := NewService(nil)
	withPrepare(t, func(data []byte, _ string) (media.Image, error) {
		n := now.Add(1)
		for m := most.Load(); n > m && !most.CompareAndSwap(m, n); m = most.Load() {
		}
		if n == 2 {
			// 2 枚目は、残りが列に並ぶまで中で待つ（3 枚目が入れるなら、ここで入ってくる）。
			for _, w := s.imageTurn.Count(); w == 0 && now.Load() == 2 && left.Load() > 2; _, w = s.imageTurn.Count() {
				runtime.Gosched()
			}
		}
		left.Add(-1)
		now.Add(-1)
		return media.Image{Data: data, Width: 1, Height: 1}, nil
	})
	var wg sync.WaitGroup
	for range 200 {
		f := turnFile(t)
		wg.Go(func() {
			if err := s.checkImage(context.Background(), f, &Attachment{}); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if most.Load() > 2 {
		t.Errorf("同時に %d 枚", most.Load())
	}
	if used, waiting := s.imageTurn.Count(); used != 0 || waiting != 0 {
		t.Errorf("順番が残った: %d・%d", used, waiting)
	}
}

// t3・t4・t6・P13：どの終わり方でも順番を返し、待っている次の画像が進む。
func TestImageCheckAlwaysGivesTurnBack(t *testing.T) {
	const panicMsg = "添付の画像を確かめる途中で panic しました"
	for _, c := range []struct {
		name    string
		prepare func(f *tmpfile.File) (media.Image, error)
		closed  bool // 確かめる前に、一時ファイルを読めなくする
		want    error
		logs    int
	}{
		{"t3 壊れた画像", func(*tmpfile.File) (media.Image, error) { return media.Image{}, media.ErrUnsupported }, false, ErrAttachmentUnsupported, 0},
		{"t3 縦横が大きすぎる", func(*tmpfile.File) (media.Image, error) { return media.Image{}, media.ErrTooManyPixels }, false, ErrAttachmentTooManyPixels, 0},
		{"t4 panic", func(*tmpfile.File) (media.Image, error) { panic("読み手の不具合（テスト）") }, false, ErrAttachmentUnsupported, 1},
		{"t6 読めない", nil, true, tmpfile.ErrDisk, 0},
		{"t6 書けない", func(f *tmpfile.File) (media.Image, error) { f.Close(); return media.Image{Data: []byte("x")}, nil }, false, tmpfile.ErrDisk, 0},
	} {
		for used := 1; used <= 2; used++ { // T1 と T2・TW（自分をふくめて使っている数）
			t.Run(c.name, func(t *testing.T) {
				logs := testlog.Capture(t)
				s := NewService(nil)
				if used == 2 {
					_ = s.imageTurn.Take(t.Context())
				}
				f, next := turnFile(t), turnFile(t)
				if c.closed {
					f.Close()
				}
				nextDone := make(chan error, 1)
				var first atomic.Bool
				// 次の画像は、確かめている間（順番が空く前）に列に入れる。
				queued := sync.OnceFunc(func() {
					go func() { nextDone <- s.checkImage(t.Context(), next, &Attachment{}) }()
					if used == 1 {
						return // もう 1 つ空いているので、待たずに進む
					}
					for _, w := s.imageTurn.Count(); w == 0 && len(nextDone) == 0; _, w = s.imageTurn.Count() {
						runtime.Gosched()
					}
				})
				withPrepare(t, func(data []byte, _ string) (media.Image, error) {
					if first.Swap(true) {
						return media.Image{Data: data, Width: 1, Height: 1}, nil // 次の画像
					}
					queued()
					return c.prepare(f)
				})
				if c.closed {
					first.Store(true)
				}
				if err := s.checkImage(t.Context(), f, &Attachment{}); !errors.Is(err, c.want) {
					t.Errorf("err = %v、ほしいのは %v", err, c.want)
				}
				queued() // 確かめる前に終わったとき（t6 読めない）。もう順番が返っているので、待たずに進む
				if err := <-nextDone; err != nil {
					t.Errorf("次の画像 = %v", err)
				}
				if u, w := s.imageTurn.Count(); u != used-1 || w != 0 {
					t.Errorf("使っている %d・待っている %d", u, w)
				}
				if n := len(logs.Find(slog.LevelError, panicMsg)); n != c.logs {
					t.Errorf("panic の記録 = %d 個", n)
				}
			})
		}
	}
}

// K7・守5：順番を返したあとは、画像の中身がメモリーに残らない（置き場へ送る間ずっと残ると、10 枚で 100MB になる）。
func TestImageCheckLetsGoOfData(t *testing.T) {
	freed := make(chan struct{})
	withPrepare(t, func([]byte, string) (media.Image, error) {
		data := make([]byte, 10<<20)
		runtime.AddCleanup(&data[0], func(struct{}) { close(freed) }, struct{}{})
		return media.Image{Data: data, Width: 3, Height: 4}, nil
	})
	f, a := turnFile(t), Attachment{}
	if err := NewService(nil).checkImage(t.Context(), f, &a); err != nil {
		t.Fatal(err)
	}
	giveUp := testwait.After()
	for {
		runtime.GC()
		select {
		case <-freed:
			runtime.KeepAlive(&a) // 添付の行は、まだ使っている
			return
		case <-giveUp:
			t.Fatal("確かめ終えた画像の中身が、メモリーに残っている")
		default:
			runtime.Gosched()
		}
	}
}

// K7：置き場へ送るのは、確かめた部品が返した中身（写真の情報を消したもの）。
func TestImageCheckReplacesFile(t *testing.T) {
	withPrepare(t, func([]byte, string) (media.Image, error) {
		return media.Image{Data: []byte("直した"), Width: 3, Height: 4}, nil
	})
	f, a := turnFile(t), Attachment{}
	if err := NewService(nil).checkImage(t.Context(), f, &a); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(f.Body())
	if err != nil || string(got) != "直した" || a.SizeBytes != int64(len("直した")) || *a.Width != 3 || *a.Height != 4 {
		t.Errorf("中身 = %q・%+v（%v）", got, a, err)
	}
}
