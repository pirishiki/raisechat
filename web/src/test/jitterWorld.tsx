import { act, cleanup, screen, within, type RenderResult } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { setSpreadForTest } from '../lib/spreadReader.ts'
import { FakeWebSocket, lastSocket } from './fakeWebSocket.ts'
import { json, notLoggedIn, pending, renderApp } from './helpers.tsx'
import {
  channelNav,
  jiro,
  makeWorld,
  mk,
  queuedHandler,
  scrollPane,
  uc,
  uws,
  watch,
  type UnreadWs,
  type World,
} from './unreadWorld.tsx'

// 「F-41 読み直しをずらす：状態と出来事の表」（機能定義書）のテスト（unread.jitter.test.tsx・unread.jitter.mix.test.tsx）が、
// 共通で使う手伝いの部品。根拠は設計書（features.md の F-41・requirements.md の Q-155・Q-156・Q-393・Q-422・Q-450〜Q-453）だけ。
// 画面のコード（UnreadProvider.tsx・context.ts の中身）の作りには合わせていない。
// 時間は、最初から偽の時計（vi.useFakeTimers）で動かす。時計は、テストが advance を呼ぶときだけ進む（実際に待たない）。

// ---- ずらす長さ（Q-422） ----

// ずらす長さを決める関数を、テストから呼ぶ数。「乱数を引かない」ことを確かめるために数える。
export const jitterDraws = { count: 0 }

// ずらす長さを、いつも ms にする（0 なら待たずに読む）。null なら本物に戻す。
export function setJitter(ms: number | null): void {
  jitterDraws.count = 0
  if (ms === null) {
    setSpreadForTest(null)
    return
  }
  setSpreadForTest((part) => {
    // 未読のほかの部品（一覧・会話の列など）は、待たせない（この表が見るのは、未読の部品だけ）。
    if (part !== 'unread') {
      return 0
    }
    jitterDraws.count += 1
    return ms
  })
}

// ずらす長さの上限（本物の未読は 100〜199ms の整数。Q-584。ここのテストは待ちの動きを見るので、0 から入れる）と、失敗のあとの聞き直しの間（2・4・8・16・30 秒。F-41「数え方」）。
export const JITTER_MAX = 199
export const RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]
// ずらす長さの、ふつうの例（1〜199 の中ほど）。
export const J = 100

// ---- 本物の時計・待ち（偽の時計に差しかえられても、使えるように、読みこんだ時に持っておく） ----

// 読みこんだ時点の関数そのものを持つ（あとで偽の時計が globalThis.setImmediate を差しかえても、本物を呼ぶため）。
const nativeSetImmediate = typeof setImmediate === 'function' ? setImmediate : null
const nativeSetTimeout = setTimeout
const realSetImmediate: (callback: () => void) => unknown =
  nativeSetImmediate !== null ? (callback) => nativeSetImmediate(callback) : (callback) => nativeSetTimeout(callback, 0)
const realPerformance = globalThis.performance

// 本物の「次の仕事」を n 回待つ（偽の時計は動かさない。React の画面の書きかえ・返事の続きを流すため）。
export async function realTurns(n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await new Promise<void>((resolve) => {
      realSetImmediate(resolve)
    })
  }
}

// ---- 未読の読み込み（GET /api/unread）の見張り番 ----

export type GateRequest = {
  // 始まった順の番号（0 から）。
  index: number
  // 始まった時刻（偽の時計）。
  startedAt: number
  // 返事をした・やめられたあと（もう返事待ちではない）。
  settled: boolean
  // 呼ぶ側が、やめた（AbortSignal）。
  aborted: boolean
  // 返事（Response）か、通信の失敗（Error）を返す。
  respond: (answer: Response | Error) => void
}

