/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { FakeFrame } from './fakeFrame.ts'
import {
  EVENTS,
  STATES,
  TABLE,
  type EventId,
  type StateId,
} from './hideMatrixTable.ts'
import { BEFORE, J, LATEST_URL, frame, goTo, mainIds, mainRow, makeJumpWorld, queryFrame, queryMainRow, replyIds, type JumpWorld } from './jumpWorld.tsx'
import {
  NOTICE,
  THREAD_PARENT,
  addSilently,
  adoptFrame,
  arriveOther,
  arriveOwnOtherTab,
  arriveTombstone,
  deferred,
  fireResize,
  humanBottom,
  humanTo,
  installKit,
  nextSeq,
  noticeBtn,
  openThreadWorld,
  pushChanged,
  pushMessage,
  replyArrives,
  settleFor as settleReal,
  startReading,
  startSeq,
  waitFetched,
  type Kit,
} from './hideWorld.tsx'
import { ch } from './editWorld.tsx'
import { createFakeFrame, setAutoFrame } from './fakeFrame.ts'
import { renderApp } from './helpers.tsx'
import { jiroUser, noticeOf, queryThreadColumn, rep, taroUser, threadColumn, tmk, trange, POST_MSGS } from './threadWorld.tsx'
import { connect, push, watch, channelNav } from './unreadWorld.tsx'
import { openAt } from './jumpWorld.tsx'
import { jumpTo } from './LocationProbe.tsx'

export { EVENTS, STATES, TABLE }
export type { EventId, StateId }

// 「状態 × 出来事」の表（docs/matrix-k10.md）を、1 マス 1 本のテストにする道具。
// 表の本体は hideMatrixTable.ts の 1 か所だけ（ここには持たない）。マスの印の読み方は、docs/matrix-k10.md の 3.1。
// 使うテスト：hideMatrix.s*.pane.test.tsx（状態ごとに分けたマスのテスト）・hideNotice.pane.test.tsx（表の形と、順番を混ぜるテスト）・
// newerPress.pane.test.tsx（E10 の列）・hideMatrix.layoutCheck.pane.test.tsx（偽の枠の高さの覚えの確かめ。L-102）。
//
// 作り方の決まり：
//   - 時間は本物を待たない。人が動かしている最中の待ち（400ms）は performance.now を止めて作り、
//     取り直し・既読の送り直しの待ち（2 秒〜）と、送信の 20 秒の打ち切りは setTimeout を取りこんで、こちらから鳴らす（tap）。
//   - 「出来事の前」の記録（snapshot）をとり、結果の印・C1〜C6 の印を、出来事の前とくらべる（'A / B' の B も前とくらべる）。

// ---- 印を読む ----

export type Phase = { result: string; r: string; l: string; f: string; p: string; o: string; a: string }

export function parsePhases(raw: string): Phase[] {
  return raw.split(' / ').map((part) => {
    const t = part.trim().split(/\s+/)
    if (t.length !== 7) {
      throw new Error(`マスの印が 7 つではない：${part}`)
    }
    const [result, r, l, f, p, o, a] = t as [string, string, string, string, string, string, string]
    return { result, r, l, f, p, o, a }
  })
}

export type Kind = 'test' | 'todo' | 'other' | 'later'
export type CellInfo = { state: StateId; event: EventId; kind: Kind; spec: string; reason: string; file: string }

export function cellTitle(s: StateId, e: EventId): string {
  return `[${s}×${e}]`
}

export function allCells(): CellInfo[] {
  const out: CellInfo[] = []
  for (const s of STATES) {
    for (const e of EVENTS) {
      const raw = TABLE[s.id][e.id]
      if (raw === undefined) {
        throw new Error(`表に空きがある：${s.id}×${e.id}`)
      }
      if (raw.startsWith('T:')) {
        out.push({ state: s.id, event: e.id, kind: 'todo', spec: '', reason: raw.slice(2), file: '' })
      } else if (raw.startsWith('L:')) {
        // 後回し（L-101 など）：起こせるが、別の仕事で見る。「起きない」（T:）とは分けて数える。
        out.push({ state: s.id, event: e.id, kind: 'later', spec: '', reason: raw.slice(2), file: '' })
      } else if (raw.startsWith('N:')) {
        out.push({ state: s.id, event: e.id, kind: 'other', spec: '', reason: '', file: raw.slice(2) })
      } else {
        out.push({ state: s.id, event: e.id, kind: 'test', spec: raw, reason: '', file: '' })
      }
    }
  }
  return out
}

// ---- 時間の道具（tap）：取り直し・既読の送り直し（2・4・8・16・30 秒）と、送信の打ち切り（20 秒）を、こちらから鳴らす ----

const TAP_MS = [2000, 20000]
export const tap = { on: false, held: [] as { fn: () => void; ms: number }[] }

// 偽の時計：performance.now に「ずらし」を足す。本物を待たずに、人が動かしている最中（400ms）を終わらせる。
// frozen のあいだは時計を止め（人が動かしている最中を作る）、その間に出る 400ms の待ちはこちらで預かって、あとで鳴らす。
export const clk = { offset: 0, frozen: null as number | null }
let realNow: () => number = () => 0
export const fakeNow = (): number => (clk.frozen !== null ? clk.frozen : realNow() + clk.offset)
export function advanceClock(ms: number): void {
  clk.offset += ms
}
export function freezeClock(): void {
  clk.frozen = realNow() + clk.offset
}
// 止めた時計を戻して、さらに進める。預かった 400ms の待ちを鳴らし、そのあとの取り直しを待つ。
export async function flushMotion(): Promise<void> {
  clk.frozen = null
  advanceClock(600)
  await runHeld((ms) => ms === 400)
  await settleFor(100)
}

export function installTap(): void {
  tap.on = false
  tap.held = []
  clk.offset = 0
  clk.frozen = null
  realNow = performance.now.bind(performance)
  vi.spyOn(performance, 'now').mockImplementation(fakeNow)
  const real = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const motionWait = clk.frozen !== null && ms === 400 && typeof fn === 'function'
    if ((tap.on && typeof fn === 'function' && typeof ms === 'number' && TAP_MS.includes(ms)) || motionWait) {
      tap.held.push({ fn: fn as () => void, ms })
      return real(() => {}, 0)
    }
    return real(fn, ms, ...(args as []))
  }) as typeof setTimeout)
}

// 取りこんだ待ちを、今鳴らす（only：その長さのものだけ）。
export async function runHeld(only?: (ms: number) => boolean): Promise<number> {
  const list = tap.held.filter((h) => only === undefined || only(h.ms))
  tap.held = tap.held.filter((h) => !list.includes(h))
  await act(async () => {
    for (const h of list) {
      h.fn()
    }
    await Promise.resolve()
  })
  return list.length
}

// ---- 状態を作る ----

export class NotBuilt extends Error {}

// 待ちの長さ。表のテストでは、本物の時間の待ちを短くする（HM_SCALE：既定 1＝短くしない。0.35 でも時間は縮まらなかった）。待つ目的は「取り込みの返事・描き直しが 1 巡する」ことで、
// 長さそのものではない（時間の決まり 400ms・1 秒・2 秒などは、偽の時計と預かった待ちで進める）。確かめの中身は変えない。
const SCALE = Number(process.env.HM_SCALE ?? '1')
function settleFor(ms = 60): Promise<void> {
  return settleReal(Math.max(8, Math.ceil(ms * SCALE)))
}

export type Ctx = {
  state: StateId
  event: EventId
  w: JumpWorld
  f: FakeFrame
  // S13：スレッドの列の枠（計るのはこちら）。
  tf?: FakeFrame
  // 隠している本物の行（削除済みでない）。
  hidden: number[]
  // 隠している墓標（削除済みで返信が残る行）。
  tomb: number[]
  // 送信の返事を止めている（S17・S18）。
  hold?: ReturnType<typeof deferred>
  postKey: () => string
  failPost: boolean
  stopMotion?: () => void
  // 'A / B' の B の前にすること（止めていた返事を返す・待ちを終わらせる・枠を出す）。
  release?: () => Promise<void>
  // 位置の元（S6 は、隠す前の位置）。
  posBase?: Pos
  // 出来事の前に既読が失敗していた（E37）。
  readFailed: boolean
  // 一覧の列のリンクを押した（E28）。
  focusOverride?: HTMLElement | null
  // S6・S12×E13：止めている「古い分」の返事（人が一番上の近くまで動かして、自動で読み始めた）。
  olderHeld?: { open: () => void }
}

// 送れなかった薄いメッセージを作る（送信の呼び出しを失敗させる）。送ると一番下へ行く（人の操作）。
async function makeFailedOutbox(ctx: Ctx, text: string): Promise<void> {
  ctx.failPost = true
  typeAndSend(text)
  await waitFor(() => expect(screen.queryByText(J.FAILED)).not.toBeNull(), { timeout: 5000 })
  ctx.failPost = false
  await settleFor(30)
}

// 一覧の枠（region）がない画面（読めなかった・0 件）でも、メッセージを入れる箱（.ws-messages）はある。
function scrollBox(): HTMLElement | null {
  return queryFrame() ?? document.querySelector<HTMLElement>('.ws-messages')
}

// 読めなかった・0 件の画面で、送れなかった薄いメッセージがあって、枠があふれる形を作る：枠を低く（キーボードが出た形）して、箱を測る。
const OVERFLOW_EVENTS: EventId[] = ['E7', 'E14', 'E17', 'E23', 'E29']
const EMPTY_OVERFLOW_EVENTS: EventId[] = ['E14', 'E17', 'E29']
async function adoptOverflowBox(ctx: Ctx): Promise<void> {
  const box = scrollBox()
  if (box === null) {
    throw new NotBuilt('枠の箱がない')
  }
  ctx.f = adoptFrame(box)
  ctx.f.setClientHeight(OVERFLOW_CLIENT_HEIGHT)
  fireResize()
  await settleFor(60)
  // E7・E14 は、上へ読んでいる所から始める。
  if (ctx.event === 'E7' || ctx.event === 'E14') {
    humanTo(ctx.f, 60)
    await settleFor(40)
  }
}
const OVERFLOW_CLIENT_HEIGHT = 120

const SPECIAL_CHANNELS = [ch(8, 'general', { general: true }), ch(7, 'dev')]
const others = (n: number) => trange(1, n).map((m) => ({ ...m, user: jiroUser }))
const CHANGED_URL = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?changed_after=/
const READ_URL = /^POST \/api\/workspaces\/3\/conversations\/7\/read$/

