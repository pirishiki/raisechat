import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetSending } from './lib/sending.ts'
import { resetTabStore } from './lib/tabStore.ts'
import { discardPending, hasUnsentMessages, writeMessageDraft } from './lib/messageDrafts.ts'
import { realArmTime } from './test/armTime.ts'
import { passTime, pressClick, pressDown, pressOn, pressUp, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { ARM_MS, setArmMsForTest } from './lib/useArmed.ts'
import { WORKSPACES_CHANGED_EVENT } from './workspaces/changedEvent.ts'
import { browserBack, browserPush as goTo, currentLocation, json, renderApp, returnToTab, simulateLogoutInOtherTab, stubServer, taro, type Handler } from './test/helpers.tsx'

// 同じものを続けて作った時（L-105・Q-695・Q-696）の、画面の表のテスト。表は docs/matrix-create-again.md。
// テストの名前の終わりは、表のマスの名前（行/列）と同じ。

// 確かめが出てから 0.5 秒は受けない決まり（U-05 ②）を、本物の長さで見る。
realArmTime()

type User = ReturnType<typeof userEvent.setup>
type Sent = { name?: string; client_key: string; after_id?: number }
type Kind = 'W' | 'I'
type State = 'N' | 'A' | 'Q' | 'B'

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const general = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, description: '', joined: true, member_count: 1 }
const token = (n: number) => String(n).padStart(43, 'A')
const link = (n: number) => ({ id: n, token: token(n), expires_at: '2027-01-03T00:00:00Z', remaining_seconds: 604800 })

const PAGE = {
  W: {
    path: '/workspaces/new',
    call: 'POST /api/workspaces',
    main: '作る',
    question: '『a』は、少し前に作っています。もう 1 つ作りますか？',
    away: '『a』は、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。',
    lead: '『a』を作れませんでした。',
    question2: '『a』は、ほかにも、少し前に作ったものがあります。さらに 1 つ作りますか？',
    notice: '『a』は、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「作る」を押してください。',
    replay: '『a』は、前に作ったものです。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。',
    replayAway: '『a』は、前に作ったものです。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。',
    failed: '『a』を作れませんでした。通信を確かめて、もう一度試してください。',
  },
  I: {
    path: '/w/3/settings',
    call: 'POST /api/workspaces/3/invites',
    main: '新しいリンクを作る',
    question: '招待リンクは、少し前に作っています。もう 1 つ作りますか？',
    away: '『開発チーム』の招待リンクは、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。',
    lead: '『開発チーム』の招待リンクを作れませんでした。',
    question2: '招待リンクは、ほかにも、少し前に作ったものがあります。さらに 1 つ作りますか？',
    notice: '招待リンクは、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。',
    replay: '前に作ったリンクです。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。',
    replayAway: '『開発チーム』の招待リンクは、前に作ったものです。新しくは作っていません。',
    failed: '『開発チーム』の招待リンクを作れませんでした。通信を確かめて、もう一度試してください。',
  },
} as const

// 失敗の頭。戻っていても、離れていても、上の枠に出る（L-203 の段 12）。
const leadAt = (s: S) => s.page.lead

const MORE = 'もう 1 つ作る'
const OPEN = '作ったほうを開く'
const BUSY = '作っています…'
const REVOKE = 'このリンクを無効にしますか？ 渡した相手は入れなくなります。'

const SERVER_TEXT = 'サーバーの断りの文です。'
const DEMOTED = 'オーナーではなくなったため、この画面は使えません。'
const LOGOUT = '送れていないメッセージがあります。ログアウトすると消えます。'

// ---- 返事 ----

const made = (k: Kind, status = 201) =>
  k === 'W' ? json(status, { workspace: { id: 20, name: 'a' }, general_conversation_id: 200 }) : json(status, { invite: link(20) })
const again = (k: Kind, id: number) =>
  json(409, {
    code: 'recent_same',
    message: SERVER_TEXT,
    existing: k === 'W' ? { id, name: 'a', general_conversation_id: id * 10 } : { id },
  })
const refuse = (status: number, code: string, message = 'だめです', fields?: Record<string, string>) => () => json(status, { code, message, ...(fields ? { fields } : {}) })

// ---- 偽のサーバーと、画面の操作 ----

function start(k: Kind, opts: { none?: boolean; over?: Record<string, Handler> } = {}) {
  const page = PAGE[k]
  const waits: { resolve: (r: Response) => void; reject: (e: unknown) => void }[] = []
  const now = { me: taro as typeof taro | null, owner: true, links: [] as number[], workspaces: opts.none === true ? [] : [{ id: 3, name: '開発チーム', is_owner: true }] }
  const detail = (id: number, name: string, conv: number) => () =>
    now.owner || id !== 3
      ? json(200, { workspace: { id, name }, is_owner: true, conversations: [{ ...general, id: conv }, { ...general, id: conv + 1, name: 'zatsudan', is_general: false }], channel_count: 2, channel_limit: 100 })
      : json(200, { workspace: { id, name }, is_owner: false, conversations: [{ ...general, id: conv }] })
  const server = stubServer({
    'GET /api/me': () => (now.me === null ? json(401, { code: 'unauthenticated', message: 'ログインしてください' }) : json(200, { user: now.me })),
    'POST /api/login': () => {
      now.me = taro
      return json(200, { user: taro })
    },
    'GET /api/workspaces': () => json(200, { workspaces: now.workspaces }),
    'GET /api/workspaces/3': detail(3, '開発チーム', 7),
    'GET /api/workspaces/20': detail(20, 'a', 200),
    'GET /api/workspaces/21': detail(21, 'a', 210),
    'GET /api/workspaces/3/members': () =>
      json(200, { members: [{ id: 1, login_id: 'taro', display_name: '山田 太郎', is_owner: true }, { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false }] }),
    'GET /api/workspaces/3/invites': () => (now.owner ? json(200, { invites: now.links.map(link) }) : json(404, { code: 'not_found', message: '見つかりません' })),
    [page.call]: () => new Promise<Response>((resolve, reject) => waits.push({ resolve, reject })),
    ...opts.over,
  })
  return {
    k,
    page,
    now,
    server,
    sent: () => server.calls.filter((c) => c.key === page.call).map((c) => c.body as Sent),
    answer: async (i: number, res: Response | null) => {
      const wait = waits[i]
      if (wait === undefined) {
        throw new Error(`${i + 1} 本目の送信が、まだ来ていない`)
      }
      if (res === null) {
        wait.reject(new TypeError('Failed to fetch'))
      } else {
        wait.resolve(res)
      }
      await settle()
    },
  }
}
type S = ReturnType<typeof start>

async function settle(ms = 60) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}
const box = () => screen.getByLabelText<HTMLInputElement>('ワークスペースの名前')
const mainButton = (s: S) => screen.queryByRole('button', { name: s.page.main })
const button = (name: string) => screen.queryByRole('button', { name })
const question = (s: S) => screen.queryByText(s.page.question) ?? screen.queryByText(s.page.question2)
const ready = (s: S) => (s.k === 'W' ? screen.findByLabelText('ワークスペースの名前') : screen.findByRole('heading', { name: '招待リンク' }))

