package message

import (
	"context"
	"errors"
	"testing"
)

// L-65 の PR-1 の場面 E-01〜E-13（編集・削除・リアクション。DB 設計書 5.3）。根拠は設計書だけ：
//   5 章の「鍵を持つ間の往復（Q-390・Q-391）」「鍵を取らずに済ませる、何も変えない操作（Q-391）」「リアクションを付ける・取り消す」
//   「メッセージの編集・削除」、5.3 の表。製品のコード（edit.go・reaction.go）の今の作りには合わせていない。
// E-14（付ける・取り消す・21 種類目・削除と同時・編集の版・オーナーが消す・DM はオーナーも消せない）は前からのテストで確かめるので、ここには作らない。
// 「会話の行に鍵がかかったまま」の場面は、別の接続の tx が FOR NO KEY UPDATE の鍵を持ったままにして、その間に呼ぶ。
// 呼び出しが鍵を待たずに終わることは、edHolder.noWait（この tx に止められているつなぎが見えたら、すぐ落とす。Q-268）で確かめる。
// edOpen・edNewWorld・edSend・edEdit・edDelete・rxAdd・rxRemove・rxEmo・edHolder・l65* は、同じパッケージの既存のもの。

// E-01：編集が会話の行の鍵を待っている間に、書いた本人がパブリックチャンネルから抜けて確定する（2 本の接続）→ 編集できる（読めれば直せる。Q-96）。
func TestL65_E01_EditWhileLeavePublic(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc, w, w.a, "元")

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.a)
	ch := h.start(t, "編集", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "直した", m.ChangeSeq) })
	h.commit(t)

	r := edRecv(t, "編集", ch)
	if r.err != nil {
		t.Fatalf("編集の結果 = %v、できるはず（読めれば直せる）", r.err)
	}
	if !r.edited.Changed || r.edited.Message.Body != "直した" {
		t.Errorf("編集 = Changed %v・本文 %q、直るはず", r.edited.Changed, r.edited.Message.Body)
	}
	if got := edGetRow(t, pool, m.ID); got.Body != "直した" || !got.Edited {
		t.Errorf("DB の行 = %+v、直っているはず", got)
	}
}

// E-02：E-01 と同じで、プライベートチャンネル → 「見つかりません」（ErrNotFound）。直らない。
func TestL65_E02_EditWhileLeavePrivate(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元")
	rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.a)
	ch := h.start(t, "編集", func() <-chan edOut { return edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "直した", m.ChangeSeq) })
	h.commit(t)

	r := edRecv(t, "編集", ch)
	edWantErr(t, "編集", r.err, ErrNotFound)
	edWantUntouched(t, pool, "抜けたあとの編集", w.convID, m.ID, rowBefore, changeBefore)
}

// E-03：リアクションを付けるのが鍵を待っている間に、パブリックチャンネルから抜けて確定する（2 本の接続）
// → 「チャンネルに参加していません」（ErrNotJoined）。付かない。last_change は進まない。
func TestL65_E03_AddReactionWhileLeavePublic(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc, w, w.a, "本文")
	changeBefore := edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	l65Leave(t, h, w.convID, w.b)
	out, full := l65Tee(l65GoReact(svc, w, w.b, m.ID, rxEmo(0), true), l65ReactErr)
	h.start(t, "リアクション", func() <-chan edOut { return out })
	h.commit(t)

	r := l65Recv(t, "リアクション", full)
	edWantErr(t, "リアクション", r.err, ErrNotJoined)
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("reactions の行 = %d、0 のはず（付かない）", n)
	}
	if got := edLastChange(t, pool, w.convID); got != changeBefore {
		t.Errorf("last_change = %d、%d のまま（進めない）", got, changeBefore)
	}
}

