import { isReplayed, request, type ApiError, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toList, type Workspace } from './workspaces.ts'

// 招待リンク 1 つ（オーナーの一覧に出すもの）。
export type Invite = {
  id: number
  // リンクの文字。
  token: string
  // 期限までの残りの秒（サーバーが、返事を作ったときに数えたもの）。
  remainingSeconds: number
}

// 招待リンクを開いた人に見せるもの。
// joinable：このリンクで参加できる。member：もうメンバー（そのワークスペースを開く）。
export type InvitePreview =
  | { status: 'joinable'; workspaceName: string }
  | { status: 'member'; workspaceName: string; workspaceId: number }

// 参加した結果。
export type JoinedWorkspace = {
  workspace: Workspace
  // 全員のチャンネルの番号。参加したあと、ここを開く。
  generalConversationId: number
}

// リンクの文字の形（サーバーと同じ）。
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

// サーバーの返事を、画面で使う形に直す。形が違うときは null
// （形の違う返事で、画面が壊れないように。workspaces.ts と同じ流儀）。
function toInvite(v: unknown): Invite | null {
  if (
    !isRecord(v) ||
    !isId(v.id) ||
    typeof v.token !== 'string' ||
    !INVITE_TOKEN_PATTERN.test(v.token) ||
    typeof v.remaining_seconds !== 'number' ||
    !Number.isFinite(v.remaining_seconds)
  ) {
    return null
  }
  return { id: v.id, token: v.token, remainingSeconds: v.remaining_seconds }
}

// 今使えるリンクを、新しい順に聞く（オーナーだけ）。オーナーでないときは、code が not_found の失敗が返る。
export async function fetchInvites(workspaceId: number, signal?: AbortSignal): Promise<ApiResult<Invite[]>> {
  const result = await request<unknown>('GET', `/api/workspaces/${workspaceId}/invites`, undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toList(data.invites, toInvite) : null))
}

// 招待リンクを作る。clientKey は、同じ送信が 2 回届いても 1 つしか作らないための合言葉（C-04）。
// replayed は、新しく作らずに、前に作ったリンクが返ったとき true（Q-601）。
// afterId は、「もう 1 つ作る」のときだけ渡す：本人に見せた、前に作ったリンクの番号（L-105）。
// 少し前に作った、使えるリンクがあれば、code が recent_same の失敗が返る（recentInviteOf で中身を読む）。
export async function createInvite(
  workspaceId: number,
  clientKey: string,
  afterId?: number,
): Promise<ApiResult<{ invite: Invite; replayed: boolean }>> {
  const result = await request<unknown>('POST', `/api/workspaces/${workspaceId}/invites`, {
    client_key: clientKey,
    after_id: afterId,
  })
  return convertResult(result, (data) => {
    const invite = isRecord(data) ? toInvite(data.invite) : null
    return invite === null ? null : { invite, replayed: isReplayed(result) }
  })
}

// 「少し前に作っています」（recent_same）の断りから、前に作ったリンクの番号を読む。ほかの失敗・中身が読めないときは null。
export function recentInviteOf(error: ApiError): { id: number } | null {
  if (error.kind !== 'http' || error.code !== 'recent_same') {
    return null
  }
  const existing = error.raw?.existing
  return isRecord(existing) && isId(existing.id) ? { id: existing.id } : null
}

// 招待リンクを無効にする。もう無効・期限切れのリンクでも、成功が返る。
export async function revokeInvite(workspaceId: number, inviteId: number): Promise<ApiResult<void>> {
  const result = await request<unknown>('POST', `/api/workspaces/${workspaceId}/invites/${inviteId}/revoke`)
  return result.ok ? { ok: true, data: undefined } : result
}

// 招待リンクを確かめる。使えないときは、code が invite_unusable の失敗が返る。
export async function fetchInvitePreview(token: string, signal?: AbortSignal): Promise<ApiResult<InvitePreview>> {
  const result = await request<unknown>('GET', `/api/invites/${encodeURIComponent(token)}`, undefined, signal)
  return convertResult(result, (data): InvitePreview | null => {
    if (!isRecord(data) || typeof data.workspace_name !== 'string') {
      return null
    }
    if (data.status === 'joinable') {
      return { status: 'joinable', workspaceName: data.workspace_name }
    }
    if (data.status === 'member' && isId(data.workspace_id)) {
      return { status: 'member', workspaceName: data.workspace_name, workspaceId: data.workspace_id }
    }
    return null
  })
}

// 招待リンクで参加する。もう入っている人でも、成功が返る（何回送っても、1 回だけ入る）。
export async function joinInvite(token: string): Promise<ApiResult<JoinedWorkspace>> {
  const result = await request<unknown>('POST', `/api/invites/${encodeURIComponent(token)}/join`)
  return convertResult(result, (data) => {
    if (!isRecord(data) || !isId(data.general_conversation_id) || !isRecord(data.workspace)) {
      return null
    }
    const { id, name } = data.workspace
    if (!isId(id) || typeof name !== 'string') {
      return null
    }
    return { workspace: { id, name }, generalConversationId: data.general_conversation_id }
  })
}
