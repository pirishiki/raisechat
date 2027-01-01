import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import {
  currentLocation,
  json,
  inertLeft,
  loggedIn,
  pending,
  reachableOutside,
  renderApp,
  stubServer,
  taro,
  type Handler,
  type Handlers,
} from './test/helpers.tsx'

// 「チャンネル」の画面のテスト（F-11・F-22・F-23・F-33・A-06・機能定義書 2.1・画面設計書 S-05・S-07）。
// 設計書の約束だけを見て書いている。ボタンの名前・文は設計書の文のまま。
// 偽物のサーバーは「世界」（チャンネルの表）を 1 つ持ち、参加・抜ける・削除・作る・招待で表を書き換える
// （画面が一覧を読み直したとき、本物のサーバーと同じ答えが返るように）。

// ---- 文 ----

const SEND_FAILED = '通信を確かめて、もう一度試してください。'
const JOIN_NOTICE = 'このチャンネルに参加すると、書き込めます。'
const LIMIT_NOTICE = 'チャンネルは 100 個までです。使わないチャンネルを削除すると、また作れます。'
const NOT_JOINED_ALERT = 'このチャンネルに入っていません。送れませんでした。'
const DRAFT_NOTICE = '書きかけの文がありました。要るときは、コピーしてください。'
const LEAVE_PRIVATE_CONFIRM = (name: string) => `#${name} から抜けますか？ また入るには、入っている人からの招待が要ります。`
// 窓の見出し。人数が付いていてもよい（「入っている人（2 人）」など）。「招待できる人はいません。」とは区別する。
const IN_HEADING = /^入っている人/
const CANDIDATE_HEADING = /^招待できる人(?!は)/
const DELETE_CONFIRM =(name: string) => `#${name} を削除しますか？ メッセージとファイルもすべて消え、元に戻せません`

// ---- 偽物のサーバーの「世界」 ----

type Ch = {
  id: number
  kind: 'channel'
  name: string
  is_private: boolean
  is_general: boolean
  description: string
  joined: boolean
  member_count: number
}

type Person = { id: number; login_id: string; display_name: string }

const jiro: Person = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const saburo: Person = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎' }
const team = { id: 3, name: '開発チーム' }

function ch(id: number, name: string, o: Partial<Ch> = {}): Ch {
  return { id, kind: 'channel', name, is_private: false, is_general: false, description: '', joined: true, member_count: 1, ...o }
}

const general = () => ch(7, 'general', { is_general: true, member_count: 4 })
const random = (o: Partial<Ch> = {}) => ch(8, 'random', o)
const design = (o: Partial<Ch> = {}) => ch(9, 'design', { is_private: true, member_count: 2, ...o })
const lounge = (o: Partial<Ch> = {}) => ch(10, 'lounge', { joined: false, ...o })
const secret = (o: Partial<Ch> = {}) => ch(11, 'secret', { is_private: true, joined: false, ...o })

const base = (id: number) => `/api/workspaces/3/conversations/${id}`
const MESSAGES = (id: number) => `GET ${base(id)}/messages`
const JOIN = (id: number) => `POST ${base(id)}/join`
const LEAVE = (id: number) => `POST ${base(id)}/leave`
const DELETE = (id: number) => `POST ${base(id)}/delete`
const MEMBERS = (id: number) => `GET ${base(id)}/members`
const INVITE = (id: number) => `POST ${base(id)}/members`
const DETAIL = 'GET /api/workspaces/3'
const CREATE = 'POST /api/workspaces/3/channels'

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const gone = (): Response => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
const deleted410: Handler = gone

type World = ReturnType<typeof makeWorld>

function makeWorld(channels: Ch[], opts: { isOwner?: boolean; extra?: number } = {}) {
  const w = {
    channels,
    isOwner: opts.isOwner ?? true,
    // 画面に出ない分のチャンネルの数（「12 / 100 個」のような数だけを作るため）。
    extra: opts.extra ?? 0,
    deleted: new Set<number>(),
    members: new Map<number, { members: Person[]; candidates: Person[] }>(),
    nextId: 20,
    count: () => w.channels.length + w.extra,
    find: (id: number) => w.channels.find((c) => c.id === id),
    detail: (): Response =>
      json(200, {
        workspace: team,
        conversations: w.channels,
        is_owner: w.isOwner,
        ...(w.isOwner ? { channel_count: w.count(), channel_limit: 100 } : {}),
      }),
    join: (id: number): Response => {
      const c = w.find(id)
      if (c === undefined) {
        return w.deleted.has(id) ? gone() : json(404, { code: 'not_found', message: '見つかりません' })
      }
      const already = c.joined
      if (!already) {
        c.joined = true
        c.member_count += 1
      }
      return json(200, { already_member: already })
    },
    leave: (id: number): Response => {
      const c = w.find(id)
      if (c !== undefined && c.joined) {
        c.joined = false
        c.member_count -= 1
      }
      return new Response(null, { status: 204 })
    },
    remove: (id: number): Response => {
      w.channels = w.channels.filter((c) => c.id !== id)
      w.deleted.add(id)
      return new Response(null, { status: 204 })
    },
    invite: (id: number, userId: number): Response => {
      const m = w.members.get(id)
      const c = w.find(id)
      if (m !== undefined && c !== undefined) {
        const person = m.candidates.find((p) => p.id === userId)
        if (person !== undefined) {
          m.candidates = m.candidates.filter((p) => p.id !== userId)
          m.members = [...m.members, person]
          c.member_count += 1
        }
      }
      return json(200, { already_member: false })
    },
    create: (body: unknown): Response => {
      const b = body as { name: string; description: string; is_private: boolean }
      const made = ch(w.nextId, b.name, { description: b.description, is_private: b.is_private })
      w.nextId += 1
      w.channels = [...w.channels, made]
      return json(201, { conversation: made })
    },
    handlers: (over: Handlers = {}): Handlers => {
      const h: Handlers = {
        'GET /api/me': loggedIn,
        'GET /api/workspaces': () => json(200, { workspaces: [{ ...team, is_owner: w.isOwner }] }),
        [DETAIL]: () => w.detail(),
        [CREATE]: (body) => w.create(body),
      }
      for (let id = 1; id <= 40; id++) {
        const messages: Handler = () => {
          if (w.find(id) !== undefined) {
            return json(200, { messages: [], has_older: false, has_newer: false })
          }
          return w.deleted.has(id)
            ? gone()
            : json(404, { code: 'not_found', message: '見つかりません' })
        }
        h[MESSAGES(id)] = messages
        h[`${MESSAGES(id)}?after=0`] = messages
        h[JOIN(id)] = () => w.join(id)
        h[LEAVE(id)] = () => w.leave(id)
        h[DELETE(id)] = () => w.remove(id)
        h[MEMBERS(id)] = () => json(200, w.members.get(id) ?? { members: [taro], candidates: [] })
        h[INVITE(id)] = (body) => w.invite(id, (body as { user_id: number }).user_id)
      }
      return { ...h, ...over }
    },
  }
  return w
}

// ---- 画面の手伝い ----

type User = ReturnType<typeof userEvent.setup>

