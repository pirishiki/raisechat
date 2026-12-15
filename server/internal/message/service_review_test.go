package message

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PR 前のレビューで足したテスト。

// tTxPid は、tx のつなぎの pid。鍵をかけた tx（holder）の pid として、tBlockedBy に渡す。
func tTxPid(t *testing.T, tx pgx.Tx) int {
	t.Helper()
	var pid int
	if err := tx.QueryRow(context.Background(), `SELECT pg_backend_pid()`).Scan(&pid); err != nil {
		t.Fatal(err)
	}
	return pid
}

// tBlockedBy は、holderPid の tx がかけた鍵に、つながって待っていて、いまの文が like に合うものの数。
// DB 全体で数えると、同時に走るほかのパッケージのテストの鍵待ちを拾って揺れるため、pg_blocking_pids でたどれるものだけを数える。
func tBlockedBy(t *testing.T, pool *pgxpool.Pool, holderPid int, like string) int {
	t.Helper()
	return tCount(t, pool, `
		WITH RECURSIVE chain(pid) AS (
			SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY(pg_blocking_pids(a.pid))
			UNION
			SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid))
		) SELECT count(*) FROM chain c JOIN pg_stat_activity a ON a.pid = c.pid
		  WHERE a.query LIKE $2`, holderPid, like)
}

// rvwGiveUp は、待ちの見切り（合否には使わない。壊れたときにテストが止まりつづけないためだけ）。
const rvwGiveUp = 60 * time.Second

// rvwNoWait は、holderPid の tx が鍵を持つ間に run を流し、その鍵を待たずに終わることを確かめて、返ったエラーを返す。
// 合否は時間で決めない（Q-268。CI で遅くなっても、正しい作りが落ちないように）。
// 終わるまで、その tx に止められているつなぎ（pg_blocking_pids でたどれるもの）を見つづけ、1 つでも見えたら落とす。
// httpapi の lkmNoWait と同じ考え方（message パッケージは httpapi の道具を使えないので、ここに持つ）。
func rvwNoWait(t *testing.T, pool *pgxpool.Pool, holderPid int, label string, run func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- run() }()
	giveUp := time.After(rvwGiveUp)
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			return err
		case <-tick.C:
			if n := tBlockedBy(t, pool, holderPid, "%"); n > 0 {
				t.Fatalf("%s: 呼び出しが鍵を待っています（待ち %d）", label, n)
			}
		case <-giveUp:
			t.Fatalf("%s: 見切り（合否ではない）の %v たっても終わりません（鍵の待ちは見えないので、別の理由で止まっている）", label, rvwGiveUp)
			return nil
		}
	}
}

