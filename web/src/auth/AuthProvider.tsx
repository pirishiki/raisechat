import { useCallback, useEffect, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchMe, type User } from '../api/auth.ts'
import { isAbortError, setExpectedUser, UNAUTHENTICATED_EVENT } from '../api/client.ts'
import { setMovePerson } from '../lib/moveOrder.ts'
import { setEmojiUser } from '../lib/emojiMemory.ts'
import { storeUnsavedAttachments } from '../lib/attachmentUploads.ts'
import { clearInviteExpired } from '../lib/invite.ts'
import { clearOtherProfileDrafts } from '../lib/profileDraft.ts'
import { profileSave } from '../lib/profileSave.ts'
import { forgetReasonsEverywhere } from '../lib/messageDrafts.ts'
import { LOGIN_REASONS } from '../lib/sendReasons.ts'
import { noteSignedIn, setSignState } from '../lib/signState.ts'
import { markLoggingOut, reopenUser } from '../lib/tabGuard.ts'
import { consumeLogoutMark, receiveLogout, sweepLogoutMarks, userIdFromLogoutMark } from '../lib/tabMemory.ts'
import { AuthContext, type AuthContextValue, type AuthState, type RecheckResult } from './context.ts'

function sameUser(a: User, b: User): boolean {
  return a.id === b.id && a.loginId === b.loginId && a.displayName === b.displayName
}

// その人がログインしていると分かったときに、画面を出す前に呼ぶ（Q-67・Q-69）。
//   ① ほかのタブで、この人が自分でログアウトしていた（このタブが知らないうちに）なら、
//      このタブで、そのログアウトより前に書いた分を消す（あとに書いた分は残す。Q-73）。
//   ② このページで、この人の分を書かせない印（ログアウトで付けた）を外す。画面の最初の計算で書けるように、
//      画面を出す前（setState の前）に外す。印の間に変わった添付の書きかけは、ここで覚えに書く（画面と覚えをそろえる）。
//   ③ 「ログインが切れていたため…」「別の人がログインしていたため…」の、送れなかった理由を消す（もう当てはまらない。文とボタンは残す。
//      Q-884）。書かせない印を外したあとでないと、書けない。
// ① で消したら true（出ている画面は、消す前の中身を手元に持っているので、作り直しが要る）。
function acceptUser(userId: number): boolean {
  const wiped = consumeLogoutMark(userId)
  reopenUser(userId)
  storeUnsavedAttachments(userId)
  noteSignedIn(userId)
  forgetReasonsEverywhere(userId, LOGIN_REASONS)
  return wiped
}