// E-04：もう付いている絵文字を付ける。そのとき、ほかの接続が会話の行に鍵をかけたままにしておく
// → 待たずに、何も変えない成功を返す（Changed は false。今のメッセージを返す）。
func TestL65_E04_AddExistingReactionDoesNotWait(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	rxAdd(t, svc, w, w.a, m.ID, rxEmo(0))
	changeBefore := edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	out, full := l65Tee(l65GoReact(svc, w, w.a, m.ID, rxEmo(0), true), l65ReactErr)
	if r := h.noWait(t, "もう付いている絵文字を付ける", out); r.err != nil {
		t.Fatalf("結果 = %v、何も変えない成功のはず", r.err)
	}
	got := l65Recv(t, "もう付いている絵文字を付ける", full).reacted
	if got.Changed {
		t.Errorf("Changed = true、false（何も変えない）のはず")
	}
	rxWantEmojis(t, "返ったメッセージのリアクション", got.Message.Reactions, rxEmo(0))
	if got.Message.ID != m.ID {
		t.Errorf("返ったメッセージ = %d、%d のはず（今のメッセージ）", got.Message.ID, m.ID)
	}
	if after := edLastChange(t, pool, w.convID); after != changeBefore {
		t.Errorf("last_change = %d、%d のまま", after, changeBefore)
	}
}

// E-05：付いていない絵文字を取り消す（E-04 と同じく、会話の行に鍵がかかっている）→ 待たずに、何も変えない成功。
func TestL65_E05_RemoveMissingReactionDoesNotWait(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	changeBefore := edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	out, full := l65Tee(l65GoReact(svc, w, w.a, m.ID, rxEmo(1), false), l65ReactErr)
	if r := h.noWait(t, "付いていない絵文字を取り消す", out); r.err != nil {
		t.Fatalf("結果 = %v、何も変えない成功のはず", r.err)
	}
	got := l65Recv(t, "付いていない絵文字を取り消す", full).reacted
	if got.Changed {
		t.Errorf("Changed = true、false（何も変えない）のはず")
	}
	if got.Message.ID != m.ID || len(got.Message.Reactions) != 0 {
		t.Errorf("返ったメッセージ = %d・リアクション %d 種類、%d・0 種類のはず", got.Message.ID, len(got.Message.Reactions), m.ID)
	}
	if after := edLastChange(t, pool, w.convID); after != changeBefore {
		t.Errorf("last_change = %d、%d のまま", after, changeBefore)
	}
}

// E-06：本文が同じ・添付を変えない編集（版は古い）（会話の行に鍵がかかっている）→ 待たずに、何も変えない成功（Changed は false）。
func TestL65_E06_EditSameBodyDoesNotWait(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "元")
	edEdit(t, svc, w, w.a, m.ID, "新", 0) // 版が 1 になる。次の編集の base 0 は古い版
	rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	r := h.noWait(t, "本文が同じ編集", edGoEdit(svc, w.a, w.wsID, w.convID, m.ID, "新", 0))
	if r.err != nil {
		t.Fatalf("結果 = %v、何も変えない成功のはず（本文が同じなら、版が古くても成功。Q-94）", r.err)
	}
	if r.edited.Changed {
		t.Errorf("Changed = true、false（何も変えない）のはず")
	}
	if r.edited.Message.Body != "新" {
		t.Errorf("返った本文 = %q、今の本文「新」のはず", r.edited.Message.Body)
	}
	edWantUntouched(t, pool, "本文が同じ編集", w.convID, m.ID, rowBefore, changeBefore)
}

// E-07：もう消えたメッセージを消す（会話の行に鍵がかかっている）→ 待たずに、何も変えない成功（Changed は false）。
func TestL65_E07_DeleteDeletedDoesNotWait(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	edDelete(t, svc, w, w.a, m.ID)
	rowBefore, changeBefore := edGetRow(t, pool, m.ID), edLastChange(t, pool, w.convID)

	h := l65LockConv(t, pool, w.convID)
	r := h.noWait(t, "もう消えたメッセージを消す", edGoDelete(svc, w.a, w.wsID, w.convID, m.ID))
	if r.err != nil {
		t.Fatalf("結果 = %v、何も変えない成功のはず", r.err)
	}
	if r.deleted.Changed {
		t.Errorf("Changed = true、false（何も変えない）のはず")
	}
	edWantUntouched(t, pool, "もう消えたものを消す", w.convID, m.ID, rowBefore, changeBefore)
}

