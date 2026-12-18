package message

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// L-65 の PR-1 の場面 S-01〜S-10（送信。DB 設計書 5.3）。根拠は設計書だけ：
//   5 章の「送信と、チャンネルから抜ける・外すが同時」「鍵を持つ間の往復（Q-390・Q-391）」、3 章 conversation_members の読み方、5.3 の表。
// 製品のコード（service.go）の今の作りには合わせていない：作る前は、往復の数・SQL の形のテストが落ちるのが正しい。
// S-04（同じ合言葉の 2 回目で前のものを返す）は前からのテスト（service_test.go など）で確かめているので、ここには作らない。
// edOpen・edNewWorld・edHolder・tKey・tCount・tLastSeq・tMsgCount・edLastChange・l65* は、同じパッケージの既存のもの。

// S-01：チャンネルに本文だけを送る（メンション・返信・添付なし）。
// 会話の行の UPDATE（通し番号を進める）のあと、確定までの往復は 2（INSERT・確定）。
// 送信全体の往復は 8（入り口の確かめ・始め・名前と DM の相手・鍵を頼める種類のまとまりかの確かめ・メンバーの行・UPDATE・INSERT・確定。
// 札の確かめは受け口の分なので数えない。「鍵を頼める種類か」は部品 membership の守り（Q-271）で、会話の行の鍵の前。L-65 では変えない）。
func TestL65_S01_SendBodyOnlyRoundTrips(t *testing.T) {
	_, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	sent, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "本文だけ", tKey())
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	if sent.Replayed {
		t.Fatal("新しい合言葉なのに Replayed が true")
	}
	l65WantAfterUpdate(t, "S-01", tr, 2, true)
	if all := tr.snapshot(); len(all) != 8 {
		t.Errorf("S-01: 送信全体の往復 = %d、8 のはず（入り口の確かめ・始め・名前と DM の相手・鍵を頼める種類かの確かめ・メンバーの行・UPDATE・INSERT・確定）。送られた文：%s", len(all), l65Show(all))
	}
	// 確定までの 2 つは、INSERT（メッセージ）→ 確定の順。
	if n, sqls, ok := tr.afterConvUpdate(); ok && n == 2 && len(sqls) >= 2 {
		if got := l65Norm(sqls[len(sqls)-2]); !strings.HasPrefix(got, "insert into messages") {
			t.Errorf("S-01: 確定の前の文 = %q、メッセージを入れる INSERT のはず", got)
		}
	}
}

// l65SendLeaveWhileWaiting は、S-02・S-03 の中身。
// 2 本の接続：先に会話の行に鍵をかけて入っている行を消す（まだ確定しない）→ 送信を始める（入り口の確かめは、まだ入っているので通る）
// → 送信が鍵を待つのを見てから確定する。送信は、鍵を取ったあとの確かめで「入っていない」と分かって断る。
func l65SendLeaveWhileWaiting(t *testing.T, public bool, want error) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, public)
	seqBefore, msgsBefore := tLastSeq(t, pool, w.convID), tMsgCount(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.a)
	out, full := l65Tee(l65GoSend(svc, w, w.a, "抜けたあとの発言", tKey()), l65SendErr)
	h.start(t, "送信", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "送信", full)
	if !errors.Is(r.err, want) {
		t.Errorf("送信の結果 = %v、ほしいのは %v", r.err, want)
	}
	if got := tMsgCount(t, pool, w.convID); got != msgsBefore {
		t.Errorf("メッセージの数 = %d、%d のまま（入らないはず）", got, msgsBefore)
	}
	if got := tLastSeq(t, pool, w.convID); got != seqBefore {
		t.Errorf("last_seq = %d、%d のまま（進まないはず）", got, seqBefore)
	}
}

// S-02：送信が会話の行の鍵を待っている間に、本人がパブリックチャンネルから抜けて確定する → 「チャンネルに参加していません」（ErrNotJoined）。
func TestL65_S02_LeaveWhileWaitingLock(t *testing.T) {
	l65SendLeaveWhileWaiting(t, true, ErrNotJoined)
}

