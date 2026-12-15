package auth

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// PR 前のレビューで見つかった場面のテスト。
// 決まりの本体は、DB 設計書の「3.1 Redis に置くもの」。

// waitTurnTaken は、別に走らせた Login が、その ID の順番の札を取るまで待つ（Redis の中身を見る。見切りは testwait）。
// 札を取る前に Login が終わったら（done に届いたら）、すぐ落とす。
func waitTurnTaken(t *testing.T, svc *Service, loginID string, done <-chan error) {
	t.Helper()
	giveUp := testwait.After()
	for !turnExists(t, svc, loginID) {
		select {
		case err := <-done:
			t.Fatalf("札を取る前に Login が終わりました: err = %v", err)
		case <-giveUp:
			t.Fatal("Login が順番の札を取りません")
		default:
		}
		time.Sleep(time.Millisecond) // 見直しの間（Redis を休みなく読まない。合否には使わない）
	}
}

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

	// 札の期限は既定のまま。期限切れは、札があるのを見てから Redis の札を消して作る
	// （期限を短くして待つと、遅い PC では札を見る前に切れて、10 秒回って落ちる。要件定義書の Q-275）。
	free := fillSlots(svc)
	defer free()

	// 正しいパスワードのログイン。札を取ったあと、計算の順番を待って止まる。
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, id, goodPassword, "")
		done <- err
	}()

	// 決まった長さを眠って待つのではなく、Redis の中身を見て進める（遅い機械でも、順番が入れかわらない）。
	waitTurnTaken(t, svc, id, done)
	if err := svc.failures.rdb.Del(ctx, svc.failures.turnKey(id)).Err(); err != nil {
		t.Fatal(err)
	}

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
	case <-testwait.After(): // 見切り（合否ではない）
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

	// 計算の順番は全部ふさいだまま（free は最後まで呼ばない）なので、turnHold を見ない作りは、いつまでも帰らない。
	// テストが止まったままにならないよう、Login は別の流れで動かし、見切り（testwait。合否ではない）を付ける。
	// 線の 5 秒は、正しい作り（約 0.15 秒）の 33 倍（要件定義書の Q-268 の ②）。
	start := time.Now()
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, id, goodPassword, "")
		done <- err
	}()
	var err error
	select {
	case err = <-done:
	case <-testwait.After():
		t.Fatal("札を持てる長さ（turnHold）をこえても、あきらめずに計算の順番を待ちつづけています")
	}
	wantUnavailable(t, err)
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("あきらめるまでが長すぎます: %v（turnHold は %v）", elapsed, svc.failures.turnHold)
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
	svc, hook, _ := newHookedService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	free := fillSlots(svc)
	defer free()

	// 計算の順番を待っている最中に取り消す。時間で切れる ctx だと、遅い PC では待ち始める前に切れて、
	// 「待っている最中」の場面を確かめられない（要件定義書の Q-275）。
	// 札を取ったあと、Login は「間違いの記録を読む」→「計算の順番を待つ」と進む。その間に ctx を使う処理はないので、
	// 記録を読み終えたのを見てから取り消せば、必ず順番待ちの最中（か入り口）で取り消される。
	read := make(chan struct{})
	var readOnce sync.Once
	hook.onRead = func() { readOnce.Do(func() { close(read) }) }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(ctx, id, goodPassword, "")
		done <- err
	}()
	select {
	case <-read:
	case err := <-done:
		t.Fatalf("記録を読む前に Login が終わりました: err = %v", err)
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("Login が記録を読みません")
	}
	cancel()
	var err error
	select {
	case err = <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("取り消したのに、Login が終わりません")
	}
	if err == nil {
		t.Fatal("エラーになるはずが、通りました")
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v、ほしいのは取り消し（context.Canceled）", err)
	}
	if turnExists(t, svc, id) {
		t.Error("札を返していません")
	}
}