function open(path: string, world: World, over: Handlers = {}) {
  const server = stubServer(world.handlers(over))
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

const channelsNotice = (workspaceId = 3) => ({ type: 'channels', workspace_id: workspaceId })

function showTab() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
}

// 一覧の列の、チャンネルへのリンク（名前を含むもの）。
function sideLink(name: string) {
  return screen.queryByRole('link', { name: new RegExp(name) })
}

async function findSideLink(name: string) {
  return screen.findByRole('link', { name: new RegExp(name) })
}

function messageBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

function isAfter(a: Node, b: Node): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

function memberText(n: number) {
  return new RegExp(`メンバー\\s*${n}\\s*人`)
}

// 止まっている（押せない・書き換えられない）入力・ボタンか。
function isStopped(el: HTMLElement): boolean {
  return (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.hasAttribute('readonly')
  )
}

// 設定の画面：チャンネルの一覧の、名前を含む 1 行（いちばん内側の listitem）。
function rowOf(name: string): HTMLElement {
  const nameRe = new RegExp(`(^|[^A-Za-z0-9_-])${name}($|[^A-Za-z0-9_-])`)
  const rows = screen
    .getAllByRole('listitem')
    .filter((li) => nameRe.test(li.textContent ?? '') && /パブリック|プライベート/.test(li.textContent ?? ''))
    .filter((li) => within(li).queryAllByRole('listitem').length === 0)
  if (rows.length === 0) {
    throw new Error(`「${name}」の行が見つかりません`)
  }
  return rows[0] as HTMLElement
}

function queryRow(name: string): HTMLElement | null {
  try {
    return rowOf(name)
  } catch {
    return null
  }
}

async function openSettings(world: World, over: Handlers = {}, path = '/w/3/settings') {
  const server = open(path, world, over)
  await screen.findByRole('heading', { name: '開発チーム の設定' })
  return server
}

const nameBox = () => screen.getByRole('textbox', { name: /^名前/ })
const descBox = () => screen.getByRole('textbox', { name: /^説明/ })
const makeButton = () => screen.getByRole('button', { name: '作る' })

async function fillAndMake(user: User, name: string, description = '') {
  await user.type(nameBox(), name)
  if (description !== '') {
    await user.type(descBox(), description)
  }
  await user.click(makeButton())
}

function createCalls(server: ReturnType<typeof stubServer>) {
  return server.calls.filter((c) => c.key === CREATE).map((c) => c.body as { name: string; description: string; is_private: boolean; client_key: string })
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
  Reflect.deleteProperty(document, 'visibilityState')
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

// ======================================================================
// メインの画面（S-05）
// ======================================================================

describe('一覧の列（S-05・場面 1〜3）', () => {
  it('入っているチャンネルと「ほかのチャンネル」（入っていないパブリック）が、分かれて出る（場面 1）', async () => {
    const world = makeWorld([general(), random(), design(), lounge()])
    open('/w/3/c/7', world)

    const other = await screen.findByText('ほかのチャンネル')
    const loungeLink = await findSideLink('lounge')
    for (const name of ['general', 'random', 'design']) {
      const link = await findSideLink(name)
      // 入っているチャンネルは、「ほかのチャンネル」の見出しより上。
      expect(isAfter(link, other)).toBe(true)
    }
    // 入っていないパブリックは、見出しの下。
    expect(isAfter(other, loungeLink)).toBe(true)
  })

  it('入っていないパブリックが 0 個なら、「ほかのチャンネル」の見出しは出ない（場面 1）', async () => {
    const world = makeWorld([general(), random(), design()])
    open('/w/3/c/7', world)

    await findSideLink('random')
    expect(screen.queryByText('ほかのチャンネル')).not.toBeInTheDocument()
  })

  it('オーナーに届く「入っていないプライベート」は、一覧に出ない。その URL を開くと「見つかりません。」（場面 2）', async () => {
    const world = makeWorld([general(), random(), secret()])
    // 入っていないプライベートは、読めない（404）。
    open('/w/3/c/11', world, { [MESSAGES(11)]: () => json(404, { code: 'not_found', message: '見つかりません' }) })

    await findSideLink('random')
    expect(sideLink('secret')).toBeNull()
    expect(await screen.findByText(/見つかりません。/)).toBeInTheDocument()
  })

  it('オーナーには「+」（/w/3/settings#new-channel へのリンク）が出る（場面 3）', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/7', world)

    await findSideLink('random')
    const plus = document.querySelector('a[href="/w/3/settings#new-channel"]')
    expect(plus).not.toBeNull()
    expect(plus).toBeVisible()
  })

  it('オーナーでない人には「+」が出ない（場面 3）', async () => {
    const world = makeWorld([general(), random()], { isOwner: false })
    open('/w/3/c/7', world)

    await findSideLink('random')
    expect(document.querySelector('a[href="/w/3/settings#new-channel"]')).toBeNull()
  })

  it('チャンネルが上限の 100 個でも、オーナーの「+」は出したまま（S-05）', async () => {
    const world = makeWorld([general(), random()], { extra: 98 })
    open('/w/3/c/7', world)

    await findSideLink('random')
    expect(document.querySelector('a[href="/w/3/settings#new-channel"]')).not.toBeNull()
  })
})

describe('会話の上のところ（S-05・場面 4）', () => {
  it('説明（あるときだけ）と「メンバー 3 人」が出る（場面 4）', async () => {
    const world = makeWorld([general(), random({ description: '雑談の部屋', member_count: 3 })])
    open('/w/3/c/8', world)

    expect(await screen.findByText('雑談の部屋')).toBeInTheDocument()
    expect(screen.getByText(memberText(3))).toBeInTheDocument()
  })

  it('説明がないチャンネルには、ほかのチャンネルの説明は出ない（場面 4）', async () => {
    const world = makeWorld([general(), random({ description: '雑談の部屋', member_count: 3 })])
    open('/w/3/c/7', world)

    await screen.findByText(memberText(4))
    expect(screen.queryByText('雑談の部屋')).not.toBeInTheDocument()
  })
})