async function open(s: S) {
  renderApp(s.page.path)
  await ready(s)
  await settle()
}
async function pressMain(user: User, s: S) {
  const b = mainButton(s)
  if (b === null) {
    throw new Error('「作る」のボタンがない')
  }
  await user.click(b)
  await settle(10)
}
// 確かめのボタンは、開いて 0.5 秒は受けない（U-05）。
const arm = () => settle(560)
async function reach(user: User, s: S, state: State) {
  await open(s)
  if (s.k === 'W') {
    await user.type(box(), 'a')
  }
  if (state === 'N') {
    return
  }
  await pressMain(user, s)
  await waitFor(() => expect(s.sent()).toHaveLength(1))
  if (state === 'A') {
    return
  }
  s.now.links = [21]
  await s.answer(0, again(s.k, 21))
  expect(question(s)).toBeInTheDocument()
  await arm()
  if (state === 'Q') {
    return
  }
  await user.click(button(MORE) as HTMLElement)
  await settle(10)
  expect(s.sent()).toHaveLength(2)
  expect(s.sent()[1]?.after_id).toBe(21)
}
async function leave() {
  await goTo('/me')
  await screen.findByRole('heading', { name: '自分の設定' })
}
async function comeBack(s: S) {
  await goTo(s.page.path)
  await ready(s)
  await settle()
}
async function reload(s: S) {
  cleanup()
  resetSending()
  resetTabStore()
  await open(s)
}
async function login(user: User) {
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
  await waitFor(() => expect(currentLocation()).not.toContain('/login'))
  await settle()
}
const keepsName = (s: S) => {
  if (s.k === 'W') {
    expect(box()).toHaveValue('a')
  }
}
// もう一度「作る」を押すと、前と同じ・ちがう合言葉で、見せた番号なしで送る。
async function nextKey(user: User, s: S, want: '同じ' | '新しい') {
  const before = s.sent()
  await pressMain(user, s)
  const after = s.sent()
  expect(after).toHaveLength(before.length + 1)
  const last = after.at(-1) as Sent
  expect(last.after_id).toBeUndefined()
  if (want === '同じ') {
    expect(last.client_key).toBe(before.at(-1)?.client_key)
  } else {
    expect(before.map((b) => b.client_key)).not.toContain(last.client_key)
  }
}

// 送れていないメッセージを作る（ログアウトの確かめが出る）。合言葉は、本物と同じ形にする（ちがう形は、覚えていないものとして捨てられる）。
const UNSENT_KEY = '0b6f7a52-3c1d-4e8f-9a2b-7d5e6f708192'
function unsent() {
  writeMessageDraft(1, 7, { body: '', pending: { body: '送れていない文', clientKey: UNSENT_KEY }, edit: null, lostEdits: [] })
  expect(hasUnsentMessages(1)).toBe(true)
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})
afterEach(() => {
  cleanup()
  resetSending()
  resetTabStore()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ---- 表 1：返事 × 待っていた送信と場所 ----
// A1：「作る」の返事が、その場にいる時に届く。A2：離れている間に届く。A3：離れて戻ったあとに届く。B1〜B3：「もう 1 つ作る」の返事。

type Col = 'A1' | 'A2' | 'A3' | 'B1' | 'B2' | 'B3'
type Check = (user: User, s: S, col: Col) => Promise<void> | void
type Row = { id: string; kinds: Kind[]; res: ((k: Kind, col: Col) => Response | null)[]; before?: (s: S) => void; here: Check; away: Check }

const placeOf = (s: S, col: Col) => (col.endsWith('3') ? s.page.path : '/me')
const noQuestion = (s: S) => expect(question(s)).toBeNull()

const ROWS: Row[] = [
  {
    id: 'r1',
    kinds: ['W', 'I'],
    res: [(k) => made(k)],
    here: async (_u, s, col) => {
      if (s.k === 'W') {
        await waitFor(() => expect(currentLocation()).toBe('/w/20/c/200'))
        await comeBack(s)
        expect(box()).toHaveValue('')
      } else {
        expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
        if (col === 'B1') {
          expect(mainButton(s)).toHaveFocus()
        }
      }
      noQuestion(s)
    },
    away: async (_u, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(placeOf(s, col)))
      expect(screen.queryByText(/少し前に作っています|作れませんでした|前に作った/)).toBeNull()
      await comeBack(s)
      noQuestion(s)
      if (s.k === 'W') {
        expect(box()).toHaveValue('')
      }
    },
  },
  {
    id: 'r2',
    kinds: ['W', 'I'],
    res: [(k) => made(k, 200)],
    here: async (_u, s) => {
      if (s.k === 'W') {
        await waitFor(() => expect(currentLocation()).toBe('/w/20/c/200'))
      }
      expect(await screen.findByText(s.page.replay)).toBeInTheDocument()
      noQuestion(s)
    },
    away: async (_u, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(placeOf(s, col)))
      expect(screen.getByText(s.page.replayAway)).toBeInTheDocument()
    },
  },
  {
    id: 'r3',
    kinds: ['W', 'I'],
    res: [(k, col) => again(k, col.startsWith('B') ? 22 : 21)],
    here: async (user, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(s.page.path))
      expect(screen.getByText(col === 'B1' ? s.page.question2 : s.page.question)).toBeInTheDocument()
      keepsName(s)
      const n = s.sent().length
      await arm()
      await user.click(button(MORE) as HTMLElement)
      await settle(10)
      expect(s.sent()).toHaveLength(n + 1)
      expect(s.sent().at(-1)?.after_id).toBe(col === 'B1' ? 22 : 21)
      expect(new Set(s.sent().map((x) => x.client_key)).size).toBe(1) // 聞かれても、合言葉は捨てない（K3）
    },
    away: async (user, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(placeOf(s, col)))
      expect(screen.getByText(s.page.away).closest('.away-notice')).toHaveClass('info-box') // 失敗の赤い枠にしない（K5）
      noQuestion(s)
      await comeBack(s)
      noQuestion(s)
      keepsName(s)
      await nextKey(user, s, '同じ')
    },
  },
  {
    id: 'r4',
    kinds: ['W', 'I'],
    // 3 つ目は、操作の回数の上限（docs/matrix-user-limits.md の P21・P22・P35）。
    res: [
      () => null,
      () => json(500, { code: 'internal', message: 'サーバーで問題が起きました' }),
      () => json(429, { code: 'rate_limited', message: '短い時間に操作が多すぎます。6 分ほど待ってから、もう一度試してください。', retry_after_seconds: 360 }),
    ],
    here: async (user, s) => {
      noQuestion(s)
      expect(screen.getByRole('alert')).toBeInTheDocument()
      keepsName(s)
      await nextKey(user, s, '同じ')
    },
    away: async (user, s) => {
      expect(screen.getByText((t) => t.startsWith(leadAt(s)))).toBeInTheDocument()
      await comeBack(s)
      noQuestion(s)
      keepsName(s)
      await nextKey(user, s, '同じ')
    },
  },
  {
    id: 'r5',
    kinds: ['W', 'I'],
    before: (s) => {
      s.now.me = null
    },
    res: [refuse(401, 'unauthenticated', 'ログインしてください')],
    here: async (user, s) => {
      await login(user)
      await comeBack(s)
      noQuestion(s)
      keepsName(s)
      await nextKey(user, s, '同じ')
    },
    away: async (user, s) => {
      await login(user)
      await comeBack(s)
      noQuestion(s)
      keepsName(s)
      await nextKey(user, s, '同じ')
    },
  },
  {
    id: 'r6',
    kinds: ['W', 'I'],
    before: (s) => {
      s.now.me = jiro
    },
    res: [refuse(409, 'user_changed', 'ログインしている人が変わっています。')],
    here: async (_u, s) => {
      const n = s.sent().length
      await ready(s)
      await settle()
      noQuestion(s)
      if (s.k === 'W') {
        await waitFor(() => expect(box()).toHaveValue(''))
      }
      expect(s.sent()).toHaveLength(n)
    },
    away: async (_u, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(placeOf(s, col)))
      expect(screen.queryByText(s.page.away)).toBeNull()
      await comeBack(s)
      noQuestion(s)
      if (s.k === 'W') {
        expect(box()).toHaveValue('')
      }
    },
  },
  {
    id: 'r7',
    kinds: ['W', 'I'],
    res: [refuse(409, 'client_key_used'), refuse(400, 'bad_request')],
    here: async (user, s) => {
      noQuestion(s)
      expect(screen.getByRole('alert')).toHaveTextContent('だめです')
      keepsName(s)
      await nextKey(user, s, '新しい')
    },
    away: async (user, s) => {
      expect(screen.getByText(`${leadAt(s)}だめです`)).toBeInTheDocument()
      await comeBack(s)
      keepsName(s)
      await nextKey(user, s, '新しい')
    },
  },
  {
    id: 'r8',
    kinds: ['W', 'I'],
    res: [(k) => (k === 'W' ? refuse(422, 'validation', '入力を確かめてください', { name: '名前がだめです' })() : refuse(409, 'invite_limit', '名前がだめです')())],
    here: async (user, s) => {
      noQuestion(s)
      expect(screen.getByRole('alert')).toHaveTextContent('名前がだめです')
      expect(s.k === 'W' ? box() : mainButton(s)).toHaveFocus()
      keepsName(s)
      await nextKey(user, s, '新しい')
    },
    away: async (user, s) => {
      expect(screen.getByText(`${leadAt(s)}名前がだめです`)).toBeInTheDocument()
      await comeBack(s)
      keepsName(s)
      await nextKey(user, s, '新しい')
    },
  },
  {
    id: 'r9',
    kinds: ['I'],
    before: (s) => {
      s.now.owner = false
    },
    res: [refuse(404, 'not_found', '見つかりません')],
    here: async (_u, s) => {
      expect(await screen.findByText(DEMOTED)).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: '招待リンク' })).toBeNull()
      noQuestion(s)
    },
    away: async (_u, s, col) => {
      await waitFor(() => expect(currentLocation()).toBe(placeOf(s, col)))
      expect(screen.getByText(`${leadAt(s)}見つかりません`)).toBeInTheDocument()
    },
  },
]

