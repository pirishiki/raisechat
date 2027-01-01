import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeClock, createFakeFrame, installFakeLayout, uniformRows, type FakeClock, type FakeFrame, type RowSpec } from '../test/fakeFrame.ts'
import { INPUT_HOLD_MS, MIN_FIX_PX, MOTION_IDLE_MS, TIMER_MIN_MS, pickPart } from '../lib/scrollFrame.ts'
import { createKeepView } from './keepView.ts'

// 前は「入力から 1 秒以内の端の scroll は人の動き」と読んでいた（今は Q-523 で、入力のすぐあとでもクランプと読む）。
// 下のテストで「入力から十分たってから」の形を作るのに、その長さを使う。
const INPUT_RECENT_MS = 1000

// 見ている所を保つしくみ（messages/keepView.ts。K5・K4・K6）のテスト。React に頼らない作りなので、偽の枠・偽の時計の上で全部動かす。
//
// 根拠は 3 つだけ：
//   (1) a-v25.md の K0・K1・K2・K3・K3b・K4・K5・K6・編集の行・0-2 の判定・0-3 の N1〜N28・N33・N35・N36・X-1〜X-3・X-5
//   (2) fixlist-v25.md の 5・6・9・11・12・13・14
//   (3) ユーザーの決定 Q-489：ア＝B（クランプの回は、人が着いたと読まない。下の端でも「ついていく」にしない）・イ＝A（AT_BOTTOM_PX＝2）
// まだ messages/keepView.ts・lib/scrollFrame.ts がないので、今は import で落ちる（作る側が作る）。
//
// ---- 仕様で決まっていなくて、このテストが決めたこと（作る側が合わなければ、仕様のほうを先に直して知らせる） ----
//  1. onScroll() は、枠の scroll の出来事の中で「見分け→待ちを延ばす→選び直す→戻す」まで自分で走る（呼ぶ側は settle() を足さない）。
//     settle() は「描き直しの layout effect・ResizeObserver」から呼ぶだけ（このテストも、中身を変えたあとに settle() を呼んで ResizeObserver をまねる）。
//  2. 待ち（holdUntil）の間に settle() が呼ばれたら、書かず、見ている部品を選び直す（a-v25 の手順 5 (b)「待っている間は毎回」と X-3「動いた分は戻さない」の読み）。
//     だから「待ちの間に中身が変わった」場合、待ちが終わっても戻さない。このテストは待ちの間・終わったあとの「書き込みの本数 0」だけを確かめ、
//     見ていた物の最後の位置は確かめない（作る側が別の読みなら、ここを足す前に仕様を直す）。
//  3. 時間の端（MOTION_IDLE_MS・INPUT_HOLD_MS の ちょうど）は「今 ≥ holdUntil で待ちが終わる」（a-v25 の canWrite の書き方どおり）。
//  4. 入力からの時間では、クランプか人かを分けない（Q-523）。999ms でも 1001ms でもクランプ。
//  5. keepRow(id, how, 'press')・followBottom('press') で、頼みが置かれる前に待ちを解く（ownAction）ので、press は待ちの間でもその場で出る。
//  6. 頼みの {row} で行が今の一覧（hasRow）にあるが DOM にまだない時は、DOM に現れた次の settle() で出す（手順 2）。
//  7. 隠れた枠に対する書き込み（toBottom など）は scrollTop に書く試み自体は起きてよい（偽の枠は効かせず、writes には記録する）。「書かない」は確かめない。
//  8. 自分のでない scroll に頼みの newInput を絡めた捨て方は、「頼む前に wheel がなかった」ときの最初の wheel を新しい入力とみなす（a-v25 の wheel の 3 つ目の条件）。

// ---- 道具 ----

type Pend = { kind: 'row'; id?: number; how?: 'center' | 'nearest'; cause?: 'press' | 'auto' } | { kind: 'bottom'; cause?: 'press' | 'auto' }

type Env = {
  fake: FakeFrame
  clock: FakeClock
  kv: ReturnType<typeof createKeepView>
  // onVersion・onShown が呼ばれた回数（セットアップのあとは 0 に戻す）。
  versions: number
  shown: number
  // 今の一覧（state）に行があるか。決めていない id は、偽の枠に行があれば 'ready-has'・なければ 'ready-none'。
  hasMap: Map<number, 'ready-has' | 'ready-none' | 'not-ready'>
  middle: boolean
  // 「見ている部品」と、セットアップの終わりの上の端からの距離（keep の検査用）。
  part: HTMLElement | null
  part0: number
  cleanup: () => void
  // 時計を 1 回見た直後に呼ぶ（整えている途中で、時刻が進む形を作る）。
  afterNow?: () => void
}

const toDispose: (() => void)[] = []

afterEach(() => {
  while (toDispose.length > 0) {
    toDispose.pop()?.()
  }
})

function makeEnv(opts: { rows?: { id: number; spec: RowSpec }[]; clientHeight?: number; pad?: number; intScroll?: boolean } = {}): Env {
  const uninstall = installFakeLayout()
  const fake = createFakeFrame({
    rows: opts.rows ?? uniformRows(20, 100),
    clientHeight: opts.clientHeight ?? 500,
    intScroll: opts.intScroll,
  })
  if (opts.pad !== undefined) {
    fake.body.dataset.pad = String(opts.pad)
  }
  const clock = createFakeClock()
  const env = { fake, clock, versions: 0, shown: 0, hasMap: new Map(), middle: false, part: null, part0: 0 } as unknown as Env
  const kv = createKeepView({
    frame: fake.frame,
    body: fake.body,
    now: () => {
      const v = clock.now()
      env.afterNow?.()
      return v
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isMiddle: () => env.middle,
    hasRow: (id) => env.hasMap.get(id) ?? (fake.rowEl(id) !== null ? 'ready-has' : 'ready-none'),
    rowEl: (id) => fake.rowEl(id),
    onVersion: () => {
      env.versions += 1
    },
    onShown: () => {
      env.shown += 1
    },
  })
  env.kv = kv
  // 枠の聞き手：本物の MessagePane がつなぐのと同じ（scroll と入力の 6 つ）。
  const onScroll = () => kv.onScroll()
  const onInput = (e: Event) => kv.onInput(e)
  fake.frame.addEventListener('scroll', onScroll)
  const inputs = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'pointermove', 'keydown']
  for (const type of inputs) {
    fake.frame.addEventListener(type, onInput)
  }
  env.cleanup = () => {
    kv.dispose()
    fake.destroy()
    fake.frame.remove()
    uninstall()
  }
  toDispose.push(env.cleanup)
  return env
}

// 人の入力の出来事を、枠に出す（本物と同じく枠の上で起きる）。
function wheel(e: Env, deltaY = 100): void {
  e.fake.frame.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }))
}
function key(e: Env, k: string): void {
  e.fake.frame.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
}
function touch(e: Env, type: 'touchstart' | 'touchmove'): void {
  e.fake.frame.dispatchEvent(new Event(type, { bubbles: true }))
}
function pointer(e: Env, type: 'pointerdown' | 'pointermove', init: { pointerType?: string; buttons?: number; onFrame?: boolean } = {}): void {
  const ev = new Event(type, { bubbles: true })
  Object.assign(ev, { pointerType: init.pointerType ?? 'mouse', buttons: init.buttons ?? (type === 'pointermove' ? 1 : 0) })
  const target = init.onFrame === false ? (e.fake.frame.firstElementChild as HTMLElement) : e.fake.frame
  target.dispatchEvent(ev)
}
// 人が動かした：入力 → 位置 → scroll の出来事（本物の順）。
function human(e: Env, fromBottom: number, deltaY = -100): void {
  wheel(e, deltaY)
  e.fake.userScrollTo(fromBottom)
  e.fake.flushScroll()
}
// 入力のない scroll（ページ内検索・Tab の focus・ファイルのドラッグの自動スクロールなど）。
function foreign(e: Env, fromBottom: number): void {
  e.fake.userScrollTo(fromBottom)
  e.fake.flushScroll()
}
function run(e: Env, ms: number): void {
  e.clock.advance(ms)
}
function resetCounts(e: Env): void {
  e.fake.clearRecords()
  e.versions = 0
  e.shown = 0
}
const hOf = (el: HTMLElement): number => Number(el.dataset.h)
const row = (e: Env, id: number): HTMLElement => {
  const el = e.fake.rowEl(id)
  if (el === null) {
    throw new Error(`行 ${id} がない`)
  }
  return el
}
const center = (e: Env, id: number): number => e.fake.topOf(row(e, id)) + hOf(row(e, id)) / 2 - e.fake.frame.clientHeight / 2

// 窓の下の行（10〜12）が 0 になる／元に戻る：中身が縮み、一番上の端へ寄せられる（クランプ）形を作る。上の行は縮めない（上の行が縮んでも scrollTop は範囲の外へ出ない）。
const shrinkBelow = (e: Env): void => {
  for (const id of [10, 11, 12]) e.fake.setHeight(row(e, id), 0)
}
const growBack = (e: Env): void => {
  for (const id of [10, 11, 12]) e.fake.setHeight(row(e, id), 100)
}

// ---- 状態のセットアップ ----
// 20 行 × 100px・窓 500px。見ている部品は、一番下から 730px 上で上の端をまたぐ行 8（上の端から −70）。

function sFollow(): Env {
  const e = makeEnv()
  resetCounts(e)
  return e
}

function sMem(): Env {
  const e = makeEnv()
  human(e, 730)
  run(e, MOTION_IDLE_MS + 1)
  expect(e.kv.following(), '準備：覚えている').toBe(false)
  expect(e.kv.inHold(), '準備：止まっている').toBe(false)
  e.part = row(e, 8)
  resetCounts(e)
  e.part0 = e.fake.topOf(e.part)
  return e
}

function sHold(): Env {
  const e = makeEnv()
  human(e, 730)
  expect(e.kv.inHold(), '準備：待ちの間').toBe(true)
  e.part = row(e, 8)
  resetCounts(e)
  e.part0 = e.fake.topOf(e.part)
  return e
}

function sKept(): Env {
  const e = makeEnv()
  e.kv.keepRow(12, 'center', 'press')
  e.kv.settle()
  // 自分の書き込みの scroll の出来事が届く（出さないと、タイマーが「位置が動いている」と読んで待ちを延ばす）。
  e.fake.flushScroll()
  run(e, MOTION_IDLE_MS + 1)
  expect(e.kv.following(), '準備：覚えている（移った先）').toBe(false)
  expect(e.kv.pending(), '準備：頼みは出し終わっている').toBeNull()
  e.part = row(e, 12)
  resetCounts(e)
  e.part0 = e.fake.topOf(e.part)
  return e
}

// 行 30 は「今の一覧にはあるが、まだ DOM に描かれていない」。
function sRowPend(): Env {
  const e = makeEnv()
  e.hasMap.set(30, 'ready-has')
  e.kv.keepRow(30, 'center', 'press')
  expect(e.kv.pending(), '準備：{row 30} の頼み').toMatchObject({ kind: 'row', id: 30, cause: 'press' })
  resetCounts(e)
  return e
}

// 待ちの間に、auto の「一番下へ」を頼んだ形。
function sBotPend(): Env {
  const e = makeEnv()
  human(e, 730)
  e.kv.followBottom('auto')
  expect(e.kv.pending(), '準備：{bottom auto} の頼み').toMatchObject({ kind: 'bottom', cause: 'auto' })
  resetCounts(e)
  return e
}

function sHidMem(): Env {
  const e = sMem()
  e.fake.hide()
  e.kv.settle()
  resetCounts(e)
  return e
}

function sHidFol(): Env {
  const e = makeEnv()
  e.fake.hide()
  e.kv.settle()
  resetCounts(e)
  return e
}

// 行が 1 つもなく、中身は箱の padding だけ（部品なしで「覚えている」）。
function sMemNone(): Env {
  const e = makeEnv({ rows: [], pad: 2000 })
  human(e, 700)
  run(e, MOTION_IDLE_MS + 1)
  expect(e.kv.following(), '準備：部品なしで覚えている').toBe(false)
  resetCounts(e)
  return e
}

// ---- 出来事 ----

const growBelow = (e: Env) => {
  e.fake.setHeight(row(e, 15), hOf(row(e, 15)) + 200)
  e.kv.settle()
}
const growAbove = (e: Env) => {
  e.fake.setHeight(row(e, 2), hOf(row(e, 2)) + 150)
  e.kv.settle()
}
const growPart = (e: Env) => {
  const el = e.part ?? row(e, 8)
  e.fake.setHeight(el, hOf(el) + 120)
  e.kv.settle()
}
const appendBelow = (e: Env) => {
  e.fake.addRow(21, 100)
  e.kv.settle()
}
const doForeign = (e: Env) => foreign(e, 300)
const doHuman = (e: Env) => human(e, 300)
// 自分が書いた scroll の出来事が、あとから届く（書き込みが起きる中身の変化 → settle → ブラウザーの出来事）。
const doEcho = (e: Env) => {
  growBelow(e)
  e.fake.flushScroll()
}
const doInputOnly = (e: Env) => wheel(e)
const doHide = (e: Env) => {
  e.fake.hide()
  e.kv.settle()
}
const doShow = (e: Env) => {
  if (e.fake.isHidden()) {
    e.fake.show()
  }
  e.kv.settle()
}
const doFolPress = (e: Env) => e.kv.followBottom('press')
const doFolAuto = (e: Env) => e.kv.followBottom('auto')
const doRowPress = (e: Env) => {
  e.kv.keepRow(12, 'center', 'press')
  e.kv.settle()
}
const doRowAuto = (e: Env) => {
  e.kv.keepRow(12, 'nearest', 'auto')
  e.kv.settle()
}
const doOwnAction = (e: Env) => e.kv.ownAction()
const doTimerEarly = (e: Env) => {
  e.clock.fireEarly()
}
const doTimerLate = (e: Env) => e.clock.advanceLate(1000)
const doIdle = (e: Env) => e.kv.settle()
// 移った先の行 30 が描かれる（その下にも行が続く：一番下の行は窓の真ん中に置けないので）。
const doDraw30 = (e: Env) => {
  for (let id = 30; id <= 36; id += 1) {
    e.fake.addRow(id, 100)
  }
  e.kv.settle()
}

type X = {
  follow?: boolean
  hold?: boolean
  pend?: Pend | null
  // 書き込みの本数（セットアップのあと）。'some' は 1 本以上。
  w?: number | 'some'
  // 見ていた部品の上の端からの距離が、セットアップのときと同じ（1px 未満）。
  keep?: boolean
  fb?: number
  // 描き直しの頼み（onVersion）が呼ばれたか。
  ver?: boolean
  shown?: number
  extra?: (e: Env) => void
}
type Cell = { now: X; later?: X; laterDo?: (e: Env) => void } | { todo: string }

const STATES = {
  follow: sFollow,
  mem: sMem,
  hold: sHold,
  kept: sKept,
  rowPend: sRowPend,
  botPend: sBotPend,
  hidMem: sHidMem,
  hidFol: sHidFol,
  memNone: sMemNone,
}
const EVENTS = {
  below: growBelow,
  above: growAbove,
  partGrows: growPart,
  append: appendBelow,
  foreign: doForeign,
  human: doHuman,
  echo: doEcho,
  inputOnly: doInputOnly,
  hide: doHide,
  show: doShow,
  folPress: doFolPress,
  folAuto: doFolAuto,
  rowPress: doRowPress,
  rowAuto: doRowAuto,
  ownAct: doOwnAction,
  timerEarly: doTimerEarly,
  timerLate: doTimerLate,
  idle: doIdle,
  draw30: doDraw30,
}
type StateName = keyof typeof STATES
type EventName = keyof typeof EVENTS

