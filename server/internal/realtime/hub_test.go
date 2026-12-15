package realtime

import (
	"fmt"
	"sync"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// テストの決まり：
//   - DB は使わない。Hub だけを、設計書（機能定義書 2.1）と約束どおりに動かす。
//   - 時間で待たない（要件定義書の Q-275）。Hub は、配る・閉じる・数えるを、呼んだ処理の中で
//     全部済ませる作り（受け箱へは待たずに入れ、別に走る処理を持たない）なので、
//     Publish・Unsubscribe・CloseSession・Shutdown が返った時点で結果は決まっている。
//     だから「届いた」「届いていない」「閉じた」「開いている」は、その場で見る。
//     （Hub が別に走る処理で配る作りに変わったら、ここの確かめは落ちる。そのときは目印で待つ形に直す。）
//   - 別に走らせた処理の終わりを待つときだけ、testwait の見切りを使う（合否には使わない）。

// recvEvent は、受け箱にもう入っている知らせを 1 つ取り出し、ほかに残っていないことも確かめる。
// （同じ知らせを 2 回配るまちがいを見逃さないため。どの使い方も、配った直後にちょうど 1 つを取り出す場面。）
func recvEvent(t *testing.T, s *Subscriber, label string) Event {
	t.Helper()
	var got Event
	select {
	case got = <-s.Events():
	default:
		t.Fatalf("%s: 知らせが受け箱に入っていません", label)
	}
	select {
	case extra := <-s.Events():
		t.Fatalf("%s: 知らせが 1 つより多く入っています（%+v のあとに %+v）", label, got, extra)
	default:
	}
	return got
}

// wantNoEvent は、受け箱が空であることを確かめる。
func wantNoEvent(t *testing.T, s *Subscriber, label string) {
	t.Helper()
	select {
	case ev := <-s.Events():
		t.Fatalf("%s: 届かないはずの知らせが届きました: %+v", label, ev)
	default:
	}
}

// wantClosed は、線がもう閉じられていて、理由が want であることを確かめる。
func wantClosed(t *testing.T, s *Subscriber, want CloseReason, label string) {
	t.Helper()
	select {
	case <-s.Done():
	default:
		t.Fatalf("%s: 線が閉じられていません", label)
	}
	if got := s.Reason(); got != want {
		t.Errorf("%s: Reason = %v、ほしいのは %v", label, got, want)
	}
}

// wantOpen は、線がまだ閉じられていないことを確かめる。
func wantOpen(t *testing.T, s *Subscriber, label string) {
	t.Helper()
	select {
	case <-s.Done():
		t.Fatalf("%s: 閉じてはいけない線が閉じられました（Reason = %v）", label, s.Reason())
	default:
	}
}

// wantCount は、今の Count が want であることを確かめる。
func wantCount(t *testing.T, h *Hub, want int, label string) {
	t.Helper()
	if got := h.Count(); got != want {
		t.Fatalf("%s: Count = %d、ほしいのは %d", label, got, want)
	}
}

func msgEvent(seq int64) Event {
	return Event{Type: TypeMessage, WorkspaceID: 1, ConversationID: 2, Seq: seq}
}

// Publish は、その人の全部の線に届き、ほかの人の線には届かない。
func TestPublishReachesAllOfTheUsersConnections(t *testing.T) {
	h := NewHub()
	a1 := h.Subscribe(1, "key-a1")
	a2 := h.Subscribe(1, "key-a2")
	b := h.Subscribe(2, "key-b")
	if h.Count() != 3 {
		t.Fatalf("Count = %d、ほしいのは 3", h.Count())
	}

	ev := msgEvent(7)
	h.Publish([]int64{1}, ev)

	if got := recvEvent(t, a1, "a1"); got != ev {
		t.Errorf("a1 = %+v、ほしいのは %+v", got, ev)
	}
	if got := recvEvent(t, a2, "a2"); got != ev {
		t.Errorf("a2 = %+v、ほしいのは %+v", got, ev)
	}
	wantNoEvent(t, b, "ほかの人の線")

	// 相手が複数のときは、その全員に届く。
	h.Publish([]int64{1, 2}, msgEvent(8))
	for name, s := range map[string]*Subscriber{"a1": a1, "a2": a2, "b": b} {
		if got := recvEvent(t, s, name); got.Seq != 8 {
			t.Errorf("%s の seq = %d、ほしいのは 8", name, got.Seq)
		}
	}

	// つながっていない人・空の一覧に配っても、落ちない。
	h.Publish([]int64{999}, msgEvent(9))
	h.Publish(nil, msgEvent(9))
	wantNoEvent(t, a1, "つながっていない人あての知らせ")
}

// Unsubscribe のあとは届かず、Done が閉じ、理由は ReasonUnsubscribed。2 回呼んでも落ちない。
func TestUnsubscribe(t *testing.T) {
	h := NewHub()
	s := h.Subscribe(1, "key")
	other := h.Subscribe(1, "key-other")

	h.Unsubscribe(s)
	wantClosed(t, s, ReasonUnsubscribed, "Unsubscribe")
	if h.Count() != 1 {
		t.Errorf("Count = %d、ほしいのは 1", h.Count())
	}

	h.Publish([]int64{1}, msgEvent(1))
	wantNoEvent(t, s, "外した線")
	if got := recvEvent(t, other, "残った線"); got.Seq != 1 {
		t.Errorf("残った線の seq = %d", got.Seq)
	}

	// 2 回目（と、外れたあとの 3 回目）も落ちず、理由も変わらない。
	h.Unsubscribe(s)
	h.Unsubscribe(s)
	if s.Reason() != ReasonUnsubscribed {
		t.Errorf("2 回呼んだあとの Reason = %v", s.Reason())
	}
	if h.Count() != 1 {
		t.Errorf("2 回呼んだあとの Count = %d、ほしいのは 1", h.Count())
	}
}

// Broadcast は、つながっている全員に届く。
func TestBroadcastReachesEveryone(t *testing.T) {
	h := NewHub()
	subs := []*Subscriber{
		h.Subscribe(1, "k1"),
		h.Subscribe(1, "k2"),
		h.Subscribe(2, "k3"),
		h.Subscribe(3, ""),
	}
	h.Broadcast(Event{Type: TypeResync})
	for i, s := range subs {
		if got := recvEvent(t, s, fmt.Sprintf("線 %d", i)); got.Type != TypeResync {
			t.Errorf("線 %d の type = %q", i, got.Type)
		}
	}
	// つながっている線がないときも落ちない。
	NewHub().Broadcast(Event{Type: TypeResync})
}

// CloseSession は、その札の線だけを閉じる。同じ人の別の札の線は残る。
func TestCloseSessionClosesOnlyThatSession(t *testing.T) {
	h := NewHub()
	target1 := h.Subscribe(1, "key-target")
	target2 := h.Subscribe(1, "key-target") // 同じ札の 2 本目の線（タブが 2 つ）
	sameUser := h.Subscribe(1, "key-other")
	otherUser := h.Subscribe(2, "key-third")

	h.CloseSession("key-target")

	wantClosed(t, target1, ReasonLoggedOut, "札の 1 本目")
	wantClosed(t, target2, ReasonLoggedOut, "札の 2 本目")
	wantOpen(t, sameUser, "同じ人の別の札")
	wantOpen(t, otherUser, "別の人の札")
	if h.Count() != 2 {
		t.Errorf("Count = %d、ほしいのは 2", h.Count())
	}

	// 残った線には、変わらず届く。閉じた線には届かない。
	h.Publish([]int64{1}, msgEvent(3))
	if got := recvEvent(t, sameUser, "残った線"); got.Seq != 3 {
		t.Errorf("seq = %d", got.Seq)
	}
	wantNoEvent(t, target1, "閉じた線")

	// 知らない札を閉じても、何も起きない。
	h.CloseSession("key-unknown")
	if h.Count() != 2 {
		t.Errorf("知らない札のあとの Count = %d、ほしいのは 2", h.Count())
	}
}

// 空の札 "" では、何も閉じない（札を持たない線を、まとめて閉じない）。
func TestCloseSessionWithEmptyKeyClosesNothing(t *testing.T) {
	h := NewHub()
	noKey1 := h.Subscribe(1, "")
	noKey2 := h.Subscribe(2, "")
	keyed := h.Subscribe(1, "key")

	h.CloseSession("")

	wantOpen(t, noKey1, "札なしの線 1")
	wantOpen(t, noKey2, "札なしの線 2")
	wantOpen(t, keyed, "札つきの線")
	if h.Count() != 3 {
		t.Errorf("Count = %d、ほしいのは 3", h.Count())
	}
}

// 受け取らない線は、BufferSize をこえると、その線だけ ReasonSlow で閉じる。
// 配る側は止まらず、ほかの線には全部届く。
func TestSlowSubscriberIsClosedAndOthersKeepReceiving(t *testing.T) {
	h := NewHub()
	slow := h.Subscribe(1, "key-slow")
	fast := h.Subscribe(1, "key-fast")

	total := BufferSize + 10
	finished := make(chan struct{})
	received := make([]int64, 0, total)
	var failure string

	// 配る側。1 つ配るごとに、速い線から取り出す（速い線の入れ物があふれないように）。
	// Publish が返った時点で受け箱に入っているので、その場で取り出す（待たない）。
	// 別に走らせるのは、Publish が受け取らない線に引きずられて止まったときに、見切りで気づくため。
	go func() {
		defer close(finished)
		for i := 1; i <= total; i++ {
			h.Publish([]int64{1}, msgEvent(int64(i)))
			select {
			case ev := <-fast.Events():
				received = append(received, ev.Seq)
			default:
				failure = fmt.Sprintf("%d 個目が速い線に届いていません", i)
				return
			}
		}
	}()

	select {
	case <-finished:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("配る側が止まりました（受け取らない線に引きずられています）")
	}
	if failure != "" {
		t.Fatal(failure)
	}

	for i, seq := range received {
		if seq != int64(i+1) {
			t.Fatalf("速い線の %d 個目の seq = %d、ほしいのは %d（順番どおり、抜けなし）", i+1, seq, i+1)
		}
	}
	if len(received) != total {
		t.Fatalf("速い線に届いた数 = %d、ほしいのは %d", len(received), total)
	}

	wantClosed(t, slow, ReasonSlow, "遅い線")
	wantOpen(t, fast, "速い線")
	wantCount(t, h, 1, "遅い線を外したあと")
}

// Shutdown は、全部閉じる。そのあとの Subscribe は、すぐ閉じた線を返す。Publish しても落ちない。
func TestShutdown(t *testing.T) {
	h := NewHub()
	a := h.Subscribe(1, "k1")
	b := h.Subscribe(2, "k2")

	h.Shutdown()

	wantClosed(t, a, ReasonShutdown, "a")
	wantClosed(t, b, ReasonShutdown, "b")
	wantCount(t, h, 0, "Shutdown のあと")

	late := h.Subscribe(3, "k3")
	wantClosed(t, late, ReasonShutdown, "Shutdown のあとの Subscribe")
	if h.Count() != 0 {
		t.Errorf("Shutdown のあとの Subscribe で Count = %d、ほしいのは 0", h.Count())
	}

	// 閉じたあとに配っても・外しても・もう一度止めても、落ちない。
	h.Publish([]int64{1, 2, 3}, msgEvent(1))
	h.Broadcast(Event{Type: TypeResync})
	h.CloseSession("k1")
	h.Unsubscribe(a)
	h.Unsubscribe(late)
	h.Shutdown()
}

// 同時：たくさんの goroutine から混ぜて呼んでも落ちず、最後に Count が 0 になる。
// go test -race で動かして意味がある形（共有の Hub を、全員が同時に触る）。
func TestConcurrentUse(t *testing.T) {
	h := NewHub()
	const workers = 40
	const rounds = 30

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			user := int64(w % 5)
			key := fmt.Sprintf("key-%d", w%7)
			for i := 0; i < rounds; i++ {
				s := h.Subscribe(user, key)
				h.Publish([]int64{user, (user + 1) % 5}, msgEvent(int64(i)))
				h.Broadcast(Event{Type: TypePing})
				if i%3 == 0 {
					h.CloseSession(fmt.Sprintf("key-%d", (w+i)%7))
				}
				// 受け取らずに外す線と、受け取ってから外す線を混ぜる。
				if i%2 == 0 {
					select {
					case <-s.Events():
					default:
					}
				}
				h.Unsubscribe(s)
				h.Unsubscribe(s)
			}
		}(w)
	}

	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-testwait.After(): // 見切り（合否ではない）
		t.Fatal("同時の呼び出しが終わりません（止まっています）")
	}
	wantCount(t, h, 0, "全部の線を外したあと")
}
