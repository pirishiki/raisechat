import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router'
import type { ApiError } from '../api/client.ts'
import { fetchPeople, type Person } from '../api/dms.ts'
import type { Message } from '../api/messages.ts'
import { REFRESH_MAX_IDS, refreshSearchHits, searchMessages, searchQuery, type SearchConditions, type SearchHit } from '../api/search.ts'
import type { Conversation, DmItem } from '../api/workspaces.ts'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { mentionsMe } from '../lib/mentions.ts'
import { carryFromList } from '../lib/narrow.ts'
import { formatDateLine, formatTime } from '../lib/messageRows.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { useNameOf } from '../lib/roster.tsx'
import { MessageAttachments } from '../messages/MessageAttachments.tsx'
import { MessageBody } from '../messages/MessageBody.tsx'
import { useRealtime } from '../realtime/context.ts'
import { readSearchMemory, writeSearchMemory, type SearchMemoryEntry } from './searchMemory.ts'
import { splitSearchWords } from './searchWords.ts'

// 検索の結果の画面（画面設計書 S-06・機能定義書 F-19）。メインの画面の、会話の列の場所に出す（Q-222）。
//
// 返事の取り違えを防ぐため、探すたびに「何回目の検索か」（run）を 1 つ進め、どの返事も、出したときの run と今の run が
// 同じときだけ使う（前の条件の返事・離れたあとの返事を、今の結果に混ぜない。S-06「探している間」・組み合わせ表）。

// 場所に付ける印（location.state）。searchFrom：一覧の列の入力から開いた（結果が出たら見出しへフォーカス）。
// searchFocus：一覧の列で空のまま Enter（「探す言葉」へフォーカス）。
// searchSubmitted：「検索」を押して移った。条件が空でもサーバーに送り、断りの文を出す（開いただけのときは送らない。S-06・A11）。
export type SearchLocationState = { searchFrom?: 'list'; searchFocus?: 'input'; searchSubmitted?: boolean } | null

// 読み直しに失敗したとき、もう一度聞くまでに待つ長さ（機能定義書 2.1「取り直しに失敗したとき」）。
const RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]

// プライベートチャンネルの、選ぶ箱の名前に付ける文（S-06）。
const PRIVATE_MARK = '（プライベート）'

type ResultState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; hits: SearchHit[]; hasMore: boolean; cursor: string; words: string[] }
  // field：入力の下に出す断り（422・400）。convNotFound：絞り込みの会話が「見つかりません」。
  // timeout：打ち切り（サーバーの文）。failed：届かない・サーバーの中の失敗・ログインが切れた・人が変わった。
  | { status: 'field'; message: string }
  | { status: 'convNotFound' }
  | { status: 'timeout'; message: string }
  | { status: 'failed'; failure: LoadFailure }

type MoreState = { status: 'idle' } | { status: 'loading' } | { status: 'error'; message: string }

// 場所の番号の、選ぶ箱での見え方。
// value：今選んでいる値。extras：一覧にない（まだ読んでいる）番号を、選択肢として足すもの。
// 足すのは、場所の条件の番号（ほかを選んだだけでは消さず、選び直せる。消すのは、ほかを選んで探したとき）と、
// 今選んでいる番号（探す前に一覧から消えたとき。見た目を「すべて」にして、消えた番号を黙って送ることがないように）。
type Pick = { value: string; extras: { value: string; kind: 'loading' | 'missing' }[] }

// 一覧にない番号を、選ぶ箱に足す選択肢にする（場所の条件の番号・今選んでいる番号の順。同じ番号は 1 つ）。
function extrasOf(values: string[], loading: boolean, inList: (id: number) => boolean): Pick['extras'] {
  const extras: Pick['extras'] = []
  for (const value of values) {
    if (value === '' || extras.some((e) => e.value === value)) {
      continue
    }
    if (loading) {
      extras.push({ value, kind: 'loading' })
    } else if (!inList(Number(value))) {
      extras.push({ value, kind: 'missing' })
    }
  }
  return extras
}

// 間を空けて聞き直してよい失敗か（機能定義書 2.1「取り直しに失敗したとき」：繰り返すのは、届かない・サーバーの中の失敗だけ）。
// 検索の打ち切り（search_timeout）は 503 なので、ここに入る。400・403・429 などは、聞き直しても変わらないので繰り返さない。
function isRetryableFailure(error: ApiError): boolean {
  return error.kind === 'network' || error.status >= 500
}

function timeoutMessage(error: ApiError): string | null {
  return error.kind === 'http' && error.code === 'search_timeout' ? error.message : null
}

// 日時（日付の線がないので、日付も出す。S-06）。
function formatDateTime(iso: string): string {
  return `${formatDateLine(iso)} ${formatTime(iso)}`
}

function isEmptyConditions(c: SearchConditions): boolean {
  return c.q === '' && c.conversation === null && c.user === null
}

function conditionsEqual(a: SearchConditions, b: SearchConditions): boolean {
  return a.q === b.q && a.conversation === b.conversation && a.user === b.user
}

// 結果の枠（スクロールする入れ物）の見えている上端から、札の上端までの距離（px）。
// 戻ったとき、この値が前と同じになるように枠を送ると、押した札が同じ高さに来る（D6・L3）。
function cardOffsetIn(list: HTMLElement, card: HTMLElement): number {
  return card.getBoundingClientRect().top - list.getBoundingClientRect().top
}

