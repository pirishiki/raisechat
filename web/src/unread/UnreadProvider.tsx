import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchUnread, markRead as postRead, type UnreadConversation } from '../api/unread.ts'
import { isAbortError } from '../api/client.ts'
import { useRealtime } from '../realtime/context.ts'
import {
  BASE_TITLE,
  countLabel,
  UNREAD_RETRY_STEPS_MS,
  UnreadContext,
  workspaceSummary,
  type UnreadContextValue,
  type UnreadState,
} from './context.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'

type Byworkspace = Map<number, Map<number, UnreadConversation>>

// 会話ごとの鍵（ワークスペースの番号と会話の番号）。
function key(workspaceId: number, conversationId: number): string {
  return `${workspaceId}/${conversationId}`
}

// ログインしている人の、入っているワークスペース全部の未読を持ち、中の画面に配る（F-41。Q-155）。
// 使う側は、人が変わったら作り直すこと（RealtimeProvider の中に置く。RealtimeProvider の key が人の番号）。
export function UnreadProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<UnreadState>({ status: 'loading' })

  // ---- 読み直しを 1 本ずつ出す仕組み ----
  // 出している途中か。途中に頼まれたら again を立て、答えのあとにもう 1 回だけ聞く
  // （知らせが続いても呼び出しは重ならず、最後の知らせのあとの中身が必ず届く）。
  const inFlightRef = useRef(false)
  const againRef = useRef(false)
  const controllerRef = useRef<AbortController | null>(null)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const failuresRef = useRef(0)
  const aliveRef = useAliveRef()

  // ---- 自分が送った既読を、読み直しの答えに重ねる仕組み（Q-156） ----
  // 会話ごとに、送った・送っている一番大きい番号。同じ番号を何度も送らない。送れなかったら消す（次の機会にもう一度送る）。
  // 読み直しの答えは、いつ届いても捨てずに使い、この番号が答えの「会話の一番新しい通し番号」以上の会話は、
  // 既読として外して出す（既読の返事より前の中身の答えでも、消した太字が戻らない。答えを捨てないので、
  // ほかの会話の印も止まらず、聞き直しも繰り返さない）。
  const sentRef = useRef(new Map<string, number>())
  // 最後に読めたサーバーの答え（重ねる前）。送れなかったときに、重ねるのをやめて出し直すのに使う。
  const rawRef = useRef<Byworkspace | null>(null)
  // 答えに、送った既読を重ねる。
  const overlay = useCallback((raw: Byworkspace): Byworkspace => {
    const result: Byworkspace = new Map()
    for (const [workspaceId, conversations] of raw) {
      const kept = new Map<number, UnreadConversation>()
      for (const [conversationId, c] of conversations) {
        const sent = sentRef.current.get(key(workspaceId, conversationId))
        if (sent === undefined || sent < c.lastSeq) {
          kept.set(conversationId, c)
        }
      }
      result.set(workspaceId, kept)
    }
    return result
  }, [])
  // 答えのあとに、自分（load）をもう一度呼ぶための写し。
  const loadRef = useRef<() => void>(() => {})

  const load = useCallback(() => {
    if (!aliveRef.current) {
      return
    }
    if (inFlightRef.current) {
      againRef.current = true
      return
    }
    if (retryTimerRef.current !== null) {
      // 間を空けて聞き直すのを待っている間に頼まれた。待たずに今聞く。
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    inFlightRef.current = true
    againRef.current = false
    const controller = new AbortController()
    controllerRef.current = controller
    let failed = false
    fetchUnread(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (!result.ok) {
          failed = true
          return
        }
        const byWorkspace: Byworkspace = new Map()
        for (const ws of result.data) {
          const conversations = new Map<number, UnreadConversation>()
          for (const c of ws.conversations) {
            conversations.set(c.conversationId, c)
          }
          byWorkspace.set(ws.workspaceId, conversations)
        }
        failuresRef.current = 0
        rawRef.current = byWorkspace
        setState({ status: 'ready', byWorkspace: overlay(byWorkspace) })
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        failed = true
      })
      .finally(() => {
        if (controller.signal.aborted || !aliveRef.current) {
          return
        }
        inFlightRef.current = false
        controllerRef.current = null
        if (againRef.current) {
          loadRef.current()
          return
        }
        if (failed) {
          // 前に出していた印は、そのまま出す。間を空けて聞き直す。
          const step = Math.min(failuresRef.current, UNREAD_RETRY_STEPS_MS.length - 1)
          failuresRef.current += 1
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null
            loadRef.current()
          }, UNREAD_RETRY_STEPS_MS[step])
        }
      })
  }, [overlay, aliveRef])
  useEffect(() => {
    loadRef.current = load
  }, [load])

  // 最初に 1 回読む。片づけるときは、出している呼び出しと待っているタイマーをやめる。
  useEffect(() => {
    load()
    return () => {
      controllerRef.current?.abort()
      controllerRef.current = null
      inFlightRef.current = false
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [load])

  // 知らせを受けたら読み直す（F-41「数え方」）。未読が変わりうる知らせは全部。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      switch (event.type) {
        case 'message':
        case 'message_changed':
        case 'read':
        case 'channels':
        case 'members':
        case 'resync':
          load()
          return
      }
    })
  }, [subscribe, load])

  // タブに戻ったときも読み直す（線が切れていた間の分を取りこぼさない）。
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        load()
      }
    }
    window.addEventListener('focus', load)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', load)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  // 既読を送れなかった回数（続けて失敗した数。間を空ける長さを決める）と、待っているタイマー。
  const markFailuresRef = useRef(0)
  const markRetryTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>())
  // 送れなかったあと、もう一度送るまで間を空けている会話。
  const waitingRetryRef = useRef(new Set<string>())
  // 会話ごとに、これまで送った一番大きい既読の番号（送れなくても消さない）。古い番号の失敗を見分けるため。
  const highestSentRef = useRef(new Map<string, number>())
  // 送れなかった既読を、もう一度送ってよくなった印。会話の列が、これの変化で「既読になるとき」を確かめ直す。
  const [retryTick, setRetryTick] = useState(0)
  useEffect(() => {
    const timers = markRetryTimersRef.current
    return () => {
      for (const t of timers) {
        clearTimeout(t)
      }
      timers.clear()
    }
  }, [])

  const markRead = useCallback(
    (workspaceId: number, conversationId: number, seq: number) => {
      const k = key(workspaceId, conversationId)
      if ((sentRef.current.get(k) ?? 0) >= seq || waitingRetryRef.current.has(k)) {
        // もう送った・送っている番号か、送れなかったあとで、もう一度送るまで間を空けている。
        return
      }
      sentRef.current.set(k, seq)
      highestSentRef.current.set(k, Math.max(highestSentRef.current.get(k) ?? 0, seq))
      // 画面の太字・数字は、返事を待たずに消す（Q-156）。手元の未読の、一番新しい通し番号まで読んだときだけ消える
      // （それより手前までなら、まだ未読が残っているかもしれない。overlay の決まり）。
      if (rawRef.current !== null) {
        setState({ status: 'ready', byWorkspace: overlay(rawRef.current) })
      }
      // 送れなかったとき：重ねるのをやめて太字を戻す。もう一度送るのは、間を空けてから
      // （すぐ送り直すと、サーバーが失敗し続ける間、送る・読み直すが休みなく回り続ける）。
      const failed = () => {
        if (!aliveRef.current) {
          return
        }
        if ((highestSentRef.current.get(k) ?? 0) > seq) {
          // この会話には、もっと新しい番号をもう送った（送っている・送れなかった）。そちらが送れれば、この番号も既読になる。
          // そちらが送れなければ、そちらの失敗で太字を戻し、間を空けている。ここで間を空けると、送れた新しい番号のあとの
          // 既読まで止めてしまう（開いて見ている会話に、最大 30 秒、太字が残る）。新しい番号の失敗の間が切れたあとに
          // この失敗が遅れて届いたときも、間を空け直さない（送り直しが 1 段遅れるため）。
          // sentRef は失敗で消すので、ここでは消さない「送った一番大きい番号」で比べる。
          return
        }
        if (sentRef.current.get(k) === seq) {
          sentRef.current.delete(k)
        }
        if (rawRef.current !== null) {
          setState({ status: 'ready', byWorkspace: overlay(rawRef.current) })
        }
        if (waitingRetryRef.current.has(k)) {
          // もう間を空けている（新しい番号が先に送れなかった）。待ちは会話ごとに 1 つ。2 つ立てると、
          // 先に切れたほうが待ちを消して、長くした待ちより早く送り直してしまう。
          return
        }
        waitingRetryRef.current.add(k)
        const step = Math.min(markFailuresRef.current, UNREAD_RETRY_STEPS_MS.length - 1)
        markFailuresRef.current += 1
        const timer = setTimeout(() => {
          markRetryTimersRef.current.delete(timer)
          waitingRetryRef.current.delete(k)
          // 会話の列に「既読になるとき」を確かめ直してもらう（そろっていれば、もう一度送る）。
          setRetryTick((n) => n + 1)
        }, UNREAD_RETRY_STEPS_MS[step])
        markRetryTimersRef.current.add(timer)
      }
      postRead(workspaceId, conversationId, seq)
        .then((result) => {
          if (result.ok) {
            markFailuresRef.current = 0
          } else {
            failed()
          }
        })
        .catch(() => failed())
        .finally(() => {
          // 送れても送れなくても、今の中身を 1 回読み直す。
          load()
        })
    },
    [load, overlay, aliveRef],
  )

  // タブのタイトル：全部のワークスペースの、DM の未読とチャンネルのメンションの合計（Q-160・F-42「印とタイトル」）。
  const badgeTotal = useMemo(() => {
    if (state.status !== 'ready') {
      return 0
    }
    let total = 0
    for (const conversations of state.byWorkspace.values()) {
      total += workspaceSummary(conversations).badgeCount
    }
    return total
  }, [state])
  useEffect(() => {
    document.title = badgeTotal > 0 ? `(${countLabel(badgeTotal)}) ${BASE_TITLE}` : BASE_TITLE
  }, [badgeTotal])
  // 片づけたら（ログアウトした・人が変わった）、前の人の数をタイトルに残さない。
  useEffect(() => {
    return () => {
      document.title = BASE_TITLE
    }
  }, [])

  const value = useMemo<UnreadContextValue>(() => ({ state, markRead, retryTick }), [state, markRead, retryTick])
  return <UnreadContext.Provider value={value}>{children}</UnreadContext.Provider>
}
