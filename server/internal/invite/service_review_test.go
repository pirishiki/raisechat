package invite_test

import (
	"context"
	"errors"
	"github.com/pirishiki/raisechat/server/internal/db"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pirishiki/raisechat/server/internal/sqlwatch"
	"github.com/pirishiki/raisechat/server/internal/testwait"

	"github.com/pirishiki/raisechat/server/internal/invite"
	"github.com/pirishiki/raisechat/server/internal/message"
	"github.com/pirishiki/raisechat/server/internal/testdb"
)

// PR 前のレビューで足したテスト。「同時に届いたとき」を、運に頼らずに確かめるものが中心。
//
// TestScene19RevokeAndJoinRace（無効と参加を一斉に始める）は、どちらが先になるかが運で決まるので、
// 「参加が先」「無効が先」のどちらか片方しか通らない回がある。ここでは、片方を途中で止めて、
// もう片方が「待っている」ことを DB に聞いてから進めるので、両方の順番を必ず通る。

// lockSvc は、名前を付けたつなぎ（application_name）だけを使う Service を作る。
// DB の「今動いている問い合わせ」の表（pg_stat_activity）から、このテストの問い合わせだけを探すため
// （ほかのパッケージのテストが、同じ DB を同時に使っている）。
func lockSvc(t *testing.T) (*invite.Service, string) {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	app := "invite-lock-" + randHex(t, 6)
	cfg.ConnConfig.RuntimeParams["application_name"] = app
	sqlwatch.Attach(cfg) // テストが自分で作るつなぎにも、② の見張りを付ける（Q-273）
	db.UseLeaveGrace(cfg)
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return invite.NewService(pool), app
}

// waitLocked は、app のつなぎが、鍵を待って止まるまで待つ。
func waitLocked(t *testing.T, pool *pgxpool.Pool, app string) {
	t.Helper()
	deadline := time.Now().Add(testwait.GiveUp)
	for time.Now().Before(deadline) {
		n := count(t, pool,
			`SELECT count(*) FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'`, app)
		if n > 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("鍵を待つはずの処理が、待つ状態にならない")
}

// stillRunning は、処理がまだ終わっていない（待っている）ことを確かめる。
func stillRunning(t *testing.T, done <-chan error) {
	t.Helper()
	select {
	case err := <-done:
		t.Fatalf("待つはずの処理が、待たずに終わった（err = %v）", err)
	default:
	}
}

// finish は、処理の終わりを待って、その結果を返す。終わらなければ失敗にする。
func finish(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-testwait.After():
		t.Fatal("鍵が外れたのに、処理が終わらない")
		return nil
	}
}

// 場面 19（無効が先）：無効にする処理が確定する前に届いた「参加する」は、確定を待ち、無効と読んで断る。行は入らない。
func TestReviewJoinWaitsForRevokeThenRefused(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	svc, app := lockSvc(t)

	// 無効にする処理を、確定の手前で止める。
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE invites SET revoked_at = now() WHERE id = $1`, inv.ID); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := svc.Join(ctx, u, inv.Token)
		done <- err
	}()
	waitLocked(t, e.pool, app)
	stillRunning(t, done)

	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := finish(t, done); !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("無効が確定したあとの Join の err = %v、ErrUnusable のはず", err)
	}
	if m, c := e.memberRows(t, u), e.generalRows(t, u); m != 0 || c != 0 {
		t.Errorf("断ったのに行がある（workspace_members = %d・conversation_members = %d）", m, c)
	}
}

// 場面 19（無効をやめた）：無効にする処理が取り消されたら、待っていた「参加する」は、使えると読んで入る。
func TestReviewJoinWaitsForRevokeThenJoinsOnRollback(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	svc, app := lockSvc(t)

	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE invites SET revoked_at = now() WHERE id = $1`, inv.ID); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := svc.Join(ctx, u, inv.Token)
		done <- err
	}()
	waitLocked(t, e.pool, app)
	stillRunning(t, done)

	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if err := finish(t, done); err != nil {
		t.Errorf("無効が取り消されたあとの Join の err = %v、成功のはず", err)
	}
	if m, c := e.memberRows(t, u), e.generalRows(t, u); m != 1 || c != 1 {
		t.Errorf("入ったのに行が 1 つずつでない（workspace_members = %d・conversation_members = %d）", m, c)
	}
}

