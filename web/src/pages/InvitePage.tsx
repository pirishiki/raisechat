import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, Navigate, useNavigate, useParams } from 'react-router'
import type { User } from '../api/auth.ts'
import { isAbortError } from '../api/client.ts'
import { fetchInvitePreview, INVITE_TOKEN_PATTERN, joinInvite, type InvitePreview } from '../api/invites.ts'
import { useAuth } from '../auth/context.ts'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { Loading, Unreachable } from '../components/StatusPages.tsx'
import { clearAutoJoin, hasAutoJoin, INVITE_UNUSABLE_MESSAGE, inviteNoticeHint, invitePath } from '../lib/invite.ts'
import { LOGGED_OUT_MESSAGE, loadFailureOf, USER_CHANGED_MESSAGE, type LoadFailure } from '../lib/messages.ts'
import { useRetryOnReturn } from '../lib/useRetryOnReturn.ts'

// S-03 招待リンクを開いた画面（F-24・F-31）。場所は /invite/（リンクの文字）。
// ログインしていない人も開けるので、ログインが要る画面の外側（SignedInLayout）には入れない。
export function InvitePage() {
  const { token } = useParams()
  const { state, reload } = useAuth()

  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable onRetry={reload} />
    case 'anonymous':
      // 形の違うリンクは、サーバーに聞くまでもなく使えない。
      if (token === undefined || !INVITE_TOKEN_PATTERN.test(token)) {
        return <InviteUnusable loggedIn={false} />
      }
      return <GuestInvite key={token} token={token} />
    case 'authenticated':
      if (token === undefined || !INVITE_TOKEN_PATTERN.test(token)) {
        return <InviteUnusable loggedIn />
      }
      // key に人の番号を入れる。ほかのタブで別の人がログインしたら、中の状態を作り直す
      // （前の人から見た答え・前の人の「そのまま参加する」を、新しい人に使わない。C-11）。
      return <MemberInvite key={`${state.user.id}:${token}`} user={state.user} token={token} />
  }
}

// 使えないリンクのときの画面。
function InviteUnusable({ loggedIn }: { loggedIn: boolean }) {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        {INVITE_UNUSABLE_MESSAGE}
      </p>
      <p>{loggedIn ? <Link to="/">最初の画面へ</Link> : <Link to="/login">ログイン</Link>}</p>
    </main>
  )
}

// リンクを確かめた結果。
// error（聞けなかった）と unusable（使えない）は分ける。聞けなかっただけの人に「使えません」と出さない。
// error の failure は、聞けなかった理由（届かない・人が変わっている・ログインが切れている）。
type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; preview: InvitePreview }
  | { status: 'unusable' }
  | { status: 'error'; failure: LoadFailure }

// リンクをサーバーに確かめる。「もう一度試す」で聞き直せる。
function usePreview(token: string): { state: PreviewState; retry: () => void; setUnusable: () => void } {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const [reloadCount, setReloadCount] = useState(0)

  useEffect(() => {
    // 画面が消えたあと・聞き直したあとに、古い答えが返ってきても、状態を書き換えないようにする。
    const controller = new AbortController()
    fetchInvitePreview(token, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          setState({ status: 'ready', preview: result.data })
        } else if (result.error.kind === 'http' && result.error.code === 'invite_unusable') {
          setState({ status: 'unusable' })
        } else {
          // 届かない・サーバーの中の失敗・ログインが切れていた・人が変わっていた。
          // あとの 2 つは、外側がログインの状態を確かめ直して、この画面を作り直す。
          // 作り直されなかったときのために、理由を分けて持つ（通信のせいにしない）。
          setState({ status: 'error', failure: loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined) })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'error', failure: 'network' })
      })
    return () => controller.abort()
  }, [token, reloadCount])

  const retry = useCallback(() => {
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }, [])
  const setUnusable = useCallback(() => setState({ status: 'unusable' }), [])

  // 「聞けなかった」のまま止まっているときは、このタブに戻ってきたときに、自分から聞き直す
  // （通信が戻ったのに、「もう一度試す」を押すまで、古い失敗を出したままにしない）。
  useRetryOnReturn(state.status === 'error', retry)

  return { state, retry, setUnusable }
}