// E-08：入り口の確かめで「もう付いている」と見えたあと、読むだけのまとまりを始める前に、ほかの接続が同じリアクションを取り消して確定する
// （トレーサーで割りこむ）→ 鍵の道に進み、付ける（Changed は true）。last_change が 1 進む。
// 割りこむ位置：AddReaction を呼んで最初にプールへ送られた文（入り口の確かめ）が終わった直後に 1 回だけ。
// 入り口の確かめの文の見分け方は設計書に書いていないので、「呼んで最初に送られた文」とみなす。
func TestL65_E08_InterruptAfterEntryCheck(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "本文")
	rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0)) // もう付いている
	traced, tr, _ := l65TracedService(t)

	var hookRemoved bool
	var hookErr error
	var changeAfterHook int64
	tr.reset()
	tr.mu.Lock()
	tr.onFirstEnd = func() {
		// 別の接続（ふつうの束）で、同じリアクションを取り消して確定する。
		r, err := svc0.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
		hookRemoved, hookErr = r.Changed, err
		if err == nil {
			_ = pool.QueryRow(context.Background(), `SELECT last_change FROM conversations WHERE id = $1`, w.convID).Scan(&changeAfterHook)
		}
	}
	tr.mu.Unlock()

	got, err := traced.AddReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	if hookErr != nil || !hookRemoved {
		t.Fatalf("割りこみの取り消しが働かなかった（Changed %v・err %v）。入り口の確かめの文が終わった直後に呼ばれていない", hookRemoved, hookErr)
	}
	if err != nil {
		t.Fatalf("付けられません: %v", err)
	}
	if !got.Changed {
		t.Errorf("Changed = false、true のはず（間に取り消されたので、付け直す）。送られた文：%s", l65Show(tr.snapshot()))
	}
	if n := rxRows(t, pool, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のはず（付いている）", n)
	}
	if after := edLastChange(t, pool, w.convID); after != changeAfterHook+1 {
		t.Errorf("last_change = %d、%d のはず（割りこみのあと、付けるときに 1 進む）", after, changeAfterHook+1)
	}
}

// E-09：消されたメッセージで、付いていない絵文字を取り消す → 「削除されました」（ErrMessageDeleted。今と同じ）。
func TestL65_E09_RemoveOnDeletedMessage(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc, w, w.a, "本文")
	edDelete(t, svc, w, w.a, m.ID)
	changeBefore := edLastChange(t, pool, w.convID)

	_, err := svc.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	if !errors.Is(err, ErrMessageDeleted) {
		t.Errorf("結果 = %v、ErrMessageDeleted のはず", err)
	}
	if after := edLastChange(t, pool, w.convID); after != changeBefore {
		t.Errorf("last_change = %d、%d のまま", after, changeBefore)
	}
}

// E-10：付けたあとにパブリックチャンネルから抜けた人が、同じ絵文字を付ける・取り消す → 「チャンネルに参加していません」（今と同じ）。
func TestL65_E10_ReactAfterLeavingPublic(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc, w, w.b, "本文")
	rxAdd(t, svc, w, w.a, m.ID, rxEmo(0))
	if _, err := pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, w.a); err != nil {
		t.Fatal(err)
	}
	changeBefore := edLastChange(t, pool, w.convID)

	_, errAdd := svc.AddReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	edWantErr(t, "同じ絵文字を付ける", errAdd, ErrNotJoined)
	_, errRemove := svc.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	edWantErr(t, "同じ絵文字を取り消す", errRemove, ErrNotJoined)
	if n := rxRows(t, pool, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のまま（取り消せない）", n)
	}
	if after := edLastChange(t, pool, w.convID); after != changeBefore {
		t.Errorf("last_change = %d、%d のまま", after, changeBefore)
	}
}

// E-11：リアクションを付ける（変わる）→ 会話の行の UPDATE のあと、確定までの往復はちょうど 2
// （確かめとメッセージの行・付けると版・付けているか・返事を読む、をまとめた 1 回・確定。Q-397。前は 4）。
func TestL65_E11_AddReactionRoundTrips(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "本文")
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	got, err := svc.AddReaction(context.Background(), w.b, w.wsID, w.convID, m.ID, rxEmo(0))
	if err != nil {
		t.Fatalf("付けられません: %v", err)
	}
	if !got.Changed {
		t.Fatalf("Changed = false、true のはず")
	}
	l65WantAfterUpdate(t, "E-11", tr, 2, true)
	_ = pool
}