// 場面 19（参加が先）：参加の途中の人がいる間、無効にする処理は待つ。参加が確定したら無効になり、入った人は入ったまま。
func TestReviewRevokeWaitsForJoin(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	svc, app := lockSvc(t)

	// 参加する処理を、確定の手前で止める（Join と同じ鍵・同じ行を、手で入れる）。
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM invites i WHERE i.id = $1 FOR SHARE OF i`, inv.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, u); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2)`, e.general, u); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() { done <- svc.Revoke(ctx, e.owner, e.wid, inv.ID) }()
	waitLocked(t, e.pool, app)
	stillRunning(t, done)

	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := finish(t, done); err != nil {
		t.Errorf("参加が確定したあとの Revoke の err = %v、成功のはず", err)
	}
	if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE id = $1 AND revoked_at IS NOT NULL`, inv.ID); n != 1 {
		t.Errorf("Revoke のあと、リンクが無効になっていない")
	}
	if m, c := e.memberRows(t, u), e.generalRows(t, u); m != 1 || c != 1 {
		t.Errorf("先に入った人の行が 1 つずつでない（workspace_members = %d・conversation_members = %d）", m, c)
	}
}

// 鍵の種類（DB 設計書の 5）：参加の途中の人がいても、「作る」「無効にする」は、ワークスペースの行では待たない。
// 参加する処理は、メンバーの行を入れるときに、DB が自動でワークスペースの行に軽い鍵をかける。
// 「作る」の鍵を FOR UPDATE にすると、この軽い鍵とぶつかって待つことになり、無効・参加・作るが
// お互いを待って止まる組み合わせ（デッドロック）ができる。FOR NO KEY UPDATE なら、ぶつからない。
func TestReviewCreateDoesNotWaitForJoiningMember(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)

	bg := context.Background()
	tx, err := e.pool.Begin(bg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(bg) }()
	if _, err := tx.Exec(bg,
		`INSERT INTO workspace_members (workspace_id, user_id, status) VALUES ($1, $2, 'active')`, e.wid, u); err != nil {
		t.Fatal(err)
	}

	// 待ってしまったら、見切り（合否ではない）で打ち切って失敗にする。
	ctx, cancel := context.WithTimeout(bg, testwait.GiveUp)
	defer cancel()
	if _, err := e.svc.CreateAfter(ctx, e.owner, e.wid, newKey(t), another); err != nil {
		t.Errorf("参加の途中の人がいる間の Create の err = %v、待たずに成功のはず", err)
	}
	if err := e.svc.Revoke(ctx, e.owner, e.wid, inv.ID); err != nil {
		t.Errorf("参加の途中の人がいる間の Revoke の err = %v、待たずに成功のはず", err)
	}
}

// 作る・無効にする・参加する・メッセージを送るを、同じワークスペースに一斉に送っても、
// お互いを待って止まること（デッドロック：DB のエラー 40P01）が起きない。
func TestReviewNoDeadlockUnderMixedLoad(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	msg := message.NewService(e.pool)

	const rounds = 15
	const joiners = 6
	for round := 0; round < rounds; round++ {
		// 前の回のリンクを片づける（使えるリンクは 10 個まで）。
		exec(t, e.pool, `UPDATE invites SET revoked_at = now() WHERE workspace_id = $1 AND revoked_at IS NULL`, e.wid)
		a, b := e.mustCreate(t), e.mustCreate(t)
		tokens := []string{a.Token, b.Token}
		users := make([]int64, joiners)
		for i := range users {
			users[i] = newUser(t, e.pool)
		}
		// 合言葉は、先に作っておく（一斉に動かす処理の中では、テストを止める関数を呼ばない）。
		keys := make([]string, 6)
		for i := range keys {
			keys[i] = newKey(t)
		}

		var mu sync.Mutex
		var errs []error
		note := func(err error) {
			if err == nil {
				return
			}
			mu.Lock()
			errs = append(errs, err)
			mu.Unlock()
		}
		// 0〜5：参加（2 つのリンクに分かれて）。6〜8：作る。9・10：無効にする。11〜13：メッセージを送る。
		startTogether(joiners+8, func(i int) {
			switch {
			case i < joiners:
				_, err := e.svc.Join(ctx, users[i], tokens[i%2])
				note(err)
			case i < joiners+3:
				_, err := e.svc.CreateAfter(ctx, e.owner, e.wid, keys[i-joiners], another)
				note(err)
			case i < joiners+5:
				note(e.svc.Revoke(ctx, e.owner, e.wid, []int64{a.ID, b.ID}[i-joiners-3]))
			default:
				_, err := msg.Send(ctx, e.owner, e.wid, e.general, "同時に送るテスト", keys[i-joiners-5+3])
				note(err)
			}
		})

		for _, err := range errs {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "40P01" {
				t.Fatalf("%d 回目：デッドロックが起きた: %v", round, err)
			}
			// 無効にされたリンクでの参加が断られるのは、正しい動き。それ以外の失敗は、あってはならない。
			if !errors.Is(err, invite.ErrUnusable) {
				t.Errorf("%d 回目：思っていない失敗: %v", round, err)
			}
		}
		// 半分の状態がない：ワークスペースに入った人は、必ず全員のチャンネルにも入っている。
		for _, u := range users {
			if m, c := e.memberRows(t, u), e.generalRows(t, u); m != c {
				t.Errorf("%d 回目：workspace_members = %d・conversation_members = %d（そろっていない）", round, m, c)
			}
		}
	}
}

// 場面 15：同じ人の同じ合言葉が、2 つのワークスペース宛てに同時に届いても、できるリンクは 1 つ。
// もう片方は ErrClientKeyUsed（ワークスペースの行の鍵は別々なので、DB の重なり禁止が止める）。
func TestReviewSameKeyToTwoWorkspacesAtOnce(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	other := e.newWorkspaceOf(t, e.owner)
	wids := []int64{e.wid, other}

	for round := 0; round < 20; round++ {
		key := newKey(t)
		errs := make([]error, 2)
		startTogether(2, func(i int) {
			_, errs[i] = e.svc.Create(ctx, e.owner, wids[i], key)
		})

		ok, used := 0, 0
		for i, err := range errs {
			switch {
			case err == nil:
				ok++
			case errors.Is(err, invite.ErrClientKeyUsed):
				used++
			default:
				t.Errorf("%d 回目：ワークスペース %d 宛ての err = %v", round, i, err)
			}
		}
		if ok != 1 || used != 1 {
			t.Errorf("%d 回目：成功 %d・ErrClientKeyUsed %d、ほしいのは 1 つずつ", round, ok, used)
		}
		if n := count(t, e.pool, `SELECT count(*) FROM invites WHERE created_by = $1 AND client_key = $2`, e.owner, key); n != 1 {
			t.Errorf("%d 回目：同じ合言葉のリンク = %d 個、ほしいのは 1 個", round, n)
		}
		// 次の回のために、上限（10 個）に届かないよう片づける。
		exec(t, e.pool, `UPDATE invites SET revoked_at = now() WHERE created_by = $1 AND client_key = $2`, e.owner, key)
	}
}

// 場面 18（やめた人）：やめた人の「参加する」が同時に 20 本届いても、入り直すのは 1 回。行は 1 つずつ。
func TestReviewConcurrentRejoinOfLeftUser(t *testing.T) {
	e := newEnv(t)
	inv := e.mustCreate(t)
	u := newUser(t, e.pool)
	e.mustJoin(t, u, inv.Token)
	exec(t, e.pool, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)

	const n = 20
	results := make([]invite.Joined, n)
	errs := make([]error, n)
	startTogether(n, func(i int) {
		results[i], errs[i] = e.svc.Join(context.Background(), u, inv.Token)
	})

	fresh := 0
	for i := 0; i < n; i++ {
		if errs[i] != nil {
			t.Errorf("%d 本目の Join の err = %v、成功のはず", i, errs[i])
			continue
		}
		if !results[i].AlreadyMember {
			fresh++
		}
	}
	if fresh != 1 {
		t.Errorf("入り直した Join = %d 本、ほしいのは 1 本", fresh)
	}
	if s := e.status(t, u); s != "active" {
		t.Errorf("status = %q、active のはず", s)
	}
	if m, c := e.memberRows(t, u), e.generalRows(t, u); m != 1 || c != 1 {
		t.Errorf("行が 1 つずつでない（workspace_members = %d・conversation_members = %d）", m, c)
	}
}

// 場面 13：キックされた日時が空のキック（普通は起きない）は、いつキックされたか分からないので、どのリンクでも入れない。
func TestReviewKickedWithoutDateCannotJoin(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	u := newUser(t, e.pool)
	e.mustJoin(t, u, e.mustCreate(t).Token)
	exec(t, e.pool, `UPDATE workspace_members SET status = 'kicked', kicked_at = NULL WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)

	// キックのあとに作ったリンクでも、入れない。
	fresh := e.mustCreate(t)
	if _, err := e.svc.Preview(ctx, u, fresh.Token); !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("Preview の err = %v、ErrUnusable のはず", err)
	}
	if _, err := e.svc.Join(ctx, u, fresh.Token); !errors.Is(err, invite.ErrUnusable) {
		t.Errorf("Join の err = %v、ErrUnusable のはず", err)
	}
	if s := e.status(t, u); s != "kicked" {
		t.Errorf("status = %q、kicked のまま", s)
	}
	if c := e.generalRows(t, u); c != 0 {
		t.Errorf("断ったのに、全員のチャンネルに入っている")
	}
}

