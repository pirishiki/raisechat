/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。部品の入れ替えの警告は、ここでは関係ない。
import { act, screen, waitFor, within } from '@testing-library/react'
import type userEvent from '@testing-library/user-event'
import { afterEach, expect, vi } from 'vitest'
import { at, ch, type Handler } from './editWorld.tsx'
import { currentLocation, json, renderApp, taro } from './helpers.tsx'
import { jumpTeam, makeJumpWorld, setupJumpSuite } from './jumpWorld.tsx'
import { rep, tmk } from './threadWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（search.*.test.tsx）が使う、偽物のサーバーと、画面を触る手伝い。
// 根拠は、設計書（screen-design.md の S-06・2.「見た目の決まり」・S-05、features.md の F-19・2.1・F-02・C-11）と、
// 場面の一覧（s06-scenes.md）と、呼び出しの形（検索の呼び出し・読み直しの約束 refresh16-contract.md）だけ。
// 作った側の画面（web/src/search/・WorkspacePage の検索の部分）は読んでいない。jumpWorld.tsx は変えず、その上に足したもの。
//
// 偽物のサーバーが決まりどおりにすること：
//   - GET /api/workspaces/3/search?q=&conversation=&user=&cursor=
//       読める会話（入っている会話・入っていないパブリック・自分の DM）の、消されていないメッセージを、
//       全部の言葉を含むものだけ（大文字小文字を区別しない）、新しい順（時刻・番号の大きい順）に 20 件ずつ。
//       返事は {results:[{conversation:{id,kind,name,is_private}, message}], has_more, cursor}。
//       言葉も絞り込みもなければ 422（code validation・fields.q に「探す言葉か、絞り込みを入れてください」）。
//       q に NUL（%00）があれば 400（code bad_request・「送られた内容に、読めない文字が入っています」）。
//       絞り込みの会話が読めない・ない＝ 404 not_found。ワークスペースが 3 でなければ 404。
//   - GET /api/workspaces/3/messages?ids=1,2,3（読み直し）：送った番号の順に、読める分だけ。消されたものは deleted:true・本文と添付は空。
//   - GET /api/workspaces/3（一覧）・/people（メンバー）・GET /api/users/profiles?ids=（名簿）。
//   - 返事を遅らせる・失敗させるのは、when（返事を決める）と hold（返事を作ってから、合図まで止める）。jumpWorld と同じ形。
//   - 会話 7（general）のメッセージは、jumpWorld の本流（base.msgs）にも入れる（検索の結果から、途中へ移れる）。

export type Person = { id: number; login_id: string; display_name: string }

export const meP: Person = { id: 1, login_id: 'taro', display_name: '山田 太郎' }
export const jiroP: Person = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
export const saburoP: Person = { id: 5, login_id: 'saburo', display_name: '佐藤 三郎' }
// ワークスペースをやめた人（メンバーの一覧には出ない）。
export const goneP: Person = { id: 9, login_id: 'gone', display_name: '田中 去った' }

export type SConv = {
  id: number
  kind: 'channel' | 'dm'
  name: string
  is_private?: boolean
  is_general?: boolean
  // 自分が入っているか（チャンネル）。
  joined?: boolean
  // DM の相手（kind が dm のとき）。active が false なら、やめた人。
  partner?: Person & { active?: boolean }
  // false なら、読めない会話（検索にも、読み直しにも出ない）。
  readable?: boolean
  // true なら、削除されたチャンネル。
  deleted?: boolean
}

export const GENERAL = 7
export const RANDOM = 8
export const SECRET = 9
export const LOUNGE = 10
export const DM_JIRO = 20
export const DM_GONE = 21

export function defaultConvs(): SConv[] {
  return [
    { id: GENERAL, kind: 'channel', name: 'general', is_general: true, joined: true },
    { id: RANDOM, kind: 'channel', name: 'random', joined: true },
    { id: SECRET, kind: 'channel', name: 'secret', is_private: true, joined: true },
    { id: LOUNGE, kind: 'channel', name: 'lounge', joined: false },
    { id: DM_JIRO, kind: 'dm', name: '鈴木 次郎', partner: { ...jiroP, active: true } },
    { id: DM_GONE, kind: 'dm', name: '田中 去った', partner: { ...goneP, active: false } },
  ]
}

export type SReaction = { emoji: string; count: number; mine: boolean; users: { id: number; display_name: string }[] }
export type SAttachment = {
  id: number
  kind: 'image' | 'video'
  content_type: string
  size_bytes: number
  file_name: string
  width: number | null
  height: number | null
}
export type SMention = { id: number; login_id: string; display_name: string; active: boolean }

