/* oxlint-disable react/only-export-components */
// このファイルは、部品を 1 つも出さない手伝いだけ（テストの道具）。
import { screen, within } from '@testing-library/react'
import { vi } from 'vitest'
import { json } from './helpers.tsx'
import { jiroUser, taroUser, type ThreadWorld, type TMsg } from './threadWorld.tsx'

// リアクションのテストが使う、偽物のサーバー（threadWorld.tsx の偽物に、付ける・取り消すの道を足したもの）。
// 根拠は設計書だけ（features.md の F-17・2.1、Q-139〜Q-151）。作った側のプログラムは見ていない。

export type Person = { id: number; display_name: string }
export type Rx = { emoji: string; count: number; mine: boolean; users: Person[] }
export type RMsg = TMsg & { reactions: Rx[] }

export const ME = taroUser

export function person(n: number): Person {
  return { id: 100 + n, display_name: `メンバー${n}` }
}

// 絵文字 emoji を、users が付けているリアクション（人数は users の数。自分＝太郎が入っていれば mine）。
export function R(emoji: string, ...users: Person[]): Rx {
  return { emoji, count: users.length, mine: users.some((u) => u.id === ME.id), users }
}

// メッセージにリアクションを付けた形にする。
export function withR(m: TMsg, ...reactions: Rx[]): TMsg {
  return Object.assign({}, m, { reactions }) as TMsg
}

// ---- 偽物のサーバーに、リアクションの道を足す ----

export const REACT_URL = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages\/(\d+)\/reactions\/(add|remove)$/
export const ADD = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/add$/
export const REMOVE = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/remove$/
export const ANY_REACT = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/(add|remove)$/
export const add = (cid: number, mid: number) => `POST /api/workspaces/3/conversations/${cid}/messages/${mid}/reactions/add`
export const remove = (cid: number, mid: number) => `POST /api/workspaces/3/conversations/${cid}/messages/${mid}/reactions/remove`

export function rmsg(w: ThreadWorld, id: number): RMsg | undefined {
  return w.msgs.find((m) => m.id === id) as RMsg | undefined
}

// 別の人（who）が付けた・取り消した。メッセージの「変わった回数」が進む（Q-141）。知らせはテストが push する。
export function mutate(w: ThreadWorld, mid: number, kind: 'add' | 'remove', emoji: string, who: Person): boolean {
  const m = rmsg(w, mid)
  if (m === undefined) {
    throw new Error(`メッセージ ${mid} がない`)
  }
  const entry = m.reactions.find((r) => r.emoji === emoji)
  const has = entry?.users.some((u) => u.id === who.id) ?? false
  if (kind === 'add') {
    if (has) {
      return false
    }
    if (entry === undefined) {
      m.reactions.push({ emoji, count: 1, mine: who.id === ME.id, users: [who] })
    } else {
      entry.users.push(who)
      entry.count += 1
      entry.mine = entry.users.some((u) => u.id === ME.id)
    }
  } else {
    if (entry === undefined || !has) {
      return false
    }
    entry.users = entry.users.filter((u) => u.id !== who.id)
    entry.count -= 1
    entry.mine = entry.users.some((u) => u.id === ME.id)
    if (entry.users.length === 0) {
      m.reactions = m.reactions.filter((r) => r.emoji !== emoji)
    }
  }
  w.lastChange += 1
  m.change_seq = w.lastChange
  return true
}

export function messageJson(w: ThreadWorld, m: RMsg): Record<string, unknown> {
  const live = m.parent_id === null ? w.liveReplies(m.id) : []
  const last = live.map((r) => r.created_at).sort().at(-1) ?? null
  return { ...m, user: { ...m.user }, reply_count: live.length, last_reply_at: last }
}

// 偽物の fetch の前に、リアクションの 2 つの呼び出しを受ける道を足す（ほかは、元の偽物に任せる）。
export function installReactions(w: ThreadWorld): void {
  for (const m of w.msgs) {
    const r = m as RMsg
    r.reactions = (r.reactions ?? []).map((x) => ({ ...x, users: [...x.users] }))
  }
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const hit = method === 'POST' ? REACT_URL.exec(url) : null
    if (hit === null) {
      return inner(input, init)
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { emoji: string }) : { emoji: '' }
    w.calls.push({ method, url, path: url, body })
    const override = w.overrides[`${method} ${url}`]
    if (override !== undefined) {
      const answer = await override(body, init?.signal)
      if (answer !== undefined) {
        return answer
      }
    }
    const cid = Number(hit[1])
    const mid = Number(hit[2])
    const kind = hit[3] as 'add' | 'remove'
    if (w.deletedChannels.has(cid)) {
      return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
    }
    if (w.channels.find((c) => c.id === cid)?.joined === false) {
      return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
    }
    const m = rmsg(w, mid)
    if (m === undefined) {
      return json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })
    }
    if (m.deleted) {
      return json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' })
    }
    if (kind === 'add' && !m.reactions.some((r) => r.emoji === body.emoji) && m.reactions.length >= 20) {
      return json(409, { code: 'too_many_reactions', message: 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。' })
    }
    const changed = mutate(w, mid, kind, body.emoji, ME)
    return json(200, { message: messageJson(w, m), changed })
  })
}

// 外から（ほかの画面・ほかの人が）付けた・取り消した。
export function reactExt(w: ThreadWorld, mid: number, emoji: string, who: Person = jiroUser): void {
  mutate(w, mid, 'add', emoji, who)
}

// リアクションの失敗・断りの文は、行の中ではなく、上の知らせの枠に出る（L-203・Q-938・Q-1030）。
const noticeFrame = () => screen.queryByRole('region', { name: '離れたあとの知らせ' })
export const frameAlerts = (): string[] => Array.from(noticeFrame()?.querySelectorAll('[role="alert"]') ?? []).map((e) => e.textContent ?? '')
export async function findFrameAlert(): Promise<HTMLElement> {
  return within(await screen.findByRole('region', { name: '離れたあとの知らせ' })).findByRole('alert')
}
