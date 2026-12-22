package bench

// 確かめる決まり：DB 設計書 7.7「L-70 3 全マス」の表 D（既読の送信 `ReadSender`。見ているタブだけ）と K6・N2・N3・N6。
// 1 マス 1 本。テストの名前は D-状態-出来事。
//   状態：S0＝返事待ち 0・止める前／S1＝返事待ち 1 以上・止める前／SD＝止めた（止める合図のあと）
//   出来事：Rgt＝noteSeen で want ＞ sent／Rle＝want ≦ sent／FS＝返事（成功）／FF＝返事（失敗）／C＝止める合図／Wt＝Wait
//
// 時間では待たない。POST（post）は差しかえ、テストが「いつ・成功か失敗か」を手で決める。見切りは testwait.After だけ。
//
// 【読みとった前提】
//   - 作った直後の SentSeq() は 0（「送った番号」の始まりは 0。seq ≦ 送った番号なら送らない）。
//   - done は POST が戻ったあと（成功でも失敗でも）、止める合図の前なら 1 回だけ呼ばれる（POST ごとに 1 回）。
//   - done が呼ばれたかは、Wait() が返ったあとに見る（done は POST の流れの中で呼ばれる）。

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

type rdCall struct {
	c   context.Context
	seq int64
	ret chan error
}

type rdH struct {
	t      *testing.T
	label  string
	ctx    context.Context
	cancel context.CancelFunc
	s      *ReadSender
	calls  chan *rdCall
	dones  atomic.Int64
	doneCh chan struct{} // done が呼ばれるたびに 1 つ入る（混ぜるテストが、返事のあとの処理を見届けるために使う）
}

func rdNew(t *testing.T) *rdH {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &rdH{t: t, label: t.Name(), ctx: ctx, cancel: cancel, calls: make(chan *rdCall, 64), doneCh: make(chan struct{}, 256)}
	h.s = NewReadSender(ctx, h.post, func() {
		h.dones.Add(1)
		select {
		case h.doneCh <- struct{}{}:
		default:
		}
	})
	t.Cleanup(cancel)
	return h
}

func (h *rdH) errf(format string, args ...any) {
	h.t.Helper()
	h.t.Errorf("["+h.label+"] "+format, args...)
}

func (h *rdH) fatalf(format string, args ...any) {
	h.t.Helper()
	h.t.Fatalf("["+h.label+"] "+format, args...)
}

func (h *rdH) post(c context.Context, seq int64) error {
	call := &rdCall{c: c, seq: seq, ret: make(chan error, 1)}
	h.calls <- call
	select {
	case err := <-call.ret:
		return err
	case <-testwait.After():
		h.errf("POST が放されなかった")
	}
	return nil
}

// request は、Request を見切りつきで呼ぶ（POST は別の流れで打つので、Request は POST の返事を待たずに返る）。
func (h *rdH) request(seq int64) {
	h.t.Helper()
	l70Within(h.t, "Request", func() { h.s.Request(seq) })
}

func (h *rdH) call() *rdCall {
	h.t.Helper()
	select {
	case c := <-h.calls:
		return c
	case <-testwait.After():
		h.fatalf("POST が始まらない")
	}
	return nil
}

// noCall は、POST が増えていないこと（Posts() とチャンネルの両方）を確かめる。
func (h *rdH) noCall(wantPosts int) {
	h.t.Helper()
	if got := h.s.Posts(); got != wantPosts {
		h.errf("Posts が %d（%d のはず）", got, wantPosts)
	}
	select {
	case c := <-h.calls:
		h.errf("新しい POST が始まった（seq %d）", c.seq)
		h.calls <- c
	default:
	}
}

func (h *rdH) wait() {
	h.t.Helper()
	l70Within(h.t, "ReadSender.Wait", h.s.Wait)
}

func (h *rdH) wantSent(want int64) {
	h.t.Helper()
	if got := h.s.SentSeq(); got != want {
		h.errf("SentSeq が %d（%d のはず）", got, want)
	}
}

func (h *rdH) wantDones(want int64) {
	h.t.Helper()
	if got := h.dones.Load(); got != want {
		h.errf("done が %d 回（%d 回のはず）", got, want)
	}
}

// ---- 表 D：S0（返事待ち 0・止める前）----

