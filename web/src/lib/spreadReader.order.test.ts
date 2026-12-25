import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { READ_RETRY_STEPS_MS, setSpreadForTest, SpreadReader, type ReadOutcome } from './spreadReader.ts'
import { Roster } from './roster.tsx'
import { REQUEST_TIMEOUT_MS } from '../api/client.ts'

// つなぎ直しが、ほかの出来事と続けて起きた時の順番（L-89）。名前の終わりは、場面の一覧の「段 5」の行。

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  setSpreadForTest(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Read = { signal: AbortSignal; at: number; ended: boolean; end: (o: ReadOutcome) => void }
const MODES = ['restart', 'again', 'hold'] as const
const optionsOf = (mode: (typeof MODES)[number]) => ({
  ...(mode === 'restart' ? {} : { nowWhileReading: 'again' as const }),
  ...(mode === 'hold' ? { holdRetry: true } : {}),
})
function make(mode: (typeof MODES)[number], timeout: number | null = null) {
  const reads: Read[] = []
  const reader = new SpreadReader({
    part: 'test',
    read: (signal) =>
      new Promise((resolve) => {
        const r: Read = { signal, at: Date.now(), ended: false, end: (o) => { r.ended = true; resolve(o) } }
        reads.push(r)
        // 本物の読みと同じく、返事が来なければ時間切れで終わる。
        if (timeout !== null) {
          setTimeout(() => { if (!r.ended && !signal.aborted) { r.end('retry') } }, timeout)
        }
      }),
    ...optionsOf(mode),
  })
  reader.attach()
  return { reader, reads, live: () => reads.filter((r) => !r.signal.aborted && !r.ended) }
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe.each(MODES)('読む部品（%s）', (mode) => {
  it('0.1 秒おきに 10 回つなぎ直しても、捨てるのは 1 回だけで、残った読みは 20 秒で終わる/T1', async () => {
    setSpreadForTest(() => 50)
    const w = make(mode, REQUEST_TIMEOUT_MS)
    void w.reader.now()
    for (let i = 0; i < 10; i++) {
      w.reader.soon(true)
      await pass(100)
    }
    expect(w.reads.map((r) => r.signal.aborted)).toEqual([true, false])
    await pass(REQUEST_TIMEOUT_MS - 1000 + 49)
    expect(w.reads[1].ended).toBe(false)
    await pass(1)
    expect(w.reads[1].ended).toBe(true)
  })

  it('頼んだ読みをつなぎ直しで捨てたら、約束は、読み直した読みの終わりで解ける/T2', async () => {
    setSpreadForTest(() => 50)
    const w = make(mode)
    let done = false
    void w.reader.now().then(() => { done = true })
    w.reader.soon(true)
    await pass(50)
    expect([w.reads.length, w.reads[0].signal.aborted, done]).toEqual([2, true, false])
    // 捨てた読みの終わりが、あとから届いても、まだ解けない。
    w.reads[0].end('stop')
    await pass(0)
    expect(done).toBe(false)
    w.reads[1].end('ok')
    await pass(0)
    expect(done).toBe(true)
  })

  it('捨てた読みの答えが、読み直しのあとに届いても、待ちも読みも変わらない/T8', async () => {
    setSpreadForTest(() => 50)
    const w = make(mode)
    void w.reader.now()
    w.reader.soon(true)
    await pass(50)
    w.reads[1].end('ok')
    await pass(0)
    w.reads[0].end('retry')
    await pass(60_000)
    expect([w.reads.length, vi.getTimerCount(), w.reader.busy, w.reader.waiting]).toEqual([2, 0, false, false])
  })

  it('捨てる → 読み直しが届かない → 聞き直しの読みの途中につなぎ直したら、また 1 回捨てられる/T11', async () => {
    setSpreadForTest(() => 50)
    const w = make(mode)
    void w.reader.now()
    w.reader.soon(true)
    await pass(50)
    w.reads[1].end('retry')
    await pass(0)
    expect([w.reader.retrying, vi.getTimerCount()]).toEqual([true, 1])
    await pass(READ_RETRY_STEPS_MS[0])
    expect(w.reads).toHaveLength(3)
    w.reader.soon(true)
    expect(vi.getTimerCount()).toBe(1)
    await pass(50)
    expect([w.reads.length, w.reads[2].signal.aborted, w.live().length]).toEqual([4, true, 1])
  })

  // 凍ったタブが動き出すと、たまった待ちが、まとめて切れる。どの順番でも同じ所に落ち着く。
  it.each([
    ['待ち → 時間切れ → つなぎ直し', ['wait', 'timeout', 'line']],
    ['時間切れ → 待ち → つなぎ直し', ['timeout', 'wait', 'line']],
    ['つなぎ直し → 待ち → 時間切れ', ['line', 'wait', 'timeout']],
    ['時間切れ → つなぎ直し → 待ち', ['timeout', 'line', 'wait']],
  ])('読みの途中に凍って、動き出した（%s）/T12', async (_name, order) => {
    setSpreadForTest(() => 50)
    const w = make(mode)
    void w.reader.now()
    w.reader.soon(true)
    const first = w.reads[0]
    for (const step of order) {
      if (step === 'wait') {
        await pass(50)
      } else if (step === 'line') {
        w.reader.soon(true)
      } else if (!first.signal.aborted) {
        first.end('retry')
        await pass(0)
      }
      expect(w.live().length).toBeLessThanOrEqual(1)
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
    }
    await pass(READ_RETRY_STEPS_MS[0])
    expect([w.reads.length > 1, w.live().length]).toEqual([true, 1])
    expect(w.reads.at(-1)).not.toBe(first)
  })
})

describe('名簿', () => {
  function world(count: number) {
    const calls: { ids: number[]; aborted: () => boolean }[] = []
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const ids = (new URL(String(input), 'http://x').searchParams.get('ids') ?? '').split(',').map(Number)
      calls.push({ ids, aborted: () => init?.signal?.aborted === true })
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      })
    })
    const roster = new Roster()
    roster.start()
    for (let id = 1; id <= count; id++) {
      roster.seed(id, `人${id}`, `p${id}`)
    }
    return { roster, calls }
  }

  it('100 人分を持っていったまま黙った読みを捨てても、読み直しは全員を聞く/T4', async () => {
    setSpreadForTest(() => 50)
    const { roster, calls } = world(100)
    await pass(0)
    expect(calls).toHaveLength(1)
    roster.refreshAll(true)
    await pass(50)
    expect([calls.length, calls[0].aborted()]).toEqual([2, true])
    expect([...calls[1].ids].sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1))
    roster.stop()
  })

  it('捨てる時に、つなぎ直しのあとで名前を出した人も、読み直しに入る/T4', async () => {
    setSpreadForTest(() => 50)
    const { roster, calls } = world(1)
    await pass(0)
    roster.refreshAll(true)
    roster.seed(2, '人2', 'p2')
    await pass(50)
    expect([...calls[1].ids].sort()).toEqual([1, 2])
    roster.stop()
  })
})