export function SearchPane({
  userId,
  workspaceId,
  conditions,
  joinedChannels,
  otherChannels,
  dms,
  listsLoading = false,
  onWorkspaceStale,
}: {
  userId: number
  workspaceId: number
  // 場所の条件（形を確かめたあと）。
  conditions: SearchConditions
  // 一覧の列と同じ並びのチャンネルと DM（選ぶ箱に使う）。
  joinedChannels: Conversation[]
  otherChannels: Conversation[]
  dms: DmItem[]
  // チャンネルと DM の一覧を、まだ読んでいる（読めなかった）。選ぶ箱の会話を「読み込んでいます…」にする（届く前に「一覧にない」と決めない）。
  listsLoading?: boolean
  // ワークスペースが「見つかりません」と言われた（やめた・キックされた）。外側が読み直して、S-05 と同じ出し方にする。
  // ワークスペースを読み直す。読み直しが終わったら解ける（まだメンバーなら、検索の画面が探し直す・読み直す）。
  onWorkspaceStale: () => void | Promise<void>
}) {
  const navigate = useNavigate()
  const location = useLocation()
  const navigationType = useNavigationType()
  const nameOf = useNameOf()
  const { subscribe } = useRealtime()
  const locationState = location.state as SearchLocationState

  const [result, setResult] = useState<ResultState>({ status: 'idle' })
  const [more, setMore] = useState<MoreState>({ status: 'idle' })
  // 続きを読んでいる途中か（画面の書き換えを待たずに見る写し。2 回押しを止める）。読み終わったら（loading でなくなったら）外す。
  const moreLoadingRef = useRef(false)
  useEffect(() => {
    if (more.status !== 'loading') {
      moreLoadingRef.current = false
    }
  }, [more.status])
  const [qInput, setQInput] = useState(conditions.q)
  const [convInput, setConvInput] = useState(conditions.conversation === null ? '' : String(conditions.conversation))
  const [userInput, setUserInput] = useState(conditions.user === null ? '' : String(conditions.user))
  const [people, setPeople] = useState<Person[] | null>(null)

  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const qRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const moreButtonRef = useRef<HTMLButtonElement | null>(null)
  // 何回目の検索か（上の説明）。
  const runRef = useRef(0)
  const searchAbortRef = useRef<AbortController | null>(null)
  const moreAbortRef = useRef<AbortController | null>(null)
  // 今の結果（あとから動く処理から読むための写し）。
  const resultRef = useRef(result)
  useLayoutEffect(() => {
    resultRef.current = result
  }, [result])
  const conditionsRef = useRef(conditions)
  useLayoutEffect(() => {
    conditionsRef.current = conditions
  }, [conditions])

  const ids = {
    q: useId(),
    qHint: useId(),
    qError: useId(),
    conv: useId(),
    convError: useId(),
    user: useId(),
    heading: useId(),
  }

  // ---- 読み直し（S-06「結果を出したあとの変化」・Q-252） ----
  // 同時には 1 つだけ。待つ間に来た頼みは、返事のあとに、まとめてもう 1 回だけ読む（M1）。
  // all：出ている札の全部。それ以外は、会話の番号の組（その会話の札だけ）。
  const refreshPendingRef = useRef<{ all: boolean; conversations: Set<number> }>({ all: false, conversations: new Set() })
  const refreshBusyRef = useRef(false)
  const refreshAbortRef = useRef<AbortController | null>(null)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshFailuresRef = useRef(0)
  // 読み直しが「見つかりません」で、ワークスペースを読み直して、もう一度読んだ回数（続けて 1 回まで。読めたら 0 に戻す）。
  const refreshStaleRef = useRef(0)
  // 下の「フォーカスのある要素が外れたら」で使う。結果の枠の中で、最後にフォーカスがあった要素と、その札の番号。フォーカスのある要素が画面から外れると、ブラウザは
  // フォーカスを body に移すので（外れた要素は document.activeElement に残らない）、外れたかどうかは、この覚えで見分ける。
  const focusedInListRef = useRef<{ el: HTMLElement; cardId: string | null } | null>(null)
  // 探している間・続きを読んでいる間に、直す知らせが来た（返事を出したあとで全部読み直す。組み合わせ表）。
  const dirtyWhileWaitingRef = useRef(false)
  // 続きを足したあとのフォーカスの行き先（足した最初の札・足すものがなければ見出し）。次に描いたときに使う（S-06「続き」）。
  const moreFocusRef = useRef<{ firstId: number } | 'heading' | null>(null)

  const stopRefresh = useCallback(() => {
    refreshAbortRef.current?.abort()
    refreshAbortRef.current = null
    refreshBusyRef.current = false
    refreshPendingRef.current = { all: false, conversations: new Set() }
    refreshFailuresRef.current = 0
    // 「見つかりません」のやり直しの回数も、新しい回で数え直す（前の回のやり直しが捨てられたまま 1 が残ると、
    // 次の回の 404 でやり直さず、札が古いまま残るため）。
    refreshStaleRef.current = 0
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
  }, [])

  const runRefreshRef = useRef<() => void>(() => {})
  const runRefresh = useCallback(() => {
    if (refreshBusyRef.current || refreshTimerRef.current !== null) {
      return
    }
    const current = resultRef.current
    if (current.status !== 'ready') {
      return
    }
    const pending = refreshPendingRef.current
    if (!pending.all && pending.conversations.size === 0) {
      return
    }
    refreshPendingRef.current = { all: false, conversations: new Set() }
    const targets = current.hits
      .filter((h) => pending.all || pending.conversations.has(h.conversation.id))
      .map((h) => h.message.id)
    if (targets.length === 0) {
      return
    }
    const run = runRef.current
    const controller = new AbortController()
    refreshAbortRef.current = controller
    refreshBusyRef.current = true

    // 100 件ずつに分けて、同時には 1 つずつ読む（Q-252）。
    const chunks: number[][] = []
    for (let i = 0; i < targets.length; i += REFRESH_MAX_IDS) {
      chunks.push(targets.slice(i, i + REFRESH_MAX_IDS))
    }
    const readAll = async (): Promise<{ ok: true; found: Map<number, SearchHit>; asked: Set<number> } | { ok: false; error: ApiError }> => {
      const found = new Map<number, SearchHit>()
      for (const chunk of chunks) {
        const res = await refreshSearchHits(workspaceId, chunk, controller.signal)
        if (!res.ok) {
          return { ok: false, error: res.error }
        }
        for (const hit of res.data) {
          found.set(hit.message.id, hit)
        }
      }
      return { ok: true, found, asked: new Set(targets) }
    }
    void readAll().then((res) => {
      if (controller.signal.aborted || run !== runRef.current) {
        return
      }
      refreshAbortRef.current = null
      refreshBusyRef.current = false
      if (!res.ok) {
        const err = res.error
        if (err.kind === 'http' && err.code === 'not_found') {
          // ワークスペースをやめた・キックされた：S-05 と同じ出し方（外側が読み直す）。
          // やめていれば、外側が画面ごと替える。まだメンバーだった（一時の食い違い）なら、待っていた読み直しを 1 回だけやり直す
          // （黙って捨てると、札が古いまま残る）。続けて 2 回目の「見つかりません」なら、もう聞き直さない。
          const retry = refreshStaleRef.current === 0
          refreshStaleRef.current += 1
          void Promise.resolve(onWorkspaceStale()).then(() => {
            if (!retry || run !== runRef.current) {
              return
            }
            refreshPendingRef.current.all = refreshPendingRef.current.all || pending.all
            for (const c of pending.conversations) refreshPendingRef.current.conversations.add(c)
            runRefreshRef.current()
          })
          return
        }
        if (!isRetryableFailure(err)) {
          // ログインが切れた・人が変わった（画面全体が切り替わる）・形が違う・断られたなど：聞き直しても変わらないので、
          // 出ている分はそのままにして、聞き直さない。
          return
        }
        // 届かない・サーバーの中の失敗・打ち切り：出ている分はそのままにして、間を空けて聞き直す（E9）。
        refreshPendingRef.current.all = refreshPendingRef.current.all || pending.all
        for (const c of pending.conversations) refreshPendingRef.current.conversations.add(c)
        const step = Math.min(refreshFailuresRef.current, RETRY_STEPS_MS.length - 1)
        refreshFailuresRef.current += 1
        refreshTimerRef.current = setTimeout(() => {
          refreshTimerRef.current = null
          runRefreshRef.current()
        }, RETRY_STEPS_MS[step])
        return
      }
      refreshFailuresRef.current = 0
      refreshStaleRef.current = 0
      // 今出ている札だけを、メッセージの番号で直す・外す（外した札は戻さない。M2）。
      setResult((prev) => {
        if (prev.status !== 'ready') {
          return prev
        }
        let removed = false
        const hits: SearchHit[] = []
        for (const h of prev.hits) {
          if (!res.asked.has(h.message.id)) {
            hits.push(h)
          } else {
            const next = res.found.get(h.message.id)
            if (next === undefined) {
              removed = true
            } else {
              hits.push(next)
            }
          }
        }
        // 絞り込みの会話で探した結果が、全部外れた（会話が読めなくなった。E7）。
        if (removed && hits.length === 0 && conditionsRef.current.conversation !== null) {
          return { status: 'convNotFound' }
        }
        return { ...prev, hits }
      })
      // 待つ間に来た頼みを、1 回だけ読む。
      runRefreshRef.current()
    })
  }, [workspaceId, onWorkspaceStale])
  useLayoutEffect(() => {
    runRefreshRef.current = runRefresh
  }, [runRefresh])

  const requestRefresh = useCallback((target: 'all' | number) => {
    const status = resultRef.current.status
    if (status === 'loading') {
      // 探している間：返事を出したあとで全部読み直す。
      dirtyWhileWaitingRef.current = true
      return
    }
    if (status !== 'ready') {
      return
    }
    if (target === 'all') {
      refreshPendingRef.current.all = true
    } else {
      refreshPendingRef.current.conversations.add(target)
    }
    runRefreshRef.current()
  }, [])

  // ---- 場所の条件で探す・覚えを戻す ----
  const fromList = locationState?.searchFrom === 'list'
  const focusInput = locationState?.searchFocus === 'input'
  // 探すか：条件があるか、「検索」を押して移った（条件が空でも送る）。
  const shouldSearch = !isEmptyConditions(conditions) || locationState?.searchSubmitted === true
  const pendingFocusRef = useRef<'heading' | null>(null)
  // 戻したときに、押した札を同じ高さに保つための印（人がスクロールするまで）。
  const restoreRef = useRef<{ id: number; top: number } | null>(null)

  // 前の検索・続き・読み直しを全部やめて、次の回にする（前の返事を、あとから使わないため）。
  const nextRun = useCallback(() => {
    runRef.current += 1
    searchAbortRef.current?.abort()
    moreAbortRef.current?.abort()
    stopRefresh()
    dirtyWhileWaitingRef.current = false
    // 前の回の「続きのあとのフォーカス」の頼みも捨てる（残すと、次に結果が出たときにフォーカスを取ってしまう）。
    moreFocusRef.current = null
    // 札のフォーカスの覚えも捨てる（何もない所を押して外れたときは覚えが残る。残すと、新しい結果が出たときに、
    // 外れた札を「消えた」と見て、body にいる人のフォーカスを見出しへ取ってしまう）。
    focusedInListRef.current = null
    return runRef.current
  }, [stopRefresh])

  // 探す（通信だけ。状態を「探している」にするのは、呼ぶ側）。
  // go の afterStale：ワークスペースを読み直したあとの、探し直し（もう一度「見つかりません」なら、そこで止める）。
  const fetchResults = useCallback(
    (cond: SearchConditions) => {
      // 名前つきにして、ワークスペースを読み直したあとに自分を呼べるようにする。
      const go = (afterStale: boolean) => {
        const run = nextRun()
        const controller = new AbortController()
        searchAbortRef.current = controller
        void searchMessages(workspaceId, cond, undefined, controller.signal).then((res) => {
          if (controller.signal.aborted || run !== runRef.current) {
            return
          }
          searchAbortRef.current = null
          if (res.ok) {
            setResult({
              status: 'ready',
              hits: res.data.results,
              hasMore: res.data.hasMore,
              cursor: res.data.cursor,
              // 色をつける言葉は、この結果を探したときの言葉（入力を打ち直しても変えない。H4）。
              // 前後の空白は、分けるときに落ちる（trim() は BOM も落として、サーバーとずれるので使わない）。
              words: splitSearchWords(cond.q),
            })
            if (dirtyWhileWaitingRef.current) {
              dirtyWhileWaitingRef.current = false
              refreshPendingRef.current.all = true
              // 結果を画面に出したあとで読む（下の effect）。
            }
            return
          }
          const err = res.error
          if (err.kind === 'http' && (err.code === 'validation' || err.code === 'bad_request')) {
            setResult({ status: 'field', message: err.fields?.q ?? err.message })
          } else if (err.kind === 'http' && err.code === 'not_found') {
            if (cond.conversation !== null) {
              setResult({ status: 'convNotFound' })
            } else if (afterStale) {
              // 読み直してもメンバーのままなのに、また「見つかりません」：探し直しを続けず、失敗として「もう一度試す」を出す。
              setResult({ status: 'failed', failure: 'network' })
            } else {
              // ワークスペースをやめた・キックされた：S-05 と同じ出し方（外側が読み直す）。
              // 読み直す間は「探しています」のまま（「探せませんでした」を一瞬でも出さない）。やめていれば、外側が画面ごと替える。
              // まだメンバーだった（一時の食い違い）なら、同じ条件で 1 回だけ探し直す。
              setResult({ status: 'loading' })
              void Promise.resolve(onWorkspaceStale()).then(() => {
                if (run === runRef.current) {
                  go(true)
                }
              })
            }
          } else if (timeoutMessage(err) !== null) {
            setResult({ status: 'timeout', message: timeoutMessage(err)! })
          } else {
            setResult({ status: 'failed', failure: loadFailureOf(err.kind === 'http' ? err.code : undefined) })
          }
        })
      }
      go(false)
    },
    [workspaceId, nextRun, onWorkspaceStale],
  )

  // 場所が変わったら（戻る・進む・探した・一覧の列から探した）、描く途中で、入力と結果の見え方を今の場所に合わせる
  // （React の「前の値と比べて状態を直す」書き方。effect で直すと、前の場所の結果が一瞬出る）。
  //   - 入力は、いつも今の場所の条件を出す（打ちかけは捨てる。H3）。
  //   - 「戻る・進む」で着いて、このページで書いた覚えがあれば、そのまま戻す（探し直さない。Q-238）。
  const [shownKey, setShownKey] = useState<string | null>(null)
  const [restored, setRestored] = useState<SearchMemoryEntry | null>(null)
  // 「もう一度試す」を押して、聞き直している間（ボタンを「探しています…」の押せない見た目で残す。S-06「フォーカス」）。
  const [retrying, setRetrying] = useState(false)
  if (shownKey !== location.key) {
    setShownKey(location.key)
    setQInput(conditions.q)
    setConvInput(conditions.conversation === null ? '' : String(conditions.conversation))
    setUserInput(conditions.user === null ? '' : String(conditions.user))
    const memory = navigationType === 'POP' ? readSearchMemory(userId, workspaceId, location.key) : null
    const usable = memory !== null && conditionsEqual(memory.conditions, conditions) ? memory : null
    setRestored(usable)
    setRetrying(false)
    setMore({ status: 'idle' })
    setResult(
      usable !== null
        ? { status: 'ready', hits: usable.hits, hasMore: usable.hasMore, cursor: usable.cursor, words: usable.words }
        : shouldSearch
          ? { status: 'loading' }
          : { status: 'idle' },
    )
  }

  // 場所が変わったあと：前の返事をやめ、探す（または、戻した結果を全部読み直す）。
  // 画面に出す前（layout）に動かし、下の「結果を出したあと」の処理より先に、フォーカスの行き先を決める。
  useLayoutEffect(() => {
    // 一覧の列から開いたら、結果が出たときに見出しへ。ただし「戻る」で覚えを戻したときは、押した札のリンクへ移すので
    // 見出しへは移さない（戻った場所にも、一覧から開いた印が残っているため。S-06「戻ったとき」）。
    pendingFocusRef.current = fromList && restored === null ? 'heading' : null
    if (restored !== null) {
      nextRun()
      restoreRef.current = { id: restored.clickedId, top: restored.clickedTop }
      keepRestored()
      listRef.current?.querySelector<HTMLAnchorElement>(`[data-msg-id="${restored.clickedId}"] .search-card-link`)?.focus({ preventScroll: true })
      // 戻したあとで、全部読み直す（離れていた間に消された・読めなくなったものを残さない）。
      refreshPendingRef.current.all = true
      runRefreshRef.current()
      return
    }
    restoreRef.current = null
    if (!shouldSearch) {
      // 条件なしで開いた（A2・A4）：探さない。
      nextRun()
      return
    }
    fetchResults(conditions)
    // conditions・restored は、場所（location.key）が変わるたびに新しく決まる。key だけで動けば足りる。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])

  // 一覧の列で空のまま Enter：「探す言葉」へ（A2）。
  useEffect(() => {
    if (focusInput) {
      qRef.current?.focus()
    }
  }, [location.key, focusInput])

  // 結果を出したあと：見出しへのフォーカス（一覧の列から開いたとき）・戻したときのスクロールとフォーカス・待っていた読み直し。
  useLayoutEffect(() => {
    if (result.status === 'loading' || result.status === 'idle') {
      return
    }
    if (pendingFocusRef.current === 'heading' && result.status === 'ready') {
      pendingFocusRef.current = null
      headingRef.current?.focus()
    } else if (result.status !== 'ready') {
      pendingFocusRef.current = null
    }
    if (result.status === 'ready' && refreshPendingRef.current.all) {
      runRefreshRef.current()
    }
  }, [result])

  // 戻したとき、押した札が前と同じ高さに来るようにスクロールする（人がスクロールするまで保つ。L3）。
  function keepRestored() {
    const restore = restoreRef.current
    const list = listRef.current
    if (restore === null || list === null) {
      return
    }
    const card = list.querySelector<HTMLElement>(`[data-msg-id="${restore.id}"]`)
    if (card === null) {
      return
    }
    // 今の「枠の上端から札の上端まで」と、覚えた値との差だけ送る（画面の上の位置で測るので、枠の置き方に左右されない）。
    const diff = cardOffsetIn(list, card) - restore.top
    if (diff !== 0) {
      list.scrollTop += diff
    }
  }
  useEffect(() => {
    const list = listRef.current
    if (list === null) {
      return
    }
    // 画像などが読めて高さが変わったら、印に合わせ直す。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => keepRestored())
    observer?.observe(list)
    const inner = list.firstElementChild
    if (inner !== null) observer?.observe(inner)
    // 人がスクロールしたら（ホイール・指・キー・スクロールバー）、保つのをやめる。
    const stop = () => {
      restoreRef.current = null
    }
    // 外を押して閉じる処理ではない：人がスクロールしたら、場所を保つのをやめるだけ（閉じる部品はない）
    list.addEventListener('wheel', stop, { passive: true })
    list.addEventListener('touchstart', stop, { passive: true })
    list.addEventListener('keydown', stop)
    list.addEventListener('pointerdown', stop)
    return () => {
      observer?.disconnect()
      list.removeEventListener('wheel', stop)
      list.removeEventListener('touchstart', stop)
      list.removeEventListener('keydown', stop)
      list.removeEventListener('pointerdown', stop)
    }
  })

  // 画面を離れたら、どの返事も使わない（K6）。
  useEffect(
    () => () => {
      runRef.current += 1
      searchAbortRef.current?.abort()
      moreAbortRef.current?.abort()
      stopRefresh()
    },
    [stopRefresh],
  )

  // ブラウザが前のページをそのまま取っておいて戻したとき（K8）：全部読み直す。
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        requestRefresh('all')
      }
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [requestRefresh])

  // ---- 知らせ（S-06「結果を出したあとの変化」） ----
  const loadPeopleRef = useRef<() => void>(() => {})
  useEffect(() => {
    // 続きを待っている間に結果を直す知らせが来たら、足したあとで全部を読み直す（足した分は、知らせの前の中身のことがある。F2c）。
    const markWhileMore = () => {
      if (more.status === 'loading') {
        dirtyWhileWaitingRef.current = true
      }
    }
    return subscribe((event) => {
      if (event.type === 'resync') {
        // 聞き直しを待っている間なら、待ちを打ち切ってすぐ読む（通信が戻ったので。間の数え方は最初からにする）。
        if (refreshTimerRef.current !== null) {
          clearTimeout(refreshTimerRef.current)
          refreshTimerRef.current = null
          refreshFailuresRef.current = 0
        }
        requestRefresh('all')
        markWhileMore()
        loadPeopleRef.current()
        return
      }
      if (event.type === 'profile') {
        // 名前・アバターは名簿が直す（札・DM の名前は nameOf で読む）。選ぶ箱の人の名前を読み直す。
        loadPeopleRef.current()
        return
      }
      if (!('workspaceId' in event) || event.workspaceId !== workspaceId) {
        return
      }
      if (event.type === 'message_changed') {
        // 結果のない会話の知らせでは、何もしない（E4）。
        const current = resultRef.current
        const shown = current.status === 'ready' && current.hits.some((h) => h.conversation.id === event.conversationId)
        if (shown) {
          requestRefresh(event.conversationId)
        } else if (current.status === 'loading') {
          dirtyWhileWaitingRef.current = true
        }
        markWhileMore()
        return
      }
      if (event.type === 'channels' || event.type === 'members') {
        requestRefresh('all')
        markWhileMore()
        if (event.type === 'members') {
          loadPeopleRef.current()
        }
      }
      // message（新しい発言）は、足さない（E5）。
    })
  }, [subscribe, workspaceId, requestRefresh, more.status])

  // ---- 発言した人の選ぶ箱の一覧（G3） ----
  const peopleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const peopleFailuresRef = useRef(0)
  const peopleAbortRef = useRef<AbortController | null>(null)
  const loadPeople = useCallback(() => {
    peopleAbortRef.current?.abort()
    if (peopleTimerRef.current !== null) {
      clearTimeout(peopleTimerRef.current)
      peopleTimerRef.current = null
    }
    const controller = new AbortController()
    peopleAbortRef.current = controller
    void fetchPeople(workspaceId, controller.signal).then((res) => {
      if (controller.signal.aborted) {
        return
      }
      peopleAbortRef.current = null
      if (res.ok) {
        peopleFailuresRef.current = 0
        setPeople(res.data)
        return
      }
      // 読めなかったら「読み込んでいます…」のまま、間を空けて読み直す（S-05 の一覧の列と同じ）。
      // 繰り返すのは、届かない・サーバーの中の失敗だけ（見つからない・ログインが切れた・形が違うなどは、聞き直しても変わらない）。
      if (!isRetryableFailure(res.error)) {
        return
      }
      const step = Math.min(peopleFailuresRef.current, RETRY_STEPS_MS.length - 1)
      peopleFailuresRef.current += 1
      peopleTimerRef.current = setTimeout(() => {
        peopleTimerRef.current = null
        loadPeopleRef.current()
      }, RETRY_STEPS_MS[step])
    })
  }, [workspaceId])
  useLayoutEffect(() => {
    loadPeopleRef.current = loadPeople
  }, [loadPeople])
  useEffect(() => {
    loadPeople()
    return () => {
      peopleAbortRef.current?.abort()
      if (peopleTimerRef.current !== null) clearTimeout(peopleTimerRef.current)
    }
  }, [loadPeople])

  // ---- 選ぶ箱 ----
  const conversationIds = new Set<number>([...joinedChannels, ...otherChannels, ...dms].map((c) => c.id))
  const convPick: Pick = {
    value: convInput,
    extras: extrasOf([conditions.conversation === null ? '' : String(conditions.conversation), convInput], listsLoading, (id) =>
      conversationIds.has(id),
    ),
  }
  const userPick: Pick = {
    value: userInput,
    extras: extrasOf([conditions.user === null ? '' : String(conditions.user), userInput], people === null, (id) =>
      (people ?? []).some((p) => p.id === id),
    ),
  }
  const self = people?.find((p) => p.id === userId)
  const others = (people ?? []).filter((p) => p.id !== userId)

  // ---- 探す ----
  const searching = result.status === 'loading'
  // 「もう一度試す」（届かない・サーバーの中の失敗のあと）：同じ条件で探し直す。
  const retry = () => {
    if (result.status !== 'failed') {
      // 聞き直している間に、もう一度押した：二重に聞かない。
      return
    }
    setRetrying(true)
    setMore({ status: 'idle' })
    setResult({ status: 'loading' })
    fetchResults(conditions)
  }
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (searching) {
      return
    }
    const next: SearchConditions = {
      q: qInput,
      conversation: convInput === '' ? null : Number(convInput),
      user: userInput === '' ? null : Number(userInput),
    }
    const query = searchQuery(next)
    const path = `/w/${workspaceId}/search${query === '' ? '' : `?${query}`}`
    // 条件が今と同じなら置き換えて探し直す（A9）。違えば、履歴を 1 つ足す（A8）。
    // 置き換えるときは、スマホの幅の「一覧から来た」の印を引きつぐ（画面設計書 4.2。足すときは、新しい 1 件なので付けない）。
    const replace = conditionsEqual(next, conditions)
    const state: SearchLocationState = { searchSubmitted: true }
    navigate(path, { replace, state: replace ? carryFromList(location.state, state) : state })
  }
  const onQKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 日本語の変換を確定する Enter では探さない（G2。isComposing が付かないブラウザのために 229 も見る）。
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.preventDefault()
    }
  }

  // ---- 続き（S-06「続き」） ----
  const loadMore = () => {
    // すばやい 2 回押しの 2 回目は、画面の書き換え（more の loading）より先に届くので、写し（moreLoadingRef）でも止める（S-06）。
    if (result.status !== 'ready' || !result.hasMore || more.status === 'loading' || moreLoadingRef.current) {
      return
    }
    moreLoadingRef.current = true
    const run = runRef.current
    const controller = new AbortController()
    moreAbortRef.current = controller
    setMore({ status: 'loading' })
    void searchMessages(workspaceId, conditions, result.cursor, controller.signal).then((res) => {
      if (controller.signal.aborted || run !== runRef.current) {
        return
      }
      moreAbortRef.current = null
      if (!res.ok) {
        const err = res.error
        if (err.kind === 'http' && err.code === 'not_found' && conditions.conversation === null) {
          setMore({ status: 'idle' })
          onWorkspaceStale()
          return
        }
        if (err.kind === 'http' && err.code === 'not_found') {
          setResult({ status: 'convNotFound' })
          setMore({ status: 'idle' })
          return
        }
        const t = timeoutMessage(err)
        setMore({
          status: 'error',
          message:
            t ??
            (err.kind === 'http' && (err.code === 'unauthenticated' || err.code === 'user_changed')
              ? loadFailureMessage(loadFailureOf(err.code))
              : '続きを読み込めませんでした。'),
        })
        return
      }
      setMore({ status: 'idle' })
      const known = new Set(result.hits.map((h) => h.message.id))
      const added = res.data.results.filter((h) => !known.has(h.message.id))
      setResult((prev) =>
        prev.status === 'ready'
          ? { ...prev, hits: [...prev.hits, ...added], hasMore: res.data.hasMore, cursor: res.data.cursor }
          : prev,
      )
      // 頼みを置くのは、結果がまだ出ていて足せたときだけ（待つ間に結果が消えた＝この会話では探せない、などのときは置かない）。
      if (resultRef.current.status === 'ready') {
        moreFocusRef.current = added.length > 0 ? { firstId: added[0].message.id } : 'heading'
      }
      // 続きを待つ間に、結果を直す知らせが来ていたら、足した分も読み直す（足したあとで全部）。
      if (dirtyWhileWaitingRef.current) {
        dirtyWhileWaitingRef.current = false
        refreshPendingRef.current.all = true
      }
    })
  }
  useLayoutEffect(() => {
    const target = moreFocusRef.current
    if (target === null || result.status !== 'ready') {
      return
    }
    moreFocusRef.current = null
    if (target === 'heading') {
      headingRef.current?.focus()
    } else {
      listRef.current?.querySelector<HTMLAnchorElement>(`[data-msg-id="${target.firstId}"] .search-card-link`)?.focus()
    }
  }, [result])

  // ---- 移る（S-06「移る」） ----
  const pathOf = (hit: SearchHit) => {
    const m = hit.message
    const base = `/w/${workspaceId}/c/${hit.conversation.id}`
    // 返信は、親のスレッドを開いて、その返信のまわりを出す（Q-239）。
    return m.parentId === null ? `${base}?at=${m.seq}` : `${base}?thread=${m.parentId}&thread_at=${m.seq}`
  }
  const go = (hit: SearchHit, card: HTMLElement | null) => {
    const current = resultRef.current
    const list = listRef.current
    if (current.status === 'ready') {
      // 戻ったときのために覚える（書けなくても移る。D8・L2）。
      const top = card !== null && list !== null ? cardOffsetIn(list, card) : 0
      writeSearchMemory(userId, {
        locationKey: location.key,
        workspaceId,
        conditions,
        words: current.words,
        hits: current.hits,
        hasMore: current.hasMore,
        cursor: current.cursor,
        clickedId: hit.message.id,
        clickedTop: top,
      })
    }
    // 押すたびに違う印を付ける（同じ結果をもう一度押しても、読み直して目立たせ直す。Q-242）。
    navigate(pathOf(hit), { state: { jumpNonce: `${Date.now()}-${Math.random()}` } })
  }
  const onLinkClick = (event: MouseEvent<HTMLAnchorElement>, hit: SearchHit) => {
    // Ctrl・Shift・⌘・Alt つき・左以外のボタンは、ブラウザのふつうの動き（新しいタブ）にする（J1）。
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return
    }
    event.preventDefault()
    go(hit, event.currentTarget.closest<HTMLElement>('[data-msg-id]'))
  }
  const onCardClick = (event: MouseEvent<HTMLLIElement>, hit: SearchHit) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return
    }
    // 札の中の押せるもの（リンク・画像・動画・コードの枠・ボタン）は、それぞれの動き（J2）。
    if (event.target instanceof Element && event.target.closest('a, button, video, pre, input, textarea, select, [role="dialog"]') !== null) {
      return
    }
    // 本文の文字を選んでいるときは移らない（D5）。
    if ((window.getSelection()?.toString() ?? '') !== '') {
      return
    }
    go(hit, event.currentTarget)
  }

  // ---- 出すもの ----
  const fieldError = result.status === 'field' ? result.message : null
  const convError = result.status === 'convNotFound'
  const shownCount = result.status === 'ready' ? result.hits.length : 0
  let statusText = ''
  if (result.status === 'loading') statusText = '探しています…'
  else if (result.status === 'ready')
    statusText =
      shownCount === 0
        ? '見つかりませんでした'
        : result.hasMore
          ? `${shownCount} 件を表示しています。続きがあります。`
          : `${shownCount} 件見つかりました。`
  else if (result.status === 'field') statusText = '入力を確かめてください'
  else if (result.status === 'convNotFound') statusText = 'この会話では探せません。削除されたか、読めなくなった可能性があります。'
  else if (result.status === 'timeout') statusText = result.message
  else if (result.status === 'failed')
    statusText = result.failure === 'network' ? '探せませんでした。通信を確かめて、もう一度試してください。' : loadFailureMessage(result.failure)

  // 「もう一度試す」は、失敗している間と、押して聞き直している間に出す。
  const showRetry = result.status === 'failed' || (retrying && result.status === 'loading')
  // 「もう一度試す」が消えた（聞き直しが成功した）：ボタンにあったフォーカスを、結果の見出しへ移す（S-06「フォーカス」）。
  const retryShownRef = useRef(false)
  useLayoutEffect(() => {
    const was = retryShownRef.current
    retryShownRef.current = showRetry
    const active = document.activeElement
    if (was && !showRetry && (active === null || active === document.body)) {
      headingRef.current?.focus()
    }
  }, [showRetry])

  // フォーカスのある要素が外れたら（S-06「フォーカス」・Q-253）：
  // ・札は残っていて、中身だけ作り直された（編集で本文のリンクが消えたなど）→ その札の会話名のリンクへ
  // ・札ごと外れた → 結果の見出しへ
  useLayoutEffect(() => {
    const last = focusedInListRef.current
    const active = document.activeElement
    // 枠の中のフォーカスのあった要素が外れ、フォーカスの行き先がなくなった（body）。
    if (last !== null && !last.el.isConnected && (active === null || active === document.body)) {
      focusedInListRef.current = null
      const link =
        last.cardId === null
          ? null
          : listRef.current?.querySelector<HTMLAnchorElement>(`[data-msg-id="${last.cardId}"] .search-card-link`)
      if (link !== null && link !== undefined) {
        link.focus()
      } else {
        headingRef.current?.focus()
      }
    }
    // 結果が変わるたびに見る（札の数が同じでも、中身が作り直されることがある）。
  }, [result])
  const onListFocus = (event: FocusEvent<HTMLDivElement>) => {
    focusedInListRef.current = { el: event.target, cardId: event.target.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId ?? null }
  }
  const onListBlur = (event: FocusEvent<HTMLDivElement>) => {
    // 枠の外のほかの要素へ移った：覚えを消す（行き先が body のときは、外れたのか分からないので、覚えたままにする）。
    const next = event.relatedTarget
    if (next !== null && !event.currentTarget.contains(next)) {
      focusedInListRef.current = null
    }
  }

  const convLabel = (hit: SearchHit) => {
    const c = hit.conversation
    if (c.kind === 'dm') {
      const dm = dms.find((d) => d.id === c.id)
      return dm === undefined ? c.name : nameOf(dm.partner.id, dm.partner.displayName)
    }
    return c.name
  }

  const card = (hit: SearchHit) => {
    const m: Message = hit.message
    const isPrivate = hit.conversation.kind === 'channel' && hit.conversation.isPrivate
    const words = result.status === 'ready' ? result.words : []
    const joined = hit.conversation.kind === 'dm' || joinedChannels.some((c) => c.id === hit.conversation.id)
    const className = ['msg', 'msg-head', 'search-card', !m.deleted && mentionsMe(m, userId, joined) ? 'msg-mention-me' : null]
      .filter((c) => c !== null)
      .join(' ')
    return (
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events
      <li key={m.id} className={className} data-msg-id={m.id} tabIndex={-1} onClick={(e) => onCardClick(e, hit)}>
        <p className="search-card-where">
          <a className="search-card-link" href={pathOf(hit)} onClick={(e) => onLinkClick(e, hit)}>
            {hit.conversation.kind === 'channel' &&
              (isPrivate ? (
                <span className="lock" role="img" aria-label="プライベート">
                  🔒
                </span>
              ) : (
                '#'
              ))}
            {convLabel(hit)}
            {m.parentId !== null && <span className="search-card-reply">スレッドの返信</span>}
          </a>
        </p>
        {m.deleted ? (
          <p className="msg-deleted">このメッセージは削除されました</p>
        ) : (
          <div className="msg-row">
            <PersonAvatar userId={m.userId} displayName={m.userDisplayName} loginId={m.userLoginId} size={36} />
            <div className="msg-content">
              <p className="msg-meta">
                <strong className="msg-name">{nameOf(m.userId, m.userDisplayName)}</strong>
                <time dateTime={m.createdAt}>{formatDateTime(m.createdAt)}</time>
                {m.editedAt !== null && <span className="msg-edited">（編集済み）</span>}
              </p>
              <MessageBody body={m.body} mentions={m.mentions} mentionsChannel={m.mentionsChannel} searchWords={words} />
              <MessageAttachments attachments={m.attachments} />
              {m.reactions.length > 0 && (
                <ul className="reactions search-reactions">
                  {m.reactions.map((r) => (
                    <li key={r.emoji} className="search-reaction">
                      {r.emoji} {r.count}
                    </li>
                  ))}
                </ul>
              )}
              {m.replyCount > 0 && <p className="search-replies">{`返信 ${m.replyCount} 件`}</p>}
            </div>
          </div>
        )}
      </li>
    )
  }

  return (
    <div className="search-pane">
      <form className="search-form" aria-label="検索の条件" onSubmit={submit}>
        <div className="field">
          <label htmlFor={ids.q}>探す言葉</label>
          <input
            id={ids.q}
            ref={qRef}
            type="text"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            onKeyDown={onQKeyDown}
            aria-describedby={fieldError !== null ? `${ids.qHint} ${ids.qError}` : ids.qHint}
            aria-invalid={fieldError !== null ? true : undefined}
          />
          <p id={ids.qHint} className="sub">
            {'空白で区切ると、全部の言葉を含むものを探します。"…" で囲むと、その並びのとおりに探します。'}
          </p>
          {fieldError !== null && (
            <p id={ids.qError} className="field-error">
              {fieldError}
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor={ids.conv}>チャンネル</label>
          <select
            id={ids.conv}
            value={convPick.value}
            onChange={(e) => setConvInput(e.target.value)}
            aria-describedby={convError ? ids.convError : undefined}
          >
            <option value="">すべての会話</option>
            {convPick.extras.map((e) => (
              <option key={e.value} value={e.value}>
                {e.kind === 'loading' ? '読み込んでいます…' : '（一覧にない会話）'}
              </option>
            ))}
            {joinedChannels.length > 0 && (
              <optgroup label="チャンネル">
                {joinedChannels.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {'#' + c.name + (c.isPrivate ? PRIVATE_MARK : '')}
                  </option>
                ))}
              </optgroup>
            )}
            {otherChannels.length > 0 && (
              <optgroup label="ほかのチャンネル">
                {otherChannels.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {'#' + c.name}
                  </option>
                ))}
              </optgroup>
            )}
            {dms.length > 0 && (
              <optgroup label="ダイレクトメッセージ">
                {dms.map((d) => {
                  const name = nameOf(d.partner.id, d.partner.displayName)
                  return (
                    <option key={d.id} value={String(d.id)}>
                      {d.partner.active ? name : `${name}（ワークスペースにいません）`}
                    </option>
                  )
                })}
              </optgroup>
            )}
          </select>
          {convError && (
            <p id={ids.convError} className="field-error">
              この会話では探せません。削除されたか、読めなくなった可能性があります。
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor={ids.user}>発言した人</label>
          <select id={ids.user} value={userPick.value} onChange={(e) => setUserInput(e.target.value)}>
            <option value="">すべての人</option>
            {userPick.extras.map((e) => (
              <option key={e.value} value={e.value}>
                {e.kind === 'loading' ? '読み込んでいます…' : '（ワークスペースにいない人）'}
              </option>
            ))}
            {self !== undefined && <option value={String(self.id)}>{`自分（${nameOf(self.id, self.displayName)}）`}</option>}
            {others.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {`${nameOf(p.id, p.displayName)}（@${p.loginId}）`}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" className="primary" aria-disabled={searching ? 'true' : undefined}>
          {searching ? '探しています…' : '検索'}
        </button>
      </form>
      <section className="search-results-area" aria-labelledby={ids.heading}>
        <h2 id={ids.heading} ref={headingRef} tabIndex={-1}>
          検索の結果
        </h2>
        {/* 状態の 1 行（読み上げで伝える）。打ち切り・失敗のときは、この行を赤い枠で出す（同じ文を 2 か所に出さない）。
            絞り込みの会話の断りは、選ぶ箱の下に見えているので、この行は読み上げだけにする。 */}
        <p
          role="status"
          className={
            result.status === 'timeout' || result.status === 'failed'
              ? 'alert-box search-status'
              : result.status === 'convNotFound'
                ? 'visually-hidden'
                : 'sub search-status'
          }
        >
          {statusText}
        </p>
        {showRetry && (
          <button type="button" className="secondary" aria-disabled={searching ? 'true' : undefined} onClick={retry}>
            {searching ? '探しています…' : 'もう一度試す'}
          </button>
        )}
        <div className="search-results" ref={listRef} onFocus={onListFocus} onBlur={onListBlur}>
          {result.status === 'ready' && result.hits.length > 0 && (
            <ul className="search-list" aria-label="検索の結果">
              {result.hits.map(card)}
            </ul>
          )}
          {result.status === 'ready' && result.hasMore && (
            <div className="search-more">
              {more.status === 'error' && <p className="alert-box">{more.message}</p>}
              <button
                type="button"
                className="secondary"
                ref={moreButtonRef}
                aria-disabled={more.status === 'loading' ? 'true' : undefined}
                onClick={loadMore}
              >
                {more.status === 'loading' ? '読み込んでいます…' : more.status === 'error' ? 'もう一度試す' : 'さらに 20 件を表示'}
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
