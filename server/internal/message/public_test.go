package message

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/pirishiki/raisechat/server/internal/channel"
	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// パブリックチャンネル・削除されたチャンネルの読む・書く（機能定義書の F-11「読める人」「できないとき（会話）」、
// F-22・F-23・A-06・F-33、DB 設計書 5）のテスト。根拠は設計書だけ。
//
// service_test.go の tNewChat は、テストの都合で会話をプライベートに変えてある。
// このファイルのパブリックのテストは、pubNewChannel で自分でパブリックを作る。
// tOpen・tNewChat・tNewUser・tJoinWorkspace・tJoinConversation・tKey・tCount・tMsgCount・tLastSeq は、service_test.go のものを使う。
//
// 場面の番号（S04 など）は、テストの依頼で決めた番号。

// pubNewChannel は、ワークスペースに、誰も入っていないパブリックチャンネルを作る。
func pubNewChannel(t *testing.T, pool *pgxpool.Pool, wsID int64) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(),
		`INSERT INTO conversations (workspace_id, kind, name, is_private) VALUES ($1, 'channel', $2, false) RETURNING id`,
		wsID, "pub"+tKey()[:12]).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// pubNewMember は、ワークスペースの active なメンバーを 1 人作る（会話には入れない）。
func pubNewMember(t *testing.T, pool *pgxpool.Pool, wsID int64) int64 {
	t.Helper()
	u := tNewUser(t, pool)
	tJoinWorkspace(t, pool, wsID, u)
	return u
}

func pubWantErr(t *testing.T, label string, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Errorf("%s: err = %v、ほしいのは %v", label, err, want)
	}
}

// pubWantAllRead は、Latest・Before・After の 3 つが、同じ結果（want の誤り）になることを確かめる。
func pubWantAllReadErr(t *testing.T, label string, svc *Service, user, wsID, convID int64, want error) {
	t.Helper()
	ctx := context.Background()
	_, err := svc.Latest(ctx, user, wsID, convID)
	pubWantErr(t, label+"の Latest", err, want)
	_, err = svc.Before(ctx, user, wsID, convID, 10)
	pubWantErr(t, label+"の Before", err, want)
	_, err = svc.After(ctx, user, wsID, convID, 0)
	pubWantErr(t, label+"の After", err, want)
}

// S04：入っていないパブリックチャンネルは、ワークスペースのメンバーなら読める（Latest・Before・After）。
func TestPubReadWithoutJoining(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	conv := pubNewChannel(t, pool, c.wsID)
	tJoinConversation(t, pool, conv, c.ownerID)
	reader := pubNewMember(t, pool, c.wsID)

	for i := 1; i <= 3; i++ {
		if _, err := svc.Send(ctx, c.ownerID, c.wsID, conv, "m"+strconv.Itoa(i), tKey()); err != nil {
			t.Fatal(err)
		}
	}
	page, err := svc.Latest(ctx, reader, c.wsID, conv)
	if err != nil {
		t.Fatalf("入っていないメンバーの Latest: %v", err)
	}
	tWantRange(t, "Latest", page.Messages, 1, 3)
	page, err = svc.Before(ctx, reader, c.wsID, conv, 3)
	if err != nil {
		t.Fatalf("Before: %v", err)
	}
	tWantRange(t, "Before", page.Messages, 1, 2)
	page, err = svc.After(ctx, reader, c.wsID, conv, 1)
	if err != nil {
		t.Fatalf("After: %v", err)
	}
	tWantRange(t, "After", page.Messages, 2, 3)
}

// S15：入っていないパブリックに送ろうとすると ErrNotJoined。1 行も入らず、通し番号も進まない。
// 参加すると送れる。
func TestPubSendWithoutJoining(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	conv := pubNewChannel(t, pool, c.wsID)
	outsider := pubNewMember(t, pool, c.wsID)

	_, err := svc.Send(ctx, outsider, c.wsID, conv, "入れてください", tKey())
	pubWantErr(t, "入っていないパブリックへの送信", err, ErrNotJoined)
	if tMsgCount(t, pool, conv) != 0 || tLastSeq(t, pool, conv) != 0 {
		t.Errorf("断ったのに行・通し番号が動いた")
	}
	// オーナーでも、入っていなければ書けない。
	_, err = svc.Send(ctx, c.ownerID, c.wsID, conv, "オーナーも", tKey())
	pubWantErr(t, "入っていないオーナーの送信", err, ErrNotJoined)

	// 参加（入っている行ができる）と、送れる。
	tJoinConversation(t, pool, conv, outsider)
	sent, err := svc.Send(ctx, outsider, c.wsID, conv, "入りました", tKey())
	if err != nil || sent.Message.Seq != 1 {
		t.Errorf("参加後の送信 = %+v, %v", sent, err)
	}
}

