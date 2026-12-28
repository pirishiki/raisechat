// Package testconn は、DB との通信の故障をまねる道具を 1 か所にまとめる（要件定義書の L-135）。
// 返事を決めたバイト数まで読んだ所で、通信を切る（CutAt）か、相手が離れる（LeaveAt）。
// 本番のコードからは使わない（テストのファイルからだけ読む）。
package testconn

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// ErrCut は、CutAt で通信が切れたときのエラー。
var ErrCut = errors.New("テスト：通信が切れた")

// Breaker は、つないだ通信をいつ壊すかを決める。はじめは壊さない。
type Breaker struct {
	mu     sync.Mutex
	left   int64         // あと何バイト渡せるか（負なら壊さない）
	read   int64         // 読んだバイト数
	leave  func()        // 離れる（nil なら、離れるのではなく切る）
	halted chan struct{} // 離れたあと、pgx が通信を打ち切ったら閉じる
	due    *time.Timer   // 先の期限が来るのを待つ時計（なければ nil）
}

// New は、まだ壊さない Breaker を返す。
func New() *Breaker { return &Breaker{left: -1} }

// Dial は、dial でつないだ通信を、b で壊せるようにする（接続の設定の DialFunc に入れる）。
func (b *Breaker) Dial(dial pgconn.DialFunc) pgconn.DialFunc {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		c, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return &conn{Conn: c, b: b}, nil
	}
}

func (b *Breaker) set(left int64, leave func(), halted chan struct{}) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.left, b.leave, b.halted = left, leave, halted
	b.stopDue()
}

// stopDue は、先の期限を待つのをやめる（b.mu を持って呼ぶ）。
func (b *Breaker) stopDue() {
	if b.due != nil {
		b.due.Stop()
		b.due = nil
	}
}

// CutAt は、あと at バイト渡したら通信を切る。
func (b *Breaker) CutAt(at int64) { b.set(at, nil, nil) }

// LeaveAt は、あと at バイト渡したら leave（ctx の取り消し）を呼び、pgx が通信を打ち切るまで待ってから続きを読む
// （打ち切りより先に、答えが届ききることをなくすため）。
func (b *Breaker) LeaveAt(at int64, leave func()) { b.set(at, leave, make(chan struct{})) }

// Heal は、壊すのをやめる（切れた通信は戻らない。次につなぐ通信から壊れない）。
func (b *Breaker) Heal() { b.set(-1, nil, nil) }

// Reached は、決めたバイト数まで渡し終えたか。
func (b *Breaker) Reached() bool { return b.remaining() == 0 }

func (b *Breaker) remaining() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.left
}

// ResetRead は、読んだバイト数を 0 に戻す。
func (b *Breaker) ResetRead() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.read = 0
}

// BytesRead は、読んだバイト数。
func (b *Breaker) BytesRead() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.read
}

// take は、読めた n バイトのうち、渡してよい数を返す。stop なら、1 バイトも渡さずに壊す。
//
// 読む前だけでなく、読み終わった時にも決まりを当てる。pgx は、書きこみに 15ms より長くかかると裏で読み始め、
// その読みは次の問い合わせまで残ることがある。残った読みは「壊す」と決める前に始まっているので、
// 読む前にだけ見ると、答えを丸ごと渡してしまう（PC が重い時だけ、テストが落ちる）。
// 渡さなかった分は捨てる（壊したあとの通信は、続きを読むのに使えない）。
func (b *Breaker) take(n int) (give int, stop bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.read += int64(n)
	if b.left < 0 || n == 0 {
		return n, false
	}
	if b.left == 0 {
		return 0, true
	}
	give = int(min(int64(n), b.left))
	b.left -= int64(give)
	return give, false
}

type conn struct {
	net.Conn
	b *Breaker
}

func (c *conn) Read(p []byte) (int, error) {
	left := c.b.remaining()
	if left == 0 {
		return c.stop(p)
	}
	if left > 0 && int64(len(p)) > left {
		p = p[:left]
	}
	n, err := c.Conn.Read(p)
	give, stop := c.b.take(n)
	if stop {
		return c.stop(p)
	}
	return give, err
}

// stop は、決めた所まで渡し終えたあとの読み。
func (c *conn) stop(p []byte) (int, error) {
	c.b.mu.Lock()
	leave, halted := c.b.leave, c.b.halted
	c.b.mu.Unlock()
	if leave == nil {
		_ = c.Close()
		return 0, ErrCut
	}
	if halted != nil {
		leave()
		select {
		case <-halted:
		case <-testwait.After():
			return 0, errors.New("テスト：離れたのに、通信が打ち切られない")
		}
	}
	return c.Conn.Read(p)
}

// SetDeadline は、期限が過ぎたら、離れて待っている読みを進める。pgx は ctx が取り消されると、期限を今か、
// 少し先（db.LeaveGrace）に置いて、読みを打ち切る。先の期限は、その時刻になるまで待つ（本物の通信と同じ）。
// 期限を消す・延ばすだけの時は進めない（進めると、離れないまま続きを読んでしまう）。
func (c *conn) SetDeadline(at time.Time) error {
	err := c.Conn.SetDeadline(at)
	c.b.mu.Lock()
	defer c.b.mu.Unlock()
	c.b.stopDue()
	if c.b.left != 0 || c.b.halted == nil || at.IsZero() {
		return err
	}
	wait := time.Until(at)
	if wait <= 0 {
		close(c.b.halted)
		c.b.halted = nil
		return err
	}
	halted := c.b.halted
	c.b.due = time.AfterFunc(wait, func() {
		c.b.mu.Lock()
		defer c.b.mu.Unlock()
		if c.b.halted != halted {
			return // もう進めたか、決め直した
		}
		// 中の通信の時計が少し遅れても、続きを読ませない。
		_ = c.Conn.SetDeadline(time.Unix(1, 0))
		close(halted)
		c.b.halted = nil
	})
	return err
}