export type Gate = {
  // auto：すぐ返事をする（準備の間）。hold：返事を止めておいて、テストが決める。
  mode: 'auto' | 'hold'
  // auto のときの返事。
  autoWorkspaces: UnreadWs[]
  // やめられたとき、読みの呼び出しが「やめた」で終わるか（本物の fetch と同じ。true）。
  // false にすると、やめたあとにも返事が届く形（返事が着いたあとで、画面が片づいた形）をまねる。
  abortRejects: boolean
  started: GateRequest[]
  // いま返事待ちの数（やめられたものは数えない）と、これまでで一番多かった数。
  inflight: number
  maxInflight: number
  live: () => GateRequest[]
}

function makeGate(w: World): Gate {
  const gate: Gate = {
    mode: 'auto',
    autoWorkspaces: [],
    abortRejects: true,
    started: [],
    inflight: 0,
    maxInflight: 0,
    live: () => gate.started.filter((r) => !r.settled),
  }
  w.unreadHandler = (_body, signal) => {
    if (gate.mode === 'auto') {
      gate.started.push({ index: gate.started.length, startedAt: Date.now(), settled: true, aborted: false, respond: () => {} })
      return Promise.resolve(json(200, { workspaces: gate.autoWorkspaces }))
    }
    return new Promise<Response>((resolve, reject) => {
      const req: GateRequest = {
        index: gate.started.length,
        startedAt: Date.now(),
        settled: false,
        aborted: false,
        respond: () => {},
      }
      const settle = () => {
        if (!req.settled) {
          req.settled = true
          gate.inflight -= 1
        }
      }
      req.respond = (answer) => {
        settle()
        if (answer instanceof Error) {
          reject(answer)
        } else {
          resolve(answer)
        }
      }
      const onAbort = () => {
        req.aborted = true
        settle()
        if (gate.abortRejects) {
          reject(new DOMException('aborted', 'AbortError'))
        }
      }
      if (signal?.aborted) {
        req.aborted = true
      } else {
        signal?.addEventListener('abort', onAbort)
      }
      if (!req.aborted) {
        gate.inflight += 1
        gate.maxInflight = Math.max(gate.maxInflight, gate.inflight)
      } else {
        req.settled = true
        if (gate.abortRejects) {
          reject(new DOMException('aborted', 'AbortError'))
        }
      }
      gate.started.push(req)
    })
  }
  return gate
}

// ---- 返事の中身の見本（どの返事が画面に出たかを、見分けるため） ----

// A：チャンネル random が未読。B：チャンネル dev が未読。
export const A: UnreadWs[] = [uws(3, uc('channel', 8, 2))]
export const B: UnreadWs[] = [uws(3, uc('channel', 9, 1))]

export function okResponse(content: UnreadWs[]): Response {
  return json(200, { workspaces: content })
}

export type FailKind = 'server' | 'client' | 'network'

export function failResponse(kind: FailKind): Response | Error {
  switch (kind) {
    case 'server':
      return json(500, { code: 'internal', message: 'x' })
    case 'client':
      return json(400, { code: 'bad_request', message: 'x' })
    case 'network':
      return new TypeError('Failed to fetch')
  }
}

// いま、一覧で太字（未読あり）になっているチャンネルの名前。
export function shown(): string[] {
  const nav = within(channelNav())
  return ['random', 'dev'].filter((name) => nav.queryByRole('link', { name: new RegExp(`${name}`) })?.classList.contains('ws-unread') === true)
}

// ---- 待ちの見張り（X2・X9。未読の部品が置く待ちを、置いた場所で見分ける） ----

// 本物のコードが setTimeout を呼んだ場所（呼び出しの並び）が、src/unread/ の本番のファイルか、共通の部品（src/lib/spreadReader.ts）の
// ものだけを、待ちとして数える。共通の部品はほかの画面も使うが、この表のテストでは、ほかの画面はずらさず（setJitter）、
// 失敗もさせないので、待ちを置くのは未読だけ。
// 場所が別のファイルに移っても数えられるよう、src/unread/ の下はテストでないものを全部見る。
// 数えられなかった（0 のまま）ことは、この見張りでは分からない（上限の確かめにだけ使う）。
const liveWaits = new Map<unknown, number>()
let restoreTimers: (() => void) | null = null