export type SMsg = {
  id: number
  seq: number
  conv: number
  user: Person
  body: string
  created_at: string
  edited_at: string | null
  deleted: boolean
  parent_id: number | null
  reactions: SReaction[]
  attachments: SAttachment[]
  mentions: SMention[]
  mentions_channel: boolean
}

export type SearchCall = { raw: string; q: string | null; conversation: string | null; user: string | null; cursor: string | null }

type Rule = { pattern: RegExp; handler: Handler; times: number }

export const PAGE = 20
export const SEARCH_URL = /^GET \/api\/workspaces\/3\/search/
export const IDS_URL = /^GET \/api\/workspaces\/3\/messages\?ids=/
export const DETAIL_URL = /^GET \/api\/workspaces\/3$/
export const PEOPLE_URL = /^GET \/api\/workspaces\/3\/people$/

export type SearchWorld = ReturnType<typeof makeSearchWorld>

// 画面が、読み直し（?ids=）を決まりに合わない形で頼んだ記録（本物のサーバーは 400 で断る。server/internal/httpapi/search.go の
// parseRefreshIDs と同じ決まり：ids は 1 つだけ・1〜100 個・どれも 1 以上の整数・重なりなし）。
// 偽のサーバーも 400 を返したうえで、ここに残し、テストの終わりに「1 つもない」を確かめる（setupSearchSuite）。
// 400 は画面が黙って止まる扱いなので、記録しないと、頼み方のまちがいがテストで見えなくなる。
const refreshViolations: string[] = []

export function refreshIdsProblem(url: string): string | null {
  const values = new URLSearchParams(url.split('?')[1] ?? '').getAll('ids')
  if (values.length !== 1 || values[0] === '') {
    return 'ids が 1 つでない・空'
  }
  const parts = values[0].split(',')
  if (parts.length > 100) {
    return `ids が 100 個をこえる（${parts.length} 個）`
  }
  const seen = new Set<string>()
  for (const part of parts) {
    if (!/^[1-9][0-9]*$/.test(part)) {
      return `番号の形でない（${part}）`
    }
    if (seen.has(part)) {
      return `同じ番号が 2 回（${part}）`
    }
    seen.add(part)
  }
  return null
}

