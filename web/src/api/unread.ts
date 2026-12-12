import { request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toList } from './workspaces.ts'

// 未読（F-41）の呼び出し。

// 会話 1 つの未読。count は未読の数（サーバーが 100 で数えるのをやめる。Q-158）。
export type UnreadConversation = {
  conversationId: number
  // DM か。DM の数だけを、ワークスペースの印の数字・タブのタイトルに足す（Q-160）。
  isDm: boolean
  count: number
  // 自分宛てのメンションの数（100 で止まる。F-42）。未読が 0 でも 1 以上のことがある（Q-167）。
  // DM では、未読の数に入らないもの（関わっていないスレッドの返信）だけ（Q-176）。
  // 届かないとき（かたまり 13 より前の形）は 0。
  mentionCount: number
  // 自分の「どこまで読んだか」と、読んだ瞬間の会話の一番新しい通し番号。
  readSeq: number
  lastSeq: number
}

// ワークスペース 1 つの未読。conversations は、未読のある会話だけ。
export type UnreadWorkspace = {
  workspaceId: number
  conversations: UnreadConversation[]
}

// 0 以上の、安全に扱える整数か。
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

function toConversation(v: unknown): UnreadConversation | null {
  if (
    !isRecord(v) ||
    !isId(v.conversation_id) ||
    (v.kind !== 'channel' && v.kind !== 'dm') ||
    !isCount(v.count) ||
    !(v.mention_count === undefined || isCount(v.mention_count)) ||
    !isCount(v.read_seq) ||
    !isCount(v.last_seq)
  ) {
    return null
  }
  return {
    conversationId: v.conversation_id,
    isDm: v.kind === 'dm',
    count: v.count,
    // DM のメンションは、サーバーが未読の数に入らない分（関わっていないスレッドの返信）だけを数えて返す（Q-176）。
    // そのまま使えば、未読の数と二重にならない。
    mentionCount: isCount(v.mention_count) ? v.mention_count : 0,
    readSeq: v.read_seq,
    lastSeq: v.last_seq,
  }
}

function toWorkspace(v: unknown): UnreadWorkspace | null {
  if (!isRecord(v) || !isId(v.workspace_id)) {
    return null
  }
  const conversations = toList(v.conversations, toConversation)
  return conversations === null ? null : { workspaceId: v.workspace_id, conversations }
}

// 入っているワークスペース全部の未読を聞く（Q-155）。
export async function fetchUnread(signal?: AbortSignal): Promise<ApiResult<UnreadWorkspace[]>> {
  const result = await request<unknown>('GET', '/api/unread', undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toList(data.workspaces, toWorkspace) : null))
}

// 会話を、通し番号 seq まで既読にする（Q-153）。入っていない会話では、サーバーは何もせず 204 を返す（Q-162）。
// 返事の中身は使わない（読み直しで今の中身を取る）。成功したかだけを返す。
export async function markRead(workspaceId: number, conversationId: number, seq: number): Promise<ApiResult<true>> {
  const result = await request<unknown>('POST', `/api/workspaces/${workspaceId}/conversations/${conversationId}/read`, {
    seq,
  })
  return result.ok ? { ok: true, data: true } : result
}
