package message

import (
	"context"
	"errors"
	"testing"
)

// 作っている途中で見つけて直した 2 つ（要件定義書の Q-123・DB 設計書の messages「change_seq」）のテスト。
// 設計書だけを見た担当のテスト（thread_test.go）を書いたあとに決めたので、ここに分けて置く。

// Q-123：親を編集している間に返信が入って、親の版（change_seq）だけが進んでも、編集は断らない
// （本文は誰も直していない）。本文がほかで直されていたときは、今までどおり断る。
func TestThreadReviewEditParentAfterReply(t *testing.T) {
	svc, ws, pool := edOpen(t)
	w := thrNewWorld(t, ws, pool)
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	base := parent.ChangeSeq // 編集を始めたときの版（0）

	thrReply(t, svc, w, w.b, parent.ID, "返信") // 親の版が進む
	got, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, parent.ID, "親を直した", base)
	if err != nil {
		t.Fatalf("返信が入っただけの親の編集が断られた: %v", err)
	}
	if !got.Changed || got.Message.Body != "親を直した" || got.Message.ReplyCount != 1 {
		t.Errorf("編集の結果 = %+v", got)
	}

	// 本文がほかで直されたあと、古い版で保存すると断る（Q-94 のまま）。返信が間に入っても同じ。
	thrReply(t, svc, w, w.b, parent.ID, "返信 2")
	_, err = svc.Edit(context.Background(), w.a, w.wsID, w.convID, parent.ID, "古い版からの文", base)
	var ce *EditConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("古い版の保存: err = %v、ほしいのは *EditConflictError", err)
	}
	// 断られたあとの今の版（Current.ChangeSeq）で送れば、保存できる。
	if _, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, parent.ID, "今の版からの文", ce.Current.ChangeSeq); err != nil {
		t.Errorf("今の版での保存: %v", err)
	}
	// ありえない先の版は、今までどおり断る。
	cur, _ := svc.Get(context.Background(), w.a, w.wsID, w.convID, parent.ID)
	if _, err := svc.Edit(context.Background(), w.a, w.wsID, w.convID, parent.ID, "先の版", cur.ChangeSeq+5); !errors.As(err, &ce) {
		t.Errorf("先の版: err = %v、ほしいのは *EditConflictError", err)
	}
}

// 返信を消すと、返信と親の 2 行が同じ版になる。変わったものを 50 件で区切るとき、その 2 行を別々のひとまとまりに
// 分けない（分けると、画面は「返った一番大きい版より後」を聞き直すので、もう片方を取りこぼす）。
// 区切りの場所に 2 行が来るように、ちょうど 50 件目と 51 件目が同じ版になる並びを作って確かめる。
func TestThreadReviewChangesDoNotSplitSameSeq(t *testing.T) {
	svc, ws, pool := edOpen(t)
	ctx := context.Background()
	w := thrNewWorld(t, ws, pool)
	// 並べ方：49 個のメッセージを 1 回ずつ直して版 1〜49。そのあと返信を送る（親が版 50）、返信を消す（返信と親が版 51）。
	// 版の小さい順に並べると、1〜49 の 49 行のあとに、版 51 の 2 行（親と返信）が 50 件目・51 件目に来る。
	parent, _ := edSend(t, svc, w.edWorld, w.a, "親")
	for i := 0; i < 49; i++ {
		m, _ := edSend(t, svc, w.edWorld, w.a, "本文")
		edEdit(t, svc, w.edWorld, w.a, m.ID, "直した", 0)
	}
	reply, _ := thrReply(t, svc, w, w.a, parent.ID, "返信")
	edDelete(t, svc, w.edWorld, w.a, reply.Message.ID)

	seen := map[int64]bool{}
	after := int64(0)
	for round := 0; round < 5; round++ {
		page, err := svc.Changes(ctx, w.a, w.wsID, w.convID, after)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range page.Messages {
			seen[m.ID] = true
			if m.ChangeSeq > after {
				after = m.ChangeSeq
			}
		}
		if !page.HasMore {
			break
		}
	}
	if !seen[parent.ID] || !seen[reply.Message.ID] {
		t.Errorf("親（%v）か返信（%v）を取りこぼした", seen[parent.ID], seen[reply.Message.ID])
	}
}
