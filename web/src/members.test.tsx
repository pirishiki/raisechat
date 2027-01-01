import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { writeKnownChannels } from './lib/channelNotices.ts'
import { returnToTab } from './test/helpers.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import {
  currentLocation,
  json,
  loggedIn,
  pending,
  renderApp,
  stubServer,
  taro,
  type Handler,
  type Handlers,
} from './test/helpers.tsx'

// 「かたまり 17：キック・やめる・オーナーを譲る」の画面のテスト。
// 根拠は 2.1・A-05・F-32・A-02、画面設計書の S-05・S-07・S-08、Q-80〜Q-89、依頼書の約束だけ。
// 画面のコードは読まずに、設計書の文のままのボタンの名前・文で書いている。
// 偽物のサーバーは「世界」（メンバーの表・入っているワークスペースの表・自分の状態）を 1 つ持ち、
// キック・やめる・譲るで表を書き換える（画面が読み直したとき、本物のサーバーと同じ答えが返るように）。

// ---- 文（設計書の文のまま） ----

const SEND_FAILED = '通信を確かめて、もう一度試してください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const NOT_MEMBER = 'この人は、もうワークスペースにいません。'
const NO_ONE_TO_GIVE = '譲れる人はいません。'
const NOT_OWNER_ANY_MORE = 'オーナーではなくなったため、この画面は使えません。'
const LEFT_DRAFT_HEADING = '書きかけの文がありました。もう送れないため、要るときは、コピーしてください。'
const OWNER_CANNOT_LEAVE_ROW = 'オーナーをしているため、やめられません。先に、ワークスペースの設定でオーナーを譲ってください。'
const OWNER_CANNOT_LEAVE_API = 'オーナーはやめられません。先にオーナーを譲ってください。'
const NO_WORKSPACES = '入っているワークスペースはありません。'
const ACTION_KEY_MISMATCH = '操作を確かめられませんでした。画面を読み込み直してから、もう一度押してください。'

const kickConfirm = (name: string) => `${name}さんを退出させますか？`
const giveConfirm = (name: string) => `${name}さんにオーナーを譲りますか？ あなたはオーナーではなくなります`
const leaveConfirm = (name: string) => `${name} をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。`

// ---- 人・ワークスペース ----

type Member = { id: number; login_id: string; display_name: string; is_owner: boolean }

const owner: Member = { id: 1, login_id: 'taro', display_name: taro.display_name, is_owner: true }
const jiro: Member = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', is_owner: false }
const saburo: Member = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎', is_owner: false }

type WorkspaceItem = { id: number; name: string; is_owner: boolean }

const wsA: WorkspaceItem = { id: 3, name: '開発チーム', is_owner: true }
const wsDesign: WorkspaceItem = { id: 4, name: 'デザイン', is_owner: false }
const wsSales: WorkspaceItem = { id: 6, name: '営業', is_owner: false }

const generalChannel = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 3 }
const designGeneral = { id: 20, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 2 }

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const noBody = (): Response => json(200, {})

// 送った本文の合言葉（Q-90）。形がサーバーの決まり（16〜64 文字の英数字・_・-）に合うかも確かめる。
function clientKeyOf(body: unknown): string {
  const key = (body as { client_key?: unknown } | undefined)?.client_key
  expect(typeof key === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(key)).toBe(true)
  return key as string
}

// 呼ばれた順に答えを変える（最後の答えは、そのあともずっと使う）。
function sequence(...handlers: Handler[]): Handler {
  let index = 0
  return (body, signal) => {
    const handler = handlers[Math.min(index, handlers.length - 1)] as Handler
    index += 1
    return handler(body, signal)
  }
}

// ---- 偽物のサーバーの「世界」 ----

type DetailState = 'ok' | 'kicked' | 'left'

type World = {
  members: Member[]
  // GET /api/workspaces の答え（入った順）。
  workspaces: WorkspaceItem[]
  // 画面の人（太郎）が、ワークスペース 3 のオーナーか。
  isOwner: boolean
  // GET /api/workspaces/3 の答え方。
  detail: DetailState
}

function makeWorld(over: Partial<World> = {}): World {
  return { members: [owner, jiro, saburo], workspaces: [wsA], isOwner: true, detail: 'ok', ...over }
}

const KICK_2 = 'POST /api/workspaces/3/members/2/kick'
const KICK_5 = 'POST /api/workspaces/3/members/5/kick'
const OWNER = 'POST /api/workspaces/3/owner'
const LEAVE_3 = 'POST /api/workspaces/3/leave'
const LEAVE_4 = 'POST /api/workspaces/4/leave'
const MEMBERS = 'GET /api/workspaces/3/members'
const WORKSPACES = 'GET /api/workspaces'
const DETAIL_3 = 'GET /api/workspaces/3'

function detailResponse(w: World): Response {
  if (w.detail === 'kicked') {
    return json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
  }
  if (w.detail === 'left') {
    return json(404, { code: 'left', message: 'このワークスペースをやめました' })
  }
  return json(200, { workspace: { id: 3, name: '開発チーム' }, conversations: [generalChannel], is_owner: w.isOwner })
}

function membersResponse(w: World): Response {
  if (!w.isOwner) {
    return json(403, { code: 'not_owner', message: 'オーナーではないため、できません。' })
  }
  return json(200, { members: w.members })
}

// 会話 id のメッセージの読み込み（メインの画面を開くと呼ばれる）。
function messageHandlers(workspaceId: number, conversationId: number): Handlers {
  const base = `GET /api/workspaces/${workspaceId}/conversations/${conversationId}/messages`
  const empty: Handler = () => json(200, { messages: [], has_older: false, has_newer: false })
  return { [base]: empty, [`${base}?after=0`]: empty }
}

function handlersOf(w: World, over: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    [WORKSPACES]: () => json(200, { workspaces: w.workspaces }),
    [DETAIL_3]: () => detailResponse(w),
    [MEMBERS]: () => membersResponse(w),
    'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
    'GET /api/workspaces/4': () =>
      json(200, { workspace: { id: 4, name: 'デザイン' }, conversations: [designGeneral], is_owner: false }),
    ...messageHandlers(3, 7),
    ...messageHandlers(4, 20),
    // キック：表から外す（もういない人でも 200）。
    [KICK_2]: () => {
      w.members = w.members.filter((m) => m.id !== 2)
      return noBody()
    },
    [KICK_5]: () => {
      w.members = w.members.filter((m) => m.id !== 5)
      return noBody()
    },
    // 譲る：相手をオーナーにし、自分は普通のメンバーになる。
    [OWNER]: (body) => {
      const target = (body as { user_id: number }).user_id
      w.members = w.members.map((m) => ({ ...m, is_owner: m.id === target }))
      w.isOwner = false
      return noBody()
    },
    // やめる：入っているワークスペースの表から外す。
    [LEAVE_3]: () => {
      w.workspaces = w.workspaces.filter((x) => x.id !== 3)
      return noBody()
    },
    [LEAVE_4]: () => {
      w.workspaces = w.workspaces.filter((x) => x.id !== 4)
      return noBody()
    },
    'POST /api/workspaces/6/leave': () => {
      w.workspaces = w.workspaces.filter((x) => x.id !== 6)
      return noBody()
    },
    ...over,
  }
}

// ---- 画面の手伝い ----

type User = ReturnType<typeof userEvent.setup>

function open(path: string, w: World, over: Handlers = {}) {
  const server = stubServer(handlersOf(w, over))
  renderApp(path)
  return server
}

async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function connect() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => {
    lastSocket().serverHello()
  })
}

function push(data: unknown) {
  act(() => {
    lastSocket().serverSend(data)
  })
}

const membersNotice = (workspaceId = 3) => ({ type: 'members', workspace_id: workspaceId })

// どの POST にも、画面の人の番号（太郎＝1）のヘッダーが付いている。
function expectUserHeaderOnPosts(server: ReturnType<typeof stubServer>) {
  const posts = server.calls.filter((c) => c.key.startsWith('POST '))
  expect(posts.length).toBeGreaterThan(0)
  for (const post of posts) {
    expect(post.headers['x-raisechat-user']).toBe('1')
  }
}