// S-03：S-02 と同じで、プライベートチャンネル → 「見つかりません」（ErrNotFound）。
func TestL65_S03_LeaveWhileWaitingLockPrivate(t *testing.T) {
	l65SendLeaveWhileWaiting(t, false, ErrNotFound)
}

// S-05：同じ合言葉の 2 回目で、1 回目のあとにチャンネル（プライベート）から外された → 「見つかりません」。
// 書けないが先（前のものを返すより先に断る。今と同じ順）。
// 2 通り：(1) 1 回目のあとに外され、2 回目を送る（入り口で断る）。(2) 2 回目が鍵を待っている間に外される
// （入り口は通り、鍵を取ったあと INSERT が入らず、書けない判定が「同じ合言葉の 2 回目」より先に当たる）。
func TestL65_S05_ReplayAfterRemovedFromPrivate(t *testing.T) {
	t.Run("外されたあとに 2 回目", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		key := tKey()
		if _, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "1 回目", key); err != nil {
			t.Fatalf("1 回目が送れません: %v", err)
		}
		if _, err := pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, w.a); err != nil {
			t.Fatal(err)
		}
		_, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "1 回目", key)
		if !errors.Is(err, ErrNotFound) {
			t.Errorf("2 回目の結果 = %v、ほしいのは ErrNotFound（書けないが先）", err)
		}
		if got := tMsgCount(t, pool, w.convID); got != 1 {
			t.Errorf("メッセージの数 = %d、1 のまま", got)
		}
	})
	t.Run("鍵を待つ間に外される", func(t *testing.T) {
		svc, ws, pool := edOpen(t)
		w := edNewWorld(t, ws, pool, false)
		key := tKey()
		if _, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "1 回目", key); err != nil {
			t.Fatalf("1 回目が送れません: %v", err)
		}
		seqBefore := tLastSeq(t, pool, w.convID)
		h := l65LockConv(t, pool, w.convID)
		l65Leave(t, h, w.convID, w.a)
		out, full := l65Tee(l65GoSend(svc, w, w.a, "1 回目", key), l65SendErr)
		h.start(t, "2 回目", func() <-chan edOut { return out })
		h.commit(t)
		r := l65Recv(t, "2 回目", full)
		if !errors.Is(r.err, ErrNotFound) {
			t.Errorf("2 回目の結果 = %v、ほしいのは ErrNotFound（書けないが先。前のものは返さない）", r.err)
		}
		if got := tMsgCount(t, pool, w.convID); got != 1 {
			t.Errorf("メッセージの数 = %d、1 のまま", got)
		}
		if got := tLastSeq(t, pool, w.convID); got != seqBefore {
			t.Errorf("last_seq = %d、%d のまま", got, seqBefore)
		}
	})
}

// S-06：添付なしで送る → 返事の Attachments は空の並び（nil ではない）。受け口の返事の attachments も [] （httpapi の send_l65_test.go）。
// 本流・返信・メンションつきのどれでも同じ（送るときの添付の読み込みを省く作りでも、返事の形は変わらない）。
func TestL65_S06_NoAttachmentsIsEmptySlice(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	ctx := context.Background()

	main, err := svc.Send(ctx, w.a, w.wsID, w.convID, "本流", tKey())
	if err != nil {
		t.Fatal(err)
	}
	reply, err := svc.Reply(ctx, w.b, w.wsID, w.convID, main.Message.ID, "返信", tKey())
	if err != nil {
		t.Fatal(err)
	}
	var login string
	if err := pool.QueryRow(ctx, `SELECT login_id FROM users WHERE id = $1`, w.b).Scan(&login); err != nil {
		t.Fatal(err)
	}
	withMention, err := svc.SendWith(ctx, w.a, w.wsID, w.convID, "@"+login+" 見て", tKey(), MentionInput{IDs: []string{login}})
	if err != nil {
		t.Fatal(err)
	}
	for name, s := range map[string]Sent{"本流": main, "返信": reply, "メンションつき": withMention} {
		if s.Message.Attachments == nil || len(s.Message.Attachments) != 0 {
			t.Errorf("%s: Attachments = %#v、空の並び（nil ではない）のはず", name, s.Message.Attachments)
		}
	}
}