export function makeSearchWorld(opts: { convs?: SConv[]; people?: Person[]; me?: typeof taro | null; second?: boolean } = {}) {
  const convs = opts.convs ?? defaultConvs()
  const channelsForBase = convs.filter((c) => c.kind === 'channel' && c.deleted !== true).map((c) => ({ ...ch(c.id, c.name, { general: c.is_general, joined: c.joined }), is_private: c.is_private === true }))
  const jw = makeJumpWorld({ count: 0, channels: channelsForBase, me: opts.me })
  const inner = globalThis.fetch
  // 人の見本は、世界ごとに写して使う（名前を変えるテストが、ファイル全体の見本を書き換えて、次のテストに残さないため）。
  const own = new Map([meP, jiroP, saburoP, goneP, ...(opts.people ?? [])].map((x) => [x.id, { ...x }]))
  const ownOf = (x: Person): Person => own.get(x.id) ?? x
  const others = (): Person[] => [...own.values()]

  const w = {
    jump: jw,
    base: jw.base,
    convs,
    people: (opts.people ?? [meP, jiroP, saburoP]).map(ownOf),
    msgs: [] as SMsg[],
    // プロフィールの版（名前を変えるたびに 1 進める）。
    versions: new Map<number, number>(),
    calls: [] as { method: string; url: string }[],
    rules: [] as Rule[],
    nextMain: 1,
    nextOther: 300,
    nextReply: 1000,
    perConvSeq: new Map<number, number>(),
    change: 0,

    // ---- 会話の中身を作る・変える（「サーバー役」） ----
    // 会話 conv にメッセージを足す。会話 7 では、通し番号＝番号（jumpWorld の本流にも入れる）。
    add(conv: number, over: Partial<SMsg> = {}): SMsg {
      const isMain = conv === GENERAL
      const id = over.id ?? (isMain ? w.nextMain++ : w.nextOther++)
      if (isMain && over.id !== undefined) {
        w.nextMain = Math.max(w.nextMain, id + 1)
      }
      const seq = over.seq ?? (isMain ? id : (w.perConvSeq.get(conv) ?? 0) + 1)
      w.perConvSeq.set(conv, Math.max(w.perConvSeq.get(conv) ?? 0, seq))
      const m: SMsg = {
        id,
        seq,
        conv,
        user: jiroP,
        body: `本文${id}`,
        created_at: at(id * 10),
        edited_at: null,
        deleted: false,
        parent_id: null,
        reactions: [],
        attachments: [],
        mentions: [],
        mentions_channel: false,
        ...over,
      }
      w.msgs.push(m)
      if (conv === GENERAL && m.parent_id === null) {
        w.base.msgs.push(tmk(m.seq, { id: m.id, user: { id: m.user.id, display_name: m.user.display_name }, body: m.body, created_at: m.created_at }))
      }
      return m
    },
    // 親 parent へのスレッドの返信（会話は親と同じ）。
    addReply(parent: number, over: Partial<SMsg> = {}): SMsg {
      const p = w.find(parent)
      const id = w.nextReply++
      const seq = Math.max(0, ...w.msgs.filter((m) => m.parent_id === parent).map((m) => m.seq)) + 1
      const m: SMsg = {
        id,
        seq,
        conv: p.conv,
        user: jiroP,
        body: `返信${id}`,
        created_at: at(id - 1000 + 500),
        edited_at: null,
        deleted: false,
        parent_id: parent,
        reactions: [],
        attachments: [],
        mentions: [],
        mentions_channel: false,
        ...over,
      }
      w.msgs.push(m)
      if (p.conv === GENERAL) {
        w.base.msgs.push(rep(m.id, parent, { seq: m.seq, body: m.body, created_at: m.created_at, user: { id: m.user.id, display_name: m.user.display_name } }))
      }
      return m
    },
    find(id: number): SMsg {
      const m = w.msgs.find((x) => x.id === id)
      if (m === undefined) {
        throw new Error(`メッセージ ${id} がない`)
      }
      return m
    },
    edit(id: number, body: string): void {
      const m = w.find(id)
      m.body = body
      m.edited_at = at(5000)
      if (m.conv === GENERAL) {
        const b = w.base.find(id)
        if (b !== undefined) {
          w.base.editExt(id, body)
        }
      }
    },
    remove(id: number): void {
      const m = w.find(id)
      m.deleted = true
      m.body = ''
      if (m.conv === GENERAL && w.base.find(id) !== undefined) {
        w.base.deleteExt(id)
      }
    },
    // 読めなくなった（抜けた・キックされた）会話。
    makeUnreadable(conv: number): void {
      const c = w.conv(conv)
      c.readable = false
      c.joined = false
    },
    // チャンネルが削除された。
    deleteChannel(conv: number): void {
      w.conv(conv).deleted = true
    },
    conv(id: number): SConv {
      const c = w.convs.find((x) => x.id === id)
      if (c === undefined) {
        throw new Error(`会話 ${id} がない`)
      }
      return c
    },
    // 人が表示名を変えた（名簿の版も進む）。DM の会話の名前も、相手の今の表示名になる。
    rename(userId: number, name: string): void {
      const p = w.person(userId)
      p.display_name = name
      w.versions.set(userId, (w.versions.get(userId) ?? 0) + 1)
      for (const c of w.convs) {
        if (c.partner?.id === userId) {
          c.partner.display_name = name
          c.name = name
        }
      }
      for (const m of w.msgs) {
        if (m.user.id === userId) {
          m.user = { ...m.user, display_name: name }
        }
      }
    },
    person(id: number): Person {
      const known = [...w.people, ...others()].find((p) => p.id === id)
      if (known === undefined) {
        throw new Error(`人 ${id} がない`)
      }
      return known
    },
    // 人がワークスペースをやめた（メンバーの一覧から外れる。その人との DM は残る）。
    removePerson(id: number): void {
      w.people = w.people.filter((p) => p.id !== id)
      for (const c of w.convs) {
        if (c.partner?.id === id) {
          c.partner.active = false
        }
      }
    },
    // 知らせ（WebSocket）の中身。
    changedNotice(conv: number) {
      w.change += 1
      return { type: 'message_changed', workspace_id: 3, conversation_id: conv, change: w.change }
    },

    // ---- 呼び出しの記録 ----
    searches(): SearchCall[] {
      return w.calls
        .filter((c) => SEARCH_URL.test(`${c.method} ${c.url}`))
        .map((c) => {
          const q = new URLSearchParams(c.url.split('?')[1] ?? '')
          return { raw: c.url.split('?')[1] ?? '', q: q.get('q'), conversation: q.get('conversation'), user: q.get('user'), cursor: q.get('cursor') }
        })
    },
    searchCount(): number {
      return w.searches().length
    },
    // 読み直し（?ids=）の、送った番号（呼ばれた順）。
    refreshes(): number[][] {
      return w.calls
        .filter((c) => IDS_URL.test(`${c.method} ${c.url}`))
        .map((c) => (new URLSearchParams(c.url.split('?')[1] ?? '').get('ids') ?? '').split(',').filter((s) => s !== '').map(Number))
    },
    refreshCount(): number {
      return w.refreshes().length
    },
    count(pattern: RegExp): number {
      return w.calls.filter((c) => pattern.test(`${c.method} ${c.url}`)).length
    },
    // 既読として送られた呼び出しの数（検索の画面は、どの会話も既読にしない）。
    readCalls(): number {
      return w.jump.reads.length
    },

    // ---- 返事を決める ----
    // 次の times 回（既定は何回でも）の返事を決める。handler が undefined を返したら、決まりの答えに任せる。
    when(pattern: RegExp, handler: Handler, times = Number.POSITIVE_INFINITY): void {
      w.rules.push({ pattern, handler, times })
    },
    // 次の times 回の呼び出しは、決まりの返事を「呼ばれた瞬間の中身」で作っておき、open() が呼ばれるまで返さない。
    hold(pattern: RegExp, times = 1) {
      let open: () => void = () => {}
      const wait = new Promise<void>((resolve) => {
        open = resolve
      })
      const held = { count: 0 }
      w.when(
        pattern,
        async (_body, signal) => {
          held.count += 1
          const snapshot = w.lastOwn
          // やめられたときは、返事を待たずに終える（呼んだ側はもうやめていて、返事を使わない。ここで投げると、誰も受けない失敗になる）。
          await new Promise<void>((resolve) => {
            void wait.then(resolve)
            signal?.addEventListener('abort', () => resolve())
          })
          return snapshot
        },
        times,
      )
      return { open: () => open(), held }
    },
    lastOwn: undefined as Response | undefined,
    // true にすると、探す言葉に関わらず、読める会話の消されていないメッセージを全部返す（言葉の分け方・色のテストで、サーバーの分け方に頼らないため）。
    matchAll: false,
  }

  // ---- 読める会話・結果の形 ----

  function readableConv(id: number): SConv | undefined {
    const c = w.convs.find((x) => x.id === id)
    if (c === undefined || c.deleted === true || c.readable === false) {
      return undefined
    }
    // 入っていないプライベートは読めない。
    if (c.kind === 'channel' && c.is_private === true && c.joined !== true) {
      return undefined
    }
    return c
  }

  function convJson(c: SConv) {
    return { id: c.id, kind: c.kind, name: c.kind === 'dm' ? (c.partner?.display_name ?? c.name) : c.name, is_private: c.is_private === true }
  }

  function personNow(p: Person): Person {
    return w.people.find((x) => x.id === p.id) ?? others().find((x) => x.id === p.id) ?? p
  }

  function msgJson(m: SMsg) {
    const live = w.msgs.filter((x) => x.parent_id === m.id && !x.deleted)
    const last = live.map((x) => x.created_at).sort().at(-1) ?? null
    const who = personNow(m.user)
    return {
      id: m.id,
      seq: m.seq,
      user: { id: who.id, login_id: who.login_id, display_name: who.display_name },
      body: m.deleted ? '' : m.body,
      created_at: m.created_at,
      edited_at: m.edited_at,
      change_seq: 0,
      deleted: m.deleted,
      parent_id: m.parent_id,
      reply_count: m.parent_id === null ? live.length : 0,
      last_reply_at: m.parent_id === null ? last : null,
      reactions: m.deleted ? [] : m.reactions,
      attachments: m.deleted ? [] : m.attachments,
      mentions: m.mentions,
      mentions_channel: m.mentions_channel,
      reply_mentions_me: false,
    }
  }

  function hit(m: SMsg, c: SConv) {
    return { conversation: convJson(c), message: msgJson(m) }
  }

  // 言葉の分け方：空白（半角・全角・タブ・改行）で分け、"…" で囲んだところは 1 つの言葉にする（このくらいで、テストには足りる）。
  function wordsOf(q: string): string[] {
    const words: string[] = []
    let cur = ''
    let inQuote = false
    for (const ch of q.replace(/[＂“”]/g, '"')) {
      if (ch === '"') {
        if (cur !== '') {
          words.push(cur)
        }
        cur = ''
        inQuote = !inQuote
      } else if (!inQuote && /^\p{White_Space}$/u.test(ch)) {
        if (cur !== '') {
          words.push(cur)
        }
        cur = ''
      } else {
        cur += ch
      }
    }
    // 空白は Unicode の White_Space（Go の unicode.IsSpace と同じ組）。\s や trim() は BOM も空白と見るので使わない。
    if (!/^\p{White_Space}*$/u.test(cur)) {
      words.push(cur)
    }
    return words
  }

  function order(a: SMsg, b: SMsg): number {
    return a.created_at === b.created_at ? b.id - a.id : a.created_at < b.created_at ? 1 : -1
  }

  function handleSearch(url: string): Response {
    const params = new URLSearchParams(url.split('?')[1] ?? '')
    const q = params.get('q') ?? ''
    if (q.includes('\u0000')) {
      return json(400, { code: 'bad_request', message: '送られた内容に、読めない文字が入っています' })
    }
    const words = wordsOf(q)
    const conv = params.get('conversation')
    const user = params.get('user')
    if (!w.matchAll && words.length === 0 && conv === null && user === null) {
      return json(422, { code: 'validation', message: '入力を確かめてください', fields: { q: '探す言葉か、絞り込みを入れてください' } })
    }
    if (words.length > 10) {
      return json(422, { code: 'validation', message: '入力を確かめてください', fields: { q: '探す言葉は 10 個までにしてください' } })
    }
    if (q.length > 100) {
      return json(422, { code: 'validation', message: '入力を確かめてください', fields: { q: '探す言葉は 100 文字までにしてください' } })
    }
    if (conv !== null && readableConv(Number(conv)) === undefined) {
      return json(404, { code: 'not_found', message: '見つかりません' })
    }
    const lowered = words.map((x) => x.toLowerCase())
    const found = w.msgs
      .filter((m) => !m.deleted && readableConv(m.conv) !== undefined)
      .filter((m) => conv === null || m.conv === Number(conv))
      .filter((m) => user === null || m.user.id === Number(user))
      .filter((m) => w.matchAll || lowered.every((x) => m.body.toLowerCase().includes(x)))
      .sort(order)
    const cursor = params.get('cursor')
    const offset = cursor === null ? 0 : Number(cursor.replace('c', ''))
    const page = found.slice(offset, offset + PAGE)
    const more = found.length > offset + PAGE
    return json(200, {
      results: page.map((m) => hit(m, readableConv(m.conv) as SConv)),
      has_more: more,
      cursor: more ? `c${offset + PAGE}` : '',
    })
  }

  function handleRefresh(url: string): Response {
    const problem = refreshIdsProblem(url)
    if (problem !== null) {
      refreshViolations.push(`${problem}：${url}`)
      return json(400, { code: 'bad_request', message: '送られた内容を読めません' })
    }
    const ids = (new URLSearchParams(url.split('?')[1] ?? '').get('ids') ?? '')
      .split(',')
      .filter((s) => s !== '')
      .map(Number)
    const results = ids.flatMap((id) => {
      const m = w.msgs.find((x) => x.id === id)
      const c = m === undefined ? undefined : readableConv(m.conv)
      return m === undefined || c === undefined ? [] : [hit(m, c)]
    })
    return json(200, { results })
  }

  function detailJson() {
    const channels = w.convs
      .filter((c) => c.kind === 'channel' && c.deleted !== true && !(c.is_private === true && c.joined !== true))
      .map((c) => ({
        id: c.id,
        kind: 'channel',
        name: c.name,
        is_private: c.is_private === true,
        is_general: c.is_general === true,
        joined: c.joined === true,
        member_count: 3,
        description: '',
      }))
    const dms = w.convs.filter((c) => c.kind === 'dm').map((c) => ({ id: c.id, partner: { ...(c.partner as Person & { active?: boolean }), active: c.partner?.active !== false } }))
    return json(200, { workspace: jumpTeam, conversations: channels, is_owner: false, dms })
  }

  function handleOwn(method: string, url: string): Response | undefined {
    const [path = ''] = url.split('?')
    if (method !== 'GET') {
      return undefined
    }
    if (path === '/api/workspaces/3/search') {
      return handleSearch(url)
    }
    if (path === '/api/workspaces/3/messages' && url.includes('ids=')) {
      return handleRefresh(url)
    }
    if (path === '/api/workspaces/3') {
      return detailJson()
    }
    if (path === '/api/workspaces/3/people') {
      return json(200, { people: w.people.map((p) => ({ ...p })) })
    }
    if (path === '/api/users/profiles') {
      const ids = (new URLSearchParams(url.split('?')[1] ?? '').get('ids') ?? '').split(',').filter((s) => s !== '').map(Number)
      const profiles = ids.flatMap((id) => {
        const p = [...w.people, ...others()].find((x) => x.id === id)
        return p === undefined
          ? []
          : [{ id: p.id, login_id: p.login_id, display_name: p.display_name, avatar_url: null, status_emoji: '', status_text: '', version: 1 + (w.versions.get(id) ?? 0) }]
      })
      return json(200, { profiles })
    }
    // 2 つ目のワークスペース（opts.second のとき。ワークスペースの列で別へ移る場面のため）。会話は general（30）だけ。
    if (opts.second === true) {
      if (path === '/api/workspaces') {
        return json(200, {
          workspaces: [
            { ...jumpTeam, is_owner: false },
            { id: 4, name: 'デザイン', is_owner: false },
          ],
        })
      }
      if (path === '/api/workspaces/4') {
        const general = { id: 30, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1, description: '' }
        return json(200, { workspace: { id: 4, name: 'デザイン' }, conversations: [general], is_owner: false, dms: [] })
      }
      if (path === '/api/workspaces/4/people') {
        return json(200, { people: [{ ...meP }] })
      }
      if (path === '/api/workspaces/4/search') {
        return json(200, { results: [], has_more: false, cursor: '' })
      }
      if (/^\/api\/workspaces\/4\/conversations\/30\/messages/.test(path)) {
        return json(200, { messages: [], has_older: false, has_newer: false, last_change: 0, last_seq: 0 })
      }
    }
    // ほかのワークスペース（入っていない）は、見つからない。
    if (/^\/api\/workspaces\/(?!3(\/|$))\d+(\/|$)/.test(path)) {
      return json(404, { code: 'not_found', message: '見つかりません' })
    }
    return undefined
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    w.calls.push({ method, url })
    w.lastOwn = handleOwn(method, url)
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
    if (w.lastOwn !== undefined) {
      return w.lastOwn
    }
    // 一覧・ログイン・会話の読み込み・送信などは、jumpWorld（と threadWorld）に任せる。
    return inner(input, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  return w
}

// ---- 失敗の返事（when の handler に渡す） ----

export const down: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
export const server500: Handler = () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' })
export const timeout503: Handler = () =>
  json(503, { code: 'search_timeout', message: '時間がかかりすぎました。言葉を長くするか、絞り込んでください。' })
export const notFound404: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
export const unauthenticated401: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
export const userChanged409: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
export const empty200: Handler = () => json(200, { results: [], has_more: false, cursor: '' })
// 聞き直しても変わらない失敗（機能定義書 2.1「取り直しに失敗したとき」：繰り返すのは、届かない・サーバーの中の失敗だけ）。
export const badRequest400: Handler = () => json(400, { code: 'bad_request', message: '送られた内容を読めません' })
export const forbidden403: Handler = () => json(403, { code: 'cross_origin', message: 'この呼び出しは受け付けられません' })
export const tooMany429: Handler = () => json(429, { code: 'rate_limited', message: '短い時間に操作が多すぎます。少し待ってから、もう一度試してください。' })

// ---- 設計書のままの文 ----

export const S = {
  SIDEBAR: 'メッセージを探す',
  WORDS: '探す言葉',
  CONDITIONS: '検索の条件',
  HEADING: '検索の結果',
  ALL_CONVS: 'すべての会話',
  ALL_PEOPLE: 'すべての人',
  LOADING: '読み込んでいます…',
  NO_LIST_CONV: '（一覧にない会話）',
  NO_LIST_PERSON: '（ワークスペースにいない人）',
  SEARCH: '検索',
  SEARCHING: '探しています…',
  NONE: '見つかりませんでした',
  MORE: 'さらに 20 件を表示',
  RETRY: 'もう一度試す',
  // 上の枠の文（前に「「〇〇」」が付く。L-203 の段 13）。状態の 1 行は STATUS_FAILED。
  MORE_FAILED: /の続きを読み込めませんでした。/,
  FAILED: /検索できませんでした。/,
  STATUS_FAILED: '検索できませんでした',
  CHECK_INPUT: '入力を確かめてください',
  EMPTY_WORDS: /探す言葉か、絞り込みを入れてください/,
  CONV_GONE: /この会話では探せません。削除されたか、読めなくなった可能性があります。/,
  TIMEOUT: '時間がかかりすぎました。言葉を長くするか、絞り込んでください。',
  TIMEOUT_SHOWN: /時間がかかりすぎました。言葉を長くするか、絞り込んでください。/,
  BAD_CHARS: /送られた内容に、読めない文字が入っています/,
  DELETED: 'このメッセージは削除されました',
  THREAD_REPLY: 'スレッドの返信',
  NOT_FOUND_AT: '探したメッセージは見つかりません。削除された可能性があります。',
  HINT: '空白で区切ると、全部の言葉を含むものを探します。"…" で囲むと、その並びのとおりに探します。',
}

export function countText(n: number): string {
  return `${n} 件見つかりました。`
}

export function partialText(n: number): string {
  return `${n} 件を表示しています。続きがあります。`
}

// ---- 画面を触る手伝い ----

export type User = ReturnType<typeof userEvent.setup>

export function sidebarBox(): HTMLInputElement {
  return screen.getByLabelText(S.SIDEBAR) as HTMLInputElement
}

export function wordsBox(): HTMLInputElement {
  return screen.getByLabelText(S.WORDS) as HTMLInputElement
}

export function queryWordsBox(): HTMLElement | null {
  return screen.queryByLabelText(S.WORDS)
}

export function convSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: 'チャンネル' }) as HTMLSelectElement
}

