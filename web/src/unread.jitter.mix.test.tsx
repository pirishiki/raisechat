import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A,
  advanceKeepAlive,
  answerFail,
  answerOk,
  boot,
  endWorld,
  ev,
  flush,
  immediate,
  jitterDraws,
  JITTER_MAX,
  respondRead,
  RETRY_STEPS_MS,
  setJitter,
  startRead,
  unmountNow,
  waits,
  B,
  type Ctx,
} from './test/jitterWorld.tsx'
import { installWatch, removeWatch } from './test/unreadWorld.tsx'

// 順番を混ぜて、守る決まり（features.md「F-41 読み直しをずらす：状態と出来事の表」の X1〜X10）を、毎回確かめる機械のテスト（Q-393・Q-450〜Q-453）。
// 出来事（ずらす知らせ・read・フォーカス・見えた・既読の返事・待ち切れ・読みの成功/失敗・片づけ）を、
//   長さ 4 までは、全部の並びで、
//   長さ 5〜6 は、種つきの乱数で並べて、
// 動かし、1 手ごとに、下の決まりを確かめる。根拠は設計書の表（状態 × 出来事 → 次の状態）だけ。画面のコードの作りには合わせていない。
//   X1 同時に出す GET /api/unread は 1 本まで（これまでで一番多かった数も見る）
//   X2 読みの待ち（ずらす待ち・聞き直しの待ち）は 1 本まで（既読の聞き直しのタイマーは別の入れ物なので、足して見る）
//   X3 ずらす知らせを受けたら、その知らせより後に始まる読みが必ず 1 回は始まる（片づけた並びを除く）
//   X4 ずらす読みは、知らせを受けてから、テストが決めた長さ（0〜199ms。本物の下の端は 100。Q-584）ちょうどに始まる
//   X5 すぐ読む読みには、ずらす待ちを足さない（その場で始まる）
//   X6 片づけたあとに、待ちが動いて読んだり、読みが始まったりしない
//   X7 失敗の聞き直しの段（2・4・8・16・30 秒）は、表のとおりに進み、成功で戻る
//   X9 待ちと読みは両立しない（読んでいる間は待ちがない）
//   X10 失敗している間（聞き直しの待ちがある）は、ずらす知らせでは読まない・待ちを置きかえない。読んでいる途中に来た知らせの
//       「もう 1 回」も、読みが失敗したら、すぐには読まず聞き直しの待ちに入れる（Q-493）

// 並びの数が多いので、ふつうの 5 秒では足りない。
vi.setConfig({ testTimeout: 600_000 })

beforeEach(() => {
  installWatch()
})

afterEach(() => {
  endWorld()
  removeWatch()
})

// ---- 出来事 ----

type Step =
  // ずらす知らせ。ms は、テストが決める長さ（0〜199。本物の未読は 100〜199。Q-584）。
  | { kind: 'EJ'; ms: number }
  // すぐ読む出来事。via：read の知らせ・窓にフォーカス・タブが見えた・既読が送れた（e4a）・既読が送れなかった（e4b）。
  | { kind: 'EI'; via: 'read' | 'focus' | 'visible' | 'e4a' | 'e4b' }
  // 時計を進める。待ちがあれば、切れる時刻まで。なければ少しだけ。
  | { kind: 'WAIT' }
  // 読みの成功・失敗の返事（返事待ちの読みがなければ、何も起きない）。
  | { kind: 'OK' }
  | { kind: 'NG' }
  // 片づけ（ページを離れる）。
  | { kind: 'CL' }

function label(step: Step): string {
  switch (step.kind) {
    case 'EJ':
      return `EJ${step.ms}`
    case 'EI':
      return `EI(${step.via})`
    default:
      return step.kind
  }
}

// ---- 表のとおりに動く「見本」（状態 × 出来事 → 次の状態。features.md の表を、そのまま写したもの） ----

type ModelState = 'T0' | 'TJ' | 'TB' | 'TF' | 'TFA' | 'DEAD'

class Model {
  state: ModelState = 'T0'
  // いまある待ち（TJ・TB）が切れる時刻。
  waitEnd = 0
  // その待ちを置いた時刻・ずらした長さ（X4 で見る）。
  waitSetAt = 0
  waitMs = 0
  // 失敗が続いた数（成功で 0 に戻る）。
  fails = 0
  // 読みが始まった数の、あるべき値。
  starts: number
  // 既読の返事が失敗したことがある（既読の聞き直しのタイマーが別に立つ）。
  readFailed = false
  // すぐ読むのに、始まるはずの読み（X5 で、その場で始まったかを見る）。
  expectNowStart = false

