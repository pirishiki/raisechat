package testconn

import (
	"context"
	"errors"
	"net"
	"os"
	"testing"
	"time"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

// fakeConn は、読みが始まったことを知らせ、答えが届くまで待つ通信。期限を過去にすると、読みは時間切れになる。
type fakeConn struct {
	net.Conn
	entered chan struct{}
	data    chan string
	expired chan struct{}
	closed  bool
}

func (f *fakeConn) Read(p []byte) (int, error) {
	f.entered <- struct{}{}
	select {
	case <-f.expired:
		return 0, os.ErrDeadlineExceeded
	default:
	}
	select {
	case s := <-f.data:
		return copy(p, s), nil
	case <-f.expired:
		return 0, os.ErrDeadlineExceeded
	}
}

// past は、過ぎた時刻（pgx が打ち切る時の期限）。
var past = time.Unix(1, 0)

func (f *fakeConn) SetDeadline(at time.Time) error {
	if at.Equal(past) {
		close(f.expired)
	}
	return nil
}
func (f *fakeConn) Close() error { f.closed = true; return nil }

func newFake() *fakeConn {
	return &fakeConn{entered: make(chan struct{}, 9), data: make(chan string, 9), expired: make(chan struct{})}
}

// readOnce は、1 回読んだ文字とエラー。
func readOnce(c net.Conn) (string, error) {
	p := make([]byte, 64)
	n, err := c.Read(p)
	return string(p[:n]), err
}

// 読みが始まった時（決める前／あと）× 壊し方（なし・切る・離れる）× 渡せる数（0・途中・答えより多い）の全部の組（L-135）。
// 「決める前」は、pgx の裏の読みが、次の問い合わせまで残っている形。
func TestBreaker(t *testing.T) {
	const answer = "0123456789"
	type result struct {
		s   string
		err error
	}
	for _, c := range []struct {
		name  string
		at    int64 // 負なら壊さない
		leave bool
		first string // 1 回目の読みで渡る文字（空なら、1 回目で壊れる）
		stops bool   // 渡したあとの読みで壊れる
	}{
		{"壊さない", -1, false, answer, false},
		{"切る・0", 0, false, "", true},
		{"切る・途中", 4, false, "0123", true},
		{"切る・ちょうど", 10, false, answer, true},
		{"切る・答えより多い", 11, false, answer, false},
		{"離れる・0", 0, true, "", true},
		{"離れる・途中", 4, true, "0123", true},
		{"離れる・ちょうど", 10, true, answer, true},
		{"離れる・答えより多い", 11, true, answer, false},
	} {
		for _, before := range []bool{true, false} {
			name := c.name + "・読みは決めたあと"
			if before {
				name = c.name + "・読みは決める前"
			}
			t.Run(name, func(t *testing.T) {
				f := newFake()
				b := New()
				nc, err := b.Dial(func(context.Context, string, string) (net.Conn, error) { return f, nil })(context.Background(), "", "")
				if err != nil {
					t.Fatal(err)
				}
				read := func() chan result {
					done := make(chan result, 1)
					go func() {
						s, err := readOnce(nc)
						done <- result{s, err}
					}()
					return done
				}
				wait := func(done chan result) result {
					t.Helper()
					select {
					case r := <-done:
						return r
					case <-testwait.After():
						t.Fatal("読みが終わらない")
						return result{}
					}
				}
				left := 0
				arm := func() {
					switch {
					case c.leave:
						b.LeaveAt(c.at, func() { left++; _ = nc.SetDeadline(past) })
					case c.at >= 0:
						b.CutAt(c.at)
					}
				}
				broken := func(r result) {
					t.Helper()
					want := ErrCut
					if c.leave {
						want = os.ErrDeadlineExceeded
					}
					if r.s != "" || !errors.Is(r.err, want) || f.closed == c.leave || (left == 1) != c.leave {
						t.Errorf("壊れた読み = %q, %v（閉じた %v・離れた %d 回）、ほしいのは空と %v", r.s, r.err, f.closed, left, want)
					}
				}

				var done chan result
				if before {
					done = read()
					<-f.entered // もう中の通信を読んでいる
					arm()
				} else {
					arm()
					done = read()
				}
				f.data <- answer
				r := wait(done)
				if c.first == "" {
					broken(r)
				} else {
					if r.s != c.first || r.err != nil {
						t.Fatalf("1 回目 = %q, %v、ほしいのは %q", r.s, r.err, c.first)
					}
					if c.stops {
						broken(wait(read()))
					}
				}
				if b.Reached() != c.stops {
					t.Errorf("Reached = %v、ほしいのは %v", b.Reached(), c.stops)
				}
				if !c.stops && (f.closed || left != 0) {
					t.Errorf("壊れないはずなのに、閉じた %v・離れた %d 回", f.closed, left)
				}
			})
		}
	}
}

// 数え方と、壊すのをやめたあと。
func TestBreakerCountAndHeal(t *testing.T) {
	f, b := newFake(), New()
	nc := &conn{Conn: f, b: b}
	b.CutAt(0)
	b.Heal()
	for i, want := range []int64{3, 6} {
		f.data <- "abc"
		if s, err := readOnce(nc); s != "abc" || err != nil {
			t.Fatalf("%d 回目 = %q, %v", i+1, s, err)
		}
		if got := b.BytesRead(); got != want {
			t.Errorf("読んだ数 = %d、ほしいのは %d", got, want)
		}
	}
	b.ResetRead()
	if got := b.BytesRead(); got != 0 {
		t.Errorf("戻したあと = %d", got)
	}
}

// 答えが何回かに分かれて届いても、渡すのは合わせて決めた数まで。残りより多くは、中の通信からも読まない。
func TestBreakerChunks(t *testing.T) {
	f, b := newFake(), New()
	nc := &conn{Conn: f, b: b}
	b.CutAt(4)
	f.data <- "012"
	f.data <- "345"
	for _, want := range []string{"012", "3"} {
		if s, err := readOnce(nc); s != want || err != nil {
			t.Fatalf("読み = %q, %v、ほしいのは %q", s, err, want)
		}
	}
	if got := b.BytesRead(); got != 4 {
		t.Errorf("中の通信から %d バイト読んだ、ほしいのは 4", got)
	}
	if s, err := readOnce(nc); s != "" || !errors.Is(err, ErrCut) {
		t.Errorf("渡し終えたあと = %q, %v", s, err)
	}
}

// 決める前に始まった読みでは、中の通信から読めた数を数える。答えがないまま失敗した時は、そのエラーのまま返す。
func TestBreakerStaleRead(t *testing.T) {
	for _, c := range []struct {
		name  string
		come  func(f *fakeConn)
		want  error
		count int64
	}{
		{"答えが届く", func(f *fakeConn) { f.data <- "0123456789" }, ErrCut, 10},
		{"中の通信が失敗する", func(f *fakeConn) { close(f.expired) }, os.ErrDeadlineExceeded, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, b := newFake(), New()
			done := make(chan error, 1)
			go func() {
				_, err := readOnce(&conn{Conn: f, b: b})
				done <- err
			}()
			<-f.entered
			b.CutAt(0)
			c.come(f)
			select {
			case err := <-done:
				if !errors.Is(err, c.want) || b.BytesRead() != c.count {
					t.Errorf("err = %v・%d バイト、ほしいのは %v・%d", err, b.BytesRead(), c.want, c.count)
				}
			case <-testwait.After():
				t.Fatal("読みが終わらない")
			}
		})
	}
}

