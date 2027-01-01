/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, screen, waitFor, within } from '@testing-library/react'
import type userEvent from '@testing-library/user-event'
import { expect, vi } from 'vitest'
import { lastSocket, lineAlive } from './fakeWebSocket.ts'
import { json, taro } from './helpers.tsx'

// 「かたまり 7：メッセージの編集・削除」の画面のテストが使う、偽物のサーバーと、画面を触る手伝い。
// サーバーは、設計書（features.md の F-13・2.1）の返事の形のとおりに動く。作った側のプログラムは見ていない。
// 会話の中身（メッセージ・変わった回数の番号）を覚えていて、編集・削除の呼び出しを受けると、本物のように変える。

export type User = ReturnType<typeof userEvent.setup>

export const taroUser = { id: 1, display_name: '山田 太郎' }
export const jiroUser = { id: 2, display_name: '鈴木 次郎' }
export const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
export const team = { id: 3, name: '開発チーム' }

export type WMsg = {
  id: number
  seq: number
  user: { id: number; display_name: string }
  body: string
  created_at: string
  client_key?: string
  edited_at: string | null
  change_seq: number
  deleted: boolean
}

export type Ch = { id: number; kind: string; name: string; is_private: boolean; is_general: boolean; joined: boolean; member_count: number }

export function ch(id: number, name: string, opts: { general?: boolean; joined?: boolean } = {}): Ch {
  return { id, kind: 'channel', name, is_private: false, is_general: opts.general ?? false, joined: opts.joined ?? true, member_count: 2 }
}

// 2026年12月9日 10:00（手元の時計）から minutes 分あとの時刻。
export const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()
export function at(minutes: number): string {
  return new Date(BASE_TIME + minutes * 60_000).toISOString()
}

// 番号 seq のメッセージ。本文は「本文（seq）」、書いた人は太郎。
// 時刻は、1 件ごとに 10 分あける（同じ人の続きのまとめで、名前が省かれないように）。time で変えられる。
export function mk(seq: number, opts: Partial<WMsg> & { time?: string } = {}): WMsg {
  const { time, ...rest } = opts
  return {
    id: seq,
    seq,
    user: taroUser,
    body: `本文${seq}`,
    created_at: time ?? at(seq * 10),
    edited_at: null,
    change_seq: 0,
    deleted: false,
    ...rest,
  }
}

export function range(from: number, to: number, mine = true): WMsg[] {
  const out: WMsg[] = []
  for (let seq = from; seq <= to; seq++) {
    out.push(mk(seq, mine ? {} : { user: jiroUser }))
  }
  return out
}

// undefined を返すと、偽物のサーバーの決まりの答えに任せる（「1 回目だけ失敗させる」などに使う）。
export type Handler = (body: unknown, signal?: AbortSignal | null) => Response | Promise<Response> | undefined | Promise<Response | undefined>

export const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
export const hangUntilAbort: Handler = (_body, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('やめました', 'AbortError'))
    })
  })
export const server500: Handler = () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' })
export const gone410: Handler = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })

export type Call = { method: string; url: string; path: string; body: unknown }

export type World = ReturnType<typeof makeWorld>

