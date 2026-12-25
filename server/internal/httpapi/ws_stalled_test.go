package httpapi

import (
	"bufio"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// rawWS は、WebSocket の部品を使わずに、決まりを守らない送り方ができる線。
type rawWS struct {
	conn net.Conn
	br   *bufio.Reader
}

func (e rtEnv) dialRaw(t *testing.T, cookie *http.Cookie) *rawWS {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(e.srv.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	req := "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
	if cookie != nil {
		req += "Cookie: " + cookieHeader(cookie) + "\r\n"
	}
	if _, err := io.WriteString(conn, req+"\r\n"); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil || resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("つなげません: %v %v", resp, err)
	}
	return &rawWS{conn, br}
}

// hugeFrame は、とても長い本文が続くと名乗るフレームの先頭と、本文の始めの n バイト。
func hugeFrame(n int) []byte {
	b := []byte{0x81, 0x80 | 127}
	b = binary.BigEndian.AppendUint64(b, 1<<40)
	return append(b, make([]byte, 4+n)...) // 4 はマスクの鍵
}

// 本物の線（TCP）でも、大きい長さを名乗って黙る相手の線が終わり、止めるときの待ちが残らない（Q-630）。
// 状態と出来事の組み合わせは、ws_close_matrix_test.go（メモリーの中の線）で全部見る。
func TestWSStalledPeerIsClosed(t *testing.T) {
	for _, login := range []bool{false, true} {
		t.Run(map[bool]string{false: "ログインしていない", true: "ログインしている"}[login], func(t *testing.T) {
			t.Parallel()
			e := newRTEnv(t, Options{})
			var ck *http.Cookie
			if login {
				ck = e.c
			}
			c := e.dialRaw(t, ck)
			// 最初のフレーム（hello か、閉じる番号）が届いてから送る。
			if _, err := c.br.Peek(4); err != nil {
				t.Fatal(err)
			}
			// 断られた線は、番号が届いてから 4 秒で終わる。遅い PC で書くのが間に合わなくても、見たいこと（終わること）は変わらない。
			_, _ = c.conn.Write(hugeFrame(70000))
			if !e.hub.Wait(testwait.Context(t)) {
				t.Fatal("線を扱う流れが終わりません")
			}
			if n := e.hub.Count(); n != 0 {
				t.Errorf("集まりに線が %d 本残っています", n)
			}
		})
	}
}
