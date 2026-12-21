package bench

// 確かめる決まり：DB 設計書 7.7「L-70 0-2 守る決まり（不変条件）」N1〜N4 を、出来事の順番を混ぜた並びで、毎回確かめる（段 5）。
// 部品ごとに、種を決めた乱数で出来事の列（知らせ・返事・止める合図・now・Request など）を並べかえて 200 通り以上流す。
//   - 未読（now を足した UnreadTab）：長さ 4 までの起きうる並びを全部＋長さ 6・8 の乱数の並び。参照（鍵も goroutine もない順番の仕様）と
//     1 出来事ごとに比べる（unreadtab_mix_test.go の形）。
//   - LatestTab：知らせ・数える読みの返事・やめた読みの返事・止める合図・「返事のあと鍵の前の R」（表 B2 の FSg。V1）の乱数の並び。
//     since・Fetches・Restarts・record の counted を参照と比べ、不変条件（同じ起点を 2 回数えない・数える読みは 1 本以下・
//     本当の失敗は消えない・どの読みの record もちょうど 1 回）を毎回確かめる。
//   - RosterTab：resync・待ちの終わり・ページの返事（成功・失敗）・止める合図の乱数の並び。
//   - ReadSender：Request・返事（成功・失敗）・止める合図の乱数の並び。
//   - PaneMimic：知らせ・読みの返事（成功・失敗）・止める合図の乱数の並び（サーバーの状態を持つ偽の相手）。
//   - ScreenLine：表 F の出来事の乱数の並び。参照（表 F を写した小さい状態機械）と 1 出来事ごとに比べる。
// どの並びでも：N1（同時に打つ読みの数）・N2（止める前に受けた知らせは読みに入るか打ち切りに数える）・N3（同じ読みを 2 回数えない）・
// N4（止めたあとに知らせ・返事・合図を入れても数は変わらない）。`-race` で動かす前提。
//
// 時間では待たない（待つのは、差しかえた部品を放すチャンネルだけ。見切りは testwait の After）。出来事の順番だけを混ぜる。
// 並びの種は固定（回ごとに変わらない）。落ちたときは、メッセージの「種」「並び」で同じ並びをもう一度流せる。

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/pirishiki/raisechat/server/internal/testwait"
)

const l70MixSeed = 20261222

// ======================= 未読（now を足した UnreadTab）=======================

type nmOp int

const (
	nmO1p nmOp = iota // 読み直しの知らせ（引いた d>0）
	nmO1z             // 読み直しの知らせ（引いた d=0）
	nmO3              // ほかの種類の知らせ
	nmNow             // OnEventNow
	nmS               // 眠りが「過ぎた」で戻る
	nmSc              // 眠りが「ctx の終わり」で戻る（止める合図のあとだけ）
	nmL               // 係が隙間から次の鍵を取る
	nmC               // ctx が終わる
	nmFS              // 読みが成功で戻る
	nmFF              // 読みが失敗で戻る
	nmFC              // 読みが ctx の終わりで戻る（止める合図のあとだけ）
	nmCount
)

var nmNames = []string{"O1p", "O1z", "O3", "NOW", "S", "Sc", "L", "C", "FS", "FF", "FC"}

const (
	nmIdle  = iota // 係がいない
	nmStart        // 眠らない道で最初の鍵の前
	nmSleep        // 眠り中
	nmRead         // 読み中
	nmGap          // again の読み直しの境目
)

// nmModel は、順番の仕様（参照）。表 A の now の列と、表 `UnreadTab` の ○ のマスを写した。
type nmModel struct {
	phase                     int
	again, dead               bool
	fetches, drops, fcAborted int
}

func (m *nmModel) ok(op nmOp) bool {
	switch op {
	case nmS:
		return m.phase == nmSleep
	case nmSc:
		return m.phase == nmSleep && m.dead
	case nmL:
		return m.phase == nmStart || m.phase == nmGap
	case nmFS, nmFF:
		return m.phase == nmRead
	case nmFC:
		return m.phase == nmRead && m.dead
	}
	return true
}

// lock は、係が鍵を取った所：ctx が終わっていれば読まずに数えて止まる。生きていれば読みを始める。
func (m *nmModel) lock() bool {
	if m.dead {
		m.drops++
		m.again = false
		m.phase = nmIdle
		return true
	}
	m.again = false
	m.fetches++
	m.phase = nmRead
	return true
}

