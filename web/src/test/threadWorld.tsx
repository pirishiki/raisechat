/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, screen, waitFor, within } from '@testing-library/react'
import type userEvent from '@testing-library/user-event'
import { expect, vi } from 'vitest'
import { at, ch, type Ch, type Handler } from './editWorld.tsx'
import { json, taro } from './helpers.tsx'

// 「かたまり 8：スレッド（返信）」の画面のテストが使う、偽物のサーバーと、画面を触る手伝い。
// 設計書（features.md の F-14・F-13・F-11・2.1、screen-design.md の S-05）と、約束の形（thread-contract.md）のとおりに動く。
// 作った側のプログラムは見ていない。editWorld.tsx は変えず、同じ作りで返信（parent_id）の分を足したもの。
//
// 偽物のサーバーが決まりどおりにすること：
//   - 返信は、本流（GET .../messages）に入らない。本流の取り直し・古い分の読み込みにも出ない。
//   - 返信を送る・消すと、返信と親の change_seq を、同じ進めた last_change にする。返信を直しても、親は変わらない。
//   - 返信の数（reply_count）・最後の返信の時刻（last_reply_at）は、消されていない返信から、読むたびに数える（Q-113）。
//   - 消された親：消されていない返信が 1 つ以上あれば本流に出る（deleted=true・本文は空）。0 件なら本流に出ない。
//   - 返信を送るときの断り：parent_not_found（404）・parent_is_reply（422）・parent_deleted（409）。
//   - 同じ合言葉の 2 回目：会話・本文・返信先が同じなら前のメッセージ（200）。返信先だけ違っても 409 client_key_mismatch（Q-122）。
//   - 返信の知らせは message_changed だけ（message は送らない）。送るのは、テストが push(changedNotice(...)) で「サーバー役」をする。

export type User = ReturnType<typeof userEvent.setup>

export const taroUser = { id: 1, display_name: '山田 太郎' }
export const jiroUser = { id: 2, display_name: '鈴木 次郎' }
export const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
export const team = { id: 3, name: '開発チーム' }

export type TMsg = {
  id: number
  seq: number
  user: { id: number; display_name: string }
  body: string
  created_at: string
  client_key?: string
  edited_at: string | null
  change_seq: number
  deleted: boolean
  // ここから、かたまり 8 で足された項目。
  parent_id: number | null
  reply_count: number
  last_reply_at: string | null
}

// 本流のメッセージ（番号 seq。本文は「本文（seq）」、書いた人は太郎）。reply_count・last_reply_at は、サーバーが読むたびに数えるので、ここでは入れない。
export function tmk(seq: number, opts: Partial<TMsg> & { time?: string } = {}): TMsg {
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
    parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    ...rest,
  }
}

export function trange(from: number, to: number): TMsg[] {
  const out: TMsg[] = []
  for (let seq = from; seq <= to; seq++) {
    out.push(tmk(seq))
  }
  return out
}

// 親 parentId への返信。id は 1000 から（本流の番号とぶつからない）。本文は「返信（id）」、書いた人は次郎（太郎の返信が要るときは user で）。
// 返信の seq は、そのスレッドの中で 1・2・3…（本流の通し番号とは別。本流の通し番号に穴をあけない）。
export function rep(id: number, parentId: number, opts: Partial<TMsg> & { time?: string } = {}): TMsg {
  const { time, ...rest } = opts
  return {
    id,
    seq: id - 1000,
    user: jiroUser,
    body: `返信${id}`,
    created_at: time ?? at(id - 1000 + 500),
    edited_at: null,
    change_seq: 0,
    deleted: false,
    parent_id: parentId,
    reply_count: 0,
    last_reply_at: null,
    ...rest,
  }
}

export type Call = { method: string; url: string; path: string; body: unknown }

export type ThreadWorld = ReturnType<typeof makeThreadWorld>

export const POST_MSGS = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/
export const REPLIES = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/replies/
export const EDIT = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/edit/
export const DELETE = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/delete/
export const CHANGED = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?changed_after=/
export const MAIN_LIST = /^GET \/api\/workspaces\/3\/conversations\/7\/messages(\?(before|after)=\d+)?$/

