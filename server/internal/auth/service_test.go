package auth

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/db"
	"github.com/pirishiki/raisechat/server/internal/testdb"
)

// テストの決まり：
//   - ほかのパッケージのテストと同じ DB を同時に使うので、表を空にしない。テストごとに、ほかと重ならない ID を作る。
//   - 時刻は進めるだけにする（戻さない）。Cleanup は、本当のいまの時刻のままのときだけ呼ぶ
//     （時刻を進めたまま呼ぶと、ほかのテストの札まで「切れた」として消してしまう）。

// テストでは、パスワードの計算を軽くする（本番の重さだと、テストが遅くなる）。
var testParams = HashParams{MemoryKiB: 64, Time: 1, Threads: 1}

const goodPassword = "nagai-aikotoba-1"

// clock は、進められる時計。
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func newTestService(t *testing.T) (*Service, *clock, *pgxpool.Pool) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := db.Open(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if err := db.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}

	// DB の時刻はマイクロ秒までなので、そろえておく（入れた時刻と読んだ時刻を比べられるように）。
	c := &clock{now: time.Now().Truncate(time.Microsecond)}
	svc, err := NewService(pool, testParams, c.Now)
	if err != nil {
		t.Fatal(err)
	}
	return svc, c, pool
}

// newID は、ほかのテストと重ならないユーザー ID を作る。
func newID(t *testing.T) string {
	t.Helper()
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return "t" + hex.EncodeToString(b)
}

func mustSignup(t *testing.T, svc *Service, loginID string) (User, Session) {
	t.Helper()
	user, session, err := svc.Signup(context.Background(), SignupInput{LoginID: loginID, Password: goodPassword, DisplayName: "太郎"})
	if err != nil {
		t.Fatalf("登録できません: %v", err)
	}
	return user, session
}

func wantLocked(t *testing.T, err error) time.Duration {
	t.Helper()
	var locked *LockedError
	if !errors.As(err, &locked) {
		t.Fatalf("止まっていません: err = %v", err)
	}
	return locked.RetryAfter
}

func wantInvalid(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("「ちがいます」になりません: err = %v", err)
	}
}

func failLogin(svc *Service, loginID string) error {
	_, _, err := svc.Login(context.Background(), loginID, "chigau-aikotoba", "")
	return err
}

// 場面 1・2：登録すると、ログインした状態になる。ID は小文字に直る。
func TestSignup(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)

	user, session, err := svc.Signup(ctx, SignupInput{LoginID: "  " + strings.ToUpper(id) + " ", Password: goodPassword, DisplayName: "  山田 太郎 "})
	if err != nil {
		t.Fatal(err)
	}
	if user.LoginID != id || user.DisplayName != "山田 太郎" || user.ID == 0 {
		t.Errorf("user = %+v", user)
	}

	got, _, err := svc.Authenticate(ctx, session.Token)
	if err != nil {
		t.Fatalf("登録のあと、ログインした状態になっていません: %v", err)
	}
	if got != user {
		t.Errorf("札から読んだ人 = %+v、ほしいのは %+v", got, user)
	}

	// D-05：パスワードも札も、元の文字を DB に置かない。
	var hash string
	if err := pool.QueryRow(ctx, `SELECT password_hash FROM users WHERE id = $1`, user.ID).Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "$argon2id$") || strings.Contains(hash, goodPassword) {
		t.Errorf("パスワードの持ち方がちがいます: %s", hash)
	}
	var rawTokens int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE token_hash = $1`, session.Token).Scan(&rawTokens); err != nil {
		t.Fatal(err)
	}
	if rawTokens != 0 {
		t.Error("札が元の文字のまま DB にあります")
	}
}

// 場面 3・5・6・7：決まりに合わない入力では、何も作らない。
func TestSignupValidationCreatesNothing(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)

	_, _, err := svc.Signup(ctx, SignupInput{LoginID: id, Password: "short", DisplayName: ""})
	var verr *ValidationError
	if !errors.As(err, &verr) {
		t.Fatalf("入力のエラーになりません: %v", err)
	}
	if verr.Fields[FieldPassword] == "" || verr.Fields[FieldDisplayName] == "" || verr.Fields[FieldLoginID] != "" {
		t.Errorf("エラーの入力がちがいます: %v", verr.Fields)
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM users WHERE login_id = $1`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Error("決まりに合わないのに、ユーザーができました")
	}
}

