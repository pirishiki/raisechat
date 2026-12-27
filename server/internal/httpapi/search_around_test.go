package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 検索の結果から移る「そのメッセージのまわりを読む」（Q-214）のテスト。
// 根拠は設計書だけ：機能定義書 F-19「そのメッセージへ移る」・F-11・F-14・F-22、要件定義書 Q-214、約束（search16-contract.md の 2）。
// 作った側のプログラムは読まずに書いている。作りに合わせて直さないこと。
// 場面の番号（S28 など）は、テストの依頼で決めた番号。
// 道具（srch で始まるもの）は search_test.go と共有。

// srchTrack は、送ったメッセージ 1 つ（本流か、あるスレッドの返信か）。
type srchTrack struct {
	ID, Seq int64
	Visible bool // 消されていない（消されて返信もないものは、読んだ一覧に出ない）
}

// srchBuildMain は、本流のメッセージを n 個送る。3 個ごとに、その直後に返信を 1 つ付ける
// （返信も会話の通し番号を使うので、本流の通し番号は飛び飛びになる）。本流だけの記録を返す。
func srchBuildMain(t *testing.T, e memEnv, p memP, conv int64, tok string, n int) []srchTrack {
	t.Helper()
	var main []srchTrack
	for i := 1; i <= n; i++ {
		m := edxSend(t, e, p, conv, fmt.Sprintf("%s 本流%d", tok, i))
		main = append(main, srchTrack{ID: m.ID, Seq: m.Seq, Visible: true})
		if i%3 == 0 {
			thxMustReply(t, e, p, conv, m.ID, fmt.Sprintf("%s 返信%d", tok, i))
		}
	}
	return main
}

// srchWindow は、通し番号 n の「まわり」の、あるべき中身：n より小さい最大 25 件と、n 以上の最大 25 件（古い順）。
// 消されて見えないものは数えない。
func srchWindow(tr []srchTrack, n int64) (ids []int64, hasOlder, hasNewer bool) {
	var before, after []int64
	for _, m := range tr {
		if !m.Visible {
			continue
		}
		if m.Seq < n {
			before = append(before, m.ID)
		} else {
			after = append(after, m.ID)
		}
	}
	if len(before) > 25 {
		hasOlder = true
		before = before[len(before)-25:]
	}
	if len(after) > 25 {
		hasNewer = true
		after = after[:25]
	}
	return append(before, after...), hasOlder, hasNewer
}

func srchAroundMain(t *testing.T, e memEnv, p memP, conv int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return call(t, e.h, http.MethodGet, msgPath(e.wid, conv, query), nil, p.c, nil)
}

func srchAroundThread(t *testing.T, e memEnv, p memP, conv, parent int64, query string) *httptest.ResponseRecorder {
	t.Helper()
	return thxRead(t, e, p, conv, parent, query)
}

func srchMsgIDs(ms []msgJSON) []int64 {
	out := make([]int64, 0, len(ms))
	for _, m := range ms {
		out = append(out, m.ID)
	}
	return out
}

// srchWantAroundMain は、本流の around の返事が、あるべき中身か（古い順・has_older・has_newer・last_change・last_seq）。
func srchWantAroundMain(t *testing.T, label string, rec *httptest.ResponseRecorder, tr []srchTrack, n int64) {
	t.Helper()
	list := msgDecodeList(t, rec)
	for _, key := range []string{`"last_change":`, `"last_seq":`, `"has_older":`, `"has_newer":`} {
		if !strings.Contains(rec.Body.String(), key) {
			t.Errorf("%s: 返事に %s がありません: %s", label, key, rec.Body.String())
		}
	}
	wantIDs, older, newer := srchWindow(tr, n)
	got := srchMsgIDs(list.Messages)
	if fmt.Sprint(got) != fmt.Sprint(wantIDs) {
		t.Errorf("%s（around=%d）: 中身 = %v、ほしいのは %v", label, n, got, wantIDs)
	}
	if list.HasOlder != older || list.HasNewer != newer {
		t.Errorf("%s（around=%d）: has_older / has_newer = %v / %v、ほしいのは %v / %v", label, n, list.HasOlder, list.HasNewer, older, newer)
	}
	for i := 1; i < len(list.Messages); i++ {
		if list.Messages[i].Seq <= list.Messages[i-1].Seq {
			t.Errorf("%s: 古い順になっていません: %v", label, srchMsgIDs(list.Messages))
			break
		}
	}
	for _, m := range list.Messages {
		var parent struct{}
		_ = parent
		if strings.Contains(m.Body, " 返信") {
			t.Errorf("%s: 本流の around に返信（%q）が入っています", label, m.Body)
		}
	}
}