for (const row of ROWS) {
  for (const k of row.kinds) {
    for (const col of ['A1', 'A2', 'A3', 'B1', 'B2', 'B3'] as const) {
      it(`${k}-${row.id}/${col}`, async () => {
        for (const res of row.res) {
          const user = userEvent.setup()
          const s = start(k)
          await reach(user, s, col.startsWith('A') ? 'A' : 'B')
          if (!col.endsWith('1')) {
            await leave()
          }
          if (col.endsWith('3')) {
            await comeBack(s)
          }
          row.before?.(s)
          await s.answer(col.startsWith('A') ? 0 : 1, res(k, col))
          await (col.endsWith('1') ? row.here : row.away)(user, s, col)
          cleanup()
          resetSending()
          resetTabStore()
          sessionStorage.clear()
          localStorage.clear()
        }
      }, 20_000)
    }
  }
}

// ---- 表 2：操作 × 画面の状態 ----

type Op = { id: string; kinds: Kind[]; run: (user: User, s: S, state: State) => Promise<void> }
const asking = (st: State) => st === 'Q' || st === 'B'
const isBusy = () => expect(screen.getByRole('button', { name: BUSY })).toHaveAttribute('aria-disabled', 'true')
const isFree = (s: S) => expect(mainButton(s)).not.toHaveAttribute('aria-disabled', 'true')
const sentIn: Record<State, number> = { N: 0, A: 1, Q: 1, B: 2 }

const OPS: Op[] = [
  {
    id: 'o1',
    kinds: ['W', 'I'],
    run: async (user, s, st) => {
      if (s.k === 'W') {
        expect(mainButton(s) !== null).toBe(st === 'N') // 返事待ちは「作っています…」、確かめの間は隠れる
        await user.type(box(), '{Enter}')
        await settle(10)
        expect(s.sent()).toHaveLength(st === 'N' || st === 'Q' ? sentIn[st] + 1 : sentIn[st])
        expect(s.sent().at(-1)?.after_id).toBe(st === 'B' ? 21 : undefined)
        if (st === 'Q') {
          noQuestion(s) // 送ったら閉じ、返事待ちになる
          isBusy()
        }
        return
      }
      if (st === 'N') {
        await pressMain(user, s)
        expect(s.sent()).toHaveLength(1)
        return
      }
      // 「新しいリンクを作る」は、待つ間は「作っています…」、確かめの間は隠れる。
      expect(mainButton(s)).toBeNull()
      if (st !== 'Q') {
        await user.click(screen.getByRole('button', { name: BUSY }))
      }
      expect(s.sent()).toHaveLength(sentIn[st])
    },
  },
  {
    id: 'o2',
    kinds: ['W', 'I'],
    run: async (user, s, st) => {
      if (st === 'Q') {
        await user.dblClick(button(MORE) as HTMLElement)
        await settle(10)
        expect(s.sent()).toHaveLength(2)
        expect(s.sent()[1]?.after_id).toBe(21)
        return
      }
      expect(button(MORE)).toBeNull()
      if (st === 'B') {
        await user.click(screen.getByRole('button', { name: BUSY }))
        expect(s.sent()).toHaveLength(2)
      }
    },
  },
  {
    id: 'o3',
    kinds: ['W'],
    run: async (user, s, st) => {
      if (!asking(st)) {
        expect(button(OPEN)).toBeNull()
        return
      }
      await user.click(button(OPEN) as HTMLElement)
      await settle()
      expect(s.sent()).toHaveLength(sentIn[st])
      if (st === 'B') {
        await waitFor(() => expect(currentLocation()).toBe(s.page.path))
        return
      }
      await waitFor(() => expect(currentLocation()).toBe('/w/21/c/210'))
      await comeBack(s)
      expect(box()).toHaveValue('')
    },
  },
  ...(['o4', 'o5'] as const).map(
    (id): Op => ({
      id,
      kinds: ['W', 'I'],
      run: async (user, s, st) => {
        if (id === 'o4' && !asking(st)) {
          expect(button('やめる')).toBeNull()
          return
        }
        if (id === 'o4') {
          await user.click(button('やめる') as HTMLElement)
        } else {
          if (st === 'Q' && s.k === 'W') {
            // 名前の欄にいる時の Esc は、確かめに届かない（画面設計書 4.8）。
            act(() => box().focus())
            await user.keyboard('{Escape}')
            expect(question(s)).toBeInTheDocument()
            act(() => question(s)?.focus())
          }
          await user.keyboard('{Escape}')
        }
        await settle()
        expect(s.sent()).toHaveLength(sentIn[st])
        keepsName(s)
        if (st === 'B') {
          expect(question(s)).toBeInTheDocument()
          return
        }
        noQuestion(s)
        if (st === 'A') {
          isBusy()
          return
        }
        if (st === 'Q') {
          expect(mainButton(s)).toHaveFocus()
        }
        await nextKey(user, s, st === 'Q' ? '同じ' : '新しい')
      },
    }),
  ),
  {
    id: 'o6',
    kinds: ['W'],
    run: async (user, s, st) => {
      await user.type(box(), 'b')
      expect(box()).toHaveValue(st === 'N' || st === 'Q' ? 'ab' : 'a')
      if (st === 'B') {
        expect(question(s)).toBeInTheDocument()
      } else {
        noQuestion(s)
      }
    },
  },
  ...(['o7', 'o8'] as const).map(
    (id): Op => ({
      id,
      kinds: ['W', 'I'],
      run: async (_user, s, st) => {
        if (id === 'o7') {
          await leave()
        }
        await comeBack(s)
        noQuestion(s)
        keepsName(s)
        if (id === 'o8' && asking(st)) {
          expect(screen.getByRole('button', { name: st === 'B' ? BUSY : s.page.main })).toHaveFocus() // 迷子にしない（K11）
        }
        expect(s.sent()).toHaveLength(sentIn[st])
        if (st === 'A' || st === 'B') {
          isBusy()
        } else {
          isFree(s)
        }
      },
    }),
  ),
  {
    id: 'o9',
    kinds: ['W', 'I'],
    run: async (user, s, st) => {
      await reload(s)
      noQuestion(s)
      keepsName(s)
      await nextKey(user, s, st === 'N' ? '新しい' : '同じ')
    },
  },
  {
    id: 'o10',
    kinds: ['W', 'I'],
    run: async (user, s) => {
      s.now.me = null
      await act(async () => simulateLogoutInOtherTab(1))
      await returnToTab()
      await login(user)
      await comeBack(s)
      noQuestion(s)
      if (s.k === 'W') {
        expect(box()).toHaveValue('')
      }
    },
  },
  {
    id: 'o11',
    kinds: ['W', 'I'],
    run: async (_user, s, st) => {
      await returnToTab()
      await settle()
      keepsName(s)
      expect(s.sent()).toHaveLength(sentIn[st])
      if (asking(st)) {
        expect(question(s)).toBeInTheDocument()
      } else {
        noQuestion(s)
      }
      if (st === 'A' || st === 'B') {
        isBusy()
      }
    },
  },
]

