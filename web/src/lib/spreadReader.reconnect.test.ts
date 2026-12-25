import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { READ_RETRY_STEPS_MS, setSpreadForTest, SpreadReader, type ReadOutcome } from './spreadReader.ts'

// つなぎ直した合図（L-89）を入れた、読む部品の「状態 × 出来事」の全マス。名前の終わりは、場面の一覧の表のマス。
// 「起きない」（n）のマスも、起こそうとして、何も変わらないことを確かめる。

type Mode = 'restart' | 'again' | 'hold'
const SPREAD = 150
let spread = SPREAD

type Read = { signal: AbortSignal; settle: (o: ReadOutcome) => void; ended: boolean }
function make(mode: Mode) {
  const reads: Read[] = []
  const reader = new SpreadReader({
    part: 'test',
    read: (signal) =>
      new Promise((resolve) => {
        const r: Read = { signal, ended: false, settle: (o) => { r.ended = true; resolve(o) } }
        reads.push(r)
      }),
    ...(mode === 'restart' ? {} : { nowWhileReading: 'again' as const }),
    ...(mode === 'hold' ? { holdRetry: true } : {}),
  })
  reader.attach()
  const flush = () => vi.advanceTimersByTimeAsync(0)
  const settle = async (o: ReadOutcome) => {
    reads.at(-1)?.settle(o)
    await flush()
  }
  return { reader, reads, settle, flush, look: () => ({ timers: vi.getTimerCount(), live: reads.filter((r) => !r.signal.aborted && !r.ended).length }) }
}
type World = ReturnType<typeof make>
const reconnected = (w: World) => w.reader.soon(true)

const ENTER: Record<string, (w: World) => Promise<void> | void> = {
  S1: () => {},
  S2: (w) => w.reader.soon(),
  S3: async (w) => { void w.reader.now(); await w.settle('retry') },
  S4: (w) => void w.reader.now(),
  S5: (w) => { void w.reader.now(); w.reader.soon() },
  S6: (w) => { void w.reader.now(); reconnected(w) },
  S7: async (w) => { void w.reader.now(); reconnected(w); await vi.advanceTimersByTimeAsync(SPREAD) },
  S8: (w) => { void w.reader.now(); w.reader.soon(); w.reader.detach() },
  S9: (w) => { void w.reader.now(); w.reader.detach(); w.reader.dispose() },
  S10: async (w) => { await ENTER.S7(w); w.reader.soon() },
}
const FIRE: Record<string, (w: World) => Promise<unknown> | void> = {
  E1: reconnected,
  E2: (w) => { spread = 0; reconnected(w) },
  E3: (w) => w.reader.soon(),
  E4: (w) => void w.reader.now(),
  E5: () => vi.advanceTimersByTimeAsync(SPREAD),
  E6: () => vi.advanceTimersByTimeAsync(READ_RETRY_STEPS_MS[0]),
  E7: (w) => w.settle('ok'),
  E8: (w) => w.settle('retry'),
  E9: (w) => w.settle('stop'),
  E10: (w) => w.settle('done'),
  E11: (w) => w.reader.detach(),
  E12: (w) => { w.reader.detach(); w.reader.dispose() },
  E13: (w) => w.reader.attach(),
  E15: (w) => w.reader.cancel(),
  // 前に捨てた読みが、あとから終わる。
  E16: async (w) => { w.reads.filter((r) => r.signal.aborted).forEach((r) => r.settle('retry')); await w.flush() },
}

// 結果の印。= 変わらない／n 起きない／W ずらす待ち／Y 聞き直しの待ち／R 新しい読み／A もう 1 回の印／D 捨てる待ち／0 何もない
// 列の番号。E14（待ちだけを消す）は、関数ごとなくしたので欠番。
const COLS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16].map((n) => `E${n}`)
const ROWS: Record<string, string> = {
  //    E1 2 3 4 5 6 7 8 9 10 11 12 13 15 16
  S1: 'W R W R n n n n n n = = = = =',
  S2: '= = = R R R n n n n = 0 = 0 =',
  S3: 'W R W R n R n n n n = 0 = 0 =',
  S4: 'D R A R n n 0 Y 0 0 = 0 = 0 =',
  S5: 'D R = R n n R W W 0 = 0 = 0 =',
  S6: '= = = R R R R W W 0 = 0 = 0 =',
  S7: 'A A A R n n 0 Y 0 0 = 0 = 0 =',
  S10: '= = = R n n R W W 0 = 0 = 0 =',
  S8: '= = = = n n 0 0 0 0 = 0 = 0 =',
  S9: '= = = = n n n n n n = = = = =',
}
const AGAIN: Record<string, string> = { 'S4/E4': 'A', 'S5/E4': '=', 'S6/E4': '=', 'S7/E4': 'A', 'S10/E4': '=' }
const HOLD: Record<string, string> = {
  ...AGAIN, 'S3/E1': '=', 'S3/E2': '=', 'S3/E3': '=',
  'S5/E8': 'Y', 'S5/E9': 'Y', 'S6/E8': 'Y', 'S6/E9': 'Y', 'S10/E8': 'Y', 'S10/E9': 'Y',
}
const WANT: Record<string, { started: number; timers: number; live: number }> = {
  W: { started: 0, timers: 1, live: 0 },
  Y: { started: 0, timers: 1, live: 0 },
  R: { started: 1, timers: 0, live: 1 },
  A: { started: 0, timers: 0, live: 1 },
  D: { started: 0, timers: 1, live: 1 },
  0: { started: 0, timers: 0, live: 0 },
}