// S-07：新しいメッセージを、名前のメンションつきで送る → 宛先・通知は今と同じ（前からのテスト）。
// `mentions` の今ある行を読む文（FROM mentions WHERE message_id）を送らない（新しいメッセージには前の行がないため）。
func TestL65_S07_NewMessageDoesNotReadOldMentions(t *testing.T) {
	w := mnNew(t)
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	sent, err := svc.SendWith(context.Background(), w.owner(), w.chat.wsID, w.conv, "@"+w.login(t, w.a)+" 見て", tKey(), MentionInput{IDs: w.ids(t, w.a)})
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	// 宛先と通知は今と同じ。
	if got := mnMentionIDs(sent.Message); len(got) != 1 || got[0] != w.a {
		t.Errorf("宛先 = %v、[%d] のはず", got, w.a)
	}
	if got := mnTargets(sent.Notify); got[w.a] != NotifyReasonMention {
		t.Errorf("通知の相手 = %v、%d が mention のはず", got, w.a)
	}
	if n := tCount(t, w.pool, `SELECT count(*) FROM mentions WHERE message_id = $1`, sent.Message.ID); n != 1 {
		t.Errorf("mentions の行 = %d、1 のはず", n)
	}
	// 今ある行を読む文は送らない。
	for _, s := range tr.snapshot() {
		n := l65Norm(s)
		if strings.Contains(n, "from mentions where message_id") {
			t.Errorf("S-07: mentions の今ある行を読む文を送っている：%s", n)
		}
	}
}

// S-08：返信で、親が消されていて（消されていない返信もない）、送った人がプライベートチャンネルから外されている
// （鍵の前の確かめのあと・鍵を取る前に外される。2 本の接続で再現）→ 「見つかりません」（親の断りより、書けないが先。今と同じ順）。
func TestL65_S08_ReplyToDeletedParentAfterRemoved(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc, w, w.a, "親")
	edDelete(t, svc, w, w.a, parent.ID) // 消されていて、消されていない返信もない親
	msgsBefore, changeBefore := tMsgCount(t, pool, w.convID), edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.b)
	out, full := l65Tee(l65GoReply(svc, w, w.b, parent.ID, "返信", tKey()), l65SendErr)
	h.start(t, "返信", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "返信", full)
	if !errors.Is(r.err, ErrNotFound) {
		t.Errorf("返信の結果 = %v、ほしいのは ErrNotFound（親の断り ErrParentDeleted より、書けないが先）", r.err)
	}
	if got := tMsgCount(t, pool, w.convID); got != msgsBefore {
		t.Errorf("メッセージの数 = %d、%d のまま", got, msgsBefore)
	}
	if got := edLastChange(t, pool, w.convID); got != changeBefore {
		t.Errorf("last_change = %d、%d のまま（断ったときは進めない）", got, changeBefore)
	}
}

