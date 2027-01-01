import { useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useLocation, useSearchParams } from 'react-router'
import { OnceLink } from '../components/OnceLink.tsx'
import { login } from '../api/auth.ts'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { InviteNotice } from '../components/InviteNotice.tsx'
import { PasswordInput } from '../components/PasswordInput.tsx'
import { invitePath, inviteTokenFromNext, isInviteRelogin, markAutoJoin } from '../lib/invite.ts'
import { readExpiredPick, subscribeExpiredPick } from '../lib/signState.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { carryNext, destinationAfterLogin, HOME_PATH, safeNext } from '../lib/next.ts'
import { PolicyLinks } from '../components/PolicyLinks.tsx'

// 失敗を、画面に出す文に直す。
function errorMessage(error: ApiError): string {
  if (error.kind === 'network') {
    return '送れませんでした。通信を確かめて、もう一度「ログイン」を押してください。'
  }
  switch (error.code) {
    case 'invalid_credentials':
      return 'ユーザー ID かパスワードが違います。'
    case 'locked': {
      // 残りは分に直して切り上げる（30 秒残っているのに「0 分」と言わない）。
      const minutes = Math.max(1, Math.ceil((error.retryAfterSeconds ?? 0) / 60))
      return `間違いが続いたため、ログインを止めています。あと約 ${minutes} 分で、また試せます。`
    }
    case 'login_unavailable':
      // サーバーが、間違いの数を確かめられない（Redis に届かない）ので、ログインを止めている（F-02）。
      // パスワードが合っているかは、まだ確かめられていない。入力は残して、もう一度押してもらう。
      return '今はログインできません。少ししてから、もう一度「ログイン」を押してください。'
    default:
      return error.message !== '' ? error.message : 'ログインできませんでした。少ししてから、もう一度試してください。'
  }
}