describe('入っていないパブリックの「参加する」（F-22・場面 5・6）', () => {
  it('入力欄の代わりに案内と「参加する」。押すと join が 1 回呼ばれ、一覧を読み直して入力欄が出る。2 回続けて押しても 1 回（場面 5）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), lounge()])
    const slow = pending()
    const server = open('/w/3/c/10', world, { [JOIN(10)]: slow.handler })

    expect(await screen.findByText(JOIN_NOTICE)).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).not.toBeInTheDocument()

    const detailBefore = server.count(DETAIL)
    const button = screen.getByRole('button', { name: '参加する' })
    await user.click(button)
    await user.click(button)
    await settle()
    expect(server.count(JOIN(10))).toBe(1)

    // 返事が来る（サーバーの表では、入った状態になる）。
    slow.resolve(world.join(10))
    expect(await messageBox()).toBeInTheDocument()
    expect(server.count(DETAIL)).toBeGreaterThan(detailBefore)
    expect(screen.queryByText(JOIN_NOTICE)).not.toBeInTheDocument()
    expect(server.count(JOIN(10))).toBe(1)
  })

  it('「参加する」が届かなかったら「#lounge に入れませんでした。通信を確かめて、もう一度試してください。」が出て、もう一度押せる（場面 6）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), lounge()])
    let n = 0
    const server = open('/w/3/c/10', world, {
      [JOIN(10)]: () => {
        n += 1
        return n === 1 ? Promise.reject(new TypeError('Failed to fetch')) : world.join(10)
      },
    })

    await user.click(await screen.findByRole('button', { name: '参加する' }))
    expect(await screen.findByText(`#lounge に入れませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '参加する' }))
    expect(await messageBox()).toBeInTheDocument()
    expect(server.count(JOIN(10))).toBe(2)
  })

  it('参加しようとしたとき、チャンネルが削除されていたら「このチャンネルは削除されました」と出る（F-33・追加）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), lounge()])
    open('/w/3/c/10', world, { [JOIN(10)]: deleted410 })

    await user.click(await screen.findByRole('button', { name: '参加する' }))
    expect((await screen.findAllByText(/このチャンネルは削除されました/)).length).toBeGreaterThan(0)
  })
})

describe('「チャンネルから抜ける」（A-06・場面 7〜9）', () => {
  it('パブリックは、確かめなしで leave を呼び、開いたまま「参加する」に変わる（場面 7）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random({ member_count: 2 })])
    const server = open('/w/3/c/8', world)

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))

    expect(await screen.findByRole('button', { name: '参加する' })).toBeInTheDocument()
    expect(server.count(LEAVE(8))).toBe(1)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(screen.queryByText(/から抜けますか/)).not.toBeInTheDocument()
    expect(screen.getByText(JOIN_NOTICE)).toBeInTheDocument()
    // 押したボタンが消えるので、フォーカスは会話の名前へ（画面設計書。focusScenes.test.tsx の表）。
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('返事を待つ間に別の会話へ移ったあと、抜けられなかったと分かったら、移った先に「#〇〇 から抜けられませんでした。…」と「閉じる」を出す。フォーカスは動かさない（U-02・Q-333）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random({ member_count: 2 })])
    const reply = pending()
    const server = open('/w/3/c/8', world, { [LEAVE(8)]: reply.handler })

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await waitFor(() => expect(server.count(LEAVE(8))).toBe(1))
    // 返事の前に、一覧から全員のチャンネルへ移る。
    const generalLink = await findSideLink('general')
    await user.click(generalLink)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    const focused = document.activeElement

    await act(async () => {
      reply.resolve(json(500, { code: 'internal', message: '' }))
    })
    const text = '#random から抜けられませんでした。少ししてから、もう一度試してください。'
    expect(await screen.findByText(text)).toBeInTheDocument()
    // 移った先から、連れ戻さない。フォーカスも動かさない。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(document.activeElement).toBe(focused)

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText(text)).not.toBeInTheDocument()
    // 押した「閉じる」は消える。フォーカスは今の画面の見出しへ（画面設計書 4.4）。
    await waitFor(() => expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus())
  })

  it('返事を待つ間に別の会話へ移ったあと、抜けられたら、移った先は動かさず、一覧の表示にだけ出す（U-02）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random({ member_count: 2 })])
    const reply = pending()
    const server = open('/w/3/c/8', world, { [LEAVE(8)]: reply.handler })

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await waitFor(() => expect(server.count(LEAVE(8))).toBe(1))
    await user.click(await findSideLink('general'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    const focused = document.activeElement

    await act(async () => {
      reply.resolve(json(200, {}))
    })
    await settle()
    expect(screen.queryByText(/から抜けられませんでした/)).not.toBeInTheDocument()
    expect(screen.queryByText('チャンネルから抜けました。')).not.toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(document.activeElement).toBe(focused)
  })

  it('プライベートは「#〇〇 から抜けますか？ …」を出す。「やめる」で閉じ、leave は呼ばれない（場面 8）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    const server = open('/w/3/c/9', world)

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    expect(await screen.findByText(LEAVE_PRIVATE_CONFIRM('design'))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '抜ける' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.queryByText(LEAVE_PRIVATE_CONFIRM('design'))).not.toBeInTheDocument()
    await settle()
    expect(server.count(LEAVE(9))).toBe(0)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
  })

  it('プライベートの「抜ける」で leave → 全員のチャンネルに移り、「#〇〇 から抜けました」と「閉じる」が出る（場面 8）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    const server = open('/w/3/c/9', world)

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await screen.findByText(LEAVE_PRIVATE_CONFIRM('design'))
    await user.click(screen.getByRole('button', { name: '抜ける' }))

    expect(await screen.findByText('#design から抜けました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '閉じる' })).toBeInTheDocument()
    expect(server.count(LEAVE(9))).toBe(1)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText('#design から抜けました')).not.toBeInTheDocument()
  })

  it('全員のチャンネルと、入っていないチャンネルには「チャンネルから抜ける」が出ない（場面 9）', async () => {
    const world = makeWorld([general(), random(), lounge()])
    open('/w/3/c/7', world)
    await messageBox()
    expect(screen.queryByRole('button', { name: 'チャンネルから抜ける' })).not.toBeInTheDocument()
    cleanup()

    const world2 = makeWorld([general(), random(), lounge()])
    open('/w/3/c/10', world2)
    await screen.findByText(JOIN_NOTICE)
    expect(screen.queryByRole('button', { name: 'チャンネルから抜ける' })).not.toBeInTheDocument()
  })

  it('入っているふつうのチャンネルには「チャンネルから抜ける」が出る（場面 9 の裏）', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    expect(await screen.findByRole('button', { name: 'チャンネルから抜ける' })).toBeInTheDocument()
  })
})

describe('プライベートへの招待（F-23・場面 10・11）', () => {
  function privateWorld(candidates: Person[] = [saburo]) {
    const world = makeWorld([general(), design()])
    world.members.set(9, { members: [taro, jiro], candidates })
    return world
  }

  it('「メンバー 2 人」がボタンで、押すと窓に「入っている人」「招待できる人」が出る（場面 10）', async () => {
    const user = userEvent.setup()
    open('/w/3/c/9', privateWorld())

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(IN_HEADING)).toBeInTheDocument()
    expect(within(dialog).getByText(CANDIDATE_HEADING)).toBeInTheDocument()
    expect(within(dialog).getByText(/鈴木 次郎/)).toBeInTheDocument()
    expect(within(dialog).getByText(/佐藤 三郎/)).toBeInTheDocument()
  })

  it('「招待する」で POST members（user_id が正しい）→ 行は同じ場所のまま「招待しました」に替わり、人数が増える。フォーカスは押したボタンのまま（場面 10・Q-1070・Q-1080）', async () => {
    const user = userEvent.setup()
    const server = open('/w/3/c/9', privateWorld())

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    const button = within(dialog).getByRole('button', { name: '招待する' })
    await user.click(button)

    await waitFor(() => expect(button).toHaveAccessibleName('招待しました'))
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveFocus()
    // 残した行がある間は「いません」と言わない。
    expect(within(dialog).queryByText('招待できる人はいません。')).toBeNull()
    const calls = server.calls.filter((c) => c.key === INVITE(9))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.body).toEqual({ user_id: 5 })

    // 名前は「招待できる人」の下に 1 つだけ（「入っている人」には足さない。足すと、下の行が下がる）。
    // 一覧の行（listitem）の中の名前。窓の読み上げの知らせ（「〇〇を招待しました」など）に同じ名前が出ても、取り違えない。
    const people = within(dialog)
      .getAllByRole('listitem')
      .filter((li) => /佐藤 三郎/.test(li.textContent ?? ''))
    expect(people).toHaveLength(1)
    expect(isAfter(within(dialog).getByText(CANDIDATE_HEADING), people[0] as HTMLElement)).toBe(true)
    expect(within(dialog).getByText(/入っている人（3 人）/)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: memberText(3) })).toBeInTheDocument()
  })

  // 場面の一覧（docs/matrix-false-success.md）の V3 × N2。間の仕組みが、サーバーの代わりに HTML の 200 を返した。
  it('「招待する」に HTML の 200 が返った → 「送れませんでした。…」。招待したとは出さず、「招待できる人」に残る /V3/N2', async () => {
    const user = userEvent.setup()
    const server = open('/w/3/c/9', privateWorld(), {
      [INVITE(9)]: () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    })

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    await user.click(within(dialog).getByRole('button', { name: '招待する' }))

    expect(await within(dialog).findByText(`佐藤 三郎（@saburo）さん を招待できませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    await settle()
    expect(server.count(INVITE(9))).toBe(1)
    expect(screen.queryByText(/を招待しました/)).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '招待する' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: memberText(2), hidden: true })).toBeInTheDocument()
  })

  it('窓を開いている間に members の知らせ（ワークスペースからキックされた人がいる。Q-84）が届いたら、一覧を読み直す', async () => {
    const user = userEvent.setup()
    const world = privateWorld()
    const server = open('/w/3/c/9', world)
    await connect()

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    const before = server.count(MEMBERS(9))

    // 佐藤 三郎（招待できる人）が、ワークスペースからキックされた。
    world.members.set(9, { members: [taro, jiro], candidates: [] })
    push({ type: 'members', workspace_id: 3 })

    await waitFor(() => expect(server.count(MEMBERS(9))).toBeGreaterThan(before))
    expect(await within(dialog).findByText('招待できる人はいません。')).toBeInTheDocument()
  })

  it('招待できる人が 0 人なら「招待できる人はいません。」（場面 10）', async () => {
    const user = userEvent.setup()
    open('/w/3/c/9', privateWorld([]))

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('招待できる人はいません。')).toBeInTheDocument()
  })

  it('Esc で閉じ、フォーカスは「メンバー 〇 人」へ戻る（場面 10）', async () => {
    const user = userEvent.setup()
    open('/w/3/c/9', privateWorld())

    const button = await screen.findByRole('button', { name: memberText(2) })
    await user.click(button)
    await screen.findByRole('dialog')
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: memberText(2) })).toHaveFocus())
  })

  it('「閉じる」で閉じ、フォーカスは「メンバー 〇 人」へ戻る（場面 10）', async () => {
    const user = userEvent.setup()
    open('/w/3/c/9', privateWorld())

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '閉じる' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: memberText(2) })).toHaveFocus())
  })

  it('パブリックでは「メンバー 〇 人」は文だけで、ボタンでない（場面 10）', async () => {
    const world = makeWorld([general(), random({ member_count: 3 })])
    open('/w/3/c/8', world)

    expect(await screen.findByText(memberText(3))).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /メンバー/ })).not.toBeInTheDocument()
  })

  it('招待で target_not_member が返ると「この人は、もうワークスペースにいません」が出て、members を読み直す（場面 11）', async () => {
    const user = userEvent.setup()
    const world = privateWorld()
    const server = open('/w/3/c/9', world, {
      [INVITE(9)]: () => {
        // その人は、もうワークスペースにいない（読み直すと、招待できる人からも消えている）。
        world.members.set(9, { members: [taro, jiro], candidates: [] })
        return json(409, { code: 'target_not_member', message: 'この人は、もうワークスペースにいません' })
      },
    })

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    const before = server.count(MEMBERS(9))
    await user.click(within(dialog).getByRole('button', { name: '招待する' }))

    expect(await screen.findByText(/この人は、もうワークスペースにいません/)).toBeInTheDocument()
    await waitFor(() => expect(server.count(MEMBERS(9))).toBeGreaterThan(before))
    // 行は、読み直しで候補から消えても、同じ場所に「招待できません」で残る（L-203。表①e）。
    await settle()
    expect(within(dialog).getByRole('button', { name: '招待できません' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).queryByRole('button', { name: '招待する' })).toBeNull()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('佐藤 三郎（@saburo）さん を招待できませんでした。この人は、もうワークスペースにいません')
  })
})

