package bench

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"

	"github.com/coder/websocket"
)

// sessionCookieName は、手元（COOKIE_SECURE=false）の札の Cookie の名前（httpapi の sessionCookieName と同じ。
// 名前を …CookieName の定数にするのは、画面のテストの Cookie の名前の検査（policyInventory の I10）に合わせるため）。
const sessionCookieName = "raisechat_session"

// okStatuses は、成功の返事（速さに入れるもの）。
var okStatuses = []int{http.StatusOK, http.StatusCreated, http.StatusNoContent}

// Client は、測る相手のサーバーに話しかける道具。同時に使ってよい。
type Client struct {
	base string // 例：http://127.0.0.1:8095
	http *http.Client
}

// NewClient は、base（http://host:port）に話しかける道具を作る。
// 同時に何百本も打つので、つなぎっぱなしの線を多めに持つ（線を作り直す時間を測りに混ぜないため）。
func NewClient(base string) *Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 2000
	tr.MaxIdleConnsPerHost = 2000
	tr.MaxConnsPerHost = 0
	// シェルの HTTP_PROXY などを使わない（測る相手は手元の子なので、間に何も挟まない）。
	tr.Proxy = nil
	return &Client{base: strings.TrimRight(base, "/"), http: &http.Client{Transport: tr}}
}

// Do は、1 本打つ。返事の status と本文を返す。つながらないときは status 0 とエラー。
// body が nil なら本文なし。JSON のときは contentType に application/json を渡す。
func (c *Client) Do(ctx context.Context, method, path, token string, body []byte, contentType string) (int, []byte, error) {
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, r)
	if err != nil {
		return 0, nil, err
	}
	if token != "" {
		req.AddCookie(&http.Cookie{Name: sessionCookieName, Value: token})
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		return 0, nil, err
	}
	return res.StatusCode, b, nil
}

// JSON は、本文を JSON にして打つ。
func (c *Client) JSON(ctx context.Context, method, path, token string, v any) (int, []byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return 0, nil, err
	}
	return c.Do(ctx, method, path, token, b, "application/json")
}

// WSEvent は、/ws で届いた知らせ（realtime.Event のうち、測るのに使うものだけ）。
type WSEvent struct {
	Type           string `json:"type"`
	ConversationID int64  `json:"conversation_id"`
	Seq            int64  `json:"seq"`
	// 画面のまね（L-70）の絞りこみに使う（realtime.Event の json の名前と同じ）。
	WorkspaceID int64 `json:"workspace_id"`
	Change      int64 `json:"change"`
	UserID      int64 `json:"user_id"`
}

// ValidEvent は、画面の parseServerEvent（web/src/realtime/connection.ts:110-162）と同じに、その種類で要る番号が
// 1 以上かを見る（画面は、合わない知らせ・知らない種類を使わない）。hello・ping・resync は番号を見ない。
// notify の中身（notify の項目）は道具が受け取らないので、番号だけを見る（中身の形はまねない＝X7）。
func ValidEvent(ev WSEvent) bool {
	switch ev.Type {
	case "hello", "ping", "resync":
		return true
	case "message", "read":
		return ev.WorkspaceID >= 1 && ev.ConversationID >= 1 && ev.Seq >= 1
	case "message_changed":
		return ev.WorkspaceID >= 1 && ev.ConversationID >= 1 && ev.Change >= 1
	case "channels", "members":
		return ev.WorkspaceID >= 1
	case "notify":
		return ev.WorkspaceID >= 1 && ev.ConversationID >= 1
	case "profile":
		return ev.UserID >= 1
	}
	return false
}

// WS は、/ws の線 1 本。
type WS struct {
	conn *websocket.Conn
	done chan struct{}
	mu   sync.Mutex
	err  error
}

// DialWS は、token の人として /ws につなぎ、知らせが届くたびに onEvent を呼ぶ。
// onEvent はすぐ返すこと（遅いと、サーバーの入れ物が 64 件でいっぱいになり、線を閉じられる。A8）。
func (c *Client) DialWS(ctx context.Context, token string, onEvent func(WSEvent)) (*WS, error) {
	url := "ws" + strings.TrimPrefix(c.base, "http") + "/ws"
	h := http.Header{}
	h.Set("Cookie", sessionCookieName+"="+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: h, HTTPClient: c.http})
	if err != nil {
		return nil, err
	}
	// 知らせは小さいが、まとめて届くことがあるので、読む上限は広めにする。
	conn.SetReadLimit(1 << 20)
	w := &WS{conn: conn, done: make(chan struct{})}
	go func() {
		defer close(w.done)
		for {
			_, data, err := conn.Read(context.Background())
			if err != nil {
				w.mu.Lock()
				w.err = err
				w.mu.Unlock()
				return
			}
			var ev WSEvent
			if json.Unmarshal(data, &ev) == nil && ev.Type != "" {
				onEvent(ev)
			}
		}
	}()
	return w, nil
}

// Closed は、線が閉じられたか（サーバーから閉じられた・こちらで閉じた）。
func (w *WS) Closed() bool {
	select {
	case <-w.done:
		return true
	default:
		return false
	}
}

// CloseReason は、閉じられた理由のエラー（閉じていなければ nil）。
func (w *WS) CloseReason() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.err
}

// Close は、線を閉じて、読む流れが終わるのを待つ。
func (w *WS) Close() {
	_ = w.conn.Close(websocket.StatusNormalClosure, "")
	<-w.done
}
