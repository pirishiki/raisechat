import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import { isAbortError, type ApiError, type ApiResult } from '../api/client.ts'
import type { Message, MessagePage, MessageRange } from '../api/messages.ts'
import { useReadOperation, type ReadOperation } from '../awayNotice/useReadOperation.ts'
import { applyKnownChanges, type KnownChanges } from '../lib/messageChanges.ts'
import { loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import type { ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'

// 会話の列（MessagePane）の、一覧の状態と「途中を出している会話の列」（検索の結果から移った。F-19・Q-235）の部分。
// 会話の列が大きくなりすぎたので、ここに分けた（要件定義書の L-42）。動きは分ける前と同じ。ただし、分けるときに次だけ直した：
//   ・一覧が「削除された」「見つからない」「読み込めなかった」に変わるときは、いつも途中の印も下りる（前は取り直しの失敗・
//     返信先がないときに印が残り、予約していた最新の読み直しが、もう読めない会話をもう一度読みにいった。jump.middleFlags.test.tsx）。
//   ・古い分・読み足しが例外で終わったときも、頼んだあとに一覧を読み直していたら何も出さない（今の呼び出しは、やめたとき以外は
//     例外を投げないので、画面からは起こせない）。
//   ・最新の読み直しを、画面が消えてやめたときも、見た目を「読み込み中」から戻す（消えた画面なので、見えない）。
//   ・開発中・テストでは、印と食いちがう書き換え（updateList で途中かどうかを変える・途中でないのに endPage で hasNewer を渡す）を止める。
//
// ここで守っている決まり：画面に出す状態（state）と、あとから動く処理がすぐ読む印は、同じことを 2 か所に持っている
// （「最新を読み直している最中か」の latestLoad と印、「途中を出しているか」の hasNewer と印、など）。
// 片方だけ書き換えると食いちがうので、印は下の createMiddleFlags の中に閉じこめ、外からは決まった関数でしか書けない形にした
// （関数が、状態と印を一緒に書き換える）。外から `.current =` で書く道はない。

// 押した新しい分の頼み（MessagePane が保つしくみにつなぐ）。
export type NewerPress = {
  start: (gen: number) => void
  dropped: (gen: number) => boolean
  beforeInsert: () => void
  // 捨てた知らせ。listGen：知らせた時の一覧の入れかえの回数（一覧が入れかわったら、その知らせはもう出さない）。
  announceDropped: (listGen: number) => void
  clear: (gen: number) => void
}

// 一覧の読み込みの状態。
// error（聞けなかった）と、0 件で読めた ready は分ける（聞けなかっただけなのに「まだメッセージがありません」と出さない）。
export type ListState =
  | { status: 'loading' }
  // failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。出す文を変える。
  | { status: 'error'; failure: LoadFailure }
  // 会話が見つからない（抜けた・外された・ない）。一覧の読み直しを待って聞き直す（L-194）。
  | { status: 'notFound' }
  // スレッドの親が見つからない（会話は読める。ない番号・返信の番号。L-194）。聞き直しても変わらない。
  | { status: 'messageGone' }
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
      // これより新しいメッセージが、まだあるか。true の間が「途中を出している」（検索の結果から移った。F-19・Q-235）。
      // ふつうに開いたとき（新しい 50 件）は、いつも false。
      hasNewer: boolean
      // 新しい分の読み足し（「さらに新しいメッセージを読み込む」）の状態。
      newer: 'idle' | 'loading' | 'error'
    }

// もう読めないという断りを、画面の状態に直す。ほかの断り（届かない・ログイン切れなど）は null。
// 「会話が見つからない」と「メッセージが見つからない」を場所ごとにちがって読まないよう、列の読みはどれもここを通す（L-194）。
export function unreadableState(err: ApiError): { status: 'notFound' | 'messageGone' | 'deleted' } | null {
  if (err.kind !== 'http') {
    return null
  }
  switch (err.code) {
    case 'not_found':
      return { status: 'notFound' }
    case 'message_not_found':
      return { status: 'messageGone' }
    case 'channel_deleted':
      return { status: 'deleted' }
    default:
      return null
  }
}

// 移った先：目立たせて見せる行（見つからなければ null）・見つからないの文を出すか。nonce は出し直しの合図。
export type JumpView = { targetId: number | null; missing: boolean; nonce: number }

// 「最新のメッセージへ」の読み直しの状態。
export type LatestLoad = 'idle' | 'loading' | 'error'

// 古い分（上）・新しい分（下）の読み込み。
type PageSide = 'older' | 'newer'

// 読み足し・古い分が読めたときに、一覧へ一緒に入れるもの。
type PageChange = {
  // 出ている分に、読めた分を混ぜる（prev は今の一覧）。
  messages?: (prev: Message[]) => Message[]
  hasOlder?: boolean
  hasNewer?: boolean
}

// 印と食いちがう書き換えを見つけたときのエラー（作る人向け。開発中・テストのときだけ投げる）。
// 読み込みの catch は、これを「読めなかった」に変えずに投げ直す（拾って「もう一度試す」にすると、テストが落ちず気づけない）。
class FlagsMisuseError extends Error {}

// 一覧が「途中を出している」か（新しい側にまだある）。
function isMiddle(list: ListState): boolean {
  return list.status === 'ready' && list.hasNewer
}

// 状態と印の組を、決まった関数でしか書けないようにした入れ物。React の外の、ふつうの関数と変数でできている
// （印は、画面の書き換えを待たずに、あとから動く処理が読むため。React の状態は、次に描くまで変わらない）。
// setList・setLatest は、React の状態を書き換える道（useState の set 関数）。
function createMiddleFlags(
  initialJump: number | null,
  setList: Dispatch<SetStateAction<ListState>>,
  setLatest: Dispatch<SetStateAction<LatestLoad>>,
) {
  // 今、まわりを読みにいく通し番号。ふつうの動きに戻ったら null（そのあとの「もう一度試す」は、新しい 50 件を読む）。
  let jumpSeq = initialJump
  // 途中を出しているか。一覧の hasNewer（ready のとき）と同じ。一覧を書き換える関数が、一緒に書く。
  let middle = false
  // 一覧を読み直す（開いたときの読み込み・最新へ）たびに 1 つ進める番号。読み足し・古い分は、頼んだときの番号を覚えておき、
  // 返事が来たときに番号が進んでいたら、その返事を使わない（最新の一覧に古い時点の分が混ざって、間が空く・消えるため。F-19）。
  let generation = 0
  // 一覧を丸ごと入れかえた回数（replaceList のたびに 1 つ進む）。K10 の syncCut が「隠す間に入れかわった」を見分ける。
  let listGen = 0
  // 古い分・新しい分を読んでいる最中か（2 回押しで二重に読まない）。一覧の older・newer が 'loading' なのと同じ。
  // ただし、一覧を読み直すとき（newGeneration）は、印だけ先に下ろす。見た目は、次のとおり戻す：
  //   ・最新へ：読めたら一覧ごと置き換え、失敗したら releasePageButtons で戻す（その間は latestLoading が、古い分・読み足しを始めさせない）。
  //   ・開いたときの読み込み：一覧は loading（ボタンが出ていない）で、どの終わり方でも replaceList で置き換わる。
  const pageLoading: Record<PageSide, boolean> = { older: false, newer: false }
  // 「最新のメッセージへ」の読み直しの最中か。latestLoad が 'loading' なのと同じ。
  let latestPhase: LatestLoad = 'idle'
  // 読み込みを頼んだときに、フォーカスがあった所（押したボタン・検索の結果のリンク・どこにもない。会話の列の mayTakeFocus）。
  let focusAtLoad: Element | null = null
  // まわりを読んだときの「どこまで読んだか」。読み足して最初の未読が出てきたら、そこに線を引く（Q-159）。
  let jumpReadSeq: number | null = null
  // 開いたときの読み込みが終わる前に、自分の送信が送れた（Q-240）。読めたら、途中のままにせず最新を読み直す。
  let latestAfterLoad = false

  return {
    get jumpSeq() {
      return jumpSeq
    },
    get middle() {
      return middle
    },
    get generation() {
      return generation
    },
    get listGen() {
      return listGen
    },
    get latestLoading() {
      return latestPhase === 'loading'
    },
    get latestPhase() {
      return latestPhase
    },
    get focusAtLoad() {
      return focusAtLoad
    },
    get jumpReadSeq() {
      return jumpReadSeq
    },
    isPageLoading(side: PageSide): boolean {
      return pageLoading[side]
    },

    // 一覧を丸ごと置き換える。途中の印も、新しい一覧に合わせる（読めなかった・見つからないなどは、途中ではない）。
    replaceList(next: ListState) {
      middle = isMiddle(next)
      listGen += 1
      setList(next)
    },
    // スレッドの親が見つからないと、送信の答えで分かった。チャンネルごと削除されたと分かっていれば、その文のままにする
    // （描く前に続けて届くことがあるので、前の状態は、描いた形でなく、書き換える時に見る。L-194）。
    setMessageGone() {
      middle = false
      listGen += 1
      setList((prev) => (prev.status === 'deleted' ? prev : { status: 'messageGone' }))
    },
    // 一覧の一部を書き換える（メッセージを足す・直す）。途中かどうかは変えない。
    // 変えるのは、読み足しが最新まで届いたとき（endPage）と、丸ごと置き換えるとき（replaceList）だけ。
    // 開発中・テストでは、途中かどうかを変える書き換えを見つけたら止める（印と食いちがうため）。
    updateList(change: (prev: ListState) => ListState) {
      setList((prev) => {
        const next = change(prev)
        if (import.meta.env.DEV && isMiddle(prev) !== isMiddle(next)) {
          throw new FlagsMisuseError('updateList で途中かどうかを変えた。replaceList か endPage を使う')
        }
        return next
      })
    },

    // 一覧を読み直し始める（開いたときの読み込み・最新へ）。これより前に頼んだ古い分・読み足しの返事は使わない。
    // 待っている印も下ろす（捨てる返事を待って、ボタンが押しても何もしない、にしない）。
    // keepFocus は、人が頼んだのでない読み込み（知らせ・つなぎ直し）：「頼んだときのフォーカス」を書きかえない。書きかえると、
    // 待つ間に人が移った先（検索の欄など）を「頼んだときのまま」と見て、返事でフォーカスを取り上げてしまう（F-19）。
    newGeneration(keepFocus = false) {
      generation += 1
      pageLoading.older = false
      pageLoading.newer = false
      if (!keepFocus) {
        focusAtLoad = document.activeElement
      }
    },
    // 古い分・新しい分を読み始める。戻り値は、頼んだときの番号（endPage に渡す）。
    beginPage(side: PageSide): number {
      pageLoading[side] = true
      if (side === 'newer') {
        focusAtLoad = document.activeElement
      }
      setList((prev) => {
        if (prev.status !== 'ready') {
          return prev
        }
        return side === 'older' ? { ...prev, older: 'loading' } : { ...prev, newer: 'loading' }
      })
      return generation
    },
    // 古い分・新しい分の読み込みが終わった。頼んだあとに一覧を読み直していたら（番号が進んだ）、何もしない
    // （新しく頼んだ読み込みの印を下ろさない。古い時点の返事・失敗を、新しい一覧に出さない）。
    // phase が null は、見た目を変えない（画面が消えて読み込みをやめた・一覧をもう置き換えた）。
    // change.hasNewer を渡すのは、途中を出している（middle）ときだけ（呼ぶ側が確かめる）。一覧が ready でないと
    // 一覧は変わらないのに印だけ変わり、食いちがうため。開発中・テストでは、守られていなければ止める。
    // 本番では止めずに、hasNewer を印にも一覧にも使わない（どちらも変えなければ、食いちがわない）。
    endPage(side: PageSide, pageGeneration: number, phase: 'idle' | 'error' | null, given: PageChange = {}) {
      if (pageGeneration !== generation) {
        return
      }
      pageLoading[side] = false
      if (phase === null) {
        return
      }
      let change = given
      if (change.hasNewer !== undefined) {
        if (middle) {
          middle = change.hasNewer
        } else {
          if (import.meta.env.DEV) {
            throw new FlagsMisuseError('途中でないのに endPage で hasNewer を渡した。呼ぶ前に flags.middle を確かめる')
          }
          change = { ...change, hasNewer: undefined }
        }
      }
      setList((prev) => {
        if (prev.status !== 'ready') {
          return prev
        }
        const next = {
          ...prev,
          ...(change.messages === undefined ? {} : { messages: change.messages(prev.messages) }),
          ...(change.hasOlder === undefined ? {} : { hasOlder: change.hasOlder }),
          ...(change.hasNewer === undefined ? {} : { hasNewer: change.hasNewer }),
        }
        return side === 'older' ? { ...next, older: phase } : { ...next, newer: phase }
      })
    },
    // 最新の読み直しが失敗した。待つ間に返事を捨てた読み足し・古い分の「読み込み中」を、押せる見た目に戻す
    // （印は、読み直しを始めたとき newGeneration で下ろしてある）。
    releasePageButtons() {
      setList((prev) =>
        prev.status === 'ready'
          ? {
              ...prev,
              older: prev.older === 'loading' ? 'idle' : prev.older,
              newer: prev.newer === 'loading' ? 'idle' : prev.newer,
            }
          : prev,
      )
    },

    // 「最新のメッセージへ」の読み直しの状態を変える。
    setLatest(phase: LatestLoad) {
      latestPhase = phase
      setLatest(phase)
    },

    // まわりを読んだときの「どこまで読んだか」を覚える（Q-159）。
    noteJumpRead(seq: number) {
      jumpReadSeq = seq
    },
    // 開いたときの読み込みが終わる前に、自分の送信が送れた（Q-240）。
    wantLatestAfterLoad() {
      latestAfterLoad = true
    },
    // 上の頼みがあったか。あれば、使ったことにする（1 回だけ使う）。
    takeLatestAfterLoad(): boolean {
      const wanted = latestAfterLoad
      latestAfterLoad = false
      return wanted
    },
    // ふつうの動きに戻す。これからの読み込みは、移る先のまわりではなく、新しい 50 件。
    // 途中の印は、ここでは書かない（一覧を書き換える関数が書く。ここを呼ぶときは、一覧がない・最新に置き換える・
    // 読み足しが最新まで届いて endPage で印を下ろした、のどれか）。
    endJump() {
      jumpSeq = null
    },
  }
}

export type MiddleFlags = ReturnType<typeof createMiddleFlags>

// 一覧の状態と、途中を出す印。会話の列の初めのほうで呼ぶ（あとの処理が、ここで作るものを使う）。
// jumpTo・onJumpSettled は、会話の列が受け取ったもの（MessagePane の説明を見る）。
export function useListState(jumpTo: number | null, onJumpSettled: (() => void) | undefined) {
  const [state, setState] = useState<ListState>({ status: 'loading' })

  // 画面の中の今の状態を、あとから動く処理（スクロール・取り直し）から読むための写し。
  // 画面を書き換えた直後に写す（useLayoutEffect）。あとで写すと、書き換えてから写すまでの短い間に届いた知らせが、
  // 1 つ前の状態を見て動く（「読めなかった」に変わったのに「読み込み中」と見て、読み直さない）。
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])

  // 移る先は、作ったときの値を使う。外側は、移る先が変わったら作り直す。途中を出すのをやめて at を外したあとに
  // 渡される null で、開いたときの読み込みが動き直さないようにする（動き直すと、見ていた所を新しい 50 件で置き換えてしまう）。
  const [initialJump] = useState(jumpTo)
  const [jumpView, setJumpView] = useState<JumpView | null>(null)
  const [latestLoad, setLatestLoad] = useState<LatestLoad>('idle')
  const [flags] = useState(() => createMiddleFlags(initialJump, setState, setLatestLoad))

  const onJumpSettledRef = useRef(onJumpSettled)
  useEffect(() => {
    onJumpSettledRef.current = onJumpSettled
  }, [onJumpSettled])
  // ふつうの動きに戻す（最新まで届いた・最新を読み直した・送れた）。外側が、場所から at を外す。1 回だけ知らせる。
  const settledRef = useRef(false)
  const settleJump = useCallback(() => {
    flags.endJump()
    if (!settledRef.current && initialJump !== null) {
      settledRef.current = true
      onJumpSettledRef.current?.()
    }
  }, [initialJump, flags])

  // 「最新のメッセージへ」と同じ読み直し（下の useMiddleLoads で入れる）。focusList は、読めたらメッセージの枠へ
  // フォーカスを移すか（ボタンを押したときは移す。送れたときは、入力欄に残す）。
  const goLatestRef = useRef<(focusList: boolean) => Promise<void>>(async () => {})

  return { state, stateRef, flags, initialJump, jumpView, setJumpView, latestLoad, settleJump, goLatestRef }
}