describe('一覧の読み直し（2.1・場面 12）', () => {
  it('channels の知らせ（workspace_id が同じ）で GET /api/workspaces/3 を読み直し、新しいチャンネルが出る（場面 12）', async () => {
    const world = makeWorld([general(), random()])
    const server = open('/w/3/c/7', world)
    await findSideLink('random')
    await connect()
    await settle()

    const before = server.count(DETAIL)
    world.channels = [...world.channels, ch(12, 'newroom', { joined: false })]
    push(channelsNotice(3))

    expect(await findSideLink('newroom')).toBeInTheDocument()
    expect(server.count(DETAIL)).toBeGreaterThan(before)
  })

  it('workspace_id が違う知らせでは、読み直さない（場面 12）', async () => {
    const world = makeWorld([general(), random()])
    const server = open('/w/3/c/7', world)
    await findSideLink('random')
    await connect()
    await settle()

    const before = server.count(DETAIL)
    world.channels = [...world.channels, ch(12, 'newroom', { joined: false })]
    push(channelsNotice(4))
    await settle(150)

    expect(server.count(DETAIL)).toBe(before)
    expect(sideLink('newroom')).toBeNull()
  })

  it('hello でも一覧を読み直す（2.1・追加）', async () => {
    const world = makeWorld([general(), random()])
    const server = open('/w/3/c/7', world)
    await findSideLink('random')
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    await settle()

    const before = server.count(DETAIL)
    act(() => {
      lastSocket().serverHello()
    })
    await waitFor(() => expect(server.count(DETAIL)).toBeGreaterThan(before))
  })

  it('知らせが届かなくても、タブに戻ったときに一覧を読み直す（F-22・F-23「ほかの人の画面」・追加）', async () => {
    const world = makeWorld([general(), random()])
    const server = open('/w/3/c/7', world)
    await findSideLink('random')
    await settle()

    const before = server.count(DETAIL)
    world.channels = [...world.channels, ch(12, 'newroom', { joined: false })]
    showTab()

    expect(await findSideLink('newroom')).toBeInTheDocument()
    expect(server.count(DETAIL)).toBeGreaterThan(before)
  })
})

