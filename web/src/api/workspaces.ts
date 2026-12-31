import { askOrder, clearWorkspaceGone, markWorkspaceGone, noteWorkspaceList } from '../lib/goneWorkspaces.ts'
import { expectedUser, isReplayed, request, type ApiError, type ApiResult } from './client.ts'

// ワークスペース。
export type Workspace = {
  id: number
  name: string
}

// 入っているワークスペースの一覧の 1 行。見ている人がオーナーかも付く（S-08 の「やめる」に使う。A-05）。
export type WorkspaceListItem = Workspace & {
  isOwner: boolean
}

// 会話（チャンネル。DM は WorkspaceDetail の dms に別に届く）。
export type Conversation = {
  id: number
  kind: 'channel' | 'dm'
  name: string
  isPrivate: boolean
  isGeneral: boolean
  // 説明（ないときは空の文字）。
  description: string
  // 自分が入っているか。入っていないパブリックチャンネルは、読めるが書けない（F-22）。
  joined: boolean
  // 入っている人の数。
  memberCount: number
}

// ワークスペース 1 つと、その中で自分に見えるチャンネル
// （入っているもの・入っていないパブリック・オーナーには入っていないプライベートも）。
export type WorkspaceDetail = {
  workspace: Workspace
  conversations: Conversation[]
  // 一覧の列に出す DM（F-12）。並びは、サーバーが決めた「最後のメッセージが新しい順」。
  dms: DmItem[]
  // 自分が、このワークスペースのオーナーか（設定への入り口を出すかを決める。本当の守りはサーバーにある）。
  isOwner: boolean
  // 今あるチャンネルの数と、上限（Q-59）。オーナーにだけ届く。届かないときは null。
  channelCount: number | null
  channelLimit: number | null
}

// DM の相手。active が false なら、相手はやめた・キックされた（読めるが、送れない。F-12）。
export type DmPartner = {
  id: number
  loginId: string
  displayName: string
  active: boolean
}

// 一覧の列に出す DM 1 つ。
export type DmItem = {
  id: number
  partner: DmPartner
}

// DM の相手を直す。形が違うときは null。
export function toDmPartner(p: unknown): DmPartner | null {
  if (
    !isRecord(p) ||
    !isId(p.id) ||
    typeof p.login_id !== 'string' ||
    typeof p.display_name !== 'string' ||
    typeof p.active !== 'boolean'
  ) {
    return null
  }
  return { id: p.id, loginId: p.login_id, displayName: p.display_name, active: p.active }
}

function toDmItem(v: unknown): DmItem | null {
  if (!isRecord(v) || !isId(v.id)) {
    return null
  }
  const partner = toDmPartner(v.partner)
  return partner === null ? null : { id: v.id, partner }
}

// 作った結果。
export type CreatedWorkspace = {
  workspace: Workspace
  // 全員のチャンネルの番号。作ったあと、ここを開く。
  generalConversationId: number
  // 新しく作らずに、前に作ったものが返った（Q-601）。
  replayed: boolean
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// 番号として使える数か（1 以上の整数）。
export function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

// サーバーの返事を、画面で使う形に直す。形が違うときは null。
// サーバーとあいだの仕組みを信じきらず、ここで確かめる（形の違う返事で、画面が壊れないように）。
function toWorkspace(v: unknown): Workspace | null {
  if (!isRecord(v) || !isId(v.id) || typeof v.name !== 'string') {
    return null
  }
  return { id: v.id, name: v.name }
}

// 0 以上の整数か（数を数えたもの）。
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

export function toConversation(v: unknown): Conversation | null {
  if (
    !isRecord(v) ||
    !isId(v.id) ||
    (v.kind !== 'channel' && v.kind !== 'dm') ||
    typeof v.name !== 'string' ||
    typeof v.is_private !== 'boolean' ||
    typeof v.is_general !== 'boolean' ||
    typeof v.joined !== 'boolean' ||
    !isCount(v.member_count) ||
    // 説明は、ないときに省かれて届くことがある。あるのに文字でないときだけ、形が違うと見る。
    (v.description !== undefined && typeof v.description !== 'string')
  ) {
    return null
  }
  return {
    id: v.id,
    kind: v.kind,
    name: v.name,
    isPrivate: v.is_private,
    isGeneral: v.is_general,
    description: v.description ?? '',
    joined: v.joined,
    memberCount: v.member_count,
  }
}

// 一覧の中身を 1 つずつ直す。1 つでも形が違えば、全体を null にする
// （読めたものだけを出すと、「入っているのに出ない」ワークスペースができて、気づけない）。
export function toList<T>(v: unknown, convert: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) {
    return null
  }
  const list: T[] = []
  for (const item of v) {
    const converted = convert(item)
    if (converted === null) {
      return null
    }
    list.push(converted)
  }
  return list
}

