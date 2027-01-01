/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, vi } from 'vitest'
import { afterEach, beforeEach } from 'vitest'
import { ch, type Ch, type Handler } from './editWorld.tsx'
import { currentLocation, json, renderApp, taro } from './helpers.tsx'
import { jumpTo, pressBack, pressForward } from './LocationProbe.tsx'
import { installWatch, removeWatch } from './unreadWorld.tsx'
import { nextOpenOrder } from '../lib/sentJumps.ts'
import { jiroUser, makeThreadWorld, rep, threadColumn, tmk, trange, type TMsg } from './threadWorld.tsx'

// 「かたまり 16 画面①：検索の結果から、会話の途中へ移る」のテスト（jump.*.test.tsx）が使う、偽物のサーバーと、画面を触る手伝い。
// 設計書（features.md の F-19「途中を出している会話の列の細かいところ」・F-11・F-14・F-41・2.1、screen-design.md の S-05、
// requirements.md の Q-214・Q-219・Q-235・Q-239〜Q-243）と、約束の形（jump-test-contract.md）のとおりに動く。
// 作った側のプログラムは見ていない。threadWorld.tsx は変えず、その上に「まわりを読む（?around=）」を足したもの。
//
// 偽物のサーバーが決まりどおりにすること：
//   - 本流の ?around=N：通し番号が N より小さいもの最大 25 件と、N 以上のもの最大 25 件（出す行だけ数える。N が消えて出ないときは次から 25 件）。
//     古い順。has_older・has_newer・last_change・last_seq を付ける。入っている会話なら read_seq、DM なら dm_partner も付ける。
//   - スレッドの ?around=R：返信の通し番号で同じ形（parent も付ける）。
//   - ?after=・?before=・?changed_after=・何も付けない読み込み：threadWorld と同じ（50 件ずつ）。last_seq・read_seq・dm_partner も付ける。
//   - around と before・after・changed_after を一緒に付けたら 400。
//   - 既読（POST …/read）：送られた番号を覚えて 204。GET /api/unread：未読なし。
//   - 返事を遅らせる・失敗させるのは、when（返事を決める）と hold（返事を作ってから、合図まで止める）。

export const jumpTeam = { id: 3, name: '開発チーム' }

export type JumpCall = { method: string; url: string; path: string; body: unknown }

export type JumpWorld = ReturnType<typeof makeJumpWorld>

// いちばん新しく作った世界（notFoundForever が使う）。
let world: { when(pattern: RegExp, handler: Handler): void } | null = null

type Rule = { pattern: RegExp; handler: Handler; times: number }

export const MAIN_URL = '/api/workspaces/3/conversations/7/messages'

export type JumpOptions = {
  // 本流に 1〜count の番号のメッセージを入れる（本文は「本文（番号）」、書いた人は太郎）。
  count?: number
  // 細かく決めたいときは、メッセージそのものを渡す。
  messages?: TMsg[]
  cid?: number
  channels?: Ch[]
  // 入っている会話で返す「どこまで読んだか」。決めないときは付けない。
  readSeq?: number
  // DM の会話にする（cid の会話が、この相手との DM）。
  dm?: { active?: boolean; hidden?: boolean }
  me?: typeof taro | null
  isOwner?: boolean
  // 本物のサーバーと同じに、通し番号を会話で 1 つにする：last_seq は返信もふくむ一番新しい番号で、スレッドの読みにも付ける。
  // 返信の seq を、本流と重ならない番号で渡すテストだけが使う（ほかのテストの返信は、スレッドごとの 1・2・3…）。
  oneSeq?: boolean
}

export const partner = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }

