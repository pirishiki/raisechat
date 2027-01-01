import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation, json, renderApp } from './test/helpers.tsx'
import type { Handler } from './test/editWorld.tsx'
import {
  AFTER,
  BEFORE,
  J,
  LATEST_URL,
  back,
  channelDeleted410,
  down,
  frame,
  goTo,
  goToAgain,
  highlighted,
  mainButton,
  mainIds,
  mainRow,
  makeJumpWorld,
  notFound404,
  notFoundForever,
  openAt,
  openPushed,
  pageText,
  param,
  queryMainButton,
  queryMainRow,
  queryThreadButton,
  replyIds,
  replyRow,
  rep,
  setupJumpSuite,
  span,
  threadButton,
  toBottom,
  uniq,
  unauthenticated401,
  userChanged409,
  waitMainRow,
  waitNoParam,
  waitReplyRow,
} from './test/jumpWorld.tsx'
import { noticeOf, replyBox, sendReply, threadColumn } from './test/threadWorld.tsx'
import { connect, push, watch } from './test/unreadWorld.tsx'

// 「かたまり 16 ②-1：読み込みの返事を待つ間の出来事」の、全部の組み合わせのテスト。
// 根拠は、全マスの表（matrix16.md）と、features.md の F-19「途中を出している会話の列の細かいところ」（とくに
// 「読み込みの返事を待つ間に起きたこと」以降）・F-11 だけ。画面の部品のコードは読んでいない。
//
// テストの名前の付け方（表に番号がなかったので、ここで決めた）：
//   表 A のマス    M-（読み込み L2〜L5）（出来事 E0〜E7）-（結果 R1〜R5）  例 M-L3E1-R2
//   スレッド版は、同じ名前の頭に T- を付ける                              例 M-T-L3E1-R2
//   L1（開く・最新）の追加 2 マス  M-L1E3・M-L1E4（スレッド版は M-T-L1E3・M-T-L1E4）
//   表 B フォーカス M-B1〜   表 C 既読 M-C1〜   表 D 履歴 M-D1〜（本流だけ。B8 はスレッド）
// 本流とスレッドは同じ部品なので、同じテストを「モード」だけ替えて流す（番号は通し番号 seq で数える）。
// 待ち方：本物の時間は待たない。イベントループを何回か回すだけ（tick）。返事の順は、止めておく仕組み（gate）で決める。

const ctx = setupJumpSuite()
void ctx

type LName = 'L2' | 'L3' | 'L4' | 'L5'
type RName = 'R1' | 'R2' | 'R3' | 'R4' | 'R5'
type Pre = 'none' | 'sendHeld' | 'sendFailed'
type Move = 'at' | 'back' | 'conv'

const P = 100
const MSG_POST = 'POST /api/workspaces/3/conversations/7/messages'
const POST_RE = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/
const OLDER_FAILED = /古いメッセージを読み込めませんでした。/
const THREAD_LOAD_FAILED = 'スレッドを読み込めませんでした。'
const ERR_TEXTS = [J.NEWER_FAILED, J.LATEST_FAILED, OLDER_FAILED, J.UNREACHABLE, THREAD_LOAD_FAILED]
const EDITED = '待つ間の直し'
const SENT_TEXT = '待つ間に送る文'

const failure: Record<'R3' | 'R4' | 'R5', Handler> = { R3: down, R4: userChanged409, R5: notFoundForever }

// ---- 本流とスレッドの違い（番号は通し番号 seq で数える） ----

type Mode = {
  name: 'main' | 'thread'
  tag: string
  // 目標の通し番号（at / thread_at）
  A: number
  // 全部の通し番号の数（ふつう）
  N: number
  // R2（最新まで届く）のときの数
  N2: { L2: number; L3: number }
  // E6「別の at」・「戻る」の行き先、別の目標（問題 9 のテスト用）
  other: number
  back: number
  second: number
}

const MAIN: Mode = { name: 'main', tag: '', A: 150, N: 300, N2: { L2: 170, L3: 200 }, other: 50, back: 40, second: 160 }
const THREAD: Mode = { name: 'thread', tag: 'T-', A: 60, N: 200, N2: { L2: 70, L3: 100 }, other: 10, back: 20, second: 70 }
const MODES: Mode[] = [MAIN, THREAD]

// そのメッセージのまわり（前 25・後ろ 25。後ろは 24）の通し番号の範囲。
function win(n: number, total: number): [number, number] {
  return [Math.max(1, n - 25), Math.min(total, n + 24)]
}

function patternOf(m: Mode, l: LName, at = m.A): RegExp {
  if (m.name === 'main') {
    if (l === 'L2') {
      return new RegExp(`around=${at}$`)
    }
    return l === 'L3' ? AFTER : l === 'L4' ? LATEST_URL : BEFORE
  }
  if (l === 'L2') {
    return new RegExp(`/replies\\?around=${at}$`)
  }
  return l === 'L3' ? /\/replies\?after=/ : l === 'L4' ? /\/replies$/ : /\/replies\?before=/
}

function makeGate() {
  let open: () => void = () => {}
  const p = new Promise<void>((resolve) => {
    open = resolve
  })
  return {
    p,
    open: () => open(),
    handler: (async () => {
      await p
      return undefined
    }) as unknown as Handler,
  }
}

// イベントループを何回か回す（本物の時間は待たない）。
async function tick(n = 15): Promise<void> {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

function contiguous(ids: number[]): boolean {
  return ids.every((v, i) => i === 0 || v === (ids[i - 1] as number) + 1)
}

function without(ids: number[], drop: number[]): number[] {
  return ids.filter((n) => !drop.includes(n))
}

function noErrorTexts(): void {
  for (const t of ERR_TEXTS) {
    expect(screen.queryByText(t), `エラーの文「${t}」が出ている`).toBeNull()
  }
}

const rng = (a: number, b: number) => span(a, b)

// ---- 世界と、モードごとの手伝い ----

async function makeBase(m: Mode, N: number) {
  const w = makeJumpWorld({ count: m.name === 'main' ? N : 130 })
  if (m.name === 'thread') {
    for (let i = 1; i <= N; i++) {
      w.base.msgs.push(rep(1000 + i, P))
    }
  }
  const user = userEvent.setup()
  const isMain = m.name === 'main'
  const newOnes = () => w.base.msgs.filter((x) => x.parent_id === P && x.id >= 2000).length
  // 読み込みを止める直前の数（それまでの読み込みは数えない）。
  const base0 = { latest: 0, after: 0, reads: 0 }
  const idOf = (seq: number) => (isMain ? seq : seq <= N ? 1000 + seq : 2000 + (seq - N - 1))
  const rawLatest = () => (isMain ? w.latestCount() : w.replyQueries(P).filter((q) => q === '').length)
  const rawAfter = () => (isMain ? w.afterCount() : w.replyQueries(P).filter((q) => q.startsWith('after=')).length)
  const b = {
    m,
    w,
    user,
    N,
    isMain,
    path: (n: number | null) => (isMain ? (n === null ? '/w/3/c/7' : `/w/3/c/7?at=${n}`) : n === null ? `/w/3/c/7?thread=${P}` : `/w/3/c/7?thread=${P}&thread_at=${n}`),
    atKey: isMain ? 'at' : 'thread_at',
    // 出ている行の通し番号（上から）
    seqs: (): number[] => (isMain ? mainIds() : replyIds().map((id) => (id < 2000 ? id - 1000 : N + (id - 1999)))),
    row: (seq: number): HTMLElement => (isMain ? mainRow(seq) : replyRow(idOf(seq))),
    queryRow: (seq: number): HTMLElement | null => {
      if (isMain) {
        return queryMainRow(seq)
      }
      const li = threadColumn().querySelector(`li[data-msg-id="${idOf(seq)}"]`)
      return li instanceof HTMLElement ? li : null
    },
    waitRow: async (seq: number): Promise<HTMLElement> => (isMain ? waitMainRow(seq) : waitReplyRow(idOf(seq))),
    btn: (name: string): HTMLElement => (isMain ? mainButton(name) : threadButton(name)),
    qbtn: (name: string): HTMLElement | null => (isMain ? queryMainButton(name) : queryThreadButton(name)),
    // 正規表現で渡す文（読み足しの失敗）は、上の枠に出る。
    findText: async (text: string | RegExp): Promise<HTMLElement> => (isMain || text instanceof RegExp ? screen.findByText(text) : within(threadColumn()).findByText(text)),
    retryButton: (): HTMLElement => (isMain ? screen.getByRole('button', { name: J.RETRY }) : within(threadColumn()).getByRole('button', { name: J.RETRY })),
    queryRetry: (): HTMLElement | null => (isMain ? screen.queryByRole('button', { name: J.RETRY }) : within(threadColumn()).queryByRole('button', { name: J.RETRY })),
    // 開いたときの読み込みが失敗したときの文
    openFailedText: isMain ? J.UNREACHABLE : THREAD_LOAD_FAILED,
    topSeq: (): number => (isMain ? w.topSeq() : N + newOnes()),
    // サーバーに入れるだけ（知らせは送らない）。入った通し番号を返す。
    addQuiet: (): number => {
      if (isMain) {
        const n = w.topSeq() + 1
        w.addNewer(n, n)
        return n
      }
      w.base.replyExt(P, '待つ間の返信')
      return N + newOnes()
    },
    // サーバーに入れて、知らせも送る（ほかの人の発言）。
    addWithNotice: (): number => {
      const n = b.addQuiet()
      if (isMain) {
        push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: n })
      } else {
        push(noticeOf(w.base))
      }
      return n
    },
    edit: (seq: number) => w.base.editExt(idOf(seq), EDITED),
    del: (seq: number) => w.base.deleteExt(idOf(seq)),
    mark: () => {
      base0.latest = rawLatest()
      base0.after = rawAfter()
      base0.reads = w.readSeqs().length
    },
    reads: (): number[] => w.readSeqs().slice(base0.reads),
    count: {
      latest: () => rawLatest() - base0.latest,
      after: () => rawAfter() - base0.after,
      around: () => (isMain ? w.aroundCount() : w.replyQueries(P).filter((q) => q.startsWith('around=')).length),
    },
    inputValue: (): string => (isMain ? (screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement).value : (replyBox() as HTMLTextAreaElement).value),
    cancelButton: (): HTMLElement => (isMain ? screen.getByRole('button', { name: '取り消す' }) : within(threadColumn()).getByRole('button', { name: '取り消す' })),
    findCancel: async (): Promise<HTMLElement> => (isMain ? screen.findByRole('button', { name: '取り消す' }) : within(threadColumn()).findByRole('button', { name: '取り消す' })),
    // 入力欄に文を入れて「送信」。
    typeAndSend: async (): Promise<void> => {
      if (isMain) {
        const box = await screen.findByRole('textbox', { name: 'メッセージ' })
        await user.type(box, SENT_TEXT)
        await user.click(screen.getByRole('button', { name: '送信' }))
      } else {
        await sendReply(user, SENT_TEXT)
      }
    },
    // 送った文が、サーバーに入った。
    delivered: (sent: number): boolean => w.base.msgs.some((x) => x.parent_id === (isMain ? null : P) && x.client_key !== undefined && (isMain ? x.seq === sent : x.id >= 2000)),
    latestPattern: isMain ? LATEST_URL : /\/replies$/,
    goLatest: async () => goTo(isMain ? '/w/3/c/7' : `/w/3/c/7?thread=${P}`),
    // 「最新を読み直す」ためのボタンが押せる見た目か。
  }
  return b
}
type Base = Awaited<ReturnType<typeof makeBase>>