// do は、出来事を 1 つ入れる。係が次の所へ進む（待つ所がある）出来事なら moved を返す。
func (m *nmModel) do(op nmOp) (moved bool) {
	switch op {
	case nmO1p, nmO1z:
		if m.dead {
			return false
		}
		if m.phase != nmIdle {
			m.again = true
			return false
		}
		if op == nmO1p {
			m.phase = nmSleep
		} else {
			m.phase = nmStart
		}
		return true
	case nmO3:
		return false
	case nmNow:
		if m.dead {
			return false
		}
		switch m.phase {
		case nmIdle:
			m.phase = nmStart // 乱数を呼ばず眠らない
			return true
		case nmSleep:
			return m.lock() // 起こして今読む（OnDrop は呼ばない）
		default:
			m.again = true
			return false
		}
	case nmC:
		m.dead = true
		return false
	case nmS, nmSc, nmL:
		return m.lock()
	case nmFS, nmFF, nmFC:
		if op == nmFC {
			m.fcAborted++
		}
		switch {
		case m.dead && m.again:
			m.drops++
			m.again = false
			m.phase = nmIdle
		case m.dead:
			m.phase = nmIdle
		case m.again:
			m.phase = nmGap
		default:
			m.phase = nmIdle
		}
		return true
	}
	return false
}

func (m *nmModel) kind() string {
	switch m.phase {
	case nmStart:
		return "gapS"
	case nmSleep:
		return "sleep"
	case nmRead:
		return "fetch"
	case nmGap:
		return "gapA"
	}
	return "stop"
}

func (m *nmModel) drain() {
	for m.phase != nmIdle {
		switch m.phase {
		case nmSleep:
			if m.dead {
				m.do(nmSc)
			} else {
				m.do(nmS)
			}
		case nmStart, nmGap:
			m.do(nmL)
		case nmRead:
			if m.dead {
				m.do(nmFC)
			} else {
				m.do(nmFS)
			}
		}
	}
}

func nmSeqName(ops []nmOp) string {
	var parts []string
	for _, o := range ops {
		parts = append(parts, nmNames[o])
	}
	return strings.Join(parts, ",")
}

// nmExec は、並び ops を、本物のタブで動かし、1 出来事ごとに参照と比べる。
func nmExec(t *testing.T, ops []nmOp) {
	t.Helper()
	h := nwNew(t, false)
	h.label = fmt.Sprintf("並び[%s]", nmSeqName(ops))
	m := &nmModel{}
	for i, op := range ops {
		woke := op == nmNow && m.phase == nmSleep && !m.dead
		switch op {
		case nmO1p:
			h.setDraw(9)
			h.event("message")
		case nmO1z:
			h.setDraw(0)
			h.event("read")
		case nmO3:
			h.event(jtOther[i%len(jtOther)])
		case nmNow:
			h.now()
		case nmS:
			h.retSleep(true)
		case nmSc:
			h.retSleep(false)
		case nmL:
			h.releaseGap()
		case nmC:
			h.cancelTab()
		case nmFS:
			h.retFetch(nil)
		case nmFF:
			h.retFetch(errLtFail)
		case nmFC:
			h.retFetch(context.Canceled)
		}
		moved := m.do(op)
		if woke {
			h.curSleep = nil // 起こされた眠りは、自分で戻った
		}
		if moved {
			if got := h.next(); got != m.kind() {
				h.fatalf("%d 番目の出来事 %s のあと：係は %s のはずが %s", i+1, nmNames[op], m.kind(), got)
			}
		} else {
			h.assertKind(m.kind())
		}
		nmCompare(h, m, fmt.Sprintf("%d 番目の出来事 %s のあと", i+1, nmNames[op]))
	}
	h.drain()
	m.drain()
	nmCompare(h, m, "全部放したあと")
	// N2：止める前に受けた知らせは、読みに入るか、打ち切りに数えられるか（黙って消えない）。
	if h.uncovered.Load() && !h.cancelled.Load() {
		h.errf("N2：ctx が生きているのに、読みに入らなかった知らせが残ったまま止まった")
	}
	h.probeStopped()
}

func nmCompare(h *nwH, m *nmModel, when string) {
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
	if h.liveEvents.Load() < int64(h.tab.Fetches()) {
		h.fatalf("%s：読み %d 回が、知らせ・now %d 個より多い", when, h.tab.Fetches(), h.liveEvents.Load())
	}
}

func nmEnumerate(m nmModel, prefix []nmOp, maxLen int, visit func([]nmOp)) {
	if len(prefix) > 0 {
		visit(prefix)
	}
	if len(prefix) == maxLen {
		return
	}
	for op := nmOp(0); op < nmCount; op++ {
		if !m.ok(op) {
			continue
		}
		next := m
		next.do(op)
		nmEnumerate(next, append(prefix[:len(prefix):len(prefix)], op), maxLen, visit)
	}
}