function installTimerWatch(): void {
  const fakeSet = globalThis.setTimeout
  const fakeClear = globalThis.clearTimeout
  const wrappedSet = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
    const stack = new Error().stack ?? ''
    // setTimeout を直接呼んだ場所（この見張りの次の 1 行）だけを見る。未読の部品が呼んだ読み込みの中で立つ、
    // 通信の時間切れ（api/client.ts の 20 秒）は、呼び出しの並びの奥に未読の部品が入っていても、数えない。
    const caller = stack.split('\n').slice(1).find((line) => !line.includes('jitterWorld')) ?? ''
    const mine = /[\\/]src[\\/](?:unread[\\/]|lib[\\/]spreadReader\.ts)(?![^\s]*\.test\.)/.test(caller)
    let id: unknown = undefined
    const run = typeof handler === 'function' ? handler : () => {}
    id = fakeSet(
      (...rest: unknown[]) => {
        liveWaits.delete(id)
        return (run as (...a: unknown[]) => unknown)(...rest)
      },
      ms,
      ...args,
    )
    if (mine) {
      liveWaits.set(id, ms ?? 0)
    }
    return id
  }) as typeof setTimeout
  const wrappedClear = ((id?: unknown) => {
    liveWaits.delete(id)
    return fakeClear(id as never)
  }) as typeof clearTimeout
  globalThis.setTimeout = wrappedSet
  globalThis.clearTimeout = wrappedClear
  restoreTimers = () => {
    globalThis.setTimeout = fakeSet
    globalThis.clearTimeout = fakeClear
    liveWaits.clear()
  }
}

// いま立っている、未読の部品の待ち（長さの一覧）。
export function waits(): number[] {
  return [...liveWaits.values()]
}

// ---- 画面を出す・片づける ----

export type Ctx = {
  w: World
  gate: Gate
  view: RenderResult
  // POST …/read の返事待ち（送られた順）。
  readQueue: ReturnType<typeof pending>[]
  // 画面を片づけたか（ping を送らない）。
  dead: boolean
}

// 偽の時計は動かさず、待っている返事・画面の書きかえだけを流す。
export async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  }
}

// 偽の時計を ms 進める。
export async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// 偽の時計を ms 進める。線の「何も来ない」見張り（25 秒）に切られないよう、10 秒ごとに ping を送る。
export async function advanceKeepAlive(ctx: Ctx, ms: number): Promise<void> {
  let left = ms
  while (left > 0) {
    const step = Math.min(left, 10_000)
    await advance(step)
    left -= step
    if (!ctx.dead && FakeWebSocket.instances.length > 0) {
      act(() => {
        lastSocket().serverSend({ type: 'ping' })
      })
    }
  }
}

// 条件がそろうまで、偽の時計は動かさず、流すだけを繰り返す。
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    if (check()) {
      return
    }
    await flush()
  }
  throw new Error(`そろわなかった：${what}`)
}

// 名簿の読み込みに答える（だれも変わっていない）。答えないと、名簿の部品が失敗の聞き直しの待ちを置き、未読の待ちと見分けられない。
function answerRoster(): void {
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith('/api/users/profiles?') ? Promise.resolve(json(200, { profiles: [] })) : inner(input, init),
  )
}

const MESSAGES = [1, 2, 3, 4, 5].map((n) => mk(n, jiro))

