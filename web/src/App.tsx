import type { ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router'
import type { User } from './api/auth.ts'
import { AuthProvider } from './auth/AuthProvider.tsx'
import { useAuth } from './auth/context.ts'
import { loginPathWithNext, safeNext } from './lib/next.ts'
import { HomePage } from './pages/HomePage.tsx'
import { LoginPage } from './pages/LoginPage.tsx'
import { SignupPage } from './pages/SignupPage.tsx'

// ログインしたあとに、まず出す画面。
// いまは仮の画面（HomePage）。ワークスペースのかたまりで、入っているワークスペースの数で行き先を分ける。
const AFTER_LOGIN_PATH = '/workspaces/new'

// サーバーに聞いている間の表示。
function Loading() {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="status" className="sub">
        読みこんでいます…
      </p>
    </main>
  )
}

// サーバーに聞けなかったときの表示。
// ログインしているかどうかが分からないので、ログインの画面にも中の画面にも進めない。
function Unreachable() {
  const { reload } = useAuth()
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p role="alert" className="alert-box">
        サーバーに届きません。通信を確かめて、もう一度試してください。
      </p>
      <button type="button" className="secondary" onClick={reload}>
        もう一度試す
      </button>
    </main>
  )
}

function NotFound() {
  return (
    <main className="auth-page">
      <h1>RaiseChat</h1>
      <p>見つかりません。</p>
    </main>
  )
}

// ログインしていない人だけが開ける画面（登録・ログイン）を包む。
// ログインしている人は、戻り先（なければ、ふつうの行き先）へ移す。
function GuestOnly({ children }: { children: ReactNode }) {
  const { state } = useAuth()
  const [searchParams] = useSearchParams()
  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable />
    case 'authenticated':
      return <Navigate to={safeNext(searchParams.get('next'))} replace />
    case 'anonymous':
      return children
  }
}

// ログインしている人だけが開ける画面を包む（C-01）。
// ログインしていない人は、いまの場所を戻り先に付けて、ログインの画面へ移す。
function RequireAuth({ children }: { children: (user: User) => ReactNode }) {
  const { state } = useAuth()
  const location = useLocation()
  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'error':
      return <Unreachable />
    case 'anonymous':
      // 自分でログアウトした人は、戻り先を付けずにログインの画面へ（次のログインで、またここへ戻す必要はない）。
      if (state.loggedOut === true) {
        return <Navigate to="/login" replace />
      }
      return <Navigate to={loginPathWithNext(location.pathname + location.search + location.hash)} replace />
    case 'authenticated':
      return children(state.user)
  }
}

// 画面の行き先の表。
export function AppRoutes() {
  return (
    <Routes>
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
      <Route path="/" element={<RequireAuth>{() => <Navigate to={AFTER_LOGIN_PATH} replace />}</RequireAuth>} />
      <Route path={AFTER_LOGIN_PATH} element={<RequireAuth>{(user) => <HomePage user={user} />}</RequireAuth>} />
      {/* どれにも当てはまらない場所。ログインしていない人には、あるかないかを教えずにログインの画面へ移す。 */}
      <Route path="*" element={<RequireAuth>{() => <NotFound />}</RequireAuth>} />
    </Routes>
  )
}

// アプリ全体。行き先を切りかえるしくみ（Router）は、この外側で包む
// （本番はブラウザの URL、テストはメモリーの中の URL を使うため）。
function App() {
  return (
    <AuthProvider>
      <AppRoutes />
    </AuthProvider>
  )
}

export default App