for (const op of OPS) {
  for (const k of op.kinds) {
    for (const st of ['N', 'A', 'Q', 'B'] as const) {
      it(`${k}-${op.id}/${st}`, async () => {
        const user = userEvent.setup()
        const s = start(k)
        await reach(user, s, st)
        await op.run(user, s, st)
      }, 20_000)
    }
  }
}

// ---- 行ごとの場面 ----

for (const k of ['W', 'I'] as const) {
  it(`${k}-x1`, async () => {
    // 開いたら、フォーカスは問いの文。ボタンの並びは決まった順。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'Q')
    expect(question(s)).toHaveFocus()
    const names = screen.getAllByRole('button').map((b) => b.textContent)
    const want = k === 'W' ? [OPEN, MORE, 'やめる'] : [MORE, 'やめる']
    expect(names.filter((n) => want.includes(n as never))).toEqual(want)
  })
  it(`${k}-x2`, async () => {
    // 出て 0.5 秒は、どのボタン（「やめる」のほか）も受けない（「作る」の 2 回押しが当たらないように）。
    // PC が重くても、押す前に 0.5 秒がたってしまわないように、長くする。
    setArmMsForTest(60_000)
    const user = userEvent.setup()
    const s = start(k)
    await open(s)
    if (k === 'W') {
      await user.type(box(), 'a')
    }
    await pressMain(user, s)
    await act(async () => undefined)
    const answered = s.answer(0, again(k, 21))
    await waitFor(() => expect(question(s)).toBeInTheDocument(), { interval: 5 })
    await user.click(button(MORE) as HTMLElement)
    if (k === 'W') {
      await user.click(button(OPEN) as HTMLElement)
    }
    await answered
    expect(s.sent()).toHaveLength(1)
    await waitFor(() => expect(currentLocation()).toBe(s.page.path))
    expect(question(s)).toBeInTheDocument()
  })
  it(`${k}：出て 0.5 秒より前の「やめる」では、閉じて、断りの文を残す（W-b5・I-b5）`, async () => {
    // 「作る」の 2 回押しの 2 回目が当たっても、黙って消えたように見えない。0.5 秒たってからの「やめる」では出さない。
    setArmMsForTest(60_000) // PC が重くても、押す前に 0.5 秒がたってしまわないように。
    const user = userEvent.setup()
    const s = start(k)
    await open(s)
    if (k === 'W') {
      await user.type(box(), 'a')
    }
    await pressMain(user, s)
    await act(async () => undefined)
    const answered = s.answer(0, again(k, 21))
    await waitFor(() => expect(question(s)).toBeInTheDocument(), { interval: 5 })
    await user.click(button('やめる') as HTMLElement)
    await answered
    noQuestion(s)
    expect(screen.getByText(s.page.notice)).toHaveAttribute('role', 'alert')
    setArmMsForTest(ARM_MS)
    await pressMain(user, s)
    await s.answer(1, again(k, 21))
    expect(screen.queryByText(s.page.notice)).toBeNull()
    await waitFor(() => expect(button(MORE)).toHaveAttribute('aria-disabled', 'false'))
    await user.click(button('やめる') as HTMLElement)
    noQuestion(s)
    expect(screen.queryByText(s.page.notice)).toBeNull()
  })
  it(`${k}-x3`, async () => {
    // 断りの中身が読めない（番号がない）：行き止まりにせず、サーバーの文を出す。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    await s.answer(0, json(409, { code: 'recent_same', message: SERVER_TEXT }))
    noQuestion(s)
    expect(screen.getByRole('alert')).toHaveTextContent(SERVER_TEXT)
    isFree(s)
  })
  it(`${k}-x4`, async () => {
    // やめる → もう一度「作る」 → また聞く（1 回聞いたから次は通す、にしない）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'Q')
    await user.click(button('やめる') as HTMLElement)
    await nextKey(user, s, '同じ')
    await s.answer(1, again(k, 21))
    expect(question(s)).toBeInTheDocument()
  })
  it(`${k}-x5`, async () => {
    // 離れたあとの断りの知らせは、次に作れたら消える。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    await leave()
    await s.answer(0, again(k, 21))
    expect(screen.getByText(s.page.away)).toBeInTheDocument()
    await comeBack(s)
    await pressMain(user, s)
    await s.answer(1, made(k))
    expect(screen.queryByText(s.page.away)).toBeNull()
  })
  it(`${k}-x6`, async () => {
    // 覚えておけないブラウザ：「覚えておけません」を出さない（設定の画面では、チャンネルの分だけ残る）。確かめは出る。
    const user = userEvent.setup()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })
    const s = start(k)
    await reach(user, s, 'Q')
    expect(screen.queryAllByText(/覚えておけません/)).toHaveLength(k === 'W' ? 0 : 1)
    expect(question(s)).toBeInTheDocument()
  })
  it(`${k}-x23`, async () => {
    // 聞き直し：断られた直後に押しても、読んでいない確かめは通らない。フォーカスは新しい問いの文（K10）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'B')
    const answered = s.answer(1, again(k, 22))
    await waitFor(() => expect(screen.getByText(s.page.question2)).toBeInTheDocument(), { interval: 5 })
    expect(screen.getByText(s.page.question2)).toHaveFocus()
    await user.click(button(MORE) as HTMLElement)
    await answered
    expect(s.sent()).toHaveLength(2)
    expect(screen.getByText(s.page.question2)).toBeInTheDocument()
  })
  it(`${k}-x24`, async () => {
    // 「もう 1 つ作る」が失敗して閉じた → フォーカスは「作る」のボタン（K11）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'B')
    await s.answer(1, null)
    expect(mainButton(s)).toHaveFocus()
    if (k === 'I') {
      await pressMain(user, s)
      await s.answer(2, made(k))
      expect(mainButton(s)).toHaveFocus()
    }
  })
  it(`${k}-x25`, async () => {
    // ブラウザの「戻る」で離れて、また来た → 確かめは残らない（U-05 ④）。
    const user = userEvent.setup()
    const s = start(k)
    renderApp('/me')
    await screen.findByRole('heading', { name: '自分の設定' })
    await comeBack(s)
    if (k === 'W') {
      await user.type(box(), 'a')
    }
    await pressMain(user, s)
    await s.answer(0, again(k, 21))
    expect(question(s)).toBeInTheDocument()
    await browserBack()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    noQuestion(s)
    await comeBack(s)
    noQuestion(s)
    keepsName(s)
  })
  it(`${k}-x26`, async () => {
    // 目立つ色のボタン：W は「作ったほうを開く」、I は「もう 1 つ作る」。赤はない。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'Q')
    const primary = k === 'W' ? OPEN : MORE
    for (const b of screen.getAllByRole('button').filter((x) => [OPEN, MORE].includes(x.textContent ?? ''))) {
      expect(b.classList.contains('primary')).toBe(b.textContent === primary)
      expect(b.classList.contains('danger')).toBe(false)
    }
  })
  it(`${k}-x27`, async () => {
    // 返事を待つ間に、別の人に入れ替わった → 前の人の断りは、確かめにも枠にも出さない（守8）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    s.now.me = jiro
    await returnToTab()
    await settle()
    await s.answer(0, again(k, 21))
    noQuestion(s)
    expect(screen.queryByText(/作っています|作れませんでした|サーバーの断り/)).toBeNull()
    if (k === 'W') {
      expect(box()).toHaveValue('')
    }
  })
  it(`${k}-x7`, async () => {
    // 前の版のサーバー（番号を知らない）でも、「作る」の送信の形は今までと同じ。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    expect(Object.keys(s.sent()[0] as Sent).sort()).toEqual(k === 'W' ? ['client_key', 'name'] : ['client_key'])
  })
}

