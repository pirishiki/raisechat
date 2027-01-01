import { useEffect, useLayoutEffect, type ReactNode } from 'react'
import { Navigate, Outlet, Route, Routes, useLocation, useOutletContext, useSearchParams } from 'react-router'
import type { User } from './api/auth.ts'
import { AuthProvider } from './auth/AuthProvider.tsx'
import { AwayNoticeFrame, AwayNoticeProvider } from './awayNotice/AwayNoticeProvider.tsx'
import { useAuth } from './auth/context.ts'
import { Loading, NotFound, Unreachable } from './components/StatusPages.tsx'
import { readLastPlace } from './lib/lastPlace.ts'
import { noteScreenTeardown } from './lib/screenTop.ts'
import { useTrackCurrentPath } from './lib/currentPath.ts'
import { destinationAfterLogin, loginPathWithNext, safeNext } from './lib/next.ts'
import { forgetReturnState, readReturnState, saveReturnState } from './lib/returnState.ts'
import { InvitePage } from './pages/InvitePage.tsx'
import { LoginPage } from './pages/LoginPage.tsx'
import { MePage } from './pages/MePage.tsx'
import { NewWorkspacePage } from './pages/NewWorkspacePage.tsx'
import { PolicyLayout, PolicyPage } from './pages/PolicyPage.tsx'
import { SignupPage } from './pages/SignupPage.tsx'
import { WorkspacePage } from './pages/WorkspacePage.tsx'
import { WorkspaceSettingsPage } from './pages/WorkspaceSettingsPage.tsx'
import { BrowserNotifier } from './notify/BrowserNotifier.tsx'
import { startTabWatch } from './notify/tabWatch.ts'
import { ConnectionBanner, RealtimeProvider } from './realtime/RealtimeProvider.tsx'
import { useWorkspaces } from './workspaces/context.ts'
import { WorkspacesProvider } from './workspaces/WorkspacesProvider.tsx'
import { UnreadProvider } from './unread/UnreadProvider.tsx'
import { RosterProvider } from './lib/roster.tsx'

// ログインしていない人だけが開ける画面（登録・ログイン）を包む。
// ログインしている人は、戻り先（なければ、普通の行き先）へ移す。
function GuestOnly({ children }: { children: ReactNode }) {
  const { state, reload } = useAuth()
  const [searchParams] = useSearchParams()
  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable onRetry={reload} />
    case 'authenticated':
      return (
        <ReturnNavigate
          to={destinationAfterLogin(searchParams.get('next'), searchParams.get('for'), state.user.id)}
          userId={state.user.id}
          // ログインが切れて移ってきた（URL の for がこの人）ときだけ、覚えた印を使う。
          fromExpiry={searchParams.get('for') === String(state.user.id)}
        />
      )
    case 'anonymous':
      return <SignedOutShell>{children}</SignedOutShell>
  }
}

// ログインしたあと、戻り先へ移る。ログインが切れたときに覚えた印（Q-299）が、その戻り先のものなら付け直す。
// 印を使うのは、ログインが切れて移ってきたとき（fromExpiry）だけ。自分で開いたリンク（for なし）から
// 同じ場所へ戻るときに、前のログイン切れで覚えた古い印（「一覧から来た」など）を付けると、
// 履歴の 1 つ前が一覧ではないのに「←」が履歴を戻り、アプリの外へ出ることがあるため。覚えた分は、どちらでも消す。
// 読むのは描くとき（消さない）、消すのは画面を出したとき（StrictMode で 2 回描いても、印を落とさない）。
function ReturnNavigate({ to, userId, fromExpiry }: { to: string; userId: number; fromExpiry: boolean }) {
  const state = fromExpiry ? readReturnState(userId, to) : null
  useLayoutEffect(() => {
    forgetReturnState(userId)
  }, [userId])
  return <Navigate to={to} replace state={state} />
}

// ログインが切れて、ログインの画面へ移る。移る前に、今の場所の印を覚える（Q-299。ログインし直したら付け直す）。
function ExpiredRedirect({ to, userId, path, state }: { to: string; userId: number; path: string; state: unknown }) {
  useLayoutEffect(() => {
    saveReturnState(userId, path, state)
  }, [userId, path, state])
  return <Navigate to={to} replace />
}

