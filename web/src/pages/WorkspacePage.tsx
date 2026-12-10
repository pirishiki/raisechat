import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useParams } from 'react-router'
import type { User } from '../api/auth.ts'
import { isAbortError } from '../api/client.ts'
import { fetchWorkspace, type WorkspaceDetail } from '../api/workspaces.ts'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { NotFound } from '../components/StatusPages.tsx'
import { firstChar } from '../lib/firstChar.ts'
import { forgetWorkspace, readLastPlace, rememberPlace } from '../lib/lastPlace.ts'
import { loadFailureMessage, loadFailureOf, USER_CHANGED_MESSAGE, type LoadFailure } from '../lib/messages.ts'
import { MessagePane } from '../messages/MessagePane.tsx'
import { useWorkspaces } from '../workspaces/context.ts'

// URL の中の番号を読む。1 以上の数字を、普通の書き方で書いたものだけを受け付ける（サーバーと同じ決まり）。
// 「03」「+3」「3.5」「abc」は、番号として扱わない。
function parseId(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d{0,14}$/.test(raw)) {
    return null
  }
  return Number(raw)
}

// S-05 メインの画面（今は骨組み：ワークスペースの列・一覧の列・会話の列）。
// 場所は /w/（ワークスペースの番号）か、/w/（ワークスペースの番号）/c/（会話の番号）。
export function WorkspacePage({ user }: { user: User }) {
  const params = useParams()
  const workspaceId = parseId(params.workspaceId)
  const hasConversation = params.conversationId !== undefined
  const conversationId = parseId(params.conversationId)

  // 番号の形が違う場所は、サーバーに聞くまでもなく「見つかりません」。
  if (workspaceId === null || (hasConversation && conversationId === null)) {
    return <NotFound />
  }
  // key にワークスペースの番号を渡して、切り替えたら中の状態を作り直す
  // （前のワークスペースのチャンネルの一覧を、次のワークスペースの名前の下に出さないため）。
  return <WorkspaceView key={workspaceId} user={user} workspaceId={workspaceId} conversationId={conversationId} />
}

// ワークスペース 1 つの読み込みの状態。
// notFound（ない・メンバーでない）と error（聞けなかった）は分ける。
// 聞けなかっただけの人に「見つかりません」と出すと、やめさせられたと思ってしまう。
type DetailState =
  | { status: 'loading' }
  | { status: 'ready'; detail: WorkspaceDetail }
  | { status: 'notFound' }
  // failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。出す文を変える。
  | { status: 'error'; failure?: LoadFailure }

