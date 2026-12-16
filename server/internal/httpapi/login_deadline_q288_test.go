package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/auth"
	"github.com/pirishiki/raisechat/server/internal/testredis"
)

// DB 設計書 5.1 の D3 の表の新しい行（Q-288）：「f と a が重なった（Redis の 5 秒が先に切れていて、相手も去った）→ 499・Warn
// （Redis が答えなかった故障を消さない）」。ログインの 3 つの Redis の頼み（札を取る・記録を読む／札をのばす／間違いを書く・記録を消す）の
// どの段でも、正しいパスワード・間違ったパスワードのどちらでも、同じ。
//
// 作り方：頼みの 1 回の期限切れを、頼みが DeadlineExceeded で失敗する形（Redis の呼び出しの見張りが返すエラー）で作り、
// その直前に相手を去らせる（呼び出しの札を打ち切る）。頼みの失敗が返る時点では、相手はもう去っている。
// 返事は 499（見張りが決める）、記録は Warn 1 つ（ログインを止めた記録）と打ち切りの Info 1 つ、Error なし。
func TestLoginRedisDeadlineThenCallerGoneQ288(t *testing.T) {
	rdb, prefix := testredis.New(t)
	hook := &cxEvalHook{}
	rdb.AddHook(hook)
	e := newCxEnvCfg(t, testServerConfig{failures: auth.NewFailureStore(rdb, prefix)})
	stages := []string{"札を取る・記録を読む", "札をのばす（renew）", "間違いを書く・記録を消す"}
	for i, stage := range stages {
		for _, correct := range []bool{true, false} {
			who := map[bool]string{true: "正しい", false: "間違い"}[correct]
			t.Run(fmt.Sprintf("%s・f（5 秒が先に切れた）と a（相手も去った）が重なった・%s", stage, who), func(t *testing.T) {
				en := e.fresh(t)
				c := cxLoginCase(t, en)
				if !correct {
					var req loginRequest
					_ = json.Unmarshal(c.body, &req)
					req.Password = "chigau-aikotoba"
					c.body = cxJSON(t, req)
					c.okCode = http.StatusUnauthorized
				}
				res := en.exec(t, c, false, func(p *cxProbe) {
					hook.reset(func(n int) error {
						if n == i {
							p.cancel()
							return context.DeadlineExceeded
						}
						return nil
					})
				})
				if res.rec.Code != 499 {
					t.Errorf("返事 = %d（%s）、ほしいのは 499", res.rec.Code, res.rec.Body.String())
				}
				if n := len(en.log.Find(slog.LevelInfo, cxMsgCancelled)); n != 1 {
					t.Errorf("打ち切りの Info = %d 件、ほしいのは 1 件\n%s", n, en.log.Dump())
				}
				if n := len(en.log.AtLevel(slog.LevelWarn)); n != 1 {
					t.Errorf("Warn = %d 件、ほしいのは 1 件（Redis が答えなかった故障を消さない）\n%s", n, en.log.Dump())
				}
				if n := len(en.log.AtLevel(slog.LevelError)); n != 0 {
					t.Errorf("Error が %d 件\n%s", n, en.log.Dump())
				}
			})
		}
	}
	hook.reset(nil)
}
