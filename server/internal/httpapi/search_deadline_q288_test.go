package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
	"github.com/pirishiki/raisechat/server/internal/testlog"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Q-288 と DB 設計書 5.1 の D5 の表の「5 秒と去ったのが同時」の行（機能定義書 2.5「どの札が切れたか」の 検索 5 秒 × 期限が先に切れていた）：
// 検索の枠（SearchTimeout）が先に切れ、そのあとに呼び出し元もやめた（重なった）。検索の枠の時間切れは故障の印ではないので、
// 検索は打ち切りとして返し、返事は 499、記録は見張りの Info 1 つだけ（Warn・Error なし。503 search_timeout も返さない）。
// 検索（GET .../search）と読み直し（GET .../messages?ids=）の 2 つの受け口で確かめる。
//
// 時間で作らない：口（SearchPause）が、枠が切れるのを待ち（枠の Err が DeadlineExceeded になったことを確かめる）、そのあとに呼び出し元を終わらせる。
// 終わらせ方は取り消し（Canceled）。本物のサーバーが相手の去ったときに札へ入れるのは Canceled だけなので、これを使う。

// srchWindowThenGone は、枠が切れたあとに呼び出し元をやめさせる口を作る（段 1 だけで動く）。
func srchWindowThenGone(caller *srchCaller) func(ctx context.Context, step int) error {
	return func(ctx context.Context, step int) error {
		if step != 1 {
			return nil
		}
		select {
		case <-ctx.Done():
		case <-testwait.After(): // 見切り（合否ではない）
			return errors.New("時間の枠が見切りまでに終わりません")
		}
		if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("枠が先に切れていません（Err = %v）。確かめになっていません", ctx.Err())
		}
		caller.end() // 枠が切れたあとに、呼び出し元もやめる
		return ctx.Err()
	}
}

func wantGoneOnlyInfo(t *testing.T, rec *httptest.ResponseRecorder, lg *testlog.Log) {
	t.Helper()
	if rec.Code != reqctx.StatusClientClosed {
		t.Errorf("返事 = %d（%s）、ほしいのは %d", rec.Code, rec.Body.String(), reqctx.StatusClientClosed)
	}
	if strings.Contains(rec.Body.String(), "search_timeout") {
		t.Errorf("やめた人に打ち切り（search_timeout）を返しています: %s", rec.Body.String())
	}
	if n := len(lg.Find(slog.LevelInfo, cxMsgCancelled)); n != 1 {
		t.Errorf("Info「%s」= %d 件、ほしいのは 1 件\n%s", cxMsgCancelled, n, lg.Dump())
	}
	if n := len(lg.AtLevel(slog.LevelError)); n != 0 {
		t.Errorf("Error が %d 件（検索の枠の時間切れは故障ではない）\n%s", n, lg.Dump())
	}
	if n := len(lg.AtLevel(slog.LevelWarn)); n != 0 {
		t.Errorf("Warn が %d 件\n%s", n, lg.Dump())
	}
}

func TestSearchWindowExpiredAndCallerGoneQ288(t *testing.T) {
	t.Run("検索：枠が先に切れ、呼び出し元もやめた → 499・Info 1 つ・Error なし", func(t *testing.T) {
		lg := testlog.Capture(t)
		caller := newSrchCaller(context.Canceled)
		defer caller.end()
		e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: 150 * time.Millisecond, searchPauseForTest: srchWindowThenGone(caller)})}}.fresh(t)
		o := e.ownerP()
		tok := srchTok(t)
		edxSend(t, e, o, e.pub, tok)
		req := httptest.NewRequest(http.MethodGet, srchPath(e, srchQ(tok)), nil).WithContext(caller)
		req.AddCookie(o.c)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		wantGoneOnlyInfo(t, rec, lg)
	})
	t.Run("読み直し：枠が先に切れ、呼び出し元もやめた → 499・Info 1 つ・Error なし", func(t *testing.T) {
		lg := testlog.Capture(t)
		caller := newSrchCaller(context.Canceled)
		defer caller.end()
		e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: 150 * time.Millisecond, searchPauseForTest: srchWindowThenGone(caller)})}}.fresh(t)
		o := e.ownerP()
		m := edxSend(t, e, o, e.pub, srchTok(t)).ID
		req := httptest.NewRequest(http.MethodGet, e.base()+"/messages?"+srfIDs(m), nil).WithContext(caller)
		req.AddCookie(o.c)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		wantGoneOnlyInfo(t, rec, lg)
	})
	// 対照：枠が切れただけ（呼び出し元は待っている）→ 今までどおり 503 search_timeout・記録なし（機能定義書 2.5 の表の 1 行目）。
	t.Run("検索：枠だけが切れた（相手はいる）→ 503 search_timeout・Error・Warn・Info なし", func(t *testing.T) {
		lg := testlog.Capture(t)
		hold := &srchPause{holdAt: 1}
		e := memEnv{chnEnv: chnEnv{newRTEnv(t, Options{SearchTimeout: 150 * time.Millisecond, searchPauseForTest: hold.pause})}}.fresh(t)
		o := e.ownerP()
		tok := srchTok(t)
		edxSend(t, e, o, e.pub, tok)
		memWant(t, srchGetRec(t, e, o, srchQ(tok)), "枠だけ", http.StatusServiceUnavailable, "search_timeout", srchMsgTimeout)
		if n := len(lg.AtLevel(slog.LevelError)) + len(lg.AtLevel(slog.LevelWarn)) + len(lg.Find(slog.LevelInfo, cxMsgCancelled)); n != 0 {
			t.Errorf("記録なしのはず\n%s", lg.Dump())
		}
	})
}
