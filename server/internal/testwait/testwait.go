// Package testwait は、サーバーのテストが使う「止まらないための見切り」を 1 か所にまとめる（要件定義書の Q-274）。
//
// 見切りは、壊れたときに待ちつづけないための時間で、合否には使わない。
// うまくいけばすぐ終わる待ちにだけ使うので、長くしてもテストは遅くならない。
// 「来ない」を時間で決めることや、Sleep で何かが起きるのを待つことには使わない（Q-275）。
// 本番のコードからは使わない（テストのファイルからだけ読む）。
package testwait

import (
	"context"
	"testing"
	"time"
)

// GiveUp は、どのテストでも同じ見切りの長さ。重い PC でも正しい作りが落ちないよう、十分に長くしてある。
const GiveUp = 60 * time.Second

// After は、見切りが来たら閉じる道を返す（select の中で「止まらないため」にだけ使う）。
func After() <-chan time.Time {
	return time.After(GiveUp)
}

// Context は、見切りつきの ctx を返す。テストが終わると自動で取り消す。
func Context(t testing.TB) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), GiveUp)
	t.Cleanup(cancel)
	return ctx
}
