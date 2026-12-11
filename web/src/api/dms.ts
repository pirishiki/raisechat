import { request, type ApiResult } from './client.ts'
import { convertResult, isId, isRecord, toList } from './workspaces.ts'

// DM（F-12）の呼び出し。

// DM の相手を選ぶための、今のメンバー 1 人（Q-133）。
export type Person = {
  id: number
  loginId: string
  displayName: string
}

function toPerson(v: unknown): Person | null {
  if (!isRecord(v) || !isId(v.id) || typeof v.login_id !== 'string' || typeof v.display_name !== 'string') {
    return null
  }
  return { id: v.id, loginId: v.login_id, displayName: v.display_name }
}

// 今のメンバーの一覧を聞く（オーナーでなくても聞ける。自分も入っている）。並びは、サーバーが決めた表示名の順。
export async function fetchPeople(workspaceId: number, signal?: AbortSignal): Promise<ApiResult<Person[]>> {
  const result = await request<unknown>('GET', `/api/workspaces/${workspaceId}/people`, undefined, signal)
  return convertResult(result, (data) => (isRecord(data) ? toList(data.people, toPerson) : null))
}

// DM を開く。もうあれば、その DM の番号が返る（Q-130。何度送っても同じなので、合言葉は付けない）。
// 相手がやめた・キックされていたら code が target_not_member、自分宛てなら dm_self の失敗が返る。
export async function startDm(workspaceId: number, userId: number): Promise<ApiResult<number>> {
  const result = await request<unknown>('POST', `/api/workspaces/${workspaceId}/dms`, { user_id: userId })
  return convertResult(result, (data) => (isRecord(data) && isId(data.conversation_id) ? data.conversation_id : null))
}