// 長さ 4 までの、起きうる並びを全部。
func TestL70Mix_UnreadNow_AllSequencesUpTo4(t *testing.T) {
	count := 0
	nmEnumerate(nmModel{}, nil, 4, func(ops []nmOp) {
		count++
		nmExec(t, ops)
	})
	if count < 300 {
		t.Fatalf("並びの数 %d が少なすぎる（数え方がおかしい）", count)
	}
	t.Logf("%d 本の並びを確かめた", count)
}

// 長さ 6・8 は、種つきの乱数の並び（起きうる出来事の中から選ぶ）。
func TestL70Mix_UnreadNow_SeededRandom(t *testing.T) {
	for _, n := range []int{6, 8} {
		rng := rand.New(rand.NewPCG(uint64(n), l70MixSeed))
		for k := 0; k < 400; k++ {
			m := nmModel{}
			var ops []nmOp
			for len(ops) < n {
				var cand []nmOp
				for op := nmOp(0); op < nmCount; op++ {
					if m.ok(op) {
						cand = append(cand, op)
					}
				}
				op := cand[rng.IntN(len(cand))]
				m.do(op)
				ops = append(ops, op)
			}
			nmExec(t, ops)
		}
	}
}

// 同時に多数の goroutine から、知らせ・now を入れても、同時に 2 本は動かず、数が合う（-race で鍵の守りも見る）。
// 読みを止めておき、その途中に来た分は、何回来ても打ち直し 1 回になる。
func TestL70Mix_UnreadNow_ConcurrentEvents(t *testing.T) {
	h := nwNew(t, false)
	h.setDraw(0)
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
			h.now()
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
	h.probeStopped()
}

// ======================= LatestTab =======================

func TestL70Mix_LatestTab(t *testing.T) {
	const runs, steps = 300, 14
	for k := 0; k < runs; k++ {
		seed := uint64(k)
		t.Run(fmt.Sprintf("種%d", k), func(t *testing.T) { ltMixRun(t, seed, steps) })
	}
}

