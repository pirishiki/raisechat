import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { READ_RETRY_STEPS_MS, setSpreadForTest, SpreadReader, spreadMs, type ReadOutcome } from './spreadReader.ts'

// ずらして 1 本ずつ読む部品の、状態 × 出来事の表（L-70）。1 マス 1 本。
// 「起きない」のマスも、起こそうとして、何も変わらないことを確かめる（書いただけにしない）。

type Mode = 'restart' | 'hold' // hold は未読の形（自分の合図も「もう 1 回」・聞き直しの間は知らせで読まない）
type State = 'none' | 'spread' | 'retry' | 'reading' | 'again' | 'closing' | 'closed'
type Event = 'soon' | 'soon0' | 'now' | 'spreadFire' | 'retryFire' | 'ok' | 'fail' | 'stop' | 'done' | 'detach' | 'dispose' | 'reattach'

const SPREAD = 150
let spread = SPREAD

type Read = { signal: AbortSignal; settle: (o: ReadOutcome) => void }
function make(mode: Mode) {
  const reads: Read[] = []
  const reader = new SpreadReader({
    part: 'test',
    read: (signal) => new Promise((settle) => reads.push({ signal, settle })),
    ...(mode === 'hold' ? { nowWhileReading: 'again' as const, holdRetry: true } : {}),
  })
  reader.attach()
  const flush = () => vi.advanceTimersByTimeAsync(0)
  const settle = async (o: ReadOutcome) => {
    reads.at(-1)?.settle(o)
    await flush()
  }
  return { reader, reads, settle, flush }
}
type World = ReturnType<typeof make>

async function enter(w: World, s: State) {
  switch (s) {
    case 'none':
      return
    case 'spread':
      w.reader.soon()
      return
    case 'retry':
      void w.reader.now()
      await w.settle('retry')
      return
    case 'reading':
      void w.reader.now()
      return
    case 'again':
      void w.reader.now()
      w.reader.soon()
      return
    case 'closing':
      void w.reader.now()
      w.reader.soon()
      w.reader.detach()
      return
    case 'closed':
      void w.reader.now()
      w.reader.detach()
      w.reader.dispose()
  }
}

async function fire(w: World, e: Event) {
  switch (e) {
    case 'soon':
      w.reader.soon()
      break
    case 'soon0':
      spread = 0
      w.reader.soon()
      break
    case 'now':
      void w.reader.now()
      break
    case 'spreadFire':
      await vi.advanceTimersByTimeAsync(SPREAD)
      break
    case 'retryFire':
      await vi.advanceTimersByTimeAsync(READ_RETRY_STEPS_MS[0])
      break
    case 'ok':
      await w.settle('ok')
      break
    case 'fail':
      await w.settle('retry')
      break
    case 'stop':
      await w.settle('stop')
      break
    case 'done':
      await w.settle('done')
      break
    case 'detach':
      w.reader.detach()
      break
    case 'dispose':
      w.reader.detach()
      w.reader.dispose()
      break
    case 'reattach':
      w.reader.attach()
  }
  await w.flush()
}

// 新しく始まった読みの数・立っている待ちの数・まだやめていない読みの数で、結果を見る。
type Want = { started: number; timers: number; live: number }
const N: Want = { started: 0, timers: 0, live: 0 } // 何もない
const S: Want = { started: 0, timers: 1, live: 0 } // 待っている
const R: Want = { started: 1, timers: 0, live: 1 } // 新しい読みが始まった
const K: Want = { started: 0, timers: 0, live: 1 } // 今の読みのまま

const EVENTS: Event[] = ['soon', 'soon0', 'now', 'spreadFire', 'retryFire', 'ok', 'fail', 'stop', 'done', 'detach', 'dispose', 'reattach']
const ROWS: Record<State, Want[]> = {
  // 知らせ 知らせ0 自分 ずらし切れ 聞き直し切れ 成功 失敗 断られた 済んだ 片づけ始め 片づけ終わり 付け直し
  none: [S, R, R, N, N, N, N, N, N, N, N, N],
  spread: [S, S, R, R, R, S, S, S, S, S, N, S],
  retry: [S, R, R, S, R, S, S, S, S, S, N, S],
  reading: [K, K, R, K, K, N, S, N, N, K, N, K],
  again: [K, K, R, K, K, R, S, S, N, K, N, K],
  closing: [K, K, K, K, K, N, N, N, N, K, N, K],
  closed: [N, N, N, N, N, N, N, N, N, N, N, N],
}
// 未読の形でちがうマスだけ。
const HOLD: Partial<Record<State, Partial<Record<Event, Want>>>> = {
  retry: { soon0: S },
  reading: { now: K },
  again: { now: K },
}

