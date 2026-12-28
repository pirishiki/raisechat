/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter } from 'react-router'
import { mirrorHistory } from './mirrorHistory.ts'
import { AppRouter } from '../AppRouter.tsx'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import App from '../App.tsx'
import { appRoutes } from '../appRoutes.tsx'
import { json, taro, type Handler } from './helpers.tsx'
import { LocationProbe, jumpTo } from './LocationProbe.tsx'
import {
  connect,
  dm,
  installWatch,
  jiro,
  makeWorld,
  me,
  mk,
  push,
  removeWatch,
  saburo,
  settle,
  watch,
  type ApiMsg,
  type UnreadWs,
  type World,
} from './unreadWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」のテスト（mobile.*.test.tsx）が使う、偽物のサーバーと、画面を触る手伝い。
// 根拠は、画面設計書の「4. スマホの幅」（4.1〜4.9）・S-05・S-06、機能定義書の F-02・F-14 だけ。作った側の画面のコードは読んでいない。
// サーバーは unreadWorld.tsx（ワークスペース 3 と 4・会話・DM・未読・既読・スレッド）の上に、検索・送信・ログイン・人の一覧を足したもの。
//
// 世界の中身（ワークスペース 3「開発チーム」）：
//   チャンネル 7 general（全員のチャンネル）・8 random・9 dev・10 lounge（入っていない）。DM 20（鈴木 次郎）。
//   会話 7 は鈴木さんの 1〜5。会話 8・9 は 1〜4（2 番は返信 2 件のスレッドの親。4 番は自分の「自分の本文」）。
//   ワークスペース 4「デザイン」には、会話 30（general）だけ。

export { connect, push, settle, watch, type World }

// ---- 幅（matchMedia の差しかえ） ----

export type Viewport = {
  readonly narrow: boolean
  // 幅を変える（change を出す）。act の中で出す。
  setNarrow: (narrow: boolean) => Promise<void>
}

type Listener = (event: MediaQueryListEvent) => void

// 幅が狭い（768px より小さい）かを、'(max-width: 767px)' で答える matchMedia に差しかえる。
export function installViewport(narrow: boolean): Viewport {
  const view = { narrow }
  const lists: { query: string; listeners: Set<Listener>; mql: { onchange: Listener | null } }[] = []
  const matchesOf = (query: string): boolean => {
    if (query.split(', ').includes('(max-width: 767px)')) {
      return view.narrow
    }
    if (query === '(min-width: 768px)') {
      return !view.narrow
    }
    return false
  }
  vi.stubGlobal('matchMedia', (query: string) => {
    const listeners = new Set<Listener>()
    const mql = {
      get matches() {
        return matchesOf(query)
      },
      media: query,
      onchange: null as Listener | null,
      addEventListener: (type: string, fn: Listener) => {
        if (type === 'change') {
          listeners.add(fn)
        }
      },
      removeEventListener: (type: string, fn: Listener) => {
        if (type === 'change') {
          listeners.delete(fn)
        }
      },
      addListener: (fn: Listener) => listeners.add(fn),
      removeListener: (fn: Listener) => listeners.delete(fn),
      dispatchEvent: () => false,
    }
    lists.push({ query, listeners, mql })
    return mql
  })
  return {
    get narrow() {
      return view.narrow
    },
    async setNarrow(next: boolean) {
      if (view.narrow === next) {
        return
      }
      view.narrow = next
      await act(async () => {
        for (const item of lists) {
          const event = Object.assign(new Event('change'), { matches: matchesOf(item.query), media: item.query }) as unknown as MediaQueryListEvent
          for (const fn of [...item.listeners]) {
            fn(event)
          }
          item.mql.onchange?.(event)
        }
      })
    },
  }
}

// ---- 画面を出す・履歴 ----

export type Entry = string | { pathname: string; search?: string; state?: unknown }

type Router = ReturnType<typeof createMemoryRouter>
let lastRouter: Router | null = null

export function routerOf(): Router {
  if (lastRouter === null) {
    throw new Error('renderMobile で画面を出してから使ってください')
  }
  return lastRouter
}

