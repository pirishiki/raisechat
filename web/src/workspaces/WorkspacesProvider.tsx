import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchWorkspaces, type WorkspaceListItem } from '../api/workspaces.ts'
import { loadFailureOf } from '../lib/messages.ts'
import { useRealtime } from '../realtime/context.ts'
import { WorkspacesContext, type WorkspacesContextValue, type WorkspacesState } from './context.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { isForCurrentUser, WORKSPACES_CHANGED_EVENT } from './changedEvent.ts'

// ログインしている人が入っているワークスペースの一覧を持ち、中の画面に配る。
//
// 使う側は、ログインしている人が変わったら作り直すこと（key に人の番号を渡す）。
// 作り直すと、前の人の一覧が残らない（別の人でログインし直したとき、前の人のワークスペースを出したままにしない）。
export function WorkspacesProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<WorkspacesState>({ status: 'loading' })
  // 今出している呼び出し。新しく聞くときは、前のものをやめる
  // （遅い古い答えが、あとから届いて、新しい答えを上書きしないように。使うのは、最後に聞いたものの答えだけ）。
  const currentRef = useRef<AbortController | null>(null)
  // 一覧を 1 回でも読めたか。
  const loadedRef = useRef(false)
  // 読み込みの番号。始めるたびに 1 増やし、答えの一覧に付ける。
  const loadSeqRef = useRef(0)

  // サーバーに聞く。画面はそのままで、答えが来たときにだけ状態を書き換える。返すのは、この読み込みの番号。
  const load = useCallback((): number => {
    currentRef.current?.abort()
    const controller = new AbortController()
    currentRef.current = controller
    loadSeqRef.current += 1
    const loadId = loadSeqRef.current
    fetchWorkspaces(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        // 答えが来たので、「聞いている途中」ではなくなった。
        currentRef.current = null
        if (result.ok) {
          loadedRef.current = true
          setState({ status: 'ready', workspaces: result.data, loadId })
          return
        }
        // 読めなかった。前に読めた一覧があれば、それを出し続ける（通信が少し切れただけで、印を消さない）。
        // まだ 1 回も読めていないときだけ、「読めなかった」にする。
        const failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
        setState((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure }))
      })
      .catch(() => {
        // やめた呼び出し・思わぬ失敗。やめたものは何もしない。
        if (controller.signal.aborted) {
          return
        }
        currentRef.current = null
        setState((prev) => (prev.status === 'ready' ? prev : { status: 'error' }))
      })
    return loadId
  }, [])

  // この部品が、まだ画面にあるか。人が変わって片づけられたあとに届いた返事で、動かないようにする。
  const aliveRef = useAliveRef()

  // 最初に 1 回読む。
  useEffect(() => {
    load()
    return () => {
      currentRef.current?.abort()
      currentRef.current = null
    }
  }, [load])

  // このタブに戻ってきたときに、後ろで読み直す（ほかのタブで作ったワークスペースを、印に出す。F-21）。
  useEffect(() => {
    const run = () => load()
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        run()
      }
    }
    window.addEventListener('focus', run)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', run)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  // メンバーかオーナーが変わった知らせ（キックされた・やめた・譲られた。Q-84）と、つなぎ直したときは、後ろで読み直す。
  // 別のワークスペースを開いている間にキックされても、左の印から消え、自分の設定の画面の「やめる」の出し方も変わる。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === 'members' || event.type === 'resync') {
        load()
      }
    })
  }, [subscribe, load])

  // ほかの外側（ログインしている人の S-03）で参加できた、という知らせでも読み直す（changedEvent.ts。Q-306）。
  useEffect(() => {
    const onChanged = (event: Event) => {
      if (isForCurrentUser(event)) {
        load()
      }
    }
    window.addEventListener(WORKSPACES_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(WORKSPACES_CHANGED_EVENT, onChanged)
  }, [load])

  // 聞き直す。「読み込んでいます」に切り替えてから聞く。
  const reload = useCallback(() => {
    setState({ status: 'loading' })
    load()
  }, [load])
  const refresh = load

  const add = useCallback(
    (workspace: WorkspaceListItem) => {
      // もう片づけられている（「作る」の返事を待っている間に、別の人の画面に切り替わった）。
      // 前の人のワークスペースを、新しい人の画面に足さない・聞き直さない。呼んだ側も、そこへ移らない。
      if (!aliveRef.current) {
        return false
      }
      // 読めている一覧には、すぐ足す。もうあれば（同じ送信が 2 回届いたときなど）足さない。
      setState((prev) => {
        if (prev.status !== 'ready' || prev.workspaces.some((w) => w.id === workspace.id)) {
          return prev
        }
        // 番号は変えない（サーバーから読んだ一覧ではないため）。
        return { status: 'ready', workspaces: [...prev.workspaces, workspace], loadId: prev.loadId }
      })
      // 一覧を聞いている途中だったとき・まだ 1 回も読めていないときは、サーバーに聞き直す。
      // 途中の呼び出しは、作る前に出したものかもしれない。その答え（新しいものが入っていない一覧）が
      // あとから届くと、今足した印が消える。聞き直すと、古い呼び出しはやめになり、新しい一覧が届く。
      if (currentRef.current !== null || !loadedRef.current) {
        load()
      }
      return true
    },
    [load, aliveRef],
  )

  const value = useMemo<WorkspacesContextValue>(
    () => ({ state, reload, refresh, add }),
    [state, reload, refresh, add],
  )

  return <WorkspacesContext.Provider value={value}>{children}</WorkspacesContext.Provider>
}
