package realtime

import (
	"context"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// Wait の約束：線を扱う流れ（Enter〜Leave）が全部終わるまで待つ。サーバーを止めるとき、閉じる番号を書き終えるのを待つのに使う。
// 時間で待たない（要件定義書の Q-275）。「まだ終わっていない」は、取り消し済みの ctx で Wait を呼ぶか、
// 待ち手が使う口（idle）がまだ閉じていないかを、その場で見て確かめる。

// canceledCtx は、もう取り消した ctx を返す（Wait が「待たずに false」を返す道を確かめるため）。
func canceledCtx() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

func TestWait_扱っている流れがなければすぐ終わる(t *testing.T) {
	h := NewHub()
	// 取り消し済みの ctx でも true：流れがないときは、ctx を見ずにすぐ終わる。
	if !h.Wait(canceledCtx()) {
		t.Fatal("流れがないのに、待ち続けました")
	}
}

func TestWait_全部のLeaveが済むまで待つ(t *testing.T) {
	h := NewHub()
	h.Enter()
	h.Enter()

	done := make(chan bool, 1)
	go func() {
		done <- h.Wait(testwait.Context(t))
	}()

	// 待ち手が待ちの口を作ったのを見てから進める（作る前に Leave すると、待っている最中の場面を確かめられない）。
	idle := waitIdleMade(t, h)

	// 1 つ終わっただけでは、まだ待つ：口は閉じていない。Leave は口を呼んだ処理の中で閉じるので、その場で見てよい。
	h.Leave()
	select {
	case <-idle:
		t.Fatal("流れが 1 つ残っているのに、待ちの口が閉じられました")
	default:
	}
	select {
	case <-done:
		t.Fatal("流れが 1 つ残っているのに、待つのをやめました")
	default:
	}

	h.Leave()
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("全部終わったのに、時間切れの返事になりました")
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("全部終わったのに、待ち続けました")
	}
}

// waitIdleMade は、Wait が待ちの口（h.idle）を作るのを待ち、その口を返す。
// 待ち手は別に走っているので、口ができるまでは見直す（見切りつき。合否には使わない）。
func waitIdleMade(t *testing.T, h *Hub) chan struct{} {
	t.Helper()
	giveUp := testwait.After()
	for {
		h.mu.Lock()
		idle := h.idle
		h.mu.Unlock()
		if idle != nil {
			return idle
		}
		select {
		case <-giveUp:
			t.Fatal("Wait が待ち始めません")
		default:
		}
		time.Sleep(time.Millisecond) // 見直しの間（合否には使わない）
	}
}

func TestWait_終わらない流れは取り消しでfalse(t *testing.T) {
	h := NewHub()
	h.Enter()
	defer h.Leave()

	if h.Wait(canceledCtx()) {
		t.Fatal("流れが残っているのに、終わったという返事になりました")
	}
}

// 待っている最中（1 つ終わり、1 つ残っている）に取り消されたら、待つのをやめて false を返す
// （取り消し済みの ctx で呼ぶ場面とは別に、待ち始めたあとで取り消す場面。PR 前のレビュー）。
func TestWait_待っている最中の取り消しでfalse(t *testing.T) {
	h := NewHub()
	h.Enter()
	h.Enter()
	defer h.Leave()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan bool, 1)
	go func() {
		done <- h.Wait(ctx)
	}()
	waitIdleMade(t, h)
	h.Leave()
	cancel()
	select {
	case ok := <-done:
		if ok {
			t.Fatal("流れが 1 つ残っているのに、終わったという返事になりました")
		}
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("取り消したのに、待ち続けました")
	}
}

func TestWait_取り消しのあとでも次のWaitが正しく動く(t *testing.T) {
	h := NewHub()
	h.Enter()

	if h.Wait(canceledCtx()) {
		t.Fatal("流れが残っているのに、終わったという返事になりました")
	}

	h.Leave()
	if !h.Wait(testwait.Context(t)) {
		t.Fatal("全部終わったのに、待ち続けました")
	}
	// もう一度始まって終わっても、閉じた口をもう一度閉じて落ちない。
	h.Enter()
	h.Leave()
}