export function userSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: '発言した人' }) as HTMLSelectElement
}

export function selectedLabel(select: HTMLSelectElement): string {
  return select.selectedOptions[0]?.textContent ?? ''
}

export function optionLabels(select: HTMLSelectElement): string[] {
  return Array.from(select.options).map((o) => o.textContent ?? '')
}

export function searchButton(): HTMLElement {
  return screen.getByRole('button', { name: S.SEARCH })
}

export function resultsHeading(): HTMLElement {
  return screen.getByRole('heading', { name: S.HEADING })
}

export function queryResultsHeading(): HTMLElement | null {
  return screen.queryByRole('heading', { name: S.HEADING })
}

export function resultsList(): HTMLElement {
  return screen.getByRole('list', { name: /検索の結果/ })
}

export function queryResultsList(): HTMLElement | null {
  return screen.queryByRole('list', { name: /検索の結果/ })
}

// 結果の札（一覧の直下の li）を、上から順に。
export function cards(): HTMLElement[] {
  const list = queryResultsList()
  return list === null ? [] : Array.from(list.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el.tagName === 'LI')
}

// 本文にその文字を含む札。
export function cardWith(text: string): HTMLElement {
  const found = cards().find((c) => (c.textContent ?? '').includes(text))
  if (found === undefined) {
    throw new Error(`「${text}」を含む札がない`)
  }
  return found
}