// ---- 場面を作る：読み込み L の返事を、結果 R で、開けるまで止めておく ----

type SceneOpts = {
  count?: number
  pre?: Pre
  start?: 'direct' | 'pushed' | 'other'
  fail?: Handler
  // 読み込みを始める前に、サーバーの中身を変える（止めておく返事は、その時点の中身で作られる）。
  prepare?: (b: Base) => void
}

function nOf(m: Mode, l: LName, r: RName): number {
  if (r === 'R2') {
    return l === 'L2' ? m.N2.L2 : l === 'L3' ? m.N2.L3 : m.N
  }
  return m.N
}

async function makeScene(m: Mode, l: LName, r: RName, o: SceneOpts = {}) {
  const N = o.count ?? nOf(m, l, r)
  const b = await makeBase(m, N)
  const { w, user } = b
  const gate = makeGate()
  const postGate = makeGate()
  const held = { n: 0 }
  const pre = o.pre ?? 'none'
  const handler: Handler = async (_body, signal) => {
    held.n += 1
    const snap = r === 'R1' || r === 'R2' ? w.dispatchDefault(w.lastCall) : null
    await new Promise<void>((resolve, reject) => {
      void gate.p.then(resolve)
      signal?.addEventListener('abort', () => reject(new DOMException('やめました', 'AbortError')))
    })
    if (snap !== null) {
      return snap
    }
    return (o.fail ?? failure[r as 'R3' | 'R4' | 'R5'])(undefined, signal)
  }
  const arm = () => {
    b.mark()
    w.when(patternOf(m, l), handler, 1)
  }
  o.prepare?.(b)
  if (pre === 'sendHeld') {
    w.base.on(MSG_POST, postGate.handler)
  }
  if (pre === 'sendFailed') {
    w.base.on(MSG_POST, () => Promise.reject(new TypeError('Failed to fetch')))
  }
  const sendFirst = async () => {
    await b.typeAndSend()
    if (pre === 'sendHeld') {
      await waitFor(() => expect(w.count(POST_RE)).toBe(1))
    } else {
      await b.findCancel()
    }
  }
  if (l === 'L2') {
    if (pre !== 'none') {
      renderApp(b.path(null))
      await b.waitRow(N)
      await connect()
      await sendFirst()
      arm()
      await goTo(b.path(m.A))
    } else if (o.start === 'other') {
      // ほかの会話から移ってきた（先に最新を読んだ既読が混ざらない）。
      renderApp('/w/3/c/8')
      await screen.findByRole('navigation', { name: 'チャンネル' })
      await connect()
      await tick()
      arm()
      await goTo(b.path(m.A))
    } else if (o.start === 'pushed') {
      renderApp(b.path(m.back))
      await b.waitRow(m.back)
      await connect()
      arm()
      await goTo(b.path(m.A))
    } else {
      // hello（つながった合図）を済ませてから読み込みを止める（hello より前の知らせは使われないため）。
      renderApp(b.path(null))
      await b.waitRow(N)
      await connect()
      await tick()
      arm()
      await goTo(b.path(m.A))
    }
  } else {
    if (o.start === 'pushed') {
      renderApp(b.path(m.back))
      await b.waitRow(m.back)
      await goTo(b.path(m.A))
      await b.waitRow(m.A)
    } else {
      renderApp(b.path(m.A))
      await b.waitRow(m.A)
    }
    await connect()
    await tick()
    if (pre !== 'none') {
      await sendFirst()
    }
    arm()
    const name = l === 'L3' ? J.NEWER : l === 'L4' ? J.LATEST : J.OLDER
    await user.click(b.btn(name))
  }
  await waitFor(() => expect(held.n).toBe(1))
  return {
    ...b,
    l,
    r,
    sent: N + 1,
    gate,
    postGate,
    held,
    release: async () => {
      gate.open()
      await tick()
    },
  }
}

// 新しい分を押して最新まで届いた時、人は上を読んでいる（一番下ではない）。待つ間に届いた行は描かず
// 「新しいメッセージ ↓」で知らせ（K10・X-4）、押すと出る。待つ間の発言が落ちないことを見る。
async function showWaitingByNotice(s: Scene, n: number): Promise<void> {
  await waitFor(() => expect(s.qbtn(NEW_NOTICE), '待つ間の発言の知らせが出ていない').not.toBeNull())
  expect(s.seqs()).not.toContain(n)
  await s.user.click(s.btn(NEW_NOTICE))
  await waitFor(() => expect(s.seqs().at(-1), '待つ間の発言が出ていない').toBe(n))
}
const NEW_NOTICE = '新しいメッセージ ↓'

type Scene = Awaited<ReturnType<typeof makeScene>>

// ---- 出来事 ----

async function ev1(s: Scene): Promise<number> {
  const n = s.addWithNotice()
  await tick()
  return n
}

async function ev2(s: Scene, edit: number[], del: number[]): Promise<void> {
  for (const n of edit) {
    s.edit(n)
  }
  for (const n of del) {
    s.del(n)
  }
  push(noticeOf(s.w.base))
  await tick()
}

async function expectEdits(s: Scene, edit: number[], del: number[]): Promise<void> {
  await waitFor(() => {
    for (const n of edit) {
      expect(s.row(n).textContent, `通し番号 ${n} の行に直した本文が出ていない`).toContain(EDITED)
    }
    for (const n of del) {
      expect(s.queryRow(n), `通し番号 ${n} の行が消えていない`).toBeNull()
    }
  })
}

async function expectSeqs(s: Scene, expected: number[]): Promise<void> {
  await waitFor(() => expect(s.seqs()).toEqual(expected))
}