// 本物（main.tsx）と同じ行き先の作り（appRoutes）で画面を出す。entries は履歴（最後が今の場所。index で今の場所を変えられる）。
export function renderMobile(entries: Entry | Entry[], initialIndex?: number) {
  const list = Array.isArray(entries) ? entries : [entries]
  const router = createMemoryRouter(
    appRoutes(
      <>
        <App />
        <LocationProbe />
      </>,
    ),
    { initialEntries: list, initialIndex },
  )
  mirrorHistory(router, initialIndex ?? list.length - 1)
  lastRouter = router
  return { router, ...render(<AppRouter router={router} />) }
}

// 今の場所（読み込み直しのまねで、同じ画面を出し直すときに使う）。
export function nowEntry(): { pathname: string; search: string; state: unknown } {
  const { pathname, search, state } = routerOf().state.location
  return { pathname, search, state: state as unknown }
}

// 最後の移り方（PUSH・REPLACE・POP）。「←」が履歴を戻ったか・置き換えたかを見分ける。
export function lastAction(): string {
  return routerOf().state.historyAction
}

// ブラウザの「戻る」（履歴を 1 つ戻る）。
export async function browserBack(): Promise<void> {
  const router = routerOf()
  await act(async () => {
    await router.navigate(-1)
  })
}

// アプリのボタンを通らずに、ほかの場所へ移る（履歴を足す）。
export async function pushTo(path: string, state?: unknown): Promise<void> {
  await act(async () => {
    jumpTo(path, state)
  })
}

// 読み込み直し：画面を片づけて、同じ履歴と同じ場所の印で出し直す（sessionStorage・localStorage はそのまま）。
export function reloadWith(entries: Entry[], index?: number) {
  // 本物のブラウザと同じく、ページを離れる前に pagehide を出す（一時保存〔bfcache〕には入らない読み込み直し）。
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
  cleanup()
  return renderMobile(entries, index)
}

// ---- 偽物の通知（通知を押した、をまねる） ----

class FakeNotification {
  static permission = 'granted'
  static instances: FakeNotification[] = []
  static requestPermission = vi.fn(async () => 'granted')
  title: string
  options: NotificationOptions | undefined
  onclick: ((event: Event) => void) | null = null
  onclose: (() => void) | null = null
  constructor(title: string, options?: NotificationOptions) {
    this.title = title
    this.options = options
    FakeNotification.instances.push(this)
  }
  close(): void {
    this.onclose?.()
  }
}

class FakeBroadcastChannel {
  onmessage: ((event: MessageEvent) => void) | null = null
  postMessage(): void {}
  close(): void {}
}

export function notifyPayload(over: { workspace_id?: number; conversation_id?: number; conversation_name?: string; kind?: 'channel' | 'dm' } = {}) {
  const { workspace_id = 3, conversation_id = 9, conversation_name = 'dev', kind = 'channel' } = over
  return {
    type: 'notify',
    workspace_id,
    conversation_id,
    notify: {
      message_id: 900,
      conversation_kind: kind,
      conversation_name,
      sender_name: '鈴木 次郎',
      text: '@山田 太郎 お願いします',
      reason: 'mention',
    },
  }
}

// 通知を押す：通知をオンにして、タブを見ていない状態にし、notify を届けて、出た通知を押す。connect のあとに呼ぶ。
export async function pressNotification(over: Parameters<typeof notifyPayload>[0] = {}): Promise<void> {
  FakeNotification.instances = []
  vi.stubGlobal('Notification', FakeNotification)
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  vi.spyOn(window, 'focus').mockImplementation(() => {})
  window.localStorage.setItem('raisechat.notify.on.1', '1')
  watch.focus = false
  push(notifyPayload(over))
  await waitFor(() => expect(FakeNotification.instances).toHaveLength(1))
  act(() => {
    FakeNotification.instances[0]?.onclick?.({ preventDefault() {} } as Event)
  })
}

// ---- 偽物のサーバー ----

export type MobileOptions = { unread?: UnreadWs[]; owner?: boolean; loggedIn?: boolean }

export type MobileWorld = ReturnType<typeof makeMobileWorld>

const channelGone: Handler = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
export const notFound404: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })

