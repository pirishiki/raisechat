import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { Link, useSearchParams } from 'react-router'
import { signup } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'
import { PasswordInput } from '../components/PasswordInput.tsx'

// サーバーが返す、入力の名前。
type FieldName = 'login_id' | 'display_name' | 'password'
type FieldErrors = Partial<Record<FieldName, string>>

// S-01 新規登録（F-01）。
// 入力の決まりは、サーバーだけが確かめる（決まりを 2 か所に書くと、片方だけ直し忘れて食いちがうため）。
// 画面は、決まりを入力の下に小さく出し、サーバーが返した理由をその入力の下に出す。
export function SignupPage() {
  const { setUser, recheck } = useAuth()
  const [searchParams] = useSearchParams()
  const [loginId, setLoginId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う（LoginPage と同じ理由）。
  const submittingRef = useRef(false)
  const inputRefs = {
    login_id: useRef<HTMLInputElement>(null),
    display_name: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
  }

  // ログインの画面へのリンクにも、戻り先を持ちこす。
  const next = searchParams.get('next')
  const loginPath = next === null ? '/login' : `/login?next=${encodeURIComponent(next)}`

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    // 送る前に、パスワードをかくした状態に戻す（A-09。理由は LoginPage と同じ：
    // 見せたまま送ると、ブラウザがパスワードの入力だと分からず、保存の案内が出ないなどのおそれがある）。
    flushSync(() => setPasswordVisible(false))
    setSubmitting(true)
    setError(null)
    setFieldErrors({})
    try {
      const result = await signup({ loginId, displayName, password })
      if (result.ok) {
        // ログインした状態にする。行き先への移動は、この画面の外側（GuestOnly）が行う。
        setUser(result.data)
        return
      }

      const err = result.error
      if (err.kind === 'network') {
        // 送れなかっただけなので、入力はパスワードもふくめて残す。
        setError('送れませんでした。通信を確かめて、もう一度「登録する」を押してください。')
        return
      }
      if (err.code === 'already_logged_in') {
        // 別のタブでログインしていた。画面はそのままで確かめ直す。ログインした状態になれば、外側が中の画面に移す。
        // 確かめている間に状態がまた変わった（ログアウトされた）・確かめられなかったときは、
        // 入力を残したまま、もう一度押してもらう。
        if ((await recheck()) !== 'authenticated') {
          setError('ログインの状態を確かめられませんでした。もう一度「登録する」を押してください。')
        }
        return
      }
      if (err.code === 'validation' && err.fields !== undefined) {
        const fields: FieldErrors = {
          login_id: err.fields.login_id,
          display_name: err.fields.display_name,
          password: err.fields.password,
        }
        setFieldErrors(fields)
        // パスワードは入れ直してもらう（F-01）。ほかの入力は残す。
        setPassword('')
        // 上から見て、最初にまちがっている入力へ移す。パスワードは空にしたので、ほかにまちがいがなければそこへ。
        const first = (['login_id', 'display_name', 'password'] as const).find((name) => fields[name] !== undefined)
        inputRefs[first ?? 'password'].current?.focus()
        return
      }
      setError(err.message !== '' ? err.message : '登録できませんでした。少ししてから、もう一度試してください。')
    } catch {
      setError('登録できませんでした。少ししてから、もう一度試してください。')
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>新規登録</h2>

      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="signup-login-id">ユーザー ID</label>
          <input
            id="signup-login-id"
            name="username"
            type="text"
            ref={inputRefs.login_id}
            value={loginId}
            onChange={(e) => setLoginId(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            aria-describedby="signup-login-id-hint signup-login-id-error"
            aria-invalid={fieldErrors.login_id !== undefined}
          />
          <p id="signup-login-id-hint" className="hint">
            半角の英小文字・数字・_ で 3〜20 文字。ログインに使います。あとから変えられません。
          </p>
          {fieldErrors.login_id !== undefined && (
            <p id="signup-login-id-error" className="field-error" role="alert">
              {fieldErrors.login_id}
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="signup-display-name">表示名</label>
          <input
            id="signup-display-name"
            name="nickname"
            type="text"
            ref={inputRefs.display_name}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            autoComplete="nickname"
            aria-describedby="signup-display-name-hint signup-display-name-error"
            aria-invalid={fieldErrors.display_name !== undefined}
          />
          <p id="signup-display-name-hint" className="hint">
            1〜30 文字。ほかの人に見える名前です。あとから変えられます。
          </p>
          {fieldErrors.display_name !== undefined && (
            <p id="signup-display-name-error" className="field-error" role="alert">
              {fieldErrors.display_name}
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="signup-password">パスワード</label>
          <PasswordInput
            id="signup-password"
            name="password"
            visible={passwordVisible}
            onVisibleChange={setPasswordVisible}
            ref={inputRefs.password}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            aria-describedby="signup-password-hint signup-password-error signup-password-warning"
            aria-invalid={fieldErrors.password !== undefined}
          />
          <p id="signup-password-hint" className="hint">
            8〜72 文字。文字の種類は問いません。
          </p>
          {fieldErrors.password !== undefined && (
            <p id="signup-password-error" className="field-error" role="alert">
              {fieldErrors.password}
            </p>
          )}
          <p id="signup-password-warning" className="warning-box">
            パスワードを忘れると、自分で直す方法はありません。
          </p>
        </div>

        <button type="submit" className="primary" disabled={submitting}>
          {submitting ? '登録しています…' : '登録する'}
        </button>
      </form>

      <p className="switch">
        もう登録している人は <Link to={loginPath}>ログイン</Link>
      </p>
    </main>
  )
}