// 離れたあとは、打ち切られるまで続きを読まない。答えはもう届いているので、待たなければ読めてしまう。
// 打ち切りは別の流れから来るので、くり返して順番のちがいを混ぜる（正しい作りは、どの順番でも落ちない）。
func TestBreakerLeaveWaitsForHalt(t *testing.T) {
	for range 200 {
		f, b := newFake(), New()
		nc := &conn{Conn: f, b: b}
		f.data <- "0123456789"
		left := 0
		b.LeaveAt(0, func() {
			left++
			// 期限を消す・延ばすだけでは、打ち切りにならない。
			_ = nc.SetDeadline(time.Time{})
			_ = nc.SetDeadline(time.Now().Add(testwait.GiveUp))
			go func() { _ = nc.SetDeadline(past) }()
		})
		if s, err := readOnce(nc); s != "" || !errors.Is(err, os.ErrDeadlineExceeded) || left != 1 {
			t.Fatalf("離れたあと = %q, %v（離れた %d 回）、ほしいのは空と時間切れ", s, err, left)
		}
	}
}

// 少し先の期限（db.LeaveGrace）は、その時刻になったら打ち切る。先の期限を消したら、打ち切らない。
func TestBreakerHaltsWhenDeadlineComes(t *testing.T) {
	f, b := newFake(), New()
	nc := &conn{Conn: f, b: b}
	f.data <- "0123456789"
	var at, halted time.Time
	b.LeaveAt(0, func() {
		at = time.Now().Add(20 * time.Millisecond)
		_ = nc.SetDeadline(at)
	})
	s, err := readOnce(nc)
	halted = time.Now()
	if s != "" || !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("離れたあと = %q, %v、ほしいのは空と時間切れ", s, err)
	}
	if halted.Before(at) {
		t.Error("期限より前に打ち切った")
	}

	b.LeaveAt(0, func() {})
	_ = nc.SetDeadline(time.Now().Add(testwait.GiveUp))
	if b.due == nil {
		t.Fatal("先の期限を待っていない")
	}
	_ = nc.SetDeadline(time.Time{})
	if b.due != nil {
		t.Error("期限を消したのに、まだ待っている")
	}
}