// ログインしている人だけが開ける画面を包む（C-01）。
// ログインしていない人は、今の場所を戻り先に付けて、ログインの画面へ移す。
function RequireAuth({ children }: { children: (user: User) => ReactNode }) {
  const { state, reload } = useAuth()
  const location = useLocation()
  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable onRetry={reload} />
    case 'anonymous':
      // 自分でログアウトした人は、戻り先を付けずにログインの画面へ（次のログインで、またここへ戻す必要はない）。
      if (state.loggedOut === true) {
        return <Navigate to="/login" replace />
      }
      // 開いていた画面でログインが切れたとき（previousUserId がある）は、戻り先に「誰のものか」を付け、場所の印も覚える（Q-299）。
      if (state.previousUserId !== undefined) {
        const path = location.pathname + location.search + location.hash
        return (
          <ExpiredRedirect
            to={loginPathWithNext(path, state.previousUserId)}
            userId={state.previousUserId}
            path={safeNext(path)}
            state={location.state}
          />
        )
      }
      return <Navigate to={loginPathWithNext(location.pathname + location.search + location.hash)} replace />
    case 'authenticated':
      return children(state.user)
  }
}

// ログインしている人の画面の中身が片づけられる（ほかのタブで別の人がログインし、「読み込んでいます…」をはさんで作り直す、など）とき、
// フォーカスのあった所（前の人の画面の見出しなど）も消える。片づける直前にフォーカスが画面の中にあったら、
// 次に出た画面の見出しへ移す（フォーカスを迷子にしない。U-06・Q-347）。何も選んでいなかったときは動かさない。
// 片づけの順は「中の部品の後始末 → 画面の部品を外す」なので、後始末の時点では、フォーカスはまだ元の所にある。
function BeforeRebuild() {
  useLayoutEffect(() => () => noteScreenTeardown(), [])
  return null
}

// ログインしている人の画面の、共通の外側（線・名簿・ワークスペースの一覧・未読・接続の帯・知らせの枠）。
// ログインが要る画面（SignedInLayout）と、ログインしている人が開いた招待リンクの画面（S-03。Q-337）が使う。
function SignedInShell({ user, children }: { user: User; children: ReactNode }) {
  return (
    // key に人の番号を渡す。ほかのタブで別の人にログインし直したら、一覧も中の画面も作り直す
    // （前の人のワークスペース・作りかけの名前を、出したままにしない。F-21）。
    // RealtimeProvider は、つなぎっぱなしの線（WebSocket）を 1 本張る。これも key が人の番号なので、
    // 人が変わったら、前の人の線を閉じて、新しい人の線を張り直す（機能定義書の 2.1）。
    <RealtimeProvider key={user.id} userId={user.id}>
      {/* 名簿（F-03。Q-199）。名前・アバター・ステータスを出す場所は、どこもここから出す。人が変わったら作り直す。 */}
      {/* 中を片づける直前のフォーカスを見て、迷子にしない（BeforeRebuild の説明）。 */}
      <BeforeRebuild />
      <RosterProvider>
      <WorkspacesProvider>
        {/* 未読（F-41）。ワークスペースの印・一覧・タブのタイトル・会話の列が、同じ中身を使う。 */}
        <UnreadProvider>
        <div className="signed-in">
          {/* 線が切れている間だけ出る帯（C-06）。 */}
          <ConnectionBanner />
          {/* 返事を待つ間に画面ごと移ったあとに届いた失敗（画面設計書 4.8「離れたあとの知らせの枠」。Q-338）。 */}
          <AwayNoticeFrame userId={user.id} />
          {/* 本人宛てのメンション・DM のブラウザの通知（F-42）。画面には何も出さない。 */}
          <BrowserNotifier userId={user.id} />
          <div className="signed-in-body">{children}</div>
        </div>
        </UnreadProvider>
      </WorkspacesProvider>
      </RosterProvider>
    </RealtimeProvider>
  )
}

// ログインしたあとの画面の、共通の外側。
// ログインを確かめ、入っているワークスペースの一覧を読んで、中の画面に配る。
function SignedInLayout() {
  return (
    <RequireAuth>
      {(user) => (
        <SignedInShell user={user}>
          <Outlet context={user} />
        </SignedInShell>
      )}
    </RequireAuth>
  )
}

// ログイン前の画面（S-01・S-02・ログインしていない人の S-03）の外側。知らせの枠だけを置く（Q-341）。
function SignedOutShell({ children }: { children: ReactNode }) {
  return (
    <>
      <AwayNoticeFrame pinned />
      {children}
    </>
  )
}

// 招待リンクを開いた画面（S-03）。ログインしていない人も開けるので、ログインが要る画面の外に置く。
// ログインしている人には、ほかの画面と同じ外側を付けて、線をつなぐ（通知・接続の帯・知らせの枠。Q-337）。
// ログインの状態が替わったら（ほかのタブでログイン・ログアウト・ログイン切れ）、外側を付ける・外すも合わせる
// （中の画面は作り直す。画面設計書 4.8「S-03 の外側の表」）。
function InviteRoute() {
  const { state } = useAuth()
  if (state.status === 'authenticated') {
    return (
      <SignedInShell user={state.user}>
        <InvitePage />
      </SignedInShell>
    )
  }
  if (state.status === 'anonymous') {
    return (
      <SignedOutShell>
        <InvitePage />
      </SignedOutShell>
    )
  }
  // 確かめ中・聞けなかったときは、中の画面が「読み込んでいます」「サーバーに届きません」を出す（外側なし）。
  return <InvitePage />
}