// 待つ間に、送っていた文が送れた。サーバーに入ったところまで待つ（返事の順を決める）。
async function ev3(s: Scene): Promise<void> {
  s.postGate.open()
  await waitFor(() => expect(s.delivered(s.sent), '送信がサーバーに入っていない').toBe(true))
  await tick()
}

// 待つ間に、「取り消す」を押した。実は届いていた（サーバーに入っている）。
async function ev4(s: Scene): Promise<void> {
  s.addQuiet()
  await s.user.click(s.cancelButton())
  await tick()
}

async function ev6(s: Scene, v: Move): Promise<void> {
  if (v === 'at') {
    await goTo(s.path(s.m.other))
    await s.waitRow(s.m.other)
  } else if (v === 'back') {
    await back()
    await s.waitRow(s.m.back)
  } else {
    await goTo('/w/3/c/8')
    await waitFor(() => expect(screen.getByRole('heading', { name: /random/ })).toBeInTheDocument())
  }
  await tick()
}

async function ev7(kind: 'resync' | 'hello'): Promise<void> {
  if (kind === 'hello') {
    await connect()
  } else {
    push({ type: 'resync' })
  }
  await tick()
}

// 送ったあと・取り消したあとの、共通の確かめ：最新が出て、送った発言が一番下。間が空かない・二重にならない。
function expectSentTail(s: Scene): void {
  const ids = s.seqs()
  const text = `（出ている通し番号：${ids.join(',')}）`
  expect(ids.at(-1), `一番下が送った発言（${s.sent}）でない${text}`).toBe(s.sent)
  expect(contiguous(ids), `途中に間が空いている${text}`).toBe(true)
  expect(uniq(ids), `同じ行が 2 つある${text}`).toBe(true)
  expect(ids[0] as number, `古い読み込みの行が混ざっている${text}`).toBeGreaterThanOrEqual(s.sent - 50)
}

// 失敗した返事（ふつうに開いたときの読み込みが同じ理由で失敗したときの画面）。
async function plainScreen(m: Mode, h: Handler): Promise<string> {
  const b = await makeBase(m, m.N)
  b.w.when(b.latestPattern, h, 1)
  renderApp(b.path(null))
  await tick(40)
  return pageText()
}

const R4s: [string, Handler][] = [
  ['401', unauthenticated401],
  ['409', userChanged409],
]
const R5s: [string, Handler][] = [
  ['404', notFoundForever],
  ['410', channelDeleted410],
]

// スレッドの列だけの断り：会話は読めて、親のメッセージがない（L-194）。読み足し・最新への読み直しでも、開いた時と同じ画面になる。
const goneOf = (m: Mode): [string, Handler][] =>
  m.name === 'thread'
    ? [...R5s, ['404 メッセージがない', () => json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })]]
    : R5s

function notDisabled(el: HTMLElement): void {
  expect(el.getAttribute('aria-disabled'), '「最新のメッセージへ」が押せない見た目のまま').not.toBe('true')
  expect(el.hasAttribute('disabled'), '「最新のメッセージへ」が押せない見た目のまま').toBe(false)
}

// ======================================================================
// 本流・スレッド共通の表 A
// ======================================================================