export function makeJumpWorld(opts: JumpOptions = {}) {
  // 既定では、ほかの人（次郎）が書いたもの（自分の発言は、未読に数えないため）。
  const messages = opts.messages ?? trange(1, opts.count ?? 0).map((m) => ({ ...m, user: jiroUser }))
  const cid = opts.cid ?? 7
  const channels = opts.dm !== undefined ? [ch(7, 'general', { general: true }), ch(8, 'random')] : opts.channels
  const base = makeThreadWorld({ messages, cid, channels, me: opts.me, isOwner: opts.isOwner })
  // threadWorld が入れた fetch（返信・編集・削除・送信・ログインなどは、これに任せる）。
  const inner = globalThis.fetch

  const w = {
    base,
    cid,
    readSeq: opts.readSeq as number | undefined,
    calls: [] as JumpCall[],
    rules: [] as Rule[],
    reads: [] as { conv: number; seq: number }[],
    // 本流の URL の「?」以降（around= など）の呼び出しだけ、呼ばれた順に。
    queries(): string[] {
      return w.calls.filter((c) => c.method === 'GET' && c.path === MAIN_URL).map((c) => c.url.split('?')[1] ?? '')
    },
    // ?around= の呼び出しの数（本流）。
    aroundCount(): number {
      return w.queries().filter((q) => q.startsWith('around=')).length
    },
    afterCount(): number {
      return w.queries().filter((q) => q.startsWith('after=')).length
    },
    // 何も付けない読み込み（新しい 50 件）の数。
    latestCount(): number {
      return w.queries().filter((q) => q === '').length
    },
    changedCount(): number {
      return w.queries().filter((q) => q.startsWith('changed_after=')).length
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    replyQueries(parent: number): string[] {
      return w.calls
        .filter((c) => c.method === 'GET' && c.path === `${MAIN_URL}/${parent}/replies`)
        .map((c) => c.url.split('?')[1] ?? '')
    },
    // 送られた既読の番号（送られた順）。
    readSeqs(conv = cid): number[] {
      return w.reads.filter((r) => r.conv === conv).map((r) => r.seq)
    },
    // 返事を決める。handler が undefined を返したら、決まりの答えに任せる。times 回で外れる（既定は何回でも）。
    when(pattern: RegExp, handler: Handler, times = Number.POSITIVE_INFINITY): void {
      w.rules.push({ pattern, handler, times })
    },
    // 次の times 回の呼び出しは、決まりの返事を「呼ばれた瞬間の中身」で作っておき、open() が呼ばれるまで返さない。
    hold(pattern: RegExp, times = 1) {
      let open: () => void = () => {}
      const wait = new Promise<void>((resolve) => {
        open = resolve
      })
      const held: { count: number } = { count: 0 }
      w.when(
        pattern,
        async (_body, signal) => {
          held.count += 1
          const snapshot = w.dispatchDefault(w.lastCall)
          await new Promise<void>((resolve, reject) => {
            void wait.then(resolve)
            signal?.addEventListener('abort', () => reject(new DOMException('やめました', 'AbortError')))
          })
          return snapshot
        },
        times,
      )
      return { open: () => open(), held }
    },
    lastCall: { method: 'GET', url: '', path: '', body: undefined } as JumpCall,
    // ---- 会話の中身を変える（「サーバー役」） ----
    // ほかの人（次郎）が、本流の最後に from〜to を足した。
    addNewer(from: number, to: number): void {
      for (let seq = from; seq <= to; seq++) {
        base.msgs.push(tmk(seq, { user: { id: 2, display_name: '鈴木 次郎' } }))
      }
    },
    topSeq(): number {
      return Math.max(0, ...base.msgs.filter((m) => m.parent_id === null || opts.oneSeq === true).map((m) => m.seq))
    },
    // 画面から呼ばれなかったことの確認用に、決まりの返事を作る（呼び出しは数えない）。
    dispatchDefault(call: JumpCall): Promise<Response> | Response {
      return handleDefault(call)
    },
  }

  function inMainline(m: TMsg): boolean {
    if (m.parent_id !== null) {
      return false
    }
    return !m.deleted || base.liveReplies(m.id).length > 0
  }

  // サーバーが返す形：返信の数・最後の返信の時刻は、読むたびに数える。
  function out(m: TMsg): Record<string, unknown> {
    const live = m.parent_id === null ? base.liveReplies(m.id) : []
    const last = live.map((r) => r.created_at).sort().at(-1) ?? null
    return { ...m, user: { ...m.user }, reply_count: live.length, last_reply_at: last }
  }

  function extras(isMain: boolean, joined: boolean, withOpenInfo: boolean): Record<string, unknown> {
    const o: Record<string, unknown> = { last_change: base.lastChange }
    if (isMain || opts.oneSeq === true) {
      o.last_seq = w.topSeq()
    }
    if (withOpenInfo && joined && w.readSeq !== undefined) {
      o.read_seq = w.readSeq
    }
    if (withOpenInfo && opts.dm !== undefined) {
      o.dm_partner = { ...partner, active: opts.dm.active ?? true }
    }
    return o
  }

  function pageOf(pool: TMsg[], q: URLSearchParams, isMain: boolean, joined: boolean): Record<string, unknown> | Response {
    const around = q.get('around')
    const before = q.get('before')
    const after = q.get('after')
    if (around !== null && (before !== null || after !== null || q.get('changed_after') !== null)) {
      return json(400, { code: 'invalid_request', message: '入力を確かめてください' })
    }
    if (around !== null) {
      const n = Number(around)
      const lower = pool.filter((m) => m.seq < n)
      const upper = pool.filter((m) => m.seq >= n)
      const page = [...lower.slice(-25), ...upper.slice(0, 25)]
      return {
        messages: page.map(out),
        has_older: lower.length > 25,
        has_newer: upper.length > 25,
        ...extras(isMain, joined, true),
      }
    }
    if (after !== null) {
      const rest = pool.filter((m) => m.seq > Number(after))
      return { messages: rest.slice(0, 50).map(out), has_older: false, has_newer: rest.length > 50, ...extras(isMain, joined, false) }
    }
    const older = before === null ? pool : pool.filter((m) => m.seq < Number(before))
    const page = older.slice(-50)
    return {
      messages: page.map(out),
      has_older: older.length > page.length,
      has_newer: false,
      ...extras(isMain, joined, before === null),
    }
  }

  function isJoined(): boolean {
    const found = base.channels.find((c) => c.id === cid)
    return found === undefined ? true : found.joined
  }

  function handleDefault(call: JumpCall): Promise<Response> | Response {
    const [path = '', queryText = ''] = call.url.split('?')
    const q = new URLSearchParams(queryText)
    const key = `${call.method} ${path}`
    if (key === 'GET /api/unread') {
      return json(200, { workspaces: [] })
    }
    const read = /^\/api\/workspaces\/3\/conversations\/(\d+)\/read$/.exec(path)
    if (call.method === 'POST' && read !== null) {
      w.reads.push({ conv: Number(read[1]), seq: (call.body as { seq: number }).seq })
      return new Response(null, { status: 204 })
    }
    const join = /^\/api\/workspaces\/3\/conversations\/(\d+)\/join$/.exec(path)
    if (call.method === 'POST' && join !== null) {
      const target = base.channels.find((c) => c.id === Number(join[1]))
      if (target !== undefined) {
        target.joined = true
      }
      return new Response(null, { status: 204 })
    }
    if (key === 'GET /api/workspaces/3') {
      const dms = opts.dm !== undefined && opts.dm.hidden !== true ? [{ id: cid, partner: { ...partner, active: opts.dm.active ?? true } }] : []
      return json(200, { workspace: jumpTeam, conversations: base.channels, is_owner: base.isOwner, dms })
    }
    const m = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages(?:\/(\d+)\/(replies))?$/.exec(path)
    if (call.method === 'GET' && m !== null) {
      const conv = Number(m[1])
      if (base.deletedChannels.has(conv)) {
        return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
      }
      if (conv !== cid) {
        if (m[3] === 'replies') {
          return json(404, { code: 'not_found', message: '見つかりません' })
        }
        return json(200, { messages: [], has_older: false, has_newer: false, last_change: 0, last_seq: 0 })
      }
      if (m[3] === 'replies') {
        const parent = base.find(Number(m[2]))
        if (parent === undefined || parent.parent_id !== null) {
          return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
        }
        const live = base.liveReplies(parent.id)
        const page = pageOf(live, q, false, isJoined())
        return page instanceof Response ? page : json(200, { parent: out(parent), ...page })
      }
      if (q.get('changed_after') !== null) {
        if (q.get('around') !== null) {
          return json(400, { code: 'invalid_request', message: '入力を確かめてください' })
        }
        // 変わったもの（返信もふくむ）を、変わった番号の順に 50 件まで。
        const all = base.msgs.filter((x) => x.change_seq > Number(q.get('changed_after'))).sort((a, b) => a.change_seq - b.change_seq)
        const part = all.slice(0, 50)
        const hasMore = all.length > part.length
        const last = hasMore ? (part[part.length - 1] as TMsg).change_seq : base.lastChange
        return json(200, { messages: part.map(out), has_more: hasMore, last_change: last, last_seq: w.topSeq() })
      }
      const alive = base.msgs.filter(inMainline).sort((a, b) => a.seq - b.seq)
      const page = pageOf(alive, q, true, isJoined())
      return page instanceof Response ? page : json(200, page)
    }
    return undefined as unknown as Response
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const [path = ''] = url.split('?')
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    const call: JumpCall = { method, url, path, body }
    w.calls.push(call)
    w.lastCall = call
    // 返事を決めた規則（上から順。times が尽きたら外す）。
    for (const rule of w.rules) {
      if (rule.times > 0 && rule.pattern.test(`${method} ${url}`)) {
        rule.times -= 1
        const answer = await rule.handler(body, init?.signal)
        if (answer !== undefined) {
          return answer
        }
        break
      }
    }
    const own = await handleDefault(call)
    if (own !== undefined) {
      return own
    }
    // ログイン・送信・編集・削除などは threadWorld に任せる。
    return inner(input, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  world = w
  return w
}

// ---- 失敗の返事（whenの handler に渡す） ----

export const down: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
export const notFound404: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
// これから先の、この会話の読みを全部断る（一覧に載っていても読めない）。1 回だけの断りだと、一覧を読み直したあとの聞き直しで戻る（L-194）。
export const notFoundForever: Handler = (_body, signal) => {
  world?.when(/^GET \/api\/workspaces\/3\/conversations\/7\/messages/, notFound404)
  return notFound404(undefined, signal)
}
export const channelDeleted410: Handler = () => json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
export const unauthenticated401: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
export const userChanged409: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
export const forbidden403: Handler = () => json(403, { code: 'not_allowed', message: '読めません' })

// ---- 設計書のままの文 ----

export const J = {
  OLDER: 'さらに古いメッセージを読み込む',
  NEWER: 'さらに新しいメッセージを読み込む',
  LOADING: '読み込んでいます…',
  RETRY: 'もう一度試す',
  // 上の枠の文（前に「#〇〇 の」、後ろに理由が付く。L-203 の段 13）。
  NEWER_FAILED: /新しいメッセージを読み込めませんでした。/,
  LATEST: '最新のメッセージへ',
  LATEST_FAILED: /最新のメッセージを読み込めませんでした。/,
  NOT_FOUND: '探したメッセージは見つかりません。削除された可能性があります。',
  CLOSE: '閉じる',
  PARENT_DELETED: 'このメッセージは削除されました。',
  UNREACHABLE: 'サーバーに届きません。通信を確かめて、もう一度試してください。',
  EMPTY: 'まだメッセージがありません。最初のメッセージを送りましょう',
  UNREAD_LINE: 'ここから未読',
  JOIN: '参加する',
  CHANNEL_DELETED: 'このチャンネルは削除されました。',
  NOT_FOUND_CONV: 'この会話は見つかりません。',
  SENDING: '送っています…',
  FAILED: '送れませんでした',
}

// ---- 画面を触る手伝い ----

// 会話の列（本流）のメッセージの枠。
export function frame(): HTMLElement {
  return screen.getByRole('region', { name: '会話のメッセージ' })
}

export function queryFrame(): HTMLElement | null {
  return screen.queryByRole('region', { name: '会話のメッセージ' })
}

function threadOpen(): HTMLElement | null {
  return screen.queryByRole('heading', { name: 'スレッド' }) === null ? null : threadColumn()
}

// 本流に出ている行（data-msg-id）の番号を、上から順に。
export function mainIds(): number[] {
  const f = queryFrame()
  if (f === null) {
    return []
  }
  return Array.from(f.querySelectorAll('li[data-msg-id]')).map((li) => Number(li.getAttribute('data-msg-id')))
}

// スレッドの列の返信に出ている行の番号を、上から順に（親は入らない）。
export function replyIds(): number[] {
  const col = threadOpen()
  if (col === null) {
    return []
  }
  const list = within(col).queryByRole('list', { name: '返信の一覧' })
  if (list === null) {
    return []
  }
  return Array.from(list.querySelectorAll('li[data-msg-id]')).map((li) => Number(li.getAttribute('data-msg-id')))
}

export function mainRow(id: number): HTMLElement {
  const li = queryFrame()?.querySelector(`li[data-msg-id="${id}"]`)
  if (!(li instanceof HTMLElement)) {
    throw new Error(`本流に番号 ${id} の行がない`)
  }
  return li
}

export function queryMainRow(id: number): HTMLElement | null {
  const li = queryFrame()?.querySelector(`li[data-msg-id="${id}"]`)
  return li instanceof HTMLElement ? li : null
}

export function replyRow(id: number): HTMLElement {
  const col = threadColumn()
  const li = col.querySelector(`li[data-msg-id="${id}"]`)
  if (!(li instanceof HTMLElement)) {
    throw new Error(`スレッドの列に番号 ${id} の行がない`)
  }
  return li
}

// 本流の列にある、その名前のボタン（スレッドの列のものは入れない）。
export function mainButton(name: string | RegExp): HTMLElement {
  const col = threadOpen()
  const hits = screen.getAllByRole('button', { name }).filter((b) => col === null || !col.contains(b))
  if (hits.length !== 1) {
    throw new Error(`本流の「${String(name)}」のボタンが ${hits.length} 個`)
  }
  return hits[0] as HTMLElement
}

export function queryMainButton(name: string | RegExp): HTMLElement | null {
  const col = threadOpen()
  const hits = screen.queryAllByRole('button', { name }).filter((b) => col === null || !col.contains(b))
  return hits[0] ?? null
}

export function threadButton(name: string | RegExp): HTMLElement {
  return within(threadColumn()).getByRole('button', { name })
}

export function queryThreadButton(name: string | RegExp): HTMLElement | null {
  return within(threadColumn()).queryByRole('button', { name })
}

// 本流の列にある文（スレッドの列の中のものは入れない）。
export function queryMainText(text: string): HTMLElement | null {
  const col = threadOpen()
  const hits = screen.queryAllByText(text).filter((el) => col === null || !col.contains(el))
  return hits[0] ?? null
}

// 設計書の文を持つ、フォーカスを受けられる要素（tabIndex=-1）を探す。文そのものにフォーカスが来る（約束）。
export function queryNotFoundText(scope: HTMLElement | null = null): HTMLElement | null {
  const root = scope ?? document.body
  const hit = within(root).queryByText(J.NOT_FOUND)
  return hit
}

// 本流が開いて、N の行が出るのを待つ。
export async function waitMainRow(id: number): Promise<HTMLElement> {
  return waitFor(() => mainRow(id))
}

export async function waitReplyRow(id: number): Promise<HTMLElement> {
  return waitFor(() => replyRow(id))
}

export const highlighted = (el: HTMLElement | null): boolean => el?.getAttribute('data-highlight') === 'true'

// ---- スクロールの見張り（jsdom は配置がないので、決めた高さを答え、書かれた scrollTop を控える） ----

export type ScrollGuard = {
  // scrollIntoView が呼ばれた記録（呼ばれた行・引数）。
  intoView: { el: Element; arg: unknown }[]
  // scrollTop に書かれた値の記録。
  tops: { el: Element; value: number }[]
  // その行に、{ block: 'center' } で scrollIntoView が呼ばれたか。
  centered(el: Element): boolean
  // 画面が自分で動かしたつもりの scroll の出来事を、scrollIntoView のたびに出す（開いた直後の「自分で動かしたスクロール」をまねる）。
  autoScroll: boolean
  restore(): void
}

const protoOf = Element.prototype as unknown as Record<string, unknown>

// 会話の列の高さを、決めた値にする：scrollHeight = 5000・clientHeight = 500。枠は column-reverse（K0）なので、一番下は scrollTop = 0、上へ行くほど負（一番上は -4500）。
export const PANE = { scrollHeight: 5000, clientHeight: 500, bottom: 0, middle: -2250 }

export function guardScroll(): ScrollGuard {
  const intoView: ScrollGuard['intoView'] = []
  const tops: ScrollGuard['tops'] = []
  const saved = {
    scrollIntoView: protoOf.scrollIntoView,
    scrollTop: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop'),
    scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight'),
  }
  const store = new WeakMap<Element, number>()
  const guard: ScrollGuard = {
    intoView,
    tops,
    autoScroll: false,
    centered: (el) =>
      intoView.some((c) => c.el === el && typeof c.arg === 'object' && c.arg !== null && (c.arg as { block?: string }).block === 'center'),
    restore: () => {
      protoOf.scrollIntoView = saved.scrollIntoView
      for (const [name, d] of Object.entries({ scrollTop: saved.scrollTop, scrollHeight: saved.scrollHeight, clientHeight: saved.clientHeight })) {
        if (d !== undefined) {
          Object.defineProperty(Element.prototype, name, d)
        } else {
          Reflect.deleteProperty(Element.prototype, name)
        }
      }
    },
  }
  protoOf.scrollIntoView = function (this: Element, arg?: unknown) {
    intoView.push({ el: this, arg })
    // 行を見える所へ出すと、枠は一番下から離れた所（ここでは真ん中＝PANE.middle）に止まる（本物の枠と同じく、一番下ではない）。
    // 枠そのものは column-reverse で、何もしなければ一番下（scrollTop 0）にいる。
    const region = this.closest('[role="region"]')
    if (region !== null && region !== this) {
      // 中身が枠より短いときは動けない（本物の枠と同じく、動ける範囲の中に止まる）。
      const range = Math.max(0, region.scrollHeight - region.clientHeight)
      store.set(region, Math.max(-range, PANE.middle))
    }
    if (guard.autoScroll && region !== null) {
      // 画面が自分で動かした結果として、scroll の出来事が出る（人は何も触っていない）。
      // 本物のブラウザーと同じく、出来事は動かした呼び出しのあとに届く（呼び出しの中では届かない）。
      setTimeout(() => {
        if (region.isConnected) {
          fireEvent.scroll(region)
        }
      }, 0)
    }
  }
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return store.get(this) ?? 0
    },
    set(this: Element, value: number) {
      store.set(this, value)
      tops.push({ el: this, value })
    },
  })
  Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => PANE.scrollHeight })
  Object.defineProperty(Element.prototype, 'clientHeight', { configurable: true, get: () => PANE.clientHeight })
  return guard
}