// S-09：返信を送る → 会話の last_change が 1 進み、親の change_seq が同じ数（前からのテスト）。
// 送信の UPDATE 1 つで last_seq と last_change を進める（会話の行の UPDATE は 1 回で、2 つの列を同じ文で）。
func TestL65_S09_ReplyOneUpdateAdvancesBoth(t *testing.T) {
	_, ws, pool := edOpen(t)
	svc0 := NewService(pool)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc0, w, w.a, "親")
	changeBefore, seqBefore := edLastChange(t, pool, w.convID), tLastSeq(t, pool, w.convID)
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	sent, err := svc.Reply(context.Background(), w.b, w.wsID, w.convID, parent.ID, "返信", tKey())
	if err != nil {
		t.Fatalf("返信できません: %v", err)
	}
	// 結果は今と同じ。
	if got := edLastChange(t, pool, w.convID); got != changeBefore+1 {
		t.Errorf("last_change = %d、%d のはず（1 進む）", got, changeBefore+1)
	}
	if got := tLastSeq(t, pool, w.convID); got != seqBefore+1 {
		t.Errorf("last_seq = %d、%d のはず（1 進む）", got, seqBefore+1)
	}
	if sent.Change != changeBefore+1 {
		t.Errorf("Change = %d、%d のはず", sent.Change, changeBefore+1)
	}
	if got := edGetRow(t, pool, parent.ID).ChangeSeq; got != changeBefore+1 {
		t.Errorf("親の change_seq = %d、%d のはず（last_change と同じ数）", got, changeBefore+1)
	}
	// 会話の行の UPDATE は 1 つで、last_seq と last_change の両方を進める。
	var updates []string
	for _, s := range tr.snapshot() {
		if strings.Contains(l65Norm(s), "update conversations set") {
			updates = append(updates, l65Norm(s))
		}
	}
	if len(updates) != 1 {
		t.Fatalf("会話の行の UPDATE = %d 回、1 回のはず：%v", len(updates), updates)
	}
	if !strings.Contains(updates[0], "last_seq") || !strings.Contains(updates[0], "last_change") {
		t.Errorf("会話の行の UPDATE = %q、last_seq と last_change を同じ文で進めるはず", updates[0])
	}
}

// S-10：送信の返事の書いた人の名前・ID → 今の名前・ID が入る（鍵の前で読むので、送る直前までの名前）。
func TestL65_S10_SentCarriesCurrentNameAndLoginID(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	var login string
	if err := pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, w.a).Scan(&login); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"花子", "次郎"} {
		if _, err := pool.Exec(context.Background(), `UPDATE users SET display_name = $2 WHERE id = $1`, w.a, name); err != nil {
			t.Fatal(err)
		}
		sent, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "名前は "+name, tKey())
		if err != nil {
			t.Fatalf("送れません: %v", err)
		}
		if sent.Message.UserDisplayName != name || sent.Message.UserLoginID != login {
			t.Errorf("返事の名前 = %q・ID = %q、%q・%q のはず（今のもの）", sent.Message.UserDisplayName, sent.Message.UserLoginID, name, login)
		}
	}
}

// S-11：DM に本文だけを送る → 鍵の中（会話の行の UPDATE のあと確定まで）は 2、全体は 8（S-01 と同じ。メンバーの行は 2 人分を 1 つの文で読む）。
func TestL65_S11_DMSendRoundTrips(t *testing.T) {
	w := dmsNew(t)
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	sent, err := svc.Send(context.Background(), w.a, w.chat.wsID, w.conv, "DM の本文", tKey())
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	if len(sent.DMUsers) != 2 {
		t.Fatalf("DMUsers = %v、2 人のはず（DM に送れていない）", sent.DMUsers)
	}
	l65WantAfterUpdate(t, "S-11", tr, 2, true)
	if all := tr.snapshot(); len(all) != 8 {
		t.Errorf("S-11: 送信全体の往復 = %d、8 のはず。送られた文：%s", len(all), l65Show(all))
	}
}

// S-12：チャンネルに、名前のメンションを 1 人つけて送る → 鍵の中は 4（宛先の確かめ・INSERT・メンションの行・確定）。
func TestL65_S12_MentionSendRoundTrips(t *testing.T) {
	w := mnNew(t)
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	if _, err := svc.SendWith(context.Background(), w.owner(), w.chat.wsID, w.conv, "@"+w.login(t, w.a)+" 見て", tKey(), MentionInput{IDs: w.ids(t, w.a)}); err != nil {
		t.Fatalf("送れません: %v", err)
	}
	l65WantAfterUpdate(t, "S-12", tr, 4, true)
}

// S-13：チャンネルで、本文だけの返信を送る → 鍵の中は 2（親の確かめと INSERT と親の版の 1 つの文・確定。Q-397。前は 4）。
// 返信の UPDATE は last_seq と last_change を 1 つの文で進めるので、その文が起点になる（S-09）。
func TestL65_S13_ReplySendRoundTrips(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	parent, _ := edSend(t, svc0, w, w.a, "親")
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	if _, err := svc.Reply(context.Background(), w.b, w.wsID, w.convID, parent.ID, "返信", tKey()); err != nil {
		t.Fatalf("返信できません: %v", err)
	}
	l65WantAfterUpdate(t, "S-13", tr, 2, true)
}