describe('削除されたチャンネル（F-33・C-05・場面 13・14）', () => {
  it('開いていたチャンネルが削除されたら、全員のチャンネルに移り「#〇〇 は削除されました」と「閉じる」が出る（場面 13）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await messageBox()
    await connect()
    await settle()

    world.remove(8)
    push(channelsNotice(3))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(sideLink('random')).toBeNull()
    // 書きかけがなかったので、書きかけの案内は出ない。
    expect(screen.queryByText(DRAFT_NOTICE)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText('#random は削除されました')).not.toBeInTheDocument()
  })

  it('書きかけがあれば、案内と、その文が入った書き換えられない入力が出る。「閉じる」で消える（場面 13）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await user.type(await messageBox(), '書きかけの文です')
    await connect()
    await settle()

    world.remove(8)
    push(channelsNotice(3))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    expect(await screen.findByText(DRAFT_NOTICE)).toBeInTheDocument()
    const draft = screen
      .getAllByRole('textbox')
      .find((el) => (el as HTMLInputElement | HTMLTextAreaElement).value === '書きかけの文です') as HTMLElement | undefined
    expect(draft).toBeDefined()
    expect(draft?.hasAttribute('readonly') || draft?.hasAttribute('disabled')).toBe(true)

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText(DRAFT_NOTICE)).not.toBeInTheDocument()
    expect(screen.queryByText('#random は削除されました')).not.toBeInTheDocument()
  })

  it('削除されたチャンネルの場所をあとから開くと、「このチャンネルは削除されました。」と「#general へ」。一覧の列は出たまま（場面 14）', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/99', world, { [MESSAGES(99)]: deleted410 })

    expect(await screen.findByText('このチャンネルは削除されました。')).toBeInTheDocument()
    const back = screen.getByRole('link', { name: '#general へ' })
    expect(back).toHaveAttribute('href', '/w/3/c/7')
    expect(await findSideLink('random')).toBeInTheDocument()
    // 「general」を名前に持つリンクは、一覧の列のものと「#general へ」の 2 つ。
    expect((await screen.findAllByRole('link', { name: /general/ })).length).toBeGreaterThanOrEqual(2)
  })
})

describe('入っていないパブリックに送って断られた（F-22・C-05・場面 15）', () => {
  it('「このチャンネルに入っていません。送れませんでした。」が出て「参加する」に変わる。参加し直すと、送ろうとした文を入力欄に戻せる', async () => {
    const user = userEvent.setup()
    // 古い画面：一覧では入っている。送ると断られ、そのあとの読み直しでは入っていない。
    const world = makeWorld([general(), random()])
    const server = open('/w/3/c/8', world, {
      [`POST ${base(8)}/messages`]: () => {
        const c = world.find(8)
        if (c !== undefined) {
          c.joined = false
        }
        return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
      },
    })

    await user.type(await messageBox(), 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))

    expect(await screen.findByText(NOT_JOINED_ALERT)).toBeInTheDocument()
    const join = await screen.findByRole('button', { name: '参加する' })

    await user.click(join)
    const box = (await messageBox()) as HTMLTextAreaElement
    expect(box.value).toBe('')
    await user.click(screen.getByRole('button', { name: '入力欄に戻す' }))
    expect(box.value).toBe('こんにちは')
    expect(server.count(JOIN(8))).toBe(1)
  })
})

// ======================================================================
// 設定の画面（S-07）
// ======================================================================

describe('数の見せ方（Q-59・場面 16・21）', () => {
  async function classOf(text: string, world: World) {
    await openSettings(world)
    const el = await screen.findByText(text)
    const className = el.className
    cleanup()
    return className
  }

  it('見出し「チャンネル」の横に「12 / 100 個」が出る（場面 16）', async () => {
    const world = makeWorld([general(), random(), design()], { extra: 9 })
    await openSettings(world)

    expect(screen.getByRole('heading', { name: 'チャンネル' })).toBeInTheDocument()
    expect(await screen.findByText('12 / 100 個')).toBeInTheDocument()
  })

  it('残り 10 個以下（90 個）の数の要素は、88 個残りのときと class が違う（太字・色の印。場面 16）', async () => {
    const normal = await classOf('12 / 100 個', makeWorld([general(), random(), design()], { extra: 9 }))
    const warn = await classOf('90 / 100 個', makeWorld([general(), random(), design()], { extra: 87 }))
    expect(warn).not.toBe(normal)
  })

  it('上限では「100 / 100 個（上限です）」が出る（場面 16）', async () => {
    const world = makeWorld([general(), random(), design()], { extra: 97 })
    await openSettings(world)
    expect(await screen.findByText('100 / 100 個（上限です）')).toBeInTheDocument()
  })

  it('「あと 88 個作れます（1 つのワークスペースに 100 個まで）」が出る。残り 10 個以下では class が違う（場面 21）', async () => {
    const world = makeWorld([general(), random(), design()], { extra: 9 })
    await openSettings(world)
    const normal = await screen.findByText('あと 88 個作れます（1 つのワークスペースに 100 個まで）')
    const normalClass = normal.className
    cleanup()

    const world2 = makeWorld([general(), random(), design()], { extra: 87 })
    await openSettings(world2)
    const warn = await screen.findByText('あと 10 個作れます（1 つのワークスペースに 100 個まで）')
    expect(warn.className).not.toBe(normalClass)
  })
})

describe('チャンネルの一覧（S-07・F-33・場面 17）', () => {
  it('全員のチャンネルは「削除できません」で「削除」ボタンなし。入っていないプライベートに「あなたは入っていません」。各行に種類と人数が出る', async () => {
    const world = makeWorld([general(), random({ member_count: 3 }), design(), secret({ member_count: 2 })])
    await openSettings(world)
    await screen.findByText(/あなたは入っていません/)

    const general_ = rowOf('general')
    expect(within(general_).getByText('削除できません')).toBeInTheDocument()
    expect(within(general_).queryByRole('button', { name: /削除/ })).not.toBeInTheDocument()

    const secret_ = rowOf('secret')
    expect(within(secret_).getByText(/あなたは入っていません/)).toBeInTheDocument()
    expect(within(secret_).getByRole('button', { name: '削除' })).toBeInTheDocument()
    // 種類と人数は、同じ文の中に並んで出る（「プライベート・2 人」など）ので、文字で確かめる。
    expect(secret_.textContent).toMatch(/プライベート/)
    expect(secret_.textContent).toMatch(/2\s*人/)

    const random_ = rowOf('random')
    expect(random_.textContent).toMatch(/パブリック/)
    expect(random_.textContent).toMatch(/3\s*人/)
    expect(random_.textContent).not.toMatch(/あなたは入っていません/)

    expect(rowOf('design').textContent).toMatch(/プライベート/)
    expect(general_.textContent).toMatch(/パブリック/)
    expect(general_.textContent).toMatch(/4\s*人/)
  })
})