// ログインの状態を持ち、中の画面に配る。
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' })
  // 聞き直すたびに 1 増える数。変わると、下の useEffect がもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)
  // 後ろで動いている「確かめ直し」の呼び出し。やめるときに使う。
  const recheckRef = useRef<AbortController | null>(null)

  // S-03 でログインが切れた覚え（lib/invite.ts の noteInviteExpired。Q-308・Q-327）を、要らなくなったら消す：
  //   - ログインできた（どの入口からでも。招待リンクを通らずに /login からログインし直したときも）
  //   - 自分でログアウトした（このタブ・ほかのタブ）：ログインが切れたのではないので、Q-307 の出し方（リンクを確かめて S-01 へ）にする
  // 消さないと、あとでこのタブで同じリンクを開いた人に、まちがって「ログインが切れています。…」が出る。
  useEffect(() => {
    if (state.status === 'authenticated' || (state.status === 'anonymous' && state.loggedOut === true)) {
      clearInviteExpired()
    }
    // 人が替わったら、前の人の「保存していない変えた欄」の覚え（Q-320）を捨てる（同じ人がログインし直したときは残る）。
    if (state.status === 'authenticated') {
      clearOtherProfileDrafts(state.user.id)
    }
  }, [state])

  // 人が替わったら、前の人が押して待たせてある移動を捨てる（U-03）。
  // 次の人の画面の部品が、出る直前（useLayoutEffect）に頼む移動まで捨てないように、それより必ず先に動く useInsertionEffect で行う。
  useInsertionEffect(() => {
    if (state.status === 'authenticated') {
      setMovePerson(state.user.id)
    } else if (state.status === 'anonymous') {
      setMovePerson(null)
    }
  }, [state])

  // ログインが切れた・別の人に替わったら、待っていた返事があとから届いても「最近使った絵文字」に数えない（F-17）。
  // 確かめ直しの「読み込み中」・届かなかったときは、まだ同じ人かもしれないので、替わったことにしない。
  useLayoutEffect(() => {
    if (state.status === 'authenticated') {
      setEmojiUser(state.user.id)
    } else if (state.status === 'anonymous') {
      setEmojiUser(null)
    }
  }, [state])

  // 後ろの確かめ直しをやめる。
  // この画面でログイン・ログアウトをしたら、その前に出した確かめ直しの答えは古い。
  // 古い答え（「ログインしていない」）が、あとから届いて、ログインしたばかりの状態を上書きしないようにする。
  const cancelRecheck = useCallback(() => {
    recheckRef.current?.abort()
    recheckRef.current = null
  }, [])

  // この画面が「誰のつもりか」を、サーバーを呼ぶ部品に伝える（client.ts の setExpectedUser の説明を参照）。
  // 画面に出すのと同じタイミング（useLayoutEffect）で入れる。あとから入れる（useEffect）と、
  // 新しい画面が出てから番号が入るまでの短い間に押された送信に、古い番号が付く。
  const currentUserId = state.status === 'authenticated' ? state.user.id : null
  // 今画面に出ている人の番号（あとから届いた返事が、誰の画面のものかを比べるのに使う）。
  const userIdRef = useRef<number | null>(null)
  // ログアウトを送っている最中の人の番号（LogoutButton が入れる）。送っていなければ null。
  const loggingOutRef = useRef<number | null>(null)
  // 同じ番号を、画面に配る用（入力欄が「ログアウトしています」を出す。Q-72）。
  const [loggingOutUserId, setLoggingOutUserId] = useState<number | null>(null)
  useLayoutEffect(() => {
    setExpectedUser(currentUserId)
    userIdRef.current = currentUserId
    return () => {
      setExpectedUser(null)
      userIdRef.current = null
    }
  }, [currentUserId])

  // プロフィールの保存の置き場に、今の人を伝える（L-245）。上の番号を入れたあとに行う：伝えると、すぐサーバーに聞くことがある。
  // 分からない間（読み込み中・届かない・ログインが切れた）は null：同じ人が戻るかもしれないので、捨てずに待つ。
  const loggedOut = state.status === 'anonymous' && state.loggedOut === true
  useLayoutEffect(() => {
    profileSave.setPerson(loggedOut ? 'out' : currentUserId)
  }, [currentUserId, loggedOut])

  // ログインの状態を、React の外（ファイルを選ぶ窓の答え）からも読めるようにする（lib/signState.ts）。
  const signState =
    state.status === 'authenticated' ? 'signedIn' : state.status !== 'anonymous' ? 'unknown' : loggedOut ? 'loggedOut' : 'signedOut'
  useLayoutEffect(() => {
    setSignState(signState)
    return () => setSignState('unknown')
  }, [signState])

  // 最初に開いたとき・「もう一度試す」のとき：サーバーに聞いて、状態を決める。
  // 聞いている間は「読み込んでいます」を出す（中の画面は消える）。
  useEffect(() => {
    // 画面が消えたあと・聞き直したあとに、古い答えが返ってきても、状態を書き換えないようにする。
    const controller = new AbortController()
    // 閉じていた・止まっていた間に、ほかのタブで誰かが自分でログアウトしていたら、その人の古い分を消す（Q-69）。
    sweepLogoutMarks()
    fetchMe(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          // この流れでは、中の画面はまだ出ていない（読み込み中）ので、消しても作り直しは要らない。
          acceptUser(result.data.id)
          setState({ status: 'authenticated', user: result.data })
        } else if (result.error.kind === 'http' && result.error.code === 'unauthenticated') {
          // ここでは「前にログインしていた人」を付けない。開いたばかり（読み込み直したばかり）の画面では、
          // 今の場所が、前の人の古い画面のものか、誰かが新しく開いたリンク（招待リンクなど）かを区別できない。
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

  // 確かめ直し：画面はそのままで（入力中の文を消さずに）、後ろでサーバーに聞き、変わっていたら状態を直す。
  // 「ログインしていない」と言われただけで、すぐログインしていない状態にはしない。
  // ログインし直す前に出した古い呼び出しの答えかもしれないので、今の本当の状態を聞いてから決める。
  // signal を渡した呼び出しは、その画面が消えたら（離れたら）答えを使わない（U-02・Q-306。離れたあとに届いた答えで画面を動かさない）。
  const recheck = useCallback((signal?: AbortSignal): Promise<RecheckResult> => {
    cancelRecheck()
    const controller = new AbortController()
    if (signal !== undefined) {
      if (signal.aborted) {
        controller.abort()
      } else {
        signal.addEventListener('abort', () => controller.abort(), { once: true })
      }
    }
    recheckRef.current = controller
    return fetchMe(controller.signal)
      .then((result): RecheckResult => {
        if (controller.signal.aborted) {
          return 'unknown'
        }
        if (result.ok) {
          const user = result.data
          if (acceptUser(user.id)) {
            // このタブが止まっていた間に、この人がほかのタブで自分でログアウトし、またログインしていた。
            // 古い分は消したが、出ている画面は消す前の文を手元に持っている。読み込みからやり直して、画面を作り直す。
            setState({ status: 'loading' })
            setReloadCount((n) => n + 1)
            return 'authenticated'
          }
          setState((prev) => {
            // 聞いている途中・聞けなかったときの表示は、上の流れ（最初の読み込み・「もう一度試す」）に任せる。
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
          // 知らせを受け取れなかった間に、ほかのタブで自分でログアウトしていた人の分を消す（Q-69）。
          sweepLogoutMarks()
          // ログアウトを送っている最中なら、自分でログアウトした結果が、返事より先に見えただけ。
          // 「ログインが切れた」として戻り先を付けると、ログアウトしたのに「元の画面に戻ります」と出てしまう。
          const loggingOutUserId = loggingOutRef.current
          // ログインしていた人を覚えておく（ログインの画面に付ける戻り先が、誰のものかを分けるため）。
          setState((prev) => {
            if (prev.status !== 'authenticated') {
              return prev
            }
            // ログアウトを押したのが、今の画面の人のときだけ（待っている間に別の人の画面に切り替わっていたら、当てはめない）。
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
  //   - このタブに戻ってきたとき（ほかのタブでログアウトした・別の人でログインし直した、を拾う）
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

  // ほかのタブで、誰かが自分で「ログアウト」を押した知らせ（tabMemory.ts の announceLogout が増やす回数）。
  // その人の分をこのタブからも消し（送れていないメッセージは残す。Q-70）、このあとの書き込みも止め、
  // その人の画面ならログインの画面へ移す（自分でログアウトしたのと同じく、戻り先を付けない）。
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const userId = userIdFromLogoutMark(event.key)
      if (userId === null || event.newValue === null) {
        return
      }
      receiveLogout(userId)
      if (userIdRef.current === userId) {
        cancelRecheck()
        setState({ status: 'anonymous', loggedOut: true })
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [cancelRecheck])

  const setUser = useCallback(
    (user: User) => {
      cancelRecheck()
      // 画面を出す前に、書かせない印を外す（ログアウトしたあと、同じ人がこのタブでログインし直したとき）。
      acceptUser(user.id)
      setState({ status: 'authenticated', user })
    },
    [cancelRecheck],
  )
  const setLoggedOut = useCallback(
    (userId: number) => {
      // 返事を待っている間に、ほかのタブで別の人がログインし、この画面がその人に切り替わっていた。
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
    // 送信を止める印（Q-72）。送る直前の確かめは、画面の書き換えを待たずに、こちらを読む。
    markLoggingOut(userId, inFlight)
    if (inFlight) {
      loggingOutRef.current = userId
      setLoggingOutUserId(userId)
      profileSave.logoutStarted(userId)
    } else if (loggingOutRef.current === userId) {
      // 自分が入れた印だけを消す。前の人のログアウトの返事があとから届いても、
      // そのあとに押した新しい人の印を消さない。
      loggingOutRef.current = null
      setLoggingOutUserId(null)
    }
  }, [])
  const reload = useCallback(() => {
    cancelRecheck()
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }, [cancelRecheck])

  const value = useMemo<AuthContextValue>(
    () => ({ state, loggingOutUserId, setUser, setLoggedOut, setLoggingOut, reload, recheck }),
    [state, loggingOutUserId, setUser, setLoggedOut, setLoggingOut, reload, recheck],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