// 偽物のサーバー（と、その中身）を作って、fetch に入れる。
// cid の会話だけが、メッセージを持つ。ほかの会話は 0 件。
export function makeWorld(opts: { messages?: WMsg[]; cid?: number; isOwner?: boolean; channels?: Ch[]; me?: typeof taro | null } = {}) {
  const w = {
    cid: opts.cid ?? 7,
    msgs: (opts.messages ?? []).map((m) => ({ ...m })),
    lastChange: Math.max(0, ...(opts.messages ?? []).map((m) => m.change_seq)),
    isOwner: opts.isOwner ?? false,
    channels: opts.channels ?? [ch(7, 'general', { general: true }), ch(8, 'random')],
    deletedChannels: new Set<number>(),
    me: opts.me === undefined ? (taro as typeof taro | null) : opts.me,
    calls: [] as Call[],
    // 「METHOD パス」か「METHOD パス?クエリ」で、返事を決めて入れ替える。
    overrides: {} as Record<string, Handler>,
    // 画面が使う、時計の代わり（編集した時刻）。
    now: () => new Date(BASE_TIME + 24 * 60 * 60_000).toISOString(),

    find(id: number) {
      return w.msgs.find((m) => m.id === id)
    },
    // 別のタブ・別の人が直した。
    editExt(id: number, body: string): WMsg {
      const m = w.find(id)
      if (m === undefined) {
        throw new Error(`メッセージ ${id} がない`)
      }
      w.lastChange += 1
      m.body = body
      m.edited_at = w.now()
      m.change_seq = w.lastChange
      return { ...m }
    },
    // 別のタブ・別の人が消した。
    deleteExt(id: number): void {
      const m = w.find(id)
      if (m === undefined) {
        throw new Error(`メッセージ ${id} がない`)
      }
      w.lastChange += 1
      m.deleted = true
      m.body = ''
      m.change_seq = w.lastChange
    },
    removeChannel(id: number): void {
      w.channels = w.channels.filter((c) => c.id !== id)
      w.deletedChannels.add(id)
    },
    on(key: string, handler: Handler): void {
      w.overrides[key] = handler
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    callsTo(pattern: RegExp): Call[] {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`))
    },
  }

  const people: Record<string, typeof taro> = { taro, jiro }

  function out(m: WMsg): WMsg {
    return { ...m, user: { ...m.user } }
  }

  function msgRoute(method: string, mid: number | null, action: string | undefined, query: URLSearchParams, body: unknown): Response {
    const ms = w.msgs
    if (mid === null) {
      if (method === 'POST') {
        // 送信（同じ合言葉は、前のメッセージを返す）。
        const b = body as { body: string; client_key: string }
        const same = ms.find((m) => m.client_key === b.client_key)
        if (same !== undefined) {
          return json(200, { message: out(same) })
        }
        const seq = Math.max(0, ...ms.map((m) => m.seq)) + 1
        const m = mk(seq, { body: b.body, client_key: b.client_key, time: at(seq * 10) })
        ms.push(m)
        return json(201, { message: out(m) })
      }
      const alive = ms.filter((m) => !m.deleted).sort((a, b) => a.seq - b.seq)
      const changedAfter = query.get('changed_after')
      if (changedAfter !== null) {
        const n = Number(changedAfter)
        const all = ms.filter((m) => m.change_seq > n).sort((a, b) => a.change_seq - b.change_seq)
        const part = all.slice(0, 50)
        const hasMore = all.length > part.length
        const last = hasMore ? (part[part.length - 1] as WMsg).change_seq : w.lastChange
        return json(200, { messages: part.map(out), has_more: hasMore, last_change: last })
      }
      const before = query.get('before')
      const after = query.get('after')
      if (after !== null) {
        const rest = alive.filter((m) => m.seq > Number(after))
        return json(200, { messages: rest.slice(0, 50).map(out), has_older: false, has_newer: rest.length > 50, last_change: w.lastChange })
      }
      const pool = before === null ? alive : alive.filter((m) => m.seq < Number(before))
      const part = pool.slice(-50)
      return json(200, {
        messages: part.map(out),
        has_older: pool.length > part.length,
        has_newer: false,
        last_change: w.lastChange,
      })
    }
    const m = w.find(mid)
    if (action === undefined) {
      // 本物のサーバー（message.Service.Get）と同じく、消されたものも、消された形（本文は空）で返す。404 は、ない番号のときだけ。
      if (m === undefined) {
        return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
      }
      return json(200, { message: m.deleted ? { ...out(m), body: '' } : out(m) })
    }
    if (action === 'edit') {
      if (m === undefined) {
        return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
      }
      if (m.deleted) {
        return json(409, { code: 'message_deleted', message: 'このメッセージは削除されました' })
      }
      if (m.user.id !== w.me?.id) {
        return json(403, { code: 'not_allowed', message: 'このメッセージは直せません。' })
      }
      const b = body as { body: string; base: number }
      const text = b.body.trim()
      if (text === '') {
        return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージを入力してください' } })
      }
      if (text.length > 4000) {
        return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } })
      }
      if (m.body === text) {
        // 今の本文と同じ：成功（変えない）。
        return json(200, { message: out(m), changed: false })
      }
      if (b.base !== m.change_seq) {
        return json(409, { code: 'edit_conflict', message: 'ほかの画面で直されています', current: out(m) })
      }
      w.lastChange += 1
      m.body = text
      m.edited_at = w.now()
      m.change_seq = w.lastChange
      return json(200, { message: out(m), changed: true })
    }
    // 削除
    if (m === undefined) {
      return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
    }
    if (m.deleted) {
      return new Response(null, { status: 204 })
    }
    if (m.user.id !== w.me?.id && !w.isOwner) {
      return json(403, { code: 'not_allowed', message: 'このメッセージを削除できません。' })
    }
    w.lastChange += 1
    m.deleted = true
    m.body = ''
    m.change_seq = w.lastChange
    return new Response(null, { status: 204 })
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = '', queryText = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    w.calls.push({ method, url, path, body })
    const hit = w.overrides[`${method} ${url}`] ?? w.overrides[`${method} ${path}`]
    if (hit !== undefined) {
      // undefined を返したときは、決まりの答え（下）に任せる。
      const answer = await hit(body, init?.signal)
      if (answer !== undefined) {
        return answer
      }
    }
    const key = `${method} ${path}`
    if (key === 'GET /api/me') {
      return w.me === null ? json(401, { code: 'unauthenticated', message: 'ログインしてください' }) : json(200, { user: w.me })
    }
    if (key === 'POST /api/login') {
      const person = people[(body as { login_id: string }).login_id]
      if (person === undefined) {
        return json(401, { code: 'invalid_credentials', message: 'x' })
      }
      w.me = person
      return json(200, { user: person })
    }
    if (key === 'POST /api/logout') {
      w.me = null
      return new Response(null, { status: 204 })
    }
    if (key === 'GET /api/workspaces') {
      return json(200, { workspaces: [team] })
    }
    if (key === 'GET /api/workspaces/3') {
      return json(200, { workspace: team, conversations: w.channels, is_owner: w.isOwner })
    }
    if (key === 'GET /api/workspaces/3/members') {
      return json(200, { members: [] })
    }
    const m = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages(?:\/(\d+)(?:\/(edit|delete))?)?$/.exec(path)
    if (m !== null) {
      const cid = Number(m[1])
      if (w.deletedChannels.has(cid)) {
        return gone410(body)
      }
      if (cid !== w.cid) {
        return json(200, { messages: [], has_older: false, has_newer: false, last_change: 0 })
      }
      return msgRoute(method, m[2] === undefined ? null : Number(m[2]), m[3], new URLSearchParams(queryText), body)
    }
    throw new Error(`決めていない呼び出し: ${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return w
}

// ---- 画面を触る手伝い ----

export function messageList() {
  return screen.getByRole('list', { name: 'メッセージの一覧' })
}

// 一覧の中の、メッセージ 1 つ分の行（時刻を含むもの）。日付の線・薄いメッセージは含まれない。
export function rows(): HTMLElement[] {
  return within(messageList())
    .getAllByRole('listitem')
    .filter((li) => li.querySelector('time') !== null)
}

// 行に出ている「本文（番号）」の番号を、上から順に（編集中の行は、本文が入力欄の中なので数えない）。
export function seqsShown(): number[] {
  return rows()
    .map((li) => /本文(\d+)/.exec(li.textContent ?? '')?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
}

export async function expectSeqs(expected: number[]) {
  await waitFor(() => expect(seqsShown()).toEqual(expected))
}

// 本文がその文字の行。
export function rowWith(text: string): HTMLElement {
  // 「本文5」が「本文50」に当たらないように、数字が続くものは別とする。
  const found = rows().find((li) => {
    const t = li.textContent ?? ''
    const i = t.indexOf(text)
    return i >= 0 && !/\d/.test(t.charAt(i + text.length))
  })
  if (found === undefined) {
    throw new Error(`「${text}」の行がない`)
  }
  return found
}

export async function findRowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => rowWith(text))
}

// 行の操作（マウスを乗せると出る）。
export async function actionButton(user: User, row: HTMLElement, name: string): Promise<HTMLElement> {
  await user.hover(row)
  const dots = row.querySelector<HTMLElement>('.row-dots')
  if (dots !== null) {
    // 指の画面・スマホの幅では、操作は行の「…」のメニューの中にある（画面設計書 4.10）。
    await user.click(dots)
    return screen.findByRole('menuitem', { name })
  }
  return within(row).findByRole('button', { name })
}

// 行の「編集」を押して、出てきた入力欄を返す。
export async function startEdit(user: User, row: HTMLElement): Promise<HTMLTextAreaElement | HTMLInputElement> {
  await user.click(await actionButton(user, row, '編集'))
  return (await within(row).findByRole('textbox')) as HTMLTextAreaElement | HTMLInputElement
}

// 編集の入力欄の文を、まるごと入れ替える。
export async function replaceText(user: User, box: HTMLElement, text: string) {
  await user.clear(box)
  await user.type(box, text)
}

export function saveButton(row: HTMLElement) {
  return within(row).getByRole('button', { name: '保存' })
}

// ぶつかりの案内が出ている間の「保存」は、置き換えの確かめの窓を通す（L-203 の Q-1059）。
export async function acceptReplace(user: User) {
  await user.click(within(await screen.findByRole('alertdialog', { name: 'ほかの画面の文を置き換えますか？' })).getByRole('button', { name: '置き換える' }))
}

export async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

// 編集の欄が開いている行（入力欄を持っている行）。
// 編集の欄（書き換えられる入力）。ほかで直されたときに出す「今の本文」（書き換えられない入力）は数えない。
export function editBoxOf(li: HTMLElement): HTMLTextAreaElement | HTMLInputElement | undefined {
  return within(li)
    .queryAllByRole('textbox')
    .find((el) => !el.hasAttribute('readonly') && !el.hasAttribute('disabled')) as HTMLTextAreaElement | HTMLInputElement | undefined
}

export function editingRow(): HTMLElement | undefined {
  return rows().find((li) => editBoxOf(li) !== undefined)
}

export async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

// ---- 線（WebSocket） ----

export async function connect() {
  // 開き直した時は、前の画面の閉じた線が残っている。新しい線ができるまで待つ（待たないと、どちらの線に送るかが、機械の速さで変わる）。
  await waitFor(() => expect(lineAlive()).toBe(true))
  act(() => {
    lastSocket().serverHello()
  })
}

export function push(data: unknown) {
  act(() => {
    lastSocket().serverSend(data)
  })
}

export const changedNotice = (change: number, conversationId = 7, workspaceId = 3) => ({
  type: 'message_changed',
  workspace_id: workspaceId,
  conversation_id: conversationId,
  change,
})

// 開いた画面が、changed_after を聞く回数。
export const CHANGED = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?changed_after=/
export const EDIT = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/edit/
export const DELETE = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/delete/

// 画面の幅が狭い（768px より小さい）ことにする。
export function stubNarrowScreen() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.split(', ').includes('(max-width: 767px)'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

// 送れなかった・断られた文言（設計書のまま）。
export const T = {
  CONFLICT: 'ほかの画面で、この文に直されています。このまま保存すると、置き換わります。',
  DELETED_NOTICE: 'このメッセージは削除されました。書きかけがありました。文が要るときは、コピーしてください。',
  SAVE_FAILED: '保存できませんでした。少ししてから、もう一度試してください。',
  DELETE_FAILED: 'メッセージを削除できませんでした。少ししてから、もう一度試してください。',
  DELETE_NETWORK: 'メッセージを削除できませんでした。通信を確かめて、もう一度試してください。',
  NOT_ALLOWED_EDIT: 'このメッセージは直せません。',
  NOT_ALLOWED_DELETE: 'メッセージを削除できませんでした。このメッセージを削除できません。',
  BUSY_EDIT: '編集中の文があります。保存するかキャンセルしてから、ほかのメッセージを直してください。',
  CONFIRM_HEADING: 'メッセージを削除しますか？',
  CONFIRM_TEXT: '元に戻せません。',
  NOT_LOADED: '編集中の文がありますが、メッセージを読み込めませんでした。',
  EDITED: '（編集済み）',
}

// 読み取り専用の入力で、その文が入っているもの（知らせの枠の中の文・ほかで直された今の本文）。
export function readonlyBoxWith(text: string): HTMLElement | undefined {
  return screen
    .queryAllByRole('textbox')
    .find((el) => (el as HTMLInputElement | HTMLTextAreaElement).value === text && (el.hasAttribute('readonly') || el.hasAttribute('disabled')))
}
