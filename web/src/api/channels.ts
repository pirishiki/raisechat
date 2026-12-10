import { request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toConversation, toList, type Conversation } from './workspaces.ts'

// チャンネルの呼び出し（F-22・F-23・F-33・A-06）。

// チャンネルに入っている人・招待できる人。
export type Person = {
  id: number
  loginId: string
  displayName: string
}

export type ChannelMembers = {
  members: Person[]
  // 招待できる人（プライベートチャンネルで、自分が入っているときだけ入る）。
  candidates: Person[]
}

function toPerson(v: unknown): Person | null {
  if (!isRecord(v) || !isId(v.id) || typeof v.login_id !== 'string' || typeof v.display_name !== 'string') {
    return null
  }
  return { id: v.id, loginId: v.login_id, displayName: v.display_name }
}

function conversationPath(workspaceId: number, conversationId: number): string {
  return `/api/workspaces/${workspaceId}/conversations/${conversationId}`
}

// チャンネルを作る（オーナーだけ）。clientKey は、同じ送信が 2 回届いても 1 つしか作らないための合言葉（C-04）。
export async function createChannel(
  workspaceId: number,
  input: { name: string; description: string; isPrivate: boolean },
  clientKey: string,
): Promise<ApiResult<Conversation>> {
  const result = await request<unknown>('POST', `/api/workspaces/${workspaceId}/channels`, {
    name: input.name,
    description: input.description,
    is_private: input.isPrivate,
    client_key: clientKey,
  })
  return convertResult(result, (data) => (isRecord(data) ? toConversation(data.conversation) : null))
}

// 中身のない成功の返事を、そのまま成功にする。
function toVoid(result: ApiResult<unknown>): ApiResult<void> {
  return result.ok ? { ok: true, data: undefined } : result
}

// チャンネルを削除する（オーナーだけ）。もう削除されていても、成功が返る。
export async function deleteChannel(workspaceId: number, conversationId: number): Promise<ApiResult<void>> {
  return toVoid(await request<unknown>('POST', `${conversationPath(workspaceId, conversationId)}/delete`))
}

// パブリックチャンネルに参加する。もう入っていても、成功が返る。
export async function joinChannel(workspaceId: number, conversationId: number): Promise<ApiResult<void>> {
  return toVoid(await request<unknown>('POST', `${conversationPath(workspaceId, conversationId)}/join`))
}

// チャンネルから抜ける。もう入っていなくても、成功が返る。
export async function leaveChannel(workspaceId: number, conversationId: number): Promise<ApiResult<void>> {
  return toVoid(await request<unknown>('POST', `${conversationPath(workspaceId, conversationId)}/leave`))
}

// 入っている人と、招待できる人を聞く。
export async function fetchChannelMembers(
  workspaceId: number,
  conversationId: number,
  signal?: AbortSignal,
): Promise<ApiResult<ChannelMembers>> {
  const result = await request<unknown>(
    'GET',
    `${conversationPath(workspaceId, conversationId)}/members`,
    undefined,
    signal,
  )
  return convertResult(result, (data) => {
    if (!isRecord(data)) {
      return null
    }
    const members = toList(data.members, toPerson)
    const candidates = toList(data.candidates, toPerson)
    return members === null || candidates === null ? null : { members, candidates }
  })
}

// プライベートチャンネルに、ワークスペースのメンバーを招待する。相手がもう入っていても、成功が返る。
export async function inviteToChannel(
  workspaceId: number,
  conversationId: number,
  userId: number,
): Promise<ApiResult<void>> {
  return toVoid(
    await request<unknown>('POST', `${conversationPath(workspaceId, conversationId)}/members`, { user_id: userId }),
  )
}