// E-12：メッセージを消す（返信でない・リアクション・添付・メンションあり）→ 会話の行の UPDATE のあと、確定までの往復は 3 以下
// （確かめとメッセージの行・書き換えのまとめ・確定）。消したあとの中身は今と同じ（前からのテスト）。
func TestL65_E12_DeleteRoundTrips(t *testing.T) {
	e := atcNew(t, false)
	w := e.w
	var login string
	if err := e.pool.QueryRow(context.Background(), `SELECT login_id FROM users WHERE id = $1`, w.b).Scan(&login); err != nil {
		t.Fatal(err)
	}
	att := e.png(t, w.a)
	sent, err := e.svc.SendWithAttachments(context.Background(), w.a, w.wsID, w.convID, 0, "@"+login+" 見て", tKey(), []int64{att.ID}, MentionInput{IDs: []string{login}})
	if err != nil {
		t.Fatalf("送れません: %v", err)
	}
	msgID := sent.Message.ID
	rxAdd(t, e.svc, w, w.b, msgID, rxEmo(0))
	for _, c := range []struct{ what, sql string }{
		{"リアクション", `SELECT count(*) FROM reactions WHERE message_id = $1`},
		{"添付", `SELECT count(*) FROM attachments WHERE message_id = $1`},
		{"メンション", `SELECT count(*) FROM mentions WHERE message_id = $1`},
	} {
		if tCount(t, e.pool, c.sql, msgID) != 1 {
			t.Fatalf("用意：%s が 1 つ付いていない", c.what)
		}
	}
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	got, err := svc.Delete(context.Background(), w.a, w.wsID, w.convID, msgID)
	if err != nil {
		t.Fatalf("消せません: %v", err)
	}
	if !got.Changed {
		t.Fatalf("Changed = false、true のはず")
	}
	l65WantAfterUpdate(t, "E-12", tr, 3, false)
	// 消したあとの中身は今と同じ：本文が空・消した印・リアクション・添付・メンションの行がない。
	if row := edGetRow(t, e.pool, msgID); !row.Deleted || row.Body != "" {
		t.Errorf("消したあとの行 = %+v、消えているはず", row)
	}
	for _, c := range []struct{ what, sql string }{
		{"リアクション", `SELECT count(*) FROM reactions WHERE message_id = $1`},
		{"添付", `SELECT count(*) FROM attachments WHERE message_id = $1`},
		{"メンション", `SELECT count(*) FROM mentions WHERE message_id = $1`},
	} {
		if n := tCount(t, e.pool, c.sql, msgID); n != 0 {
			t.Errorf("消したあと：%s の行 = %d、0 のはず", c.what, n)
		}
	}
}

// l65E13Before は、本文を直す（メンションなし・添付を変えない）ときの、会話の行の UPDATE のあと、確定までの往復を、
// 2026-12-18 に直す前のコードで数えた数（数え方は、このファイルの TestL65_E13 と同じ。テストを直す前のコードで動かして数えた）。
const l65E13Before = 11

// E-13：本文を直す（メンションなし・添付を変えない）→ 会話の行の UPDATE のあと、確定までの往復が、前（直す前のコードで数えた数）より少ない。
// 結果は今と同じ（前からのテスト）。
func TestL65_E13_EditRoundTripsFewerThanBefore(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "元")
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "直した", m.ChangeSeq)
	if err != nil {
		t.Fatalf("直せません: %v", err)
	}
	if !got.Changed || got.Message.Body != "直した" {
		t.Fatalf("編集 = Changed %v・本文 %q、直るはず", got.Changed, got.Message.Body)
	}
	n, sqls, ok := tr.afterConvUpdate()
	if !ok {
		t.Fatalf("会話の行の UPDATE か確定の文が見つかりません：%s", l65Show(sqls))
	}
	t.Logf("E-13: 会話の行の UPDATE のあと、確定までの往復 = %d（直す前に数えた数 %d）", n, l65E13Before)
	if n >= l65E13Before {
		t.Errorf("E-13: 往復 = %d、直す前に数えた %d より少ないはず。送られた文：%s", n, l65E13Before, l65Show(sqls))
	}
	_ = pool
}