function mkCtx(state: StateId, event: EventId, w: JumpWorld, f: FakeFrame): Ctx {
  let key = ''
  const ctx: Ctx = {
    state,
    event,
    w,
    f,
    hidden: [],
    tomb: [],
    postKey: () => key,
    failPost: false,
    readFailed: false,
  }
  // 送信の合言葉を控える。
  w.base.on('POST /api/workspaces/3/conversations/7/messages', async (body) => {
    key = (body as { client_key: string }).client_key
    if (ctx.hold !== undefined) {
      await ctx.hold.wait
    }
    if (ctx.failPost) {
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    return undefined as unknown as Response
  })
  return ctx
}

type OpenOpts = { count: number; read?: number; path?: string; others?: boolean; joined?: boolean; failFirstRead?: boolean }

// 本流を開いて、枠を偽の配置にする。
async function openWorld(o: OpenOpts): Promise<{ w: JumpWorld; f: FakeFrame }> {
  const channels = [ch(8, 'general', { general: true }), ch(7, 'dev', { joined: o.joined ?? true })]
  const messages = o.others === true ? others(o.count) : trange(1, o.count)
  const w = makeJumpWorld({ messages, channels, readSeq: o.read })
  if (o.failFirstRead === true) {
    // 開いた時の既読の送信が 1 回失敗する（E37 の前提）。取りこんだ待ちは、出来事で鳴らす。
    w.when(READ_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
    tap.on = true
  }
  startSeq(o.count)
  if (o.count > 0) {
    await openAt(o.path ?? '/w/3/c/7')
    const last = o.path !== undefined && o.path.includes('at=') ? Number(o.path.split('at=')[1]) : o.count
    await waitFor(() => expect(queryMainRow(last)).not.toBeNull())
  } else {
    // 0 件の会話には、枠（region）がない。「まだメッセージがありません」だけが出る。
    renderApp('/w/3/c/7')
    await screen.findByText(J.EMPTY)
  }
  await connect()
  await settleFor(40)
  const f = queryFrame() === null ? createFakeFrame() : adoptFrame()
  fireResize()
  await settleFor(30)
  return { w, f }
}

// 枠が作り直された（ほかの会話から戻った・読み込みが終わった）ら、新しい枠に偽の配置を取りこむ。
export function refreshFrame(ctx: Ctx): void {
  const now = queryFrame()
  if (now !== null && now !== ctx.f.frame) {
    ctx.f = adoptFrame(now)
    fireResize()
  }
}

function setHeightBy(f: FakeFrame, id: number, delta: number): void {
  const el = queryMainRow(id)
  if (el !== null) {
    f.setHeight(el, el.getBoundingClientRect().height + delta)
  }
}

// 中身が縮み、ブラウザーが一番下へ寄せた形（E14・S10）。本物の順番は「縮んだまま scroll の出来事 → そのあと ResizeObserver」。
//   common   ：よくある形。見ている所より下の行を、一番下からの距離より大きく縮める。位置は動かないが、見ている行が下へずれるので、
//              アプリが戻そうと位置を書き、0（一番下）で止まる（戻しきれなかった）。最後の入力から 1 秒より後。
//   rare     ：まれな形。中身が枠より低くなる。縮んだまま scroll の出来事を先に出し、あとで ResizeObserver。最後の入力から 1 秒より後。
//   rareFast ：rare と同じだが、人の入力から 1 秒以内（Q-523：それでも「寄せられた」と読む）。
export type ClampForm = 'common' | 'rare' | 'rareFast'
export async function doClamp(
  f: FakeFrame,
  rows: () => number[] = mainIds,
  rowOf: (id: number) => HTMLElement | null = queryMainRow,
  opts: { form?: ClampForm; restore?: boolean } = {},
): Promise<void> {
  const form = opts.form ?? 'common'
  const hiddenEls: HTMLElement[] = []
  if (form === 'rareFast') {
    // 人が動かした直後（入力から 1 秒以内）：入力を出し、時計は進めない。
    humanTo(f, f.fromBottom() > 2 ? f.fromBottom() : 100)
  } else {
    // 最後の入力から 1 秒より後にする（準備で人が動かした分を終わらせる）。
    advanceClock(1100)
    await settleFor(20)
  }
  if (form === 'common') {
    // 下の行から順に、一番下からの距離（最低 1 行）を越えるまで隠す。
    const need = Math.max(f.fromBottom(), 1) + 1
    let sum = 0
    for (const id of [...rows()].sort((a, b) => b - a)) {
      const el = rowOf(id)
      if (el === null) {
        continue
      }
      // 高さは、隠す前に測る（隠すと 0 になる）。
      sum += el.getBoundingClientRect().height
      f.hideEl(el, true)
      hiddenEls.push(el)
      if (sum >= need) {
        break
      }
    }
  } else {
    // 枠の中の行（送っている薄い行もふくむ）を最後の 1 つだけ残して隠す（高さを 1 にしても、行の中の子の高さが残る）。
    const lis = Array.from(f.frame.querySelectorAll<HTMLElement>('li'))
    for (const el of lis.slice(0, -1)) {
      f.hideEl(el, true)
      hiddenEls.push(el)
    }
  }
  // 縮んだまま、ブラウザーが位置を寄せ、入力なしの scroll の出来事を出す（寄せる先がなければ出ない）。そのあとで大きさの見張り。
  f.clamp()
  if (form !== 'common' && f.fromBottom() > 2) {
    // 行の外（スレッドの列の親の見出しなど）の高さが残り、中身が枠より低くならない枠では、寄せた結果の位置（一番下）を直接作る。
    f.userScrollTo(0)
  }
  if (process.env.HM_TRACE === '1') {
    console.log('CLAMP 隠した行', hiddenEls.length, '縮んだ後 scrollHeight', f.scrollHeight(), '位置', f.fromBottom(), '書き込み', JSON.stringify(f.writes))
  }
  f.flushScroll()
  if (process.env.HM_TRACE === '1') {
    console.log('CLAMP flush 後 書き込み', JSON.stringify(f.writes), '描いた', Math.max(...mainIds()))
  }
  fireResize()
  await settleFor(60)
  if (process.env.HM_TRACE === '1') {
    console.log('CLAMP RO 後 位置', f.fromBottom(), '高さ', f.scrollHeight(), '枠', f.frame.clientHeight, '隠したまま', hiddenEls.filter((e) => e.isConnected && e.style.display === 'none').length, 'つながり', hiddenEls.filter((e) => e.isConnected).length, '見えるli', Array.from(f.frame.querySelectorAll<HTMLElement>('li')).filter((e) => e.style.display !== 'none').length, '行数', mainIds().length, '書き込み', JSON.stringify(f.writes), '描いた', Math.max(...mainIds()))
  }
  if (opts.restore === true) {
    // そのあとの出来事のために、隠した行を戻す（S10 の準備）。
    for (const el of hiddenEls) {
      f.hideEl(el, false)
    }
    fireResize()
    await settleFor(60)
    if (process.env.HM_TRACE === '1') {
      console.log('CLAMP 戻した後 位置', f.fromBottom(), '書き込み', JSON.stringify(f.writes))
    }
  }
}

// 送る（入力欄に打って、「送信」を押す）。
export function typeAndSend(text: string): void {
  fireEvent.change(screen.getByRole('textbox', { name: 'メッセージ' }), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: '送信' }))
}