// 会話の列を、人が下へスクロールした（ホイール → scroll）。distFromBottom：一番下から何 px か。
export function humanScroll(region: HTMLElement, distFromBottom: number): void {
  fireEvent.wheel(region, { deltaY: 100 })
  Object.defineProperty(region, 'scrollTop', { configurable: true, writable: true, value: PANE.bottom - distFromBottom })
  fireEvent.scroll(region)
}

// 会話の列を、一番下の位置にする（人が動かした形。既読の条件の「一番下まで送られている」）。
export function toBottom(region: HTMLElement): void {
  humanScroll(region, 0)
}

// 何も起きないことを見るために、少し待つ。
export async function settleFor(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

export async function expectIds(expected: number[]): Promise<void> {
  await waitFor(() => expect(mainIds()).toEqual(expected))
}

export function span(from: number, to: number): number[] {
  const out: number[] = []
  for (let n = from; n <= to; n++) {
    out.push(n)
  }
  return out
}

export { rep, tmk, trange }

// ---- テストごとの始めと終わり（describe の外か中で 1 回呼ぶ） ----

export function setupJumpSuite() {
  const ctx = { guard: null as unknown as ScrollGuard }
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    installWatch()
    ctx.guard = guardScroll()
  })
  afterEach(() => {
    ctx.guard.restore()
    removeWatch()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
    sessionStorage.clear()
  })
  return ctx
}

