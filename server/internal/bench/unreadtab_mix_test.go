package bench

// 確かめる決まり：DB 設計書 7.7「`UnreadTab` の状態と出来事の表」の「守る決まり」U1〜U8 と、「数が全部合う」
// 「読みは知らせより多くならない」「OnDrop は 1 本の係の間に最大 1 回」「OnDrop の中で係は止まっていない」を、
// 出来事を混ぜた並びで、毎回確かめる。
//   - 長さ 4 までは、起きうる並びを全部（O1p・O1z・O3・S・Sc・L・C・FS・FF・FC の 10 種類。いまの状態で起きないものは入れない）
//   - 長さ 5・6 は、種つきの乱数の並び（種は固定。回ごとに変わらない）
// 並びごとに、新しいタブを動かし、鍵も goroutine も持たない「順番の仕様」（下の jtModel。表を写しただけの小さい参照）と、
// 1 出来事ごとに、係のいる所・Fetches・OnDrop の数・打ち切りの数を比べる。最後は全部放して止め、共通の仕上げ（finish）を通す。
// `-race` で動かす前提（差しかえた部品が同時に動く数も、毎回数えている）。
//
// 時間では待たない（待つのは、差しかえた部品を放すチャンネルだけ。見切りは testwait の After）。

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

type jtOp int

const (
	jtoO1p jtOp = iota // 読み直しの知らせ（引いた d>0）
	jtoO1z             // 読み直しの知らせ（引いた d=0）
	jtoO3              // ほかの種類の知らせ
	jtoS               // 眠りが「過ぎた」で戻る
	jtoSc              // 眠りが「ctx の終わり」で戻る
	jtoL               // 係が隙間から次の鍵を取る
	jtoC               // ctx が終わる
	jtoFS              // 読みが成功で戻る
	jtoFF              // 読みが失敗で戻る
	jtoFC              // 読みが ctx の終わりで戻る
	jtoCount
)

var jtOpNames = []string{"O1p", "O1z", "O3", "S", "Sc", "L", "C", "FS", "FF", "FC"}

func jtSeqName(ops []jtOp) string {
	var parts []string
	for _, o := range ops {
		parts = append(parts, jtOpNames[o])
	}
	return strings.Join(parts, ",")
}

type jtPhase int

const (
	jpIdle  jtPhase = iota // 係がいない
	jpStart                // 眠らない道で最初の鍵の前（WStart）
	jpSleep                // 眠り中
	jpRead                 // 読み中
	jpGap                  // again の読み直しの境目（WG）
)

// jtModel は、順番の仕様（参照）：表の ○ のマスを、そのまま写した。鍵も goroutine もない。
type jtModel struct {
	phase  jtPhase
	again  bool
	dead   bool
	nofuzz bool // 幅 0（O1p でも眠らない）
	// 数
	fetches, drops, fcAborted int
}

// ok は、この状態で、その出来事が起きうるか（表の「起きない」でないか）。
func (m *jtModel) ok(op jtOp) bool {
	switch op {
	case jtoO1p, jtoO1z, jtoO3, jtoC:
		return true
	case jtoS:
		return m.phase == jpSleep
	case jtoSc:
		return m.phase == jpSleep && m.dead
	case jtoL:
		return m.phase == jpStart || m.phase == jpGap
	case jtoFS, jtoFF:
		return m.phase == jpRead
	case jtoFC:
		return m.phase == jpRead && m.dead
	}
	return false
}

// do は、出来事を 1 つ入れる。係が次の所へ進む（待つ所がある）出来事なら moved を返す。
func (m *jtModel) do(op jtOp) (moved bool) {
	switch op {
	case jtoO1p, jtoO1z:
		if m.dead {
			return false // 止める合図のあとは何もしない（Q-458）
		}
		if m.phase != jpIdle {
			m.again = true
			return false
		}
		if op == jtoO1p && !m.nofuzz {
			m.phase = jpSleep
		} else {
			m.phase = jpStart
		}
		return true
	case jtoO3:
		return false
	case jtoC:
		m.dead = true
		return false
	case jtoS, jtoSc:
		return m.lock()
	case jtoL:
		return m.lock()
	case jtoFS, jtoFF, jtoFC:
		if op == jtoFC {
			m.fcAborted++
		}
		again := m.again
		switch {
		case m.dead && again: // 受けていた読み直しを、始めなかった読みとして 1 回数える
			m.drops++
			m.again = false
			m.phase = jpIdle
		case m.dead:
			m.phase = jpIdle
		case again:
			m.phase = jpGap // ずらさず、すぐ 1 回
		default:
			m.phase = jpIdle
		}
		return true
	}
	return false
}