it('W-x8', async () => {
  // ワークスペースが 0 個の人：断られたら一覧を読み直し、「戻る」が出る（前に作ったものがあると分かる）。
  const user = userEvent.setup()
  const s = start('W', { none: true })
  await reach(user, s, 'A')
  expect(screen.queryByText('戻る')).toBeNull()
  s.now.workspaces = [{ id: 21, name: 'a', is_owner: true }]
  await s.answer(0, again('W', 21))
  expect(await screen.findByText('戻る')).toBeInTheDocument()
  expect(question(s)).toBeInTheDocument()
})
it('W-x9', async () => {
  // 結果の分からない a の合言葉は、b が断られても残る。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'A')
  await s.answer(0, null)
  await user.clear(box())
  await user.type(box(), 'b')
  await pressMain(user, s)
  await s.answer(1, again('W', 21))
  await user.clear(box())
  await user.type(box(), 'a')
  await pressMain(user, s)
  expect(s.sent()[2]?.client_key).toBe(s.sent()[0]?.client_key)
})
it('I-x10', async () => {
  // 断られたら一覧を読み直し、前に作ったリンクが出る。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'Q')
  expect(screen.getByRole('textbox', { name: '招待リンク' })).toHaveValue(`${window.location.origin}/invite/${token(21)}`)
})
it('I-x11', async () => {
  // 確かめの間に「無効にする」を押した → 確かめは 1 つだけ（K9）。「もう 1 つ作りますか？」が閉じる。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'Q')
  await user.click(button('無効にする') as HTMLElement)
  expect(screen.getByText(REVOKE)).toBeInTheDocument()
  noQuestion(s)
  isFree(s)
})
it('I-x13', async () => {
  // 「無効にする」の確かめの間に、断りが届いた → 今の確かめを残し、文だけで知らせる（K9）。
  const user = userEvent.setup()
  const s = start('I')
  s.now.links = [21]
  await reach(user, s, 'A')
  await user.click(button('無効にする') as HTMLElement)
  expect(screen.getByText(REVOKE)).toBeInTheDocument()
  await s.answer(0, again('I', 21))
  noQuestion(s)
  expect(screen.getByText(REVOKE)).toBeInTheDocument()
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
  await pressMain(user, s)
  expect(screen.queryByText(REVOKE)).toBeNull() // 押したら閉じる（閉じないと、何回押しても聞かれない）
  expect(screen.queryByText(s.page.notice)).toBeNull()
  await s.answer(1, again('I', 21))
  expect(question(s)).toBeInTheDocument()
})
it('I-x19', async () => {
  // チャンネルの名前を打っている間に、断りが届いた → フォーカスも打った字もそのまま。文だけで知らせる（K9）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'A')
  const name = screen.getByRole('textbox', { name: /^名前/ })
  await user.type(name, 'zat')
  await s.answer(0, again('I', 21))
  noQuestion(s)
  expect(name).toHaveFocus()
  await user.keyboard('su')
  expect(name).toHaveValue('zatsu')
  expect(screen.getByText(s.page.notice)).toHaveAttribute('role', 'alert')
})
it('W-x20', async () => {
  // ログアウトのボタンへ移っている間に、断りが届いた → フォーカスはそのまま。文だけで知らせる（K9）。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'A')
  const out = screen.getByRole('button', { name: 'ログアウト' })
  act(() => out.focus())
  await s.answer(0, again('W', 21))
  noQuestion(s)
  expect(out).toHaveFocus()
  expect(screen.getByText(s.page.notice)).toHaveAttribute('role', 'alert')
  keepsName(s)
})
it('I-x21', async () => {
  // 確かめの間に、チャンネルの「削除」の確かめを開いた → 「もう 1 つ作りますか？」が閉じる（K9）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'Q')
  await user.click(screen.getByRole('button', { name: '削除' }))
  expect(screen.getByRole('button', { name: 'やめる' })).toBeInTheDocument()
  noQuestion(s)
  isFree(s)
})
it('W-x22', async () => {
  // 離れている間に断られた → 入っているワークスペースの一覧を読み直す（K5）。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'A')
  await leave()
  const reads = () => s.server.calls.filter((c) => c.key === 'GET /api/workspaces').length
  const before = reads()
  await s.answer(0, again('W', 21))
  await waitFor(() => expect(reads()).toBeGreaterThan(before))
})
it('W-x14', async () => {
  // 「作ったほうを開く」の先を、もうやめていた → 今ある、退出の画面が出る（白い画面にならない）。
  const user = userEvent.setup()
  const s = start('W', { over: { 'GET /api/workspaces/21': () => json(404, { code: 'left', message: 'このワークスペースをやめました' }) } })
  await reach(user, s, 'Q')
  await user.click(button(OPEN) as HTMLElement)
  await waitFor(() => expect(currentLocation()).toBe('/w/21/c/210'))
  expect(await screen.findByText(/やめました/)).toBeInTheDocument()
})
it('W-x15', async () => {
  // 名前に空白を足しただけでも、確かめは閉じる。同じ名前なので、「作る」でまた聞かれる。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'Q')
  await user.type(box(), ' ')
  noQuestion(s)
  await pressMain(user, s)
  await s.answer(1, again('W', 21))
  expect(question(s)).toBeInTheDocument()
})
it('I-x16', async () => {
  // 「もう 1 つ作る」の返事待ちに「無効にする」を押した → 確かめは入れかわり、作るほうは最後まで進む（K9）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'B')
  await user.click(button('無効にする') as HTMLElement)
  noQuestion(s)
  isBusy()
  await s.answer(1, made('I'))
  expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
  expect(screen.getByText(REVOKE)).toBeInTheDocument()
})
it('I-x17', async () => {
  // リンクの一覧が読めない時でも、確かめは出て、作れる。
  const user = userEvent.setup()
  const s = start('I', { over: { 'GET /api/workspaces/3/invites': () => Promise.reject(new TypeError('Failed to fetch')) } })
  await reach(user, s, 'B')
  await s.answer(1, made('I'))
  noQuestion(s)
  expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
})
it('I-x18', async () => {
  // 離れたあとに断られた → 開き直していた画面の一覧も読み直し、前に作ったリンクが出る（K5）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'A')
  await leave()
  await comeBack(s)
  s.now.links = [21]
  await s.answer(0, again('I', 21))
  expect(await screen.findByRole('textbox', { name: '招待リンク' })).toHaveValue(`${window.location.origin}/invite/${token(21)}`)
  expect(screen.getByText(s.page.away)).toBeInTheDocument()
})
it('I-x12', async () => {
  // 確かめの間に、オーナーでなくなった → 設定の画面ごと替わり、確かめも消える。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'Q')
  s.now.owner = false
  await returnToTab()
  expect(await screen.findByText(DEMOTED)).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: '招待リンク' })).toBeNull()
  noQuestion(s)
})

