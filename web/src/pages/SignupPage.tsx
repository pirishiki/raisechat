import { useRef, useState, type FormEvent } from 'react'
import { flushSync } from 'react-dom'
import { useLocation, useSearchParams } from 'react-router'
import { OnceLink } from '../components/OnceLink.tsx'
import { signup } from '../api/auth.ts'
import { useAuth } from '../auth/context.ts'
import { ExpiredPickNotice } from '../components/ExpiredPickNotice.tsx'
import { InviteNotice } from '../components/InviteNotice.tsx'
import { PasswordInput } from '../components/PasswordInput.tsx'
import { invitePath, inviteTokenFromNext, isInviteRelogin, markAutoJoin } from '../lib/invite.ts'
import { carryNext, destinationAfterLogin } from '../lib/next.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { useFieldRefusals } from '../awayNotice/useFieldRefusals.ts'
import { PolicyConsent } from '../components/PolicyLinks.tsx'
import { SteadyText } from '../components/SteadyText.tsx'

// サーバーが返す、入力の名前（画面の上から順）。
const FIELDS = ['login_id', 'display_name', 'password'] as const
type FieldName = (typeof FIELDS)[number]

const LEAD = '登録できませんでした。'

// S-01 新規登録（F-01）。
// 入力の決まりは、サーバーだけが確かめる（決まりを 2 か所に書くと、片方だけ直し忘れて食い違うため）。
// 画面は、決まりを入力の下に小さく出し、サーバーが返した理由は上の知らせの枠に出す（欄の名前は、理由の文に入っている。L-203 の K24）。
export function SignupPage() {
  const { setUser, recheck } = useAuth()
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const [loginId, setLoginId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const refusals = useFieldRefusals<FieldName>()
  const [submitting, setSubmitting] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う（LoginPage と同じ理由）。
  const submittingRef = useRef(false)
  const inputRefs = {
    login_id: useRef<HTMLInputElement>(null),
    display_name: useRef<HTMLInputElement>(null),
    password: useRef<HTMLInputElement>(null),
  }

  // ログインの画面へのリンクにも、戻り先を持ちこす。
  const loginPath = carryNext('/login', searchParams)
  // 戻り先が招待リンクなら、そのリンクの文字（招待リンクから来た人）。
  // S-03 でログインが切れて来た人（Q-308・Q-327）は、「招待リンクから来た」の入り方ではないので、招待の扱いをしない
  // （「そのまま参加する」の印を置かず、その知らせも出さない。戻り先の招待リンクは、そのまま使う）。
  const nextToken = inviteTokenFromNext(searchParams.get('next'))
  const inviteToken = isInviteRelogin(location.state, nextToken) ? null : nextToken

  // 返事を待つ間に、ほかの画面（ログインの画面など）へ移ったかを見る札（離れたあとの返事で、フォーカスと入力を動かさない・参加の印を置かない）。
  const aliveRef = useAliveRef()
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (submittingRef.current) {
      return
    }
    submittingRef.current = true
    // 送る前に、パスワードを隠した状態に戻す（A-09。理由は LoginPage と同じ：
    // 見せたまま送ると、ブラウザがパスワードの入力だと分からず、保存の案内が出ないなどの恐れがある）。
    flushSync(() => setPasswordVisible(false))
    setSubmitting(true)
    refusals.forget()
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 枠の文にパスワードは入れない（サーバーの理由だけ）。
    const awayOp = beginAway('signup')
    try {
      const result = await signup({ loginId, displayName, password })
      if (result.ok) {
        // 招待リンクから来て、この画面で自分で登録した人は、確かめなしでそのまま参加する（Q-45）。
        // 招待の画面に移る前に、その印を置く。
        // 置くのは、このあと本当に招待の画面へ移るときだけ（「誰の戻り先か」が別の人のものだと、
        // 最初の画面へ移る。そのときに印だけが残ると、あとで同じリンクを開いたときに効いてしまう）。
        // 離れたあとに登録できたときは、置かない（知らないうちに参加させない。Q-343）。
        if (
          !away() &&
          inviteToken !== null &&
          destinationAfterLogin(searchParams.get('next'), searchParams.get('for'), result.data.id) ===
            invitePath(inviteToken)
        ) {
          markAutoJoin(inviteToken, result.data.id)
        }
        // ログインした状態にする。行き先への移動は、この画面の外側（GuestOnly）が行う。
        setUser(result.data)
        return
      }

      const err = result.error
      if (err.kind === 'http' && err.code === 'already_logged_in') {
        // 別のタブでログインしていた。画面はそのままで確かめ直す。ログインした状態になれば、外側が中の画面に移す。
        // 確かめている間に状態がまた変わった（ログアウトされた）・確かめられなかったときは、
        // 入力を残したまま、もう一度押してもらう。
        if ((await recheck()) !== 'authenticated') {
          awayOp.fail(LEAD, { ...err, message: 'ログインの状態を確かめられませんでした。もう一度「登録する」を押してください。' })
        }
        return
      }
      if (err.kind === 'http' && err.code === 'validation') {
        const wrong = FIELDS.flatMap((name) => {
          const text = err.fields?.[name]
          return text === undefined ? [] : [{ fields: [name], text }]
        })
        if (!away()) {
          // パスワードは入れ直してもらう（F-01）。ほかの入力は残す。
          setPassword('')
        }
        if (wrong.length > 0) {
          // 上から見て、最初に間違っている入力へ移す。離れたあとなら、どこへも移さない。
          refusals.refuse(awayOp, LEAD, wrong, away() ? null : inputRefs[wrong[0].fields[0]].current)
          return
        }
        if (!away()) {
          inputRefs.password.current?.focus()
        }
      }
      // 送れなかっただけの時は、入力はパスワードも含めて残る。
      awayOp.fail(LEAD, err)
    } catch {
      awayOp.fail(LEAD, null)
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  function change(field: FieldName, set: (value: string) => void, value: string) {
    if (!submittingRef.current) {
      refusals.typed(field)
      set(value)
    }
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>新規登録</h2>

      {/* 招待リンクから来た人には、招待の知らせを出す（S-01）。 */}
      {inviteToken !== null && <InviteNotice key={inviteToken} token={inviteToken} action="登録" hint={location.state} />}

      <ExpiredPickNotice />

      <form onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="signup-login-id">ユーザー ID</label>
          <input
            id="signup-login-id"
            name="username"
            type="text"
            ref={inputRefs.login_id}
            value={loginId}
            onChange={(e) => change('login_id', setLoginId, e.target.value)}
            // 応答を待つ間は、書き換えられない（待つ間に直した分が、前の送信の応答で消えないように。Q-548）。
            readOnly={submitting}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            autoFocus
            aria-describedby="signup-login-id-hint"
            aria-invalid={refusals.invalid('login_id')}
          />
          <p id="signup-login-id-hint" className="hint">
            半角の英小文字・数字・_ で 3〜20 文字。ログインに使います。あとから変えられません。
          </p>
        </div>

        <div className="field">
          <label htmlFor="signup-display-name">表示名</label>
          <input
            id="signup-display-name"
            name="nickname"
            type="text"
            ref={inputRefs.display_name}
            value={displayName}
            onChange={(e) => change('display_name', setDisplayName, e.target.value)}
            readOnly={submitting}
            autoComplete="nickname"
            aria-describedby="signup-display-name-hint"
            aria-invalid={refusals.invalid('display_name')}
          />
          <p id="signup-display-name-hint" className="hint">
            1〜30 文字。ほかの人に見える名前です。あとから変えられます。
          </p>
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
            onChange={(e) => change('password', setPassword, e.target.value)}
            readOnly={submitting}
            autoComplete="new-password"
            aria-describedby="signup-password-hint signup-password-warning"
            aria-invalid={refusals.invalid('password')}
          />
          <p id="signup-password-hint" className="hint">
            8〜72 文字。文字の種類は問いません。
          </p>
          <p id="signup-password-warning" className="warning-box">
            パスワードを忘れると、自分で直す方法はありません。
          </p>
        </div>

        {/* 同意の一文（Q-350）。リンクは新しいタブで開くので、送っている間も押せ、登録はそのまま続く。 */}
        <PolicyConsent />
        {/* 送っている間は、disabled ではなく aria-disabled にする（disabled にすると、キーボードで押した人の
            フォーカスが、ボタンから外れてどこにもなくなる）。押されても、送る処理の入り口で止める。 */}
        <button type="submit" className="primary" aria-disabled={submitting}>
          <SteadyText now={submitting ? '登録しています…' : '登録する'} all={['登録する', '登録しています…']} />
        </button>
      </form>

      <p className="switch">
        {/* state は、招待リンクから来たときの覚え書き（ワークスペースの名前）。ログインの画面にも持ちこす。 */}
        もう登録している人は{' '}
        <OnceLink swap to={loginPath} state={location.state}>
          ログイン
        </OnceLink>
      </p>
    </main>
  )
}
