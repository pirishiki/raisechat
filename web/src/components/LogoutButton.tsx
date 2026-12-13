import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { logout } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'
import { DRAFTS_CHANGED_EVENT, hasUnsentMessages } from '../lib/messageDrafts.ts'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { announceLogout, forgetUserInTab } from '../lib/tabMemory.ts'

const FAILED_MESSAGE = 'ログアウトできませんでした。通信を確かめて、もう一度押してください。'

// 「ログアウト」のボタン（F-02）。失敗したときの文も、このボタンのそばに出す。
// 送れていないメッセージがあるときは、送る前に確かめる（Q-68。見た目は画面設計書「ログアウトの確かめ」）。
export function LogoutButton() {
  const { state, setLoggedOut, setLoggingOut } = useAuth()
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 確かめの枠を出しているか。
  const [confirming, setConfirming] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  // submitting（画面の表示用）は、書き換えが画面に出るまで少し間があるので、すぐ変わるこちらで確かめる。
  const submittingRef = useRef(false)
  const logoutButtonRef = useRef<HTMLButtonElement>(null)
  const confirmTextRef = useRef<HTMLParagraphElement>(null)
  // 確かめを閉じたあと、フォーカスを「ログアウト」へ戻すかどうか（閉じた結果が画面に出てから移す）。
  const returnFocusRef = useRef(false)

  useEffect(() => {
    if (confirming) {
      // 開いたら、フォーカスを確かめの文へ（何を確かめているかを、読み上げでも先に伝える）。
      confirmTextRef.current?.focus()
    } else if (returnFocusRef.current) {
      returnFocusRef.current = false
      // 枠の中にあったフォーカスは、枠が消えるとどこにもなくなる（ページの頭）。そのときだけ「ログアウト」へ戻す。
      // 自分でほかの所へ移っていた人（薄いメッセージの「取り消す」を押して入力欄へ移った、など）のフォーカスは、動かさない。
      const active = document.activeElement
      if (active === null || active === document.body) {
        logoutButtonRef.current?.focus()
      }
    }
  }, [confirming])

  // 確かめを出している間に、送れていなかったメッセージが送れた・取り消された（ほかの画面の操作・返事が届いた）。
  // 「送れていないメッセージがあります」が事実と違う文になるので、確かめを閉じて「ログアウト」へ戻す。
  // 送れていない分がまだあるなら、そのまま。
  useEffect(() => {
    if (!confirming || state.status !== 'authenticated') {
      return
    }
    const userId = state.user.id
    const onChanged = () => {
      if (!submittingRef.current && !hasUnsentMessages(userId)) {
        returnFocusRef.current = true
        setConfirming(false)
      }
    }
    window.addEventListener(DRAFTS_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(DRAFTS_CHANGED_EVENT, onChanged)
  }, [confirming, state])

  function closeConfirm() {
    // 送っている間は閉じない（押したボタンが消えて、フォーカスの行き場がなくなる。結果もそこに出す）。
    if (submittingRef.current) {
      return
    }
    returnFocusRef.current = true
    setConfirming(false)
  }

  function handlePress() {
    if (submittingRef.current || state.status !== 'authenticated') {
      return
    }
    if (confirming) {
      // 確かめを出している間に、もとの「ログアウト」をもう一度押した：確かめの文へ戻すだけ。
      confirmTextRef.current?.focus()
      return
    }
    // 送れていないメッセージ（送っている最中・送れなかった）があれば、消える前に確かめる。
    if (hasUnsentMessages(state.user.id)) {
      setError(null)
      setConfirming(true)
      return
    }
    void handleLogout()
  }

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
        // 自分で押してログアウトできたので、このタブに覚えた、押した人の分を全部消す（Q-67）。
        // 待っている間に画面が別の人に切り替わっていても、押した人の分は消す（押した人の分だけで、新しい人の分は触らない）。
        // 消してから、ほかのタブに知らせる（Q-69）。
        forgetUserInTab(userId)
        announceLogout(userId)
        // ログインしていない状態にする。ログインの画面への移動は、画面の外側（RequireAuth）が行う。
        // 待っている間に別の人の画面に切り替わっていたら、何も変えない（番号を渡して、中で比べる）。
        setLoggedOut(userId)
        return
      }
      if (!result.ok && result.error.kind === 'http' && result.error.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは、その人をログアウトさせていない。
        // このあと、外側が確かめ直して、新しい人の画面に作り直す。消さない（ログアウトしていない）。
        setError(USER_CHANGED_MESSAGE)
        return
      }
      // 失敗したのに「ログアウトしました」と見せない。サーバーには、まだ使える札が残っている。消さない。
      setError(FAILED_MESSAGE)
    } catch {
      setError(FAILED_MESSAGE)
    } finally {
      setLoggingOut(userId, false)
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  function handleConfirmKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeConfirm()
    }
  }

  return (
    <>
      {error !== null && !confirming && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}
      {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
          フォーカスが、ボタンから外れてどこにもなくなる）。押されても、handlePress の入り口で止める。 */}
      <button
        ref={logoutButtonRef}
        type="button"
        className="secondary"
        onClick={handlePress}
        aria-disabled={submitting}
        aria-expanded={confirming}
      >
        {submitting && !confirming ? 'ログアウトしています…' : 'ログアウト'}
      </button>
      {confirming && (
        <div className="invite-confirm" role="group" aria-label="ログアウトの確かめ" onKeyDown={handleConfirmKeyDown}>
          <p ref={confirmTextRef} tabIndex={-1}>
            送れていないメッセージがあります。ログアウトすると消えます。
          </p>
          {error !== null && (
            <p role="alert" className="alert-box">
              {error}
            </p>
          )}
          <div className="invite-actions">
            <button type="button" className="danger" onClick={() => void handleLogout()} aria-disabled={submitting}>
              {submitting ? 'ログアウトしています…' : 'ログアウトする'}
            </button>
            <button type="button" className="secondary" onClick={closeConfirm} aria-disabled={submitting}>
              キャンセル
            </button>
          </div>
        </div>
      )}
    </>
  )
}
