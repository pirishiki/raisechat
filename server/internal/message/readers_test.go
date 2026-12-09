package message

import (
	"context"
	"sort"
	"testing"
)

// テストの決まりは service_test.go と同じ（表を空にしない・テストごとに新しいユーザーと会話を作る）。
// tOpen・tNewChat・tAddMember・tJoinWorkspace・tJoinConversation・tNewUser・tKey は、そこのものをそのまま使う。

// tReaders は Readers を呼び、番号を小さい順に並べて返す（順番は決まりにないので、並べ直してから比べる）。
func tReaders(t *testing.T, svc *Service, convID int64) []int64 {
	t.Helper()
	got, err := svc.Readers(context.Background(), convID)
	if err != nil {
		t.Fatalf("Readers がエラー: %v", err)
	}
	sort.Slice(got, func(i, j int) bool { return got[i] < got[j] })
	return got
}

func tWantReaders(t *testing.T, label string, got []int64, want ...int64) {
	t.Helper()
	sort.Slice(want, func(i, j int) bool { return want[i] < want[j] })
	if len(got) != len(want) {
		t.Errorf("%s: 読める人 = %v、ほしいのは %v", label, got, want)
		return
	}
	for i := range got {
		if got[i] != want[i] {
			t.Errorf("%s: 読める人 = %v、ほしいのは %v", label, got, want)
			return
		}
	}
}

// 作った人（オーナー）と、あとから入った人が入っている。重なりもない。
func TestReadersIncludesCreatorAndMembers(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	tWantReaders(t, "作った直後", tReaders(t, svc, c.convID), c.ownerID)

	other := tAddMember(t, pool, c)
	tWantReaders(t, "1 人入れたあと", tReaders(t, svc, c.convID), c.ownerID, other)
}

// 別のワークスペースの人（その会話に入っていない人）は入らない。ワークスペースには入っているが会話に入っていない人も入らない。
func TestReadersExcludesOutsiders(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)
	elsewhere := tNewChat(t, ws, pool) // ほかのワークスペースとその持ち主

	notInConv := tNewUser(t, pool)
	tJoinWorkspace(t, pool, c.wsID, notInConv) // ワークスペースには入っているが、会話には入っていない

	got := tReaders(t, svc, c.convID)
	tWantReaders(t, "会話に入っている人だけ", got, c.ownerID)
	for _, id := range got {
		if id == elsewhere.ownerID || id == notInConv {
			t.Errorf("読めない人 %d が入っています", id)
		}
	}
	// ほかの会話の一覧にも、この会話の人は入らない。
	tWantReaders(t, "ほかの会話", tReaders(t, svc, elsewhere.convID), elsewhere.ownerID)
}

// ワークスペースをやめた（left）・キックされた（kicked）人は入らない。会話の行が残っていても。
func TestReadersExcludesLeftAndKicked(t *testing.T) {
	for _, status := range []string{"left", "kicked"} {
		t.Run(status, func(t *testing.T) {
			svc, ws, pool := tOpen(t)
			c := tNewChat(t, ws, pool)
			stay := tAddMember(t, pool, c)
			gone := tAddMember(t, pool, c)
			tWantReaders(t, "変える前", tReaders(t, svc, c.convID), c.ownerID, stay, gone)

			if _, err := pool.Exec(context.Background(),
				`UPDATE workspace_members SET status = $1 WHERE workspace_id = $2 AND user_id = $3`,
				status, c.wsID, gone); err != nil {
				t.Fatal(err)
			}
			tWantReaders(t, status+" にしたあと", tReaders(t, svc, c.convID), c.ownerID, stay)

			// 会話の行は残っている（外れたのは、ワークスペースの状態のせい）。
			if n := tCount(t, pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, c.convID, gone); n != 1 {
				t.Errorf("会話の行 = %d、ほしいのは 1（このテストの前提）", n)
			}
		})
	}
}

// ない会話は、エラーにせず、空の一覧を返す。
func TestReadersUnknownConversationIsEmpty(t *testing.T) {
	svc, ws, pool := tOpen(t)
	c := tNewChat(t, ws, pool)

	for _, id := range []int64{c.convID + 100000000, 0, -1} {
		got, err := svc.Readers(context.Background(), id)
		if err != nil {
			t.Errorf("会話 %d: エラー %v、ほしいのは空の一覧", id, err)
		}
		if len(got) != 0 {
			t.Errorf("会話 %d: 読める人 = %v、ほしいのは空", id, got)
		}
	}
}

// Send が返す Message.ClientKey は、送った合言葉と同じ。Latest・After・Before が返すものにも入っている。
func TestMessageClientKeyIsReturned(t *testing.T) {
	svc, ws, pool := tOpen(t)
	ctx := context.Background()
	c := tNewChat(t, ws, pool)
	other := tAddMember(t, pool, c)

	keys := map[int64]string{} // seq → 送った合言葉
	for i, who := range []int64{c.ownerID, other, c.ownerID} {
		key := tKey()
		sent, err := svc.Send(ctx, who, c.wsID, c.convID, "本文"+string(rune('A'+i)), key)
		if err != nil {
			t.Fatalf("送れません: %v", err)
		}
		if sent.Message.ClientKey != key {
			t.Errorf("Send の ClientKey = %q、ほしいのは %q", sent.Message.ClientKey, key)
		}
		keys[sent.Message.Seq] = key

		// 同じ合言葉の 2 回目（Replayed）でも、同じ合言葉が返る。
		again, err := svc.Send(ctx, who, c.wsID, c.convID, "本文"+string(rune('A'+i)), key)
		if err != nil {
			t.Fatal(err)
		}
		if !again.Replayed || again.Message.ClientKey != key {
			t.Errorf("2 回目: Replayed = %v、ClientKey = %q、ほしいのは %q", again.Replayed, again.Message.ClientKey, key)
		}
	}

	check := func(label string, msgs []Message) {
		t.Helper()
		if len(msgs) == 0 {
			t.Fatalf("%s: メッセージが返りません", label)
		}
		for _, m := range msgs {
			if want := keys[m.Seq]; m.ClientKey != want {
				t.Errorf("%s: seq %d の ClientKey = %q、ほしいのは %q", label, m.Seq, m.ClientKey, want)
			}
		}
	}

	latest, err := svc.Latest(ctx, c.ownerID, c.wsID, c.convID)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Latest", latest.Messages, 1, 3)
	check("Latest", latest.Messages)

	after, err := svc.After(ctx, c.ownerID, c.wsID, c.convID, 1)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "After", after.Messages, 2, 3)
	check("After", after.Messages)

	before, err := svc.Before(ctx, c.ownerID, c.wsID, c.convID, 3)
	if err != nil {
		t.Fatal(err)
	}
	tWantRange(t, "Before", before.Messages, 1, 2)
	check("Before", before.Messages)
}