function searchJson(m: ApiMsg) {
  return {
    ...m,
    change_seq: 0,
    parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    reactions: [],
    attachments: [],
    mentions: [],
    mentions_channel: false,
    reply_mentions_me: false,
  }
}

export function makeMobileWorld(opts: MobileOptions = {}) {
  const parent = { ...mk(2, jiro), reply_count: 2, last_reply_at: new Date(2026, 11, 9, 12, 0).toISOString() } as ApiMsg
  const convMsgs = (): ApiMsg[] => [mk(1, jiro), { ...parent }, mk(3, jiro), { ...mk(4, me), body: '自分の本文' }]
  const w = makeWorld({
    unread: opts.unread,
    dms: [dm(20, jiro), dm(21, saburo)],
    msgs: {
      7: [1, 2, 3, 4, 5].map((n) => mk(n, jiro)),
      8: convMsgs(),
      9: convMsgs(),
      20: [mk(1, jiro)],
    },
  })
  w.thread = {
    parent: { ...parent },
    replies: [1, 2].map((n) => ({ ...mk(n, jiro), id: 1000 + n, parent_id: 2, body: `返信${n}` })),
    lastSeq: 2,
  }
  const inner = globalThis.fetch

  const mw = {
    w,
    loggedIn: opts.loggedIn ?? true,
    owner: opts.owner ?? false,
    // 検索で当たるメッセージ（本文に探す言葉を含むもの）。
    searchItems: [
      { conv: { id: 8, kind: 'channel', name: 'random', is_private: false }, msg: { ...mk(11, jiro), id: 11, body: '会議の件' } },
    ] as { conv: { id: number; kind: string; name: string; is_private: boolean }; msg: ApiMsg }[],
    // 送信の返事を決める（決めないときは、送れた）。
    sendHandler: null as Handler | null,
    sent: [] as { conv: number; body: string }[],

    // ログインの期限が切れた：ログインし直すまで、どの呼び出しも 401。
    expireLogin(): void {
      mw.loggedIn = false
    },
    // 自分がキックされた：一覧の読み込みが 404 kicked になり、入っているワークスペースからも消える。
    kick(workspaceId = 3): void {
      w.overrides[`GET /api/workspaces/${workspaceId}`] = () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
      w.workspaces = w.workspaces.filter((x) => x.id !== workspaceId)
      w.unread = w.unread.filter((x) => x.workspace_id !== workspaceId)
    },
    kickAndNotify(workspaceId = 3): void {
      mw.kick(workspaceId)
      push({ type: 'members', workspace_id: workspaceId })
    },
    // チャンネルが消された：一覧から消え、読み込みは 410。
    deleteChannel(id: number): void {
      w.channels = w.channels.filter((c) => c.id !== id)
      w.overrides[`GET /api/workspaces/3/conversations/${id}/messages`] = channelGone
    },
    deleteChannelAndNotify(id: number): void {
      mw.deleteChannel(id)
      push({ type: 'channels', workspace_id: 3 })
    },
    // ワークスペース 3 の一覧の読み込みの返事（決まりの形）。
    detail3(): Response {
      return json(200, {
        workspace: { id: 3, name: '開発チーム' },
        conversations: w.channels,
        is_owner: mw.owner,
        dms: w.dms.map((d) => ({ id: d.id, partner: { ...d.partner } })),
      })
    },
    // 本流の読み込み（何も付けない GET）を、返事なしで止める。release で返事を出す。
    holdMessages(conv: number): { release: () => void } {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const key = `GET /api/workspaces/3/conversations/${conv}/messages`
      const fallback = w.overrides[key]
      w.overrides[key] = async (body, signal) => {
        await gate
        return fallback !== undefined ? fallback(body, signal) : w.openPage(conv)
      }
      return { release }
    },
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    const key = `${method} ${path}`
    if (key === 'POST /api/login') {
      mw.loggedIn = true
      return json(200, { user: taro })
    }
    if (!mw.loggedIn) {
      return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
    }
    if (method === 'GET' && /^\/api\/workspaces\/\d+\/people$/.test(path)) {
      return json(200, { people: [taro, jiro, saburo] })
    }
    if (key === 'GET /api/users/profiles') {
      return json(200, { profiles: [] })
    }
    if (key === 'GET /api/workspaces/3/search') {
      const q = new URLSearchParams(queryText).get('q') ?? ''
      const hits = mw.searchItems.filter((i) => q === '' || i.msg.body.includes(q))
      return json(200, { results: hits.map((i) => ({ conversation: i.conv, message: searchJson(i.msg) })), has_more: false, cursor: '' })
    }
    if (/^\/api\/workspaces\/\d+\/search$/.test(path)) {
      return json(200, { results: [], has_more: false, cursor: '' })
    }
    if (key === 'POST /api/workspaces/3/dms') {
      // テストが差しかえていたら、そちらを使う（返事を待たせる場面のため）。
      const override = w.overrides[key]
      return override !== undefined ? override(body, init?.signal ?? undefined) : json(200, { conversation_id: 20 })
    }
    if (key === 'GET /api/workspaces/3/members') {
      return json(200, { members: [] })
    }
    const send = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages$/.exec(path)
    if (method === 'POST' && send !== null) {
      const conv = Number(send[1])
      const text = (body as { body: string }).body
      mw.sent.push({ conv, body: text })
      if (mw.sendHandler !== null) {
        return mw.sendHandler(body, init?.signal)
      }
      const list = (w.msgs[conv] ??= [])
      const made: ApiMsg = { ...mk(Math.max(0, ...list.map((m) => m.seq)) + 1, me), body: text }
      list.push(made)
      return json(201, { message: made })
    }
    // 途中を出す読み込み（?around=）は、この偽物では最新の分を返す（at の印が残るかを見るためのもの）。
    const plain = method === 'GET' ? url.replace(/([?&])around=\d+&?/, '$1').replace(/[?&]$/, '') : url
    let res = await inner(plain === url ? input : plain, init)
    if (plain !== url && res.ok) {
      // 途中を出す返事は、メッセージに本物と同じ項目（返信の数・リアクション・添付・メンション）を足して返す。
      const data = (await res.clone().json()) as { messages?: Record<string, unknown>[] }
      const filled = (data.messages ?? []).map((m) => ({ parent_id: null, reply_count: 0, last_reply_at: null, reactions: [], attachments: [], mentions: [], mentions_channel: false, reply_mentions_me: false, ...m }))
      res = json(200, { ...data, messages: filled })
    }
    if (mw.owner && res.ok && (key === 'GET /api/workspaces/3' || key === 'GET /api/workspaces')) {
      const data = (await res.clone().json()) as { workspaces?: { is_owner: boolean }[] }
      if (data.workspaces !== undefined) {
        return json(200, { ...data, workspaces: data.workspaces.map((x) => ({ ...x, is_owner: true })) })
      }
      return json(200, { ...data, is_owner: true })
    }
    return res
  })
  vi.stubGlobal('fetch', fetchMock)
  return mw
}