// 場面 4：もう使われている ID（大文字ちがいもふくむ）。
func TestSignupDuplicate(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	for _, again := range []string{id, strings.ToUpper(id)} {
		_, _, err := svc.Signup(context.Background(), SignupInput{LoginID: again, Password: "betsu-no-aikotoba", DisplayName: "次郎"})
		var verr *ValidationError
		if !errors.As(err, &verr) {
			t.Fatalf("%s: 入力のエラーになりません: %v", again, err)
		}
		if verr.Fields[FieldLoginID] != msgLoginIDTaken {
			t.Errorf("%s: エラー = %v", again, verr.Fields)
		}
	}

	// 元の人のパスワードは変わっていない。
	if _, _, err := svc.Login(context.Background(), id, goodPassword, ""); err != nil {
		t.Errorf("元の人がログインできません: %v", err)
	}
}

// 場面 9：同時に同じ ID で登録しても、できるのは 1 人だけ。
func TestSignupConcurrentSameID(t *testing.T) {
	svc, _, pool := newTestService(t)
	id := newID(t)

	const n = 8
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, errs[i] = svc.Signup(context.Background(), SignupInput{LoginID: id, Password: goodPassword, DisplayName: "太郎"})
		}()
	}
	wg.Wait()

	ok := 0
	for _, err := range errs {
		var verr *ValidationError
		switch {
		case err == nil:
			ok++
		case errors.As(err, &verr) && verr.Fields[FieldLoginID] == msgLoginIDTaken:
		default:
			t.Errorf("思っていないエラー: %v", err)
		}
	}
	if ok != 1 {
		t.Errorf("成功した数 = %d、ほしいのは 1", ok)
	}
	// 負けた人の札が残っていない。
	var sessions int
	if err := pool.QueryRow(context.Background(),
		`SELECT count(*) FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.login_id = $1`, id).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if sessions != 1 {
		t.Errorf("札の数 = %d、ほしいのは 1", sessions)
	}
}

// 場面 13・14：ログイン。ID の大文字は気にしない。ちがうときは、どちらがちがっても同じエラー。
func TestLogin(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	user, _ := mustSignup(t, svc, id)

	got, session, err := svc.Login(ctx, " "+strings.ToUpper(id)+" ", goodPassword, "")
	if err != nil {
		t.Fatal(err)
	}
	if got != user {
		t.Errorf("user = %+v、ほしいのは %+v", got, user)
	}
	if _, _, err := svc.Authenticate(ctx, session.Token); err != nil {
		t.Errorf("ログインの札が使えません: %v", err)
	}

	_, _, err = svc.Login(ctx, id, "chigau-aikotoba", "")
	wantInvalid(t, err)
	_, _, err = svc.Login(ctx, newID(t), goodPassword, "")
	wantInvalid(t, err)
	// パスワードの前後の空白は取らないので、空白つきは別のパスワード。
	_, _, err = svc.Login(ctx, id, goodPassword+" ", "")
	wantInvalid(t, err)
}

