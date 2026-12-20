import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './fakeWebSocket.ts'
import { json, pending, renderApp, taro, type Handler } from './helpers.tsx'

// 「かたまり 12：未読」の画面のテスト（unread.test.tsx・unread.read.test.tsx）が、共通で使う手伝いの部品。
// 設計書（F-41・2.1・S-05・Q-152〜Q-162）と、サーバーの返事の形（依頼書）だけを根拠にしている。
// 画面のコードの作りには合わせていない。

// ---- 人 ----

export type Person = { id: number; login_id: string; display_name: string }

export const jiro: Person = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
export const saburo: Person = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎' }
export const hanako: Person = { id: 6, login_id: 'hanako', display_name: '高橋 花子' }
export const goro: Person = { id: 8, login_id: 'goro', display_name: '伊藤 五郎' }
export const shiro: Person = { id: 9, login_id: 'shiro', display_name: '渡辺 四郎' }
export const rokuro: Person = { id: 10, login_id: 'rokuro', display_name: '中村 六郎' }

// ---- メッセージ ----

export type ApiMsg = {
  id: number
  seq: number
  user: Person
  body: string
  created_at: string
  edited_at: string | null
  change_seq: number
  deleted: boolean
  parent_id?: number | null
  reply_count?: number
}

const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

// 番号 seq のメッセージ。本文は「本文（seq）」。gapMinutes 分ごとに 1 件（既定は 10 分。
// 同じ人の続きでも名前が出る間隔。「同じ人の続きは名前を省く」を見たいときは、1 を渡す）。
export function mk(seq: number, who: Person, gapMinutes = 10): ApiMsg {
  return {
    id: seq,
    seq,
    user: who,
    body: `本文${seq}`,
    created_at: new Date(BASE_TIME + seq * gapMinutes * 60_000).toISOString(),
    edited_at: null,
    change_seq: 0,
    deleted: false,
  }
}

export const me: Person = taro

// ---- 未読の返事（GET /api/unread） ----

export type UnreadConv = { conversation_id: number; kind: 'channel' | 'dm'; count: number; read_seq: number; last_seq: number }
export type UnreadWs = { workspace_id: number; conversations: UnreadConv[] }

// 未読のある会話 1 つ。read_seq は「last_seq から count 引いた」番号にする（形だけの値）。
export function uc(kind: 'channel' | 'dm', id: number, count: number, lastSeq = 5): UnreadConv {
  return { conversation_id: id, kind, count, read_seq: Math.max(0, lastSeq - count), last_seq: lastSeq }
}

export function uws(workspaceId: number, ...conversations: UnreadConv[]): UnreadWs {
  return { workspace_id: workspaceId, conversations }
}

// ---- 会話・DM ----

type Channel = { id: number; kind: 'channel'; name: string; is_private: boolean; is_general: boolean; joined: boolean; member_count: number }

function channel(id: number, name: string, joined = true, isGeneral = false): Channel {
  return { id, kind: 'channel', name, is_private: false, is_general: isGeneral, joined, member_count: 3 }
}

export type Dm = { id: number; partner: Person & { active: boolean } }

export function dm(id: number, partner: Person, active = true): Dm {
  return { id, partner: { ...partner, active } }
}

// ---- 偽物のサーバーの「世界」 ----

export type Thread = { parent: ApiMsg; replies: ApiMsg[]; lastSeq: number; readSeq?: number }

export type World = ReturnType<typeof makeWorld>