describe('チャンネルの削除（F-33・場面 18・19）', () => {
  it('「削除」で確かめ。「やめる」で閉じ、フォーカスがその行の「削除」に戻る（場面 18）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const server = await openSettings(world)

    await user.click(within(rowOf('random')).getByRole('button', { name: '削除' }))
    expect(await screen.findByText(DELETE_CONFIRM('random'))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '削除する' })).toBeInTheDocument()
    // 確かめを開いたら、フォーカスは確かめの文へ（画面設計書。focusScenes.test.tsx の表）。
    await waitFor(() => expect(screen.getByText(DELETE_CONFIRM('random'))).toHaveFocus())

    await user.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.queryByText(DELETE_CONFIRM('random'))).not.toBeInTheDocument()
    const again = within(rowOf('random')).getByRole('button', { name: '削除' })
    expect(again).toHaveFocus()
    expect(server.count(DELETE(8))).toBe(0)
  })

  it('「削除する」で delete が呼ばれ、行が消え、数が減り、「チャンネルを削除しました。」が出る。2 回押しても delete は 1 回（場面 18）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random(), design()], { extra: 9 })
    const slow = pending()
    const server = await openSettings(world, { [DELETE(8)]: slow.handler })
    await screen.findByText('12 / 100 個')

    await user.click(within(rowOf('random')).getByRole('button', { name: '削除' }))
    await screen.findByText(DELETE_CONFIRM('random'))
    const confirm = screen.getByRole('button', { name: '削除する' })
    await user.click(confirm)
    await user.click(confirm)
    await settle()
    expect(server.count(DELETE(8))).toBe(1)

    slow.resolve(world.remove(8))
    expect(await screen.findByText('チャンネルを削除しました。')).toBeInTheDocument()
    await waitFor(() => expect(queryRow('random')).toBeNull())
    expect(await screen.findByText('11 / 100 個')).toBeInTheDocument()
    expect(server.count(DELETE(8))).toBe(1)
    // 行が消えたので、フォーカスは見出し「チャンネル」へ（画面設計書。focusScenes.test.tsx の表）。
    expect(screen.getByRole('heading', { name: 'チャンネル' })).toHaveFocus()
  })

  it('削除が届かなかったら「#random を削除できませんでした。通信を確かめて、もう一度試してください。」が出て、行は残る（場面 19）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    await openSettings(world, { [DELETE(8)]: networkDown })

    await user.click(within(rowOf('random')).getByRole('button', { name: '削除' }))
    await screen.findByText(DELETE_CONFIRM('random'))
    await user.click(screen.getByRole('button', { name: '削除する' }))

    expect(await screen.findByText(`#random を削除できませんでした。${SEND_FAILED}`)).toBeInTheDocument()
    expect(queryRow('random')).not.toBeNull()
  })
})

describe('チャンネルを作る（F-22・F-23・場面 20・22〜27）', () => {
  it('最初の種類はパブリック。名前・説明を入れて「作る」→ POST の body が正しく、作ったチャンネルへ移る（場面 20）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const server = await openSettings(world)
    expect(screen.getByRole('radio', { name: /^パブリック/ })).toBeChecked()

    await fillAndMake(user, 'planning', '計画の相談')

    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))
    const calls = createCalls(server)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'planning', description: '計画の相談', is_private: false })
    expect(calls[0]?.client_key).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
  })

  it('種類に「プライベート」を選ぶと、is_private が true で届く（場面 20）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const server = await openSettings(world)

    await user.click(screen.getByRole('radio', { name: /^プライベート/ }))
    await fillAndMake(user, 'hidden')

    await waitFor(() => expect(createCalls(server)).toHaveLength(1))
    expect(createCalls(server)[0]).toMatchObject({ name: 'hidden', is_private: true })
  })

  it('上限（100 / 100）のとき：案内が出て、入力と「作る」が止まり、押しても POST は呼ばれない（場面 22）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random(), design()], { extra: 97 })
    const server = await openSettings(world)

    expect((await screen.findAllByText(LIMIT_NOTICE)).length).toBeGreaterThan(0)
    expect(isStopped(nameBox())).toBe(true)
    expect(isStopped(makeButton())).toBe(true)
    await user.click(makeButton())
    await settle()
    expect(server.count(CREATE)).toBe(0)
  })

  it('99 個で名前を入れ、知らせで 100 個になっても、入れた名前は消えない。「作る」は止まる（場面 22）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random(), design()], { extra: 96 })
    const server = await openSettings(world)
    await screen.findByText('99 / 100 個')
    await connect()
    await settle()

    await user.type(nameBox(), 'temp')
    await user.type(descBox(), 'あとで作る')
    world.extra = 97
    push(channelsNotice(3))

    expect((await screen.findAllByText(LIMIT_NOTICE)).length).toBeGreaterThan(0)
    expect((nameBox() as HTMLInputElement).value).toBe('temp')
    expect((descBox() as HTMLTextAreaElement).value).toBe('あとで作る')
    await user.click(makeButton())
    await settle()
    expect(server.count(CREATE)).toBe(0)
  })

  it('古い画面で「作る」→ 409 channel_limit：名前と説明を残したまま上限の形になる（場面 23）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random(), design()], { extra: 9 })
    await openSettings(world, {
      [CREATE]: () => {
        // ほかのタブで 100 個目が作られていた。
        world.extra = 97
        return json(409, { code: 'channel_limit', message: LIMIT_NOTICE })
      },
    })
    await screen.findByText('12 / 100 個')

    await fillAndMake(user, 'late', '遅れた')

    expect((await screen.findAllByText(LIMIT_NOTICE)).length).toBeGreaterThan(0)
    expect(await screen.findByText('100 / 100 個（上限です）')).toBeInTheDocument()
    expect((nameBox() as HTMLInputElement).value).toBe('late')
    expect((descBox() as HTMLTextAreaElement).value).toBe('遅れた')
    expect(isStopped(makeButton())).toBe(true)
  })

  it('422 で fields.name「同じ名前のチャンネルがあります」→ 名前の入力のすぐ下に出て、入力は消えない（場面 24）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    await openSettings(world, {
      [CREATE]: () =>
        json(422, { code: 'validation', message: '入力を確かめてください', fields: { name: '同じ名前のチャンネルがあります' } }),
    })

    await fillAndMake(user, 'random', '説明です')

    const error = await screen.findByText('同じ名前のチャンネルがあります')
    expect(isAfter(nameBox(), error)).toBe(true)
    expect(isAfter(error, descBox())).toBe(true)
    expect((nameBox() as HTMLInputElement).value).toBe('random')
    expect((descBox() as HTMLTextAreaElement).value).toBe('説明です')
  })

  it('422 で fields.description「説明は 200 文字までにしてください」→ 説明の入力のすぐ下に出て、入力は消えない（場面 24）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    await openSettings(world, {
      [CREATE]: () =>
        json(422, { code: 'validation', message: '入力を確かめてください', fields: { description: '説明は 200 文字までにしてください' } }),
    })

    await fillAndMake(user, 'planning', '長い説明')

    const error = await screen.findByText('説明は 200 文字までにしてください')
    expect(isAfter(descBox(), error)).toBe(true)
    expect(isAfter(nameBox(), error)).toBe(true)
    expect((nameBox() as HTMLInputElement).value).toBe('planning')
    expect((descBox() as HTMLTextAreaElement).value).toBe('長い説明')
  })

  it('届かなかったあと、同じ内容でもう一度「作る」→ 同じ client_key。名前を変えて押すと違う client_key（場面 25）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const server = await openSettings(world, { [CREATE]: networkDown })

    await fillAndMake(user, 'planning', '計画')
    const failed = `#planning を作れませんでした。${SEND_FAILED} 入力は、作る画面を開くと残っています。`
    expect(await screen.findByText(failed)).toBeInTheDocument()

    await user.click(makeButton())
    await waitFor(() => expect(createCalls(server)).toHaveLength(2))
    await screen.findByText(failed)

    await user.type(nameBox(), '2')
    await user.click(makeButton())
    await waitFor(() => expect(createCalls(server)).toHaveLength(3))

    const keys = createCalls(server).map((c) => c.client_key)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[1])
    expect(createCalls(server)[2]?.name).toBe('planning2')
  })

  it('2 回続けて押しても POST は 1 回。待っている間はボタンが「作っています…」（場面 26）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const slow = pending()
    const server = await openSettings(world, { [CREATE]: slow.handler })

    await user.type(nameBox(), 'planning')
    await user.click(makeButton())
    const waiting = await screen.findByRole('button', { name: '作っています…' })
    await user.click(waiting)
    await settle()
    expect(server.count(CREATE)).toBe(1)

    slow.resolve(world.create({ name: 'planning', description: '', is_private: false }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/20'))
    expect(server.count(CREATE)).toBe(1)
  })

  it('同じ合言葉が使われていた（409 client_key_used）ときは「チャンネルを作れませんでした。もう一度「作る」を押してください」。次は新しい client_key（C-04・追加）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const server = await openSettings(world, {
      [CREATE]: () =>
        json(409, { code: 'client_key_used', message: 'チャンネルを作れませんでした。もう一度「作る」を押してください' }),
    })

    await fillAndMake(user, 'planning')
    expect(await screen.findByText(/チャンネルを作れませんでした。もう一度「作る」を押してください/)).toBeInTheDocument()
    expect((nameBox() as HTMLInputElement).value).toBe('planning')

    await user.click(makeButton())
    await waitFor(() => expect(createCalls(server)).toHaveLength(2))
    const keys = createCalls(server).map((c) => c.client_key)
    expect(keys[1]).not.toBe(keys[0])
  })

  it('/w/3/settings#new-channel で開くと、名前の入力にフォーカスがある（場面 27）', async () => {
    const world = makeWorld([general(), random()])
    await openSettings(world, {}, '/w/3/settings#new-channel')

    await waitFor(() => expect(nameBox()).toHaveFocus())
  })
})