// 同じ見た目の文字が、別のデータで送られても同じパスワードとして扱う。
func TestLoginPasswordNormalization(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)

	composed := "がぎぐげご-aikotoba"                                 // 「が」が 1 つの文字
	decomposed := "か\u3099き\u3099く\u3099け\u3099こ\u3099-aikotoba" // 「か」＋濁点
	if _, _, err := svc.Signup(ctx, SignupInput{LoginID: id, Password: composed, DisplayName: "太郎"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Login(ctx, id, decomposed, ""); err != nil {
		t.Errorf("形のちがう同じ文字でログインできません: %v", err)
	}
}

// 決まりに合わない ID は、記録せずに断る。
func TestLoginInvalidFormatIsNotRecorded(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()

	var before int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_failures WHERE login_id !~ '^t[0-9a-f]{12}$'`).Scan(&before); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "ab", strings.Repeat("a", 5000), "たろう", "a b c"} {
		for range 6 {
			_, _, err := svc.Login(ctx, bad, goodPassword, "")
			wantInvalid(t, err)
		}
	}
	var after int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_failures WHERE login_id !~ '^t[0-9a-f]{12}$'`).Scan(&after); err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Errorf("決まりに合わない ID が記録されました（%d → %d）", before, after)
	}
}

// 大きすぎるパスワードも、まちがいとして数える（計算はしない）。
func TestLoginHugePasswordCounts(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	huge := strings.Repeat("a", maxFieldBytes+1)
	for range maxLoginFailures - 1 {
		_, _, err := svc.Login(context.Background(), id, huge, "")
		wantInvalid(t, err)
	}
	_, _, err := svc.Login(context.Background(), id, huge, "")
	wantLocked(t, err)
}

