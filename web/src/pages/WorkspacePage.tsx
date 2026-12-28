import { focusAndReveal, focusNoScroll } from '../lib/focusFrame.ts'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LeftoverFiles } from '../components/LeftoverFiles.tsx'
import { LoadingSkeleton } from '../components/LoadingSkeleton.tsx'
import { FROM_WORKSPACE_STATE } from '../lib/fromWorkspace.ts'
import { clearWorkspaceGone, markWorkspaceGone } from '../lib/goneWorkspaces.ts'
import { useAwayDone } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import { focusDefaultScreenTop, useScreenTopFocus } from '../lib/screenTop.ts'
import { OnceLink } from '../components/OnceLink.tsx'
import { useFocusRescue } from '../lib/useFocusRescue.ts'
import { Slots } from '../components/Slots.tsx'
import type { MouseEvent, ReactNode, RefObject } from 'react'
import { Link, Navigate, useLocation, useMatch, useNavigate, useNavigationType, useParams, useSearchParams } from 'react-router'
import type { User } from '../api/auth.ts'
import { leaveChannel } from '../api/channels.ts'
import { isAbortError, type ApiError } from '../api/client.ts'
import type { Person } from '../api/dms.ts'
import { fetchMessages } from '../api/messages.ts'
import { fetchWorkspace, type Conversation, type DmItem, type DmPartner, type WorkspaceDetail } from '../api/workspaces.ts'
import { StartDmDialog } from '../dms/StartDmDialog.tsx'
import { requestComposerFocus } from '../lib/composerFocus.ts'
import { MembersDialog } from '../channels/MembersDialog.tsx'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { Avatar } from '../components/Avatar.tsx'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { PersonName } from '../components/PersonName.tsx'
import { useNameOf, usePerson, useSeedPeople } from '../lib/roster.tsx'
import { NotFound } from '../components/StatusPages.tsx'
import { actionErrorMessage } from '../lib/actionError.ts'
import {
  hasChannelNotice,
  hasLeftover,
  leftoverFileNames,
  leftoverText,
  readChannelNotices,
  readKnownChannels,
  writeChannelNotices,
  writeKnownChannels,
  type ChannelNotice,
  type KnownChannel,
} from '../lib/channelNotices.ts'
import { firstChar } from '../lib/firstChar.ts'
import { forgetWorkspace, readLastPlace, rememberPlace } from '../lib/lastPlace.ts'
import {
  collectLeftovers,
  knownWorkspaceName,
  rememberWorkspaceName,
  workspacesWithKnownChannels,
} from '../lib/leftDrafts.ts'
import { clearMessageDraft, readMessageDraft, threadPlacesOf, writeMessageDraft, type DraftPlace } from '../lib/messageDrafts.ts'
import { loadFailureMessage, loadFailureOf, USER_CHANGED_MESSAGE, type LoadFailure } from '../lib/messages.ts'
import { MessagePane } from '../messages/MessagePane.tsx'
import { channelReasonOf, DM_PARTNER_GONE_MESSAGE, NOT_FOUND_MESSAGE, NOT_JOINED_MESSAGE, OUTBOX_EVENT, type OutboxDetail } from '../messages/outbox.ts'
import { ThreadPane } from '../messages/ThreadPane.tsx'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { useLiveLocation } from '../lib/liveLocation.ts'
import { currentEntry, useStepBack } from '../lib/stepBack.ts'
import { carryOpened, NO_JUMP, opensMiddle, trackJump, type JumpLocationState, type JumpName, type JumpTrack, type Settled } from '../lib/jumpTrack.ts'
import { nextOpenOrder, noteJumpSent, noteOpenOrder } from '../lib/sentJumps.ts'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { countLabel, useUnread, workspaceSummary } from '../unread/context.ts'
import { BackToList } from '../components/BackToList.tsx'
import { carryFromList, useNarrowScreen, useThreadAlone } from '../lib/narrow.ts'
import { otherWorkspaceSummary, summarySuffix } from '../workspaces/badges.ts'
import { WorkspaceSwitcher } from '../workspaces/WorkspaceSwitcher.tsx'
import { useWorkspaces } from '../workspaces/context.ts'
import { LeftDraftsNotice, LeftWorkspaceView } from '../workspaces/LeftWorkspace.tsx'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'
import { parseSearchConditions } from '../search/searchConditions.ts'
import { SearchEntry } from '../search/SearchEntry.tsx'
import { SearchPane } from '../search/SearchPane.tsx'

// URL の中の番号を読む。1 以上の数字を、普通の書き方で書いたものだけを受け付ける（サーバーと同じ決まり）。
// 「03」「+3」「3.5」「abc」は、番号として扱わない。
function parseId(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d{0,14}$/.test(raw)) {
    return null
  }
  return Number(raw)
}

// ---- 検索の結果から移る場所（F-19「途中を出している会話の列」・Q-239） ----
// 本流は ?at=通し番号、スレッドの返信は ?thread=親&thread_at=返信の通し番号。
// 受け付けるのは、0 で始まらない数字だけで 16 けたまで（17 けた以上・前後の空白・全角の数字・同じ名前が 2 つは、形が違う）。
const JUMP_PATTERN = /^[1-9][0-9]{0,15}$/
function parseJumpParam(params: URLSearchParams, name: string): number | null | 'invalid' {
  const all = params.getAll(name)
  if (all.length === 0) {
    return null
  }
  if (all.length !== 1 || !JUMP_PATTERN.test(all[0])) {
    return 'invalid'
  }
  // 画面は番号を数として扱うので、正しく扱える大きさ（9007199254740991）を超えると丸まり、黙って別の番号になる。
  // その大きさまでだけを受け付ける（16 けたでも、それより大きいものは形が違うものと同じ扱い。Q-245）。
  const value = Number(all[0])
  return Number.isSafeInteger(value) ? value : 'invalid'
}

// スレッドを開いたときに履歴に足した 1 件の印（location.state の threadPushed。Q-295）。
// 読み込み直しても履歴の 1 件ごとに残るので、「閉じる」が 1 つ戻ってよいかを、読み込み直したあとも見分けられる。
function threadPushedHere(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { threadPushed?: unknown }).threadPushed === true
}

// 一覧をまだ読んでいない・読めなかったときに、検索の画面へ渡す空の一覧（描くたびに新しい空の配列を作らない）。
const NO_CHANNELS: Conversation[] = []
const NO_DMS: DmItem[] = []


// S-05 メインの画面（ワークスペースの列・一覧の列・会話の列）。
// 場所は /w/（ワークスペースの番号）か、/w/（ワークスペースの番号）/c/（会話の番号）。
export function WorkspacePage({ user }: { user: User }) {
  const params = useParams()
  const workspaceId = parseId(params.workspaceId)
  const hasConversation = params.conversationId !== undefined
  const conversationId = parseId(params.conversationId)
  // 検索の結果（S-06。/w/3/search）を開いているか。
  const searching = useMatch('/w/:workspaceId/search') !== null
  // スマホの幅では、ワークスペースの列を出さない（切り替えは一覧の上の名前のボタンから。画面設計書 4.3）。
  const narrow = useNarrowScreen()

  // ---- ワークスペースが替わって、中が作り直されたときのフォーカス ----
  // 中（WorkspaceView）は、ワークスペースの番号が変わると作り直される。そのとき、フォーカスが中にあった
  // （退出の画面の見出し・スマホの幅の名前のボタンの一覧の行・ほかのワークスペースの通知を押す前にいた所、など）と、
  // フォーカスのあったものごと消えて、行き場をなくす。左はしの列で切り替えたときは、列は作り直さないので、押した印に残る。
  // 行き場をなくしたときだけ、新しい中が画面を出したら、その画面の見出しへ移す（中が、この印を読んで移す）。
  const lastFocusRef = useRef<Element | null>(null)
  // 聞き始めるのは、画面を出すのと同じ瞬間（useLayoutEffect）。useEffect だと、出た直後に入ったフォーカスを聞き逃す（Q-296 の直しで見つけた）。
  useLayoutEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Element) {
        lastFocusRef.current = event.target
      }
    }
    // 外を押して閉じる処理ではない：フォーカスの入った所を覚えるだけ（閉じる部品はない）
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])
  const focusAfterSwitchRef = useRef(false)
  const switchedFromRef = useRef(workspaceId)
  // 中の layout effect（作り直した直後の 1 回目）より後に動く（親の effect は子の後）。中が画面を出すのは、
  // 読み込みが終わってからなので、印はそのときまでに付いている。
  useLayoutEffect(() => {
    if (switchedFromRef.current === workspaceId) {
      return
    }
    switchedFromRef.current = workspaceId
    const active = document.activeElement
    const last = lastFocusRef.current
    focusAfterSwitchRef.current = (active === null || active === document.body) && last !== null && !last.isConnected
  }, [workspaceId])

  // 番号の形が違う場所は、サーバーに聞くまでもなく「見つかりません」。
  if (workspaceId === null) {
    return <NotFound />
  }
  // 会話の番号の形だけが違う：ない番号の会話と同じく、PC の幅ではワークスペースの列を出す（画面設計書 1 章・4.8 表 1）。
  if (hasConversation && conversationId === null) {
    return (
      <div className="ws-layout">
        {!narrow && <WorkspaceRail currentId={workspaceId} />}
        <NotFound />
      </div>
    )
  }
  // 中（WorkspaceView）には key にワークスペースの番号を渡して、切り替えたら中の状態を作り直す
  // （前のワークスペースのチャンネルの一覧を、次のワークスペースの名前の下に出さないため）。
  // 左はしのワークスペースの列は、作り直しの外に置く。中といっしょに作り直すと、切り替えるために押した印が
  // 消えて、フォーカスの行き場がなくなる（Q-71 の見張りで見つかった）。
  // 中が「見つかりません」を出している間も、PC の幅では左はしの列を出す（4.8 表 1「PC の形（ワークスペースの列を出す）」。
  // 列から、ほかのワークスペースへ移れるようにする）。
  // 列と中は、決まった名前（key）で見分ける（列を出さない間も、中を作り直さない。Q-296）。
  return (
    <div className="ws-layout">
      <Slots>
        <Fragment key="rail">{!narrow && <WorkspaceRail currentId={workspaceId} />}</Fragment>
        <WorkspaceView
          key={workspaceId}
          user={user}
          workspaceId={workspaceId}
          conversationId={conversationId}
          searching={searching}
          focusAfterSwitchRef={focusAfterSwitchRef}
        />
      </Slots>
    </div>
  )
}

// ワークスペース 1 つの読み込みの状態。
// notFound（ない・メンバーでない）と error（聞けなかった）は分ける。
// 聞けなかっただけの人に「見つかりません」と出すと、やめさせられたと思ってしまう。
type DetailState =
  | { status: 'loading' }
  | { status: 'ready'; detail: WorkspaceDetail }
  | { status: 'notFound' }
  // 自分がキックされた（kicked）・ほかのタブでやめた（left）ワークスペース（Q-85）。退出の画面を出す。
  // name・known は、切り替えた瞬間に写した、画面が知っていた名前と、見たことのあるチャンネル（書きかけを拾うため）。
  | { status: 'gone'; reason: 'kicked' | 'left'; name: string | null; known: ReadonlyMap<number, KnownChannel> }
  // failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。出す文を変える。
  | { status: 'error'; failure?: LoadFailure }

// URL の会話が、チャンネルの一覧にないときに、サーバーに確かめた結果。
//   deleted：削除されたチャンネル（Q-33）。notFound：ない・読めない。error：確かめられなかった。
// dm：一覧の列にはまだないが、読める DM（相手が始めた空の DM を URL で開いた。Q-127）。partner は、読む返事で届いた相手。
type Probe =
  | { id: number; status: 'deleted' | 'notFound' | 'error'; failure?: LoadFailure }
  | { id: number; status: 'dm'; partner: DmPartner }

// 鍵の印（プライベートチャンネル）。読み上げる道具には「プライベート」と読ませる。
function Lock() {
  return (
    <span className="lock" role="img" aria-label="プライベート">
      🔒
    </span>
  )
}

// DM の一覧で、ids の DM を、並んだ順に 1 つずつ先頭へ動かす（あとのものほど新しいので、最後のものが先頭になる）。
// 一覧にない番号は飛ばす。何も変わらなければ、同じ配列を返す（描き直さないため）。
function moveDmsToFront(dms: DmItem[], ids: number[]): DmItem[] {
  let out = dms
  for (const id of ids) {
    const at = out.findIndex((d) => d.id === id)
    const item = at > 0 ? out[at] : undefined
    if (item !== undefined) {
      out = [item, ...out.slice(0, at), ...out.slice(at + 1)]
    }
  }
  return out
}