// S28：本流で、N より小さい 25 件と、N 以上の 25 件（古い順）。has_older・has_newer。返信は本流の around に入らない。
func TestSearchAroundS28MainStream(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	main := srchBuildMain(t, e, o, e.pub, tok, 90)
	for _, idx := range []int{40, 25, 26, 63, 30} {
		n := main[idx].Seq
		srchWantAroundMain(t, fmt.Sprintf("本流 %d 番目", idx), srchAroundMain(t, e, o, e.pub, "around="+itoa(n)), main, n)
	}
	// 返信の通し番号を指しても、本流の行だけを数える（N 以上は、次の本流から）。
	// 返信は 3 個ごと（12 個目＝添字 11 のすぐ後）に付くので、main[11].Seq+1 は返信の通し番号。
	replySeq := main[11].Seq + 1
	if main[12].Seq != replySeq+1 {
		t.Fatalf("通し番号 %d が返信になっていません（次の本流 = %d）", replySeq, main[12].Seq)
	}
	rec := srchAroundMain(t, e, o, e.pub, "around="+itoa(replySeq))
	srchWantAroundMain(t, "通し番号が返信のもの", rec, main, replySeq)
}

// S54：会話の最初・最後のあたり → 片側は少なく、has_* が false。
func TestSearchAroundS54Edges(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	main := srchBuildMain(t, e, o, e.pub, tok, 60)
	last := main[len(main)-1].Seq
	cases := []struct {
		name string
		n    int64
	}{
		{"一番古い", main[0].Seq},
		{"2 番目", main[1].Seq},
		{"最初から 3 番目", main[2].Seq},
		{"最後から 2 番目", main[len(main)-2].Seq},
		{"一番新しい", last},
		{"一番新しいより先の番号", last + 100},
		{"1", 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srchWantAroundMain(t, tc.name, srchAroundMain(t, e, o, e.pub, "around="+itoa(tc.n)), main, tc.n)
		})
	}
	// 具体的な形：一番古い N は、older が空で has_older false。
	first := msgDecodeList(t, srchAroundMain(t, e, o, e.pub, "around="+itoa(main[0].Seq)))
	if first.HasOlder || !first.HasNewer || len(first.Messages) != 25 {
		t.Errorf("一番古い N: 件数 = %d・has_older = %v・has_newer = %v", len(first.Messages), first.HasOlder, first.HasNewer)
	}
	end := msgDecodeList(t, srchAroundMain(t, e, o, e.pub, "around="+itoa(last)))
	if end.HasNewer || !end.HasOlder || len(end.Messages) != 26 {
		t.Errorf("一番新しい N: 件数 = %d・has_older = %v・has_newer = %v", len(end.Messages), end.HasOlder, end.HasNewer)
	}
}

// S29：N が消されていても、その場所のまわりを返す。
func TestSearchAroundS29DeletedTarget(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	main := srchBuildMain(t, e, o, e.pub, tok, 90)
	target := main[40] // 返信は付いていない（返信は 3 個ごと：41 個目に付く）
	edxNoContent(t, edxDelete(t, e, o, e.pub, target.ID), "削除")
	list := msgDecodeList(t, srchAroundMain(t, e, o, e.pub, "around="+itoa(target.Seq)))
	if len(list.Messages) == 0 {
		t.Fatal("消された N のまわりが空です")
	}
	var before, after []int64
	for _, m := range list.Messages {
		if m.ID == target.ID {
			t.Errorf("消されたメッセージが入っています")
		}
		if m.Seq < target.Seq {
			before = append(before, m.ID)
		} else {
			after = append(after, m.ID)
		}
	}
	if len(before) != 25 || before[len(before)-1] != main[39].ID {
		t.Errorf("N より前 = %d 件（最後 %v）、25 件で最後は N の 1 つ前のはず", len(before), before)
	}
	// 数えるのは出す行だけ。消された N は数えず、N の次から 25 件（F-19「そのメッセージへ移る」）。
	if len(after) != 25 || after[0] != main[41].ID {
		t.Errorf("N 以降 = %d 件（先頭 %v）、25 件で先頭は N の 1 つ後のはず", len(after), after)
	}
	if !list.HasOlder || !list.HasNewer {
		t.Errorf("has_older / has_newer = %v / %v、どちらも true のはず", list.HasOlder, list.HasNewer)
	}
}