// 待ちが終わるまで進めて、描き直しの settle も呼ぶ（待ちのあとの落ち着いた形）。
const afterHold = (e: Env) => {
  run(e, MOTION_IDLE_MS + 1)
  e.kv.settle()
}
// 隠れていた枠が出る（ResizeObserver が settle を呼ぶ）。
const afterShow = (e: Env) => {
  if (e.fake.isHidden()) {
    e.fake.show()
  }
  e.kv.settle()
}

const stay = (extra: X = {}): Cell => ({ now: { w: 0, ...extra } })
const centered12 = (e: Env) => expect(Math.abs(center(e, 12))).toBeLessThan(1)
const topAligned12 = (e: Env) => expect(Math.abs(e.fake.topOf(row(e, 12)))).toBeLessThan(1)
const BOTTOM_AUTO: Pend = { kind: 'bottom', cause: 'auto' }
const ROW30_PRESS: Pend = { kind: 'row', id: 30, cause: 'press' }

// 状態 × 出来事の全マス。1 マス 1 本。起こりえないマスは todo に理由を書く。
const TABLE: Record<StateName, Record<EventName, Cell>> = {
  // ---------------- ついていく ----------------
  follow: {
    below: stay({ follow: true, fb: 0, hold: false, pend: null, ver: false }),
    above: stay({ follow: true, fb: 0, ver: false }),
    partGrows: stay({ follow: true, fb: 0 }),
    append: stay({ follow: true, fb: 0 }),
    foreign: { now: { follow: false, hold: true, w: 0, fb: 300, ver: true } },
    human: { now: { follow: false, hold: true, w: 0, fb: 300, ver: true } },
    echo: stay({ follow: true, hold: false, fb: 0 }),
    inputOnly: { now: { follow: true, hold: true, w: 0, ver: false }, later: { hold: false }, laterDo: (e) => run(e, INPUT_HOLD_MS + 1) },
    hide: stay({ follow: true, hold: false }),
    show: stay({ follow: true, shown: 0, fb: 0 }),
    folPress: { now: { follow: true, fb: 0, pend: null, hold: false } },
    folAuto: { now: { follow: true, fb: 0, pend: null, hold: false } },
    rowPress: { now: { follow: false, pend: null, hold: false, w: 'some', extra: centered12 } },
    rowAuto: { now: { follow: false, pend: null, hold: false, w: 'some', extra: topAligned12 } },
    ownAct: stay({ follow: true, hold: false }),
    timerEarly: stay({ follow: true }),
    timerLate: stay({ follow: true }),
    idle: stay({ follow: true, ver: false }),
    draw30: stay({ follow: true, fb: 0 }),
  },
  // ---------------- 覚えている（部品あり・止まっている） ----------------
  mem: {
    below: { now: { follow: false, hold: false, w: 1, keep: true, pend: null } },
    above: { now: { follow: false, w: 0, keep: true } },
    partGrows: { now: { follow: false, w: 1, keep: true } },
    append: { now: { follow: false, w: 1, keep: true } },
    foreign: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    human: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    echo: { now: { follow: false, hold: false, w: 1, keep: true } },
    inputOnly: { now: { follow: false, hold: true, w: 0 }, later: { hold: false }, laterDo: (e) => run(e, INPUT_HOLD_MS + 1) },
    hide: stay({ follow: false, hold: false }),
    show: stay({ follow: false, keep: true, shown: 0 }),
    folPress: { now: { follow: true, fb: 0, pend: null, ver: true } },
    folAuto: { now: { follow: true, fb: 0, pend: null, ver: true } },
    rowPress: { now: { follow: false, pend: null, hold: false, w: 'some', extra: centered12 } },
    rowAuto: { now: { follow: false, pend: null, fb: 730 } },
    ownAct: stay({ follow: false, keep: true, hold: false }),
    timerEarly: stay({ follow: false, keep: true }),
    timerLate: stay({ follow: false, keep: true }),
    idle: stay({ follow: false, keep: true, ver: false }),
    draw30: { now: { follow: false, w: 1, keep: true } },
  },
  // ---------------- 待ちの間（人が動かした直後。見ている部品は行 8） ----------------
  hold: {
    below: { now: { follow: false, hold: true, w: 0, pend: null }, later: { hold: false, follow: false, pend: null } },
    above: { now: { follow: false, hold: true, w: 0 }, later: { hold: false } },
    partGrows: { now: { follow: false, hold: true, w: 0 }, later: { hold: false } },
    append: { now: { follow: false, hold: true, w: 0 }, later: { hold: false } },
    foreign: { now: { follow: false, hold: true, w: 0, fb: 300 }, later: { hold: false, follow: false } },
    human: { now: { follow: false, hold: true, w: 0, fb: 300 }, later: { hold: false, follow: false } },
    echo: { todo: '待っている間は K5 が書かない（N22）ので、自分の書き込みの scroll の出来事は来ない。待ちの直前の書き込みの遅れた出来事は、下の「書いた直後に人が動かした」で見る' },
    inputOnly: { now: { follow: false, hold: true, w: 0 } },
    hide: {
      now: { follow: false, hold: false, w: 0, extra: (e) => expect(e.clock.count(), '隠れたらタイマーを止める').toBe(0) },
    },
    show: stay({ follow: false, hold: true }),
    folPress: { now: { follow: true, fb: 0, hold: false, pend: null } },
    folAuto: { now: { follow: false, hold: true, w: 0, pend: BOTTOM_AUTO }, later: { follow: true, pend: null, fb: 0, hold: false } },
    rowPress: { now: { follow: false, hold: false, pend: null, w: 'some', extra: centered12 } },
    rowAuto: {
      now: { follow: false, hold: true, w: 0, pend: { kind: 'row', id: 12, how: 'nearest', cause: 'auto' } },
      later: { pend: null, hold: false, follow: false },
    },
    ownAct: stay({ follow: false, hold: false, pend: null, extra: (e) => expect(e.clock.count()).toBe(0) }),
    timerEarly: stay({ follow: false, hold: true, extra: (e) => expect(e.clock.count(), '早く鳴ったら置き直す').toBe(1) }),
    timerLate: stay({ follow: false, hold: false }),
    idle: stay({ follow: false, hold: true }),
    draw30: { now: { follow: false, hold: true, w: 0 }, later: { hold: false } },
  },
  // ---------------- 覚えている（保つ行＝移った先。行 12 が窓の真ん中） ----------------
  kept: {
    below: { now: { follow: false, w: 1, keep: true } },
    above: { now: { follow: false, w: 0, keep: true } },
    partGrows: { now: { follow: false, w: 1, keep: true } },
    append: { now: { follow: false, w: 1, keep: true } },
    foreign: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    human: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    echo: { now: { follow: false, hold: false, w: 1, keep: true } },
    inputOnly: { now: { follow: false, hold: true, w: 0, keep: true }, later: { hold: false }, laterDo: (e) => run(e, INPUT_HOLD_MS + 1) },
    hide: stay({ follow: false, hold: false }),
    show: stay({ follow: false, keep: true, shown: 0 }),
    folPress: { now: { follow: true, fb: 0, pend: null } },
    folAuto: { now: { follow: true, fb: 0, pend: null } },
    rowPress: { now: { follow: false, pend: null, hold: false, extra: centered12 } },
    rowAuto: { now: { follow: false, pend: null, hold: false, fb: 600 } },
    ownAct: stay({ follow: false, keep: true }),
    timerEarly: stay({ follow: false, keep: true }),
    timerLate: stay({ follow: false, keep: true }),
    idle: stay({ follow: false, keep: true, ver: false }),
    draw30: { now: { follow: false, w: 1, keep: true } },
  },
  // ---------------- 頼み {row 30, press}（今の一覧にあるが DOM にまだない）。ついていくの上に乗っている ----------------
  rowPend: {
    below: stay({ follow: true, pend: ROW30_PRESS }),
    above: stay({ follow: true, pend: ROW30_PRESS }),
    partGrows: stay({ follow: true, pend: ROW30_PRESS }),
    append: stay({ follow: true, pend: ROW30_PRESS }),
    foreign: { now: { follow: false, hold: true, w: 0, pend: ROW30_PRESS } },
    human: { now: { follow: false, hold: true, w: 0, pend: null } },
    echo: stay({ pend: ROW30_PRESS }),
    inputOnly: { now: { hold: true, w: 0, pend: ROW30_PRESS } },
    hide: stay({ hold: false, pend: ROW30_PRESS }),
    show: stay({ pend: ROW30_PRESS }),
    folPress: { now: { follow: true, pend: null, fb: 0 } },
    folAuto: { now: { pend: ROW30_PRESS } },
    rowPress: { now: { follow: false, pend: null, w: 'some', extra: centered12 } },
    rowAuto: { now: { pend: ROW30_PRESS } },
    ownAct: stay({ hold: false, pend: ROW30_PRESS }),
    timerEarly: stay({ pend: ROW30_PRESS }),
    timerLate: stay({ pend: ROW30_PRESS }),
    idle: stay({ pend: ROW30_PRESS, ver: false }),
    draw30: {
      now: {
        follow: false,
        pend: null,
        hold: false,
        w: 'some',
        extra: (e) => expect(Math.abs(center(e, 30))).toBeLessThan(1),
      },
    },
  },
  // ---------------- 頼み {bottom, auto}（待ちの間に頼んだ） ----------------
  botPend: {
    below: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0, hold: false } },
    above: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
    partGrows: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
    append: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
    foreign: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
    human: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
    echo: { todo: '待ちの間は書かない（N22）ので自分の書き込みの scroll の出来事は来ない' },
    inputOnly: { now: { hold: true, w: 0, pend: BOTTOM_AUTO } },
    hide: {
      now: { hold: false, w: 0, pend: BOTTOM_AUTO },
      later: { follow: true, pend: null, fb: 0 },
      laterDo: afterShow,
    },
    show: stay({ hold: true, pend: BOTTOM_AUTO }),
    folPress: { now: { follow: true, pend: null, hold: false, fb: 0 } },
    folAuto: { now: { hold: true, w: 0, pend: BOTTOM_AUTO } },
    rowPress: { now: { follow: false, pend: null, hold: false, w: 'some', extra: centered12 }, later: { pend: null, follow: false } },
    rowAuto: {
      now: { hold: true, w: 0, pend: { kind: 'row', id: 12, how: 'nearest', cause: 'auto' } },
      later: { pend: null, follow: false, hold: false },
    },
    ownAct: stay({ follow: false, hold: false, pend: null }),
    timerEarly: stay({ hold: true, pend: BOTTOM_AUTO }),
    timerLate: { now: { hold: false, pend: null, follow: true, fb: 0 } },
    idle: stay({ hold: true, pend: BOTTOM_AUTO }),
    draw30: { now: { hold: true, w: 0, pend: BOTTOM_AUTO }, later: { pend: null, follow: true, fb: 0 } },
  },
  // ---------------- 隠れている（覚えている：行 8 の −70 を覚えて、枠が隠れた） ----------------
  hidMem: {
    below: { now: { follow: false, w: 0, pend: null, hold: false }, later: { follow: false, keep: true, shown: 1 }, laterDo: afterShow },
    above: { now: { follow: false, w: 0 }, later: { follow: false, keep: true, shown: 1 }, laterDo: afterShow },
    partGrows: { now: { follow: false, w: 0 }, later: { follow: false, keep: true, shown: 1 }, laterDo: afterShow },
    append: { now: { follow: false, w: 0 }, later: { follow: false, keep: true, shown: 1 }, laterDo: afterShow },
    foreign: { now: { follow: false, hold: false, w: 0, pend: null } },
    human: { todo: '隠れた枠（display:none）には、ホイール・指・キーの入力が届かない' },
    echo: { todo: '隠れている間は書かず（手順 1）、書いても効かないので、自分の書き込みの scroll の出来事は来ない（N33）' },
    inputOnly: { todo: '隠れた枠には入力の出来事が届かない' },
    hide: stay({ follow: false, hold: false }),
    show: { now: { follow: false, keep: true, shown: 1, w: 'some', fb: 730 } },
    folPress: { now: { follow: true, pend: null }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    folAuto: { now: { follow: true, pend: null }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    rowPress: { now: { pend: { kind: 'row', id: 12, how: 'center', cause: 'press' } }, later: { pend: null, follow: false, extra: centered12 }, laterDo: afterShow },
    rowAuto: { now: { pend: { kind: 'row', id: 12, how: 'nearest', cause: 'auto' } }, later: { pend: null, follow: false }, laterDo: afterShow },
    ownAct: stay({ follow: false }),
    timerEarly: stay({ follow: false }),
    timerLate: stay({ follow: false }),
    idle: stay({ follow: false, ver: false }),
    draw30: { now: { follow: false, w: 0 }, later: { follow: false, keep: true }, laterDo: afterShow },
  },
  // ---------------- 隠れている（ついていく） ----------------
  hidFol: {
    below: { now: { follow: true, w: 0 }, later: { follow: true, fb: 0, shown: 1 }, laterDo: afterShow },
    above: { now: { follow: true, w: 0 }, later: { follow: true, fb: 0, shown: 1 }, laterDo: afterShow },
    partGrows: { now: { follow: true, w: 0 }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    append: { now: { follow: true, w: 0 }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    foreign: { now: { follow: true, hold: false, w: 0 } },
    human: { todo: '隠れた枠には入力が届かない' },
    echo: { todo: '隠れている間は書かないので、自分の書き込みの scroll の出来事は来ない（N33）' },
    inputOnly: { todo: '隠れた枠には入力が届かない' },
    hide: stay({ follow: true }),
    show: { now: { follow: true, fb: 0, shown: 1 } },
    folPress: { now: { follow: true, pend: null }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    folAuto: { now: { follow: true, pend: null }, later: { follow: true, fb: 0 }, laterDo: afterShow },
    rowPress: { now: { pend: { kind: 'row', id: 12, cause: 'press' } }, later: { pend: null, follow: false }, laterDo: afterShow },
    rowAuto: { now: { pend: { kind: 'row', id: 12, cause: 'auto' } }, later: { pend: null, follow: false }, laterDo: afterShow },
    ownAct: stay({ follow: true }),
    timerEarly: stay({ follow: true }),
    timerLate: stay({ follow: true }),
    idle: stay({ follow: true, ver: false }),
    draw30: { now: { follow: true, w: 0 }, later: { follow: true, fb: 0 }, laterDo: afterShow },
  },
  // ---------------- 覚えている（部品なし：行が 1 つもない） ----------------
  memNone: {
    below: { todo: '行がないので、伸びる行がない' },
    above: { todo: '行がないので、伸びる行がない' },
    partGrows: { todo: '部品がないので、伸びる部品がない' },
    append: { now: { follow: false, pend: null } },
    foreign: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    human: { now: { follow: false, hold: true, w: 0, fb: 300 } },
    echo: { todo: '行がなく、保つ書き込みが起きないので、自分の書き込みの scroll の出来事は来ない' },
    inputOnly: { now: { follow: false, hold: true, w: 0 } },
    hide: stay({ follow: false }),
    show: stay({ follow: false, shown: 0 }),
    folPress: { now: { follow: true, fb: 0, pend: null } },
    folAuto: { now: { follow: true, fb: 0, pend: null } },
    // 行 12 は今の一覧にない（ready-none）ので、頼みは {bottom} に置きかわって一番下へ（K6）。
    rowPress: { now: { follow: true, fb: 0, pend: null } },
    rowAuto: { now: { follow: true, fb: 0, pend: null } },
    ownAct: stay({ follow: false }),
    timerEarly: stay({ follow: false }),
    timerLate: stay({ follow: false }),
    idle: stay({ follow: false, ver: false }),
    draw30: { now: { follow: false, pend: null } },
  },
}

function check(e: Env, x: X, label: string): void {
  if (x.follow !== undefined) {
    expect(e.kv.following(), `${label}：following()`).toBe(x.follow)
  }
  if (x.hold !== undefined) {
    expect(e.kv.inHold(), `${label}：inHold()`).toBe(x.hold)
  }
  if (x.pend !== undefined) {
    if (x.pend === null) {
      expect(e.kv.pending(), `${label}：pending()`).toBeNull()
    } else {
      expect(e.kv.pending(), `${label}：pending()`).toMatchObject(x.pend)
    }
  }
  if (x.w !== undefined) {
    if (x.w === 'some') {
      expect(e.fake.writes.length, `${label}：書き込みの本数（1 本以上）`).toBeGreaterThan(0)
    } else {
      expect(e.fake.writes.length, `${label}：書き込みの本数。記録 ${JSON.stringify(e.fake.writes)}`).toBe(x.w)
    }
  }
  if (x.keep === true) {
    expect(e.part, '準備：見ている部品がある').not.toBeNull()
    expect(Math.abs(e.fake.topOf(e.part!) - e.part0), `${label}：見ていた部品の位置のずれ（N4）`).toBeLessThan(1)
  }
  if (x.fb !== undefined) {
    expect(Math.abs(e.fake.fromBottom() - x.fb), `${label}：一番下からの距離 ${e.fake.fromBottom()}（期待 ${x.fb}）`).toBeLessThanOrEqual(1)
  }
  if (x.ver !== undefined) {
    expect(e.versions > 0, `${label}：描き直しの頼み（onVersion）`).toBe(x.ver)
  }
  if (x.shown !== undefined) {
    expect(e.shown, `${label}：onShown の回数`).toBe(x.shown)
  }
  x.extra?.(e)
}

describe('1. 状態 × 出来事の表（全マス。1 マス 1 本）', () => {
  it('表に空きがない：9 状態 × 19 出来事のすべてのマスが、期待か todo の理由で埋まっている', () => {
    for (const s of Object.keys(STATES) as StateName[]) {
      for (const ev of Object.keys(EVENTS) as EventName[]) {
        expect(TABLE[s][ev], `${s} × ${ev}`).toBeDefined()
      }
    }
  })

  for (const s of Object.keys(STATES) as StateName[]) {
    describe(`状態：${s}`, () => {
      for (const ev of Object.keys(EVENTS) as EventName[]) {
        const cell = TABLE[s][ev]
        const name = `${s} × ${ev}`
        if ('todo' in cell) {
          it.todo(`${name}（起こりえない：${cell.todo}）`)
          continue
        }
        it(name, () => {
          const e = STATES[s]()
          EVENTS[ev](e)
          check(e, cell.now, `${name}（直後）`)
          if (cell.later !== undefined) {
            ;(cell.laterDo ?? afterHold)(e)
            check(e, cell.later, `${name}（待ちのあと）`)
          }
        })
      }
    })
  }
})

// ---- 2. くり返し：出来事を乱数で混ぜ、毎回 不変条件を確かめる ----

// 種を固定した乱数（mulberry32）。
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Op = { name: string; do: (e: Env, r: () => number) => void; content?: boolean; own?: boolean }

function randomRow(e: Env, r: () => number): HTMLElement | null {
  const ids = Array.from(e.fake.rows.keys()).filter((id) => e.fake.rows.get(id)?.isConnected)
  return ids.length === 0 ? null : (e.fake.rows.get(ids[Math.floor(r() * ids.length)]) ?? null)
}

const OPS: Op[] = [
  { name: 'human', do: (e, r) => human(e, Math.floor(r() * 1800), r() < 0.5 ? -100 : 100) },
  { name: 'foreign', do: (e, r) => foreign(e, Math.floor(r() * 1800)) },
  { name: 'humanNearBottom', do: (e, r) => human(e, r() * 3) },
  {
    name: 'inputOnly',
    do: (e, r) => {
      const k = Math.floor(r() * 5)
      if (k === 0) wheel(e, r() < 0.5 ? 100 : -100)
      else if (k === 1) touch(e, 'touchstart')
      else if (k === 2) key(e, 'PageUp')
      else if (k === 3) pointer(e, 'pointerdown', { pointerType: 'touch' })
      else pointer(e, 'pointermove', { buttons: 1 })
    },
  },
  {
    name: 'growOrShrink',
    content: true,
    do: (e, r) => {
      const el = randomRow(e, r)
      if (el !== null) {
        e.fake.setHeight(el, Math.max(60, hOf(el) + Math.floor((r() - 0.5) * 160)))
        e.kv.settle()
      }
    },
  },
  {
    name: 'append',
    content: true,
    do: (e) => {
      e.fake.addRow(1000 + e.fake.body.children.length, 60 + (e.fake.body.children.length % 3) * 40)
      e.kv.settle()
    },
  },
  {
    name: 'prepend',
    content: true,
    do: (e) => {
      e.fake.addRow(-1 - e.fake.body.children.length, 80, 'top')
      e.kv.settle()
    },
  },
  { name: 'folPress', own: true, do: (e) => e.kv.followBottom('press') },
  { name: 'folAuto', do: (e) => e.kv.followBottom('auto') },
  {
    name: 'rowPress',
    own: true,
    do: (e, r) => {
      const id = 1 + Math.floor(r() * 25)
      e.kv.keepRow(id, r() < 0.5 ? 'center' : 'nearest', 'press')
      e.kv.settle()
    },
  },
  {
    name: 'rowAuto',
    do: (e, r) => {
      const id = 1 + Math.floor(r() * 25)
      e.kv.keepRow(id, r() < 0.5 ? 'center' : 'nearest', 'auto')
      e.kv.settle()
    },
  },
  { name: 'ownAction', own: true, do: (e) => e.kv.ownAction() },
  // 編集を開く・やめる：行の高さが大きく変わった直後に、その行を見せる（L-107）。出した行は、必ず見えている。
  {
    name: 'reveal',
    own: true,
    do: (e, r) => {
      const el = randomRow(e, r)
      if (el !== null) {
        e.fake.setHeight(el, [60, 300, 900][Math.floor(r() * 3)])
        e.fake.clamp()
        e.kv.reveal(el)
        if (!e.fake.isHidden()) {
          expectSeen(e, el, 'reveal のあと')
        }
      }
    },
  },
  {
    name: 'hideShow',
    do: (e, r) => {
      if (e.fake.isHidden()) {
        e.fake.show()
        if (r() < 0.5) e.fake.flushScroll()
        e.kv.settle()
        e.fake.flushScroll()
      } else {
        e.fake.hide()
        if (r() < 0.5) e.fake.flushScroll()
        e.kv.settle()
      }
    },
  },
  { name: 'advance', do: (e, r) => e.clock.advance(Math.floor(r() * 600)) },
  { name: 'advanceLate', do: (e, r) => e.clock.advanceLate(Math.floor(r() * 900)) },
  { name: 'fireEarly', do: (e) => void e.clock.fireEarly() },
  { name: 'settle', do: (e) => e.kv.settle() },
  { name: 'echo', do: (e) => void e.fake.flushScroll() },
  // 行 21〜25 は「今の一覧にあるが DOM にまだない」から、あとで描かれる。
  {
    name: 'drawLate',
    content: true,
    do: (e, r) => {
      const id = 21 + Math.floor(r() * 5)
      if (e.fake.rowEl(id) === null) {
        e.fake.addRow(id, 100)
      }
      e.kv.settle()
    },
  },
]

// 見せた行が見えている：枠に収まる行は全部、収まらない行は一部（上か下の端が枠の中か、枠いっぱい）。
function expectSeen(e: Env, el: HTMLElement, tag: string): void {
  const top = e.fake.topOf(el)
  const bottom = top + hOf(el)
  const c = e.fake.frame.clientHeight
  if (hOf(el) <= c) {
    expect(top, `${tag}：上の端が枠の中`).toBeGreaterThan(-1)
    expect(bottom, `${tag}：下の端が枠の中`).toBeLessThan(c + 1)
  } else {
    expect(Math.min(bottom, c) - Math.max(top, 0), `${tag}：枠いっぱいに見える`).toBeGreaterThan(c - 1)
  }
}

function scenario(seed: number, steps: number): void {
  const r = rng(seed)
  const e = makeEnv()
  // 21〜25 は一覧にはあるが DOM にない／26 以降は一覧にない／27 は読み込み中。
  for (let id = 21; id <= 25; id += 1) e.hasMap.set(id, 'ready-has')
  e.hasMap.set(27, 'not-ready')
  // 見ている部品を覚えておく（人が動かした直後に選ばれたもの。N4 の確かめ用）。
  let modelPart: HTMLElement | null = null
  let modelTop = 0

  for (let i = 0; i < steps; i += 1) {
    const op = OPS[Math.floor(r() * OPS.length)]
    const holdBefore = e.kv.inHold()
    const writesBefore = e.fake.writes.length
    const stableBefore = !holdBefore && !e.kv.following() && e.kv.pending() === null && !e.fake.isHidden() && e.fake.fromTop() > 400
    const tag = `seed ${seed} step ${i} ${op.name}`

    op.do(e, r)
    // ブラウザーは、中身が縮んで範囲の外へ出た scrollTop を寄せ、まとめて scroll の出来事を 1 つ出す。
    const clamped = e.fake.clamp()
    e.fake.flushScroll()

    // 見ている部品を覚える：人が動かした直後（待ちの間）に、枠の上の端をまたぐ部品。それ以外の出来事で、モデルは捨てる。
    if ((op.name === 'human' || op.name === 'foreign') && !e.kv.following() && !e.fake.isHidden() && !clamped) {
      modelPart = pickPart(e.fake.frame, e.fake.body) as HTMLElement | null
      modelTop = modelPart === null ? 0 : e.fake.topOf(modelPart)
    } else if (op.name !== 'growOrShrink' && op.name !== 'append' && op.name !== 'prepend' && op.name !== 'settle' && op.name !== 'echo' && op.name !== 'advance' && op.name !== 'fireEarly' && op.name !== 'drawLate') {
      modelPart = null
    }

    // N22：待っている間（前も後も）は書かない。待ちを解く入口（own）と、待ちが終わった回は書いてよい。
    if (holdBefore && e.kv.inHold() && !op.own) {
      expect(e.fake.writes.length, `${tag}：N22 待っている間に書いた`).toBe(writesBefore)
    }
    // N4：止まっていて覚えている間の中身の変化のあとも、見ていた部品は同じ高さ（クランプ・部品が消えた回は除く）。
    if (op.content === true && stableBefore && modelPart !== null && !clamped && !e.kv.inHold() && modelPart.isConnected && !e.fake.isHidden()) {
      expect(Math.abs(e.fake.topOf(modelPart) - modelTop), `${tag}：N4 部品がずれた`).toBeLessThan(1)
    }
    if (op.content !== true || !stableBefore) {
      if (modelPart !== null && modelPart.isConnected && !e.kv.inHold() && !e.fake.isHidden()) {
        modelTop = e.fake.topOf(modelPart)
      }
    }
    // N33・N2：人が動かして 5px 以上離れたら、どの道筋でも「ついていく」でない（自分の書き込みの印の取りちがいがない）。
    if (op.name === 'human' && e.fake.fromBottom() >= 5 && !e.fake.isHidden() && !clamped) {
      expect(e.kv.following(), `${tag}：N2・N33 人が上へ動かしたのに「ついていく」`).toBe(false)
    }
    // N1：「ついていく」で枠が見えていて途中を出していないなら、一番下が見えている（2px 以内）。
    if (e.kv.following() && !e.fake.isHidden() && !e.middle && e.kv.pending() === null) {
      expect(e.fake.fromBottom(), `${tag}：N1 一番下が見えていない`).toBeLessThanOrEqual(2.5)
    }
    // N6：描き直しの settle（ResizeObserver）を 1 回呼んだあと、もう 1 回呼んでも書かない（連鎖しない）。
    e.kv.settle()
    e.fake.flushScroll()
    const w1 = e.fake.writes.length
    e.kv.settle()
    expect(e.fake.writes.length, `${tag}：N6 settle をもう 1 回呼んだら書いた`).toBe(w1)
    e.fake.flushScroll()
  }

  // 落ち着かせる：枠を出し、全部の行を描き、十分な時間を進める。
  if (e.fake.isHidden()) {
    e.fake.show()
    e.kv.settle()
  }
  for (let id = 21; id <= 25; id += 1) {
    if (e.fake.rowEl(id) === null) e.fake.addRow(id, 100)
  }
  e.hasMap.set(27, 'ready-none')
  e.clock.advance(5000)
  e.kv.settle()
  e.fake.flushScroll()
  e.clock.advance(5000)
  // N24：待ちは必ず終わる（時間が来れば、タイマーも待ちも残らない）。
  expect(e.kv.inHold(), `seed ${seed}：N24 待ちが終わらない`).toBe(false)
  expect(e.clock.count(), `seed ${seed}：N24 タイマーが残った`).toBe(0)
  // N26：頼みに出口がある。全部描かれて落ち着いたら、頼みは残らない。
  expect(e.kv.pending(), `seed ${seed}：N26 頼みが残った`).toBeNull()
}

describe('2. 不変条件のくり返し（乱数 200 回 × 種 10 個。N1・N2・N4・N6・N22・N24・N26・N33）', () => {
  for (const seed of [1, 2, 3, 7, 11, 42, 101, 2024, 31415, 99999]) {
    it(`種 ${seed}`, () => {
      scenario(seed, 200)
    })
  }
})

// ---- 3. 境目 ----

describe('3. 境目', () => {
  describe('一番下からの距離（AT_BOTTOM_PX＝2。Q-489 イ）', () => {
    it.each([
      [0, true],
      [1, true],
      [2, true],
      [2.5, false],
      [3, false],
      [39, false],
      [40, false],
      [41, false],
    ])('覚えている人が %s px まで戻る → ついていく %s', (d, expected) => {
      const e = sMem()
      human(e, d, 100)
      expect(e.kv.following()).toBe(expected)
    })

    it('途中を出している間は、一番下まで戻っても「ついていく」にならない（isMiddle）', () => {
      const e = sMem()
      e.middle = true
      human(e, 0, 100)
      expect(e.kv.following()).toBe(false)
    })

    it('ついていく人が 2px だけ離れても何も変わらない（隠し始めない・描き直しも頼まない）／2.5px で変わる', () => {
      const e = sFollow()
      human(e, 2)
      expect(e.kv.following()).toBe(true)
      expect(e.versions).toBe(0)
      const e2 = sFollow()
      human(e2, 2.5)
      expect(e2.kv.following()).toBe(false)
      expect(e2.versions).toBeGreaterThan(0)
    })
  })

  describe('MOTION_IDLE_MS（400）：自分でない scroll から', () => {
    it.each([
      [399, true],
      [400, false],
      [401, false],
    ])('scroll から %sms たったとき、待ち %s', (ms, holding) => {
      const e = sMem()
      foreign(e, 300)
      expect(e.kv.inHold()).toBe(true)
      run(e, ms)
      expect(e.kv.inHold()).toBe(holding)
    })

    it('scroll が続けば、そのたびに 400ms 先へ延びる（ホイールの途中）', () => {
      const e = sMem()
      foreign(e, 300)
      run(e, 300)
      foreign(e, 250)
      run(e, 300)
      expect(e.kv.inHold()).toBe(true)
      run(e, 101)
      expect(e.kv.inHold()).toBe(false)
    })
  })

  describe('INPUT_HOLD_MS（100）：スクロールを起こす入力のあと、scroll がまだ来ない間', () => {
    it.each([
      [99, true],
      [100, false],
      [101, false],
    ])('wheel から %sms たったとき（scroll は来ない）、待ち %s', (ms, holding) => {
      const e = sMem()
      wheel(e)
      expect(e.kv.inHold()).toBe(true)
      run(e, ms)
      expect(e.kv.inHold()).toBe(holding)
    })

    it('入力で待ちを早く終わらせない：scroll のあとの 400ms の待ちの間に wheel が来ても、元の終わりまで待つ（N27b）', () => {
      const e = sMem()
      foreign(e, 300)
      run(e, 200)
      wheel(e)
      run(e, 199)
      expect(e.kv.inHold()).toBe(true)
      run(e, 2)
      expect(e.kv.inHold()).toBe(false)
    })

    it('指を置いただけ（touchstart・枠の中のボタンの pointerdown）・動かないクリックは待たない（N27）', () => {
      const e = sMem()
      touch(e, 'touchstart')
      pointer(e, 'pointerdown', { pointerType: 'touch' })
      pointer(e, 'pointerdown', { onFrame: false })
      expect(e.kv.inHold()).toBe(false)
    })

    it('待たせる入力：wheel・touchmove・ボタンを押している間の pointermove・スクロールのキー', () => {
      for (const act of [(e: Env) => wheel(e), (e: Env) => touch(e, 'touchmove'), (e: Env) => pointer(e, 'pointermove', { buttons: 1 }), (e: Env) => key(e, 'PageDown'), (e: Env) => key(e, 'ArrowUp')]) {
        const e = sMem()
        act(e)
        expect(e.kv.inHold()).toBe(true)
        e.cleanup()
      }
    })

    it('待たせない入力：ボタンを押していない pointermove・スクロールを起こさないキー（Tab 以外の文字キー）', () => {
      const e = sMem()
      pointer(e, 'pointermove', { buttons: 0 })
      key(e, 'a')
      expect(e.kv.inHold()).toBe(false)
    })
  })

  describe('Q-523：端にちょうど止まった scroll は、人の入力のすぐあとでもクランプと読む', () => {
    // 一番上の端までの scroll：入力のない scroll が端にちょうど止まり、scrollHeight が rec より小さい形（中身が縮んで寄せられた）を作る。
    function clampScene(inputAgoMs: number): Env {
      const e = makeEnv({ rows: [{ id: 1, spec: 400 }, ...uniformRows(20, 100).slice(1)] })
      human(e, 1550)
      run(e, MOTION_IDLE_MS + 1)
      // 入力から inputAgoMs たった時に、縮み → 端へ寄せられた scroll が来る形にするため、もう一度入力をして、その分だけ待つ。
      wheel(e)
      run(e, inputAgoMs)
      shrinkBelow(e)
      return e
    }

    it('入力の 999ms あと：クランプとみなす（待ちを延ばさない。Q-523）', () => {
      const e = clampScene(999)
      e.fake.clamp()
      e.fake.flushScroll()
      expect(e.kv.inHold()).toBe(false)
    })

    it('入力の 1001ms あと：クランプとみなす（待ちを延ばさない）', () => {
      const e = clampScene(1001)
      e.fake.clamp()
      e.fake.flushScroll()
      expect(e.kv.inHold()).toBe(false)
    })

  })

  describe('MIN_FIX_PX（1）：戻す差が 1 未満なら書かない', () => {
    it.each([
      [MIN_FIX_PX - 0.01, 0],
      [1, 1],
      [1.01, 1],
    ])('見ている所より下の行が %spx 伸びた → 書き込み %s 本', (grow, writes) => {
      const e = sMem()
      e.fake.setHeight(row(e, 15), 100 + grow)
      e.kv.settle()
      expect(e.fake.writes.length).toBe(writes)
    })

    it('0.99px の差を何回くり返しても、たまらずに、そのうち 1 回で戻す（N4：何回続いてもたまらない）', () => {
      const e = sMem()
      let total = 0
      for (let i = 0; i < 5; i += 1) {
        total += 0.99
        e.fake.setHeight(row(e, 15), 100 + total)
        e.kv.settle()
      }
      // 5 回で 4.95px ずれうる所を、1px ごとに戻す（部品の位置のずれは 1px 未満のまま）。
      expect(Math.abs(e.fake.topOf(row(e, 8)) - e.part0)).toBeLessThan(1)
    })

    it('Firefox の整数の丸め（scrollTop が整数）でも、戻しきれない 0.5px の差で書き込みがくり返されない（N6）', () => {
      const e = makeEnv({ intScroll: true })
      human(e, 730)
      run(e, MOTION_IDLE_MS + 1)
      e.fake.clearRecords()
      e.fake.setHeight(row(e, 15), 100.5)
      e.kv.settle()
      e.kv.settle()
      e.kv.settle()
      expect(e.fake.writes.length).toBeLessThanOrEqual(1)
    })
  })

  describe('TIMER_MIN_MS（4）：早く鳴ったタイマーの置き直しの下限', () => {
    it.each([
      [3, 4],
      [4, 4],
      [5, 5],
    ])('待ちの終わりまで残り %sms で鳴ったら、%sms 後に置き直す', (remaining, expectedMs) => {
      const e = sMem()
      foreign(e, 300)
      e.clock.tick(MOTION_IDLE_MS - remaining)
      expect(e.clock.fireEarly()).toBe(true)
      expect(e.kv.inHold()).toBe(true)
      expect(e.clock.armed.at(-1)).toBe(expectedMs)
      expect(e.clock.armed.at(-1)).toBeGreaterThanOrEqual(TIMER_MIN_MS)
    })
  })

  it('タイマーが遅れて鳴っても（背景のタブ）、必ず待ちが終わる（N24）', () => {
    const e = sMem()
    foreign(e, 300)
    e.clock.advanceLate(60_000)
    expect(e.kv.inHold()).toBe(false)
    expect(e.clock.count()).toBe(0)
  })

  it('時間が過ぎて位置も動いていない：settle の手順 0 でも待ちが終わる（タイマーが鳴る前でも）', () => {
    const e = sMem()
    foreign(e, 300)
    e.clock.tick(MOTION_IDLE_MS + 5)
    e.kv.settle()
    expect(e.kv.inHold()).toBe(false)
  })

  it('時間が過ぎていても scrollTop が最後に知っている位置とちがう（scroll の出来事が遅れているだけ）なら、人の scroll として延ばす', () => {
    const e = sMem()
    foreign(e, 300)
    e.clock.tick(MOTION_IDLE_MS + 5)
    // scroll の出来事が来る前に位置だけ動いている。
    e.fake.userScrollTo(250)
    e.kv.settle()
    expect(e.kv.inHold()).toBe(true)
    e.fake.flushScroll()
    run(e, MOTION_IDLE_MS + 1)
    expect(e.kv.inHold()).toBe(false)
  })
})

// ---- 4. 直しの一覧（fixlist-v25）の番号ごと・Q-489 ----

describe('4. fixlist の番号ごと', () => {
  describe('5：ownAction は待ちを解き、auto の頼みも捨てる（press の頼みは残す）', () => {
    it('待ちを解く：書かない・タイマーも止める', () => {
      const e = sHold()
      e.kv.ownAction()
      expect(e.kv.inHold()).toBe(false)
      expect(e.fake.writes).toEqual([])
      expect(e.clock.count()).toBe(0)
    })

    it('{bottom, auto} の頼みは捨てる：待ちが終わっても一番下へ引かれない（最中に resync の頼みが待っていて nearest を押した直後に引かれる形）', () => {
      const e = sBotPend()
      e.kv.ownAction()
      expect(e.kv.pending()).toBeNull()
      run(e, MOTION_IDLE_MS + 1)
      e.kv.settle()
      expect(e.kv.following()).toBe(false)
      expect(e.fake.fromBottom()).toBeGreaterThan(100)
    })

    it('{row, auto} の頼みも捨てる', () => {
      const e = sHold()
      e.kv.keepRow(12, 'nearest', 'auto')
      expect(e.kv.pending()).toMatchObject({ kind: 'row', cause: 'auto' })
      e.kv.ownAction()
      expect(e.kv.pending()).toBeNull()
    })

    it('press の頼みは残す（{row 30, press}）', () => {
      const e = sRowPend()
      e.kv.ownAction()
      expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 30, cause: 'press' })
    })

    it('press の {bottom} の頼みも残す（待ちの間に {row} が「今の一覧にない」と分かって {bottom, press} になった形）', () => {
      const e = sMem()
      e.hasMap.set(40, 'not-ready')
      e.kv.keepRow(40, 'center', 'press')
      // 頼みが出るまでに人が動かした（newInput なしの scroll）。待ちの間に一覧が ready になって行がない。
      foreign(e, 300)
      e.hasMap.set(40, 'ready-none')
      e.kv.settle()
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom', cause: 'press' })
      e.kv.ownAction()
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom', cause: 'press' })
    })

    it('reveal(el)：ownAction → scrollIntoView(nearest) → noteOwnMove → settle の順。待ちが解け、あとから来る自分の scroll の出来事で待ちを始めない', () => {
      const e = sHold()
      const target = row(e, 14)
      e.kv.reveal(target)
      expect(e.fake.intoView).toHaveLength(1)
      expect(e.fake.intoView[0].arg).toMatchObject({ block: 'nearest' })
      expect(e.fake.intoView[0].el).toBe(target)
      expect(e.kv.inHold()).toBe(false)
      // 行 14（1300〜1400）は窓（770〜1270）の下に出ていたので、下の端にそろう。
      expect(Math.abs(e.fake.topOf(target) + 100 - 500)).toBeLessThan(1)
      e.fake.flushScroll()
      expect(e.kv.inHold(), '自分の scrollIntoView の scroll の出来事を人の動きと読まない').toBe(false)
    })

    it('noteOwnMove：外で呼んだ scrollIntoView のあとに知らせれば、そのあとの scroll の出来事は自分のもの', () => {
      const e = sMem()
      row(e, 14).scrollIntoView({ block: 'nearest' })
      e.kv.noteOwnMove()
      e.fake.flushScroll()
      expect(e.kv.inHold()).toBe(false)
    })
  })

  describe('6：送る・もう一度送るは followBottom(press)（待ちの間でもその場で一番下へ・auto に消されない）', () => {
    it('待ちの間（人が動かした直後）でも、その場で一番下へ書く', () => {
      const e = sHold()
      e.kv.followBottom('press')
      expect(e.kv.inHold()).toBe(false)
      expect(e.kv.following()).toBe(true)
      expect(e.fake.fromBottom()).toBe(0)
      expect(e.kv.pending()).toBeNull()
    })

    it('auto は待ちが終わってから。press に比べて、待ちの間は書かない', () => {
      const e = sHold()
      e.kv.followBottom('auto')
      expect(e.fake.writes).toEqual([])
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom', cause: 'auto' })
      run(e, MOTION_IDLE_MS + 1)
      expect(e.kv.following()).toBe(true)
      expect(e.fake.fromBottom()).toBe(0)
    })

    it('頼みを置いたら必ず描き直しを頼む（onVersion）', () => {
      const e = sHold()
      const before = e.versions
      e.kv.followBottom('auto')
      expect(e.versions).toBeGreaterThan(before)
      const e2 = sFollow()
      e2.kv.keepRow(30, 'center', 'auto')
      expect(e2.versions).toBeGreaterThan(0)
    })

    it('頼みの置きかえ：press は auto に消されない／press は auto を上書きする／同じ種類はあとが勝つ', () => {
      const e = sHold()
      // 行 30・31 は「今の一覧がまだ ready でない」ので、頼みは残る。
      e.hasMap.set(30, 'not-ready')
      e.hasMap.set(31, 'not-ready')
      e.kv.followBottom('auto')
      e.kv.keepRow(30, 'center', 'press')
      expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 30, cause: 'press' })
      e.kv.keepRow(31, 'center', 'auto')
      expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 30, cause: 'press' })
      e.kv.keepRow(31, 'center', 'press')
      expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 31, cause: 'press' })
      const e2 = sHold()
      e2.hasMap.set(30, 'not-ready')
      e2.hasMap.set(31, 'not-ready')
      e2.kv.keepRow(30, 'nearest', 'auto')
      e2.kv.keepRow(31, 'center', 'auto')
      expect(e2.kv.pending()).toMatchObject({ kind: 'row', id: 31, cause: 'auto' })
    })

    it('{bottom, press} は {bottom, auto} に消されない（followBottom(auto) が press の頼みを置きかえない）', () => {
      const e = sMem()
      e.hasMap.set(40, 'not-ready')
      e.kv.keepRow(40, 'center', 'press')
      foreign(e, 300)
      e.hasMap.set(40, 'ready-none')
      e.kv.settle()
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom', cause: 'press' })
      e.kv.followBottom('auto')
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom', cause: 'press' })
    })
  })

  describe('12：「出た」回で「覚えている」なら、先に base ← 今の scrollTop にしてから戻す（隠れて scrollTop が 0 に戻る形で 1500px 失わない）', () => {
    it.each([
      ['scroll の出来事が先に来て、そのあと ResizeObserver', (e: Env) => { e.fake.show(); e.fake.flushScroll(); e.kv.settle() }],
      ['ResizeObserver が先で、scroll の出来事はあとから', (e: Env) => { e.fake.show(); e.kv.settle(); e.fake.flushScroll() }],
      ['scroll の出来事が来ない（位置が 0 のまま変わらない形）', (e: Env) => { e.fake.show(); e.kv.settle() }],
      ['隠れている間に scroll の出来事（位置 0）が 1 回来て、出たあとに ResizeObserver', (e: Env) => { e.fake.flushScroll(); e.fake.show(); e.kv.settle(); e.fake.flushScroll() }],
    ])('覚えている（730px 上・行 8 の −70）→ 隠れる → 出る。%s：730px 上の同じ所へ戻る', (_name, comeBack) => {
      const e = sMem()
      e.fake.hide()
      e.kv.settle()
      resetCounts(e)
      comeBack(e)
      expect(e.kv.following(), '「出た」の scroll を人の動きと読んで「ついていく」に選び直してはいけない').toBe(false)
      expect(e.kv.inHold(), '出た回の scroll で待ちを始めない').toBe(false)
      expect(e.fake.fromBottom()).toBeCloseTo(730, 0)
      expect(e.fake.topOf(row(e, 8))).toBeCloseTo(-70, 0)
      expect(e.shown, 'onShown（既読の確かめ）が呼ばれる').toBeGreaterThanOrEqual(1)
    })

    it('隠れている間に中身が伸びても、出たあとは覚えた部品の高さへ戻る', () => {
      const e = sMem()
      e.fake.hide()
      e.kv.settle()
      e.fake.setHeight(row(e, 15), 300)
      e.fake.setHeight(row(e, 2), 400)
      e.fake.show()
      e.kv.settle()
      expect(e.fake.topOf(row(e, 8))).toBeCloseTo(-70, 0)
    })

    it('ついていく人は、出たら一番下（toBottom）。隠れている間に伸びても', () => {
      const e = sHidFol()
      e.fake.setHeight(row(e, 15), 500)
      e.fake.show()
      e.kv.settle()
      expect(e.kv.following()).toBe(true)
      expect(e.fake.fromBottom()).toBe(0)
      expect(e.shown).toBe(1)
    })

    it('出た回は、人の動きと読まないので待ち（400ms）も始めない／出たあとの人の scroll は、ふつうに人の動き', () => {
      const e = sHidMem()
      e.fake.show()
      e.fake.flushScroll()
      e.kv.settle()
      expect(e.kv.inHold()).toBe(false)
      human(e, 200)
      expect(e.kv.inHold()).toBe(true)
      expect(e.kv.following()).toBe(false)
    })

    it('onShown は「出た」回だけ（隠れていない枠の settle では呼ばない）', () => {
      const e = sMem()
      e.kv.settle()
      e.kv.settle()
      expect(e.shown).toBe(0)
    })

    it('隠れている間（手順 1）：待ちとタイマーは終わり、頼みと rec は残る', () => {
      const e = sHold()
      e.kv.followBottom('auto')
      e.fake.hide()
      e.kv.settle()
      expect(e.kv.inHold()).toBe(false)
      expect(e.clock.count()).toBe(0)
      expect(e.kv.pending()).toMatchObject({ kind: 'bottom' })
    })
  })

  describe('13：位置が最後に知っている位置と同じ scroll の出来事は、何もしない（Firefox は出た時に動いていない scroll が 1 回来る）', () => {
    it('覚えている：位置が同じなら待ちも選び直しも書き込みもない', () => {
      const e = sMem()
      e.kv.onScroll()
      expect(e.kv.inHold()).toBe(false)
      expect(e.fake.writes).toEqual([])
      expect(e.kv.following()).toBe(false)
    })

    it('ついていく：同じ位置の scroll では何も変わらない', () => {
      const e = sFollow()
      e.kv.onScroll()
      expect(e.kv.inHold()).toBe(false)
      expect(e.versions).toBe(0)
    })

    it('出たあとの動いていない scroll（隠れていた印を消したあと）も何もしない', () => {
      const e = sHidMem()
      e.fake.show()
      e.kv.settle()
      resetCounts(e)
      e.kv.onScroll()
      expect(e.kv.inHold()).toBe(false)
      expect(e.fake.writes).toEqual([])
      expect(e.fake.topOf(row(e, 8))).toBeCloseTo(-70, 0)
    })
  })

  describe('14：クランプのときは、あるはずの距離を計る前に base ← 今の scrollTop（上の端のクランプで −2644px になった穴）', () => {
    // 1 行目が 400px・ほか 100px × 19 ＝ 2300。窓 500。viewTop 250 の所（一番下から 1550）で、行 1（0〜400）が上の端をまたぐ（−250）。
    function topScene(): Env {
      const e = makeEnv({ rows: [{ id: 1, spec: 400 }, ...uniformRows(20, 100).slice(1)] })
      human(e, 1550)
      run(e, MOTION_IDLE_MS + 1)
      expect(e.fake.topOf(row(e, 1))).toBeCloseTo(-250, 0)
      // 入力のあと INPUT_RECENT_MS をこえるまで置く（入力のない端の scroll をクランプと読ませる）。
      run(e, INPUT_RECENT_MS + 100)
      resetCounts(e)
      return e
    }

    it('行 1 が縮んで上の端へ寄せられた（クランプ）：選び直さず・「ついていく」にもせず・待ちも始めない', () => {
      const e = topScene()
      shrinkBelow(e)
      expect(e.fake.clamp()).toBe(true)
      e.fake.flushScroll()
      e.kv.settle()
      expect(e.kv.following()).toBe(false)
      expect(e.kv.inHold(), 'クランプは中身の変化であって動きではない').toBe(false)
      // 戻せる分だけ戻す：行 1 は縮んだが、元の −250 の高さへ寄せ直せる（scrollTop を下へ 250）。
      expect(e.fake.topOf(row(e, 1))).toBeCloseTo(-250, 0)
    })

    it('そのあと中身が戻ると、元の部品（行 1 の −250）の位置へ戻る（rec も scrollHeight も残してある・N28）', () => {
      const e = topScene()
      shrinkBelow(e)
      e.fake.clamp()
      e.fake.flushScroll()
      e.kv.settle()
      growBack(e)
      e.kv.settle()
      expect(e.fake.topOf(row(e, 1))).toBeCloseTo(-250, 0)
      expect(e.fake.fromBottom()).toBeCloseTo(1550, 0)
    })

    it('クランプの回に大きく飛ばない：戻せる分（250px）だけ戻し、遠くへ書かない（−2644px の形）', () => {
      const e = topScene()
      shrinkBelow(e)
      e.fake.clamp()
      e.fake.flushScroll()
      e.kv.settle()
      e.kv.settle()
      expect(e.fake.fromBottom()).toBeCloseTo(1250, 0)
      for (const value of e.fake.writes) {
        expect(value, '範囲の外の遠い所を頼んでいない').toBeGreaterThanOrEqual(-1550)
      }
    })

    it('クランプの scroll の出来事が先に来ても、ResizeObserver（settle）が先に来ても同じ（probe76）', () => {
      const a = topScene()
      shrinkBelow(a)
      a.fake.clamp()
      a.kv.settle()
      a.fake.flushScroll()
      const b = topScene()
      shrinkBelow(b)
      b.fake.clamp()
      b.fake.flushScroll()
      b.kv.settle()
      for (const e of [a, b]) {
        expect(e.kv.following()).toBe(false)
        expect(e.kv.inHold()).toBe(false)
        growBack(e)
        e.kv.settle()
        expect(e.fake.topOf(row(e, 1))).toBeCloseTo(-250, 0)
      }
    })

    it('入力のある scroll（人が端まで動かした）はクランプでなく人の動き：待ちを始め、選び直す', () => {
      const e = makeEnv({ rows: [{ id: 1, spec: 400 }, ...uniformRows(20, 100).slice(1)] })
      human(e, 99999)
      expect(e.kv.inHold()).toBe(true)
      expect(e.kv.following()).toBe(false)
    })

    it('中身が縮んでいない scroll は、端にいてもクランプと読まない（N28）', () => {
      const e = sMem()
      run(e, INPUT_RECENT_MS + 100)
      foreign(e, 99999)
      expect(e.kv.inHold()).toBe(true)
    })
  })

  describe('Q-489 ア＝B：下の端のクランプでも「ついていく」にしない（rec も残す）', () => {
    // 行 8 だけを残して中身が窓に収まるほど縮み（scrollTop が 0＝一番下へ寄る）、あとで元の高さに戻る。
    function shrinkToFit(): Env {
      const e = sMem()
      run(e, INPUT_RECENT_MS + 100)
      resetCounts(e)
      for (let id = 1; id <= 20; id += 1) {
        if (id !== 8) {
          e.fake.setHeight(row(e, id), 0)
        }
      }
      return e
    }

    it('縮んで一番下（fromBottom 0）へ寄せられた：「覚えている」のまま（人が着いたと読まない）', () => {
      const e = shrinkToFit()
      expect(e.fake.clamp()).toBe(true)
      e.fake.flushScroll()
      e.kv.settle()
      expect(e.fake.fromBottom()).toBe(0)
      expect(e.kv.following(), 'Q-489 ア：下の端のクランプでも「ついていく」にしない').toBe(false)
      expect(e.kv.inHold()).toBe(false)
    })

    it('settle を何回呼んでも「ついていく」にならない', () => {
      const e = shrinkToFit()
      e.fake.clamp()
      e.fake.flushScroll()
      e.kv.settle()
      e.kv.settle()
      e.kv.settle()
      expect(e.kv.following()).toBe(false)
    })

    it('Q-525 A：中身が元に戻っても、縮む前の所（行 8 の −70・730px 上）へは戻らず、寄せられた所（行 8 の今の位置）を保つ', () => {
      const e = shrinkToFit()
      e.fake.clamp()
      e.fake.flushScroll()
      e.kv.settle()
      const top8 = e.fake.topOf(row(e, 8))
      for (let id = 1; id <= 20; id += 1) {
        if (id !== 8) {
          e.fake.setHeight(row(e, id), 100)
        }
      }
      e.kv.settle()
      expect(e.fake.topOf(row(e, 8)), '寄せられた所で見えていた行 8 は、同じ所のまま').toBeCloseTo(top8, 0)
      expect(e.fake.fromBottom(), '縮む前の 730px 上へは戻らない').not.toBeCloseTo(730, 0)
      expect(e.kv.following(), '人が動かすまで「ついていく」にしない').toBe(false)
    })

    it('人が一番下まで手で動かした場合（入力あり）は、これまでどおり「ついていく」になる', () => {
      const e = sMem()
      human(e, 0, 100)
      expect(e.kv.following()).toBe(true)
    })

    it('上の端のクランプも同じ決まり（人が着いたと読まない）：覚えている', () => {
      const e = makeEnv({ rows: [{ id: 1, spec: 400 }, ...uniformRows(20, 100).slice(1)] })
      human(e, 1550)
      run(e, MOTION_IDLE_MS + INPUT_RECENT_MS + 100)
      shrinkBelow(e)
      e.fake.clamp()
      e.fake.flushScroll()
      e.kv.settle()
      expect(e.kv.following()).toBe(false)
    })
  })
})

