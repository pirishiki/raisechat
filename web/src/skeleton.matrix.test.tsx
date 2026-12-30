/// <reference types="node" />
import { act, cleanup, configure, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json } from './test/helpers.tsx'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import {
  channelNav,
  connect,
  gate,
  installViewport,
  isPc,
  jiro,
  listLink,
  makeMobileWorld,
  me,
  mk,
  pickButton,
  push,
  pushTo,
  renderMobile,
  setupMobileSuite,
  settleFor,
  switchButton,
  waitKind,
  wsItem,
  type MobileWorld,
  type Viewport,
} from './test/mobileWorld.tsx'

// 「読み込み中の薄い仮の行」（L-24・Q-349・Q-400〜Q-402）の組み合わせのテスト（作る前に書いた。いまは落ちるのが正しい）。
// 根拠は、画面設計書の「2. 見た目の決まり」（読み込み中の薄い仮の行・動き）、S-05「いつもと違う状態」、スレッドの列の細かいところ、
// 4.1 の「読み込み中のワークスペース」、4.8「仮の行の表」（3 つの表）、機能定義書 F-11・F-14、要件定義書 Q-349・Q-400〜Q-402 だけ。
// 作る側の画面のコード（MessagePane・ThreadPane・WorkspacePage・index.css）は読んでいない。
// テストの名前は「仮の行の表：<状態> × <起きたこと>：<期待>」。表のマス 1 つにつき it を 1 本。
//
// 見分ける印（2 章）：入れ物の [data-skeleton="conversation"|"thread"|"list"] と aria-hidden="true"。
// 読み上げ用の、見えない「読み込んでいます…」（role="status"）が、画面に 1 つだけ（仮の行の中ではない。aria-hidden の中は読まれないため）。
// 仮の行の中に、Tab で止まるものがない。
//
// 「動きを減らす」の列は、jsdom では CSS の効き目を測れない。ここでは「仮の行は出したまま」だけを確かめ、
// 動きを止める決まりは test/motion.test.ts が CSS を読んで確かめる。
//
// ---- 起きないマスの一覧（表の「（起きない：…）」。テストを作らない。理由つき） ----

type NotHappen = { table: string; row: string; col: string; reason: string }

// 行・列の名前（表の見出しのまま。テストの名前にも使う）。
const RA = '読み込み中（開いた直後）'
const RB = '読み込み中（「もう一度試す」・つながって自分で読み直し）'
const RC = '読み込み中で、薄いメッセージがある（送っている・送れなかった）'
const RD = '会話の確かめの途中（一覧にない会話）'
const RE = '読めた'
const RF = '読めなかった'
// 検索の結果などから途中へ移る（?at=・thread_at。F-19）。
const RG = '読み込み中（検索の結果などから途中へ移る。?at=・thread_at。F-19）'
const RH = '読み込み中（途中へ移る）で、薄いメッセージがある'
const ROWS_CONV = [RA, RB, RC, RG, RH, RD, RE, RF]
const ROWS_THREAD = [RA, RB, RC, RG, RH, RE, RF]

const C1 = '読めた'
const C2 = '読めなかった（届かない・20 秒）'
const C3 = '見つからない・削除された'
const C4 = '別の会話へ移った'
const C5 = '幅が変わった'
const C6 = 'つながった（resync）'
const C7 = '開いている会話のメッセージの知らせ'
const C8 = '送った返事が届いた'
const C9 = 'キックされた・やめた'
const C10 = 'ログインが切れた・人が替わった'
const C11 = '「動きを減らす」を切りかえた'
const COLS = [C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, C11]

// 「足した出来事」の表（読み込み中の間に、薄いメッセージ・入力欄を操作した・入力欄の場所が変わった）。
const X_CONV = '足した出来事（会話の列）'
const X_THREAD = '足した出来事（スレッドの列）'
const XR1 = '読み込み中（開いた直後・「もう一度試す」・つながって読み直し・途中へ移る）'
const XR2 = '読み込み中で、薄いメッセージがある'
const XR3 = '会話の確かめの途中'
const XR4 = '読めた・読めなかった'
const X1 = '「もう一度送る」を押した'
const X2 = '「取り消す」を押した'
const X3 = '入力欄の場所が変わった（参加した・抜けた・DM の相手がいなくなった・戻った）'
const XCOLS = [X1, X2, X3]
const XROWS_CONV = [XR1, XR2, XR3, XR4]
const XROWS_THREAD = [XR1, XR2, XR4]

const NOT_HAPPEN: NotHappen[] = [
  // 会話の列
  { table: '会話の列', row: RA, col: C8, reason: '薄いメッセージがない＝送っていない' },
  { table: '会話の列', row: RG, col: C8, reason: '薄いメッセージがない＝送っていない。送ったあとは次の行（途中へ移る＋薄いメッセージ）' },
  { table: '会話の列', row: RD, col: C7, reason: 'まだ一覧も会話も読んでいない' },
  { table: '会話の列', row: RD, col: C8, reason: '入力欄がない' },
  { table: '会話の列', row: RE, col: C1, reason: 'もう読めている' },
  { table: '会話の列', row: RE, col: C2, reason: 'ここからは読み込み中にならない。古い分・新しい分の失敗は、ボタンの名前だけ変わる' },
  { table: '会話の列', row: RF, col: C1, reason: '表のとおり（理由なし）。読めなかった状態から「読めた」の知らせは来ない（読み直す出来事は別の列）' },
  { table: '会話の列', row: RF, col: C2, reason: '表のとおり（理由なし）' },
  { table: '会話の列', row: RF, col: C3, reason: '表のとおり（理由なし）' },
  // スレッドの列（「会話の確かめの途中」の行はない。ほかは会話の列と同じ）
  { table: 'スレッドの列', row: RA, col: C8, reason: '薄いメッセージがない＝送っていない' },
  { table: 'スレッドの列', row: RG, col: C8, reason: '薄いメッセージがない＝送っていない。送ったあとは次の行（途中へ移る＋薄いメッセージ）' },
  { table: 'スレッドの列', row: RE, col: C1, reason: 'もう読めている' },
  { table: 'スレッドの列', row: RE, col: C2, reason: 'ここからは読み込み中にならない。古い分・新しい分の失敗は、ボタンの名前だけ変わる' },
  { table: 'スレッドの列', row: RF, col: C1, reason: '表のとおり（理由なし）' },
  { table: 'スレッドの列', row: RF, col: C2, reason: '表のとおり（理由なし）' },
  { table: 'スレッドの列', row: RF, col: C3, reason: '表のとおり（理由なし）' },
  // スマホの幅で読み込み中のワークスペースの一覧の場所
  { table: '一覧の場所', row: '読み込み中', col: '「もう一度試す」を続けて 2 回', reason: '「もう一度試す」がない（まだ押すボタンがない）' },
  // 足した出来事（会話の列・スレッドの列）。読み込み中の行には、薄いメッセージがないので、2 つのボタンがない。
  ...[X_CONV, X_THREAD].flatMap((table) => [
    { table, row: XR1, col: X1, reason: '薄いメッセージがないので、ボタンがない' },
    { table, row: XR1, col: X2, reason: '薄いメッセージがないので、ボタンがない（同じ）' },
  ]),
  // 会話の確かめの途中：入力欄も薄いメッセージも出さない（会話の列だけの行）。
  { table: X_CONV, row: XR3, col: X1, reason: '入力欄も薄いメッセージも出さない' },
  { table: X_CONV, row: XR3, col: X2, reason: '入力欄も薄いメッセージも出さない（同じ）' },
  { table: X_CONV, row: XR3, col: X3, reason: '入力欄も薄いメッセージも出さない（同じ）' },
]

// 表のマスの名前の付け方。
const tableName = (table: string, row: string, col: string, expectText: string) => `仮の行の表：${table}：${row} × ${col}：${expectText}`

setupMobileSuite()
// 画面を何度も作り直す重いテストなので、「出るまで待つ」の上限を、既定の 1 秒から 3 秒に延ばす（機械が忙しいときの時間切れで落とさない）。
configure({ asyncUtilTimeout: 3000 })

// ====================================================================
// 道具（偽物のサーバーの返事の出し方・画面の見分け方）
// ====================================================================

// 'middle'：読めたが、まだ新しい側がある（途中を出す返事。has_newer が true）。
// 'parentGone'：スレッドの親が消され、返信もない（親は deleted で、返信は 0 件）。
type Out = 'ok' | 'middle' | 'parentGone' | 'network' | '500' | '404' | '410' | 'kicked' | 'userChanged'
type Gate = ReturnType<typeof gate>
type StepSpec = { hold: boolean; out: Out }
type UserEv = ReturnType<typeof userEvent.setup>

const LOADING = '読み込んでいます…'
const RETRY = 'もう一度試す'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const THIN_NAME = /^(送信中のメッセージ|送れなかったメッセージ)$/
const MSG = (conv: number) => `GET /api/workspaces/3/conversations/${conv}/messages`
const WS3 = 'GET /api/workspaces/3'

// 通ったあとの、fetch の呼び出しの数（URL が合うもの）。
function fetchCalls(re: RegExp): number {
  return vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => re.test(String(input))).length
}

function answer(out: Out, ok: () => Response, thread: boolean): Response | Promise<Response> {
  switch (out) {
    case 'ok':
      return ok()
    case 'middle':
      return ok()
        .json()
        .then((data: object) => json(200, { ...data, has_newer: true }))
    case 'parentGone':
      return ok()
        .json()
        .then((data: { parent?: object }) => json(200, { ...data, parent: { ...data.parent, deleted: true, body: '', reply_count: 0, last_reply_at: null }, messages: [] }))
    case 'network':
      return Promise.reject(new TypeError('Failed to fetch'))
    case '500':
      return json(500, { code: 'internal', message: 'x' })
    case '404':
      // スレッドの列は、会話は読めて、親のメッセージがない（L-194）。
      return thread ? json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' }) : json(404, { code: 'not_found', message: '見つかりません' })
    case '410':
      return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
    case 'kicked':
      return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    case 'userChanged':
      return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。画面を確かめ直します' })
  }
}

// ある呼び出し（key。クエリなしの同じ場所だけ）の返事を、順番に決める。steps の n 番目の呼び出しが、n 番目の返事。足りなければ最後のものを繰り返す。
// gate がある返事は、open() が呼ばれるまで返さない。
function script(mw: MobileWorld, key: string, ok: () => Response, steps: { gate?: Gate; out: Out }[]): { calls: () => number } {
  let n = 0
  mw.w.overrides[key] = async () => {
    const step = steps[Math.min(n, steps.length - 1)]
    n += 1
    if (step === undefined) {
      throw new Error('steps が空')
    }
    if (step.gate !== undefined) {
      await step.gate.promise
    }
    return answer(step.out, ok, key.endsWith('/replies'))
  }
  return { calls: () => n }
}