// lock は、係が（眠り・隙間のあとの）鍵を取った所：ctx が終わっていれば読まずに数えて止まる。生きていれば読みを始める。
func (m *jtModel) lock() bool {
	if m.dead {
		m.drops++
		m.again = false
		m.phase = jpIdle
		return true
	}
	m.again = false
	m.fetches++
	m.phase = jpRead
	return true
}

func (m *jtModel) kind() string {
	switch m.phase {
	case jpStart:
		return "gapS"
	case jpSleep:
		return "sleep"
	case jpRead:
		return "fetch"
	case jpGap:
		return "gapA"
	}
	return "stop"
}

// drain は、harness の drain と同じ方針で、全部放す。
func (m *jtModel) drain() {
	for m.phase != jpIdle {
		switch m.phase {
		case jpSleep:
			if m.dead {
				m.do(jtoSc)
			} else {
				m.do(jtoS)
			}
		case jpStart, jpGap:
			m.do(jtoL)
		case jpRead:
			if m.dead {
				m.do(jtoFC)
			} else {
				m.do(jtoFS)
			}
		}
	}
}

// jtExec は、並び ops を、本物のタブで動かし、1 出来事ごとに参照と比べる。
func jtExec(t *testing.T, width int, ops []jtOp) {
	t.Helper()
	h := jtNew(t, width, nil)
	h.label = fmt.Sprintf("幅%d 並び[%s]", width, jtSeqName(ops))
	m := &jtModel{nofuzz: width == 0}
	for i, op := range ops {
		// 係が動いているときは、1 出来事ごとに Wait を待たせておく（U5：OnDrop の中で Wait が返っていない・返った時点で OnDrop が終わっている）。
		if m.phase != jpIdle {
			h.spawnWaiters(1)
		}
		newLife := (op == jtoO1p || op == jtoO1z) && m.phase == jpIdle && !m.dead
		if newLife {
			h.epoch.Add(1)
		}
		switch op {
		case jtoO1p:
			h.setDraw(9)
			h.event("message")
		case jtoO1z:
			h.setDraw(0)
			h.event("read")
		case jtoO3:
			h.event(jtOther[i%len(jtOther)])
		case jtoS:
			if !h.retSleep(true) {
				h.fatalf("眠りを戻せない")
			}
		case jtoSc:
			if !h.retSleep(false) {
				h.fatalf("眠りを false で戻せない")
			}
		case jtoL:
			h.releaseGap()
		case jtoC:
			h.cancelTab()
		case jtoFS:
			h.retFetch(jtFS)
		case jtoFF:
			h.retFetch(jtFF)
		case jtoFC:
			if !h.retFetch(jtFC) {
				h.fatalf("fetch を ctx の終わりで戻せない")
			}
		}
		moved := m.do(op)
		if moved {
			if got := h.next(); got != m.kind() {
				h.fatalf("%d 番目の出来事 %s のあと：係は %s のはずが %s", i+1, jtOpNames[op], m.kind(), got)
			}
		} else {
			h.assertKind(m.kind())
		}
		jtCompare(h, m, fmt.Sprintf("%d 番目の出来事 %s のあと", i+1, jtOpNames[op]))
	}
	// 全部放して止める。
	h.drain()
	m.drain()
	jtCompare(h, m, "全部放したあと")
	h.finish()
}