// ---- 隠れる・出るのほかの組み合わせ・頼み・書いた直後の人の scroll・作り直し ----

describe('頼み（K4・K6）と自分の書き込みの印', () => {
  it('手順 2：{row} が今の一覧にあって DOM に描かれたら、how で出して、頼みを消し、その行を kept の部品にする（一番下の近くでも「ついていく」にしない・N3）', () => {
    const e = makeEnv()
    e.kv.keepRow(20, 'center', 'press')
    e.kv.settle()
    expect(e.kv.pending()).toBeNull()
    // 行 20 は一番下の行：center にしたくても範囲の端（一番下）で止まる。それでも「ついていく」にしない。
    expect(e.kv.following()).toBe(false)
  })

  it('移った先が一番新しい所より先（今の一覧にない）：{bottom} に置きかえて一番下へ（K6）', () => {
    const e = sMem()
    e.kv.keepRow(99, 'center', 'press')
    e.kv.settle()
    expect(e.kv.pending()).toBeNull()
    expect(e.kv.following()).toBe(true)
    expect(e.fake.fromBottom()).toBe(0)
  })

  it('一覧がまだ ready でない（not-ready）間は頼みを残して待つ。ready になったら出す', () => {
    const e = sMem()
    e.hasMap.set(5, 'not-ready')
    e.kv.keepRow(5, 'center', 'press')
    e.kv.settle()
    expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 5 })
    expect(e.fake.writes).toEqual([])
    e.hasMap.set(5, 'ready-has')
    e.kv.settle()
    expect(e.kv.pending()).toBeNull()
    expect(Math.abs(center(e, 5))).toBeLessThan(1)
  })

  it('移った先を出したあと、その行の上の行が伸び縮みしても、移った先は動かない（N3）', () => {
    const e = sKept()
    for (const [id, h] of [[3, 300], [9, 40], [11, 250]] as const) {
      e.fake.setHeight(row(e, id), h)
      e.kv.settle()
      expect(Math.abs(center(e, 12)), `行 ${id} を ${h} にしたあと`).toBeLessThan(1)
    }
  })

  it('編集の行 keepRow(nearest, auto)：待ちの間は ownAction を呼ばず頼みを残し、待ちが終わってから出す（N22）', () => {
    const e = sHold()
    e.kv.keepRow(14, 'nearest', 'auto')
    expect(e.kv.inHold()).toBe(true)
    expect(e.fake.writes).toEqual([])
    run(e, MOTION_IDLE_MS + 1)
    e.kv.settle()
    expect(e.kv.pending()).toBeNull()
    expect(e.fake.writes.length).toBeGreaterThan(0)
    expect(e.kv.following()).toBe(false)
  })

  it('開いたあとの新着で編集の行を押し上げない：編集の行を保っている間に下へ足されても、編集の行は動かない', () => {
    const e = sMem()
    e.kv.keepRow(5, 'nearest', 'auto')
    e.kv.settle()
    run(e, MOTION_IDLE_MS + 1)
    const before = e.fake.topOf(row(e, 5))
    e.fake.addRow(21, 100)
    e.fake.addRow(22, 100)
    e.kv.settle()
    expect(e.fake.topOf(row(e, 5))).toBeCloseTo(before, 0)
  })

  it('followBottom のあとに人が上へ動かしたら「覚えている」に変わり、あとから足される新着で引き戻されない（N13）', () => {
    const e = sMem()
    e.kv.followBottom('press')
    e.fake.flushScroll()
    expect(e.kv.following()).toBe(true)
    human(e, 400)
    run(e, MOTION_IDLE_MS + 1)
    expect(e.kv.following()).toBe(false)
    e.fake.addRow(21, 100)
    e.kv.settle()
    expect(e.fake.fromBottom()).toBeGreaterThan(300)
  })

  it('自分の書き込みの scroll の出来事は待ちを始めない（印）／戻しの書き込みの出来事も', () => {
    const e = sMem()
    growBelow(e)
    expect(e.fake.writes.length).toBe(1)
    e.fake.flushScroll()
    expect(e.kv.inHold()).toBe(false)
    expect(e.kv.following()).toBe(false)
  })

  it('N33：動かなかった書き込み（一番下にいて一番下へ書く）の印が残らず、次の人の scroll を人として読む', () => {
    const e = sFollow()
    e.kv.followBottom('press')
    // 位置は 0 のまま：scroll の出来事は来ない。
    expect(e.fake.flushScroll()).toBe(false)
    human(e, 300)
    expect(e.kv.following()).toBe(false)
    expect(e.kv.inHold()).toBe(true)
  })

  it('書いた直後に人が動かして、同じフレームにまとまった scroll の出来事は、人の動きとして読む（印と位置がちがう）', () => {
    const e = sMem()
    growBelow(e)
    // ブラウザーはまだ scroll の出来事を出していない。人が動かした。
    wheel(e)
    e.fake.userScrollTo(250)
    e.fake.flushScroll()
    expect(e.kv.inHold()).toBe(true)
    expect(e.fake.fromBottom()).toBeCloseTo(250, 0)
  })

  it('人が動かしたあと、K5 はその位置を尊重して戻さない（N2）：待ちの間に中身が縮んでも伸びても書かない', () => {
    const e = sMem()
    human(e, 300)
    e.fake.clearRecords()
    e.fake.setHeight(row(e, 15), 40)
    e.kv.settle()
    e.fake.setHeight(row(e, 15), 220)
    e.kv.settle()
    expect(e.fake.writes).toEqual([])
  })
})