// 会話の列の読みを、知らせでずらす幅（本流・スレッドの取り直しと同じ 0〜99ms）。
export const PANE_SPREAD_MAX_MS = 100
// 失敗したときの聞き直しの段（本体は共通の部品）。
export { READ_RETRY_STEPS_MS as REFRESH_RETRY_STEPS_MS } from '../lib/spreadReader.ts'

type LoadPage = (range: MessageRange, signal?: AbortSignal) => Promise<ApiResult<MessagePage & { parent?: Message }>>

// 途中を出している間の読み込み（古い分・新しい分の読み足し・最新へ）と、送れたあとの読み直し。
// 会話の列の、取り直し（refreshNew）やフォーカスの行き先を作ったあとで呼ぶ（それらを使うため）。
export function useMiddleLoads({
  stateRef,
  flags,
  loadPage,
  abortRef,
  takeParent,
  mergeKnown,
  noteSeen,
  parentId,
  place,
  failureKey,
  userId,
  syncedSeqRef,
  changeCursorRef,
  knownRef,
  countsUnreadRef,
  readUpToRef,
  setUnreadLineAfter,
  followBottomRef,
  newerPressRef,
  showUnreadable,
  refreshNew,
  setJumpView,
  settleJump,
  onOwnSend,
  goLatestRef,
  listStatus,
  mayTakeFocus,
  focusListOrNext,
}: {
  stateRef: RefObject<ListState>
  flags: MiddleFlags
  loadPage: LoadPage
  // この画面が消えたら、出している呼び出しを全部やめる合図。
  abortRef: RefObject<AbortController | null>
  takeParent: (incoming: Message | null) => void
  mergeKnown: (current: Message[], incoming: Message[]) => Message[]
  noteSeen: (which: 'after' | 'changes' | 'both', lastSeq: number | null) => void
  parentId: number | null
  // 失敗の文の「どこの」（#〇〇・〇〇さんとの DM）と、置き場の鍵の終わり（会話と、スレッドの親。2 つの列の文を混ぜない）。
  place: string
  failureKey: string
  userId: number
  syncedSeqRef: { current: number }
  changeCursorRef: { current: number | null }
  knownRef: RefObject<KnownChanges>
  countsUnreadRef: { current: boolean }
  readUpToRef: { current: number }
  setUnreadLineAfter: Dispatch<SetStateAction<number | null>>
  // 一番下へ（K4）。人が押した「最新のメッセージへ」は press、送ったあとの自動・再試行のタイマーは auto。
  followBottomRef: { current: (cause: 'press' | 'auto') => void }
  // 押した新しい分の頼み（Q-485・Q-487）。保つしくみ（keepView）の newerPress を、読み込みの世代ごとに立てて消す。
  newerPressRef: { current: NewerPress }
  // もう読めないという断りなら、その画面に替えて true（MessagePane が持つ）。
  showUnreadable: (err: ApiError) => boolean
  refreshNew: () => Promise<void>
  setJumpView: Dispatch<SetStateAction<JumpView | null>>
  settleJump: () => void
  // 途中を出している間に、自分が送った・取り消した（外側が、履歴のこの 1 件を覚える。Q-661）。
  onOwnSend: (() => void) | undefined
  goLatestRef: { current: (focusList: boolean) => Promise<void> }
  // 描いた一覧の状態（出す一覧がなくなったら、最新の読み直しもやめるため）。
  listStatus: ListState['status']
  mayTakeFocus: () => boolean
  focusListOrNext: () => void
}) {
  // 読めなかったことは、上の知らせの枠に出す（一覧の中に文を足すと、読んでいる所とボタンが動く。L-203 の K24・Q-1036）。
  const beginRead = useReadOperation()
  const loadOlder = useCallback(async () => {
    const current = stateRef.current
    // 最新を読み直している間は、始めない（返事が最新の一覧に混ざって、間が空くため。F-19）。
    if (
      current.status !== 'ready' ||
      !current.hasOlder ||
      flags.isPageLoading('older') ||
      flags.latestLoading
    ) {
      return
    }
    const gen = flags.beginPage('older')
    const op = beginRead(`older:${failureKey}`)
    const failed = (error: ApiError | null) => op.fail({ place: `${place} の`, head: '古いメッセージを読み込めませんでした。' }, error)
    const signal = abortRef.current?.signal
    try {
      // どこより古い分を読むか。ふつうは出ている一番古い行より前。
      // 出ている行が全部消されて 0 件になったとき（Q-526 ①）は、知っている一番新しい番号（syncedSeqRef）の次より前を読む。
      // その番号以下でいま出ていない行は、消されたか、まだ読んでいない古い分なので、古い分だけが返る（消された行は返らない）。
      const beforeSeq = current.messages.length > 0 ? current.messages[0].seq : syncedSeqRef.current + 1
      const result = await loadPage({ kind: 'before', seq: beforeSeq }, signal)
      if (signal?.aborted === true) {
        flags.endPage('older', gen, null)
        return
      }
      if (flags.generation !== gen) {
        // 待つ間に最新を読み直した。この返事は使わない（ボタンの見た目は、最新の読み直しが戻す）。
        return
      }
      if (result.ok) {
        op.ok()
        // 古い分は上に足される。会話の枠は column-reverse（起点が一番下）なので、見ている所は動かない（K0）。
        const { messages, hasOlder, parent } = result.data
        if (parent !== undefined) {
          takeParent(parent)
        }
        flags.endPage('older', gen, 'idle', { messages: (prev) => mergeKnown(prev, messages), hasOlder })
      } else {
        // 読めなかった。出ている分は消さず、ボタンを「もう一度試す」にする。
        flags.endPage('older', gen, 'error')
        failed(result.error)
      }
    } catch (err) {
      if (err instanceof FlagsMisuseError) {
        throw err
      }
      // 画面が消えてやめたときは、見た目を変えない。待つ間に最新を読み直していたら、endPage が何もしない。
      if (!isAbortError(err) && flags.generation === gen) {
        failed(null)
      }
      flags.endPage('older', gen, isAbortError(err) ? null : 'error')
    }
  }, [stateRef, flags, abortRef, loadPage, takeParent, mergeKnown, syncedSeqRef, beginRead, failureKey, place])

  // 読み足し・最新の読み直しが、通信ではなく、会話が読めなくなった理由で断られた。
  // 開いている会話のほかの読み込みと同じ出し方にする（F-11「読み込めなかったとき」。F-19）。
  // 戻り値は、その出し方に変えたか（変えなかったら、呼んだ側が「もう一度試す」を出す）。
  const showGoneIfSo = useCallback(
    (err: ApiError): boolean => {
      if (showUnreadable(err)) {
        return true
      }
      // ログインが切れた・人が変わった（C-11）：開いたときの読み込みが同じ理由で失敗したときと同じく、理由の文と「もう一度試す」。
      // 「通信を確かめて」とは出さない（通信のせいではないため）。ログインの確かめ直しは、呼び出しの共通の部分が始めている。
      // 「もう一度試す」は、移る先のまわりを読み直す（まだ at を外していないため）。
      if (err.kind === 'http' && (err.code === 'unauthenticated' || err.code === 'user_changed')) {
        flags.replaceList({ status: 'error', failure: loadFailureOf(err.code) })
        return true
      }
      return false
    },
    [flags, showUnreadable],
  )

  // ---- 新しい分の読み足し（途中を出している間。F-19「さらに新しいメッセージを読み込む」） ----
  const loadNewer = useCallback(async () => {
    const current = stateRef.current
    if (current.status !== 'ready' || !current.hasNewer || flags.isPageLoading('newer') || flags.latestLoading) {
      return
    }
    const gen = flags.beginPage('newer')
    const op = beginRead(`newer:${failureKey}`)
    const failed = (error: ApiError | null) => op.fail({ place: `${place} の`, head: '新しいメッセージを読み込めませんでした。' }, error)
    const signal = abortRef.current?.signal
    // 読み込みが実際に始まった時だけ、押した頼みを立てる（待ちを解き、見ている物を覚え直す）。
    const newerPress = newerPressRef.current
    newerPress.start(gen)
    try {
      const result = await loadPage({ kind: 'after', seq: syncedSeqRef.current }, signal)
      if (signal?.aborted === true) {
        flags.endPage('newer', gen, null)
        return
      }
      // 押したあとに人が動かし始めた（新しい入力に続いて自分のでない scroll）：返事は使わず、副作用も何も走らせない。
      // ボタンは押せる形に戻り、もう一度押すと同じ範囲を読み直す（抜けも二重もない。Q-487）。失敗の返事でも先にこれを見る。
      // ただし、待つ間に途中を出し終えた・世代が進んだ（「最新のメッセージへ」など）ときは、押せるボタンがもうないので
      // 知らせない（下の「使わない」の道へ。レビューの指摘 2）。
      if (flags.middle && flags.generation === gen && newerPress.dropped(gen)) {
        flags.endPage('newer', gen, 'idle')
        newerPress.announceDropped(flags.listGen)
        return
      }
      // 待っている間に、最新を読み直した（読み直しの最中もふくむ。もう途中ではない）。この返事は使わない。
      // 今は、途中でなくなる道ではいつも一覧ごと置き換わり、見た目も戻る。それでも、置き換えない道が
      // あとから増えたときに「読み込み中」のまま押せない、にならないよう、自分の分だけ戻しておく（番号が同じときだけ）。
      if (!flags.middle || flags.generation !== gen) {
        flags.endPage('newer', gen, 'idle')
        return
      }
      if (!result.ok) {
        if (showGoneIfSo(result.error)) {
          flags.endPage('newer', gen, null)
        } else {
          flags.endPage('newer', gen, 'error')
          failed(result.error)
        }
        return
      }
      op.ok()
      const { messages, hasNewer, parent, lastSeq } = result.data
      // 押す前からの慣性だけが続いている：押した操作の結果なので、待ちを解いて入れる（Q-471）。
      newerPress.beforeInsert()
      if (parent !== undefined) {
        takeParent(parent)
      }
      if (messages.length > 0) {
        syncedSeqRef.current = messages[messages.length - 1].seq
      }
      // 最初の未読が、読み足した分に出てきた。まわりを読んだときの「どこまで読んだか」で線を引く（Q-159）。
      const readSeq = flags.jumpReadSeq
      if (parentId === null && readSeq !== null && messages.some((m) => m.seq > readSeq && m.userId !== userId && !m.deleted)) {
        setUnreadLineAfter((prev) => prev ?? readSeq)
      }
      // 一番新しいところまで出たら、ここからは、ふつうの動き（届いた発言を足す・一番下にいれば既読）。
      const reached = !hasNewer || messages.length === 0
      flags.endPage('newer', gen, 'idle', { messages: (prev) => mergeKnown(prev, messages), hasNewer: !reached })
      if (reached) {
        // 新しいほうの端まで読み終えた（Q-153・L-138）。
        noteSeen('after', lastSeq)
        settleJump()
        // 途中の間に足さなかった知らせを読み落とさないよう、1 回取り直す（F-19）。
        void refreshNew()
      }
    } catch (err) {
      if (err instanceof FlagsMisuseError) {
        throw err
      }
      if (!isAbortError(err) && flags.generation === gen) {
        failed(null)
      }
      flags.endPage('newer', gen, isAbortError(err) ? null : 'error')
    } finally {
      // どの出口（入れた・捨てた・失敗・世代が進んだ・画面が消えた）でも、自分の世代の頼みを消す（N26）。
      newerPress.clear(gen)
    }
  }, [
    stateRef,
    flags,
    abortRef,
    newerPressRef,
    loadPage,
    syncedSeqRef,
    showGoneIfSo,
    takeParent,
    parentId,
    userId,
    setUnreadLineAfter,
    mergeKnown,
    noteSeen,
    settleJump,
    refreshNew,
    beginRead,
    failureKey,
    place,
  ])

  // ---- 最新のメッセージへ（途中を出している間。F-19「最新のメッセージへ」・Q-240） ----
  // ふつうに開いたときと同じく、新しい 50 件を読み直して一番下を出す。
  const [focusListSoon, setFocusListSoon] = useState(0)
  // 送れた・取り消した分が、まだ出ていないか。最新を読めるまで、失敗しても間を空けて自動で読み直す（Q-247。
  // 送った文は、薄いメッセージが消えて一覧にもまだ出ていない。送れなかったと思って打ち直し、同じ文が 2 つになるのを防ぐ）。
  const ownSendPendingRef = useRef(false)
  const onOwnSendRef = useRef(onOwnSend)
  useLayoutEffect(() => {
    onOwnSendRef.current = onOwnSend
  }, [onOwnSend])
  // 今の読みは、人が「最新のメッセージへ」を押したものか（つなぎ直しで捨てて読み直しても、押したもののまま。失敗したら下ろす）。
  const pressedRef = useRef(false)
  // 押したあとの、最初の読みか（「頼んだときのフォーカス」を覚えるのは、そのときだけ）。
  const pressStartRef = useRef(false)
  // 今の頼みの、失敗の知らせ（押した・送った 1 回ごとに 1 つ）。told：もう出した。
  // 送ったあとの聞き直しは何度も続くので、同じ頼みの失敗は 1 回だけ出す（出したり消したりしない・閉じた文を戻さない）。
  const latestOpRef = useRef<{ op: ReadOperation; told: boolean } | null>(null)
  // 最新を 1 回読む。いつ読むか（つなぎ直しで捨てる・聞き直し・片づけ）は、共通の部品が持つ（L-93・Q-658）。
  const readLatest = async (signal: AbortSignal): Promise<ReadOutcome> => {
    if (!flags.middle) {
      // 途中を出していない（読み足しで最新まで出た・出す一覧がなくなった）。もう要らない。
      flags.setLatest('idle')
      return 'ok'
    }
    if (!pressedRef.current && !ownSendPendingRef.current) {
      // だれも頼んでいない（途中を出しているだけ・押した読みが失敗したあと）。途中を読んでいる人を、勝手に最新へ移さない（Q-235）。
      return 'ok'
    }
    const start = pressStartRef.current
    pressStartRef.current = false
    flags.setLatest('loading')
    if (start || latestOpRef.current === null) {
      latestOpRef.current = { op: beginRead(`latest:${failureKey}`), told: false }
    }
    const asked = latestOpRef.current
    // これより前に頼んだ読み足し・古い分の返事は、もう使わない（番号で捨てる）。待っている印も下ろし、
    // 読めたらすぐ読みにいけるようにする（捨てる返事が遅いと、押しても何もしない、が長く続くため）。
    // 読み直しの最中は、古い分・読み足しは始まらない（上の latestLoading）。
    flags.newGeneration(pressedRef.current && !start)
    const fail = (retryable: boolean, error: ApiError | null): ReadOutcome => {
      flags.setLatest('error')
      if (!asked.told) {
        asked.told = true
        asked.op.fail({ place: `${place} の`, head: '最新のメッセージを読み込めませんでした。' }, error)
      }
      // 待つ間に捨てた読み足し・古い分のボタンを、押せる見た目に戻す。
      flags.releasePageButtons()
      pressedRef.current = false
      // 送れたあとの読み直しで、届かない・サーバーの中の失敗なら、間を空けてもう一度読む（聞き直しても変わらない断りは繰り返さない）。
      return ownSendPendingRef.current && retryable ? 'retry' : 'stop'
    }
    try {
      const result = await loadPage({ kind: 'latest' }, signal)
      if (signal.aborted) {
        // やめた読み。見た目は、次に始めた読みか、やめた側が決める。
        return 'stop'
      }
      if (!result.ok) {
        // 画面が替わった（ログイン切れ・見つからない・削除）ときも、ボタンを押せる見た目に戻す（また途中を出したときに残さない）。
        if (showGoneIfSo(result.error)) {
          // 印と見た目は、画面が替わったあとで戻す（下の「出す一覧がなくなった」）。
          return 'stop'
        }
        return fail(result.error.kind === 'network' || result.error.status >= 500, result.error)
      }
      asked.op.ok()
      // 自分で読み直して読めた時は、同じ頼みの失敗がもう出ている。ok は前の頼みの分しか消さないので、自分の分はここで消す。
      asked.op.revise(null)
      latestOpRef.current = null
      // 読み足しに失敗した文も、一覧ごと置きかわったので、もう当てはまらない。
      beginRead(`older:${failureKey}`)
      beginRead(`newer:${failureKey}`)
      const { messages, hasOlder, lastChange, parent, lastSeq, readSeq } = result.data
      const pressed = pressedRef.current
      pressedRef.current = false
      ownSendPendingRef.current = false
      syncedSeqRef.current = messages.length > 0 ? messages[messages.length - 1].seq : 0
      noteSeen('both', lastSeq)
      if (parentId === null) {
        if (readSeq !== null) {
          countsUnreadRef.current = true
          readUpToRef.current = Math.max(readUpToRef.current, readSeq)
          // 開いたときと同じく、この返事の「どこまで読んだか」で線を引き直す（F-19「ここから未読」の線）。
          const hasUnread = messages.some((m) => m.seq > readSeq && m.userId !== userId && !m.deleted)
          setUnreadLineAfter(hasUnread ? readSeq : null)
        }
      }
      if (lastChange !== null) {
        changeCursorRef.current = Math.max(changeCursorRef.current ?? 0, lastChange)
      }
      if (parent !== undefined) {
        takeParent(parent)
      }
      setJumpView(null)
      flags.setLatest('idle')
      flags.replaceList({
        status: 'ready',
        messages: applyKnownChanges(messages, knownRef.current),
        hasOlder,
        older: 'idle',
        hasNewer: false,
        newer: 'idle',
      })
      // 一覧を入れてから一番下へ（K4）。人が押した「最新のメッセージへ」は press（その場で）、自動は auto（動きが止まってから）。
      followBottomRef.current(pressed ? 'press' : 'auto')
      settleJump()
      if (pressed) {
        setFocusListSoon((n) => n + 1)
      }
      // 待つ間に届いた知らせ（新しい発言・編集・削除・つなぎ直し）・送れた発言は、この返事に入っていないことがある
      // （途中の間は、知らせを受けても新しい分を聞かない）。読めたら、いつも 1 回取り直す（F-19「読み込みの返事を待つ間」）。
      void refreshNew()
      return 'ok'
    } catch (err) {
      if (err instanceof FlagsMisuseError) {
        // 印の使いまちがい（開発中・テストだけ）。共通の部品に飲みこませず、見えるように投げる。
        queueMicrotask(() => {
          throw err
        })
        return 'stop'
      }
      if (signal.aborted || isAbortError(err)) {
        return 'stop'
      }
      return fail(true, null)
    }
  }
  const latestReader = useSpreadReader({ part: 'latest', max: PANE_SPREAD_MAX_MS, read: readLatest })
  // focusList が true なら人が押した「最新のメッセージへ」、false なら送れた・取り消したあとの自動の分。
  const goLatest = useCallback(
    async (focusList: boolean) => {
      if (!focusList) {
        if (!ownSendPendingRef.current) {
          // 新しい頼み（前に押して読めなかった分とは別に、失敗を知らせる）。
          latestOpRef.current = null
        }
        ownSendPendingRef.current = true
        // 次の読み込みは最新。離れて「戻る」・読み込み直した時も、途中に戻さない（Q-661）。
        flags.endJump()
        onOwnSendRef.current?.()
      }
      if (flags.latestLoading) {
        return
      }
      if (focusList) {
        pressedRef.current = true
        pressStartRef.current = true
        // 人が押したときは、待っている聞き直しをやめ、間隔を最初（2 秒）から数え直す。
        latestReader.cancel()
      }
      await latestReader.now()
    },
    [flags, latestReader],
  )
  // 出す一覧がなくなった（読めない・見つからない・削除・読み込み直し）。最新の読み直しも、待ちも読みもやめる
  // （読めない会話を、もう一度読みにいかない。次に一覧を出す時は、丸ごと読む）。
  // 送れた分がまだ出ていないまま「読めなかった」になっても、送れた時に「移る先」を消してある（goLatest）ので、次の読み込みは最新になる。
  useLayoutEffect(() => {
    if (listStatus !== 'ready') {
      latestReader.cancel()
      ownSendPendingRef.current = false
      pressedRef.current = false
      if (flags.latestPhase !== 'idle') {
        flags.setLatest('idle')
      }
    }
  }, [listStatus, latestReader, flags])
  // つながった・つなぎ直した：最新を読んでいる途中か、送れた分がまだ出ていなければ、読み直す（Q-658）。
  // 要るかどうかは readLatest の初めで決める（途中を出しているだけ・押して読めなかっただけの時は、読まずに終わる。Q-235）。
  const { subscribe } = useRealtime()
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === 'resync') {
          latestReader.soon(isReconnect(event))
        }
      }),
    [subscribe, latestReader],
  )
  useEffect(() => {
    goLatestRef.current = goLatest
  }, [goLatestRef, goLatest])
  // 読み直して画面を書き換えたあとに、メッセージの枠へフォーカスを移す（押したボタンは消えるため）。
  // 待つ間に人が入力欄などへ移っていたら、動かさない（mayTakeFocus）。
  // 頼みは 1 回だけ使う（外側が描き直して focusListOrNext が作り直されても、もう一度移さない）。
  const focusListUsedRef = useRef(0)
  useLayoutEffect(() => {
    if (focusListSoon === focusListUsedRef.current) {
      return
    }
    focusListUsedRef.current = focusListSoon
    if (mayTakeFocus()) {
      focusListOrNext()
    }
  }, [focusListSoon, mayTakeFocus, focusListOrNext])

  // 途中を出している間に、自分の送信が送れた・「取り消す」を押した。最新を読み直す。
  // もう読み直しの最中なら、二重に読まない（読めたあとに、いつも新しい分を取り直すので、送ったものも出る）。
  const latestAfterOwn = useCallback(() => {
    void goLatest(false)
  }, [goLatest])

  // 自分の送信が送れた・「取り消す」を押したあと（Q-240）。途中を出している間は、最新を読み直して見せる。
  // 開いたときの読み込みの最中なら、読めたあとに読み直す。ふつうのときは、今までどおり新しい分を取り直す。
  const afterOwnSend = useCallback(() => {
    onOwnSendRef.current?.()
    if (flags.middle) {
      latestAfterOwn()
      return
    }
    if (stateRef.current.status === 'error' && flags.jumpSeq !== null) {
      // まわりの読み込みが失敗している間に、送れた・取り消した。次の読み込み（「もう一度試す」・つながり直し）は最新にする
      // （届いていたかを確かめるため。途中のまわりを読み直すと、送った発言が見えず、打ち直して二重になる。F-19）。
      settleJump()
      return
    }
    if (stateRef.current.status === 'loading' && flags.jumpSeq !== null) {
      flags.wantLatestAfterLoad()
    }
    void refreshNew()
  }, [flags, stateRef, latestAfterOwn, refreshNew, settleJump])

  return { loadOlder, loadNewer, goLatest, latestAfterOwn, afterOwnSend }
}