  constructor(starts: number) {
    this.starts = starts
  }

  private startNow(): void {
    this.state = 'TF'
    this.starts += 1
    this.expectNowStart = true
  }

  // 出来事を受けた結果（表）。now は、そのときの時刻。
  apply(step: Step, now: number): void {
    this.expectNowStart = false
    if (this.state === 'DEAD') {
      return
    }
    switch (step.kind) {
      case 'EJ':
        if (this.state === 'T0') {
          if (step.ms === 0) {
            this.startNow()
          } else {
            this.state = 'TJ'
            this.waitEnd = now + step.ms
            this.waitSetAt = now
            this.waitMs = step.ms
          }
        } else if (this.state === 'TF' || this.state === 'TFA') {
          this.state = 'TFA'
        }
        // TJ・TB：何もしない（待ちは延ばさず、置きかえない。乱数も引かない。TB は Q-493＝X10）。
        return
      case 'EI':
        if (this.state === 'T0' || this.state === 'TJ' || this.state === 'TB') {
          this.startNow()
        } else {
          this.state = 'TFA'
        }
        return
      case 'WAIT':
        if (this.state === 'TJ' || this.state === 'TB') {
          this.startNow()
          this.expectNowStart = false
        }
        return
      case 'OK':
        if (this.state === 'TF') {
          this.state = 'T0'
          this.fails = 0
        } else if (this.state === 'TFA') {
          this.fails = 0
          this.startNow()
        }
        return
      case 'NG':
        if (this.state === 'TF') {
          this.fails += 1
          this.state = 'TB'
          this.waitSetAt = now
          this.waitMs = RETRY_STEPS_MS[Math.min(this.fails, RETRY_STEPS_MS.length) - 1]!
          this.waitEnd = now + this.waitMs
        } else if (this.state === 'TFA') {
          // 「もう 1 回」を消し、段を 1 つ進めて聞き直しの待ち（すぐには読まない。Q-493＝X10）。TF の失敗と同じ。
          this.fails += 1
          this.state = 'TB'
          this.waitSetAt = now
          this.waitMs = RETRY_STEPS_MS[Math.min(this.fails, RETRY_STEPS_MS.length) - 1]!
          this.waitEnd = now + this.waitMs
        }
        return
      case 'CL':
        this.state = 'DEAD'
        return
    }
  }
}

// ---- 1 手を動かして、決まりを確かめる ----

type Run = {
  ctx: Ctx
  model: Model
  // 既読を送らせたか（1 つの並びで 1 回だけ。同じ番号の既読は、2 回送らないため）。
  readUsed: boolean
  // ずらす知らせを受けたとき（読みが始まった数）。X3 で見る。
  shakes: number[]
  closed: boolean
  trail: string[]
  // X10 の確かめ用：ずらす知らせを受ける前が TB だったか、そのときの待ちの本数。
  shakeInTB: boolean
  waitsBeforeShake: number
}

async function perform(run: Run, step: Step): Promise<void> {
  const { ctx, model } = run
  const before = ctx.gate.started.length
  const now = Date.now()
  let effective = true
  // 動かす前に、見本の側を進める（待ちの切れる時刻などは、動かす前の時計で決まる）。
  switch (step.kind) {
    case 'EJ':
      run.shakeInTB = model.state === 'TB'
      run.waitsBeforeShake = waits().length
      setJitter(step.ms)
      ev.shake()
      if (model.state !== 'DEAD') {
        run.shakes.push(model.starts)
      }
      break
    case 'EI':
      if (step.via === 'e4a' || step.via === 'e4b') {
        if (run.readUsed || model.state === 'DEAD') {
          effective = false
          break
        }
        run.readUsed = true
        await startRead(ctx)
        // 既読の返事のあとの読み直しは、ずらさない（乱数を 150 にしておいて、待たされたらわかるようにする）。
        setJitter(150)
        respondRead(ctx, step.via === 'e4a' ? 'ok' : 'fail')
        if (step.via === 'e4b') {
          model.readFailed = true
        }
      } else {
        setJitter(150)
        immediate(step.via)
      }
      break
    case 'WAIT': {
      const wait = model.state === 'TJ' || model.state === 'TB' ? model.waitEnd - now : 50
      setJitter(150)
      await advanceKeepAlive(ctx, wait)
      break
    }
    case 'OK':
      if (ctx.gate.live().length > 0) {
        setJitter(150)
        answerOk(ctx, B)
      }
      break
    case 'NG':
      if (ctx.gate.live().length > 0) {
        setJitter(150)
        answerFail(ctx)
      }
      break
    case 'CL':
      unmountNow(ctx)
      run.closed = true
      break
  }
  if (!effective) {
    run.trail.push(`${label(step)}（飛ばした）`)
    return
  }
  await flush()
  model.apply(step, now)
  run.trail.push(label(step))
  check(run, step, before)
}

