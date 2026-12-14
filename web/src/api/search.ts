import { request, type ApiResult } from './client.ts'
import { toMessage, type Message } from './messages.ts'
import { convertResult, isId, isRecord, toList } from './workspaces.ts'

// 検索の結果の会話（F-19「結果」）。name は、チャンネルの名前か、DM の相手の今の表示名。
export type SearchConversation = { id: number; kind: 'channel' | 'dm'; name: string; isPrivate: boolean }

// 検索の結果の 1 件。message は、会話を開いて読むときと同じ形（Q-217）。
export type SearchHit = { conversation: SearchConversation; message: Message }

// 検索の結果のひとまとまり（20 件ずつ）。cursor は、続きを聞くための印（続きがなければ空）。
export type SearchPage = { results: SearchHit[]; hasMore: boolean; cursor: string }

// 検索の条件（S-06。Q-248）。空の条件は送らない。
export type SearchConditions = { q: string; conversation: number | null; user: number | null }

function toHit(v: unknown): SearchHit | null {
  if (!isRecord(v) || !isRecord(v.conversation)) {
    return null
  }
  const c = v.conversation
  const message = toMessage(v.message)
  if (
    message === null ||
    !isId(c.id) ||
    (c.kind !== 'channel' && c.kind !== 'dm') ||
    typeof c.name !== 'string' ||
    typeof c.is_private !== 'boolean'
  ) {
    return null
  }
  return { conversation: { id: c.id, kind: c.kind, name: c.name, isPrivate: c.is_private }, message }
}

function toSearchPage(data: unknown): SearchPage | null {
  if (!isRecord(data) || typeof data.has_more !== 'boolean' || typeof data.cursor !== 'string') {
    return null
  }
  const results = toList(data.results, toHit)
  return results === null ? null : { results, hasMore: data.has_more, cursor: data.cursor }
}

// 条件を、呼び出しの場所の後ろに付ける形にする（記号を崩さないよう URLSearchParams で直す。S-06「場所と入り口」）。
export function searchQuery(c: SearchConditions, cursor?: string): string {
  const params = new URLSearchParams()
  if (c.q !== '') params.set('q', c.q)
  if (c.conversation !== null) params.set('conversation', String(c.conversation))
  if (c.user !== null) params.set('user', String(c.user))
  if (cursor !== undefined) params.set('cursor', cursor)
  return params.toString()
}

// 検索する（F-19・A-03）。cursor を付けると続きの 20 件。
export async function searchMessages(
  workspaceId: number,
  conditions: SearchConditions,
  cursor: string | undefined,
  signal?: AbortSignal,
): Promise<ApiResult<SearchPage>> {
  const result = await request<unknown>('GET', `/api/workspaces/${workspaceId}/search?${searchQuery(conditions, cursor)}`, undefined, signal)
  return convertResult(result, toSearchPage)
}

// 検索の結果の読み直しで、1 回に送れる番号の数（F-19「結果の読み直し」・Q-252）。
export const REFRESH_MAX_IDS = 100

// 出している結果を、今の中身で読み直す（F-19「結果の読み直し」）。読めない分は、返事に入らない。
export async function refreshSearchHits(workspaceId: number, ids: number[], signal?: AbortSignal): Promise<ApiResult<SearchHit[]>> {
  const result = await request<unknown>('GET', `/api/workspaces/${workspaceId}/messages?ids=${ids.join(',')}`, undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toList(data.results, toHit) : null))
}