func ltMixRun(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, l70MixSeed))
	h := ltNew(t)
	h.label = fmt.Sprintf("種%d", seed)
	var live *ltCall
	var olds []*ltCall
	var pending, ns int64
	stopped := false
	fetches, restarts := 0, 0
	var trace []string
	// V1：record(counted) の参照。返した時点で、その読みが数える読み（今の読みのまま返った）かを決める。
	exp := map[*ltCall]bool{}
	speedExp, failIssued := 0, 0
	check := func(when string) {
		t.Helper()
		if got := h.tab.Fetches(); got != fetches {
			h.fatalf("%s：Fetches %d（参照 %d）。並び %v", when, got, fetches, trace)
		}
		if got := h.tab.Restarts(); got != restarts {
			h.fatalf("%s：Restarts %d（参照 %d）。並び %v", when, got, restarts, trace)
		}
	}
	// 返事待ちの全部を返す：やめた読み（FX）を先に、そのあと数える読み。
	retOlds := func() {
		for _, c := range olds {
			exp[c] = false
			h.retX(c)
		}
		olds = nil
	}
	for step := 0; step < steps; step++ {
		var cand []string
		cand = append(cand, "R", "R", "R", "C")
		if live != nil {
			cand = append(cand, "FS", "FS", "FF", "FSg", "FSgF")
		}
		if len(olds) > 0 {
			cand = append(cand, "FX", "FX")
		}
		op := cand[rng.IntN(len(cand))]
		trace = append(trace, op)
		switch op {
		case "R":
			ns += 10
			h.event(ns)
			if !stopped {
				if pending == 0 {
					pending = ns
				}
				fetches++
				if live != nil {
					restarts++
					olds = append(olds, live)
				}
				c := h.call()
				if !c.since.Equal(at(pending)) {
					h.fatalf("R のあと：since が %v（at(%d) のはず）。並び %v", c.since, pending, trace)
				}
				if live != nil && !isRestarted(live.c) {
					h.fatalf("R のあと：前の読みが ErrRestarted でやめられていない。並び %v", trace)
				}
				live = c
			}
		case "C":
			h.cancel()
			stopped = true
			if live != nil && (live.c.Err() == nil || isRestarted(live.c)) {
				h.fatalf("C のあと：数える読みの理由が context.Canceled でない（%v）。並び %v", context.Cause(live.c), trace)
			}
		case "FS", "FF":
			var err error
			if op == "FF" {
				err = errLtFail
			}
			if stopped {
				err = live.c.Err()
			}
			exp[live] = true
			switch {
			case op == "FF" && !stopped:
				failIssued++
			case op == "FS" && !stopped:
				speedExp++
			}
			h.ret(live, err)
			// やめた読みの返事は、数える読みの返事と前後してよい。数える読みの返事を処理し終わるのを待ってから、次の出来事を入れる
			// （処理が終わる前に次の知らせが来ると、参照と違う順番になるため）。
			retOlds()
			live = nil
			if !stopped {
				pending = 0
			}
			h.wait()
		case "FSg", "FSgF":
			// 表 B2 の FSg：返事を作ったあと、return する直前に R（鍵を取る前の R）。FSgF は返事が失敗のとき（FX-失敗）。
			var err error
			if op == "FSgF" {
				err = errLtFail
			}
			if stopped {
				err = live.c.Err()
			}
			ns += 10
			if stopped {
				exp[live] = true // 止める合図のあとの R は何もしない：返った読みがそのまま数える読み
			} else {
				exp[live] = false // R が先に鍵を取る：今の読みをやめて新しい読みを打つ（返った読みは FX-成功／FX-失敗）
				if op == "FSgF" {
					failIssued++
				}
				fetches++
				restarts++
			}
			h.retHook(live, err, ns)
			if stopped {
				live = nil
			} else {
				c := h.call()
				if !c.since.Equal(at(pending)) {
					h.fatalf("FSg のあと：since が %v（at(%d) のはず。同じ起点を残す）。並び %v", c.since, pending, trace)
				}
				live = c
			}
		case "FX":
			i := rng.IntN(len(olds))
			exp[olds[i]] = false
			h.retX(olds[i])
			olds = append(olds[:i], olds[i+1:]...)
		}
		check(fmt.Sprintf("%d 番目の %s のあと", step+1, op))
	}
	// 全部返して止める。
	if live != nil {
		var err error
		if stopped {
			err = live.c.Err()
		} else {
			speedExp++
		}
		exp[live] = true
		h.ret(live, err)
	}
	retOlds()
	h.cancel()
	h.wait()
	// V1 の不変条件：どの読みの record もちょうど 1 回・counted が参照どおり・同じ起点を 2 回数えない・本当の失敗は消えない。
	h.awaitRecords(fetches)
	if got := len(h.records()); got != fetches {
		h.fatalf("V1：record が %d 回（読みは %d 回）。並び %v", got, fetches, trace)
	}
	seenRec := map[*ltCall]int{}
	for _, r := range h.records() {
		seenRec[r.call]++
		if want, ok := exp[r.call]; ok && r.counted != want {
			h.fatalf("V1：record の counted が %v（参照 %v）。並び %v", r.counted, want, trace)
		}
	}
	for c, n := range seenRec {
		if n != 1 {
			h.fatalf("V1：1 つの読み（since %v）の record が %d 回。並び %v", c.since, n, trace)
		}
	}
	tl := h.tally()
	for i := range tl.SpeedSince {
		for j := i + 1; j < len(tl.SpeedSince); j++ {
			if tl.SpeedSince[i].Equal(tl.SpeedSince[j]) {
				h.fatalf("V1：同じ起点 %v を 2 回数えた。並び %v", tl.SpeedSince[i], trace)
			}
		}
	}
	if tl.Speed != speedExp {
		h.fatalf("V1：速さに数えた読みが %d（参照 %d）。並び %v", tl.Speed, speedExp, trace)
	}
	if tl.Fail != failIssued {
		h.fatalf("V1：失敗が %d（本当の失敗は %d。消えた・増えた）。並び %v", tl.Fail, failIssued, trace)
	}
	// N4：止めたあとに知らせを入れても、数は変わらない。
	f0, r0 := h.tab.Fetches(), h.tab.Restarts()
	h.event(ns + 10)
	h.event(ns + 20)
	h.wait()
	if h.tab.Fetches() != f0 || h.tab.Restarts() != r0 {
		h.errf("N4：止めたあとに数が変わった。並び %v", trace)
	}
	h.noCall(f0)
}

// ======================= RosterTab =======================

func TestL70Mix_RosterTab(t *testing.T) {
	const runs, steps = 300, 16
	for k := 0; k < runs; k++ {
		seed := uint64(k)
		t.Run(fmt.Sprintf("種%d", k), func(t *testing.T) { rsMixRun(t, seed, steps) })
	}
}