// 1 手のあとの確かめ。見本と、実際の動きが同じで、決まりが守られていること。
function check(run: Run, step: Step, before: number): void {
  const { ctx, model } = run
  const where = `${run.trail.join(' → ')}（見本の状態：${model.state}）`
  // 見本と、読みが始まった数が同じ（表のとおり。X3・X5 の土台）。
  expect(ctx.gate.started.length, `読みが始まった数が表と違う：${where}`).toBe(model.starts)
  const inFlight = model.state === 'TF' || model.state === 'TFA' ? 1 : 0
  expect(ctx.gate.inflight, `いま読んでいる本数が表と違う：${where}`).toBe(inFlight)
  // X1：同時に出す GET は 1 本まで。
  expect(ctx.gate.maxInflight, `X1：同時の読みが 2 本以上になった：${where}`).toBeLessThanOrEqual(1)
  // X2・X9：待ちは 1 本まで。読んでいる間は、待ちがない（既読の聞き直しのタイマー分だけ、足して見る）。
  const extra = model.readFailed ? 1 : 0
  expect(waits().length, `X2：待ちが 2 本以上になった：${where}`).toBeLessThanOrEqual(1 + extra)
  if (inFlight === 1) {
    expect(waits().length, `X9：読んでいる間に待ちがある：${where}`).toBeLessThanOrEqual(extra)
  }
  if (model.state === 'T0') {
    expect(waits().length, `何もしていないのに待ちが残っている：${where}`).toBeLessThanOrEqual(extra)
  }
  const started = ctx.gate.started.slice(before)
  // X10：聞き直しの待ち（TB）の間にずらす知らせが来ても、読まない・乱数を引かない・待ちを置きかえない（本数も同じ）。
  if (step.kind === 'EJ' && run.shakeInTB) {
    expect(started, `X10：聞き直しの待ちの間に、ずらす知らせで読みが始まった：${where}`).toHaveLength(0)
    expect(jitterDraws.count, `X10：聞き直しの待ちの間に、乱数を引いた：${where}`).toBe(0)
    expect(waits().length, `X10：聞き直しの待ちが置きかわった（本数が変わった）：${where}`).toBe(run.waitsBeforeShake)
    expect(model.state, `X10：見本が TB のまま：${where}`).toBe('TB')
  }
  // X5：すぐ読む読みは、その場で始まる（ずらす待ちを足さない）。
  if (model.expectNowStart) {
    expect(started, `X5：すぐ読むはずの読みが、その場で始まっていない：${where}`).toHaveLength(1)
    expect(started[0]!.startedAt, `X5：すぐ読むはずの読みが、待たされた：${where}`).toBe(Date.now())
  }
  // X4：待ちが切れて始まった読みは、置いたときから、決めた長さ（ずらす長さは 0〜199）だけあとに始まる。
  if (step.kind === 'WAIT' && started.length === 1) {
    expect(started[0]!.startedAt, `X4：待ちの長さが違う：${where}`).toBe(model.waitEnd)
    if (model.waitMs <= JITTER_MAX) {
      expect(model.waitEnd - model.waitSetAt, `X4：ずらす長さが 0〜199 でない：${where}`).toBeLessThanOrEqual(JITTER_MAX)
    }
  }
  // X6：片づけたあと、読みは動かない・待ちは残らない。
  if (model.state === 'DEAD') {
    expect(ctx.gate.live(), `X6：片づけたあとに、読みが動いている：${where}`).toHaveLength(0)
    expect(waits(), `X6：片づけたあとに、待ちが残っている：${where}`).toHaveLength(0)
  }
}