for (const k of ['W', 'I'] as const) {
  it(`${k}-x28`, async () => {
    // フォーカスがどこにもない（Safari は、ボタンを押してもフォーカスが移らない）→ 確かめは出て、閉じたら「作る」へ（K9・K11）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    act(() => (document.activeElement as HTMLElement).blur())
    await s.answer(0, again(k, 21))
    expect(question(s)).toHaveFocus()
    await arm()
    await user.click(button(MORE) as HTMLElement)
    act(() => (document.activeElement as HTMLElement).blur())
    await s.answer(1, null)
    expect(mainButton(s)).toHaveFocus()
  })
  it(`${k}-x29`, async () => {
    // 「もう 1 つ作る」の返事待ちに、ほかの所へ移っていて、また断られた → 確かめは閉じ、文だけ。フォーカスは動かさない（K9 が K10 より先）。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'B')
    const other = k === 'W' ? screen.getByRole('button', { name: 'ログアウト' }) : screen.getByRole('textbox', { name: /^名前/ })
    act(() => other.focus())
    await s.answer(1, again(k, 22))
    noQuestion(s)
    expect(other).toHaveFocus()
    expect(screen.getByText(s.page.notice)).toBeInTheDocument()
    isFree(s)
  })
  it(`${k}-x30`, async () => {
    // 離れている間に、番号の読めない断りが届いた → 枠に、サーバーの文を出す。
    const user = userEvent.setup()
    const s = start(k)
    await reach(user, s, 'A')
    await leave()
    await s.answer(0, json(409, { code: 'recent_same', message: SERVER_TEXT }))
    expect(screen.getByText(`${s.page.lead}${SERVER_TEXT}`)).toBeInTheDocument()
  })
}
it('I-x31', async () => {
  // 「無効にする」を送っている間に、断りが届いた → 「リンクを無効にしました。」が出ても、断りの文は消えない（K9）。
  const user = userEvent.setup()
  let done: (r: Response) => void = () => undefined
  const s = start('I', { over: { 'POST /api/workspaces/3/invites/21/revoke': () => new Promise<Response>((r) => (done = r)) } })
  s.now.links = [21]
  await reach(user, s, 'A')
  await user.click(button('無効にする') as HTMLElement)
  await arm()
  const acts = screen.getAllByRole('button', { name: '無効にする' })
  await user.click(acts[acts.length - 1])
  await s.answer(0, again('I', 21))
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
  s.now.links = []
  await act(async () => done(new Response(null, { status: 204 })))
  await settle()
  expect(screen.getByText('リンクを無効にしました。')).toBeInTheDocument()
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
})
it('I：「無効にする」の結果で、「前に作ったリンクです。」が消えない', async () => {
  const user = userEvent.setup()
  let done: (r: Response) => void = () => undefined
  const s = start('I', { over: { 'POST /api/workspaces/3/invites/21/revoke': () => new Promise<Response>((r) => (done = r)) } })
  s.now.links = [21]
  await reach(user, s, 'A')
  await user.click(button('無効にする') as HTMLElement)
  await arm()
  const acts = screen.getAllByRole('button', { name: '無効にする' })
  await user.click(acts[acts.length - 1])
  await s.answer(0, made('I', 200))
  expect(screen.getByText(/^前に作ったリンクです。/)).toBeInTheDocument()
  await act(async () => done(new Response(null, { status: 204 })))
  await settle()
  expect(screen.getByText('リンクを無効にしました。')).toBeInTheDocument()
  expect(screen.getByText(/^前に作ったリンクです。/)).toBeInTheDocument()
})
it('I：「作る」を押しても、「無効にできませんでした」の理由が消えない', async () => {
  const user = userEvent.setup()
  const s = start('I', { over: { 'POST /api/workspaces/3/invites/21/revoke': () => json(500, { code: 'internal', message: '' }) } })
  s.now.links = [21]
  await open(s)
  await user.click(button('無効にする') as HTMLElement)
  await arm()
  const acts = screen.getAllByRole('button', { name: '無効にする' })
  await user.click(acts[acts.length - 1])
  await screen.findByText(/を無効にできませんでした。少ししてから/)
  await pressMain(user, s)
  await s.answer(0, made('I'))
  expect(screen.getByText(/を無効にできませんでした。少ししてから/)).toBeInTheDocument()
  // 読み直したら、その行がなかった（返事だけが届かず、無効にはなっていた）→ 文は残り、行は押せない「無効です」で残る（L-191 の問 3・T2、Q-1095：できなかった文と食いちがう「しました」は書かない）。
  s.now.links = []
  await returnToTab()
  await waitFor(() => expect(button('無効です')).toHaveAttribute('aria-disabled', 'true'))
  expect(document.querySelectorAll('li[data-invite-id]')).toHaveLength(1)
  expect(screen.getByText(/を無効にできませんでした。少ししてから/)).toBeInTheDocument()
})
it('I：「無効にする」を開いただけでは、「作る」の知らせは消えない。無効にできたら、そのリンクの知らせだけが消える', async () => {
  const user = userEvent.setup()
  const s = start('I', {
    over: {
      'POST /api/workspaces/3/invites/20/revoke': () => new Response(null, { status: 204 }),
      'POST /api/workspaces/3/invites/21/revoke': () => new Response(null, { status: 204 }),
    },
  })
  s.now.links = [21]
  await reach(user, s, 'A')
  await s.answer(0, made('I'))
  const revoke = async (at: number) => {
    await user.click(screen.getAllByRole('button', { name: '無効にする' })[at] as HTMLElement)
    expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
    await arm()
    const row = screen.getByText(REVOKE).closest('li') as HTMLElement
    await user.click(within(row).getAllByRole('button', { name: '無効にする' }).at(-1) as HTMLElement)
    await settle()
  }
  // 前からあるリンク（21）を無効にしても、いま足したリンク（20）の知らせは残る。
  await revoke(0)
  expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
  await revoke(0)
  expect(screen.queryByText('新しいリンクは一覧の下に足しました。')).toBeNull()
})
// 続けて押した 2 回目を捨てる見張り（lib/repeatPress.ts。決まりは docs/matrix-double-press.md）が、この確かめの「やめる」にも効く。
// jsdom は場所を持たないので、「やめる」が消えて上がってきたボタンを、同じ場所で押してまねる。本物の場所は、ブラウザで見た。
const SAME_PLACE = { clientX: 50, clientY: 400 }
describe('「やめる」を続けて押す', () => {
  beforeEach(() => watchPresses())
  afterEach(() => unwatchPresses())
  for (const k of ['W', 'I'] as const) {
    it(`${k}：「やめる」をすばやく 2 回押しても、2 回目は、上がってきた部品に当たらない`, async () => {
      const user = userEvent.setup()
      const s = start(k)
      await reach(user, s, 'Q')
      await pressOn(button('やめる') as HTMLElement, SAME_PLACE)
      noQuestion(s)
      // 0.5 秒の間は、何回押しても捨てる（24px までずれても、同じ場所の押し）。
      await pressOn(mainButton(s) as HTMLElement, { clientX: 74, clientY: 400 })
      await pressOn(mainButton(s) as HTMLElement, SAME_PLACE)
      await settle()
      expect(s.sent()).toHaveLength(1)
      // 0.5 秒を過ぎたら受ける。
      await arm()
      passTime(501)
      await pressOn(mainButton(s) as HTMLElement, SAME_PLACE)
      await waitFor(() => expect(s.sent()).toHaveLength(2))
      await s.answer(1, again(k, 21))
      await arm()
      passTime(501)
      // 離れた場所（25px から）の押しは、続けて押した 2 回目ではないので、すぐでも受ける。
      await pressOn(button('やめる') as HTMLElement, SAME_PLACE)
      await pressOn(mainButton(s) as HTMLElement, { clientX: 75, clientY: 400 })
      await waitFor(() => expect(s.sent()).toHaveLength(3))
    })
  }
  it('2 回目を押している間に、0.5 秒を過ぎる（押したまま、少しして離す）', async () => {
    const user = userEvent.setup()
    const s = start('W')
    await reach(user, s, 'Q')
    await pressOn(button('やめる') as HTMLElement, SAME_PLACE)
    pressDown(mainButton(s) as HTMLElement, SAME_PLACE)
    await arm()
    passTime(501)
    pressUp(mainButton(s) as HTMLElement, SAME_PLACE)
    pressClick(mainButton(s) as HTMLElement, SAME_PLACE)
    await settle()
    expect(s.sent()).toHaveLength(1)
    await pressOn(mainButton(s) as HTMLElement, SAME_PLACE)
    await waitFor(() => expect(s.sent()).toHaveLength(2))
  })
  it('2 回目を押し始めて、外へずらして離した（click が来ない）あと、0.5 秒を過ぎてから同じ場所を押したら、受ける', async () => {
    const user = userEvent.setup()
    const s = start('W')
    await reach(user, s, 'Q')
    await pressOn(button('やめる') as HTMLElement, SAME_PLACE)
    pressDown(mainButton(s) as HTMLElement, SAME_PLACE)
    pressUp(document.body, { clientX: 50, clientY: 600 })
    await arm()
    passTime(501)
    await pressOn(mainButton(s) as HTMLElement, SAME_PLACE)
    await waitFor(() => expect(s.sent()).toHaveLength(2))
  })
})
for (const [name, res, text] of [
  ['I-x32', () => again('I', 22), PAGE.I.notice],
  ['I-x33', () => null, PAGE.I.failed],
] as const) {
  it(name, async () => {
    // 「もう 1 つ作る」の返事待ちに「無効にする」を開き、また断られた・届かなかった → 開いた確かめはそのまま。理由の文が出る（K9）。
    const user = userEvent.setup()
    const s = start('I')
    await reach(user, s, 'B')
    await user.click(button('無効にする') as HTMLElement)
    await s.answer(1, res())
    noQuestion(s)
    expect(screen.getByText(REVOKE)).toBeInTheDocument()
    expect(screen.getByText(text)).toBeInTheDocument()
    isFree(s)
  })
}
for (const [name, res] of [
  ['I-x34', () => again('I', 20)],
  ['I-x35', () => made('I')],
] as const) {
  it(name, async () => {
    // 同じ画面が残ったまま場所の札が変わったあとに、断られた（x34）・作れた（x35）→ 一覧を読み直して、そのリンクが出る（K5）。
    const user = userEvent.setup()
    const s = start('I')
    await reach(user, s, 'A')
    await comeBack(s)
    s.now.links = [20]
    await s.answer(0, res())
    expect(await screen.findByRole('textbox', { name: '招待リンク' })).toHaveValue(`${window.location.origin}/invite/${token(20)}`)
  })
}
it('W-x36', async () => {
  // 外側のちがう画面（ログインしている人の招待の画面）へ離れている間に断られた → 今の外側に、一覧の読み直しを頼む（K5）。
  const user = userEvent.setup()
  const s = start('W', { over: { [`GET /api/invites/${token(9)}`]: () => json(404, { code: 'not_found', message: '見つかりません' }) } })
  await reach(user, s, 'A')
  const heard = vi.fn()
  window.addEventListener(WORKSPACES_CHANGED_EVENT, heard)
  await goTo(`/invite/${token(9)}`)
  await settle()
  await s.answer(0, again('W', 21))
  window.removeEventListener(WORKSPACES_CHANGED_EVENT, heard)
  await waitFor(() => expect(currentLocation()).toBe(`/invite/${token(9)}`))
  expect(heard).toHaveBeenCalled()
  expect(screen.getByText(s.page.away)).toBeInTheDocument()
})
it('W-x37', async () => {
  // ログアウトの確かめと、「もう 1 つ作りますか？」は、同時に出ない（どちらが先でも。K9）。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'Q')
  unsent()
  await user.click(button('ログアウト') as HTMLElement)
  expect(screen.getByText(LOGOUT)).toBeInTheDocument()
  noQuestion(s)
  await pressMain(user, s)
  expect(screen.queryByText(LOGOUT)).toBeNull()
  await s.answer(1, again('W', 21))
  expect(question(s)).toBeInTheDocument()
  discardPending(1, 7, UNSENT_KEY)
})
it('I-x38', async () => {
  // メンバーの確かめ（譲る・退出させる）と、「もう 1 つ作りますか？」は、同時に出ない（どちらが先でも。K9）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'Q')
  await user.click(await screen.findByRole('button', { name: 'オーナーを譲る' }))
  expect(screen.getByText(/さんにオーナーを譲りますか？/)).toBeInTheDocument()
  noQuestion(s)
  await pressMain(user, s)
  expect(screen.queryByText(/さんにオーナーを譲りますか？/)).toBeNull()
  await s.answer(1, again('I', 21))
  expect(question(s)).toBeInTheDocument()
})
it('W-x39', async () => {
  // 名前の欄で Enter（フォーカスは欄のまま）→ 断り → 確かめが出る。もう一度 Enter → 断り → また出る（K9。名前の欄は「ほかの欄」ではない）。
  const user = userEvent.setup()
  const s = start('W')
  await open(s)
  await user.type(box(), 'a{Enter}')
  await settle(10)
  for (const i of [0, 1]) {
    expect(box()).toHaveFocus()
    await s.answer(i, again('W', 21))
    expect(question(s)).toHaveFocus()
    act(() => box().focus())
    await user.keyboard('{Enter}')
    await settle(10)
    expect(s.sent()).toHaveLength(i + 2)
  }
})
it('I-x40', async () => {
  // 「無効にする」を送っている途中に「作る」を押した → その確かめは閉じずに結果を待つ。断りは文だけ。終わってから押すと聞く（K9）。
  const user = userEvent.setup()
  let done: (r: Response) => void = () => undefined
  const s = start('I', { over: { 'POST /api/workspaces/3/invites/21/revoke': () => new Promise<Response>((r) => (done = r)) } })
  s.now.links = [21]
  await reach(user, s, 'N')
  await user.click(button('無効にする') as HTMLElement)
  await arm()
  const acts = screen.getAllByRole('button', { name: '無効にする' })
  await user.click(acts[acts.length - 1])
  await pressMain(user, s)
  await s.answer(0, again('I', 21))
  expect(screen.getByText(REVOKE)).toBeInTheDocument()
  noQuestion(s)
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
  s.now.links = []
  await act(async () => done(new Response(null, { status: 204 })))
  await settle()
  await pressMain(user, s)
  await s.answer(1, again('I', 20))
  expect(question(s)).toBeInTheDocument()
})
it('W-x41', async () => {
  // ログアウトを送っている途中に「作る」を押した → 同じ（K9）。ログアウトが失敗したあとに押すと、確かめが入れかわる。
  const user = userEvent.setup()
  let fail: (e: unknown) => void = () => undefined
  const s = start('W', { over: { 'POST /api/logout': () => new Promise<Response>((_r, reject) => (fail = reject)) } })
  await reach(user, s, 'N')
  unsent()
  await user.click(button('ログアウト') as HTMLElement)
  await arm()
  await user.click(button('ログアウトする') as HTMLElement)
  await pressMain(user, s)
  await s.answer(0, again('W', 21))
  expect(screen.getByText(LOGOUT)).toBeInTheDocument()
  noQuestion(s)
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
  await act(async () => fail(new TypeError('Failed to fetch')))
  await settle()
  await pressMain(user, s)
  expect(screen.queryByText(LOGOUT)).toBeNull()
  await s.answer(1, again('W', 21))
  expect(question(s)).toBeInTheDocument()
  discardPending(1, 7, UNSENT_KEY)
})
it('I-x42', async () => {
  // チャンネルの「削除」の確かめが開いている時に「作る」を押した → 閉じて、断られたら聞く（x21 の逆の順。K9）。
  const user = userEvent.setup()
  const s = start('I')
  await reach(user, s, 'N')
  await user.click(screen.getByRole('button', { name: '削除' }))
  expect(screen.getByText(/を削除しますか？/)).toBeInTheDocument()
  await pressMain(user, s)
  expect(screen.queryByText(/を削除しますか？/)).toBeNull()
  await s.answer(0, again('I', 21))
  expect(question(s)).toBeInTheDocument()
})
it('W-x43', async () => {
  // 断りの文が出ている時に名前を書き換えた → 文は消える（前の名前の話が残ると、うそになる。K9・守9）。
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'A')
  act(() => screen.getByRole('button', { name: 'ログアウト' }).focus())
  await s.answer(0, again('W', 21))
  expect(screen.getByText(s.page.notice)).toBeInTheDocument()
  await user.type(box(), 'b')
  expect(screen.queryByText(s.page.notice)).toBeNull()
})
it('I-x44', async () => {
  // 「作る」が届かず、すぐあとに「無効にする」も失敗した → 作れなかった理由が、上書きされずに残る（K9）。
  const user = userEvent.setup()
  let done: (r: Response) => void = () => undefined
  const s = start('I', { over: { 'POST /api/workspaces/3/invites/21/revoke': () => new Promise<Response>((r) => (done = r)) } })
  s.now.links = [21]
  await reach(user, s, 'A')
  await user.click(button('無効にする') as HTMLElement)
  await arm()
  const acts = screen.getAllByRole('button', { name: '無効にする' })
  await user.click(acts[acts.length - 1])
  await s.answer(0, null)
  expect(screen.getByText(s.page.failed)).toBeInTheDocument()
  await act(async () => done(json(500, { code: 'internal', message: 'x' })))
  await settle()
  expect(screen.getByText(s.page.failed)).toBeInTheDocument()
  expect(screen.getAllByRole('alert')).toHaveLength(2)
})

