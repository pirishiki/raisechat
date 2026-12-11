import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent, KeyboardEvent, RefObject } from 'react'
import type { User } from '../api/auth.ts'
import { joinChannel } from '../api/channels.ts'
import { isAbortError } from '../api/client.ts'
import { fetchMessages, type Message } from '../api/messages.ts'
import { useAuth } from '../auth/context.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { firstChar } from '../lib/firstChar.ts'
import {
  cleanBody,
  discardPending,
  draftBodyApartFromPending,
  forgetSentMessage,
  readMessageDraft,
  writeMessageDraft,
} from '../lib/messageDrafts.ts'
import { formatTime, toRows } from '../lib/messageRows.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { isLoggingOut } from '../lib/tabGuard.ts'
import { useRealtime } from '../realtime/context.ts'
import { MessageBody } from './MessageBody.tsx'
import { deliver, isInFlight, NOT_JOINED_MESSAGE, OUTBOX_EVENT, type OutboxDetail } from './outbox.ts'

// 会話の列の中身：メッセージの一覧と、入力欄（機能定義書の F-11、画面設計書の S-05）。
// 呼ぶ側は、key に会話の番号を渡して、会話を切り替えたら中の状態を作り直す
// （前の会話のメッセージや書きかけを、次の会話に出さないため）。

// 一覧の読み込みの状態。
// error（聞けなかった）と、0 件で読めた ready は分ける（聞けなかっただけなのに「まだメッセージがありません」と出さない）。
type ListState =
  | { status: 'loading' }
  // failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。出す文を変える。
  | { status: 'error'; failure: LoadFailure }
  | { status: 'notFound' }
  // チャンネルが削除されていた（F-33）。「見つかりません」とは分けて出す（Q-33）。
  | { status: 'deleted' }
  | {
      status: 'ready'
      // 古い順。同じメッセージは 1 つだけ。
      messages: Message[]
      // これより古いメッセージが、まだあるか。
      hasOlder: boolean
      // 古い分の読み込みの状態。
      older: 'idle' | 'loading' | 'error'
    }

// 送って、まだ「送れた」と分かっていないメッセージ（画面には、薄く出す。C-07）。会話に 1 つまで（Q-38）。
//   sending：返事を待っている（「送っています…」）
//   failed：送れなかった（「送れませんでした」「もう一度送る」「取り消す」）
type Outbox = { body: string; clientKey: string; status: 'sending' | 'failed' }

// フォーカスの行き先。input は入力欄、list はメッセージの枠、
// notFound は、入力欄がなくなったあとに出るもの（「この会話は見つかりません。」の文か、「参加する」のボタン）。
type FocusTarget = 'input' | 'list' | 'notFound'

// 付けた相手が画面から消えるとき、その中にフォーカスがあったら、行き先を rescueRef に書く。
// React は、消す相手を画面から外す前に、ref を null で呼ぶ。そのときはまだ、フォーカスは消える相手の中にある
// （外したあとで見ても、フォーカスはもうページ全体に落ちていて、消えた相手の中にあったかどうかが分からない）。
function useVanishWatch(rescueRef: RefObject<FocusTarget | null>, target: FocusTarget): (node: HTMLElement | null) => void {
  const nodeRef = useRef<HTMLElement | null>(null)
  return useCallback(
    (node: HTMLElement | null) => {
      if (node === null && nodeRef.current !== null && nodeRef.current.contains(document.activeElement)) {
        rescueRef.current = target
      }
      nodeRef.current = node
    },
    [rescueRef, target],
  )
}