// 設定の画面（S-07）を開き、メンバーの一覧が出るのを待つ。
async function openSettings(w: World, over: Handlers = {}, expectedCount = w.members.length) {
  const server = open('/w/3/settings', w, over)
  await screen.findByRole('heading', { name: '開発チーム の設定' })
  await screen.findByText(new RegExp(`（\\s*${expectedCount} 人\\s*）`))
  return server
}

const membersHeading = () => screen.getByRole('heading', { name: /^メンバー/ })

// 表示名を含む「その行」（いちばん内側の listitem）。
function memberRow(name: string): HTMLElement {
  const rows = screen
    .getAllByRole('listitem')
    .filter((li) => (li.textContent ?? '').includes(name))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)
  if (rows.length === 0) {
    throw new Error(`「${name}」の行が見つかりません`)
  }
  return rows[0] as HTMLElement
}

// 押して済んだ行は、同じ場所に押せない形で残る（L-203 の段 14。画面設計書 S-07「残す行」）。
function expectLocked(row: HTMLElement | null, label: string): void {
  expect(within(row as HTMLElement).getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'true')
}

function queryMemberRow(name: string): HTMLElement | null {
  try {
    return memberRow(name)
  } catch {
    return null
  }
}

// 確かめの文から、その確かめのボタンを探す。文と一緒に「取り消す側のボタン」を持つ、いちばん内側の親を使う。
// 決める側のボタンは、取り消す側のすぐ前（設計書の並び：「退出させる」「やめる」／「やめる」「キャンセル」）。
function confirmOf(text: string | RegExp, cancelLabel: string): { textNode: HTMLElement; ok: HTMLElement; cancel: HTMLElement } {
  const textNode = screen.getByText(text)
  let node: HTMLElement | null = textNode
  while (node !== null) {
    const buttons = Array.from(node.querySelectorAll('button'))
    const cancelIndex = buttons.findIndex((b) => b.textContent === cancelLabel)
    if (cancelIndex > 0) {
      return { textNode, ok: buttons[cancelIndex - 1] as HTMLElement, cancel: buttons[cancelIndex] as HTMLElement }
    }
    node = node.parentElement
  }
  throw new Error('確かめの行が見つかりません')
}

// 設定の画面で、その人の行の「退出させる」を押して、確かめを出す。
async function openKickConfirm(user: User, name: string) {
  await user.click(within(memberRow(name)).getAllByRole('button', { name: '退出させる' })[0] as HTMLElement)
  await screen.findByText(kickConfirm(name))
}

async function openGiveConfirm(user: User, name: string) {
  await user.click(within(memberRow(name)).getByRole('button', { name: 'オーナーを譲る' }))
  await screen.findByText(giveConfirm(name))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  // jsdom には scrollIntoView がない。画面が「見えるところまで送る」を呼んでも壊れないようにする。
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

// ======================================================================
// S-07 メンバー
// ======================================================================

describe('S-07 メンバー：一覧（F-32・A-02・場面 1・8）', () => {
  it('場面 1：オーナーが開くと、自分に「オーナー」の印・ボタンなし、ほかの人に「オーナーを譲る」「退出させる」。人数「（3 人）」', async () => {
    await openSettings(makeWorld())

    expect(screen.getByText(/（\s*3 人\s*）/)).toBeInTheDocument()
    const mine = memberRow(owner.display_name)
    expect(within(mine).getByText('オーナー')).toBeInTheDocument()
    expect(within(mine).queryAllByRole('button')).toHaveLength(0)
    for (const other of [jiro, saburo]) {
      const row = memberRow(other.display_name)
      expect(within(row).queryByText('オーナー')).not.toBeInTheDocument()
      expect(within(row).getByRole('button', { name: 'オーナーを譲る' })).toBeInTheDocument()
      expect(within(row).getByRole('button', { name: '退出させる' })).toBeInTheDocument()
      // ユーザー ID は「@jiro」の形。
      expect(within(row).getByText(`@${other.login_id}`)).toBeInTheDocument()
    }
    expect(screen.queryByText(NO_ONE_TO_GIVE)).not.toBeInTheDocument()
  })

  it('場面 8：自分だけのときは「譲れる人はいません。」', async () => {
    await openSettings(makeWorld({ members: [owner] }))

    expect(screen.getByText(NO_ONE_TO_GIVE)).toBeInTheDocument()
    expect(screen.getByText(/（\s*1 人\s*）/)).toBeInTheDocument()
  })
})

describe('S-07 メンバー：退出させる（F-32・場面 2〜6・12）', () => {
  it('場面 2：「退出させる」→ 確かめの文にフォーカス → 「退出させる」で POST 1 回 → 行は「退出させました」で残り、結果を知らせ、フォーカスは同じ行のボタン', async () => {
    const user = userEvent.setup()
    const server = await openSettings(makeWorld())

    await openKickConfirm(user, jiro.display_name)
    const confirm = confirmOf(kickConfirm(jiro.display_name), 'やめる')
    expect(confirm.textNode).toHaveFocus()

    await user.click(confirm.ok)

    await waitFor(() => expectLocked(memberRow(jiro.display_name), '退出させました'))
    expect(server.count(KICK_2)).toBe(1)
    // 本文は合言葉だけ（Q-90）。
    const kickBody = server.calls.find((c) => c.key === KICK_2)?.body
    clientKeyOf(kickBody)
    expect(Object.keys(kickBody as object)).toEqual(['client_key'])
    expect(screen.getByText(`${jiro.display_name}さんを退出させました。`)).toBeInTheDocument()
    expect(screen.getByText(/（\s*2 人\s*）/)).toBeInTheDocument()
    expect(within(memberRow(jiro.display_name)).getByRole('button', { name: '退出させました' })).toHaveFocus()
    expect(screen.queryByText(kickConfirm(jiro.display_name))).not.toBeInTheDocument()
    expectUserHeaderOnPosts(server)
  })

  it('場面 3：確かめで「やめる」→ 閉じて、フォーカスはその行の「退出させる」へ戻る。POST は出ない', async () => {
    const user = userEvent.setup()
    const server = await openSettings(makeWorld())

    await openKickConfirm(user, saburo.display_name)
    await user.click(confirmOf(kickConfirm(saburo.display_name), 'やめる').cancel)

    await waitFor(() => expect(screen.queryByText(kickConfirm(saburo.display_name))).not.toBeInTheDocument())
    expect(within(memberRow(saburo.display_name)).getByRole('button', { name: '退出させる' })).toHaveFocus()
    expect(server.count(KICK_5)).toBe(0)
    expect(queryMemberRow(saburo.display_name)).not.toBeNull()
  })

  it('場面 4：返事を待つ間は「退出させています…」（押せない見た目でフォーカスは残る）。もう一度押しても POST は 1 回、「やめる」も効かない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = makeWorld()
    // 返事が来たとき、サーバーの表からも外す（読み直しても戻らないように）。
    const server = await openSettings(w, {
      [KICK_2]: (body, signal) =>
        Promise.resolve(slow.handler(body, signal)).then((res) => {
          w.members = w.members.filter((m) => m.id !== 2)
          return res
        }),
    })

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    const sending = await screen.findByRole('button', { name: '退出させています…' })
    expect(sending).toHaveFocus()
    expect(sending).not.toBeDisabled()
    expect(sending).toHaveAttribute('aria-disabled', 'true')

    await user.click(sending)
    await user.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.getByText(kickConfirm(jiro.display_name))).toBeInTheDocument()
    expect(server.count(KICK_2)).toBe(1)

    await act(async () => {
      slow.resolve(json(200, {}))
    })
    await waitFor(() => expectLocked(memberRow(jiro.display_name), '退出させました'))
    expect(server.count(KICK_2)).toBe(1)
  })

  it('場面 5：409 target_not_member → 理由を出し、一覧を読み直す（もういない人の行は、押せない形で残る。数には入れない）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const server = await openSettings(w, {
      [KICK_2]: () => {
        // 押す前に、相手が自分でやめていた。
        w.members = w.members.filter((m) => m.id !== 2)
        return json(409, { code: 'target_not_member', message: NOT_MEMBER })
      },
    })
    const before = server.count(MEMBERS)

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    expect(await screen.findByText(`『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${NOT_MEMBER}`)).toBeInTheDocument()
    await waitFor(() => expect(server.count(MEMBERS)).toBe(before + 1))
    // 退出させたのは自分ではないので、「退出させました」とは書かない（Q-1095）。
    await waitFor(() => expectLocked(memberRow(jiro.display_name), 'もういません'))
    expect(screen.getByText(/（\s*2 人\s*）/)).toBeInTheDocument()
  })

  it('場面 6：届かない → 「送れませんでした。…」、もう一度押せて、2 回目で通る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const kicked: Handler = () => {
      w.members = w.members.filter((m) => m.id !== 2)
      return noBody()
    }
    const server = await openSettings(w, { [KICK_2]: sequence(networkDown, kicked) })

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    expect(await screen.findByText(`『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    expect(queryMemberRow(jiro.display_name)).not.toBeNull()
    expect(server.count(KICK_2)).toBe(1)

    // 確かめが開いたままなら、そのまま押す。閉じていたら、開き直す。
    if (screen.queryByText(kickConfirm(jiro.display_name)) === null) {
      await openKickConfirm(user, jiro.display_name)
    }
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    await waitFor(() => expectLocked(memberRow(jiro.display_name), '退出させました'))
    expect(server.count(KICK_2)).toBe(2)
    // 確かめは開いたまま、押し直しは同じ合言葉で送る（Q-90）。
    const keys = server.calls.filter((c) => c.key === KICK_2).map((c) => clientKeyOf(c.body))
    expect(keys[1]).toBe(keys[0])
    expectUserHeaderOnPosts(server)
  })

  it('Q-90：確かめを閉じて開き直したら、新しい合言葉にする（別の押しとして送る）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const server = await openSettings(w, {
      [KICK_2]: sequence(networkDown, () => {
        w.members = w.members.filter((m) => m.id !== 2)
        return noBody()
      }),
    })

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)
    expect(await screen.findByText(`『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').cancel)
    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    await waitFor(() => expectLocked(memberRow(jiro.display_name), '退出させました'))
    const keys = server.calls.filter((c) => c.key === KICK_2).map((c) => clientKeyOf(c.body))
    expect(keys).toHaveLength(2)
    expect(keys[1]).not.toBe(keys[0])
  })

  it('場面 12：行のボタンと確かめの 2 つのボタンに、その人の表示名が結び付いている（aria-describedby）', async () => {
    const user = userEvent.setup()
    await openSettings(makeWorld())

    const row = memberRow(saburo.display_name)
    expect(within(row).getByRole('button', { name: 'オーナーを譲る' })).toHaveAccessibleDescription(new RegExp(saburo.display_name))
    expect(within(row).getByRole('button', { name: '退出させる' })).toHaveAccessibleDescription(new RegExp(saburo.display_name))
    expect(within(row).getByRole('button', { name: '退出させる' })).toHaveAttribute('aria-describedby')

    await openKickConfirm(user, saburo.display_name)
    const kick = confirmOf(kickConfirm(saburo.display_name), 'やめる')
    expect(kick.ok).toHaveAccessibleDescription(new RegExp(saburo.display_name))
    expect(kick.cancel).toHaveAccessibleDescription(new RegExp(saburo.display_name))
    expect(kick.ok).toHaveAttribute('aria-describedby')
    expect(kick.cancel).toHaveAttribute('aria-describedby')
  })

  it('場面 12：オーナーを譲る確かめの 2 つのボタンにも、その人の表示名が結び付いている', async () => {
    const user = userEvent.setup()
    await openSettings(makeWorld())

    await openGiveConfirm(user, jiro.display_name)
    const give = confirmOf(giveConfirm(jiro.display_name), 'やめる')
    expect(give.ok).toHaveAccessibleDescription(new RegExp(jiro.display_name))
    expect(give.cancel).toHaveAccessibleDescription(new RegExp(jiro.display_name))
  })

  it('1 つの行に出す確かめは 1 つだけ（片方を開いたら、もう片方は閉じる）', async () => {
    const user = userEvent.setup()
    await openSettings(makeWorld())

    await openKickConfirm(user, jiro.display_name)

    // 確かめを開いている行は、確かめが 1 つだけ（行のふつうのボタンは、確かめに置き換わる）。
    expect(screen.queryByText(giveConfirm(jiro.display_name))).not.toBeInTheDocument()
    expect(within(memberRow(jiro.display_name)).queryByRole('button', { name: 'オーナーを譲る' })).not.toBeInTheDocument()

    // 閉じてから、もう片方を開く。開いているのは、もう片方だけ。
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').cancel)
    await openGiveConfirm(user, jiro.display_name)
    expect(screen.queryByText(kickConfirm(jiro.display_name))).not.toBeInTheDocument()
  })
})