// S14：入っていないプライベートは、読むのも書くのも ErrNotFound（オーナーでも）。入っていることを教えない（C-02・Q-63）。
func TestPubPrivateNotJoined(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool) // プライベート。オーナーが入っている
	member := pubNewMember(t, pool, c.wsID)
	if _, err := svc.Send(ctx, c.ownerID, c.wsID, c.convID, "中身", tKey()); err != nil {
		t.Fatal(err)
	}

	pubWantAllReadErr(t, "入っていないメンバー", svc, member, c.wsID, c.convID, ErrNotFound)
	_, err := svc.Send(ctx, member, c.wsID, c.convID, "入れない", tKey())
	pubWantErr(t, "入っていないメンバーの送信", err, ErrNotFound)

	// オーナーが抜けたあとは、オーナーも読めない・書けない。
	if _, err := pool.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, c.convID, c.ownerID); err != nil {
		t.Fatal(err)
	}
	pubWantAllReadErr(t, "入っていないオーナー", svc, c.ownerID, c.wsID, c.convID, ErrNotFound)
	_, err = svc.Send(ctx, c.ownerID, c.wsID, c.convID, "オーナーも入れない", tKey())
	pubWantErr(t, "入っていないオーナーの送信", err, ErrNotFound)
	if tMsgCount(t, pool, c.convID) != 1 {
		t.Errorf("断ったのに行が増えた")
	}
}

// パブリックでも、ワークスペースのメンバーでない人（別のワークスペースの人・いない人・やめた人）は、読めない・書けない。
func TestPubOutsiderOfWorkspace(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	other := tNewChat(t, ws, pool) // 別のワークスペースとオーナー
	conv := pubNewChannel(t, pool, c.wsID)
	left := pubNewMember(t, pool, c.wsID)
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, c.wsID, left); err != nil {
		t.Fatal(err)
	}

	for name, u := range map[string]int64{"別のワークスペースの人": other.ownerID, "どこにもいない人": tNewUser(t, pool), "やめた人": left} {
		pubWantAllReadErr(t, name, svc, u, c.wsID, conv, ErrNotFound)
		_, err := svc.Send(ctx, u, c.wsID, conv, "入れない", tKey())
		pubWantErr(t, name+"の送信", err, ErrNotFound)
	}
	// 別のワークスペースの番号で、パブリックを開く（番号を取り違えた）。
	_, err := svc.Latest(ctx, other.ownerID, other.wsID, conv)
	pubWantErr(t, "ワークスペースの番号違いの Latest", err, ErrNotFound)
	if tMsgCount(t, pool, conv) != 0 {
		t.Errorf("断ったのに行が増えた")
	}
}

