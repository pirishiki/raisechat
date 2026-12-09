import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, useSearchParams } from 'react-router'
import { login } from '../api/auth.ts'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { PasswordInput } from '../components/PasswordInput.tsx'
import { carryNext, HOME_PATH, safeNext } from '../lib/next.ts'

// 失敗を、画面に出す文に直す。
function errorMessage(error: ApiError): string {
  if (error.kind === 'network') {
    return '送れませんでした。通信を確かめて、もう一度「ログイン」を押してください。'
  }
  switch (error.code) {
    case 'invalid_credentials':
      return 'ユーザー ID かパスワードがちがいます。'
    case 'locked': {
      // 残りは分に直して切り上げる（30 秒残っているのに「0 分」と言わない）。
      const minutes = Math.max(1, Math.ceil((error.retryAfterSeconds ?? 0) / 60))
      return `まちがいが続いたため、ログインを止めています。あと約 ${minutes} 分で、また試せます。`
    }
    default:
      return error.message !== '' ? error.message : 'ログインできませんでした。少ししてから、もう一度試してください。'
  }
}

// S-02 ログイン（F-02）。
export function LoginPage() {
  const { setUser, recheck } = useAuth()
  const [searchParams] = useSearchParams()
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  // submitting（画面の表示用）は、書きかえが画面に出るまで少し間があるので、すぐ変わるこちらで確かめる。
  const submittingRef = useRef(false)
  const passwordRef = useRef<HTMLInputElement>(null)

  // 登録の画面へのリンクにも、戻り先を持ちこす。
  const next = searchParams.get('next')
  const signupPath = carryNext('/signup', searchParams)
  // 戻り先が、本当に使われるものか（このアプリの中の場所か）。外のサイトなどは無視されるので、知らせも出さない。
  const hasNext = next !== null && safeNext(next) !== HOME_PATH

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    // 送る前に、パスワードをかくした状態に戻す（A-09）。
    // 見せたまま（ふつうの文字の入力のまま）送ると、ブラウザがパスワードの入力だと分からず、
    // 保存の案内が出なかったり、入力の履歴にパスワードが残ったりするおそれがある。
    // flushSync は「いますぐ画面に反映する」。ふつうの書きかえは少しあとになり、送るのに間に合わないため。
    flushSync(() => setPasswordVisible(false))
    setSubmitting(true)
    setError(null)
    try {
      const result = await login(loginId, password)
      if (result.ok) {
        // ログインした状態にする。行き先（戻り先か、ふつうの行き先）への移動は、この画面の外側（GuestOnly）が行う。
        setUser(result.data)
        return
      }
      if (result.error.kind === 'http' && result.error.code === 'already_logged_in') {
        // 別のタブでログインしていた。画面はそのままで確かめ直す。ログインした状態になれば、外側が中の画面に移す。
        // 確かめている間に状態がまた変わった（ログアウトされた）・確かめられなかったときは、
        // 入力を残したまま、もう一度押してもらう。
        if ((await recheck()) !== 'authenticated') {
          setError('ログインの状態を確かめられませんでした。もう一度「ログイン」を押してください。')
        }
        return
      }
      setError(errorMessage(result.error))
      // パスワードがちがったときは、入れ直せるように空にして、そこへ移す。
      // 送れなかったときは、入力をそのまま残す（もう一度押すだけですむように）。
      if (result.error.kind === 'http' && result.error.code === 'invalid_credentials') {
        setPassword('')
        passwordRef.current?.focus()
      }
    } catch {
      setError('ログインできませんでした。少ししてから、もう一度試してください。')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>ログイン</h2>

      {/* 開こうとしていた画面があって、ここに移ってきた人（C-01）。開いたままの画面でログインが切れていた人もここに来る。 */}
      {hasNext && <p className="info-box">ログインが必要です。ログインすると、元の画面に戻ります。</p>}

      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="login-id">ユーザー ID</label>
          <input
            id="login-id"
            name="username"
            type="text"
            value={loginId}
            onChange={(e) => setLoginId(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
          />
        </div>

        <div className="field">
          <label htmlFor="login-password">パスワード</label>
          <PasswordInput
            id="login-password"
            name="password"
            visible={passwordVisible}
            onVisibleChange={setPasswordVisible}
            ref={passwordRef}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </div>

        <button type="submit" className="primary" disabled={submitting}>
          {submitting ? 'ログインしています…' : 'ログイン'}
        </button>
      </form>

      <p className="switch">
        はじめての人は <Link to={signupPath}>新規登録</Link>
      </p>
    </main>
  )
}