func rsMixRun(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, l70MixSeed))
	h := rsNew(t, 250)
	h.label = fmt.Sprintf("種%d", seed)
	const pages = 3 // 250 人 = 100・100・50
	pageOf := func(c *rsCall) int { return int(c.ids[0]-1) / 100 }
	var inflight []*rsCall
	var started, returned [pages]int // ページごとに、始めた数・返した数
	fired := 0                       // 待ちの終わりを起こした数
	alive := true
	var ns int64
	var trace []string
	take := func() *rsCall {
		c := h.call()
		if len(c.ids) > 100 {
			h.fatalf("1 回の読みが %d 人（100 人まで）。並び %v", len(c.ids), trace)
		}
		pg := pageOf(c)
		if !rsSame(c.ids, rsRange(pg*100, min(pg*100+100, 250))) {
			h.fatalf("ページ %d の ids が順番どおりでない。並び %v", pg, trace)
		}
		started[pg]++
		if pg > 0 && started[pg] > returned[pg-1] {
			h.fatalf("ページ %d を、前のページの返事より先に打った。並び %v", pg, trace)
		}
		inflight = append(inflight, c)
		return c
	}
	check := func(when string) {
		t.Helper()
		if got := h.tab.Flushes(); got != started[0] {
			h.fatalf("%s：Flushes %d（最初のページを打った数 %d）。並び %v", when, got, started[0], trace)
		}
	}
	armedAtC, inflightAtC := 0, 0
	for step := 0; step < steps; step++ {
		var cand []string
		cand = append(cand, "resync", "resync")
		if fired < h.timerCount() {
			cand = append(cand, "fire", "fire")
		}
		if len(inflight) > 0 {
			cand = append(cand, "ok", "ok", "ng")
		}
		if alive {
			cand = append(cand, "C")
		}
		op := cand[rng.IntN(len(cand))]
		trace = append(trace, op)
		switch op {
		case "resync":
			ns += 10
			h.resync(ns)
		case "fire":
			h.fire(fired)
			fired++
			if alive {
				take()
			}
		case "ok", "ng":
			i := rng.IntN(len(inflight))
			c := inflight[i]
			inflight = append(inflight[:i], inflight[i+1:]...)
			pg := pageOf(c)
			var err error
			if op == "ng" {
				err = errLtFail
			}
			if !alive {
				err = c.c.Err()
			}
			h.ret(c, err)
			returned[pg]++
			if alive && pg+1 < pages {
				take() // 成功でも失敗でも、残りの人も打つ（K12）
			}
		case "C":
			armedAtC = h.timerCount() - fired
			inflightAtC = len(inflight)
			h.cancel()
			alive = false
			for _, c := range inflight {
				if c.c.Err() == nil {
					h.fatalf("C のあと：打っている読みの ctx が終わらない。並び %v", trace)
				}
			}
		}
		check(fmt.Sprintf("%d 番目の %s のあと", step+1, op))
	}
	// 片づけ：全部返す。止める合図を出し、待ちの終わりを全部起こす（遅れて来た合図）。
	if alive {
		armedAtC = h.timerCount() - fired
		inflightAtC = len(inflight)
		h.cancel()
		alive = false
	}
	for _, c := range inflight {
		h.ret(c, c.c.Err())
	}
	inflight = nil
	for fired < h.timerCount() {
		h.fire(fired)
		fired++
	}
	h.wait()
	check("片づけのあと")
	// N4：止めたあとに resync・待ちの終わりが来ても、読みは増えない。
	h.resync(ns + 10)
	h.wait()
	h.noCall(started[0])
	// N2：まだ始めていなかった待ち（flush）は、OnDrop に数える（残りのページの分があっても、数は範囲の中）。
	if d := int(h.drops.Load()); d < armedAtC || d > armedAtC+inflightAtC {
		h.errf("N2：OnDrop が %d 回（止める合図のとき、待ち %d 個・打っていた flush %d 本。%d〜%d 回のはず）。並び %v",
			d, armedAtC, inflightAtC, armedAtC, armedAtC+inflightAtC, trace)
	}
}

// ======================= ReadSender =======================

func TestL70Mix_ReadSender(t *testing.T) {
	const runs, steps = 300, 14
	for k := 0; k < runs; k++ {
		seed := uint64(k)
		t.Run(fmt.Sprintf("種%d", k), func(t *testing.T) { rdMixRun(t, seed, steps) })
	}
}

