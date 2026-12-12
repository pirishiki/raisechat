package message

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

// PR 前のレビューで見つけて直したもの（かたまり 13）のテスト。直しを外すと落ちる。
//
// | 直し                                                       | テスト |
// | DM の、関わっていないスレッドの返信のメンションを数える（Q-176） | TestMentionDMUninvolvedReplyCounted |
// | DM の編集で、もう DM で通知した相手に 2 回目を出さない     | TestMentionDMEditNoSecondNotify |
// | ID の一覧は先頭の mentionExamineLimit 件だけ見る・本文は 1 回だけ読む | TestMentionCleanIDsExamineLimit・TestMentionWordsInBodySameAsHasMentionText |
// | @channel を残して名前を消したら、名前だけで届いた人を外す（by_channel。PR のレビュー） | TestMentionChannelKeptNameRemoved |

// dmCounts は、b から見た DM の未読の数とメンションの数。
func dmCounts(t *testing.T, d dmsWorld, uid int64) (int, int) {
	t.Helper()
	list, err := d.svc.Unread(context.Background(), uid)
	if err != nil {
		t.Fatalf("未読を読めません: %v", err)
	}
	c, ok := unrFind(list, d.conv)
	if !ok {
		return 0, 0
	}
	return c.Count, c.MentionCount
}

func dmReadAll(t *testing.T, d dmsWorld, uid int64) {
	t.Helper()
	var last int64
	if err := d.pool.QueryRow(context.Background(), `SELECT last_seq FROM conversations WHERE id = $1`, d.conv).Scan(&last); err != nil {
		t.Fatal(err)
	}
	if _, err := d.svc.Read(context.Background(), uid, d.chat.wsID, d.conv, last); err != nil {
		t.Fatalf("既読にできません: %v", err)
	}
}

// 場面 50 の続き（Q-176）：DM で、b が関わっていないスレッドの返信に @b があれば、DM のメンションとして数える。
// 未読に入る分（本流・関わっているスレッドの返信）は、メンションの数に入れない（二重にしない）。
func TestMentionDMUninvolvedReplyCounted(t *testing.T) {
	d := dmsNew(t)
	bLogin := d.loginOf(t, d.b)

	parent := d.mustSendWith(t, d.a, "親", MentionInput{}).Message
	dmReadAll(t, d, d.b)

	// 関わっていないスレッドの返信（メンションなし）：数えない。
	d.replyAs(t, d.a, parent.ID, "ひとりごと", MentionInput{})
	if u, m := dmCounts(t, d, d.b); u != 0 || m != 0 {
		t.Errorf("メンションなしの関わっていない返信：未読 %d・メンション %d（どちらも 0 のはず）", u, m)
	}
	// 関わっていないスレッドの返信で @b：メンションの数 1（未読には入らない）。
	d.replyAs(t, d.a, parent.ID, "@"+bLogin+" 見て", MentionInput{IDs: []string{bLogin}})
	if u, m := dmCounts(t, d, d.b); u != 0 || m != 1 {
		t.Errorf("関わっていない返信の @b：未読 %d・メンション %d（未読 0・メンション 1 のはず）", u, m)
	}
	// 読んだら消える。
	dmReadAll(t, d, d.b)
	if u, m := dmCounts(t, d, d.b); u != 0 || m != 0 {
		t.Errorf("読んだあと：未読 %d・メンション %d", u, m)
	}
	// 本流の @b：未読に入るので、メンションの数には入れない。
	d.mustSendWith(t, d.a, "@"+bLogin+" 本流", MentionInput{IDs: []string{bLogin}})
	if u, m := dmCounts(t, d, d.b); u != 1 || m != 0 {
		t.Errorf("本流の @b：未読 %d・メンション %d（未読 1・メンション 0 のはず）", u, m)
	}
	dmReadAll(t, d, d.b)
	// b がスレッドに返信すると関わっているスレッドになり、そのあとの @b は未読に入る（メンションには入れない）。
	d.replyAs(t, d.b, parent.ID, "返信します", MentionInput{})
	d.replyAs(t, d.a, parent.ID, "@"+bLogin+" ありがとう", MentionInput{IDs: []string{bLogin}})
	if u, m := dmCounts(t, d, d.b); u != 1 || m != 0 {
		t.Errorf("関わっているスレッドの @b：未読 %d・メンション %d（未読 1・メンション 0 のはず）", u, m)
	}
}