// 場面 15：4 回まちがえて 5 回目に正しく入れると入れて、数は 0 に戻る。
func TestLoginSuccessResetsCount(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	mustSignup(t, svc, id)

	for round := 1; round <= 2; round++ {
		for range maxLoginFailures - 1 {
			wantInvalid(t, failLogin(svc, id))
		}
		if _, _, err := svc.Login(ctx, id, goodPassword, ""); err != nil {
			t.Fatalf("%d 周目：4 回まちがえたあと、正しいパスワードで入れません: %v", round, err)
		}
	}
	var n int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM login_failures WHERE login_id = $1`, id).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Error("成功したのに、まちがいの記録が残っています")
	}
}

// 場面 16・17：5 回まちがえると止まり、正しいパスワードでも入れない。15 分たつと入れる。
func TestLoginLock(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	mustSignup(t, svc, id)

	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	// 5 回目のまちがいのときから、止めていることを知らせる。
	if got := wantLocked(t, failLogin(svc, id)); got != lockDuration {
		t.Errorf("残り = %s、ほしいのは %s", got, lockDuration)
	}

	c.Advance(5 * time.Minute)
	_, _, err := svc.Login(ctx, id, goodPassword, "")
	if got := wantLocked(t, err); got != 10*time.Minute {
		t.Errorf("5 分後の残り = %s、ほしいのは 10 分", got)
	}
	// 止まっている間のまちがいは、止める時間をのばさない。
	wantLocked(t, failLogin(svc, id))

	// ちょうど 15 分ではまだ…ではなく、15 分たったら入れる。1 秒前はまだ入れない。
	c.Advance(10*time.Minute - time.Second)
	_, _, err = svc.Login(ctx, id, goodPassword, "")
	wantLocked(t, err)

	c.Advance(time.Second)
	if _, _, err := svc.Login(ctx, id, goodPassword, ""); err != nil {
		t.Fatalf("15 分たったのに入れません: %v", err)
	}
}

// 止まったあと 15 分たつと、数は 0 から数え直す（1 回まちがえただけでまた止まらない）。
func TestLoginCountRestartsAfterLock(t *testing.T) {
	svc, c, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	wantLocked(t, failLogin(svc, id))

	c.Advance(lockDuration)
	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	wantLocked(t, failLogin(svc, id))
}

// Q1：最後のまちがいから 15 分たったら、数は 0 に戻る。
func TestLoginCountExpires(t *testing.T) {
	svc, c, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	c.Advance(failureWindow)
	// 戻っていなければ、この 1 回目で止まる。
	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}

	// 15 分たつ前のまちがいは、続きとして数える。
	c.Advance(failureWindow - time.Second)
	wantLocked(t, failLogin(svc, id))
}

// 場面 18：登録のない ID でも、同じように止まる（ID があるかどうかを教えない）。
func TestLoginLockUnknownID(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)

	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	if got := wantLocked(t, failLogin(svc, id)); got != lockDuration {
		t.Errorf("残り = %s", got)
	}
}

// 場面 19：まちがいを同時にたくさん送っても、試せるのは 5 回まで。
func TestLoginConcurrentFailures(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	const n = 12
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = failLogin(svc, id)
		}()
	}
	wg.Wait()

	invalid, locked := 0, 0
	for _, err := range errs {
		var le *LockedError
		switch {
		case errors.Is(err, ErrInvalidCredentials):
			invalid++
		case errors.As(err, &le):
			locked++
		default:
			t.Errorf("思っていないエラー: %v", err)
		}
	}
	// パスワードを確かめてもらえたのは 5 回（4 回が「ちがいます」、5 回目が「止めました」）。残りは確かめずに断られる。
	if invalid != maxLoginFailures-1 || locked != n-(maxLoginFailures-1) {
		t.Errorf("ちがいます = %d 回、止めています = %d 回（ほしいのは %d 回と %d 回）", invalid, locked, maxLoginFailures-1, n-(maxLoginFailures-1))
	}
	_, _, err := svc.Login(context.Background(), id, goodPassword, "")
	wantLocked(t, err)
}

// 4 回まちがえたあと、正しいパスワードとまちがいが同時に来ても、結果が混ざらない。
func TestLoginConcurrentSuccessAndFailure(t *testing.T) {
	svc, _, pool := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	mustSignup(t, svc, id)
	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}

	var okErr, ngErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _, okErr = svc.Login(ctx, id, goodPassword, "")
	}()
	go func() {
		defer wg.Done()
		ngErr = failLogin(svc, id)
	}()
	wg.Wait()

	var count int
	var lockedUntil *time.Time
	err := pool.QueryRow(ctx, `SELECT fail_count, locked_until FROM login_failures WHERE login_id = $1`, id).Scan(&count, &lockedUntil)
	var le *LockedError
	switch {
	// 成功が先：数が 0 に戻ってから、まちがいが 1 回。
	case okErr == nil && errors.Is(ngErr, ErrInvalidCredentials):
		if err != nil || count != 1 || lockedUntil != nil {
			t.Errorf("成功が先のとき：count=%d locked=%v err=%v", count, lockedUntil, err)
		}
	// まちがいが先：5 回目なので止まり、正しいパスワードも断られる。
	case errors.As(okErr, &le) && errors.As(ngErr, &le):
		if err != nil || count != maxLoginFailures || lockedUntil == nil {
			t.Errorf("まちがいが先のとき：count=%d locked=%v err=%v", count, lockedUntil, err)
		}
	default:
		t.Errorf("あってはいけない組み合わせ：正しいほう = %v、まちがいのほう = %v", okErr, ngErr)
	}
}

// 場面 20：止まっている間も、もうログインしている端末はそのまま使える。
func TestLockDoesNotAffectExistingSession(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	_, session := mustSignup(t, svc, id)

	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	wantLocked(t, failLogin(svc, id))

	if _, _, err := svc.Authenticate(context.Background(), session.Token); err != nil {
		t.Errorf("止まっている間に、前からの札が使えなくなりました: %v", err)
	}
}

// ログインし直すと、そのブラウザの古い札は使えなくなる。ほかの端末の札はそのまま。
func TestLoginReplacesOldToken(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	_, other := mustSignup(t, svc, id)

	_, first, err := svc.Login(ctx, id, goodPassword, "")
	if err != nil {
		t.Fatal(err)
	}
	_, second, err := svc.Login(ctx, id, goodPassword, first.Token)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Authenticate(ctx, first.Token); !errors.Is(err, ErrNoSession) {
		t.Errorf("古い札がまだ使えます: %v", err)
	}
	for name, token := range map[string]string{"新しい札": second.Token, "ほかの端末の札": other.Token} {
		if _, _, err := svc.Authenticate(ctx, token); err != nil {
			t.Errorf("%sが使えません: %v", name, err)
		}
	}

	// まちがえたログインでは、古い札を捨てない。
	_, _, err = svc.Login(ctx, id, "chigau-aikotoba", second.Token)
	wantInvalid(t, err)
	if _, _, err := svc.Authenticate(ctx, second.Token); err != nil {
		t.Errorf("ログインをまちがえただけで、前の札が使えなくなりました: %v", err)
	}
}

// 場面 24・26：ログアウトは、その札だけ。2 回やってもエラーにならない。
func TestLogout(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	_, here := mustSignup(t, svc, id)
	_, there, err := svc.Login(ctx, id, goodPassword, "")
	if err != nil {
		t.Fatal(err)
	}

	for i := 1; i <= 2; i++ {
		if err := svc.Logout(ctx, here.Token); err != nil {
			t.Fatalf("%d 回目のログアウトがエラー: %v", i, err)
		}
	}
	if _, _, err := svc.Authenticate(ctx, here.Token); !errors.Is(err, ErrNoSession) {
		t.Errorf("ログアウトした札がまだ使えます: %v", err)
	}
	if _, _, err := svc.Authenticate(ctx, there.Token); err != nil {
		t.Errorf("ほかの端末までログアウトされました: %v", err)
	}
	// 札がない・でたらめな札でも、エラーにならない。
	for _, token := range []string{"", "detarame"} {
		if err := svc.Logout(ctx, token); err != nil {
			t.Errorf("札 %q のログアウトがエラー: %v", token, err)
		}
	}
}

func TestAuthenticateRejectsUnknownToken(t *testing.T) {
	svc, _, _ := newTestService(t)
	for _, token := range []string{"", "detarame"} {
		if _, _, err := svc.Authenticate(context.Background(), token); !errors.Is(err, ErrNoSession) {
			t.Errorf("札 %q: err = %v", token, err)
		}
	}
}

// 場面 27：30 日使わないと切れる。使えば、そこから 30 日にのびる。
func TestSessionExpiryAndRenewal(t *testing.T) {
	svc, c, _ := newTestService(t)
	ctx := context.Background()
	_, session := mustSignup(t, svc, newID(t))

	// 作ってすぐは、のばさない（1 時間に 1 回まで）。
	_, renewed, err := svc.Authenticate(ctx, session.Token)
	if err != nil || renewed != nil {
		t.Fatalf("作ってすぐ：renewed = %v、err = %v", renewed, err)
	}
	c.Advance(59 * time.Minute)
	_, renewed, err = svc.Authenticate(ctx, session.Token)
	if err != nil || renewed != nil {
		t.Fatalf("59 分後：renewed = %v、err = %v", renewed, err)
	}

	// 29 日目に使うと、そこから 30 日にのびる。
	c.Advance(29 * 24 * time.Hour)
	_, renewed, err = svc.Authenticate(ctx, session.Token)
	if err != nil {
		t.Fatalf("29 日後に使えません: %v", err)
	}
	if renewed == nil || !renewed.Equal(c.Now().Add(SessionLifetime)) {
		t.Fatalf("のびた期限 = %v、ほしいのは %v", renewed, c.Now().Add(SessionLifetime))
	}

	// 最初の期限（30 日）を過ぎても、のびているので使える。
	c.Advance(29 * 24 * time.Hour)
	if _, _, err := svc.Authenticate(ctx, session.Token); err != nil {
		t.Fatalf("のばしたのに、58 日後に使えません: %v", err)
	}

	// ちょうど期限の時刻には、もう使えない。
	c.Advance(SessionLifetime)
	if _, _, err := svc.Authenticate(ctx, session.Token); !errors.Is(err, ErrNoSession) {
		t.Errorf("30 日使わなかった札がまだ使えます: %v", err)
	}
}

// 場面 28：切れた札と古いまちがいの記録を片づける。生きているものは消さない。
func TestCleanup(t *testing.T) {
	svc, c, pool := newTestService(t)
	ctx := context.Background()
	now := c.Now() // 本当のいまの時刻のまま。進めない。

	user, live := mustSignup(t, svc, newID(t))
	// 期限から 1 時間より長くたった札は消す。1 時間たっていない札は、まだ消さない
	// （サーバーどうしの時計のずれで、使える札を消さないための余裕）。
	expiredToken, justExpiredToken := "cleanup-old-"+user.LoginID, "cleanup-new-"+user.LoginID
	for token, expiresAt := range map[string]time.Time{
		expiredToken:     now.Add(-cleanupGrace - time.Minute),
		justExpiredToken: now.Add(-cleanupGrace + time.Minute),
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
			token, user.ID, expiresAt); err != nil {
			t.Fatal(err)
		}
	}

	oldID, lockedID, recentID := newID(t), newID(t), newID(t)
	rows := []struct {
		id          string
		lastFailed  time.Time
		lockedUntil *time.Time
	}{
		{oldID, now.Add(-failureKeep - time.Minute), nil},
		// 古いが、まだ止めている最中（ふつうは起きないが、消すと止めたはずの ID でまた試せてしまう）。
		{lockedID, now.Add(-failureKeep - time.Minute), ptr(now.Add(time.Minute))},
		{recentID, now.Add(-time.Hour), nil},
	}
	for _, r := range rows {
		if _, err := pool.Exec(ctx, `INSERT INTO login_failures (login_id, fail_count, last_failed_at, locked_until) VALUES ($1, 3, $2, $3)`,
			r.id, r.lastFailed, r.lockedUntil); err != nil {
			t.Fatal(err)
		}
	}

	// 2 回動かしても困らない。
	for range 2 {
		if err := svc.Cleanup(ctx); err != nil {
			t.Fatal(err)
		}
	}

	count := func(sql string, arg any) int {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, sql, arg).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := count(`SELECT count(*) FROM sessions WHERE token_hash = $1`, expiredToken); n != 0 {
		t.Error("切れた札が残っています")
	}
	if n := count(`SELECT count(*) FROM sessions WHERE token_hash = $1`, justExpiredToken); n != 1 {
		t.Error("切れて 1 時間たっていない札まで消えました")
	}
	if _, _, err := svc.Authenticate(ctx, live.Token); err != nil {
		t.Errorf("生きている札まで消えました: %v", err)
	}
	const q = `SELECT count(*) FROM login_failures WHERE login_id = $1`
	if n := count(q, oldID); n != 0 {
		t.Error("古いまちがいの記録が残っています")
	}
	if n := count(q, lockedID); n != 1 {
		t.Error("止めている最中の記録が消えました")
	}
	if n := count(q, recentID); n != 1 {
		t.Error("新しいまちがいの記録が消えました")
	}
}

func ptr[T any](v T) *T { return &v }

// 切れた札は、片づけの前でも使えない（片づけがおくれても、使えるようにはならない）。
func TestExpiredSessionIsRejectedBeforeCleanup(t *testing.T) {
	svc, c, pool := newTestService(t)
	ctx := context.Background()
	user, _ := mustSignup(t, svc, newID(t))

	// 札の元の文字を自分で決めて、切れた札を入れる。
	const token = "kireta-fuda"
	if _, err := pool.Exec(ctx, `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)`,
		hashToken(token+user.LoginID), user.ID, c.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Authenticate(ctx, token+user.LoginID); !errors.Is(err, ErrNoSession) {
		t.Errorf("切れた札が使えます: %v", err)
	}
}

// 場面 18・Q4：登録のない ID でも、登録のある ID と同じようにパスワードの計算をする
// （計算をはぶくと、返事の早さから「この ID は登録されていない」と分かってしまう）。
func TestLoginComputesForUnknownID(t *testing.T) {
	svc, _, _ := newTestService(t)
	known := newID(t)
	mustSignup(t, svc, known)

	for name, id := range map[string]string{"登録のある ID": known, "登録のない ID": newID(t)} {
		before := svc.verifyCount.Load()
		wantInvalid(t, failLogin(svc, id))
		if got := svc.verifyCount.Load() - before; got != 1 {
			t.Errorf("%s：計算した回数 = %d、ほしいのは 1", name, got)
		}
	}

	// 決まりに合わない ID は、登録されているはずがないので、計算しない。
	before := svc.verifyCount.Load()
	wantInvalid(t, failLogin(svc, "ab"))
	if got := svc.verifyCount.Load() - before; got != 0 {
		t.Errorf("決まりに合わない ID：計算した回数 = %d、ほしいのは 0", got)
	}
}

// 場面 19：同時にたくさん送っても、パスワードを確かめてもらえるのは 5 回だけ。
// 返事の数だけでなく、計算した回数で確かめる（止めたあとは、計算せずに断っていること）。
func TestLoginConcurrentFailuresComputeOnlyFiveTimes(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)

	before := svc.verifyCount.Load()
	const n = 40
	var wg sync.WaitGroup
	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = failLogin(svc, id)
		}()
	}
	wg.Wait()
	if got := svc.verifyCount.Load() - before; got != maxLoginFailures {
		t.Errorf("計算した回数 = %d、ほしいのは %d", got, maxLoginFailures)
	}
}

// 止まっている間は、パスワードの計算をしない（正しいかどうかを、止まっている間に探れない）。
func TestLockedLoginDoesNotCompute(t *testing.T) {
	svc, _, _ := newTestService(t)
	id := newID(t)
	mustSignup(t, svc, id)
	for range maxLoginFailures - 1 {
		wantInvalid(t, failLogin(svc, id))
	}
	wantLocked(t, failLogin(svc, id))

	before := svc.verifyCount.Load()
	_, _, err := svc.Login(context.Background(), id, goodPassword, "")
	wantLocked(t, err)
	if got := svc.verifyCount.Load() - before; got != 0 {
		t.Errorf("止まっているのに計算しました（%d 回）", got)
	}
}

// 場面 28：片づけは、すぐに 1 回動き、成功したら長い間かく、失敗したら短い間かくで、次が動く。止める合図で帰る。
func TestRunLoop(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1 回目は成功、2 回目は失敗、3 回目からは成功。動いた時刻を記録する。
	var mu sync.Mutex
	var times []time.Time
	work := func(context.Context) error {
		mu.Lock()
		defer mu.Unlock()
		times = append(times, time.Now())
		if len(times) == 2 {
			return errors.New("わざと失敗")
		}
		return nil
	}

	const interval, retry = 300 * time.Millisecond, 50 * time.Millisecond
	done := make(chan struct{})
	go func() {
		runLoop(ctx, work, interval, retry)
		close(done)
	}()

	// 3 回動くまで待つ（成功 → interval → 失敗 → retry → 成功）。
	deadline := time.After(10 * time.Second)
	for {
		mu.Lock()
		n := len(times)
		mu.Unlock()
		if n >= 3 {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("10 秒待っても %d 回しか動きません", n)
		case <-time.After(10 * time.Millisecond):
		}
	}

	mu.Lock()
	afterSuccess, afterFailure := times[1].Sub(times[0]), times[2].Sub(times[1])
	mu.Unlock()
	if afterSuccess < interval {
		t.Errorf("成功のあと %s で次が動きました（%s は待つはず）", afterSuccess, interval)
	}
	if afterFailure < retry || afterFailure >= interval {
		t.Errorf("失敗のあと %s で次が動きました（%s 以上 %s 未満のはず）", afterFailure, retry, interval)
	}

	// 止める合図で帰る。
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("止める合図のあとも動き続けています")
	}
}

// 止める合図で作業が途中になったときは、やり直さずに帰る。
func TestRunLoopStopsWhenWorkIsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	work := func(workCtx context.Context) error {
		calls++
		cancel()
		<-workCtx.Done()
		return workCtx.Err()
	}
	done := make(chan struct{})
	go func() {
		runLoop(ctx, work, time.Hour, time.Millisecond)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("止める合図のあとも動き続けています")
	}
	if calls != 1 {
		t.Errorf("動いた回数 = %d、ほしいのは 1", calls)
	}
}