// ログインしていない人。先にリンクを確かめ、使えるなら登録の画面へ移す。
function GuestInvite({ token }: { token: string }) {
  const { recheck } = useAuth()
  const { state, retry } = usePreview(token)
  // 下の「確かめ直し」で、ログインした状態にならなかったときの理由。なっていない間は null。
  const [recheckFailure, setRecheckFailure] = useState<LoadFailure | null>(null)

  // 「もうメンバー」という答えは、ログインしている人にしか返らない。この画面は「ログインしていない」と
  // 思っているのに返ってきたなら、ほかのタブでログインしたあと。ログインの状態を確かめ直す。
  // ログインした状態になれば、外側が、ログインしている人の画面に作り直す。
  // ならなかったとき（確かめ直しが届かない・その間に札が切れた）は、「読み込んでいます」のまま止めずに、
  // 「もう一度試す」を出す（押すと、リンクの確かめからやり直す）。
  const isMember = state.status === 'ready' && state.preview.status === 'member'
  useEffect(() => {
    if (!isMember) {
      return
    }
    let cancelled = false
    void recheck().then((result) => {
      if (!cancelled && result !== 'authenticated') {
        // 「ログインしていない」と分かったとき（その間に札が切れた）は、通信のせいにしない。
        setRecheckFailure(result === 'anonymous' ? 'loggedOut' : 'network')
      }
    })
    return () => {
      cancelled = true
    }
  }, [isMember, recheck])

  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable onRetry={retry} failure={state.failure} />
    case 'unusable':
      // 登録・ログインをさせる前に、使えないことを出す。
      return <InviteUnusable loggedIn={false} />
    case 'ready':
      if (state.preview.status === 'member') {
        if (recheckFailure !== null) {
          return (
            <Unreachable
              failure={recheckFailure}
              onRetry={() => {
                setRecheckFailure(null)
                retry()
              }}
            />
          )
        }
        return <Loading />
      }
      // 登録の画面へ。戻り先に、このリンクを付ける。「誰の戻り先か」（for）は付けない
      // （招待リンクは、誰が登録・ログインしても使う戻り先。Q-28）。
      // 読めたワークスペースの名前も、一緒に渡す（登録の画面が、開いた瞬間から知らせを出せるように）。
      return (
        <Navigate
          to={`/signup?next=${encodeURIComponent(invitePath(token))}`}
          state={inviteNoticeHint(token, state.preview.workspaceName)}
          replace
        />
      )
  }
}

