import { useRef, useState } from 'react'
import { logout } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'

// 「ログアウト」のボタン（F-02）。失敗したときの文も、このボタンのそばに出す。
export function LogoutButton() {
  const { state, setLoggedOut, setLoggingOut } = useAuth()
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  // submitting（画面の表示用）は、書き換えが画面に出るまで少し間があるので、すぐ変わるこちらで確かめる。
  const submittingRef = useRef(false)

  async function handleLogout() {
    // 押した人。このボタンは、ログインしている人の画面にしか出ない。
    if (submittingRef.current || state.status !== 'authenticated') {
      return
    }
    const userId = state.user.id
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    // 送っている間の印。返事より先に、確かめ直しが「ログインしていない」と気づいたときに使う（AuthProvider）。
    setLoggingOut(userId, true)
    try {
      const result = await logout()
      // 「ログインしていない」と返ってきたときも、ログアウトできたのと同じ（ほかのタブで先にログアウトしていた）。
      const alreadyOut = !result.ok && result.error.kind === 'http' && result.error.code === 'unauthenticated'
      if (result.ok || alreadyOut) {
        // ログインしていない状態にする。ログインの画面への移動は、画面の外側（RequireAuth）が行う。
        // 待っている間に別の人の画面に切り替わっていたら、何も変えない（番号を渡して、中で比べる）。
        setLoggedOut(userId)
        return
      }
      if (!result.ok && result.error.kind === 'http' && result.error.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは、その人をログアウトさせていない。
        // このあと、外側が確かめ直して、新しい人の画面に作り直す。
        setError(USER_CHANGED_MESSAGE)
        return
      }
      // 失敗したのに「ログアウトしました」と見せない。サーバーには、まだ使える札が残っている。
      setError('ログアウトできませんでした。通信を確かめて、もう一度押してください。')
    } catch {
      setError('ログアウトできませんでした。通信を確かめて、もう一度押してください。')
    } finally {
      setLoggingOut(userId, false)
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <>
      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}
      {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
          フォーカスが、ボタンから外れてどこにもなくなる）。押されても、handleLogout の入り口で止める。 */}
      <button type="button" className="secondary" onClick={handleLogout} aria-disabled={submitting}>
        {submitting ? 'ログアウトしています…' : 'ログアウト'}
      </button>
    </>
  )
}