func TestReadSender_S0(t *testing.T) {
	t.Run("D-S0-Rgt", func(t *testing.T) {
		h := rdNew(t)
		h.request(5) // sent=want、POST を打つ → 返事待ち 1
		c := h.call()
		if c.seq != 5 {
			h.errf("POST の番号が %d（5 のはず）", c.seq)
		}
		h.wantSent(5) // 呼んだ時に進む（返事を待たない）
		if h.s.Posts() != 1 {
			h.errf("Posts が %d（1 のはず）", h.s.Posts())
		}
		if c.c.Err() != nil {
			h.errf("POST の ctx が終わっている")
		}
		h.noCall(1)
		h.wantDones(0) // 返事の前に done は呼ばない
		c.ret <- nil
		h.wait()
		h.wantDones(1)
	})
	t.Run("D-S0-Rle", func(t *testing.T) {
		h := rdNew(t)
		h.request(5)
		c := h.call()
		c.ret <- nil
		h.wait() // 返事待ち 0・sent=5
		d := h.dones.Load()
		h.request(5) // want ≦ sent：何もしない
		h.request(3)
		h.request(0)
		h.wait()
		h.noCall(1)
		h.wantSent(5)
		h.wantDones(d)
	})
	t.Run("D-S0-Rle/はじめ", func(t *testing.T) {
		h := rdNew(t)
		h.request(0) // 作った直後の送った番号は 0
		h.noCall(0)
		h.wantSent(0)
	})
	t.Run("D-S0-FS", func(t *testing.T) {
		h := rdNew(t) // 起きない：打っている POST がないので、返事は来ない
		h.noCall(0)
		h.wantDones(0)
	})
	t.Run("D-S0-FF", func(t *testing.T) {
		h := rdNew(t) // 起きない：同上
		h.noCall(0)
		h.wantDones(0)
	})
	t.Run("D-S0-C", func(t *testing.T) {
		h := rdNew(t)
		h.cancel() // → 止めた
		h.request(5)
		h.wait()
		h.noCall(0)
		h.wantSent(0) // 止めたあとは、送った番号も進めない
		h.wantDones(0)
	})
	t.Run("D-S0-Wt", func(t *testing.T) {
		h := rdNew(t)
		h.wait() // すぐ返る
	})
}

// ---- 表 D：S1（返事待ち 1 以上・止める前）----

// rdS1 は、seq 5 の POST を 1 本打っている形（S1）を作る。
func rdS1(t *testing.T) (*rdH, *rdCall) {
	h := rdNew(t)
	h.request(5)
	return h, h.call()
}

func TestReadSender_S1(t *testing.T) {
	t.Run("D-S1-Rgt", func(t *testing.T) {
		h, c1 := rdS1(t)
		h.request(6) // sent=want、もう 1 本 POST（重ね送り）→ 返事待ち +1
		c2 := h.call()
		if c2.seq != 6 {
			h.errf("2 本目の POST の番号が %d（6 のはず）", c2.seq)
		}
		h.wantSent(6)
		if h.s.Posts() != 2 {
			h.errf("Posts が %d（2 のはず）", h.s.Posts())
		}
		// 1 本目はまだ返事待ち：同時に 2 本走っている（既読の送信は並んでよい）。
		h.wantDones(0)
		c1.ret <- nil
		c2.ret <- nil
		h.wait()
		h.wantDones(2)
	})
	t.Run("D-S1-Rle", func(t *testing.T) {
		h, c1 := rdS1(t)
		h.request(5) // 同じ番号：何もしない
		h.request(4)
		h.noCall(1)
		h.wantSent(5)
		c1.ret <- nil
		h.wait()
		h.wantDones(1)
	})
	t.Run("D-S1-FS", func(t *testing.T) {
		h, c1 := rdS1(t)
		c1.ret <- nil // 速さを数え、未読を now → 返事待ち −1
		h.wait()
		h.wantDones(1)
		h.wantSent(5)
		h.request(5) // 返事のあとも、送った番号は 5 のまま
		h.noCall(1)
	})
	t.Run("D-S1-FF", func(t *testing.T) {
		h, c1 := rdS1(t)
		c1.ret <- errLtFail // 失敗を数える。sent は戻さない（K12・N6）。未読を now（画面の finally と同じ）→ −1
		h.wait()
		h.wantDones(1)
		h.wantSent(5)
		h.request(5) // 戻していなければ、同じ番号は送らない
		h.noCall(1)
	})
	t.Run("D-S1-C", func(t *testing.T) {
		h, c1 := rdS1(t)
		h.cancel() // 打っている POST の ctx をやめる → 止めた
		if c1.c.Err() == nil {
			h.errf("止める合図で、打っている POST の ctx が終わらない")
		}
		c1.ret <- c1.c.Err()
		h.wait()
		h.wantDones(0) // 止める合図のあとの返事では、done を呼ばない
		h.request(9)
		h.noCall(1)
	})
	t.Run("D-S1-Wt", func(t *testing.T) {
		h, c1 := rdS1(t)
		h.request(6)
		c2 := h.call()
		done := make(chan struct{})
		go func() { h.s.Wait(); close(done) }()
		c1.ret <- nil
		c2.ret <- nil
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("全部終わったのに Wait が返らない")
		}
		h.wantDones(2)
	})
}

// ---- 表 D：SD（止めた）----

// rdSD は、S1 で止める合図を出した形（止めた。止める前に打った POST の返事待ち）を作る。
func rdSD(t *testing.T) (*rdH, *rdCall) {
	h, c := rdS1(t)
	h.cancel()
	return h, c
}