// 場面 13・14（Q-07）：キックの日時を比べるのは、今キックされた状態の人だけ。
// キックされたあと、新しいリンクで入り直し、そのあと自分でやめた人は、「やめた人」なので、
// キックより前に作られたリンクでも入れる（キックされた日時は行に残っているが、もう比べない）。
func TestReviewLeftAfterRejoinCanUsePreKickInvite(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	old := e.mustCreate(t)
	u := newUser(t, e.pool)
	e.mustJoin(t, u, old.Token)

	// キックする（日時は、古いリンクの 1 時間あと）。
	exec(t, e.pool,
		`UPDATE workspace_members SET status = 'kicked',
		        kicked_at = (SELECT created_at + interval '1 hour' FROM invites WHERE id = $3)
		  WHERE workspace_id = $1 AND user_id = $2`, e.wid, u, old.ID)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)
	if _, err := e.svc.Join(ctx, u, old.Token); !errors.Is(err, invite.ErrUnusable) {
		t.Fatalf("キックされた状態で、キックより前のリンクの Join の err = %v、ErrUnusable のはず", err)
	}

	// キックよりあとのリンクで入り直す。
	fresh := e.mustCreate(t)
	exec(t, e.pool,
		`UPDATE invites SET created_at = (SELECT created_at + interval '2 hours' FROM invites WHERE id = $2) WHERE id = $1`,
		fresh.ID, old.ID)
	e.mustJoin(t, u, fresh.Token)
	if n := count(t, e.pool,
		`SELECT count(*) FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND kicked_at IS NOT NULL`, e.wid, u); n != 1 {
		t.Errorf("入り直したあと、キックされた日時が消えている（消さない決まり）")
	}

	// 自分でやめる。
	exec(t, e.pool, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, e.wid, u)
	exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)

	p, err := e.svc.Preview(ctx, u, old.Token)
	if err != nil || p.Status != invite.StatusJoinable {
		t.Fatalf("やめた人の、キックより前のリンクの Preview = %+v, %v、joinable のはず", p, err)
	}
	j := e.mustJoin(t, u, old.Token)
	if j.AlreadyMember {
		t.Errorf("入り直しが AlreadyMember になっている")
	}
	if s := e.status(t, u); s != "active" {
		t.Errorf("status = %q、active のはず", s)
	}
	if c := e.generalRows(t, u); c != 1 {
		t.Errorf("全員のチャンネルの行 = %d、ほしいのは 1", c)
	}
}

