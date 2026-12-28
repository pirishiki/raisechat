package message

import (
	"context"
	"errors"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// H37（docs/matrix-slow-and-heavy.md。機能定義書 2.5・2.6）：検索の SQL の答えを待っている途中で、検索の 5 秒の枠が切れるのと、
// 相手が去るのが重なる。先に来たほうから 0.1 秒（db.LeaveGrace）だけ答えを待ち、去った人として扱う。
//
// 時間で作らない：探す SQL の答えの 1 バイト目を読むところ（testconn の LeaveAt）で、枠を切る・去る、を決めた順に起こす。
// 答えは、pgx が通信を打ち切るまで渡さないので、「文の途中」が必ず作れる。
func TestSearchDeadlineAndLeaveDuringStatement(t *testing.T) {
	_, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)

	calls := []struct {
		name string
		run  func(ctx context.Context, svc *Service, p SearchPause) error
	}{
		{"検索", func(ctx context.Context, svc *Service, p SearchPause) error {
			_, err := svc.Search(ctx, w.ownerID, w.wsID, SearchInput{Words: []string{"h37" + tKey()}, Timeout: testwait.GiveUp, PauseForTest: p, WindowForTest: testwait.NewWindow})
			return err
		}},
		{"読み直し", func(ctx context.Context, svc *Service, p SearchPause) error {
			_, err := svc.RefreshSearch(ctx, w.ownerID, w.wsID, SearchRefreshInput{IDs: []int64{1}, Timeout: testwait.GiveUp, PauseForTest: p, WindowForTest: testwait.NewWindow})
			return err
		}},
	}
	orders := []struct {
		name string
		do   func(expire, leave func())
		want error
	}{
		{"枠が先・去るのがあと", func(expire, leave func()) { expire(); leave() }, context.Canceled},
		{"去るのが先・枠があと", func(expire, leave func()) { leave(); expire() }, context.Canceled},
		{"枠だけ", func(expire, _ func()) { expire() }, ErrSearchTimeout},
		{"去るだけ", func(_, leave func()) { leave() }, context.Canceled},
	}
	for _, c := range calls {
		for _, o := range orders {
			t.Run(c.name+"："+o.name, func(t *testing.T) {
				svc, n := crBrokenService(t)
				// 接続を作り、文の準備も済ませておく（途中で止めるのが、探す SQL の答えになるように）。
				if err := c.run(testwait.Context(t), svc, nil); err != nil {
					t.Fatalf("止めていないのに探せない: %v", err)
				}
				parent, leave := context.WithCancel(context.Background())
				defer leave()
				arm := func(sctx context.Context, step int) error {
					if step == 1 {
						n.LeaveAt(0, func() {
							o.do(func() {
								if err := testwait.ExpireWindow(sctx); err != nil {
									t.Error(err)
								}
							}, leave)
						})
					}
					return nil
				}
				err := c.run(reqctx.WatchStop(parent), svc, arm)
				if !n.Reached() {
					t.Fatal("探す SQL の途中で止まっていない（確かめになっていない）")
				}
				if !errors.Is(err, o.want) {
					t.Errorf("err = %v、ほしいのは %v", err, o.want)
				}
				if o.want != ErrSearchTimeout && errors.Is(err, ErrSearchTimeout) {
					t.Errorf("去った人に「時間がかかりすぎました」を返した: %v", err)
				}
				// つかんだままの接続が残らない（束は 1 本だけなので、残れば次が進まない）。
				n.Heal()
				if err := c.run(testwait.Context(t), svc, nil); err != nil {
					t.Errorf("次の検索ができない: %v", err)
				}
			})
		}
	}
}
