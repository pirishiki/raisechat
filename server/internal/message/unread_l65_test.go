package message

import (
	"context"
	"testing"
)

// L-65 の PR-1 の場面 U-02〜U-05（未読。DB 設計書 5.3・3 章 conversation_members の「読み方（Q-155・L-65 の ②）」）。根拠は設計書だけ：
//   入っているワークスペースの一覧と、会話ごとの未読・メンションの数を、1 つの SQL 文で読む（まとまりを始めない・確定もしない）。
//   未読のないワークスペースも返す（会話は空の並び）。入っているワークスペースがなければ空の並び。並びは、ワークスペースの番号 → 会話の番号の小さい順。
// U-01（未読の答え：数・メンションの数・100 で止める・やめた／キックされたワークスペースを返さない・入っていないパブリックを数えない など）は、
// 前からのテスト（unread_test.go・受け口のテスト）が全部通ることで確かめるので、ここには作らない。
// tOpen・tNewUser・tNewChat・tAddMember・tJoinWorkspace・tJoinConversation・tAddChannel・unrNew・l65* は、同じパッケージの既存のもの。

// U-02：入っているワークスペースが 0 → 空の並び（nil ではない）。受け口の返事も [] （httpapi の unread_l65_test.go）。
func TestL65_U02_NoWorkspacesIsEmptySlice(t *testing.T) {
	svc, _, pool := tOpen(t)
	uid := tNewUser(t, pool)
	got, err := svc.Unread(context.Background(), uid)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	if got == nil || len(got) != 0 {
		t.Errorf("Unread = %#v、空の並び（nil ではない）のはず", got)
	}
}

// U-03：入っているワークスペースのうち、未読のないものがある → そのワークスペースも返す。会話は空の並び（nil ではない）。
// 未読のあるワークスペースと、ないワークスペースの両方に入っている人で見る。
func TestL65_U03_WorkspaceWithoutUnreadIsReturnedWithEmptyConversations(t *testing.T) {
	w := unrNew(t)
	w.send(t, w.chat.convID, w.chat.ownerID, "未読を作る") // a・b に未読（1 つ目のワークスペース）
	other := tNewChat(t, w.ws, w.pool)                // 2 つ目のワークスペース（未読なし）。a も入れる
	tJoinWorkspace(t, w.pool, other.wsID, w.a)
	tJoinConversation(t, w.pool, other.convID, w.a)

	got := unrUnread(t, w, w.a)
	first, ok := unrFindWS(got, w.chat.wsID)
	if !ok || len(first.Conversations) != 1 {
		t.Fatalf("未読のあるワークスペース = %+v（入っている %v）、会話 1 つのはず", first, ok)
	}
	second, ok := unrFindWS(got, other.wsID)
	if !ok {
		t.Fatalf("未読のないワークスペース %d が返事に入っていない（未読がなくても返す）: %+v", other.wsID, got)
	}
	if second.Conversations == nil || len(second.Conversations) != 0 {
		t.Errorf("未読のないワークスペースの会話 = %#v、空の並び（nil ではない）のはず", second.Conversations)
	}
}

// U-04：ワークスペース 2 つ・会話いくつかに未読 → ワークスペースの番号 → 会話の番号の小さい順。
// 作った順と番号の順が逆になる組み方はできないので、未読を付ける順を番号と逆にする（付ける順で並べる作りを見つけるため）。
func TestL65_U04_OrderByWorkspaceThenConversationID(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	reader, sender := tNewUser(t, pool), tNewUser(t, pool)

	type space struct{ wsID, general, extra int64 }
	var spaces []space
	for i := 0; i < 2; i++ {
		c, err := ws.CreateAfter(ctx, reader, "並びのテスト", tKey(), another)
		if err != nil {
			t.Fatal(err)
		}
		s := space{wsID: c.Workspace.ID, general: c.GeneralConversationID}
		tJoinWorkspace(t, pool, s.wsID, sender)
		tJoinConversation(t, pool, s.general, sender)
		s.extra = tAddChannel(t, pool, s.wsID) // general のあとに作るので、番号は general より大きい
		tJoinConversation(t, pool, s.extra, reader)
		tJoinConversation(t, pool, s.extra, sender)
		spaces = append(spaces, s)
	}
	if !(spaces[0].wsID < spaces[1].wsID && spaces[0].general < spaces[0].extra && spaces[1].general < spaces[1].extra) {
		t.Fatalf("用意：番号の大小が想定と違う: %+v", spaces)
	}
	// 未読を付ける順は、番号と逆（あとのワークスペースの、あとの会話から）。
	for i := len(spaces) - 1; i >= 0; i-- {
		for _, conv := range []int64{spaces[i].extra, spaces[i].general} {
			if _, err := svc.Send(ctx, sender, spaces[i].wsID, conv, "未読", tKey()); err != nil {
				t.Fatalf("送れません: %v", err)
			}
		}
	}

	got, err := svc.Unread(ctx, reader)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("ワークスペース = %d 個、2 個のはず：%+v", len(got), got)
	}
	for i, s := range spaces {
		if got[i].WorkspaceID != s.wsID {
			t.Errorf("%d 番目のワークスペース = %d、%d のはず（番号の小さい順）", i, got[i].WorkspaceID, s.wsID)
			continue
		}
		var ids []int64
		for _, c := range got[i].Conversations {
			ids = append(ids, c.ConversationID)
		}
		if len(ids) != 2 || ids[0] != s.general || ids[1] != s.extra {
			t.Errorf("ワークスペース %d の会話 = %v、[%d %d] のはず（番号の小さい順）", s.wsID, ids, s.general, s.extra)
		}
	}
}

// U-05：Service.Unread を 1 回呼ぶ → DB への往復は 1（まとまりの始め・確定を送らない）。
func TestL65_U05_UnreadIsOneRoundTrip(t *testing.T) {
	w := unrNew(t)
	w.send(t, w.chat.convID, w.chat.ownerID, "未読を作る")
	svc, tr, _ := l65TracedService(t)

	tr.reset()
	got, err := svc.Unread(context.Background(), w.a)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	if c, ok := unrFind(got, w.chat.convID); !ok || c.Count != 1 {
		t.Errorf("用意：未読 = %+v（%v）、1 のはず", c, ok)
	}
	if sqls := tr.snapshot(); len(sqls) != 1 {
		t.Errorf("U-05: 往復 = %d、1 のはず（まとまりの始め・確定を送らない）。送られた文：%s", len(sqls), l65Show(sqls))
	}
}