// jtCompare は、本物のタブの数と、参照の数を比べる。
func jtCompare(h *jtHarness, m *jtModel, when string) {
	h.t.Helper()
	if got := h.tab.Fetches(); got != m.fetches {
		h.fatalf("%s：Fetches %d（参照 %d）", when, got, m.fetches)
	}
	if got := int(h.fetchCalls.Load()); got != m.fetches {
		h.fatalf("%s：fetch の回数 %d（参照 %d）", when, got, m.fetches)
	}
	if got := int(h.drops.Load()); got != m.drops {
		h.fatalf("%s：OnDrop %d 回（参照 %d）", when, got, m.drops)
	}
	if got := int(h.fcAborted.Load()); got != m.fcAborted {
		h.fatalf("%s：fetch の中で数える打ち切り %d（参照 %d）", when, got, m.fcAborted)
	}
}

// jtEnumerate は、起きうる並びを、長さ maxLen まで全部たどる（途中の並びも 1 本ずつ動かす）。
func jtEnumerate(m jtModel, prefix []jtOp, maxLen int, visit func([]jtOp)) {
	if len(prefix) > 0 {
		visit(prefix)
	}
	if len(prefix) == maxLen {
		return
	}
	for op := jtOp(0); op < jtoCount; op++ {
		if !m.ok(op) {
			continue
		}
		next := m
		next.do(op)
		jtEnumerate(next, append(prefix[:len(prefix):len(prefix)], op), maxLen, visit)
	}
}

// 長さ 4 までの、起きうる並びを全部。
func TestUnreadTabMix_AllSequencesUpTo4(t *testing.T) {
	for _, width := range []int{50, 0} {
		count := 0
		jtEnumerate(jtModel{nofuzz: width == 0}, nil, 4, func(ops []jtOp) {
			count++
			jtExec(t, width, ops)
		})
		if count < 300 {
			t.Fatalf("幅 %d：並びの数 %d が少なすぎる（数え方がおかしい）", width, count)
		}
		t.Logf("幅 %d：%d 本の並びを確かめた", width, count)
	}
}

// 長さ 5・6 は、種つきの乱数の並び（起きうる出来事の中から選ぶ）。
func TestUnreadTabMix_SeededRandomSequences5And6(t *testing.T) {
	const perLen = 3000
	for _, n := range []int{5, 6} {
		rng := rand.New(rand.NewPCG(uint64(n), 20261219))
		for k := 0; k < perLen; k++ {
			m := jtModel{}
			var ops []jtOp
			for len(ops) < n {
				var cand []jtOp
				for op := jtOp(0); op < jtoCount; op++ {
					if m.ok(op) {
						cand = append(cand, op)
					}
				}
				op := cand[rng.IntN(len(cand))]
				m.do(op)
				ops = append(ops, op)
			}
			jtExec(t, 50, ops)
		}
	}
}

// 同時に多数の goroutine から知らせを入れても、同時に 2 本は動かず、数が合う（-race で、鍵の守りも見る）。
func TestUnreadTabMix_ConcurrentEvents(t *testing.T) {
	h := jtNew(t, 50, nil)
	h.setDraw(0)
	// 1 本目の読みを止めておき、その途中に、多数から知らせを入れる。
	h.event("message")
	if got := h.next(); got != "gapS" {
		t.Fatalf("gapS のはずが %s", got)
	}
	h.releaseGap()
	if got := h.next(); got != "fetch" {
		t.Fatalf("fetch のはずが %s", got)
	}
	done := make(chan struct{})
	const n = 200
	for i := 0; i < n; i++ {
		go func(i int) {
			h.event(jtReload[i%len(jtReload)])
			h.event(jtOther[i%len(jtOther)])
			done <- struct{}{}
		}(i)
	}
	for i := 0; i < n; i++ {
		<-done
	}
	if h.tab.Fetches() != 1 {
		t.Fatalf("途中に来ただけでは読まないはず: Fetches %d", h.tab.Fetches())
	}
	h.drain() // 1 本目＋打ち直し 1 回 = 2 回
	if h.tab.Fetches() != 2 || h.fetchCalls.Load() != 2 {
		t.Fatalf("2 回のはず: Fetches %d・fetch %d", h.tab.Fetches(), h.fetchCalls.Load())
	}
	h.finish()
}