// 相手がいなくなった（ctx が終わった）のが、順番の札を待っている最中（取り直すまでの間）でも、
// 「今はログインできません」ではなく、そのことをそのまま返す。ほかの処理が持っている札には、さわらない。
// 札で断られたときの口（onTurnBusy）の中で取り消すので、時間に頼らず、必ず「取り直すまでの間」で取り消される
// （要件定義書の Q-275。札を取る頼みの最中の取り消しは、L-47 で扱う）。
func TestLoginCancelledWhileWaitingForTurn(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()

	// ほかの処理が、札を持っている。
	other, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer other.release()

	loginCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	svc.failures.onTurnBusy = func(string) { cancel() }
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Login(loginCtx, id, goodPassword, "")
		done <- err
	}()
	select {
	case err = <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("取り消したのに、Login が終わりません")
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v、ほしいのは取り消し（context.Canceled）", err)
	}
	if errors.Is(err, ErrLoginUnavailable) {
		t.Errorf("取り消しを「今はログインできません」にしています: %v", err)
	}
	if n := svc.verifyCount.Load(); n != 0 {
		t.Errorf("パスワードの計算をしています: %d 回", n)
	}
	// ほかの処理の札は、残っている（取り消した Login が、人の札を消していない）。
	if !turnExists(t, svc, id) {
		t.Error("ほかの処理が持っている札が消えています")
	}
}

// 断られた直後に取り消され、取り直すまでの間も 0（タイマーもすぐ来る）でも、Login は取り消しをそのまま返す
// （取り消した ctx で Redis へ頼み直して「今はログインできません」にしない。再レビューで見つけた）。
// Login の側では、断られた直後の確かめ（begin の ctx.Err）で返る。取り消し・止める合図・タイマーが select に
// 同時に来たときの順番は、simultaneous_test.go の TestWaitRetryOrderWhenSeveralReady が waitRetry を直に呼んで見る。
func TestLoginCancelledWhenTimerAlsoFires(t *testing.T) {
	svc, _, _ := newTestService(t)
	svc.failures.turnPoll = 0
	id := newID(t)
	mustSignup(t, svc, id)
	ctx := context.Background()
	other, _, err := svc.failures.begin(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	defer other.release()

	const rounds = 200
	for i := range rounds {
		loginCtx, cancel := context.WithCancel(ctx)
		svc.failures.onTurnBusy = func(string) { cancel() }
		_, _, err := svc.Login(loginCtx, id, goodPassword, "")
		cancel()
		if !errors.Is(err, context.Canceled) || errors.Is(err, ErrLoginUnavailable) {
			t.Fatalf("%d 回目：err = %v、ほしいのは取り消し（context.Canceled）", i+1, err)
		}
	}
}

// 同じ ID に同時にたくさん送られても、札を待っている処理は、パスワードの計算の順番をふさがない。
// ほかの人（別の ID）のログインが、待たされない。
func TestWaitingForTurnDoesNotHoldSlots(t *testing.T) {
	svc, _, _ := newTestService(t)
	// まちがった作り（札を待つ処理が計算の順番をふさぐ）なら、別の ID のログインは、待つ処理が
	// あきらめる（turnWait）まで進めない。線はその半分にする（要件定義書の Q-268 の ①）。正しい作りは数ミリ秒で通る。
	requireTurnOutlivesWait(t, svc)
	quick := svc.failures.turnWait / 2
	busy := watchTurnBusy(t, svc)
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
	// 全員が札で断られて待ち始めたのを、数で見る（眠って待つと、遅い PC では待ち始める前に次へ進み、
	// 「待っている処理が順番をふさぐ」まちがいを見逃す。要件定義書の Q-275）。
	busy.waitWaiters(t, waiters, nil)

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
	case <-time.After(quick):
		t.Errorf("別の ID のログインが、線の %v をこえて待たされています（札を待つ処理が計算の順番をふさいでいると、"+
			"待つ処理があきらめる turnWait（%v）まで進めない）", quick, svc.failures.turnWait)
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