// E-15：取り消しで、入り口の確かめが「付いていない」と見えたあと、読むだけのまとまりを始める前に、ほかの接続で同じ人が同じ絵文字を付けて確定する
// → 鍵の道に進み、取り消す（Changed は true）。割りこみの位置は E-08 と同じ（呼んで最初にプールへ送られた文が終わった直後）。
func TestL65_E15_RemoveInterruptedByAdd(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "本文") // 絵文字は付いていない
	traced, tr, _ := l65TracedService(t)

	var hookErr error
	var added bool
	tr.reset()
	tr.interruptAfterFirst(func() {
		r, err := svc0.AddReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
		added, hookErr = r.Changed, err
	})
	got, err := traced.RemoveReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	if hookErr != nil || !added {
		t.Fatalf("割りこみの付けるが働かなかった（Changed %v・err %v）", added, hookErr)
	}
	if err != nil {
		t.Fatalf("取り消せません: %v", err)
	}
	if !got.Changed {
		t.Errorf("Changed = false、true のはず（間に付けられたので、取り消す）。送られた文：%s", l65Show(tr.snapshot()))
	}
	if n := rxRows(t, pool, m.ID); n != 0 {
		t.Errorf("reactions の行 = %d、0 のはず（取り消した）", n)
	}
}

// E-16：編集で、入り口の確かめが「本文が同じ」と見えたあと、読むだけのまとまりを始める前に、ほかの接続で本文が直されて確定する（送った版は古いまま）
// → 鍵の道に進み、版がちがうので断る（EditConflictError。今の本文つき）。
func TestL65_E16_EditInterruptedByOtherEdit(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "元")
	traced, tr, _ := l65TracedService(t)

	var hookErr error
	tr.reset()
	tr.interruptAfterFirst(func() {
		_, hookErr = svc0.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "別の本文", m.ChangeSeq)
	})
	// 送る本文は「元」（入り口では今の本文と同じ）。版は、編集を始めたときの古いまま。
	_, err := traced.Edit(context.Background(), w.a, w.wsID, w.convID, m.ID, "元", m.ChangeSeq)
	if hookErr != nil {
		t.Fatalf("割りこみの編集が失敗しました: %v", hookErr)
	}
	var conflict *EditConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("結果 = %v、*EditConflictError のはず。送られた文：%s", err, l65Show(tr.snapshot()))
	}
	if conflict.Current.Body != "別の本文" {
		t.Errorf("今の本文 = %q、「別の本文」のはず", conflict.Current.Body)
	}
	if got := edGetRow(t, pool, m.ID); got.Body != "別の本文" {
		t.Errorf("DB の本文 = %q、割りこみの本文のまま", got.Body)
	}
}

// E-17：リアクションの付け直し（もう付いている）で、入り口の確かめのあと、読むだけのまとまりを始める前に、本人がパブリックチャンネルから抜けて確定する
// → 鍵の道に進み、「チャンネルに参加していません」（読むだけのまとまりで、書けるかもう一度見る）。
func TestL65_E17_ReAddInterruptedByLeave(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, true)
	m, _ := edSend(t, svc0, w, w.b, "本文")
	rxAdd(t, svc0, w, w.a, m.ID, rxEmo(0))
	changeBefore := edLastChange(t, pool, w.convID)
	traced, tr, _ := l65TracedService(t)

	tr.reset()
	tr.interruptAfterFirst(func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, w.a); err != nil {
			t.Errorf("抜けさせられません: %v", err)
		}
	})
	_, err := traced.AddReaction(context.Background(), w.a, w.wsID, w.convID, m.ID, rxEmo(0))
	edWantErr(t, "付け直し", err, ErrNotJoined)
	if after := edLastChange(t, pool, w.convID); after != changeBefore {
		t.Errorf("last_change = %d、%d のまま", after, changeBefore)
	}
	if n := rxRows(t, pool, m.ID); n != 1 {
		t.Errorf("reactions の行 = %d、1 のまま", n)
	}
}

// E-18：削除済みのメッセージの削除で、入り口の確かめのあと、読むだけのまとまりを始める前に、本人がプライベートチャンネルから外されて確定する
// → 鍵の道に進み、「見つかりません」。
func TestL65_E18_DeleteDeletedInterruptedByRemoval(t *testing.T) {
	svc0, ws, pool := edOpen(t)
	w := edNewWorld(t, ws, pool, false)
	m, _ := edSend(t, svc0, w, w.a, "本文")
	edDelete(t, svc0, w, w.a, m.ID)
	traced, tr, _ := l65TracedService(t)

	tr.reset()
	tr.interruptAfterFirst(func() {
		if _, err := pool.Exec(context.Background(), `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, w.convID, w.a); err != nil {
			t.Errorf("外せません: %v", err)
		}
	})
	_, err := traced.Delete(context.Background(), w.a, w.wsID, w.convID, m.ID)
	edWantErr(t, "削除済みの削除", err, ErrNotFound)
}