describe('S-07 メンバー：読み込めないとき（C-07・場面 7）', () => {
  it('場面 7：一覧が読めない → 「サーバーに届きません。…」と「もう一度試す」。「0 人」「譲れる人はいません。」は出さない。押すと読み直す', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const server = open('/w/3/settings', w, { [MEMBERS]: sequence(networkDown, () => membersResponse(w)) })
    await screen.findByRole('heading', { name: '開発チーム の設定' })

    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()
    expect(screen.queryByText(/（\s*0 人\s*）/)).not.toBeInTheDocument()
    expect(screen.queryByText(NO_ONE_TO_GIVE)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    expect(await screen.findByText(/（\s*3 人\s*）/)).toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
    expect(server.count(MEMBERS)).toBe(2)
  })
})

describe('S-07 メンバー：オーナーを譲る（A-02・場面 9・10）', () => {
  it('場面 9：「オーナーを譲る」→ 確かめ → 「譲る」→ 画面全体が「譲りました。…」と「ワークスペースへ戻る」になり、フォーカスがその文へ', async () => {
    const user = userEvent.setup()
    const server = await openSettings(makeWorld())

    await openGiveConfirm(user, jiro.display_name)
    const confirm = confirmOf(giveConfirm(jiro.display_name), 'やめる')
    expect(confirm.textNode).toHaveFocus()
    await user.click(confirm.ok)

    const done = await screen.findByText(
      `「開発チーム」のオーナーを${jiro.display_name}さんに譲りました。この画面は、オーナーだけが使えます。`,
    )
    expect(done).toHaveFocus()
    expect(screen.getByText('ワークスペースへ戻る')).toBeInTheDocument()
    // 画面全体が変わるので、メンバーの一覧も、ほかのまとまりも出ない。
    expect(screen.queryByRole('heading', { name: /^メンバー/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出させる' })).not.toBeInTheDocument()
    expect(server.count(OWNER)).toBe(1)
    const ownerBody = server.calls.find((c) => c.key === OWNER)?.body
    expect(ownerBody).toEqual({ user_id: 2, client_key: clientKeyOf(ownerBody) })
    expectUserHeaderOnPosts(server)
  })

  it('場面 9：「譲る」の返事を待つ間は「譲っています…」。もう一度押しても POST は 1 回', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = makeWorld()
    const server = await openSettings(w, { [OWNER]: slow.handler })

    await openGiveConfirm(user, jiro.display_name)
    await user.click(confirmOf(giveConfirm(jiro.display_name), 'やめる').ok)

    const sending = await screen.findByRole('button', { name: '譲っています…' })
    expect(sending).toHaveFocus()
    expect(sending).toHaveAttribute('aria-disabled', 'true')
    await user.click(sending)
    expect(server.count(OWNER)).toBe(1)

    // 本物のサーバーは、譲り終えてから 200 を返す（譲ったあとの読み直しは「オーナーでない」と答える）。
    w.isOwner = false
    w.members = w.members.map((m) => ({ ...m, is_owner: m.id === jiro.id }))
    await act(async () => {
      slow.resolve(json(200, {}))
    })
    await screen.findByText(/のオーナーを.*さんに譲りました。/)
  })

  // 場面の一覧（docs/matrix-false-success.md）の V3 × N2。間の仕組みが、サーバーの代わりに HTML の 200 を返した。
  it('「譲る」に HTML の 200 が返った → 「送れませんでした。…」。譲ったとは出さず、設定の画面のまま /V3/N2', async () => {
    const user = userEvent.setup()
    const server = await openSettings(makeWorld(), {
      [OWNER]: () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    })

    await openGiveConfirm(user, jiro.display_name)
    await user.click(confirmOf(giveConfirm(jiro.display_name), 'やめる').ok)

    expect(await screen.findByText(`『開発チーム』のオーナーを 鈴木 次郎（@jiro）さん に譲れませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    await settle()
    expect(server.count(OWNER)).toBe(1)
    expect(screen.queryByText(/さんに譲りました。/)).not.toBeInTheDocument()
    expect(membersHeading()).toBeInTheDocument()
    // 確かめは開いたままで、もう一度押せる。
    expect(confirmOf(giveConfirm(jiro.display_name), 'やめる').ok).toHaveAttribute('aria-disabled', 'false')
  })

  it('場面 10：開いている間に `members` の知らせが届き、読み直したら is_owner が false → 「オーナーではなくなったため、この画面は使えません。」と「ワークスペースへ戻る」', async () => {
    const w = makeWorld()
    await openSettings(w)
    await connect()

    // ほかのタブで譲った。
    w.isOwner = false
    w.members = w.members.map((m) => ({ ...m, is_owner: m.id === 2 }))
    push(membersNotice())

    expect(await screen.findByText(NOT_OWNER_ANY_MORE)).toBeInTheDocument()
    expect(screen.getByText('ワークスペースへ戻る')).toBeInTheDocument()
    // 「見つかりません」とは出さない（Q-87）。
    expect(screen.queryByText('見つかりません。')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出させる' })).not.toBeInTheDocument()
  })

  it('場面 10：オーナーでない人が場所を直接開いたら、今までどおり「見つかりません」', async () => {
    open('/w/3/settings', makeWorld({ isOwner: false }))

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.queryByText(NOT_OWNER_ANY_MORE)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出させる' })).not.toBeInTheDocument()
  })
})

describe('S-07 メンバー：押していないのに行が消えたとき（場面 11）', () => {
  it('場面 11：フォーカスのある行のボタンが、知らせで読み直したらいなくなっていた → フォーカスは見出し「メンバー」', async () => {
    const w = makeWorld()
    await openSettings(w)
    await connect()

    const button = within(memberRow(jiro.display_name)).getByRole('button', { name: 'オーナーを譲る' })
    act(() => button.focus())
    expect(button).toHaveFocus()

    // ほかのタブで、鈴木さんが退出させられた。
    w.members = w.members.filter((m) => m.id !== 2)
    push(membersNotice())

    await waitFor(() => expect(queryMemberRow(jiro.display_name)).toBeNull())
    expect(membersHeading()).toHaveFocus()
    expect(screen.getByText(/（\s*2 人\s*）/)).toBeInTheDocument()
  })

  it('場面 11：確かめを出していた行が、知らせで読み直したらいなくなっていた → フォーカスは見出し、確かめも閉じる', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openSettings(w)
    await connect()

    await openKickConfirm(user, jiro.display_name)
    w.members = w.members.filter((m) => m.id !== 2)
    push(membersNotice())

    await waitFor(() => expect(queryMemberRow(jiro.display_name)).toBeNull())
    expect(screen.queryByText(kickConfirm(jiro.display_name))).not.toBeInTheDocument()
    expect(membersHeading()).toHaveFocus()
  })

  it('知らせ（members）が届くと、メンバーの一覧を読み直す（人が増えたら出る）', async () => {
    const w = makeWorld({ members: [owner, jiro] })
    const server = await openSettings(w)
    await connect()
    const before = server.count(MEMBERS)

    w.members = [owner, jiro, saburo]
    push(membersNotice())

    expect(await screen.findByText(/（\s*3 人\s*）/)).toBeInTheDocument()
    expect(queryMemberRow(saburo.display_name)).not.toBeNull()
    expect(server.count(MEMBERS)).toBeGreaterThan(before)
  })
})

// ======================================================================
// S-05 退出の画面
// ======================================================================

describe('S-05 自分がキックされた・やめた（Q-85・場面 13・14）', () => {
  it('場面 13：開いている間に `members` の知らせ → 読み直しが 404 kicked →「「開発チーム」から退出になりました」が見出しに出てフォーカス。ほかのワークスペースがあれば「「デザイン」へ移る」', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign, wsSales] })
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    await connect()

    w.detail = 'kicked'
    w.workspaces = [wsDesign, wsSales]
    push(membersNotice())

    const heading = await screen.findByRole('heading', { name: '「開発チーム」から退出になりました' })
    await waitFor(() => expect(heading).toHaveFocus())
    // 一番前に入ったワークスペースへ移る。
    const next = screen.getByRole('link', { name: '「デザイン」へ移る' })
    expect(next.getAttribute('href') ?? '').toMatch(/^\/w\/4/)
    // 一覧の列と会話の列は消える。
    expect(screen.queryByRole('link', { name: /general/ })).not.toBeInTheDocument()
  })

  it('場面 13：ほかのワークスペースがなければ「新しいワークスペースを作る」', async () => {
    const w = makeWorld()
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    await connect()

    w.detail = 'kicked'
    w.workspaces = []
    push(membersNotice())

    await screen.findByRole('heading', { name: '「開発チーム」から退出になりました' })
    expect(screen.getByRole('link', { name: '新しいワークスペースを作る' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /へ移る/ })).not.toBeInTheDocument()
  })

  it('場面 14：やめた（left）なら「「開発チーム」をやめました」', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    await connect()

    w.detail = 'left'
    w.workspaces = [wsDesign]
    push(membersNotice())

    const heading = await screen.findByRole('heading', { name: '「開発チーム」をやめました' })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(screen.queryByRole('heading', { name: /退出になりました/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: '「デザイン」へ移る' })).toBeInTheDocument()
  })

  it('次に読み込んだとき（開き直し）も、キックされていたら退出の画面を出す', async () => {
    const w = makeWorld({ workspaces: [wsDesign], detail: 'kicked' })
    open('/w/3/c/7', w)

    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '「デザイン」へ移る' })).toBeInTheDocument()
  })
})

describe('S-05 退出の画面の書きかけ（Q-81・場面 15）', () => {
  const DRAFT = '明日の会議の資料を送る'

  // 書きかけと、見たことのあるチャンネルの覚え書きを、タブの中に置く。
  function putDraft() {
    writeMessageDraft(1, 7, { body: DRAFT, pending: null })
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
  }

  async function getKicked(w: World) {
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    await connect()
    w.detail = 'kicked'
    w.workspaces = []
    push(membersNotice())
    await screen.findByRole('heading', { name: /退出になりました/ })
  }

  it('場面 15：書きかけがあれば、案内の文・チャンネルの名前・その文（書き換えられない）を出す', async () => {
    putDraft()
    await getKicked(makeWorld())

    expect(await screen.findByText(LEFT_DRAFT_HEADING)).toBeInTheDocument()
    expect(screen.getByText('#general')).toBeInTheDocument()
    const box = screen.getByDisplayValue(DRAFT)
    expect(box).toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
  })

  it('場面 15：「閉じる」で隠れる。書きかけは捨てない（L-192 の T11）。読み込み直しても出ない', async () => {
    const user = userEvent.setup()
    putDraft()
    const w = makeWorld()
    await getKicked(w)
    await screen.findByText(LEFT_DRAFT_HEADING)

    await user.click(screen.getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByText(LEFT_DRAFT_HEADING)).not.toBeInTheDocument())
    expect(screen.queryByDisplayValue(DRAFT)).not.toBeInTheDocument()
    // 「閉じる」を押したら、フォーカスは見出しへ。
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toHaveFocus()
    // 消さずに隠すだけ：入り直したら、入力欄に戻る（leftClosed.matrix.test.tsx の W24）。
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)

    // 読み込み直す（同じタブの sessionStorage は残る）。
    cleanup()
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: /退出になりました/ })
    await settle()
    expect(screen.queryByText(LEFT_DRAFT_HEADING)).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue(DRAFT)).not.toBeInTheDocument()
  })

  it('場面 15：「閉じる」を押す前に読み込み直すと、また出る', async () => {
    putDraft()
    await getKicked(makeWorld())
    await screen.findByText(LEFT_DRAFT_HEADING)

    cleanup()
    renderApp('/w/3/c/7')

    expect(await screen.findByText(LEFT_DRAFT_HEADING)).toBeInTheDocument()
    expect(screen.getByText('#general')).toBeInTheDocument()
    expect(screen.getByDisplayValue(DRAFT)).toHaveAttribute('readonly')
  })

  it('書きかけがなければ、案内の文は出ない', async () => {
    await getKicked(makeWorld())
    await settle()

    expect(screen.queryByText(LEFT_DRAFT_HEADING)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '閉じる' })).not.toBeInTheDocument()
  })
})

describe('S-05 もう入っていないワークスペースの書きかけ（Q-88・場面 16・17）', () => {
  const DRAFT = 'もう送れない書きかけ'
  const FRAME_TAIL = 'には、もう入っていないため、書きかけの文を送れません。要るときは、コピーしてください。'

  // 前に、ワークスペース A（開発チーム）を開いて、A の名前を画面に見せておく。
  async function seeWorkspaceA(w: World) {
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    cleanup()
    // 次の画面の準備：A に書きかけが残ったまま、画面を閉じた。
    writeMessageDraft(1, 7, { body: DRAFT, pending: null })
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
    expect(w).toBeDefined()
  }

  it('場面 16：B を開いたとき、A（もう入っていない）の書きかけが残っていたら、会話の列の上に枠を出す。フォーカスは移さない。「閉じる」で消える', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await seeWorkspaceA(w)

    // A からキックされて、一覧には B だけ。A に聞いても 404 kicked。
    w.workspaces = [wsDesign]
    w.detail = 'kicked'
    open('/w/4/c/20', w)

    const frame = await screen.findByText(`「開発チーム」${FRAME_TAIL}`)
    expect(frame).toBeInTheDocument()
    expect(screen.getByText('#general')).toBeInTheDocument()
    expect(screen.getByDisplayValue(DRAFT)).toHaveAttribute('readonly')
    // 自分の操作で出たものではないので、フォーカスは移さない。
    expect(frame).not.toHaveFocus()
    expect(frame.contains(document.activeElement)).toBe(false)

    await user.click(screen.getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByText(`「開発チーム」${FRAME_TAIL}`)).not.toBeInTheDocument())
    expect(screen.queryByDisplayValue(DRAFT)).not.toBeInTheDocument()
    // 消さずに隠すだけ：入り直したら、入力欄に戻る（leftClosed.matrix.test.tsx の W24）。
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)

    // 読み込み直しても出ない。
    cleanup()
    renderApp('/w/4/c/20')
    await screen.findByRole('link', { name: /general/ })
    await settle()
    expect(screen.queryByText(new RegExp(FRAME_TAIL))).not.toBeInTheDocument()
  })

  it('場面 16：この枠は、ワークスペースの画面の中の「退出の画面」ではなく、B の会話の列は出したまま', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await seeWorkspaceA(w)
    w.workspaces = [wsDesign]
    w.detail = 'kicked'
    open('/w/4/c/20', w)

    await screen.findByText(new RegExp(FRAME_TAIL))
    expect(screen.getByRole('link', { name: /general/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /退出になりました/ })).not.toBeInTheDocument()
  })

  it('場面 16：A の名前を覚えていない（このタブで A を開いていない）ときは「前に入っていたワークスペース」と出す', async () => {
    const w = makeWorld({ workspaces: [wsDesign] })
    // A を画面で開かないまま、A の書きかけとチャンネルの覚えだけが残っている。
    writeMessageDraft(1, 7, { body: DRAFT, pending: null })
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
    w.detail = 'kicked'
    open('/w/4/c/20', w)

    expect(await screen.findByText(`前に入っていたワークスペース${FRAME_TAIL}`)).toBeInTheDocument()
    expect(screen.getByDisplayValue(DRAFT)).toHaveAttribute('readonly')
  })

  it('場面 17：A に聞いたら 200（一覧が古いだけ）→ 枠を出さない。書きかけも捨てない', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await seeWorkspaceA(w)

    // 一覧には A がない（古い）が、A に聞くと今も入っている。
    w.workspaces = [wsDesign]
    w.detail = 'ok'
    const server = open('/w/4/c/20', w)

    await screen.findByRole('link', { name: /general/ })
    await waitFor(() => expect(server.count(DETAIL_3)).toBeGreaterThan(0))
    await settle(100)

    expect(screen.queryByText(new RegExp(FRAME_TAIL))).not.toBeInTheDocument()
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)
  })

  it('場面 17：A に聞いても届かない → 枠を出さない。書きかけも捨てない', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await seeWorkspaceA(w)

    w.workspaces = [wsDesign]
    const server = open('/w/4/c/20', w, { [DETAIL_3]: networkDown })

    await screen.findByRole('link', { name: /general/ })
    await waitFor(() => expect(server.count(DETAIL_3)).toBeGreaterThan(0))
    await settle(100)

    expect(screen.queryByText(new RegExp(FRAME_TAIL))).not.toBeInTheDocument()
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)
  })
})

// ======================================================================
// S-08 自分の設定
// ======================================================================

describe('S-08 自分の設定（Q-80・A-05・場面 18〜24）', () => {
  const rowsOfThree = () => makeWorld({ workspaces: [wsDesign, wsA, wsSales] })

  async function openMe(w: World, over: Handlers = {}) {
    const server = open('/me', w, over)
    await screen.findByRole('heading', { name: '自分の設定' })
    // 一覧の読み込みが終わるのを待つ。
    await waitFor(() => expect(screen.queryByText('読み込んでいます…')).not.toBeInTheDocument())
    return server
  }

  // ワークスペースの名前を含む 1 行（いちばん内側の listitem）。
  function workspaceRow(name: string): HTMLElement {
    const rows = screen
      .getAllByRole('listitem')
      .filter((li) => (li.textContent ?? '').includes(name))
      .filter((li) => within(li).queryAllByRole('listitem').length === 0)
    if (rows.length === 0) {
      throw new Error(`「${name}」の行が見つかりません`)
    }
    return rows[0] as HTMLElement
  }

  function queryWorkspaceRow(name: string): HTMLElement | null {
    try {
      return workspaceRow(name)
    } catch {
      return null
    }
  }

  const leaveHeading = () => screen.getByRole('heading', { name: 'ワークスペースをやめる' })

  async function openLeaveConfirm(user: User, name: string) {
    await user.click(within(workspaceRow(name)).getByRole('button', { name: 'やめる' }))
    await screen.findByText(leaveConfirm(name))
  }

  it('場面 18：開くと「自分の設定」「そのほか」、ログインしている人の表示名とユーザー ID、「ログアウト」が出る', async () => {
    await openMe(rowsOfThree())

    expect(screen.getByRole('heading', { name: 'そのほか' })).toBeInTheDocument()
    expect(screen.getAllByText(new RegExp(taro.display_name)).length).toBeGreaterThan(0)
    expect(screen.getAllByText(new RegExp(taro.login_id)).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    expect(leaveHeading()).toBeInTheDocument()
  })

  it('場面 18：入っているワークスペースが入った順に並ぶ。オーナーのものには理由と「設定へ」、ほかには「やめる」', async () => {
    await openMe(rowsOfThree())

    const rows = ['デザイン', '開発チーム', '営業'].map((name) => workspaceRow(name))
    // 返ってきた順（入った順）のまま、上から並ぶ。
    expect(rows[0]!.compareDocumentPosition(rows[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(rows[1]!.compareDocumentPosition(rows[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const ownerRow = workspaceRow('開発チーム')
    expect(within(ownerRow).getByText(OWNER_CANNOT_LEAVE_ROW)).toBeInTheDocument()
    expect(within(ownerRow).getByRole('link', { name: '設定へ' })).toHaveAttribute('href', '/w/3/settings')
    expect(within(ownerRow).queryByRole('button', { name: 'やめる' })).not.toBeInTheDocument()

    for (const name of ['デザイン', '営業']) {
      const row = workspaceRow(name)
      expect(within(row).getByRole('button', { name: 'やめる' })).toBeInTheDocument()
      expect(within(row).queryByText(OWNER_CANNOT_LEAVE_ROW)).not.toBeInTheDocument()
      expect(within(row).queryByRole('link', { name: '設定へ' })).not.toBeInTheDocument()
    }
  })

  it('場面 19：「やめる」→ 確かめに「やめる」と「キャンセル」→「やめる」で POST 1 回 → 行は「やめました」で残り「デザイン をやめました。」を読み上げ、フォーカスは同じ行のボタン', async () => {
    const user = userEvent.setup()
    const server = await openMe(rowsOfThree())

    await openLeaveConfirm(user, 'デザイン')
    const confirm = confirmOf(leaveConfirm('デザイン'), 'キャンセル')
    expect(confirm.textNode).toHaveFocus()
    expect(confirm.ok).toHaveTextContent('やめる')
    await user.click(confirm.ok)

    await waitFor(() => expectLocked(queryWorkspaceRow('デザイン'), 'やめました'))
    expect(server.count(LEAVE_4)).toBe(1)
    const leaveBody = server.calls.find((c) => c.key === LEAVE_4)?.body
    clientKeyOf(leaveBody)
    expect(Object.keys(leaveBody as object)).toEqual(['client_key'])
    expect(screen.getByText('デザイン をやめました。')).toBeInTheDocument()
    expect(within(queryWorkspaceRow('デザイン') as HTMLElement).getByRole('button', { name: 'やめました' })).toHaveFocus()
    expect(screen.queryByText(leaveConfirm('デザイン'))).not.toBeInTheDocument()
    expectUserHeaderOnPosts(server)
  })

  it('場面 19：返事を待つ間は「やめています…」。もう一度押しても POST は 1 回、「キャンセル」も効かない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = rowsOfThree()
    // 返事が来たとき、サーバーの表からも外す（やめたあとに読み直した一覧に、戻らないように）。
    const server = await openMe(w, {
      [LEAVE_4]: (body, signal) =>
        Promise.resolve(slow.handler(body, signal)).then((res) => {
          w.workspaces = w.workspaces.filter((x) => x.id !== 4)
          return res
        }),
    })

    await openLeaveConfirm(user, 'デザイン')
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)

    const sending = await screen.findByRole('button', { name: 'やめています…' })
    expect(sending).toHaveFocus()
    expect(sending).toHaveAttribute('aria-disabled', 'true')
    await user.click(sending)
    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.getByText(leaveConfirm('デザイン'))).toBeInTheDocument()
    expect(server.count(LEAVE_4)).toBe(1)

    await act(async () => {
      slow.resolve(json(200, {}))
    })
    await waitFor(() => expectLocked(queryWorkspaceRow('デザイン'), 'やめました'))
  })

  it('場面 20：「キャンセル」→ 閉じて、フォーカスはその行の「やめる」へ。POST は出ない', async () => {
    const user = userEvent.setup()
    const server = await openMe(rowsOfThree())

    await openLeaveConfirm(user, '営業')
    await user.click(confirmOf(leaveConfirm('営業'), 'キャンセル').cancel)

    await waitFor(() => expect(screen.queryByText(leaveConfirm('営業'))).not.toBeInTheDocument())
    expect(within(workspaceRow('営業')).getByRole('button', { name: 'やめる' })).toHaveFocus()
    expect(server.calls.filter((c) => c.key.startsWith('POST '))).toHaveLength(0)
  })

  it('場面 21：409 owner_cannot_leave → 理由を出し、一覧を読み直す（その行が「オーナーをしているため…」に変わる）', async () => {
    const user = userEvent.setup()
    const w = rowsOfThree()
    const server = await openMe(w, {
      [LEAVE_4]: () => {
        // 押す前に、デザインのオーナーを譲られていた。
        w.workspaces = w.workspaces.map((x) => (x.id === 4 ? { ...x, is_owner: true } : x))
        return json(409, { code: 'owner_cannot_leave', message: OWNER_CANNOT_LEAVE_API })
      },
    })
    const before = server.count(WORKSPACES)

    await openLeaveConfirm(user, 'デザイン')
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)

    expect(await screen.findByText(`『デザイン』をやめられませんでした。${OWNER_CANNOT_LEAVE_API}`)).toBeInTheDocument()
    await waitFor(() => expect(server.count(WORKSPACES)).toBeGreaterThan(before))
    await waitFor(() => expect(within(workspaceRow('デザイン')).getByText(OWNER_CANNOT_LEAVE_ROW)).toBeInTheDocument())
  })

  it('場面 19：届かない → 「送れませんでした。…」と出て、もう一度押せる', async () => {
    const user = userEvent.setup()
    const w = rowsOfThree()
    const server = await openMe(w, {
      [LEAVE_4]: sequence(networkDown, () => {
        w.workspaces = w.workspaces.filter((x) => x.id !== 4)
        return noBody()
      }),
    })

    await openLeaveConfirm(user, 'デザイン')
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)

    expect(await screen.findByText(`『デザイン』をやめられませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    expect(queryWorkspaceRow('デザイン')).not.toBeNull()

    if (screen.queryByText(leaveConfirm('デザイン')) === null) {
      await openLeaveConfirm(user, 'デザイン')
    }
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)

    await waitFor(() => expectLocked(queryWorkspaceRow('デザイン'), 'やめました'))
    expect(server.count(LEAVE_4)).toBe(2)
    // 押し直しは、同じ合言葉で送る（Q-90。1 回目が実は届いていたら、サーバーが「済んでいる」と分かる）。
    const keys = server.calls.filter((c) => c.key === LEAVE_4).map((c) => clientKeyOf(c.body))
    expect(keys[1]).toBe(keys[0])
  })

  it('場面 22：入っているワークスペースが 0 個 →「入っているワークスペースはありません。」', async () => {
    await openMe(makeWorld({ workspaces: [] }))

    expect(await screen.findByText(NO_WORKSPACES)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'やめる' })).not.toBeInTheDocument()
  })

  it('場面 23：`members` の知らせで一覧を読み直す（ほかのタブで譲られた → その行が「オーナーをしているため…」に変わる）', async () => {
    const w = rowsOfThree()
    const server = await openMe(w)
    await connect()
    expect(within(workspaceRow('営業')).getByRole('button', { name: 'やめる' })).toBeInTheDocument()
    const before = server.count(WORKSPACES)

    w.workspaces = w.workspaces.map((x) => (x.id === 6 ? { ...x, is_owner: true } : x))
    push(membersNotice(6))

    await waitFor(() => expect(server.count(WORKSPACES)).toBeGreaterThan(before))
    await waitFor(() => expect(within(workspaceRow('営業')).getByText(OWNER_CANNOT_LEAVE_ROW)).toBeInTheDocument())
    expect(within(workspaceRow('営業')).queryByRole('button', { name: 'やめる' })).not.toBeInTheDocument()
  })

  it('場面 23：キックされた知らせで読み直したら、その行が消える', async () => {
    const w = rowsOfThree()
    await openMe(w)
    await connect()

    w.workspaces = w.workspaces.filter((x) => x.id !== 4)
    push(membersNotice(4))

    await waitFor(() => expect(queryWorkspaceRow('デザイン')).toBeNull())
    expect(queryWorkspaceRow('営業')).not.toBeNull()
  })

  it('場面 24：メインの画面の、一覧の列の一番下の自分の表示名のリンク（「自分の設定（表示名）」）を押すと /me へ移る', async () => {
    const user = userEvent.setup()
    open('/w/3/c/7', makeWorld())

    const link = await screen.findByRole('link', { name: `自分の設定（${taro.display_name}）` })
    expect(link).toHaveAttribute('href', '/me')
    await user.click(link)

    expect(await screen.findByRole('heading', { name: '自分の設定' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
  })
})

// ======================================================================
// PR 前のレビュー（かたまり 17）で見つかった形。直したあとの動きを確かめる。
// ======================================================================

describe('レビューの直し：書きかけを、入り直したワークスペースで捨てない（Q-88・Q-81）', () => {
  const DRAFT = 'まだ使う書きかけ'
  const FRAME = '「開発チーム」には、もう入っていないため、書きかけの文を送れません。要るときは、コピーしてください。'

  // ワークスペース A（開発チーム）の名前を見せてから、A の書きかけを残し、B（デザイン）を開いて Q-88 の枠を出す。
  async function frameShown(w: World, over: Handlers = {}) {
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    cleanup()
    writeMessageDraft(1, 7, { body: DRAFT, pending: null })
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
    w.workspaces = [wsDesign]
    w.detail = 'kicked'
    const server = open('/w/4/c/20', w, over)
    await screen.findByText(FRAME)
    return server
  }

  it('枠の「閉じる」：その間に入り直していても、捨てずに枠だけ閉じる', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await frameShown(w)

    // ほかのタブで、新しいリンクで入り直した（左の一覧は、まだ古い）。
    w.detail = 'ok'
    await user.click(screen.getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByText(FRAME)).not.toBeInTheDocument())
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)
  })

  it('枠の「閉じる」：サーバーに聞かないので、通信が切れていても閉じられる。書きかけは捨てない（L-192 の T11）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    let calls = 0
    await frameShown(w, {
      // 1 回目（枠を出す前の確かめ）は kicked。そのあとは届かない。
      [DETAIL_3]: (body, signal) => {
        calls += 1
        return calls === 1 ? detailResponse(w) : networkDown(body, signal)
      },
    })

    await user.click(screen.getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByText(FRAME)).not.toBeInTheDocument())
    expect(calls).toBe(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)
  })

  it('枠を出したあと、左の一覧に A がまた出てきたら（入り直した）、枠を出さない。書きかけも捨てない', async () => {
    const w = makeWorld({ workspaces: [wsA, wsDesign] })
    await frameShown(w)
    await connect()

    w.detail = 'ok'
    w.workspaces = [wsDesign, wsA]
    push(membersNotice(3))

    await waitFor(() => expect(screen.queryByText(FRAME)).not.toBeInTheDocument())
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)
  })

  it('退出の画面の「閉じる」：その間に入り直していても捨てない。タブに戻った時の読み直しで、ふだんの画面と入力欄に戻る', async () => {
    const user = userEvent.setup()
    writeMessageDraft(1, 7, { body: DRAFT, pending: null })
    writeKnownChannels(1, 3, new Map([[7, { name: 'general', isPrivate: false, joined: true }]]))
    const w = makeWorld()
    open('/w/3/c/7', w)
    await screen.findByRole('link', { name: /general/ })
    await connect()
    w.detail = 'kicked'
    w.workspaces = []
    push(membersNotice())
    await screen.findByRole('heading', { name: /退出になりました/ })

    // 別のウィンドウで入り直した。
    w.detail = 'ok'
    w.workspaces = [wsA]
    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(readMessageDraft(1, 7).body).toBe(DRAFT)

    // 「閉じる」はサーバーに聞かないので、入り直したことには、読み直した時に気づく（T17）。
    await returnToTab()
    expect(await screen.findByRole('link', { name: /general/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /退出になりました/ })).not.toBeInTheDocument()
    expect(await screen.findByDisplayValue(DRAFT)).not.toHaveAttribute('readonly')
  })
})