// ---- 順番を混ぜる ----
//   X1 読みは 1 本まで／X2 待ちは 1 つまで／X3 合図のあとに始まる読みが必ずある／X4 約束は、頼んだあとに始まった読みが終わるまで解けない
//   X5 片づけたあとは読まない／X6 つなぎ直しで捨てるのは、読みが終わるまでに 1 回だけ／X7 まだ捨てていない読みは、ずらす長さの間に終わるか、捨てられる
//   X9 読んでいる途中の待ちは、つなぎ直しで置いたものだけ

// 種つきの乱数（同じ種なら、いつも同じ並び）。
const random = (seed: number) => {
  let s = seed
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
}
const SEEDS = 200
const STEPS = 40
const WIDTH = 200

it.each(MODES)('順番を混ぜても、守る決まりが破れない（%s）/T10', async (mode) => {
  let drops = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = random(seed * 7919)
    setSpreadForTest(() => (r() < 0.2 ? 0 : Math.floor(r() * WIDTH)))
    const w = make(mode)
    const { reader, reads } = w
    const log: string[] = []
    const say = (rule: string) => `${rule} 種 ${seed}：${log.join(' ')}`
    let attached = true
    // まだ読んでいない合図があるか（その合図の時に、もう始まっていた読みの数）。
    let owed: number | null = null
    // つなぎ直しで捨てた数（読みが終わるか、全部捨てると 0 に戻る）。
    let dropped = 0
    // つなぎ直した時に出ていて、まだ捨てられる読みと、その期限（X7）。
    let due: { read: Read; by: number } | null = null
    // 自分の合図・片づけでやめたのか、つなぎ直しで捨てたのかを分ける。
    let own = false
    const watched = new Set<Read>()
    const promises: { free: boolean; from: number }[] = []
    const reset = () => {
      owed = null
      dropped = 0
      due = null
      promises.forEach((p) => { p.free = true })
    }
    const byOwn = (fn: () => void) => {
      own = true
      fn()
      own = false
    }
    const watch = () => {
      for (const read of reads) {
        if (!watched.has(read)) {
          watched.add(read)
          read.signal.addEventListener('abort', () => {
            if (!own) {
              dropped++
              drops++
              expect(dropped, say('X6')).toBe(1)
            }
          })
        }
      }
    }
    for (let i = 0; i < STEPS; i++) {
      const p = r()
      const before = reads.length
      const current = w.live().at(-1)
      if (p < 0.3) {
        const line = p < 0.2
        log.push(line ? 'つなぎ直し' : '知らせ')
        if (attached) {
          owed = reads.length
          if (line && current !== undefined && dropped === 0 && due === null) {
            due = { read: current, by: Date.now() + WIDTH }
          }
        }
        reader.soon(line)
      } else if (p < 0.42) {
        log.push('自分の合図')
        if (attached) {
          owed = reads.length
        }
        const promise = { free: !attached, from: reads.length }
        promises.push(promise)
        byOwn(() => {
          void reader.now().then(() => {
            if (mode === 'restart' && !promise.free) {
              expect(reads.slice(promise.from).some((x) => x.ended), say('X4')).toBe(true)
            }
          })
        })
      } else if (p < 0.6) {
        const ms = [10, 100, 200, 2000][Math.floor(r() * 4)]
        log.push(`${ms}ms`)
        await pass(ms)
      } else if (p < 0.8) {
        if (current !== undefined) {
          const outcome = (['ok', 'ok', 'retry', 'stop'] as const)[Math.floor(r() * 4)]
          log.push(outcome)
          dropped = 0
          current.end(outcome)
          await pass(0)
        }
      } else if (p < 0.88) {
        const old = reads.find((x) => x.signal.aborted && !x.ended)
        if (old !== undefined) {
          log.push('捨てた読みの終わり')
          old.end('retry')
          await pass(0)
        }
      } else if (p < 0.95) {
        log.push('全部捨てる')
        byOwn(() => reader.cancel())
        reset()
      } else if (attached) {
        log.push('片づけ')
        byOwn(() => {
          reader.detach()
          reader.dispose()
        })
        attached = false
        reset()
      } else {
        log.push('付け直し')
        reader.attach()
        attached = true
      }
      watch()
      if (owed !== null && reads.length > owed) {
        owed = null
      }
      if (due !== null && (due.read.ended || due.read.signal.aborted)) {
        due = null
      }
      expect(w.live().length, say('X1')).toBeLessThanOrEqual(1)
      expect(vi.getTimerCount(), say('X2')).toBeLessThanOrEqual(1)
      if (!attached) {
        expect([reads.length - before, vi.getTimerCount()], say('X5')).toEqual([0, 0])
      }
      expect(due === null || Date.now() < due.by, say('X7')).toBe(true)
      // 読んでいる途中に待ちがあるのは、つなぎ直しで、まだ捨てていない時だけ。
      expect(reader.busy && reader.waiting && due === null, say('X9')).toBe(false)
    }
    // 流しきる：読みを終わらせていくと、残った合図の分の読みが必ず始まる。
    for (let k = 0; k < 6; k++) {
      dropped = 0
      w.live().at(-1)?.end('ok')
      await pass(31_000)
      watch()
    }
    expect(!attached || owed === null || reads.length > owed, say('X3')).toBe(true)
    byOwn(() => {
      reader.detach()
      reader.dispose()
    })
    await pass(0)
  }
  // つなぎ直しで捨てる場面が、本当に混ざっていたか。
  expect(drops).toBeGreaterThan(100)
})
