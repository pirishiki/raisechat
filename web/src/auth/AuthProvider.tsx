import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchMe, type User } from '../api/auth.ts'
import { isAbortError, UNAUTHENTICATED_EVENT } from '../api/client.ts'
import { AuthContext, type AuthContextValue, type AuthState, type RecheckResult } from './context.ts'

function sameUser(a: User, b: User): boolean {
  return a.id === b.id && a.loginId === b.loginId && a.displayName === b.displayName
}

// ログインの状態を持ち、中の画面に配る。
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' })
  // 聞き直すたびに 1 ふえる数。変わると、下の useEffect がもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)
  // うしろで動いている「確かめ直し」の呼び出し。やめるときに使う。
  const recheckRef = useRef<AbortController | null>(null)

  // うしろの確かめ直しをやめる。
  // この画面でログイン・ログアウトをしたら、その前に出した確かめ直しの答えは古い。
  // 古い答え（「ログインしていない」）が、あとから届いて、ログインしたばかりの状態を上書きしないようにする。
  const cancelRecheck = useCallback(() => {
    recheckRef.current?.abort()
    recheckRef.current = null
  }, [])

  // 最初に開いたとき・「もう一度試す」のとき：サーバーに聞いて、状態を決める。
  // 聞いている間は「読みこんでいます」を出す（中の画面は消える）。
  useEffect(() => {
    // 画面が消えたあと・聞き直したあとに、古い答えが返ってきても、状態を書きかえないようにする。
    const controller = new AbortController()
    fetchMe(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          setState({ status: 'authenticated', user: result.data })
        } else if (result.error.kind === 'http' && result.error.code === 'unauthenticated') {
          setState({ status: 'anonymous' })
        } else {
          // 届かない・サーバーの中の失敗。「ログインしていない」とは分ける
          // （ログインしている人を、ログインの画面に移してしまわないように）。
          setState({ status: 'error' })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'error' })
      })
    return () => controller.abort()
  }, [reloadCount])

  // 確かめ直し：画面はそのままで（入力中の文を消さずに）、うしろでサーバーに聞き、変わっていたら状態を直す。
  // 「ログインしていない」と言われただけで、すぐログインしていない状態にはしない。
  // ログインし直す前に出した古い呼び出しの答えかもしれないので、いまの本当の状態を聞いてから決める。
  const recheck = useCallback((): Promise<RecheckResult> => {
    cancelRecheck()
    const controller = new AbortController()
    recheckRef.current = controller
    return fetchMe(controller.signal)
      .then((result): RecheckResult => {
        if (controller.signal.aborted) {
          return 'unknown'
        }
        if (result.ok) {
          const user = result.data
          setState((prev) => {
            // 聞いている途中・聞けなかったときの表示は、上の流れ（最初の読みこみ・「もう一度試す」）に任せる。
            if (prev.status !== 'authenticated' && prev.status !== 'anonymous') {
              return prev
            }
            // 同じ人なら、何も変えない（画面を作り直さない）。
            if (prev.status === 'authenticated' && sameUser(prev.user, user)) {
              return prev
            }
            return { status: 'authenticated', user }
          })
          return 'authenticated'
        }
        if (result.error.kind === 'http' && result.error.code === 'unauthenticated') {
          setState((prev) => (prev.status === 'authenticated' ? { status: 'anonymous' } : prev))
          return 'anonymous'
        }
        // 届かない・サーバーの中の失敗では、何も変えない（通信が少し切れただけで、画面を消さない）。
        return 'unknown'
      })
      .catch((): RecheckResult => 'unknown') // やめた呼び出し・思わぬ失敗。状態は変えない。
  }, [cancelRecheck])

  // 確かめ直しを、次のときに動かす。
  //   - このタブにもどってきたとき（ほかのタブでログアウトした・別の人でログインし直した、を拾う）
  //   - どこかの呼び出しに、サーバーが「ログインしていない」と答えたとき
  useEffect(() => {
    const run = () => {
      void recheck()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        run()
      }
    }
    window.addEventListener(UNAUTHENTICATED_EVENT, run)
    window.addEventListener('focus', run)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener(UNAUTHENTICATED_EVENT, run)
      window.removeEventListener('focus', run)
      document.removeEventListener('visibilitychange', onVisible)
      cancelRecheck()
    }
  }, [recheck, cancelRecheck])

  const setUser = useCallback(
    (user: User) => {
      cancelRecheck()
      setState({ status: 'authenticated', user })
    },
    [cancelRecheck],
  )
  const setLoggedOut = useCallback(() => {
    cancelRecheck()
    setState({ status: 'anonymous', loggedOut: true })
  }, [cancelRecheck])
  const reload = useCallback(() => {
    cancelRecheck()
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }, [cancelRecheck])

  const value = useMemo<AuthContextValue>(
    () => ({ state, setUser, setLoggedOut, reload, recheck }),
    [state, setUser, setLoggedOut, reload, recheck],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
