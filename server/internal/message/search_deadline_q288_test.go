package message

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Q-288（機能定義書 2.5「どの札が切れたか」の 検索 5 秒 × サーバーの期限が先に切れていた、DB 設計書 5.1 の D5「5 秒と去ったのが同時」）：
// 検索・読み直しの枠（in.Timeout）が先に切れ、そのあとに呼び出し元もやめた。
//   - 返るエラーは context.Canceled を含み、ErrSearchTimeout ではない（やめた人に「時間がかかりすぎました」を返さない。Q-278）。
//   - 検索の枠の時間切れは故障の印ではないので、記録は書かない（Warn・Error なし）。返ったエラーを LogFailure に渡しても書かれない
//     （Canceled を含み、相手が去っているため）。番号 499・Info は受け口の見張りの仕事（httpapi/search_deadline_q288_test.go が見る）。
// 時間で作らない：口（SearchPause）が試しの枠（testwait.NewWindow。Q-550）を切り、枠の Err が DeadlineExceeded になったことを
// 確かめてから、呼び出し元をやめさせる。本物の時間を待たないので、段 1 より前の文（まとまりを始める・メンバーの確かめ）は、
// 遅い PC でも枠の中で成功する（L-72）。

// windowThenGone は、枠を切ったあとに呼び出し元をやめさせる口（段 1 だけで動く）。
func windowThenGone(cancel context.CancelFunc) SearchPause {
	return func(ctx context.Context, step int) error {
		if step != 1 {
			return nil
		}
		if err := testwait.ExpireWindow(ctx); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
		case <-testwait.After(): // 見切り（合否ではない）
			return errors.New("時間の枠が見切りまでに終わりません")
		}
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("枠が先に切れていません（Err = %v）。確かめになっていません", ctx.Err())
		}
		cancel()
		return ctx.Err()
	}
}

func TestSearchWindowExpiredAndCallerGoneQ288(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)

	calls := []struct {
		name string
		run  func(ctx context.Context, p SearchPause) error
	}{
		{"検索（Search）", func(ctx context.Context, p SearchPause) error {
			_, err := svc.Search(ctx, w.ownerID, w.wsID, SearchInput{Words: []string{"q288" + tKey()}, Timeout: testwait.GiveUp, PauseForTest: p, WindowForTest: testwait.NewWindow})
			return err
		}},
		{"読み直し（RefreshSearch）", func(ctx context.Context, p SearchPause) error {
			_, err := svc.RefreshSearch(ctx, w.ownerID, w.wsID, SearchRefreshInput{IDs: []int64{1}, Timeout: testwait.GiveUp, PauseForTest: p, WindowForTest: testwait.NewWindow})
			return err
		}},
	}
	for _, c := range calls {
		t.Run(c.name+"：枠が先に切れ、呼び出し元もやめた → Canceled を含み ErrSearchTimeout ではない・記録なし", func(t *testing.T) {
			lg := testlog.Capture(t)
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := reqctx.WatchStop(parent) // 呼び出し元の札（相手が去ったかを ClientGone が見る札）
			err := c.run(ctx, windowThenGone(cancel))
			if !errors.Is(err, context.Canceled) {
				t.Errorf("err = %v、ほしいのは context.Canceled を含む", err)
			}
			if errors.Is(err, ErrSearchTimeout) {
				t.Errorf("やめた人に ErrSearchTimeout を返しています: %v", err)
			}
			if n := len(lg.AtLevel(slog.LevelError)) + len(lg.AtLevel(slog.LevelWarn)); n != 0 {
				t.Errorf("Warn・Error が %d 件\n%s", n, lg.Dump())
			}
			// 受け口がこのエラーを LogFailure に渡しても、書かれない（原因が打ち切り）。
			reqctx.LogFailure(ctx, slog.LevelError, "検索に失敗しました", err)
			if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
				t.Errorf("返ったエラーを LogFailure に渡したら Error が %d 件\n%s", n, lg.Dump())
			}
		})
		t.Run(c.name+"：枠だけが切れた（呼び出し元は待っている）→ ErrSearchTimeout", func(t *testing.T) {
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := reqctx.WatchStop(parent)
			// 枠を切って、終わるのを待つだけ（呼び出し元はやめさせない）。
			hold := func(sctx context.Context, step int) error {
				if step != 1 {
					return nil
				}
				if err := testwait.ExpireWindow(sctx); err != nil {
					return err
				}
				select {
				case <-sctx.Done():
				case <-testwait.After(): // 見切り（合否ではない）
					return errors.New("時間の枠が見切りまでに終わりません")
				}
				return sctx.Err()
			}
			err := c.run(ctx, hold)
			if !errors.Is(err, ErrSearchTimeout) {
				t.Errorf("err = %v、ほしいのは ErrSearchTimeout", err)
			}
			if errors.Is(err, context.Canceled) {
				t.Errorf("相手は待っているのに Canceled を含んでいます: %v", err)
			}
		})
	}
}
