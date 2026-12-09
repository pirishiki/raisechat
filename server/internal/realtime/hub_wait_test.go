package realtime

import (
	"context"
	"testing"
	"time"
)

// Wait の約束：線を扱う流れ（Enter〜Leave）が全部終わるまで待つ。サーバーを止めるとき、閉じる番号を書き終えるのを待つのに使う。

func TestWait_扱っている流れがなければすぐ終わる(t *testing.T) {
	h := NewHub()
	ctx, cancel := context.WithTimeout(context.Background(), waitLong)
	defer cancel()
	if !h.Wait(ctx) {
		t.Fatal("流れがないのに、待ち続けました")
	}
}

func TestWait_全部のLeaveが済むまで待つ(t *testing.T) {
	h := NewHub()
	h.Enter()
	h.Enter()

	done := make(chan bool, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitLong)
		defer cancel()
		done <- h.Wait(ctx)
	}()

	// 1 つ終わっただけでは、まだ待つ。
	h.Leave()
	select {
	case <-done:
		t.Fatal("流れが 1 つ残っているのに、待つのをやめました")
	case <-time.After(waitNone):
	}

	h.Leave()
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("全部終わったのに、時間切れの返事になりました")
		}
	case <-time.After(waitLong):
		t.Fatal("全部終わったのに、待ち続けました")
	}
}

func TestWait_終わらない流れは時間切れでfalse(t *testing.T) {
	h := NewHub()
	h.Enter()
	defer h.Leave()

	ctx, cancel := context.WithTimeout(context.Background(), waitNone)
	defer cancel()
	if h.Wait(ctx) {
		t.Fatal("流れが残っているのに、終わったという返事になりました")
	}
}

func TestWait_時間切れのあとでも次のWaitが正しく動く(t *testing.T) {
	h := NewHub()
	h.Enter()

	ctx, cancel := context.WithTimeout(context.Background(), waitNone)
	if h.Wait(ctx) {
		t.Fatal("流れが残っているのに、終わったという返事になりました")
	}
	cancel()

	h.Leave()
	ctx2, cancel2 := context.WithTimeout(context.Background(), waitLong)
	defer cancel2()
	if !h.Wait(ctx2) {
		t.Fatal("全部終わったのに、待ち続けました")
	}
	// もう一度始まって終わっても、閉じた口をもう一度閉じて落ちない。
	h.Enter()
	h.Leave()
}