// 偽物のサーバー（と、その中身）を作って、fetch に入れる。cid の会話だけが、メッセージを持つ。ほかの会話は 0 件。
// legacy：サーバーの返事に、かたまり 8 の 3 つの項目（parent_id・reply_count・last_reply_at）を付けない（かたまり 8 より前の形）。
export function makeThreadWorld(
  opts: {
    messages?: TMsg[]
    cid?: number
    isOwner?: boolean
    channels?: Ch[]
    me?: typeof taro | null
    legacy?: boolean
    // DM（ワークスペースの返事の dms に入る。会話の番号を channels と重ねない）。
    dms?: { id: number; partner: { id: number; login_id: string; display_name: string; active: boolean } }[]
  } = {},
) {
  const w = {
    cid: opts.cid ?? 7,
    msgs: (opts.messages ?? []).map((m) => ({ ...m })),
    lastChange: Math.max(0, ...(opts.messages ?? []).map((m) => m.change_seq)),
    nextReplyId: 2000,
    isOwner: opts.isOwner ?? false,
    channels: opts.channels ?? [ch(7, 'general', { general: true }), ch(8, 'random')],
    deletedChannels: new Set<number>(),
    me: opts.me === undefined ? (taro as typeof taro | null) : opts.me,
    calls: [] as Call[],
    overrides: {} as Record<string, Handler>,
    now: () => new Date(Date.parse(at(0)) + 24 * 60 * 60_000).toISOString(),

    find(id: number) {
      return w.msgs.find((m) => m.id === id)
    },
    liveReplies(parentId: number) {
      return w.msgs.filter((m) => m.parent_id === parentId && !m.deleted).sort((a, b) => a.seq - b.seq)
    },
    // ほかの人（次郎）が返信した。親の change_seq も進む。返した返信を返す。
    replyExt(parentId: number, body: string, who: { id: number; display_name: string } = jiroUser, time?: string): TMsg {
      const parent = w.find(parentId)
      if (parent === undefined) {
        throw new Error(`親 ${parentId} がない`)
      }
      w.lastChange += 1
      const seq = Math.max(0, ...w.msgs.filter((m) => m.parent_id === parentId).map((m) => m.seq)) + 1
      const id = w.nextReplyId++
      const r = rep(id, parentId, { body, user: who, seq, time: time ?? at(seq + 600), change_seq: w.lastChange })
      w.msgs.push(r)
      parent.change_seq = w.lastChange
      return { ...r }
    },
    // 別のタブ・別の人が直した。返信を直しても、親の change_seq は変わらない。
    editExt(id: number, body: string): TMsg {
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
    // 別のタブ・別の人が消した。返信を消すと、返信と親の change_seq が、同じ進めた番号になる。
    deleteExt(id: number): void {
      const m = w.find(id)
      if (m === undefined) {
        throw new Error(`メッセージ ${id} がない`)
      }
      w.lastChange += 1
      m.deleted = true
      m.body = ''
      m.change_seq = w.lastChange
      if (m.parent_id !== null) {
        const parent = w.find(m.parent_id)
        if (parent !== undefined) {
          parent.change_seq = w.lastChange
        }
      }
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
    // 受けた送信（POST messages）の本文・合言葉・返信先。
    posts(): { body: string; client_key: string; parent_id?: number | null }[] {
      return w.callsTo(POST_MSGS).map((c) => c.body as { body: string; client_key: string; parent_id?: number | null })
    },
  }

  const people: Record<string, typeof taro> = { taro, jiro: jiro as unknown as typeof taro }

  // サーバーが返す形：返信の数・最後の返信の時刻は、読むたびに、消されていない返信から数える。
  function out(m: TMsg): Record<string, unknown> {
    const live = m.parent_id === null ? w.liveReplies(m.id) : []
    const last = live.map((r) => r.created_at).sort().at(-1) ?? null
    const full = { ...m, user: { ...m.user }, reply_count: live.length, last_reply_at: last }
    if (opts.legacy === true) {
      const { parent_id: _p, reply_count: _c, last_reply_at: _l, ...old } = full
      return old
    }
    return full
  }

  // 本流に出すか：返信は出さない。消されたものは、消されていない返信があるときだけ出す。
  function inMainline(m: TMsg): boolean {
    if (m.parent_id !== null) {
      return false
    }
    return !m.deleted || w.liveReplies(m.id).length > 0
  }

  function rejectReply(parent: TMsg | undefined): Response | null {
    if (parent === undefined) {
      return json(404, { code: 'parent_not_found', message: '返信先のメッセージが見つかりません。送れませんでした。' })
    }
    if (parent.parent_id !== null) {
      return json(422, { code: 'parent_is_reply', message: 'このメッセージには返信できません。送れませんでした。' })
    }
    if (parent.deleted && w.liveReplies(parent.id).length === 0) {
      return json(409, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。送れませんでした。' })
    }
    return null
  }

  function post(body: unknown): Response {
    const b = body as { body: string; client_key: string; parent_id?: number | null }
    const text = b.body.trim()
    if (text === '') {
      return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージを入力してください' } })
    }
    if (text.length > 4000) {
      return json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } })
    }
    const parentId = b.parent_id ?? null
    const same = w.msgs.find((m) => m.client_key === b.client_key)
    if (same !== undefined) {
      // 同じ合言葉：本文・返信先が同じなら前のメッセージ。返信先だけ違っても断る（Q-122）。
      if (same.body !== text && !same.deleted) {
        return json(409, { code: 'client_key_mismatch', message: '合言葉が合いません' })
      }
      if (same.parent_id !== parentId) {
        return json(409, { code: 'client_key_mismatch', message: '合言葉が合いません' })
      }
      return json(200, { message: out(same) })
    }
    if (parentId === null) {
      const seq = Math.max(0, ...w.msgs.filter((m) => m.parent_id === null).map((m) => m.seq)) + 1
      const m = tmk(seq, { body: text, client_key: b.client_key, time: at(seq * 10) })
      w.msgs.push(m)
      return json(201, { message: out(m) })
    }
    const parent = w.find(parentId)
    const rejected = rejectReply(parent)
    if (rejected !== null) {
      return rejected
    }
    // 返信が入る：返信と親の change_seq が、同じ進めた番号になる。
    w.lastChange += 1
    const seq = Math.max(0, ...w.msgs.filter((m) => m.parent_id === parentId).map((m) => m.seq)) + 1
    const id = w.nextReplyId++
    const r = rep(id, parentId, { body: text, user: w.me ?? taroUser, seq, time: at(seq + 700), client_key: b.client_key, change_seq: w.lastChange })
    w.msgs.push(r)
    ;(parent as TMsg).change_seq = w.lastChange
    return json(201, { message: out(r) })
  }

  function repliesRoute(parentId: number, query: URLSearchParams): Response {
    const parent = w.find(parentId)
    if (parent === undefined || parent.parent_id !== null) {
      return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
    }
    const live = w.liveReplies(parentId)
    const before = query.get('before')
    const after = query.get('after')
    let page: TMsg[]
    let hasOlder = false
    let hasNewer = false
    if (after !== null) {
      const rest = live.filter((m) => m.seq > Number(after))
      page = rest.slice(0, 50)
      hasNewer = rest.length > 50
    } else {
      const pool = before === null ? live : live.filter((m) => m.seq < Number(before))
      page = pool.slice(-50)
      hasOlder = pool.length > page.length
    }
    return json(200, { parent: out(parent), messages: page.map(out), has_older: hasOlder, has_newer: hasNewer, last_change: w.lastChange })
  }

  function msgRoute(method: string, mid: number | null, action: string | undefined, query: URLSearchParams, body: unknown): Response {
    const ms = w.msgs
    if (mid === null) {
      if (method === 'POST') {
        return post(body)
      }
      const alive = ms.filter(inMainline).sort((a, b) => a.seq - b.seq)
      const changedAfter = query.get('changed_after')
      if (changedAfter !== null) {
        // 変わったもの（返信もふくむ。消された親は reply_count つきで入る）を、変わった番号の順に。
        const all = ms.filter((m) => m.change_seq > Number(changedAfter)).sort((a, b) => a.change_seq - b.change_seq)
        const part = all.slice(0, 50)
        const hasMore = all.length > part.length
        const last = hasMore ? (part[part.length - 1] as TMsg).change_seq : w.lastChange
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
      return json(200, { messages: part.map(out), has_older: pool.length > part.length, has_newer: false, last_change: w.lastChange })
    }
    const m = w.find(mid)
    if (action === 'replies') {
      return repliesRoute(mid, query)
    }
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
      if (m.body === text) {
        return json(200, { message: out(m), changed: false })
      }
      if (b.base !== m.change_seq) {
        return json(409, { code: 'edit_conflict', message: 'ほかの画面で直されています', current: out(m) })
      }
      // 返信を直しても、親の change_seq は変えない。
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
    w.deleteExt(mid)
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
      return json(200, { workspace: team, conversations: w.channels, is_owner: w.isOwner, ...(opts.dms !== undefined ? { dms: opts.dms } : {}) })
    }
    if (key === 'GET /api/workspaces/3/members') {
      return json(200, { members: [] })
    }
    const m = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages(?:\/(\d+)(?:\/(edit|delete|replies))?)?$/.exec(path)
    if (m !== null) {
      const cid = Number(m[1])
      if (w.deletedChannels.has(cid)) {
        return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
      }
      if (cid !== w.cid) {
        // ほかの会話にあるメッセージのスレッドは、見つからない（親がほかの会話のメッセージ）。
        if (m[3] === 'replies') {
          return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
        }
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

export function noticeOf(w: ThreadWorld) {
  return { type: 'message_changed', workspace_id: 3, conversation_id: w.cid, change: w.lastChange }
}

// スレッドの列を探す。「スレッド」の見出しから上へたどり、会話の列（メッセージの入力欄・左の一覧の「ログアウト」）を含む手前の入れ物まで。
// 入れ物の役割・名前は設計書にないので、見出しを手がかりにする（読み上げの名前は「スレッド」の見出しだけ決まっている）。
export function queryThreadColumn(): HTMLElement | null {
  const heading = screen.queryByRole('heading', { name: 'スレッド' })
  if (heading === null) {
    return null
  }
  let el: HTMLElement = heading
  for (;;) {
    const parent = el.parentElement
    if (parent === null || parent === document.body) {
      return el
    }
    // 隠れているものも数える（スマホの幅では、会話の列と一覧の列が隠れたまま残る。画面設計書 4.1）。
    const hasMainBox = within(parent).queryByRole('textbox', { name: 'メッセージ', hidden: true }) !== null
    const hasShell = within(parent).queryByRole('button', { name: 'ログアウト', hidden: true }) !== null
    if (hasMainBox || hasShell) {
      return el
    }
    el = parent
  }
}

export function threadColumn(): HTMLElement {
  const col = queryThreadColumn()
  if (col === null) {
    throw new Error('スレッドの列が開いていない')
  }
  return col
}

export async function findThreadColumn(): Promise<HTMLElement> {
  await screen.findByRole('heading', { name: 'スレッド' })
  return threadColumn()
}

// 会話の列（本流）の、メッセージ 1 つ分の行。スレッドの列の中のものは入れない。
// 「消されたが返信が残っている親」は時刻を出さないので、時刻の有無では選ばず、「メッセージの一覧」の中の行を全部見る。
export function mainItems(): HTMLElement[] {
  const col = queryThreadColumn()
  const lists = screen.getAllByRole('list', { name: 'メッセージの一覧' }).filter((l) => col === null || !col.contains(l))
  return lists.flatMap((l) => within(l).getAllByRole('listitem'))
}

// 本文がその文字の本流の行（一番内側の行）。
export function mainRowWith(text: string): HTMLElement {
  const hits = mainItems().filter((li) => {
    const t = li.textContent ?? ''
    const i = t.indexOf(text)
    return i >= 0 && !/\d/.test(t.charAt(i + text.length))
  })
  const inner = hits.filter((li) => !hits.some((o) => o !== li && li.contains(o)))
  const found = inner[0]
  if (found === undefined) {
    throw new Error(`本流に「${text}」の行がない`)
  }
  return found
}

export async function findMainRowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => mainRowWith(text))
}

// 本流の、時刻のある行（普通のメッセージ）の本文の番号を、上から順に。
export function mainSeqs(): number[] {
  return mainItems()
    .filter((li) => li.querySelector('time') !== null)
    .map((li) => /本文(\d+)/.exec(li.textContent ?? '')?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
}

// スレッドの列の中の、返信の行（時刻のあるもの。薄いメッセージ・日付の線は入らない）。
export function replyRows(): HTMLElement[] {
  return within(threadColumn())
    .queryAllByRole('listitem')
    .filter((li) => li.querySelector('time') !== null)
}

// 返信の本文が「返信（番号）」の行だけを、上から順に（親・日付の線・薄いメッセージは入れない）。
export function replyBodies(): string[] {
  return replyRows()
    .map((li) => /返信\d+/.exec(li.textContent ?? '')?.[0] ?? '')
    .filter((b) => b !== '')
}

// 返事を待たせる門。open() を呼ぶまで、偽物のサーバーの返事を止める（止めたあとは、決まりの答えに任せる）。
export function gate() {
  let open: () => void = () => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  const handler: Handler = async () => {
    await wait
    return undefined
  }
  return { handler, open: () => open() }
}

export async function expectReplies(expected: string[]) {
  await waitFor(() => expect(replyBodies()).toEqual(expected))
}

export function replyRowWith(text: string): HTMLElement {
  const found = replyRows().find((li) => (li.textContent ?? '').includes(text))
  if (found === undefined) {
    throw new Error(`スレッドの列に「${text}」の返信の行がない`)
  }
  return found
}

export async function findReplyRowWith(text: string): Promise<HTMLElement> {
  return waitFor(() => replyRowWith(text))
}

// 行の操作（マウスを乗せると出る）。
export async function actionButton(user: User, row: HTMLElement, name: string | RegExp): Promise<HTMLElement> {
  await user.hover(row)
  const dots = row.querySelector<HTMLElement>('.row-dots')
  if (dots !== null) {
    // 指の画面・スマホの幅では、操作は行の「…」のメニューの中にある（画面設計書 4.10）。
    await user.click(dots)
    return screen.findByRole('menuitem', { name })
  }
  return within(row).findByRole('button', { name })
}

// 本流の行の「スレッドで返信」を押して、スレッドの列が開くのを待つ。押したボタンを返す。
export async function openThread(user: User, row: HTMLElement): Promise<HTMLElement> {
  const button = await actionButton(user, row, 'スレッドで返信')
  await user.click(button)
  await screen.findByRole('heading', { name: 'スレッド' })
  return button
}

// 本流の行の「返信 〇〇 件」を押して、スレッドの列が開くのを待つ。
export async function openThreadByCount(user: User, row: HTMLElement, n: number): Promise<HTMLElement> {
  const button = within(row).getByRole('button', { name: new RegExp(`^返信 ${n} 件`) })
  await user.click(button)
  await screen.findByRole('heading', { name: 'スレッド' })
  return button
}

export function replyBox(): HTMLElement {
  return within(threadColumn()).getByRole('textbox', { name: '返信' })
}

export async function findReplyBox(): Promise<HTMLElement> {
  const col = await findThreadColumn()
  return within(col).findByRole('textbox', { name: '返信' })
}

export function replySendButton(): HTMLElement {
  return within(threadColumn()).getByRole('button', { name: '送信' })
}

export async function typeReply(user: User, text: string): Promise<HTMLElement> {
  const box = await findReplyBox()
  await user.type(box, text)
  return box
}

// 返信を入れて「送信」を押す。
export async function sendReply(user: User, text: string): Promise<HTMLElement> {
  const box = await typeReply(user, text)
  await user.click(replySendButton())
  return box
}

// スレッドを閉じるボタン。スマホの幅では「閉じる」を隠し、代わりに「←」（読み上げは「会話へ戻る」）を出す（画面設計書 4.2）。
export function closeButton(): HTMLElement {
  const col = threadColumn()
  return within(col).queryByRole('button', { name: 'スレッドを閉じる' }) ?? within(col).getByRole('button', { name: '会話へ戻る' })
}

// 本流の入力欄。
export async function findMainBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

export const THIN_NAME = /^(送信中のメッセージ|送れなかったメッセージ)$/

export function thinInThread(): HTMLElement {
  return within(threadColumn()).getByRole('listitem', { name: THIN_NAME })
}

export function queryThinInThread(): HTMLElement | null {
  return within(threadColumn()).queryByRole('listitem', { name: THIN_NAME })
}

// 読み取り専用の入力で、その文が入っているもの（知らせの枠の中の文）。
export function readonlyBoxWith(text: string): HTMLElement | undefined {
  return screen
    .queryAllByRole('textbox')
    .find((el) => (el as HTMLInputElement | HTMLTextAreaElement).value === text && (el.hasAttribute('readonly') || el.hasAttribute('disabled')))
}

export async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

// 今日の日付を決める（最後の返信の時刻の「今日」「ほかの日」「ほかの年」を決めるため）。Date だけを偽物にする。
export function setToday(year: number, month: number, day: number, hour = 12): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(year, month - 1, day, hour, 0))
}

// 設計書のままの文。
export const T = {
  THREAD: 'スレッド',
  CLOSE: 'スレッドを閉じる',
  REPLY_BOX: '返信',
  REPLY_PLACEHOLDER: '返信を書く',
  PARENT_DELETED: 'このメッセージは削除されました',
  PARENT_DELETED_DOT: 'このメッセージは削除されました。',
  NOT_FOUND: 'このメッセージは見つかりません。',
  LOAD_FAILED: 'スレッドを読み込めませんでした。',
  RETRY: 'もう一度試す',
  DELETED_NOTICE: 'このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。',
  OLDER: 'さらに古いメッセージを読み込む',
  SENDING: '送っています…',
  FAILED: '送れませんでした',
  FAILED_NOTICE: '送れなかったメッセージがあります。「もう一度送る」か「取り消す」を選ぶと、次のメッセージを書けます。',
  MISMATCH: '送れませんでした。もう一度送ってください。',
  EDITED: '（編集済み）',
  // サーバーの断りの文（thread-contract.md）。
  PARENT_NOT_FOUND_MSG: '返信先のメッセージが見つかりません。送れませんでした。',
  PARENT_IS_REPLY_MSG: 'このメッセージには返信できません。送れませんでした。',
  PARENT_DELETED_MSG: '返信先のメッセージは削除されました。送れませんでした。',
}