beforeEach(() => {
  vi.useFakeTimers()
  spread = SPREAD
  setSpreadForTest(() => spread)
})
afterEach(() => {
  setSpreadForTest(null)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe.each(['restart', 'hold'] as const)('状態 × 出来事（%s）', (mode) => {
  const cells = (Object.keys(ROWS) as State[]).flatMap((s) =>
    EVENTS.map((e, i) => [s, e, (mode === 'hold' ? HOLD[s]?.[e] : undefined) ?? ROWS[s][i]] as const),
  )
  it.each(cells)('%s × %s', async (s, e, want) => {
    const w = make(mode)
    await enter(w, s)
    await w.flush()
    const before = w.reads.length
    // 終わった読みは、もう数えない。
    const ended = new Set<Read>(s === 'retry' ? w.reads : [])
    const current = w.reads.at(-1)
    await fire(w, e)
    if ((e === 'ok' || e === 'fail' || e === 'stop' || e === 'done') && current !== undefined) {
      ended.add(current)
    }
    expect({
      started: w.reads.length - before,
      timers: vi.getTimerCount(),
      live: w.reads.filter((r) => !r.signal.aborted && !ended.has(r)).length,
    }).toEqual(want)
  })
})

describe('続けて起きるとき', () => {
  it('聞き直しは 2・4・8・16・30・30 秒。成功したら最初の段に戻る', async () => {
    const w = make('restart')
    void w.reader.now()
    for (const ms of [...READ_RETRY_STEPS_MS, 30000]) {
      await w.settle('retry')
      const n = w.reads.length
      await vi.advanceTimersByTimeAsync(ms - 1)
      expect(w.reads.length).toBe(n)
      await vi.advanceTimersByTimeAsync(1)
      expect(w.reads.length).toBe(n + 1)
    }
    await w.settle('ok')
    void w.reader.now()
    await w.settle('retry')
    await vi.advanceTimersByTimeAsync(2000)
    expect(w.reads.length).toBe(9)
  })

  it('待っている間に知らせが続いても、待ちは延びない', async () => {
    const w = make('restart')
    w.reader.soon()
    await vi.advanceTimersByTimeAsync(SPREAD - 1)
    w.reader.soon()
    await vi.advanceTimersByTimeAsync(1)
    expect(w.reads.length).toBe(1)
  })

  it('now の約束は、読みが失敗しても解ける（聞き直しを待たない）', async () => {
    const w = make('restart')
    const done = vi.fn()
    void w.reader.now().then(done)
    await w.settle('retry')
    expect(done).toHaveBeenCalled()
  })

  it('now で捨てた読みの約束は、新しい読みが終わるまで解けない', async () => {
    const w = make('restart')
    const done = vi.fn()
    void w.reader.now().then(done)
    void w.reader.now()
    w.reads[0].settle('stop')
    await w.flush()
    expect(done).not.toHaveBeenCalled()
    await w.settle('ok')
    expect(done).toHaveBeenCalled()
  })

  it('片づけて付け直したあと、前の読みの後始末が、新しい読みに触らない（StrictMode）', async () => {
    const w = make('restart')
    void w.reader.now()
    w.reader.detach()
    w.reader.dispose()
    w.reader.attach()
    void w.reader.now()
    w.reads[0].settle('retry')
    await w.flush()
    expect(vi.getTimerCount()).toBe(0)
    w.reader.soon()
    await w.settle('ok')
    expect(w.reads.length).toBe(3)
  })

  it('read が投げても、止まらずに聞き直す', async () => {
    const read = vi.fn(() => Promise.reject(new Error('思わぬ失敗')))
    const reader = new SpreadReader({ part: 'test', read })
    reader.attach()
    void reader.now()
    await vi.advanceTimersByTimeAsync(2000)
    expect(read).toHaveBeenCalledTimes(2)
    reader.detach()
    reader.dispose()
  })
})

describe('ずらす長さ', () => {
  it.each([
    [0, 100],
    [100, 200],
    [0, 200],
  ])('%i 以上 %i 未満の整数', (min, max) => {
    setSpreadForTest(null)
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0)
    expect(spreadMs('test', min, max)).toBe(min)
    random.mockReturnValue(0.999999)
    expect(spreadMs('test', min, max)).toBe(max - 1)
  })
})

// 順番を混ぜ、出来事のたびに守る決まりを確かめる。乱数の種は決めておき、落ちたら同じ順で起こせるようにする。
describe.each(['restart', 'hold'] as const)('順番を混ぜる（%s）', (mode) => {
  it.each(Array.from({ length: 200 }, (_, i) => i + 1))('種 %i', async (seed) => {
    let x = seed * 2654435761
    const rnd = (n: number) => {
      x = (Math.imul(x ^ (x >>> 15), 2246822519) + 3266489917) >>> 0
      return x % n
    }
    const w = make(mode)
    const open = new Set<Read>()
    let attached = true
    // まだ、あとに始まる読みがない知らせがあるか。
    let owed = false
    let seen = 0
    const note = () => {
      if (w.reads.length > seen) {
        expect(attached).toBe(true)
        for (const r of w.reads.slice(seen)) {
          open.add(r)
        }
        seen = w.reads.length
        owed = false
      }
      const live = [...open].filter((r) => !r.signal.aborted)
      expect(live.length).toBeLessThanOrEqual(1)
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
      if (attached) {
        expect(live.length + vi.getTimerCount()).toBeLessThanOrEqual(1)
      }
      if (owed) {
        // 知らせが黙って消えていない：読みか待ちが、必ず残っている。
        expect(live.length + vi.getTimerCount()).toBe(1)
      }
    }
    for (let i = 0; i < 60; i += 1) {
      spread = rnd(5) === 0 ? 0 : 1 + rnd(199)
      const op = rnd(10)
      if (op < 4) {
        owed = attached
        w.reader.soon()
      } else if (op === 4) {
        owed = attached
        void w.reader.now()
      } else if (op < 7) {
        const r = [...open][rnd(Math.max(open.size, 1))]
        if (r !== undefined) {
          open.delete(r)
          r.settle((['ok', 'retry', 'stop'] as const)[rnd(3)])
        }
      } else if (op < 9) {
        await vi.advanceTimersByTimeAsync(rnd(3) === 0 ? 30000 : rnd(250))
      } else if (attached) {
        attached = false
        owed = false
        w.reader.detach()
        if (rnd(2) === 0) {
          w.reader.dispose()
        }
      } else {
        w.reader.dispose()
        attached = true
        w.reader.attach()
      }
      await w.flush()
      note()
    }
  })
})
