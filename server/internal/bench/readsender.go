package bench

import (
	"context"
	"sync"
)

// ReadSender は、見ているタブの「既読を送る」のまね（画面の UnreadProvider の markRead。Q-569。
// DB 設計書 7.7「画面のまね（L-70）」の表 D）。送った番号は呼んだときに進め、返事を待たずに重ねて送る。
// 送り終えたら（成功でも失敗でも）、止める合図の前なら done を呼ぶ（その人のそのタブの未読の OnEventNow）。
// 失敗のあとの送り直しの待ちはまねない（K12）。数えるのは post（呼ぶ側の関数）の中。
type ReadSender struct {
	ctx  context.Context
	post func(c context.Context, seq int64) error
	done func()

	mu    sync.Mutex
	sent  int64
	posts int
	// running は、戻っていない POST の数。足すのは止める合図を見たのと同じ鍵の中だけ（V2）。
	running int
	idle    *sync.Cond
}

// NewReadSender は、既読を送る部品を作る。ctx か post が nil なのは呼ぶ側のまちがいなので panic。done は nil でよい。
func NewReadSender(ctx context.Context, post func(c context.Context, seq int64) error, done func()) *ReadSender {
	if ctx == nil {
		panic("ReadSender: ctx が nil です")
	}
	if post == nil {
		panic("ReadSender: post が nil です")
	}
	r := &ReadSender{ctx: ctx, post: post, done: done}
	r.idle = sync.NewCond(&r.mu)
	return r
}

// Request は、seq までを既読にしたいという頼み（会話の列の noteSeen のたびに呼ぶ）。
// 止める合図のあと・seq が送った番号以下なら何もしない（画面の sentRef と同じ重ね送りの止め方）。
func (r *ReadSender) Request(seq int64) {
	r.mu.Lock()
	if r.ctx.Err() != nil || seq <= r.sent {
		r.mu.Unlock()
		return
	}
	r.sent = seq
	r.posts++
	r.running++
	r.mu.Unlock()
	go func() {
		defer func() {
			r.mu.Lock()
			r.running--
			if r.running == 0 {
				r.idle.Broadcast()
			}
			r.mu.Unlock()
		}()
		_ = r.post(r.ctx, seq)
		// 画面は finally で未読を読み直す。止めたあとは未読も止まっているので呼ばない（U6）。
		if r.ctx.Err() == nil && r.done != nil {
			r.done()
		}
	}()
}

// Wait は、打った POST が全部戻るまで待つ（V2。何人同時に呼んでもよい）。post が ctx で戻ることが前提。
func (r *ReadSender) Wait() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for r.running > 0 {
		r.idle.Wait()
	}
}

// Posts は、打った POST の数。
func (r *ReadSender) Posts() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.posts
}

// SentSeq は、送った一番大きい番号（始まりは 0）。
func (r *ReadSender) SentSeq() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sent
}
