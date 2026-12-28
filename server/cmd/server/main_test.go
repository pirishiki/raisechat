package main

import (
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/config"
)

// 読んだ設定が、受け口に渡っているか（つなぎ忘れると、測るときに上限が外れない・本番の Cookie の印が付かない）。
func TestHandlerOptions(t *testing.T) {
	for _, on := range []bool{false, true} {
		if o := handlerOptions(config.Config{CookieSecure: on}); o.CookieSecure != on || o.UserLimitsOff {
			t.Errorf("CookieSecure = %v のとき %+v", on, o)
		}
		if o := handlerOptions(config.Config{UserLimitsOff: on}); o.UserLimitsOff != on || o.CookieSecure {
			t.Errorf("UserLimitsOff = %v のとき %+v", on, o)
		}
	}
}

// サーバーを止めるときに待つ長さが、決まり（DB 設計書 3.1「サーバーを止めるときの順番」の 2・3、
// 「添付の片づけ」の 25 秒、機能定義書の 2.1「サーバーを止めるとき」の 5 秒）と同じかを、数として確かめる。
// 止める流れそのものは時間に頼るので、テストでは動かさない。長さが黙って変わらないことだけを見る（再レビュー）。
// 見回りの間と、ヘッダーを読む長さも、ここで見る（要件定義書の Q-274）。
func TestShutdownDurations(t *testing.T) {
	for _, c := range []struct {
		name      string
		got, want time.Duration
	}{
		{"処理中の呼び出しを待つ（Q-284。確定の期限 15 秒より長い）", shutdownWait, 20 * time.Second},
		{"札の返し直しを待つ", turnReleaseWait, 5 * time.Second},
		{"閉じる番号を書き終えるのを待つ", closeWriteWait, 5 * time.Second},
		{"添付の片づけを待つ", cleanupWait, 25 * time.Second},
		{"見回り：DB", defaultPatrolEvery.db, time.Minute},
		{"見回り：Redis", defaultPatrolEvery.redis, time.Minute},
		{"見回り：置き場（公開先の無料の枠を使いすぎない）", defaultPatrolEvery.storage, 5 * time.Minute},
		{"ヘッダーを読み終えるまで", readHeaderWait, 10 * time.Second},
	} {
		if c.got != c.want {
			t.Errorf("%s = %v、ほしいのは %v", c.name, c.got, c.want)
		}
	}
}