func TestReadSender_SD(t *testing.T) {
	t.Run("D-SD-Rgt", func(t *testing.T) {
		h, c := rdSD(t)
		h.request(9) // 止めたあと：送らない（止める合図の直前に成功した読みが、あとから noteSeen を呼んでも）
		h.noCall(1)
		h.wantSent(5)
		c.ret <- c.c.Err()
		h.wait()
	})
	t.Run("D-SD-Rle", func(t *testing.T) {
		h, c := rdSD(t)
		h.request(5)
		h.request(1)
		h.noCall(1)
		c.ret <- c.c.Err()
		h.wait()
	})
	t.Run("D-SD-FS", func(t *testing.T) {
		h, c := rdSD(t)
		c.ret <- nil // C の前に打った POST が成功で戻った：数える。未読は now しない（未読も止まっている）
		h.wait()
		h.wantDones(0)
	})
	t.Run("D-SD-FF", func(t *testing.T) {
		h, c := rdSD(t)
		c.ret <- errLtFail
		h.wait()
		h.wantDones(0)
	})
	t.Run("D-SD-C", func(t *testing.T) {
		h, c := rdSD(t)
		h.cancel()
		h.cancel()
		h.noCall(1)
		c.ret <- c.c.Err()
		h.wait()
		h.wantDones(0)
	})
	t.Run("D-SD-Wt", func(t *testing.T) {
		h, c := rdSD(t)
		done := make(chan struct{})
		go func() { h.s.Wait(); close(done) }()
		c.ret <- c.c.Err()
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("打っていた POST が終わったのに Wait が返らない")
		}
	})
}

// N6：送った番号は、呼んだ時に進み、失敗でも戻さない。重ね送りの途中で、小さい番号は送らない。
func TestReadSender_SentSeqNeverGoesBack(t *testing.T) {
	t.Run("D-N6-sentSeq", func(t *testing.T) {
		h := rdNew(t)
		h.request(3)
		c1 := h.call()
		h.request(7)
		c2 := h.call()
		h.request(5) // 7 より小さい：送らない
		h.noCall(2)
		c2.ret <- errLtFail // 後の POST が失敗しても、送った番号は戻らない
		c1.ret <- nil
		h.wait()
		h.wantSent(7)
		h.request(7)
		h.noCall(2)
		h.wantDones(2)
	})
}

// ---- V2（Q-574）：Wait の形（鍵の中の「戻っていない POST の数」＋Cond）----

// rdQuick は、POST がすぐ返る ReadSender。
func rdQuick(t *testing.T) (*ReadSender, context.CancelFunc, *atomic.Int64) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	var posts atomic.Int64
	s := NewReadSender(ctx, func(c context.Context, seq int64) error { posts.Add(1); return nil }, func() {})
	return s, cancel, &posts
}

// Wait を何度も呼びながら Request を呼び続けても panic しない（-count で揺れを見る）。
func TestReadSender_V2_WaitAndRequestConcurrentNoPanic(t *testing.T) {
	s, cancel, posts := rdQuick(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			for k := 1; k <= 300; k++ {
				s.Request(int64(k*8 + i))
			}
		}(i)
		go func() {
			defer wg.Done()
			for k := 0; k < 300; k++ {
				s.Wait()
			}
		}()
	}
	l70Within(t, "Request と Wait の並び", wg.Wait)
	cancel()
	l70Within(t, "Wait", s.Wait)
	if posts.Load() == 0 {
		t.Fatalf("POST が 1 回も打たれていない")
	}
}

// 止める合図のあとの Wait が返ったあと、打った数が増えない（Z2）。
func TestReadSender_V2_NoPostAfterWaitReturnedAfterStop(t *testing.T) {
	s, cancel, posts := rdQuick(t)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			for k := 1; k <= 400; k++ {
				s.Request(int64(k*8 + i))
			}
		}(i)
	}
	close(start)
	cancel()
	l70Within(t, "止める合図のあとの Wait", s.Wait)
	p0, n0 := s.Posts(), posts.Load()
	l70Within(t, "Request の並び", wg.Wait)
	l70Within(t, "もう一度 Wait", s.Wait)
	if s.Posts() != p0 || posts.Load() != n0 {
		t.Fatalf("止める合図のあとの Wait が返ったあと、POST が増えた（Posts %d→%d・post %d→%d）", p0, s.Posts(), n0, posts.Load())
	}
}

// 何人同時に Wait してよい：POST が戻ったら全員が返る。
func TestReadSender_V2_ManyWaitersAllReturn(t *testing.T) {
	h := rdNew(t)
	h.request(5)
	c := h.call()
	const n = 20
	done := make(chan struct{}, n)
	for i := 0; i < n; i++ {
		go func() { h.s.Wait(); done <- struct{}{} }()
	}
	c.ret <- nil
	for i := 0; i < n; i++ {
		select {
		case <-done:
		case <-testwait.After():
			h.fatalf("Wait が %d 人しか返らない", i)
		}
	}
}