// 画面を出して、読み込みが済んだ（「何もしていない」＝ T0）ところまで進める。
//   strict：StrictMode で包む（付ける・外す・付け直す）。
//   hold：最初の読みから、返事を止めておく（付けた直後＝ E12 を見る。hello も送らず、読みの中身も待たない。hello は sendHello で、あとから送る）。
//   jitter：付ける前に決めておく、ずらす長さ（最初の 1 回がずらされないことを見るときに、0 以外を渡す）。
// 偽の時計は、この関数の中から使う。返事は、ここから先、テストが決める（hold）。
export async function boot(
  opts: { strict?: boolean; hold?: boolean; jitter?: number } = {},
): Promise<Ctx> {
  // 前の画面の線が残っていると、新しい線ができたと見まちがえる（1 つのテストで何度も作るとき）。
  FakeWebSocket.instances = []
  vi.useFakeTimers()
  installTimerWatch()
  watch.focus = false
  watch.visible = true
  // 会話 7 に 5 件ある（既読を送る場面で使う）。窓にフォーカスがないので、開いても既読は送らない。
  const w = makeWorld({ unread: [], msgs: { 7: MESSAGES } })
  answerRoster()
  const gate = makeGate(w)
  gate.autoWorkspaces = A
  const readQueue: ReturnType<typeof pending>[] = []
  w.readHandler = queuedHandler(readQueue)
  if (opts.hold === true) {
    gate.mode = 'hold'
  }
  setJitter(opts.jitter ?? 0)
  const view = renderApp('/w/3/c/7', { strict: opts.strict === true })
  const ctx: Ctx = { w, gate, view, readQueue, dead: false }
  await until(() => screen.queryByRole('navigation', { name: 'チャンネル', hidden: true }) !== null, '一覧の列')
  await until(() => FakeWebSocket.instances.length > 0, '線')
  if (opts.hold === true) {
    await flush()
    return ctx
  }
  await sendHello()
  await until(() => shown().join() === 'random', '最初の読み込みの中身')
  gate.mode = 'hold'
  return ctx
}

// 線がつながって hello が届く（画面は resync として受ける。つなぎ直しも同じ）。
export async function sendHello(): Promise<void> {
  act(() => {
    lastSocket().serverHello()
  })
  await flush()
}

// 最初の読みが 1 回も成功しないまま、聞き直しの待ち（TB）に入っている（loading のまま。F-41 の表の TB の「loading のままのときもある」）。
// 最初の読みを止めておき、hello（resync）を受けて「もう 1 回」を立て（TFA）、その読みを失敗させる。
// Q-493：読みが失敗したら「もう 1 回」を消して聞き直しの待ちに入る（すぐには読まない）ので、1 本の失敗で TB（段は 1 つ目の 2 秒）。
export async function bootLoadingTB(): Promise<Ctx> {
  const ctx = await boot({ hold: true })
  expect(ctx.gate.live()).toHaveLength(1)
  await sendHello()
  answerFail(ctx)
  await flush()
  expect(ctx.gate.started.length, '最初の読みの失敗のあと、「もう 1 回」はすぐ読まない（聞き直しの待ちに入る。Q-493）').toBe(1)
  expect(ctx.gate.inflight).toBe(0)
  expect(waits(), '聞き直しの待ちが 1 本').toHaveLength(1)
  expect(shown(), 'loading のまま：何も出していない').toEqual([])
  clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
  return ctx
}

// 画面を出す前の世界だけを作る（付ける前＝ TN の確かめ）。mount() で、画面を出す。
// 読みは返事を止めておき（hold）、ずらす長さは 150（最初の 1 回がずらされないことも、あわせて見る）。
export function prepareMount(): { w: World; gate: Gate; mount: () => Promise<void> } {
  vi.useFakeTimers()
  installTimerWatch()
  watch.focus = false
  watch.visible = true
  const w = makeWorld({ unread: [], msgs: { 7: MESSAGES } })
  answerRoster()
  const gate = makeGate(w)
  gate.mode = 'hold'
  w.readHandler = queuedHandler([])
  setJitter(150)
  return {
    w,
    gate,
    mount: async () => {
      renderApp('/w/3/c/7')
      await until(() => screen.queryByRole('navigation', { name: 'チャンネル', hidden: true }) !== null, '一覧の列')
      await flush()
    },
  }
}

