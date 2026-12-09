import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, FormEvent, KeyboardEvent } from 'react'
import type { User } from '../api/auth.ts'
import { isAbortError } from '../api/client.ts'
import { fetchMessages, sendMessage, type Message } from '../api/messages.ts'
import { firstChar } from '../lib/firstChar.ts'
import { cleanBody, forgetSentMessage, readMessageDraft, writeMessageDraft } from '../lib/messageDrafts.ts'
import { formatTime, toRows } from '../lib/messageRows.ts'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'

// 会話の列の中身：メッセージの一覧と、入力欄（機能定義書の F-11、画面設計書の S-05）。
// 呼ぶ側は、key に会話の番号を渡して、会話を切り替えたら中の状態を作り直す
// （前の会話のメッセージや書きかけを、次の会話に出さないため）。

// 一覧の読み込みの状態。
// error（聞けなかった）と、0 件で読めた ready は分ける（聞けなかっただけなのに「まだメッセージがありません」と出さない）。
type ListState =
  | { status: 'loading' }
  // userChanged は、サーバーが「ログインしている人が変わっている」と断ったとき true（C-11）。
  | { status: 'error'; userChanged: boolean }
  | { status: 'notFound' }
  | {
      status: 'ready'
      // 古い順。同じメッセージは 1 つだけ。
      messages: Message[]
      // これより古いメッセージが、まだあるか。
      hasOlder: boolean
      // 古い分の読み込みの状態。
      older: 'idle' | 'loading' | 'error'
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

// 「送れた」という、ページの中の知らせの名前と中身。
// 送った入力欄が、返事を待っている間に消えて（会話を移って戻った）、同じ会話の新しい入力欄が出ていることがある。
// 新しい入力欄にも「その合言葉の送信は送れた」と伝えるために、部品どうしの受け渡しではなく、ページ全体の知らせにする。
const MESSAGE_SENT_EVENT = 'raisechat:message-sent'
type MessageSentDetail = { userId: number; conversationId: number; clientKey: string; message: Message }

// 一番下の近くを見ているとみなす、下からの長さ。
const STICK_TO_BOTTOM_PX = 40
// 一番上の近くまで来たとみなす、上からの長さ。ここまで来たら、古い分を読みにいく。
const LOAD_OLDER_PX = 80

export function MessagePane({
  user,
  workspaceId,
  conversationId,
}: {
  user: User
  workspaceId: number
  conversationId: number
}) {
  const [state, setState] = useState<ListState>({ status: 'loading' })
  // 「もう一度試す」を押すたび・一覧が出ていないうちに送れたときに 1 増える数。変わると、開いたときの読み込みがもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)

  // 画面の中の今の状態を、あとから動く処理（スクロール・取り直し）から読むための写し。
  const stateRef = useRef(state)
  useEffect(() => {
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
        } else {
          setState({
            status: 'error',
            userChanged: result.error.kind === 'http' && result.error.code === 'user_changed',
          })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setState({ status: 'error', userChanged: false })
      })
    return () => controller.abort()
  }, [workspaceId, conversationId, reloadCount])

  function retry() {
    setState({ status: 'loading' })
    setReloadCount((n) => n + 1)
  }

  // ---- 新しい分の取り直し ----
  // 取り直しの最中かどうか。最中にもう一度頼まれたら、終わったあとにもう 1 回だけ動かす。
  const refreshingRef = useRef(false)
  const refreshAgainRef = useRef(false)

  const refreshNew = useCallback(async () => {
    if (stateRef.current.status !== 'ready') {
      // まだ一覧が出ていない。開いたときの読み込みが、新しいところまで読む。
      return
    }
    if (refreshingRef.current) {
      refreshAgainRef.current = true
      return
    }
    refreshingRef.current = true
    try {
      do {
        refreshAgainRef.current = false
        // 1 回に 50 件まで。まだ先があれば、続きを聞く。
        for (;;) {
          const signal = abortRef.current?.signal
          const result = await fetchMessages(workspaceId, conversationId, { kind: 'after', seq: syncedSeqRef.current }, signal)
          if (signal?.aborted === true) {
            return
          }
          if (!result.ok) {
            // 取り直せなかった。出ている分は変えず、次の機会（次の送信・タブに戻ったとき）にもう一度聞く。
            // この取り直しの最中に、もう 1 回頼まれていたら（送信のあとなど）、その分は捨てずに、下でもう 1 回だけ試す。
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
    } catch {
      // 呼び出しをやめた・思わぬ失敗。出ている分は変えない。
    } finally {
      refreshingRef.current = false
    }
  }, [workspaceId, conversationId])

  // タブに戻ったとき、新しい分を取り直す（かたまり 4 で「すぐ届く」ができるまでの、追いつく方法）。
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

  const messages = state.status === 'ready' ? state.messages : null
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
  }, [messages])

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

  const rows = useMemo(() => (messages === null ? [] : toRows(messages)), [messages])

  let body
  if (state.status === 'loading') {
    body = (
      <p role="status" className="sub">
        読み込んでいます…
      </p>
    )
  } else if (state.status === 'notFound') {
    body = (
      <p role="alert" className="alert-box">
        この会話は見つかりません。
      </p>
    )
  } else if (state.status === 'error') {
    body = (
      <div className="msg-notice">
        <p role="alert" className="alert-box">
          {state.userChanged ? USER_CHANGED_MESSAGE : 'サーバーに届きません。通信を確かめて、もう一度試してください。'}
        </p>
        <button type="button" className="secondary" onClick={retry}>
          もう一度試す
        </button>
      </div>
    )
  } else if (state.messages.length === 0) {
    body = <p className="sub">まだメッセージがありません。最初のメッセージを送りましょう</p>
  } else {
    body = (
      <>
        {state.older === 'error' && (
          <div className="msg-older">
            <p role="alert" className="field-error">
              古いメッセージを読み込めませんでした。
            </p>
            <button type="button" className="secondary" onClick={() => void loadOlder()}>
              もう一度試す
            </button>
          </div>
        )}
        {state.hasOlder && state.older !== 'error' && (
          <div className="msg-older">
            <button type="button" className="secondary" onClick={() => void loadOlder()} disabled={state.older === 'loading'}>
              {state.older === 'loading' ? '読み込んでいます…' : 'さらに古いメッセージを読み込む'}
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
                  {/* 本文は文字のまま出す（HTML のタグとして動かさない。C-10）。改行は CSS でそのまま出す。 */}
                  <p className="msg-body">{message.body}</p>
                </div>
              </div>
            </li>
          ))}
        </ol>
      </>
    )
  }

  const hasMessages = state.status === 'ready' && state.messages.length > 0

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
        {...(hasMessages ? { tabIndex: 0, role: 'region', 'aria-label': '会話のメッセージ' } : {})}
      >
        {body}
      </div>
      {state.status !== 'notFound' && (
        <Composer user={user} workspaceId={workspaceId} conversationId={conversationId} onSent={handleSent} />
      )}
    </>
  )
}