// 送信が会話の鍵を待っている間に、会話から外された人の送信は、入らない（C-08）。
//
// 同時に走らせて運に任せる形ではなく、順番を決めて確かめる：
//  1. 外す側が、会話の行に鍵をかける。
//  2. 送信を始める。送信は、鍵の手前の軽い確かめ（まだ入っている）を通り、鍵を待って止まる。
//  3. 送信が本当に鍵を待っていることを、DB の「今待っているもの」の一覧で確かめる。
//  4. 外す側が、会話から外して確定する。
//  5. 送信は、鍵を取ったあとの確かめで「入っていない」と分かり、断られる。
//
// 鍵を取ったあとの確かめがないと、5 で入ってしまう。
func TestSendWaitingForLockIsRejectedAfterRemoval(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx, cancel := context.WithTimeout(context.Background(), rvwGiveUp)
	defer cancel()
	c := tNewChat(t, ws, pool)
	u := tAddMember(t, pool, c)
	tSend(t, svc, c, u, "外される前の発言")
	before := tLastSeq(t, pool, c.convID)

	// 1. 外す側が鍵をかける。
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, c.convID); err != nil {
		t.Fatal(err)
	}

	// 2. 送信を始める。
	done := make(chan error, 1)
	go func() {
		_, err := svc.Send(ctx, u, c.wsID, c.convID, "外されたあとに届く発言", tKey())
		done <- err
	}()

	// 3. 送信が、会話の通し番号を進める文で、鍵を待つまで待つ。
	holderPid := tTxPid(t, tx)
	waiting := false
	giveUpAt := time.Now().Add(rvwGiveUp) // 見切り（合否ではない）
	for !waiting && time.Now().Before(giveUpAt) {
		select {
		case err := <-done:
			t.Fatalf("送信が、鍵を待たずに終わった: err = %v", err)
		default:
		}
		n := tBlockedBy(t, pool, holderPid, `UPDATE conversations SET last_seq%`)
		if n > 0 {
			waiting = true
		} else {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if !waiting {
		t.Fatal("送信が鍵を待つ状態に、見切り（合否ではない）の 60 秒たってもならなかった")
	}

	// 4. 外して確定する。
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, c.convID, u); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	// 5. 送信は断られ、行も通し番号も増えない。
	if err := <-done; !errors.Is(err, ErrNotFound) {
		t.Fatalf("外されたあとに鍵を取れた送信: err = %v、ほしいのは ErrNotFound", err)
	}
	if got := tLastSeq(t, pool, c.convID); got != before {
		t.Errorf("last_seq = %d、%d のままのはず", got, before)
	}
	if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2 AND seq > $3`, c.convID, u, before); n != 0 {
		t.Errorf("外されたあとのメッセージが %d 件入った", n)
	}
}

// 前後の空白の取り方は、画面（web/src/lib/messageDrafts.ts の cleanBody）と同じ文字の集まりにする。
// 違うと、サーバーには同じ本文なのに、画面が別の送信と見て別の合言葉を付け、同じメッセージが 2 つできることがある。
// 同じ文字の一覧を、画面側は messageDrafts.test.ts で確かめている。
func TestCleanBodyWhitespaceSet(t *testing.T) {
	// 取る文字（Unicode の White_Space）。
	trimmed := []rune{0x0009, 0x000A, 0x000B, 0x000C, 0x000D, 0x0020, 0x0085, 0x00A0, 0x1680, 0x2000, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000}
	for _, code := range trimmed {
		raw := string(code) + "本文" + string(code)
		if got := CleanBody(raw); got != "本文" {
			t.Errorf("U+%04X は前後から取るはず: %q", code, got)
		}
	}
	// 取らない文字（空白に見えるが、White_Space ではない）。
	kept := []rune{0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF}
	for _, code := range kept {
		raw := string(code) + "本文" + string(code)
		if got := CleanBody(raw); got != raw {
			t.Errorf("U+%04X は取らないはず: %q", code, got)
		}
	}
	// 改行の書き方は LF にそろえる（CR だけのものも）。
	if got := CleanBody("1 行目\r\n2 行目\r3 行目"); got != "1 行目\n2 行目\n3 行目" {
		t.Errorf("改行のそろえ方: %q", got)
	}
}

// 入っていない人の送信は、会話の行に鍵をかけない（鍵の手前で断る）。
// 会話の番号を当てただけの人が、送信を繰り返して、その会話の本当の送信を待たせられないようにする。
func TestSendByOutsiderDoesNotWaitForConversationLock(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx, cancel := context.WithTimeout(context.Background(), rvwGiveUp)
	defer cancel()
	c := tNewChat(t, ws, pool)
	outsider := tNewUser(t, pool)

	// 会話の行に鍵をかけたままにする。
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE`, c.convID); err != nil {
		t.Fatal(err)
	}

	// 鍵を待つ作りなら、呼び出しが tx に止められているのが見えて、rvwNoWait が落とす（時間では決めない）。
	err = rvwNoWait(t, pool, tTxPid(t, tx), "入っていない人の送信", func() error {
		_, err := svc.Send(ctx, outsider, c.wsID, c.convID, "よその人の発言", tKey())
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v、ほしいのは（鍵を待たずに返る）ErrNotFound", err)
	}
}

