// Package slots は、同時に進めてよい数（枠）を守る。いっぱいのときは、着いた順に待つ。
//
//   - Slots：鍵（人の番号）ごとの枠。画面の読み込みと、アップロードの数に使う（機能定義書の 2.6）
//   - Turn：サーバー全体で 1 つの枠に、待つ長さの上限を付けたもの。画像をメモリーに載せて確かめる順番に使う
//
// 場面の一覧は docs/matrix-slow-and-heavy.md。
package slots

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

// Slots は、鍵ごとの枠。いくつの流れから同時に呼んでもよい。
type Slots struct {
	limit int

	mu sync.Mutex
	// lines は、枠を使っている鍵だけを持つ（使い終わったら消す。人の数だけ記録がたまらないように）。
	lines map[int64]*line
}

// line は、1 つの鍵の、使っている数と、待っている人の列。
// 「枠が空いているのに待っている人がいる」にならないよう、返すときは数を減らさず、列の先頭へそのまま渡す。
type line struct {
	used    int
	waiting []chan struct{}
}

// New は、鍵ごとに limit 個の枠を作る。
func New(limit int) *Slots {
	return &Slots{limit: limit, lines: make(map[int64]*line)}
}

// Try は、待たずに枠を取る。いっぱいなら false。取れたら、終わりに Release を 1 回呼ぶ。
func (s *Slots) Try(key int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tryLocked(key)
}

func (s *Slots) tryLocked(key int64) bool {
	l := s.lines[key]
	if l == nil {
		l = &line{}
		s.lines[key] = l
	}
	if l.used >= s.limit {
		return false
	}
	l.used++
	return true
}

// Wait は、枠を取る。いっぱいなら、着いた順に待つ。waited は、待ったか。
// 待つ間に ctx が終わったら、枠を取らずに（取ってしまっていたら返して）ctx のエラーを返す。
// err が nil のときだけ枠を持っている。終わりに Release を 1 回呼ぶ。
func (s *Slots) Wait(ctx context.Context, key int64) (waited bool, err error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	s.mu.Lock()
	if s.tryLocked(key) {
		s.mu.Unlock()
		return false, nil
	}
	l := s.lines[key]
	ready := make(chan struct{})
	l.waiting = append(l.waiting, ready)
	s.mu.Unlock()

	select {
	case <-ready:
		// 番が来るのと去るのが同時なら、使わずに次の人へ渡す。
		if err := ctx.Err(); err != nil {
			s.Release(key)
			return true, err
		}
		return true, nil
	case <-ctx.Done():
		s.mu.Lock()
		i := slices.Index(l.waiting, ready)
		if i >= 0 {
			l.waiting = slices.Delete(l.waiting, i, i+1)
		}
		s.mu.Unlock()
		if i < 0 {
			// 列から抜ける前に、番が来ていた（枠はもう渡されている）。
			s.Release(key)
		}
		return true, ctx.Err()
	}
}

// Release は、取った枠を返す。待っている人がいれば、先頭の人へ渡す。取っていない枠を返すのは作りの誤りなので panic にする。
func (s *Slots) Release(key int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	l := s.lines[key]
	if l == nil || l.used == 0 {
		panic("slots: 取っていない枠を返しました")
	}
	if len(l.waiting) > 0 {
		close(l.waiting[0])
		l.waiting = slices.Delete(l.waiting, 0, 1)
		return
	}
	l.used--
	if l.used == 0 {
		delete(s.lines, key)
	}
}

// Count は、鍵の、使っている数と待っている数を返す（テストで数を見る）。
func (s *Slots) Count(key int64) (used, waiting int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if l := s.lines[key]; l != nil {
		return l.used, len(l.waiting)
	}
	return 0, 0
}

// Keys は、記録を持っている鍵の数を返す（テストで片づけを見る）。
func (s *Slots) Keys() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.lines)
}

// ErrBusy は、待つ長さの上限まで待っても、順番が来なかった。
var ErrBusy = errors.New("混み合っていて、順番が来ませんでした")

// TurnWait は、画像を確かめる順番を待つ長さの上限。
// 画面があきらめる 30 秒・120 秒と、サーバーを止めるときの 20 秒より短くして、理由を返せるようにする。
const TurnWait = 15 * time.Second

// Turn は、サーバー全体で同時に進めてよい数。
type Turn struct {
	slots *Slots
	wait  time.Duration
}

// turnKey は、Turn が使うただ 1 つの鍵。
const turnKey = 0

// NewTurn は、同時に n 個まで進める順番を作る。wait まで待って来なければ ErrBusy。
func NewTurn(n int, wait time.Duration) *Turn {
	return &Turn{slots: New(n), wait: wait}
}

// Take は、順番を待って取る。取れたら、終わりに Give を 1 回呼ぶ。
// ctx が終わったら ctx のエラー（待つ長さの上限と同時でも、こちらを先に見る）。
func (t *Turn) Take(ctx context.Context) error {
	waitCtx, cancel := context.WithTimeout(ctx, t.wait)
	defer cancel()
	if _, err := t.slots.Wait(waitCtx, turnKey); err != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
		return ErrBusy
	}
	return nil
}

// Give は、取った順番を返す。
func (t *Turn) Give() { t.slots.Release(turnKey) }

// Count は、使っている数と待っている数を返す（テストで数を見る）。
func (t *Turn) Count() (used, waiting int) { return t.slots.Count(turnKey) }