// 返事で、編集の欄の中身が伸び縮みする直前に、画面が呼ぶ（L-203 の K1。MessagePane の holdEditButtons）。
// 上の端の行（8）ではなく、押そうとしている物（ここでは行 11。見えている）を動かさない。
describe('holdPart：押す物の行を目印にする（状態の全部）', () => {
  const HELD = 11
  // 押す物の上（行 10。案内・理由が出る所）が 60px 伸びて、そのあと縮む。
  const growNotice = (e: Env, h: number) => {
    e.fake.setHeight(row(e, 10), h)
    e.kv.settle()
  }
  const holdRow = (e: Env) => {
    const top = e.fake.topOf(row(e, HELD))
    e.kv.holdPart(row(e, HELD))
    return top
  }
  it('覚えている：上が伸びても縮んでも、押す物は同じ所。呼ばなければ下がる（前の形）', () => {
    const before = sMem()
    const t0 = before.fake.topOf(row(before, HELD))
    growNotice(before, 160)
    expect(before.fake.topOf(row(before, HELD))).toBe(t0 + 60)

    const e = sMem()
    const top = holdRow(e)
    expect(e.fake.writes, '覚えるだけで、動かさない').toEqual([])
    growNotice(e, 160)
    expect(e.fake.topOf(row(e, HELD))).toBe(top)
    growNotice(e, 100)
    expect(e.fake.topOf(row(e, HELD))).toBe(top)
  })
  it('移った先を保っている（kept）：押す物に替わる', () => {
    const e = sKept()
    const top = holdRow(e)
    growNotice(e, 160)
    expect(e.fake.topOf(row(e, HELD))).toBe(top)
  })
  it('一番下についている：何もしない（下の端が起点で、上が伸びても動かない）', () => {
    const e = sFollow()
    const top = e.fake.topOf(row(e, 19))
    e.kv.holdPart(row(e, 19))
    expect(e.kv.following()).toBe(true)
    e.fake.setHeight(row(e, 18), 160)
    e.kv.settle()
    expect(e.fake.topOf(row(e, 19))).toBe(top)
  })
  it('人が動かしたすぐあと（待ちの間）：その間は書かず、待ちが終わったら押す物を元の所へ戻す', () => {
    // 送ってすぐ「保存」を押し、0.4 秒の待ちの間に返事が来た形。覚えないと、待ちの終わりに枠の上の行が保たれ、ボタンが動く。
    const e = sHold()
    const top = holdRow(e)
    growNotice(e, 160)
    expect(e.fake.writes, '人の位置に割りこまない').toEqual([])
    run(e, MOTION_IDLE_MS + 1)
    expect(e.fake.topOf(row(e, HELD))).toBe(top)
  })
  it('待ちの間に覚えたあと、人がまだ動かし続けた：人が着いた所の行を保つ', () => {
    const e = sHold()
    holdRow(e)
    human(e, 1030)
    run(e, MOTION_IDLE_MS + 1)
    const top = e.fake.topOf(row(e, 5))
    growNotice(e, 160)
    expect(e.fake.topOf(row(e, 5))).toBe(top)
  })
  it('頼みがある間：何もしない（頼みは残る）', () => {
    for (const make of [sRowPend, sBotPend]) {
      const e = make()
      const p = e.kv.pending()
      e.kv.holdPart(row(e, HELD))
      expect(e.kv.pending()).toEqual(p)
    }
  })
  it('隠れている間（覚えている・ついていく）・行がない・片づけたあと：何もせず、落ちない', () => {
    const hid = sHidMem()
    hid.kv.holdPart(row(hid, HELD))
    hid.fake.show()
    hid.kv.settle()
    expect(hid.fake.topOf(hid.part as HTMLElement), '前に見ていた行のまま').toBe(hid.part0 === 0 ? hid.fake.topOf(hid.part as HTMLElement) : hid.part0)
    const fol = sHidFol()
    fol.kv.holdPart(row(fol, HELD))
    fol.fake.show()
    fol.kv.settle()
    expect(fol.kv.following()).toBe(true)
    sMemNone().kv.holdPart(null)
    const gone = sMem()
    gone.kv.dispose()
    gone.kv.holdPart(row(gone, HELD))
    expect(gone.fake.writes).toEqual([])
  })
  it('押す物が画面の外：何もしない（見ている行のほうを保つ）', () => {
    const e = sMem()
    e.kv.holdPart(row(e, 2))
    e.fake.setHeight(row(e, 3), 160)
    e.kv.settle()
    expect(e.fake.topOf(e.part as HTMLElement)).toBe(e.part0)
  })
  it('そのあと人がスクロールしたら、見ている行に戻る', () => {
    const e = sMem()
    holdRow(e)
    human(e, 1030)
    run(e, MOTION_IDLE_MS + 1)
    const top = e.fake.topOf(row(e, 5))
    growNotice(e, 160)
    expect(e.fake.topOf(row(e, 5))).toBe(top)
  })
})