// 送信の途中でキックが確定しても、キックされたあとの発言は入らない（Q-34）。
//
// 順番を決めて確かめる：
//  1. キックする側が、メンバーの行の status を kicked に書き換える（まだ確定しない）。
//  2. 送信を始める。送信は、鍵の手前の軽い確かめ（まだ active と読める）を通り、メンバーの行の鍵を待って止まる。
//  3. 送信が本当に鍵を待っていることを確かめる。
//  4. キックを確定する。
//  5. 送信は、鍵を取ったあとに kicked と読めて、断られる。
//
// メンバーの行に鍵をかけない作りだと、2 で止まらずに入ってしまう（3 の確かめで落ちる）。
func TestSendWaitsForKickAndIsRejected(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx, cancel := context.WithTimeout(context.Background(), rvwGiveUp)
	defer cancel()
	c := tNewChat(t, ws, pool)
	u := tAddMember(t, pool, c)
	before := tLastSeq(t, pool, c.convID)

	// 1. キックを始める（確定しない）。
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, c.wsID, u); err != nil {
		t.Fatal(err)
	}

	// 2. 送信を始める。
	done := make(chan error, 1)
	go func() {
		_, err := svc.Send(ctx, u, c.wsID, c.convID, "キックと同時の発言", tKey())
		done <- err
	}()

	// 3. 送信が、メンバーの行の鍵を待つまで待つ。
	holderPid := tTxPid(t, tx)
	waiting := false
	giveUpAt := time.Now().Add(rvwGiveUp) // 見切り（合否ではない）
	for !waiting && time.Now().Before(giveUpAt) {
		select {
		case err := <-done:
			t.Fatalf("送信が、キックの確定を待たずに終わった: err = %v", err)
		default:
		}
		n := tBlockedBy(t, pool, holderPid, `SELECT %FROM workspace_members%`) // 読む文の言い回しは membership が持つ（列の並びに縛られない）
		if n > 0 {
			waiting = true
		} else {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if !waiting {
		t.Fatal("送信が鍵を待つ状態に、見切り（合否ではない）の 60 秒たってもならなかった")
	}

	// 4. キックを確定する。
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	// 5. 送信は断られ、行も通し番号も増えない。
	if err := <-done; !errors.Is(err, ErrNotFound) {
		t.Fatalf("キックのあとに確定した送信: err = %v、ほしいのは ErrNotFound", err)
	}
	if got := tLastSeq(t, pool, c.convID); got != before {
		t.Errorf("last_seq = %d、%d のままのはず", got, before)
	}
	if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, c.convID, u); n != 0 {
		t.Errorf("キックされた人のメッセージが %d 件入った", n)
	}
}

// キックが取り消されたときは、待っていた送信は、そのまま入る（Q-34 の逆の側）。
// 「待ったあとは、いつも断る」という作りの間違いを見つける。
func TestSendGoesThroughWhenKickIsRolledBack(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx, cancel := context.WithTimeout(context.Background(), rvwGiveUp)
	defer cancel()
	c := tNewChat(t, ws, pool)
	u := tAddMember(t, pool, c)

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `UPDATE workspace_members SET status = 'kicked' WHERE workspace_id = $1 AND user_id = $2`, c.wsID, u); err != nil {
		t.Fatal(err)
	}

	type result struct {
		sent Sent
		err  error
	}
	done := make(chan result, 1)
	go func() {
		sent, err := svc.Send(ctx, u, c.wsID, c.convID, "キックが取り消されたあとに入る発言", tKey())
		done <- result{sent, err}
	}()

	holderPid := tTxPid(t, tx)
	waiting := false
	giveUpAt := time.Now().Add(rvwGiveUp) // 見切り（合否ではない）
	for !waiting && time.Now().Before(giveUpAt) {
		select {
		case r := <-done:
			t.Fatalf("送信が、キックの結果を待たずに終わった: err = %v", r.err)
		default:
		}
		n := tBlockedBy(t, pool, holderPid, `SELECT %FROM workspace_members%`) // 読む文の言い回しは membership が持つ（列の並びに縛られない）
		if n > 0 {
			waiting = true
		} else {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if !waiting {
		t.Fatal("送信が鍵を待つ状態に、見切り（合否ではない）の 60 秒たってもならなかった")
	}

	// キックを取り消す。
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}

	r := <-done
	if r.err != nil {
		t.Fatalf("キックが取り消されたのに、送信が断られた: %v", r.err)
	}
	if n := tCount(t, pool, `SELECT count(*) FROM messages WHERE id = $1 AND conversation_id = $2`, r.sent.Message.ID, c.convID); n != 1 {
		t.Errorf("メッセージが入っていない（%d 件）", n)
	}
}

// 送信がメンバーの行にかける鍵は、「読んでいる間は変えさせない」鍵（何人でも同時に持てる）であること。
// 「自分だけが持てる」鍵（FOR UPDATE）にすると、同じ人の送信どうし・ほかの読む処理が、ここで待ち合うようになる。
// 外から同じ種類の鍵を持ったままにして、送信が待たずに終わることで確かめる。
func TestSendDoesNotWaitForSharedMemberLock(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx, cancel := context.WithTimeout(context.Background(), rvwGiveUp)
	defer cancel()
	c := tNewChat(t, ws, pool)
	u := tAddMember(t, pool, c)

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE`, c.wsID, u); err != nil {
		t.Fatal(err)
	}

	// 待つ作りなら、呼び出しが tx に止められているのが見えて、rvwNoWait が落とす（時間では決めない）。
	err = rvwNoWait(t, pool, tTxPid(t, tx), "共有の鍵があるときの送信", func() error {
		_, err := svc.Send(ctx, u, c.wsID, c.convID, "ほかの人が鍵を持っていても入る発言", tKey())
		return err
	})
	if err != nil {
		t.Fatalf("同じ種類の鍵を待ってしまった: %v", err)
	}
}