// 成功の返事を直す。中身が読めないときは、届かなかったとき（network）と同じ結果にする
// （あいだの仕組みが、別の返事を返したとき）。
export function convertResult<T>(result: ApiResult<unknown>, convert: (data: unknown) => T | null): ApiResult<T> {
  if (!result.ok) {
    return result
  }
  const data = convert(result.data)
  if (data === null) {
    return { ok: false, error: { kind: 'network' } }
  }
  return { ok: true, data }
}

// 一覧の 1 行を直す。is_owner が付いていない・形が違う行は、オーナーでないものとして扱う
// （オーナーだけの案内を出さない側に倒す。やめる・譲るの本当の守りは、サーバーにある）。
function toListItem(v: unknown): WorkspaceListItem | null {
  const workspace = toWorkspace(v)
  if (workspace === null || !isRecord(v)) {
    return null
  }
  return { ...workspace, isOwner: v.is_owner === true }
}

// 入っているワークスペースを、入った順に聞く。
export async function fetchWorkspaces(signal?: AbortSignal): Promise<ApiResult<WorkspaceListItem[]>> {
  const userId = expectedUser()
  const asked = askOrder()
  const result = await request<unknown>('GET', '/api/workspaces', undefined, signal)
  const list = convertResult(result, (data) => (isRecord(data) ? toList(data.workspaces, toListItem) : null))
  if (list.ok && userId !== null) {
    // 一覧から消えていたら、外されている（そのワークスペースを開いていない画面では、ここで分かる。L-191 の問 63）。
    noteWorkspaceList(userId, list.data.map((w) => w.id), asked)
  }
  return list
}

// ワークスペース 1 つを聞く。メンバーでない・ないときは、code が not_found の失敗が返る。
// 自分がキックされた・やめたワークスペースなら、code は kicked・left（Q-85）。
export async function fetchWorkspace(id: number, signal?: AbortSignal): Promise<ApiResult<WorkspaceDetail>> {
  const userId = expectedUser()
  const asked = askOrder()
  const result = await request<unknown>('GET', `/api/workspaces/${id}`, undefined, signal)
  const detail = convertResult(result, (data): WorkspaceDetail | null => {
    if (!isRecord(data)) {
      return null
    }
    const workspace = toWorkspace(data.workspace)
    const conversations = toList(data.conversations, toConversation)
    // dms がない返事（かたまり 11 より前の形）は、DM なしとして読む。あって形が違うときは断る。
    const dms = data.dms === undefined ? [] : toList(data.dms, toDmItem)
    if (workspace === null || conversations === null || dms === null) {
      return null
    }
    // is_owner が付いていない・形が違う返事は、オーナーでないものとして扱う（入り口を出さない側に倒す）。
    return {
      workspace,
      conversations,
      dms,
      isOwner: data.is_owner === true,
      channelCount: isCount(data.channel_count) ? data.channel_count : null,
      channelLimit: isId(data.channel_limit) ? data.channel_limit : null,
    }
  })
  // 読めた＝メンバー、「見つかりません」＝メンバーでない。キックされた・やめた（kicked・left）は、client.ts が印を付ける。
  if (userId !== null && detail.ok) {
    clearWorkspaceGone(userId, id, asked)
  } else if (userId !== null && !detail.ok && detail.error.kind === 'http' && detail.error.code === 'not_found') {
    markWorkspaceGone(userId, id)
  }
  return detail
}

// ワークスペースを作る（F-21）。clientKey は、同じ送信が 2 回届いても 1 つしか作らないための合言葉。
// afterId は、「もう 1 つ作る」のときだけ渡す：本人に見せた、前に作ったものの番号（L-105）。
// 少し前に同じ名前のものを作っていれば、code が recent_same の失敗が返る（recentWorkspaceOf で中身を読む）。
export async function createWorkspace(name: string, clientKey: string, afterId?: number): Promise<ApiResult<CreatedWorkspace>> {
  // afterId がないときは項目ごと省かれる（JSON にすると undefined は消える）。
  const result = await request<unknown>('POST', '/api/workspaces', { name, client_key: clientKey, after_id: afterId })
  return convertResult(result, (data) => {
    if (!isRecord(data) || !isId(data.general_conversation_id)) {
      return null
    }
    const workspace = toWorkspace(data.workspace)
    if (workspace === null) {
      return null
    }
    return { workspace, generalConversationId: data.general_conversation_id, replayed: isReplayed(result) }
  })
}

// 少し前に作っていた、同じ名前のワークスペース。
export type RecentWorkspace = Workspace & { generalConversationId: number }

// 「少し前に作っています」（recent_same）の断りから、前に作ったものを読む。ほかの失敗・中身が読めないときは null。
export function recentWorkspaceOf(error: ApiError): RecentWorkspace | null {
  if (error.kind !== 'http' || error.code !== 'recent_same') {
    return null
  }
  const existing = error.raw?.existing
  const workspace = toWorkspace(existing)
  if (workspace === null || !isRecord(existing) || !isId(existing.general_conversation_id)) {
    return null
  }
  return { ...workspace, generalConversationId: existing.general_conversation_id }
}