// 画面を、部品ごと片づける（親が外れる。出来事 E9 の c・ページを離れるのと同じ）。
export function unmountNow(ctx: Ctx): void {
  ctx.dead = true
  ctx.view.unmount()
}

// 片づけたあと、テストを終える前に、偽の時計と見張りを戻す。
export function endWorld(): void {
  restoreTimers?.()
  restoreTimers = null
  setJitter(null)
  vi.useRealTimers()
  cleanup()
}

// ---- 出来事（知らせ・窓・タブ） ----

// 画面の書きかえの最中（gapDepth > 0）は、act に入れずにそのまま呼ぶ。
let inGap = false
function deliver(fn: () => void): void {
  if (inGap) {
    fn()
  } else {
    act(fn)
  }
}

export type ShakeKind = 'message' | 'message_changed' | 'channels' | 'members' | 'resync'
export const SHAKE_KINDS: ShakeKind[] = ['message', 'message_changed', 'channels', 'members', 'resync']

// 大ぜいに同時に届く知らせ（ずらして読む）。別のワークスペース（4）のものにして、開いている会話の中身には関わらせない。
function shakePayload(kind: ShakeKind): unknown {
  switch (kind) {
    case 'message':
      return { type: 'message', workspace_id: 4, conversation_id: 30, seq: 3 }
    case 'message_changed':
      return { type: 'message_changed', workspace_id: 4, conversation_id: 30, change: 1 }
    case 'channels':
      return { type: 'channels', workspace_id: 4 }
    case 'members':
      return { type: 'members', workspace_id: 4 }
    case 'resync':
      return { type: 'resync' }
  }
}