beforeEach(() => {
  vi.useFakeTimers()
  spread = SPREAD
  setSpreadForTest(() => spread)
})
afterEach(() => {
  setSpreadForTest(null)
  vi.useRealTimers()
})

describe.each(['restart', 'again', 'hold'] as const)('読む部品（%s）', (mode) => {
  const diff = mode === 'restart' ? {} : mode === 'again' ? AGAIN : HOLD
  const cells = Object.entries(ROWS).flatMap(([s, row]) => row.split(' ').map((r, i) => [`${s}/${COLS[i]}`, (diff as Record<string, string>)[`${s}/${COLS[i]}`] ?? r]))
  it.each(cells)('/%s', async (cell, want) => {
    const [s, e] = cell.split('/')
    const w = make(mode)
    if (e === 'E16') {
      // 前の読みを 1 本捨てておく（返事はまだ来ていない）。
      void w.reader.now()
      w.reader.cancel()
    }
    const waitCut = cell === 'S8/E5' || cell === 'S8/E6'
    if (waitCut) {
      // 待ちが残ったまま、片づけが始まった形。
      await ENTER[e === 'E5' ? 'S2' : 'S3'](w)
      w.reader.detach()
    } else {
      await ENTER[s](w)
    }
    await w.flush()
    const at = w.reads.length
    const before = w.look()
    const retrying = w.reader.retrying
    if (waitCut) {
      before.timers = 0 // 待ちは切れて消える。読みは始まらない。
    }
    // ずらす待ちの途中で来た合図は、待ちを延ばさない。
    const midway = s === 'S2' && (e === 'E1' || e === 'E2' || e === 'E3')
    if (midway) {
      await vi.advanceTimersByTimeAsync(SPREAD - 50)
    }
    await FIRE[e](w)
    await w.flush()
    expect({ started: w.reads.length - at, ...w.look() }).toEqual(want === '=' || want === 'n' ? { started: 0, ...before } : WANT[want])
    if (want === '=') {
      // 待ちの種類も変わらない（聞き直しの待ちが、ずらす待ちに替わっていない）。
      expect(w.reader.retrying).toBe(e === 'E16' ? s === 'S3' : retrying && !waitCut)
    }
    if (midway) {
      await vi.advanceTimersByTimeAsync(50)
      expect(w.reads.length).toBe(at + 1)
    }
    if (want === 'W' || want === 'Y') {
      expect(w.reader.retrying).toBe(want === 'Y')
    }
    if (e === 'E12' || cell === 'S8/E15') {
      // 片づけ終わり（S9）：このあとの知らせでは読まない。
      spread = 0
      w.reader.soon()
      expect(w.reads.length).toBe(at)
    }
    // 捨てられる 1 回が、残っているか・戻ったか。もう一度つなぎ直して見る。
    const canDrop: Record<string, boolean> = mode === 'restart'
      ? { 'S6/E4': true, 'S7/E4': false, 'S10/E4': false, 'S6/E5': false, 'S10/E7': true, 'S6/E7': true }
      : { 'S6/E5': false, 'S10/E7': true, 'S6/E7': true }
    if (cell in canDrop) {
      reconnected(w)
      expect(vi.getTimerCount()).toBe(canDrop[cell] ? 1 : 0)
    }
    if (cell === 'S7/E15') {
      void w.reader.now()
      reconnected(w)
      expect(vi.getTimerCount()).toBe(1)
    }
    if (want === 'A') {
      // 印が本当に付いた：今の読みが終わると、すぐもう 1 回読む。
      await w.settle('ok')
      expect(w.reads.length).toBe(at + 1)
    }
    if (want === 'D') {
      // 待ちが切れると、前の読みをやめて読む。
      const old = w.reads.at(-1)
      await vi.advanceTimersByTimeAsync(SPREAD)
      expect({ dropped: old?.signal.aborted, reads: w.reads.length }).toEqual({ dropped: true, reads: at + 1 })
    }
  })
})