// 中身が枠より短い会話（枠 500px）。上に寄せて並べ、余りは下に置くので、ついていく・覚えている、のどちらでも、上に足された分だけ押す物が下がる（Q-1098）。
describe('holdPart：短い会話では、下の余白を先に取って、押す物を動かさない（Q-1098）', () => {
  const room = (e: Env) => parseFloat(e.fake.body.style.getPropertyValue('--edit-room')) || 0
  const grow = (e: Env, id: number, h: number) => {
    e.fake.setHeight(row(e, id), h)
    e.kv.settle()
  }
  const short = (rows = 3) => makeEnv({ rows: uniformRows(rows, 100) })
  const last = (e: Env) => row(e, 2)
  const hold = (e: Env) => {
    const top = e.fake.topOf(last(e))
    e.kv.holdPart(last(e))
    return top
  }

  it('上に足されても（余りより少ない・多い）、消えても、0px。呼ばなければ下がる（前の形）', () => {
    const before = short()
    const t0 = before.fake.topOf(last(before))
    grow(before, 1, 160)
    expect(before.fake.topOf(last(before))).toBe(t0 + 60)
    for (const h of [160, 300, 420]) {
      const e = short()
      const top = hold(e)
      expect(e.fake.topOf(last(e)), '覚えただけでは動かない').toBe(top)
      grow(e, 1, h)
      expect(e.fake.topOf(last(e)), `${h}px`).toBe(top)
      expect(e.kv.following()).toBe(true)
      grow(e, 1, 100)
      expect(e.fake.topOf(last(e)), '消えても').toBe(top)
      expect(e.fake.writes, '人の位置には書かない').toEqual([])
    }
  })
  it('少しだけ短い会話（余り 20px に 60px 足される）も 0px', () => {
    const e = makeEnv({ rows: uniformRows(3, 160) })
    const top = hold(e)
    grow(e, 1, 220)
    expect(e.fake.topOf(last(e))).toBe(top)
  })
  it('足されたあと、下に新着・断りが増えたら、余白が先に減って 0px。余白がなくなったら、長い会話と同じ（一番下につく）', () => {
    const e = makeEnv({ rows: uniformRows(4, 100) })
    const top = hold(e)
    grow(e, 1, 160)
    grow(e, 3, 150)
    expect(e.fake.topOf(last(e))).toBe(top)
    grow(e, 3, 260)
    expect(room(e)).toBe(0)
    expect(e.fake.topOf(last(e))).toBe(500 - 100 - 260 - 100)
  })
  it('覚えている（ついていかない）短い会話でも 0px', () => {
    const e = short()
    e.kv.keepRow(2, 'nearest', 'press')
    expect(e.kv.following()).toBe(false)
    const top = hold(e)
    grow(e, 1, 190)
    expect(e.fake.topOf(last(e))).toBe(top)
  })
  it('もう一度覚え直しても（続けて 2 回失敗・案内が出る）、0px', () => {
    const e = short()
    const top = hold(e)
    grow(e, 1, 160)
    hold(e)
    grow(e, 1, 250)
    expect(e.fake.topOf(last(e))).toBe(top)
  })
  it('枠の高さが変わっても（キーボードが出る・しまう）、枠の上の端からの所は同じ', () => {
    const e = short()
    const top = hold(e)
    grow(e, 1, 160)
    for (const h of [420, 500, 560]) {
      e.fake.setClientHeight(h)
      e.kv.settle()
      expect(e.fake.topOf(last(e)), `${h}px`).toBe(top)
    }
  })
  it('押す物がなくなったら（保存できた・やめた）、余白をなくす。片づけた時も', () => {
    const e = short()
    hold(e)
    grow(e, 1, 160)
    expect(room(e)).toBeGreaterThan(0)
    last(e).remove()
    e.kv.settle()
    expect(room(e)).toBe(0)
    const d = short()
    hold(d)
    expect(room(d)).toBeGreaterThan(0)
    d.kv.dispose()
    expect(room(d)).toBe(0)
  })
  it('人が上へ送ったあとに余白がなくなっても、最初の行が上の端に戻る', () => {
    const e = short()
    hold(e)
    grow(e, 1, 400)
    human(e, 80)
    run(e, MOTION_IDLE_MS + 1)
    last(e).remove()
    grow(e, 1, 100)
    expect(room(e)).toBe(0)
    expect(e.fake.topOf(row(e, 1))).toBe(0)
  })
  it('長い会話・隠れている間は、余白を付けない', () => {
    for (const make of [sFollow, sMem, sHold, sKept]) {
      const e = make()
      e.kv.holdPart(row(e, 11))
      expect(room(e)).toBe(0)
    }
    const h = short()
    h.fake.hide()
    h.kv.holdPart(last(h))
    expect(room(h)).toBe(0)
  })
})