export const ev = {
  // E1：ずらす知らせ。
  shake(kind: ShakeKind = 'message'): void {
    deliver(() => {
      lastSocket().serverSend(shakePayload(kind))
    })
  },
  // E2：read の知らせ（ほかのタブで既読にした）。
  read(): void {
    deliver(() => {
      lastSocket().serverSend({ type: 'read', workspace_id: 4, conversation_id: 30, seq: 3 })
    })
  },
  // E3a：窓にフォーカス。
  focus(): void {
    deliver(() => {
      window.dispatchEvent(new Event('focus'))
    })
  },
  // E3b：タブが見えた。
  visible(): void {
    watch.visible = true
    deliver(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
  },
  // E10：タブが隠れた。
  hidden(): void {
    watch.visible = false
    deliver(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    watch.visible = true
  },
  // E10：ほかの知らせ（プロフィール。名簿にいない人のもので、何も読み直させない）。
  profile(): void {
    deliver(() => {
      lastSocket().serverSend({ type: 'profile', user_id: 99 })
    })
  },
  // E11f：ページが凍る。
  freeze(): void {
    deliver(() => {
      document.dispatchEvent(new Event('freeze'))
    })
  },
  // E11r：ページが戻る。
  resume(): void {
    deliver(() => {
      document.dispatchEvent(new Event('resume'))
    })
  },
}

// 窓の見張り・線の見張りを使う出来事を、名前で呼ぶ。
export type ImmediateKind = 'read' | 'focus' | 'visible'
export function immediate(kind: ImmediateKind): void {
  ev[kind]()
}

// ---- 既読（POST …/read）を送らせる・返事をする（出来事 E4a・E4b） ----

// 会話 7 の既読を送らせる：窓のフォーカスだけ、出来事なしでそろえて（focus の知らせは出さない）、一番下まで読んだことにする。
// 返事は、respondRead で決める。
export async function startRead(ctx: Ctx): Promise<void> {
  watch.focus = true
  scrollPane('bottom')
  await flush()
  expect(ctx.w.reads(), '既読が 1 本だけ送られた（返事待ち）').toEqual([5])
  expect(ctx.readQueue).toHaveLength(1)
}

// 既読の返事。ok：204（E4a）。fail：500（E4b。送れなかった）。
export function respondRead(ctx: Ctx, kind: 'ok' | 'fail'): void {
  const p = ctx.readQueue[ctx.readQueue.length - 1]
  if (p === undefined) {
    throw new Error('既読の返事待ちがない')
  }
  deliver(() => {
    p.resolve(kind === 'ok' ? new Response(null, { status: 204 }) : json(500, { code: 'internal', message: 'x' }))
  })
}

// 既読の聞き直しのタイマー（2 秒。会話の列が持つ。X2 の外）を立て、切れるまで remaining ms にする（出来事 E13 の準備）。
// 既読を送って 500 で失敗させる（そのあとの読み直しにも答えて、T0 に戻す）。
export async function prepareRetry(ctx: Ctx, remaining: number): Promise<void> {
  await startRead(ctx)
  respondRead(ctx, 'fail')
  await flush()
  // 失敗のあとの読み直し（今読む）が 1 本始まっているので、答えて T0 に戻す。
  answerOk(ctx, A)
  await flush()
  await advance(RETRY_STEPS_MS[0]! - remaining)
}

// ---- 読みの返事（GET /api/unread の返事待ちに答える） ----

export function answerOk(ctx: Ctx, content: UnreadWs[] = B, req?: GateRequest): void {
  const target = req ?? ctx.gate.live()[0]
  if (target === undefined) {
    throw new Error('読みの返事待ちがない')
  }
  deliver(() => {
    target.respond(okResponse(content))
  })
}

export function answerFail(ctx: Ctx, kind: FailKind = 'server', req?: GateRequest): void {
  const target = req ?? ctx.gate.live()[0]
  if (target === undefined) {
    throw new Error('読みの返事待ちがない')
  }
  deliver(() => {
    target.respond(failResponse(kind))
  })
}

// ---- 状態に入る（T0 から） ----

// 待ちが切れる時刻（偽の時計。テストの手元の記録）。TJ・TB に入るときに書く。
export const clock = { waitEnd: 0 }

export async function enterTJ(ctx: Ctx, ms = J): Promise<void> {
  setJitter(ms)
  const before = ctx.gate.started.length
  ev.shake()
  await flush()
  expect(ctx.gate.started.length, 'ずらす待ちの間は、読みを始めない').toBe(before)
  clock.waitEnd = Date.now() + ms
}

export async function enterTF(ctx: Ctx): Promise<void> {
  const before = ctx.gate.started.length
  ev.read()
  await flush()
  expect(ctx.gate.started.length, '読みが 1 本始まった').toBe(before + 1)
  expect(ctx.gate.inflight).toBe(1)
}

export async function enterTFA(ctx: Ctx): Promise<void> {
  await enterTF(ctx)
  const before = ctx.gate.started.length
  ev.read()
  await flush()
  expect(ctx.gate.started.length, '読んでいる間は、重ねて始めない').toBe(before)
}

// 失敗のあとの聞き直しの待ちに入る（1 回目の失敗なら 2 秒）。
export async function enterTB(ctx: Ctx): Promise<void> {
  await enterTF(ctx)
  answerFail(ctx)
  await flush()
  expect(ctx.gate.inflight).toBe(0)
  clock.waitEnd = Date.now() + RETRY_STEPS_MS[0]!
}

// ---- 「次の状態は〇〇」の確かめ（最後にする。時計を進め、返事をするので、確かめたあとの状態は変わる） ----

// T0：待ちも読みもない。長く進めても、読みは始まらない。
export async function proveT0(ctx: Ctx): Promise<void> {
  const before = ctx.gate.started.length
  expect(ctx.gate.inflight, 'T0：読んでいない').toBe(0)
  await advanceKeepAlive(ctx, 60_000)
  expect(ctx.gate.started.length, 'T0：待ちも「もう 1 回」もない').toBe(before)
}

// TF：今、読みが 1 本だけ動いている。返事をして、そのあと何も始まらない（もう 1 回の印がない・待ちがない）。
export async function proveTF(ctx: Ctx, content: UnreadWs[] = B): Promise<void> {
  expect(ctx.gate.inflight, 'TF：読みが 1 本動いている').toBe(1)
  const before = ctx.gate.started.length
  answerOk(ctx, content)
  await flush()
  expect(ctx.gate.started.length, 'TF：返事のあと、続けて読まない').toBe(before)
  await advanceKeepAlive(ctx, 10_000)
  expect(ctx.gate.started.length, 'TF：返事のあと、待ちもない').toBe(before)
}

// TFA：今、読みが 1 本動いていて、返事のあと、ずらさずにすぐもう 1 回読む（Q-451）。
export async function proveTFA(ctx: Ctx): Promise<void> {
  expect(ctx.gate.inflight, 'TFA：読みが 1 本動いている').toBe(1)
  const before = ctx.gate.started.length
  // ずらす長さを 150 にしておく：もし返事のあとにずらしたら、時計を進めない今は、始まらない。
  setJitter(150)
  answerOk(ctx, B)
  await flush()
  expect(ctx.gate.started.length, 'TFA：返事のあと、ずらさずにすぐもう 1 回読む').toBe(before + 1)
  expect(ctx.gate.inflight).toBe(1)
  expect(jitterDraws.count, 'TFA：もう 1 回は、乱数を引かない').toBe(0)
  answerOk(ctx, B)
  await flush()
  await advanceKeepAlive(ctx, 10_000)
  expect(ctx.gate.started.length, 'TFA：もう 1 回のあとは、続けない').toBe(before + 1)
}

// TJ：ずらす待ち。wait の手前では始まらず、wait で 1 本だけ始まる（そのとき乱数は引かない）。
export async function proveTJ(ctx: Ctx, ms: number = clock.waitEnd - Date.now()): Promise<void> {
  expect(ctx.gate.inflight, 'TJ：まだ読んでいない').toBe(0)
  const before = ctx.gate.started.length
  const draws = jitterDraws.count
  await advance(ms - 1)
  expect(ctx.gate.started.length, 'TJ：待ちの間は、読みを始めない').toBe(before)
  await advance(1)
  expect(ctx.gate.started.length, 'TJ：待ちが切れたとき、1 本だけ読みを始める').toBe(before + 1)
  expect(ctx.gate.inflight).toBe(1)
  expect(jitterDraws.count, 'TJ：待ちが切れたあとは、もう一度ずらさない（乱数を引かない）').toBe(draws)
  expect(ctx.gate.live()[0]?.startedAt, '待ちが切れた時刻に始まった').toBe(clock.waitEnd)
}

// TB：失敗のあとの聞き直しの待ち。待ちの手前では始まらず、待ちで 1 本だけ始まる（ずらさない）。
export async function proveTB(ctx: Ctx, ms: number = clock.waitEnd - Date.now()): Promise<void> {
  expect(ctx.gate.inflight, 'TB：まだ読んでいない').toBe(0)
  const before = ctx.gate.started.length
  // ずらす長さを 150 にしておく：聞き直しの待ちが切れたときに、もしずらしたら、切れた時刻には始まらない。
  setJitter(150)
  await advance(ms - 1)
  expect(ctx.gate.started.length, 'TB：待ちの間は、読みを始めない').toBe(before)
  await advance(1)
  expect(ctx.gate.started.length, 'TB：待ちが切れたとき、ずらさずに 1 本読みを始める').toBe(before + 1)
  expect(jitterDraws.count, 'TB：聞き直しの待ちは、ずらさない（乱数を引かない）').toBe(0)
}

// 片づけたあと：何も始まらない・何も動かない。
export async function proveDead(ctx: Ctx, extra: () => void = () => {}): Promise<void> {
  const started = ctx.gate.started.length
  const reads = ctx.w.reads().length
  extra()
  await flush()
  await advanceKeepAlive(ctx, 60_000)
  expect(ctx.gate.started.length, '片づけたあとは、読みを始めない').toBe(started)
  expect(ctx.gate.live(), '片づけたあとは、返事待ちの読みがない').toHaveLength(0)
  expect(ctx.w.reads().length, '片づけたあとは、既読を送り直さない').toBe(reads)
  expect(waits(), '片づけたあとは、待ちが残らない').toHaveLength(0)
}

// ---- 片づけの途中（TXa）を作る ----

// 画面を片づけるとき、部品の「まだあるか」の印（useAliveRef。useLayoutEffect の後片づけで false になる）は、画面を書き換えている最中に
// false になり、useEffect の後片づけ（待ちを消す・読みを止める）はそのあと少し遅れて動く。その間（TXa）に出来事を起こす。
// 作り方：ほかのタブでログアウトした（ログインの確かめが「ログインしていない」）ことにして、
// 画面を片づける書きかえを、act の外（本物と同じ、遅れて動く形）で起こし、
// 画面から最初の部品を外す瞬間（removeChild）に、React の「時間切れ」を起こして、後始末を次の仕事へ回させる。
// 次の仕事の手前（本物の setImmediate）で afterCommit を動かす：このとき、線はまだ閉じられていない（＝後始末はまだ）。
export async function cleanupWithGap(
  ctx: Ctx,
  steps: { duringCommit?: () => void; afterCommit?: () => void },
): Promise<{ gap: boolean }> {
  const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = flag.IS_REACT_ACT_ENVIRONMENT
  const original = Node.prototype.removeChild
  const nowOriginal = realPerformance.now.bind(realPerformance)
  let armed = true
  let gap = false
  let probe: Promise<void> | null = null
  ctx.w.on('GET /api/me', notLoggedIn)
  Node.prototype.removeChild = function patched<T extends Node>(this: Node, child: T): T {
    if (armed) {
      armed = false
      inGap = true
      try {
        steps.duringCommit?.()
      } finally {
        inGap = false
      }
      probe = new Promise<void>((resolve) => {
        realSetImmediate(() => {
          // 後始末（useEffect の後片づけ）がまだなら、線は閉じられていない。
          gap = !lastSocket().closedByPage
          inGap = true
          try {
            steps.afterCommit?.()
          } finally {
            inGap = false
          }
          resolve()
        })
      })
      // React の「時間切れ」（5ms）を起こす：画面の書きかえの続き（後始末）を、次の仕事へ回させる。
      realPerformance.now = () => nowOriginal() + 1000
    }
    return original.call(this, child) as T
  }
  flag.IS_REACT_ACT_ENVIRONMENT = false
  try {
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
    await realTurns(30)
    await probe
    await realTurns(30)
  } finally {
    Node.prototype.removeChild = original
    realPerformance.now = nowOriginal
    flag.IS_REACT_ACT_ENVIRONMENT = previous
  }
  ctx.dead = true
  await flush()
  return { gap }
}

// 画面を、act の中で片づける別の道（人が変わる＝ b）。ほかのタブで別の人がログインした。
// 新しい人の画面が付くので、新しい人の最初の読みが 1 本始まる（hold）。
export async function changePerson(ctx: Ctx): Promise<void> {
  const other = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
  ctx.w.on('GET /api/me', () => json(200, { user: other }))
  act(() => {
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
  })
  await flush()
  await flush()
}

// ログアウト（a）：ほかのタブでログアウトした（ログインの確かめが「ログインしていない」）。
export async function logoutOtherTab(ctx: Ctx): Promise<void> {
  ctx.w.on('GET /api/me', notLoggedIn)
  act(() => {
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
  })
  await flush()
  await flush()
  ctx.dead = true
}