// スマホの幅（768px より小さい）か。スマホでは Enter は改行にし、送信はボタンだけにする（F-11）。
function isNarrowScreen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches
}

// 入力欄の高さの上限。これより長い文は、入力欄の中でスクロールする。
const COMPOSER_MAX_HEIGHT_PX = 200

// 入力欄と「送信」（F-11）。本文の決まり（文字の数など）は、サーバーだけが確かめる。
function Composer({
  user,
  workspaceId,
  conversationId,
  onSent,
}: {
  user: User
  workspaceId: number
  conversationId: number
  onSent: (message: Message) => void
}) {
  // 書きかけ（前に入れた文と、送信の合言葉）。会話に戻ってきたとき・読み込み直したときに、ここから戻す。
  const [initialDraft] = useState(() => readMessageDraft(user.id, conversationId))
  const [body, setBody] = useState(initialDraft.body)
  // 送ろうとして、まだ「送れた」と分かっていない送信の、本文と合言葉。
  // 同じ文で送り直すときは、同じ合言葉を使う（サーバーが 2 つ目を入れない。C-04）。
  // 文を書き換えたら、別の送信として新しい合言葉にする（書き換えた文が、黙って捨てられないように）。
  const pendingRef = useRef(initialDraft.pending)
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  // 送っている最中かどうか。2 回押し・Enter の連打を止めるのに使う。
  const sendingRef = useRef(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // 書きかけを、タブの中に覚えられるか。開いたときに 1 回書いてみて確かめ、そのあとも書くたびに見直す。
  const [canRemember, setCanRemember] = useState(() => writeMessageDraft(user.id, conversationId, initialDraft))

  // この画面が消えたあとに返事が届いても、何もしないための印
  // （返事を待っている間に、会話を切り替えた・別の人の画面に作り直された。C-11）。
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // 「送れた」という知らせを受ける。送ったのがこの入力欄でも、消えた前の入力欄でも、同じように扱う。
  useEffect(() => {
    const onMessageSent = (event: Event) => {
      const detail = (event as CustomEvent<MessageSentDetail>).detail
      // 別の人・別の会話の知らせは、使わない（前の人のメッセージを、新しい人の画面に出さない。C-11）。
      if (detail.userId !== user.id || detail.conversationId !== conversationId) {
        return
      }
      const pending = pendingRef.current
      if (pending !== null && pending.clientKey === detail.clientKey) {
        // この入力欄が覚えている送信が、送れた。合言葉を忘れ、入力欄がその文のままなら空にする。
        // 文を書き換えてあるときは、新しい書きかけとして残す。
        pendingRef.current = null
        setBody((prev) => (cleanBody(prev) === pending.body ? '' : prev))
      }
      setCanRemember(true)
      onSent(detail.message)
    }
    window.addEventListener(MESSAGE_SENT_EVENT, onMessageSent)
    return () => window.removeEventListener(MESSAGE_SENT_EVENT, onMessageSent)
  }, [user.id, conversationId, onSent])

  function saveDraft(nextBody: string) {
    setCanRemember(writeMessageDraft(user.id, conversationId, { body: nextBody, pending: pendingRef.current }))
  }

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    setBody(event.target.value)
    setError(null)
    saveDraft(event.target.value)
  }

  // 文の長さに合わせて、入力欄の高さを広げる（1 行から、上限まで）。
  useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) {
      return
    }
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }, [body])

  const cleaned = cleanBody(body)

  async function send() {
    if (sendingRef.current || cleaned === '') {
      // 送っている最中・空（空白だけ）のときは、何もしない。
      return
    }
    // 壊れた文字（絵文字の半分など）が入っていたら、送らずに理由を出す。
    // 送っても、サーバーは「読めない文字が入っています」と断る。先に、どこを直せばよいかが分かる文を出す。
    // 相手のいない「半分の文字」は、文字ごとに見る読み方（u）で、Surrogate という種類の 1 文字として見つかる。
    if (/\p{Surrogate}/u.test(body)) {
      setError('メッセージに、使えない文字が入っています')
      return
    }
    sendingRef.current = true
    setSending(true)
    setError(null)

    // この文の合言葉。同じ文の送り直しなら前のものを使い、そうでなければ作って、送る前に覚える
    // （送ったあとで読み込み直しても、同じものを使えるように）。
    let pending = pendingRef.current
    if (pending === null || pending.body !== cleaned) {
      pending = { body: cleaned, clientKey: newClientKey() }
      pendingRef.current = pending
      saveDraft(body)
    }
    const { clientKey } = pending

    try {
      const result = await sendMessage(workspaceId, conversationId, body, clientKey)
      if (result.ok) {
        // 送れた。覚えてある書きかけから、この送信の分だけを消す。
        // 会話ごと全部は消さない。返事を待っている間に、会話を移って戻り、別の文を書いていることがある
        // （そのとき、あとから届いたこの返事で、新しい書きかけまで消してしまわないように）。
        forgetSentMessage(user.id, conversationId, clientKey)
        // 入力欄を空にする・一覧に出すのは、下の「送れた」という知らせを受けた入力欄が行う。
        // 送った入力欄がもう消えていて、同じ会話の新しい入力欄が出ているときも、そちらに届く。
        window.dispatchEvent(
          new CustomEvent<MessageSentDetail>(MESSAGE_SENT_EVENT, {
            detail: { userId: user.id, conversationId, clientKey, message: result.data },
          }),
        )
        return
      }
      if (!mountedRef.current) {
        return
      }

      const err = result.error
      if (err.kind === 'network') {
        // 送れなかっただけなので、文は残す。合言葉も残すので、もう一度送っても 2 つできない。
        setError('送れませんでした。通信を確かめて、もう一度送ってください。')
        return
      }
      if (err.code === 'unauthenticated') {
        // ほかのタブでログアウトしていた。このあと、外側がログインの画面に移す。
        // 文は上で覚えてあるので、同じ人がログインし直して戻ると、入力欄に残っている。
        setError('ログインが切れています。ログインし直してください。')
        return
      }
      if (err.code === 'user_changed') {
        // ほかのタブで、別の人がログインしていた。サーバーは入れていない（前の人の文で、新しい人のメッセージを作らない）。
        setError(USER_CHANGED_MESSAGE)
        return
      }
      if (err.code === 'validation' && err.fields?.body !== undefined) {
        setError(err.fields.body)
        return
      }
      if (err.code === 'not_found') {
        setError('この会話は見つかりません。送れませんでした。')
        return
      }
      if (err.status === 413) {
        // 送ったデータ全体が、サーバーの受け付ける大きさをこえた。
        setError('メッセージのデータが大きすぎます。絵文字や記号を減らしてください')
        return
      }
      if (err.code === 'client_key_mismatch' || err.code === 'bad_request') {
        // この合言葉は、もう使えない。捨てて、次に送るときは新しい合言葉にする。
        pendingRef.current = null
        saveDraft(body)
        // 送られた内容を読めなかった（bad_request）ときは、サーバーの言う理由を出す
        // （「読めない文字が入っています」など。理由を出さないと、同じ失敗を繰り返すことになる）。
        setError(
          err.code === 'bad_request' && err.message !== ''
            ? `送れませんでした。${err.message}`
            : '送れませんでした。もう一度送ってください。',
        )
        return
      }
      setError(err.message !== '' ? err.message : '送れませんでした。少ししてから、もう一度試してください。')
    } catch {
      if (mountedRef.current) {
        setError('送れませんでした。少ししてから、もう一度試してください。')
      }
    } finally {
      sendingRef.current = false
      if (mountedRef.current) {
        setSending(false)
      }
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    void send()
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
    void send()
  }

  return (
    <form className="composer" onSubmit={handleSubmit} noValidate>
      <div className="composer-row">
        <textarea
          ref={inputRef}
          aria-label="メッセージ"
          // エラーの文は、エラーがあるときだけ画面に出る。ないときに id を指すと、ない要素を指すことになるので付けない。
          aria-describedby={error !== null ? 'composer-error' : undefined}
          aria-invalid={error !== null}
          rows={1}
          value={body}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          // 送っている間は、書き換えられないようにする（送った文と、入力欄の文がずれないように）。
          // disabled にしないのは、入力欄からカーソルが外れないようにするため。
          readOnly={sending}
          placeholder="メッセージを書く"
        />
        <button type="submit" className="primary" disabled={sending || cleaned === ''}>
          {sending ? '送っています…' : '送信'}
        </button>
      </div>
      {error !== null && (
        <p id="composer-error" className="field-error" role="alert">
          {error}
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