// DM の編集で `@相手` を足しても、送ったときに DM として通知してあれば、2 回目は出さない。
// 関わっていないスレッドの返信（送ったときは通知していない）に足したときは、メンションとして通知する。
func TestMentionDMEditNoSecondNotify(t *testing.T) {
	d := dmsNew(t)
	bLogin := d.loginOf(t, d.b)
	edit := func(msg int64, body string, in MentionInput) Edited {
		t.Helper()
		var base int64
		if err := d.pool.QueryRow(context.Background(), `SELECT change_seq FROM messages WHERE id = $1`, msg).Scan(&base); err != nil {
			t.Fatal(err)
		}
		e, err := d.svc.EditWith(context.Background(), d.a, d.chat.wsID, d.conv, msg, body, base, in)
		if err != nil {
			t.Fatalf("編集できません: %v", err)
		}
		return e
	}

	main := d.mustSendWith(t, d.a, "こんにちは", MentionInput{})
	wantTargets(t, "本流を送った", main.Notify, map[int64]string{d.b: NotifyReasonDM})
	e := edit(main.Message.ID, "@"+bLogin+" こんにちは", MentionInput{IDs: []string{bLogin}})
	wantTargets(t, "本流の編集で @b を足した", e.Notify, map[int64]string{})
	if d.rowsOf(t, main.Message.ID) != 1 {
		t.Errorf("本流の編集のあと、b の行がない（色をつけるため、行は入るはず）")
	}

	reply := d.replyAs(t, d.a, main.Message.ID, "ひとりごと", MentionInput{})
	wantTargets(t, "関わっていない返信を送った", reply.Notify, map[int64]string{})
	e = edit(reply.Message.ID, "@"+bLogin+" ひとりごと", MentionInput{IDs: []string{bLogin}})
	wantTargets(t, "関わっていない返信の編集で @b を足した", e.Notify, map[int64]string{d.b: NotifyReasonMention})

	// 差分の再レビューで見つかった：送ったときは関わっていなかったスレッドに、あとから b が返信しても、
	// 送ったときに通知していない返信に編集で @b を足したら、メンションとして通知する（判断は送った時点で行う）。
	parent2 := d.mustSendWith(t, d.a, "親 2", MentionInput{}).Message
	quiet := d.replyAs(t, d.a, parent2.ID, "まだ呼ばない", MentionInput{})
	wantTargets(t, "関わっていない返信 2 を送った", quiet.Notify, map[int64]string{})
	d.replyAs(t, d.b, parent2.ID, "あとから返信", MentionInput{})
	e = edit(quiet.Message.ID, "@"+bLogin+" まだ呼ばない", MentionInput{IDs: []string{bLogin}})
	wantTargets(t, "あとから b が返信したスレッドの、前の返信の編集で @b を足した", e.Notify, map[int64]string{d.b: NotifyReasonMention})
	// b の返信より後の返信は、送ったときに「dm」で通知してあるので、編集で @b を足しても 2 回目は出さない。
	late := d.replyAs(t, d.a, parent2.ID, "b のあと", MentionInput{})
	wantTargets(t, "b が返信したあとの返信を送った", late.Notify, map[int64]string{d.b: NotifyReasonDM})
	e = edit(late.Message.ID, "@"+bLogin+" b のあと", MentionInput{IDs: []string{bLogin}})
	wantTargets(t, "b が返信したあとの返信の編集で @b を足した", e.Notify, map[int64]string{})
}

