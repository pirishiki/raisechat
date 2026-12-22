package bench

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"
)

// s2Line は、/ws の線 1 本（本物は *WS。テストでは偽の線を渡す）。ScreenLine の Dial が返す形。
// 未読だけのタブの集まり（s2Tabs）は、L-70 で画面のまね全部の waveTabs に置きかえた（K14）。
type s2Line interface {
	Closed() bool
	Close()
}

// CheckUnreadJitterMs は、S2 のずらす幅の決まり（0 か 2〜MaxUnreadJitterMs）。旗 -jitter と S2 の両方がこれを呼ぶ
// （入口ごとに決まりがずれないように。PR 前のレビューの指摘 7）。1 は乱数がいつも 0 で 0 と同じなので、紛らわしく断る。
// UnreadTab そのもの（NewUnreadTabJitter）は部品なので、0〜MaxUnreadJitterMs を受ける（DB 設計書 7.7 の表 4）。
func CheckUnreadJitterMs(ms int) error {
	if ms != 0 && (ms < 2 || ms > MaxUnreadJitterMs) {
		return fmt.Errorf("未読のずらす幅は 0 か 2〜%d（整数の ms）にしてください（%d）", MaxUnreadJitterMs, ms)
	}
	return nil
}

// countS2Read は、S2 の読み 1 回の返事を数える（DB 設計書 7.7 の「S2 の数え方」の表 1）。
// ① 止める合図で切れた読み（stopped）→ 打ち切り。② 知らせの時刻があれば速さとして Add（since から end まで）。
// ③ なければ成否だけ AddUntimed（知らせの時刻がない、もう 1 回の読み。Q-491）。温まりの間かは Tally が決める。
func countS2Read(unread *Tally, aborted *atomic.Int64, stopped bool, since, began, end time.Time, status int, err error) {
	if stopped {
		aborted.Add(1)
		return
	}
	if !since.IsZero() {
		unread.Add(since, end, status, err)
		return
	}
	unread.AddUntimed(began, status, err)
}

// s2Stopped は、読み 1 回が「止める合図で切れた」か（DB 設計書 7.7 の表 1 の前提）：止める合図が出ていて（c.Err() != nil）、
// 失敗の原因がその合図（errors.Is(err, context.Canceled)）のときだけ true。合図より前に本当に失敗した読み・期限切れは false。
func s2Stopped(c context.Context, err error) bool {
	return c.Err() != nil && errors.Is(err, context.Canceled)
}