function WorkspaceView({
  user,
  workspaceId,
  conversationId,
}: {
  user: User
  workspaceId: number
  conversationId: number | null
}) {
  const { state: list, refresh, reload: reloadList } = useWorkspaces()
  const [state, setState] = useState<DetailState>({ status: 'loading' })
  // 「もう一度試す」を押すたびに 1 増える数。変わると、下の読み込みがもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)

  useEffect(() => {
    // 画面が消えたあと・読み直したあとに、古い答えが返ってきても、状態を書き換えないようにする。
    const controller = new AbortController()
    fetchWorkspace(workspaceId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          setState({ status: 'ready', detail: result.data })
        } else if (result.error.kind === 'http' && result.error.code === 'not_found') {
          setState({ status: 'notFound' })
          // 開けなかった。左の一覧や覚えた場所に、このワークスペースが残っているかもしれない
          // （開いたままの間に、やめた・キックされた）。残したままだと、「最初の画面へ」を押しても
          // 同じ開けない場所へ送られ、抜け出せない。覚えた場所から消し、一覧を読み直す。
          forgetWorkspace(user.id, workspaceId)
          reloadList()
        } else {
          // 届かない・サーバーの中の失敗・ログインが切れていた（このときは、外側がログインの画面に移す）。
          // 人が変わっていた（C-11）ときは、外側が新しい人の画面に作り直す。作り直されなかったときのために、理由を分けて持つ。
          setState({ status: 'error', failure: loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined) })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [workspaceId, reloadCount, user.id, reloadList])

  function retry() {
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }

  // 開けたワークスペースが、左の一覧に入っていないとき（ほかのタブで作った・入ったばかり）は、一覧を読み直す。
  // 読み直すのは、この画面を開いている間に 1 回だけ（読み直しても入っていないときに、聞き続けないように）。
  const refreshedRef = useRef(false)
  const missingFromList =
    state.status === 'ready' && list.status === 'ready' && !list.workspaces.some((w) => w.id === workspaceId)
  useEffect(() => {
    if (missingFromList && !refreshedRef.current) {
      refreshedRef.current = true
      refresh()
    }
  }, [missingFromList, refresh])

  // 今開いている会話（読み込めていて、URL の会話が、このワークスペースの会話の一覧にあるとき）。
  const conversation =
    state.status === 'ready' && conversationId !== null
      ? (state.detail.conversations.find((c) => c.id === conversationId) ?? null)
      : null

  // 開けた場所を覚える。次にログインしたとき・このワークスペースに切り替えたときに、ここへ戻す（F-02）。
  const openConversationId = conversation?.id ?? null
  useEffect(() => {
    if (openConversationId !== null) {
      rememberPlace(user.id, workspaceId, openConversationId)
    }
  }, [user.id, workspaceId, openConversationId])

  if (state.status === 'notFound') {
    return <NotFound />
  }

  let content
  if (state.status === 'loading') {
    content = (
      <section className="ws-main ws-notice">
        <p role="status" className="sub">
          読み込んでいます…
        </p>
      </section>
    )
  } else if (state.status === 'error') {
    content = (
      <section className="ws-main ws-notice">
        <p role="alert" className="alert-box">
          {loadFailureMessage(state.failure)}
        </p>
        <button type="button" className="secondary" onClick={retry}>
          もう一度試す
        </button>
      </section>
    )
  } else {
    const { detail } = state
    if (conversationId === null) {
      // 会話のない場所（/w/3）。このワークスペースで最後に開いていた会話へ移す。
      // 覚えていない・その会話がもう一覧にない（消された・抜けた）ときは、全員のチャンネルへ。
      const remembered = readLastPlace(user.id).conversations[String(workspaceId)]
      const target =
        detail.conversations.find((c) => c.id === remembered) ??
        detail.conversations.find((c) => c.isGeneral) ??
        detail.conversations[0]
      if (target === undefined) {
        // 入っている会話が 1 つもない。全員のチャンネルには必ず入っているので、普通は起きない。
        return <NotFound />
      }
      return <Navigate to={`/w/${workspaceId}/c/${target.id}`} replace />
    }
    if (conversation === null) {
      // このワークスペースの会話ではない（ほかのワークスペースの会話の番号・ない番号・入っていない会話）。
      return <NotFound />
    }
    content = (
      <>
        <aside className="ws-list">
          <div className="ws-name-row">
            <h1 className="ws-name">{detail.workspace.name}</h1>
            {/* 設定への入り口は、オーナーにだけ出す（S-07。本当の守りは、サーバーと設定の画面の側にある）。 */}
            {detail.isOwner && (
              <Link to={`/w/${workspaceId}/settings`} className="ws-settings-link">
                設定
              </Link>
            )}
          </div>
          <nav aria-label="チャンネル" className="ws-channels">
            <h2>チャンネル</h2>
            <ul>
              {detail.conversations.map((c) => (
                <li key={c.id}>
                  <Link to={`/w/${workspaceId}/c/${c.id}`} aria-current={c.id === conversation.id ? 'page' : undefined}>
                    # {c.name}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          {/* ログアウトは、自分の設定の画面（S-08）ができるまで、ここに仮に置く。 */}
          <div className="ws-me">
            <p className="ws-me-name">{user.displayName}</p>
            <LogoutButton />
          </div>
        </aside>
        <section className="ws-main">
          <header className="ws-main-header">
            <h2># {conversation.name}</h2>
          </header>
          {/* key に会話の番号を渡して、会話を切り替えたら、一覧と入力欄を作り直す。 */}
          <MessagePane key={conversation.id} user={user} workspaceId={workspaceId} conversationId={conversation.id} />
        </section>
      </>
    )
  }

  return (
    <div className="ws-layout">
      <WorkspaceRail currentId={workspaceId} />
      {content}
    </div>
  )
}

// ワークスペースの列（左端）。入っているワークスペースの印を、入った順に並べる（F-21）。
function WorkspaceRail({ currentId }: { currentId: number }) {
  const { state, refresh } = useWorkspaces()
  return (
    <nav aria-label="ワークスペース" className="ws-rail">
      {state.status === 'ready' && (
        <ul>
          {state.workspaces.map((w) => (
            <li key={w.id}>
              {/* 見える文字は最初の 1 文字だけなので、読み上げ・マウスを乗せたとき用に、名前を別に付ける。 */}
              <Link
                to={`/w/${w.id}`}
                className="ws-badge"
                aria-label={w.name}
                title={w.name}
                aria-current={w.id === currentId ? 'page' : undefined}
              >
                <span aria-hidden="true">{firstChar(w.name)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {state.status === 'error' && (
        // 一覧だけが読めなかった。メインの中身はそのまま出し、ここから読み直せるようにする。
        <button
          type="button"
          className="ws-badge ws-badge-retry"
          onClick={refresh}
          aria-label="ワークスペースの一覧を読み込み直す"
          title={
            state.failure === 'userChanged'
              ? `${USER_CHANGED_MESSAGE}押すと、一覧をもう一度読み込みます。`
              : 'ワークスペースの一覧を読み込めませんでした。押すと、もう一度読み込みます。'
          }
        >
          <span aria-hidden="true">↻</span>
        </button>
      )}
      <Link to="/workspaces/new" className="ws-badge ws-badge-add" aria-label="ワークスペースを作る" title="ワークスペースを作る">
        <span aria-hidden="true">+</span>
      </Link>
    </nav>
  )
}
