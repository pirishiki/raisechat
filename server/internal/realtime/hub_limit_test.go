package realtime

import (
	"math/rand/v2"
	"sync"
	"testing"
)

// 1 人がつなげる線の上限（docs/matrix-user-limits.md の「状態 × 出来事：線」）。CD は 30 本のうち 1 本の相手が消えた状態で、
// 集まりから見ると C30 と同じ（片づくまで 1 本と数える）。

func fill(h *Hub, user int64, key string, n int) (out []*Subscriber) {
	for range n {
		out = append(out, h.Subscribe(user, key))
	}
	return out
}

func opened(subs ...*Subscriber) (n int) {
	for _, s := range subs {
		if s.Reason() == ReasonNone {
			n++
		}
	}
	return n
}

func TestLineLimitMatrix(t *testing.T) {
	// 状態：札 a が 29 本まで、札 b が 1 本。
	states := []struct {
		name string
		n    int
		shut bool
	}{{"C0", 0, false}, {"C29", 29, false}, {"C30", 30, false}, {"CS", 5, true}}
	for _, st := range states {
		setup := func() (*Hub, []*Subscriber) {
			h := NewHub()
			subs := fill(h, 1, "a", min(st.n, 29))
			if st.n == 30 {
				subs = append(subs, h.Subscribe(1, "b"))
			}
			if st.shut {
				h.Shutdown()
			}
			return h, subs
		}
		left := MaxLinesPerUser - st.n
		refused := ReasonTooMany
		if st.shut {
			left, refused = 0, ReasonShutdown
		}
		t.Run("L1L6つなぐ/"+st.name, func(t *testing.T) {
			for _, key := range []string{"a", "別の札"} {
				h, _ := setup()
				before := h.Count()
				s := h.Subscribe(1, key)
				if left > 0 {
					if opened(s) != 1 || h.Count() != before+1 {
						t.Fatalf("つながらない：%v・%d 本", s.Reason(), h.Count())
					}
					continue
				}
				wantClosed(t, s, refused, "こえた線")
				if h.Count() != before {
					t.Fatalf("断ったのに数が変わった：%d → %d", before, h.Count())
				}
				h.Unsubscribe(s) // 登録していない線を外しても、数は減らない
				if h.Count() != before {
					t.Fatalf("断った線を外したら数が変わった：%d", h.Count())
				}
			}
		})
		t.Run("L2同時に2本/"+st.name, func(t *testing.T) {
			h, _ := setup()
			var wg sync.WaitGroup
			got := make([]*Subscriber, 2)
			for i := range got {
				wg.Go(func() { got[i] = h.Subscribe(1, "a") })
			}
			wg.Wait()
			if opened(got...) != min(left, 2) {
				t.Fatalf("つながった数 = %d、空きは %d", opened(got...), left)
			}
		})
		t.Run("L3一本閉じる/"+st.name, func(t *testing.T) {
			h, subs := setup()
			if st.n == 0 || st.shut {
				return // 閉じる線がない・もう全部閉じている
			}
			h.Unsubscribe(subs[0])
			h.Unsubscribe(subs[0]) // 2 回外しても、減るのは 1 本
			if h.Count() != st.n-1 {
				t.Fatalf("数 = %d", h.Count())
			}
			if got := opened(fill(h, 1, "a", 40)...); got != left+1 {
				t.Fatalf("つながった数 = %d、ほしいのは %d", got, left+1)
			}
		})
		t.Run("L4札をログアウト/"+st.name, func(t *testing.T) {
			h, subs := setup()
			h.CloseSession("a")
			want := 0
			if st.n == 30 {
				want = 1 // 別の札の 1 本は残る
			}
			if h.Count() != want || len(subs) > 0 && !st.shut && opened(subs...) != want {
				t.Fatalf("残った数 = %d、ほしいのは %d", h.Count(), want)
			}
			h2, _ := setup()
			h2.CloseSession("線のない札")
			if before := map[bool]int{true: 0, false: st.n}[st.shut]; h2.Count() != before {
				t.Fatalf("線のない札のログアウトで数が変わった：%d", h2.Count())
			}
		})
		t.Run("L5別の人/"+st.name, func(t *testing.T) {
			h, _ := setup()
			if s := h.Subscribe(2, "c"); (opened(s) == 1) == st.shut {
				t.Fatalf("別の人の線 = %v", s.Reason())
			}
		})
		t.Run("L7止める/"+st.name, func(t *testing.T) {
			h, subs := setup()
			h.Shutdown()
			for _, s := range subs {
				wantClosed(t, s, ReasonShutdown, "止めた線")
			}
			wantClosed(t, h.Subscribe(1, "a"), ReasonShutdown, "止めたあとの線")
		})
	}
}

// T6：30 本 → 1 本閉じる → 同時に 2 本つなぐと、1 本だけつながる。
func TestLineLimitOneFreed(t *testing.T) {
	h := NewHub()
	subs := fill(h, 1, "a", 30)
	h.Unsubscribe(subs[7])
	var wg sync.WaitGroup
	got := make([]*Subscriber, 2)
	for i := range got {
		wg.Go(func() { got[i] = h.Subscribe(1, "a") })
	}
	wg.Wait()
	if opened(got...) != 1 || h.Count() != 30 {
		t.Fatalf("つながった数 = %d・全部で %d 本", opened(got...), h.Count())
	}
}

// H16：上限を外すと、いくつでもつながる。
func TestLineLimitLifted(t *testing.T) {
	h := NewHub()
	h.LiftUserLimit()
	if got := opened(fill(h, 1, "a", 100)...); got != 100 {
		t.Fatalf("つながった数 = %d", got)
	}
}

// T8・T10：「つなぐ・閉じる・ログアウト」を同時に混ぜても、1 人 30 本をこえず、最後に全部閉じれば 0 になる。
func TestLineLimitMix(t *testing.T) {
	h := NewHub()
	var wg sync.WaitGroup
	for w := range uint64(16) {
		wg.Go(func() {
			rng := rand.New(rand.NewPCG(w, 7))
			var mine []*Subscriber
			for range 2000 {
				switch n := rng.IntN(20); {
				case n < 12:
					mine = append(mine, h.Subscribe(int64(rng.IntN(2)+1), []string{"a", "b", "c"}[rng.IntN(3)]))
				case n < 19 && len(mine) > 0:
					i := rng.IntN(len(mine))
					h.Unsubscribe(mine[i])
					mine = append(mine[:i], mine[i+1:]...)
				case n == 19:
					h.CloseSession([]string{"a", "b", "c"}[rng.IntN(3)])
				}
				if h.Count() > 2*MaxLinesPerUser {
					t.Errorf("2 人で %d 本", h.Count())
					return
				}
				h.mu.Lock()
				for u, set := range h.byUser {
					if len(set) > MaxLinesPerUser {
						t.Errorf("人 %d が %d 本", u, len(set))
					}
				}
				h.mu.Unlock()
			}
			for _, s := range mine {
				h.Unsubscribe(s)
			}
		})
	}
	wg.Wait()
	wantCount(t, h, 0, "全部閉じたあと")
}