// ---- 画面を出す ----

// 画面を出して、会話の列のメッセージの枠が出るのを待つ。
export async function openAt(path: string): Promise<void> {
  renderApp(path)
  await screen.findByRole('region', { name: '会話のメッセージ' })
}

// from を開いてから、アプリの中の移り（履歴が 1 つ足される）で to へ移る。「戻る」で from へ戻れるかを見るため。
export async function openPushed(from: string, to: string): Promise<void> {
  renderApp(from)
  await screen.findByRole('navigation', { name: 'チャンネル' })
  await act(async () => {
    jumpTo(to)
  })
}

export async function goTo(path: string): Promise<void> {
  await act(async () => {
    jumpTo(path)
  })
}

// 今出ている場所と同じ結果をもう一度押した（同じ場所へ、毎回違う番号 openedAt を付けて移る。Q-242）。
// リンク（Link）は、今と同じ場所へは置き換えで移る（履歴を足さない）ので、それをまねる。
export async function goToAgain(path: string): Promise<void> {
  const order = nextOpenOrder(1)
  await act(async () => {
    jumpTo(path, { openedAt: { at: order, thread_at: order } }, true)
  })
}

export async function back(): Promise<void> {
  await act(async () => {
    pressBack()
  })
}

// ブラウザの「進む」。
export async function forward(): Promise<void> {
  await act(async () => {
    pressForward()
  })
}