// 2 つの並びを 1 つにする。同じ番号のメッセージは 1 つにし（あとから来たほうを使う）、通し番号の順に並べる。
// 送信の返事・新しい分の取り直し・古い分の読み込みが、同じメッセージを別々に運んでくることがあるため。
function mergeMessages(current: Message[], incoming: Message[]): Message[] {
  const byId = new Map<number, Message>()
  for (const m of current) {
    byId.set(m.id, m)
  }
  for (const m of incoming) {
    byId.set(m.id, m)
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

// 一番下の近くを見ているとみなす、下からの長さ。
const STICK_TO_BOTTOM_PX = 40
// 一番上の近くまで来たとみなす、上からの長さ。ここまで来たら、古い分を読みにいく。
const LOAD_OLDER_PX = 80
// 新しい分の取り直しに失敗したとき、もう一度聞くまでに待つ長さ。失敗が続くたびに、次の段へ進む（最後の段が上限）。
const REFRESH_RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]

export function MessagePane({
  user,
  workspaceId,
  conversationId,
  joined,
  onChannelsStale,
}: {
  user: User
  workspaceId: number
  conversationId: number
  // 自分が、このチャンネルに入っているか。入っていないパブリックチャンネルは、読めるが書けない（F-22）。
  // 入っていないときは、入力欄の場所に「参加する」を出す。
  joined: boolean
  // チャンネルの今の様子が、画面の思っているものと違うと分かったときに呼ぶ
  // （削除されていた・入っていなかった・見つからなかった・参加できた）。外側が、チャンネルの一覧を読み直す。
  onChannelsStale: () => void
}) {
  // この人のログアウトを送っている最中か（Q-72）。この間は、送らない（押したあとに送った文が、確かめなしで消えないように）。
  const loggingOut = useAuth().loggingOutUserId === user.id
  // あとから動く処理（取り直し・送信の結果の知らせ）から呼ぶための、一番新しい onChannelsStale の写し。
  const staleRef = useRef(onChannelsStale)
  useEffect(() => {
    staleRef.current = onChannelsStale
  }, [onChannelsStale])

  const [state, setState] = useState<ListState>({ status: 'loading' })
  // 「もう一度試す」を押すたび・一覧が出ていないうちに送れたときに 1 増える数。変わると、開いたときの読み込みがもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)

  // 画面の中の今の状態を、あとから動く処理（スクロール・取り直し）から読むための写し。
  // 画面を書き換えた直後に写す（useLayoutEffect）。あとで写すと、書き換えてから写すまでの短い間に届いた知らせが、
  // 1 つ前の状態を見て動く（「読めなかった」に変わったのに「読み込み中」と見て、読み直さない）。
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])

  // この画面が消えたら、出している呼び出しを全部やめる合図。
  const abortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller
    return () => controller.abort()
  }, [])

  // 「ここまでは続けて読めた」という通し番号。新しい分の取り直しは、いつもここから先を聞く。
  // 送信の返事で届いた自分のメッセージの番号は、ここに入れない。間に別のタブの発言があると、
  // それを読まないまま先へ進んで、抜けたままになるため（F-11「取り直しで抜けを作らない」）。
  const syncedSeqRef = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)
  // 一番下を見ているか。見ているときだけ、新しいメッセージが来たら下へ送る
  // （古いところを読んでいる人を、勝手に下へ動かさない）。
  const stickToBottomRef = useRef(true)

  // ---- 開いたときの読み込み（新しい 50 件） ----
  useEffect(() => {
    const controller = new AbortController()
    fetchMessages(workspaceId, conversationId, { kind: 'latest' }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          const { messages, hasOlder } = result.data
          syncedSeqRef.current = messages.length > 0 ? messages[messages.length - 1].seq : 0
          // 読めたら、一番下（新しいところ）を見せる。
          stickToBottomRef.current = true
          setState({ status: 'ready', messages, hasOlder, older: 'idle' })
        } else if (result.error.kind === 'http' && result.error.code === 'not_found') {
          setState({ status: 'notFound' })
          // 一覧にはあるのに、開けなかった（ほかのタブで抜けた、など）。一覧を読み直してもらう。
          staleRef.current()
        } else if (result.error.kind === 'http' && result.error.code === 'channel_deleted') {
          setState({ status: 'deleted' })
          staleRef.current()
        } else {
          setState({
            status: 'error',
            failure: loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined),
          })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'error', failure: 'network' })
      })
    return () => controller.abort()
  }, [workspaceId, conversationId, reloadCount])

  const retry = useCallback(() => {
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }, [])

  // ---- 押したものが消えるときの、フォーカスの行き先 ----
  // 押したボタンが画面から消えると、フォーカスは行き場を失い、キーボードや読み上げの人が場所を見失う。
  // 「フォーカスの入っているものが消えた」ことを下の useVanishWatch が覚え、画面を書き換えた直後に、
  // ここで、決めた行き先（入力欄か、メッセージの枠）へ移す。
  const rescueFocusRef = useRef<FocusTarget | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // 「読み込めなかった」の知らせと「もう一度試す」。消えたら、入力欄へ。
  const errorNoticeRef = useVanishWatch(rescueFocusRef, 'input')
  // 古い分を読むボタン。全部読み終えて消えたら、メッセージの枠へ。
  const olderBoxRef = useVanishWatch(rescueFocusRef, 'list')
  // 送れなかったメッセージの「もう一度送る」「取り消す」。消えたら、入力欄へ。
  const failedBoxRef = useVanishWatch(rescueFocusRef, 'input')
  // 入力欄と「送信」。会話が見つからないと分かって消えたら、「この会話は見つかりません。」の文へ。
  // 入っていないと分かって、入力欄が「参加する」に変わったときは、そのボタンへ。
  const composerRef = useVanishWatch(rescueFocusRef, 'notFound')
  const notFoundRef = useRef<HTMLParagraphElement>(null)
  // 「参加する」の枠。参加できて消えたら、入力欄へ。
  const joinBoxRef = useVanishWatch(rescueFocusRef, 'input')
  const joinButtonRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const target = rescueFocusRef.current
    if (target === null) {
      return
    }
    rescueFocusRef.current = null
    if (target === 'input' && inputRef.current !== null) {
      inputRef.current.focus()
    } else if (target === 'list') {
      listRef.current?.focus()
    } else {
      // 入力欄がもうない。会話が見つからない・削除されたときは、その知らせの文へ、
      // 入っていないと分かったときは、「参加する」のボタンへ移す。
      ;(notFoundRef.current ?? joinButtonRef.current)?.focus()
    }
  })

  // ---- 新しい分の取り直し ----
  // 取り直しの最中かどうか。最中にもう一度頼まれたら、終わったあとにもう 1 回だけ動かす。
  const refreshingRef = useRef(false)
  const refreshAgainRef = useRef(false)
  // 開いたときの読み込みの最中に、取り直しを頼まれたか。読み込みが終わったら、取り直す。
  // 読み込みは、頼まれる前の DB の中身を読んでいるかもしれない。頼みを捨てると、その間に入ったメッセージが出ない。
  const refreshAfterLoadRef = useRef(false)
  // 取り直しに失敗したあとの、もう一度聞くためのタイマーと、続けて失敗した回数。
  const refreshRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshFailuresRef = useRef(0)
  // タイマーから呼ぶための、一番新しい refreshNew の写し（下で入れる）。
  const refreshNewRef = useRef<() => Promise<void>>(async () => {})

  const refreshNew = useCallback(async () => {
    if (stateRef.current.status === 'loading') {
      refreshAfterLoadRef.current = true
      return
    }
    if (stateRef.current.status !== 'ready') {
      // 一覧を読めなかった・会話が見つからない。「もう一度試す」が、新しいところまで読む。
      return
    }
    if (refreshingRef.current) {
      refreshAgainRef.current = true
      return
    }
    refreshingRef.current = true
    // 待っている「もう一度聞く」があれば、今聞くので、やめる。
    if (refreshRetryTimerRef.current !== null) {
      clearTimeout(refreshRetryTimerRef.current)
      refreshRetryTimerRef.current = null
    }
    // この回の結果。retry は、間を空けてもう一度聞く失敗（届かない・サーバーの中の失敗）。
    let outcome: 'ok' | 'retry' | 'stop' = 'ok'
    try {
      do {
        refreshAgainRef.current = false
        outcome = 'ok'
        // 1 回に 50 件まで。まだ先があれば、続きを聞く。
        for (;;) {
          const signal = abortRef.current?.signal
          const result = await fetchMessages(workspaceId, conversationId, { kind: 'after', seq: syncedSeqRef.current }, signal)
          if (signal?.aborted === true) {
            outcome = 'stop'
            return
          }
          if (!result.ok) {
            // 取り直せなかった。出ている分は変えない。
            // 届かない・サーバーの中の失敗は、間を空けてもう一度聞く（知らせを受けたのに出ない、を残さない）。
            // 「見つかりません」「ログインが切れている」などは、聞き直しても変わらないので、繰り返さない。
            const err = result.error
            outcome = err.kind === 'network' || err.status >= 500 ? 'retry' : 'stop'
            if (err.kind === 'http' && (err.code === 'channel_deleted' || err.code === 'not_found')) {
              // 開いている間に、チャンネルが削除された・読めなくなった（ほかのタブで抜けた）。
              // 出ている一覧を「まだ読める」ように見せ続けない。外側に、チャンネルの一覧を読み直してもらう
              // （外側が、全員のチャンネルへ移して、知らせを出す）。
              setState({ status: err.code === 'channel_deleted' ? 'deleted' : 'notFound' })
              staleRef.current()
            }
            break
          }
          const { messages, hasNewer } = result.data
          if (messages.length > 0) {
            syncedSeqRef.current = messages[messages.length - 1].seq
            setState((prev) => (prev.status === 'ready' ? { ...prev, messages: mergeMessages(prev.messages, messages) } : prev))
          }
          if (!hasNewer || messages.length === 0) {
            break
          }
        }
      } while (refreshAgainRef.current)
    } catch (err) {
      // 呼び出しをやめたときは、何もしない。思わぬ失敗は、間を空けてもう一度聞く。
      outcome = isAbortError(err) || abortRef.current?.signal.aborted === true ? 'stop' : 'retry'
    } finally {
      refreshingRef.current = false
      if (outcome === 'ok') {
        refreshFailuresRef.current = 0
      } else if (outcome === 'retry' && abortRef.current?.signal.aborted !== true) {
        const step = Math.min(refreshFailuresRef.current, REFRESH_RETRY_STEPS_MS.length - 1)
        refreshFailuresRef.current += 1
        refreshRetryTimerRef.current = setTimeout(() => {
          refreshRetryTimerRef.current = null
          void refreshNewRef.current()
        }, REFRESH_RETRY_STEPS_MS[step])
      }
    }
  }, [workspaceId, conversationId])

  useEffect(() => {
    refreshNewRef.current = refreshNew
  }, [refreshNew])

  // この画面が消えたら、待っている「もう一度聞く」をやめる。
  useEffect(() => {
    return () => {
      if (refreshRetryTimerRef.current !== null) {
        clearTimeout(refreshRetryTimerRef.current)
        refreshRetryTimerRef.current = null
      }
    }
  }, [])

  // 開いたときの読み込みが終わったとき、その間に頼まれていた取り直しを動かす。
  const listStatus = state.status
  useEffect(() => {
    if (listStatus === 'ready' && refreshAfterLoadRef.current) {
      refreshAfterLoadRef.current = false
      void refreshNew()
    }
  }, [listStatus, refreshNew])

  // 知らせを受けたとき（機能定義書の「2.1 すぐ届く仕組み」）。
  //   resync：つながった・サーバーが「何か変わったかもしれない」と言った → 取り直す
  //   message：今開いている会話に、まだ読めていない番号のメッセージが入った → 取り直す
  // 知らせにメッセージの中身は入っていない（Q-36）。中身は、いつもの読み方（続けて読めた番号の先を聞く）で取る。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === 'resync') {
        if (stateRef.current.status === 'error') {
          // 一覧を読めなかったままのところへ、「つながった」の知らせが来た。
          // 通信が戻ったので、「もう一度試す」を押してもらうのを待たずに、読み直す。
          retry()
          return
        }
        void refreshNew()
        return
      }
      if (event.type !== 'message') {
        // チャンネルの一覧の知らせ（channels）は、外側（WorkspacePage）が受ける。
        return
      }
      if (
        event.workspaceId === workspaceId &&
        event.conversationId === conversationId &&
        event.seq > syncedSeqRef.current
      ) {
        void refreshNew()
      }
    })
  }, [subscribe, refreshNew, retry, workspaceId, conversationId])

  // タブに戻ったときも、新しい分を取り直す（知らせが届かなかったときのための、二重の守り）。
  useEffect(() => {
    const run = () => void refreshNew()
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
  }, [refreshNew])

  // ---- 古い分の読み込み ----
  const olderLoadingRef = useRef(false)
  // 古い分を上に足す直前の、スクロールの場所。足したあと、見ていた場所が動かないように直すのに使う。
  const anchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)

  const loadOlder = useCallback(async () => {
    const current = stateRef.current
    if (current.status !== 'ready' || !current.hasOlder || current.messages.length === 0 || olderLoadingRef.current) {
      return
    }
    olderLoadingRef.current = true
    setState((prev) => (prev.status === 'ready' ? { ...prev, older: 'loading' } : prev))
    const signal = abortRef.current?.signal
    try {
      const result = await fetchMessages(workspaceId, conversationId, { kind: 'before', seq: current.messages[0].seq }, signal)
      if (signal?.aborted === true) {
        return
      }
      if (result.ok) {
        const list = listRef.current
        if (list !== null) {
          anchorRef.current = { scrollHeight: list.scrollHeight, scrollTop: list.scrollTop }
        }
        const { messages, hasOlder } = result.data
        setState((prev) =>
          prev.status === 'ready' ? { ...prev, messages: mergeMessages(prev.messages, messages), hasOlder, older: 'idle' } : prev,
        )
      } else {
        // 読めなかった。出ている分は消さず、上に「もう一度試す」を出す。
        setState((prev) => (prev.status === 'ready' ? { ...prev, older: 'error' } : prev))
      }
    } catch (err) {
      if (!isAbortError(err)) {
        setState((prev) => (prev.status === 'ready' ? { ...prev, older: 'error' } : prev))
      }
    } finally {
      olderLoadingRef.current = false
    }
  }, [workspaceId, conversationId])

  // ---- 入力欄と、送っているメッセージ ----

  // 覚えてある書きかけ（入力欄の文と、送って「送れた」とまだ分かっていない送信）。
  // 会話に戻ってきたとき・読み込み直したときに、ここから戻す。
  const [initialDraft] = useState(() => readMessageDraft(user.id, conversationId))
  const [body, setBody] = useState(() => draftBodyApartFromPending(initialDraft))
  // 入力欄の下に出す理由。会話を開いていない間に「直さないと送れない」と断られていたら、
  // 文と一緒に覚えてある理由を、開いたときから出す（文だけが黙って戻っている、にしない）。
  const [error, setError] = useState<string | null>(() => initialDraft.returnedError ?? null)
  // 送っているメッセージ。覚えてあった送信は、今も返事を待っているなら sending、
  // もう待っていない（読み込み直したあとなど）なら failed として出す。
  const [outbox, setOutboxState] = useState<Outbox | null>(() =>
    initialDraft.pending === null
      ? null
      : { ...initialDraft.pending, status: isInFlight(user.id, initialDraft.pending.clientKey) ? 'sending' : 'failed' },
  )
  // 押した瞬間に読むための写し（2 回押し・Enter の連打で、2 回送らないように）。
  const outboxRef = useRef(outbox)
  const setOutbox = useCallback((next: Outbox | null) => {
    outboxRef.current = next
    setOutboxState(next)
  }, [])
  // 書きかけを、タブの中に覚えられるか。開いたときに 1 回書いてみて確かめ、そのあとも書くたびに見直す。
  const [canRemember, setCanRemember] = useState(() =>
    // 覚えてある理由（returnedError）は、そのまま残す。
    writeMessageDraft(user.id, conversationId, { ...initialDraft, body: draftBodyApartFromPending(initialDraft) }),
  )

  // 参加し直したら、「このチャンネルに入っていません。送れませんでした。」の理由を消す（もう入っている）。
  // 覚えてある理由も消す（消さないと、読み込み直すたびに、また出る）。戻ってきた文は、入力欄に残す。
  // （描画の途中で状態を直す、React の決まった書き方。直したら、すぐ描画し直される。）
  //
  // 消すのは、「入っていない」から「入っている」に変わったときだけ。「入っている」の間いつでも消す、にはしない：
  // 一覧が古くて「入っている」と見えているまま送って断られたとき、一覧を読み直すまでの短い間に、
  // 出したばかりの理由を消してしまう（そのあと「参加する」の上に、理由が出ない）。
  const [prevJoined, setPrevJoined] = useState(joined)
  if (prevJoined !== joined) {
    setPrevJoined(joined)
    if (joined && error === NOT_JOINED_MESSAGE) {
      setError(null)
    }
  }
  const joinedBeforeRef = useRef(joined)
  useEffect(() => {
    const was = joinedBeforeRef.current
    joinedBeforeRef.current = joined
    if (was || !joined) {
      return
    }
    const draft = readMessageDraft(user.id, conversationId)
    if (draft.returnedError === NOT_JOINED_MESSAGE) {
      writeMessageDraft(user.id, conversationId, { body: draft.body, pending: draft.pending })
    }
  }, [joined, user.id, conversationId])

  // ---- 送れたとき ----
  const handleSent = useCallback(
    (message: Message) => {
      if (stateRef.current.status !== 'ready') {
        // 一覧がまだ出ていない（読み込み中・読めなかった）。送れたメッセージを出すために、読み込み直す。
        setState({ status: 'loading' })
        setReloadCount((n) => n + 1)
        return
      }
      // 自分が送ったら、一番下を見せる。
      stickToBottomRef.current = true
      setState((prev) => (prev.status === 'ready' ? { ...prev, messages: mergeMessages(prev.messages, [message]) } : prev))
      // 間に入った、ほかの画面からの発言も取り直す。
      void refreshNew()
    },
    [refreshNew],
  )

  // 送信の結果の知らせを受ける。送ったのがこの画面でも、消えた前の画面でも、同じように扱う
  // （返事を待っている間に、会話を移って戻ると、送った画面は消えて、この画面が新しく出ている）。
  useEffect(() => {
    const onOutbox = (event: Event) => {
      const detail = (event as CustomEvent<OutboxDetail>).detail
      // 別の人・別の会話の知らせは、使わない（前の人のメッセージを、新しい人の画面に出さない。C-11）。
      if (detail.userId !== user.id || detail.conversationId !== conversationId) {
        return
      }
      const current = outboxRef.current
      const mine = current !== null && current.clientKey === detail.clientKey
      const result = detail.result
      if (result.kind === 'returned' && result.reason !== undefined) {
        // 入っていない・削除されていた・見つからなかった。チャンネルの一覧を読み直してもらう
        // （入力欄の場所を「参加する」に変える・全員のチャンネルへ移す）。
        staleRef.current()
      }
      if (result.kind === 'sent') {
        if (mine) {
          setOutbox(null)
        }
        setCanRemember(true)
        handleSent(result.message)
      } else if (!mine) {
        // もう薄いメッセージがない（先に、取り直しで届いていた）。失敗の知らせは、使わない。
      } else if (result.kind === 'failed') {
        setOutbox({ ...current, status: 'failed' })
      } else {
        // 直さないと送れない断り。文は、もう書きかけに戻してある。入力欄に出して、下に理由を出す。
        setOutbox(null)
        setBody(draftBodyApartFromPending(readMessageDraft(user.id, conversationId)))
        setError(result.error)
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)

    // 知らせを受け始める前に、結果がもう出ていたかもしれない（画面を出す準備をしている、短い間）。
    // 覚える場所と見比べて、合わせる。合わせないと、「送っています…」のまま、入力欄が止まり続ける。
    const current = outboxRef.current
    if (current !== null) {
      const draft = readMessageDraft(user.id, conversationId)
      if (draft.pending === null || draft.pending.clientKey !== current.clientKey) {
        // 送れた・文が書きかけに戻った。戻ったときは、覚えてある理由も出す。
        setOutbox(null)
        setBody(draftBodyApartFromPending(draft))
        setError(draft.returnedError ?? null)
        void refreshNew()
      } else if (current.status === 'sending' && !isInFlight(user.id, current.clientKey)) {
        setOutbox({ ...current, status: 'failed' })
      }
    }
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [user.id, conversationId, handleSent, refreshNew, setOutbox])

  const messages = state.status === 'ready' ? state.messages : null

  // 一覧の中に、薄いメッセージと同じ合言葉のものがあれば、その送信はもう届いている
  // （返事より先に取り直しで届いた・読み込み直したら、じつは届いていたと分かった）。
  // 薄いメッセージは出さず（同じ文を 2 つ並べない）、その送信を「送れた」ものとして忘れる。
  const outboxKey = outbox?.clientKey ?? null
  const delivered = outboxKey !== null && messages !== null && messages.some((m) => m.clientKey === outboxKey)
  useEffect(() => {
    if (delivered && outboxKey !== null) {
      forgetSentMessage(user.id, conversationId, outboxKey)
      if (outboxRef.current?.clientKey === outboxKey) {
        setOutbox(null)
      }
    }
  }, [delivered, outboxKey, user.id, conversationId, setOutbox])
  const shownOutbox = delivered ? null : outbox

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    if (outboxRef.current !== null) {
      // 薄いメッセージがある間は、書き換えられない（Q-38）。
      return
    }
    setBody(event.target.value)
    setError(null)
    setCanRemember(writeMessageDraft(user.id, conversationId, { body: event.target.value, pending: null }))
  }

  function send() {
    // ログアウトを送っている最中は、送らない（Q-72）。理由は、入力欄の下に出ている。
    // 画面の書き換えを待たずに確かめられる印を読む（押した直後に Enter を押しても止める）。
    if (isLoggingOut(user.id)) {
      return
    }
    if (outboxRef.current !== null) {
      // 前の送信の返事を待っている・送れなかったメッセージが残っている。1 つずつ送る（Q-38）。
      return
    }
    const cleaned = cleanBody(body)
    if (cleaned === '') {
      // 空（空白だけ）のときは、何もしない。
      return
    }
    // 壊れた文字（絵文字の半分など）が入っていたら、送らずに理由を出す。
    // 送っても、サーバーは「読めない文字が入っています」と断る。先に、どこを直せばよいかが分かる文を出す。
    // 相手のいない「半分の文字」は、文字ごとに見る読み方（u）で、Surrogate という種類の 1 文字として見つかる。
    if (/\p{Surrogate}/u.test(body)) {
      setError('メッセージに、使えない文字が入っています')
      return
    }
    // この送信の合言葉。同じ送信が 2 回届いても、サーバーは 1 つしか入れない（C-04）。
    // 送る前に、文と合言葉を覚える（送ったあとで読み込み直しても、同じ合言葉で送り直せるように）。
    // 文は、入力欄から「送っているメッセージ」に移す。入力欄は空になる。
    const pending = { body: cleaned, clientKey: newClientKey() }
    setCanRemember(writeMessageDraft(user.id, conversationId, { body: '', pending }))
    setBody('')
    setError(null)
    setOutbox({ ...pending, status: 'sending' })
    // 送った文が見えるように、一番下を見せる。
    stickToBottomRef.current = true
    // 「送信」ボタンは、入力欄が空になると押せなくなる。ボタンを押して送った人のフォーカスが
    // 行き場を失わないように、入力欄へ移す（Enter で送った人は、もう入力欄にいる）。
    inputRef.current?.focus()
    void deliver(user.id, workspaceId, conversationId, pending, body)
  }

  // 「もう一度送る」。同じ合言葉で送り直す（じつは届いていたときも、2 つにならない）。
  function resend() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed' || isLoggingOut(user.id)) {
      return
    }
    setOutbox({ ...current, status: 'sending' })
    stickToBottomRef.current = true
    void deliver(user.id, workspaceId, conversationId, { body: current.body, clientKey: current.clientKey })
  }

  // 「取り消す」。薄いメッセージと合言葉を捨てる。文は、入力欄に戻さない（Q-39）。
  function cancelOutbox() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed') {
      return
    }
    discardPending(user.id, conversationId, current.clientKey)
    setOutbox(null)
    // じつは届いていたかもしれない。すぐ取り直して、届いていた分を一覧に出す
    // （出るのが遅いと、届いていないと思って同じ文を書き直し、2 つになる）。
    void refreshNew()
    // 押したボタンは消える。キーボードの人が場所を見失わないように、入力欄へ移す。
    inputRef.current?.focus()
  }

  // ---- スクロール ----

  function handleScroll() {
    const list = listRef.current
    if (list === null) {
      return
    }
    stickToBottomRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < STICK_TO_BOTTOM_PX
    // 一番上の近くまで来たら、古い分を読む。失敗したあとは、ボタンで試してもらう（スクロールのたびに聞き続けない）。
    const current = stateRef.current
    if (list.scrollTop < LOAD_OLDER_PX && current.status === 'ready' && current.hasOlder && current.older === 'idle') {
      void loadOlder()
    }
  }

  useLayoutEffect(() => {
    const list = listRef.current
    if (list === null || messages === null) {
      return
    }
    const anchor = anchorRef.current
    if (anchor !== null) {
      // 古い分を上に足した。足した分の高さだけ下へずらして、見ていたメッセージを同じ場所に残す。
      anchorRef.current = null
      list.scrollTop = anchor.scrollTop + (list.scrollHeight - anchor.scrollHeight)
    } else if (stickToBottomRef.current) {
      list.scrollTop = list.scrollHeight
    }
    // 薄いメッセージが出た・変わったときも、一番下を見ている人には、見えるところまで送る。
  }, [messages, shownOutbox])

  const rows = useMemo(() => (messages === null ? [] : toRows(messages)), [messages])

  // 薄いメッセージ（送っている・送れなかった）。一覧の一番下に出す。
  const outboxItem =
    shownOutbox === null ? null : (
      <li
        className="msg msg-head msg-pending"
        aria-label={shownOutbox.status === 'sending' ? '送信中のメッセージ' : '送れなかったメッセージ'}
      >
        <div className="msg-row">
          <span className="msg-avatar" aria-hidden="true">
            {firstChar(user.displayName)}
          </span>
          <div className="msg-content">
            <p className="msg-meta">
              <strong className="msg-name">{user.displayName}</strong>
            </p>
            <MessageBody body={shownOutbox.body} className="msg-body-pending" />
            {shownOutbox.status === 'sending' ? (
              <p role="status" className="msg-pending-note">
                送っています…
              </p>
            ) : (
              <div className="msg-failed" ref={failedBoxRef}>
                <p role="alert" className="field-error">
                  送れませんでした
                </p>
                <button type="button" className="secondary" onClick={resend} aria-disabled={loggingOut || undefined}>
                  もう一度送る
                </button>
                <button type="button" className="secondary" onClick={cancelOutbox}>
                  取り消す
                </button>
              </div>
            )}
          </div>
        </div>
      </li>
    )

  let content
  if (state.status === 'loading') {
    content = (
      <p role="status" className="sub">
        読み込んでいます…
      </p>
    )
  } else if (state.status === 'notFound') {
    content = (
      // tabIndex -1 は、Tab の順番には入れず、プログラムからだけフォーカスを移せるようにする印。
      <p role="alert" className="alert-box" ref={notFoundRef} tabIndex={-1}>
        この会話は見つかりません。
      </p>
    )
  } else if (state.status === 'deleted') {
    content = (
      <p role="alert" className="alert-box" ref={notFoundRef} tabIndex={-1}>
        このチャンネルは削除されました。
      </p>
    )
  } else if (state.status === 'error') {
    content = (
      <>
        <div className="msg-notice" ref={errorNoticeRef}>
          <p role="alert" className="alert-box">
            {loadFailureMessage(state.failure)}
          </p>
          <button type="button" className="secondary" onClick={retry}>
            もう一度試す
          </button>
        </div>
        {/* 一覧を読めなかったときも、送っている・送れなかったメッセージは隠さない。 */}
        {outboxItem !== null && (
          <ol aria-label="メッセージの一覧" className="msg-list">
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else if (state.messages.length === 0 && outboxItem === null) {
    content = (
      <p className="sub">
        {joined ? 'まだメッセージがありません。最初のメッセージを送りましょう' : 'まだメッセージがありません。'}
      </p>
    )
  } else {
    content = (
      <>
        {/*
          古い分を読むボタンは、読み込み中・失敗のあとも、同じ 1 つのボタンのまま名前だけ変える。
          別のボタンに置き換えると、押した人のフォーカスが消える。
          読み込み中は、disabled ではなく aria-disabled にする（disabled にすると、フォーカスが外れるブラウザがある）。
          2 回押しは、loadOlder の中で止めている。
        */}
        {state.hasOlder && (
          <div className="msg-older" ref={olderBoxRef}>
            {state.older === 'error' && (
              <p role="alert" className="field-error">
                古いメッセージを読み込めませんでした。
              </p>
            )}
            <button
              type="button"
              className="secondary"
              onClick={() => void loadOlder()}
              aria-disabled={state.older === 'loading' ? true : undefined}
            >
              {state.older === 'loading'
                ? '読み込んでいます…'
                : state.older === 'error'
                  ? 'もう一度試す'
                  : 'さらに古いメッセージを読み込む'}
            </button>
          </div>
        )}
        <ol aria-label="メッセージの一覧" className="msg-list">
          {rows.map(({ message, showHeader, dateLine }) => (
            <li key={message.id} className={showHeader ? 'msg msg-head' : 'msg'}>
              {dateLine !== null && (
                <div role="separator" className="msg-date">
                  {dateLine}
                </div>
              )}
              <div className="msg-row">
                {showHeader ? (
                  <span className="msg-avatar" aria-hidden="true">
                    {firstChar(message.userDisplayName)}
                  </span>
                ) : (
                  <span className="msg-avatar-space" aria-hidden="true" />
                )}
                <div className="msg-content">
                  {showHeader ? (
                    <p className="msg-meta">
                      <strong className="msg-name">{message.userDisplayName}</strong>
                      <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>
                    </p>
                  ) : (
                    // まとめられた続き。名前は出さない。時刻は、読み上げとマウスを乗せたとき用に残す。
                    <time className="msg-time-quiet" dateTime={message.createdAt}>
                      {formatTime(message.createdAt)}
                    </time>
                  )}
                  {/* 本文はマークダウンとして出す（F-15）。HTML のタグは動かさず、文字のまま出す（C-10）。 */}
                  <MessageBody body={message.body} />
                </div>
              </div>
            </li>
          ))}
          {outboxItem}
        </ol>
      </>
    )
  }

  // 読み進めるもの（メッセージ・薄いメッセージ）が出ているか。
  const hasMessages = (state.status === 'ready' && state.messages.length > 0) || (state.status !== 'loading' && outboxItem !== null)

  // 会話がもう開けない（見つからない・削除された）。入力欄も「参加する」も出さない。
  const gone = state.status === 'notFound' || state.status === 'deleted'

  return (
    <>
      {/*
        スクロールする枠は、中に押せるものが 1 つもないと、キーボードでは移れず、矢印キーで読み進められない。
        tabIndex で Tab の行き先にし、読み上げで何の枠かが分かるように、役割と名前を付ける。
        付けるのは、メッセージが出ているときだけ（読み込み中・エラー・0 件・見つかりませんのときは、
        読み進めるものがないので、何もできない Tab の止まり場所を作らない）。
      */}
      <div
        className="ws-messages"
        ref={listRef}
        onScroll={handleScroll}
        {...(hasMessages && !gone ? { tabIndex: 0, role: 'region', 'aria-label': '会話のメッセージ' } : {})}
      >
        {content}
      </div>
      {!gone && !joined && (
        <JoinBox
          boxRef={joinBoxRef}
          buttonRef={joinButtonRef}
          workspaceId={workspaceId}
          conversationId={conversationId}
          // 送ろうとして断られた理由（「このチャンネルに入っていません。送れませんでした。」）は、ここにも出す。
          // 文は、書きかけとして残っている。参加すると、入力欄に戻る。
          notice={error}
          hasDraft={body !== '' || outbox !== null}
          onChanged={onChannelsStale}
        />
      )}
      {!gone && joined && (
        <Composer
          formRef={composerRef}
          inputRef={inputRef}
          body={body}
          error={error}
          locked={outbox !== null}
          hasFailed={outbox !== null && outbox.status === 'failed'}
          loggingOut={loggingOut}
          canRemember={canRemember}
          onChange={handleChange}
          onSend={send}
        />
      )}
    </>
  )
}

// 入っていないパブリックチャンネルで、入力欄の場所に出す「参加する」（F-22）。
function JoinBox({
  boxRef,
  buttonRef,
  workspaceId,
  conversationId,
  notice,
  hasDraft,
  onChanged,
}: {
  // この枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  boxRef: (node: HTMLElement | null) => void
  buttonRef: RefObject<HTMLButtonElement | null>
  workspaceId: number
  conversationId: number
  // 送ろうとして断られたときの理由（ないときは null）。
  notice: string | null
  // 書きかけ・送れていない文が残っているか。
  hasDraft: boolean
  // 参加できた・チャンネルの様子が違っていたときに呼ぶ（外側が、チャンネルの一覧を読み直す）。
  onChanged: () => void
}) {
  const [joining, setJoining] = useState(false)
  // 押した瞬間に読むための写し（2 回押しで、2 回送らないように）。
  const joiningRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const aliveRef = useRef(false)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  async function handleJoin() {
    if (joiningRef.current) {
      return
    }
    joiningRef.current = true
    setJoining(true)
    setError(null)
    try {
      const result = await joinChannel(workspaceId, conversationId)
      if (result.ok) {
        // 入れた。外側が一覧を読み直すと、この枠が消えて、入力欄が出る。
        onChanged()
        return
      }
      const err = result.error
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // もう参加できない（削除された・プライベートになることはないが、ワークスペースから外れた、など）。
        // 外側が一覧を読み直して、今の様子に合わせる。
        onChanged()
      }
      if (aliveRef.current) {
        setError(actionErrorMessage(err, '参加できませんでした。少ししてから、もう一度試してください。'))
      }
    } catch {
      if (aliveRef.current) {
        setError('参加できませんでした。少ししてから、もう一度試してください。')
      }
    } finally {
      joiningRef.current = false
      if (aliveRef.current) {
        setJoining(false)
      }
    }
  }

  return (
    <div className="composer join-box" ref={boxRef}>
      {notice !== null && (
        <p className="field-error" role="alert">
          {notice}
        </p>
      )}
      {error !== null && (
        <p className="alert-box" role="alert">
          {error}
        </p>
      )}
      <div className="join-row">
        <p id="join-hint" className="sub">
          このチャンネルに参加すると、書き込めます。
          {hasDraft && '書きかけの文は、参加すると入力欄に戻ります。'}
        </p>
        {/* 送っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
        <button
          type="button"
          className="primary"
          ref={buttonRef}
          aria-describedby="join-hint"
          aria-disabled={joining}
          onClick={() => void handleJoin()}
        >
          {joining ? '参加しています…' : '参加する'}
        </button>
      </div>
    </div>
  )
}

// スマホの幅（768px より小さい）か。スマホでは Enter は改行にし、送信はボタンだけにする（F-11）。
function isNarrowScreen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches
}

// 入力欄の高さの上限。これより長い文は、入力欄の中でスクロールする。
const COMPOSER_MAX_HEIGHT_PX = 200

// 入力欄と「送信」（F-11）。本文の決まり（文字の数など）は、サーバーだけが確かめる。
// 送る処理と状態は、外側（MessagePane）が持つ。ここは、出すだけ。
function Composer({
  formRef,
  inputRef,
  body,
  error,
  locked,
  hasFailed,
  loggingOut,
  canRemember,
  onChange,
  onSend,
}: {
  // 入力欄の枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  formRef: (node: HTMLElement | null) => void
  inputRef: RefObject<HTMLTextAreaElement | null>
  body: string
  error: string | null
  // 薄いメッセージがある間（送っている・送れなかった）は、書き換えも送信もできない（Q-38）。
  locked: boolean
  // 送れなかったメッセージが残っているか。
  hasFailed: boolean
  // ログアウトを送っている最中か。この間は送れない（Q-72）。
  loggingOut: boolean
  canRemember: boolean
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void
  onSend: () => void
}) {
  // 文の長さに合わせて、入力欄の高さを広げる（1 行から、上限まで）。
  useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) {
      return
    }
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }, [body, inputRef])

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    onSend()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) {
      return
    }
    // 日本語の変換を決める Enter では送らない。
    // isComposing が付かないブラウザのために、変換中を表す古い番号（229）も見る。
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return
    }
    if (isNarrowScreen()) {
      // スマホの幅では、Enter は改行。送信はボタンだけ。
      return
    }
    event.preventDefault()
    onSend()
  }

  // 入力欄が指す説明の文。出ている文だけを指す（ない文を指さない）。
  const describedBy = [
    error !== null ? 'composer-error' : null,
    hasFailed ? 'composer-blocked' : null,
    loggingOut ? 'composer-logging-out' : null,
  ]
    .filter((id) => id !== null)
    .join(' ')

  return (
    <form className="composer" ref={formRef} onSubmit={handleSubmit} noValidate>
      <div className="composer-row">
        <textarea
          ref={inputRef}
          aria-label="メッセージ"
          aria-describedby={describedBy !== '' ? describedBy : undefined}
          aria-invalid={error !== null}
          rows={1}
          value={body}
          onChange={onChange}
          onKeyDown={handleKeyDown}
          // 薄いメッセージがある間は、書き換えられないようにする。
          // disabled にしないのは、入力欄からカーソルが外れないようにするため。
          readOnly={locked}
          placeholder="メッセージを書く"
        />
        <button type="submit" className="primary" disabled={locked || loggingOut || cleanBody(body) === ''}>
          送信
        </button>
      </div>
      {error !== null && (
        <p id="composer-error" className="field-error" role="alert">
          {error}
        </p>
      )}
      {hasFailed && (
        <p id="composer-blocked" role="status" className="info-box">
          送れなかったメッセージがあります。「もう一度送る」か「取り消す」を選ぶと、次のメッセージを書けます。
        </p>
      )}
      {loggingOut && (
        <p id="composer-logging-out" role="status" className="info-box">
          ログアウトしています。この間は、メッセージを送れません。
        </p>
      )}
      {!canRemember && (
        <p role="status" className="info-box">
          このブラウザでは、書きかけを覚えておけません。送信のあと、返事が来ないうちに画面を読み込み直して送り直すと、同じメッセージが
          2 つできることがあります。
        </p>
      )}
    </form>
  )
}
