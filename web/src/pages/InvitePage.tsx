import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router'
import { OnceLink } from '../components/OnceLink.tsx'
import type { User } from '../api/auth.ts'
import { isAbortError } from '../api/client.ts'
import { fetchInvitePreview, INVITE_TOKEN_PATTERN, joinInvite, type InvitePreview } from '../api/invites.ts'
import { useAuth } from '../auth/context.ts'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { Loading, Unreachable } from '../components/StatusPages.tsx'
import {
  clearAutoJoin,
  clearInviteExpired,
  hasAutoJoin,
  inviteExpiryOf,
  INVITE_UNUSABLE_MESSAGE,
  inviteNoticeHint,
  invitePath,
  inviteReloginState,
  noteInviteExpired,
} from '../lib/invite.ts'
import { loginPathWithNext } from '../lib/next.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useWorkspaces } from '../workspaces/context.ts'
import { useAwayDone } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import { announceWorkspacesChanged } from '../workspaces/changedEvent.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { LOGGED_OUT_MESSAGE, loadFailureOf, USER_CHANGED_MESSAGE, type LoadFailure } from '../lib/messages.ts'
import { useRetryOnReturn } from '../lib/useRetryOnReturn.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import type { ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'

// S-03 招待リンクを開いた画面（F-24・F-31）。場所は /invite/（リンクの文字）。
// ログインしていない人も開けるので、ログインが要る画面の外側（SignedInLayout）には入れない（ログインしている人には、App の InviteRoute が同じ外側を付ける。Q-337）。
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
      // この画面の呼び出し（リンクの確かめ・「参加する」）が、ログインが切れていて断られた。
      // 登録の画面へは移さず、ログインし直してもらう（Q-308・Q-327。lib/invite.ts の noteInviteExpired）。
      // 自分でログアウトした（このタブ・ほかのタブ）ときは、覚えを使わない（ログインが切れたのではない。Q-307。
      // 覚えそのものは、AuthProvider が消す。ログアウトの知らせより先に「参加する」の 401 が届いて、覚えが置かれていても）。
      if (state.loggedOut !== true && inviteExpiryOf(token) !== null) {
        return <InviteExpired key={token} token={token} />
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
      <p>{loggedIn ? <OnceLink to="/">最初の画面へ</OnceLink> : <OnceLink to="/login">ログイン</OnceLink>}</p>
    </main>
  )
}

// 開いている間にログインが切れたとき（Q-308・Q-327）。戻り先はこの招待リンク（誰のものでもない入口なので、誰の戻り先かは付けない）。
// 「参加する」を押して切れていたと分かったときは、そのままログインの画面へ移す。
// それ以外（リンクを確かめている間・開いたまま切れた）は、知らせと「ログイン」のリンクを出す（押す所がないまま止めない）。
function InviteExpired({ token }: { token: string }) {
  // 読むのは描くとき（消さない）。「参加する」で切れたときは、移ったら覚えを消す（StrictMode で 2 回描いても、同じ答えになる）。
  // 確かめている間に切れたときは、読み込み直しても同じ画面にするため、ログインし直すまで残す。
  const [fromJoin] = useState(() => inviteExpiryOf(token) === 'join')
  useEffect(() => {
    if (fromJoin) {
      clearInviteExpired()
    }
  }, [fromJoin])
  const to = loginPathWithNext(invitePath(token))
  const relogin = inviteReloginState(token)
  if (fromJoin) {
    return <Navigate to={to} replace state={relogin} />
  }
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        {LOGGED_OUT_MESSAGE}
      </p>
      <p>
        <OnceLink to={to} state={relogin}>
          ログイン
        </OnceLink>
      </p>
    </main>
  )
}

// リンクを確かめた結果。
// error（聞けなかった）と unusable（使えない）は分ける。聞けなかっただけの人に「使えません」と出さない。
// error の failure は、聞けなかった理由（届かない・確かめすぎ・人が変わっている・ログインが切れている）。
type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; preview: InvitePreview }
  | { status: 'unusable' }
  // retrying は、「もう一度試す」で確かめ直している途中（ボタンは「読み込んでいます…」のまま。Q-305）。
  | { status: 'error'; failure: LoadFailure; retrying?: boolean }