it('I-x45', async () => {
  // 押す前から別の欄にフォーカスがあり、押しても移らなかった → 押した時のままなので、確かめが出る（K9。文だけのくり返しにしない）。
  const user = userEvent.setup()
  const s = start('I')
  await open(s)
  const name = screen.getByRole('textbox', { name: /^名前/ })
  await user.type(name, 'zat')
  fireEvent.click(mainButton(s) as HTMLElement) // フォーカスを移さずに押す
  await settle(10)
  expect(name).toHaveFocus()
  await s.answer(0, again('I', 21))
  expect(question(s)).toBeInTheDocument()
  expect(name).toHaveValue('zat')
})

// 順番を混ぜる：偽のサーバーに K1〜K3 を入れ、別のタブが割りこむ中で、ばらばらに操作する。
// 守1・守6：この画面が作るのは、「もう 1 つ作る」を押した数と、前のものがない時の 1 つまで。1 手で増えるのも 1 つまで。守3：名前が消えるのは、作れたと届いた時だけ。
for (const k of ['W', 'I'] as const) {
  it(`${k}-Z1`, async () => {
    let asked = 0
    let arrived = 0 // 遅れた送信が、あとから届いた回数
    for (let seed = 1; seed <= 10; seed++) {
      const user = userEvent.setup()
      let x = seed * 7919
      const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n
      const db: { id: number; key: string }[] = []
      let next = 21
      let confirmed = 0 // 「もう 1 つ作る」を押した回数
      let late: (() => void)[] = [] // 遅れていて、まだサーバーに届いていない送信
      let mine = 0 // この画面が作った数
      let told = true // 作れたと届いた（名前が空になってよい）
      const reply = (id: number, status: number) =>
        k === 'W' ? json(status, { workspace: { id, name: 'a' }, general_conversation_id: id * 10 }) : json(status, { invite: link(id) })
      const s = start(k, {
        over: {
          [PAGE[k].call]: async (body) => {
            const b = body as Sent
            // サーバーの仕事（K1〜K3）。届いた時に行う。
            const work = (): Response => {
              const prev = db.find((d) => d.key === b.client_key)
              const newest = db.at(-1)
              if (prev !== undefined) {
                return reply(prev.id, 200)
              }
              if (newest !== undefined && newest.id > (b.after_id ?? 0)) {
                return again(k, newest.id)
              }
              db.push({ id: next, key: b.client_key })
              mine++
              s.now.links = db.map((d) => d.id)
              return reply(next++, 201)
            }
            // 0：届いたが、返事がない。1：届かない。2：遅れて、あとの手で届く（画面には「届かない」と見える）。ほか：ふつう。
            const how = rnd(6)
            if (how === 0) {
              work()
            } else if (how === 2) {
              late.push(() => void work())
            }
            if (how <= 2) {
              throw new TypeError('Failed to fetch')
            }
            const res = work()
            told ||= res.ok
            return res
          },
          ...Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => i + 20).map((id) => [
              `GET /api/workspaces/${id}`,
              () => json(200, { workspace: { id, name: 'a' }, is_owner: true, conversations: [{ ...general, id: id * 10 }], channel_count: 1, channel_limit: 100 }),
            ]),
          ),
        },
      })
      await open(s)
      for (let step = 0; step < 12; step++) {
        if (currentLocation() !== s.page.path) {
          await comeBack(s)
        }
        if (k === 'W' && box().value === '') {
          expect(told, `seed ${seed} step ${step}：名前が消えた`).toBe(true)
          await user.type(box(), 'a')
        }
        told = false
        if (late.length > 0 && rnd(2) === 0) {
          for (const arrive of late) {
            arrive()
          }
          late = []
          arrived++
        }
        const had = db.length
        let may = had === 0 ? 1 : 0
        const what = rnd(6)
        if (question(s) !== null) {
          if (what <= 2) {
            await arm()
            confirmed++
            may = 1
            await user.click(button(MORE) as HTMLElement)
          } else if (what === 3) {
            await user.click(button('やめる') as HTMLElement)
          } else if (what === 4) {
            db.push({ id: next++, key: `other-tab-key-${next}` })
            may = 1
          } else {
            await reload(s)
          }
        } else if (what === 5) {
          await reload(s)
        } else {
          await pressMain(user, s)
        }
        await settle(20)
        expect(db.length - had, `seed ${seed} step ${step}：増えた数`).toBeLessThanOrEqual(may)
        expect(mine, `seed ${seed} step ${step}：この画面が作った数`).toBeLessThanOrEqual(1 + confirmed)
      }
      asked += confirmed
      cleanup()
      resetSending()
      resetTabStore()
      sessionStorage.clear()
    }
    // 混ぜた中で、「もう 1 つ作る」を本当に押している。
    expect(asked).toBeGreaterThan(5)
    expect(arrived).toBeGreaterThan(5)
  }, 90_000)
}