describe('レビューの直し：設定の画面（Q-87）', () => {
  it('タブの中に書けないときも、オーナーでなくなった画面に「チャンネルを作る」に入れた文を残す', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openSettings(w)
    await connect()
    // ここから、タブの中（sessionStorage）に書けない（容量がいっぱい・ブラウザの設定）。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    })
    await user.type(screen.getByLabelText(/^名前（/), '企画会議')

    w.isOwner = false
    push(membersNotice())

    expect(await screen.findByText(NOT_OWNER_ANY_MORE)).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'チャンネルを作るの書きかけ' })).toHaveValue('企画会議')
  })

  it('タブの中に書けないとき、オーナーでなくなったあと、またオーナーに戻っても、「チャンネルを作る」に入れた文と種類が戻る', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    await openSettings(w)
    await connect()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    })
    await user.type(screen.getByLabelText(/^名前（/), '企画会議')
    await user.click(screen.getByRole('radio', { name: /^プライベート/ }))

    w.isOwner = false
    push(membersNotice())
    expect(await screen.findByText(NOT_OWNER_ANY_MORE)).toBeInTheDocument()

    // ほかのタブで、オーナーを譲り返された。
    w.isOwner = true
    push(membersNotice())
    await waitFor(() => expect(screen.getByLabelText(/^名前（/)).toHaveValue('企画会議'))
    expect(screen.getByRole('radio', { name: /^プライベート/ })).toBeChecked()
  })

  it('譲るの返事より先に members の知らせが届いて読み直しても、「〇〇さんに譲りました」を出す', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = makeWorld()
    await openSettings(w, { [OWNER]: slow.handler })
    await connect()

    await openGiveConfirm(user, jiro.display_name)
    await user.click(confirmOf(giveConfirm(jiro.display_name), 'やめる').ok)

    // サーバーは譲り終えて、返事より先に知らせを送った。
    w.isOwner = false
    w.members = w.members.map((m) => ({ ...m, is_owner: m.id === 2 }))
    push(membersNotice())
    await screen.findByText(NOT_OWNER_ANY_MORE)

    await act(async () => {
      slow.resolve(noBody())
    })
    expect(
      await screen.findByText(`「開発チーム」のオーナーを${jiro.display_name}さんに譲りました。この画面は、オーナーだけが使えます。`),
    ).toBeInTheDocument()
  })

  it('返事を待っている間、ほかの行のボタンは押せない印と理由を持ち、押しても確かめを開かない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = makeWorld()
    await openSettings(w, {
      [KICK_2]: (body, signal) =>
        Promise.resolve(slow.handler(body, signal)).then((res) => {
          w.members = w.members.filter((m) => m.id !== 2)
          return res
        }),
    })

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)
    await screen.findByRole('button', { name: '退出させています…' })

    const other = within(memberRow(saburo.display_name)).getByRole('button', { name: '退出させる' })
    expect(other).toHaveAttribute('aria-disabled', 'true')
    expect(other).toHaveAccessibleDescription(/返事を待っている間は、ほかの操作はできません。/)
    // 待っている行の「やめる」（取り消し）にも、理由が結び付いている。
    expect(screen.getByRole('button', { name: 'やめる' })).toHaveAccessibleDescription(
      /返事を待っている間は、ほかの操作はできません。/,
    )
    await user.click(other)
    expect(screen.queryByText(kickConfirm(saburo.display_name))).not.toBeInTheDocument()

    await act(async () => {
      slow.resolve(noBody())
    })
    await waitFor(() =>
      expect(within(memberRow(saburo.display_name)).getByRole('button', { name: '退出させる' })).toHaveAttribute(
        'aria-disabled',
        'false',
      ),
    )
  })

  it('合言葉の取り違え（409 client_key_mismatch）のあとの押し直しは、新しい合言葉で送る（Q-90）', async () => {
    const user = userEvent.setup()
    const w = makeWorld()
    const server = await openSettings(w, {
      [KICK_2]: sequence(
        () => json(409, { code: 'client_key_mismatch', message: ACTION_KEY_MISMATCH }),
        () => {
          w.members = w.members.filter((m) => m.id !== 2)
          return noBody()
        },
      ),
    })

    await openKickConfirm(user, jiro.display_name)
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)
    expect(await screen.findByText(`『開発チーム』から 鈴木 次郎（@jiro）さん を退出させられませんでした。${ACTION_KEY_MISMATCH}`)).toBeInTheDocument()
    if (screen.queryByText(kickConfirm(jiro.display_name)) === null) {
      await openKickConfirm(user, jiro.display_name)
    }
    await user.click(confirmOf(kickConfirm(jiro.display_name), 'やめる').ok)

    await waitFor(() => expectLocked(memberRow(jiro.display_name), '退出させました'))
    const keys = server.calls.filter((c) => c.key === KICK_2).map((c) => clientKeyOf(c.body))
    expect(keys).toHaveLength(2)
    expect(keys[1]).not.toBe(keys[0])
  })

  it('譲る前に始めた読み込みの答え（まだオーナー）が、譲ったあとに届いても、設定の画面に戻らない', async () => {
    const user = userEvent.setup()
    const stale = pending()
    const w = makeWorld()
    // 印を立てたあとの 1 回（知らせで始めた読み込み）だけ待たせて、あとで譲る前の答えを返す。ほかは今の答え。
    let hold = false
    const server = await openSettings(w, {
      [DETAIL_3]: (body, signal) => {
        if (hold) {
          hold = false
          return stale.handler(body, signal)
        }
        return detailResponse(w)
      },
    })
    await connect()
    await settle()
    const before = server.count(DETAIL_3)
    hold = true
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(server.count(DETAIL_3)).toBe(before + 1))

    await openGiveConfirm(user, jiro.display_name)
    await user.click(confirmOf(giveConfirm(jiro.display_name), 'やめる').ok)
    const given = `「開発チーム」のオーナーを${jiro.display_name}さんに譲りました。この画面は、オーナーだけが使えます。`
    expect(await screen.findByText(given)).toBeInTheDocument()

    // 譲る前の答え（is_owner: true）が、今ごろ届いた。
    await act(async () => {
      stale.resolve(json(200, { workspace: { id: 3, name: '開発チーム' }, conversations: [generalChannel], is_owner: true }))
    })
    await settle()
    expect(screen.getByText(given)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /^メンバー/ })).not.toBeInTheDocument()
  })
})

