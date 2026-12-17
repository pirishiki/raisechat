import { createContext, useContext } from 'react'
import type { User } from '../api/auth.ts'

// ログインの状態。
// loading: まだサーバーに聞いているところ / anonymous: ログインしていない
// authenticated: ログインしている / error: サーバーに聞けなかった
export type AuthState =
  | { status: 'loading' }
  // loggedOut は、この画面で自分からログアウトしたとき true。ログインの画面へ移すときに、戻り先を付けない。
  // previousUserId は、このタブで直前までログインしていた人（ログインが切れて、ここに来たとき）。
  // ログインの画面に付ける戻り先を、その人のものとして印を付けるのに使う（別の人がログインしたら、戻り先を使わない）。
  | { status: 'anonymous'; loggedOut?: boolean; previousUserId?: number }
  | { status: 'authenticated'; user: User }
  | { status: 'error' }

export type AuthContextValue = {
  state: AuthState
  // ログアウトを送っている最中の人の番号（いなければ null）。この間、その人のメッセージは送れない（Q-72）。
  loggingOutUserId: number | null
  // ログイン・登録に成功したときに呼ぶ。
  setUser: (user: User) => void
  // ログアウトできたときに呼ぶ。userId は、ログアウトを押した人。
  // 返事を待っている間に、この画面が別の人に切り替わっていたら、何もしない（新しい人をログアウトしたことにしない）。
  setLoggedOut: (userId: number) => void
  // ログアウトを送っている間、true にしておく。この間に確かめ直しが「ログインしていない」と気づいたら、
  // 「ログインが切れた」ではなく「自分でログアウトした」として扱う（戻り先を付けない）。
  // userId は、ログアウトを押した人。誰のログアウトかを持つ（待っている間に画面が別の人に切り替わっても、取り違えない）。
  setLoggingOut: (userId: number, inFlight: boolean) => void
  // サーバーに聞き直す。聞いている間は「読み込んでいます」を出すので、中の画面（入力中の文）は消える。
  // 「サーバーに届きません」の画面の「もう一度試す」で使う。
  reload: () => void
  // 画面はそのままで、後ろでサーバーに聞き、変わっていたら状態を直す。入力中の文を消さない。
  // signal を渡すと、それが止まったら（呼んだ画面が消えたら）答えを使わない（状態を変えず unknown を返す）。
  recheck: (signal?: AbortSignal) => Promise<RecheckResult>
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