// 並びの終わりに、全部の返事・待ちを済ませる（T0 に戻す）。X3：知らせより後に始まる読みが、必ずある。
async function drain(run: Run): Promise<void> {
  for (let i = 0; i < 20 && run.model.state !== 'T0' && run.model.state !== 'DEAD'; i += 1) {
    await perform(run, run.model.state === 'TJ' || run.model.state === 'TB' ? { kind: 'WAIT' } : { kind: 'OK' })
  }
  if (!run.closed) {
    expect(run.model.state, `並びの終わりに、T0 に戻る：${run.trail.join(' → ')}`).toBe('T0')
    // X3：どの知らせの後にも、読みが始まっている。
    for (const startsThen of run.shakes) {
      expect(run.model.starts, `X3：知らせのあとに始まる読みがない：${run.trail.join(' → ')}`).toBeGreaterThan(startsThen)
    }
    // X1・X7：全部済ませたあとも、同時の読みは 1 本まで・失敗の数は 0。
    expect(run.model.fails).toBe(0)
  }
}

function newRun(ctx: Ctx): Run {
  return {
    ctx,
    model: new Model(ctx.gate.started.length),
    readUsed: false,
    shakes: [],
    closed: false,
    trail: [],
    shakeInTB: false,
    waitsBeforeShake: 0,
  }
}

// ---- 並びを作る ----

// 全部の並びの出来事（片づけを除く）。すぐ読む出来事は、read・フォーカス・見えた、の順に、位置ごとに入れかえる。
const BASE: Step[] = [
  { kind: 'EJ', ms: 100 },
  { kind: 'EJ', ms: 0 },
  { kind: 'EI', via: 'read' },
  { kind: 'WAIT' },
  { kind: 'OK' },
  { kind: 'NG' },
]
const VIAS = ['read', 'focus', 'visible'] as const

function* allSequences(length: number, prefix: Step[] = []): Generator<Step[]> {
  if (prefix.length === length) {
    yield prefix
    return
  }
  for (const step of BASE) {
    const here =
      step.kind === 'EI' ? ({ kind: 'EI', via: VIAS[prefix.length % VIAS.length]! } as Step) : step
    yield* allSequences(length, [...prefix, here])
  }
}

// 種つきの乱数（同じ種なら、同じ並び。落ちたら、種で作り直せる）。
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomSequence(seed: number): Step[] {
  const next = mulberry32(seed)
  const length = 5 + Math.floor(next() * 2)
  const steps: Step[] = []
  for (let i = 0; i < length; i += 1) {
    const r = next()
    if (r < 0.2) {
      // ずらす長さ：0・1・199・そのほか 2〜198。
      const pick = next()
      const ms = pick < 0.15 ? 0 : pick < 0.3 ? 1 : pick < 0.45 ? JITTER_MAX : 2 + Math.floor(next() * 197)
      steps.push({ kind: 'EJ', ms })
    } else if (r < 0.45) {
      const vias = ['read', 'focus', 'visible', 'e4a', 'e4b'] as const
      steps.push({ kind: 'EI', via: vias[Math.floor(next() * vias.length)]! })
    } else if (r < 0.6) {
      steps.push({ kind: 'WAIT' })
    } else if (r < 0.75) {
      steps.push({ kind: 'OK' })
    } else if (r < 0.9) {
      steps.push({ kind: 'NG' })
    } else {
      steps.push({ kind: 'CL' })
    }
  }
  return steps
}

// 片づけたあとに、続けて来る出来事（何も起きないこと）。
const AFTER_CLOSE: Step[] = [
  { kind: 'EJ', ms: 100 },
  { kind: 'EJ', ms: 0 },
  { kind: 'EI', via: 'read' },
  { kind: 'EI', via: 'focus' },
  { kind: 'WAIT' },
  { kind: 'OK' },
  { kind: 'NG' },
]

// ======================================================================
// 長さ 4 までの、全部の並び（片づけを除く。1 つの画面を使いまわし、並びごとに T0 に戻す）
// ======================================================================

describe('出来事の全部の並び（長さ 1〜4。片づけを除く）で、X1・X2・X3・X4・X5・X7・X9・X10 を守る', () => {
  it.each([1, 2, 3, 4])('長さ %i のすべての並び', async (length) => {
    const ctx = await boot()
    let count = 0
    for (const steps of allSequences(length)) {
      // 見本の始まりの数は、画面の今の数に合わせる（前の並びの続き）。
      const run = newRun(ctx)
      for (const step of steps) {
        await perform(run, step)
      }
      await drain(run)
      count += 1
    }
    expect(count).toBe(BASE.length ** length)
  })
})