describe('レビューの直し：自分の設定（S-08）', () => {
  async function openMe(w: World, over: Handlers = {}) {
    const server = open('/me', w, over)
    await screen.findByRole('heading', { name: '自分の設定' })
    await waitFor(() => expect(screen.queryByText('読み込んでいます…')).not.toBeInTheDocument())
    return server
  }

  function rowOf(name: string): HTMLElement | null {
    return (
      screen
        .queryAllByRole('listitem')
        .filter((li) => (li.textContent ?? '').includes(name))
        .find((li) => within(li).queryAllByRole('listitem').length === 0) ?? null
    )
  }

  it('この画面でやめたあと、ほかのタブで入り直したら、押せる行に戻り、もう一度やめられる', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ workspaces: [wsDesign, wsA] })
    await openMe(w)
    await connect()

    await user.click(within(rowOf('デザイン') as HTMLElement).getByRole('button', { name: 'やめる' }))
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)
    await waitFor(() => expectLocked(rowOf('デザイン'), 'やめました'))

    // ほかのタブで、新しいリンクで入り直した。
    w.workspaces = [wsA, wsDesign]
    push(membersNotice(4))

    expect(await within(rowOf('デザイン') as HTMLElement).findByRole('button', { name: 'やめる' })).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('返事を待っている間、ほかの行の「やめる」は押せない印と理由を持つ', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const w = makeWorld({ workspaces: [wsDesign, wsSales] })
    await openMe(w, { [LEAVE_4]: slow.handler })

    await user.click(within(rowOf('デザイン') as HTMLElement).getByRole('button', { name: 'やめる' }))
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)
    await screen.findByRole('button', { name: 'やめています…' })

    const other = within(rowOf('営業') as HTMLElement).getByRole('button', { name: 'やめる' })
    expect(other).toHaveAttribute('aria-disabled', 'true')
    expect(other).toHaveAccessibleDescription(/返事を待っている間は、ほかの操作はできません。/)
    expect(screen.getByRole('button', { name: 'キャンセル' })).toHaveAccessibleDescription(
      /返事を待っている間は、ほかの操作はできません。/,
    )
    await user.click(other)
    expect(screen.queryByText(leaveConfirm('営業'))).not.toBeInTheDocument()

    await act(async () => {
      slow.resolve(json(500, { code: 'internal', message: 'サーバーで問題が起きました' }))
    })
  })

  it('合言葉の取り違え（409 client_key_mismatch）のあとの押し直しは、新しい合言葉で送る（Q-90）', async () => {
    const user = userEvent.setup()
    const w = makeWorld({ workspaces: [wsDesign, wsA] })
    const server = await openMe(w, {
      [LEAVE_4]: sequence(
        () => json(409, { code: 'client_key_mismatch', message: ACTION_KEY_MISMATCH }),
        () => {
          w.workspaces = w.workspaces.filter((x) => x.id !== 4)
          return noBody()
        },
      ),
    })

    await user.click(within(rowOf('デザイン') as HTMLElement).getByRole('button', { name: 'やめる' }))
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)
    expect(await screen.findByText(`『デザイン』をやめられませんでした。${ACTION_KEY_MISMATCH}`)).toBeInTheDocument()
    if (screen.queryByText(leaveConfirm('デザイン')) === null) {
      await user.click(within(rowOf('デザイン') as HTMLElement).getByRole('button', { name: 'やめる' }))
    }
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)

    await waitFor(() => expectLocked(rowOf('デザイン'), 'やめました'))
    const keys = server.calls.filter((c) => c.key === LEAVE_4).map((c) => clientKeyOf(c.body))
    expect(keys).toHaveLength(2)
    expect(keys[1]).not.toBe(keys[0])
  })

  it('やめる前に始めた一覧の読み込みが、やめたのと同じころに届いても、やめたものを押せる形に戻さない（読み直しの答えが届く前も）', async () => {
    const user = userEvent.setup()
    const stale = pending()
    const fresh = pending()
    const leave = pending()
    const w = makeWorld({ workspaces: [wsDesign, wsA] })
    // 印を立てたあとの 1 回目は stale、そのあとは fresh で待たせる。印を立てる前は、今の一覧をすぐ返す。
    let mode: 'now' | 'stale' | 'fresh' = 'now'
    const server = await openMe(w, {
      [WORKSPACES]: (body, signal) => {
        if (mode === 'stale') {
          mode = 'fresh'
          return stale.handler(body, signal)
        }
        if (mode === 'fresh') {
          return fresh.handler(body, signal)
        }
        return json(200, { workspaces: w.workspaces })
      },
      [LEAVE_4]: leave.handler,
    })
    await connect()
    await settle()
    const before = server.count(WORKSPACES)
    mode = 'stale'
    // 知らせで、一覧の読み込みが始まった（まだ答えが来ない）。
    push(membersNotice(3))
    await waitFor(() => expect(server.count(WORKSPACES)).toBe(before + 1))

    await user.click(within(rowOf('デザイン') as HTMLElement).getByRole('button', { name: 'やめる' }))
    await user.click(confirmOf(leaveConfirm('デザイン'), 'キャンセル').ok)
    await screen.findByRole('button', { name: 'やめています…' })

    // やめる前の一覧（デザインが入っている）と、やめた返事が、同じころに届いた。
    await act(async () => {
      stale.resolve(json(200, { workspaces: [wsDesign, wsA] }))
      leave.resolve(noBody())
    })
    await settle()
    expectLocked(rowOf('デザイン'), 'やめました')

    // 読み直しの答え（今の一覧）が届いても、押せる形にならない。
    await act(async () => {
      fresh.resolve(json(200, { workspaces: [wsA] }))
    })
    await settle()
    expectLocked(rowOf('デザイン'), 'やめました')
  })
})
