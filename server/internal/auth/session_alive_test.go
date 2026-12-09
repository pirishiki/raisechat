package auth

import (
	"context"
	"testing"
	"time"
)

// テストの決まりは service_test.go と同じ（表を空にしない・テストごとに新しい ID を作る・時刻は進めるだけ）。
// newTestService・mustSignup・clock は、そこのものをそのまま使う。

func wantAlive(t *testing.T, svc *Service, token string, want bool, label string) {
	t.Helper()
	got, err := svc.SessionAlive(context.Background(), token)
	if err != nil {
		t.Fatalf("%s: SessionAlive がエラー: %v", label, err)
	}
	if got != want {
		t.Errorf("%s: SessionAlive = %v、ほしいのは %v", label, got, want)
	}
}

// ログインした札は true。ログアウトした札は false。ほかの札には影響しない。
func TestSessionAliveLoginAndLogout(t *testing.T) {
	svc, _, _ := newTestService(t)
	ctx := context.Background()
	id := newID(t)
	_, here := mustSignup(t, svc, id)
	_, there, err := svc.Login(ctx, id, goodPassword, "")
	if err != nil {
		t.Fatal(err)
	}

	wantAlive(t, svc, here.Token, true, "登録した札")
	wantAlive(t, svc, there.Token, true, "ログインした札")

	if err := svc.Logout(ctx, here.Token); err != nil {
		t.Fatal(err)
	}
	wantAlive(t, svc, here.Token, false, "ログアウトした札")
	wantAlive(t, svc, there.Token, true, "ログアウトしていない別の札")
}

// 空の札・でたらめな札は false（エラーにしない）。
func TestSessionAliveEmptyAndUnknownToken(t *testing.T) {
	svc, _, _ := newTestService(t)
	for _, token := range []string{"", "detarame", " "} {
		wantAlive(t, svc, token, false, "札 "+token)
	}
}

// 期限が切れた札は false。期限の前は true。
func TestSessionAliveExpired(t *testing.T) {
	svc, c, _ := newTestService(t)
	_, session := mustSignup(t, svc, newID(t))

	wantAlive(t, svc, session.Token, true, "作ってすぐ")

	c.Advance(SessionLifetime - time.Minute)
	wantAlive(t, svc, session.Token, true, "期限の 1 分前")

	// ちょうど期限の時刻と、それを過ぎたあと。
	c.Advance(time.Minute)
	wantAlive(t, svc, session.Token, false, "期限の時刻")
	c.Advance(time.Hour)
	wantAlive(t, svc, session.Token, false, "期限を過ぎたあと")
}

// 呼んでも期限がのびない（sessions.expires_at が変わらない）。
// 線の確かめを 1 分ごとにやるだけで、使っていない札が切れなくなってしまわないように。
func TestSessionAliveDoesNotExtendExpiry(t *testing.T) {
	svc, c, pool := newTestService(t)
	ctx := context.Background()
	user, session := mustSignup(t, svc, newID(t))

	readExpiry := func() time.Time {
		t.Helper()
		var at time.Time
		if err := pool.QueryRow(ctx, `SELECT expires_at FROM sessions WHERE user_id = $1`, user.ID).Scan(&at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	before := readExpiry()

	// Authenticate なら期限がのびる時間（1 時間より後）まで進めてから、何回か呼ぶ。
	c.Advance(2 * time.Hour)
	for range 3 {
		wantAlive(t, svc, session.Token, true, "進めたあと")
	}
	if after := readExpiry(); !after.Equal(before) {
		t.Errorf("SessionAlive で期限が変わりました: %v → %v", before, after)
	}

	// 対比：同じ状況で Authenticate を呼ぶと期限はのびる（このテストが意味を持つことの確かめ）。
	if _, renewed, err := svc.Authenticate(ctx, session.Token); err != nil || renewed == nil {
		t.Fatalf("前提が違います：Authenticate で期限がのびるはず（renewed = %v、err = %v）", renewed, err)
	}
	if after := readExpiry(); !after.After(before) {
		t.Errorf("Authenticate のあとなのに期限がのびていません: %v → %v", before, after)
	}
}