for (const m of MODES) {
  const T = m.tag
  const A = m.A
  const [lo, hi] = win(A, m.N)
  const older = Math.max(1, lo - 50)
  const topOf = (l: LName, r: RName) => nOf(m, l, r)

  // ====================================================================
  describe(`${m.name} E0 何もないまま返事が来る`, () => {
    it(`M-${T}L2E0-R1 まわりが読めて、まだ新しい側がある：途中を出す・at あり・行にフォーカス・目立たせる`, async () => {
      const s = await makeScene(m, 'L2', 'R1')
      await s.release()
      await expectSeqs(s, rng(lo, hi))
      expect(s.row(A)).toHaveFocus()
      expect(highlighted(s.row(A))).toBe(true)
      expect(param(s.atKey)).toBe(String(A))
      expect(s.btn(J.NEWER)).toBeInTheDocument()
    })

    it(`M-${T}L2E0-R2 まわりが読めて、最新まで届いていた：at を外してふつうに。ボタンなし`, async () => {
      const s = await makeScene(m, 'L2', 'R2')
      await s.release()
      await expectSeqs(s, rng(lo, m.N2.L2))
      await waitNoParam(s.atKey)
      expect(s.qbtn(J.NEWER)).toBeNull()
      expect(s.qbtn(J.LATEST)).toBeNull()
      expect(s.row(A)).toHaveFocus()
    })

    it(`M-${T}L2E0-R3 通信の失敗：「もう一度試す」。押すと次もまわり（最新は読まない）`, async () => {
      const s = await makeScene(m, 'L2', 'R3')
      await s.release()
      expect(await s.findText(s.openFailedText)).toBeInTheDocument()
      await s.user.click(s.retryButton())
      await expectSeqs(s, rng(lo, hi))
      expect(s.count.around()).toBe(2)
      expect(s.count.latest()).toBe(0)
    })

    for (const [name, h] of R4s) {
      it(`M-${T}L2E0-R4 ${name}：ふつうに開いたときの失敗と同じ画面`, async () => {
        const s = await makeScene(m, 'L2', 'R4', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    it(`M-${T}L2E0-R4 409 のあと、つながった（hello）と次もまわり（最新ではない）`, async () => {
      const s = await makeScene(m, 'L2', 'R4')
      await s.release()
      await connect()
      await waitFor(() => expect(s.count.around()).toBe(2))
      expect(s.count.latest()).toBe(0)
    })

    for (const [name, h] of goneOf(m)) {
      it(`M-${T}L2E0-R5 ${name}：ふつうに開いたときの失敗と同じ画面（見つからない・削除）`, async () => {
        const s = await makeScene(m, 'L2', 'R5', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    it(`M-${T}L3E0-R1 読み足せて、まだ新しい側がある：下に足す・途中のまま・at あり`, async () => {
      const s = await makeScene(m, 'L3', 'R1')
      await s.release()
      await expectSeqs(s, rng(lo, hi + 50))
      expect(param(s.atKey)).toBe(String(A))
      expect(s.btn(J.NEWER)).toBeInTheDocument()
      expect(s.btn(J.LATEST)).toBeInTheDocument()
      expect(s.count.latest()).toBe(0)
    })

    it(`M-${T}L3E0-R2 読み足して最新まで届いた：足す・at を外す・ボタン 2 つなし・取り直す`, async () => {
      const s = await makeScene(m, 'L3', 'R2')
      await s.release()
      await expectSeqs(s, rng(lo, m.N2.L3))
      await waitNoParam(s.atKey)
      expect(s.qbtn(J.NEWER)).toBeNull()
      expect(s.qbtn(J.LATEST)).toBeNull()
      if (m.name === 'main') {
        expect(frame()).toHaveFocus()
      }
      await waitFor(() => expect(s.count.after()).toBe(2))
    })

    it(`M-${T}L3E0-R3 通信の失敗：「新しいメッセージを読み込めませんでした。」・出ている分は消さない`, async () => {
      const s = await makeScene(m, 'L3', 'R3')
      await s.release()
      expect(await s.findText(J.NEWER_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
      expect(s.btn(J.RETRY)).toBeInTheDocument()
      expect(param(s.atKey)).toBe(String(A))
    })

    for (const [name, h] of R4s) {
      it(`M-${T}L3E0-R4 ${name}：ふつうに開いたときの失敗と同じ画面`, async () => {
        const s = await makeScene(m, 'L3', 'R4', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    for (const [name, h] of goneOf(m)) {
      it(`M-${T}L3E0-R5 ${name}：ふつうに開いたときの失敗と同じ画面`, async () => {
        const s = await makeScene(m, 'L3', 'R5', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    it(`M-${T}L4E0-R2 最新が読めた：最新 50 件・at を外す・一番下が見えて既読（本流）`, async () => {
      const s = await makeScene(m, 'L4', 'R2')
      await s.release()
      await expectSeqs(s, rng(m.N - 49, m.N))
      await waitNoParam(s.atKey)
      if (m.name === 'main') {
        expect(frame()).toHaveFocus()
        // 一番下へ送ったことは、人がスクロールしなくても既読になること（既存の jump テストと同じ見方）で確かめる。
        await waitFor(() => expect(s.w.readSeqs(), '一番下へ送られず、既読になっていない').toContain(m.N))
      }
    })

    it(`M-${T}L4E0-R3 通信の失敗：「最新のメッセージを読み込めませんでした。」・途中のまま・フォーカスはボタン`, async () => {
      const s = await makeScene(m, 'L4', 'R3')
      await s.release()
      expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
      expect(param(s.atKey)).toBe(String(A))
      expect(s.btn(J.LATEST)).toHaveFocus()
    })

    for (const [name, h] of R4s) {
      it(`M-${T}L4E0-R4 ${name}：ふつうに開いたときの失敗と同じ画面`, async () => {
        const s = await makeScene(m, 'L4', 'R4', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    for (const [name, h] of goneOf(m)) {
      it(`M-${T}L4E0-R5 ${name}：ふつうに開いたときの失敗と同じ画面`, async () => {
        const s = await makeScene(m, 'L4', 'R5', { fail: h })
        await s.release()
        const text = pageText()
        cleanup()
        expect(text).toBe(await plainScreen(m, h))
      })
    }

    for (const r of ['R4', 'R5'] as RName[]) {
      it(`M-${T}L4E0-${r} 失敗のあと同じ画面で別の場所を開くと、「最新のメッセージへ」は押せる見た目に戻っている（問題 9）`, async () => {
        // 断りは 1 回だけ（移った先は読める）。
        const s = await makeScene(m, 'L4', r, r === 'R5' ? { fail: notFound404 } : {})
        await s.release()
        await goTo(s.path(m.second))
        await s.waitRow(m.second)
        notDisabled(s.btn(J.LATEST))
        expect(s.btn(J.LATEST).textContent).toBe(J.LATEST)
      })
    }

    it(`M-${T}L5E0-R1 古い分が読めた：上に足す。見ていた所は動かない`, async () => {
      const s = await makeScene(m, 'L5', 'R1')
      const row = s.row(A)
      await s.release()
      await expectSeqs(s, rng(older, hi))
      expect(param(s.atKey)).toBe(String(A))
      expect(s.row(A), '見ていた行が作り直された').toBe(row)
    })

    it(`M-${T}L5E0-R3 通信の失敗：「古いメッセージを読み込めませんでした。」。出ている分は消さない`, async () => {
      const s = await makeScene(m, 'L5', 'R3')
      await s.release()
      expect(await s.findText(OLDER_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
    })

    for (const [name, h] of R4s) {
      it(`M-${T}L5E0-R4 ${name}：R3 と同じ出し方（前からの決まり）`, async () => {
        const s = await makeScene(m, 'L5', 'R4', { fail: h })
        await s.release()
        expect(await s.findText(OLDER_FAILED)).toBeInTheDocument()
        await expectSeqs(s, rng(lo, hi))
      })
    }

    for (const [name, h] of goneOf(m)) {
      it(`M-${T}L5E0-R5 ${name}：R3 と同じ出し方（前からの決まり）`, async () => {
        const s = await makeScene(m, 'L5', 'R5', { fail: h })
        await s.release()
        expect(await s.findText(OLDER_FAILED)).toBeInTheDocument()
        await expectSeqs(s, rng(lo, hi))
      })
    }
  })

  // ====================================================================
  describe(`${m.name} E1 待つ間に、ほかの人の発言の知らせ`, () => {
    it(`M-${T}L2E1-R1 まだ新しい側にある：足さない（途中のまま）`, async () => {
      const s = await makeScene(m, 'L2', 'R1')
      const n = await ev1(s)
      await s.release()
      await expectSeqs(s, rng(lo, hi))
      expect(s.seqs()).not.toContain(n)
      expect(s.count.latest()).toBe(0)
      expect(s.count.after()).toBe(0)
      expect(param(s.atKey)).toBe(String(A))
    })

    it(`M-${T}L2E1-R2 最新まで届いた：返事のあとに取り直して、待つ間の発言は「新しいメッセージ ↓」で知らせ、押すと出る（K10・X-4）`, async () => {
      const s = await makeScene(m, 'L2', 'R2')
      const n = await ev1(s)
      await s.release()
      await showWaitingByNotice(s, n)
      expect(contiguous(s.seqs())).toBe(true)
      expect(uniq(s.seqs())).toBe(true)
      await waitNoParam(s.atKey)
    })

    it(`M-${T}L2E1-R3 通信の失敗：読み込みの間に新着の知らせが来ていたので、「もう一度試す」を待たずにずらして読み直し（Q-534）、待つ間の発言が出る`, async () => {
      const s = await makeScene(m, 'L2', 'R3', { count: m.N2.L2 })
      const n = await ev1(s)
      await s.release()
      await waitFor(() => expect(s.seqs().at(-1)).toBe(n), { timeout: 3000 })
      expect(contiguous(s.seqs())).toBe(true)
    })

    it(`M-${T}L3E1-R1 まだ新しい側にある：足さない`, async () => {
      const s = await makeScene(m, 'L3', 'R1')
      const n = await ev1(s)
      await s.release()
      await expectSeqs(s, rng(lo, hi + 50))
      expect(s.seqs()).not.toContain(n)
      expect(s.count.latest()).toBe(0)
      expect(param(s.atKey)).toBe(String(A))
    })

    it(`M-${T}L3E1-R2 最新まで届いた：取り直して、待つ間の発言が出る（読み足しの返事に入っていない）`, async () => {
      const s = await makeScene(m, 'L3', 'R2')
      const n = await ev1(s)
      await s.release()
      await waitFor(() => expect(s.seqs().at(-1), '待つ間の発言が出ていない').toBe(n))
      expect(contiguous(s.seqs())).toBe(true)
      expect(uniq(s.seqs())).toBe(true)
      await waitNoParam(s.atKey)
    })

    it(`M-${T}L3E1-R3 通信の失敗：途中のまま。次の読み足しで待つ間の発言が出る`, async () => {
      const s = await makeScene(m, 'L3', 'R3', { count: m.N2.L3 })
      const n = await ev1(s)
      await s.release()
      expect(await s.findText(J.NEWER_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
      expect(s.seqs()).not.toContain(n)
      await s.user.click(s.btn(J.RETRY))
      await waitFor(() => expect(s.seqs().at(-1)).toBe(n))
      expect(contiguous(s.seqs())).toBe(true)
    })

    it(`M-${T}L4E1-R2 最新が読めた：返事のあとに取り直して、待つ間の発言が出る（問題 1）`, async () => {
      const s = await makeScene(m, 'L4', 'R2')
      const n = await ev1(s)
      await s.release()
      await waitFor(() => expect(s.seqs().at(-1), '待つ間の発言が出ていない').toBe(n))
      expect(contiguous(s.seqs())).toBe(true)
      expect(uniq(s.seqs())).toBe(true)
      await waitNoParam(s.atKey)
    })

    it(`M-${T}L4E1-R3 通信の失敗：途中のまま（待つ間の発言は足さない）`, async () => {
      const s = await makeScene(m, 'L4', 'R3')
      const n = await ev1(s)
      await s.release()
      expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
      expect(s.seqs()).not.toContain(n)
      expect(param(s.atKey)).toBe(String(A))
    })

    it(`M-${T}L5E1-R1 古い分が読めた：待つ間の発言は足さない`, async () => {
      const s = await makeScene(m, 'L5', 'R1')
      const n = await ev1(s)
      await s.release()
      await expectSeqs(s, rng(older, hi))
      expect(s.seqs()).not.toContain(n)
      expect(s.count.latest()).toBe(0)
    })
  })

  // ====================================================================
  describe(`${m.name} E2 待つ間に、編集・削除の知らせ`, () => {
    it(`M-${T}L2E2-R1 まだ新しい側にある：出ている行に当てる`, async () => {
      const s = await makeScene(m, 'L2', 'R1')
      await ev2(s, [A], [A + 10])
      await s.release()
      await expectEdits(s, [A], [A + 10])
      await expectSeqs(s, without(rng(lo, hi), [A + 10]))
    })

    it(`M-${T}L2E2-R2 最新まで届いた：出ている行に当てる`, async () => {
      const s = await makeScene(m, 'L2', 'R2')
      await ev2(s, [A], [A + 10])
      await s.release()
      await expectEdits(s, [A], [A + 10])
      await expectSeqs(s, without(rng(lo, m.N2.L2), [A + 10]))
    })

    it(`M-${T}L2E2-R3 通信の失敗：読み直したときに当たっている${T === '' ? '' : '（スレッドの列では、変わったものの知らせが返信の知らせなので、ずらして自分で読み直す。Q-533・Q-534）'}`, async () => {
      const s = await makeScene(m, 'L2', 'R3')
      await ev2(s, [A], [A + 10])
      await s.release()
      if (T === '') {
        // 本流の変わったものの知らせは新着ではないので、「もう一度試す」で読み直す。
        await s.user.click(s.retryButton())
      }
      await expectEdits(s, [A], [A + 10])
      // 読み直すと、消えた行のぶん、後ろに 1 件多く入る（前 25 件・後ろ 25 件、数えるのは出す行だけ）。
      await expectSeqs(s, without(rng(lo, hi + 1), [A + 10]))
    })

    it(`M-${T}L3E2-R1 まだ新しい側にある：足した行にも当てる`, async () => {
      const s = await makeScene(m, 'L3', 'R1')
      await ev2(s, [A, A + 40], [A + 10, A + 50])
      await s.release()
      await expectEdits(s, [A, A + 40], [A + 10, A + 50])
      await expectSeqs(s, without(rng(lo, hi + 50), [A + 10, A + 50]))
    })

    it(`M-${T}L3E2-R2 最新まで届いた：当てる`, async () => {
      const s = await makeScene(m, 'L3', 'R2')
      await ev2(s, [A, A + 39], [A + 10, A + 38])
      await s.release()
      await expectEdits(s, [A, A + 39], [A + 10, A + 38])
      await expectSeqs(s, without(rng(lo, m.N2.L3), [A + 10, A + 38]))
    })

    it(`M-${T}L3E2-R3 通信の失敗：出ている行に当てる`, async () => {
      const s = await makeScene(m, 'L3', 'R3')
      await ev2(s, [A], [A + 10])
      await s.release()
      expect(await s.findText(J.NEWER_FAILED)).toBeInTheDocument()
      await expectEdits(s, [A], [A + 10])
      await expectSeqs(s, without(rng(lo, hi), [A + 10]))
    })

    it(`M-${T}L4E2-R2 最新が読めた：当てる（取り直し）`, async () => {
      const s = await makeScene(m, 'L4', 'R2')
      await ev2(s, [m.N - 20], [m.N - 30])
      await s.release()
      await expectEdits(s, [m.N - 20], [m.N - 30])
      await expectSeqs(s, without(rng(m.N - 49, m.N), [m.N - 30]))
    })

    it(`M-${T}L4E2-R3 通信の失敗：出ている行に当てる`, async () => {
      const s = await makeScene(m, 'L4', 'R3')
      await ev2(s, [A], [A + 10])
      await s.release()
      expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
      await expectEdits(s, [A], [A + 10])
      await expectSeqs(s, without(rng(lo, hi), [A + 10]))
    })

    it(`M-${T}L5E2-R1 古い分が読めた：出ている行に当てる`, async () => {
      const s = await makeScene(m, 'L5', 'R1')
      await ev2(s, [A, A - 40], [A + 10, A - 35])
      await s.release()
      await expectEdits(s, [A, A - 40], [A + 10, A - 35])
      await expectSeqs(s, without(rng(older, hi), [A + 10, A - 35]))
    })
  })

  // ====================================================================
  // E3・E4
  const SEND_CELLS: [LName, RName][] = [
    ['L2', 'R1'],
    ['L2', 'R2'],
    ['L2', 'R3'],
    ['L2', 'R4'],
    ['L3', 'R1'],
    ['L3', 'R2'],
    ['L3', 'R3'],
    ['L3', 'R4'],
    ['L3', 'R5'],
    ['L4', 'R2'],
    ['L4', 'R3'],
    ['L5', 'R1'],
  ]
  // E4 の L2 は、読み込み中の画面には送れなかった文が出ないので、失敗の画面に替わったあとで押す（R3・R4 だけ）。
  const E4_CELLS = SEND_CELLS.filter(([l, r]) => !(l === 'L2' && (r === 'R1' || r === 'R2')))

  async function checkSendResult(s: Scene, kind: 'E3' | 'E4'): Promise<void> {
    const { l, r, sent } = s
    const extra = () => {
      expect(s.w.count(POST_RE), '送信が 2 回以上行われた').toBe(1)
      if (kind === 'E3') {
        expect(s.row(sent).textContent).toContain(SENT_TEXT)
      } else {
        expect(s.inputValue(), '入力欄に文が戻って（二重に書かせて）いる').toBe('')
      }
    }
    if (l === 'L2' && (r === 'R1' || r === 'R2')) {
      await waitFor(() => expect(s.seqs().at(-1), '送った発言が出ていない').toBe(sent))
      expectSentTail(s)
      await waitNoParam(s.atKey)
      expect(s.count.latest()).toBeGreaterThanOrEqual(1)
      extra()
    } else if (l === 'L2' && r === 'R3') {
      // 返事が失敗したあと、次の読み込みは最新。失敗の画面が出ていれば「もう一度試す」を押す。
      await tick()
      const retry = s.queryRetry()
      if (retry !== null) {
        await s.user.click(retry)
      }
      await waitFor(() => expect(s.seqs().at(-1), '次の読み込みが最新になっていない').toBe(sent))
      expectSentTail(s)
      expect(s.count.around(), '次の読み込みがまわりに戻った').toBe(1)
      extra()
    } else if (l === 'L2' && r === 'R4') {
      await connect()
      await waitFor(() => expect(s.seqs().at(-1), '次の読み込みが最新になっていない').toBe(sent))
      expectSentTail(s)
      expect(s.count.around()).toBe(1)
      extra()
    } else if (l === 'L4' && r === 'R3') {
      expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
      await expectSeqs(s, rng(lo, hi))
      await s.user.click(s.btn(J.LATEST))
      await waitFor(() => expect(s.seqs().at(-1)).toBe(sent))
      expectSentTail(s)
      await waitNoParam(s.atKey)
      extra()
    } else {
      await waitFor(() => expect(s.seqs().at(-1), '送った発言が出ていない').toBe(sent))
      expectSentTail(s)
      noErrorTexts()
      await waitNoParam(s.atKey)
      extra()
    }
  }

  describe(`${m.name} E3 待つ間に、自分の送信が送れた`, () => {
    it.each(SEND_CELLS)(`M-${T}%sE3-%s 最新を読み直して、送った発言を出す（前の返事は混ぜない・二重にしない）`, async (l, r) => {
      const s = await makeScene(m, l, r, { pre: 'sendHeld' })
      await ev3(s)
      await s.release()
      await checkSendResult(s, 'E3')
    })
  })

  describe(`${m.name} E4 「取り消す」を押した`, () => {
    it.each(E4_CELLS)(`M-${T}%sE4-%s 最新を読み直して、届いていたか確かめる（前の返事は混ぜない・二重にしない）`, async (l, r) => {
      const s = await makeScene(m, l, r, { pre: 'sendFailed' })
      if (l === 'L2') {
        // 失敗の画面に替わったあと、その画面に出ている送れなかった文の「取り消す」を押す。
        await s.release()
        s.addQuiet()
        await s.user.click(await s.findCancel())
        await tick()
      } else {
        await ev4(s)
        await s.release()
      }
      await checkSendResult(s, 'E4')
    })
  })

  describe(`${m.name} L1 開く・最新の追加 2 マス（afterOwnSend の分かれ道）`, () => {
    it(`M-${T}L1E3 最新を読み直している間に、送っていた文が送れた：送った発言が出る・二重にならない`, async () => {
      const b = await makeBase(m, m.N)
      const postGate = makeGate()
      b.w.base.on(MSG_POST, postGate.handler)
      renderApp(b.path(A))
      await b.waitRow(A)
      await connect()
      await b.typeAndSend()
      await waitFor(() => expect(b.w.count(POST_RE)).toBe(1))
      const h = b.w.hold(b.latestPattern)
      await b.goLatest()
      await waitFor(() => expect(h.held.count).toBe(1))
      postGate.open()
      await waitFor(() => expect(b.delivered(m.N + 1)).toBe(true))
      await tick()
      h.open()
      await tick()
      const sent = m.N + 1
      await waitFor(() => expect(b.seqs().at(-1), '送った発言が出ていない').toBe(sent))
      const ids = b.seqs()
      expect(contiguous(ids), `間が空いている（${ids.join(',')}）`).toBe(true)
      expect(uniq(ids)).toBe(true)
      expect(b.w.count(POST_RE)).toBe(1)
    })

    it(`M-${T}L1E4 最新の読み込みが失敗の画面に替わったあと、その画面の送れなかった文の「取り消す」を押す：次の読み込み（もう一度試す）は最新で、届いていたら出る`, async () => {
      const b = await makeBase(m, m.N)
      b.w.base.on(MSG_POST, () => Promise.reject(new TypeError('Failed to fetch')))
      renderApp(b.path(A))
      await b.waitRow(A)
      await connect()
      await b.typeAndSend()
      await b.findCancel()
      b.w.when(b.latestPattern, down, 1)
      await b.goLatest()
      await waitFor(() => expect(b.queryRetry(), '失敗の画面（もう一度試す）が出ていない').not.toBeNull())
      b.addQuiet()
      await b.user.click(await b.findCancel())
      await tick()
      await b.user.click(b.retryButton())
      const sent = m.N + 1
      await waitFor(() => expect(b.seqs().at(-1), '届いていた発言が出ていない').toBe(sent))
      expect(contiguous(b.seqs())).toBe(true)
      expect(b.inputValue()).toBe('')
    })
  })

  // ====================================================================
  describe(`${m.name} E5 待つ間に、もう一つの読み込みのボタン`, () => {
    for (const r of ['R1', 'R2', 'R3', 'R4', 'R5'] as RName[]) {
      it(`M-${T}L3E5-${r} 読み足しの返事を待つ間に「最新のメッセージへ」：読み足しの返事は捨てる・最新を出す`, async () => {
        const s = await makeScene(m, 'L3', r)
        const top = topOf('L3', r)
        await s.user.click(s.btn(J.LATEST))
        await expectSeqs(s, rng(top - 49, top))
        await s.release()
        await expectSeqs(s, rng(top - 49, top))
        noErrorTexts()
        await waitNoParam(s.atKey)
        expect(uniq(s.seqs())).toBe(true)
      })
    }

    for (const r of ['R2', 'R3', 'R4', 'R5'] as RName[]) {
      it(`M-${T}L4E5-${r} 最新へを待つ間に、読み足し・「最新のメッセージへ」の二度押し：二重に読まない`, async () => {
        const s = await makeScene(m, 'L4', r)
        const newer = s.qbtn(J.NEWER)
        if (newer !== null) {
          await s.user.click(newer)
        }
        const latest = s.qbtn(J.LATEST)
        if (latest !== null) {
          await s.user.click(latest)
        }
        // 読み足しが始まっていないことは、返事を放す前に数える（放したあとの after= は、届いたあとの取り直しの 1 回）。
        expect(s.count.after(), '最新を待つ間に読み足しが始まった').toBe(0)
        await s.release()
        expect(s.count.latest(), '最新を 2 回以上読んだ').toBe(1)
        expect(s.count.after(), '取り直しが 2 回以上').toBeLessThanOrEqual(1)
        if (r === 'R2') {
          await expectSeqs(s, rng(m.N - 49, m.N))
          await waitNoParam(s.atKey)
        }
        if (r === 'R3') {
          expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
          await expectSeqs(s, rng(lo, hi))
        }
        expect(uniq(s.seqs())).toBe(true)
      })
    }

    it(`M-${T}L5E5-R1 古い分を待つ間に「最新のメッセージへ」：古い分の返事は足さない（最新の一覧に混ざって間が空かない）`, async () => {
      const s = await makeScene(m, 'L5', 'R1')
      await s.user.click(s.btn(J.LATEST))
      await expectSeqs(s, rng(m.N - 49, m.N))
      await s.release()
      await expectSeqs(s, rng(m.N - 49, m.N))
      noErrorTexts()
    })
  })

  // ====================================================================
  const MOVES: Move[] = m.name === 'main' ? ['at', 'back', 'conv'] : ['at', 'back']
  const E6_CELLS: [LName, RName][] = [
    ['L2', 'R1'],
    ['L2', 'R2'],
    ['L2', 'R3'],
    ['L2', 'R4'],
    ['L2', 'R5'],
    ['L3', 'R1'],
    ['L3', 'R2'],
    ['L3', 'R3'],
    ['L3', 'R4'],
    ['L3', 'R5'],
    ['L4', 'R2'],
    ['L4', 'R3'],
    ['L4', 'R4'],
    ['L4', 'R5'],
    ['L5', 'R1'],
    ['L5', 'R3'],
    ['L5', 'R4'],
    ['L5', 'R5'],
  ]

  describe(`${m.name} E6 待つ間に、場所が変わる：前の場所の返事は使わない`, () => {
    for (const v of MOVES) {
      it.each(E6_CELLS)(`M-${T}%sE6-%s（${v}）：あとから返事が来ても、画面・場所・エラーの文は変わらない（at を書き戻さない）`, async (l, r) => {
        const s = await makeScene(m, l, r, { start: v === 'back' ? 'pushed' : 'direct' })
        await ev6(s, v)
        const loc = currentLocation()
        const text = pageText()
        const ids = s.isMain ? mainIds() : replyIds()
        if (v === 'at') {
          const [a, z] = win(m.other, topOf(l, r))
          expect(s.seqs()).toEqual(rng(a, z))
          expect(param(s.atKey)).toBe(String(m.other))
        } else if (v === 'back') {
          const [a, z] = win(m.back, topOf(l, r))
          expect(s.seqs()).toEqual(rng(a, z))
          expect(param(s.atKey)).toBe(String(m.back))
        } else {
          expect(ids).toEqual([])
          expect(loc).toBe('/w/3/c/8')
        }
        await s.release()
        expect(currentLocation(), '前の返事で場所が書き換わった').toBe(loc)
        expect(s.isMain ? mainIds() : replyIds(), '前の返事で一覧が変わった').toEqual(ids)
        expect(pageText(), '前の返事で画面が変わった').toBe(text)
        noErrorTexts()
      })
    }
  })

  // ====================================================================
  describe(`${m.name} E7 待つ間に、つながり直し`, () => {
    const kinds: ('resync' | 'hello')[] = ['resync', 'hello']
    for (const k of kinds) {
      it(`M-${T}L2E7-R1 まだ新しい側にある（${k}）：途中のまま（最新・読み足しへ取り直さない）`, async () => {
        const s = await makeScene(m, 'L2', 'R1')
        s.addQuiet()
        await ev7(k)
        await s.release()
        await expectSeqs(s, rng(lo, hi))
        expect(s.count.latest()).toBe(0)
        expect(s.count.after()).toBe(0)
        expect(param(s.atKey)).toBe(String(A))
      })

      it(`M-${T}L2E7-R2 最新まで届いた（${k}）：取り直して、待つ間の発言は「新しいメッセージ ↓」で知らせ、押すと出る（K10・X-4）`, async () => {
        const s = await makeScene(m, 'L2', 'R2')
        const n = s.addQuiet()
        await ev7(k)
        await s.release()
        await showWaitingByNotice(s, n)
        expect(contiguous(s.seqs())).toBe(true)
        await waitNoParam(s.atKey)
      })

      it(`M-${T}L2E7-R3 通信の失敗（${k}）：押さなくても、自分で同じまわりを読み直す（最新は読まない）`, async () => {
        const s = await makeScene(m, 'L2', 'R3')
        await ev7(k)
        await s.release()
        await waitFor(() => expect(s.count.around(), '自分で読み直していない').toBe(2))
        await expectSeqs(s, rng(lo, hi))
        expect(s.count.latest()).toBe(0)
      })

      it(`M-${T}L3E7-R1 まだ新しい側にある（${k}）：途中のまま`, async () => {
        const s = await makeScene(m, 'L3', 'R1')
        s.addQuiet()
        await ev7(k)
        await s.release()
        await expectSeqs(s, rng(lo, hi + 50))
        expect(s.count.latest()).toBe(0)
        expect(param(s.atKey)).toBe(String(A))
      })

      it(`M-${T}L3E7-R2 最新まで届いた（${k}）：取り直して、待つ間の発言が出る`, async () => {
        const s = await makeScene(m, 'L3', 'R2')
        const n = s.addQuiet()
        await ev7(k)
        await s.release()
        await waitFor(() => expect(s.seqs().at(-1), '待つ間の発言が出ていない').toBe(n))
        expect(contiguous(s.seqs())).toBe(true)
      })

      it(`M-${T}L3E7-R3 通信の失敗（${k}）：途中のまま（最新へ取り直さない）`, async () => {
        const s = await makeScene(m, 'L3', 'R3')
        await ev7(k)
        await s.release()
        expect(await s.findText(J.NEWER_FAILED)).toBeInTheDocument()
        await expectSeqs(s, rng(lo, hi))
        expect(s.count.latest()).toBe(0)
      })

      it(`M-${T}L4E7-R2 最新が読めた（${k}）：取り直して、待つ間の発言が出る`, async () => {
        const s = await makeScene(m, 'L4', 'R2')
        const n = s.addQuiet()
        await ev7(k)
        await s.release()
        await waitFor(() => expect(s.seqs().at(-1), '待つ間の発言が出ていない').toBe(n))
        expect(contiguous(s.seqs())).toBe(true)
      })

      it(`M-${T}L4E7-R3 通信の失敗（${k}）：途中のまま`, async () => {
        const s = await makeScene(m, 'L4', 'R3')
        await ev7(k)
        await s.release()
        expect(await s.findText(J.LATEST_FAILED)).toBeInTheDocument()
        await expectSeqs(s, rng(lo, hi))
        expect(param(s.atKey)).toBe(String(A))
      })

      it(`M-${T}L5E7-R1 古い分が読めた（${k}）：途中のまま（足さない・取り直さない）`, async () => {
        const s = await makeScene(m, 'L5', 'R1')
        s.addQuiet()
        await ev7(k)
        await s.release()
        await expectSeqs(s, rng(older, hi))
        expect(s.count.latest()).toBe(0)
        expect(s.count.after()).toBe(0)
      })
    }
  })
}

// ======================================================================
// 表 B フォーカス（本流）
// ======================================================================

function activeIsHeadingOrBox(): void {
  const el = document.activeElement
  expect(el).not.toBeNull()
  expect(el, 'フォーカスがどこにもない（ページの頭）').not.toBe(document.body)
  const box = screen.queryByRole('textbox', { name: 'メッセージ' })
  if (box !== null) {
    expect(box).toHaveFocus()
  } else {
    // 入力欄がないときは、知らせの文・「参加する」・会話の名前（見出し）のどれか。
    const ok =
      el?.tagName.match(/^H[1-6]$/) !== null ||
      el === screen.queryByText(J.NOT_FOUND_CONV) ||
      el === screen.queryByText(J.CHANNEL_DELETED) ||
      el === screen.queryByRole('button', { name: J.JOIN }) ||
      el?.closest('[data-page]') !== null
    expect(ok, `フォーカスが知らせの文・参加する・見出しのどれでもない（${el?.tagName}）`).toBe(true)
  }
}

describe('表 B フォーカス', () => {
  it('M-B1a L2 移った行を出す：フォーカスは行へ', async () => {
    const s = await makeScene(MAIN, 'L2', 'R1')
    await s.release()
    await waitMainRow(150)
    expect(mainRow(150)).toHaveFocus()
  })

  it('M-B1b L2 移った行を出す：待つ間に入力欄へ移っていたら、動かさない', async () => {
    const s = await makeScene(MAIN, 'L2', 'R1')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    act(() => box.focus())
    await s.release()
    await waitMainRow(150)
    expect(box).toHaveFocus()
  })

  it('M-B1c L2 移った行を出す：待つ間に一覧の列のリンクへ移っていたら、動かさない', async () => {
    const s = await makeScene(MAIN, 'L2', 'R1')
    const link = within(screen.getByRole('navigation', { name: 'チャンネル' })).getByRole('link', { name: /random/ })
    act(() => link.focus())
    await s.release()
    await waitMainRow(150)
    expect(link).toHaveFocus()
  })

  it('M-B2a L2 見つからないの文を出す：フォーカスは文へ', async () => {
    const s = await makeScene(MAIN, 'L2', 'R1', { prepare: (b) => b.w.base.deleteExt(150) })
    await s.release()
    await waitMainRow(151)
    expect(screen.getByText(J.NOT_FOUND)).toHaveFocus()
  })

  it('M-B2b L2 見つからないの文を出す：待つ間に入力欄へ移っていたら、動かさない', async () => {
    const s = await makeScene(MAIN, 'L2', 'R1', { prepare: (b) => b.w.base.deleteExt(150) })
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    act(() => box.focus())
    await s.release()
    await waitMainRow(151)
    expect(screen.getByText(J.NOT_FOUND)).toBeInTheDocument()
    expect(box).toHaveFocus()
  })

  for (const l of ['L3', 'L4'] as LName[]) {
    it(`M-B3a ${l} R2 ボタンが消える：フォーカスは枠へ`, async () => {
      const s = await makeScene(MAIN, l, 'R2')
      await s.release()
      await waitNoParam('at')
      expect(frame()).toHaveFocus()
    })

    it(`M-B3b ${l} R2 ボタンが消える：待つ間に入力欄へ移っていたら、動かさない`, async () => {
      const s = await makeScene(MAIN, l, 'R2')
      const box = screen.getByRole('textbox', { name: 'メッセージ' })
      act(() => box.focus())
      await s.release()
      await waitNoParam('at')
      expect(box).toHaveFocus()
    })

    it(`M-B3c ${l} R2 ボタンが消える：待つ間に一覧の列のリンクへ移っていたら、動かさない`, async () => {
      const s = await makeScene(MAIN, l, 'R2')
      const link = within(screen.getByRole('navigation', { name: 'チャンネル' })).getByRole('link', { name: /random/ })
      act(() => link.focus())
      await s.release()
      await waitNoParam('at')
      expect(link).toHaveFocus()
    })

    for (const r of ['R4', 'R5'] as RName[]) {
      it(`M-B4 ${l} ${r} 画面が替わる：フォーカスは入力欄（なければ見出し）。どこにもない、にしない`, async () => {
        const s = await makeScene(MAIN, l, r)
        await s.release()
        await tick()
        expect(document.activeElement, 'フォーカスがどこにもない（ページの頭）').not.toBe(document.body)
        activeIsHeadingOrBox()
      })
    }
  }

  it('M-B5 L2 0 件の会話で「閉じる」：フォーカスは入力欄（なければ見出し）', async () => {
    makeJumpWorld({ count: 0 })
    renderApp('/w/3/c/7?at=5')
    const close = await screen.findByRole('button', { name: J.CLOSE })
    await userEvent.setup().click(close)
    await tick()
    expect(document.activeElement, 'フォーカスがどこにもない（ページの頭）').not.toBe(document.body)
    activeIsHeadingOrBox()
  })

  it('M-B6 L4 R2 で 0 件だった（読み直す間にすべて消えた）：フォーカスは入力欄（なければ見出し）', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    // サーバーでも全部消えた形にそろえる（最新の返事だけを 0 件にすると、読めたあとの取り直しで残りが出てしまう）。
    for (let n = 1; n <= 300; n++) {
      w.base.deleteExt(n)
    }
    await userEvent.setup().click(mainButton(J.LATEST))
    await tick()
    expect(document.activeElement, 'フォーカスがどこにもない（ページの頭）').not.toBe(document.body)
    activeIsHeadingOrBox()
  })

  it('M-B7 見つからないの文にフォーカスがあるまま、文が消えた：どこにもない、にしない', async () => {
    const w = makeJumpWorld({ count: 100 })
    w.base.deleteExt(50)
    await openAt('/w/3/c/7?at=50')
    await waitMainRow(51)
    expect(screen.getByText(J.NOT_FOUND)).toHaveFocus()
    await goTo('/w/3/c/7')
    await waitFor(() => expect(screen.queryByText(J.NOT_FOUND)).toBeNull())
    await tick()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('M-B8 thread_at で移った先を出さずに終わる（親が見つからない）：フォーカスは入力欄（なければ見出し）', async () => {
    makeJumpWorld({ count: 130 })
    renderApp('/w/3/c/7?thread=9999&thread_at=3')
    await screen.findByRole('heading', { name: 'スレッド' })
    await tick(30)
    expect(document.activeElement).not.toBe(document.body)
    const col = screen.getByRole('heading', { name: 'スレッド' })
    const box = screen.queryByRole('textbox', { name: '返信' })
    if (box !== null) {
      expect(box).toHaveFocus()
    } else {
      expect(document.activeElement).toBe(col)
    }
  })

  it('M-B10 アプリが自分で移したとき（開いていたチャンネルが消された）に列が作り直され、フォーカスがどこにもない：会話の名前', async () => {
    const w = makeJumpWorld({ count: 300, cid: 8 })
    renderApp('/w/3/c/8?at=150')
    await waitMainRow(150)
    expect(mainRow(150)).toHaveFocus()
    await connect()
    w.base.removeChannel(8)
    push({ type: 'channels', workspace_id: 3 })
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
    await waitFor(() => expect(currentLocation()).not.toContain('/c/8'))
    await tick(30)
    expect(document.activeElement, 'フォーカスがどこにもない').not.toBe(document.body)
    // 会話の名前（見出し）か、移った先の知らせの文（チャンネルが消された知らせの決まり）のどちらか。
    const el = document.activeElement
    expect(el?.tagName === 'H2' || el?.tagName === 'P', `フォーカスが見出しでも知らせの文でもない（${el?.tagName}）`).toBe(true)
  })

  it('M-B11 本流とスレッドを両方 at で開き、本流の行にフォーカスがあるまま、スレッドの返事が来る：スレッドの移った行へ', async () => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i++) {
      w.base.msgs.push(rep(1000 + i, P))
    }
    const h = w.hold(/\/replies\?around=60$/)
    renderApp('/w/3/c/7?at=100&thread=100&thread_at=60')
    await waitMainRow(100)
    expect(mainRow(100)).toHaveFocus()
    await waitFor(() => expect(h.held.count).toBe(1))
    h.open()
    const row = await waitReplyRow(1060)
    await waitFor(() => expect(row).toHaveFocus())
  })

  // 本流の知らせの文は、スクロールする枠の外（すぐ上）にある。枠の中の行と同じに扱う（F-19・L-194）。
  it.each([
    ['探したメッセージは見つかりません', true, '探したメッセージは見つかりません。削除された可能性があります。'],
    ['この会話は見つかりません', false, 'この会話は見つかりません。'],
  ])('M-B11b 本流の「%s」の文にフォーカスがあるまま、スレッドの返事が来る：スレッドの移った行へ', async (_name, missing, text) => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i++) {
      w.base.msgs.push(rep(1000 + i, P))
    }
    const h = w.hold(/\/replies\?around=60$/)
    let refused = 0
    if (missing) {
      w.base.deleteExt(90)
    } else {
      w.when(/^GET \/api\/workspaces\/3\/conversations\/7\/messages(\?|$)/, (body, signal) => {
        refused += 1
        return notFound404(body, signal)
      })
    }
    renderApp('/w/3/c/7?at=90&thread=100&thread_at=60')
    // 「見つかりません」は、一覧を見て 1 回だけ読み直す（L-194）。それが済んで、文が落ち着いてから置く。
    await waitFor(() => expect(refused).toBe(missing ? 0 : 2))
    await tick(30)
    const note = await screen.findByText(text)
    act(() => note.focus())
    expect(note).toHaveFocus()
    await waitFor(() => expect(h.held.count).toBe(1))
    h.open()
    const row = await waitReplyRow(1060)
    await waitFor(() => expect(row).toHaveFocus())
  })

  it('M-B11c 「探したメッセージは見つかりません」の「閉じる」にフォーカスがある間に、スレッドの返事が来る：動かさない', async () => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i++) {
      w.base.msgs.push(rep(1000 + i, P))
    }
    const h = w.hold(/\/replies\?around=60$/)
    w.base.deleteExt(90)
    renderApp('/w/3/c/7?at=90&thread=100&thread_at=60')
    const note = await screen.findByText('探したメッセージは見つかりません。削除された可能性があります。')
    await tick(30)
    const close = note.parentElement?.querySelector('button') as HTMLElement
    act(() => close.focus())
    await waitFor(() => expect(h.held.count).toBe(1))
    h.open()
    await waitReplyRow(1060)
    await tick(60)
    expect(close).toHaveFocus()
  })

  it('M-B9 戻る・進むで列が作り直される：フォーカスは会話の名前', async () => {
    makeJumpWorld({ count: 300 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await back()
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
    expect(document.activeElement).toHaveTextContent('random')
  })
})

// ======================================================================
// 表 C 既読（本流）
// ======================================================================

function shortPane(): void {
  // 中身が枠より短い（スクロールできない）。
  Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => 300 })
}

describe('表 C 既読（途中から最新へ戻ったとき）', () => {
  it('M-C1-long L2 R2 中身が枠より長い：一番下まで来るまで既読にしない。来たら 170', async () => {
    const s = await makeScene(MAIN, 'L2', 'R2', { start: 'other' })
    await s.release()
    await waitNoParam('at')
    expect(s.reads()).toEqual([])
    toBottom(frame())
    await waitFor(() => expect(s.reads()).toContain(170))
    expect(s.reads().every((n) => n === 170)).toBe(true)
  })

  it('M-C1-short L2 R2 中身が枠より短い：すぐ既読（問題 4）', async () => {
    shortPane()
    const s = await makeScene(MAIN, 'L2', 'R2', { start: 'other' })
    await s.release()
    await waitFor(() => expect(s.reads(), '枠より短いのに既読にならない').toContain(170))
    expect(s.reads().every((n) => n === 170)).toBe(true)
  })

  it('M-C2-long L3 R2 中身が枠より長い：一番下が見えるまで既読にしない。見えたら 200', async () => {
    const s = await makeScene(MAIN, 'L3', 'R2')
    await s.release()
    await waitNoParam('at')
    expect(s.reads()).toEqual([])
    toBottom(frame())
    await waitFor(() => expect(s.reads()).toContain(200))
    expect(s.reads().every((n) => n === 200)).toBe(true)
  })

  it('M-C2-short L3 R2 中身が枠より短い：すぐ既読（問題 4）', async () => {
    shortPane()
    const s = await makeScene(MAIN, 'L3', 'R2')
    await s.release()
    await waitFor(() => expect(s.reads(), '枠より短いのに既読にならない').toContain(200))
    expect(s.reads().every((n) => n === 200)).toBe(true)
  })

  it('M-C3-long L4 R2 中身が枠より長い：一番下へ送るので既読（300）', async () => {
    const s = await makeScene(MAIN, 'L4', 'R2')
    await s.release()
    await waitFor(() => expect(s.reads()).toContain(300))
    expect(s.reads().every((n) => n === 300)).toBe(true)
  })

  it('M-C3-short L4 R2 中身が枠より短い：すぐ既読', async () => {
    shortPane()
    const s = await makeScene(MAIN, 'L4', 'R2')
    await s.release()
    await waitFor(() => expect(s.reads()).toContain(300))
  })

  const conditions: [string, () => void][] = [
    ['タブが見えていない', () => (watch.visible = false)],
    ['窓にフォーカスがない', () => (watch.focus = false)],
  ]
  for (const [cname, set] of conditions) {
    for (const [id, l] of [
      ['C1', 'L2'],
      ['C2', 'L3'],
      ['C3', 'L4'],
    ] as [string, LName][]) {
      it(`M-${id}-cond ${l} R2 ${cname}：既読にしない（一番下でも・中身が短くても）`, async () => {
        shortPane()
        const s = await makeScene(MAIN, l, 'R2', l === 'L2' ? { start: 'other' } : {})
        set()
        await s.release()
        await waitNoParam('at')
        toBottom(frame())
        await tick()
        expect(s.reads()).toEqual([])
      })
    }
  }
})

// ======================================================================
// 表 D 履歴（本流）
// ======================================================================

describe('表 D 履歴', () => {
  it('M-D1 at を外した履歴（その場限りの印）へ、別の at から「戻る」：最新を読み直す', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openAt('/w/3/c/7?at=60')
    await waitMainRow(60)
    await waitNoParam('at')
    await goTo('/w/3/c/7?at=10')
    await waitMainRow(10)
    const before = w.latestCount()
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await waitFor(() => expect(w.latestCount(), '最新を読み直していない').toBe(before + 1))
    await waitFor(() => expect(mainIds()).toEqual(span(11, 60)))
  })

  it('M-D2 同じ at を、印（openedAt）を付けてもう一度開く：読み直して目立たせる・履歴は増やさない', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await goToAgain('/w/3/c/7?at=150')
    await waitFor(() => expect(w.aroundCount()).toBe(2))
    const row = await waitMainRow(150)
    await waitFor(() => expect(highlighted(row) || highlighted(mainRow(150))).toBe(true))
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('M-D3 スレッドを開いたまま本流が at を外し、「閉じる」：置き換えで閉じる・本流は動かない（Q-246）', async () => {
    const w = makeJumpWorld({ count: 60 })
    await openPushed('/w/3/c/8', '/w/3/c/7?at=50&thread=50')
    await waitMainRow(50)
    await waitNoParam('at')
    const ids = mainIds()
    const latestBefore = w.latestCount()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'スレッドを閉じる' }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(mainIds()).toEqual(ids)
    expect(w.latestCount()).toBe(latestBefore)
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('M-D4a at を外す置き換えと「戻る」が行き違う（まわり）：戻った先を書きつぶさない（問題 8）', async () => {
    const s = await makeScene(MAIN, 'L2', 'R2', { start: 'pushed' })
    await back()
    await waitMainRow(40)
    const loc = currentLocation()
    await s.release()
    await waitFor(() => expect(currentLocation()).toBe(loc))
    expect(loc).toBe('/w/3/c/7?at=40')
  })

  it('M-D4b at を外す置き換えと「戻る」が行き違う（最新へ）：戻った先を書きつぶさない（問題 8）', async () => {
    const s = await makeScene(MAIN, 'L4', 'R2', { start: 'pushed' })
    await back()
    await waitMainRow(40)
    const loc = currentLocation()
    await s.release()
    await waitFor(() => expect(currentLocation()).toBe(loc))
    expect(loc).toBe('/w/3/c/7?at=40')
  })

  it('M-D5 範囲の外の at（9007199254740992）：ふつうに開く（around は呼ばない）・at を外す（Q-245）', async () => {
    const w = makeJumpWorld({ count: 60 })
    renderApp('/w/3/c/7?at=9007199254740992')
    await waitMainRow(60)
    expect(w.aroundCount()).toBe(0)
    expect(w.latestCount()).toBe(1)
    await waitNoParam('at')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})
