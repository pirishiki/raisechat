package message

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 枠の作り方の口（SearchWindow。要件定義書の Q-550・Q-551）の決まり（DB 設計書 5.1 の「検索の枠のテストの作り方」の I4・I8）：
//   - 口があれば、検索・読み直し 1 回につき、ちょうど 1 回呼ぶ。渡すのは呼び出し元の ctx そのものと in.Timeout そのもの。
//   - 3 つの段の口（SearchPause）に渡る ctx は、口が返した枠そのもの（1 回の全体で 1 つの枠。Q-221）。
//   - 口がなければ（本番）、本物の context.WithTimeout（期限のある、試しの枠でない ctx）。

// windowSpy は、口の呼ばれ方を記録する。
type windowSpy struct {
	mu      sync.Mutex
	calls   int
	parents []context.Context
	lengths []time.Duration
	made    []context.Context
	steps   []context.Context
}

func (s *windowSpy) window(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	w, cancel := testwait.NewWindow(ctx, d)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	s.parents = append(s.parents, ctx)
	s.lengths = append(s.lengths, d)
	s.made = append(s.made, w)
	return w, cancel
}

func (s *windowSpy) pause(ctx context.Context, _ int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.steps = append(s.steps, ctx)
	return nil
}

func TestSearchWindowMakerOncePerCall(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	// 長さは、見切りと違う 30 秒（in.Timeout がそのまま口に渡るかを見る値。テストの間に本物の時間では切れない）。
	length := 30 * time.Second

	calls := []struct {
		name string
		run  func(ctx context.Context, s *windowSpy) error
	}{
		{"検索（Search）", func(ctx context.Context, s *windowSpy) error {
			_, err := svc.Search(ctx, w.ownerID, w.wsID, SearchInput{Words: []string{"win" + tKey()}, Timeout: length, PauseForTest: s.pause, WindowForTest: s.window})
			return err
		}},
		{"読み直し（RefreshSearch）", func(ctx context.Context, s *windowSpy) error {
			_, err := svc.RefreshSearch(ctx, w.ownerID, w.wsID, SearchRefreshInput{IDs: []int64{1}, Timeout: length, PauseForTest: s.pause, WindowForTest: s.window})
			return err
		}},
	}
	for _, c := range calls {
		t.Run(c.name, func(t *testing.T) {
			s := &windowSpy{}
			ctx := testwait.Context(t)
			if err := c.run(ctx, s); err != nil {
				t.Fatal(err)
			}
			if s.calls != 1 {
				t.Fatalf("口を呼んだ回数 = %d、ほしいのは 1", s.calls)
			}
			if s.parents[0] != ctx {
				t.Error("口に渡した ctx が、呼び出し元の ctx そのものではありません")
			}
			if s.lengths[0] != length {
				t.Errorf("口に渡した長さ = %v、ほしいのは in.Timeout の %v", s.lengths[0], length)
			}
			if len(s.steps) != 3 {
				t.Fatalf("呼ばれた段 = %d 個、ほしいのは 3", len(s.steps))
			}
			for i, sc := range s.steps {
				if sc != s.made[0] {
					t.Errorf("段 %d の ctx が、口の返した枠ではありません", i+1)
				}
			}
		})
	}
}

// 口がない（本番の形）：枠は、期限のある本物の ctx（試しの枠ではない）。
func TestSearchWindowWithoutMakerIsReal(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	s := &windowSpy{}
	if _, err := svc.Search(testwait.Context(t), w.ownerID, w.wsID, SearchInput{Words: []string{"win" + tKey()}, Timeout: testwait.GiveUp, PauseForTest: s.pause}); err != nil {
		t.Fatal(err)
	}
	if len(s.steps) != 3 {
		t.Fatalf("呼ばれた段 = %d 個、ほしいのは 3", len(s.steps))
	}
	if _, ok := s.steps[0].(*testwait.Window); ok {
		t.Error("口がないのに、試しの枠で動いています")
	}
	if _, ok := s.steps[0].Deadline(); !ok {
		t.Error("口がないのに、枠に期限がありません（context.WithTimeout で作るはず）")
	}
}