// リンクをサーバーに確かめる。「もう一度試す」で聞き直せる。
// lineBack は、線（/ws）がつながった・つながり直した合図（Q-309）。確かめ直すのは、「届きません」「操作が多すぎます」のときと、
// 確かめている途中のとき（つなぎ直した＝reconnected なら、今の確かめを捨てて確かめ直す。Q-654）だけ。
function usePreview(token: string): {
  state: PreviewState
  retry: () => void
  lineBack: (reconnected: boolean) => void
  setUnusable: () => void
} {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  // 今の状態の写し。画面に描く前でも正しいように、画面と同じ所（show）で一緒に書く
  // （描いたあとに写すと、返事から描き直しまでの間に来た合図が、古い状態を見て捨てられる。Q-589）。
  const stateRef = useRef(state)
  const show = useCallback((next: PreviewState) => {
    stateRef.current = next
    setState(next)
  }, [])

  // 確かめている途中に、つながった・タブに戻った合図が来たら、その確かめは合図より前に始まっている。
  // 届かないまま終わったとき（stop）だけ、もう 1 回確かめる（合図を捨てると、通信が戻ったのに失敗の画面が残る）。
  // 答えが分かったとき（done）は、確かめ直さない（Q-313）。
  const read = useCallback(
    async (signal: AbortSignal): Promise<ReadOutcome> => {
      // 「聞けなかった」の画面からは、画面をそのままにしてボタンだけ「読み込んでいます…」にする（Q-305）。
      if (stateRef.current.status === 'error') {
        show({ ...stateRef.current, retrying: true })
      }
      let failure: LoadFailure
      try {
        const result = await fetchInvitePreview(token, signal)
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          show({ status: 'ready', preview: result.data })
          return 'done'
        }
        if (result.error.kind === 'http' && result.error.code === 'invite_unusable') {
          show({ status: 'unusable' })
          return 'done'
        }
        // 届かない・サーバーの中の失敗・ログインが切れていた・人が変わっていた。
        // あとの 2 つは、外側がログインの状態を確かめ直して、この画面を作り直す。
        // 作り直されなかったときのために、理由を分けて持つ（通信のせいにしない）。
        failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
        if (failure === 'loggedOut') {
          // 作り直された画面（ログインしていない人の S-03）が、知らせと「ログイン」のリンクを出す（Q-327）。
          noteInviteExpired(token, 'check')
        }
      } catch (err) {
        if (signal.aborted || isAbortError(err)) {
          return 'stop'
        }
        failure = 'network'
      }
      show({ status: 'error', failure })
      // 自分からは聞き直さない（「もう一度試す」を出している）。
      return failure === 'network' ? 'stop' : 'done'
    },
    [token, show],
  )
  const reader = useSpreadReader({ part: 'invite', read })
  useEffect(() => {
    void reader.now()
  }, [reader])

  // 確かめ直す。すばやい 2 回目の「もう一度試す」は、確かめている途中なので何もしない（Q-305）。
  const retry = useCallback(() => {
    if (reader.busy) {
      return
    }
    if (stateRef.current.status !== 'error') {
      show({ status: 'loading' })
    }
    void reader.now()
  }, [reader, show])
  const setUnusable = useCallback(() => show({ status: 'unusable' }), [show])

  // つながった合図は大ぜいに同時に届くので、ずらしてから確かめる。
  const lineBack = useCallback((reconnected: boolean) => {
    const now = stateRef.current
    if (reader.busy || (now.status === 'error' && (now.failure === 'network' || now.failure === 'rateLimited'))) {
      reader.soon(reconnected)
    }
  }, [reader])

  // 「聞けなかった」のまま止まっているときは、このタブに戻ってきたときに、自分から聞き直す
  // （通信が戻ったのに、「もう一度試す」を押すまで、古い失敗を出したままにしない）。
  const onReturn = useCallback(() => {
    if (stateRef.current.status === 'ready' || stateRef.current.status === 'unusable') {
      // 答えが分かった直後（まだ描き直していない）。確かめ直さない（Q-313）。
      return
    }
    if (reader.busy) {
      reader.soon()
      return
    }
    retry()
  }, [reader, retry])
  useRetryOnReturn(state.status === 'error' || state.status === 'loading', onReturn)

  return { state, retry, lineBack, setUnusable }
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
    // この画面を離れたら、確かめ直しの答えは使わない（離れた先の画面を、答えで動かさない。Q-306）。
    // 離れたあとに失敗しても、出していた「もう一度試す」がもうないだけで、何も済んでいないので、知らせない。
    const controller = new AbortController()
    void recheck(controller.signal).then((result) => {
      if (!controller.signal.aborted && result !== 'authenticated') {
        // 「ログインしていない」と分かったとき（その間に札が切れた）は、通信のせいにしない。
        setRecheckFailure(result === 'anonymous' ? 'loggedOut' : 'network')
      }
    })
    return () => controller.abort()
  }, [isMember, recheck])

  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      // ログインが切れていて確かめられなかった（Q-327）。「もう一度試す」ではなく、知らせと「ログイン」のリンク。
      if (state.failure === 'loggedOut') {
        return <InviteExpired token={token} />
      }
      return <Unreachable onRetry={retry} failure={state.failure} retrying={state.retrying === true} />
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
  const { state, retry, lineBack, setUnusable } = usePreview(token)
  // 招待リンクから移った登録・ログインの画面で、この人が自分で登録・ログインした直後か（Q-45）。
  // そのときは、確かめを出さずに、そのまま参加する。
  const [autoJoin, setAutoJoin] = useState(() => hasAutoJoin(token, user.id))
  // 印は、参加の返事が来るまで残す（「参加しています…」の途中で読み込み直しても、5 分以内なら続ける。Q-323）。
  // 返事が来たら（成功でも失敗でも）消す。参加を送らないと分かったとき（もうメンバー・使えないリンク）も消す。
  // どちらでもないまま残った印は、5 分で効かなくなる（AUTO_JOIN_TTL_MS）。
  useEffect(() => {
    // ログインし直した。前にこの画面でログインが切れた覚え（Q-327）は、もう要らない。
    clearInviteExpired()
  }, [])
  const settledWithoutJoin = state.status === 'unusable' || (state.status === 'ready' && state.preview.status === 'member')
  useEffect(() => {
    if (settledWithoutJoin) {
      clearAutoJoin(token, user.id)
    }
  }, [settledWithoutJoin, token, user.id])
  const [joinError, setJoinError] = useState<string | null>(null)
  const [joining, setJoining] = useState(false)
  // 送っている最中かどうか。2 回押しを止めるのに使う（LoginPage と同じ理由）。
  const joiningRef = useRef(false)
  // この部品が、まだ画面にあるか（finally で、消えた部品の表示を書き換えないため）。
  const aliveRef = useAliveRef()
  // 押した時と同じ場所に、まだいるか（U-02。部品が残ったまま移ることもあるので、札で見る。Q-343）。
  const takeTicket = usePlaceTicket()
  const { add } = useWorkspaces()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()
  // 「サーバーに届きません」「操作が多すぎます」のまま止まっているときは、線（/ws）がつながり直したときにも、押さなくても確かめ直す（Q-309）。
  // ほかの答え（参加しますか？・使えない・見つからない）は、つながり直しで聞き直さない（Q-313）。
  const { subscribe } = useRealtime()
  // 確かめている途中に来た分も受け取る（その確かめが届かなかったら、もう 1 回確かめる）。
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === 'resync') {
        lineBack(isReconnect(event))
      }
    })
  }, [subscribe, lineBack])
  // 枠に出す文に使う、ワークスペースの名前（押した時のもの。参加を送るのは、名前を読めたあとだけ）。
  const workspaceName = state.status === 'ready' && state.preview.status === 'joinable' ? state.preview.workspaceName : null

  // 参加を送る。「送っています」の表示の切り替え（setJoining）は、ボタンの側（下の handleClick）で行う。
  // そのまま参加するとき（下の useEffect）は、画面が「参加しています…」だけなので、切り替えが要らない。
  const join = useCallback(() => {
    if (joiningRef.current) {
      return
    }
    joiningRef.current = true
    const stillHere = takeTicket()
    const name = workspaceName
    // 状態の書き換えは、どれも返事が来たあと（then・catch・finally の中）で行う。
    joinInvite(token)
      .then((result) => {
        if (result.ok) {
          doneAway(`join:${token}`)
          // 外側のワークスペースの一覧に足す（外側は作り直されないので、足さないと列・4.3 の一覧に出ない。Q-343）。
          // 離れていても足す（サーバーでは済んでいる。U-02）。別の人の画面に切り替わっていたら、足せない（false）。
          const added = add({ ...result.data.workspace, isOwner: false })
          // 移すのは、まだ同じ場所にいるときだけ（離れた先・新しい人の画面を動かさない。Q-306・C-11）。
          if (added && stillHere()) {
            navigate(`/w/${result.data.workspace.id}/c/${result.data.generalConversationId}`, { replace: true })
          } else {
            // 離れていた：移った先の画面は、別の外側の一覧を持つ。読み直してもらい、一覧にだけ出す（U-02）。
            announceWorkspacesChanged(user.id)
          }
          return
        }
        if (!stillHere()) {
          // 離れたあとに届いた失敗は、共通の枠へ（Q-338。別の人に替わっていたら、枠の側が捨てる）。
          failAway(`join:${token}`, `${name !== null ? `『${name}』` : '招待されたワークスペース'}に参加できませんでした。`, result.error)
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
          // ログインが切れていた・ほかのタブでログアウトしていた。このあと、外側が確かめ直して、
          // ログインしていない人の画面に作り直す。切れていたなら、作り直された画面がログインの画面へ移す（Q-308）。
          // ほかのタブで自分でログアウトしていたなら、登録の画面へ（Q-307。覚えは使わず、AuthProvider が消す）。
          noteInviteExpired(token, 'join')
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
        if (!stillHere()) {
          failAway(`join:${token}`, `${name !== null ? `『${name}』` : '招待されたワークスペース'}に参加できませんでした。`, null)
          return
        }
        setAutoJoin(false)
        setJoinError('参加できませんでした。少ししてから、もう一度試してください。')
      })
      .finally(() => {
        joiningRef.current = false
        // 返事が来た。「そのまま参加する」の印は、もう要らない（Q-323。離れていても消す）。
        clearAutoJoin(token, user.id)
        if (aliveRef.current) {
          setJoining(false)
        }
      })
  }, [token, user.id, navigate, setUnusable, aliveRef, takeTicket, add, failAway, doneAway, workspaceName])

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
      // ログインが切れていて確かめられなかった（Q-327）。「もう一度試す」ではなく、知らせと「ログイン」のリンク。
      if (state.failure === 'loggedOut') {
        return <InviteExpired token={token} />
      }
      return <Unreachable onRetry={retry} failure={state.failure} retrying={state.retrying === true} />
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