export async function setupState(state: StateId, event: EventId): Promise<Ctx> {
  tap.on = false
  tap.held = []
  const wantReadFail = event === 'E37'
  const base = (count = 80, read: number | undefined = 80) => openWorld({ count, read, failFirstRead: wantReadFail })

  if (state === 'S13') {
    return setupS13(event)
  }
  if (state === 'S16b') {
    // 80 件で開き、読み込んだ最新 50 件（31〜80）が全部ほかの人に消された形。古い分（1〜30）はまだ読んでいない（Q-526 ①）。
    const { w, f } = await openWorld({ count: 80, read: 80 })
    const ctx = mkCtx(state, event, w, f)
    for (let i = 31; i <= 80; i++) {
      w.base.deleteExt(i)
    }
    await pushChanged(w)
    await waitFor(() => expect(screen.queryAllByRole('button', { name: J.OLDER }).length).toBeGreaterThan(0), { timeout: 5000 })
    await settleFor(60)
    return ctx
  }
  if (state === 'S16') {
    if (event === 'E37') {
      // S1 の形（少ない件数）で、開いた時の既読の送信が失敗して待ちに入る → 行が全部消されて 0 件になる（Q-526 ②）。
      const { w, f } = await openWorld({ count: 5, read: 5, failFirstRead: true })
      const ctx = mkCtx(state, event, w, f)
      for (let i = 1; i <= 5; i++) {
        w.base.deleteExt(i)
      }
      await pushChanged(w)
      await screen.findByText(J.EMPTY)
      await settleFor(60)
      return ctx
    }
    const { w, f } = await openWorld({ count: 0, read: 0 })
    const ctx = mkCtx(state, event, w, f)
    if (EMPTY_OVERFLOW_EVENTS.includes(event)) {
      // 0 件の会話で、送れなかった薄いメッセージを残す。キーボードで枠が低くなれば、あふれる。
      await makeFailedOutbox(ctx, '送れない文')
      await adoptOverflowBox(ctx)
    }
    return ctx
  }
  if (state === 'S4' && event === 'E37') {
    // 底の近くで開いた時の既読が失敗して待ちに入ったまま、検索の結果で途中（75 のまわり）へ移る（待ちは会話ごとに UnreadProvider に残る）。
    const { w, f } = await openWorld({ count: 150, read: 150, failFirstRead: true })
    const ctx = mkCtx(state, event, w, f)
    await jumpTarget(ctx, '/w/3/c/7?at=75', 75)
    return ctx
  }
  if (state === 'S4') {
    const w = makeJumpWorld({ messages: trange(1, 150), channels: SPECIAL_CHANNELS, readSeq: 150 })
    startSeq(150)
    await openAt('/w/3/c/7?at=75')
    await waitFor(() => expect(queryMainRow(75)).not.toBeNull())
    await connect()
    await settleFor(40)
    const f = adoptFrame()
    fireResize()
    await settleFor(60)
    const ctx4 = mkCtx(state, event, w, f)
    if (event === 'E27') {
      await makeFailedOutbox(ctx4, '送れない文')
    }
    return ctx4
  }
  if (state === 'S5c') {
    return setupS5c(event)
  }
  if (state === 'S8') {
    const { w, f } = await openWorld({ count: 80, read: 80, path: '/w/3/c/7?at=80', failFirstRead: wantReadFail })
    return mkCtx(state, event, w, f)
  }
  if (state === 'S20') {
    const peekWithOutbox = event === 'E18' || event === 'E27'
    const { w, f } = await openWorld({ count: 80, read: 80, joined: peekWithOutbox, failFirstRead: event === 'E37' })
    const ctx = mkCtx(state, event, w, f)
    if (peekWithOutbox) {
      await makeFailedOutbox(ctx, '送れない文')
      // 別のタブで抜けた：この画面は「参加する」の形になる（薄いメッセージは残る）。
      const me = w.base.channels.find((c) => c.id === 7)
      if (me !== undefined) {
        me.joined = false
      }
      push({ type: 'channels', workspace_id: 3 })
      await screen.findByRole('button', { name: J.JOIN })
      await settleFor(60)
      // 入力欄が「参加する」に替わるので、枠を測り直す（作り直されていてもよいように）。
      if (queryFrame() !== null) {
        ctx.f = adoptFrame(frame())
        fireResize()
        await settleFor(60)
      }
    }
    // 薄いメッセージがある形は、それより上で読んでいる所から始める。
    // この道具では薄いメッセージも 1 行と同じ 350px ある。下から 300 だと、取り消して消えた分を戻しきれず
    // 一番下へ寄せられる（Q-525。寄せの形は S10 で見る）。この状態は「覚えている」の形なので、届かない高さで読む。
    await startReading(ctx.f, peekWithOutbox ? 600 : 300)
    const seq = nextSeq()
    await arriveOther(w, seq)
    ctx.hidden = [seq]
    return ctx
  }
  const { w, f } = await base()
  const ctx = mkCtx(state, event, w, f)
  if (state === 'S1') {
    return ctx
  }
  if (state === 'S7') {
    await startReading(f, 20)
    const seq = nextSeq()
    await arriveOther(w, seq)
    ctx.hidden = [seq]
    return ctx
  }
  await startReading(f, 300)
  if (state === 'S2') {
    return ctx
  }
  if (state === 'S19') {
    const seq = nextSeq()
    await arriveTombstone(w, seq)
    ctx.tomb = [seq]
    return ctx
  }
  if (state === 'S22') {
    const first = nextSeq()
    let last = first
    for (let i = 1; i < 120; i++) {
      last = nextSeq()
    }
    w.addNewer(first, last)
    const before = w.afterCount()
    pushMessage(last)
    await waitFor(() => expect(w.afterCount()).toBeGreaterThanOrEqual(before + 3), { timeout: 8000 })
    await settleFor(120)
    ctx.hidden = Array.from({ length: 120 }, (_, i) => first + i)
    return ctx
  }
  if (state === 'S17' || state === 'S18') {
    // S1 の形で送って、返事を止めている間に上へ戻って読み、次郎の 81 が届いて隠す（S17）。
    humanBottom(f)
    await settleFor(30)
    ctx.hold = deferred()
    typeAndSend('送る文')
    await waitFor(() => expect(ctx.postKey()).not.toBe(''), { timeout: 5000 })
    await settleFor(10)
    humanTo(f, 300)
    await settleFor(20)
    const seq = nextSeq()
    await arriveOther(w, seq)
    ctx.hidden = [seq]
    if (state === 'S18') {
      // 送っている文が失敗した（サーバーには入っていない）。
      ctx.failPost = true
      ctx.hold.open()
      await waitFor(() => expect(screen.queryByText(J.FAILED)).not.toBeNull(), { timeout: 5000 })
      await settleFor(30)
    }
    return ctx
  }
  // S3 と、S3 から作る状態。
  const seq = nextSeq()
  await arriveOther(w, seq)
  ctx.hidden = [seq]
  if (state === 'S3') {
    return ctx
  }
  if (state === 'S5b') {
    fireEvent.click(within(mainRow(40)).getByRole('button', { name: '編集' }))
    await settleFor(10)
    return ctx
  }
  if (state === 'S6' || state === 'S12') {
    if (event === 'E13') {
      // 人が一番上の近くまで動かして、古い分を自動で読み始める（handleScroll の LOAD_NEAR_PX）。返事は止める。
      ctx.olderHeld = w.hold(BEFORE, 1)
      humanTo(f, f.scrollHeight() - f.frame.clientHeight - 10)
      await settleFor(60)
    }
    if (event === 'E20') {
      // 人が動かし始めた（400ms の待ちが始まった）直後に、枠・タブが隠れる。待ちは隠れている間に切れる。
      f.flushScroll()
      freezeClock()
      ctx.stopMotion = () => {
        clk.frozen = null
      }
      fireEvent.wheel(f.frame, { deltaY: -100 })
      await settleFor(20)
    }
  }
  if (state === 'S6') {
    ctx.posBase = pickProbe(f)
    f.hide()
    fireResize()
    await settleFor(20)
    ctx.release = async () => {
      ctx.f.show()
      fireResize()
      advanceClock(600)
      await settleFor(150)
    }
    return ctx
  }
  if (state === 'S9') {
    const own = nextSeq()
    await arriveOwnOtherTab(w, own)
    await settleFor(40)
    ctx.hidden = []
    return ctx
  }
  if (state === 'S10') {
    // クランプ（よくある形）のあと、縮んだまま（Q-525）。表は「一番下へ寄せられても、隠した行は隠れたまま・知らせも残る」。
    // 縮んだ分を戻すと、アプリは見ていた所へ戻る（K5）ので「一番下へ寄せられた」状態ではなくなる（それは S3 と同じ）。
    // 画像が読めずに縮んだままの時など、寄せられたまま一番下にいる状態を見るため、戻さない。
    await doClamp(f, mainIds, queryMainRow, { form: 'common' })
    expect(f.fromBottom(), 'S10 の準備：一番下へ寄せられている').toBeLessThanOrEqual(2)
    expect(noticeBtn(f), 'S10 の準備：クランプのあとも知らせが残っている').not.toBeNull()
    expect(mainIds(), 'S10 の準備：クランプのあとも隠した行は描かれない').not.toContain(ctx.hidden[0] ?? 81)
    return ctx
  }
  if (state === 'S11') {
    watch.focus = false
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    return ctx
  }
  if (state === 'S12') {
    watch.visible = false
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    return ctx
  }
  if (state === 'S21') {
    // 人が動かしている最中（400ms の待ち）：時計を止めて作る（F9）。
    freezeClock()
    ctx.stopMotion = () => {
      clk.frozen = null
    }
    fireEvent.wheel(f.frame, { deltaY: -100 })
    f.userScrollTo(f.fromBottom() + 40)
    f.flushScroll()
    await settleFor(20)
    ctx.release = async () => {
      await flushMotion()
    }
    return ctx
  }
  if (state === 'S14' || state === 'S15') {
    // ほかの会話へ移って戻った。開いた時の読み込みの返事を止めて（S14）・失敗させて（S15）いる。
    const outboxAcrossLeave = state === 'S15' && (event === 'E27' || OVERFLOW_EVENTS.includes(event))
    if (outboxAcrossLeave) {
      // 送れなかった薄いメッセージを残したまま、ほかの会話へ移って戻る（F-11：戻ったときも「送れませんでした」の形で出す）。
      await makeFailedOutbox(ctx, '送れない文')
    }
    await goTo('/w/3/c/8')
    await settleFor(60)
    if (state === 'S14') {
      const held = w.hold(LATEST_URL, 1)
      ctx.release = async () => {
        held.open()
        advanceClock(600)
        await settleFor(150)
      }
    } else {
      // 開いた時の読み込みが 1 回失敗する。次からは成功を返す（Q-510 の 5 つの合図で読み直したら成功する形）。
      w.when(LATEST_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
      tap.on = true
    }
    await goTo('/w/3/c/7')
    await settleFor(80)
    if (queryFrame() !== null) {
      ctx.f = adoptFrame(frame())
      fireResize()
    }
    if (outboxAcrossLeave && OVERFLOW_EVENTS.includes(event)) {
      await adoptOverflowBox(ctx)
    }
    return ctx
  }
  throw new NotBuilt(`作れない状態：${state}`)
}

// S5c（頼み {bottom} が待ちの間に残っている）。S5c の作り方は前と同じ（送れた返事で最新を読み直す）。
async function setupS5c(event: EventId): Promise<Ctx> {
  const w = makeJumpWorld({ messages: others(80), channels: SPECIAL_CHANNELS, readSeq: 80 })
  if (event === 'E37') {
    // 開いた時の既読の送信が 1 回失敗する（E37 の前提）。
    w.when(READ_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
    tap.on = true
  }
  startSeq(80)
  if (event === 'E37') {
    // まず底の近くで開く（開いた時の既読が失敗して、送り直しの待ちに入る）→ そのあと 10 のまわりへ移る。
    await openAt('/w/3/c/7')
    await waitFor(() => expect(queryMainRow(80)).not.toBeNull())
    await connect()
    fireResize()
    await settleFor(60)
    await goTo('/w/3/c/7?at=10')
  } else {
    await openAt('/w/3/c/7?at=10')
  }
  await waitFor(() => expect(queryMainRow(10)).not.toBeNull())
  await connect()
  await settleFor(40)
  const f = adoptFrame()
  fireResize()
  await settleFor(60)
  const ctx = mkCtx('S5c', event, w, f)
  const hold = deferred()
  ctx.hold = hold
  const seq = nextSeq()
  typeAndSend('送る文')
  await settleFor(10)
  freezeClock()
  ctx.stopMotion = () => {
    clk.frozen = null
  }
  fireEvent.wheel(f.frame, { deltaY: -100 })
  f.userScrollTo(f.fromBottom() + 40)
  f.flushScroll()
  hold.open()
  try {
    await waitFor(() => expect(mainIds()).toContain(seq), { timeout: 8000 })
  } catch (e) {
    ctx.stopMotion()
    throw e
  }
  ctx.release = async () => {
    await flushMotion()
  }
  return ctx
}

// S13：本流は 1〜30（親 10 は自分）で一番下。スレッドの列（親 10・返信 80 件）を 300px 上へ読み、次郎の新しい返信を隠している。
async function setupS13(event: EventId): Promise<Ctx> {
  // E37：開いた時の本流の既読の送信が 1 回失敗する（送り直しの待ちを預かる）。
  const { w, mainF, threadF } = await openThreadWorld(
    80,
    event === 'E37'
      ? (world) => {
          world.when(READ_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
          tap.on = true
        }
      : undefined,
  )
  const ctx = mkCtx('S13', event, w, mainF)
  ctx.tf = threadF
  humanTo(threadF, 300)
  await settleFor(20)
  const id = await replyArrives(w)
  ctx.hidden = [id]
  return ctx
}

// ---- 出来事を起こして、見る行を返す ----

export type Probe = {
  // 描かれている・描かれていないを見る行。
  rows: number[]
  text?: { id: number; value?: string; changed?: boolean }
  // 結果が D（知らせなし）の時に、描かれているはずの、隠していた行。
  drawn?: number[]
  // 位置の元（人が動かした直後の位置。E17・E29）。
  posBase?: Pos
}

function maxDrawn(): number {
  return Math.max(0, ...mainIds())
}

function fireOn(ctx: Ctx): FakeFrame {
  return ctx.tf ?? ctx.f
}

// ボタンを押す。Chrome・キーボードでは、押す前にボタンへフォーカスが移る（既定）。Safari は押してもフォーカスが移らない（focus を false にする。Q-522）。
export const pressMode = { focus: true }
function press(el: HTMLElement): void {
  if (pressMode.focus) {
    el.focus()
  }
  fireEvent.click(el)
}

// 一覧の列の、その会話のリンクを押す（フォーカスもそのリンクに置く）。
function clickChannelLink(name: RegExp): HTMLElement {
  const link = within(channelNav()).getByRole('link', { name })
  link.focus()
  fireEvent.click(link)
  return link
}

async function jumpTarget(ctx: Ctx, path: string, id: number): Promise<void> {
  await goTo(path)
  await waitFor(() => expect(queryMainRow(id)).not.toBeNull(), { timeout: 8000 })
  await settleFor(60)
  ctx.f = adoptFrame(frame())
  fireResize()
  await settleFor(40)
}

// 一覧が読み込めていない間（S14・S15）は、変更の知らせを聞き直さない。知らせを送って少し待つだけ。
async function pushChangedIn(ctx: Ctx, w: JumpWorld): Promise<void> {
  if (ctx.state === 'S14' || ctx.state === 'S15') {
    push(noticeOf(w.base))
    await settleFor(150)
    return
  }
  await pushChanged(w)
}

export async function fire(ctx: Ctx, event: EventId): Promise<Probe> {
  if (ctx.state === 'S13') {
    return fireThread(ctx, event)
  }
  const { w } = ctx
  const f = ctx.f
  const state = ctx.state
  const middle = state === 'S4'
  // 読めなかった・0 件の画面で、送れなかった薄いメッセージがあふれる形（枠を低くしてある）。
  const overflowForm =
    (state === 'S15' && OVERFLOW_EVENTS.includes(event)) || (state === 'S16' && EMPTY_OVERFLOW_EVENTS.includes(event))
  if (overflowForm) {
    // 高さは葉（子のない要素）にだけある（fakeFrame の決まり）。薄いメッセージの行の中の葉を集める。
    const outboxLeaves = (): HTMLElement[] =>
      Array.from(f.frame.querySelectorAll<HTMLElement>('li *')).filter((e) => e.children.length === 0)
    switch (event) {
      case 'E7':
        humanBottom(f)
        await settleFor(80)
        return { rows: [...ctx.hidden] }
      case 'E17':
        humanTo(f, 20)
        await settleFor(60)
        return { rows: [...ctx.hidden] }
      case 'E29':
        humanTo(f, f.fromBottom() + 200)
        await settleFor(60)
        return { rows: [...ctx.hidden] }
      case 'E23': {
        // 薄いメッセージの行（送れなかった文）の高さが変わる（画像が読めた・文字が差し替わった形）。
        const leaf = outboxLeaves()[0]
        if (leaf === undefined) {
          throw new NotBuilt('薄いメッセージの行の葉がない')
        }
        f.setHeight(leaf, leaf.getBoundingClientRect().height + 120)
        fireResize()
        await settleFor(60)
        return { rows: [...ctx.hidden] }
      }
      case 'E14': {
        // 中身が縮み、ブラウザーが一番下へ寄せた：薄いメッセージの行を低くして、寄せる。
        const leaves = outboxLeaves()
        if (leaves.length === 0) {
          throw new NotBuilt('薄いメッセージの行の葉がない')
        }
        for (const leaf of leaves) {
          f.setHeight(leaf, 1)
        }
        f.clamp()
        f.flushScroll()
        fireResize()
        await settleFor(60)
        return { rows: [...ctx.hidden] }
      }
      default:
        break
    }
  }
  const listUp = state !== 'S14' && state !== 'S15' // 一覧が読み込めている
  // 取り込みを待つ（途中・読み込み中・読めなかった時は、すぐ描かれるのではなく、少し待つだけ）。
  const waitIn = async (before: number): Promise<void> => {
    if (listUp && !middle) {
      await waitFetched(w, before, true)
    } else {
      await settleFor(150)
    }
  }
  switch (event) {
    case 'E1': {
      const seq = nextSeq()
      const before = w.afterCount()
      w.addNewer(seq, seq)
      pushMessage(seq)
      await waitIn(before)
      return { rows: [seq] }
    }
    case 'E2': {
      const seq = nextSeq()
      typeAndSend('自分の文')
      await waitFor(() => expect(w.base.count(POST_MSGS)).toBeGreaterThan(0), { timeout: 5000 })
      await settleFor(80)
      return { rows: [seq, ...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E3': {
      const seq = nextSeq()
      const before = w.afterCount()
      w.base.msgs.push(tmk(seq))
      pushMessage(seq)
      await waitIn(before)
      return { rows: [seq, ...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E4': {
      const seq = nextSeq()
      const before = w.afterCount()
      w.base.msgs.push(tmk(seq, { deleted: true, body: '', user: jiroUser }))
      w.base.msgs.push(rep(1000 + seq, seq))
      pushMessage(seq)
      await waitIn(before)
      return { rows: [seq] }
    }
    case 'E5': {
      const target = ctx.hidden[0] ?? (middle ? 60 : maxDrawn() || 80)
      w.base.deleteExt(target)
      await pushChangedIn(ctx, w)
      return { rows: [target] }
    }
    case 'E6': {
      const seq = nextSeq()
      addSilently(w, seq)
      const before = w.afterCount()
      push({ type: 'resync' })
      await waitIn(before)
      return { rows: [seq] }
    }
    case 'E7': {
      humanBottom(f)
      await settleFor(80)
      return { rows: [...ctx.hidden, ...ctx.tomb] }
    }
    case 'E8':
    case 'E9': {
      const btn = noticeBtn(f)
      if (btn === null) {
        throw new NotBuilt('知らせがない（押せない）')
      }
      if (state === 'S11') {
        // 押すと、その時に窓のフォーカスが戻る。
        watch.focus = true
        act(() => {
          window.dispatchEvent(new Event('focus'))
        })
      }
      f.clearRecords()
      if (event === 'E8') {
        fireEvent.click(btn)
      } else {
        act(() => {
          btn.click()
          btn.click()
        })
      }
      await settleFor(80)
      return { rows: [...ctx.hidden, ...ctx.tomb] }
    }
    case 'E11': {
      if ((state === 'S14' || state === 'S15') && queryFrame() === null) {
        // 枠がない間（読み込み中・読めなかった時）に、本流が隠れる（スマホの幅で、スレッドつきの会話を開いた形）。
        // 隠れるのは列ごと。読み込みが済んで枠ができても、その枠は隠れたまま（偽の配置の初期値を「隠れている」にする）。
        setAutoFrame({ clientHeight: 500, defaultLeaf: 50, hidden: true })
        await settleFor(80)
        if (state === 'S14') {
          const open = ctx.release
          ctx.release = async () => {
            // 読み込みが済む（隠れたまま）→ 出る。
            await open?.()
            refreshFrame(ctx)
            setAutoFrame({ clientHeight: 500, defaultLeaf: 50 })
            ctx.f.show()
            fireResize()
            advanceClock(600)
            await settleFor(150)
          }
        } else {
          setAutoFrame({ clientHeight: 500, defaultLeaf: 50 })
        }
        return { rows: [81], drawn: [81] }
      }
      if (state !== 'S6') {
        f.hide()
        fireResize()
        await settleFor(30)
        expect(noticeBtn(f), '枠が隠れている間は知らせを出さない').toBeNull()
      }
      f.show()
      fireResize()
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E12': {
      const target = middle ? 60 : 70
      w.base.editExt(target, '直した本文')
      await pushChangedIn(ctx, w)
      return { rows: [], text: { id: target, value: '直した本文' } }
    }
    case 'E13': {
      if (state === 'S16b') {
        // 0 件で古い分がある：ボタンを押すと、古い行（1〜30）が出る。読む起点は、0 件のとき「続きの番号 + 1」より前（loadOlder）。
        const older = screen.getAllByRole('button', { name: J.OLDER })[0]
        fireEvent.click(older as HTMLElement)
        await waitFor(() => expect(mainIds().length).toBeGreaterThan(0), { timeout: 8000 })
        await settleFor(30)
        const ids = mainIds()
        return { rows: [ids[ids.length - 1] as number] }
      }
      const first = mainIds()[0] ?? 0
      if (ctx.olderHeld !== undefined) {
        // 返事が届く（枠・タブが隠れている間）。
        ctx.olderHeld.open()
        await waitFor(() => expect(mainIds()[0]).toBeLessThan(first), { timeout: 8000 })
        await settleFor(60)
        return { rows: [first - 1] }
      }
      const button = screen.getAllByRole('button', { name: J.OLDER }).filter((b) => frame().contains(b))[0]
      fireEvent.click(button as HTMLElement)
      await waitFor(() => expect(mainIds()[0]).toBeLessThan(first), { timeout: 8000 })
      await settleFor(30)
      return { rows: [first - 1] }
    }
    case 'E14': {
      // 人が動かしている最中（S21・S5c）は、書き込みが待たされるので、位置が動かない。ここでは「中身が枠より低くなる」まれな形で寄せる。
      await doClamp(f, mainIds, queryMainRow, { form: ctx.stopMotion !== undefined ? 'rare' : 'common' })
      return { rows: [...ctx.hidden] }
    }
    case 'E15':
    case 'E16': {
      const seq = nextSeq()
      const before = w.afterCount()
      if (event === 'E15') {
        watch.focus = false
        act(() => {
          window.dispatchEvent(new Event('blur'))
        })
      } else {
        watch.visible = false
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'))
        })
      }
      w.addNewer(seq, seq)
      pushMessage(seq)
      await waitIn(before)
      if (event === 'E15') {
        watch.focus = true
        act(() => {
          window.dispatchEvent(new Event('focus'))
        })
      } else {
        watch.visible = true
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'))
        })
      }
      await settleFor(120)
      return { rows: [seq] }
    }
    case 'E17': {
      humanTo(f, 20)
      const posBase = pickProbe(f)
      await settleFor(60)
      return { rows: [...ctx.hidden], posBase }
    }
    case 'E18': {
      if (state === 'S20') {
        // 抜けたあとなので、サーバーは断る（入っていない人は書けない）。薄いメッセージを消し、文を入力欄に戻す（入力欄がないので、ここでは戻る先がない）。
        // 本物のサーバーの断り（server の ErrNotJoined）：403 の not_joined「このチャンネルに入っていません」。
        w.when(
          /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/,
          () =>
            new Response(JSON.stringify({ code: 'not_joined', message: 'このチャンネルに入っていません' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            }),
          1,
        )
        press(screen.getByRole('button', { name: 'もう一度送る' }))
        await settleFor(200)
        // 「もう一度送る」は人が押した「一番下へ行く」操作（Q-509）：断られても、押した時点で隠していた行を描く。
        return { rows: [...ctx.hidden], drawn: ctx.hidden }
      }
      if (state === 'S17') {
        // 送っている文が失敗 → 「もう一度送る」。
        ctx.failPost = true
        ctx.hold?.open()
        await waitFor(() => expect(screen.queryByText(J.FAILED)).not.toBeNull(), { timeout: 5000 })
        ctx.failPost = false
      } else if (state !== 'S18') {
        let n = 0
        w.base.on('POST /api/workspaces/3/conversations/7/messages', async () => (n++ === 0 ? Promise.reject(new TypeError('Failed to fetch')) : (undefined as unknown as Response)))
        typeAndSend('失敗する文')
        await waitFor(() => expect(screen.queryByText(J.FAILED)).not.toBeNull(), { timeout: 5000 })
      }
      ctx.failPost = false
      ctx.hold = undefined
      press(screen.getByRole('button', { name: 'もう一度送る' }))
      await settleFor(120)
      return { rows: [...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E19': {
      if (state === 'S17' || state === 'S18') {
        // 送った文はサーバーに入ったあと、返信が付いてから別のタブで消された（墓標）。合言葉で届いたと分かる。
        const seq = nextSeq()
        const before = w.afterCount()
        w.base.msgs.push(tmk(seq, { deleted: true, body: '', client_key: ctx.postKey() }))
        w.base.msgs.push(rep(1000 + seq, seq))
        pushMessage(seq)
        await waitFetched(w, before)
        await settleFor(80)
        return { rows: [...ctx.hidden] }
      }
      const target = middle ? 60 : maxDrawn() || 80
      w.base.deleteExt(target)
      await pushChangedIn(ctx, w)
      return { rows: [target] }
    }
    case 'E20': {
      if (ctx.stopMotion === undefined && clk.frozen === null) {
        // 待ちの途中でない状態：位置を変えない上向きのホイールで待ちを始め（時計を止めて預かる）、400ms を過ぎさせる。
        const box = scrollBox()
        if (box === null) {
          throw new NotBuilt('ホイールを入れる枠がない')
        }
        freezeClock()
        fireEvent.wheel(box, { deltaY: -100 })
        await settleFor(20)
      }
      await flushMotion()
      return { rows: [...ctx.hidden] }
    }
    case 'E21': {
      if (state === 'S16') {
        // 0 件の会話で、消された（もうない）行へのリンクを開く＝見つからない形（F-19「見つからないとき」）。
        await goTo('/w/3/c/7?at=40')
        await screen.findByText(J.NOT_FOUND)
        await settleFor(100)
        return { rows: [40], drawn: [] }
      }
      const keep = ctx.hidden
      // 隠れている間（S6）に移ると、作り直された新しい枠も隠れたまま（スレッドの列が出ている間など）。偽の配置の初期値も「隠れている」にする。
      if (state === 'S6') {
        setAutoFrame({ clientHeight: 500, defaultLeaf: 50, hidden: true })
      }
      await jumpTarget(ctx, '/w/3/c/7?at=40', 40)
      if (state === 'S6') {
        ctx.f.hide()
        setAutoFrame({ clientHeight: 500, defaultLeaf: 50 })
      }
      void keep
      return { rows: [40], drawn: [] }
    }
    case 'E22': {
      press(screen.getByRole('button', { name: J.LATEST }))
      await waitFor(() => expect(mainIds()).toContain(150), { timeout: 8000 })
      await settleFor(80)
      return { rows: [], drawn: [] }
    }
    case 'E23': {
      const id = mainIds()[0]
      if (id !== undefined) {
        setHeightBy(f, id, 120)
      }
      fireResize()
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E24': {
      const target = middle ? 60 : 70
      const m = w.base.find(target)
      if (m !== undefined) {
        ;(m as unknown as { reactions: unknown[] }).reactions = [{ emoji: '👍', count: 1, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }]
      }
      w.base.lastChange += 1
      if (m !== undefined) {
        m.change_seq = w.base.lastChange
      }
      await pushChangedIn(ctx, w)
      return { rows: [], text: { id: target, value: '👍' } }
    }
    case 'E25': {
      // 取り直しが失敗する：新しい分の取り直し・変わったものの取り直しが 1 回ずつ失敗し、間を空けて聞き直す。
      const seq = nextSeq()
      tap.on = true
      if (state === 'S14') {
        // 開いた時の読み込みが失敗する（S15 の形）。
        ctx.release = async () => {
          await settleFor(30)
        }
        w.when(LATEST_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
        w.addNewer(seq, seq)
        pushMessage(seq)
        await settleFor(150)
        return { rows: [seq] }
      }
      if (state === 'S15') {
        w.addNewer(seq, seq)
        w.when(LATEST_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
        push({ type: 'resync' })
        await settleFor(150)
        return { rows: [seq] }
      }
      w.when(/^GET \/api\/workspaces\/3\/conversations\/7\/messages\?(after|changed_after)=/, () => Promise.reject(new TypeError('Failed to fetch')), 1)
      w.addNewer(seq, seq)
      pushMessage(seq)
      await settleFor(200)
      ctx.release = async () => {
        await runHeld((ms) => ms === 2000)
        await flushMotion()
        if (ctx.f.isHidden()) {
          ctx.f.show()
          fireResize()
          await settleFor(100)
        }
      }
      return { rows: [seq] }
    }
    case 'E26': {
      if (state === 'S18') {
        // 20 秒で打ち切ったあと、サーバーには入っていて、届いた（合言葉つきの自分の行が届く）。
        const seq = nextSeq()
        const before = w.afterCount()
        w.base.msgs.push(tmk(seq, { client_key: ctx.postKey() }))
        pushMessage(seq)
        await waitFetched(w, before)
        await settleFor(80)
        return { rows: [seq, ...ctx.hidden], drawn: ctx.hidden }
      }
      // S17：止めていた返事を返す。送れて、自分の行が出る。
      ctx.hold?.open()
      await settleFor(200)
      return { rows: [maxDrawn() + 1 > 0 ? Math.max(...w.base.msgs.filter((m) => m.parent_id === null).map((m) => m.seq)) : 0, ...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E27': {
      if (state === 'S4') {
        // 途中を出している間に取り消すと、最新を読み直す（Q-240）。
        press(screen.getByRole('button', { name: '取り消す' }))
        await waitFor(() => expect(mainIds()).toContain(150), { timeout: 8000 })
        await settleFor(100)
        return { rows: [150], drawn: [] }
      }
      if (state === 'S15' || state === 'S20') {
        press(screen.getByRole('button', { name: '取り消す' }))
        await settleFor(200)
        return { rows: [...ctx.hidden] }
      }
      fireEvent.click(screen.getByRole('button', { name: '取り消す' }))
      await settleFor(100)
      return { rows: [...ctx.hidden] }
    }
    case 'E28': {
      const hiddenNow = [...ctx.hidden, ...ctx.tomb]
      // 一覧の列のリンクを押す＝窓のフォーカスが戻る（S11）・タブが前に出る（S12。通知を押した形）。
      if (!watch.focus) {
        watch.focus = true
        act(() => {
          window.dispatchEvent(new Event('focus'))
        })
      }
      if (!watch.visible) {
        watch.visible = true
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'))
        })
      }
      clickChannelLink(/general/)
      await settleFor(100)
      const back = clickChannelLink(/dev/)
      // 0 件の会話（S16）には枠がない。「まだメッセージがありません」が出るのを待つ。
      await waitFor(() => expect(queryFrame() !== null || screen.queryByText(J.EMPTY) !== null).toBe(true), { timeout: 5000 })
      await settleFor(150)
      if (queryFrame() !== null) {
        ctx.f = adoptFrame(frame())
        fireResize()
        await settleFor(60)
      }
      ctx.focusOverride = back
      // S22 は、開き直すと新しい 50 件（151〜200）だけ描く（表のコメント）ので、隠していた 81 は描かれていなくてよい。
      return { rows: state === 'S22' ? [200] : hiddenNow, drawn: state === 'S22' ? [] : undefined }
    }
    case 'E29': {
      humanTo(f, f.fromBottom() + 200)
      const posBase = pickProbe(f)
      await settleFor(60)
      return { rows: [...ctx.hidden], posBase }
    }
    case 'E30': {
      push({ type: 'members', workspace_id: 3 })
      push({ type: 'profile', user_id: 2 })
      await settleFor(120)
      return { rows: [...ctx.hidden] }
    }
    case 'E31': {
      const target = middle ? 60 : 70
      const before = queryMainRow(target)?.textContent ?? ''
      w.base.replyExt(target, '返信です')
      await pushChangedIn(ctx, w)
      return { rows: [], text: { id: target, changed: true, value: before } }
    }
    case 'E32': {
      const pat = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?(after|changed_after|around)=|^GET \/api\/workspaces\/3\/conversations\/7\/messages$|^GET \/api\/me$/
      w.when(pat, () => new Response(JSON.stringify({ code: 'unauthenticated', message: 'ログインしてください' }), { status: 401, headers: { 'Content-Type': 'application/json' } }))
      w.base.me = null
      push({ type: 'resync' })
      await settleFor(300)
      return { rows: [80] }
    }
    case 'E33': {
      const seq = nextSeq()
      const last = w.base.msgs.filter((m) => m.parent_id === null).at(-1)
      const next = new Date(Date.parse(last?.created_at ?? new Date().toISOString()) + 26 * 60 * 60_000).toISOString()
      const before = w.afterCount()
      w.base.msgs.push(tmk(seq, { user: jiroUser, time: next }))
      pushMessage(seq)
      await waitIn(before)
      return { rows: [seq] }
    }
    case 'E34': {
      f.setClientHeight(300)
      fireResize()
      await settleFor(80)
      return { rows: [...ctx.hidden] }
    }
    case 'E35': {
      w.base.removeChannel(7)
      push({ type: 'channels', workspace_id: 3 })
      push({ type: 'resync' })
      await settleFor(401)
      return { rows: [80] }
    }
    case 'E36': {
      push({ type: 'read', workspace_id: 3, conversation_id: 7, seq: 80 })
      await settleFor(100)
      return { rows: [...ctx.hidden] }
    }
    case 'E37': {
      const n = await runHeld((ms) => ms === 2000)
      if (n === 0) {
        // 送り直しの待ちがない：開いた時の既読が、失敗の待ちに入っていない。
        throw new NotBuilt('送り直しの待ちが取りこめなかった（開いた時の既読の失敗が待ちにならない）')
      }
      await settleFor(150)
      return { rows: [...ctx.hidden] }
    }
    default:
      throw new NotBuilt(`この手順では起こせない出来事：${event}`)
  }
}

// ---- S13（スレッドの列）の出来事 ----

async function fireThread(ctx: Ctx, event: EventId): Promise<Probe> {
  const { w } = ctx
  const tf = ctx.tf as FakeFrame
  const base = w.base
  const replyIdsNow = () => replyIds()
  switch (event) {
    case 'E1': {
      const id = await replyArrives(w)
      return { rows: [id] }
    }
    case 'E3': {
      const before = w.changedCount()
      const r = base.replyExt(THREAD_PARENT, '自分の返信', taroUser)
      push(noticeOf(base))
      await waitFor(() => expect(w.changedCount()).toBeGreaterThan(before), { timeout: 5000 })
      await settleFor(60)
      return { rows: [r.id, ...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E5': {
      const target = ctx.hidden[0] ?? 0
      base.deleteExt(target)
      await pushChanged(w)
      return { rows: [target] }
    }
    case 'E6': {
      const r = base.replyExt(THREAD_PARENT, '取り直しで入る返信')
      const before = w.changedCount()
      push({ type: 'resync' })
      await waitFor(() => expect(w.changedCount()).toBeGreaterThan(before), { timeout: 5000 })
      await settleFor(80)
      return { rows: [r.id] }
    }
    case 'E7': {
      humanBottom(tf)
      await settleFor(80)
      return { rows: [...ctx.hidden] }
    }
    case 'E8':
    case 'E9': {
      const btn = noticeBtn(tf)
      if (btn === null) {
        throw new NotBuilt('知らせがない')
      }
      tf.clearRecords()
      if (event === 'E8') {
        fireEvent.click(btn)
      } else {
        act(() => {
          btn.click()
          btn.click()
        })
      }
      await settleFor(80)
      return { rows: [...ctx.hidden] }
    }
    case 'E12': {
      const target = replyIdsNow()[10] as number
      base.editExt(target, '直した返信')
      await pushChanged(w)
      return { rows: [], text: { id: target, value: '直した返信' } }
    }
    case 'E14': {
      await doClamp(tf, replyIdsNow, (id) => threadColumn().querySelector<HTMLElement>(`li[data-msg-id="${id}"]`))
      return { rows: [...ctx.hidden] }
    }
    case 'E15':
    case 'E16': {
      watch[event === 'E15' ? 'focus' : 'visible'] = false
      act(() => {
        if (event === 'E15') {
          window.dispatchEvent(new Event('blur'))
        } else {
          document.dispatchEvent(new Event('visibilitychange'))
        }
      })
      const r = base.replyExt(THREAD_PARENT, '見ていない間の返信')
      push(noticeOf(base))
      await settleFor(150)
      watch[event === 'E15' ? 'focus' : 'visible'] = true
      act(() => {
        if (event === 'E15') {
          window.dispatchEvent(new Event('focus'))
        } else {
          document.dispatchEvent(new Event('visibilitychange'))
        }
      })
      await settleFor(150)
      return { rows: [r.id] }
    }
    case 'E17': {
      humanTo(tf, 20)
      const posBase = pickProbe(tf, replyIds(), rowLookup(ctx))
      await settleFor(60)
      return { rows: [...ctx.hidden], posBase }
    }
    case 'E19': {
      base.deleteExt(THREAD_PARENT)
      await pushChanged(w)
      return { rows: [], text: { id: THREAD_PARENT, value: 'このメッセージは削除されました' } }
    }
    case 'E23': {
      const id = replyIdsNow()[0]
      const el = id === undefined ? null : threadColumn().querySelector<HTMLElement>(`li[data-msg-id="${id}"]`)
      if (el !== null) {
        tf.setHeight(el, el.getBoundingClientRect().height + 120)
      }
      fireResize()
      await settleFor(60)
      return { rows: [...ctx.hidden] }
    }
    case 'E29': {
      humanTo(tf, tf.fromBottom() + 200)
      const posBase = pickProbe(tf, replyIds(), rowLookup(ctx))
      await settleFor(60)
      return { rows: [...ctx.hidden], posBase }
    }
    case 'E30': {
      push({ type: 'members', workspace_id: 3 })
      await settleFor(120)
      return { rows: [...ctx.hidden] }
    }
    case 'E34': {
      tf.setClientHeight(300)
      fireResize()
      await settleFor(80)
      return { rows: [...ctx.hidden] }
    }
    case 'E36': {
      push({ type: 'read', workspace_id: 3, conversation_id: 7, seq: 30 })
      await settleFor(100)
      return { rows: [...ctx.hidden] }
    }
    case 'E20': {
      freezeClock()
      fireEvent.wheel(tf.frame, { deltaY: -100 })
      await settleFor(20)
      await flushMotion()
      return { rows: [...ctx.hidden] }
    }
    case 'E37': {
      const n = await runHeld((ms) => ms === 2000)
      if (n === 0) {
        throw new NotBuilt('送り直しの待ちが取りこめなかった（開いた時の本流の既読の失敗が待ちにならない）')
      }
      await settleFor(150)
      return { rows: [...ctx.hidden] }
    }
    case 'E2': {
      // 自分の返信を送る（スレッドの列の一番下・全部描く。既読は送らない）。
      fireEvent.change(within(threadColumn()).getByRole('textbox', { name: '返信' }), { target: { value: '自分の返信' } })
      fireEvent.click(within(threadColumn()).getByRole('button', { name: '送信' }))
      await waitFor(() => expect(base.count(POST_MSGS)).toBeGreaterThan(0), { timeout: 5000 })
      await settleFor(120)
      return { rows: [...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E13': {
      const first = replyIdsNow()[0] ?? 0
      fireEvent.click(within(threadColumn()).getByRole('button', { name: J.OLDER }))
      await waitFor(() => expect(replyIdsNow()[0]).toBeLessThan(first), { timeout: 8000 })
      await settleFor(30)
      return { rows: [replyIdsNow()[0] as number] }
    }
    case 'E24': {
      const target = replyIdsNow()[10] as number
      const m = base.find(target)
      if (m !== undefined) {
        ;(m as unknown as { reactions: unknown[] }).reactions = [{ emoji: '👍', count: 1, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }]
        base.lastChange += 1
        m.change_seq = base.lastChange
      }
      await pushChanged(w)
      return { rows: [], text: { id: target, value: '👍' } }
    }
    case 'E31': {
      // ほかの親（20）の返信の数が変わる（本流の行）。スレッドの列は変わらない。
      base.replyExt(20, '別の親への返信')
      await pushChanged(w)
      return { rows: [...ctx.hidden] }
    }
    case 'E32': {
      w.when(/^GET \/api\//, () => new Response(JSON.stringify({ code: 'unauthenticated', message: 'ログインしてください' }), { status: 401, headers: { 'Content-Type': 'application/json' } }))
      base.me = null
      push({ type: 'resync' })
      await settleFor(300)
      return { rows: [ctx.hidden[0] as number] }
    }
    case 'E33': {
      const last = base.liveReplies(THREAD_PARENT).at(-1)
      const next = new Date(Date.parse(last?.created_at ?? new Date().toISOString()) + 26 * 60 * 60_000).toISOString()
      const before = w.changedCount()
      const r = base.replyExt(THREAD_PARENT, '次の日の返信', jiroUser, next)
      push(noticeOf(base))
      await waitFor(() => expect(w.changedCount()).toBeGreaterThan(before), { timeout: 5000 })
      await settleFor(80)
      return { rows: [r.id] }
    }
    case 'E18': {
      // 送れなかった返信を「もう一度送る」で送り直す（スレッドの列の中）。
      let n = 0
      w.base.on('POST /api/workspaces/3/conversations/7/messages', async () => (n++ === 0 ? Promise.reject(new TypeError('Failed to fetch')) : (undefined as unknown as Response)))
      fireEvent.change(within(threadColumn()).getByRole('textbox', { name: '返信' }), { target: { value: '失敗する返信' } })
      fireEvent.click(within(threadColumn()).getByRole('button', { name: '送信' }))
      await waitFor(() => expect(within(threadColumn()).queryByText(J.FAILED)).not.toBeNull(), { timeout: 5000 })
      press(within(threadColumn()).getByRole('button', { name: 'もう一度送る' }))
      await settleFor(150)
      return { rows: [...ctx.hidden], drawn: ctx.hidden }
    }
    case 'E21': {
      // thread_at の返信へ移る（スレッドの列が、その返信のまわりを開き直す）。
      const target = replyIdsNow()[5] as number
      // thread_at は返信の「通し番号」（rep() の seq ＝ id − 1000）。
      await goTo(`/w/3/c/7?thread=${THREAD_PARENT}&thread_at=${target - 1000}`)
      await settleFor(150)
      // スレッドの列の枠は作り直される。新しい枠を測る。
      const region = within(threadColumn()).queryByRole('region', { name: 'スレッドのメッセージ' })
      if (region !== null) {
        ctx.tf = adoptFrame(region)
        fireResize()
        await settleFor(60)
      }
      return { rows: [target], drawn: [] }
    }
    case 'E25': {
      // スレッドの列の取り直し（変わったものの取り直し）が 1 回失敗する。2 秒のあと聞き直して入る。
      tap.on = true
      w.when(CHANGED_URL, () => Promise.reject(new TypeError('Failed to fetch')), 1)
      const r = base.replyExt(THREAD_PARENT, '取り直しが失敗したあとの返信')
      push(noticeOf(base))
      await settleFor(200)
      ctx.release = async () => {
        await runHeld((ms) => ms === 2000)
        await settleFor(200)
      }
      return { rows: [r.id] }
    }
    case 'E28': {
      // ほかの会話へ移って戻る：一覧の列のリンクには thread がないので、戻るとスレッドの列は閉じている。
      const hiddenNow = [...ctx.hidden]
      // スレッドの世界では、会話 7 が「general」・会話 8 が「random」（本流の世界とは名前が逆）。
      clickChannelLink(/random/)
      await settleFor(100)
      ctx.focusOverride = clickChannelLink(/general/)
      await waitFor(() => expect(queryFrame()).not.toBeNull(), { timeout: 5000 })
      await settleFor(150)
      return { rows: hiddenNow, drawn: [] }
    }
    case 'E35': {
      base.removeChannel(7)
      push({ type: 'channels', workspace_id: 3 })
      push({ type: 'resync' })
      await settleFor(401)
      return { rows: [...ctx.hidden] }
    }
    default:
      throw new NotBuilt(`スレッドの列では、この手順で起こせない出来事：${event}`)
  }
}

// ---- 計る ----

export type Pos = { id: number; top: number; text: number | null; deleted: boolean } | null

// 行の中の、読んでいる文（本文・編集の欄・「削除されました」）。
const readingTextOf = (el: HTMLElement) => el.querySelector<HTMLElement>('.msg-body, .msg-edit, .msg-deleted')
const posOf = (f: FakeFrame, id: number, el: HTMLElement): NonNullable<Pos> => {
  const text = readingTextOf(el)
  return { id, top: f.topOf(el), text: text === null ? null : f.topOf(text), deleted: text?.matches('.msg-deleted') === true }
}

// 見ている物が、何 px 動いたか。行の上の端ではなく、文の位置で見る（L-114）。
// 行の「頭」（日付の線・名前の行など）は隣の行しだいで出入りするので、行の上の端が同じでも、文は動いていることがある。
// 文が「削除されました」に変わったときだけは、文が別の物なので、行の上の端で見る。
export function movedOf(f: FakeFrame, el: HTMLElement, base: NonNullable<Pos>): number {
  const now = posOf(f, base.id, el)
  return now.text === null || base.text === null || now.deleted !== base.deleted ? now.top - base.top : now.text - base.text
}

// 見ている物：窓の中にある行の、上から数えて最初のもの。
export function pickProbe(f: FakeFrame, ids: number[] = mainIds(), lookup: (id: number) => HTMLElement | null = queryMainRow): Pos {
  // keepView と同じく、まず「上の端をまたぐ行」を選ぶ（行が高いと、帯の中では上の端が行の途中にある）。なければ、上の端より下の最初の行。
  for (const id of ids) {
    const el = lookup(id)
    if (el === null) {
      continue
    }
    const top = f.topOf(el)
    if (top < 0 && top + el.getBoundingClientRect().height > 0) {
      return posOf(f, id, el)
    }
  }
  for (const id of ids) {
    const el = lookup(id)
    if (el === null) {
      continue
    }
    const top = f.topOf(el)
    if (top >= 0 && top < f.frame.clientHeight - 40) {
      return posOf(f, id, el)
    }
  }
  return null
}

type Snap = {
  drawn: Set<number>
  maxRead: number
  readCount: number
  lineBefore: number | null
  lineCount: number
  active: Element | null
  pos: Pos
  scrollHeight: number
  clientHeight: number
}

// 今の画面から知らせのボタンを探す。スレッドの列は、いま画面にある列の中だけで探す（列が外れたあとの外れた入れ物の中は見ない）。
function noticeOfCtx(ctx: Ctx): HTMLElement | null {
  if (ctx.tf === undefined) {
    return screen.queryByRole('button', { name: NOTICE })
  }
  const col = queryThreadColumn()
  return col === null ? null : within(col).queryByRole('button', { name: NOTICE })
}

function rowLookup(ctx: Ctx): (id: number) => HTMLElement | null {
  return ctx.tf === undefined ? queryMainRow : (id) => threadColumn().querySelector<HTMLElement>(`li[data-msg-id="${id}"]`)
}

function idsOf(ctx: Ctx): number[] {
  return ctx.tf === undefined ? mainIds() : replyIds()
}

// 未読の線の、すぐあとの行の番号。
function lineTarget(line: HTMLElement, ids: number[]): number | null {
  for (const id of ids) {
    const row = document.querySelector<HTMLElement>(`li[data-msg-id="${id}"]`)
    if (row === null) {
      continue
    }
    if (row.contains(line) || (line.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      return id
    }
  }
  return null
}

// 「ここから未読」の線を数える。アプリが引いた線は、寄せのまね（doClamp が行の li を display:none にする）で
// 行ごと隠れても数える（読み上げで見えるものだけを数えると、行の中の線まで消えたことになるため）。
// hidden 属性で隠れた枠（スレッドを開いた間の本流など）の中の線は、見えない線なので数えない。
export function linesNow(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="separator"]')).filter(
    (el) => el.textContent === 'ここから未読' && el.closest('[hidden]') === null,
  )
}

export function snapshot(ctx: Ctx): Snap {
  const lines = linesNow()
  const frameNow = fireOn(ctx)
  return {
    drawn: new Set(idsOf(ctx)),
    maxRead: Math.max(0, ...ctx.w.readSeqs()),
    readCount: ctx.w.readSeqs().length,
    lineBefore: lines[0] === undefined ? null : lineTarget(lines[0], idsOf(ctx)),
    lineCount: lines.length,
    active: ctx.focusOverride ?? document.activeElement,
    pos: ctx.posBase ?? pickProbe(frameNow, idsOf(ctx), rowLookup(ctx)),
    scrollHeight: frameNow.scrollHeight(),
    clientHeight: frameNow.frame.clientHeight,
  }
}

// 出来事の前に、知らせが出ていれば知らせに、出ていなければ入力欄にフォーカスを置く（3.1）。
export function placeFocus(ctx: Ctx): void {
  const notice = noticeOfCtx(ctx)
  if (notice !== null) {
    notice.focus()
    return
  }
  const box = screen.queryByRole('textbox', { name: ctx.tf === undefined ? 'メッセージ' : '返信' })
  box?.focus()
}

// 読み上げの記録：「新しいメッセージがあります。」が、新しく読まれた回数（文が出ていない → 出た、を 1 回と数える）。
export function recordAnnounce(): { count: () => number; stop: () => void } {
  const TEXT = '新しいメッセージがあります。'
  const has = () => screen.queryAllByRole('status').some((s) => (s.textContent ?? '').includes(TEXT))
  let prev = has()
  let n = 0
  const ob = new MutationObserver(() => {
    const now = has()
    if (!prev && now) {
      n += 1
    }
    prev = now
  })
  ob.observe(document.body, { subtree: true, childList: true, characterData: true })
  return { count: () => n, stop: () => ob.disconnect() }
}

// ---- 確かめる ----

// 描いている行は、サーバーの今の行の「先頭からの続き」（途中に穴がない。N1）。
export function expectNoGaps(w: JumpWorld): void {
  const alive = w.base.msgs
    .filter((m) => m.parent_id === null && (!m.deleted || w.base.liveReplies(m.id).length > 0))
    .map((m) => m.seq)
    .sort((a, b) => a - b)
  const ids = mainIds()
  if (ids.length === 0) {
    return
  }
  const lo = Math.min(...ids)
  const hi = Math.max(...ids)
  expect(ids, 'N1 描いた行は、一覧の先頭からの続き（途中に穴がない）').toEqual(alive.filter((s) => s >= lo && s <= hi))
  expect(new Set(ids).size, 'N1 行が二重に描かれていない').toBe(ids.length)
}

const textOf = (el: Element | null): string => (el?.textContent ?? '').replace(/\s+/g, ' ')

async function checkPhase(ctx: Ctx, ph: Phase, probe: Probe, snap: Snap, announce: { count: () => number }, tag: string): Promise<void> {
  // 測る枠は、その時の ctx の枠（描くのを待つ間に作り直されたら、測り直した新しい枠）。
  // 読むたびに今の枠を引く代理（fr.fromBottom() などは、呼んだ時の枠で測る）。
  const fr = new Proxy({} as FakeFrame, {
    get: (_t, key) => {
      const cur = fireOn(ctx) as unknown as Record<string | symbol, unknown>
      const v = cur[key]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(cur) : v
    },
  })
  const ids = () => idsOf(ctx)
  // 知らせ：本流は、枠が消えても（ログインの画面などに替わっても）探せるよう、画面全体から探す。スレッドの列は、その列の中。
  const noticeNow = (): HTMLElement | null => (noticeOfCtx(ctx))
  const at = (what: string) => `${tag} ${what}`
  const kind = ph.result[0] as string
  const plus = ph.result[1] === '+'
  // C7・C8：結果
  if (kind === 'D') {
    await waitFor(() => probe.rows.forEach((id) => expect(ids(), at(`C8 ${id} が描かれている`)).toContain(id)), { timeout: 4000 })
    // 読み直しが出来事のあとに遅れて始まる形（読めなかった間の新着は 0〜99ms ずらす＝Q-584）では、
    // 描くのを待つ間に枠が作り直される。位置（C4）を古い枠で測らないよう、描けたあとに測り直す。
    if (queryFrame() !== ctx.f.frame) {
      refreshFrame(ctx)
      await settleFor(40)
    }
  } else if (kind === 'H' || kind === 'G') {
    await settleFor(40)
    probe.rows.forEach((id) => expect(ids(), at(`C8 ${id} は描かれていない`)).not.toContain(id))
  } else if (kind === 'U' && probe.text !== undefined) {
    const t = probe.text
    const lookup = (id: number): HTMLElement | null => (ctx.tf !== undefined && id === THREAD_PARENT ? threadColumn() : rowLookup(ctx)(id))
    if (t.changed === true) {
      await waitFor(() => expect(textOf(lookup(t.id)), at('C8 行の中身が新しくなった')).not.toBe(textOf({ textContent: t.value ?? '' } as Element)), { timeout: 4000 })
    } else {
      await waitFor(() => expect(textOf(lookup(t.id)), at('C8 行の中身が新しくなった')).toContain(t.value ?? ''), { timeout: 4000 })
    }
  }
  if (plus) {
    await waitFor(() => expect(noticeNow(), at('C7 知らせが出ている')).not.toBeNull(), { timeout: 3000 })
    expect(noticeNow()?.textContent, at('C7 知らせの文')).toBe(NOTICE)
    ctx.hidden.forEach((id) => expect(ids(), at(`N2 隠している ${id} は描かれていない`)).not.toContain(id))
  } else {
    await waitFor(() => expect(noticeNow(), at('C7 知らせが出ていない')).toBeNull(), { timeout: 3000 })
    if (kind === 'D' && !fr.isHidden()) {
      ;(probe.drawn ?? ctx.hidden).forEach((id) => expect(ids(), at(`N2 隠していた ${id} は描かれている`)).toContain(id))
    }
  }
  if (ctx.tf === undefined) {
    expectNoGaps(ctx.w)
  }
  // C1 既読
  const reads = ctx.w.readSeqs()
  const maxNow = Math.max(0, ...reads)
  const drawnMax = Math.max(0, ...mainIds())
  // Q-520：描いた一番大きい番号の次から続く、消された行（描かない行）の通し番号まで、既読を送ってよい。
  let readCap = drawnMax
  for (;;) {
    const next = ctx.w.base.msgs.find((m) => m.parent_id === null && m.seq === readCap + 1)
    if (next === undefined || !next.deleted || ctx.w.base.liveReplies(next.id).length > 0) {
      break
    }
    readCap += 1
  }
  if (ph.r === 'r+') {
    await waitFor(() => expect(ctx.w.readSeqs().length, at('C1 既読を送った')).toBeGreaterThan(snap.readCount), { timeout: 3000 })
    const nowMax = Math.max(...ctx.w.readSeqs())
    // 出来事のあとに一覧ごと消えた画面（ログインが切れた画面など）では、描いた行が残っていないので、番号は比べられない。
    // そのときは「送った」だけを見る（一覧があるマスでは、上と N4 で描いた行と比べる）。
    if (mainIds().length > 0) {
      expect(nowMax, at('C1 描いた行の一番大きい番号まで（消された行の番号までふくむ。Q-520）')).toBeGreaterThanOrEqual(drawnMax)
      expect(nowMax, at('C1 描いた行の一番大きい番号まで（消された行の番号までふくむ。Q-520）')).toBeLessThanOrEqual(readCap)
    }
  } else {
    await settleFor(40)
    expect(Math.max(0, ...ctx.w.readSeqs()), at('C1 既読は前のまま')).toBe(snap.maxRead)
  }
  // N4：送った既読は、描いた行を越えない（描いた行があるとき）。N12：戻らない。
  if (drawnMax > 0 && mainIds().length > 0) {
    expect(maxNow, at('N4 既読は描いた行まで（消された行の番号をふくむ。Q-520）')).toBeLessThanOrEqual(Math.max(readCap, snap.maxRead))
  }
  reads.reduce((p, c) => {
    expect(c, at('N12 既読の番号は戻らない')).toBeGreaterThanOrEqual(p)
    return Math.max(p, c)
  }, 0)
  // C2 未読の線
  const lines = linesNow()
  if (ph.l === 'l0') {
    expect(lines, at('C2 線がない')).toHaveLength(0)
  } else if (ph.l === 'l=') {
    expect(lines, at('C2 線が前と同じ所にある')).toHaveLength(1)
    expect(lineTarget(lines[0] as HTMLElement, ids()), at('C2 線の位置')).toBe(snap.lineBefore)
  } else if (ph.l === 'l+') {
    expect(lines, at('C2 線が新しく引かれた')).toHaveLength(1)
    const fresh = ids().filter((id) => !snap.drawn.has(id) && (ctx.w.base.find(id)?.user.id ?? 0) !== 1 && ctx.w.base.find(id)?.deleted !== true)
    expect(lineTarget(lines[0] as HTMLElement, ids()), at('C2 線は、描いたほかの人の最初の行の前')).toBe(Math.min(...fresh))
  }
  // C3 フォーカス
  const active = document.activeElement
  if (ph.f === 'f=') {
    expect(active, at('C3 フォーカスは前のまま')).toBe(snap.active)
  } else if (ph.f === 'fF') {
    expect(active, at('C3 フォーカスは枠へ')).toBe(fr.frame)
  } else if (ph.f === 'fI') {
    expect(active, at('C3 フォーカスは入力欄へ')).toBe(screen.getByRole('textbox', { name: ctx.tf === undefined ? 'メッセージ' : '返信' }))
  } else if (ph.f === 'fX') {
    expect(active, at('C3 フォーカスは消えた要素に残らない')).not.toBe(document.body)
    expect(active?.isConnected, at('C3 フォーカスは消えた要素にない')).toBe(true)
    expect(textOf(active), at('C3 フォーカスは知らせにない')).not.toBe(NOTICE)
    const box = screen.queryByRole('textbox', { name: ctx.tf === undefined ? 'メッセージ' : '返信' })
    expect(active, at('C3 フォーカスは入力欄でも枠でもない、決めた行き先')).not.toBe(box)
  }
  // C4 位置
  if (ph.p === 'pB') {
    await waitFor(() => expect(fr.fromBottom(), at('C4 一番下')).toBeLessThanOrEqual(2), { timeout: 3000 })
  } else if (ph.p === 'pJ') {
    await waitFor(
      () => {
        const row = ctx.tf === undefined ? queryMainRow(40) : rowLookup(ctx)(probe.rows[0] ?? 0)
        expect(row, at('C4 移った先の行が描かれている')).not.toBeNull()
        const t = fr.topOf(row as HTMLElement)
        expect(t, at('C4 移った先の行が見えている')).toBeGreaterThanOrEqual(-1)
        expect(t, at('C4 移った先の行が見えている')).toBeLessThan(fr.frame.clientHeight)
      },
      { timeout: 3000 },
    )
  } else if (ph.p === 'p=') {
    const base = probe.posBase ?? snap.pos
    if (base !== null) {
      const el = rowLookup(ctx)(base.id)
      // 見ていた行そのものが削除の対象（E5・E19）のときは、行が消えるのが正しいので、位置の比べは省く。
      const gone = el === null && (ctx.event === 'E5' || ctx.event === 'E19')
      if (!gone) {
        expect(el, at(`C4 見ていた行 ${base.id} が残っている`)).not.toBeNull()
        const moved = movedOf(fr, el as HTMLElement, base)
        // L-75：人が動かしている最中に、見ている所より下で起きた変化の分は、動いてよい（中身の高さが変わった分まで）。
        const allow = ctx.state === 'S21' || ctx.state === 'S5c' ? Math.abs(fr.scrollHeight() - snap.scrollHeight) + Math.abs(fr.frame.clientHeight - snap.clientHeight) + 1 : 1
        expect(Math.abs(moved), at(`C4 見ている物が動かない（前 ${base.text ?? base.top}・動き ${moved}）`)).toBeLessThan(allow)
      }
    }
  }
  // C5 薄いメッセージ
  const sending = screen.queryByText(J.SENDING) !== null
  const failed = screen.queryByText(J.FAILED) !== null
  if (ph.o === 'o0') {
    expect({ sending, failed }, at('C5 薄いメッセージはない')).toEqual({ sending: false, failed: false })
  } else if (ph.o === 'oS') {
    expect({ sending, failed }, at('C5 「送っています…」')).toEqual({ sending: true, failed: false })
  } else if (ph.o === 'oX') {
    expect({ sending, failed }, at('C5 「送れませんでした」')).toEqual({ sending: false, failed: true })
  }
  // C6 読み上げ
  expect(announce.count(), at('C6 「新しいメッセージがあります。」を読んだ回数')).toBe(ph.a === 'a1' ? 1 : 0)
}

export async function runCell(state: StateId, event: EventId): Promise<void> {
  const raw = TABLE[state][event]
  const phases = parsePhases(raw)
  const t0 = Date.now()
  const ctx = await setupState(state, event)
  const tSetup = Date.now() - t0
  try {
    refreshFrame(ctx)
    placeFocus(ctx)
    // 準備で人が動かした分の「動かしている最中（400ms）」は、時計を進めて終わらせる（止めた時計の状態は、そのまま）。
    if (clk.frozen === null) {
      advanceClock(500)
    }
    // 本物のブラウザーは、行が増えたあとに大きさの見張り（ResizeObserver）が必ず知らせる。jsdom は知らせないので、こちらから鳴らす。
    fireResize()
    await settleFor(100)
    const snap = snapshot(ctx)
    const traceOn = process.env.HM_TRACE === '1'
    const trace = (label: string): void => {
      if (!traceOn) {
        return
      }
      const fr = fireOn(ctx)
      const ids = idsOf(ctx)
      console.log(
        `TRACE ${state}×${event} ${label} 既読の送信=[${ctx.w.readSeqs().join(',')}] 描いた行=${ids.length > 0 ? `${Math.min(...ids)}〜${Math.max(...ids)}` : 'なし'} 一番下から=${fr.fromBottom()}px 知らせ=${screen.queryByRole('button', { name: NOTICE }) !== null ? 'あり' : 'なし'}`,
      )
    }
    trace('準備のあと')
    const rec = recordAnnounce()
    let probe: Probe
    try {
      const t1 = Date.now()
      probe = await fire(ctx, event)
      if (process.env.HM_TRACE === '1') {
        console.log(`TIME ${state}×${event} 準備 ${tSetup}ms・出来事 ${Date.now() - t1}ms`)
      }
      // 切り分け用（HM_RUNHELD=1）：読み込めなかった状態（S15）で、取り直しの待ち（2 秒）を鳴らしてから見る。
      if (ctx.state === 'S15' && process.env.HM_RUNHELD === '1') {
        await runHeld((ms) => ms === 2000)
        await settleFor(150)
      }
      // 読み込み中・読めなかった時は枠がなく、読み直して描いたあとに新しい枠ができる。古い枠のまま測らない。
      refreshFrame(ctx)
      fireResize()
      await settleFor(40)
      if (ctx.focusOverride !== undefined && ctx.focusOverride !== null) {
        snap.active = ctx.focusOverride
      }
      trace('出来事のあと')
      // 隠れた枠（S6）は、知らせ・位置を測らない。その印（p-）のとき、枠が出たあとの B で測る。
      await checkPhase(ctx, phases[0] as Phase, probe, snap, rec, `[${state}×${event}] 直後`)
      if (phases[1] !== undefined) {
        // そのあと：枠が出る・待ちが終わる・止めていた返事を返す。
        if (ctx.release !== undefined) {
          await ctx.release()
        } else if (ctx.f.isHidden()) {
          ctx.f.show()
          fireResize()
          await settleFor(100)
        } else {
          advanceClock(600)
          await settleFor(150)
        }
        refreshFrame(ctx)
        await checkPhase(ctx, phases[1], probe, snap, rec, `[${state}×${event}] そのあと`)
      }
    } finally {
      ctx.stopMotion?.()
      rec.stop()
    }
  } finally {
    ctx.hold?.open()
  }
}

// ---- 状態ごとのテストを登録する（hideMatrix.s*.pane.test.tsx から呼ぶ）----

import { afterEach, beforeEach } from 'vitest'

let hooksInstalled = false
export function installHooks(): void {
  // 1 つのテストファイルで 2 回呼んでも、準備（setTimeout・時計の見張り）は 1 組だけにする（二重だと呼び出しが入れ子になって溢れる）。
  if (hooksInstalled) {
    return
  }
  hooksInstalled = true
  let kit: Kit | null = null
  beforeEach(() => {
    kit = installKit()
    // 1 行の高さは 40px 以上（表の前提）：葉の高さを 50 にする。
    setAutoFrame({ clientHeight: 500, defaultLeaf: 50 })
    installTap()
  })
  afterEach(() => {
    kit?.off()
    kit = null
    tap.on = false
    tap.held = []
    pressMode.focus = true
  })
}

// E14 の「まれな形」（中身が枠より低くなる）と「入力から 1 秒以内」（Q-523）を、表のマスとは別に、状態ごとに 1 本ずつ流す。
//   rare     ：1 秒より後。表の E14（H+ r= pB など）と同じ結果になるはず。
//   rareFast ：人の入力から 1 秒以内。Q-523 では「寄せられた」と読み、rare と同じ結果になる（待ちの間の寄せも、寄せられた所で覚え直す）。
export function registerClampForms(ids: StateId[]): void {
  installHooks()
  for (const sid of ids) {
    for (const form of ['rare', 'rareFast'] as ClampForm[]) {
      it(`[${sid}×E14 ${form}] 一番下へ寄せられても、隠した行は描かず・既読は進めず・知らせは残る`, async () => {
        const ctx = await setupState(sid, 'E14')
        refreshFrame(ctx)
        placeFocus(ctx)
        fireResize()
        advanceClock(500)
        await settleFor(100)
        const hidden = ctx.hidden
        const readsBefore = Math.max(0, ...ctx.w.readSeqs())
        await doClamp(ctx.f, mainIds, queryMainRow, { form })
        await settleFor(100)
        refreshFrame(ctx)
        for (const id of hidden) {
          expect(mainIds(), `C8 隠した行 ${id} は描かれない`).not.toContain(id)
        }
        expect(screen.queryByRole('button', { name: NOTICE }), 'C7 知らせは残る').not.toBeNull()
        expect(Math.max(0, ...ctx.w.readSeqs()), 'C1 既読は進まない').toBe(readsBefore)
        expect(ctx.f.fromBottom(), 'C4 一番下').toBeLessThanOrEqual(2)
      }, 90000)
    }
  }
}

// 一番下へ寄せられて、丸が出たまま一番下にいる時（S10）に、丸の上で下へ回す：枠の上で回した時（Q-512）と同じく、
// 一番下に着いたことになり、隠した行を描く（L-109・R12）。scroll の出来事は来ないので、人の操作として数えないと残ったままになる。
export function registerNoticeWheel(): void {
  installHooks()
  it('[S10] 丸の上で下へ回すと、一番下に着いたことになり、隠した行を描く。丸は消える', async () => {
    const ctx = await setupState('S10', 'E7')
    refreshFrame(ctx)
    const hidden = ctx.hidden[0]
    expect(hidden).toBeGreaterThan(0)
    fireEvent.wheel(noticeBtn(ctx.f) as HTMLElement, { deltaY: 100 })
    await settleFor(200)
    refreshFrame(ctx)
    expect(mainIds()).toContain(hidden)
    expect(noticeBtn(ctx.f)).toBeNull()
  }, 90000)
}

// Q-522：Safari のように、押してもボタンにフォーカスが移らない形で、E18（もう一度送る）を 1 本ずつ流す。
export function registerPressForms(ids: StateId[]): void {
  installHooks()
  for (const sid of ids) {
    it(`[${sid}×E18 Safari 形：押してもフォーカスが移らない] ${TABLE[sid].E18}`, async () => {
      pressMode.focus = false
      await runCell(sid, 'E18')
    }, 90000)
  }
}

// only：その出来事の列だけを流す（hideMatrix.layoutCheck.pane.test.tsx が、確かめの形で一部のマスだけ流すため）。
export function registerStates(ids: StateId[], only?: EventId[]): void {
  installHooks()
  for (const sid of ids) {
    describe(`状態 × 出来事の表：${sid}`, () => {
      for (const c of allCells().filter((x) => x.state === sid && (only === undefined || only.includes(x.event)))) {
        const name = `${cellTitle(c.state, c.event)} ${STATES.find((s) => s.id === c.state)?.name} × ${EVENTS.find((e) => e.id === c.event)?.name}`
        if (c.kind === 'todo') {
          it.todo(`${name}：起こりえない — ${c.reason}`)
        } else if (c.kind === 'later') {
          it.todo(`${name}：後回し — ${c.reason}`)
        } else if (c.kind === 'test') {
          it(`${name}：${TABLE[c.state][c.event]}`, async () => {
            await runCell(c.state, c.event)
          }, 90000)
        }
      }
    })
  }
}

// 使っていない import を残さないための、型の参照。
void jumpTo