// PR のレビュー（Claude）で見つかった：@channel を残したまま名前を消したとき、名前だけで届いていた人
// （@channel のあとにチャンネルに入った人・書いた本人）は宛先から外す（Q-166）。@channel でも届いていた人は残す。
func TestMentionChannelKeptNameRemoved(t *testing.T) {
	w := mnNew(t)
	ch := w.newChannel(t, true, w.a, w.b)
	sent := w.sendIn(t, ch, w.a, "@channel 告知", MentionInput{Channel: true})
	w.wantRows(t, "@channel で送った", sent.Message.ID, map[int64]bool{w.b: false})

	// c は @channel のあとに入った。編集で c・b・本人 a を名前で呼ぶ。
	tJoinConversation(t, w.pool, ch, w.c)
	e := w.edit(t, ch, w.a, sent.Message.ID, "@channel 告知 "+w.at(t, w.c, w.b, w.a), MentionInput{Channel: true, IDs: w.ids(t, w.c, w.b, w.a)})
	wantTargets(t, "名前を足した", e.Notify, map[int64]string{w.c: NotifyReasonMention})
	w.wantRows(t, "名前を足した", sent.Message.ID, map[int64]bool{w.a: true, w.b: true, w.c: true})

	// @channel は残し、名前を全部消す：@channel で届いていた b だけが残る（by_name いいえに戻る）。
	e = w.edit(t, ch, w.a, sent.Message.ID, "@channel 告知", MentionInput{Channel: true})
	wantTargets(t, "名前を消した", e.Notify, map[int64]string{})
	w.wantRows(t, "名前を消した", sent.Message.ID, map[int64]bool{w.b: false})

	// c をもう一度名前で呼べば、新しく足したものとして通知する（消したあとに足し直した。F-18）。
	e = w.edit(t, ch, w.a, sent.Message.ID, "@channel 告知 "+w.at(t, w.c), MentionInput{Channel: true, IDs: w.ids(t, w.c)})
	wantTargets(t, "c を足し直した", e.Notify, map[int64]string{w.c: NotifyReasonMention})

	// @channel を消すと、名前で呼ばれた c だけが残る。
	e = w.edit(t, ch, w.a, sent.Message.ID, "告知 "+w.at(t, w.c), MentionInput{IDs: w.ids(t, w.c)})
	wantTargets(t, "@channel を消した", e.Notify, map[int64]string{})
	w.wantRows(t, "@channel を消した", sent.Message.ID, map[int64]bool{w.c: true})
}

// ID の一覧は先頭の mentionExamineLimit 件だけを見る（大きな一覧で、鍵を持ったまま時間を使わない）。
func TestMentionCleanIDsExamineLimit(t *testing.T) {
	body := "@target_one と @target_two"
	junk := func(n int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf("nobody%03d", i)
		}
		return out
	}
	early := append(append(junk(10), "target_one"), junk(400)...)
	if got := cleanMentionIDs(body, early); !slices.Equal(got, []string{"target_one"}) {
		t.Errorf("先頭近くの ID = %v、ほしいのは [target_one]", got)
	}
	late := append(junk(mentionExamineLimit), "target_two")
	if got := cleanMentionIDs(body, late); len(got) != 0 {
		t.Errorf("%d 件目より後の ID は見ないはず：%v", mentionExamineLimit, got)
	}
}

// mentionWordsInBody は、hasMentionText と同じ読み方をする（ID ごとに本文を読み直さない形に変えても、結果は変わらない）。
func TestMentionWordsInBodySameAsHasMentionText(t *testing.T) {
	bodies := []string{
		"@raise こんにちは",
		"a@raise.com",
		"@raise_2x と @RAISE",
		"(@raise) @abc @abcdefghijklmnopqrst",
		"@abcdefghijklmnopqrstu @abcd",
		"@@raise @raise@raise",
		"全角＠raise と @raise。",
	}
	// ID は 3〜20 文字（それ以外の長さは、cleanMentionIDs がその前に外す）。20 文字ちょうどと、その前後の言葉を入れる。
	ids := []string{"raise", "raise_2x", "abc", "abcdefghijklmnopqrst"}
	for _, body := range bodies {
		words := mentionWordsInBody(body)
		for _, id := range ids {
			if got, want := words[id], hasMentionText(body, id); got != want {
				t.Errorf("本文 %q の %q：mentionWordsInBody = %v、hasMentionText = %v", body, id, got, want)
			}
		}
	}
}
