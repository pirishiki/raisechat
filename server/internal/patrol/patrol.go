// Package patrol は、サーバーが使う相手（DB・Redis・置き場）に決まった間で声をかけ、止まった時と戻った時に
// 1 件ずつ記録する見回り（要件定義書の L-167・Q-745。場面の一覧は docs/matrix-patrol.md）。
//
// 相手の部品は、失敗すると自分でやり直す。その間に人が去ると、部品は「打ち切られた」とだけ返し、故障を捨てる。
// だれも使っていない間の故障も、記録に残らない。見回りは、人の呼び出しと関係なく声をかけるので、どちらにも気づける。
package patrol

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/pirishiki/raisechat/server/internal/reqctx"
)

// checkWait は、1 回の声かけを待つ長さ。
const checkWait = 5 * time.Second

// Target は、見回りの相手 1 つ。
type Target struct {
	// Down・Up は、止まった時と戻った時の記録の文。Down には、何ができなくなるかも書く。
	Down, Up string
	// Every は、前の声かけが終わってから、次の声かけまでの間。
	Every time.Duration
	// Check は、相手が答えるかを 1 回確かめる。
	Check func(context.Context) error
	// First は、起動の時の 1 回目だけ、Check の代わりに使う（置き場の入れ物を作る）。なければ Check を使う。
	First func(context.Context) error
	// Detail は、止まった時の記録に添えるもの（DB の接続の本数など）。なくてもよい。
	Detail func() []any
}

// watch は、相手 1 つと、今わかっていること。1 つの相手には、同時に 1 つの声かけしか動かないので、鍵は要らない。
type watch struct {
	Target
	down  bool
	since time.Time // 止まったと気づいた時刻
}

// Patrol は、見回りの全体。
type Patrol struct {
	watches []*watch
}

// New は、まだ声をかけていない見回りを作る。はじめは、どの相手も動いているとみなす。
func New(targets ...Target) *Patrol {
	p := &Patrol{}
	for _, t := range targets {
		p.watches = append(p.watches, &watch{Target: t})
	}
	return p
}

// First は、起動の時の 1 回目の声かけ。全部の相手に同時に声をかけて、終わるのを待つ。
func (p *Patrol) First(ctx context.Context) {
	p.each(func(w *watch) {
		check := w.First
		if check == nil {
			check = w.Check
		}
		w.round(ctx, check)
	})
}

// Run は、2 回目からの声かけを、ctx が切れるまで続ける。First が終わってから呼ぶ。
// 相手ごとに別の流れで回る（1 つの相手が答えなくても、ほかの相手の声かけは遅れない）。
func (p *Patrol) Run(ctx context.Context) {
	p.each(func(w *watch) {
		for wait(ctx, w.Every) {
			w.round(ctx, w.Check)
		}
	})
}

func (p *Patrol) each(f func(*watch)) {
	var wg sync.WaitGroup
	for _, w := range p.watches {
		wg.Go(func() { f(w) })
	}
	wg.Wait()
}

// round は、1 回声をかけ、前と変わった時だけ記録する。
func (w *watch) round(ctx context.Context, check func(context.Context) error) {
	cctx, cancel := context.WithTimeout(ctx, checkWait)
	err := safely(cctx, check)
	cancel()
	// サーバーが止まり始めたあとに返った結果は、何も書かない。部品は、途中で切られると元の故障をほとんど捨てるうえ、
	// 接続を閉じたあとの「閉じています」が、偽の故障になるため。本当の故障なら、次の起動の 1 回目で気づく。
	if ctx.Err() != nil {
		return
	}
	switch {
	case err != nil && !w.down:
		w.down, w.since = true, time.Now()
		var detail []any
		if w.Detail != nil {
			detail = w.Detail()
		}
		reqctx.LogFailure(ctx, slog.LevelError, w.Down, err, detail...)
	case err == nil && w.down:
		w.down = false
		slog.Info(w.Up, "down_since", w.since.Format(time.RFC3339))
	}
}

// safely は、声かけの中の panic を失敗として返す（気づくための見回りが、サーバーを落とさないように）。
func safely(ctx context.Context, check func(context.Context) error) (err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("声かけの中で panic が起きました: %v", p)
		}
	}()
	return check(ctx)
}

// wait は、d だけ待って true を返す。待つ途中で ctx が切れたら、すぐに false を返す。
func wait(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return ctx.Err() == nil
	}
}