// 「動きを減らす」の設定の切りかえ（matchMedia の差しかえ。installViewport のあとに呼ぶ）。
type Motion = { set: (reduce: boolean) => Promise<void> }
function installReducedMotion(): Motion {
  const inner = globalThis.matchMedia
  let reduce = false
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  vi.stubGlobal('matchMedia', (query: string) => {
    if (!/prefers-reduced-motion/.test(query)) {
      return inner(query)
    }
    const wantsReduce = !/no-preference/.test(query)
    return {
      get matches() {
        return wantsReduce ? reduce : !reduce
      },
      media: query,
      onchange: null,
      addEventListener: (type: string, fn: (event: MediaQueryListEvent) => void) => {
        if (type === 'change') {
          listeners.add(fn)
        }
      },
      removeEventListener: (type: string, fn: (event: MediaQueryListEvent) => void) => {
        if (type === 'change') {
          listeners.delete(fn)
        }
      },
      addListener: (fn: (event: MediaQueryListEvent) => void) => listeners.add(fn),
      removeListener: (fn: (event: MediaQueryListEvent) => void) => listeners.delete(fn),
      dispatchEvent: () => false,
    }
  })
  return {
    async set(next: boolean) {
      reduce = next
      await act(async () => {
        for (const fn of [...listeners]) {
          fn(Object.assign(new Event('change'), { matches: next, media: '(prefers-reduced-motion: reduce)' }) as unknown as MediaQueryListEvent)
        }
      })
    },
  }
}

type Env = { vp: Viewport; mw: MobileWorld; user: UserEv; motion: Motion }

// 幅（既定は PC の幅。表は PC の幅とスマホの幅で同じ）と、偽物のサーバーと、「動きを減らす」の差しかえを用意して、画面を出す。
function start(path: string, o: { narrow?: boolean; prepare?: (mw: MobileWorld) => void } = {}): Env {
  const vp = installViewport(o.narrow ?? false)
  const motion = installReducedMotion()
  const mw = makeMobileWorld()
  o.prepare?.(mw)
  renderMobile(path)
  return { vp, mw, user: userEvent.setup(), motion }
}

// ---- 仮の行の見分け方（2 章） ----

// 読み上げ用の、見えない「読み込んでいます…」（role="status"。aria-hidden の中は数えない）。
function loadingStatuses(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="status"]')].filter(
    (el) => (el.textContent ?? '').trim() === LOADING && el.closest('[aria-hidden="true"]') === null,
  )
}

// Tab で止まるもの。
function focusables(root: HTMLElement): Element[] {
  return [...root.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]')].filter(
    (el) => el.getAttribute('tabindex') !== '-1',
  )
}

type Kind = 'conversation' | 'thread' | 'list'

// 仮の行が、その種類で 1 つ出ている。見分けの決まり（aria-hidden・status が 1 つ・中に Tab で止まるものがない）も確かめる。
async function expectSkeleton(kind: Kind): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelectorAll(`[data-skeleton="${kind}"]`)).toHaveLength(1))
  const el = document.querySelector<HTMLElement>(`[data-skeleton="${kind}"]`) as HTMLElement
  expect(el).toHaveAttribute('aria-hidden', 'true')
  // 読み上げの「読み込んでいます…」は、仮の行 1 つにつき 1 つ（会話の列とスレッドの列が同時に読み込み中なら 2 つ。Q-400）。
  // 自分の分は、仮の行の入れ物のすぐ前に置く。
  expect(loadingStatuses()).toHaveLength(document.querySelectorAll('[data-skeleton]').length)
  expect(loadingStatuses()).toContain(el.previousElementSibling)
  expect(el.querySelector('[role="status"]')).toBeNull()
  expect(focusables(el)).toEqual([])
  return el
}

// 仮の行が、1 つも出ていない。読み上げ用の「読み込んでいます…」も出ていない。
async function expectNoSkeleton(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelectorAll('[data-skeleton]')).toHaveLength(0)
    expect(loadingStatuses()).toHaveLength(0)
  })
}

// 画面の変わり目を見張る。「文だけ」（読み上げの「読み込んでいます…」はあるのに仮の行がない）の瞬間と、仮の行が出た瞬間があったかを残す。
// 出方が変わる間に文をはさまない（Q-349）・待ってから出す形にしない（Q-401）・読めたあとに仮の行を出さない、を確かめるのに使う。
function watchGaps() {
  const seen = { sentenceOnly: false, skeletonEver: false }
  const check = () => {
    const skeleton = document.querySelector('[data-skeleton]') !== null
    if (skeleton) {
      seen.skeletonEver = true
    } else if (loadingStatuses().length > 0) {
      seen.sentenceOnly = true
    }
  }
  const observer = new MutationObserver(check)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
  check()
  return {
    seen,
    stop() {
      check()
      observer.disconnect()
    },
  }
}

// a の下（あと）に b がある（b は a の中ではない）。
function expectBelow(a: Element, b: Element): void {
  expect(a.contains(b)).toBe(false)
  expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
}

// 入力欄の近くの「送信」ボタン（スレッドの列と会話の列に 1 つずつあるので、入力欄から上へたどって探す）。
function sendNear(box: HTMLElement): HTMLElement {
  let el: HTMLElement | null = box
  while (el !== null) {
    const hits = within(el).queryAllByRole('button', { name: '送信' })
    if (hits.length === 1) {
      return hits[0] as HTMLElement
    }
    if (hits.length > 1) {
      break
    }
    el = el.parentElement
  }
  throw new Error('入力欄の近くに「送信」がない')
}

// ====================================================================
// 「会話の列」と「スレッドの列」の違いを包む（表は同じ形。違うところだけここに書く）
// ====================================================================

type Ctx = {
  d: Driver
  env: Env
  gates: Gate[]
  sendGate: Gate
  calls: () => number
}

type LaunchOpts = { path?: string; conv?: number; narrow?: boolean; send?: 'hold' | 'network'; prepare?: (mw: MobileWorld) => void }

type Driver = {
  table: string
  kind: Kind
  // 開く場所。
  path: string
  // 検索の結果などから途中へ移る場所（本流は ?at=、スレッドは thread_at）と、そこで目立たせる行の本文。
  jumpPath: string
  jumpText: string
  // 読み込みの呼び出し（クエリなし）の名前と、読めたときの返事。
  key: (conv: number) => string
  ok: (mw: MobileWorld, conv: number) => () => Response
  // 読めたときに出る本文・一番下の行の文。
  loadedText: string
  lastText: string
  failedText: string
  notFoundText: RegExp
  // 入力欄の名前。
  boxName: string
  // 読み込みの呼び出し全部（取り直しもふくむ）を数える正規表現。
  re: RegExp
  // 「つながった」で、読めたあとに読み直す・知らせで取り直す、を数で確かめるか。
  countsResync: boolean
  countsNotice: boolean
  // 別の会話へ移る（行き先の読み込みは止める）。行き先の止めを返す。
  moveAway: (c: Ctx) => Promise<Gate>
  // 移ったあとの片づけ（会話の列：行き先が読めて出る。スレッドの列：スレッドを閉じると列ごと消える）。
  finishMove: (c: Ctx, destination: Gate) => Promise<void>
}

const threadOk = (mw: MobileWorld) => () => {
  const t = mw.w.thread
  return json(200, { parent: t?.parent, messages: t?.replies ?? [], has_older: false, has_newer: false, last_change: 0, last_seq: t?.lastSeq ?? 0 })
}

