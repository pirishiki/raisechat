import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useLocation, useSearchParams } from 'react-router'
import { OnceLink } from '../components/OnceLink.tsx'
import { login } from '../api/auth.ts'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { ExpiredPickNotice } from '../components/ExpiredPickNotice.tsx'
import { InviteNotice } from '../components/InviteNotice.tsx'
import { PasswordInput } from '../components/PasswordInput.tsx'
import { invitePath, inviteTokenFromNext, isInviteRelogin, markAutoJoin } from '../lib/invite.ts'
import { useScreenTopFocus } from '../lib/screenTop.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { useFieldRefusals } from '../awayNotice/useFieldRefusals.ts'
import { carryNext, destinationAfterLogin, HOME_PATH, safeNext } from '../lib/next.ts'
import { PolicyLinks } from '../components/PolicyLinks.tsx'
import { SteadyText } from '../components/SteadyText.tsx'

// 頭（「ログインできませんでした。」）の後ろに付ける理由を、この画面の言い方に直す。ほかの失敗は、共通の決まりのまま（awayReason）。
function withReason(error: ApiError): ApiError {
  if (error.kind === 'network') {
    return error
  }
  switch (error.code) {
    case 'locked': {
      // 残りは分に直して切り上げる（30 秒残っているのに「0 分」と言わない）。
      const minutes = Math.max(1, Math.ceil((error.retryAfterSeconds ?? 0) / 60))
      return { ...error, message: `間違いが続いたため、ログインを止めています。あと約 ${minutes} 分で、また試せます。` }
    }
    case 'login_unavailable':
      // サーバーが、間違いの数を確かめられない（Redis に届かない）ので、ログインを止めている（F-02）。
      // パスワードが合っているかは、まだ確かめられていない。入力は残して、もう一度押してもらう。
      return { ...error, message: '今はログインできません。少ししてから、もう一度「ログイン」を押してください。' }
    default:
      return error
  }
}

const LEAD = 'ログインできませんでした。'

// S-02 ログイン（F-02）。
export function LoginPage() {
  const { setUser, recheck } = useAuth()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う。
  // submitting（画面の表示用）は、書き換えが画面に出るまで少し間があるので、すぐ変わるこちらで確かめる。
  const submittingRef = useRef(false)
  const loginIdRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  // 知らせの「閉じる」のあとの行き先：最後にいた欄（見出しではなく。すぐ打ち直せるように。表⑭「ログイン」）。
  const lastFieldRef = useRef<HTMLInputElement | null>(null)
  useScreenTopFocus((keepScroll) => (lastFieldRef.current ?? loginIdRef.current)?.focus({ preventScroll: keepScroll }))
  // 失敗は、いつも上の知らせの枠に出す（画面の中に文を足すと、下の欄とボタンが動く。L-203 の K24・Q-1036）。
  const refusals = useFieldRefusals<'loginId' | 'password'>()
  // 返事を待つ間に、ほかの画面（登録の画面など）へ移ったかを見る札（離れたあとの返事で、フォーカスと入力を動かさない・参加の印を置かない）。
  const aliveRef = useAliveRef()
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()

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
    refusals.forget()
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 枠の文にパスワードは入れない（サーバーの理由だけ）。
    const awayOp = beginAway('login')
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
          awayOp.fail(LEAD, { ...result.error, message: 'ログインの状態を確かめられませんでした。もう一度「ログイン」を押してください。' })
        }
        return
      }
      if (result.error.kind === 'http' && result.error.code === 'invalid_credentials') {
        // どちらが違うかは言わない（F-02）ので、どちらの欄を打ち直しても消す。
        const wrong = [{ fields: ['loginId', 'password'] as const, text: 'ユーザー ID かパスワードが違います。' }]
        if (away()) {
          refusals.refuse(awayOp, LEAD, wrong)
        } else {
          // パスワードが違ったときは、入れ直せるように空にして、そこへ移す。
          // ほかの失敗では、入力をそのまま残す（もう一度押すだけですむように）。
          setPassword('')
          refusals.refuse(awayOp, LEAD, wrong, passwordRef.current)
        }
        return
      }
      awayOp.fail(LEAD, withReason(result.error))
    } catch {
      awayOp.fail(LEAD, null)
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

      <ExpiredPickNotice />

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="login-id">ユーザー ID</label>
          <input
            id="login-id"
            name="username"
            type="text"
            ref={loginIdRef}
            onFocus={(e) => void (lastFieldRef.current = e.target)}
            value={loginId}
            onChange={(e) => {
              if (!submittingRef.current) {
                refusals.typed('loginId')
                setLoginId(e.target.value)
              }
            }}
            aria-invalid={refusals.invalid('loginId')}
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
            onFocus={(e) => void (lastFieldRef.current = e.target)}
            value={password}
            onChange={(e) => {
              if (!submittingRef.current) {
                refusals.typed('password')
                setPassword(e.target.value)
              }
            }}
            aria-invalid={refusals.invalid('password')}
            readOnly={submitting}
            autoComplete="current-password"
          />
        </div>

        {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
            フォーカスが、ボタンから外れてどこにもなくなる）。押されても、送る処理の入り口で止める。 */}
        <button type="submit" className="primary" aria-disabled={submitting}>
          <SteadyText now={submitting ? 'ログインしています…' : 'ログイン'} all={['ログイン', 'ログインしています…']} />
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