// S-14：チャンネルに、添付を 1 つ付けて送る → 鍵の中は 4（INSERT・添付の行の鍵・添付を付けて付けた添付を返す 1 つの文・確定）。
// 返事の添付は、付けた順（position）に並ぶ（2 つ付けて、送った並びと同じに返ることも見る）。
func TestL65_S14_AttachmentSendRoundTripsAndOrder(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	svc, tr, _ := l65TracedService(t)
	svc.SetStore(e.store)

	one := e.png(t, w.a)
	tr.reset()
	if _, err := svc.SendWithAttachments(context.Background(), w.a, w.wsID, w.convID, 0, "添付", tKey(), []int64{one.ID}, MentionInput{}); err != nil {
		t.Fatalf("送れません: %v", err)
	}
	l65WantAfterUpdate(t, "S-14", tr, 4, true)

	// 並び：アップロードした順と逆に付けて送ると、送った順に返る。
	x, y := e.png(t, w.a), e.png(t, w.a)
	sent, err := svc.SendWithAttachments(context.Background(), w.a, w.wsID, w.convID, 0, "2 つ", tKey(), []int64{y.ID, x.ID}, MentionInput{})
	if err != nil {
		t.Fatalf("2 つ付けて送れません: %v", err)
	}
	if got := atcMsgIDs(sent.Message); len(got) != 2 || got[0] != y.ID || got[1] != x.ID {
		t.Errorf("返事の添付 = %v、送った順 [%d %d] のはず（position の順）", got, y.ID, x.ID)
	}
}

// S-15：書いた人の名前を読んだ文が終わった直後（トレーサーで割りこむ）に、ほかの接続がその人の表示名を変えて確定する
// → 送信は成功し、返事の名前は変わる前の名前。そのあとメッセージの一覧を読むと、変わったあとの名前（5 章「鍵を持つ間の往復」）。
// 割りこみの位置：SQL に users と display_name を含み、まだ会話の行の UPDATE が来ていない間の文が、終わった直後に 1 回。
func TestL65_S15_NameChangesDuringSend(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	if _, err := pool.Exec(context.Background(), `UPDATE users SET display_name = '変更前' WHERE id = $1`, w.a); err != nil {
		t.Fatal(err)
	}
	svc, tr, _ := l65TracedService(t)

	fired := false
	tr.reset()
	tr.interruptAfterMatch(
		func(sql string, afterUpdate bool) bool {
			n := l65Norm(sql)
			return !afterUpdate && strings.Contains(n, "users") && strings.Contains(n, "display_name")
		},
		func() {
			fired = true
			if _, err := pool.Exec(context.Background(), `UPDATE users SET display_name = '変更後' WHERE id = $1`, w.a); err != nil {
				t.Errorf("名前を変えられません: %v", err)
			}
		})
	sent, err := svc.Send(context.Background(), w.a, w.wsID, w.convID, "名前が変わる間の送信", tKey())
	if !fired {
		t.Fatalf("割りこみが働かなかった：会話の行の UPDATE より前に、書いた人の名前（users・display_name）を読む文がない。送られた文：%s", l65Show(tr.snapshot()))
	}
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	if sent.Message.UserDisplayName != "変更前" {
		t.Errorf("返事の名前 = %q、変わる前の「変更前」のはず", sent.Message.UserDisplayName)
	}
	page, err := svc0.Latest(context.Background(), w.a, w.wsID, w.convID)
	if err != nil {
		t.Fatal(err)
	}
	var got string
	for _, m := range page.Messages {
		if m.ID == sent.Message.ID {
			got = m.UserDisplayName
		}
	}
	if got != "変更後" {
		t.Errorf("一覧で読んだ名前 = %q、変わったあとの「変更後」のはず", got)
	}
}