// S30：読めない会話 → 404。削除されたチャンネル → 今の読み方と同じ断り。ログインしていない → 401。
func TestSearchAroundS30Unreadable(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.priv, tok)
	r := thxMustReply(t, e, o, e.priv, m.ID, tok+" 返信")
	_ = r
	outsider := srchMember(t, e) // priv に入っていない
	del := e.mustCreate(t, "gone4", false)
	dm := edxSend(t, e, o, del.ID, tok)
	e.wantNoContent(t, e.act(t, e.c, del.ID, "delete", nil), "チャンネルの削除")
	other := e.fresh(t)
	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	dmConv := dmtMustStart(t, e, a, b.id)
	dmMsg := edxSend(t, e, a, dmConv, tok)

	// 本流：今の読み方（around なし）と、断りが全く同じ。
	type target struct {
		name string
		p    memP
		conv int64
		n    int64
	}
	for _, tg := range []target{
		{"入っていないプライベート", outsider, e.priv, m.Seq},
		{"ない会話", o, 999999999, 1},
		{"他人の DM", o, dmConv, dmMsg.Seq},
		{"ほかのワークスペースの会話", o, other.cid, 1},
		{"削除されたチャンネル（オーナー）", o, del.ID, dm.Seq},
		{"削除されたチャンネル（ほかの人）", outsider, del.ID, dm.Seq},
		{"ワークスペースにいない人", e.newPerson(t, "left"), e.pub, 1},
	} {
		plain := srchAroundMain(t, e, tg.p, tg.conv, "")
		around := srchAroundMain(t, e, tg.p, tg.conv, "around="+itoa(tg.n))
		if plain.Code == http.StatusOK {
			t.Errorf("%s: 今の読み方が 200 です（テストの用意が違う）", tg.name)
			continue
		}
		if around.Code != plain.Code || around.Body.String() != plain.Body.String() {
			t.Errorf("%s: around の断り = %d %s、今の読み方 = %d %s", tg.name, around.Code, around.Body.String(), plain.Code, plain.Body.String())
		}
	}
	// 入っていないプライベートは 404「見つかりません」。
	memWant(t, srchAroundMain(t, e, outsider, e.priv, "around="+itoa(m.Seq)), "プライベート", http.StatusNotFound, "not_found", srchMsgNotFound)
	// スレッドも同じ。
	for _, tg := range []target{
		{"入っていないプライベート", outsider, e.priv, r.Seq},
		{"ない会話", o, 999999999, 1},
		{"他人の DM", o, dmConv, dmMsg.Seq},
		{"ほかのワークスペースの会話", o, other.cid, 1},
		{"削除されたチャンネル", o, del.ID, dm.Seq},
	} {
		parent := m.ID
		if tg.conv != e.priv {
			parent = dm.ID
		}
		plain := srchAroundThread(t, e, tg.p, tg.conv, parent, "")
		around := srchAroundThread(t, e, tg.p, tg.conv, parent, "around="+itoa(tg.n))
		if plain.Code == http.StatusOK {
			t.Errorf("スレッド %s: 今の読み方が 200 です（テストの用意が違う）", tg.name)
			continue
		}
		if around.Code != plain.Code || around.Body.String() != plain.Body.String() {
			t.Errorf("スレッド %s: around の断り = %d %s、今の読み方 = %d %s", tg.name, around.Code, around.Body.String(), plain.Code, plain.Body.String())
		}
	}
	// ログインしていない。
	rec := call(t, e.h, http.MethodGet, msgPath(e.wid, e.pub, "around=1"), nil, nil, nil)
	memWant(t, rec, "ログインしていない（本流）", http.StatusUnauthorized, "unauthenticated", "")
	rec = call(t, e.h, http.MethodGet, thxRepliesPath(e, e.pub, m.ID, "around=1"), nil, nil, nil)
	memWant(t, rec, "ログインしていない（スレッド）", http.StatusUnauthorized, "unauthenticated", "")
}