// S27：削除されたチャンネルを読む・送る → ErrDeleted（今ワークスペースのメンバーである人に）。
// 入っていた人にも、入っていなかった人にも（プライベートの名前の代わりに、同じ文を返す）。
// ワークスペースのメンバーでない人には ErrNotFound。エラーの文は「このチャンネルは削除されました」。
func TestPubDeletedChannel(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)
	c := tNewChat(t, ws, pool)
	inside := pubNewMember(t, pool, c.wsID)
	notInside := pubNewMember(t, pool, c.wsID)
	outsider := tNewUser(t, pool)
	left := pubNewMember(t, pool, c.wsID)
	if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = 'left' WHERE workspace_id = $1 AND user_id = $2`, c.wsID, left); err != nil {
		t.Fatal(err)
	}

	pubConv := pubNewChannel(t, pool, c.wsID)
	for _, u := range []int64{c.ownerID, inside} {
		tJoinConversation(t, pool, pubConv, u)
	}
	privConv := c.convID // tNewChat のプライベート（オーナーが入っている）
	tJoinConversation(t, pool, privConv, inside)
	for _, conv := range []int64{pubConv, privConv} {
		if _, err := svc.Send(ctx, c.ownerID, c.wsID, conv, "消える", tKey()); err != nil {
			t.Fatal(err)
		}
	}

	for _, conv := range []int64{pubConv, privConv} {
		if _, err := chSvc.Delete(ctx, c.ownerID, c.wsID, conv); err != nil {
			t.Fatal(err)
		}
		if tMsgCount(t, pool, conv) != 0 {
			t.Fatalf("削除したのにメッセージが残っている")
		}
		for name, u := range map[string]int64{"オーナー": c.ownerID, "入っていた人": inside, "入っていなかった人": notInside} {
			pubWantAllReadErr(t, name, svc, u, c.wsID, conv, ErrDeleted)
			_, err := svc.Send(ctx, u, c.wsID, conv, "もう送れない", tKey())
			pubWantErr(t, name+"の送信", err, ErrDeleted)
		}
		for name, u := range map[string]int64{"メンバーでない人": outsider, "やめた人": left} {
			pubWantAllReadErr(t, name, svc, u, c.wsID, conv, ErrNotFound)
			_, err := svc.Send(ctx, u, c.wsID, conv, "送れない", tKey())
			pubWantErr(t, name+"の送信", err, ErrNotFound)
		}
		if tMsgCount(t, pool, conv) != 0 {
			t.Errorf("断ったのにメッセージが入った")
		}
	}
	if got := ErrDeleted.Error(); got != "このチャンネルは削除されました" {
		t.Errorf("ErrDeleted の文 = %q", got)
	}
}

// 削除されたチャンネルと、ない番号は、ErrDeleted と ErrNotFound で分かれる（F-11 の「できないとき（会話）」）。
func TestPubDeletedIsDifferentFromMissing(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	_, err := svc.Latest(ctx, c.ownerID, c.wsID, 0)
	pubWantErr(t, "ない番号", err, ErrNotFound)
	if errors.Is(err, ErrDeleted) {
		t.Errorf("ない番号が ErrDeleted になっている")
	}
}

// S22：送信し続ける間に削除する → 削除のあと messages は 0 行のまま。あとの送信は ErrDeleted。
// 送信が返すエラーは、nil か ErrDeleted だけ（「見つかりません」などに変わらない）。
func TestPubSendWhileDeleting(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)

	for round := 0; round < 6; round++ {
		c := tNewChat(t, ws, pool)
		conv := pubNewChannel(t, pool, c.wsID)
		senders := []int64{c.ownerID}
		tJoinConversation(t, pool, conv, c.ownerID)
		for i := 0; i < 2; i++ {
			u := pubNewMember(t, pool, c.wsID)
			tJoinConversation(t, pool, conv, u)
			senders = append(senders, u)
		}

		var wg sync.WaitGroup
		finalErrs := make([]error, len(senders))
		for i, u := range senders {
			wg.Add(1)
			go func() {
				defer wg.Done()
				deadline := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない。削除・抜けるで必ずエラーになって先に終わる）
				for time.Now().Before(deadline) {
					if _, err := svc.Send(ctx, u, c.wsID, conv, "送り続ける", tKey()); err != nil {
						finalErrs[i] = err
						return
					}
				}
			}()
		}
		// 何件か入ってから削除する。
		// 5 件入るまで待つ。見切り（合否ではない）を過ぎたら、待ちきれなかったと落とす（遅い CI で、入らないまま削除に進まないため）。
		giveUpAt := time.Now().Add(testwait.GiveUp)
		for tMsgCount(t, pool, conv) < 5 {
			if time.Now().After(giveUpAt) {
				t.Fatalf("%d 回目：見切り（合否ではない）の %v たっても 5 件入りません", round, testwait.GiveUp)
			}
			time.Sleep(2 * time.Millisecond)
		}
		if _, err := chSvc.Delete(ctx, c.ownerID, c.wsID, conv); err != nil {
			t.Fatalf("%d 回目：Delete: %v", round, err)
		}
		wg.Wait()

		for i, err := range finalErrs {
			if !errors.Is(err, ErrDeleted) {
				t.Errorf("%d 回目：送り手 %d の最後のエラー = %v、ErrDeleted のはず", round, i, err)
			}
		}
		if n := tMsgCount(t, pool, conv); n != 0 {
			t.Errorf("%d 回目：削除のあとメッセージが %d 行ある", round, n)
		}
		_, err := svc.Send(ctx, c.ownerID, c.wsID, conv, "削除のあと", tKey())
		pubWantErr(t, "削除のあとの送信", err, ErrDeleted)
		if n := tCount(t, pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1`, conv); n != 0 {
			t.Errorf("%d 回目：入っている行が %d 残っている", round, n)
		}
	}
}