const convDriver: Driver = {
  table: '会話の列',
  kind: 'conversation',
  path: '/w/3/c/8',
  jumpPath: '/w/3/c/8?at=2',
  jumpText: '本文2',
  key: (conv) => MSG(conv),
  ok: (mw, conv) => () => mw.w.openPage(conv),
  loadedText: '本文1',
  lastText: '自分の本文',
  failedText: UNREACHABLE,
  notFoundText: /見つかりません/,
  boxName: 'メッセージ',
  re: /\/conversations\/8\/messages(\?|$)/,
  countsResync: true,
  countsNotice: true,
  async moveAway(c) {
    const g = gate()
    script(c.env.mw, MSG(9), () => c.env.mw.w.openPage(9), [{ gate: g, out: 'ok' }])
    await waitFor(() => expect(channelNav()).not.toBeNull())
    await c.env.user.click(listLink('dev'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    return g
  },
  async finishMove(_c, destination) {
    destination.open()
    await screen.findByText('本文1')
    await expectNoSkeleton()
  },
}

const REPLIES = (parent: number) => `GET /api/workspaces/3/conversations/8/messages/${parent}/replies`

const threadDriver: Driver = {
  table: 'スレッドの列',
  kind: 'thread',
  path: '/w/3/c/8?thread=2',
  jumpPath: '/w/3/c/8?thread=2&thread_at=1',
  jumpText: '返信1',
  key: () => REPLIES(2),
  ok: (mw) => threadOk(mw),
  loadedText: '返信1',
  lastText: '返信2',
  failedText: 'スレッドを読み込めませんでした。',
  notFoundText: /このメッセージは見つかりません。/,
  boxName: '返信',
  re: /\/messages\/2\/replies/,
  countsResync: false,
  countsNotice: false,
  async moveAway(c) {
    // 別の親のスレッドを開く（行き先の読み込みは止める）。
    const g = gate()
    script(c.env.mw, REPLIES(4), threadOk(c.env.mw), [{ gate: g, out: 'ok' }])
    await pushTo('/w/3/c/8?thread=4')
    await waitFor(() => expect(currentLocation()).toContain('thread=4'))
    return g
  },
  async finishMove(c) {
    // スレッドを閉じると、列ごと消える（仮の行も残らない）。
    await c.env.user.click(screen.getByRole('button', { name: 'スレッドを閉じる' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'スレッド' })).toBeNull())
    await expectNoSkeleton()
  },
}

// ---- 状態の作り方 ----

// 画面を出す。specs の n 番目が、読み込みの n 番目の呼び出しの返事（hold なら、gates[n].open() まで止める）。
async function launch(d: Driver, specs: StepSpec[], o: LaunchOpts = {}): Promise<Ctx> {
  const gates = specs.map(() => gate())
  const sendGate = gate()
  const conv = o.conv ?? 8
  let handle: { calls: () => number } = { calls: () => 0 }
  const env = start(o.path ?? d.path, {
    narrow: o.narrow,
    prepare: (mw) => {
      o.prepare?.(mw)
      handle = script(
        mw,
        d.key(conv),
        d.ok(mw, conv),
        specs.map((spec, i) => ({ gate: spec.hold ? gates[i] : undefined, out: spec.out })),
      )
      if (o.send === 'network') {
        mw.sendHandler = () => Promise.reject(new TypeError('Failed to fetch'))
      }
      if (o.send === 'hold') {
        mw.sendHandler = async (body) => {
          await sendGate.promise
          const made = { ...mk(5, me), body: (body as { body: string }).body }
          ;(mw.w.msgs[8] ??= []).push(made)
          return json(201, { message: made })
        }
      }
    },
  })
  return { d, env, gates, sendGate, calls: () => handle.calls() }
}

const H = (out: Out): StepSpec => ({ hold: true, out })
const N = (out: Out): StepSpec => ({ hold: false, out })

// 行 A：読み込み中（開いた直後）。仮の行が出るまで待つ。
async function openA(d: Driver, specs: StepSpec[] = [H('ok')], o: LaunchOpts = {}): Promise<Ctx> {
  const c = await launch(d, specs, o)
  await expectSkeleton(d.kind)
  return c
}

// 行 F：読めなかった（最初の呼び出しが届かない。2 番目の呼び出しは止めておく）。
async function openF(d: Driver, specs: StepSpec[] = [N('network'), H('ok')], o: LaunchOpts = {}): Promise<Ctx> {
  const c = await launch(d, specs, o)
  await screen.findByText(d.failedText)
  await expectNoSkeleton()
  return c
}

async function clickRetry(c: Ctx): Promise<void> {
  await c.env.user.click(await screen.findByRole('button', { name: RETRY }))
}

// 行 B：読み込み中（「もう一度試す」を押した）。
async function openB(d: Driver, specs: StepSpec[] = [N('network'), H('ok')]): Promise<Ctx> {
  const c = await openF(d, specs)
  await clickRetry(c)
  await expectSkeleton(d.kind)
  return c
}

async function findBox(c: Ctx): Promise<HTMLElement> {
  return screen.findByRole('textbox', { name: c.d.boxName })
}

async function typeAndSend(c: Ctx, text: string): Promise<void> {
  const box = await findBox(c)
  await c.env.user.type(box, text)
  await c.env.user.click(sendNear(box))
}

// 行 C：読み込み中で、薄いメッセージがある。読めなかった間に送り、（failed：送れなかった／sending：返事を待っている）、「もう一度試す」を押した。
// second：「もう一度試す」の読み込み（2 番目の呼び出し）の返事。
// second に StepSpec の並びを渡すと、2 番目以降の呼び出しの返事を細かく決められる（最初の呼び出しは届かない）。
async function openC(d: Driver, kind: 'failed' | 'sending', second: Out | StepSpec[] = 'ok'): Promise<Ctx> {
  const specs = typeof second === 'string' ? [N('network'), H(second)] : [N('network'), ...second]
  const c = await openF(d, specs, { send: kind === 'failed' ? 'network' : 'hold' })
  await typeAndSend(c, '送る文です')
  const name = kind === 'failed' ? '送れなかったメッセージ' : '送信中のメッセージ'
  await screen.findByRole('listitem', { name })
  await clickRetry(c)
  await expectSkeleton(d.kind)
  return c
}

function thinItems(): HTMLElement[] {
  return screen.queryAllByRole('listitem', { name: THIN_NAME })
}

// 薄いメッセージが、仮の行の下に出ている（見つかった入れ物と、「もう一度送る」「取り消す」）。
function expectThinFailedBelow(skeleton: HTMLElement): HTMLElement {
  const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
  expectBelow(skeleton, thin)
  expect(within(thin).getByRole('alert')).toHaveTextContent('送れませんでした')
  expect(within(thin).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
  expect(within(thin).getByRole('button', { name: '取り消す' })).toBeInTheDocument()
  return thin
}

// 読めたあと：本文が出て、仮の行がない。
async function expectLoaded(c: Ctx): Promise<void> {
  await screen.findByText(c.d.loadedText)
  await expectNoSkeleton()
}

// ---- 出来事の起こし方 ----

async function kick(c: Ctx): Promise<void> {
  await connect()
  c.env.mw.kickAndNotify(3)
  await screen.findByRole('heading', { name: /退出になりました|をやめました/ })
  await expectNoSkeleton()
}

async function expireLogin(c: Ctx): Promise<void> {
  await connect()
  c.env.mw.expireLogin()
  push({ type: 'channels', workspace_id: 3 })
  push({ type: 'members', workspace_id: 3 })
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  await expectNoSkeleton()
}

// 開いている会話（8）の新しいメッセージの知らせ。
function noticeMessage(): void {
  push({ type: 'message', workspace_id: 3, conversation_id: 8, seq: 6 })
}

// 「もう一度試す」が押された形のまま、移った先へ行ったあと、前の読み込みの返事が遅れて届いても出さない（前の読み込みを捨てる）。
async function expectSkeletonStays(c: Ctx, ms = 50): Promise<void> {
  await settleFor(ms)
  await expectSkeleton(c.d.kind)
}

// ====================================================================
// 表 1：会話の列（スレッドの列も同じ）。マスの中身
// ====================================================================

type Def = { expect: string; run: () => Promise<void> | void; todo?: string }
type Defs = Map<string, Def>
const key = (row: string, col: string) => `${row}｜${col}`

function convDefs(d: Driver): Defs {
  const defs: Defs = new Map()
  const def = (row: string, col: string, expectText: string, run: () => Promise<void> | void) => {
    defs.set(key(row, col), { expect: expectText, run })
  }
  const todo = (row: string, col: string, expectText: string, reason: string) => {
    defs.set(key(row, col), { expect: expectText, run: () => {}, todo: reason })
  }
  void todo

  // ---------- 行 A：読み込み中（開いた直後） ----------
  def(RA, C1, '仮の行を消してメッセージを出す。入力欄は作り直さない（書きかけも残る）。間に「文だけ」の瞬間がない', async () => {
    const c = await openA(d)
    const box = await findBox(c)
    await c.env.user.type(box, '書きかけ')
    const watch = watchGaps()
    c.gates[0].open()
    await expectLoaded(c)
    watch.stop()
    expect(watch.seen.sentenceOnly).toBe(false)
    expect(await findBox(c)).toBe(box)
    expect(box).toHaveValue('書きかけ')
  })
  def(RA, C2, '仮の行を消して「サーバーに届きません。…」と「もう一度試す」。「まだメッセージがありません」とは出さない', async () => {
    const c = await openA(d, [H('network')])
    c.gates[0].open()
    await screen.findByText(d.failedText)
    expect(screen.getByRole('button', { name: RETRY })).toBeInTheDocument()
    expect(screen.queryByText(/まだメッセージがありません|まだ返信がありません/)).toBeNull()
    await expectNoSkeleton()
  })
  def(RA, C3, '仮の行を消して「この会話は見つかりません。」などの文', async () => {
    const c = await openA(d, [H('404')])
    c.gates[0].open()
    await screen.findByText(d.notFoundText)
    await expectNoSkeleton()
  })
  def(RA, C4, '前の読み込みを捨て、移った先の仮の行から（前の返事が遅れて届いても出さない）', async () => {
    const c = await openA(d)
    const next = await d.moveAway(c)
    await expectSkeleton(d.kind)
    c.gates[0].open()
    await settleFor(60)
    await expectSkeleton(d.kind)
    expect(screen.queryByText(d.loadedText)).toBeNull()
    await d.finishMove(c, next)
  })
  def(RA, C5, '仮の行のまま（広げても狭めても。列の幅に合わせて縮むのは CSS）', async () => {
    const c = await openA(d)
    await c.env.vp.setNarrow(true)
    await expectSkeletonStays(c)
    await c.env.vp.setNarrow(false)
    await expectSkeletonStays(c)
  })
  def(RA, C6, '仮の行のまま。読めたあとに読み直す（今のまま）', async () => {
    const c = await openA(d)
    await connect()
    await expectSkeletonStays(c)
    c.gates[0].open()
    await expectLoaded(c)
    if (d.countsResync) {
      // 読み直しは、全部を読み直す形でも、新しい分だけを読む形（?after=）でもよい。読み込みの呼び出しが、最初の 1 回より増える。
      await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(1))
    }
  })
  def(RA, C7, '仮の行のまま。読めたあとに取り直す（今のまま）', async () => {
    const c = await openA(d)
    await connect()
    noticeMessage()
    await expectSkeletonStays(c)
    c.gates[0].open()
    await expectLoaded(c)
    if (d.countsNotice) {
      await waitFor(() => expect(fetchCalls(/\/conversations\/8\/messages\?after=/)).toBeGreaterThan(0))
    }
  })
  def(RA, C9, '退出の画面（今のまま）。仮の行は残らない', async () => {
    const c = await openA(d)
    await kick(c)
  })
  def(RA, C10, '今のまま（ログインの画面。中身ごと作り直し）。仮の行は残らない', async () => {
    const c = await openA(d)
    await expireLogin(c)
  })
  def(RA, C11, '光が止まる・動き出す（仮の行は出したまま）', async () => {
    const c = await openA(d)
    await c.env.motion.set(true)
    await expectSkeletonStays(c)
    await c.env.motion.set(false)
    await expectSkeletonStays(c)
  })

  // ---------- 行 B：読み込み中（「もう一度試す」・つながって自分で読み直し）。多くは行 A と同じ（同上） ----------
  def(RB, C1, '同上：仮の行を消してメッセージを出す。「もう一度試す」にフォーカスがあったときは入力欄へ', async () => {
    const c = await openB(d)
    const box = await findBox(c)
    c.gates[1].open()
    await expectLoaded(c)
    await waitFor(() => expect(box).toHaveFocus())
  })
  def(RB, C2, '同上：仮の行を消して「サーバーに届きません。…」と「もう一度試す」', async () => {
    const c = await openB(d, [N('network'), H('network')])
    c.gates[1].open()
    await screen.findByText(d.failedText)
    expect(screen.getByRole('button', { name: RETRY })).toBeInTheDocument()
    await expectNoSkeleton()
  })
  def(RB, C3, '同上：仮の行を消して「見つかりません」などの文', async () => {
    const c = await openB(d, [N('network'), H('404')])
    c.gates[1].open()
    await screen.findByText(d.notFoundText)
    await expectNoSkeleton()
  })
  def(RB, C4, '同上：前の読み込みを捨て、移った先の仮の行から', async () => {
    const c = await openB(d)
    const next = await d.moveAway(c)
    await expectSkeleton(d.kind)
    c.gates[1].open()
    await settleFor(60)
    await expectSkeleton(d.kind)
    expect(screen.queryByText(d.loadedText)).toBeNull()
    await d.finishMove(c, next)
  })
  def(RB, C5, '同上：仮の行のまま', async () => {
    const c = await openB(d)
    await c.env.vp.setNarrow(true)
    await expectSkeletonStays(c)
  })
  def(RB, C6, '同上：仮の行のまま。読めたあとに読み直す', async () => {
    const c = await openB(d)
    await connect()
    await expectSkeletonStays(c)
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RB, C7, '同上：仮の行のまま。読めたあとに取り直す', async () => {
    const c = await openB(d)
    await connect()
    noticeMessage()
    await expectSkeletonStays(c)
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RB, C8, 'もう一度読み込む（今のまま）。送った薄いメッセージは消え、読み込みの呼び出しが増える', async () => {
    const c = await openC(d, 'sending')
    const before = fetchCalls(d.re)
    c.sendGate.open()
    await waitFor(() => expect(thinItems()).toHaveLength(0))
    await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
    await expectSkeleton(d.kind)
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RB, C9, '同上：退出の画面', async () => {
    const c = await openB(d)
    await kick(c)
  })
  def(RB, C10, '同上：ログインの画面', async () => {
    const c = await openB(d)
    await expireLogin(c)
  })
  def(RB, C11, '同上：仮の行は出したまま', async () => {
    const c = await openB(d)
    await c.env.motion.set(true)
    await expectSkeletonStays(c)
    await c.env.motion.set(false)
    await expectSkeletonStays(c)
  })

  // ---------- 行 C：読み込み中で、薄いメッセージがある ----------
  def(RC, C1, 'メッセージの一番下に薄いメッセージ（送れなかったメッセージ・もう一度送る・取り消す）', async () => {
    const c = await openC(d, 'failed')
    const skeleton = await expectSkeleton(d.kind)
    const before = expectThinFailedBelow(skeleton)
    // 読み込み中に「もう一度送る」にフォーカスを置く。読めたあとも、同じ行・同じボタンのまま（作り直してフォーカスを失わない）。
    const resend = within(before).getByRole('button', { name: 'もう一度送る' })
    resend.focus()
    c.gates[1].open()
    await expectLoaded(c)
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    expectBelow(screen.getByText(d.lastText), thin)
    expect(thin).toBe(before)
    expect(document.activeElement).toBe(resend)
  })
  def(RC, C2, '「サーバーに届きません。…」と「もう一度試す」の下に薄いメッセージ（今の読めなかったときの形）', async () => {
    const c = await openC(d, 'failed', 'network')
    const before = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    const resend = within(before).getByRole('button', { name: 'もう一度送る' })
    resend.focus()
    c.gates[1].open()
    const text = await screen.findByText(d.failedText)
    const retry = screen.getByRole('button', { name: RETRY })
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    expectBelow(text, thin)
    expectBelow(retry, thin)
    await expectNoSkeleton()
    // 読めなかった形に変わっても、同じ行・同じボタンのまま（フォーカスを失わない）。
    expect(thin).toBe(before)
    expect(document.activeElement).toBe(resend)
  })
  def(RC, C3, '今の決まり：仮の行を消して「見つかりません」の文（書きかけの知らせの枠などは今のまま）', async () => {
    const c = await openC(d, 'failed', '404')
    c.gates[1].open()
    await screen.findByText(d.notFoundText)
    await expectNoSkeleton()
  })
  def(RC, C4, '移った先では、その会話の薄いメッセージだけ（前の会話の薄いメッセージは出ない）。仮の行から', async () => {
    const c = await openC(d, 'failed')
    const next = await d.moveAway(c)
    await expectSkeleton(d.kind)
    expect(thinItems()).toHaveLength(0)
    next.open()
  })
  def(RC, C5, '同上（仮の行のまま）。薄いメッセージも仮の行の下に出たまま', async () => {
    const c = await openC(d, 'failed')
    await c.env.vp.setNarrow(true)
    await expectSkeletonStays(c)
    expectThinFailedBelow(await expectSkeleton(d.kind))
  })
  def(RC, C6, '同上（仮の行のまま・読めたあとに読み直す）。薄いメッセージも出たまま', async () => {
    const c = await openC(d, 'failed')
    await connect()
    await expectSkeletonStays(c)
    expectThinFailedBelow(await expectSkeleton(d.kind))
  })
  def(RC, C7, '同上（仮の行のまま・読めたあとに取り直す）。薄いメッセージも出たまま', async () => {
    const c = await openC(d, 'failed')
    await connect()
    noticeMessage()
    await expectSkeletonStays(c)
    expectThinFailedBelow(await expectSkeleton(d.kind))
  })
  def(RC, C8, '薄いメッセージを消して、もう一度読み込む（読み込みの呼び出しが増える）', async () => {
    const c = await openC(d, 'sending')
    const skeleton = await expectSkeleton(d.kind)
    const sending = screen.getByRole('listitem', { name: '送信中のメッセージ' })
    expectBelow(skeleton, sending)
    const before = fetchCalls(d.re)
    c.sendGate.open()
    await waitFor(() => expect(thinItems()).toHaveLength(0))
    await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
  })
  def(RC, C9, '同上：退出の画面（書きかけは退出の画面に出る）', async () => {
    const c = await openC(d, 'failed')
    await kick(c)
    expect(document.body.textContent ?? '').toContain('送る文です')
  })
  def(RC, C10, '同上：ログインの画面', async () => {
    const c = await openC(d, 'failed')
    await expireLogin(c)
  })
  def(RC, C11, '同上：仮の行は出したまま（薄いメッセージは動かさない＝同じ要素のまま）', async () => {
    const c = await openC(d, 'failed')
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    await c.env.motion.set(true)
    await expectSkeletonStays(c)
    expect(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).toBe(thin)
    await c.env.motion.set(false)
    expect(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).toBe(thin)
  })

  // ---------- 行 E：読めた（仮の行は出さない） ----------
  def(RE, C3, '今のまま（消されたチャンネルの知らせの枠など）。仮の行の決まりは動かさない', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    await connect()
    c.env.mw.deleteChannelAndNotify(8)
    await screen.findByText('#random は削除されました')
  })
  def(RE, C4, '移った先の仮の行から', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    const next = await d.moveAway(c)
    await expectSkeleton(d.kind)
    await d.finishMove(c, next)
  })
  def(RE, C5, '今のまま（本文が出たまま。仮の行は出さない）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    const watch = watchGaps()
    await c.env.vp.setNarrow(true)
    await settleFor(40)
    await c.env.vp.setNarrow(false)
    await settleFor(40)
    watch.stop()
    expect(watch.seen.skeletonEver).toBe(false)
    expect(screen.getByText(d.loadedText)).toBeInTheDocument()
  })
  def(RE, C6, '取り直す（仮の行は出さない）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    const before = fetchCalls(d.re)
    const watch = watchGaps()
    await connect()
    if (d.countsResync) {
      await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
    }
    await settleFor(40)
    watch.stop()
    expect(watch.seen.skeletonEver).toBe(false)
    expect(screen.getByText(d.loadedText)).toBeInTheDocument()
  })
  def(RE, C7, '同上（取り直す。仮の行は出さない。「取り直す」と「同上」は、左の列を指すと読んだ）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    await connect()
    await settleFor(40)
    const before = fetchCalls(d.re)
    const watch = watchGaps()
    noticeMessage()
    if (d.countsNotice) {
      await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
    }
    await settleFor(40)
    watch.stop()
    expect(watch.seen.skeletonEver).toBe(false)
    expect(screen.getByText(d.loadedText)).toBeInTheDocument()
  })
  def(RE, C8, '一番下に足す（仮の行は出さない）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    const watch = watchGaps()
    await typeAndSend(c, '足す文です')
    await waitFor(() => expect(thinItems()).toHaveLength(0))
    await settleFor(40)
    watch.stop()
    expect(watch.seen.skeletonEver).toBe(false)
    if (d.kind === 'conversation') {
      expectBelow(screen.getByText(d.lastText), await screen.findByText('足す文です'))
    }
  })
  def(RE, C9, '同上：退出の画面（仮の行は出さない）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    await kick(c)
  })
  def(RE, C10, '同上：ログインの画面（仮の行は出さない）', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    await expireLogin(c)
  })
  def(RE, C11, '（仮の行がない）本文は出たまま・仮の行は出ない', async () => {
    const c = await launch(d, [N('ok')])
    await expectLoaded(c)
    await c.env.motion.set(true)
    await settleFor(40)
    await expectNoSkeleton()
    expect(screen.getByText(d.loadedText)).toBeInTheDocument()
    await c.env.motion.set(false)
    await expectNoSkeleton()
  })

  // ---------- 行 F：読めなかった ----------
  def(RF, C4, '移った先の仮の行から（「サーバーに届きません。…」は消える）', async () => {
    const c = await openF(d)
    const next = await d.moveAway(c)
    await expectSkeleton(d.kind)
    expect(screen.queryByText(d.failedText)).toBeNull()
    await d.finishMove(c, next)
  })
  def(RF, C5, '今のまま（「サーバーに届きません。…」と「もう一度試す」のまま。仮の行は出さない）', async () => {
    const c = await openF(d)
    await c.env.vp.setNarrow(true)
    await settleFor(40)
    expect(screen.getByText(d.failedText)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: RETRY })).toBeInTheDocument()
    await expectNoSkeleton()
  })
  def(RF, C6, '自分で読み直す → 読み込み中（仮の行）。読めたら本文', async () => {
    const c = await openF(d)
    await connect()
    await expectSkeleton(d.kind)
    expect(screen.queryByText(d.failedText)).toBeNull()
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RF, C7, d.kind === 'thread'
    ? '何もしない（本流の新着の知らせは、スレッドの列には関係がない）。仮の行は出さない・読み込みを増やさない'
    : '0〜99ms ずらして、自分で読み直す（Q-510・Q-519・Q-584）→ 読み込み中（仮の行）。読めたら本文', async () => {
    // つなぐ（hello）と読み直しが始まるので、つなぐのは、最初の読み込みを止めている間に済ませる。
    const c = await launch(d, [H('network'), H('ok')])
    if (d.kind === 'thread') {
      await connect()
      c.gates[0].open()
      await screen.findByText(d.failedText)
      await settleFor(80)
      const before = fetchCalls(d.re)
      const watch = watchGaps()
      noticeMessage()
      // ずらす長さ（最長 0.2 秒）より長く待っても、読み直さない。
      await settleFor(300)
      watch.stop()
      expect(watch.seen.skeletonEver).toBe(false)
      expect(fetchCalls(d.re)).toBe(before)
      expect(screen.getByText(d.failedText)).toBeInTheDocument()
      return
    }
    await connect()
    c.gates[0].open()
    await screen.findByText(d.failedText)
    await settleFor(80)
    await screen.findByText(d.failedText)
    const before = fetchCalls(d.re)
    noticeMessage()
    // ずらす長さは 0〜99ms（Q-584）。0.2 秒を過ぎるまでに読み直しが 1 回だけ始まる。
    await waitFor(() => expect(fetchCalls(d.re)).toBe(before + 1), { timeout: 1000 })
    await expectSkeleton(d.kind)
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RF, C8, '読み込み中（仮の行）へ（送った返事が届くと読み直す）', async () => {
    const c = await openF(d, [N('network'), H('ok')], { send: 'hold' })
    await typeAndSend(c, '送る文です')
    await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    c.sendGate.open()
    await expectSkeleton(d.kind)
    c.gates[1].open()
    await expectLoaded(c)
  })
  def(RF, C9, '同上：退出の画面（仮の行は出さない）', async () => {
    const c = await openF(d)
    await kick(c)
  })
  def(RF, C10, '同上：ログインの画面（仮の行は出さない）', async () => {
    const c = await openF(d)
    await expireLogin(c)
  })
  def(RF, C11, '（仮の行がない）「サーバーに届きません。…」のまま・仮の行は出ない', async () => {
    const c = await openF(d)
    await c.env.motion.set(true)
    await settleFor(40)
    await expectNoSkeleton()
    expect(screen.getByText(d.failedText)).toBeInTheDocument()
    await c.env.motion.set(false)
    await expectNoSkeleton()
  })

  return defs
}

// 行 D：会話の確かめの途中（会話の列だけ。一覧にない会話 50 をサーバーに確かめている間）。
function checkingDefs(d: Driver, defs: Defs): void {
  const def = (col: string, expectText: string, run: () => Promise<void> | void) => {
    defs.set(key(RD, col), { expect: expectText, run })
  }
  const GONE = '/w/3/c/50'
  const openD = async (specs: StepSpec[] = [H('ok')]) => {
    const c = await launch(d, specs, {
      path: GONE,
      conv: 50,
      // 一覧にない会話 50 は、確かめが通れば、鈴木さんのメッセージが 1 つある会話。
      prepare: (mw) => {
        mw.w.msgs[50] = [mk(1, jiro)]
      },
    })
    await expectSkeleton('conversation')
    return c
  }
  // 確かめが済んだあとの形：会話（本文）・消されたチャンネルの場所・見つからない、のどれか。仮の行は残らない。
  const expectChecked = async () => {
    await waitFor(() => expect(document.body.textContent ?? '').toMatch(/本文1|見つかりません|削除されました/))
    await expectNoSkeleton()
  }
  def(C1, '確かめの結果で、読み込み中の仮の行が続く（間に文をはさまない）→ 会話。「文だけ」の瞬間がない', async () => {
    const c = await openD()
    const watch = watchGaps()
    c.gates[0].open()
    await expectChecked()
    watch.stop()
    expect(watch.seen.sentenceOnly).toBe(false)
  })
  def(C2, '仮の行を消して、確かめの失敗（今のまま：「サーバーに届きません。…」と「もう一度試す」）', async () => {
    const c = await openD([H('network')])
    c.gates[0].open()
    await screen.findByRole('button', { name: RETRY })
    await expectNoSkeleton()
  })
  def(C3, '消されたチャンネルの場所・「見つかりません」（今のまま）。仮の行は残らない', async () => {
    const c = await openD([H('404')])
    c.gates[0].open()
    await screen.findByText(/見つかりません/)
    await expectNoSkeleton()
  })
  def(C4, '同上（移った先では、その会話の薄いメッセージだけ。仮の行は移った先のものから）', async () => {
    const c = await openD()
    const next = await d.moveAway(c)
    await expectSkeleton('conversation')
    expect(thinItems()).toHaveLength(0)
    c.gates[0].open()
    await settleFor(60)
    await expectSkeleton('conversation')
    next.open()
  })
  def(C5, '同上（仮の行のまま）', async () => {
    const c = await openD()
    await c.env.vp.setNarrow(true)
    await expectSkeletonStays(c)
  })
  def(C6, '確かめを続ける（今のまま）。仮の行のまま', async () => {
    const c = await openD()
    await connect()
    await expectSkeletonStays(c)
    c.gates[0].open()
    await expectChecked()
  })
  def(C9, '同上：退出の画面（今のまま）。仮の行は残らない', async () => {
    const c = await openD()
    await kick(c)
  })
  def(C10, '同上：ログインの画面。仮の行は残らない', async () => {
    const c = await openD()
    await expireLogin(c)
  })
  def(C11, '同上：仮の行は出したまま', async () => {
    const c = await openD()
    await c.env.motion.set(true)
    await expectSkeletonStays(c)
    await c.env.motion.set(false)
    await expectSkeletonStays(c)
  })
}

// ====================================================================
// 行 G・H：途中へ移る（?at=・thread_at）。行 A・C と同じ決まりのマスは、同じ中身を「途中へ移る場所」で動かす
// ====================================================================

// 目立たせている行（F-19。3 秒）。
function highlightedRow(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-highlight="true"]')
}

