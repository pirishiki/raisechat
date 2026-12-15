package auth

import (
	"context"
	"errors"
	"testing"
)

// 「同時に来た」ときの組み合わせ（要件定義書の L-47・Q-281）。
// select は、受け取れる枝が 2 つ以上あると、どれかを気まぐれに選ぶ。取り消し・止める合図と、ほかの出来事（空き・
// タイマー・期限）が同時に来たときに、どちらが選ばれても同じ結果になるかを確かめる。
// 「同時」は時計で作らない。先に取り消し（または止める合図）を済ませ、もう片方もすぐ受け取れる形にしてから呼ぶ。
// 長さ 0 のタイマーは、Go 1.23 からは select の時点で必ず受け取れる（期限の来たタイマーは、その場で受け取れる扱い）。
// そのため、1 回ごとにおよそ半分の確率でまちがった枝が選ばれ、200 回くり返せば、直す前の作りはまず確実に落ちる。
const simultaneousRounds = 200

// 計算の順番：空きと取り消しが同時なら、取り消しを返し、順番は持たない（取り消した ctx のまま計算・DB へ進まない）。
func TestAcquireSlotCancelledWhenSlotAlsoFree(t *testing.T) {
	s := &Service{slots: make(chan struct{}, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := range simultaneousRounds {
		release, err := s.acquireSlot(ctx)
		if !errors.Is(err, context.Canceled) || release != nil {
			t.Fatalf("%d 回目：err = %v（release あり %v）、ほしいのは取り消し", i+1, err, release != nil)
		}
		if n := len(s.slots); n != 0 {
			t.Fatalf("%d 回目：取り消したのに、計算の順番を %d つ持ったまま", i+1, n)
		}
	}
}

// 片づけのループの待ち：時間と取り消しが同時なら false（約束どおり。止める合図のあとに作業を始めない）。
func TestSleepCtxCancelledWhenTimerAlsoFires(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := range simultaneousRounds {
		if sleepCtx(ctx, 0) {
			t.Fatalf("%d 回目：取り消したのに、待てた（true）と返した", i+1)
		}
	}
}

// 札の返し直しの待ち：時間と止める合図が同時なら、止められた（true）と返す。false だと、止めたあとの
// 「最後に 1 回だけ」が 2 回になり、最後の周では知らせの種類（あきらめた／最後の 1 回も失敗）もずれる。
func TestReleaseSleepStoppedWhenTimerAlsoFires(t *testing.T) {
	r := &releaseRetries{stop: make(chan struct{})}
	close(r.stop)
	for i := range simultaneousRounds {
		if !r.sleep(0) {
			t.Fatalf("%d 回目：止めたのに、止められていない（false）と返した", i+1)
		}
	}
}

// 止めるときの Shutdown：期限と「全部終わった」が同時でも、終わっていれば true（まちがった警告を出さない）。
// まだ終わっていない返し直しがあれば false。
func TestShutdownFinishedWhenDeadlineAlsoPassed(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	for i := range simultaneousRounds {
		f := NewFailureStore(nil, "simultaneous:")
		if !f.Shutdown(ctx) {
			t.Fatalf("%d 回目：返し直しが 1 つもないのに、終わっていない（false）と返した", i+1)
		}
	}
	f := NewFailureStore(nil, "simultaneous:")
	if !f.retries.begin() {
		t.Fatal("返し直しを始められません")
	}
	if f.Shutdown(ctx) {
		t.Error("返し直しが終わっていないのに、終わった（true）と返した")
	}
	f.retries.end()
}

// 札を待つ長さがちょうど切れたのと、取り消しが重なった：取り消しのまま返す（503 にしない）。
// 待つ長さを 0 にすると、1 回断られた時点で必ず切れている。断られた直後（onTurnBusy）に取り消す。
func TestLoginCancelledWhenTurnWaitAlsoPassed(t *testing.T) {
	svc, _, _ := newTestService(t)
	svc.failures.turnWait = 0
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()
	other, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer other.release()

	loginCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	svc.failures.onTurnBusy = func(string) { cancel() }
	_, _, err = svc.Login(loginCtx, id, goodPassword, "")
	if !errors.Is(err, context.Canceled) || errors.Is(err, ErrLoginUnavailable) {
		t.Fatalf("err = %v、ほしいのは取り消し（context.Canceled）", err)
	}
}

// 札を取り直す前の待ち（waitRetry）：取り消し・止める合図・タイマーのどれが同時に来ても、
// 取り消しがいちばん先、次が止める合図（もう 1 回 Redis へ頼まない）。
// Login からは、断られた直後に取り消すと waitRetry の手前の確かめで返るので、ここは waitRetry を直に呼ぶ。
func TestWaitRetryOrderWhenSeveralReady(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	live := context.Background()
	for _, c := range []struct {
		name       string
		ctx        context.Context
		stop       bool
		wantCancel bool // false なら、止めている（ErrLoginUnavailable）を待つ
	}{
		{"取り消し × タイマー", cancelled, false, true},
		{"取り消し × 止める合図 × タイマー", cancelled, true, true},
		{"止める合図 × タイマー", live, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := NewFailureStore(nil, "simultaneous:")
			f.turnPoll = 0
			if c.stop {
				f.StopWaiting()
			}
			for i := range simultaneousRounds {
				err := f.waitRetry(c.ctx)
				if c.wantCancel && (!errors.Is(err, context.Canceled) || errors.Is(err, ErrLoginUnavailable)) {
					t.Fatalf("%d 回目：err = %v、ほしいのは取り消し（context.Canceled）", i+1, err)
				}
				if !c.wantCancel && !errors.Is(err, ErrLoginUnavailable) {
					t.Fatalf("%d 回目：err = %v、ほしいのは止めている（ErrLoginUnavailable）", i+1, err)
				}
			}
		})
	}
	// どれも来ていなければ、待てた（nil）。
	f := NewFailureStore(nil, "simultaneous:")
	f.turnPoll = 0
	if err := f.waitRetry(live); err != nil {
		t.Errorf("何も来ていないのに err = %v", err)
	}
}