// SignedInLayout の中の画面で、ログインしている人を受け取る。
function useSignedInUser(): User {
  return useOutletContext<User>()
}

// ログインしたあと、まず来る場所（/）。入っているワークスペースで、行き先を決める（F-02）。
function HomeRedirect() {
  const user = useSignedInUser()
  const { state, reload } = useWorkspaces()
  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      // 読めなかっただけで、0 個とは限らない。「ワークスペースを作る」画面には送らない。
      return <Unreachable onRetry={reload} failure={state.failure} />
    case 'ready': {
      if (state.workspaces.length === 0) {
        return <Navigate to="/workspaces/new" replace />
      }
      // 最後に開いていたワークスペースへ。覚えていない・もう入っていないときは、一番前に入ったものへ。
      // 会話は、移った先（WorkspacePage）が決める。
      const last = readLastPlace(user.id).workspaceId
      const target = state.workspaces.find((w) => w.id === last) ?? state.workspaces[0]
      return <Navigate to={`/w/${target.id}`} replace />
    }
  }
}

function NewWorkspaceRoute() {
  return <NewWorkspacePage user={useSignedInUser()} />
}

function WorkspaceRoute() {
  return <WorkspacePage user={useSignedInUser()} />
}

function MeRoute() {
  return <MePage user={useSignedInUser()} />
}

function WorkspaceSettingsRoute() {
  return <WorkspaceSettingsPage user={useSignedInUser()} />
}

// 画面の行き先の表。
export function AppRoutes() {
  // 今の場所を覚える（画面の片づけのあとで、移ったのか作り直されただけかを見分けるため。lib/currentPath.ts）。
  useTrackCurrentPath()
  return (
    <Routes>
      {/* プライバシーポリシー（S-09）・利用規約（S-10）。誰でも開け、ログインの確かめを見ない（Q-289）。
          ログインしている人も移さないので、「ログインしていない人だけ」「ログインが要る」のどちらの枠にも入れない。 */}
      <Route element={<PolicyLayout />}>
        <Route path="/privacy" element={<PolicyPage key="privacy" page="privacy" />} />
        <Route path="/terms" element={<PolicyPage key="terms" page="terms" />} />
      </Route>
      <Route
        path="/login"
        element={
          <GuestOnly>
            <LoginPage />
          </GuestOnly>
        }
      />
      <Route
        path="/signup"
        element={
          <GuestOnly>
            <SignupPage />
          </GuestOnly>
        }
      />
      {/* 招待リンクを開いた画面（S-03）。ログインしていない人も開けるので、下の「ログインが要る画面」の外に置く。 */}
      <Route path="/invite/:token" element={<InviteRoute />} />
      <Route element={<SignedInLayout />}>
        <Route path="/" element={<HomeRedirect />} />
        <Route path="/workspaces/new" element={<NewWorkspaceRoute />} />
        {/* 会話のある場所とない場所を、同じ画面の中の枝にする。
            /w/3 から /w/3/c/7 に移るときに、画面を作り直さない（ワークスペースを 2 回読まない）。 */}
        <Route path="/me" element={<MeRoute />} />
        <Route path="/w/:workspaceId/settings" element={<WorkspaceSettingsRoute />} />
        <Route path="/w/:workspaceId" element={<WorkspaceRoute />}>
          <Route index element={null} />
          <Route path="c/:conversationId" element={null} />
          {/* 検索の結果（S-06）。会話の列の場所に出す（Q-222）。 */}
          <Route path="search" element={null} />
        </Route>
        {/* どれにも当てはまらない場所。ログインしていない人には、あるかないかを教えずにログインの画面へ移す。 */}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  )
}

// アプリ全体。行き先を切り替える仕組み（Router）は、この外側で包む
// （本番はブラウザの URL、テストはメモリーの中の URL を使うため）。
function App() {
  // このタブが見られているかを、ほかのタブへ知らせる（F-42。Q-173）。ログインの前の画面でも知らせる
  // （招待の画面を見ている間に、ほかのタブが通知を出さないように）。
  useEffect(() => startTabWatch(), [])
  return (
    <AuthProvider>
      {/* 離れたあとの知らせ（Q-338・Q-341）。ログイン前の画面どうしを移っても消えないように、行き先の表の外に置く。 */}
      <AwayNoticeProvider>
        <AppRoutes />
      </AwayNoticeProvider>
    </AuthProvider>
  )
}

export default App