// 途中を出す読み込み（?around=）の呼び出しの数。
function aroundCalls(): number {
  return fetchCalls(/[?&]around=/)
}

function jumpDefs(d: Driver, defs: Defs): void {
  const jd: Driver = { ...d, path: d.jumpPath }
  const copy = convDefs(jd)
  for (const col of COLS) {
    for (const [from, to] of [
      [RA, RG],
      [RC, RH],
    ] as const) {
      const found = copy.get(key(from, col))
      if (found !== undefined) {
        defs.set(key(to, col), { ...found, expect: `（途中へ移る）${found.expect}` })
      }
    }
  }
  const def = (row: string, col: string, expectText: string, run: () => Promise<void> | void) => {
    defs.set(key(row, col), { expect: expectText, run })
  }

  def(RG, C1, '仮の行を消し、そのメッセージを出して目立たせる（途中を出す返事）。間に「文だけ」の瞬間がない', async () => {
    const c = await openA(jd, [H('middle')])
    const watch = watchGaps()
    c.gates[0].open()
    await expectLoaded(c)
    await waitFor(() => expect(highlightedRow()?.textContent ?? '').toContain(d.jumpText))
    watch.stop()
    expect(watch.seen.sentenceOnly).toBe(false)
    // 読み込みの呼び出しは、移る先のまわり（?around=）を読んでいる。
    expect(aroundCalls()).toBeGreaterThan(0)
  })
  def(RH, C1, '仮の行を消してメッセージを出す。薄いメッセージは作り直さず同じ行のまま。フォーカスは、枠の中にあれば移った先の行へ（F-19。どこにも落とさない）', async () => {
    const c = await openC(jd, 'failed', 'middle')
    const skeleton = await expectSkeleton(d.kind)
    const before = expectThinFailedBelow(skeleton)
    const resend = within(before).getByRole('button', { name: 'もう一度送る' })
    resend.focus()
    c.gates[1].open()
    await expectLoaded(c)
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
    expect(thin).toBe(before)
    // 移った先の行を目立たせ、フォーカスもそこへ（F-19「返事でフォーカスを移すとき」。画面設計書 4.8 の「フォーカスを失わない」は、
    // 同じ行のまま作り直さない、の意味に読む）。ボタンが消えてフォーカスが body に落ちることはない。
    await waitFor(() => expect(highlightedRow()).not.toBeNull())
    expect(document.activeElement).toBe(highlightedRow())
    expect(document.activeElement).not.toBe(document.body)
  })
  def(RH, C3, '仮の行を消して「見つかりません」などの文。送れなかった文は隠さない（Q-836。会話の列は薄いメッセージのまま、スレッドの列は知らせの枠へ）', async () => {
    const c = await openC(jd, 'failed', '404')
    c.gates[1].open()
    await screen.findByText(d.notFoundText)
    await expectNoSkeleton()
    expect(document.body.textContent).toContain('送る文です')
    expect(thinItems()).toHaveLength(d.kind === 'thread' ? 0 : 1)
  })
  // Q-240：途中へ移る読み込みの間に、自分の送信が送れた。
  def(RH, C8, '薄いメッセージを消し、移る先のまわりを出さず、仮の行のまま最新 50 件を読み直す（Q-240。間に文をはさまない）', async () => {
    const c = await openC(jd, 'sending', [H('middle'), H('ok')])
    await expectSkeleton(d.kind)
    const aroundBefore = aroundCalls()
    const before = fetchCalls(d.re)
    const watch = watchGaps()
    c.sendGate.open()
    await waitFor(() => expect(thinItems()).toHaveLength(0))
    // 送れた：移る先のまわりを読むのをやめて、最新を読み直す（読み込みの呼び出しが増え、?around= は増えない）。仮の行のまま。
    await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
    expect(aroundCalls()).toBe(aroundBefore)
    await expectSkeleton(d.kind)
    // やめた、移る先のまわりの返事が遅れて届いても、出さない（仮の行のまま・目立たせる行もない）。
    c.gates[1].open()
    await settleFor(60)
    await expectSkeleton(d.kind)
    expect(highlightedRow()).toBeNull()
    c.gates[2].open()
    await expectLoaded(c)
    watch.stop()
    expect(watch.seen.sentenceOnly).toBe(false)
    expect(highlightedRow()).toBeNull()
  })
}

