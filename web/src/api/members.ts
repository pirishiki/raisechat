import { markWorkspaceGone } from '../lib/goneWorkspaces.ts'
import { expectedUser, request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toList } from './workspaces.ts'

// ワークスペースのメンバーの呼び出し（F-32 キック・A-05 やめる・A-02 オーナーを譲る）。

// メンバーの一覧の 1 人（S-07 の「メンバー」）。
export type WorkspaceMember = {
  id: number
  loginId: string
  displayName: string
  isOwner: boolean
}

function toMember(v: unknown): WorkspaceMember | null {
  if (!isRecord(v) || !isId(v.id) || typeof v.login_id !== 'string' || typeof v.display_name !== 'string') {
    return null
  }
  return { id: v.id, loginId: v.login_id, displayName: v.display_name, isOwner: v.is_owner === true }
}

// 中身のない成功の返事を、そのまま成功にする。
function toVoid(result: ApiResult<unknown>): ApiResult<void> {
  return result.ok ? { ok: true, data: undefined } : result
}

// メンバーの一覧を聞く（オーナーだけ）。オーナーでないときは code が not_owner の失敗が返る。
export async function fetchMembers(workspaceId: number, signal?: AbortSignal): Promise<ApiResult<WorkspaceMember[]>> {
  const result = await request<unknown>('GET', `/api/workspaces/${workspaceId}/members`, undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toList(data.members, toMember) : null))
}

// clientKey は、合言葉（Q-90）。確かめを開いたときに 1 つ作り、届かなかったときの押し直しでは同じものを送る。
// 同じ合言葉の 2 回目は、サーバーが何も変えずに成功を返す（返事が届かない間に相手が入り直した・譲り返したときに、
// もう一度キック・やめる・譲るをしないため）。

// メンバーをキックする（オーナーだけ）。もうキックされている人なら、成功が返る（C-04）。
export async function kickMember(workspaceId: number, userId: number, clientKey: string): Promise<ApiResult<void>> {
  return toVoid(
    await request<unknown>('POST', `/api/workspaces/${workspaceId}/members/${userId}/kick`, { client_key: clientKey }),
  )
}

// ワークスペースをやめる。もうやめていれば、成功が返る（C-04）。
export async function leaveWorkspace(workspaceId: number, clientKey: string): Promise<ApiResult<void>> {
  const userId = expectedUser()
  const result = toVoid(await request<unknown>('POST', `/api/workspaces/${workspaceId}/leave`, { client_key: clientKey }))
  if (result.ok && userId !== null) {
    // やめられた。一覧の読み直しを待たずに、外れたと分かる（lib/goneWorkspaces.ts）。
    // やめたあとに入り直していた（前の「やめる」の返事が届かず、同じ合言葉でもう一度送った）時も成功が返るが、次の一覧で外れる。
    markWorkspaceGone(userId, workspaceId)
  }
  return result
}

// オーナーを譲る（オーナーだけ）。もう相手がオーナーなら、成功が返る（C-04）。
export async function transferOwner(workspaceId: number, userId: number, clientKey: string): Promise<ApiResult<void>> {
  return toVoid(
    await request<unknown>('POST', `/api/workspaces/${workspaceId}/owner`, { user_id: userId, client_key: clientKey }),
  )
}