// 画面の文字の全部（場所の表示は除く）。「今と同じ出し方」を、途中を出さない場合と比べるために使う。
export function pageText(): string {
  const clone = document.body.cloneNode(true) as HTMLElement
  clone.querySelector('[data-testid="location"]')?.remove()
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
}

export function hasParam(name: string): boolean {
  return new URLSearchParams(currentLocation().split('?')[1] ?? '').has(name)
}

export function param(name: string): string | null {
  return new URLSearchParams(currentLocation().split('?')[1] ?? '').get(name)
}

export async function waitNoParam(name: string): Promise<void> {
  await waitFor(() => expect(hasParam(name)).toBe(false))
}

// 本流の「新しい 50 件」（何も付けない読み込み）の URL。
export const LATEST_URL = /^GET \/api\/workspaces\/3\/conversations\/7\/messages$/
export const AROUND = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?around=/
export const AFTER = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?after=/
export const BEFORE = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?before=/
export const CHANGED = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\?changed_after=/
export const POST_MSG = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/

export function uniq(ids: number[]): boolean {
  return new Set(ids).size === ids.length
}

// 「ここから未読」の線（など）が、番号 id の行の上にあるか（線が行の中の先頭にあってもよい）。
export function isAbove(line: HTMLElement, id: number): boolean {
  const row = mainRow(id)
  return row.contains(line) || (line.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}

// 線が、番号 id の行より下にあるか（その行の中には入っていない）。
export function isBelow(line: HTMLElement, id: number): boolean {
  const row = mainRow(id)
  return !row.contains(line) && (row.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
}
