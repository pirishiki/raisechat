import { useRef, useState } from 'react'
import { logout, type User } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'

// ログインしたあとの、仮の画面。
// 「ワークスペースを作る」画面（S-04）は次のかたまりで作るので、いまはその場所に、
// だれとしてログインしているかと、ログアウトのボタンだけを置く。
export function HomePage({ user }: { user: User }) {
  const { setLoggedOut } = useAuth()
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 2 回押しを止める（LoginPage と同じ理由）。
  const submittingRef = useRef(false)

  async function handleLogout() {
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      const result = await logout()
      // 「ログインしていない」と返ってきたときも、ログアウトできたのと同じ（ほかのタブで先にログアウトしていた）。
      const alreadyOut = !result.ok && result.error.kind === 'http' && result.error.code === 'unauthenticated'
      if (result.ok || alreadyOut) {
        // ログインしていない状態にする。ログインの画面への移動は、この画面の外側（RequireAuth）が行う。
        setLoggedOut()
        return
      }
      // 失敗したのに「ログアウトしました」と見せない。サーバーには、まだ使える札が残っている。
      setError('ログアウトできませんでした。通信を確かめて、もう一度押してください。')
    } catch {
      setError('ログアウトできませんでした。通信を確かめて、もう一度押してください。')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p>
        <strong>{user.displayName}</strong>
        <span className="sub">（@{user.loginId}）</span>
        さんとしてログインしています。
      </p>
      <p className="sub">ワークスペースを作る画面は、次に作ります。</p>

      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}

      <button type="button" className="secondary" onClick={handleLogout} disabled={submitting}>
        {submitting ? 'ログアウトしています…' : 'ログアウト'}
      </button>
    </main>
  )
}