// S53：スレッドの返信の around（長いスレッド、60 件以上）。親のスレッドの返信だけを数える。
func TestSearchAroundS53Thread(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	parent := edxSend(t, e, o, e.pub, tok+" 親")
	other := edxSend(t, e, o, e.pub, tok+" ほかの親")
	var replies []srchTrack
	for i := 1; i <= 70; i++ {
		r := thxMustReply(t, e, o, e.pub, parent.ID, fmt.Sprintf("%s 返信%d", tok, i))
		replies = append(replies, srchTrack{ID: r.ID, Seq: r.Seq, Visible: true})
		if i%4 == 0 { // ほかのスレッドの返信・本流の発言が混ざる。
			thxMustReply(t, e, o, e.pub, other.ID, fmt.Sprintf("%s ほかの返信%d", tok, i))
		}
		if i%10 == 0 {
			edxSend(t, e, o, e.pub, fmt.Sprintf("%s 本流%d", tok, i))
		}
	}
	check := func(label string, n int64, rec *httptest.ResponseRecorder) {
		t.Helper()
		th := thxDecodeThread(t, rec)
		if th.Parent.ID != parent.ID {
			t.Errorf("%s: parent = %d、ほしいのは %d", label, th.Parent.ID, parent.ID)
		}
		want, older, newer := srchWindow(replies, n)
		var got []int64
		for _, m := range th.Messages {
			got = append(got, m.ID)
			if m.ParentID == nil || *m.ParentID != parent.ID {
				t.Errorf("%s: 返信の parent_id = %v", label, m.ParentID)
			}
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s（around=%d）: 中身 = %v、ほしいのは %v", label, n, got, want)
		}
		if *th.HasOlder != older || *th.HasNewer != newer {
			t.Errorf("%s: has_older / has_newer = %v / %v、ほしいのは %v / %v", label, *th.HasOlder, *th.HasNewer, older, newer)
		}
	}
	for _, idx := range []int{35, 0, 1, 25, 26, 44, 45, 68, 69} {
		n := replies[idx].Seq
		check(fmt.Sprintf("返信 %d 番目", idx+1), n, srchAroundThread(t, e, o, e.pub, parent.ID, "around="+itoa(n)))
	}
	// 返信の外の番号（親の通し番号）でも、その親の返信だけで数える。
	check("親の通し番号", parent.Seq, srchAroundThread(t, e, o, e.pub, parent.ID, "around="+itoa(parent.Seq)))
	// 本流の around に、返信は入らない（本流の行だけ）。
	list := msgDecodeList(t, srchAroundMain(t, e, o, e.pub, "around="+itoa(parent.Seq)))
	for _, m := range list.Messages {
		if strings.Contains(m.Body, "返信") {
			t.Errorf("本流の around に返信が入っています: %q", m.Body)
		}
	}
}