// ---- テストごとの始めと終わり ----

export function setupMobileSuite(): void {
  // jsdom には scrollIntoView がない（途中を出す会話が使う）。何もしない関数を置き、終わったら戻す。
  const proto = Element.prototype as unknown as { scrollIntoView?: () => void }
  const savedScroll = proto.scrollIntoView
  beforeEach(() => {
    proto.scrollIntoView = () => {}
    localStorage.clear()
    sessionStorage.clear()
    installWatch()
  })
  afterEach(() => {
    proto.scrollIntoView = savedScroll
    cleanup()
    removeWatch()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
  })
}

export type Scene = { vp: Viewport; mw: MobileWorld; user: ReturnType<typeof userEvent.setup> }

// 幅（既定は狭い）と偽物のサーバーを用意して、画面を出す。
export function begin(path: Entry | Entry[], o: { narrow?: boolean; world?: MobileOptions; index?: number; prepare?: (mw: MobileWorld) => void } = {}): Scene {
  const vp = installViewport(o.narrow ?? true)
  const mw = makeMobileWorld(o.world)
  o.prepare?.(mw)
  renderMobile(path, o.index)
  return { vp, mw, user: userEvent.setup() }
}

// ---- 画面を見分ける（役割と見出しだけで。作りのコードには頼らない） ----