// ログインしている人。もうメンバーならワークスペースへ移し、まだなら「参加しますか？」を出す。
function MemberInvite({ user, token }: { user: User; token: string }) {
  const navigate = useNavigate()
  const { state, retry, setUnusable } = usePreview(token)
  // 招待リンクから移った登録・ログインの画面で、この人が自分で登録・ログインした直後か（Q-45）。
  // そのときは、確かめを出さずに、そのまま参加する。
  const [autoJoin, setAutoJoin] = useState(() => hasAutoJoin(token, user.id))
  // 印は、読んだらすぐ消す（この画面を開いた 1 回だけに効かせる。残すと、あとで同じリンクを開いたときに、
  // 確かめなしで参加してしまう）。読むのは上の useState、消すのはここ（画面に出たあと）。
  // React が開発中に最初の計算を 2 回動かしても、2 回とも、消す前に読める。
  useEffect(() => {
    clearAutoJoin(token, user.id)
  }, [token, user.id])
  const [joinError, setJoinError] = useState<string | null>(null)
  const [joining, setJoining] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う（LoginPage と同じ理由）。
  const joiningRef = useRef(false)
  // この部品が、まだ画面にあるか。人が変わって片づけられたあとに届いた返事で、動かないようにする。
  const aliveRef = useRef(false)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  // 参加を送る。「送っています」の表示の切り替え（setJoining）は、ボタンの側（下の handleClick）で行う。
  // そのまま参加するとき（下の useEffect）は、画面が「参加しています…」だけなので、切り替えが要らない。
  const join = useCallback(() => {
    if (joiningRef.current) {
      return
    }
    joiningRef.current = true
    // 状態の書き換えは、どれも返事が来たあと（then・catch・finally の中）で行う。
    joinInvite(token)
      .then((result) => {
        // 返事を待っている間に、別の人の画面に切り替わっていたら、ここでやめる。
        // 参加したのは前の人なので、新しい人の画面を、そのワークスペースへ移さない（C-11）。
        if (!aliveRef.current) {
          return
        }
        if (result.ok) {
          navigate(`/w/${result.data.workspace.id}/c/${result.data.generalConversationId}`, { replace: true })
          return
        }
        // 失敗した。「そのまま参加する」はやめて、確かめの画面に理由を出す。
        setAutoJoin(false)
        const err = result.error
        if (err.kind === 'network') {
          setJoinError('送れませんでした。通信を確かめて、もう一度「参加する」を押してください。')
        } else if (err.code === 'invite_unusable') {
          // 開いている間に、無効・期限切れになった（C-05）。
          setUnusable()
        } else if (err.code === 'unauthenticated') {
          // ほかのタブでログアウトしていた。このあと、外側が、ログインしていない人の画面に作り直す。
          setJoinError(LOGGED_OUT_MESSAGE)
        } else if (err.code === 'user_changed') {
          // ほかのタブで、別の人がログインしていた。サーバーは参加させていない。
          // このあと、外側が確かめ直して、新しい人の名前で画面を作り直す。
          setJoinError(USER_CHANGED_MESSAGE)
        } else {
          setJoinError(err.message !== '' ? err.message : '参加できませんでした。少ししてから、もう一度試してください。')
        }
      })
      .catch(() => {
        if (aliveRef.current) {
          setAutoJoin(false)
          setJoinError('参加できませんでした。少ししてから、もう一度試してください。')
        }
      })
      .finally(() => {
        joiningRef.current = false
        if (aliveRef.current) {
          setJoining(false)
        }
      })
  }, [token, navigate, setUnusable])

  function handleClick() {
    if (joiningRef.current) {
      return
    }
    setJoining(true)
    setJoinError(null)
    join()
  }

  // 「そのまま参加する」人は、リンクが使えると分かったら、押さなくても参加を送る。
  // 送るのは 1 回だけ（joiningRef が、2 回目を止める。失敗したら autoJoin が false になり、もう動かない）。
  const joinable = state.status === 'ready' && state.preview.status === 'joinable'
  useEffect(() => {
    if (joinable && autoJoin) {
      join()
    }
  }, [joinable, autoJoin, join])

  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable onRetry={retry} failure={state.failure} />
    case 'unusable':
      return <InviteUnusable loggedIn />
    case 'ready':
      break
  }
  const { preview } = state
  if (preview.status === 'member') {
    // もう入っている。二重に入らず、そのワークスペースを開く（会話は、移った先が決める）。
    return <Navigate to={`/w/${preview.workspaceId}`} replace />
  }

  if (autoJoin) {
    return (
      <main className="auth-page">
        <h1>RaiseChat</h1>
        <p role="status" className="sub">
          参加しています…
        </p>
      </main>
    )
  }

  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <h2>『{preview.workspaceName}』に参加しますか？</h2>

      {joinError !== null && (
        <p role="alert" className="alert-box">
          {joinError}
        </p>
      )}

      {/* 送っている間は、disabled ではなく aria-disabled にする。disabled にすると、キーボードで押した人の
          フォーカス（今どこにいるか）が、ボタンから外れてどこにもなくなる。押されても、handleClick が何もしない。 */}
      <button type="button" className="primary" onClick={handleClick} aria-disabled={joining}>
        {joining ? '参加しています…' : '参加する'}
      </button>

      {/* 誰として参加するかを見せる。別の人として参加したいときは、ここからログアウトできる
          （ログアウトしたあとは、ログインしていない人と同じく、登録の画面へ移る）。 */}
      <p className="account-line">
        <strong>{user.displayName}</strong>
        <span className="sub">（@{user.loginId}）</span>
        さんとして参加します。
      </p>
      <LogoutButton />
    </main>
  )
}
