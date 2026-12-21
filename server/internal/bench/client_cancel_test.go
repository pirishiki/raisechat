package bench

// 確かめる前提：DB 設計書 7.7 の表 1 の前提「止める合図で切れた読みの err は errors.Is(err, context.Canceled)」。
// waveTabs の部品の読み（L-70 より前は openS2Tabs の fetch）は、この前提で「止める合図で切れた読み」と「本当の失敗（期限切れなど）」を見分ける。
// Client.Do に、(a) 返事を待っている間・(b) 本文を読んでいる途中に cancel したときは Canceled、
// (c) 期限切れ（DeadlineExceeded）のときは Canceled ではないことを、本物の HTTP の線で確かめる。
//
// 時間では待たない（Q-276）。サーバーはチャンネルで止め、期限切れは「ctx の終わりの理由が DeadlineExceeded」で作る
// （context.WithTimeout・WithDeadline はテストでは使えないので、deadlineCtx で期限切れの ctx と同じ見え方にする）。

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// gotHeaderTransport は、返事の頭（status と header）を受け取った時点で知らせる（本文を読む途中かを見分けるため）。
type gotHeaderTransport struct {
	base http.RoundTripper
	got  chan struct{}
}

func (g gotHeaderTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	res, err := g.base.RoundTrip(r)
	if err == nil {
		select {
		case g.got <- struct{}{}:
		default:
		}
	}
	return res, err
}

// deadlineCtx は、終わったとき ctx.Err() も context.Cause も DeadlineExceeded になる ctx（WithTimeout の期限切れと同じ見え方）。
type deadlineCtx struct{ context.Context }

func (d deadlineCtx) Err() error {
	if d.Context.Err() != nil {
		return context.DeadlineExceeded
	}
	return nil
}

// cancelServer は、arrived に来たことを知らせ、release が閉じられるか client が切れるまで返事を止めるサーバーを作る。
// partial が true なら、返事の頭と本文の一部だけ先に送ってから止める。
func cancelServer(t *testing.T, partial bool) (url string, arrived chan struct{}) {
	t.Helper()
	arrived = make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if partial {
			w.Header().Set("Content-Length", "100")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("0123456789"))
			w.(http.Flusher).Flush()
		}
		arrived <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	// 片づけは後に登録したほうが先に動く：先に release を閉じて、止まっているハンドラーを解いてから srv.Close。
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(release) })
	return srv.URL, arrived
}

// doAsync は、c.Do を別の流れで動かし、結果を返す道を返す。
type doResult struct {
	status int
	err    error
}

func doAsync(ctx context.Context, c *Client) <-chan doResult {
	out := make(chan doResult, 1)
	go func() {
		st, _, err := c.Do(ctx, http.MethodGet, "/x", "", nil, "")
		out <- doResult{st, err}
	}()
	return out
}

func awaitDo(t *testing.T, out <-chan doResult) doResult {
	t.Helper()
	select {
	case r := <-out:
		return r
	case <-testwait.After():
		t.Fatal("Client.Do が戻らない")
		return doResult{}
	}
}

func awaitSignal(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-testwait.After():
		t.Fatalf("%s が来ない", what)
	}
}

// (a) 返事を待っている間に cancel → Canceled。
func TestClientDo_CancelWhileWaitingForReply_IsCanceled(t *testing.T) {
	url, arrived := cancelServer(t, false)
	ctx, cancel := cancelledContext(t)
	out := doAsync(ctx, NewClient(url))
	awaitSignal(t, arrived, "サーバーに届いた印")
	cancel()
	r := awaitDo(t, out)
	if r.status != 0 || !errors.Is(r.err, context.Canceled) || errors.Is(r.err, context.DeadlineExceeded) {
		t.Fatalf("status %d・err %v（0 と Canceled のはず）", r.status, r.err)
	}
}

// (b) 本文を読んでいる途中に cancel → Canceled。
func TestClientDo_CancelWhileReadingBody_IsCanceled(t *testing.T) {
	url, arrived := cancelServer(t, true)
	ctx, cancel := cancelledContext(t)
	c := NewClient(url)
	got := make(chan struct{}, 1)
	c.http.Transport = gotHeaderTransport{base: c.http.Transport, got: got}
	out := doAsync(ctx, c)
	awaitSignal(t, arrived, "サーバーに届いた印")
	awaitSignal(t, got, "返事の頭を受け取った印") // ここから先は本文を読む途中（100 バイトのうち 10 バイトしか来ない）
	cancel()
	r := awaitDo(t, out)
	if r.status != 0 || !errors.Is(r.err, context.Canceled) || errors.Is(r.err, context.DeadlineExceeded) {
		t.Fatalf("status %d・err %v（0 と Canceled のはず）", r.status, r.err)
	}
}

// (c) 期限切れ → DeadlineExceeded で、Canceled ではない。返事を待つ間と、本文を読む途中の両方。
func TestClientDo_Deadline_IsNotCanceled(t *testing.T) {
	for _, partial := range []bool{false, true} {
		name := "返事を待つ間"
		if partial {
			name = "本文を読む途中"
		}
		t.Run(name, func(t *testing.T) {
			url, arrived := cancelServer(t, partial)
			base, cancel := context.WithCancelCause(testwait.Context(t))
			t.Cleanup(func() { cancel(nil) })
			c := NewClient(url)
			got := make(chan struct{}, 1)
			c.http.Transport = gotHeaderTransport{base: c.http.Transport, got: got}
			out := doAsync(deadlineCtx{base}, c)
			awaitSignal(t, arrived, "サーバーに届いた印")
			if partial {
				awaitSignal(t, got, "返事の頭を受け取った印")
			}
			cancel(context.DeadlineExceeded) // 期限が来た
			r := awaitDo(t, out)
			if r.status != 0 || !errors.Is(r.err, context.DeadlineExceeded) || errors.Is(r.err, context.Canceled) {
				t.Fatalf("status %d・err %v（0 と DeadlineExceeded で、Canceled ではないはず）", r.status, r.err)
			}
		})
	}
}