// 表⑮（L-203 の段 15）：「作る」の成功・断りの知らせは、上の枠だけに出す。画面の中に文を足すと、行と「作る」が下がるため。
// 名前は [列]。無効にした時に消えるかは、上の「「無効にする」を開いただけでは…」が見る。
describe.each([
  { name: '新しいリンクは一覧の下に足しました', text: '新しいリンクは一覧の下に足しました。', res: () => made('I'), elsewhere: false },
  { name: '前に作ったリンクです', text: PAGE.I.replay, res: () => made('I', 200), elsewhere: false },
  { name: '少し前に作っています', text: PAGE.I.notice, res: () => again('I', 21), elsewhere: true },
])('表⑮：$name', ({ text, res, elsewhere }) => {
  const frame = () => within(screen.getByRole('region', { name: '離れたあとの知らせ' }))
  const shown = async () => {
    const user = userEvent.setup()
    const s = start('I')
    s.now.links = [21]
    await reach(user, s, 'A')
    // ほかの欄へ移っている間に断りが届くと、確かめを出せないので、文だけを枠に出す（K9）。
    if (elsewhere) {
      await user.click(screen.getByRole('textbox', { name: /^名前/ }))
    }
    await s.answer(0, res())
    expect(frame().getByText(text)).toBeInTheDocument()
    return { user, s }
  }
  it('[出し方] 枠に 1 つだけ出て、画面の中には足さない', async () => {
    await shown()
    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(document.querySelector('.settings-page')?.textContent).not.toContain(text)
  })
  it('[次の頼み] もう一度押した時に消える', async () => {
    const { user, s } = await shown()
    await pressMain(user, s)
    expect(s.sent()).toHaveLength(2)
    expect(screen.queryByText(text)).toBeNull()
  })
  it('[失敗] 次の頼みが失敗したら、失敗の文だけになる', async () => {
    const { user, s } = await shown()
    await pressMain(user, s)
    await s.answer(1, json(500, { code: 'internal', message: '' }))
    expect(screen.queryByText(text)).toBeNull()
    expect(frame().getAllByRole('alert')).toHaveLength(1)
    expect(frame().getByRole('alert')).toHaveTextContent('招待リンクを作れませんでした。')
  })
  it('[閉じる] 消えて、フォーカスはどこにもない所へ落ちない', async () => {
    const { user } = await shown()
    // 出て 0.5 秒は、「閉じる」を受けない（Q-939）。
    await settle(600)
    await user.click(frame().getByRole('button', { name: '閉じる' }))
    // 閉じた文は枠から消え、画面のどこにも残らない。
    expect(screen.queryByText(text)).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })
  it('[様子が変わる] ほかのリンクの一覧が読み直されても残り、リンクは一覧にある', async () => {
    const { s } = await shown()
    s.now.links = elsewhere ? [21] : [20, 21]
    await returnToTab()
    await settle()
    expect(screen.getByText(text)).toBeInTheDocument()
    const ids = [...document.querySelectorAll<HTMLElement>('li[data-invite-id]')].map((li) => li.dataset.inviteId)
    expect(ids).toEqual(elsewhere ? ['21'] : ['21', '20'])
  })
  it('[移る] ほかの画面へ移っても枠に残る', async () => {
    await shown()
    await leave()
    expect(frame().getByText(text)).toBeInTheDocument()
  })
})
it('表⑮：W の「少し前に作っています」：名前を打ち直したら消える（もう当てはまらない）', async () => {
  const user = userEvent.setup()
  const s = start('W')
  await reach(user, s, 'A')
  act(() => screen.getByRole('button', { name: 'ログアウト' }).focus())
  await s.answer(0, again('W', 21))
  expect(screen.getByText(s.page.notice)).toHaveAttribute('role', 'alert')
  await user.type(box(), 'b')
  expect(screen.queryByText(s.page.notice)).toBeNull()
})