// 期限の置き方ごとに、離れて待つ読みを進めるか。進めるのは、渡し終えたあとの、過ぎた期限だけ。中の通信に期限を置いてから進める。
func TestBreakerHaltedBy(t *testing.T) {
	for _, c := range []struct {
		name string
		at   int64
		set  time.Time
		want bool
	}{
		{"渡し終えた・過ぎた期限", 0, past, true},
		{"渡し終えた・期限を消す", 0, time.Time{}, false},
		{"渡し終えた・先の期限", 0, time.Now().Add(testwait.GiveUp), false},
		{"まだ残っている・過ぎた期限", 4, past, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			b := New()
			b.LeaveAt(c.at, func() {})
			halted := b.halted
			isHalted := func() bool {
				select {
				case <-halted:
					return true
				default:
					return false
				}
			}
			early := false
			nc := &conn{Conn: deadlineConn{set: func() { early = isHalted() }}, b: b}
			if err := nc.SetDeadline(c.set); err != nil {
				t.Fatal(err)
			}
			if early || isHalted() != c.want {
				t.Errorf("進めた = %v（期限を置く前に進めた = %v）、ほしいのは %v", isHalted(), early, c.want)
			}
		})
	}
}

// deadlineConn は、期限が置かれた時に set を呼ぶ通信。
type deadlineConn struct {
	net.Conn
	set func()
}

func (c deadlineConn) SetDeadline(time.Time) error { c.set(); return nil }

// 離れる、のあとに切るを決め直したら、離れずに切れる。
func TestBreakerCutAfterLeave(t *testing.T) {
	f, b := newFake(), New()
	b.LeaveAt(0, func() { t.Error("離れた") })
	b.CutAt(0)
	if s, err := readOnce(&conn{Conn: f, b: b}); s != "" || !errors.Is(err, ErrCut) || !f.closed {
		t.Errorf("読み = %q, %v（閉じた %v）", s, err, f.closed)
	}
}

// つなげなかった時は、そのエラーを返す。
func TestBreakerDialError(t *testing.T) {
	want := errors.New("つなげない")
	c, err := New().Dial(func(context.Context, string, string) (net.Conn, error) { return nil, want })(context.Background(), "", "")
	if c != nil || !errors.Is(err, want) {
		t.Errorf("Dial = %v, %v", c, err)
	}
}