// ====================================================================
// 表 2：足した出来事（読み込み中の間に、薄いメッセージ・入力欄を操作した・入力欄の場所が変わった）
// ====================================================================

// 送った文の合言葉（POST の client_key）。送った順。
function sentKeys(): string[] {
  return vi
    .mocked(globalThis.fetch)
    .mock.calls.filter(([input, init]) => (init?.method ?? 'GET') === 'POST' && /\/conversations\/\d+\/messages$/.test(String(input)))
    .map(([, init]) => (JSON.parse(String(init?.body)) as { client_key: string }).client_key)
}

// 送れる状態にする（送ると、すぐ届く。止めるときは止め付き）。
function sendWorks(c: Ctx, held = false): void {
  c.env.mw.sendHandler = async (body) => {
    if (held) {
      await c.sendGate.promise
    }
    const made = { ...mk(5, me), body: (body as { body: string }).body }
    ;(c.env.mw.w.msgs[8] ??= []).push(made)
    return json(201, { message: made })
  }
}

// 入力欄の場所が変わる出来事：自分がチャンネル 8 から抜けた（入力欄が「参加する」に変わる）。
async function leaveChannel(c: Ctx, connected = false): Promise<void> {
  // つないでいなければ、つなぐ（つなぐと「つながった」で読み直しが始まるので、読めなかった形のときは先につないでおく）。
  if (!connected) {
    await connect()
  }
  c.env.mw.w.channels = c.env.mw.w.channels.map((ch) => (ch.id === 8 ? { ...ch, joined: false } : ch))
  push({ type: 'channels', workspace_id: 3 })
}

async function expectJoinInstead(c: Ctx): Promise<void> {
  await screen.findAllByRole('button', { name: '参加する' })
  await waitFor(() => expect(screen.queryByRole('textbox', { name: c.d.boxName })).toBeNull())
}

// 同じ中身を、読み込み中のいくつかの形で順に動かす（形のあいだで画面を片づける）。
async function eachOf<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (const [i, item] of items.entries()) {
    if (i > 0) {
      // 前の形で覚えた書きかけ・送れなかった文を持ち越さない（画面を片づけ、覚える場所も空にして、新しく始める）。
      cleanup()
      localStorage.clear()
      sessionStorage.clear()
    }
    await run(item)
  }
}