func rdMixRun(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, l70MixSeed))
	h := rdNew(t)
	h.label = fmt.Sprintf("種%d", seed)
	doneCh := h.doneCh // done が呼ばれたことの合図（返事のあとの同期に使う）
	var inflight []*rdCall
	var sent int64
	posts, wantDones := 0, 0
	alive := true
	var trace []string
	for step := 0; step < steps; step++ {
		var cand []string
		cand = append(cand, "req", "req", "req")
		if len(inflight) > 0 {
			cand = append(cand, "ok", "ng")
		}
		if alive {
			cand = append(cand, "C")
		}
		op := cand[rng.IntN(len(cand))]
		trace = append(trace, op)
		switch op {
		case "req":
			seq := int64(rng.IntN(14))
			h.request(seq)
			if alive && seq > sent {
				sent = seq
				posts++
				c := h.call()
				if c.seq != seq {
					h.fatalf("POST の番号が %d（%d のはず）。並び %v", c.seq, seq, trace)
				}
				inflight = append(inflight, c)
			}
		case "ok", "ng":
			i := rng.IntN(len(inflight))
			c := inflight[i]
			inflight = append(inflight[:i], inflight[i+1:]...)
			var err error
			if op == "ng" {
				err = errLtFail
			}
			if !alive {
				err = c.c.Err()
			}
			c.ret <- err
			if alive {
				wantDones++
				select {
				case <-doneCh: // 止める合図の前の返事は done を 1 回呼ぶ（次の出来事の前に、ここで見届ける）
				case <-testwait.After():
					h.fatalf("返事のあと done が呼ばれない。並び %v", trace)
				}
			}
		case "C":
			h.cancel()
			alive = false
			for _, c := range inflight {
				if c.c.Err() == nil {
					h.fatalf("C のあと：打っている POST の ctx が終わらない。並び %v", trace)
				}
			}
		}
		if got := h.s.SentSeq(); got != sent {
			h.fatalf("%d 番目の %s のあと：SentSeq %d（参照 %d）。並び %v", step+1, op, got, sent, trace)
		}
		if got := h.s.Posts(); got != posts {
			h.fatalf("%d 番目の %s のあと：Posts %d（参照 %d）。並び %v", step+1, op, got, posts, trace)
		}
	}
	h.cancel()
	for _, c := range inflight {
		c.ret <- c.c.Err()
	}
	h.wait()
	// N3：done は、止める合図の前の返事 1 つにつき 1 回だけ。止めたあとの返事では呼ばない。
	if got := int(h.dones.Load()); got != wantDones {
		h.errf("N3：done が %d 回（%d 回のはず）。並び %v", got, wantDones, trace)
	}
	// N4：止めたあとの Request で、数は変わらない。
	h.request(100)
	h.wait()
	h.noCall(posts)
	if h.s.SentSeq() != sent {
		h.errf("N4：止めたあとに SentSeq が変わった。並び %v", trace)
	}
}

// ======================= PaneMimic =======================

func TestL70Mix_PaneMimic(t *testing.T) {
	const runs, steps = 300, 16
	for k := 0; k < runs; k++ {
		seed := uint64(k)
		// 失敗なし：最後に、サーバーの番号まで読めた番号・変わった番号が進んでいる（N2：知らせは黙って消えない）。
		t.Run(fmt.Sprintf("失敗なし/種%d", k), func(t *testing.T) { pmMixRun(t, seed, steps, false) })
		// 失敗あり：番号は戻らない・止めたあとは読まない（収束は決めない：聞き直しはまねないため）。
		t.Run(fmt.Sprintf("失敗あり/種%d", k), func(t *testing.T) { pmMixRun(t, seed, steps, true) })
	}
}

func pmMixRun(t *testing.T, seed uint64, steps int, failures bool) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, l70MixSeed))
	h := pmNew(t, pmStart, true)
	h.label = fmt.Sprintf("種%d 失敗%v", seed, failures)
	serverLast, changeLast := int64(10), int64(3) // サーバーの最新の番号（読めた番号・変わった番号の始まりと同じ）
	var trace []string
	stopped := false
	var lastSynced, lastCursor int64 = 10, 3
	callsAfterStop := 0
	// serve は、いま来ている読みを 1 つ、サーバーの今の状態で返す（来ていなければ false）。
	serve := func(block bool) bool {
		var c *pmCall
		if block {
			select {
			case c = <-h.calls:
			case <-testwait.After():
				h.fatalf("読みが来ない。並び %v", trace)
			}
		} else {
			select {
			case c = <-h.calls:
			default:
				return false
			}
		}
		if stopped {
			callsAfterStop++
		}
		if failures && rng.IntN(8) == 0 {
			h.retErr(c, errLtFail)
			return true
		}
		switch c.kind {
		case "after":
			count := min(3, int(serverLast-c.arg))
			last := c.arg + int64(count)
			h.retAfter(c, AfterPage{LastMessageSeq: lastNonZero(count, last), Count: count, HasNewer: serverLast > last, LastSeq: serverLast})
		case "changes":
			count := min(2, int(changeLast-c.arg))
			top := c.arg + int64(count)
			h.retChanges(c, ChangesPage{MaxChangeSeq: lastNonZero(count, top), Count: count, HasMore: changeLast > top, LastSeq: serverLast})
		}
		return true
	}
	monotone := func(when string) {
		t.Helper()
		if s := h.pane.Synced(); s < lastSynced {
			h.fatalf("%s：読めた番号が戻った（%d→%d）。並び %v", when, lastSynced, s, trace)
		} else {
			lastSynced = s
		}
		if c := h.pane.Cursor(); c < lastCursor {
			h.fatalf("%s：変わった番号が戻った（%d→%d）。並び %v", when, lastCursor, c, trace)
		} else {
			lastCursor = c
		}
		if h.pane.Synced() > serverLast || h.pane.Cursor() > changeLast {
			h.fatalf("%s：サーバーより先の番号を持った。並び %v", when, trace)
		}
	}
	for step := 0; step < steps; step++ {
		var cand []string
		cand = append(cand, "msg", "msg", "chg", "resync", "other", "old", "serve", "serve", "serve")
		if !stopped && step > steps/2 {
			cand = append(cand, "C")
		}
		op := cand[rng.IntN(len(cand))]
		trace = append(trace, op)
		switch op {
		case "msg":
			serverLast++
			h.ev(pmMsg(pmConv, serverLast))
		case "chg":
			changeLast++
			h.ev(pmChanged(pmConv, changeLast))
		case "resync":
			h.ev(WSEvent{Type: "resync"})
		case "other":
			h.ev(WSEvent{Type: "read", WorkspaceID: pmWS, ConversationID: pmConv, Seq: serverLast + 5})
			h.ev(pmMsg(pmConv+1, serverLast+5)) // 別の会話
		case "old":
			h.ev(pmMsg(pmConv, 1))
			h.ev(pmChanged(pmConv, 1))
		case "serve":
			serve(false)
		case "C":
			h.cancel()
			stopped = true
		}
		monotone(fmt.Sprintf("%d 番目の %s のあと", step+1, op))
	}
	// 片づけ：来ている読みを全部返して、タブが止まるまで待つ。
	done := make(chan struct{})
	go func() { h.pane.Wait(); close(done) }()