// S55：入っていないパブリックは読める（今の「のぞく」と同じ）。本流もスレッドも。
func TestSearchAroundS55PeekPublic(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	main := srchBuildMain(t, e, o, e.pub, tok, 40)
	parent := main[2]
	r := thxMustReply(t, e, o, e.pub, parent.ID, tok+" 返信")
	v := srchMember(t, e) // pub に入っていない
	n := main[20].Seq
	srchWantAroundMain(t, "のぞく（本流）", srchAroundMain(t, e, v, e.pub, "around="+itoa(n)), main, n)
	th := thxDecodeThread(t, srchAroundThread(t, e, v, e.pub, parent.ID, "around="+itoa(r.Seq)))
	if th.Parent.ID != parent.ID || len(th.Messages) == 0 {
		t.Errorf("のぞく（スレッド）: parent = %d・返信 %d 件", th.Parent.ID, len(th.Messages))
	}
	// のぞいても、チャンネルに入った状態にはならない。
	if n := wsCount(t, e.pool, `SELECT count(*) FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, e.pub, v.id); n != 0 {
		t.Errorf("のぞいたら入った状態になっています")
	}
}

// around を、before・after・changed_after と一緒に付けた・2 つ付けた・形が違う（0 以下・数でない）→ 400 bad_request。
func TestSearchAroundBadQuery(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, tok)
	r := thxMustReply(t, e, o, e.pub, m.ID, tok+" 返信")
	_ = r
	common := []string{
		"around=0", "around=-1", "around=abc", "around=1.5", "around=99999999999999999999", "around=%20",
		"around=1&around=2", "around=1&before=5", "around=1&after=0", "before=5&around=1", "after=0&around=1",
	}
	stream := append(append([]string{}, common...), "around=1&changed_after=0", "changed_after=0&around=1")
	for _, q := range stream {
		t.Run("本流 "+q, func(t *testing.T) {
			memWant(t, srchAroundMain(t, e, o, e.pub, q), q, http.StatusBadRequest, "bad_request", srchMsgBadRequest)
		})
	}
	for _, q := range common {
		t.Run("スレッド "+q, func(t *testing.T) {
			memWant(t, srchAroundThread(t, e, o, e.pub, m.ID, q), q, http.StatusBadRequest, "bad_request", srchMsgBadRequest)
		})
	}
	// 正しい書き方は通る。
	for _, q := range []string{"around=1", "around=" + itoa(m.Seq)} {
		if rec := srchAroundMain(t, e, o, e.pub, q); rec.Code != http.StatusOK {
			t.Errorf("本流 %s = %d（%s）、200 のはず", q, rec.Code, rec.Body.String())
		}
		if rec := srchAroundThread(t, e, o, e.pub, m.ID, q); rec.Code != http.StatusOK {
			t.Errorf("スレッド %s = %d（%s）、200 のはず", q, rec.Code, rec.Body.String())
		}
	}
}

// S29（消された親）：返信が残っている消された親は、本流に出す行なので、N 自身として数える（F-19「そのメッセージへ移る」）。
func TestSearchAroundS29DeletedParentWithReplies(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	main := srchBuildMain(t, e, o, e.pub, tok, 60)
	target := main[29] // 30 個目。返信が付いている（3 個ごと）
	edxNoContent(t, edxDelete(t, e, o, e.pub, target.ID), "返信のある親の削除")
	list := msgDecodeList(t, srchAroundMain(t, e, o, e.pub, "around="+itoa(target.Seq)))
	srchWantAroundMain(t, "返信の残る消された親", srchAroundMain(t, e, o, e.pub, "around="+itoa(target.Seq)), main, target.Seq)
	found := false
	for _, m := range list.Messages {
		if m.ID == target.ID {
			found = true
			if m.Body != "" {
				t.Errorf("消された親の本文 = %q、空のはず", m.Body)
			}
		}
	}
	if !found {
		t.Errorf("返信の残る消された親 %d が、まわりに入っていません", target.ID)
	}
}

// S53（消された返信）：スレッドの窓の中に消された返信があれば、数えずに、その先から数える。
func TestSearchAroundS53ThreadWithDeletedReplies(t *testing.T) {
	e := newMemEnvNoLimits(t)
	o := e.ownerP()
	tok := srchTok(t)
	parent := edxSend(t, e, o, e.pub, tok+" 親")
	var replies []srchTrack
	for i := 1; i <= 70; i++ {
		r := thxMustReply(t, e, o, e.pub, parent.ID, fmt.Sprintf("%s 返信%d", tok, i))
		replies = append(replies, srchTrack{ID: r.ID, Seq: r.Seq, Visible: true})
	}
	// N のまわりと、N 自身を消す。
	for _, idx := range []int{20, 30, 34, 35, 40, 50} {
		edxNoContent(t, edxDelete(t, e, o, e.pub, replies[idx].ID), "返信の削除")
		replies[idx].Visible = false
	}
	n := replies[35].Seq
	th := thxDecodeThread(t, srchAroundThread(t, e, o, e.pub, parent.ID, "around="+itoa(n)))
	want, older, newer := srchWindow(replies, n)
	var got []int64
	for _, m := range th.Messages {
		got = append(got, m.ID)
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("中身 = %v、ほしいのは %v", got, want)
	}
	if *th.HasOlder != older || *th.HasNewer != newer {
		t.Errorf("has_older / has_newer = %v / %v、ほしいのは %v / %v", *th.HasOlder, *th.HasNewer, older, newer)
	}
}

// Q-219：検索から移ったとき（本流の around）も、会話を開いたときと同じく、
// 入っている会話なら「どこまで読んだか」（read_seq）、DM なら相手（dm_partner）を返す。入っていないパブリックには read_seq を付けない。
func TestSearchAroundOpeningExtras(t *testing.T) {
	e := newMemEnv(t)
	o := e.ownerP()
	tok := srchTok(t)
	m := edxSend(t, e, o, e.pub, tok)
	around := "around=" + itoa(m.Seq)

	joined := srchAroundMain(t, e, o, e.pub, around)
	if !strings.Contains(joined.Body.String(), `"read_seq":`) {
		t.Errorf("入っている会話の around に read_seq がありません: %s", joined.Body.String())
	}
	v := srchMember(t, e) // pub に入っていない
	peek := srchAroundMain(t, e, v, e.pub, around)
	if peek.Code != http.StatusOK || strings.Contains(peek.Body.String(), `"read_seq":`) {
		t.Errorf("入っていないパブリックの around = %d・%s（read_seq なしのはず）", peek.Code, peek.Body.String())
	}

	a, b := e.newPerson(t, "active"), e.newPerson(t, "active")
	dm := dmtMustStart(t, e, a, b.id)
	dmMsg := edxSend(t, e, a, dm, tok+" DM")
	rec := srchAroundMain(t, e, a, dm, "around="+itoa(dmMsg.Seq))
	var body struct {
		DMPartner *struct {
			ID int64 `json:"id"`
		} `json:"dm_partner"`
		ReadSeq *int64 `json:"read_seq"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.DMPartner == nil || body.DMPartner.ID != b.id || body.ReadSeq == nil {
		t.Errorf("DM の around：dm_partner = %+v・read_seq = %v（相手 %d と read_seq があるはず）", body.DMPartner, body.ReadSeq, b.id)
	}
}