// 「読めた」「読めなかった」の形で、送れなかった薄いメッセージがある状態。
async function openReadWithFailed(d: Driver, state: 'ready' | 'failed'): Promise<Ctx> {
  const c = state === 'ready' ? await launch(d, [N('ok')], { send: 'network' }) : await openF(d, [N('network'), H('ok')], { send: 'network' })
  if (state === 'ready') {
    await expectLoaded(c)
  }
  await typeAndSend(c, '送る文です')
  await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
  return c
}

function addedDefs(d: Driver): Defs {
  const defs: Defs = new Map()
  const def = (row: string, col: string, expectText: string, run: () => Promise<void> | void) => {
    defs.set(key(row, col), { expect: expectText, run })
  }
  const jd: Driver = { ...d, path: d.jumpPath }
  // 読み込み中の形：開いた直後・「もう一度試す」・途中へ移る。
  const loadings: { name: string; open: () => Promise<Ctx> }[] = [
    { name: '開いた直後', open: () => openA(d) },
    { name: '「もう一度試す」', open: () => openB(d) },
    { name: '途中へ移る', open: () => openA(jd) },
  ]
  // 薄いメッセージがある形：ふつう・途中へ移る。
  const withThin: { name: string; dr: Driver }[] = [
    { name: 'ふつう', dr: d },
    { name: '途中へ移る', dr: jd },
  ]

  def(XR1, X3, '仮の行のまま。入力欄の場所だけ、今の決まりで変わる（抜けた → 入力欄が「参加する」に変わる）', async () => {
    await eachOf(loadings, async ({ open }) => {
      const c = await open()
      await leaveChannel(c)
      await expectJoinInstead(c)
      await expectSkeleton(d.kind)
    })
  })

  def(XR2, X1, '同じ合言葉で送り直す。仮の行のまま、薄いメッセージは「送っています…」の同じ行。届いたら、薄いメッセージを消し、仮の行のまま、もう一度読み込む', async () => {
    await eachOf(withThin, async ({ dr }) => {
      const c = await openC(dr, 'failed')
      const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
      const firstKey = sentKeys()[0]
      sendWorks(c, true)
      await c.env.user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))
      const sending = await screen.findByRole('listitem', { name: '送信中のメッセージ' })
      expect(sending).toBe(thin)
      expect(sending).toHaveTextContent('送っています…')
      await expectSkeleton(d.kind)
      // 合言葉は、最初に送ったときと同じ。
      expect(sentKeys()).toEqual([firstKey, firstKey])
      const before = fetchCalls(d.re)
      c.sendGate.open()
      await waitFor(() => expect(thinItems()).toHaveLength(0))
      await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
      await expectSkeleton(d.kind)
    })
  })
  def(XR2, X2, '薄いメッセージと合言葉を捨て（文は入力欄に戻さない）、仮の行のまま。フォーカスは入力欄へ', async () => {
    await eachOf(withThin, async ({ dr }) => {
      const c = await openC(dr, 'failed')
      const box = await findBox(c)
      const firstKey = sentKeys()[0]
      await c.env.user.click(within(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).getByRole('button', { name: '取り消す' }))
      await waitFor(() => expect(thinItems()).toHaveLength(0))
      await expectSkeleton(d.kind)
      await waitFor(() => expect(box).toHaveFocus())
      expect(box).toHaveValue('')
      // 合言葉は捨てた：読めたあとに同じ文を送り直しても、前の合言葉ではない。
      c.gates[1].open()
      await expectLoaded(c)
      await c.env.user.type(box, '送る文です')
      await c.env.user.click(sendNear(box))
      await waitFor(() => expect(sentKeys()).toHaveLength(2))
      expect(sentKeys()[1]).not.toBe(firstKey)
    })
  })
  def(XR2, X3, '仮の行と薄いメッセージのまま（同じ行）。入力欄の場所だけ、今の決まりで変わる（抜けた → 「参加する」）', async () => {
    await eachOf(withThin, async ({ dr }) => {
      const c = await openC(dr, 'failed')
      const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })
      await leaveChannel(c)
      await expectJoinInstead(c)
      await expectSkeleton(d.kind)
      expect(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).toBe(thin)
    })
  })

  def(XR4, X1, '今のまま（仮の行は出さない）。読めなかった間に送れたら、読み込み中（仮の行）へ', async () => {
    await eachOf(['ready', 'failed'] as const, async (state) => {
      const c = await openReadWithFailed(d, state)
      sendWorks(c)
      const watch = watchGaps()
      await c.env.user.click(within(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).getByRole('button', { name: 'もう一度送る' }))
      await waitFor(() => expect(thinItems()).toHaveLength(0))
      if (state === 'failed') {
        await expectSkeleton(d.kind)
        c.gates[1].open()
        await expectLoaded(c)
      } else {
        await settleFor(40)
        expect(watch.seen.skeletonEver).toBe(false)
      }
      watch.stop()
    })
  })
  def(XR4, X2, '今のまま（仮の行は出さない）。文は入力欄に戻さず、フォーカスは入力欄へ', async () => {
    await eachOf(['ready', 'failed'] as const, async (state) => {
      const c = await openReadWithFailed(d, state)
      const box = await findBox(c)
      const watch = watchGaps()
      await c.env.user.click(within(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).getByRole('button', { name: '取り消す' }))
      await waitFor(() => expect(thinItems()).toHaveLength(0))
      await waitFor(() => expect(box).toHaveFocus())
      expect(box).toHaveValue('')
      await settleFor(40)
      watch.stop()
      expect(watch.seen.skeletonEver).toBe(false)
      if (state === 'failed') {
        expect(screen.getByText(d.failedText)).toBeInTheDocument()
      }
    })
  })
  def(XR4, X3, '今のまま（仮の行は出さない）。入力欄の場所だけ、今の決まりで変わる（抜けた → 「参加する」）', async () => {
    await eachOf(['ready', 'failed'] as const, async (state) => {
      // 読めなかった形：つないだあとの読み直しも届かない（つないだら読み直し → また届かない → 読めなかったに戻る）。
      const c = await launch(d, [state === 'ready' ? N('ok') : N('network')])
      if (state === 'ready') {
        await connect()
        await expectLoaded(c)
      } else {
        await screen.findByText(d.failedText)
        await connect()
        await settleFor(80)
        await screen.findByText(d.failedText)
      }
      await settleFor(40)
      const watch = watchGaps()
      await leaveChannel(c, true)
      await expectJoinInstead(c)
      await settleFor(40)
      watch.stop()
      expect(watch.seen.skeletonEver).toBe(false)
      if (state === 'failed') {
        expect(screen.getByText(d.failedText)).toBeInTheDocument()
      }
    })
  })
  return defs
}

// ---- 表の全マスを、it・起きない・todo のどれかに入れる ----

function registerTable(table: string, rows: string[], cols: string[], defs: Defs): void {
  const notHappen = NOT_HAPPEN.filter((n) => n.table === table)
  describe(`4.8 仮の行の表：${table}`, () => {
    for (const row of rows) {
      for (const col of cols) {
        if (notHappen.some((n) => n.row === row && n.col === col)) {
          continue
        }
        const found = defs.get(key(row, col))
        if (found === undefined) {
          it(tableName(table, row, col, '（このマスのテストが書かれていない）'), () => {
            throw new Error('表のマスに、it も「起きない」も todo もない')
          })
        } else if (found.todo !== undefined) {
          it.todo(tableName(table, row, col, `${found.expect}（todo：${found.todo}）`))
        } else {
          it(tableName(table, row, col, found.expect), async () => found.run(), 30000)
        }
      }
    }
    it(`表の全マスが、it・起きないマスの一覧・todo のどれかに 1 つだけ入っている（${table}：${rows.length} 行 × ${cols.length} 列）`, () => {
      const notHappenKeys = notHappen.map((n) => key(n.row, n.col))
      const all = rows.flatMap((r) => cols.map((c) => key(r, c)))
      // 起きないマスの一覧に、表にないマスが入っていない。
      expect(notHappenKeys.filter((k) => !all.includes(k))).toEqual([])
      // 起きないマスに、it が重ねて書かれていない。
      expect(notHappenKeys.filter((k) => defs.has(k))).toEqual([])
      // it の定義に、表にないマスが入っていない。
      expect([...defs.keys()].filter((k) => !all.includes(k))).toEqual([])
      // 全部のマスが、どれかに入っている。
      expect(all.filter((k) => !defs.has(k) && !notHappenKeys.includes(k))).toEqual([])
    })
  })
}

// ====================================================================
// 表 3：スマホの幅で読み込み中のワークスペースの一覧の場所（4.1。「もう一度試す」を押した途中も）
// ====================================================================

const LA = '読み込み中'
const LB = '「もう一度試す」を押した途中'
const LC1 = '読めた'
const LC2 = '読めなかった'
const LC3 = '退出だった'
const LC4 = '幅が PC になった'
const LC5 = '「ワークスペースを選ぶ」・ワークスペースの行を押した'
const LC6 = '「もう一度試す」を続けて 2 回'
const LC7 = '「動きを減らす」を切りかえた'
const LCOLS = [LC1, LC2, LC3, LC4, LC5, LC6, LC7]

type ListCtx = { env: Env; gates: Gate[] }

// ws4：別のワークスペース（4）の読み込みを止める。決めないときは、すぐ返す。
async function listLaunch(specs: StepSpec[], ws4?: Gate): Promise<ListCtx> {
  const gates = specs.map(() => gate())
  const env = start('/w/3', {
    narrow: true,
    prepare: (mw) => {
      if (ws4 !== undefined) {
        script(
          mw,
          'GET /api/workspaces/4',
          () =>
            json(200, {
              workspace: { id: 4, name: 'デザイン' },
              conversations: [{ id: 30, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 3 }],
              is_owner: false,
              dms: [],
            }),
          [{ gate: ws4, out: 'ok' }],
        )
      }
      script(
        mw,
        WS3,
        () => mw.detail3(),
        specs.map((spec, i) => ({ gate: spec.hold ? gates[i] : undefined, out: spec.out })),
      )
    },
  })
  return { env, gates }
}

// 行 LA：読み込み中。「ワークスペースを選ぶ」が上に出ている（読めなかったときと同じ並び）。
async function listA(specs: StepSpec[] = [H('ok')], ws4?: Gate): Promise<ListCtx> {
  const c = await listLaunch(specs, ws4)
  await expectSkeleton('list')
  expect(pickButton()).not.toBeNull()
  return c
}