export function queryCardWith(text: string): HTMLElement | null {
  return cards().find((c) => (c.textContent ?? '').includes(text)) ?? null
}

// 札の上の行のリンク（移るためのリンク。札の中で最初のリンク）。
export function topLink(card: HTMLElement): HTMLAnchorElement {
  const a = card.querySelector('a')
  if (a === null) {
    throw new Error('札にリンクがない')
  }
  return a
}

export function bodyTexts(): string[] {
  return cards().map((c) => c.textContent ?? '')
}

// 当たった言葉に付いた色の囲み（mark 要素。作る側に決めてほしいこととして、報告に書いた）。
export function marksIn(el: HTMLElement): string[] {
  return Array.from(el.querySelectorAll('mark')).map((m) => m.textContent ?? '')
}

// 状態の 1 行（ボタンの名前と同じ文は数えない）。
export function statusLines(text: string): HTMLElement[] {
  return screen.queryAllByText(text).filter((el) => el.closest('button') === null)
}

export async function expectStatus(text: string): Promise<void> {
  await waitFor(() => expect(statusLines(text).length).toBeGreaterThan(0))
}

export function noStatus(text: string): void {
  expect(statusLines(text)).toHaveLength(0)
}

// 一覧の列の入力に言葉を入れて Enter。
export async function searchFromSidebar(user: User, text: string): Promise<void> {
  const box = sidebarBox()
  await user.clear(box)
  await user.type(box, `${text}{Enter}`)
}