describe('入力の見分けと、頼みの newInput（Q-471・Q-480）', () => {
  it('頼みのあとに「新しい入力」に続く自分でない scroll が来たら、頼みを捨てる（押したあとに人が動かし始めた）', () => {
    const e = sRowPend()
    wheel(e)
    e.fake.userScrollTo(300)
    e.fake.flushScroll()
    expect(e.kv.pending()).toBeNull()
  })

  it('入力のない scroll（押す前からの慣性の続き）だけでは頼みを捨てず、待ちが終わってから出す', () => {
    const e = sRowPend()
    for (let id = 30; id <= 36; id += 1) {
      e.fake.addRow(id, 100)
    }
    foreign(e, 300)
    expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 30 })
    run(e, MOTION_IDLE_MS + 1)
    e.kv.settle()
    expect(e.kv.pending()).toBeNull()
    expect(Math.abs(center(e, 30))).toBeLessThan(1)
  })

  it('枠の中の別のボタンの pointerdown（マウス）は新しい入力でない：そのあとの scroll で頼みを捨てない', () => {
    const e = sRowPend()
    pointer(e, 'pointerdown', { onFrame: false })
    foreign(e, 300)
    expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 30 })
  })

  it('枠そのものの上（スクロールバー）の pointerdown・指やペンの pointerdown は新しい入力：次の scroll で捨てる', () => {
    for (const act of [(e: Env) => pointer(e, 'pointerdown', { onFrame: true, pointerType: 'mouse' }), (e: Env) => pointer(e, 'pointerdown', { onFrame: false, pointerType: 'touch' }), (e: Env) => pointer(e, 'pointerdown', { onFrame: false, pointerType: 'pen' }), (e: Env) => touch(e, 'touchstart')]) {
      const e = sRowPend()
      act(e)
      foreign(e, 300)
      expect(e.kv.pending()).toBeNull()
      e.cleanup()
    }
  })

  it('スクロールを起こすキーの keydown は新しい入力', () => {
    const e = sRowPend()
    key(e, 'ArrowDown')
    foreign(e, 300)
    expect(e.kv.pending()).toBeNull()
  })

  it('wheel：向きが同じで間が INPUT_HOLD_MS 未満の続き（慣性）は新しい入力でない／向きが逆・間があいたものは新しい入力', () => {
    // 頼む前の最後の wheel と同じ向きで、すぐ続く wheel は新しい入力でない。
    const e = makeEnv()
    wheel(e, 100)
    e.hasMap.set(30, 'ready-has')
    e.kv.keepRow(30, 'center', 'press')
    run(e, 10)
    wheel(e, 100)
    e.fake.userScrollTo(300)
    e.fake.flushScroll()
    expect(e.kv.pending(), '慣性の続きでは捨てない').toMatchObject({ kind: 'row', id: 30 })
    // 向きが逆。
    const f = makeEnv()
    wheel(f, 100)
    f.hasMap.set(30, 'ready-has')
    f.kv.keepRow(30, 'center', 'press')
    wheel(f, -100)
    f.fake.userScrollTo(300)
    f.fake.flushScroll()
    expect(f.kv.pending(), '向きが逆なら新しい入力').toBeNull()
    // 間があいた。
    const g = makeEnv()
    wheel(g, 100)
    g.hasMap.set(30, 'ready-has')
    g.kv.keepRow(30, 'center', 'press')
    run(g, INPUT_HOLD_MS + 1)
    wheel(g, 100)
    g.fake.userScrollTo(300)
    g.fake.flushScroll()
    expect(g.kv.pending(), '間があいたなら新しい入力').toBeNull()
  })

  it('クランプでない自分でない scroll は、待ちを延ばす（だれが動かしたかを問わない）', () => {
    const e = sMem()
    foreign(e, 300)
    expect(e.kv.inHold()).toBe(true)
  })
})

describe('作り直し・片づけ（N11）', () => {
  it('dispose：タイマーが残らず、そのあとの出来事・settle は何も書かない', () => {
    const e = sHold()
    e.kv.dispose()
    expect(e.clock.count()).toBe(0)
    e.fake.clearRecords()
    e.fake.setHeight(row(e, 15), 400)
    e.kv.settle()
    e.kv.onScroll()
    expect(e.fake.writes).toEqual([])
  })

  it('始まりの状態は「ついていく」（作り直した 2 つ目も、前のものの値を引きつがない）', () => {
    const a = sHold()
    a.kv.dispose()
    a.cleanup()
    const b = makeEnv()
    expect(b.kv.following()).toBe(true)
    expect(b.kv.inHold()).toBe(false)
    expect(b.kv.pending()).toBeNull()
  })

  it('dispose を 2 回呼んでも壊れない', () => {
    const e = sMem()
    e.kv.dispose()
    expect(() => e.kv.dispose()).not.toThrow()
  })

  it('同じ枠に 2 つ作って（StrictMode の 2 回目の mount）1 つ目を片づけたら、2 つ目だけが動く：二重に書かない', () => {
    const e = makeEnv()
    const clock = e.clock
    const second = createKeepView({
      frame: e.fake.frame,
      body: e.fake.body,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      isMiddle: () => false,
      hasRow: (id) => (e.fake.rowEl(id) ? 'ready-has' : 'ready-none'),
      rowEl: (id) => e.fake.rowEl(id),
      onVersion: () => {},
      onShown: () => {},
    })
    e.kv.dispose()
    human(e, 730)
    // 片づけた 1 つ目は、聞き手がまだ付いていても反応しない。
    expect(e.kv.inHold()).toBe(false)
    second.dispose()
  })
})

describe('途中を出している（isMiddle）', () => {
  it('途中を出している間は、一番下に着いても「ついていく」にならない（5 の選び直し）。移った先の行は一番下の近くでも kept', () => {
    const e = makeEnv()
    e.middle = true
    human(e, 99999)
    run(e, MOTION_IDLE_MS + 1)
    human(e, 0, 100)
    expect(e.kv.following()).toBe(false)
  })

  it('followBottom は途中を出している間も、呼ばれたら書く（呼ぶ側が条件を見る。最新を読み直した返事の頼み）', () => {
    const e = makeEnv()
    e.middle = true
    human(e, 500)
    e.kv.followBottom('press')
    expect(e.fake.fromBottom()).toBe(0)
  })
})