// 場面 12（Q-46 の裏）：使えないリンクで入れるのは、今入っている人だけ。
// やめた人・キックされた人は、無効・期限切れのリンクでは入れず、行も変わらない。
func TestReviewDeadInviteDoesNotReviveLeftOrKicked(t *testing.T) {
	for _, status := range []string{"left", "kicked"} {
		for _, dead := range []string{"無効", "期限切れ"} {
			t.Run(status+"・"+dead, func(t *testing.T) {
				e := newEnv(t)
				ctx := context.Background()
				inv := e.mustCreate(t)
				u := newUser(t, e.pool)
				e.mustJoin(t, u, inv.Token)
				// キックの日時は、リンクより前にする（リンクが使えるなら入れる人。使えないから入れない、を確かめる）。
				exec(t, e.pool,
					`UPDATE workspace_members
					    SET status = $3, kicked_at = CASE WHEN $3 = 'kicked' THEN now() - interval '30 days' END
					  WHERE workspace_id = $1 AND user_id = $2`, e.wid, u, status)
				exec(t, e.pool, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.general, u)
				if dead == "無効" {
					e.revokeInDB(t, inv.ID)
				} else {
					e.expire(t, inv.ID)
				}

				if _, err := e.svc.Preview(ctx, u, inv.Token); !errors.Is(err, invite.ErrUnusable) {
					t.Errorf("Preview の err = %v、ErrUnusable のはず", err)
				}
				if _, err := e.svc.Join(ctx, u, inv.Token); !errors.Is(err, invite.ErrUnusable) {
					t.Errorf("Join の err = %v、ErrUnusable のはず", err)
				}
				if s := e.status(t, u); s != status {
					t.Errorf("status = %q、%q のまま", s, status)
				}
				if c := e.generalRows(t, u); c != 0 {
					t.Errorf("断ったのに、全員のチャンネルに入っている")
				}
			})
		}
	}
}