// S23：送信し続ける間に Leave する → 抜けたあとにその人のメッセージが入らない。
// プライベートは ErrNotFound、パブリックは ErrNotJoined で断られる。
func TestPubSendWhileLeaving(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)

	for round := 0; round < 12; round++ {
		c := tNewChat(t, ws, pool)
		conv := c.convID // プライベート
		wantErr := ErrNotFound
		if round%2 == 1 {
			conv = pubNewChannel(t, pool, c.wsID)
			tJoinConversation(t, pool, conv, c.ownerID)
			wantErr = ErrNotJoined
		}
		sender := pubNewMember(t, pool, c.wsID)
		tJoinConversation(t, pool, conv, sender)

		var wg sync.WaitGroup
		var finalErr error
		wg.Add(1)
		go func() {
			defer wg.Done()
			deadline := time.Now().Add(testwait.GiveUp) // 見切り（合否ではない。削除・抜けるで必ずエラーになって先に終わる）
			for time.Now().Before(deadline) {
				if _, err := svc.Send(ctx, sender, c.wsID, conv, "送り続ける", tKey()); err != nil {
					finalErr = err
					return
				}
			}
		}()
		// 3 件入るまで待つ。見切り（合否ではない）を過ぎたら落とす。
		giveUpAt := time.Now().Add(testwait.GiveUp)
		for tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, conv, sender) < 3 {
			if time.Now().After(giveUpAt) {
				t.Fatalf("%d 回目：見切り（合否ではない）の %v たっても 3 件入りません", round, testwait.GiveUp)
			}
			time.Sleep(2 * time.Millisecond)
		}
		left, err := chSvc.Leave(ctx, sender, c.wsID, conv)
		if err != nil || !left {
			t.Fatalf("%d 回目：Leave = %v, %v", round, left, err)
		}
		// Leave が返ったあとに数える。ここまでに入った分は、抜ける前の送信。あとで増えたら、抜けたあとに入ったことになる。
		after := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, conv, sender)
		wg.Wait()
		final := tCount(t, pool, `SELECT count(*) FROM messages WHERE conversation_id = $1 AND user_id = $2`, conv, sender)
		if final != after {
			t.Errorf("%d 回目：抜けたあとに %d 件入った", round, final-after)
		}
		if !errors.Is(finalErr, wantErr) {
			t.Errorf("%d 回目：最後のエラー = %v、%v のはず", round, finalErr, wantErr)
		}
		// 通し番号は、飛ばず・重ならず、1 から続いている。
		n := tMsgCount(t, pool, conv)
		if got := tLastSeq(t, pool, conv); got != int64(n) {
			t.Errorf("%d 回目：last_seq = %d、行は %d", round, got, n)
		}
	}
}

// Q-62：パブリックの Readers は、入っていないメンバーも含む（やめた人・キックされた人・別のワークスペースの人は除く）。
// プライベートは入っているメンバーだけ。削除したあとは空。
func TestPubReaders(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	chSvc := channel.NewService(pool)
	c := tNewChat(t, ws, pool)
	conv := pubNewChannel(t, pool, c.wsID)
	tJoinConversation(t, pool, conv, c.ownerID)
	notJoined := pubNewMember(t, pool, c.wsID)
	left := pubNewMember(t, pool, c.wsID)
	kicked := pubNewMember(t, pool, c.wsID)
	for u, st := range map[int64]string{left: "left", kicked: "kicked"} {
		if _, err := pool.Exec(ctx, `UPDATE workspace_members SET status = $3 WHERE workspace_id = $1 AND user_id = $2`, c.wsID, u, st); err != nil {
			t.Fatal(err)
		}
	}
	tNewUser(t, pool) // どこにも入っていない人

	tWantReaders(t, "パブリック", tReaders(t, svc, conv), c.ownerID, notJoined)
	tWantReaders(t, "プライベート", tReaders(t, svc, c.convID), c.ownerID)

	if _, err := chSvc.Delete(ctx, c.ownerID, c.wsID, conv); err != nil {
		t.Fatal(err)
	}
	tWantReaders(t, "削除したあと", tReaders(t, svc, conv))
}
