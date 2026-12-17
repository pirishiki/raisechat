import { act, render, waitFor } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../api/auth.ts'
import { AuthProvider } from './AuthProvider.tsx'
import { useAuth, type AuthContextValue } from './context.ts'

// AuthProvider の後片づけ（PR 前のレビューの直し。Q-344・2026-12-17）：
//   - ログインできたら、S-03 の「ログインが切れた」の印（Q-308・Q-327）を消す（/login から入り直したときも）
//   - 自分でログアウトしたら、同じ印を消す（ログインが切れたのではない）
//   - 人が替わったら、前の人の「保存していない変えた欄」（Q-320）を捨てる。同じ人なら残す
// 最初に聞く「ログインしているか」（fetchMe）は、ここで答えを決める。

const me = vi.hoisted(() => ({ user: null as User | null }))

vi.mock('../api/auth.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../api/auth.ts')>()
  return {
    ...real,
    fetchMe: vi.fn(async () =>
      me.user === null
        ? { ok: false, error: { kind: 'http', status: 401, code: 'unauthenticated', message: 'ログインしてください' } }
        : { ok: true, data: me.user },
    ),
  }
})

const taro: User = { id: 1, loginId: 'taro', displayName: '山田 太郎' }
const jiro: User = { id: 2, loginId: 'jiro', displayName: '鈴木 次郎' }

const EXPIRED_KEY = 'raisechat:invite-expired'
const draftKey = (id: number) => `raisechat:profile-draft:${id}`

let auth: AuthContextValue | null = null
// 画面の外（テスト）から、今の状態と関数を見るための部品。描いたあとに写す（描く途中で外の変数を書きかえない）。
function Probe() {
  const value = useAuth()
  useLayoutEffect(() => {
    auth = value
  })
  return null
}

function mount() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  )
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  auth = null
})
afterEach(() => {
  me.user = null
})

describe('AuthProvider の後片づけ：S-03 の「ログインが切れた」の印', () => {
  it('ログインできたら消す（招待リンクを通らずに /login から入り直したときも）', async () => {
    sessionStorage.setItem(EXPIRED_KEY, JSON.stringify({ token: 'abc', how: 'check' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    // ログインしていない間は、残す（S-03 を開き直したときに使う）
    expect(sessionStorage.getItem(EXPIRED_KEY)).not.toBeNull()
    act(() => auth?.setUser(taro))
    await waitFor(() => expect(sessionStorage.getItem(EXPIRED_KEY)).toBeNull())
  })

  it('自分でログアウトしたら消す（ログインが切れたのではない）', async () => {
    me.user = taro
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
    sessionStorage.setItem(EXPIRED_KEY, JSON.stringify({ token: 'abc', how: 'check' }))
    act(() => auth?.setLoggedOut(1))
    await waitFor(() => expect(auth?.state).toEqual({ status: 'anonymous', loggedOut: true }))
    expect(sessionStorage.getItem(EXPIRED_KEY)).toBeNull()
  })
})

describe('AuthProvider の後片づけ：保存していない変えた欄（Q-320）', () => {
  it('別の人がログインしたら、前の人の分を捨てる', async () => {
    sessionStorage.setItem(draftKey(1), JSON.stringify({ displayName: '山田 太郎直し' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    act(() => auth?.setUser(jiro))
    await waitFor(() => expect(sessionStorage.getItem(draftKey(1))).toBeNull())
  })

  it('同じ人がログインし直したら、残す（S-08 を開くと戻る）', async () => {
    sessionStorage.setItem(draftKey(1), JSON.stringify({ displayName: '山田 太郎直し' }))
    mount()
    await waitFor(() => expect(auth?.state.status).toBe('anonymous'))
    act(() => auth?.setUser(taro))
    await waitFor(() => expect(auth?.state.status).toBe('authenticated'))
    expect(sessionStorage.getItem(draftKey(1))).not.toBeNull()
  })
})