// ---- 本物のアプリで見つけたもの（12-21）----
// 一番上まで上がると、枠の上の端は「古い分を読む」ボタンの行（.msg-older）をまたぐ。古い分を足すと、ボタンの行は
// 中身の新しい一番上へ動く。ボタンの行を部品に覚えると、それについていき、一番上で止まったまま古い分を読み続けた。
describe('本物のアプリで見つけたもの：古い分のボタンの行は部品にしない', () => {
  it('一番上（ボタンの行をまたぐ）で止まっている時に、古い分を上に足しても、見ていた最初の行は動かない', () => {
    const e = makeEnv({ rows: uniformRows(20, 100) })
    const older = document.createElement('div')
    older.className = 'msg-older'
    older.dataset.h = '52'
    e.fake.body.prepend(older)
    // 人が一番上まで動かして、止まる。
    wheel(e, -100)
    e.fake.userScrollTo(e.fake.scrollHeight() - 500)
    e.fake.flushScroll()
    e.clock.advance(1000)
    const first = e.fake.rowEl(1) as HTMLElement
    const before = e.fake.topOf(first)
    // 古い分 10 行を、ボタンの行の下（最初の行の上）に足す。ボタンの行は一番上のまま。
    for (let id = -1; id >= -10; id -= 1) {
      e.fake.addRow(id, 100, 'top')
    }
    e.fake.body.prepend(older)
    e.kv.settle()
    e.fake.flushScroll()
    e.clock.advance(1000)
    expect(e.fake.topOf(first)).toBeCloseTo(before, 0)
  })
})

// ---- PR ②の前のレビューで見つけたもの（12-22）----
describe('寄せられたあとの、人が一番下へ行く操作（Q-525・Q-532）', () => {
  // 行 8 だけ残して全部縮め、一番下へ寄せられた形（S10 と同じ）。寄せられた所で覚えている。
  function pushedAtBottom(): Env {
    const e = sMem()
    run(e, 1000 + 100)
    for (let id = 1; id <= 20; id += 1) {
      if (id !== 8) {
        e.fake.setHeight(row(e, id), 0)
      }
    }
    expect(e.fake.clamp(), '準備：寄せられる').toBe(true)
    e.fake.flushScroll()
    e.kv.settle()
    expect(e.kv.following(), '準備：覚えている').toBe(false)
    run(e, 1000)
    return e
  }
  // 上の端で寄せられた形。中身は縮んだまま。
  function clampedAtTop(): Env {
    const e = makeEnv({ rows: [{ id: 1, spec: 400 }, ...uniformRows(20, 100).slice(1)] })
    human(e, 1550)
    run(e, MOTION_IDLE_MS + 1000 + 100)
    shrinkBelow(e)
    e.fake.clamp()
    e.fake.flushScroll()
    e.kv.settle()
    expect(e.kv.following(), '準備：覚えている').toBe(false)
    run(e, 1000)
    resetCounts(e)
    return e
  }
  // ys：触れている指の高さ（2 つなら 2 本指）。
  function touchAt(e: Env, type: 'touchstart' | 'touchmove', ...ys: number[]): void {
    const ev = new Event(type, { bubbles: true })
    Object.assign(ev, { touches: ys.map((clientY) => ({ clientY })) })
    e.fake.frame.dispatchEvent(ev)
  }

  it('上の端で寄せられたあと、End を 1 回押して一番下へ着いた：クランプと読まず「ついていく」になる', () => {
    const e = clampedAtTop()
    key(e, 'End')
    e.fake.userScrollTo(0)
    e.fake.flushScroll()
    e.kv.settle()
    expect(e.kv.following(), '人が一番下へ行った').toBe(true)
  })

  it('上の端で寄せられたあと、スクロールバーの溝を押して一番下へ着いた（待ちなし）：人の動きを書き戻さない', () => {
    const e = clampedAtTop()
    pointer(e, 'pointerdown')
    e.fake.userScrollTo(0)
    e.fake.flushScroll()
    e.kv.settle()
    expect(e.fake.writes, '人の動きを書き戻さない').toEqual([])
    expect(e.fake.fromBottom(), '一番下のまま').toBeLessThanOrEqual(0.5)
    expect(e.kv.following()).toBe(true)
  })

  it('寄せられて一番下にいる間に、指を上へ動かした（下へ進めようとした）：一番下に着いた（Q-532）', () => {
    const e = pushedAtBottom()
    touchAt(e, 'touchstart', 300)
    touchAt(e, 'touchmove', 200)
    expect(e.kv.following()).toBe(true)
  })

  it('寄せられて一番下にいる間に、指を下へ動かした（上へ戻ろうとした）：着いたにしない', () => {
    const e = pushedAtBottom()
    touchAt(e, 'touchstart', 200)
    touchAt(e, 'touchmove', 300)
    expect(e.kv.following()).toBe(false)
  })

  it('寄せられて一番下にいる間に、指が少しだけ（10px 未満）上へぶれた：着いたにしない（上へ戻ろうとした出だしのぶれ）', () => {
    const e = pushedAtBottom()
    touchAt(e, 'touchstart', 300)
    touchAt(e, 'touchmove', 295)
    expect(e.kv.following()).toBe(false)
  })

  it('寄せられて一番下にいる間に、2 本指で動かした（ピンチ）：向きを読まず、着いたにしない', () => {
    const e = pushedAtBottom()
    touchAt(e, 'touchstart', 300, 400)
    touchAt(e, 'touchmove', 200, 450)
    expect(e.kv.following()).toBe(false)
  })

  it('寄せられて一番下にいる間に、スクロールバー（枠そのもの）をマウスで押した：一番下に着いた（Q-532。つまみを引く間は pointermove が来ないので押した時に決める）', () => {
    const e = pushedAtBottom()
    pointer(e, 'pointerdown')
    expect(e.kv.following()).toBe(true)
  })

  it('寄せられて一番下にいる間に、行の中をマウスで押した（文を選ぶなど）：着いたにしない', () => {
    const e = pushedAtBottom()
    pointer(e, 'pointerdown', { onFrame: false })
    expect(e.kv.following()).toBe(false)
  })

  it('寄せられて一番下にいる間に、まだ下へ動ける編集の欄の上でホイールを下へ回した：枠の操作ではないので着いたにしない', () => {
    const e = pushedAtBottom()
    const box = document.createElement('textarea')
    // 高さ 0 の要素として中身の一番下に置く（行の高さを変えないため）。
    box.dataset.h = '0'
    e.fake.body.appendChild(box)
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 300 })
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 100 })
    Object.defineProperty(box, 'scrollTop', { configurable: true, value: 0 })
    box.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }))
    expect(e.kv.following()).toBe(false)
    // 欄が一番下まで動いたあとなら、枠の操作になる。
    Object.defineProperty(box, 'scrollTop', { configurable: true, value: 200 })
    run(e, 1000)
    box.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }))
    expect(e.kv.following()).toBe(true)
  })
})

// ---- 枠より高い行（L-106・L-107）。表は docs/matrix-tall-row.md。マスの名前は、表と同じ ----

const rowsWith = (id: number, h: number, count = 20) => uniformRows(count).map((r) => (r.id === id ? { id, spec: h } : r))
// 行 12（下に 800px）の上の端が、枠の上の端から want の所に来る位置。
const at12 = (h: number, want: number) => h + 800 - 500 + want

describe('表 1 移る：行の大きさ × 行の場所', () => {
  const sizes = [['枠より低い', 80], ['枠と同じ', 500], ['枠より高い', 900]] as const
  const places = [['a 途中', 12], ['b 会話の先頭', 1], ['c 会話の最後', 20]] as const
  for (const [size, h] of sizes) {
    for (const [place, id] of places) {
      it(`${place} × ${size}：上の端が見える`, () => {
        const e = makeEnv({ rows: rowsWith(id, h) })
        e.kv.keepRow(id, 'center', 'press')
        const el = row(e, id)
        expectSeen(e, el, place)
        expect(e.fake.topOf(el)).toBeGreaterThan(-1)
        if (h >= 500) {
          expect(Math.abs(e.fake.topOf(el))).toBeLessThan(1)
        } else if (id === 12) {
          expect(Math.abs(center(e, id))).toBeLessThan(1)
        }
        expect(e.kv.following()).toBe(false)
      })
    }
    it(`f 隠れていた枠が出た時 × ${size}：出た時の高さで比べる`, () => {
      const e = makeEnv({ rows: rowsWith(12, 80) })
      e.fake.hide()
      e.kv.settle()
      e.kv.keepRow(12, 'center', 'press')
      e.fake.setHeight(row(e, 12), h)
      e.fake.show()
      e.kv.settle()
      expectSeen(e, row(e, 12), 'f')
      expect(e.fake.topOf(row(e, 12))).toBeGreaterThan(-1)
    })
  }
})

describe('表 1 の d スレッドの列（行の上に 34px の余白）', () => {
  for (const [size, h, block] of [['余白を足しても収まる', 466, 'center'], ['余白を足すと超える', 467, 'end'], ['枠と同じ', 500, 'end'], ['枠より高い', 501, 'start']] as const) {
    it(`${size}（${h}px）：${block} に合わせる`, () => {
      const e = makeEnv({ rows: rowsWith(12, h) })
      const real = window.getComputedStyle.bind(window)
      const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, p) => {
        const cs = real(el, p)
        return el === row(e, 12) ? new Proxy(cs, { get: (t, k) => k === 'getPropertyValue' ? (n: string) => (n === 'scroll-margin-top' ? '34px' : t.getPropertyValue(n)) : Reflect.get(t, k, t) }) : cs
      })
      try {
        e.kv.keepRow(12, 'center', 'press')
      } finally {
        spy.mockRestore()
      }
      expect(e.fake.intoView.at(-1)?.arg).toEqual({ block })
      expectSeen(e, row(e, 12), size)
    })
  }
})

describe('表 2 移ったあとの出来事：枠より高い行の、上の端が動かない', () => {
  const events: [string, (e: Env) => void][] = [
    ['新着', (e) => void e.fake.addRow(50, 100)],
    ['古い分の読み足し', (e) => void e.fake.addRow(-1, 700, 'top')],
    ['上の行の画像', (e) => e.fake.setHeight(row(e, 3), 400)],
    ['その行が伸びる', (e) => e.fake.setHeight(row(e, 12), 1200)],
    ['その行が縮んで収まる', (e) => e.fake.setHeight(row(e, 12), 200)],
    ['枠が低くなる', (e) => e.fake.setClientHeight(200)],
    ['枠が高くなる', (e) => e.fake.setClientHeight(800)],
    ['隠れて出る', (e) => { e.fake.hide(); e.kv.settle(); e.fake.show() }],
    ['同じ所へもう一度移る', (e) => e.kv.keepRow(12, 'center', 'press')],
  ]
  for (const [name, act] of events) {
    it(name, () => {
      const e = makeEnv({ rows: rowsWith(12, 900) })
      e.kv.keepRow(12, 'center', 'press')
      e.fake.flushScroll()
      act(e)
      e.fake.clamp()
      e.kv.settle()
      e.fake.flushScroll()
      run(e, 1000)
      expect(Math.abs(e.fake.topOf(row(e, 12)))).toBeLessThan(1)
      expect(e.kv.following()).toBe(false)
    })
  }

  it('その行が消された：すぐ下の行を同じ位置に保つ（Q-612＝A・Q-516）', () => {
    const e = makeEnv({ rows: rowsWith(12, 900, 40) })
    e.kv.keepRow(12, 'center', 'press')
    e.fake.flushScroll()
    const next = e.fake.topOf(row(e, 13))
    e.fake.removeEl(row(e, 12))
    e.kv.settle()
    expect(Math.abs(e.fake.topOf(row(e, 13)) - next)).toBeLessThan(1)
  })

  it('最後の行が縮んで収まる：下に中身がないので下へ寄るが、見えている', () => {
    const e = makeEnv({ rows: rowsWith(20, 900) })
    e.kv.keepRow(20, 'center', 'press')
    e.fake.flushScroll()
    e.fake.setHeight(row(e, 20), 200)
    e.fake.clamp()
    e.kv.settle()
    e.fake.flushScroll()
    expectSeen(e, row(e, 20), '最後の行')
  })
})

describe('表 3 押して見せる：いまの状態 × 直前の行の高さの変化', () => {
  const changes = [['変化なし', 100, 100], ['縮んだ', 900, 300], ['伸びた', 300, 900]] as const
  const scrolled = (h: number, want: number): Env => {
    const e = makeEnv({ rows: rowsWith(12, h) })
    human(e, at12(h, want))
    return e
  }
  const calm = (e: Env): Env => {
    run(e, MOTION_IDLE_MS + 1)
    return e
  }
  const states: [string, number, (h: number) => Env][] = [
    ['S1 ついていく（最後の行）', 20, (h) => makeEnv({ rows: rowsWith(20, h) })],
    ['S2 覚えている（部品がその行）', 12, (h) => calm(scrolled(h, -50))],
    ['S3 覚えている（部品がほかの行）', 12, (h) => calm(scrolled(h, 60))],
    ['S4 移った先を保っている', 12, (h) => {
      const e = makeEnv({ rows: rowsWith(12, h) })
      e.kv.keepRow(12, 'center', 'press')
      e.fake.flushScroll()
      return calm(e)
    }],
    ['S5 人が動かしている最中', 12, (h) => scrolled(h, 60)],
    ['S6 auto の頼みがある', 12, (h) => {
      const e = scrolled(h, 60)
      e.kv.keepRow(3, 'nearest', 'auto')
      expect(e.kv.pending()).not.toBeNull()
      return e
    }],
    ['S7 人が押した「移る」頼みが、待ちの間に残っている', 12, (h) => {
      const e = makeEnv({ rows: rowsWith(12, h) })
      e.hasMap.set(3, 'not-ready')
      e.kv.keepRow(3, 'center', 'press')
      foreign(e, at12(h, 60))
      e.hasMap.set(3, 'ready-has')
      e.kv.settle()
      return e
    }],
    ['S8 端に寄せられた所で覚えている', 20, (h) => {
      // 一番下の行 21 が縮み、見ていた所へ戻しきれずに、一番下で止まる形。
      const e = makeEnv({ rows: rowsWith(20, h, 21) })
      human(e, 60)
      calm(e)
      e.fake.setHeight(row(e, 21), 10)
      e.fake.clamp()
      e.kv.settle()
      e.fake.flushScroll()
      return calm(e)
    }],
    ['S10 途中を出していて一番下', 20, (h) => {
      const e = makeEnv({ rows: rowsWith(20, h) })
      e.middle = true
      human(e, 300)
      foreign(e, 0)
      return calm(e)
    }],
  ]
  // 準備が、マスの名前どおりの状態になっているか（表 3 のどのマスでも、見せる前に確かめる）。
  const ready: Record<string, (e: Env) => void> = {
    S1: (e) => expect(e.kv.following()).toBe(true),
    S2: (e) => {
      expect(e.kv.following()).toBe(false)
      expect(pickPart(e.fake.frame, e.fake.body)).toBe(row(e, 12))
    },
    S3: (e) => {
      expect(e.kv.following()).toBe(false)
      expect(pickPart(e.fake.frame, e.fake.body)).not.toBe(row(e, 12))
    },
    S4: (e) => {
      expect(e.kv.following()).toBe(false)
      expect(e.fake.topOf(row(e, 12))).toBeGreaterThan(-1)
    },
    S5: (e) => expect(e.kv.inHold()).toBe(true),
    S6: (e) => expect(e.kv.pending()).toMatchObject({ cause: 'auto' }),
    S7: (e) => expect(e.kv.pending()).toMatchObject({ kind: 'row', id: 3, cause: 'press' }),
    S8: (e) => {
      expect(e.fake.fromBottom()).toBe(0)
      expect(e.kv.following()).toBe(false)
    },
    S10: (e) => {
      expect(e.fake.fromBottom()).toBe(0)
      expect(e.kv.following()).toBe(false)
    },
  }
  for (const [name, id, build] of states) {
    const no = name.split(' ')[0]
    for (const [change, before, after] of changes) {
      it(`${name} × ${change}：見える・一番下でないなら「ついていく」でない・新着で動かない`, () => {
        const e = build(before)
        const el = row(e, id)
        ready[no](e)
        e.fake.setHeight(el, after)
        e.fake.clamp()
        e.kv.reveal(el)
        e.fake.flushScroll()
        e.kv.settle()
        expectSeen(e, el, name)
        expect(e.kv.pending()).toBeNull()
        // 一番下にいるだけでは「着いた」にしない状態（S8・S10）では、見せたあとも「覚えている」のまま。
        if (e.fake.fromBottom() > 2 || no === 'S8' || no === 'S10') {
          expect(e.kv.following()).toBe(false)
        }
        run(e, 1000)
        if (!e.kv.following()) {
          const top = e.fake.topOf(el)
          e.fake.addRow(60, 100)
          e.kv.settle()
          e.fake.flushScroll()
          expect(Math.abs(e.fake.topOf(el) - top), '新着で動いた').toBeLessThan(1)
        }
      })
    }
  }
  for (const [change, before, after] of changes) {
    it(`S9 枠が隠れている × ${change}：何も書かない`, () => {
      const e = makeEnv({ rows: rowsWith(12, before) })
      e.fake.hide()
      e.kv.settle()
      resetCounts(e)
      e.fake.setHeight(row(e, 12), after)
      e.kv.reveal(row(e, 12))
      expect(e.fake.writes).toEqual([])
    })
  }

  it('先に素の focus が枠を動かしていても、一番下から離れたら「覚えている」にする（一番下で「削除」をやめた形）', () => {
    const e = makeEnv()
    e.fake.userScrollTo(400)
    e.kv.reveal(row(e, 12))
    e.fake.flushScroll()
    expect(e.kv.following()).toBe(false)
  })

  it('まとめて見せる物（確かめの枠）：収まるなら全部、収まらないなら押すボタンを見せる', () => {
    const e = makeEnv({ rows: rowsWith(12, 0) })
    const whole = row(e, 12)
    delete whole.dataset.h
    const [question, button] = [200, 40].map((h) => {
      const d = document.createElement('div')
      d.dataset.h = String(h)
      whole.appendChild(d)
      return d
    })
    human(e, 800)
    e.kv.reveal(button, whole)
    expect(e.fake.topOf(question)).toBeGreaterThan(-1)
    expect(e.fake.topOf(button) + 40).toBeLessThan(501)
    question.dataset.h = '900'
    e.fake.clamp()
    e.kv.reveal(button, whole)
    expect(e.fake.topOf(button)).toBeGreaterThan(-1)
    expect(e.fake.topOf(button) + 40).toBeLessThan(501)
  })

  it('同じ書き直しで 2 回見せても（確かめの枠と、開いたボタン）、結果は 1 回と同じ', () => {
    const e = calm(scrolled(900, 60))
    e.fake.setHeight(row(e, 12), 300)
    e.fake.clamp()
    e.kv.reveal(row(e, 12))
    const top = e.fake.topOf(row(e, 12))
    e.kv.reveal(row(e, 12))
    expect(e.fake.topOf(row(e, 12))).toBe(top)
  })
})