// 行 LB：「もう一度試す」を押した途中。押したボタンは同じ 1 つのまま、名前が「読み込んでいます…」になる。
async function listB(specs: StepSpec[] = [N('network'), H('ok')], ws4?: Gate): Promise<{ c: ListCtx; retry: HTMLElement }> {
  const c = await listLaunch(specs, ws4)
  const retry = await screen.findByRole('button', { name: RETRY })
  await c.env.user.click(retry)
  await expectSkeleton('list')
  expect(screen.getByRole('button', { name: LOADING })).toBe(retry)
  return { c, retry }
}

async function expectListReaches(c: ListCtx): Promise<void> {
  await waitKind('list')
  await expectNoSkeleton()
  expect(c.env.vp.narrow).toBe(true)
}

async function pickOtherWorkspace(c: ListCtx): Promise<void> {
  await c.env.user.click(pickButton() as HTMLElement)
  await c.env.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
  await waitFor(() => expect(currentLocation()).toBe('/w/4'))
}

function listDefs(): Defs {
  const defs: Defs = new Map()
  const def = (row: string, col: string, expectText: string, run: () => Promise<void> | void) => {
    defs.set(key(row, col), { expect: expectText, run })
  }

  def(LA, LC1, '仮の行を消して一覧（4.1）', async () => {
    const c = await listA()
    c.gates[0].open()
    await expectListReaches(c)
  })
  def(LA, LC2, '仮の行を消して「サーバーに届きません。…」と「もう一度試す」', async () => {
    const c = await listA([H('network')])
    c.gates[0].open()
    await screen.findByText(/サーバーに届きません。/)
    expect(screen.getByRole('button', { name: RETRY })).toBeInTheDocument()
    await expectNoSkeleton()
  })
  def(LA, LC3, '退出の画面', async () => {
    const c = await listA([H('kicked')])
    c.gates[0].open()
    await waitKind('exit')
    await expectNoSkeleton()
  })
  def(LA, LC4, 'PC の形（一覧の列はまだ出ない。「読み込んでいます…」の文だけ。仮の行は出さない。Q-349）', async () => {
    const c = await listA()
    await c.env.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(channelNav()).toBeNull()
    expect(screen.getAllByText(LOADING).length).toBeGreaterThan(0)
    expect(document.querySelectorAll('[data-skeleton]')).toHaveLength(0)
  })
  def(LA, LC5, '別のワークスペースへ移る：前の読み込みを捨て、移った先の仮の行から（4.3）', async () => {
    const g4 = gate()
    const c = await listA([H('ok')], g4)
    await pickOtherWorkspace(c)
    await expectSkeleton('list')
    // 前の読み込みの返事が遅れて届いても、前のワークスペースの一覧は出さない。
    c.gates[0].open()
    await settleFor(60)
    await expectSkeleton('list')
    expect(channelNav()).toBeNull()
    // 移った先が読めたら、移った先の一覧。
    g4.open()
    await expectListReaches(c)
    expect(within(channelNav() as HTMLElement).queryByRole('link', { name: /dev/ })).toBeNull()
    expect(listLink('general')).toBeInTheDocument()
  })
  def(LA, LC7, '光が止まる・動き出す（仮の行は出したまま）', async () => {
    const c = await listA()
    await c.env.motion.set(true)
    await settleFor(40)
    await expectSkeleton('list')
    await c.env.motion.set(false)
    await settleFor(40)
    await expectSkeleton('list')
  })

  def(LB, LC1, '同上：仮の行を消して一覧。フォーカスはワークスペースの名前へ', async () => {
    const { c } = await listB()
    c.gates[1].open()
    await expectListReaches(c)
    await waitFor(() => expect(document.activeElement?.textContent ?? '').toContain('開発チーム'))
  })
  def(LB, LC2, '同じボタンのまま「もう一度試す」に戻る（作り直さない）', async () => {
    const { c, retry } = await listB([N('network'), H('network')])
    c.gates[1].open()
    await screen.findByText(/サーバーに届きません。/)
    expect(screen.getByRole('button', { name: RETRY })).toBe(retry)
    await expectNoSkeleton()
  })
  def(LB, LC3, '同上：退出の画面', async () => {
    const { c } = await listB([N('network'), H('kicked')])
    c.gates[1].open()
    await waitKind('exit')
    await expectNoSkeleton()
  })
  def(LB, LC4, '同上（ボタンは同じ 1 つのまま「読み込んでいます…」。PC の形。仮の行は出さない）', async () => {
    const { c, retry } = await listB()
    await c.env.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('button', { name: LOADING })).toBe(retry)
    expect(document.querySelectorAll('[data-skeleton]')).toHaveLength(0)
  })
  def(LB, LC5, '別のワークスペースへ移る：前の読み込みを捨て、移った先の仮の行から。「もう一度試す」のボタンは出さない（4.3）', async () => {
    const g4 = gate()
    const { c, retry } = await listB([N('network'), H('ok')], g4)
    await pickOtherWorkspace(c)
    await expectSkeleton('list')
    // 押したボタン（「読み込んでいます…」の名前になっていたもの）は、もうない。移った先には出さない。
    expect(retry.isConnected).toBe(false)
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull()
    expect(screen.queryByRole('button', { name: LOADING })).toBeNull()
    c.gates[1].open()
    await settleFor(60)
    await expectSkeleton('list')
    expect(channelNav()).toBeNull()
    g4.open()
    await expectListReaches(c)
    expect(listLink('general')).toBeInTheDocument()
  })
  def(LB, LC6, '読むのは 1 回（ボタンは「読み込んでいます…」で押せない見た目。今のまま）', async () => {
    const c = await listLaunch([N('network'), H('ok')])
    const retry = await screen.findByRole('button', { name: RETRY })
    const before = fetchCalls(/\/api\/workspaces\/3$/)
    await c.env.user.click(retry)
    await c.env.user.click(retry)
    await settleFor(60)
    expect(fetchCalls(/\/api\/workspaces\/3$/)).toBe(before + 1)
    await expectSkeleton('list')
  })
  def(LB, LC7, '同上：仮の行は出したまま', async () => {
    const { c } = await listB()
    await c.env.motion.set(true)
    await settleFor(40)
    await expectSkeleton('list')
    await c.env.motion.set(false)
    await settleFor(40)
    await expectSkeleton('list')
  })
  return defs
}

// ====================================================================
// 3 つの表を登録する
// ====================================================================

const convTable = convDefs(convDriver)
checkingDefs(convDriver, convTable)
jumpDefs(convDriver, convTable)
registerTable('会話の列', ROWS_CONV, COLS, convTable)

const threadTable = convDefs(threadDriver)
jumpDefs(threadDriver, threadTable)
registerTable('スレッドの列', ROWS_THREAD, COLS, threadTable)

// 足した出来事の表（会話の列・スレッドの列）。
registerTable(X_CONV, XROWS_CONV, XCOLS, addedDefs(convDriver))
registerTable(X_THREAD, XROWS_THREAD, XCOLS, addedDefs(threadDriver))

registerTable('一覧の場所', [LA, LB], LCOLS, listDefs())

// ---- 「スレッドの列で違うところ」のうち、マスの外の足し分 ----

describe('4.8 仮の行の表：スレッドの列で違うところ（表の外の足し分）', () => {
  it.todo(
    '読めた × thread_at があれば、移った先（その返信）へフォーカス（F-14・今のまま）：返信へ移る確かめは jump.thread.test.tsx が既に持つ。仮の行を足したあとも崩れないかは、作ったあとに足す（偽物のサーバー mobileWorld が ?around= を「最新の分」で返すので、いまの道具では移った先を作れない）',
  )

  it('スレッドの列：仮の行は「スレッドの列」の中だけ。会話の列は読めたまま（本流の本文が出て、本流の仮の行は出ない）', async () => {
    const c = await launch(threadDriver, [H('ok')])
    await expectSkeleton('thread')
    await screen.findByText('本文1')
    expect(document.querySelectorAll('[data-skeleton="conversation"]')).toHaveLength(0)
    c.gates[0].open()
    await expectLoaded(c)
  })
})

// ---- 表の外：2 章の決まり（見分け・場所・今のままのもの） ----

describe('仮の行の見分け・出す場所（2 章・Q-349・Q-400）', () => {
  it('スマホの幅でも、会話の列に仮の行が出る（見分けの決まりも同じ）', async () => {
    await launch(convDriver, [H('ok')], { narrow: true })
    await expectSkeleton('conversation')
  })

  it('スマホの幅でも、スレッドの列に仮の行が出る（見分けの決まりも同じ）', async () => {
    await launch(threadDriver, [H('ok')], { narrow: true })
    await expectSkeleton('thread')
  })

  it('会話の列の読み込み中に、スレッドやワークスペース一覧の仮の行は出ない（種類が混ざらない）', async () => {
    await openA(convDriver)
    expect(document.querySelectorAll('[data-skeleton="thread"], [data-skeleton="list"]')).toHaveLength(0)
  })

  it('PC の幅で読み込み中のワークスペースは、今のまま「読み込んでいます…」の文（仮の行は出さない。Q-349）', async () => {
    const g = gate()
    start('/w/3', {
      narrow: false,
      prepare: (mw) => {
        script(mw, WS3, () => mw.detail3(), [{ gate: g, out: 'ok' }])
      },
    })
    await screen.findAllByText(LOADING)
    expect(document.querySelectorAll('[data-skeleton]')).toHaveLength(0)
    expect(switchButton()).toBeNull()
  })

  it('20 秒返事が来ないときも、仮の行を出し続け、20 秒後に「サーバーに届きません。…」と「もう一度試す」（読み込み中のまま止まらない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const timeout = (await import('./api/client.ts')).REQUEST_TIMEOUT_MS
      // 会話を読みに行った瞬間に印をつけ、20 秒のちょうど前後で見る（画面設計書 5・L-73）。
      // 手順が先に終わっても（仮の行は、読みに行くより先に出ることがある）、印がつくまで待ってから止まる。
      const clock = await freezeWhen(async () => {
        start('/w/3/c/8', {
          prepare: (mw) => {
            mw.w.overrides[MSG(8)] = freezing(
              (_body: unknown, signal?: AbortSignal | null) =>
                new Promise<Response>((_resolve, reject) => {
                  signal?.addEventListener('abort', () => reject(new DOMException('やめました', 'AbortError')))
                }),
            )
          },
        })
        await expectSkeleton('conversation')
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(clock.left(timeout) - 1)
      })
      // 時計を止めている間は waitFor が終わらないので、待たずにその場で見る（早すぎたら、すぐ落ちる）。
      expect(screen.queryByText(UNREACHABLE)).toBeNull()
      expect(document.querySelectorAll('[data-skeleton="conversation"]')).toHaveLength(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      // 20 秒ちょうどで、もう読めなかった形になっている（時計を戻す前に見る）。
      expect(screen.getByText(UNREACHABLE)).toBeInTheDocument()
      clock.resume()
      expect(screen.getByRole('button', { name: RETRY })).toBeInTheDocument()
      await expectNoSkeleton()
    } finally {
      vi.useRealTimers()
    }
  }, 30000)
})


