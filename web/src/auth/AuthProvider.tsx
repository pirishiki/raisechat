import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchMe, type User } from '../api/auth.ts'
import { isAbortError, setExpectedUser, UNAUTHENTICATED_EVENT } from '../api/client.ts'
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

  // この画面が「だれのつもりか」を、サーバーを呼ぶ部品に伝える（client.ts の setExpectedUser の説明を参照）。
  // 画面に出すのと同じタイミング（useLayoutEffect）で入れる。あとから入れる（useEffect）と、
  // 新しい画面が出てから番号が入るまでの短い間に押された送信に、古い番号が付く。
  const currentUserId = state.status === 'authenticated' ? state.user.id : null
  // いま画面に出ている人の番号（あとから届いた返事が、だれの画面のものかを比べるのに使う）。
  const userIdRef = useRef<number | null>(null)
  // ログアウトを送っている最中の人の番号（LogoutButton が入れる）。送っていなければ null。
  const loggingOutRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    setExpectedUser(currentUserId)
    userIdRef.current = currentUserId
    return () => {
      setExpectedUser(null)
      userIdRef.current = null
    }
  }, [currentUserId])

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
          // ここでは「前にログインしていた人」を付けない。開いたばかり（読みこみ直したばかり）の画面では、
          // いまの場所が、前の人の古い画面のものか、だれかが新しく開いたリンク（招待リンクなど）かを区別できない。
          // 区別できないものを捨てると、開こうとしたリンクが黙って使われないので、戻り先はそのまま使う。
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
          // ログアウトを送っている最中なら、自分でログアウトした結果が、返事より先に見えただけ。
          // 「ログインが切れた」として戻り先を付けると、ログアウトしたのに「元の画面に戻ります」と出てしまう。
          const loggingOutUserId = loggingOutRef.current
          // ログインしていた人を覚えておく（ログインの画面に付ける戻り先が、だれのものかを分けるため）。
          setState((prev) => {
            if (prev.status !== 'authenticated') {
              return prev
            }
            // ログアウトを押したのが、いまの画面の人のときだけ（待っている間に別の人の画面に切りかわっていたら、当てはめない）。
            return loggingOutUserId === prev.user.id
              ? { status: 'anonymous', loggedOut: true }
              : { status: 'anonymous', previousUserId: prev.user.id }
          })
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
  const setLoggedOut = useCallback(
    (userId: number) => {
      // 返事を待っている間に、ほかのタブで別の人がログインし、この画面がその人に切りかわっていた。
      // 消えたのは前の人の札で、新しい人はログインしたまま。新しい人の画面を、ログインの画面に移さない。
      if (userIdRef.current !== null && userIdRef.current !== userId) {
        return
      }
      cancelRecheck()
      setState({ status: 'anonymous', loggedOut: true })
    },
    [cancelRecheck],
  )
  const setLoggingOut = useCallback((userId: number, inFlight: boolean) => {
    if (inFlight) {
      loggingOutRef.current = userId
    } else if (loggingOutRef.current === userId) {
      // 自分が入れた印だけを消す。前の人のログアウトの返事があとから届いても、
      // そのあとに押した新しい人の印を消さない。
      loggingOutRef.current = null
    }
  }, [])
  const reload = useCallback(() => {
    cancelRecheck()
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }, [cancelRecheck])

  const value = useMemo<AuthContextValue>(
    () => ({ state, setUser, setLoggedOut, setLoggingOut, reload, recheck }),
    [state, setUser, setLoggedOut, setLoggingOut, reload, recheck],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
