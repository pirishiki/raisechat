import { createContext, useContext } from 'react'
import type { User } from '../api/auth.ts'

// ログインの状態。
// loading: まだサーバーに聞いているところ / anonymous: ログインしていない
// authenticated: ログインしている / error: サーバーに聞けなかった
export type AuthState =
  | { status: 'loading' }
  // loggedOut は、この画面で自分からログアウトしたとき true。ログインの画面へ移すときに、戻り先を付けない。
  | { status: 'anonymous'; loggedOut?: boolean }
  | { status: 'authenticated'; user: User }
  | { status: 'error' }

export type AuthContextValue = {
  state: AuthState
  // ログイン・登録に成功したときに呼ぶ。
  setUser: (user: User) => void
  // ログアウトしたときに呼ぶ。
  setLoggedOut: () => void
  // サーバーに聞き直す。聞いている間は「読みこんでいます」を出すので、中の画面（入力中の文）は消える。
  // 「サーバーに届きません」の画面の「もう一度試す」で使う。
  reload: () => void
  // 画面はそのままで、うしろでサーバーに聞き、変わっていたら状態を直す。入力中の文を消さない。
  recheck: () => Promise<RecheckResult>
}

// 確かめ直しの結果。unknown は、確かめられなかった（通信が切れている・途中でやめた）とき。
export type RecheckResult = 'authenticated' | 'anonymous' | 'unknown'

export const AuthContext = createContext<AuthContextValue | null>(null)

// ログインの状態を使う。AuthProvider の中でだけ使える。
export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext)
  if (value === null) {
    throw new Error('useAuth は AuthProvider の中で使ってください')
  }
  return value
}