// 探す言葉の入力を打ち直して「検索」を押す。
export async function searchHere(user: User, text: string): Promise<void> {
  const box = wordsBox()
  await user.clear(box)
  if (text !== '') {
    await user.type(box, text, { skipClick: true })
  }
  await user.click(searchButton())
}

// 結果が出る（札が n 枚）まで待つ。
export async function waitCards(n: number): Promise<void> {
  await waitFor(() => expect(cards()).toHaveLength(n))
}

// 何も起きないことを見るために、少し待つ。
export async function settle(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

export async function tick(n = 15): Promise<void> {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

// 地の色（目立たせる）で囲まれたものの、数。
export function markCount(el: HTMLElement): number {
  return el.querySelectorAll('mark').length
}

// 札の中の、この文字を含む要素（本文の中）。
export function inCard(card: HTMLElement) {
  return within(card)
}

// 「会話のメッセージ」の枠（途中を出している会話の列）。
export function conversationFrame(): HTMLElement {
  return screen.getByRole('region', { name: '会話のメッセージ' })
}

// ---- 札の高さの見立て（jsdom は配置がないので、札の位置を決めて答える） ----
// 札 i の上端 = i × 100 − （札の祖先すべての scrollTop の合計）。人（または画面）が祖先のどれかを scroll すると、動いて見える。
// scrollTop の読み書きは、setupJumpSuite の guardScroll が受け持つ。

const rectProto = Element.prototype as unknown as { getBoundingClientRect: () => DOMRect }
let savedRect: (() => DOMRect) | null = null

export function scrollSum(el: Element): number {
  let sum = 0
  for (let p: Element | null = el.parentElement; p !== null; p = p.parentElement) {
    sum += p.scrollTop
  }
  return sum
}

export function installLayoutSim(): void {
  savedRect = rectProto.getBoundingClientRect
  const original = savedRect
  rectProto.getBoundingClientRect = function (this: Element) {
    const list = queryResultsList()
    if (list !== null && this.parentElement === list && this.tagName === 'LI') {
      const index = Array.from(list.children).indexOf(this)
      const top = index * 100 - scrollSum(this)
      return { x: 0, y: top, top, bottom: top + 100, left: 0, right: 300, width: 300, height: 100, toJSON: () => ({}) } as DOMRect
    }
    return original.call(this)
  }
}

export function removeLayoutSim(): void {
  if (savedRect !== null) {
    rectProto.getBoundingClientRect = savedRect
    savedRect = null
  }
}

// 札 card の上端（見立て）。
export function cardTop(card: HTMLElement): number {
  return card.getBoundingClientRect().top
}

// 札の祖先全部を、同じだけ scroll した（人が結果の列を下へ送った形。どれが scroll する入れ物かは、画面の作りによる）。
export function scrollAncestors(card: HTMLElement, value: number): void {
  for (let p: Element | null = card.parentElement; p !== null; p = p.parentElement) {
    p.scrollTop = value
  }
}

// ---- テストごとの始めと終わり ----

export function setupSearchSuite() {
  const ctx = setupJumpSuite()
  afterEach(() => {
    // 読み直しを、決まりに合わない形で頼んでいない（上の refreshViolations）。
    const found = refreshViolations.splice(0)
    expect(found).toEqual([])
  })
  return ctx
}

// 検索の画面を開く（条件なしでも、結果が出る前でも待てるよう、「探す言葉」の入力が出るまで待つ）。
export async function openSearch(path: string): Promise<void> {
  renderApp(path)
  await screen.findByLabelText(S.WORDS)
}

// 一覧の列まで出る（検索の画面でない場所から始めるとき）。
export async function openApp(path = '/w/3/c/7'): Promise<void> {
  renderApp(path)
  await screen.findByRole('navigation', { name: 'チャンネル' })
}

// 同じ本文の結果を n 件作る（「会議 n」）。新しい番号ほど上に出る。
export function addMeetings(w: SearchWorld, n: number, conv = RANDOM, word = '会議'): SMsg[] {
  const out: SMsg[] = []
  for (let i = 1; i <= n; i++) {
    out.push(w.add(conv, { body: `${word}の話${i}` }))
  }
  return out
}

// 全部の札の数を、いまの画面から数える。
export function cardCount(): number {
  return cards().length
}

// 札の高さを決める目的のため、ここで固定した値。
export const CARD_H = 100

// ---- 場所（URL）を読む・作る ----

export function locPath(): string {
  return currentLocation().split('?')[0] ?? ''
}

export function locParams(): URLSearchParams {
  return new URLSearchParams(currentLocation().split('?')[1] ?? '')
}

// 検索の画面の場所を作る（条件は、記号が崩れない形に直す）。
export function searchPath(params: Record<string, string | number> = {}, ws = 3): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    q.set(k, String(v))
  }
  const text = q.toString()
  return `/w/${ws}/search${text === '' ? '' : `?${text}`}`
}

// ワークスペースの列の印（リンク）。
export async function railNavLink(name: string): Promise<HTMLElement> {
  const nav = await screen.findByRole('navigation', { name: 'ワークスペース' })
  return within(nav).getByRole('link', { name: new RegExp(name) })
}