describe('一番上の端へ寄せられたことの見分け（丸め。L-108）', () => {
  it('scrollHeight が丸めで 1px 大きく返っても「寄せられた」と読み、見ていた行がずれない（上の近くで @channel の確かめを閉じた形）', () => {
    // 行 4 の下が 100px 伸びたまま、上の端から 5px の所で見ている。
    const e = makeEnv({ rows: rowsWith(4, 200) })
    human(e, e.fake.scrollHeight() - 500 - 5)
    run(e, MOTION_IDLE_MS + 1)
    const top = e.fake.topOf(row(e, 3))
    e.fake.setHeight(row(e, 4), 100)
    e.fake.clamp()
    Object.defineProperty(e.fake.frame, 'scrollHeight', { configurable: true, get: () => e.fake.scrollHeight() + 1 })
    e.kv.reveal(row(e, 3))
    e.fake.flushScroll()
    e.kv.settle()
    expect(Math.abs(e.fake.topOf(row(e, 3)) - top)).toBeLessThan(1)
  })
})

describe('枠より高い編集の行（Q-613）：編集の欄を見せる', () => {
  // 名前の行 30・欄 fieldH・添付 200 の編集の行。
  function editRow(fieldH: number, clientHeight: number): { e: Env; el: HTMLElement; field: HTMLElement } {
    const e = makeEnv({ rows: rowsWith(12, 0), clientHeight })
    const el = row(e, 12)
    delete el.dataset.h
    const parts = [30, fieldH, 200].map((h) => {
      const d = document.createElement('div')
      d.dataset.h = String(h)
      el.appendChild(d)
      return d
    })
    parts[1].className = 'msg-edit-row'
    // 欄の中は 1,000px の長い文。
    const box = document.createElement('textarea')
    box.dataset.h = String(fieldH)
    parts[1].dataset.flow = 'row'
    delete parts[1].dataset.h
    parts[1].appendChild(box)
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 1000 })
    let inner = 0
    Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => inner, set: (v: number) => { inner = v } })
    return { e, el, field: parts[1] }
  }
  for (const [name, show] of [
    ['押して開いた（reveal）', (e: Env, el: HTMLElement) => e.kv.reveal(el)],
    ['欄へ戻した（reveal に欄を渡す）', (e: Env, el: HTMLElement) => e.kv.reveal(el.querySelector<HTMLElement>('.msg-edit-row')!)],
    ['覚えてあった編集（keepRow・nearest）', (e: Env) => e.kv.keepRow(12, 'nearest', 'auto')],
  ] as const) {
    it(`${name}：欄が枠に収まるなら、欄の全部が見える`, () => {
      const { e, el, field } = editRow(150, 200)
      show(e, el)
      expect(e.fake.topOf(field)).toBeGreaterThan(-1)
      expect(e.fake.topOf(field) + 150).toBeLessThan(201)
    })
    // 上から来た時は、ふつうの nearest だと欄の上の端に合ってしまう。どちらから来ても文の終わりを見せる。
    for (const [from, fromBottom] of [['下から', 0], ['上から', 1900]] as const) {
      it(`${name}：欄も枠より高いなら、欄の下の端（文の終わり）が枠の下の端（${from}）`, () => {
        const { e, el, field } = editRow(240, 200)
        human(e, fromBottom)
        run(e, 1000)
        show(e, el)
        expect(Math.abs(e.fake.topOf(field) + 240 - 200)).toBeLessThan(1)
        // 欄の中：開いた時は文の終わりへ。欄へ戻しただけなら、人が見ていた所（ここでは 0）のまま。
        expect(field.querySelector('textarea')!.scrollTop).toBe(name.startsWith('欄へ戻した') ? 0 : 1000)
      })
    }
  }
})

// 偽の時計は、1 回の整えの間に進まない。本物の時計は進むので、待ちの期限（400ms・250ms）を、整えている途中でまたぐことがある（L-131）。
// 守る決まり：書いた時は、待ちが必ず終わっている（待ちが残ったまま書くと、自分の書き込みを人の動きと読み、待ちを延ばしてしまう）。
describe('整えている途中で、待ちの期限をまたぐ（L-131）', () => {
  const wrote = (e: Env) => e.fake.writes.length + e.fake.intoView.length
  // 1 つ起こして、書いたなら待ちが残っていないことを見る（待ちが残っていれば、タイマーがある）。
  function step(e: Env, act: () => void): void {
    const before = wrote(e)
    act()
    if (wrote(e) > before) {
      expect(e.clock.count(), '待ちが残ったまま書いた').toBe(0)
      expect(e.kv.inHold(), '待ちが残ったまま書いた').toBe(false)
    }
  }
  const seen = (e: Env) => e.fake.rowEl(8) as HTMLElement
  const lower = (e: Env) => e.fake.rowEl(20) as HTMLElement

  // from 番から下の行を 1px に縮める。位置が範囲の外に出るので、ブラウザーが端へ寄せる。
  function shrink(e: Env, from: number): void {
    for (let id = from; id <= 20; id++) {
      e.fake.setHeight(e.fake.rowEl(id) as HTMLElement, 1)
    }
    e.fake.clamp()
    e.kv.settle()
  }

  const EVENTS: [string, (e: Env) => void][] = [
    ['下の行が伸びた', (e) => { e.fake.setHeight(lower(e), 200); e.kv.settle() }],
    ['下の行が縮んだ', (e) => { e.fake.setHeight(lower(e), 60); e.kv.settle() }],
    ['下に行が足された', (e) => { e.fake.addRow(21, 100); e.kv.settle() }],
    ['中身は変わらず、整えるだけ', (e) => e.kv.settle()],
    ['下が縮んで、上の端へ寄せられた', (e) => shrink(e, 11)],
    ['中身が枠より低くなって、一番下へ寄せられた', (e) => shrink(e, 4)],
    ['一番下への頼みが待っている間に、整えた', (e) => { e.kv.followBottom('auto'); e.kv.settle() }],
    ['ホイールを回した', (e) => wheel(e)],
    ['自動で一番下へ', (e) => e.kv.followBottom('auto')],
    ['自動で行へ', (e) => e.kv.keepRow(3, 'nearest', 'auto')],
    ['押して一番下へ', (e) => e.kv.followBottom('press')],
    ['新しい分を入れる前', (e) => { e.kv.beforeNewerInsert(); e.kv.settle() }],
  ]
  // 時計を見る回数は、出来事と作りでちがう（今の作りでは、整えるのは 1 回、押すのは 0 回）。回数が足りない組み合わせでは、呼んだあとに期限が来る。
  // 今の作りに要らない回数まで試すのは、時計を見る所がまた増えた時に、その間でまたぐ形を捕まえるため。
  for (const [name, act] of EVENTS) {
    for (const nth of [0, 1, 2, 3]) {
      for (const first of ['タイマー', 'scroll の出来事'] as const) {
        it(`${name}：${nth === 0 ? '呼ぶ前に期限が過ぎた（タイマーはまだ）' : `時計を ${nth} 回見たら期限が過ぎる`}。次に来るのは${first}`, () => {
          const e = makeEnv()
          human(e, 850)
          const top0 = e.fake.topOf(seen(e))
          // 期限の 0.05ms 前（タイマーはまだ鳴らない）。
          e.clock.tick(MOTION_IDLE_MS - 0.05)
          if (nth === 0) {
            e.clock.tick(0.1)
          }
          let looked = 0
          e.afterNow = () => {
            looked += 1
            if (looked === nth) {
              e.clock.tick(0.1)
            }
          }
          step(e, () => act(e))
          e.afterNow = undefined
          if (first === 'タイマー') {
            step(e, () => run(e, 5))
            step(e, () => e.fake.flushScroll())
          } else {
            step(e, () => e.fake.flushScroll())
            step(e, () => run(e, 5))
          }
          if (name.includes('寄せられた')) {
            // 寄せられた所が、新しい「見ている所」になる（Q-525）。縮んだ分が戻っても、寄せられる前の所へは戻さない。
            if (name.includes('一番下')) {
              expect(e.fake.fromBottom()).toBe(0)
            } else {
              expect(e.fake.fromTop()).toBe(0)
            }
            expect(e.kv.following()).toBe(false)
            const at = [...e.fake.rows.values()].find((el) => e.fake.topOf(el) + el.getBoundingClientRect().height > 1) as HTMLElement
            const atTop = e.fake.topOf(at)
            for (let id = 11; id <= 20; id++) {
              e.fake.setHeight(e.fake.rowEl(id) as HTMLElement, 100)
            }
            step(e, () => e.kv.settle())
            run(e, MOTION_IDLE_MS + 5)
            expect(e.fake.topOf(at) - atTop).toBe(0)
            return
          }
          if (name.includes('一番下へ')) {
            expect(e.fake.fromBottom()).toBe(0)
            expect(e.kv.following()).toBe(true)
            return
          }
          if (name === '自動で行へ') {
            expect(e.fake.topOf(e.fake.rowEl(3) as HTMLElement)).toBeGreaterThanOrEqual(0)
            return
          }
          // ホイールは、新しい待ち（人が動かしている最中）を始める。それが終わってから見る。
          if (name === 'ホイールを回した') {
            run(e, INPUT_HOLD_MS + 5)
          }
          // すぐあと（50ms）に下の行が縮んでも、見ている物は動かない。
          expect(e.fake.topOf(seen(e)) - top0).toBe(0)
          step(e, () => run(e, 45))
          e.fake.setHeight(lower(e), 50)
          step(e, () => e.kv.settle())
          expect(e.fake.topOf(seen(e)) - top0).toBe(0)
        })
      }
    }
  }

  it('順番を混ぜる：時計がどこで進んでも、待ちが残ったまま書かず、止まったあとは、下の行が伸びても見ている物が動かない（400 通り）', () => {
    for (let seed = 1; seed <= 400; seed++) {
      let x = seed * 2654435761
      const rnd = () => { x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; return x / 4294967296 }
      const e = makeEnv()
      human(e, 850)
      e.afterNow = () => { if (rnd() < 0.3) e.clock.tick(rnd() < 0.5 ? 0.1 : 30) }
      const log: string[] = []
      const acts: [string, () => void][] = [
        ['人が動かす', () => human(e, 300 + Math.floor(rnd() * 900))],
        ['ホイール', () => wheel(e, rnd() < 0.5 ? 100 : -100)],
        ['下の行の高さ', () => { e.fake.setHeight(lower(e), 40 + Math.floor(rnd() * 300)); e.kv.settle() }],
        ['整える', () => e.kv.settle()],
        ['scroll の出来事', () => e.fake.flushScroll()],
        ['待つ', () => run(e, Math.floor(rnd() * 500))],
        ['期限の手前まで', () => { const due = e.clock.pending()[0]?.due; if (due !== undefined && due > e.clock.now()) e.clock.tick(due - e.clock.now() - 0.05) }],
        ['自動で一番下へ', () => e.kv.followBottom('auto')],
        ['押して一番下へ', () => e.kv.followBottom('press')],
        ['自動で行へ', () => e.kv.keepRow(3 + Math.floor(rnd() * 15), 'nearest', 'auto')],
        ['隠れて出る', () => { e.fake.hide(); e.kv.settle(); e.fake.show(); e.kv.settle() }],
      ]
      try {
        for (let i = 0; i < 14; i++) {
          const [name, act] = acts[Math.floor(rnd() * acts.length)]
          log.push(name)
          step(e, act)
        }
        // 止まる：出来事を届け、待ちを終わらせる。
        e.afterNow = undefined
        for (let i = 0; i < 4; i++) { e.fake.flushScroll(); run(e, MOTION_IDLE_MS + 5) }
        expect(e.kv.inHold()).toBe(false)
        expect(e.clock.count()).toBe(0)
        if (e.kv.following()) {
          expect(e.fake.fromBottom()).toBe(0)
        } else {
          // 枠の上の端にかかっている行は、下の行が伸びても動かない。
          const at = [...e.fake.rows.values()].find((el) => e.fake.topOf(el) + el.getBoundingClientRect().height > 1) as HTMLElement
          const top0 = e.fake.topOf(at)
          e.fake.setHeight(lower(e), 400)
          e.kv.settle()
          expect(Math.abs(e.fake.topOf(at) - top0)).toBeLessThanOrEqual(MIN_FIX_PX)
        }
      } catch (err) {
        throw new Error(`種 ${seed}：${log.join(' → ')}`, { cause: err })
      }
      e.cleanup()
      toDispose.pop()
    }
  }, 20000)
})
