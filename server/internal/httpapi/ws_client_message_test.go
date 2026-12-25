package httpapi

import (
	"context"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 終わらない送り方（続きがあると言ったまま、送り終えない）でも、届き始めた時点で 1008 で閉じる。
func TestWSUnfinishedClientMessageClosesWith1008(t *testing.T) {
	e := newRTEnv(t, Options{})
	c := e.connect(t, e.c, "")
	ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
	defer cancel()
	w, err := c.conn.Writer(ctx, websocket.MessageText)
	if err != nil {
		t.Fatal(err)
	}
	// 部品が手元にためる分をこえる量を書いて、本当に送らせる。閉じる（w.Close）は呼ばない。
	if _, err := w.Write(make([]byte, 100_000)); err != nil {
		t.Fatal(err)
	}
	c.wantClose(t, websocket.StatusPolicyViolation, "送り終えない線")
	waitHubCount(t, e.hub, 0)
}

// 画面から何か届いた線は、サーバーがそのとき何をしていても、1008 を伝えてから閉じる（Q-629）。
// 前は、届いた瞬間に書いている途中の知らせが打ち切られ、番号を伝えないまま線が切れることがあった。
// 重なりは狙った瞬間に合わせにくいので、同じ形を何本もつないで、1 本も外れないことを見る。
func TestWSClientMessageAlwaysClosesWith1008(t *testing.T) {
	const lines = 50
	text := []byte(`{"type":"hello"}`)
	cases := []struct {
		name string
		opts Options
		// hello を待ってから送るか。待たなければ、札の確かめ・hello の書き込みと重なる。
		waitHello bool
		kind      websocket.MessageType
		body      []byte
		times     int
	}{
		{"用意をしている間に届く", Options{}, false, websocket.MessageText, text, 1},
		{"用意をしている間に、続けて届く", Options{}, false, websocket.MessageText, text, 5},
		{"用意が済んでから届く", Options{}, true, websocket.MessageText, text, 1},
		{"知らせと「聞こえる？」を書いている間に届く", Options{PingInterval: time.Millisecond}, true, websocket.MessageText, text, 1},
		{"札を確かめている間に届く", Options{SessionCheckInterval: time.Millisecond}, true, websocket.MessageText, text, 1},
		{"文字でないものが届く", Options{PingInterval: time.Millisecond}, true, websocket.MessageBinary, []byte{0, 1, 2}, 1},
		{"空のものが届く", Options{PingInterval: time.Millisecond}, true, websocket.MessageText, nil, 1},
		{"大きすぎるものが届く", Options{PingInterval: time.Millisecond}, true, websocket.MessageText, make([]byte, 40000), 1},
		{"用意をしている間に、大きすぎるものが届く", Options{}, false, websocket.MessageText, make([]byte, 40000), 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newRTEnv(t, tc.opts)
			codes := map[websocket.StatusCode]int{}
			for range lines {
				var c *rtClient
				if tc.waitHello {
					c = e.connect(t, e.c, "")
				} else {
					c = e.connectNoHello(t, e.c, "", "")
				}
				ctx, cancel := context.WithTimeout(context.Background(), testwait.GiveUp)
				for range tc.times {
					// 2 つ目からは、サーバーがもう閉じていて書けないことがある。見るのは閉じる番号だけ。
					if err := c.conn.Write(ctx, tc.kind, tc.body); err != nil {
						break
					}
				}
				cancel()
				// hello は、届いてから閉じられても、届かずに閉じられてもよい。
				if _, closed := c.untilMarker(t, -1, tc.name); !closed {
					t.Fatal("閉じられていません")
				}
				codes[websocket.CloseStatus(c.err)]++
			}
			if codes[websocket.StatusPolicyViolation] != lines {
				t.Errorf("1008 でない閉じ方があった（番号ごとの本数。-1 は番号なし）：%v", codes)
			}
			waitHubCount(t, e.hub, 0) // 集まりにも残らない
		})
	}
}
