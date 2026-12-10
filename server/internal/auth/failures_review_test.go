package auth

import (
	"context"
	"sync"
	"testing"
	"time"
)

// PR 前のレビューで見つかった場面のテスト。
// 決まりの本体は、DB 設計書の「3.1 Redis に置くもの」。

// scriptResult は、台本を直接動かして、返ってきた数を返す
// （つなぐ部品のやり直しで、同じ頼みがもう一度届いた、という場面を作るのに使う）。
func scriptResult(t *testing.T, svc *Service, run func(ctx context.Context) (int64, error)) int64 {
	t.Helper()
	n, err := run(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// fillSlots は、パスワードの計算の順番を全部ふさぐ。返ってきた関数を呼ぶと、空ける。
func fillSlots(svc *Service) (free func()) {
	for range cap(svc.slots) {
		svc.slots <- struct{}{}
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			for range cap(svc.slots) {
				<-svc.slots
			}
		})
	}
}

// 札を取る頼みが 2 回届いても（やり直し）、2 回目も「取れた」になる。
// 1 回目で取れていた自分の札を、ほかの人の札と見間違えて待たされない。
func TestAcquireTwiceWithSameToken(t *testing.T) {
	svc, _, _ := newTestService(t)
	f := svc.failures
	id := newID(t)

	turn, _, err := f.begin(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.release()

	got := scriptResult(t, svc, func(ctx context.Context) (int64, error) {
		return f.runScript(ctx, acquireTurnScript, []string{f.turnKey(id), f.doneKey(id, turn.token)}, turn.token, f.turnTTL.Milliseconds())
	})
	if got != 1 {
		t.Errorf("同じ合言葉の 2 回目が %d でした（ほしいのは 1）", got)
	}
}

// 札を返したあとに、遅れて届いた古い「札を取る」頼みは、札を置かない。
// 置くと、持ち主のいない札が期限まで残り、その ID のログインが待たされる。
func TestLateAcquireAfterReleaseDoesNotLeaveTurn(t *testing.T) {
	svc, _, _ := newTestService(t)
	f := svc.failures
	ctx := context.Background()

	finish := map[string]func(turn *loginTurn) error{
		"札を返しただけ": func(turn *loginTurn) error { turn.release(); return nil },
		"間違いを書いた": func(turn *loginTurn) error {
			return turn.recordFailure(ctx, failureRecord{count: 1, lastFailedAt: time.Now()}, time.Hour)
		},
		"記録を消した": func(turn *loginTurn) error { return turn.clear(ctx) },
	}
	for name, done := range finish {
		t.Run(name, func(t *testing.T) {
			id := newID(t)
			turn, _, err := f.begin(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if err := done(turn); err != nil {
				t.Fatal(err)
			}

			got := scriptResult(t, svc, func(ctx context.Context) (int64, error) {
				return f.runScript(ctx, acquireTurnScript, []string{f.turnKey(id), f.doneKey(id, turn.token)}, turn.token, f.turnTTL.Milliseconds())
			})
			if got != 0 {
				t.Errorf("終わった処理の古い頼みが、札を取れました（%d）", got)
			}
			if turnExists(t, svc, id) {
				t.Error("持ち主のいない札が残っています")
			}
			// 次のログインは、待たずに札を取れる。
			next, _, err := f.begin(ctx, id)
			if err != nil {
				t.Fatalf("次の処理が札を取れません: %v", err)
			}
			next.release()
		})
	}
}

// 「間違いを書く」頼みが 2 回届いても（1 回目の返事だけが届かなかった）、2 回目も「書けた」になり、回数は変わらない。
// 2 回目が「書けなかった」になると、数えたのに、本人には「今はログインできません」と出てしまう。
func TestRecordFailureTwice(t *testing.T) {
	svc, _, _ := newTestService(t)
	f := svc.failures
	ctx := context.Background()
	id := newID(t)

	turn, _, err := f.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := turn.recordFailure(ctx, failureRecord{count: 3, lastFailedAt: now}, time.Hour); err != nil {
		t.Fatal(err)
	}

	got := scriptResult(t, svc, func(ctx context.Context) (int64, error) {
		return f.runScript(ctx, recordFailureScript,
			[]string{f.turnKey(id), f.recordKey(id), f.doneKey(id, turn.token)},
			turn.token, 3, ceilMicro(now), "", time.Hour.Milliseconds(), f.doneTTL().Milliseconds())
	})
	if got != 1 {
		t.Errorf("2 回目が %d でした（ほしいのは 1）", got)
	}
	if rec, exists := readFailure(t, svc, id); !exists || rec.count != 3 {
		t.Errorf("回数が変わりました: exists=%v count=%d", exists, rec.count)
	}
	if turnExists(t, svc, id) {
		t.Error("札が残っています")
	}

	// 2 回目が届く前に、次の処理が先に進んで記録を書いていても、古い 2 回目は、その記録を書き換えない。
	next, _, err := f.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := next.recordFailure(ctx, failureRecord{count: 4, lastFailedAt: now}, time.Hour); err != nil {
		t.Fatal(err)
	}
	scriptResult(t, svc, func(ctx context.Context) (int64, error) {
		return f.runScript(ctx, recordFailureScript,
			[]string{f.turnKey(id), f.recordKey(id), f.doneKey(id, turn.token)},
			turn.token, 3, ceilMicro(now), "", time.Hour.Milliseconds(), f.doneTTL().Milliseconds())
	})
	if rec, _ := readFailure(t, svc, id); rec.count != 4 {
		t.Errorf("古い頼みが、新しい記録を書き換えました: count=%d（ほしいのは 4）", rec.count)
	}
}

// 「記録を消す」頼みが 2 回届いても、2 回目も「消せた」になる（正しいパスワードの人が、1 回で入れる）。
// 2 回目が届く前に、次の処理が書いた記録は、消さない。
func TestClearTwice(t *testing.T) {
	svc, _, _ := newTestService(t)
	f := svc.failures
	ctx := context.Background()
	id := newID(t)

	turn, _, err := f.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := turn.clear(ctx); err != nil {
		t.Fatal(err)
	}
	next, _, err := f.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := next.recordFailure(ctx, failureRecord{count: 2, lastFailedAt: time.Now()}, time.Hour); err != nil {
		t.Fatal(err)
	}

	got := scriptResult(t, svc, func(ctx context.Context) (int64, error) {
		return f.runScript(ctx, clearFailureScript,
			[]string{f.turnKey(id), f.recordKey(id), f.doneKey(id, turn.token)},
			turn.token, f.doneTTL().Milliseconds())
	})
	if got != 1 {
		t.Errorf("2 回目が %d でした（ほしいのは 1）", got)
	}
	if rec, exists := readFailure(t, svc, id); !exists || rec.count != 2 {
		t.Errorf("古い頼みが、新しい記録を消しました: exists=%v count=%d", exists, rec.count)
	}
}

// ログインの途中（パスワードの計算の順番を待っている間）に札の期限が切れ、ほかの処理に札が渡ったとき：
// 古い処理は、パスワードを計算せず、「今はログインできません」で終わる。記録も、ログインの札（DB）も変えない。
func TestLoginTurnExpiresBeforeVerify(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	mustSignup(t, svc, id)
	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	verifiedBefore := svc.verifyCount.Load()
	sessionsBefore := sessionCount(t, pool, id)

	// 札の期限を短くする（下で、札があるのを見てから、切れるのを待つ。見逃さないだけの長さにする）。
	svc.failures.turnTTL = 500 * time.Millisecond
	free := fillSlots(svc)
	defer free()

	// 正しいパスワードのログイン。札を取ったあと、計算の順番を待って止まる。
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, id, goodPassword, "")
		done <- err
	}()

	// 決まった長さを眠って待つのではなく、Redis の中身を見て進める（遅い機械でも、順番が入れかわらない）。
	waitTurn := func(want bool, what string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for turnExists(t, svc, id) != want {
			if time.Now().After(deadline) {
				t.Fatalf("%s のを待ちましたが、そうなりません", what)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	waitTurn(true, "ログインが札を取る")
	waitTurn(false, "札の期限が切れる")

	// ほかの処理が札を取る。こちらの札は、普通の期限（30 秒）にする
	// （同じ Redis・同じ名前の頭を見る、別の置き場を作る。svc.failures の期限を書き換えると、動いているログインと取り合いになる）。
	otherStore := NewFailureStore(svc.failures.rdb, svc.failures.prefix)
	other, rec, err := otherStore.begin(ctx, id)
	if err != nil {
		t.Fatalf("期限が切れたあと、ほかの処理が札を取れません: %v", err)
	}
	if rec.count != maxLoginFailures-1 {
		t.Fatalf("記録の回数 = %d（ほしいのは %d）", rec.count, maxLoginFailures-1)
	}

	// 計算の順番を空ける。古い処理が動き出すが、札はもう自分のものではない。
	free()
	select {
	case err := <-done:
		wantUnavailable(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("古い処理が終わりません")
	}
	if n := svc.verifyCount.Load(); n != verifiedBefore {
		t.Errorf("札を持たない処理が、パスワードを計算しました（%d → %d）", verifiedBefore, n)
	}
	if n := sessionCount(t, pool, id); n != sessionsBefore {
		t.Errorf("ログインの札が増えました（%d → %d）", sessionsBefore, n)
	}
	// ほかの処理の札は、古い処理に消されていない。
	if !turnExists(t, svc, id) {
		t.Error("ほかの処理の札が消えました")
	}
	other.release()
	if rec, _ := readFailure(t, svc, id); rec.count != maxLoginFailures-1 {
		t.Errorf("記録の回数が変わりました: %d", rec.count)
	}
}

// 札を持ったまま待てる長さ（turnHold）をこえたら、あきらめて札を返し、「今はログインできません」で終わる。
// 札の期限が切れるまで、持ち続けない。
func TestLoginGivesUpAfterHoldLimit(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	mustSignup(t, svc, id)
	sessionsBefore := sessionCount(t, pool, id)

	svc.failures.turnHold = 150 * time.Millisecond
	free := fillSlots(svc)
	defer free()

	start := time.Now()
	_, _, err := svc.Login(ctx, id, goodPassword, "")
	wantUnavailable(t, err)
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("あきらめるまでが長すぎます: %v", elapsed)
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードを計算しています: %d 回", n)
	}
	if turnExists(t, svc, id) {
		t.Error("札を返していません")
	}
	if n := sessionCount(t, pool, id); n != sessionsBefore {
		t.Errorf("ログインの札が増えました（%d → %d）", sessionsBefore, n)
	}
}

// 相手がいなくなった（ctx が終わった）ときは、「今はログインできません」ではなく、そのことをそのまま返す。
func TestLoginCancelledWhileWaitingForSlot(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	free := fillSlots(svc)
	defer free()

	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	_, _, err := svc.Login(ctx, id, goodPassword, "")
	if err == nil {
		t.Fatal("エラーになるはずが、通りました")
	}
	if turnExists(t, svc, id) {
		t.Error("札を返していません")
	}
}

// 同じ ID に同時にたくさん送られても、札を待っている処理は、パスワードの計算の順番をふさがない。
// ほかの人（別の ID）のログインが、待たされない。
func TestWaitingForTurnDoesNotHoldSlots(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	busyID, otherID := newID(t), newID(t)
	mustSignup(t, svc, busyID)
	mustSignup(t, svc, otherID)

	// busyID の札を、ほかの処理が持っている。
	turn, _, err := svc.failures.begin(ctx, busyID)
	if err != nil {
		t.Fatal(err)
	}

	// busyID へ、計算の順番の数より多いログインを同時に送る。全部、札を待って止まる。
	waiters := cap(svc.slots) + 4
	var wg sync.WaitGroup
	for range waiters {
		wg.Go(func() {
			_, _, _ = svc.Login(ctx, busyID, goodPassword, "")
		})
	}
	time.Sleep(200 * time.Millisecond)

	// 別の ID のログインは、すぐに通る。
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, otherID, goodPassword, "")
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("別の ID のログインが通りません: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Error("別の ID のログインが、待たされています（札を待つ処理が、計算の順番をふさいでいる）")
	}

	turn.release()
	wg.Wait()
}

// 最後に間違えた時刻も、止めている時刻も、マイクロ秒に直すときに切り上げる（決めた長さより早く来ない）。
func TestRecordTimesAreRoundedUp(t *testing.T) {
	svc, _, _ := newTestService(t)
	f := svc.failures
	ctx := context.Background()
	id := newID(t)

	// マイクロ秒より細かい端数（ナノ秒）を持つ時刻。
	base := time.Unix(1_800_000_000, 123_456_789)
	turn, _, err := f.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := turn.recordFailure(ctx, failureRecord{count: 5, lastFailedAt: base, lockedUntil: base.Add(lockDuration)}, time.Hour); err != nil {
		t.Fatal(err)
	}
	rec, _ := readFailure(t, svc, id)
	if rec.lastFailedAt.Before(base) {
		t.Errorf("最後に間違えた時刻が、早くなりました: %s < %s", rec.lastFailedAt, base)
	}
	if rec.lockedUntil.Before(base.Add(lockDuration)) {
		t.Errorf("止めている時刻が、早くなりました: %s < %s", rec.lockedUntil, base.Add(lockDuration))
	}
}