describe('オーナーでない人と、知らせ（場面 28・29）', () => {
  it('オーナーでない人が /w/3/settings を開くと「見つかりません。」。チャンネルのまとまりは出ない（場面 28）', async () => {
    const world = makeWorld([general(), random()], { isOwner: false })
    open('/w/3/settings', world)

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'チャンネル' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '作る' })).not.toBeInTheDocument()
  })

  it('設定の画面でも、channels の知らせで読み直し、数と一覧が変わる（場面 29）', async () => {
    const world = makeWorld([general(), random()], { extra: 10 })
    const server = await openSettings(world)
    await screen.findByText('12 / 100 個')
    await connect()
    await settle()

    const before = server.count(DETAIL)
    world.channels = [...world.channels, ch(12, 'newroom')]
    push(channelsNotice(3))

    expect(await screen.findByText('13 / 100 個')).toBeInTheDocument()
    expect(queryRow('newroom')).not.toBeNull()
    expect(server.count(DETAIL)).toBeGreaterThan(before)
  })
})

// ======================================================================
// PR 前のレビューで足した場面（書きかけを黙って消さない・フォーカスの行き先）
// ======================================================================

// 書きかけの文が入った、書き換えられない入力。
function draftBox(text: string): HTMLElement | undefined {
  return screen
    .getAllByRole('textbox')
    .find((el) => (el as HTMLTextAreaElement).value === text && el.hasAttribute('readonly')) as HTMLElement | undefined
}

describe('開いていないチャンネルの書きかけ（C-05・Q-65。レビューで足した）', () => {
  it('書きかけを残して別のチャンネルへ移ったあとに削除されても、知らせの枠に、その文が出る。今の場所からは動かない', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await user.type(await messageBox(), 'あとで送る文')
    await user.click(await findSideLink('general'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await messageBox()
    await connect()
    await settle()

    world.remove(8)
    push(channelsNotice(3))

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    expect(await screen.findByText(DRAFT_NOTICE)).toBeInTheDocument()
    expect(draftBox('あとで送る文')).toBeDefined()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('読み込み直す前に削除されていても、読み込み直したあとに、知らせの枠と文が出る。「閉じる」のあとは、もう出ない', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await user.type(await messageBox(), '消えては困る文')
    await user.click(await findSideLink('general'))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await messageBox()

    // 画面を閉じている間に、削除された。
    cleanup()
    world.remove(8)
    renderApp('/w/3/c/7')

    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    expect(draftBox('消えては困る文')).toBeDefined()

    // 閉じないまま読み込み直しても、また出る。
    cleanup()
    renderApp('/w/3/c/7')
    expect(await screen.findByText('#random は削除されました')).toBeInTheDocument()
    expect(draftBox('消えては困る文')).toBeDefined()

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    cleanup()
    renderApp('/w/3/c/7')
    await messageBox()
    await settle()
    expect(screen.queryByText('#random は削除されました')).not.toBeInTheDocument()
  })

  it('書きかけのないチャンネルが、開いていない間に削除されても、知らせの枠は出ない', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/7', world)
    await messageBox()
    await connect()
    await settle()

    world.remove(8)
    push(channelsNotice(3))

    await waitFor(() => expect(sideLink('random')).toBeNull())
    await settle()
    expect(screen.queryByText('#random は削除されました')).not.toBeInTheDocument()
  })

  it('プライベートから抜けたとき、書きかけがあれば「#〇〇 から抜けました」の枠に、その文が出る', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    open('/w/3/c/9', world)
    await user.type(await messageBox(), '抜ける前の文')

    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await user.click(await screen.findByRole('button', { name: '抜ける' }))

    expect(await screen.findByText('#design から抜けました')).toBeInTheDocument()
    expect(await screen.findByText(DRAFT_NOTICE)).toBeInTheDocument()
    expect(draftBox('抜ける前の文')).toBeDefined()
  })
})