export function makeWorld(opts: { unread?: UnreadWs[]; dms?: Dm[]; msgs?: Record<number, ApiMsg[]> } = {}) {
  const w = {
    // GET /api/workspaces（入っているワークスペース）。
    workspaces: [
      { id: 3, name: '開発チーム', is_owner: false },
      { id: 4, name: 'デザイン', is_owner: false },
    ],
    // ワークスペース 3 のチャンネル（7 は全員のチャンネル。10 は入っていないパブリック）。
    channels: [channel(7, 'general', true, true), channel(8, 'random'), channel(9, 'dev'), channel(10, 'lounge', false)],
    dms: opts.dms ?? ([] as Dm[]),
    msgs: opts.msgs ?? ({} as Record<number, ApiMsg[]>),
    thread: null as Thread | null,
    // GET /api/unread の返事の中身。
    unread: opts.unread ?? ([] as UnreadWs[]),
    // 決めたら、GET /api/unread と POST …/read を、これで答える（決めないときは、上の中身・204）。
    unreadHandler: null as Handler | null,
    readHandler: null as Handler | null,
    // 開いたときの読み込みの返事の last_seq・read_seq（会話の番号ごと。決めないときは、一番大きい通し番号・付けない）。
    openLastSeq: {} as Record<number, number | undefined>,
    readSeq: {} as Record<number, number | undefined>,
    // 新しい分（?after=）・変わったもの（?changed_after=）の返事の last_seq（決めないときは、一番大きい通し番号）。
    lastSeqAfter: null as number | null,
    lastSeqChanges: null as number | null,
    // false にすると、メッセージの読み込みの返事に last_seq を付けない（かたまり 12 より前の古い形）。
    sendLastSeq: true,
    // 「METHOD URL」（クエリまで同じ）ごとの、決め打ちの返事。
    overrides: {} as Record<string, Handler>,
    calls: [] as { method: string; url: string; path: string; body: unknown }[],
    on(key: string, handler: Handler): void {
      w.overrides[key] = handler
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    unreadCalls(): number {
      return w.count(/^GET \/api\/unread$/)
    },
    // 会話 conv に送られた既読の番号（送られた順）。
    reads(conv = 7, workspace = 3): number[] {
      return w.calls
        .filter((c) => c.method === 'POST' && c.path === `/api/workspaces/${workspace}/conversations/${conv}/read`)
        .map((c) => (c.body as { seq: number }).seq)
    },
    // 開いたときの読み込みの返事（決め打ちの返事を、あとから作るときに使う）。
    openPage(conv: number): Response {
      return messageRoute(conv, new URLSearchParams())
    },
  }

  function top(conv: number): number {
    return Math.max(0, ...(w.msgs[conv] ?? []).map((m) => m.seq))
  }

  function lastSeqPart(n: number | undefined): Record<string, number> {
    return w.sendLastSeq && n !== undefined ? { last_seq: n } : {}
  }

  function messageRoute(conv: number, query: URLSearchParams): Response {
    const list = w.msgs[conv] ?? []
    if (query.get('changed_after') !== null) {
      return json(200, { messages: [], has_more: false, last_change: 0, ...lastSeqPart(w.lastSeqChanges ?? top(conv)) })
    }
    const after = query.get('after')
    if (after !== null) {
      return json(200, {
        messages: list.filter((m) => m.seq > Number(after)),
        has_older: false,
        has_newer: false,
        last_change: 0,
        ...lastSeqPart(w.lastSeqAfter ?? top(conv)),
      })
    }
    const readSeq = w.readSeq[conv]
    return json(200, {
      messages: list,
      has_older: false,
      has_newer: false,
      last_change: 0,
      ...lastSeqPart(w.openLastSeq[conv] ?? top(conv)),
      ...(readSeq !== undefined ? { read_seq: readSeq } : {}),
    })
  }

  function threadRoute(query: URLSearchParams): Response {
    const t = w.thread
    if (t === null) {
      return json(404, { code: 'not_found', message: 'x' })
    }
    const after = query.get('after')
    return json(200, {
      parent: t.parent,
      messages: after === null ? t.replies : t.replies.filter((m) => m.seq > Number(after)),
      has_older: false,
      has_newer: false,
      last_change: 0,
      last_seq: t.lastSeq,
      ...(t.readSeq !== undefined ? { read_seq: t.readSeq } : {}),
    })
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    w.calls.push({ method, url, path, body })
    const key = `${method} ${path}`
    const hit = w.overrides[`${method} ${url}`]
    if (hit !== undefined) {
      return hit(body, init?.signal)
    }
    if (key === 'GET /api/me') {
      return json(200, { user: me })
    }
    if (key === 'GET /api/workspaces') {
      return json(200, { workspaces: w.workspaces })
    }
    if (key === 'GET /api/unread') {
      return w.unreadHandler !== null ? w.unreadHandler(body, init?.signal) : json(200, { workspaces: w.unread })
    }
    if (method === 'POST' && /^\/api\/workspaces\/\d+\/conversations\/\d+\/read$/.test(path)) {
      return w.readHandler !== null ? w.readHandler(body, init?.signal) : new Response(null, { status: 204 })
    }
    if (key === 'GET /api/workspaces/3') {
      return json(200, {
        workspace: { id: 3, name: '開発チーム' },
        conversations: w.channels,
        is_owner: false,
        dms: w.dms.map((d) => ({ id: d.id, partner: { ...d.partner } })),
      })
    }
    if (key === 'GET /api/workspaces/4') {
      return json(200, {
        workspace: { id: 4, name: 'デザイン' },
        conversations: [channel(30, 'general', true, true)],
        is_owner: false,
        dms: [],
      })
    }
    const replies = /^\/api\/workspaces\/\d+\/conversations\/\d+\/messages\/\d+\/replies$/.exec(path)
    if (method === 'GET' && replies !== null) {
      return threadRoute(new URLSearchParams(queryText))
    }
    const messages = /^\/api\/workspaces\/\d+\/conversations\/(\d+)\/messages$/.exec(path)
    if (method === 'GET' && messages !== null) {
      return messageRoute(Number(messages[1]), new URLSearchParams(queryText))
    }
    throw new Error(`決めていない呼び出し: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return w
}

// ---- 「見ている」の条件（Q-152）を、テストから切り替える ----

export const watch = { focus: true, visible: true }

// テストごとに、最初に呼ぶ（見ている状態から始める）。
export function installWatch(): void {
  watch.focus = true
  watch.visible = true
  vi.spyOn(document, 'hasFocus').mockImplementation(() => watch.focus)
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (watch.visible ? 'visible' : 'hidden'),
  })
}

// テストごとに、最後に呼ぶ。
export function removeWatch(): void {
  Reflect.deleteProperty(document, 'visibilityState')
}

// 窓にフォーカスが戻った。
export function gainFocus(): void {
  watch.focus = true
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
}

// タブが見えるようになった。
export function becomeVisible(): void {
  watch.visible = true
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

// 会話の列（本流）を、上を読んでいる位置・一番下の位置にする（jsdom は高さが 0 なので、決めて、scroll の出来事を出す）。
// 枠は column-reverse（K0）：一番下が scrollTop 0、上を読んでいる時は負（ここでは一番下から 700px 上）。
export function scrollPane(state: 'up' | 'bottom'): void {
  const list = screen.getByRole('region', { name: '会話のメッセージ' })
  Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 1000 })
  Object.defineProperty(list, 'clientHeight', { configurable: true, value: 200 })
  Object.defineProperty(list, 'scrollTop', { configurable: true, writable: true, value: state === 'up' ? -700 : 0 })
  fireEvent.scroll(list)
}

// ---- 画面を出す・知らせを送る ----

// 画面を出して、一覧の列が出るのを待つ。
export async function openApp(path = '/w/3/c/7'): Promise<void> {
  renderApp(path)
  // スマホの幅の会話・スレッドの画面では、一覧の列は隠れたまま残る（画面設計書 4.1）。隠れていても、出たことを待つ。
  await screen.findByRole('navigation', { name: 'チャンネル', hidden: true })
}

// 線が作られるのを待ってから、hello を届ける（画面は、resync として受ける）。
export async function connect(): Promise<void> {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => {
    lastSocket().serverHello()
  })
}

export function push(data: unknown): void {
  act(() => {
    lastSocket().serverSend(data)
  })
}

// 何も起きないことを見るために、少し待つ。
export async function settle(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

// 偽の時計を進める（vi.useFakeTimers のあとで使う）。
export async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// 本流の「新しい分」の知らせ。
export const notice = (seq: number, conversationId = 7, workspaceId = 3) => ({
  type: 'message',
  workspace_id: workspaceId,
  conversation_id: conversationId,
  seq,
})

// ---- 一覧・印を探す ----

export function channelNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'チャンネル' })
}

export function dmNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })
}

export function railNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'ワークスペース' })
}

// ワークスペースの列の印（リンク）と、それを入れている行。
export function railItem(name: string): HTMLElement {
  const link = within(railNav()).getByRole('link', { name })
  const item = link.closest('li')
  if (item === null) {
    throw new Error(`印の行がない: ${name}`)
  }
  return item
}

// 本文に「本文（seq）」を持つメッセージの行（<li>）。
export function rowOf(seq: number): HTMLElement {
  const list = screen.getByRole('list', { name: 'メッセージの一覧' })
  const pattern = new RegExp(`本文${seq}(?!\\d)`)
  const hit = within(list)
    .getAllByRole('listitem')
    .find((li) => pattern.test(li.textContent ?? ''))
  if (hit === undefined) {
    throw new Error(`本文${seq} の行がない`)
  }
  return hit
}

// 「ここから未読」の線（役割 separator で、文が「ここから未読」のもの。日付の線は含めない）。
export function unreadLines(root: HTMLElement | Document = document): HTMLElement[] {
  return within(root instanceof Document ? root.body : root)
    .queryAllByRole('separator')
    .filter((el) => el.textContent === 'ここから未読')
}

// 返事が来ないサーバーの 1 回分（呼ばれるたびに、控えに足す）。あとで resolve して答える。
export function queuedHandler(queue: ReturnType<typeof pending>[]): Handler {
  return (body, signal) => {
    const p = pending()
    queue.push(p)
    return p.handler(body, signal)
  }
}