// S-02 ログイン（F-02）。
export function LoginPage() {
  const { setUser, recheck } = useAuth()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  // submitting（画面の表示用）は、書き換えが画面に出るまで少し間があるので、すぐ変わるこちらで確かめる。
  const submittingRef = useRef(false)
  const passwordRef = useRef<HTMLInputElement>(null)
  // 返事を待つ間に、ほかの画面（登録の画面など）へ移ったかを見る札と、そのときの失敗の出し先
  // （ログイン前の画面の共通の枠。画面設計書 4.8「離れたあとの知らせの枠」・Q-341）。
  const aliveRef = useAliveRef()
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()
  // ログインが切れたあとに、開いたままだった窓でファイルが選ばれた（Q-1020）。この画面の外に持つ：登録の画面へ移って戻っても残す。
  const expiredPick = useSyncExternalStore(subscribeExpiredPick, readExpiredPick)

  // 登録の画面へのリンクにも、戻り先を持ちこす。
  const next = searchParams.get('next')
  const signupPath = carryNext('/signup', searchParams)
  // 戻り先が、本当に使われるものか（このアプリの中の場所か）。外のサイトなどは無視されるので、知らせも出さない。
  const hasNext = next !== null && safeNext(next) !== HOME_PATH
  // 戻り先が招待リンクなら、そのリンクの文字（招待リンクから来た人）。
  // S-03 でログインが切れて来た人（Q-308・Q-327）は、「招待リンクから来た」の入り方ではないので、招待の扱いをしない
  // （「そのまま参加する」の印を置かず、「ログインが必要です。…」の知らせを出す。戻り先の招待リンクは、そのまま使う）。
  const nextToken = inviteTokenFromNext(next)
  const inviteToken = isInviteRelogin(location.state, nextToken) ? null : nextToken

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    // 送る前に、パスワードを隠した状態に戻す（A-09）。
    // 見せたまま（普通の文字の入力のまま）送ると、ブラウザがパスワードの入力だと分からず、
    // 保存の案内が出なかったり、入力の履歴にパスワードが残ったりする恐れがある。
    // flushSync は「いますぐ画面に反映する」。普通の書き換えは少しあとになり、送るのに間に合わないため。
    flushSync(() => setPasswordVisible(false))
    setSubmitting(true)
    setError(null)
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 枠の文にパスワードは入れない（サーバーの理由だけ）。
    const awayOp = beginAway('login', '', true)
    const failedAway = (error: Parameters<typeof awayOp.fail>[1]) => awayOp.fail('ログインできませんでした。', error)
    try {
      const result = await login(loginId, password)
      if (result.ok) {
        // 招待リンクから来て、この画面で自分でログインした人は、確かめなしでそのまま参加する（Q-45）。
        // 招待の画面に移る前に、その印を置く。
        // 置くのは、このあと本当に招待の画面へ移るときだけ（「誰の戻り先か」が別の人のものだと、
        // 最初の画面へ移る。そのときに印だけが残ると、あとで同じリンクを開いたときに効いてしまう）。
        // 離れたあとにログインできたときは、置かない（知らないうちに参加させない。Q-343）。
        if (
          !away() &&
          inviteToken !== null &&
          destinationAfterLogin(next, searchParams.get('for'), result.data.id) === invitePath(inviteToken)
        ) {
          markAutoJoin(inviteToken, result.data.id)
        }
        // ログインした状態にする。行き先（戻り先か、普通の行き先）への移動は、この画面の外側（GuestOnly）が行う。
        setUser(result.data)
        return
      }
      if (result.error.kind === 'http' && result.error.code === 'already_logged_in') {
        // 別のタブでログインしていた。画面はそのままで確かめ直す。ログインした状態になれば、外側が中の画面に移す。
        // 確かめている間に状態がまた変わった（ログアウトされた）・確かめられなかったときは、
        // 入力を残したまま、もう一度押してもらう。
        if ((await recheck()) !== 'authenticated') {
          if (away()) {
            failedAway(null)
          } else {
            setError('ログインの状態を確かめられませんでした。もう一度「ログイン」を押してください。')
          }
        }
        return
      }
      if (away()) {
        failedAway(result.error)
        return
      }
      setError(errorMessage(result.error))
      // パスワードが違ったときは、入れ直せるように空にして、そこへ移す。
      // 送れなかったときは、入力をそのまま残す（もう一度押すだけですむように）。
      if (result.error.kind === 'http' && result.error.code === 'invalid_credentials') {
        setPassword('')
        passwordRef.current?.focus()
      }
    } catch {
      if (away()) {
        failedAway(null)
      } else {
        setError('ログインできませんでした。少ししてから、もう一度試してください。')
      }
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
      {/* 招待リンクから来た人には、招待の知らせを出す（S-02）。 */}
      {inviteToken !== null ? (
        <InviteNotice key={inviteToken} token={inviteToken} action="ログイン" hint={location.state} />
      ) : (
        hasNext && <p className="info-box">ログインが必要です。ログインすると、元の画面に戻ります。</p>
      )}

      {/* ファイル名は出さない（次に、別の人がこの画面を見るかもしれない）。 */}
      {expiredPick && (
        <p role="alert" className="info-box">
          ログインが切れたため、選んだファイルは添付していません。
        </p>
      )}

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
            onChange={(e) => submittingRef.current || setLoginId(e.target.value)}
            // 応答を待つ間は、書き換えられない（待つ間に直した分が、前の送信の応答で消えないように。Q-548）。
            readOnly={submitting}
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
            onChange={(e) => submittingRef.current || setPassword(e.target.value)}
            readOnly={submitting}
            autoComplete="current-password"
          />
        </div>

        {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
            フォーカスが、ボタンから外れてどこにもなくなる）。押されても、送る処理の入り口で止める。 */}
        <button type="submit" className="primary" aria-disabled={submitting}>
          {submitting ? 'ログインしています…' : 'ログイン'}
        </button>
      </form>

      <p className="switch">
        {/* state は、招待リンクから来たときの覚え書き（ワークスペースの名前）。登録の画面にも持ちこす。 */}
        はじめての人は{' '}
        <OnceLink swap to={signupPath} state={location.state}>
          新規登録
        </OnceLink>
      </p>
      <PolicyLinks />
    </main>
  )
}