function firstByName(name: string | RegExp, roles: string[]): HTMLElement | null {
  for (const role of roles) {
    const hit = screen.queryAllByRole(role as 'button', { name })[0]
    if (hit !== undefined) {
      return hit
    }
  }
  return null
}

export const backToList = () => firstByName(/^一覧へ戻る/, ['button', 'link'])
export const backToConv = () => firstByName(/^会話へ戻る/, ['button', 'link'])
export const switchButton = () => firstByName(/（ワークスペースを切り替える）/, ['button'])
export const pickButton = () => firstByName('ワークスペースを選ぶ', ['button'])
export const rail = () => screen.queryByRole('navigation', { name: 'ワークスペース' })
export const channelNav = () => screen.queryByRole('navigation', { name: 'チャンネル' })
export const isPc = () => rail() !== null

export function mustBackToList(): HTMLElement {
  const el = backToList()
  if (el === null) {
    throw new Error('「←」（読み上げの名前は「一覧へ戻る」）がない')
  }
  return el
}

export function mustBackToConv(): HTMLElement {
  const el = backToConv()
  if (el === null) {
    throw new Error('「←」（読み上げの名前は「会話へ戻る」）がない')
  }
  return el
}

export function mustSwitchButton(): HTMLElement {
  const el = switchButton()
  if (el === null) {
    throw new Error('名前のボタン（「〇〇（ワークスペースを切り替える）」）がない')
  }
  return el
}

export type Kind = 'list' | 'conversation' | 'thread' | 'search' | 'exit' | 'pc' | 'other'

// 今、スマホの幅で出ている画面。ワークスペースの列が出ている（PC の形）ときと、列が混ざっているときは 'pc'。
export function screenKind(): Kind {
  if (isPc()) {
    return 'pc'
  }
  const exit = screen.queryByRole('heading', { name: /退出になりました|をやめました/ }) !== null
  const list = channelNav() !== null
  const thread = screen.queryByRole('heading', { name: 'スレッド' }) !== null
  const search = screen.queryByRole('heading', { name: '検索の結果' }) !== null
  const conv = screen.queryByRole('textbox', { name: 'メッセージ' }) !== null || screen.queryByRole('region', { name: '会話のメッセージ' }) !== null
  if (list && (conv || thread || search)) {
    return 'pc'
  }
  if (exit) {
    return 'exit'
  }
  if (list) {
    return 'list'
  }
  if (thread) {
    return 'thread'
  }
  if (search) {
    return 'search'
  }
  if (conv || backToList() !== null) {
    return 'conversation'
  }
  return 'other'
}

export async function waitKind(kind: Kind): Promise<void> {
  await waitFor(() => expect(screenKind()).toBe(kind))
}

// 一覧の列の、その名前の行（リンク）。
export function listLink(name: string): HTMLElement {
  const nav = channelNav()
  if (nav === null) {
    throw new Error('一覧（チャンネルの nav）が出ていない')
  }
  return within(nav).getByRole('link', { name: new RegExp(name) })
}

export const CONV_ID: Record<string, number> = { general: 7, random: 8, dev: 9 }

export function messageBox(): HTMLElement {
  return screen.getByRole('textbox', { name: 'メッセージ' })
}

export async function findMessageBox(): Promise<HTMLElement> {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

// ワークスペースの一覧（4.3）の中の行。
export function wsItem(name: string | RegExp): HTMLElement | null {
  return firstByName(name, ['link', 'button', 'menuitem', 'option'])
}

// 返事を待つ間の止め方（返事を作る側が resolve を呼ぶまで返さない）。
export function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

// ワークスペースの一覧（4.3）を開く。
export async function openWsList(s: Scene): Promise<void> {
  await s.user.click(await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ }))
  await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
}

// 「DM を始める」の窓を開く。
export async function openDmDialog(s: Scene): Promise<HTMLElement> {
  await s.user.click(await screen.findByRole('button', { name: 'DM を始める' }))
  return screen.findByRole('dialog', { name: 'DM を始める' })
}

export { dm, jiro, mk, me, saburo }
export { settle as settleFor }
