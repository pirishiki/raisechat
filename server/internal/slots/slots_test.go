package slots

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// 時間と待ちは synctest（中だけで進む時計）で動かすので、本物の時間は待たない。

func want(t *testing.T, s *Slots, key int64, used, waiting int) {
	t.Helper()
	if u, w := s.Count(key); u != used || w != waiting {
		t.Fatalf("使っている %d・待っている %d、ほしいのは %d・%d", u, w, used, waiting)
	}
}

func mustWait(t *testing.T, s *Slots, key int64, wantWaited bool) {
	t.Helper()
	if waited, err := s.Wait(context.Background(), key); err != nil || waited != wantWaited {
		t.Fatalf("waited=%v err=%v、ほしいのは waited=%v", waited, err, wantWaited)
	}
}

// r1・r2・r3・r7・H13：3 つまで進み、4 つ目は待つ。別の人は待たない。着いた順に進む。終われば記録が消える。
func TestOrderAndCount(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(3)
		for range 3 {
			mustWait(t, s, 1, false)
		}
		mustWait(t, s, 2, false)
		var order []int
		for i := range 3 {
			go func() {
				mustWait(t, s, 1, true)
				order = append(order, i)
			}()
			synctest.Wait()
		}
		want(t, s, 1, 3, 3)
		for n := 1; n <= 3; n++ {
			s.Release(1)
			synctest.Wait()
			if len(order) != n || order[n-1] != n-1 {
				t.Fatalf("進んだ順 = %v", order)
			}
			want(t, s, 1, 3, 3-n)
		}
		for range 3 {
			s.Release(1)
		}
		s.Release(2)
		if s.Keys() != 0 {
			t.Fatalf("記録が %d 人分残っている", s.Keys())
		}
	})
}

// r5・P1：待っている人が去ると列から抜け、次の人が進む。
func TestLeaveWhileWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(1)
		mustWait(t, s, 1, false)
		ctx, cancel := context.WithCancel(context.Background())
		var goneErr error
		go func() { _, goneErr = s.Wait(ctx, 1) }()
		synctest.Wait()
		ok := false
		go func() { mustWait(t, s, 1, true); ok = true }()
		synctest.Wait()
		cancel()
		synctest.Wait()
		if !errors.Is(goneErr, context.Canceled) {
			t.Fatalf("去った人の err = %v", goneErr)
		}
		want(t, s, 1, 1, 1)
		s.Release(1)
		synctest.Wait()
		if !ok {
			t.Fatal("次の人が進まない")
		}
		s.Release(1)
	})
}

// r6：番が来るのと去るのが同時。どちらが先に見えても、枠は次の人へ渡る。
func TestReadyAndGoneTogether(t *testing.T) {
	// 番が先に来て、受け取る前に去っていたと分かった回数（使わずに次へ渡す道を、本当に通ったか）。
	passedOn := 0
	for i := range 400 { // 去るのが先・番が来るのが先を、200 回ずつ
		goneFirst := i%2 == 0
		synctest.Test(t, func(t *testing.T) {
			s := New(1)
			mustWait(t, s, 1, false)
			ctx, cancel := context.WithCancel(context.Background())
			var goneErr error
			go func() { _, goneErr = s.Wait(ctx, 1) }()
			synctest.Wait()
			ok := false
			go func() { mustWait(t, s, 1, true); ok = true }()
			synctest.Wait()
			if goneFirst {
				cancel()
				s.Release(1)
			} else {
				s.Release(1)
				cancel()
			}
			synctest.Wait()
			if goneFirst && goneErr == nil {
				t.Fatal("去ったあとに番が来たのに、枠を受け取った")
			}
			if !goneFirst && goneErr != nil {
				passedOn++
			}
			// 去る前に受け取り終えていれば（err が nil）、枠を持っている。返して同じ形にそろえる。
			if goneErr == nil {
				s.Release(1)
				synctest.Wait()
			}
			if !ok {
				t.Fatal("次の人が進まない")
			}
			want(t, s, 1, 1, 0)
			s.Release(1)
		})
	}
	if passedOn == 0 {
		t.Error("番が来てから去ったのに、200 回とも枠を受け取った")
	}
}

// r13：もう去っていれば、空いていても取らない。
func TestAlreadyGone(t *testing.T) {
	s := New(1)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.Wait(ctx, 1); !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v", err)
	}
	if s.Keys() != 0 {
		t.Fatal("取っていないのに記録がある")
	}
}

// u1・u2：Try は待たずに断る。
func TestTry(t *testing.T) {
	s := New(10)
	for range 10 {
		if !s.Try(1) {
			t.Fatal("10 個までは取れるはず")
		}
	}
	if s.Try(1) {
		t.Fatal("11 個目が取れた")
	}
	if !s.Try(2) {
		t.Fatal("別の人が取れない")
	}
	s.Release(1)
	if !s.Try(1) {
		t.Fatal("1 つ返したのに取れない")
	}
}

func TestReleaseTooMuchPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("取っていない枠を返せた")
		}
	}()
	New(1).Release(1)
}

// t1・t2・t8・a4：2 つまで進み、3 つ目は待ち、15 秒で断る。
func TestTurnBusy(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		turn := NewTurn(2, TurnWait)
		for range 2 {
			if err := turn.Take(context.Background()); err != nil {
				t.Fatal(err)
			}
		}
		start := time.Now()
		if err := turn.Take(context.Background()); !errors.Is(err, ErrBusy) {
			t.Fatalf("err = %v", err)
		}
		if d := time.Since(start); d != TurnWait {
			t.Fatalf("待った長さ = %v", d)
		}
		if u, w := turn.Count(); u != 2 || w != 0 {
			t.Fatalf("使っている %d・待っている %d", u, w)
		}
		turn.Give()
		if err := turn.Take(context.Background()); err != nil {
			t.Fatalf("空いたのに取れない: %v", err)
		}
	})
}

// P14：待つ長さの上限と打ち切りが両方とも来ていれば、打ち切りとして返す。
func TestTurnGoneBeforeBusy(t *testing.T) {
	turn := NewTurn(1, 0) // 待つ長さ 0：来たときには、もう上限
	if err := turn.Take(context.Background()); !errors.Is(err, ErrBusy) {
		t.Fatalf("上限だけのとき: err = %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := turn.Take(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("打ち切りも来ているとき: err = %v", err)
	}
}

// P11：取る・待つ・去る・返すを混ぜてくり返しても、上限をこえず、最後に何も残らない。
func TestRandomMix(t *testing.T) {
	s := New(3)
	var used [4]atomic.Int64
	var wg sync.WaitGroup
	for range 40 {
		wg.Go(func() {
			for range 300 {
				key := rand.Int64N(4)
				ctx, cancel := context.WithCancel(context.Background())
				if rand.IntN(3) == 0 {
					go cancel()
				}
				if rand.IntN(4) == 0 {
					if !s.Try(key) {
						cancel()
						continue
					}
				} else if _, err := s.Wait(ctx, key); err != nil {
					cancel()
					continue
				}
				if n := used[key].Add(1); n > 3 {
					t.Errorf("同時に %d 個", n)
				}
				used[key].Add(-1)
				s.Release(key)
				cancel()
			}
		})
	}
	wg.Wait()
	if s.Keys() != 0 {
		t.Fatalf("記録が %d 人分残っている", s.Keys())
	}
}

// 決めた長さ（ユーザーが 2026-12-28 に決めた）。
func TestTurnDurations(t *testing.T) {
	if TurnWait != 15*time.Second {
		t.Fatalf("順番を待つ長さ = %v、決まりは 15 秒", TurnWait)
	}
}