// ======================================================================
// 片づけを含む並び：長さ 3 までの前置き＋片づけ＋そのあとに続けて来る出来事
// ======================================================================

describe('片づけを含む並び：前置き（長さ 0〜3）→ 片づけ → 続けて来る出来事で、X6（片づけたあとは何も動かない）を守る', () => {
  it.each([0, 1, 2, 3])('前置きの長さ %i のすべての並び → 片づけ', async (length) => {
    let count = 0
    for (const steps of allSequences(length)) {
      const ctx = await boot()
      const run = newRun(ctx)
      for (const step of steps) {
        await perform(run, step)
      }
      await perform(run, { kind: 'CL' })
      for (const step of AFTER_CLOSE) {
        await perform(run, step)
      }
      // 片づけたあとに、長く時計を進めても、何も起きない。
      await advanceKeepAlive(ctx, 60_000)
      expect(ctx.gate.started.length, `X6：長く進めたあとに読みが始まった：${run.trail.join(' → ')}`).toBe(run.model.starts)
      endWorld()
      count += 1
    }
    expect(count).toBe(BASE.length ** length)
  })
})

// ======================================================================
// 種つきの乱数の並び（長さ 5〜6。既読の返事・片づけも混ぜる）
// ======================================================================

describe('種つきの乱数の並び（長さ 5〜6。read・フォーカス・見えた・既読の返事・片づけも混ぜる）', () => {
  const seeds = Array.from({ length: 120 }, (_, i) => i + 1)

  it.each([false, true])('120 通り（StrictMode：%s）', async (strict) => {
    for (const seed of seeds) {
      const ctx = await boot({ strict })
      const run = newRun(ctx)
      const steps = randomSequence(seed)
      for (const step of steps) {
        await perform(run, step)
      }
      if (!run.closed) {
        await drain(run)
      } else {
        for (const step of AFTER_CLOSE) {
          await perform(run, step)
        }
      }
      expect(run.trail.length, `種 ${seed}`).toBeGreaterThan(0)
      endWorld()
    }
  })
})

// 見本が、設計書の表と食いちがっていないことの、基本の確かめ（見本の写し間違いで、全部が通ってしまうのを防ぐ）。
describe('見本（Model）の確かめ', () => {
  it('表の主な行：T0 でずらす知らせ → TJ、TJ で read → TF、TF でずらす知らせ → TFA、TFA で成功 → TF、失敗の段は 2・4・8・16・30・30', () => {
    const m = new Model(0)
    m.apply({ kind: 'EJ', ms: 100 }, 0)
    expect(m.state).toBe('TJ')
    m.apply({ kind: 'EI', via: 'read' }, 10)
    expect(m.state).toBe('TF')
    m.apply({ kind: 'EJ', ms: 100 }, 10)
    expect(m.state).toBe('TFA')
    m.apply({ kind: 'OK' }, 10)
    expect(m.state).toBe('TF')
    const waited: number[] = []
    for (let i = 0; i < 6; i += 1) {
      m.apply({ kind: 'NG' }, 0)
      waited.push(m.waitMs)
      m.apply({ kind: 'WAIT' }, 0)
    }
    expect(waited).toEqual([2000, 4000, 8000, 16000, 30000, 30000])
    m.apply({ kind: 'OK' }, 0)
    expect(m.fails).toBe(0)
    expect(A).toBeDefined()
    // Q-493：TFA で失敗 → 段を進めて TB（すぐ読まない）。TB でずらす知らせ → 何もしない。
    m.apply({ kind: 'EI', via: 'read' }, 10)
    m.apply({ kind: 'EJ', ms: 100 }, 10)
    expect(m.state).toBe('TFA')
    m.apply({ kind: 'NG' }, 10)
    expect(m.state).toBe('TB')
    expect(m.waitMs).toBe(2000)
    const startsInTB = m.starts
    m.apply({ kind: 'EJ', ms: 100 }, 10)
    expect(m.state).toBe('TB')
    expect(m.starts).toBe(startsInTB)
    m.apply({ kind: 'WAIT' }, 10)
  })
})