loop:
	for {
		select {
		case c := <-h.calls:
			h.calls <- c
			serve(true)
		case <-done:
			break loop
		case <-testwait.After():
			h.fatalf("タブが止まらない。並び %v", trace)
		}
	}
	monotone("片づけのあと")
	// N1（同時に 1 本まで）は、pmH.http の中で毎回見ている。
	if stopped {
		// 止める合図のあと、新しい読みは始まらない（止める前に打っていた 1 本の返事は受ける）。
		if callsAfterStop > 1 {
			h.errf("止める合図のあとに読みが %d 本（打っていた 1 本までのはず）。並び %v", callsAfterStop, trace)
		}
		f0 := h.pane.Fetches()
		h.ev(pmMsg(pmConv, serverLast+1))
		h.wait()
		if h.pane.Fetches() != f0 {
			h.errf("N4：止めたあとの知らせで読みが増えた。並び %v", trace)
		}
	}
	if !failures && !stopped {
		// N2：知らせは黙って消えない。最後は、サーバーの番号まで読めている（失敗がなく、止めてもいないとき）。
		if h.pane.Synced() != serverLast || h.pane.Cursor() != changeLast {
			h.errf("N2：最後の読めた番号 %d・変わった番号 %d が、サーバーの %d・%d と合わない。並び %v",
				h.pane.Synced(), h.pane.Cursor(), serverLast, changeLast, trace)
		}
	}
	// OnSeen の値は、戻らず、サーバーの番号より先にならない。
	prev := int64(0)
	for _, v := range h.seenVals() {
		if v < prev || v > serverLast {
			h.errf("OnSeen の値が戻った・先すぎる：%v。並び %v", h.seenVals(), trace)
			break
		}
		prev = v
	}
}

// lastNonZero は、0 件のとき 0（画面と同じ：0 件では番号を進めない）、あればその番号。
func lastNonZero(count int, v int64) int64 {
	if count == 0 {
		return 0
	}
	return v
}

// ======================= ScreenLine =======================

func TestL70Mix_ScreenLine(t *testing.T) {
	const runs, steps = 300, 12
	for k := 0; k < runs; k++ {
		seed := uint64(k)
		t.Run(fmt.Sprintf("種%d", k), func(t *testing.T) { slMixRun(t, seed, steps) })
	}
}

// slModel は、表 F を写した小さい状態機械（参照）。
type slModel struct {
	state                        string // T0・T1・T2・T3・TC・TD
	hello, msg, resync, msgDeliv int
	dials, rts                   int
	collapsed                    bool // 崩れたは、TC に入ったら、片づけて TD になっても消えない（結果に残す印）
}