// ---- 「スレッドの列で違うところ」の「見つからない・削除された」の 2 つ（親が見つからない／親が消されて返信もない） ----

describe('4.8 仮の行の表：スレッドの列で違うところ：見つからない・削除された', () => {
  for (const [place, path] of [
    ['開いた直後', threadDriver.path],
    ['途中へ移る（thread_at）', threadDriver.jumpPath],
  ] as const) {
    it(`親が見つからない（${place}）：仮の行を消して「このメッセージは見つかりません。」。入力欄は出さない`, async () => {
      const c = await launch(threadDriver, [H('404')], { path })
      await expectSkeleton('thread')
      c.gates[0].open()
      await screen.findByText('このメッセージは見つかりません。')
      await expectNoSkeleton()
      expect(screen.queryByRole('textbox', { name: threadDriver.boxName })).toBeNull()
    })

    it(`親が消されて返信もない（${place}）：親の場所に「このメッセージは削除されました。」。「見つかりません」は重ねない。入力欄は出さない`, async () => {
      const c = await launch(threadDriver, [H('parentGone')], { path })
      await expectSkeleton('thread')
      c.gates[0].open()
      await screen.findByText('このメッセージは削除されました。')
      await expectNoSkeleton()
      expect(screen.queryByText('このメッセージは見つかりません。')).toBeNull()
      expect(screen.queryByRole('textbox', { name: threadDriver.boxName })).toBeNull()
    })

    it(`親が消されて返信もない（${place}）：読み込み中に書いていた文があれば、知らせの枠に出る（F-14「親が消えたあとの返信」）`, async () => {
      const c = await launch(threadDriver, [H('parentGone')], { path })
      await expectSkeleton('thread')
      const box = await findBox(c)
      await c.env.user.type(box, '書いていた返信です')
      c.gates[0].open()
      await screen.findByText('このメッセージは削除されました。')
      await expectNoSkeleton()
      expect(await screen.findByRole('textbox', { name: '書いていた文' })).toHaveValue('書いていた返信です')
    })
  }
})

// ---- 途中へ移る読み込みの間に、自分の送信が送れた・「取り消す」を押した（Q-240） ----

describe('4.8 仮の行の表：途中へ移る × 足した出来事（Q-240）', () => {
  for (const d of [convDriver, threadDriver]) {
    it(`${d.table}：「取り消す」を押したら、移る先のまわりを出さず、仮の行のまま最新 50 件を読み直す（?around= は増えない）。フォーカスは入力欄へ`, async () => {
      const jd: Driver = { ...d, path: d.jumpPath }
      const c = await openC(jd, 'failed', [H('middle'), H('ok')])
      const box = await findBox(c)
      const aroundBefore = aroundCalls()
      const before = fetchCalls(d.re)
      const watch = watchGaps()
      await c.env.user.click(within(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).getByRole('button', { name: '取り消す' }))
      await waitFor(() => expect(thinItems()).toHaveLength(0))
      await waitFor(() => expect(box).toHaveFocus())
      await expectSkeleton(d.kind)
      // 途中を出す返事が来ても、移る先は出さず、最新を読み直す。
      c.gates[1].open()
      await waitFor(() => expect(fetchCalls(d.re)).toBeGreaterThan(before))
      expect(aroundCalls()).toBe(aroundBefore)
      c.gates[2].open()
      await expectLoaded(c)
      watch.stop()
      expect(watch.seen.sentenceOnly).toBe(false)
      expect(highlightedRow()).toBeNull()
    })
  }
})

// ---- 入力欄の場所が変わる：DM の相手がいなくなった（会話の列だけ） ----

describe('4.8 仮の行の表：足した出来事：DM の相手がいなくなった（会話の列だけ）', () => {
  const dmPath = { path: '/w/3/c/20', conv: 20 }
  const partnerLeaves = async (c: Ctx) => {
    await connect()
    const dm20 = c.env.mw.w.dms.find((x) => x.id === 20)
    if (dm20 === undefined) {
      throw new Error('DM 20 がない')
    }
    dm20.partner.active = false
    push({ type: 'members', workspace_id: 3 })
  }

  it('読み込み中（開いた直後）：仮の行のまま。入力欄が「この人はワークスペースにいません」に変わる', async () => {
    const c = await launch(convDriver, [H('ok')], dmPath)
    await expectSkeleton('conversation')
    await partnerLeaves(c)
    await screen.findByText('この人はワークスペースにいません')
    expect(screen.queryByRole('textbox', { name: convDriver.boxName })).toBeNull()
    await expectSkeleton('conversation')
  })

  it('読み込み中で、薄いメッセージがある：仮の行のまま。送れなかったメッセージがあると知らせる（F-12・L-204）', async () => {
    const c = await openF(convDriver, [N('network'), H('ok')], { ...dmPath, send: 'network' })
    await typeAndSend(c, '送る文です')
    await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    await clickRetry(c)
    await expectSkeleton('conversation')
    await partnerLeaves(c)
    await screen.findByText('この人はワークスペースにいません')
    expect(screen.queryByRole('textbox', { name: convDriver.boxName })).toBeNull()
    await expectSkeleton('conversation')
    // 文は薄いメッセージにある（読めると、一覧に出る）。
    expect(await screen.findByText('送れなかったメッセージがあります。')).toBeInTheDocument()
  })
})

// ---- Q-403：メッセージの枠（.ws-messages）を Tab で止めるか ----

describe('Q-403：読み込み中の、メッセージの枠の Tab の止まり方', () => {
  const frameOf = (el: HTMLElement): HTMLElement => el.closest('.ws-messages') as HTMLElement

  for (const d of [convDriver, threadDriver]) {
    for (const [place, path] of [
      ['開いた直後', d.path],
      ['途中へ移る', d.jumpPath],
    ] as const) {
      const frameName = d.kind === 'thread' ? 'スレッドのメッセージ' : '会話のメッセージ'
      it(`${d.table}（${place}）：仮の行だけのときは、枠を Tab で止めない（tabIndex が -1。region の名前も付けない）`, async () => {
        await openA({ ...d, path })
        const frame = frameOf(await expectSkeleton(d.kind))
        // 属性そのものが -1（何も付けないときも tabIndex は -1 と読めるので、属性で見る。Chrome は、属性のない、あふれた枠を止まり場所にする）。
        expect(frame).toHaveAttribute('tabindex', '-1')
        expect(frame.tabIndex).toBe(-1)
        expect(frame).not.toHaveAttribute('role')
        expect(frame).not.toHaveAttribute('aria-label')
      })

      it(`${d.table}（${place}）：薄いメッセージがあるときは、読めなかったときと同じく Tab で止まる枠（tabIndex 0・region・名前「${frameName}」）。取り消すと、また止めない`, async () => {
        const c = await openF({ ...d, path }, [N('network'), H('ok')], { send: 'network' })
        await typeAndSend(c, '送る文です')
        await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
        // 読めなかったときに、薄いメッセージがあれば、枠で止まる（今の決まり）。
        const failedFrame = frameOf(screen.getByRole('listitem', { name: '送れなかったメッセージ' }))
        expect(failedFrame.tabIndex).toBe(0)
        // 「もう一度試す」で読み込み中になっても、Tab の止まり方は変わらない。
        await clickRetry(c)
        const frame = frameOf(await expectSkeleton(d.kind))
        expect(frame.tabIndex).toBe(0)
        expect(frame).toHaveAttribute('role', 'region')
        expect(frame).toHaveAttribute('aria-label', frameName)
        expect(screen.getAllByRole('region', { name: frameName })).toContain(frame)
        // 取り消すと、薄いメッセージがなくなり、仮の行だけに戻る。
        await c.env.user.click(within(screen.getByRole('listitem', { name: '送れなかったメッセージ' })).getByRole('button', { name: '取り消す' }))
        await waitFor(() => expect(thinItems()).toHaveLength(0))
        await expectSkeleton(d.kind)
        await waitFor(() => expect(frame).toHaveAttribute('tabindex', '-1'))
        expect(frame).not.toHaveAttribute('role')
      })
    }
  }
})

// ---- PR ②の前のレビューで見つけたもの（12-22。Q-533・Q-534）----
// 新着の知らせ：本流はメッセージの知らせ、スレッドの列は返信が入った時の変わったものの知らせ。
function noticeFor(d: Driver): void {
  if (d.kind === 'thread') {
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
  } else {
    noticeMessage()
  }
}
describe('読めなかった・読み込み中に届いた新着の知らせで読み直す（Q-533・Q-534）', () => {
  it('スレッドの列が読めなかった間に、返信の知らせが来た：0〜99ms ずらして読み直す（Q-533・Q-584）', async () => {
    const d = threadDriver
    const c = await launch(d, [H('network'), H('ok')])
    await connect()
    c.gates[0].open()
    await screen.findByText(d.failedText)
    await settleFor(80)
    const before = fetchCalls(d.re)
    noticeFor(d)
    await waitFor(() => expect(fetchCalls(d.re)).toBe(before + 1), { timeout: 1000 })
    await expectSkeleton(d.kind)
    c.gates[1].open()
    await expectLoaded(c)
  }, 30000)

  for (const d of [convDriver, threadDriver]) {
    it(`${d.table}：別の人に替わって読めなかった（user_changed）間に新着の知らせが来ても、読み直さない（同じに断られるので、通信を出さない）`, async () => {
      const c = await launch(d, [H('userChanged'), H('ok')])
      await connect()
      c.gates[0].open()
      await settleFor(120)
      const before = fetchCalls(d.re)
      noticeFor(d)
      await settleFor(400)
      expect(fetchCalls(d.re)).toBe(before)
    }, 30000)

    it(`${d.table}：開いた読み込みの最中に新着の知らせが来て、読み込みが失敗した：ずらして 1 回読み直す（Q-534）`, async () => {
      const c = await launch(d, [H('500'), H('ok')])
      await connect()
      await settleFor(40)
      noticeFor(d)
      await settleFor(40)
      const before = fetchCalls(d.re)
      c.gates[0].open()
      await waitFor(() => expect(fetchCalls(d.re)).toBe(before + 1), { timeout: 1000 })
      await settleFor(300)
      // 1 回だけ（続けて読み直さない）。
      expect(fetchCalls(d.re)).toBe(before + 1)
      c.gates[1].open()
      await expectLoaded(c)
    }, 30000)

    it(`${d.table}：開いた読み込みが失敗しても、その間に知らせが来ていなければ、読み直さない（「もう一度試す」を待つ）`, async () => {
      const c = await launch(d, [H('500'), H('ok')])
      await connect()
      await settleFor(40)
      const before = fetchCalls(d.re)
      c.gates[0].open()
      await screen.findByRole('button', { name: RETRY })
      await settleFor(300)
      expect(fetchCalls(d.re)).toBe(before)
    }, 30000)
  }
})
