package httpapi

import (
	"io"
	"net/http"
	"os"
	"time"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// 送られてくる本文を待つ時間の上限（機能定義書の 2.6。L-161。場面の一覧は docs/matrix-slow-and-heavy.md）。
//
// 本文のある呼び出しは「残りの時間」を 1 つ持つ。はじめは 30 秒。本文を待った分だけ減り、1KB 届くごとに 1 秒増える
// （30 秒より多くはならない）。尽きたら、読むのをやめてつなぎを切る。
// これ 1 つで、「途中で黙った」と「遅すぎる」の両方を見る。はじめに速く送っても、30 秒より多くはためられない。

const (
	// bodyWaitTime は、残りの時間の、はじめの長さと上限。
	bodyWaitTime = 30 * time.Second
	// bodyTimePerKB は、1KB（1024 バイト）届くごとに増える長さ。1 秒 1KB より遅く届き続けると、いつかは尽きる。
	// 通信制限中の回線（1 秒 16KB）を 10 本で分け合っても 1 本 1.6KB なので、切れない。
	bodyTimePerKB = time.Second
	// maxLeftover は、受け口が読まなかった本文を、返事の前に読み捨てる上限。Go のサーバーの決まり（256KB）と同じ。
	maxLeftover = 256 << 10
)

// limitBodyWait は、本文を待つ時間に上限を付ける。受け口ごとには書かない（書くと、書き忘れる）。
func limitBodyWait(next http.Handler, full time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0 {
			// 本文がない。期限を付けない：付けると、期限が来たときに Go が呼び出しの札を打ち切り、長い処理や動画が途中で切れる。
			next.ServeHTTP(w, r)
			return
		}
		b := &timedBody{body: r.Body, rc: http.NewResponseController(w), full: full, left: full}
		r.Body = b
		// 読み残しは、返事を書く前に始末する。あとにすると、返事が 2KB をこえたときに Go が先に本文を読み終えて、
		// 「相手が去ったか」の見張りを始めている。そこで期限を触ると見張りが失敗し、同じつなぎの次の呼び出しまで「去った」ことになる。
		reqctx.BeforeWrite(r.Context(), func() { b.finish(w, r) })
		next.ServeHTTP(w, r)
		b.finish(w, r) // 何も書かずに終わったとき。2 回目は、待たずに終わる（done が入っている）
	})
}

// timedBody は、残りの時間の中で読む本文。
type timedBody struct {
	body io.ReadCloser
	rc   *http.ResponseController
	// full は残りの上限、left は今の残り。
	full, left time.Duration
	// read は、読んだ量。
	read int64
	// started は、1 度でも読もうとしたか。
	started bool
	// done は、読み終わり（io.EOF）か、読めなくなった理由。入ったあとは、つなぎにも期限にも触らない：
	// 読み終えたあとに期限を付け直すと、Go が呼び出しの札を打ち切り、長い処理が途中で切れる。
	done error
}

// setDeadline は、つなぎの読み取りに期限を付ける。付けられない相手（テストの記録用の返事）では、何もしない。
func (b *timedBody) setDeadline(d time.Duration) { _ = b.rc.SetReadDeadline(time.Now().Add(d)) }

func (b *timedBody) Read(p []byte) (int, error) {
	if b.done != nil {
		return 0, b.done
	}
	if len(p) == 0 {
		return 0, nil
	}
	b.started = true
	if b.left <= 0 {
		b.done = os.ErrDeadlineExceeded
		return 0, b.done
	}
	// 期限は、読む直前に付け直す。受け口の処理（DB の接続待ちなど）にかかった時間は、数えない。
	b.setDeadline(b.left)
	start := time.Now()
	n, err := b.body.Read(p)
	b.left = min(b.full, b.left-time.Since(start)+time.Duration(n)*bodyTimePerKB/1024)
	b.read += int64(n)
	b.done = err
	return n, err
}

// Close は、何もしない。本物は、Go のサーバーが呼び出しの終わりに必ず閉じる。
// 受け口が先に閉じると、Go がそこで残りを読み終えて「相手が去ったか」の見張りを始め、そのあとの始末が見張りを壊す。
func (b *timedBody) Close() error { return nil }

// finish は、返事を書く前（書かずに終わったら、そのあと）に、読み残しを始末する。
//
// 少しの読み残しは、残りの時間の中で読み捨てる。読まずに返すと、送っている途中のブラウザに、断りの返事が届かない。
// Go のサーバーも同じことをするが、残りの時間が増えていかないので、ふつうに遅い人まで切ってしまう。
func (b *timedBody) finish(w http.ResponseWriter, r *http.Request) {
	if h, ok := w.(interface{ Hijacked() bool }); ok && h.Hijacked() {
		return // 線（WebSocket）に切り替わった。このあとに届くのは、本文ではない
	}
	// 「先に聞く」形（Expect: 100-continue）で、受け口が 1 度も読んでいなければ、相手はまだ送っていない。待たない。
	waitingForContinue := !b.started && r.Header.Get("Expect") != ""
	// 多く残っていると分かっていれば、読まない。
	tooMuch := r.ContentLength-b.read >= maxLeftover
	if !waitingForContinue && !tooMuch {
		_, _ = io.Copy(io.Discard, io.LimitReader(b, maxLeftover))
	}
	if b.done != io.EOF {
		if b.done == nil {
			b.done = http.ErrBodyReadAfterClose // 返事のあとや 2 回目の始末で読もうとしても、もう待たない
		}
		// 読み終えなかった。期限をすぐにして、Go がこのあと待たずにつなぎを切るようにする。
		b.setDeadline(0)
	}
}