function WorkspaceView({
  user,
  workspaceId,
  conversationId,
  searching,
  focusAfterSwitchRef,
}: {
  user: User
  workspaceId: number
  conversationId: number | null
  // 検索の結果（S-06）を、会話の列の場所に出すか。
  searching: boolean
  // 外側が付ける印：ワークスペースが替わって作り直されたとき、フォーカスが行き場をなくした。画面を出したら見出しへ移す。
  focusAfterSwitchRef: { current: boolean }
}) {
  const navigate = useNavigate()
  const { state: list, refresh, reload: reloadList } = useWorkspaces()
  // このワークスペースの未読（F-41）。まだ読めていないときは undefined（何も出さない）。
  const { state: unreadState } = useUnread()
  const unreadHere = unreadState.status === 'ready' ? unreadState.byWorkspace.get(workspaceId) : undefined
  const [state, setState] = useState<DetailState>({ status: 'loading' })
  // 読めた回数。読めるたびに 1 増える（一覧にない会話を、読み直しのあとに確かめ直すために使う）。
  const [stamp, setStamp] = useState(0)

  // あとから動く処理（読み直しの失敗）から、今の状態を読むための写し。
  const stateRef = useRef(state)
  useLayoutEffect(() => {
    stateRef.current = state
  }, [state])

  // ---- ワークスペースと、チャンネルの一覧の読み込み ----
  //
  // 開いたとき・「もう一度試す」のほかに、次のときにも、後ろで読み直す（F-22・Q-56）。
  //   - すぐ届く知らせ（channels：作った・削除した・入った・抜けた・招待した）が届いた
  //   - 線がつながった・つなぎ直した（resync：切れていた間の分）
  //   - このタブに戻ってきた（知らせが届かなかったときのための、二重の守り）
  //   - 会話の列が、「チャンネルの様子が違う」と気づいた（削除されていた・入っていなかった）
  // いつ読むか（知らせではずらす・1 本ずつ・失敗の聞き直し・片づけ）は、共通の部品（lib/spreadReader.ts）が持つ。
  // この画面を今読めているか。聞き直すのは、読めているものが古いまま残るときだけ
  // （state の写しは、画面に出るまで少し遅れるので、答えを当てるのと同じ瞬間に変わる印で見る）。
  const loadedRef = useRef(false)
  // 一覧を読めたときに、画面に出す前にやること（下の「入り直したチャンネルの片づけ」）。
  const beforeShowRef = useRef<(detail: WorkspaceDetail) => void>(() => {})
  // 今の読み直しを出したあとに、新しいメッセージの知らせが届いた DM（届いた順）。答えが届いたら、この順に先頭へ動かす（Q-135）。
  const movedDmsRef = useRef<number[]>([])

  const read = (signal: AbortSignal): Promise<ReadOutcome> => {
    // 新しく聞く。ここより前に届いた知らせの分は、これから聞く答えに入っている。
    movedDmsRef.current = []

    // 読めなかった。前に読めた一覧があれば、それを出し続ける（通信が少し切れただけで、画面を消さない）。
    // そのときは、間を空けて、もう一度聞く（知らせを受けたのに、一覧が古いまま、を残さない）。
    // まだ 1 回も読めていないときは、「読めなかった」と出す（そこからは「もう一度試す」と、つながった知らせで読み直す）。
    const failed = (failure: LoadFailure | undefined, retryable: boolean): ReadOutcome => {
      // 退出の画面も、読み直しの失敗で消さない（タブに戻ったときの読み直しが届かなかっただけで、書きかけの枠を隠さない）。
      setState((prev) => (prev.status === 'ready' || prev.status === 'gone' ? prev : { status: 'error', failure }))
      return loadedRef.current && retryable ? 'retry' : 'stop'
    }

    return fetchWorkspace(workspaceId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          loadedRef.current = true
          // 聞いている間に知らせが届いた DM は、答えより新しいメッセージを持っている（知らせは確定のあとに届く）。先頭へ動かす。
          const moved = moveDmsToFront(result.data.dms, movedDmsRef.current)
          movedDmsRef.current = []
          const detail = moved === result.data.dms ? result.data : { ...result.data, dms: moved }
          beforeShowRef.current(detail)
          // まだメンバー：退出の印があれば外す（入り直した。ファイルを選ぶ窓の遅れた答えを、また受ける。Q-329）。
          clearWorkspaceGone(user.id, workspaceId)
          setState({ status: 'ready', detail })
          setStamp((n) => n + 1)
          return 'ok'
        }
        if (result.error.kind === 'http' && result.error.code === 'not_found') {
          loadedRef.current = false
          setState({ status: 'notFound' })
          // 開けなかった。左の一覧や覚えた場所に、このワークスペースが残っているかもしれない
          // （開いたままの間に、やめた・キックされた）。残したままだと、「最初の画面へ」を押しても
          // 同じ開けない場所へ送られ、抜け出せない。覚えた場所から消し、一覧を読み直す。
          forgetWorkspace(user.id, workspaceId)
          reloadList()
          return 'stop'
        }
        if (result.error.kind === 'http' && (result.error.code === 'kicked' || result.error.code === 'left')) {
          // 自分がキックされた・やめた（Q-85）。退出の画面に変える。覚えた場所から消し、左の一覧を読み直すのは、上と同じ理由。
          // 左の一覧は「読み込んでいます」にしない（後ろで読み直す。退出の画面の「〇〇へ移る」を、読めるまで消さないため）。
          const prev = stateRef.current
          loadedRef.current = false
          // 外された印（あとから閉じたファイルを選ぶ窓の答えを、このワークスペースの書きかけに入れない。Q-329・L-19）。
          markWorkspaceGone(user.id, workspaceId)
          setState({
            status: 'gone',
            reason: result.error.code,
            // 前に読めていれば、その名前。なければ、タブに覚えた名前（読み込み直したあと）。
            name:
              prev.status === 'ready'
                ? prev.detail.workspace.name
                : prev.status === 'gone'
                  ? prev.name
                  : knownWorkspaceName(user.id, workspaceId),
            known: new Map(knownRef.current),
          })
          forgetWorkspace(user.id, workspaceId)
          refresh()
          return 'stop'
        }
        // 届かない・サーバーの中の失敗・ログインが切れていた（このときは、外側がログインの画面に移す）。
        // 人が変わっていた（C-11）ときは、外側が新しい人の画面に作り直す。作り直されなかったときのために、理由を分けて持つ。
        const err = result.error
        return failed(loadFailureOf(err.kind === 'http' ? err.code : undefined), err.kind === 'network' || err.status >= 500)
      })
      .catch((err: unknown): ReadOutcome => (signal.aborted || isAbortError(err) ? 'stop' : failed(undefined, true)))
  }
  const reader = useSpreadReader({ part: 'workspace', read })
  // 待たずに今読む（最初の 1 回・タブに戻った・自分の操作のあと・もう一度試す）。前の読みは捨てる。
  // 返すのは、読み直しが 1 回終わったら（失敗でも）解ける約束。途中で新しい読み直しに替わったら、そちらの終わりまで待つ
  // （検索の画面が「まだメンバーか」を、読み直しの結果を見てから決めるため）。
  const load = useCallback((): Promise<void> => reader.now(), [reader])

  // 最初に 1 回読む。
  useEffect(() => {
    void load()
  }, [load])

  // 「もう一度試す」を押して、読み込んでいる最中か。
  // この間は、同じボタンのまま名前を「読み込んでいます…」に変える（ボタンを消すと、押した人のフォーカスの行き場がなくなる。
  // 古いメッセージを読むボタンと同じ決まり。機能定義書の F-11「押したものが消えるとき」）。
  const [retrying, setRetrying] = useState(false)
  // 同じことを、画面の書き換えを待たずに見る写し（すばやい 2 回押しの 2 回目は、まだ retrying が false のまま届く。S-05・Q-305）。
  const retryingRef = useRef(false)
  useEffect(() => {
    if (!retrying) {
      retryingRef.current = false
    }
  }, [retrying])
  // 読めたときにフォーカスを移す先（ワークスペースの名前の見出し）。
  const workspaceHeadingRef = useRef<HTMLHeadingElement>(null)

  function retry() {
    if (retrying || retryingRef.current) {
      return
    }
    retryingRef.current = true
    setRetrying(true)
    setState({ status: 'loading' })
    // 読めるまでは「読めなかった」を出す（自分からは聞き直さない）。
    loadedRef.current = false
    void load()
  }

  // 「もう一度試す」の結果が出たら：読めたときは、ボタンが消えるので、フォーカスをワークスペースの名前へ移す。
  // 読めなかったときは、同じボタンが「もう一度試す」に戻るので、フォーカスはそのまま。
  useEffect(() => {
    if (!retrying || state.status === 'loading') {
      return
    }
    if (state.status === 'ready') {
      const heading = workspaceHeadingRef.current
      // 会話のない場所（/w/3）では、読めた直後に会話の場所へ移るので、見出しはまだない。出てから移す
      // （場所が変わると conversationId が変わり、ここがもう一度動く）。
      if (heading === null) {
        return
      }
      // 押したボタンが消えて行き先がない（body）か、まだ知らせの枠の中にいるときだけ移す。
      // 読めるまでの間に、自分で検索の入力などへ移っていたら、そこから動かさない（打っている途中のフォーカスを取らない）。
      const active = document.activeElement
      if (active === null || active === document.body || active.closest('.ws-notice') !== null) {
        // スマホの幅の会話・スレッドの画面では、名前の見出しは隠れた一覧の列の中にあり、フォーカスが入らない
        // （本物のブラウザは隠れた所に移さず、行き場をなくす）。そのときは、今出ている画面の見出しへ（画面設計書 4.1）。
        if (heading.closest('[hidden]') === null) {
          focusNoScroll(heading)
        } else {
          focusScreenTop()
        }
      }
    }
    setRetrying(false)
  }, [retrying, state.status, conversationId])

  // すぐ届く知らせ。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      // members：キックされた・やめた・オーナーが変わった（Q-84）。読み直すと、退出の画面・設定の入り口・人数が今の様子になる。
      if (
        event.type === 'resync' ||
        ((event.type === 'channels' || event.type === 'members') && event.workspaceId === workspaceId)
      ) {
        // 大ぜいに同時に届くので、ずらして読む（L-70）。
        reader.soon(isReconnect(event))
        return
      }
      // message：DM に新しいメッセージが届いた（自分が送ったもの・ほかのタブで送ったものも）。
      // DM の一覧は「最後のメッセージが新しい順」（F-12・Q-129）なので、その DM を先頭へ動かす。
      // 一覧を読み直さずに、手元で並べ替える（1 通ごとに通信を増やさない）。
      // 一覧にない会話（チャンネル・まだ一覧にない DM）は、ここでは何もしない
      // （DM の最初のメッセージは、サーバーが channels の知らせも送るので、上の読み直しで一覧に出る）。
      if (event.type === 'message' && event.workspaceId === workspaceId) {
        // 一覧の読み直しが、出ている途中だった。その答えは、このメッセージより前の様子かもしれず、
        // そのまま出すと、ここで並べ替えた順を古い順に戻してしまう。届いた順に覚えておき、答えにも当てる（read の中）。
        // 出し直しはしない（知らせが続くと、出し直しが続いて、答えがいつまでも届かないため）。
        if (reader.busy) {
          movedDmsRef.current.push(event.conversationId)
        }
        setState((prev) => {
          if (prev.status !== 'ready') {
            return prev
          }
          const dms = moveDmsToFront(prev.detail.dms, [event.conversationId])
          // 一覧にない・もう先頭：同じものが返るので、描き直さない。
          return dms === prev.detail.dms ? prev : { ...prev, detail: { ...prev.detail, dms } }
        })
      }
    })
  }, [subscribe, workspaceId, reader])

  // このタブに戻ってきたとき。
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

  // 開けたワークスペースが、左の一覧に入っていないとき（ほかのタブで作った・入ったばかり）は、一覧を読み直す。
  // 読み直すのは、この画面を開いている間に 1 回だけ（読み直しても入っていないときに、聞き続けないように）。
  const refreshedRef = useRef(false)
  const missingFromList =
    state.status === 'ready' && list.status === 'ready' && !list.workspaces.some((w) => w.id === workspaceId)
  useEffect(() => {
    if (missingFromList && !refreshedRef.current) {
      refreshedRef.current = true
      refresh()
    }
  }, [missingFromList, refresh])

  const detail = state.status === 'ready' ? state.detail : null
  // 中を開けるチャンネル（入っているものと、入っていないパブリック）。
  // オーナーに届く「入っていないプライベート」は、名前しか見えないので、ここには入れない（設定の画面にだけ出す）。
  const visible = useMemo(
    () => (detail === null ? [] : detail.conversations.filter((c) => c.joined || !c.isPrivate)),
    [detail],
  )
  // 今開いている会話（読み込めていて、URL の会話が、開けるチャンネルの中にあるとき）。
  const conversation = conversationId !== null ? (visible.find((c) => c.id === conversationId) ?? null) : null
  // 一覧の列に出す DM（F-12）。チャンネルとは別に届く。
  const dms = useMemo(() => detail?.dms ?? [], [detail])
  // DM の相手の名前は、名簿の今の表示名で出す（F-03「反映」）。
  const dmPartners = useMemo(() => dms.map((d) => d.partner), [dms])
  useSeedPeople(dmPartners)
  const nameOf = useNameOf()
  // 今開いている DM（URL の会話が、一覧の DM の中にあるとき）。一覧にない DM は、下の確かめ（probe）で分かる。
  const listedDm = conversationId !== null ? (dms.find((d) => d.id === conversationId) ?? null) : null
  // 全員のチャンネル（必ず入っている）。
  const general = visible.find((c) => c.isGeneral) ?? null
  // URL の会話が、開けるチャンネルの中にない。サーバーに確かめる（下）。
  const missingId =
    detail !== null && conversationId !== null && conversation === null && listedDm === null ? conversationId : null

  // この画面で見たことのあるチャンネル（番号 → 名前など）。一覧から消えたあとに、名前を出すために覚える
  // （サーバーは、削除されたチャンネルの名前を返さない。Q-61）。
  // タブの中にも覚える（読み込み直したあとでも、書きかけの残っているチャンネルを見つけられるように。下の「見回り」）。
  const [initialKnown] = useState(() => readKnownChannels(user.id, workspaceId))
  const knownRef = useRef(initialKnown)
  // 最後に、会話の列に出していた会話の番号（「開いていたチャンネルが消えた」のか、「あとから開いた」のかを分ける）。
  const shownRef = useRef<number | null>(null)
  const generalIdRef = useRef<number | null>(null)
  // DM の相手の今の名前（名簿から。F-03「反映」）。名前が変わったら覚え直すよう、文字にして見比べる。
  const dmNamesKey = JSON.stringify(dms.map((d) => [d.id, nameOf(d.partner.id, d.partner.displayName)]))
  useEffect(() => {
    if (detail !== null) {
      for (const c of visible) {
        knownRef.current.set(c.id, { name: c.name, isPrivate: c.isPrivate, joined: c.joined })
      }
      // DM も覚える（キックされたあとの退出の画面で、DM の書きかけを「〇〇さんとの DM」として出すため。F-12）。
      for (const [id, name] of JSON.parse(dmNamesKey) as [number, string][]) {
        knownRef.current.set(id, { name, isPrivate: true, joined: true, dm: true })
      }
      writeKnownChannels(user.id, workspaceId, knownRef.current)
    }
    generalIdRef.current = general?.id ?? null
    if (conversation !== null) {
      shownRef.current = conversation.id
    }
  }, [detail, visible, dmNamesKey, general, conversation, user.id, workspaceId])

  // ワークスペースの名前を覚える。キックされたあと（サーバーは名前を返さない）に、退出の画面・知らせの枠で名前を出すため。
  const detailName = detail?.workspace.name ?? null
  useEffect(() => {
    if (detailName !== null) {
      rememberWorkspaceName(user.id, workspaceId, detailName)
    }
  }, [detailName, user.id, workspaceId])

  // ---- もう入っていないワークスペースの書きかけ（Q-88） ----
  // ほかのワークスペースでキックされた・やめたあと、退出の画面を見ないまま、ここに来たとき。
  // このタブでチャンネルを見たことがあり、書きかけが残っていて、左の一覧にないワークスペースを、サーバーに確かめる。
  // 「入っていない」と確かめられたものだけを、知らせの枠に出す（一覧が古いだけのときに、書きかけを捨てさせない）。
  const [leftDrafts, setLeftDrafts] = useState<number[]>([])
  const listIds = list.status === 'ready' ? list.workspaces.map((w) => w.id).join(',') : null
  // 一覧を読めるたびに変わる番号。顔ぶれが同じでも見回る（聞けなかった・返事が来なかった分を、次に読めたときに聞き直す。L-93）。
  const listLoadId = list.status === 'ready' ? list.loadId : null
  // 左の一覧にまた出てきた（入り直した）ワークスペースの枠は、出さない。出したままにすると、
  // 「もう入っていない」と違う文を出し続ける（「閉じる」でも、捨てる前に確かめ直す。LeftDraftsNotice）。
  const shownLeftDrafts =
    list.status === 'ready' ? leftDrafts.filter((id) => !list.workspaces.some((w) => w.id === id)) : leftDrafts
  // いつ確かめるか（1 本ずつ・つなぎ直しで捨てる・聞き直し・片づけ）は、共通の部品が持つ（L-93）。
  const leftReader = useSpreadReader({
    part: 'left-drafts',
    read: async (signal): Promise<ReadOutcome> => {
      if (listIds === null) {
        return 'ok'
      }
      const inList = new Set(listIds.split(',').filter((s) => s !== '').map(Number))
      const ids = workspacesWithKnownChannels(user.id).filter(
        (id) => id !== workspaceId && !inList.has(id) && collectLeftovers(user.id, id).length > 0,
      )
      const outcomes = await Promise.all(
        ids.map(async (id): Promise<ReadOutcome> => {
          const result = await fetchWorkspace(id, signal).catch(() => null)
          if (signal.aborted) {
            return 'stop'
          }
          if (result === null) {
            return 'retry'
          }
          if (result.ok) {
            // 読めた（左の一覧が古いだけ）。次に一覧を読めたときに、また確かめる。
            return 'ok'
          }
          const { error } = result
          if (error.kind === 'http' && (error.code === 'kicked' || error.code === 'left' || error.code === 'not_found')) {
            setLeftDrafts((prev) => (prev.includes(id) ? prev : [...prev, id]))
            return 'ok'
          }
          return rereadOutcome(true, error)
        }),
      )
      return outcomes.includes('retry') ? 'retry' : 'ok'
    },
  })
  // 一覧の顔ぶれ・開いているワークスペースが替わったら今、同じ顔ぶれで読めただけならずらして確かめる
  // （続けて読めても、確かめている途中のものはやめない）。
  const leftKey = listIds === null ? null : `${workspaceId}/${listIds}`
  const leftKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (leftKey === null) {
      return
    }
    if (leftKeyRef.current === leftKey) {
      leftReader.soon()
      return
    }
    leftKeyRef.current = leftKey
    void leftReader.now()
  }, [leftKey, listLoadId, leftReader])

  // 開けた場所を覚える。次にログインしたとき・このワークスペースに切り替えたときに、ここへ戻す（F-02）。
  const openConversationId = conversation?.id ?? listedDm?.id ?? null
  useEffect(() => {
    if (openConversationId !== null) {
      rememberPlace(user.id, workspaceId, openConversationId)
    }
  }, [user.id, workspaceId, openConversationId])

  // ---- 会話の列の上の知らせ（「#〇〇 は削除されました」「#〇〇 から抜けました」） ----
  // 「閉じる」を押すまで、出したままにする。読み込み直しても出るように、タブの中にも覚える
  // （もう開けないチャンネルの書きかけの文は、この知らせの中にだけ出る。Q-65）。
  const [notices, setNotices] = useState<ChannelNotice[]>(() => readChannelNotices(user.id, workspaceId))
  // 返事を待つ間に画面ごと移ったあと（会話の列・見出しが作り直された・もうない）に届いた失敗（U-02・Q-333。黙って捨てない）。
  // 「チャンネルから抜けられなかった」「メッセージを削除できなかった」。key は「何の・どれの」（同じものの 2 回目は、その場で差しかえる）。
  // 出す先は、どの画面にも 1 つある共通の枠（画面設計書 4.8「離れたあとの知らせの枠」。Q-338）。
  // 別のワークスペース・設定・自分の画面へ移っても、枠は付いてくる。
  // 削除の失敗を、どの会話のものか分かる文にして出す。place は「#〇〇」か「〇〇さんとの DM」（F-12）。
  // reason は、サーバーの理由か「少ししてから、もう一度試してください。」（MessagePane が決める）。
  const failAway = useAwayFailure()
  const deleteFailedAway = useCallback(
    (conversationId: number, place: string) => (messageId: number, error: ApiError | null) => {
      // 見分けはメッセージごと（同じ会話で 2 つ失敗しても、先の理由を差しかえて消さない）。
      // 同じメッセージの失敗がもう出ていたら、その知らせの文だけを差しかえる。
      failAway(`delete:${conversationId}:${messageId}`, `${place} のメッセージを削除できませんでした。`, error)
    },
    [failAway],
  )
  // あとから動く処理（下の「見回り」）から、今出ている知らせを読むための写し。
  const noticesRef = useRef(notices)
  const updateNotices = useCallback(
    (change: (prev: ChannelNotice[]) => ChannelNotice[]) => {
      const next = change(noticesRef.current)
      if (next === noticesRef.current) {
        return
      }
      noticesRef.current = next
      writeChannelNotices(user.id, workspaceId, next)
      setNotices(next)
    },
    [user.id, workspaceId],
  )
  const addNotice = useCallback(
    (notice: ChannelNotice) => updateNotices((prev) => (hasChannelNotice(prev, notice) ? prev : [...prev, notice])),
    [updateNotices],
  )

  // つなぎ直した：確かめている途中なら、捨てて聞き直す（返事がもう来ないことがある）。途中でなければ、一覧を読めたときに確かめる。
  const { subscribe: subscribeLeft } = useRealtime()
  useEffect(
    () =>
      subscribeLeft((event) => {
        if (event.type === 'resync' && isReconnect(event) && leftReader.busy) {
          leftReader.soon(true)
        }
      }),
    [subscribeLeft, leftReader],
  )

  // ---- フォーカスの行き先 ----
  // 会話の名前（見出し）。会話を開いているときだけある。
  const mainHeadingRef = useRef<HTMLHeadingElement>(null)
  // 会話の列そのもの。見出しがないとき（読み込み中・削除された場所・確かめの失敗）の行き先。
  const mainRef = useRef<HTMLElement>(null)
  // 画面を書き直したあとに、フォーカスを移したい知らせ（種類:番号）。
  // 開いていたチャンネルが消えて全員のチャンネルへ移るとき、フォーカスのあった入力欄・ボタンは、会話の列ごと作り直されて消える。
  // 行き場をなくさないように、移ったあと、その知らせの文へ移す（読み上げる道具が、何が起きたかを読む）。
  const focusNoticeRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    const key = focusNoticeRef.current
    if (key === null) {
      return
    }
    // 知らせの枠は、今出ている画面の一番上にある（並べている時は会話の列。スレッドだけの時はスレッド、スマホの幅では一覧のこともある。画面設計書 4.4）。
    // 隠れている所の枠は探さない。
    const target = [...document.querySelectorAll<HTMLElement>(`[data-notice="${key}"]`)].find((el) => el.closest('[hidden]') === null)
    if (target !== undefined) {
      focusNoticeRef.current = null
      // 移すのは、フォーカスが行き場をなくしたとき（消えた会話の列の中にあった・隠れた所にあった）か、
      // 枠と同じ画面（会話の列・スレッドの列）の中にあるときだけ。左の一覧など、ほかの所を触っている最中には、奪わない。
      const active = document.activeElement
      const screen = target.closest('.ws-main, .ws-thread, .ws-list')
      if (
        active === null ||
        active === document.body ||
        active.closest('[hidden]') !== null ||
        mainRef.current?.contains(active) === true ||
        screen?.contains(active) === true
      ) {
        focusNoScroll(target)
      }
    } else if (stateRef.current.status === 'ready') {
      // 画面は出ているのに、その知らせがない（もう閉じられた）。印を残さない
      // （残すと、ずっとあとに同じ知らせが出たとき、触っている最中のフォーカスを奪う）。
      focusNoticeRef.current = null
    }
  })

  // ---- 入り直したチャンネルの片づけ ----
  // 一覧を読めたとき、画面に出す前に動かす（会話の列が、古い理由を読んで出す前に片づける）。
  // 「入っている」で届いたチャンネルは：
  //   - 「#〇〇 から抜けました」の枠を外す（もう抜けていない。書きかけは入力欄に戻るので、枠にも出すと二重になる）
  //   - 覚えてある「このチャンネルに入っていません」「この会話は見つかりません」の理由を消す（文は残す。L-140）。
  //     「入っていない」から変わった時だけにはしない：断られてから一覧を読むまでに入り直すと、一覧は一度も「入っていない」に
  //     ならず、理由が残り続ける。断られたときは、すぐに一覧を読み直し、途中の読みは捨てる。だから、断りのあとに読めた一覧は、
  //     断りより新しい（出したばかりの、当てはまる理由を消すことはない）
  useEffect(() => {
    beforeShowRef.current = (next: WorkspaceDetail) => {
      for (const c of next.conversations) {
        if (!c.joined) {
          continue
        }
        clearReturnReasons(user.id, c.id, [NOT_JOINED_MESSAGE, NOT_FOUND_MESSAGE])
        if (noticesRef.current.some((n) => n.kind === 'left' && n.conversationId === c.id)) {
          updateNotices((prev) => prev.filter((n) => !(n.kind === 'left' && n.conversationId === c.id)))
        }
      }
      // DM も同じ：一覧にあれば、「見つかりません」の理由を消す。相手がいれば、「この人はワークスペースにいません。送れませんでした。」の
      // 理由も消す（F-12・L-100）。
      for (const d of next.dms) {
        clearReturnReasons(user.id, d.id, d.partner.active ? [NOT_FOUND_MESSAGE, DM_PARTNER_GONE_MESSAGE] : [NOT_FOUND_MESSAGE])
      }
    }
  }, [user.id, updateNotices])

  function closeNotice(notice: ChannelNotice) {
    // フォーカスを知らせへ移す印が残っていたら、消す（閉じたあとに、同じ知らせがまた出たとき、フォーカスを奪わない）。
    focusNoticeRef.current = null
    if (notice.kind === 'deleted') {
      // 「閉じる」を押した。削除されたチャンネルの書きかけは、ここで捨てる。
      // 「見たことのあるチャンネル」には残す：返事を待っていた送信が、このあと「送れませんでした」で
      // 書きかけに戻ってきたら、下の見回りが見つけて、もう一度この知らせを出す（黙って消さない）。
      clearMessageDraft(user.id, notice.conversationId)
    } else {
      // 抜けたプライベートチャンネルの書きかけは、そのチャンネルの書きかけとして残す（また招待されたら、入力欄に戻る。A-06）。
      // 「見たことのあるチャンネル」から外す（下の見回りが、残した書きかけを見て、同じ知らせをもう一度出さないように）。
      knownRef.current.delete(notice.conversationId)
      writeKnownChannels(user.id, workspaceId, knownRef.current)
    }
    updateNotices((prev) =>
      prev.filter((n) => !(n.kind === notice.kind && n.conversationId === notice.conversationId)),
    )
    // 押したボタンは消える。フォーカスを、今出ている画面の見出しへ移す。
    focusScreenTop()
  }

  // 今出ている画面の見出し（押したボタンが消えたときの行き先）。
  // PC の幅・スマホの幅の会話の画面：会話の名前（会話を開いていないときは会話の列）。
  // スレッドだけを出している時（1100px より狭い窓）：スレッドの見出し。スマホの幅の一覧の画面：ワークスペースの名前の見出し。
  function focusScreenTop() {
    const main = mainRef.current
    if (main !== null && main.isConnected && !main.hidden) {
      focusNoScroll(mainHeadingRef.current ?? main)
      return
    }
    const threadHeading = document.querySelector<HTMLElement>('.ws-thread h2')
    if (threadHeading !== null) {
      focusNoScroll(threadHeading)
      return
    }
    const wsHeading = workspaceHeadingRef.current
    if (wsHeading !== null && wsHeading.isConnected) {
      focusNoScroll(wsHeading)
      return
    }
    // 3 つともない（ワークスペースの中の「見つかりません」・退出の画面・読み込み中）：ふつうの決め方（見えている h1、なければ main）。
    focusDefaultScreenTop()
  }
  // 共通の知らせの枠の「閉じる」も、この画面ではここへ移す（見出しは幅・開いている列で変わるため。lib/screenTop.ts）。
  useScreenTopFocus(focusScreenTop)

  // 同じ会話のまま画面ごと移って、会話の上の確かめ（「チャンネルから抜ける」）が閉じ、行き場がなくなったときの行き先（Q-335）。
  // 会話の画面の順：メッセージの枠（Tab で止まる枠があるとき）→ 入力欄 → 会話の名前（今出ている画面の見出し）。
  // 枠と入力欄は会話の列（MessagePane）の中にあるので、会話の列の中から探す。
  function focusConversationInOrder() {
    const main = mainRef.current
    const frame = main?.querySelector<HTMLElement>('.ws-messages[tabindex="0"]') ?? null
    const input = main?.querySelector<HTMLElement>('.composer textarea') ?? null
    const target = [frame, input].find((el) => el !== null && el.isConnected && el.closest('[hidden]') === null)
    if (target !== undefined && target !== null) {
      focusNoScroll(target)
      return
    }
    focusScreenTop()
  }

  // ワークスペースが替わって作り直されたとき、フォーカスが行き場をなくしていたら（外側の印）、画面を出したところで見出しへ移す。
  // 読み込み中は、まだ行き先がないので待つ。待つ間に人がどこかへ移ったら、その場所を奪わない（印を外すだけ）。
  useLayoutEffect(() => {
    if (!focusAfterSwitchRef.current) {
      return
    }
    const active = document.activeElement
    if (active !== null && active !== document.body) {
      focusAfterSwitchRef.current = false
      return
    }
    if (state.status === 'loading') {
      return
    }
    focusAfterSwitchRef.current = false
    if (state.status === 'ready') {
      focusScreenTop()
      return
    }
    // 退出の画面：その見出し。読めなかった画面：「もう一度試す」（画面設計書 4.3。スマホの幅で上にある「ワークスペースを選ぶ」ではない）。
    // 見つからないワークスペースは、ページごと「見つかりません」の画面に替わる（新しいページの頭から進む。見張りの決まりと同じ）。
    const layout = document.querySelector('.ws-layout')
    const retryButton = [...(layout?.querySelectorAll<HTMLElement>('button') ?? [])].find((b) => b.textContent === 'もう一度試す')
    focusNoScroll(layout?.querySelector<HTMLElement>(':is(h1, h2)[tabindex="-1"]') ?? retryButton)
  })

  // ---- スレッドの列（F-14） ----
  // 開いているスレッドは、場所（URL）の ?thread=親の番号 に入れる（読み込み直しても、リンクを開いても開く。Q-117）。
  // ほかの会話へ移ると、場所から外れるので閉じる。
  const [searchParams] = useSearchParams()
  const threadId = parseId(searchParams.get('thread') ?? undefined)
  const narrow = useNarrowScreen()
  // スレッドを、会話の代わりに出す幅か（スマホの幅もふくむ。画面設計書 4.13）。
  const threadAlone = useThreadAlone(narrow)

  // ---- 幅が変わったときのフォーカス（画面設計書 4.6） ----
  // スマホの幅のワークスペースの一覧（4.3）が開いているか（一覧の部品が知らせてくる）。
  const switcherOpenRef = useRef(false)
  const onSwitcherOpenChange = useCallback((open: boolean) => {
    switcherOpenRef.current = open
  }, [])
  // 境目は 2 つ：スマホの幅（768px）と、スレッドだけを出す幅（1100px。画面設計書 4.13）。どちらをまたいでも、決まりは同じ。
  const prevWidthRef = useRef({ narrow, threadAlone })
  useLayoutEffect(() => {
    const was = prevWidthRef.current
    prevWidthRef.current = { narrow, threadAlone }
    if (was.narrow === narrow && was.threadAlone === threadAlone) {
      return
    }
    if ((was.narrow && !narrow) || (was.threadAlone && !threadAlone)) {
      // 広げた。ワークスペースの一覧を開いていたら、一覧は消えるので、ワークスペースの列の今の印へ。
      if (switcherOpenRef.current) {
        switcherOpenRef.current = false
        focusNoScroll(document.querySelector<HTMLElement>('.ws-rail [aria-current="page"]'))
        return
      }
      // 「←」（広い幅にはない）にフォーカスがあるまま広げた：「←」が消えて行き場をなくすので、今出ている画面の見出しへ
      // （会話なら会話の名前、検索・確かめの途中などは会話の列。スレッドの「←」だったら、スレッドの見出し。画面設計書 4.6）。
      // lastFocusRef（最後にフォーカスのあったもの）は下で宣言しているが、この処理は描き終わったあとに動くので読める。
      const active = document.activeElement
      if (active === null || active === document.body || !active.isConnected) {
        const threadHeading = document.querySelector<HTMLElement>('.ws-thread h2')
        const wasInThread = lastFocusRef.current?.getAttribute('aria-label') === '会話へ戻る'
        if (wasInThread && threadHeading !== null) {
          focusNoScroll(threadHeading)
        } else {
          focusScreenTop()
        }
      }
      return
    }
    // 狭めた。フォーカスのあった所が隠れた（一覧の列・スレッドを開いているときの会話の列）・消えた（ワークスペースの列）ときだけ、
    // 今出ている画面の見出しへ移す。「DM を始める」の窓など、まだ見えている所にあるときは動かさない。
    const active = document.activeElement
    if (active !== null && active !== document.body && active.isConnected && active.closest('[hidden]') === null) {
      return
    }
    focusScreenTop()
  }, [narrow, threadAlone])
  // 開くときに押したボタン（会話・メッセージ・「スレッドで返信」か「返信 〇〇 件」か）。閉じたら、そこへフォーカスを戻す。
  type ThreadOpener = { conversationId: number; messageId: number; from: 'thread' | 'replies' }
  const openerRef = useRef<ThreadOpener | null>(null)
  // 閉じたあと、画面を書き換えた直後にフォーカスを戻す先。null は戻さない。messageId が null は、押したボタンがない（リンクから開いた）。
  const returnFocusRef = useRef<{ conversationId: number; messageId: number | null; from: 'thread' | 'replies' } | null>(null)
  const location = useLocation()

  // ---- 一覧の画面の行（画面設計書 4.2） ----
  // スマホの幅で、一覧の行（会話）を押して移るときだけ、「一覧から来た」の印を付ける（その会話の画面の「←」は履歴を 1 つ戻る）。
  // 続けて 2 回押しても、履歴に積むのは 1 つだけ（2 つ積むと、「←」で同じ会話に戻る）。
  // 共通の部品 useOncePerPlace で見張る（U-01。「←」で一覧に戻ってきたら、また押せる）。
  // PC の幅の一覧の列の行も、同じく 2 回押しで 2 つ積まない（印は付けない）。
  const listOnce = useOncePerPlace()
  const listLinkProps = {
    ...(narrow ? { state: { fromList: true } } : {}),
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      // 新しいタブで開く押し方（Ctrl・中ボタンなど）は、この画面は移らないので、覚えない（ブラウザに任せる）。
      if (!isPlainLeftClick(event)) {
        return
      }
      if (!listOnce.claim()) {
        event.preventDefault()
      }
    },
  }

  // ---- 検索の結果から移る場所（F-19・Q-239） ----
  const atParam = parseJumpParam(searchParams, 'at')
  const threadAtParam = parseJumpParam(searchParams, 'thread_at')
  const jumpAt = typeof atParam === 'number' ? atParam : null
  const threadJumpAt = threadId !== null && typeof threadAtParam === 'number' ? threadAtParam : null
  const jumpState = (location.state ?? null) as JumpLocationState
  const liveLocation = useLiveLocation()
  const navigationType = useNavigationType()
  // 形の違う at・thread_at と、thread のない thread_at は、ないものとしてふつうに開き、場所から外す（戻るの履歴は増やさない）。
  const dropAt = atParam === 'invalid'
  const dropThreadAt = threadAtParam !== null && (threadAtParam === 'invalid' || threadId === null)
  useEffect(() => {
    // もう別の 1 件に移っていたら、移った先をつぶさない（移った先を描いたあとに、また見る）。
    if ((!dropAt && !dropThreadAt) || liveLocation().key !== location.key) {
      return
    }
    const next = new URLSearchParams(searchParams)
    if (dropAt) {
      next.delete('at')
    }
    if (dropThreadAt) {
      next.delete('thread_at')
    }
    const query = next.toString()
    navigate({ pathname: location.pathname, search: query === '' ? '' : `?${query}` }, { replace: true, state: location.state })
  }, [dropAt, dropThreadAt, searchParams, navigate, liveLocation, location.key, location.pathname, location.state])
  // 会話の列・スレッドの列を作り直すかの印（上の trackJump）。場所が変わったら、描く途中で合わせ直す
  // （React の「前の描画の値と比べて、描く途中で状態を合わせる」形。同じ入力なら trackJump は同じものを返すので、繰り返さない）。
  // 列の名前（trackJump の scope と、途中で送った覚え〔lib/sentJumps.ts〕の両方で使う）。
  const mainPlace = `c${conversationId ?? 0}`
  const threadPlace = `c${conversationId ?? 0}-t${threadId ?? 0}`
  // 今の場所に「戻る・進む」・読み込み直しで着いたか（アプリの中の移動でないか）。
  const viaHistory = useNavigationType() === 'POP'
  // 会話の列を出しているか。出していない間（ワークスペースから外された・読み込み中）は、印を持たない。
  // 入り直して列が新しくできる時に、開いたあとに送っていないかを、もう一度見る（Q-669）。
  const paneShown = state.status === 'ready'
  // 列が自分で at（thread_at）を外した印（下の settleJumpParam が付ける）。
  const [settled, setSettled] = useState<{ at?: Settled; thread_at?: Settled }>({})
  const [mainJump, setMainJump] = useState<JumpTrack>(NO_JUMP)
  const nextMainJump = paneShown ? trackJump(user.id, mainJump, mainPlace, jumpAt, jumpState?.openedAt?.at, location.key, viaHistory, settled.at) : NO_JUMP
  if (nextMainJump !== mainJump) {
    setMainJump(nextMainJump)
  }
  const mainJumpToken = nextMainJump.token
  const [threadJump, setThreadJump] = useState<JumpTrack>(NO_JUMP)
  const nextThreadJump = paneShown
    ? trackJump(user.id, threadJump, threadPlace, threadJumpAt, jumpState?.openedAt?.thread_at, location.key, viaHistory, settled.thread_at)
    : NO_JUMP
  if (nextThreadJump !== threadJump) {
    setThreadJump(nextThreadJump)
  }
  const threadJumpToken = nextThreadJump.token
  // 今の列の印と、描いた履歴の 1 件の写し（at を外すときに使う）。
  const drawnRef = useRef({ at: nextMainJump, thread_at: nextThreadJump, key: location.key })
  useLayoutEffect(() => {
    drawnRef.current = { at: nextMainJump, thread_at: nextThreadJump, key: location.key }
  }, [nextMainJump, nextThreadJump, location.key])
  // 今の場所の写し（会話の列が、あとから at を外すときに使う）。
  const searchRef = useRef({ pathname: location.pathname, search: location.search, state: jumpState })
  useLayoutEffect(() => {
    searchRef.current = { pathname: location.pathname, search: location.search, state: jumpState }
  }, [location.pathname, location.search, jumpState])
  // 描き直しの前に、人が「戻る」などでもう別の 1 件に移っているか（Q-668）。
  // ルーターの今の場所が、描いた 1 件でも、列が at を外して書きかえた 1 件（印は同じ物）でもなければ、移っている。
  // 場所を書きかえる所・場所をもとに動く所は、必ずこれか、下の liveSpot を通す。
  const movedAway = useCallback((): boolean => {
    const live = liveLocation()
    const { state: mine } = searchRef.current
    return live.key !== drawnRef.current.key && (mine?.jumpSettled !== true || live.state !== mine)
  }, [liveLocation])
  // スレッドの「閉じる」で 1 つ戻っている途中か（戻り終わると、スレッドか会話が変わる）。
  const closingRef = useRef(false)
  useLayoutEffect(() => {
    closingRef.current = false
  }, [conversationId, threadId])
  // 会話の列が、途中を出すのをやめた（最新まで届いた・最新を読み直した）。場所から at（thread_at）を外す。
  // 印（settled）を付けて、列を作り直さない。戻るの履歴は増やさない。
  const settleJumpParam = useCallback(
    (name: JumpName) => {
      const { pathname, search, state: prev } = searchRef.current
      const next = new URLSearchParams(search)
      if (!next.has(name)) {
        return
      }
      const drawn = drawnRef.current
      setSettled((now) => ({ ...now, [name]: { track: drawn[name], key: drawn.key, closing: closingRef.current } }))
      // もう移っている時に書きかえると、移った先の 1 件をつぶして「戻る」を取り消してしまう。移った先に at が残るなら、
      // 描いたあとに下の効果が外す。
      if (movedAway()) {
        return
      }
      next.delete(name)
      const query = next.toString()
      // 本流とスレッドが、描き直しを挟まずに続けて外したとき：2 つ目は 1 つ目の結果（場所と印）から続ける。
      // 写しが古いままだと、1 つ目が外した at が場所に戻る。
      // 「一覧から来た」の印も引きつぐ（画面設計書 4.2。引きつがないと、スマホの幅の「←」が置き換えになる）。
      // 「スレッドを開いて足した 1 件」の印（Q-295）は、スレッドの thread_at を外すときだけ引きつぐ。
      // 本流の at を外したときは、わざと落とす：そのあとの「閉じる」は置き換えで閉じる決まり（Q-246。1 つ戻ると、
      // 戻った先の 1 件の at で本流が途中に作り直され、見ていた所が飛ぶ）。印を残すと、閉じるが 1 つ戻ってしまう。
      const mark = { jumpSettled: true, ...carryOpened(prev, [name === 'at' ? 'thread_at' : 'at']) }
      const keepPushed = name === 'thread_at' && threadPushedHere(prev)
      const state = carryFromList(prev, keepPushed ? { ...mark, threadPushed: true } : mark) as JumpLocationState
      const nextSearch = query === '' ? '' : `?${query}`
      searchRef.current = { pathname, search: nextSearch, state }
      navigate({ pathname, search: nextSearch }, { replace: true, state })
    },
    [navigate, movedAway, setSettled],
  )
  const settleMainJump = useCallback(() => settleJumpParam('at'), [settleJumpParam])
  const settleThreadJump = useCallback(() => settleJumpParam('thread_at'), [settleJumpParam])
  // 列は最新を出しているのに、場所に at が残っている：送る前に開いた 1 件を最新で開いた・外そうとした時にもう移っていた・
  // 「閉じる」で途中の 1 件へ戻った。場所から外す（列は作り直さない）。
  const dropMainAt = paneShown && jumpAt !== null && (!opensMiddle(nextMainJump) || settled.at?.track === nextMainJump)
  const dropSettledThreadAt = paneShown && threadJumpAt !== null && (!opensMiddle(nextThreadJump) || settled.thread_at?.track === nextThreadJump)
  useEffect(() => {
    if (dropMainAt) {
      settleMainJump()
    }
    if (dropSettledThreadAt) {
      settleThreadJump()
    }
    // location.key：同じ形のまま別の 1 件に着いた時も、そこから外す。
  }, [dropMainAt, dropSettledThreadAt, settleMainJump, settleThreadJump, location.key])
  // 途中を開いた 1 件に、開いた番号がまだなければ付ける（アプリの中のリンクで開いた時など。検索の結果は、押した時に付けてある）。
  // 列がもう番号を持っていれば、それと同じにする（同じ途中のまま、ほかの所だけが変わった 1 件）。
  const mainOpenedAt = nextMainJump.openedAt
  const threadOpenedAt = nextThreadJump.openedAt
  useLayoutEffect(() => {
    if (!paneShown) {
      return
    }
    const has = (location.state as JumpLocationState)?.openedAt
    for (const order of [has?.at, has?.thread_at]) {
      if (typeof order === 'number') {
        noteOpenOrder(user.id, order)
      }
    }
    const added: Partial<Record<JumpName, number>> = {}
    if (jumpAt !== null && !dropMainAt && has?.at === undefined) {
      added.at = mainOpenedAt ?? nextOpenOrder(user.id)
    }
    if (threadJumpAt !== null && !dropSettledThreadAt && has?.thread_at === undefined) {
      added.thread_at = threadOpenedAt ?? nextOpenOrder(user.id)
    }
    if (Object.keys(added).length > 0 && !movedAway()) {
      navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: { ...location.state, openedAt: { ...has, ...added } } })
    }
  }, [user.id, paneShown, jumpAt, threadJumpAt, dropMainAt, dropSettledThreadAt, mainOpenedAt, threadOpenedAt, movedAway, navigate, location.key, location.pathname, location.search, location.state])
  const noteMainSend = useCallback(() => noteJumpSent(user.id, mainPlace), [user.id, mainPlace])
  const noteThreadSend = useCallback(() => noteJumpSent(user.id, threadPlace), [user.id, threadPlace])
  // 押した瞬間の場所（スレッドを開く・閉じるときに使う）。描いた時の場所は、描き直しの前だと古いことがある：
  //   列が at を外した直後：古い at を使うと、外した at が場所に戻り、本流が途中に作り直されて見ていた所が飛ぶ（Q-246）。
  //   「戻る」の直後：もう閉じたスレッドを閉じようとして、戻りすぎる（Q-669）。
  // 移っていなければ、外したときにすぐ書き換わる写し（searchRef）、移っていれば、ルーターの今の場所から読む。
  const liveSpot = useCallback(() => {
    const { pathname, search, state } = movedAway() ? liveLocation() : searchRef.current
    const path = /^\/w\/(\d+)\/c\/(\d+)$/.exec(pathname)
    const params = new URLSearchParams(search)
    const at = parseJumpParam(params, 'at')
    return {
      conversationId: path !== null && Number(path[1]) === workspaceId ? Number(path[2]) : null,
      threadId: parseId(params.get('thread') ?? undefined),
      at: typeof at === 'number' ? at : null,
      state: state as unknown,
    }
  }, [movedAway, liveLocation, workspaceId])

  const openThread = useCallback(
    (convId: number, messageId: number, from: 'thread' | 'replies') => {
      openerRef.current = { conversationId: convId, messageId, from }
      const spot = liveSpot()
      const sameConversation = spot.conversationId === convId
      if (sameConversation && messageId === spot.threadId) {
        // もう開いているスレッド。場所は変わらず、列も作り直さないので、ここで返信の入力欄（なければ列の見出し）へ移す。
        const pane = document.querySelector('.ws-thread')
        focusNoScroll(pane?.querySelector<HTMLElement>('.composer textarea') ?? pane?.querySelector<HTMLElement>('h2'))
        return
      }
      // 履歴に足すのは、スレッドを開いていないときだけ。別のスレッドへ移るときは置き換える
      // （閉じたあとの「戻る」で、前のスレッドが開き直さないように）。
      const opening = !sameConversation || spot.threadId === null
      // 本流の途中を見ているときは、at を残す（スレッドを閉じたら、同じ途中に戻る。Q-239）。
      const keepAt = sameConversation && spot.at !== null ? `at=${spot.at}&` : ''
      const opened = keepAt === '' ? {} : carryOpened(spot.state, ['at'])
      // 場所の印（location.state）に「足した 1 件」を残す（Q-295）。印は履歴の 1 件ごとに残るので、読み込み直したあとの
      // 「閉じる」（スマホの幅の「←」）も、正しく 1 つ戻れる。
      // 別のスレッドへ置き換えるときは、同じ会話の中でだけ印を引きつぐ（1 つ前は、まだその会話）。
      // 「一覧から来た」の印は、足した 1 件には付けない（その 1 つ前は会話であって、一覧ではない。付けると、そこから
      // 全員のチャンネルへ置き換えたときに、「←」が 1 つ戻って、消えた会話に着く）。会話へ戻ると、会話の 1 件の印が使われる。
      // 足していない置き換え（直接開いたスレッドから別のスレッドへ）は、今の 1 件の印を引きつぐ。
      const keepPushed = opening || threadPushedHere(spot.state)
      navigate(`/w/${workspaceId}/c/${convId}?${keepAt}thread=${messageId}`, {
        replace: !opening,
        state: keepPushed ? { threadPushed: true, ...opened } : carryFromList(spot.state, keepAt === '' ? null : opened),
      })
    },
    [navigate, workspaceId, liveSpot],
  )
  // スレッドだけを出している時の「←」を続けて 2 回押したときに、2 回目で何もしないための見張り（U-01。共通の部品）。
  // 場所が変わったら忘れる（進むで同じ場所に戻ってきたら、また閉じられる）。
  const closeOnce = useOncePerPlace()
  const stepBack = useStepBack()
  const closeThread = useCallback(
    (convId: number) => {
      const spot = liveSpot()
      if (spot.conversationId !== convId || spot.threadId === null) {
        // 「戻る」でもう閉じている（画面は描き直しの前）。ここで戻ると、戻りすぎる。
        return
      }
      // 続けて 2 回押した（1 回目の移り先へ向かっている途中）。2 つ戻らないように、何もしない（画面設計書 4.2）。
      if (!closeOnce.claim()) {
        return
      }
      const opener = openerRef.current
      openerRef.current = null
      // 押したボタンが、この会話のものなら、そこへ戻す。リンクから開いたなど、ないときは、決めた順の行き先へ。
      returnFocusRef.current =
        opener !== null && opener.conversationId === convId
          ? { conversationId: convId, messageId: opener.messageId, from: opener.from }
          : { conversationId: convId, messageId: null, from: 'thread' }
      const closeByReplace = () => {
        // 失敗の知らせを待つ間に、最新が届いて at を外していることがある。今の場所を読み直す。
        const now = liveSpot()
        // 「一覧から来た」の印は引きつぐ（画面設計書 4.2）。
        const keepAt = now.at !== null ? `?at=${now.at}` : ''
        navigate(`/w/${workspaceId}/c/${convId}${keepAt}`, {
          replace: true,
          state: carryFromList(now.state, keepAt === '' ? null : carryOpened(now.state, ['at'])),
        })
      }
      if (threadPushedHere(spot.state)) {
        // 今の場所は、開いたときに履歴に足した 1 件そのもの（同じ URL の別の 1 件ではない）。1 つ戻って閉じる
        // （置き換えると、履歴に同じ場所が 2 つ並び、閉じたあとの「戻る」が何も変えない）。
        closingRef.current = true
        stepBack(closeByReplace, () => {
          // 取り消されて、開いたまま。「閉じる途中」の覚えを残さない。
          closingRef.current = false
          returnFocusRef.current = null
        })
      } else {
        // リンク・読み込み直し・履歴のメニューで飛んで開いた（1 つ前が、この会話とは限らない）。置き換えて閉じる。
        // thread と thread_at だけを外し、本流の at は残す（本流は途中のまま。Q-239）。
        // 自分で外すので、本流の列は作り直さない（at は変わらないので作り直しにならない）。
        closeByReplace()
      }
    },
    [navigate, workspaceId, liveSpot, closeOnce, stepBack],
  )
  // 閉じたあとのフォーカス（F-14「押したものが消えるとき」）：押したボタン → 本流のメッセージの枠 → 入力欄 → 会話の名前。
  // 読むもののない枠（0 件・読み込み中など）は Tab の止まり場所でない（tabindex が -1）ので、次の行き先へ。
  // 前の描画で出していたスレッド（「閉じる」を押さずに閉じたことに気づくため）。
  const shownThreadRef = useRef<number | null>(null)
  // そのスレッドのあった会話（ほかの会話へ移って閉じたのかを見分けるため）。
  const shownThreadConvRef = useRef<number | null>(null)
  // 最後にフォーカスのあったもの（消えたことに気づくため。下の「場所が替わって…」と、スレッドを閉じたときの処理が読む）。
  const lastFocusRef = useRef<Element | null>(null)
  // 画面を出すのと同じ瞬間に聞き始める（出た直後に入ったフォーカスを聞き逃さない）。
  useLayoutEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Element) {
        lastFocusRef.current = event.target
      }
    }
    // 外を押して閉じる処理ではない：フォーカスの入った所を覚えるだけ（閉じる部品はない）
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])

  // ---- 同じ部品（Q-296） ----
  // 置き場が形ごとに違う部品（印 data-twin：「←」、読み込み中の「ワークスペースを選ぶ」と一覧の列の名前のボタン）は、
  // 場所（URL）が同じまま形だけ変わると（確かめの途中 → 会話、読み込み中 → 読めた）、作り直される。
  // フォーカスがあったまま消えたら、新しく出た同じ印の、見えている部品へ移す（行き場をなくさない）。
  // 場所が変わったとき（「←」を押した・戻る）は、その画面の行き先の決まり（下の「場所が替わって…」・F-11）に任せる。
  // 退出の画面は、自分で見出しへ移す（子の処理が先に動くので、ここでは「行き場をなくした」にならない）。
  const twinFocusRef = useRef<{ el: HTMLElement; locationKey: string } | null>(null)
  // 今の場所の印（フォーカスが入った瞬間に読むための写し）。
  const locationKeyRef = useRef(location.key)
  useLayoutEffect(() => {
    locationKeyRef.current = location.key
  })
  // 聞き始めるのは、画面を出すのと同じ瞬間（useLayoutEffect）。useEffect だと、出た直後に入ったフォーカスを聞き逃す。
  useLayoutEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      twinFocusRef.current =
        target instanceof HTMLElement && target.dataset.twin !== undefined ? { el: target, locationKey: locationKeyRef.current } : null
    }
    const onFocusOut = (event: FocusEvent) => {
      const target = event.target
      if (event.relatedTarget !== null || twinFocusRef.current?.el !== target || !(target instanceof HTMLElement)) {
        return
      }
      // 行き先なしで外れた：人が何もない所を押した（部品は残る）か、部品が消えた（消えるときに合図を出すブラウザがある）。
      // 今の処理が終わった時点でまだ画面にあれば、人が自分で離れたので忘れる（あとで作り直されても、フォーカスを奪わない）。
      // （ここでは focus() を呼ばない。覚えを消すだけ。）
      queueMicrotask(() => {
        if (target.isConnected && twinFocusRef.current?.el === target) {
          twinFocusRef.current = null
        }
      })
    }
    // 外を押して閉じる処理ではない：同じ部品の二重のフォーカスを覚える・忘れるだけ（閉じる部品はない）
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [])
  useLayoutEffect(() => {
    const last = twinFocusRef.current
    if (last === null || last.el.isConnected) {
      return
    }
    // ここまで来たら、覚えていた部品は消えている。移しても移さなくても、覚えは今回で終わり。
    twinFocusRef.current = null
    const active = document.activeElement
    if (last.locationKey !== location.key || (active !== null && active !== document.body && active.isConnected)) {
      // 場所が変わった（ほかの決まりに任せる）・もうほかの所にフォーカスがある（奪わない）。
      return
    }
    const twin = [...document.querySelectorAll<HTMLElement>(`[data-twin="${last.el.dataset.twin}"]`)].find(
      (el) => el.closest('[hidden]') === null,
    )
    if (twin !== undefined) {
      focusNoScroll(twin)
      return
    }
    // 見えている同じ部品がない（例：会話の場所で読み込みが終わった。名前のボタンは、隠れた一覧の列の中）。
    // 行き場をなくさないよう、今出ている画面の見出しへ。
    focusScreenTop()
  })

  // ---- 一覧の行が消えたとき（F-11・Q-301） ----
  // 一覧の列の行（チャンネル・DM のリンク）にフォーカスがあるまま、ほかの人の操作でその行が消えた
  // （チャンネルが消された・ほかのタブで抜けた・入った＝「ほかのチャンネル」から移った）ときは、
  // 同じまとまりの次の行 → 前の行 → まとまりの見出しへ移す。
  // まとまりは、見出しごとの行の並び（ul）：「チャンネル」（入っている）・「ほかのチャンネル」・「ダイレクトメッセージ」。
  // 「チャンネル」の最後の行が消えても、「ほかのチャンネル」の先頭へは飛ばない（別のまとまり）。
  // 覚えるのは、まとまり（nav の名前と、その中の何番目の ul か）と、その中で何番目の行だったか。消えたあと、同じ番目にある行が「次の行」になる。
  // 行が 1 つもなくなったら、まとまりの見出し（「ほかのチャンネル」は 0 行で見出しごと消えるので、上の「チャンネル」）。
  // 開いていた会話の行が別のまとまりへ移っただけ（会話は開いたまま）なら、移った先の同じ行へ。
  // 本当に消えたとき（全員のチャンネルへ移る）は、S-05「知らせの枠と、フォーカス」の決まり（知らせの文へ）に任せる。
  // 一覧の読み直しで行が消えるのは、移る前（場所がまだ同じ）なので、消えた行が開いている会話かどうかで見分ける。
  const listRowFocusRef = useRef<{
    el: HTMLElement
    nav: string
    group: number
    index: number
    href: string
    locationKey: string
  } | null>(null)
  useLayoutEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      const nav = target instanceof HTMLElement ? target.closest<HTMLElement>('.ws-list nav[aria-label]') : null
      const list = target instanceof HTMLElement ? target.closest<HTMLElement>('ul') : null
      if (!(target instanceof HTMLAnchorElement) || nav === null || list === null || !nav.contains(list)) {
        listRowFocusRef.current = null
        return
      }
      const rows = [...list.querySelectorAll<HTMLElement>(':scope > li > a')]
      listRowFocusRef.current = {
        el: target,
        nav: nav.getAttribute('aria-label') ?? '',
        group: [...nav.querySelectorAll('ul')].indexOf(list as HTMLUListElement),
        index: rows.indexOf(target),
        href: target.getAttribute('href') ?? '',
        locationKey: locationKeyRef.current,
      }
    }
    // 外を押して閉じる処理ではない：フォーカスの入ったリンクを覚えるだけ（閉じる部品はない）
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])
  useLayoutEffect(() => {
    const last = listRowFocusRef.current
    if (last === null || last.el.isConnected) {
      return
    }
    listRowFocusRef.current = null
    const active = document.activeElement
    if (last.locationKey !== location.key || (active !== null && active !== document.body && active.isConnected)) {
      // 場所が変わった（ほかの決まりに任せる）・もうほかの所にフォーカスがある（奪わない）。
      return
    }
    if (last.href === location.pathname) {
      // 開いている会話の行。会話は開いたまま、行だけが別のまとまりへ移った（ほかのタブで、開いている公開チャンネルに
      // 入った・抜けた）ときは、移った先の同じ行へ（Q-301）。
      const same = [...document.querySelectorAll<HTMLElement>('.ws-list nav[aria-label]')]
        .filter((n) => n.closest('[hidden]') === null)
        .flatMap((n) => [...n.querySelectorAll<HTMLAnchorElement>('ul > li > a')])
        .find((a) => a.getAttribute('href') === last.href)
      if (same !== undefined) {
        focusNoScroll(same)
        return
      }
      // 本当に消えた（チャンネルが消された・プライベートを抜けた）：このあと全員のチャンネルへ移るので、
      // S-05 の決まり（知らせの文へ）に任せる。
      return
    }
    const nav = [...document.querySelectorAll<HTMLElement>('.ws-list nav[aria-label]')].find(
      (n) => n.getAttribute('aria-label') === last.nav && n.closest('[hidden]') === null,
    )
    if (nav === undefined) {
      // 一覧の列ごと見えなくなった（ほかの決まりに任せる。見張りが行き場のなさを見つける）。
      return
    }
    // 同じまとまり（同じ番目の ul）の行。まとまりごと消えた（「ほかのチャンネル」が 0 行）なら、行はない。
    const list = nav.querySelectorAll('ul')[last.group]
    const rows = list === undefined ? [] : [...list.querySelectorAll<HTMLElement>(':scope > li > a')]
    // 同じ番目＝消えた行の次の行。末尾だったなら、最後の行＝前の行。1 つもなければ、まとまりの見出し
    // （nav の最初の見出し＝「チャンネル」「ダイレクトメッセージ」）。
    const next = rows[Math.min(Math.max(last.index, 0), rows.length - 1)] ?? nav.querySelector<HTMLElement>('h2')
    focusNoScroll(next)
  })
  // フォーカスのあった知らせの文が、画面ごと消えた・隠れたとき、同じ知らせの、今見えている枠へ移す（画面設計書 4.4）。
  // スマホの幅では、知らせの枠は今出ている画面の一番上にあるので、画面が替わると、枠も別の所に作り直される。
  // 例：スレッドの画面で、開いていたチャンネルが消えた → 知らせはまずスレッドの画面の上に出てフォーカスが移り、
  // そのあと全員のチャンネルへ移るので、スレッドの画面ごと文が消える。放っておくと、行き場をなくしたフォーカスを
  // 「スレッドを閉じたとき」の処理が入力欄へ移してしまい、何が起きたかが読み上げられない。
  // 移したら true。
  const refocusMovedNotice = useCallback((): boolean => {
    const active = document.activeElement
    const lostOrHidden = active === null || active === document.body || !active.isConnected || active.closest('[hidden]') !== null
    const last = lastFocusRef.current
    if (!lostOrHidden || !(last instanceof HTMLElement)) {
      return false
    }
    const key = last.dataset.notice
    if (key === undefined || (last.isConnected && last.closest('[hidden]') === null)) {
      return false
    }
    const again = [...document.querySelectorAll<HTMLElement>(`[data-notice="${key}"]`)].find((el) => el !== last && el.closest('[hidden]') === null)
    if (again === undefined) {
      return false
    }
    focusNoScroll(again)
    return true
  }, [])
  useLayoutEffect(() => {
    const wasOpen = shownThreadRef.current
    shownThreadRef.current = threadId
    const wasConv = shownThreadConvRef.current
    shownThreadConvRef.current = conversationId
    if (threadId !== null) {
      return
    }
    // 閉じた（「閉じる」・Esc・ブラウザの「戻る」・ほかの会話へ移った）。足した履歴は、もう戻す相手ではない。
    let target: { messageId: number | null; from: 'thread' | 'replies' } | null = returnFocusRef.current
    if (returnFocusRef.current !== null && returnFocusRef.current.conversationId !== conversationId) {
      // 「閉じる」の途中に、ほかの会話へ移った。閉じたあとの行き先ではなく、押したリンクに残す（行き場をなくした時だけ、下で移す）。
      returnFocusRef.current = null
      target = null
    }
    if (target === null && wasOpen !== null && refocusMovedNotice()) {
      // 知らせの文にフォーカスがあるまま、スレッドの画面ごと閉じた（上の refocusMovedNotice が、同じ知らせの今見える枠へ移した）。
      openerRef.current = null
      return
    }
    if (target === null && wasOpen !== null && wasConv !== conversationId) {
      // ほかの会話へ移った（L-170）。スレッドを閉じたのではないので、行き先は下の「場所が替わって…」（会話の名前）に任せる。
      openerRef.current = null
      return
    }
    if (target === null && wasOpen !== null) {
      // 「閉じる」を押さずに閉じた（ブラウザの「戻る」など）。フォーカスが列ごと消えて行き場をなくしたときだけ、同じ行き先へ移す
      // （ほかの会話のリンクを押して移った・知らせの枠へ移した、などでフォーカスがほかにあるときは、奪わない）。
      const active = document.activeElement
      if (active === null || active === document.body) {
        const opener = openerRef.current
        target =
          opener !== null && opener.conversationId === conversationId && opener.messageId === wasOpen
            ? { messageId: opener.messageId, from: opener.from }
            : { messageId: null, from: 'thread' }
      }
      openerRef.current = null
    }
    if (target === null) {
      return
    }
    returnFocusRef.current = null
    const root = mainRef.current
    const button =
      target.messageId === null
        ? null
        : // 「スレッドで返信」は、指の画面では「…」のメニューの中にあるので、「…」へ戻す（4.10）。
          (root?.querySelector<HTMLElement>(`[data-msg-id="${target.messageId}"] [data-action="${target.from}"]`) ??
          root?.querySelector<HTMLElement>(`[data-msg-id="${target.messageId}"] [data-action="more"]`))
    const region = root?.querySelector<HTMLElement>('.ws-messages[tabindex="0"]')
    const input = root?.querySelector<HTMLElement>('.composer textarea')
    const next = button ?? region ?? input ?? mainHeadingRef.current ?? root
    focusAndReveal(next)
  })

  // ---- 場所が替わって、フォーカスのあったものが消えたとき（F-11「押したものが消えるとき」） ----
  // 戻る・進む（検索の結果から移った行にフォーカスがあるまま「戻る」など）で、会話の列・スレッドの列が作り直されると、
  // フォーカスのあった行・入力欄が消えて、フォーカスがどこにもなくなる。そのときだけ、会話の名前（見出し）へ移す。
  // 一覧の列のリンクを押して移ったときは、押したリンクにフォーカスが残るので、何もしない。
  // スレッドを閉じたときの行き先（すぐ上）を先に決めたいので、その layout effect より後に置く（同じ部品の中では、宣言の順に動く）。
  // 最後にフォーカスのあったもの（lastFocusRef）は、スレッドを閉じたときの処理も読むので、その前で宣言している。
  // スマホの幅で、前の描画まで開いていた会話（一覧の画面に戻ったときに、その行へフォーカスを戻すため。画面設計書 4.2）。
  const focusConvRef = useRef<number | null>(conversationId)
  useLayoutEffect(() => {
    const prevConv = focusConvRef.current
    focusConvRef.current = conversationId
    if (threadAlone) {
      const active = document.activeElement
      const lost = active === null || active === document.body || !active.isConnected
      const hidden = active !== null && active.closest('[hidden]') !== null
      if (narrow && conversationId === null && !searching && (lost || hidden)) {
        // 一覧の画面に戻った（「←」・ブラウザの「戻る」）。今まで開いていた会話の一覧の行へ（なければ、ワークスペースの名前の見出しへ）。
        const row = prevConv === null ? null : document.querySelector<HTMLElement>(`.ws-list a[href="/w/${workspaceId}/c/${prevConv}"]`)
        focusNoScroll(row ?? workspaceHeadingRef.current)
        return
      }
      if (hidden) {
        // 押した一覧の行・会話の中のボタンが、画面が変わって隠れた（一覧 → 会話、など）。今出ている画面の見出しへ。
        focusScreenTop()
        return
      }
    }
    const last = lastFocusRef.current
    // 最後にフォーカスのあったものがまだ画面にある・ほかの所にフォーカスがある（列の中の部品が自分で移した）ときは、触らない。
    if (last === null || last.isConnected) {
      return
    }
    const active = document.activeElement
    if (active !== null && active !== document.body) {
      return
    }
    const mainSection = mainRef.current
    if (mainSection !== null && !mainSection.hidden) {
      focusNoScroll(mainHeadingRef.current ?? mainSection)
    } else {
      // 会話の列が隠れて、スレッドの列だけが出ているときは、スレッドの見出しへ。
      focusNoScroll(document.querySelector<HTMLElement>('.ws-thread h2'))
    }
    // 場所が替わったときだけ動かす。conversationId・searching は場所といっしょに変わり、workspaceId はこの部品の中で変わらない。
    // narrow（幅）が変わったときのフォーカスは、別の処理（画面設計書 4.6）が受け持つ。ここで幅の変化にも動くと、
    // 開いたままの窓・ワークスペースの一覧の中のフォーカスを、見出しへ取り上げてしまう。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])

  // 全員のチャンネルへ移す（開いていたチャンネルが消えた・抜けた）。notice は、そのときに出した知らせ。
  // スレッドの 1 件から全員のチャンネルへ移るとき、1 つ戻ったあとに置き換える先（下の goGeneral）。
  // from：消えた会話。seenMissing：その会話が、一覧から 1 度でも消えたか（招待し直されたかの見分けに使う）。
  const visibleRef = useRef(visible)
  const generalAfterPopRef = useRef<{ from: number; target: string; seenMissing: boolean } | null>(null)
  const goGeneral = useCallback(
    (notice: ChannelNotice) => {
      const spot = liveSpot()
      if (spot.conversationId !== notice.conversationId) {
        // 人がもう、ほかの場所へ移っている（画面は描き直しの前）。その場所をつぶさない。
        return
      }
      // 移ったあとに、消えたチャンネルを「開いていた」と見続けない。
      shownRef.current = null
      focusNoticeRef.current = `${notice.kind}:${notice.conversationId}`
      const generalId = generalIdRef.current
      const target = generalId === null ? `/w/${workspaceId}` : `/w/${workspaceId}/c/${generalId}`
      if (threadPushedHere(spot.state)) {
        // スレッドを開いて足した 1 件にいる（1 つ前は、消えた会話の 1 件）。先に 1 つ戻って、その会話の 1 件を全員のチャンネルに置き換える。
        // 今の 1 件だけを置き換えると、履歴に消えた会話が残り、「←」・ブラウザの「戻る」が、消えた会話に着く。
        // 戻り終わったら、下の layout effect が置き換える（そのときの場所の印＝会話の 1 件の「一覧から来た」を引きつぐ）。
        generalAfterPopRef.current = {
          from: notice.conversationId,
          target,
          seenMissing: !visibleRef.current.some((c) => c.id === notice.conversationId),
        }
        const instead = () => navigate(target, { replace: true, state: carryFromList(spot.state, null) })
        // 捨てられていても、取り消されても、消えた会話の画面には残さない。
        // 取り消されたのは、人の「戻る」が重なったためかもしれない（Safari）。それが消えた会話に着いたら置き換えるよう、待つのはやめない。
        stepBack(() => {
          generalAfterPopRef.current = null
          instead()
        }, instead)
        return
      }
      // 「一覧から来た」の印は引きつぐ（画面設計書 4.2。今の場所の写しから読む）。
      navigate(target, { replace: true, state: carryFromList(spot.state, null) })
    },
    [navigate, workspaceId, liveSpot, stepBack],
  )
  // ---- 一覧の場所だった 1 件（画面設計書 4.6） ----
  // PC の幅で /w/3 に着くと、最後の会話へ置き換わる（その 1 件に listPlace の印）。スマホの幅で「戻る」「進む」で
  // その 1 件に着いたら、もとの一覧の画面に戻す（会話のままだと、その先の会話の「一覧から来た」の「←」が、1 つ戻って
  // 一覧ではなく会話に着く）。狭めただけ（今いる 1 件）のときは、開いている会話のまま。
  // ただし、その会話のスレッドを閉じて着いたときは、会話を出す（スレッドの行き先は、いつも会話。4 章の表）。
  const spotBeforeRef = useRef<{ conversationId: number | null; threadId: number | null; idx: number } | null>(null)
  useLayoutEffect(() => {
    const before = spotBeforeRef.current
    const { idx } = currentEntry()
    spotBeforeRef.current = { conversationId, threadId, idx }
    // 1 つだけ戻った時に限る（履歴のメニューで、離れた 1 件へ飛んだのは、閉じたのではない）。
    const closedThread =
      before !== null && before.conversationId === conversationId && before.threadId !== null && threadId === null && before.idx - idx === 1
    const state = location.state as { listPlace?: unknown } | null
    if (narrow && navigationType === 'POP' && conversationId !== null && state?.listPlace === true && !closedThread) {
      navigate(`/w/${workspaceId}`, { replace: true })
    }
    // 場所が替わったときだけ見る。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])

  // 待っている間に、その会話がまた一覧に出た（招待し直された）。もう置き換えない。
  useLayoutEffect(() => {
    visibleRef.current = visible
    const waiting = generalAfterPopRef.current
    if (waiting === null || detail === null) {
      return
    }
    // 抜けた直後の一覧には、まだその会話がある。1 度消えたあとに、また出た時だけ、招待し直されたと見る。
    //（オーナーには、抜けたプライベートの名前も届く。開ける会話だけで見る）。
    if (!visible.some((c) => c.id === waiting.from)) {
      waiting.seenMissing = true
    } else if (waiting.seenMissing) {
      generalAfterPopRef.current = null
    }
  }, [detail, visible])

  // 上で 1 つ戻ったあと、着いた 1 件を全員のチャンネルに置き換える。
  useLayoutEffect(() => {
    const waiting = generalAfterPopRef.current
    // 消えた会話の 1 件に着いた時だけ置き換える（先に、人が選んだほかの場所に着くことがある。その場所をつぶさない）。
    if (waiting === null || conversationId !== waiting.from || threadId !== null) {
      return
    }
    generalAfterPopRef.current = null
    if (navigationType !== 'POP') {
      // 人が、その会話をリンクや通知から開いた。
      return
    }
    const { target } = waiting
    navigate(target, { replace: true, state: carryFromList(location.state, null) })
    // 1 つ戻り終わった（場所が替わった）ときだけ動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])

  // ---- 見回り：一覧から消えたのに、書きかけが残っているチャンネル ----
  // 開いていなかったチャンネルが削除された・ほかのタブでプライベートから抜けた・読み込み直す前に消えていた、
  // のどれでも、そのチャンネルに書きかけ・送れていない文が残っていたら、知らせの枠に出す
  // （一覧から消えると、その文を取り出す場所がなくなる。黙って消さない。C-05・Q-65）。
  // 一覧を読めるたびに（stamp）、見たことのあるチャンネルを見回る。
  useEffect(() => {
    if (detail === null) {
      return
    }
    const controller = new AbortController()
    const here = new Set([...visible.map((c) => c.id), ...dms.map((d) => d.id)])
    for (const [id, channel] of knownRef.current) {
      // DM は、チャンネルの削除・抜けるの知らせの対象ではない（DM は一覧から消えない。消えるのは、自分がいなくなったときだけで、
      // そのときは退出の画面が書きかけを出す）。
      if (here.has(id) || channel.dm === true || !hasLeftover(user.id, id)) {
        continue
      }
      if (noticesRef.current.some((n) => n.conversationId === id)) {
        continue
      }
      // 削除されたのか、抜けたのかを、サーバーに確かめる。
      fetchMessages(workspaceId, id, { kind: 'latest' }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted || result.ok || result.error.kind !== 'http') {
            // 読めた（一覧が古いだけ）・確かめられなかった。次に一覧を読めたときに、また見回る。
            return
          }
          if (result.error.code === 'channel_deleted') {
            addNotice({ kind: 'deleted', conversationId: id, name: channel.name })
          } else if (result.error.code === 'not_found' && channel.isPrivate && channel.joined) {
            addNotice({ kind: 'left', conversationId: id, name: channel.name })
          }
        })
        .catch(() => {
          // 確かめられなかった。次に一覧を読めたときに、また見回る。
        })
    }
    return () => controller.abort()
  }, [detail, visible, dms, stamp, user.id, workspaceId, addNotice])

  // 開いていない会話への送信が、「チャンネルの様子が違う」と断られた（削除されていた・入っていなかった）。
  // 文は書きかけに戻っている。一覧を読み直して、上の見回りを動かす
  // （開いている会話の分は、会話の列が同じことを頼んでくる）。
  useEffect(() => {
    const onOutbox = (event: Event) => {
      const outbox = (event as CustomEvent<OutboxDetail>).detail
      if (outbox.userId === user.id && channelReasonOf(outbox.result) !== undefined) {
        void load()
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [user.id, load])

  // ---- DM を始める（F-12・Q-126） ----
  const [startDmOpen, setStartDmOpen] = useState(false)
  const startDmButtonRef = useRef<HTMLButtonElement>(null)
  // ブラウザの「戻る」「進む」で、ほかの場所（パス）へ移ったら、窓も一緒に閉じる（窓だけを閉じる作りにはしない。画面設計書 4.6・4.8）。
  // アプリが自分で移したとき（スマホの幅の一覧の画面のまま広げて、最後の会話へ移る、など）と、
  // 場所の中の印（?at= を外す、など）が変わっただけのときは閉じない（4.8 表 2：広げても窓は残す）。描く途中で前の値と比べて合わせる。
  const [dialogPath, setDialogPath] = useState(location.pathname)
  if (dialogPath !== location.pathname) {
    setDialogPath(location.pathname)
    if (startDmOpen && navigationType === 'POP') {
      setStartDmOpen(false)
    }
  }
  // 閉じたら、フォーカスを「+」へ戻す。戻すのは、窓が画面から消えた書き直しのあと（下の効果）。
  // ここ（押した処理の中）で focus() すると、窓がまだ画面にあって「+」が inert なので、本物のブラウザーでは効かず、
  // フォーカスが body に落ちる（U-05 ⑥・Q-336。PR #40 の差分レビューの指摘）。
  const startDmReturnRef = useRef(false)
  const closeStartDm = useCallback(() => {
    startDmReturnRef.current = true
    setStartDmOpen(false)
  }, [setStartDmOpen])
  useLayoutEffect(() => {
    // 印は closeStartDm（窓の onClose だけが呼ぶ＝窓が出ている間だけ）が立て、窓が閉じたこの書き直しで必ず読んで消す。
    // なので、印が残ったまま次に開くことはない。
    if (startDmOpen || !startDmReturnRef.current) {
      return
    }
    startDmReturnRef.current = false
    focusNoScroll(startDmButtonRef.current)
  }, [startDmOpen])
  // 同じ画面のまま画面ごと移って窓が閉じ（U-05 ④）、窓の中にあったフォーカスの行き場がなくなったら「+」へ（開いたボタン。Q-335）。
  // 移った先の画面がフォーカスを置いていたら、取り上げない。
  const armStartDmRescue = useFocusRescue(() => focusNoScroll(startDmButtonRef.current))
  // DM を開けた（窓・札の「メッセージを送る」）。その DM へ移り、入力欄へフォーカスを置き、一覧を読み直す。
  // 新しい DM は、読み直しが返るまで一覧にない。その間は会話の列が出ず、閉じた窓・札にあったフォーカスの行き場がない
  // （そのすき間にキーを押すと、打った文字がどこにも入らない）。相手はもう分かっているので、一覧の先頭に先に入れて、
  // 会話の列と入力欄をすぐ出す。読み直しが返ったら、サーバーの答えに置き換わる。
  // サーバーは、相手が今のメンバーのときだけ DM を開くので、相手は「いる」として入れる。
  const openStartedDm = useCallback(
    (id: number, person: Person) => {
      requestComposerFocus(id)
      setState((prev) => {
        if (prev.status !== 'ready' || prev.detail.dms.some((d) => d.id === id)) {
          return prev
        }
        const added: DmItem = { id, partner: { ...person, active: true } }
        return { ...prev, detail: { ...prev.detail, dms: [added, ...prev.detail.dms] } }
      })
      load()
      navigate(`/w/${workspaceId}/c/${id}`)
    },
    [load, navigate, workspaceId],
  )

  // ---- URL の会話が、開けるチャンネルの中にないとき ----
  // サーバーに聞いて、削除されたのか（Q-33）・ないのか・一覧が古いだけなのかを確かめる。
  const [probe, setProbe] = useState<Probe | null>(null)
  const [probeCount, setProbeCount] = useState(0)
  // 「一覧が古いだけ」と見て、読み直した会話の番号（読み直しても出ないときに、聞き続けないように）。
  const staleReloadedRef = useRef<number | null>(null)
  // 確かめに失敗した（通信が切れた・サーバーのエラー）。
  // 同じ会話が、前の確かめで「読める DM」と分かっていたら、そのままにする。
  // 一覧の読み直しのたびに確かめ直すので、上書きすると、書いている途中の DM が急にエラーの枠に変わり、
  // 入力欄とフォーカスが消えてしまう。はっきり「ない」（not_found など）と返ったときだけ、上で変える。
  const setProbeFailed = useCallback((id: number, failure: LoadFailure) => {
    setProbe((prev) =>
      prev !== null && prev.id === id && prev.status === 'dm' ? prev : { id, status: 'error', failure },
    )
  }, [setProbe])
  useEffect(() => {
    if (missingId === null) {
      return
    }
    const controller = new AbortController()
    // 読めたら消す理由は、聞く前からあったものだけ（聞いている間に断られた、新しい理由は消さない）。
    const reasonsBefore = placesWithReason(user.id, missingId, [NOT_FOUND_MESSAGE])
    fetchMessages(workspaceId, missingId, { kind: 'latest' }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok && result.data.dmPartner !== null) {
          // 読める DM。一覧にまだないのは、相手が始めた空の DM（Q-127）か、一覧が古いだけ。
          // 届いた相手で、その場で開く（「見つかりません」にしない）。一覧が古いだけのときのために、1 回だけ読み直す。
          // 一覧に出ないので、「見つかりません」の理由は、一覧ではなくここで消す（L-140）。会話の列が出る前に消す。
          for (const place of reasonsBefore) {
            forgetReturnReason(user.id, place)
          }
          setProbe({ id: missingId, status: 'dm', partner: result.data.dmPartner })
          if (staleReloadedRef.current !== missingId) {
            staleReloadedRef.current = missingId
            void load()
          }
          return
        }
        if (result.ok) {
          // 読めた。一覧が古いだけ（作られた・招待されたばかりで、知らせがまだ届いていない）。1 回だけ読み直す。
          if (staleReloadedRef.current !== missingId) {
            staleReloadedRef.current = missingId
            void load()
          } else {
            setProbe({ id: missingId, status: 'notFound' })
          }
          return
        }
        const err = result.error
        const code = err.kind === 'http' ? err.code : undefined
        if (code !== 'channel_deleted' && code !== 'not_found') {
          setProbeFailed(missingId, loadFailureOf(code))
          return
        }
        const known = knownRef.current.get(missingId)
        const wasOpen = shownRef.current === missingId && known !== undefined
        // 開いていた全員に見えるチャンネル（パブリック）が一覧から消え、「見つかりません」と返った：
        // メンバーにとってパブリックが読めなくなるのは削除だけ（ワークスペースから外されたときは、先に退出の画面になる）。
        // 一覧にあるのに読み込みが「見つかりません」だった会話も、場所がそのチャンネルなので、削除と同じに扱う（Q-325）。
        const openPublicGone = code === 'not_found' && wasOpen && !known.isPrivate && known.dm !== true
        if ((code === 'channel_deleted' && wasOpen) || openPublicGone) {
          // 開いていたチャンネルが削除された。全員のチャンネルに移して、知らせを出す（F-33）。
          const notice: ChannelNotice = { kind: 'deleted', conversationId: missingId, name: known.name }
          addNotice(notice)
          goGeneral(notice)
        } else if (code === 'not_found' && wasOpen && known.isPrivate && known.joined && known.dm !== true) {
          // 入っていたプライベートチャンネルが、読めなくなった（ほかのタブで抜けた）。
          const notice: ChannelNotice = { kind: 'left', conversationId: missingId, name: known.name }
          addNotice(notice)
          goGeneral(notice)
        } else {
          setProbe({ id: missingId, status: code === 'channel_deleted' ? 'deleted' : 'notFound' })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        setProbeFailed(missingId, 'network')
      })
    return () => controller.abort()
    // stamp：一覧を読み直したあとにも、まだなければ、もう一度確かめる。
  }, [workspaceId, missingId, user.id, stamp, probeCount, addNotice, goGeneral, setProbeFailed, load])

  // プライベートチャンネルから、この画面で抜けた（A-06）。全員のチャンネルに移して、知らせを出す。
  const handleLeftPrivate = useCallback(
    (left: Conversation) => {
      const notice: ChannelNotice = { kind: 'left', conversationId: left.id, name: left.name }
      addNotice(notice)
      goGeneral(notice)
      load()
    },
    [addNotice, goGeneral, load],
  )

  // 「見つかりません」の画面にする場所か。3 つある：
  //   ワークスペースが見つからない／会話のない場所（/w/3）で、開ける会話が 1 つもない／
  //   会話がこのワークスペースのものではない（サーバーに確かめて、見つからなかった）。
  const currentProbeForNotFound = probe !== null && probe.id === conversationId ? probe : null
  // 今開いている DM。一覧にあればそれ、なければ確かめで分かったもの。
  const dm: DmItem | null =
    listedDm ??
    (currentProbeForNotFound?.status === 'dm' ? { id: currentProbeForNotFound.id, partner: currentProbeForNotFound.partner } : null)
  // 一覧にない DM を開いたときも、見たことのある会話として覚える（キックされたあとの退出の画面で、
  // その DM の書きかけを「〇〇さんとの DM」として出すため。一覧の DM は、上の覚える処理が入れている）。
  const probeDmId = listedDm === null && dm !== null ? dm.id : null
  const probeDmName = listedDm === null && dm !== null ? nameOf(dm.partner.id, dm.partner.displayName) : null
  useEffect(() => {
    if (probeDmId !== null && probeDmName !== null) {
      knownRef.current.set(probeDmId, { name: probeDmName, isPrivate: true, joined: true, dm: true })
      writeKnownChannels(user.id, workspaceId, knownRef.current)
    }
  }, [probeDmId, probeDmName, user.id, workspaceId])
  const notFound =
    state.status === 'notFound' ||
    // 会話のない場所（/w/3）で開ける会話が 1 つもないときは、「見つかりません」にせず一覧の画面のまま出す
    // （チャンネルを作る「+」・DM を始める「+」から進める。全員のチャンネルには必ず入っているので、普通は起きない）。
    (state.status === 'ready' &&
      conversationId !== null &&
      conversation === null &&
      dm === null &&
      currentProbeForNotFound?.status === 'notFound')
  // 「もう一度試す」のあと、読めたが「見つかりません」になった：見出しは出ないので、待つのをやめる
  // （ページごと「見つかりません」の画面に変わる。フォーカスは、ページが変わったときと同じ扱い）。
  // （描画の途中で状態を直す、React の決まった書き方。直したら、すぐ描画し直される。）
  if (notFound && retrying) {
    setRetrying(false)
  }

  // スマホの幅の、名前を出せない画面（退出・読み込めなかった・見つからないワークスペース）の上の
  // 「ワークスペースを選ぶ」（画面設計書 4.1・4.3）。PC の幅では、ワークスペースの列があるので出さない。
  const pickWorkspace = narrow ? (
    <div className="ws-switch-row">
      <WorkspaceSwitcher currentId={workspaceId} name={null} onOpenChange={onSwitcherOpenChange} />
    </div>
  ) : null

  // 画面の形ごとの部品は、決まった名前（key）で並べる（Q-296。Slots の説明を参照）。
  // 名前：pick＝「ワークスペースを選ぶ」の行、gone＝退出の画面、not-found＝見つかりません、list＝一覧の列、
  // start-dm＝「DM を始める」の窓、main＝会話の列、thread＝スレッドの列、redirect＝移り先。
  if (state.status === 'notFound') {
    return (
      <Slots>
        <Fragment key="pick">{pickWorkspace}</Fragment>
        <NotFound key="not-found" />
      </Slots>
    )
  }

  const noticeBoxes =
    notices.length === 0 && shownLeftDrafts.length === 0 ? null : (
      <div className="channel-notices">
        {notices.map((notice) => (
          <NoticeBox
            key={`${notice.kind}:${notice.conversationId}`}
            userId={user.id}
            notice={notice}
            onClose={() => closeNotice(notice)}
          />
        ))}
        {shownLeftDrafts.map((id) => (
          <LeftDraftsNotice
            key={`left-ws:${id}`}
            userId={user.id}
            workspaceId={id}
            name={knownWorkspaceName(user.id, id)}
            onClosed={() => {
              setLeftDrafts((prev) => prev.filter((x) => x !== id))
              // 押したボタンは消える。フォーカスを、今出ている画面の見出しへ移す（画面設計書 4.4）。
              focusScreenTop()
            }}
          />
        ))}
      </div>
    )

  // 検索の場所の条件（S-06）。形が合わないときは、外して置き換える（S-06「場所と入り口」。戻るの履歴は増やさない）。
  const search = searching ? parseSearchConditions(searchParams) : null
  // 移る部品は、画面の中身を描いたまま redirect の場所に置く（Navigate だけを返すと、中身がまるごと外れ、
  // 一覧の検索の欄に打ちかけた文字などが黙って消える）。移るまでの 1 回は、検索の画面だけ描かない
  // （形の崩れた条件のまま探し、移ったあとにもう一度探すことになるため）。
  const searchRedirect =
    search !== null && search.cleaned !== null && state.status !== 'gone' ? (
      <Navigate to={`/w/${workspaceId}/search${search.cleaned === '' ? '' : `?${search.cleaned}`}`} replace state={location.state} />
    ) : null

  // ---- スマホの幅の「←」（画面設計書 4.1・4.2） ----
  // 横の数字：このワークスペースのほかの会話の「DM の未読＋メンション」。未読をまだ読めていないときは出さない（null）。
  let otherBadge: number | null = null
  if (unreadState.status === 'ready') {
    const others = new Map(unreadHere ?? [])
    if (conversationId !== null) {
      others.delete(conversationId)
    }
    otherBadge = workspaceSummary(others).badgeCount
  }
  const backButton = narrow ? <BackToList workspaceId={workspaceId} badgeCount={otherBadge} /> : null
  // 見出しのない画面（検索の結果・削除されたチャンネルの場所・確かめの途中など）は、「←」だけの行を、知らせの枠のすぐ下に置く。
  // 会話の列のどの形でも、知らせの枠は key「notices」、この行は key「back」で置く（Q-296）。位置で見分けると、会話の画面と
  // 確かめの途中の画面を行き来したときに、React が知らせの枠を作り直し、中の書きかけの文やフォーカスが消える。
  // 会話の画面では「←」は見出しの中にあるので、行き来すると「←」は作り直される。フォーカスがあったら、新しい「←」へ移す（下の「同じ部品」）。
  const backRow = narrow ? <div className="ws-back-row">{backButton}</div> : null
  // 知らせの枠を、会話の列の上に出すか（スマホの幅の一覧の画面と、スレッドだけを出している時は、その画面の上に出す。4.4）。
  let mainNotices = noticeBoxes

  let content
  if (state.status === 'gone') {
    // キックされた・やめた（Q-85）。一覧の列と会話の列の代わりに、退出の画面を出す。
    content = (
      <Slots>
        <Fragment key="pick">{pickWorkspace}</Fragment>
        <LeftWorkspaceView
          key="gone"
          userId={user.id}
          workspaceId={workspaceId}
          reason={state.reason}
          name={state.name}
          knownChannels={state.known}
          onStillMember={load}
        />
      </Slots>
    )
  } else if (search !== null && (state.status === 'loading' || state.status === 'error')) {
    // 検索の場所で、一覧（ワークスペースの中身）をまだ読んでいる・読めなかった（S-06「上のまとまり：条件」）。
    // 探すのは一覧を待たずに始めるので、検索の画面は出したままにし、一覧の列の場所に「読み込んでいます…」か
    // 「もう一度試す」を出す（S-05 の一覧の列と同じ出し方・同じ読み直し）。選ぶ箱は「読み込んでいます…」のまま。
    // 読めたあとと同じ名前（key）で置き、読めたときに検索の画面・検索の入力を作り直さない（探し直さない・打ちかけの文字を消さない）。
    content = (
      <Slots>
        {/* スマホの幅では、検索の結果の画面だけを出す（一覧の列は隠す。画面設計書 4.1）。読めなかった理由は、下の会話の列の上に出す。 */}
        <aside key="list" className="ws-list" hidden={narrow}>
          <Fragment key="name-row">
            {state.status === 'error' ? (
              <div className="ws-name-row ws-notice">
                <p role="alert" className="alert-box">
                  {loadFailureMessage(state.failure)}
                </p>
                <button type="button" className="secondary" onClick={retry}>
                  もう一度試す
                </button>
              </div>
            ) : (
              <div className="ws-name-row ws-notice">
                <p role="status" className="sub">
                  読み込んでいます…
                </p>
                {retrying && (
                  <button type="button" className="secondary" onClick={retry} aria-disabled="true">
                    読み込んでいます…
                  </button>
                )}
              </div>
            )}
          </Fragment>
          <SearchEntry key="search-entry" workspaceId={workspaceId} fromList={narrow} />
        </aside>
        <Fragment key="main">
          <section className="ws-main ws-search-main" ref={mainRef} tabIndex={-1}>
            <Fragment key="notices">{mainNotices}</Fragment>
            <Fragment key="back">{backRow}</Fragment>
            <Fragment key="load-error">
              {narrow && state.status === 'error' && (
                // スマホの幅では一覧の列が隠れているので、読めなかった理由と「もう一度試す」をここに出す
                // （選ぶ箱が「読み込んでいます…」のまま止まって見え、理由が分からない、を作らない）。
                <div className="ws-notice">
                  <p role="alert" className="alert-box">
                    {loadFailureMessage(state.failure)}
                  </p>
                  <button type="button" className="secondary" onClick={retry}>
                    もう一度試す
                  </button>
                </div>
              )}
            </Fragment>
            <Fragment key="search">
              {searchRedirect === null && (
                <SearchPane
                  userId={user.id}
                  workspaceId={workspaceId}
                  conditions={search.conditions}
                  joinedChannels={NO_CHANNELS}
                  otherChannels={NO_CHANNELS}
                  dms={NO_DMS}
                  listsLoading
                  onWorkspaceStale={load}
                />
              )}
            </Fragment>
          </section>
        </Fragment>
        <Fragment key="redirect">{searchRedirect}</Fragment>
      </Slots>
    )
  } else if (state.status === 'loading') {
    // スマホの幅では、上に「ワークスペースを選ぶ」（読めなかったときと同じ名前 pick で置き、ボタンを作り直さない。4.1）。
    // スマホの幅では、一覧の場所に薄い仮の行（L-24）。PC の幅は文のまま（一覧の列はまだ出さない。Q-349）。
    const workspaceLoadingMessage = narrow ? (
      <div className="ws-loading-list">
        <LoadingSkeleton kind="list" />
      </div>
    ) : (
      <p role="status" className="sub">
        読み込んでいます…
      </p>
    )
    content = retrying ? (
      // 「もう一度試す」を押したあと。下の「読めなかった」と同じ形（文 message とボタン retry）にして、
      // React が同じボタンをそのまま使うようにする（フォーカスがボタンに残る）。
      <Slots>
        <Fragment key="pick">{pickWorkspace}</Fragment>
        <Fragment key="main">
          <section className="ws-main ws-notice">
            <Fragment key="message">{workspaceLoadingMessage}</Fragment>
            <button key="retry" type="button" className="secondary" onClick={retry} aria-disabled="true">
              読み込んでいます…
            </button>
          </section>
        </Fragment>
      </Slots>
    ) : (
      <Slots>
        <Fragment key="pick">{pickWorkspace}</Fragment>
        <Fragment key="main">
          <section className="ws-main ws-notice">
            <Fragment key="message">{workspaceLoadingMessage}</Fragment>
          </section>
        </Fragment>
      </Slots>
    )
  } else if (state.status === 'error') {
    content = (
      <Slots>
        <Fragment key="pick">{pickWorkspace}</Fragment>
        <Fragment key="main">
          <section className="ws-main ws-notice">
            <p key="message" role="alert" className="alert-box">
              {loadFailureMessage(state.failure)}
            </p>
            <button key="retry" type="button" className="secondary" onClick={retry}>
              もう一度試す
            </button>
          </section>
        </Fragment>
      </Slots>
    )
  } else {
    const current = state.detail
    // スマホの幅の一覧の画面（/w/3。画面設計書 4.1・Q-291）。PC の幅のように最後の会話へは移さず、一覧の列だけを出す。
    // 最後に開いていた会話の覚え書きは変えない（会話を開いたときだけ覚える）。
    // 会話のない場所（/w/3）。スマホの幅では一覧の画面（4.1）。PC の幅では、最後に開いていた会話へ移る
    // （覚えていない・その会話がもう一覧にない（消された・抜けた）ときは、全員のチャンネルへ）。
    // 移るまでの 1 回の描画も、一覧の画面と同じ形で描く（中身を外して <Navigate> だけを返すと、スマホの幅の一覧の画面で
    // 広げたときに、打ちかけの検索の文字・「DM を始める」の窓（返事を待つ途中も）が黙って消える）。
    // 移る部品（redirect）は、決まった名前 redirect で置く。
    // 検索の条件の形が合わないときの移り先（上の searchRedirect）も、同じ場所に置く。
    let redirect: ReactNode = searchRedirect
    const onListPlace = conversationId === null && search === null
    if (onListPlace && !narrow) {
      const remembered = readLastPlace(user.id).conversations[String(workspaceId)]
      const target = visible.find((c) => c.id === remembered) ?? dms.find((d) => d.id === remembered) ?? general ?? visible[0]
      if (target !== undefined) {
        // 置き換えた 1 件に「もとは一覧の場所」の印を付ける。あとで狭めて、「戻る」「進む」でこの 1 件に着いたら、
        // 一覧の画面に戻す（下の「一覧の場所だった 1 件」。画面設計書 4.6）。
        redirect = <Navigate to={`/w/${workspaceId}/c/${target.id}`} replace state={{ listPlace: true }} />
      }
      // 開ける会話が 1 つもないときは、一覧の画面のまま（全員のチャンネルには必ず入っているので、普通は起きない）。
    }
    const listScreen = onListPlace
    const currentProbe = probe !== null && probe.id === conversationId ? probe : null
    if (conversation === null && dm === null && currentProbe?.status === 'notFound') {
      // このワークスペースの会話ではない（ほかのワークスペースの会話の番号・ない番号・入っていないプライベート）。
      // スマホの幅では、会話の画面として出し、「←」で一覧へ戻れるようにする（画面設計書 4.1）。
      return (
        <Slots>
          <Fragment key="back">{backRow}</Fragment>
          <NotFound key="not-found" />
        </Slots>
      )
    }

    const joinedChannels = visible.filter((c) => c.joined)
    const otherChannels = visible.filter((c) => !c.joined)
    // 未読のある会話は、名前を太字にし、右端に丸を出し、読み上げに「（未読あり）」を足す（F-41。画面設計書 S-05「一覧の列の細かいところ」）。
    // 丸は、太さの差だけでは開いている会話（もともと太字）と見分けにくいため。
    // 入っていないパブリックチャンネルは、サーバーが数えないので、ここにも出ない。
    const channelLink = (c: Conversation) => {
      const unread = (unreadHere?.get(c.id)?.count ?? 0) > 0
      // 自分宛てのメンションの数（F-42）。あれば、未読の丸の代わりに「@数」を出す（未読がなくても出す。Q-167）。
      const mentions = unreadHere?.get(c.id)?.mentionCount ?? 0
      // 読み上げに足す文（S-05。設計書の文と一字一句そろえるため、4 つの形をそのまま書く）。
      const mentionText = unread
        ? mentions >= 100
          ? '（未読あり・メンション 99 件以上）'
          : `（未読あり・メンション ${mentions} 件）`
        : mentions >= 100
          ? '（メンション 99 件以上）'
          : `（メンション ${mentions} 件）`
      return (
        <li key={c.id}>
          <Link
            to={`/w/${workspaceId}/c/${c.id}`}
            {...listLinkProps}
            aria-current={c.id === conversationId ? 'page' : undefined}
            className={unread ? 'ws-unread' : undefined}
          >
            <span className="ws-channel-name">
              {c.isPrivate ? <Lock /> : '# '}
              {c.name}
            </span>
            {mentions > 0 ? (
              <>
                {/* 色だけに頼らないよう、数字の前に「@」を付ける（S-05）。 */}
                <span className="unread-count mention-count" aria-hidden="true">
                  @{countLabel(mentions)}
                </span>
                <span className="visually-hidden">{mentionText}</span>
              </>
            ) : (
              unread && (
                <>
                  <span className="ws-channel-dot" aria-hidden="true" />
                  <span className="visually-hidden">（未読あり）</span>
                </>
              )
            )}
          </Link>
        </li>
      )
    }

    // スレッドの列を開いているか（チャンネルか DM を開いているときだけ。DM でも返信できる。F-14「会話の本流」）。
    let thread = null
    if (threadId !== null && conversation !== null) {
      thread = (
        <ThreadPane
          // 会話か親が変わったら、中の状態を作り直す（前のスレッドの返信・書きかけを出さない）。
          key={`thread-${conversation.id}-${threadId}-${threadJumpToken}`}
          onDeleteFailedAway={deleteFailedAway(conversation.id, `#${conversation.name}`)}
          awayPlace={`#${conversation.name}`}
          jumpTo={opensMiddle(nextThreadJump) ? threadJumpAt : null}
          onJumpSettled={settleThreadJump}
          onOwnSend={noteThreadSend}
          user={user}
          workspaceId={workspaceId}
          conversation={conversation}
          parentId={threadId}
          canDeleteOthers={current.isOwner}
          onClose={() => closeThread(conversation.id)}
          alone={threadAlone}
          notices={threadAlone ? noticeBoxes : null}
          onChannelsStale={load}
          onStartedDm={openStartedDm}
        />
      )
    } else if (threadId !== null && dm !== null) {
      thread = (
        <ThreadPane
          key={`thread-${dm.id}-${threadId}-${threadJumpToken}`}
          onDeleteFailedAway={deleteFailedAway(dm.id, `${dm.partner.displayName}さんとの DM`)}
          awayPlace={`${dm.partner.displayName}さんとの DM`}
          jumpTo={opensMiddle(nextThreadJump) ? threadJumpAt : null}
          onJumpSettled={settleThreadJump}
          onOwnSend={noteThreadSend}
          user={user}
          workspaceId={workspaceId}
          // DM は、いつも入っている。名前は使わず、dmPartner の表示名を出す。
          conversation={{ id: dm.id, name: dm.partner.displayName, isPrivate: true, joined: true }}
          dmPartner={dm.partner}
          parentId={threadId}
          // DM のメッセージは、オーナーも消せない（F-12・F-13。会話の列と同じ）。
          canDeleteOthers={false}
          onClose={() => closeThread(dm.id)}
          alone={threadAlone}
          notices={threadAlone ? noticeBoxes : null}
          onChannelsStale={load}
          onStartedDm={openStartedDm}
        />
      )
    }

    // スマホの幅の一覧の画面と、スレッドだけを出している画面では、知らせの枠をその画面の上に出す（会話の列には出さない。画面設計書 4.4・4.13）。
    if ((narrow && listScreen) || (threadAlone && !listScreen && thread !== null && search === null)) {
      mainNotices = null
    }

    let main
    if (listScreen) {
      // スマホの幅の一覧の画面。会話の列もスレッドの列も出さない（/w/3 に thread があっても使わない。画面設計書 4.8）。
      thread = null
      main = null
    } else if (search !== null) {
      // 検索の結果（S-06）。会話の列の場所に出す（Q-222）。スレッドの列は出さない。
      thread = null
      main = (
        <section className="ws-main ws-search-main" ref={mainRef} tabIndex={-1}>
          <Fragment key="notices">{mainNotices}</Fragment>
          <Fragment key="back">{backRow}</Fragment>
          {/* 読み込み途中の形と同じ名前 search で置く。違うと、ワークスペースを読めた瞬間に検索の画面が作り直され、
              探し直しになり、フォーカスも失う。 */}
          <Fragment key="search">
            {searchRedirect === null && (
              <SearchPane
                userId={user.id}
                workspaceId={workspaceId}
                conditions={search.conditions}
                joinedChannels={joinedChannels}
                otherChannels={otherChannels}
                dms={dms}
                onWorkspaceStale={load}
              />
            )}
          </Fragment>
        </section>
      )
    } else if (conversation !== null) {
      // 1100px より狭い窓では、スレッドの列を、会話の列の代わりに出す（画面設計書 4.13。Q-118・Q-648）。
      // 会話の列は外さずに隠す：外すと、閉じたときに作り直しになり、一覧の読み込みが終わる前は
      // 押した「スレッドで返信」がまだなく、フォーカスを戻せない（12-11 に実物の画面で見つけた）。
      const hideMain = thread !== null && threadAlone
      main = (
        <section className="ws-main" ref={mainRef} tabIndex={-1} hidden={hideMain}>
          <Fragment key="notices">{mainNotices}</Fragment>
          {/* key に会話の番号を渡して、会話を切り替えたら、確かめ・エラーの表示を作り直す。 */}
          <ConversationHeader
            key={`header-${conversation.id}`}
            workspaceId={workspaceId}
            conversation={conversation}
            headingRef={mainHeadingRef}
            onChanged={load}
            onLeftPrivate={handleLeftPrivate}
            onLeaveFailedAway={(c, error) => failAway(`leave:${c.id}`, `#${c.name} から抜けられませんでした。`, error)}
            onMoveFocusLost={focusConversationInOrder}
            back={backButton}
          />
          {/* key に会話の番号を渡して、会話を切り替えたら、一覧と入力欄を作り直す。 */}
          <MessagePane
            key={`messages-${conversation.id}-${mainJumpToken}`}
            onDeleteFailedAway={deleteFailedAway(conversation.id, `#${conversation.name}`)}
            awayPlace={`#${conversation.name}`}
            jumpTo={opensMiddle(nextMainJump) ? jumpAt : null}
            onJumpSettled={settleMainJump}
            onOwnSend={noteMainSend}
            user={user}
            workspaceId={workspaceId}
            conversationId={conversation.id}
            joined={conversation.joined}
            // @ の候補と @channel の確かめ（F-18・A-10）に使う、チャンネルの名前と人数。
            mentionScope={{ kind: 'channel', name: conversation.name, memberCount: conversation.memberCount }}
            // オーナーは、チャンネルのほかの人のメッセージも消せる（A-01）。DM では false を渡す（下）。
            canDeleteOthers={current.isOwner}
            onFocusHeading={() => focusNoScroll(mainHeadingRef.current ?? mainRef.current)}
            onChannelsStale={load}
            onOpenThread={(messageId, from) => openThread(conversation.id, messageId, from)}
            // 開いているスレッドの分の「行き場のなくなった文」は、その列が出す（本流には、閉じたスレッドの分を出す。Q-125）。
            openThreadId={threadId}
            onStartedDm={openStartedDm}
            // スレッドだけを出している間は、本流は隠れている（見ていない。既読にしない。Q-152）。
            concealed={thread !== null && threadAlone}
          />
        </section>
      )
    } else if (dm !== null) {
      // DM でも、1100px より狭い窓では、スレッドの列を会話の列の代わりに出す（上のチャンネルと同じ。Q-118・Q-124・Q-648）。
      main = (
        <section className="ws-main" ref={mainRef} tabIndex={-1} hidden={thread !== null && threadAlone}>
          <Fragment key="notices">{mainNotices}</Fragment>
          <DmHeader key={`dm-header-${dm.id}`} dm={dm} headingRef={mainHeadingRef} back={backButton} />
          {/* key に会話の番号を渡して、会話を切り替えたら、一覧と入力欄を作り直す。 */}
          <MessagePane
            key={`messages-${dm.id}-${mainJumpToken}`}
            onDeleteFailedAway={deleteFailedAway(dm.id, `${dm.partner.displayName}さんとの DM`)}
            awayPlace={`${dm.partner.displayName}さんとの DM`}
            jumpTo={opensMiddle(nextMainJump) ? jumpAt : null}
            onJumpSettled={settleMainJump}
            onOwnSend={noteMainSend}
            user={user}
            workspaceId={workspaceId}
            conversationId={dm.id}
            joined
            // DM のメッセージは、オーナーも消せない（F-12・F-13）。
            canDeleteOthers={false}
            dmPartnerGone={!dm.partner.active}
            mentionScope={{ kind: 'dm', partner: dm.partner }}
            onFocusHeading={() => focusNoScroll(mainHeadingRef.current ?? mainRef.current)}
            onChannelsStale={load}
            onOpenThread={(messageId, from) => openThread(dm.id, messageId, from)}
            openThreadId={threadId}
            onStartedDm={openStartedDm}
            concealed={thread !== null && threadAlone}
          />
        </section>
      )
    } else if (conversationId !== null && currentProbe?.status === 'deleted') {
      // 削除されたチャンネルの場所を、あとから開いた（Q-33）。一覧の列は出したまま、会話の列に知らせる。
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          <Fragment key="notices">{mainNotices}</Fragment>
          <Fragment key="back">{backRow}</Fragment>
          <p key="message" role="alert" className="alert-box">
            このチャンネルは削除されました。
          </p>
          {/* 残っている書きかけ。上の知らせの枠にもう出ているときは、2 つ並べない。 */}
          <Fragment key="leftover">
            {!notices.some((n) => n.conversationId === conversationId) && (
              <Leftover userId={user.id} conversationId={conversationId} />
            )}
          </Fragment>
          <Fragment key="general">
            {general !== null && (
              <p>
                <OnceLink to={`/w/${workspaceId}/c/${general.id}`}>#{general.name} へ</OnceLink>
              </p>
            )}
          </Fragment>
        </section>
      )
    } else if (currentProbe?.status === 'error') {
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          <Fragment key="notices">{mainNotices}</Fragment>
          <Fragment key="back">{backRow}</Fragment>
          <p key="message" role="alert" className="alert-box">
            {loadFailureMessage(currentProbe.failure)}
          </p>
          <button
            key="retry"
            type="button"
            className="secondary"
            onClick={() => {
              // このボタンは、押すと消える。フォーカスを、会話の列へ移す。
              focusNoScroll(mainRef.current)
              setProbe(null)
              setProbeCount((n) => n + 1)
            }}
          >
            もう一度試す
          </button>
        </section>
      )
    } else {
      // サーバーに確かめている途中。会話の列の読み込み中と同じ薄い仮の行を出す（確かめのあとの読み込みとの間に、文をはさまない。Q-349）。
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          <Fragment key="notices">{mainNotices}</Fragment>
          <Fragment key="back">{backRow}</Fragment>
          <Fragment key="message">
            <LoadingSkeleton kind="conversation" />
          </Fragment>
        </section>
      )
    }

    content = (
      <Slots>
        {/* スマホの幅では、一覧の画面のときだけ出す。会話の画面などでは、外さずに隠す
            （「←」で戻ったときに、スクロールの位置と検索の入力が残るように。画面設計書 4.1）。 */}
        <aside key="list" className="ws-list" hidden={narrow && !listScreen}>
          {/* スマホの幅の一覧の画面の知らせの枠（4.4）。 */}
          <Fragment key="notices">{listScreen ? noticeBoxes : null}</Fragment>
          <div key="name-row" className="ws-name-row">
            {/* tabIndex -1：プログラムからフォーカスを移せる（「もう一度試す」で読めたあとの行き先）。 */}
            <h1 className="ws-name" ref={workspaceHeadingRef} tabIndex={-1}>
              {/* スマホの幅では、名前を押すとワークスペースの一覧が出るボタンにする（4.3）。 */}
              {narrow ? (
                <WorkspaceSwitcher currentId={workspaceId} name={current.workspace.name} onOpenChange={onSwitcherOpenChange} />
              ) : (
                current.workspace.name
              )}
            </h1>
            {/* 設定への入り口は、オーナーにだけ出す（S-07。本当の守りは、サーバーと設定の画面の側にある）。 */}
            {current.isOwner && (
              // 「ワークスペースから来た」の印：設定の画面の「戻る」が、履歴を 1 つ戻る（Q-300）。
              <OnceLink to={`/w/${workspaceId}/settings`} state={FROM_WORKSPACE_STATE} className="ws-settings-link">
                設定
              </OnceLink>
            )}
          </div>
          <SearchEntry key="search-entry" workspaceId={workspaceId} fromList={narrow} />
          <nav key="channels" aria-label="チャンネル" className="ws-channels">
            <div className="ws-channels-head">
              <h2 tabIndex={-1}>チャンネル</h2>
              {/* 「+」は、オーナーにだけ出す。上限のときも出したままにする（押すと設定の画面に移り、理由が分かる）。 */}
              {current.isOwner && (
                <OnceLink
                  to={`/w/${workspaceId}/settings#new-channel`}
                  state={FROM_WORKSPACE_STATE}
                  className="ws-channel-add"
                  aria-label="チャンネルを作る"
                  title="チャンネルを作る"
                >
                  <span aria-hidden="true">+</span>
                </OnceLink>
              )}
            </div>
            <ul>{joinedChannels.map(channelLink)}</ul>
            {/* 入っていないパブリックチャンネル。1 つもないときは、見出しも出さない。 */}
            {otherChannels.length > 0 && (
              <>
                <h2 id="other-channels-heading">ほかのチャンネル</h2>
                <ul className="ws-channels-other" aria-labelledby="other-channels-heading">
                  {otherChannels.map(channelLink)}
                </ul>
              </>
            )}
          </nav>
          <nav key="dms" aria-label="ダイレクトメッセージ" className="ws-channels ws-dms">
            <div className="ws-channels-head">
              <h2 tabIndex={-1}>ダイレクトメッセージ</h2>
              <button
                type="button"
                className="ws-channel-add"
                ref={startDmButtonRef}
                aria-label="DM を始める"
                title="DM を始める"
                onClick={() => setStartDmOpen(true)}
              >
                <span aria-hidden="true">+</span>
              </button>
            </div>
            {dms.length > 0 && (
              <ul>
                {dms.map((d) => {
                  // 未読の数（F-41）に、未読に入らない自分宛てのメンション（関わっていないスレッドの返信。Q-176）を足す。
                  // サーバーは、未読に入る分をメンションの数から除いているので、二重にならない。100 以上は「99+」（Q-158）。
                  const u = unreadHere?.get(d.id)
                  const count = (u?.count ?? 0) + (u?.mentionCount ?? 0)
                  const many = count >= 100
                  const classes = [d.partner.active ? '' : 'ws-dm-gone', count > 0 ? 'ws-unread' : ''].filter((s) => s !== '')
                  const partnerName = nameOf(d.partner.id, d.partner.displayName)
                  return (
                    <li key={d.id}>
                      <Link
                        to={`/w/${workspaceId}/c/${d.id}`}
                        {...listLinkProps}
                        aria-current={d.id === conversationId ? 'page' : undefined}
                        // 相手がいない DM は、薄い色にし、読み上げで分かるようにする（Q-129）。
                        className={classes.length > 0 ? classes.join(' ') : undefined}
                        aria-label={
                          d.partner.active
                            ? undefined
                            : count === 0
                              ? `${partnerName}（ワークスペースにいません）`
                              : many
                                ? `${partnerName}（ワークスペースにいません・未読 99 件以上）`
                                : `${partnerName}（ワークスペースにいません・未読 ${count} 件）`
                        }
                      >
                        <PersonAvatar userId={d.partner.id} displayName={d.partner.displayName} size={24} />
                        <span className="ws-dm-name">{partnerName}</span>
                        {count > 0 && (
                          <>
                            <span className="unread-count" aria-hidden="true">
                              {countLabel(count)}
                            </span>
                            {d.partner.active && (
                              <span className="visually-hidden">{many ? '（未読 99 件以上）' : `（未読 ${count} 件）`}</span>
                            )}
                          </>
                        )}
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </nav>
          {/* 自分のアバター・名前とステータスは、自分の設定の画面（S-08）への入り口（S-05「一覧の列」）。
              ログアウトは、ここにも残す（S-08 にもある）。 */}
          <div key="me" className="ws-me">
            <SelfLink user={user} />
            <LogoutButton />
          </div>
        </aside>
        {/* 「DM を始める」の窓は、一覧の列の外に置く。スマホの幅に狭めて一覧の列が隠れても、窓は見えたまま
            （フォーカスも窓の中のまま。画面設計書 4.6）。 */}
        <Fragment key="start-dm">
          {startDmOpen && (
            <StartDmDialog
              workspaceId={workspaceId}
              selfId={user.id}
              onClose={closeStartDm}
              onMoved={() => {
                armStartDmRescue()
                setStartDmOpen(false)
              }}
              onStarted={(id, person) => {
                setStartDmOpen(false)
                openStartedDm(id, person)
              }}
              onWorkspaceStale={load}
              opener={() => startDmButtonRef.current}
            />
          )}
        </Fragment>
        <Fragment key="main">{main}</Fragment>
        <Fragment key="thread">{thread}</Fragment>
        {/* PC の幅で会話のない場所に着いたときの移り先（上の redirect）。中身を外さずに移る。 */}
        <Fragment key="redirect">{redirect}</Fragment>
      </Slots>
    )
  }

  return content
}

// その会話（本流と、そのスレッドの全部）のうち、断られた理由として reasons のどれかを覚えている場所。
function placesWithReason(userId: number, conversationId: number, reasons: readonly string[]): DraftPlace[] {
  return [conversationId, ...threadPlacesOf(userId, conversationId)].filter((place) =>
    reasons.includes(readMessageDraft(userId, place).returnedError ?? ''),
  )
}

// 覚えてある、断られた理由を消す。戻ってきた文は残す。出している画面には、覚えが変わった知らせで伝わる。
function forgetReturnReason(userId: number, place: DraftPlace): void {
  writeMessageDraft(userId, place, { ...readMessageDraft(userId, place), returnedError: undefined })
}

function clearReturnReasons(userId: number, conversationId: number, reasons: readonly string[]): void {
  for (const place of placesWithReason(userId, conversationId, reasons)) {
    forgetReturnReason(userId, place)
  }
}

// 会話に残っている文（書きかけ・送れていない文）を、選んでコピーできる形で出す（Q-65）。なければ、何も出さない。
function Leftover({ userId, conversationId }: { userId: number; conversationId: number }) {
  const [text, setText] = useState(() => leftoverText(userId, conversationId))
  // 付けていた添付の名前（F-16）。送っていた添付は、断られると入力欄の見本に戻るので、文と一緒に読み直す。
  const [fileNames, setFileNames] = useState(() => leftoverFileNames(userId, conversationId))
  // 送っている途中だった文は、あとから「送れなかった」と分かって、書きかけに戻ってくる。そのときに読み直す。
  useEffect(() => {
    const onOutbox = (event: Event) => {
      const detail = (event as CustomEvent<OutboxDetail>).detail
      if (detail.userId === userId && detail.conversationId === conversationId) {
        setText(leftoverText(userId, conversationId))
        setFileNames(leftoverFileNames(userId, conversationId))
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [userId, conversationId])

  if (text === '' && fileNames.length === 0) {
    return null
  }
  const hintId = `leftover-hint-${conversationId}`
  return (
    <div className="leftover">
      <p id={hintId}>書きかけの文がありました。要るときは、コピーしてください。</p>
      {/* 書き換えられない入力に出す（選んでコピーできるように）。押すと、全部を選ぶ。 */}
      {text !== '' && (
        <textarea
          readOnly
          aria-label="書きかけの文"
          aria-describedby={hintId}
          rows={Math.min(Math.max(text.split('\n').length, 2), 6)}
          value={text}
          onFocus={(e) => e.currentTarget.select()}
        />
      )}
      <LeftoverFiles names={fileNames} />
    </div>
  )
}

// 会話の列の上の知らせ 1 つ。
function NoticeBox({ userId, notice, onClose }: { userId: number; notice: ChannelNotice; onClose: () => void }) {
  return (
    <div className="info-box channel-notice">
      {/* 読み上げる道具に伝えるのは、この 1 文だけ（下の入力とボタンは、知らせの中身にしない）。 */}
      {/* tabIndex -1：プログラムからフォーカスを移せる（開いていたチャンネルが消えて、全員のチャンネルへ移ったあとの行き先）。 */}
      <p role="status" tabIndex={-1} data-notice={`${notice.kind}:${notice.conversationId}`}>
        {notice.kind === 'deleted' ? `#${notice.name} は削除されました` : `#${notice.name} から抜けました`}
      </p>
      {/* 削除された・抜けたチャンネルは、もう開けない。残っていた書きかけ・送れていない文を、ここに出す（Q-65）。 */}
      <Leftover userId={userId} conversationId={notice.conversationId} />
      <button type="button" className="secondary" onClick={onClose}>
        閉じる
      </button>
    </div>
  )
}

// 一覧の列の一番下の自分：アバター・名前とステータス（S-05「一覧の列」）。押すと自分の設定（S-08）。
// 読み上げは「自分の設定（〇〇）」だけ（アバターは横に名前があるので読まない。ステータスは S-08 で読める）。
function SelfLink({ user }: { user: User }) {
  const me = usePerson(user.id, { displayName: user.displayName, loginId: user.loginId })
  const status = [me.statusEmoji, me.statusText].filter((s) => s !== '').join(' ')
  return (
    <OnceLink to="/me" className="ws-me-name" aria-label={`自分の設定（${me.displayName}）`}>
      <Avatar userId={me.id} displayName={me.displayName} avatarUrl={me.avatarUrl} size={24} />
      <span className="ws-me-text">
        {/* 1 行に入らないと「…」で省くので、マウスを乗せると全部見えるようにする（F-03「長い名前」）。 */}
        <span className="ws-me-display" title={me.displayName}>
          {me.displayName}
        </span>
        {status !== '' && (
          <span className="ws-me-status sub" title={status}>
            {status}
          </span>
        )}
      </span>
    </OnceLink>
  )
}

// 会話の列の上：名前・説明・メンバーの数・「チャンネルから抜ける」（画面設計書の S-05）。
// DM の見出し（画面設計書の S-05「DM を開いているとき」）。相手の表示名と「@〇〇」。人数・抜けるは出さない。
function DmHeader({ dm, headingRef, back }: { dm: DmItem; headingRef: RefObject<HTMLHeadingElement | null>; back: ReactNode }) {
  return (
    <header className="ws-main-header">
      {/* スマホの幅の「←」（画面設計書 4.1）。名前の左に置く。 */}
      {back}
      <div className="ws-main-title">
        {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（押したボタンが消えたあとの行き先）。 */}
        <h2 ref={headingRef} tabIndex={-1}>
          <PersonName userId={dm.partner.id} displayName={dm.partner.displayName} loginId={dm.partner.loginId} />{' '}
          <span className="sub">@{dm.partner.loginId}</span>
        </h2>
      </div>
    </header>
  )
}

const LEAVE_FAILED = 'チャンネルから抜けられませんでした。少ししてから、もう一度試してください。'

function ConversationHeader({
  workspaceId,
  conversation,
  headingRef,
  onChanged,
  onLeftPrivate,
  onLeaveFailedAway,
  onMoveFocusLost,
  back,
}: {
  workspaceId: number
  conversation: Conversation
  headingRef: RefObject<HTMLHeadingElement | null>
  // 人数・入っているかが変わった・チャンネルの様子が違っていたときに呼ぶ（外側が、チャンネルの一覧を読み直す）。
  onChanged: () => void
  // プライベートチャンネルから抜けたときに呼ぶ（外側が、全員のチャンネルに移して、知らせを出す）。
  onLeftPrivate: (left: Conversation) => void
  // 返事を待つ間に別の会話へ移ったあとに、抜けられなかったと分かったときに呼ぶ（外側が、移った先の画面に知らせを出す）。
  // 返事を待つ間に画面ごと移ったあとの失敗。error はサーバーの断り（なければ null）。文と理由は外側が決める（4.8）。
  onLeaveFailedAway: (conversation: Conversation, error: ApiError | null) => void
  // 同じ会話のまま画面ごと移って確かめ・メンバーの窓が閉じ、行き場がなくなったときに、会話の画面の順に移す（外側が持つ。Q-335）。
  onMoveFocusLost: () => void
  // スマホの幅の「←」（PC の幅では null）。
  back: ReactNode
}) {
  const [confirming, setConfirming] = useState(false)
  const [leaving, setLeaving] = useState(false)
  // 押した瞬間に読むための写し（2 回押しで、2 回送らないように）。
  const leavingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  // うまくいった操作の知らせ（読み上げる道具に伝える）。
  const [notice, setNotice] = useState('')
  const [membersOpen, setMembersOpen] = useState(false)

  const aliveRef = useAliveRef()
  // 「押した時と同じ場所に、まだいるか」の札（U-02。返事を待つ間に通知などで移ったら、返事で画面を動かさない）。
  const takeTicket = usePlaceTicket()
  // 抜けられたら、枠の古い「抜けられませんでした」を消す（鍵は外側の onLeaveFailedAway と同じ形。Q-345 の 4）。
  const doneAway = useAwayDone()

  const leaveButtonRef = useRef<HTMLButtonElement>(null)
  const membersButtonRef = useRef<HTMLButtonElement>(null)
  // 画面を書き直したあとに、フォーカスを移す先（ボタンを画面から消す前に、移す先を決めておく）。
  // 確かめを開いたときの問いの文へのフォーカスは、ConfirmBox が移す。
  const focusAfterRef = useRef<'leave' | 'members' | null>(null)
  // フォーカスが、この見出しの行（人数・「抜ける」・確かめ）の中にあるか。
  // ボタンが画面から消えたとき、ブラウザは「フォーカスが外れた」という合図を出さないことがあるので、
  // 「中にあった」ことは残る。それを、下で「消えたボタンにフォーカスがあった」印に使う。
  const focusInsideRef = useRef(false)
  // 同じ会話のまま画面ごと移ってメンバーの窓が閉じ、中にあったフォーカスの行き場がなくなったら、会話の画面の順に移す（Q-335）。
  // 下の「消えたボタンにフォーカスがあった」の見張り（会話の名前へ）より先に動くよう、ここで作る（効果は書いた順に動く）。
  const armMembersRescue = useFocusRescue(onMoveFocusLost)
  useLayoutEffect(() => {
    const target = focusAfterRef.current
    focusAfterRef.current = null
    if (target === 'leave') {
      focusNoScroll(leaveButtonRef.current)
    } else if (target === 'members') {
      focusNoScroll(membersButtonRef.current)
    } else if (
      target === null &&
      // 窓（メンバー）が開いている間は、窓が自分でフォーカスを守る。
      !membersOpen &&
      focusInsideRef.current &&
      (document.activeElement === null || document.activeElement === document.body)
    ) {
      // フォーカスのあったボタンが、押していないのに消えた（ほかのタブで抜けた・一覧を読み直したら入っていなかった）。
      // 行き場をなくさないように、会話の名前へ移す。
      focusInsideRef.current = false
      focusNoScroll(headingRef.current)
    }
  })

  const canLeave = conversation.joined && !conversation.isGeneral
  // 「抜ける」が画面から消える（入っていないと分かった）ときに、確かめが開いたままなら、閉じる。
  if (!canLeave && confirming) {
    setConfirming(false)
  }

  async function handleLeave() {
    if (leavingRef.current) {
      return
    }
    leavingRef.current = true
    setLeaving(true)
    setError(null)
    setNotice('')
    // 押した時の場所の札。返事を待つ間に、人が自分でほかへ移ったかを、返事のあとに見る。
    const stillHere = takeTicket()
    // 失敗を出す。もう移っていたら、見出しの下ではなく、移った先の画面に、どのチャンネルかを添えて出す（U-02。黙って捨てない）。
    const showLeaveFailure = (message: string, error: ApiError | null) => {
      if (stillHere()) {
        setError(message)
        return
      }
      onLeaveFailedAway(conversation, error)
    }
    try {
      const result = await leaveChannel(workspaceId, conversation.id)
      if (result.ok) {
        doneAway(`leave:${conversation.id}`)
        if (!stillHere()) {
          // 返事を待つ間に、ほかの画面へ移っていた。移った先は動かさない（U-02）。
          // 抜けたことは、外側が一覧を読み直して、一覧の表示にだけ出す。
          onChanged()
          return
        }
        if (conversation.isPrivate) {
          // プライベートは、もう読めない。外側が、全員のチャンネルに移す。
          onLeftPrivate(conversation)
          return
        }
        // パブリックは、開いたまま。外側が一覧を読み直すと、入力欄の場所が「参加する」に変わる。
        onChanged()
        if (aliveRef.current) {
          setConfirming(false)
          setNotice('チャンネルから抜けました。')
          // 押したボタンは、このあと消える。フォーカスを、会話の名前へ移す。
          focusNoScroll(headingRef.current)
        }
        return
      }
      const err = result.error
      if (err.kind === 'http' && (err.code === 'channel_deleted' || err.code === 'not_found')) {
        // 削除されていた・ワークスペースから外れていた。外側が読み直して、今の様子に合わせる。
        onChanged()
      }
      showLeaveFailure(actionErrorMessage(err, LEAVE_FAILED), err)
    } catch {
      showLeaveFailure(LEAVE_FAILED, null)
    } finally {
      leavingRef.current = false
      if (aliveRef.current) {
        setLeaving(false)
      }
    }
  }

  function pressLeave() {
    if (conversation.isPrivate) {
      // プライベートは、また入るのに招待が要る。先に確かめる（Q-58）。
      setError(null)
      setNotice('')
      setConfirming(true)
      return
    }
    // パブリックは、すぐ入り直せるので、確かめずに抜ける。
    void handleLeave()
  }

  // 確かめを閉じる（やめる・Esc・画面ごと移った）。返事待ちの間のやめる・Esc は、ConfirmBox が止める。
  // やめる・Esc のあとに「チャンネルから抜ける」へ戻すのは、ConfirmBox（閉じた書き直しの直後。この見出しの効果より先に動くので、
  // 下の「フォーカスのあったボタンが消えた」の見張りは、フォーカスがもうボタンにあるのを見て、何もしない）。
  function closeConfirm() {
    setConfirming(false)
  }

  const closeMembers = useCallback(() => {
    focusAfterRef.current = 'members'
    setMembersOpen(false)
  }, [])

  const memberLabel = `メンバー ${conversation.memberCount} 人`

  return (
    <header
      className="ws-main-header"
      onFocus={() => {
        focusInsideRef.current = true
      }}
      onBlur={(e) => {
        // 自分で、この行の外へ移った。
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) {
          focusInsideRef.current = false
        }
      }}
    >
      {/* スマホの幅の「←」（画面設計書 4.1）。名前の左に置く。 */}
      {back}
      <div className="ws-main-title">
        {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（押したボタンが消えたあとの行き先）。 */}
        <h2 ref={headingRef} tabIndex={-1}>
          {conversation.isPrivate ? <Lock /> : '# '}
          {conversation.name}
        </h2>
        {conversation.description !== '' && <p className="sub ws-main-description">{conversation.description}</p>}
      </div>
      <div className="ws-main-actions">
        {conversation.isPrivate && conversation.joined ? (
          <button type="button" className="secondary" ref={membersButtonRef} onClick={() => setMembersOpen(true)}>
            {memberLabel}
          </button>
        ) : (
          <span className="sub">{memberLabel}</span>
        )}
        {canLeave && !confirming && (
          // 送っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。
          <button
            type="button"
            className="secondary"
            ref={leaveButtonRef}
            aria-disabled={leaving}
            onClick={pressLeave}
          >
            {leaving ? '抜けています…' : 'チャンネルから抜ける'}
          </button>
        )}
      </div>
      {/* 確かめは、出さない間も置いておく（閉じたあとに「チャンネルから抜ける」へフォーカスを戻すため。ConfirmBox）。 */}
      <ConfirmBox
          open={canLeave && confirming}
          className="ws-main-confirm"
          question={`#${conversation.name} から抜けますか？ また入るには、入っている人からの招待が要ります。`}
          actLabel="抜ける"
          busyLabel="抜けています…"
          busy={leaving}
          onAct={() => void handleLeave()}
          onClose={closeConfirm}
          returnFocus={() => leaveButtonRef.current}
          // 同じ会話のまま移って閉じ、行き場がなくなったら、会話の画面の順（メッセージの枠 → 入力欄 → 会話の名前。Q-335）。
          onMoveFocusLost={onMoveFocusLost}
        />
      {error !== null && (
        <p role="alert" className="alert-box ws-main-alert">
          {error}
        </p>
      )}
      {/* 入れ物は、いつも画面に置いておく（知らせと一緒に足すと、読み上げる道具が読まないことがある）。
          role="status" ではなく aria-live にする（読まれ方は同じ）。会話の列の「読み込んでいます…」（role="status"）と、
          空の入れ物を取り違えないようにするため。 */}
      <p aria-live="polite" className="sub status-line">
        {notice}
      </p>
      {membersOpen && conversation.isPrivate && conversation.joined && (
        <MembersDialog
          workspaceId={workspaceId}
          conversationId={conversation.id}
          channelName={conversation.name}
          onClose={closeMembers}
          onMoved={() => {
            armMembersRescue()
            setMembersOpen(false)
          }}
          onChanged={onChanged}
        />
      )}
    </header>
  )
}

// ワークスペースの列（左端）。入っているワークスペースの印を、入った順に並べる（F-21）。
function WorkspaceRail({ currentId }: { currentId: number }) {
  const { state, refresh } = useWorkspaces()
  const { state: unreadState } = useUnread()
  const navRef = useRef<HTMLElement>(null)
  // 「読み込み直す」を押したか。読めるとボタンが消えるので、フォーカスを、開いているワークスペースの印へ移す
  // （読めなかったときは、同じボタンが残るので、フォーカスもそのまま）。
  const focusAfterRefreshRef = useRef(false)
  useEffect(() => {
    if (!focusAfterRefreshRef.current || state.status !== 'ready') {
      return
    }
    focusAfterRefreshRef.current = false
    const nav = navRef.current
    // 開いているワークスペースの印。一覧になければ（やめた・キックされた）、最初の印（なければ「+」）。
    const target = nav?.querySelector<HTMLElement>('[aria-current="page"]') ?? nav?.querySelector<HTMLElement>('a')
    focusNoScroll(target)
  }, [state])
  return (
    <nav aria-label="ワークスペース" className="ws-rail" ref={navRef}>
      {state.status === 'ready' && (
        <ul>
          {state.workspaces.map((w) => {
            // 開いていないワークスペースの未読（F-41「ワークスペースの印」）。開いているものには出さない（一覧の列で分かる）。
            // 決まりは workspaces/badges.ts の 1 か所（スマホの幅のワークスペースの一覧と同じ）。
            const summary = otherWorkspaceSummary(w.id, currentId, unreadState)
            const label = `${w.name}${summarySuffix(summary)}`
            return (
              <li key={w.id} className="ws-rail-item">
                {/* 見える文字は最初の 1 文字だけなので、読み上げ・マウスを乗せたとき用に、名前を別に付ける。 */}
                <OnceLink
                  to={`/w/${w.id}`}
                  className="ws-badge"
                  aria-label={label}
                  title={w.name}
                  aria-current={w.id === currentId ? 'page' : undefined}
                >
                  <span aria-hidden="true">{firstChar(w.name)}</span>
                </OnceLink>
                {/* 印の右上の点・数字。印（overflow: hidden）の外に置いて、角で切れないようにする。 */}
                {summary.badgeCount > 0 ? (
                  <span className="ws-badge-mark unread-count" aria-hidden="true">
                    {countLabel(summary.badgeCount)}
                  </span>
                ) : (
                  summary.unread && <span className="ws-badge-mark ws-badge-dot" aria-hidden="true" />
                )}
              </li>
            )
          })}
        </ul>
      )}
      {state.status === 'error' && (
        // 一覧だけが読めなかった。メインの中身はそのまま出し、ここから読み直せるようにする。
        <button
          type="button"
          className="ws-badge ws-badge-retry"
          onClick={() => {
            focusAfterRefreshRef.current = true
            refresh()
          }}
          aria-label="ワークスペースの一覧を読み込み直す"
          title={
            state.failure === 'userChanged'
              ? `${USER_CHANGED_MESSAGE}押すと、一覧をもう一度読み込みます。`
              : 'ワークスペースの一覧を読み込めませんでした。押すと、もう一度読み込みます。'
          }
        >
          <span aria-hidden="true">↻</span>
        </button>
      )}
      {/* 印（fromWorkspace）を付ける。S-04 の「戻る」が、履歴を 1 つ戻れば、ここへ帰れると分かるように（Q-304）。 */}
      <OnceLink
        to="/workspaces/new"
        state={FROM_WORKSPACE_STATE}
        className="ws-badge ws-badge-add"
        aria-label="ワークスペースを作る"
        title="ワークスペースを作る"
      >
        <span aria-hidden="true">+</span>
      </OnceLink>
    </nav>
  )
}
