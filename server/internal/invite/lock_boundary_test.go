package invite_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// 招待リンクの期限ちょうど（場面 15。担当 M）。根拠は、DB 設計書「招待リンクを無効にするのと、入るのが同時」の「期限・無効を確かめる」と、
// 機能定義書 F-24・F-31 の「期限が切れたリンクでは入れない」。決まりは `expires_at > now()`（now() は、参加のまとまりを始めた時刻）なので、
// expires_at が now() とちょうど同じリンクは使えない。1 マイクロ秒でも先なら使える。
//
// 境目の作り方：リンクの行に FOR NO KEY UPDATE の鍵を持つ tx を置き、参加の呼び出しをそこで待たせる。
// 待っている参加のまとまりの始まりの時刻（pg_stat_activity の xact_start。now() と同じ値）を読み、
// 鍵を持つ tx で、リンクの expires_at をその時刻（＋ offset）にしてから確定する。参加はそのあと、リンクを読む。
// 参加が「リンクの行に鍵をかける」を取りちがえている（鍵なし）と、待たずに終わるので、この確かめで落ちる。
//
// 名前は、ほかと重ならないよう lkm で始める。

// lkmJoinAtExpiry は、expires_at を「参加のまとまりの now() ＋ offset」にして、参加させ、その結果を返す。
func lkmJoinAtExpiry(t *testing.T, offset time.Duration) (e env, u int64, joinErr error) {
	t.Helper()
	ctx := context.Background()
	e = newEnv(t)
	inv := e.mustCreate(t)
	u = newUser(t, e.pool)

	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// 途中で落ちても、待っている参加を解く。
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	var holderPid int
	if err := tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPid); err != nil {
		t.Fatal(err)
	}
	var x int64
	if err := tx.QueryRow(ctx, `SELECT id FROM invites WHERE id = $1 FOR NO KEY UPDATE`, inv.ID).Scan(&x); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := e.svc.Join(ctx, u, inv.Token)
		done <- err
	}()

	// 参加が、鍵を持つ tx に止められるのを待つ（見切りは testwait。時間は測らない）。
	var joinPid int
	until := time.Now().Add(testwait.GiveUp)
	for {
		select {
		case err := <-done:
			t.Fatalf("参加は、リンクの行の鍵を待つはずなのに、待たずに終わった（err = %v）", err)
		default:
		}
		err := e.pool.QueryRow(ctx,
			`SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid)) LIMIT 1`, holderPid).Scan(&joinPid)
		if err == nil {
			break
		}
		if time.Now().After(until) {
			t.Fatalf("参加が鍵を待つ状態が見切り（合否ではない）まで見えません")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 待っている参加のまとまりの now()（＝まとまりを始めた時刻）に合わせて、期限を書きかえる。
	if _, err := tx.Exec(ctx,
		`UPDATE invites SET expires_at = (SELECT xact_start FROM pg_stat_activity WHERE pid = $1) + $2::bigint * interval '1 microsecond' WHERE id = $3`,
		joinPid, offset.Microseconds(), inv.ID); err != nil {
		t.Fatalf("期限を書きかえられません: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case joinErr = <-done:
	case <-testwait.After():
		t.Fatalf("鍵を放したあとも、参加が見切り（合否ではない）まで終わりません")
	}
	return e, u, joinErr
}

// expires_at が参加の now() とちょうど同じ → 使えない（ErrUnusable）。行はできない。
func TestLkmJoinAtExactExpiry(t *testing.T) {
	e, u, err := lkmJoinAtExpiry(t, 0)
	if !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("期限ちょうどの参加の err = %v、ErrUnusable のはず（expires_at > now() なので、同じ時刻は使えない）", err)
	}
	if n := e.memberRows(t, u); n != 0 {
		t.Errorf("断られたのに workspace_members の行が %d 件できています", n)
	}
	if n := e.generalRows(t, u); n != 0 {
		t.Errorf("断られたのに全員のチャンネルの行が %d 件できています", n)
	}
}

// 対：expires_at が now() の 1 マイクロ秒先 → 使える。境目の向きを見分けるため。
func TestLkmJoinOneMicrosecondBeforeExpiry(t *testing.T) {
	e, u, err := lkmJoinAtExpiry(t, time.Microsecond)
	if err != nil {
		t.Fatalf("期限の 1 マイクロ秒前の参加の err = %v、成功のはず", err)
	}
	if n := e.memberRows(t, u); n != 1 {
		t.Errorf("workspace_members の行 = %d 件、ほしいのは 1", n)
	}
	if n := e.generalRows(t, u); n != 1 {
		t.Errorf("全員のチャンネルの行 = %d 件、ほしいのは 1", n)
	}
}

// 対：expires_at が now() の 1 マイクロ秒前 → 使えない。
func TestLkmJoinOneMicrosecondAfterExpiry(t *testing.T) {
	e, u, err := lkmJoinAtExpiry(t, -time.Microsecond)
	if !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("期限を 1 マイクロ秒すぎた参加の err = %v、ErrUnusable のはず", err)
	}
	if n := e.memberRows(t, u); n != 0 {
		t.Errorf("断られたのに workspace_members の行が %d 件できています", n)
	}
}
