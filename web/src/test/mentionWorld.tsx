/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。
import { act, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './fakeWebSocket.ts'
import { json, renderApp, taro } from './helpers.tsx'

// 「かたまり 13：メンションと通知」の画面のテストが使う、偽物のサーバーと、画面を触る手伝い（mentions.test.tsx・notify.test.tsx）。
// 根拠は設計書（features.md の F-18・F-42・2.1、screen-design.md の S-05・S-08、requirements.md の Q-165〜Q-175・A-10）と、
// サーバーの返事の形（依頼書）だけ。画面のコードの作りには合わせていない。

// ---- 人 ----

export type Person = { id: number; login_id: string; display_name: string }
export const me: Person = taro
export const jiro: Person = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
export const saburo: Person = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎' }
// 表示名が英字の人（表示名で探せるかを見る。候補の言葉は、ID に使える文字だけ打てるため）。
export const ken: Person = { id: 7, login_id: 'kk_01', display_name: 'Suzuki Ken' }

// サーバーが返す、メッセージの宛先 1 人（F-18）。
export type MentionUser = { id: number; login_id: string; display_name: string; active: boolean }
export const mu = (p: Person, active = true): MentionUser => ({ ...p, active })

// ---- メッセージ ----

export type Msg = {
  id: number
  seq: number
  user: Person
  body: string
  created_at: string
  edited_at: string | null
  change_seq: number
  deleted: boolean
  parent_id: number | null
  client_key?: string
  mentions?: MentionUser[]
  mentions_channel?: boolean
  reply_mentions_me?: boolean
}

const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

// 本流のメッセージ（本文は「本文（seq）」。変えたいときは opts で）。
export function mk(seq: number, who: Person, opts: Partial<Msg> = {}): Msg {
  return {
    id: seq,
    seq,
    user: who,
    body: `本文${seq}`,
    created_at: new Date(BASE_TIME + seq * 10 * 60_000).toISOString(),
    edited_at: null,
    change_seq: 0,
    deleted: false,
    parent_id: null,
    ...opts,
  }
}

// スレッドの返信（親 parentId の返信 id）。
export function reply(id: number, parentId: number, who: Person, opts: Partial<Msg> = {}): Msg {
  return mk(id, who, { id, seq: id - 1000, parent_id: parentId, created_at: new Date(BASE_TIME + id * 60_000).toISOString(), ...opts })
}

// ---- 会話 ----

export type Ch = { id: number; kind: 'channel'; name: string; is_private: boolean; is_general: boolean; joined: boolean; member_count: number }
export type DmItem = { id: number; partner: Person & { active: boolean } }

export function ch(id: number, name: string, opts: Partial<Ch> = {}): Ch {
  return { id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 3, ...opts }
}

export function dmItem(id: number, partner: Person, active = true): DmItem {
  return { id, partner: { ...partner, active } }
}

export type UnreadConv = { conversation_id: number; kind: 'channel' | 'dm'; count: number; mention_count?: number; read_seq: number; last_seq: number }
export function uc(kind: 'channel' | 'dm', id: number, count: number, mentionCount?: number): UnreadConv {
  return {
    conversation_id: id,
    kind,
    count,
    ...(mentionCount !== undefined ? { mention_count: mentionCount } : {}),
    read_seq: 0,
    last_seq: 5,
  }
}
export const uws = (workspaceId: number, ...conversations: UnreadConv[]) => ({ workspace_id: workspaceId, conversations })

export type Call = { method: string; url: string; path: string; body: unknown }

export type World = ReturnType<typeof makeWorld>

export function makeWorld(
  opts: {
    // 会話 7（general）の人数と入っている人。
    memberCount?: number
    members?: Person[]
    channels?: Ch[]
    dms?: DmItem[]
    msgs?: Record<number, Msg[]>
    unread?: ReturnType<typeof uws>[]
  } = {},
) {
  const w = {
    memberCount: opts.memberCount ?? 3,
    // 会話の番号ごとの、入っている人（GET …/members の members）。
    members: { 7: opts.members ?? [me, jiro, saburo] } as Record<number, Person[]>,
    channelsExtra: opts.channels ?? [],
    dms: opts.dms ?? ([] as DmItem[]),
    msgs: opts.msgs ?? ({} as Record<number, Msg[]>),
    unread: opts.unread ?? ([] as ReturnType<typeof uws>[]),
    calls: [] as Call[],
    // 送信の返事を決める（決めないときは、201 で、宛先なしのメッセージを返す）。
    onPost: null as null | ((body: { body: string; client_key: string; parent_id?: number; mentions: string[]; mention_channel: boolean }) => Response | Promise<Response>),
    onEdit: null as null | ((id: number, body: unknown) => Response | Promise<Response>),
    // 「METHOD URL」ごとの、決め打ちの返事。
    overrides: {} as Record<string, (body: unknown) => Response | Promise<Response>>,
    nextId: 500,
    on(key: string, handler: (body: unknown) => Response | Promise<Response>): void {
      w.overrides[key] = handler
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    callsTo(pattern: RegExp): Call[] {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`))
    },
    // 受けた送信（本流・返信とも）の中身。
    posts(): { body: string; client_key: string; parent_id?: number; mentions: string[]; mention_channel: boolean }[] {
      return w
        .callsTo(/^POST \/api\/workspaces\/3\/conversations\/\d+\/messages$/)
        .map((c) => c.body as { body: string; client_key: string; parent_id?: number; mentions: string[]; mention_channel: boolean })
    },
    edits(): { body: string; base: number; mentions: string[]; mention_channel: boolean }[] {
      return w
        .callsTo(/^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/edit$/)
        .map((c) => c.body as { body: string; base: number; mentions: string[]; mention_channel: boolean })
    },
  }

  function conversations(): Ch[] {
    return [
      ch(7, 'general', { is_general: true, member_count: w.memberCount }),
      ch(8, 'random'),
      ch(10, 'lounge', { joined: false }),
      ...w.channelsExtra,
    ]
  }

  function find(id: number): Msg | undefined {
    for (const list of Object.values(w.msgs)) {
      const hit = list.find((m) => m.id === id)
      if (hit !== undefined) {
        return hit
      }
    }
    return undefined
  }

  // サーバーが返す形：返信の数は、消されていない返信から数える。
  function out(conv: number, m: Msg): Record<string, unknown> {
    const live = (w.msgs[conv] ?? []).filter((r) => r.parent_id === m.id && !r.deleted)
    return { ...m, reply_count: m.parent_id === null ? live.length : 0 }
  }

  function top(conv: number): number {
    return Math.max(0, ...(w.msgs[conv] ?? []).filter((m) => m.parent_id === null).map((m) => m.seq))
  }

  function list(conv: number, query: URLSearchParams): Response {
    const all = (w.msgs[conv] ?? []).filter((m) => m.parent_id === null)
    if (query.get('changed_after') !== null) {
      const after = Number(query.get('changed_after'))
      const changed = (w.msgs[conv] ?? []).filter((m) => m.change_seq > after)
      return json(200, {
        messages: changed.map((m) => out(conv, m)),
        has_more: false,
        last_change: Math.max(after, ...changed.map((m) => m.change_seq)),
        last_seq: top(conv),
      })
    }
    const afterSeq = query.get('after')
    const rows = afterSeq === null ? all : all.filter((m) => m.seq > Number(afterSeq))
    return json(200, {
      messages: rows.map((m) => out(conv, m)),
      has_older: false,
      has_newer: false,
      last_change: Math.max(0, ...(w.msgs[conv] ?? []).map((m) => m.change_seq)),
      last_seq: top(conv),
    })
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    w.calls.push({ method, url, path, body })
    const hit = w.overrides[`${method} ${url}`] ?? w.overrides[`${method} ${path}`]
    if (hit !== undefined) {
      return hit(body)
    }
    const key = `${method} ${path}`
    if (key === 'GET /api/me') {
      return json(200, { user: me })
    }
    if (key === 'GET /api/workspaces') {
      return json(200, {
        workspaces: [
          { id: 3, name: '開発チーム', is_owner: false },
          { id: 4, name: 'デザイン', is_owner: false },
        ],
      })
    }
    if (key === 'GET /api/workspaces/3') {
      return json(200, {
        workspace: { id: 3, name: '開発チーム' },
        conversations: conversations(),
        is_owner: false,
        dms: w.dms.map((d) => ({ id: d.id, partner: { ...d.partner } })),
      })
    }
    if (key === 'GET /api/workspaces/4') {
      return json(200, {
        workspace: { id: 4, name: 'デザイン' },
        conversations: [ch(30, 'general', { is_general: true })],
        is_owner: false,
        dms: [],
      })
    }
    if (key === 'GET /api/workspaces/3/members') {
      return json(200, { members: [] })
    }
    if (key === 'GET /api/unread') {
      return json(200, { workspaces: w.unread })
    }
    const members = /^\/api\/workspaces\/3\/conversations\/(\d+)\/members$/.exec(path)
    if (method === 'GET' && members !== null) {
      return json(200, { members: w.members[Number(members[1])] ?? [me], candidates: [] })
    }
    if (method === 'POST' && /^\/api\/workspaces\/\d+\/conversations\/\d+\/read$/.test(path)) {
      return new Response(null, { status: 204 })
    }
    const route = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages(?:\/(\d+)(?:\/(edit|replies))?)?$/.exec(path)
    if (route !== null) {
      const conv = Number(route[1])
      const known = conversations().some((c) => c.id === conv) || w.dms.some((d) => d.id === conv)
      if (!known) {
        return json(404, { code: 'not_found', message: '見つかりません' })
      }
      const mid = route[2] === undefined ? null : Number(route[2])
      const action = route[3]
      if (mid === null && method === 'GET') {
        return list(conv, new URLSearchParams(queryText))
      }
      if (mid === null && method === 'POST') {
        const b = body as { body: string; client_key: string; parent_id?: number; mentions: string[]; mention_channel: boolean }
        if (w.onPost !== null) {
          return w.onPost(b)
        }
        const id = w.nextId++
        const m: Msg = b.parent_id !== undefined
          ? reply(id, b.parent_id, me, { body: b.body, client_key: b.client_key })
          : mk(top(conv) + 1, me, { id, body: b.body, client_key: b.client_key })
        w.msgs[conv] = [...(w.msgs[conv] ?? []), m]
        return json(201, { message: out(conv, m) })
      }
      if (mid !== null && action === 'replies') {
        const parent = find(mid)
        if (parent === undefined) {
          return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
        }
        const replies = (w.msgs[conv] ?? []).filter((r) => r.parent_id === mid && !r.deleted)
        return json(200, {
          parent: out(conv, parent),
          messages: replies.map((r) => out(conv, r)),
          has_older: false,
          has_newer: false,
          last_change: Math.max(0, ...(w.msgs[conv] ?? []).map((m) => m.change_seq)),
        })
      }
      if (mid !== null && action === 'edit') {
        if (w.onEdit !== null) {
          return w.onEdit(mid, body)
        }
        const m = find(mid)
        if (m === undefined) {
          return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
        }
        m.body = (body as { body: string }).body
        m.edited_at = new Date(BASE_TIME + 99_000_000).toISOString()
        m.change_seq += 1
        return json(200, { message: out(conv, m), changed: true })
      }
      if (mid !== null && action === undefined && method === 'GET') {
        const m = find(mid)
        return m === undefined ? json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' }) : json(200, { message: out(conv, m) })
      }
    }
    throw new Error(`決めていない呼び出し: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return w
}

// ---- 「見ている」の条件（Q-152）を、テストから切り替える ----

export const watch = { focus: true, visible: true }

// テストごとの最初に呼ぶ（見ている状態から始める）。
export function installWatch(): void {
  watch.focus = true
  watch.visible = true
  vi.spyOn(document, 'hasFocus').mockImplementation(() => watch.focus)
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (watch.visible ? 'visible' : 'hidden'),
  })
}

export function removeWatch(): void {
  Reflect.deleteProperty(document, 'visibilityState')
}

// ---- 画面を出す・知らせを送る ----

export async function openApp(path = '/w/3/c/7'): Promise<void> {
  renderApp(path)
  await screen.findByRole('navigation', { name: 'チャンネル' })
}

// 画面を出して、会話のメッセージの欄ができるのを待つ。
export async function openConversation(path = '/w/3/c/7'): Promise<void> {
  await openApp(path)
  await screen.findAllByRole('textbox', { name: /^(メッセージ|返信)$/ })
}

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

export async function settle(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

// 本人宛ての中身つきの知らせ（notify。Q-165）。
export function notifyEvent(
  over: Partial<{
    workspace_id: number
    conversation_id: number
    message_id: number
    parent_id: number
    conversation_kind: 'channel' | 'dm'
    conversation_name: string
    sender_name: string
    text: string
    reason: 'mention' | 'channel' | 'dm'
  }> = {},
) {
  const { workspace_id = 3, conversation_id = 7, ...rest } = over
  return {
    type: 'notify',
    workspace_id,
    conversation_id,
    notify: {
      message_id: 900,
      conversation_kind: 'channel',
      conversation_name: 'general',
      sender_name: '鈴木 次郎',
      text: '@山田 太郎 お願いします',
      reason: 'mention',
      ...rest,
    },
  }
}

// ---- 画面の部品を探す ----

export function composer(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement
}

export function replyBox(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: '返信' }) as HTMLTextAreaElement
}

export function suggestList(): HTMLElement | null {
  return screen.queryByRole('listbox', { name: 'メンションの候補' })
}

// 候補の行の表示（表示名と @ID をつなげた文）の並び。
export function suggestTexts(): string[] {
  const box = suggestList()
  return box === null ? [] : within(box).getAllByRole('option').map((o) => o.textContent ?? '')
}

export function messageRows(): HTMLElement[] {
  return within(screen.getByRole('list', { name: 'メッセージの一覧' })).getAllByRole('listitem')
}

// 本文に text を含むメッセージの行。
export function rowWith(text: string): HTMLElement {
  const hit = messageRows().find((li) => (li.textContent ?? '').includes(text))
  if (hit === undefined) {
    throw new Error(`「${text}」の行がない`)
  }
  return hit
}

export async function findRowWith(text: string): Promise<HTMLElement> {
  await waitFor(() => expect(messageRows().some((li) => (li.textContent ?? '').includes(text))).toBe(true))
  return rowWith(text)
}

export function channelNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'チャンネル' })
}

export function dmNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })
}

export function railNav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'ワークスペース' })
}