describe('フォーカスの行き先（レビューで足した）', () => {
  it('プライベートから抜けて全員のチャンネルへ移ったら、フォーカスは知らせの文へ。「閉じる」のあとは、会話の名前へ', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    open('/w/3/c/9', world)
    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await user.click(await screen.findByRole('button', { name: '抜ける' }))

    const notice = await screen.findByText('#design から抜けました')
    await waitFor(() => expect(notice).toHaveFocus())

    await user.click(screen.getByRole('button', { name: '閉じる' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus())
  })

  it('開いていたチャンネルが削除されて全員のチャンネルへ移ったら、フォーカスは知らせの文へ', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await user.click(await messageBox())
    await connect()
    await settle()

    world.remove(8)
    push(channelsNotice(3))

    const notice = await screen.findByText('#random は削除されました')
    await waitFor(() => expect(notice).toHaveFocus())
  })

  it('フォーカスのある「チャンネルから抜ける」が、押していないのに消えたら（ほかのタブで抜けた）、会話の名前へ移す', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    const leave = await screen.findByRole('button', { name: 'チャンネルから抜ける' })
    await connect()
    await settle()
    act(() => leave.focus())

    // ほかのタブで抜けた。
    world.leave(8)
    push(channelsNotice(3))

    await screen.findByRole('button', { name: '参加する' })
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('招待の窓で、フォーカスのある候補の行が消えても、フォーカスは窓の中に残る（Esc が効く）', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    world.members.set(9, { members: [taro], candidates: [jiro] })
    open('/w/3/c/9', world)
    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    const invite = await within(dialog).findByRole('button', { name: '招待する' })
    await connect()
    await settle()
    act(() => invite.focus())

    // ほかの人が、その人を招待した。
    world.members.set(9, { members: [taro, jiro], candidates: [] })
    push(channelsNotice(3))

    await within(dialog).findByText('招待できる人はいません。')
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})

describe('止まったまま・出たままにしない（レビューで足した）', () => {
  it('上限で断られたあと、この画面で 1 つ削除したら、読み直しが失敗していても「作る」がまた使える', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()], { extra: 97 })
    let detailDown = false
    await openSettings(world, {
      [DETAIL]: () => (detailDown ? networkDown(undefined) : world.detail()),
      [CREATE]: () => {
        // ほかのタブで 100 個目が作られていた。このあとの読み直しは、届かない。
        detailDown = true
        return json(409, { code: 'channel_limit', message: LIMIT_NOTICE })
      },
    })
    await screen.findByText('99 / 100 個')

    await fillAndMake(user, 'newroom')
    expect(await screen.findByText(LIMIT_NOTICE)).toBeInTheDocument()

    await user.click(within(rowOf('random')).getByRole('button', { name: '削除' }))
    await user.click(await screen.findByRole('button', { name: '削除する' }))

    await waitFor(() => expect(screen.queryByText(LIMIT_NOTICE)).not.toBeInTheDocument())
    expect(isStopped(makeButton())).toBe(false)
    expect((nameBox() as HTMLInputElement).value).toBe('newroom')
  })

  it('入っていないと断られたあと、参加し直したら、「このチャンネルに入っていません。送れませんでした。」は消える。読み込み直しても出ない', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world, {
      [`POST ${base(8)}/messages`]: () => {
        const c = world.find(8)
        if (c !== undefined) {
          c.joined = false
        }
        return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
      },
    })
    await user.type(await messageBox(), 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByText(NOT_JOINED_ALERT)

    await user.click(await screen.findByRole('button', { name: '参加する' }))
    await messageBox()
    await waitFor(() => expect(screen.queryByText(NOT_JOINED_ALERT)).not.toBeInTheDocument())

    cleanup()
    renderApp('/w/3/c/8')
    await messageBox()
    expect(screen.queryByText(NOT_JOINED_ALERT)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '入力欄に戻す' }))
    expect(((await messageBox()) as HTMLTextAreaElement).value).toBe('こんにちは')
    expect(screen.queryByText(NOT_JOINED_ALERT)).not.toBeInTheDocument()
  })
})

describe('直しの再レビューで足した', () => {
  it('一覧が古いまま送って断られたとき、一覧の読み直しが遅くても、理由は消えない。「参加する」の上にも出る', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), random()])
    const slow = pending()
    let hold = false
    open('/w/3/c/8', world, {
      // 断られたあとの読み直しは、返事が遅い（その間、画面は「入っている」と見えたまま）。
      [DETAIL]: (body, signal) => (hold ? slow.handler(body, signal) : world.detail()),
      [`POST ${base(8)}/messages`]: () => {
        const c = world.find(8)
        if (c !== undefined) {
          c.joined = false
        }
        hold = true
        return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
      },
    })
    await user.type(await messageBox(), 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByText(NOT_JOINED_ALERT)
    await settle()
    expect(screen.getByText(NOT_JOINED_ALERT)).toBeInTheDocument()

    hold = false
    slow.resolve(world.detail())
    await screen.findByRole('button', { name: '参加する' })
    expect(screen.getByText(NOT_JOINED_ALERT)).toBeInTheDocument()
  })

  it('抜けたプライベートにまた招待されたら、「#〇〇 から抜けました」の枠は消え、書きかけは入力欄に戻る', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    open('/w/3/c/9', world)
    await user.type(await messageBox(), '抜ける前の文')
    await user.click(await screen.findByRole('button', { name: 'チャンネルから抜ける' }))
    await user.click(await screen.findByRole('button', { name: '抜ける' }))
    expect(await screen.findByText('#design から抜けました')).toBeInTheDocument()
    await connect()
    await settle()

    // また招待された。
    world.join(9)
    push(channelsNotice(3))

    await waitFor(() => expect(screen.queryByText('#design から抜けました')).not.toBeInTheDocument())
    expect(screen.queryByText(DRAFT_NOTICE)).not.toBeInTheDocument()

    cleanup()
    renderApp('/w/3/c/9')
    expect(((await messageBox()) as HTMLTextAreaElement).value).toBe('抜ける前の文')
    expect(screen.queryByText('#design から抜けました')).not.toBeInTheDocument()
  })

  it('開いていたチャンネルが削除されても、左の一覧を触っている最中なら、フォーカスを奪わない', async () => {
    const world = makeWorld([general(), random()])
    open('/w/3/c/8', world)
    await messageBox()
    const link = (await screen.findAllByRole('link', { name: /general/ }))[0]
    await connect()
    await settle()
    act(() => link.focus())

    world.remove(8)
    push(channelsNotice(3))

    await screen.findByText('#random は削除されました')
    await settle()
    expect(document.activeElement?.textContent ?? '').toContain('general')
    expect(screen.getByText('#random は削除されました')).not.toHaveFocus()
  })
})

// 後ろを暗くした窓を開いている間、後ろの画面は読み上げ・Tab・押しで届かない（inert）。閉じたら inert は残さない（U-05 ⑥・Q-336）。
describe('メンバーの窓を開いている間、後ろの画面は inert（U-05 ⑥・Q-336）', () => {
  it('窓の外の文字と押せるもの（見出しの行・メッセージ・一覧）は、全部 inert の中。Esc で閉じたら inert は残らず、「メンバー 〇 人」へ戻る', async () => {
    const user = userEvent.setup()
    const world = makeWorld([general(), design()])
    world.members.set(9, { members: [taro, jiro], candidates: [saburo] })
    open('/w/3/c/9', world)

    await user.click(await screen.findByRole('button', { name: memberText(2) }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/佐藤 三郎/)
    expect(reachableOutside(dialog)).toEqual([])

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(inertLeft()).toBe(0)
    expect(screen.getByRole('button', { name: memberText(2) })).toHaveFocus()
  })
})