func slMixRun(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, l70MixSeed))
	fx := slNew(t)
	fx.label = fmt.Sprintf("種%d", seed)
	if err := fx.sl.Open(); err != nil {
		fx.fatalf("Open がエラー: %v", err)
	}
	m := &slModel{state: "T0", dials: 1}
	var trace []string
	var ns int64 = 100_000_000_000
	for step := 0; step < steps; step++ {
		fx.nowNs.Store(ns)
		ns += 1_000_000
		var cand []string
		switch m.state {
		case "T0":
			cand = []string{"hello", "msg", "ping", "sclose", "thello", "reconnect", "close"}
		case "T1":
			cand = []string{"msg", "msg", "ping", "sclose", "tsilence", "reconnect", "close"}
		case "T2":
			cand = []string{"msg", "ping", "wait", "waitfail", "close"}
		case "T3":
			cand = []string{"hello", "hello", "msg", "ping", "sclose", "thello", "reconnect", "close"}
		case "TC":
			cand = []string{"hello", "msg", "ping", "sclose", "stale", "reconnect", "close"}
		case "TD":
			cand = []string{"hello", "msg", "ping", "sclose", "stale", "reconnect", "close", "stalewait"}
		}
		op := cand[rng.IntN(len(cand))]
		trace = append(trace, m.state+":"+op)
		switch op {
		case "hello":
			fx.hello()
			if m.state == "T0" || m.state == "T3" {
				m.hello++
				m.resync++
				if m.state == "T3" {
					m.rts++
				}
				m.state = "T1"
			}
		case "msg":
			fx.deliver(slMsg)
			if m.state == "T1" {
				m.msg++
				m.msgDeliv++
			}
		case "ping":
			fx.deliver(WSEvent{Type: "ping"})
		case "sclose":
			fx.serverClose()
			if m.state == "T0" || m.state == "T1" || m.state == "T3" {
				m.state = "TC"
			}
		case "thello":
			fx.fire("hello")
			m.state = "TC"
		case "tsilence":
			fx.fire("silence")
			m.state = "TC"
		case "stale":
			fx.fireStale("hello")
			fx.fireStale("silence")
		case "reconnect":
			fx.sl.Reconnect()
			fx.settle()
			switch m.state {
			case "T0", "T1":
				m.state = "T2"
			case "T3":
				m.state = "TC"
			}
		case "wait":
			fx.fire("wait")
			m.dials++
			m.state = "T3"
		case "waitfail":
			fx.mu.Lock()
			fx.dialErr = errSlDial
			fx.mu.Unlock()
			fx.fire("wait")
			fx.mu.Lock()
			fx.dialErr = nil
			fx.mu.Unlock()
			m.dials++
			m.state = "TC"
		case "stalewait":
			fx.fireStale("wait")
		case "close":
			fx.sl.Close()
			fx.settle()
			m.state = "TD"
		}
		s := fx.snap()
		when := fmt.Sprintf("%d 番目の %s のあと（並び %v）", step+1, op, trace)
		if m.state == "TC" {
			m.collapsed = true
		}
		if s.collapsed != m.collapsed {
			fx.fatalf("%s：崩れたが %v（状態 %s）：理由 %q", when, s.collapsed, m.state, s.reason)
		}
		if s.hello != m.hello || s.msg != m.msg || s.resync != m.resync || s.msgDeliv != m.msgDeliv || s.all != m.resync+m.msgDeliv {
			fx.fatalf("%s：hello %d/%d・message %d/%d・配った resync %d/%d・message %d/%d（実際/参照）", when,
				s.hello, m.hello, s.msg, m.msg, s.resync, m.resync, s.msgDeliv, m.msgDeliv)
		}
		if s.dials != m.dials || s.rts != m.rts {
			fx.fatalf("%s：Dial %d/%d・つなぎ直しの速さ %d/%d（実際/参照）", when, s.dials, m.dials, s.rts, m.rts)
		}
		if s.waitArmed != (m.state == "T2") {
			fx.fatalf("%s：つなぎ直しの待ち %v（状態 %s）", when, s.waitArmed, m.state)
		}
		if s.ping != 0 {
			fx.fatalf("%s：ping を数えた", when)
		}
	}
	// 片づけ：2 回呼んでよい。片づけたあと、知らせ・hello・待ちの終わりを入れても、数は変わらない（N4）。
	fx.sl.Close()
	fx.sl.Close()
	fx.settle()
	s0 := fx.snap()
	fx.deliver(slMsg)
	fx.hello()
	fx.fireStale("hello")
	fx.fireStale("silence")
	fx.fireStale("wait")
	s1 := fx.snap()
	if s1.hello != s0.hello || s1.msg != s0.msg || s1.all != s0.all || s1.dials != s0.dials || s1.rts != s0.rts {
		fx.errf("N4：片づけたあとに数が変わった（%+v → %+v）。並び %v", s0, s1, trace)
	}
}
