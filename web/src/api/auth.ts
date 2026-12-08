import { request, type ApiResult } from './client.ts'

// ログインしている人。
export type User = {
  id: number
  loginId: string
  displayName: string
}

// サーバーの返事の形（名前が login_id のように _ でつながっている）。
type SessionResponse = {
  user: { id: number; login_id: string; display_name: string }
}

// サーバーの返事を、画面で使う形に直す。形がちがうときは null。
// サーバーとあいだの仕組みを信じきらず、ここで確かめる（形のちがう返事で、画面がこわれないように）。
function toUser(data: unknown): User | null {
  const user = (data as Partial<SessionResponse> | undefined)?.user
  if (
    typeof user !== 'object' ||
    user === null ||
    typeof user.id !== 'number' ||
    typeof user.login_id !== 'string' ||
    typeof user.display_name !== 'string'
  ) {
    return null
  }
  return { id: user.id, loginId: user.login_id, displayName: user.display_name }
}

function toUserResult(result: ApiResult<unknown>): ApiResult<User> {
  if (!result.ok) {
    return result
  }
  const user = toUser(result.data)
  if (user === null) {
    // 成功の返事なのに中身が読めない。あいだの仕組みが別の返事を返したとき。
    return { ok: false, error: { kind: 'network' } }
  }
  return { ok: true, data: user }
}

// いまログインしている人を聞く。ログインしていなければ、code が unauthenticated の失敗が返る。
export async function fetchMe(signal?: AbortSignal): Promise<ApiResult<User>> {
  return toUserResult(await request<unknown>('GET', '/api/me', undefined, signal))
}

export type SignupInput = { loginId: string; displayName: string; password: string }

// 新規登録（F-01）。成功すると、ログインした状態になる。
export async function signup(input: SignupInput): Promise<ApiResult<User>> {
  return toUserResult(
    await request<unknown>('POST', '/api/signup', {
      login_id: input.loginId,
      display_name: input.displayName,
      password: input.password,
    }),
  )
}

// ログイン（F-02）。
export async function login(loginId: string, password: string): Promise<ApiResult<User>> {
  return toUserResult(await request<unknown>('POST', '/api/login', { login_id: loginId, password }))
}

// ログアウト（F-02）。この端末だけ。
export async function logout(): Promise<ApiResult<void>> {
  return request<void>('POST', '/api/logout')
}
