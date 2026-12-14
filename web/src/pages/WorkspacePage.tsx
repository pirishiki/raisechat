import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LeftoverFiles } from '../components/LeftoverFiles.tsx'
import type { RefObject } from 'react'
import { Link, Navigate, useLocation, useMatch, useNavigate, useParams, useSearchParams } from 'react-router'
import type { User } from '../api/auth.ts'
import { leaveChannel } from '../api/channels.ts'
import { isAbortError } from '../api/client.ts'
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
import { clearMessageDraft, readMessageDraft, threadPlacesOf, writeMessageDraft } from '../lib/messageDrafts.ts'
import { loadFailureMessage, loadFailureOf, USER_CHANGED_MESSAGE, type LoadFailure } from '../lib/messages.ts'
import { MessagePane } from '../messages/MessagePane.tsx'
import { isChannelReason, NOT_JOINED_MESSAGE, OUTBOX_EVENT, type OutboxDetail } from '../messages/outbox.ts'
import { ThreadPane } from '../messages/ThreadPane.tsx'
import { useRealtime } from '../realtime/context.ts'
import { countLabel, useUnread, workspaceSummary } from '../unread/context.ts'
import { useWorkspaces } from '../workspaces/context.ts'
import { LeftDraftsNotice, LeftWorkspaceView } from '../workspaces/LeftWorkspace.tsx'
import { useAliveRef } from '../lib/useAliveRef.ts'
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

// 場所に付ける印（location.state）。
//   jumpSettled：会話の列が自分で at（thread_at）を外した（最新まで届いた）。部品を作り直さない。
//     値は、外した列ごとの、外したときの列の印（JumpTrack の token）。その場限りにするため、今の列の印と同じときだけ効かせる
//     （本流とスレッドが続けて外したときも、両方の印が残るように、列ごとに持つ）。
//     （あとで「戻る・進む」でこの履歴に着いたときは、ふつうの「at のない場所」として最新を読み直す。F-19）。
//   jumpNonce：同じ場所をもう一度開いた（検索の結果をもう一度押した）。作り直して、もう一度目立たせる（Q-242）。
type JumpLocationState = { jumpSettled?: { at?: string; thread_at?: string }; jumpNonce?: string } | null

// 会話の列（スレッドの列）を作り直すかを決める印（key に使う）。
// 作り直すのは：移る先が変わった・同じ所をもう一度開いた・途中を見ている会話で、at のない場所へ人が移った（最新を読み直す。Q-239）。
// 自分で at を外したとき（jumpSettled）は作り直さない（作り直すと読み直しになり、見ていた所が消える）。
// scope は、会話（スレッドなら会話と親）。scope が変わったら、いつも作り直す。
type JumpTrack = { scope: string; at: number | null; token: string; nonce: string | undefined }
function trackJump(
  track: JumpTrack,
  scope: string,
  at: number | null,
  state: JumpLocationState,
  locationKey: string,
  name: 'at' | 'thread_at',
): JumpTrack {
  const nonce = state?.jumpNonce
  if (track.scope !== scope) {
    return { scope, at, token: at === null ? 'latest' : `at-${locationKey}`, nonce }
  }
  if (at !== null) {
    if (at !== track.at || (nonce !== undefined && nonce !== track.nonce)) {
      return { scope, at, token: `at-${locationKey}`, nonce }
    }
    return track
  }
  if (track.at === null) {
    return track
  }
  return state?.jumpSettled?.[name] === track.token ? { ...track, at: null } : { scope, at: null, token: `latest-${locationKey}`, nonce: undefined }
}
const NO_JUMP: JumpTrack = { scope: '', at: null, token: 'latest', nonce: undefined }

// 一覧をまだ読んでいない・読めなかったときに、検索の画面へ渡す空の一覧（描くたびに新しい空の配列を作らない）。
const NO_CHANNELS: Conversation[] = []
const NO_DMS: DmItem[] = []

// スマホの幅（768px より小さい）か。幅が変わったら、出し直す（スレッドの列を、会話の列の代わりに出すか。Q-118）。
const NARROW_QUERY = '(max-width: 767px)'
function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return
    }
    const query = window.matchMedia(NARROW_QUERY)
    const onChange = () => setNarrow(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return narrow
}

// S-05 メインの画面（ワークスペースの列・一覧の列・会話の列）。
// 場所は /w/（ワークスペースの番号）か、/w/（ワークスペースの番号）/c/（会話の番号）。
export function WorkspacePage({ user }: { user: User }) {
  const params = useParams()
  const workspaceId = parseId(params.workspaceId)
  const hasConversation = params.conversationId !== undefined
  const conversationId = parseId(params.conversationId)
  // 検索の結果（S-06。/w/3/search）を開いているか。
  const searching = useMatch('/w/:workspaceId/search') !== null
  // 中（WorkspaceView）が今「見つかりません」を出しているか（中が知らせる）。
  const [viewNotFound, setViewNotFound] = useState(false)
  // ワークスペースを切り替えたら、前の「見つかりません」を忘れる（中は作り直されて、もう一度サーバーに聞く）。
  // 画面を出す計算の中で直す（React の「前の値と比べて状態を直す」書き方。effect で直すと、古い表示が一瞬出る）。
  const [shownId, setShownId] = useState(workspaceId)
  if (shownId !== workspaceId) {
    setShownId(workspaceId)
    setViewNotFound(false)
  }

  // 番号の形が違う場所は、サーバーに聞くまでもなく「見つかりません」。
  if (workspaceId === null || (hasConversation && conversationId === null)) {
    return <NotFound />
  }
  // 中（WorkspaceView）には key にワークスペースの番号を渡して、切り替えたら中の状態を作り直す
  // （前のワークスペースのチャンネルの一覧を、次のワークスペースの名前の下に出さないため）。
  // 左はしのワークスペースの列は、作り直しの外に置く。中といっしょに作り直すと、切り替えるために押した印が
  // 消えて、フォーカスの行き場がなくなる（Q-71 の見張りで見つかった）。
  // 中が「見つかりません」を出している間は、左はしの列を出さない（列を外に出す前と同じ見た目）。
  // 中は外さない（見つからなかった会話が、招待などで見えるようになったら、そのまま切り替わるように）。
  // 列の場所（1 番目）は、出さない間も空けておく（中の部品の場所が変わると、React が中を作り直してしまう）。
  return (
    <div className={viewNotFound ? undefined : 'ws-layout'}>
      {!viewNotFound && <WorkspaceRail currentId={workspaceId} />}
      <WorkspaceView
        key={workspaceId}
        user={user}
        workspaceId={workspaceId}
        conversationId={conversationId}
        searching={searching}
        onNotFoundChange={setViewNotFound}
      />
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

// チャンネルの一覧を後ろで読み直して失敗したとき、もう一度聞くまでに待つ長さ。失敗が続くたびに、次の段へ進む。
const RELOAD_RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]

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
  onNotFoundChange,
}: {
  user: User
  workspaceId: number
  conversationId: number | null
  // 検索の結果（S-06）を、会話の列の場所に出すか。
  searching: boolean
  // 「見つかりません」を出し始めた・やめたときに呼ぶ。外側が、左はしの列を出し入れする。
  onNotFoundChange: (notFound: boolean) => void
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
  // 今出している読み込み。新しく聞くときは、前のものをやめる（古い答えで、新しい答えを上書きしない）。
  const currentRef = useRef<AbortController | null>(null)
  // いちばん新しい読み直しが終わったら解ける約束。途中で新しい読み直しに替わったら、そちらの終わりまで待つ
  // （検索の画面が「まだメンバーか」を、読み直しの結果を見てから決めるため）。
  const latestLoadRef = useRef<Promise<void>>(Promise.resolve())
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const failuresRef = useRef(0)
  const loadRef = useRef<() => void>(() => {})
  // 一覧を読めたときに、画面に出す前にやること（下の「入り直したチャンネルの片づけ」）。
  const beforeShowRef = useRef<(detail: WorkspaceDetail) => void>(() => {})
  // 今の読み直しを出したあとに、新しいメッセージの知らせが届いた DM（届いた順）。答えが届いたら、この順に先頭へ動かす（Q-135）。
  const movedDmsRef = useRef<number[]>([])

  const load = useCallback((): Promise<void> => {
    currentRef.current?.abort()
    // 新しく聞く。ここより前に届いた知らせの分は、これから聞く答えに入っている。
    movedDmsRef.current = []
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    const controller = new AbortController()
    currentRef.current = controller

    // 読めなかった。前に読めた一覧があれば、それを出し続ける（通信が少し切れただけで、画面を消さない）。
    // そのときは、間を空けて、もう一度聞く（知らせを受けたのに、一覧が古いまま、を残さない）。
    // まだ 1 回も読めていないときは、「読めなかった」と出す（そこからは「もう一度試す」と、つながった知らせで読み直す）。
    const failed = (failure: LoadFailure | undefined, retryable: boolean) => {
      const stale = stateRef.current.status === 'ready'
      // 退出の画面も、読み直しの失敗で消さない（タブに戻ったときの読み直しが届かなかっただけで、書きかけの枠を隠さない）。
      setState((prev) => (prev.status === 'ready' || prev.status === 'gone' ? prev : { status: 'error', failure }))
      if (stale && retryable) {
        const step = Math.min(failuresRef.current, RELOAD_RETRY_STEPS_MS.length - 1)
        failuresRef.current += 1
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null
          loadRef.current()
        }, RELOAD_RETRY_STEPS_MS[step])
      }
    }

    const done = fetchWorkspace(workspaceId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        currentRef.current = null
        if (result.ok) {
          failuresRef.current = 0
          // 聞いている間に知らせが届いた DM は、答えより新しいメッセージを持っている（知らせは確定のあとに届く）。先頭へ動かす。
          const moved = moveDmsToFront(result.data.dms, movedDmsRef.current)
          movedDmsRef.current = []
          const detail = moved === result.data.dms ? result.data : { ...result.data, dms: moved }
          beforeShowRef.current(detail)
          setState({ status: 'ready', detail })
          setStamp((n) => n + 1)
        } else if (result.error.kind === 'http' && result.error.code === 'not_found') {
          setState({ status: 'notFound' })
          // 開けなかった。左の一覧や覚えた場所に、このワークスペースが残っているかもしれない
          // （開いたままの間に、やめた・キックされた）。残したままだと、「最初の画面へ」を押しても
          // 同じ開けない場所へ送られ、抜け出せない。覚えた場所から消し、一覧を読み直す。
          forgetWorkspace(user.id, workspaceId)
          reloadList()
        } else if (result.error.kind === 'http' && (result.error.code === 'kicked' || result.error.code === 'left')) {
          // 自分がキックされた・やめた（Q-85）。退出の画面に変える。覚えた場所から消し、左の一覧を読み直すのは、上と同じ理由。
          // 左の一覧は「読み込んでいます」にしない（後ろで読み直す。退出の画面の「〇〇へ移る」を、読めるまで消さないため）。
          const prev = stateRef.current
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
        } else {
          // 届かない・サーバーの中の失敗・ログインが切れていた（このときは、外側がログインの画面に移す）。
          // 人が変わっていた（C-11）ときは、外側が新しい人の画面に作り直す。作り直されなかったときのために、理由を分けて持つ。
          const err = result.error
          failed(loadFailureOf(err.kind === 'http' ? err.code : undefined), err.kind === 'network' || err.status >= 500)
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        currentRef.current = null
        failed(undefined, true)
      })
      // 新しい読み直しに替わっていたら、そちらの終わりを待つ（替わるたびに、たどる）。
      .then((): Promise<void> | undefined => (latestLoadRef.current === done ? undefined : latestLoadRef.current))
    latestLoadRef.current = done
    return done
  }, [workspaceId, user.id, reloadList, refresh])

  useEffect(() => {
    loadRef.current = load
  }, [load])

  // 最初に 1 回読む。画面が消えたら、出している読み込みと、待っている「もう一度聞く」をやめる。
  useEffect(() => {
    load()
    return () => {
      currentRef.current?.abort()
      currentRef.current = null
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [load])

  // 「もう一度試す」を押して、読み込んでいる最中か。
  // この間は、同じボタンのまま名前を「読み込んでいます…」に変える（ボタンを消すと、押した人のフォーカスの行き場がなくなる。
  // 古いメッセージを読むボタンと同じ決まり。機能定義書の F-11「押したものが消えるとき」）。
  const [retrying, setRetrying] = useState(false)
  // 読めたときにフォーカスを移す先（ワークスペースの名前の見出し）。
  const workspaceHeadingRef = useRef<HTMLHeadingElement>(null)

  function retry() {
    if (retrying) {
      return
    }
    setRetrying(true)
    setState({ status: 'loading' })
    load()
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
        heading.focus()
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
        load()
        return
      }
      // message：DM に新しいメッセージが届いた（自分が送ったもの・ほかのタブで送ったものも）。
      // DM の一覧は「最後のメッセージが新しい順」（F-12・Q-129）なので、その DM を先頭へ動かす。
      // 一覧を読み直さずに、手元で並べ替える（1 通ごとに通信を増やさない）。
      // 一覧にない会話（チャンネル・まだ一覧にない DM）は、ここでは何もしない
      // （DM の最初のメッセージは、サーバーが channels の知らせも送るので、上の読み直しで一覧に出る）。
      if (event.type === 'message' && event.workspaceId === workspaceId) {
        // 一覧の読み直しが、出ている途中だった。その答えは、このメッセージより前の様子かもしれず、
        // そのまま出すと、ここで並べ替えた順を古い順に戻してしまう。届いた順に覚えておき、答えにも当てる（load の中）。
        // 出し直しはしない（知らせが続くと、出し直しが続いて、答えがいつまでも届かないため）。
        if (currentRef.current !== null) {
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
  }, [subscribe, workspaceId, load])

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
  // 左の一覧にまた出てきた（入り直した）ワークスペースの枠は、出さない。出したままにすると、
  // 「もう入っていない」と違う文を出し続ける（「閉じる」でも、捨てる前に確かめ直す。LeftDraftsNotice）。
  const shownLeftDrafts =
    list.status === 'ready' ? leftDrafts.filter((id) => !list.workspaces.some((w) => w.id === id)) : leftDrafts
  useEffect(() => {
    if (listIds === null) {
      return
    }
    const inList = new Set(listIds.split(',').filter((s) => s !== '').map(Number))
    const controller = new AbortController()
    for (const id of workspacesWithKnownChannels(user.id)) {
      if (id === workspaceId || inList.has(id) || collectLeftovers(user.id, id).length === 0) {
        continue
      }
      fetchWorkspace(id, controller.signal)
        .then((result) => {
          if (controller.signal.aborted || result.ok || result.error.kind !== 'http') {
            // 読めた（一覧が古いだけ）・確かめられなかった。次に一覧を読めたときに、また確かめる。
            return
          }
          const code = result.error.code
          if (code === 'kicked' || code === 'left' || code === 'not_found') {
            setLeftDrafts((prev) => (prev.includes(id) ? prev : [...prev, id]))
          }
        })
        .catch(() => {
          // 確かめられなかった。次に一覧を読めたときに、また確かめる。
        })
    }
    return () => controller.abort()
  }, [listIds, user.id, workspaceId])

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
    const target = mainRef.current?.querySelector<HTMLElement>(`[data-notice="${key}"]`)
    if (target != null) {
      focusNoticeRef.current = null
      // 移すのは、フォーカスが行き場をなくしたとき（消えた会話の列の中にあった）か、会話の列の中にあるときだけ。
      // 左の一覧など、ほかの所を触っている最中には、奪わない。
      const active = document.activeElement
      if (active === null || active === document.body || mainRef.current?.contains(active) === true) {
        target.focus()
      }
    } else if (stateRef.current.status === 'ready') {
      // 画面は出ているのに、その知らせがない（もう閉じられた）。印を残さない
      // （残すと、ずっとあとに同じ知らせが出たとき、触っている最中のフォーカスを奪う）。
      focusNoticeRef.current = null
    }
  })

  // ---- 入り直したチャンネルの片づけ ----
  // 一覧を読めたとき、画面に出す前に動かす（会話の列が、古い理由を読んで出す前に片づける）。
  // 「入っていなかった・一覧になかった・抜けましたの枠が出ている」チャンネルが、「入っている」で届いたら：
  //   - 「#〇〇 から抜けました」の枠を外す（もう抜けていない。書きかけは入力欄に戻るので、枠にも出すと二重になる）
  //   - 覚えてある「このチャンネルに入っていません。送れませんでした。」の理由を消す（文は残す）
  useEffect(() => {
    beforeShowRef.current = (next: WorkspaceDetail) => {
      for (const c of next.conversations) {
        if (!c.joined) {
          continue
        }
        const before = knownRef.current.get(c.id)
        const hadLeft = noticesRef.current.some((n) => n.kind === 'left' && n.conversationId === c.id)
        if (before !== undefined && before.joined && !hadLeft) {
          // 前から入っていた。何もしない（一覧が古いまま送って断られた理由を、ここで消さない）。
          continue
        }
        // 本流と、そのチャンネルのスレッド（親ごと）の書きかけの両方（F-14「返信の書きかけ」）。
        for (const place of [c.id, ...threadPlacesOf(user.id, c.id)]) {
          const draft = readMessageDraft(user.id, place)
          if (draft.returnedError === NOT_JOINED_MESSAGE) {
            writeMessageDraft(user.id, place, { ...draft, returnedError: undefined })
          }
        }
        if (hadLeft) {
          updateNotices((prev) => prev.filter((n) => !(n.kind === 'left' && n.conversationId === c.id)))
        }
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
    // 押したボタンは消える。フォーカスを、会話の名前へ移す。会話を開いていないときは、会話の列へ。
    ;(mainHeadingRef.current ?? mainRef.current)?.focus()
  }

  // ---- スレッドの列（F-14） ----
  // 開いているスレッドは、場所（URL）の ?thread=親の番号 に入れる（読み込み直しても、リンクを開いても開く。Q-117）。
  // ほかの会話へ移ると、場所から外れるので閉じる。
  const [searchParams] = useSearchParams()
  const threadId = parseId(searchParams.get('thread') ?? undefined)
  const narrow = useNarrowScreen()
  // 開くときに押したボタン（会話・メッセージ・「スレッドで返信」か「返信 〇〇 件」か）。閉じたら、そこへフォーカスを戻す。
  type ThreadOpener = { conversationId: number; messageId: number; from: 'thread' | 'replies' }
  const openerRef = useRef<ThreadOpener | null>(null)
  // 閉じたあと、画面を書き換えた直後にフォーカスを戻す先。null は戻さない。messageId が null は、押したボタンがない（リンクから開いた）。
  const returnFocusRef = useRef<{ messageId: number | null; from: 'thread' | 'replies' } | null>(null)
  // 「スレッドで返信」などで開いたときに、履歴に足した場所（会話とスレッド）。閉じるとき、今の場所がこれと同じなら 1 つ戻す。
  // 閉じたら（どの道でも）null に戻す。場所まで覚えるのは、ブラウザの履歴のメニューで別のスレッドの場所へ直接飛んだあと、
  // 「閉じる」の 1 つ戻るが、足した場所ではない所（アプリの外のこともある）へ戻らないようにするため。
  // key は、足した履歴の 1 件に付く印（location.key）。同じ場所（URL）が履歴に 2 つあっても、足した 1 件だけを見分ける。
  // 足した直後はまだ分からない（null）ので、その場所を描いたときに下の useLayoutEffect で入れる。
  const location = useLocation()
  const pushedThreadRef = useRef<{ conversationId: number; threadId: number; key: string | null } | null>(null)

  // ---- 検索の結果から移る場所（F-19・Q-239） ----
  const atParam = parseJumpParam(searchParams, 'at')
  const threadAtParam = parseJumpParam(searchParams, 'thread_at')
  const jumpAt = typeof atParam === 'number' ? atParam : null
  const threadJumpAt = threadId !== null && typeof threadAtParam === 'number' ? threadAtParam : null
  const jumpState = (location.state ?? null) as JumpLocationState
  // 形の違う at・thread_at と、thread のない thread_at は、ないものとしてふつうに開き、場所から外す（戻るの履歴は増やさない）。
  const dropAt = atParam === 'invalid'
  const dropThreadAt = threadAtParam !== null && (threadAtParam === 'invalid' || threadId === null)
  useEffect(() => {
    if (!dropAt && !dropThreadAt) {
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
  }, [dropAt, dropThreadAt, searchParams, navigate, location.pathname, location.state])
  // 会話の列・スレッドの列を作り直すかの印（上の trackJump）。場所が変わったら、描く途中で合わせ直す
  // （React の「前の描画の値と比べて、描く途中で状態を合わせる」形。同じ入力なら trackJump は同じものを返すので、繰り返さない）。
  const [mainJump, setMainJump] = useState<JumpTrack>(NO_JUMP)
  const nextMainJump = trackJump(mainJump, `c${conversationId ?? 0}`, jumpAt, jumpState, location.key, 'at')
  if (nextMainJump !== mainJump) {
    setMainJump(nextMainJump)
  }
  const mainJumpToken = nextMainJump.token
  const [threadJump, setThreadJump] = useState<JumpTrack>(NO_JUMP)
  const nextThreadJump = trackJump(threadJump, `c${conversationId ?? 0}-t${threadId ?? 0}`, threadJumpAt, jumpState, location.key, 'thread_at')
  if (nextThreadJump !== threadJump) {
    setThreadJump(nextThreadJump)
  }
  const threadJumpToken = nextThreadJump.token
  // 今の列の印の写し（at を外すときに、印に入れる）。
  const jumpTokensRef = useRef({ at: mainJumpToken, thread_at: threadJumpToken })
  useLayoutEffect(() => {
    jumpTokensRef.current = { at: mainJumpToken, thread_at: threadJumpToken }
  }, [mainJumpToken, threadJumpToken])
  // 今の場所の写し（会話の列が、あとから at を外すときに使う）。
  const searchRef = useRef({ pathname: location.pathname, search: location.search, state: jumpState })
  useLayoutEffect(() => {
    searchRef.current = { pathname: location.pathname, search: location.search, state: jumpState }
  }, [location.pathname, location.search, jumpState])
  // 会話の列が、途中を出すのをやめた（最新まで届いた・最新を読み直した）。場所から at（thread_at）を外す。
  // 印（jumpSettled）を付けて、列を作り直さない。戻るの履歴は増やさない。
  const settleJumpParam = useCallback(
    (name: 'at' | 'thread_at') => {
      const { pathname, search, state: prev } = searchRef.current
      const next = new URLSearchParams(search)
      if (!next.has(name)) {
        return
      }
      next.delete(name)
      const query = next.toString()
      // 本流とスレッドが、描き直しを挟まずに続けて外したとき：2 つ目は 1 つ目の結果（場所と印）から続ける。
      // 写しが古いままだと、1 つ目が外した at が場所に戻り、1 つ目の印も消えて列が作り直される（読み直しで見ていた所が消える）。
      const state: JumpLocationState = { jumpSettled: { ...prev?.jumpSettled, [name]: jumpTokensRef.current[name] } }
      const nextSearch = query === '' ? '' : `?${query}`
      searchRef.current = { pathname, search: nextSearch, state }
      navigate({ pathname, search: nextSearch }, { replace: true, state })
    },
    [navigate],
  )
  const settleMainJump = useCallback(() => settleJumpParam('at'), [settleJumpParam])
  const settleThreadJump = useCallback(() => settleJumpParam('thread_at'), [settleJumpParam])

  useLayoutEffect(() => {
    const pushed = pushedThreadRef.current
    if (pushed !== null && pushed.key === null && pushed.conversationId === conversationId && pushed.threadId === threadId) {
      pushed.key = location.key
    }
  }, [conversationId, threadId, location.key])

  const openThread = useCallback(
    (convId: number, messageId: number, from: 'thread' | 'replies') => {
      openerRef.current = { conversationId: convId, messageId, from }
      if (convId === conversationId && messageId === threadId) {
        // もう開いているスレッド。場所は変わらず、列も作り直さないので、ここで返信の入力欄（なければ列の見出し）へ移す。
        const pane = document.querySelector('.ws-thread')
        ;(pane?.querySelector<HTMLElement>('.composer textarea') ?? pane?.querySelector<HTMLElement>('h2'))?.focus()
        return
      }
      // 履歴に足すのは、スレッドを開いていないときだけ。別のスレッドへ移るときは置き換える
      // （閉じたあとの「戻る」で、前のスレッドが開き直さないように）。
      const opening = threadId === null
      const pushed = pushedThreadRef.current
      // 本流の途中を見ているときは、at を残す（スレッドを閉じたら、同じ途中に戻る。Q-239）。
      const keepAt = convId === conversationId && jumpAt !== null ? `at=${jumpAt}&` : ''
      navigate(`/w/${workspaceId}/c/${convId}?${keepAt}thread=${messageId}`, { replace: !opening })
      if (opening) {
        pushedThreadRef.current = { conversationId: convId, threadId: messageId, key: null }
      } else if (pushed !== null && pushed.conversationId === convId && pushed.threadId === threadId && pushed.key === location.key) {
        // 足した 1 件を置き換えた。足した 1 件は、今度のスレッドになる（置き換えると印も変わるので、描いたときに入れ直す）。
        pushedThreadRef.current = { conversationId: convId, threadId: messageId, key: null }
      }
    },
    [navigate, workspaceId, conversationId, threadId, location.key, jumpAt],
  )
  const closeThread = useCallback(
    (convId: number) => {
      const opener = openerRef.current
      openerRef.current = null
      // 押したボタンが、この会話のものなら、そこへ戻す。リンクから開いたなど、ないときは、決めた順の行き先へ。
      returnFocusRef.current =
        opener !== null && opener.conversationId === convId
          ? { messageId: opener.messageId, from: opener.from }
          : { messageId: null, from: 'thread' }
      const pushed = pushedThreadRef.current
      pushedThreadRef.current = null
      if (pushed !== null && pushed.conversationId === convId && pushed.threadId === threadId && pushed.key === location.key) {
        // 今の場所は、開いたときに履歴に足した 1 件そのもの（同じ URL の別の 1 件ではない）。1 つ戻って閉じる
        // （置き換えると、履歴に同じ場所が 2 つ並び、閉じたあとの「戻る」が何も変えない）。
        navigate(-1)
      } else {
        // リンク・読み込み直し・履歴のメニューで飛んで開いた（1 つ前が、この会話とは限らない）。置き換えて閉じる。
        // thread と thread_at だけを外し、本流の at は残す（本流は途中のまま。Q-239）。
        // 自分で外すので、本流の列は作り直さない（jumpSettled ではないが、at は変わらないので作り直しにならない）。
        const keepAt = convId === conversationId && jumpAt !== null ? `?at=${jumpAt}` : ''
        navigate(`/w/${workspaceId}/c/${convId}${keepAt}`, { replace: true })
      }
    },
    [navigate, workspaceId, threadId, location.key, conversationId, jumpAt],
  )
  // 閉じたあとのフォーカス（F-14「押したものが消えるとき」）：押したボタン → 本流のメッセージの枠 → 入力欄 → 会話の名前。
  // 0 件のメッセージの枠は Tab の止まり場所でない（tabindex がない）ので、次の行き先へ。
  // 前の描画で出していたスレッド（「閉じる」を押さずに閉じたことに気づくため）。
  const shownThreadRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    const wasOpen = shownThreadRef.current
    shownThreadRef.current = threadId
    if (threadId !== null) {
      return
    }
    // 閉じた（「閉じる」・Esc・ブラウザの「戻る」・ほかの会話へ移った）。足した履歴は、もう戻す相手ではない。
    pushedThreadRef.current = null
    let target = returnFocusRef.current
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
        : root?.querySelector<HTMLElement>(`[data-msg-id="${target.messageId}"] [data-action="${target.from}"]`)
    const region = root?.querySelector<HTMLElement>('.ws-messages[tabindex]')
    const input = root?.querySelector<HTMLElement>('.composer textarea')
    const next = button ?? region ?? input ?? mainHeadingRef.current ?? root
    next?.focus()
  })

  // ---- 場所が替わって、フォーカスのあったものが消えたとき（F-11「押したものが消えるとき」） ----
  // 戻る・進む（検索の結果から移った行にフォーカスがあるまま「戻る」など）で、会話の列・スレッドの列が作り直されると、
  // フォーカスのあった行・入力欄が消えて、フォーカスがどこにもなくなる。そのときだけ、会話の名前（見出し）へ移す。
  // 一覧の列のリンクを押して移ったときは、押したリンクにフォーカスが残るので、何もしない。
  // スレッドを閉じたときの行き先（すぐ上）を先に決めたいので、その layout effect より後に置く（同じ部品の中では、宣言の順に動く）。
  const lastFocusRef = useRef<Element | null>(null)
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Element) {
        lastFocusRef.current = event.target
      }
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])
  useLayoutEffect(() => {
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
      ;(mainHeadingRef.current ?? mainSection).focus()
    } else {
      // スマホの幅で、会話の列が隠れて、スレッドの列だけが出ているときは、スレッドの見出しへ。
      document.querySelector<HTMLElement>('.ws-thread h2')?.focus()
    }
  }, [location.key])

  // 全員のチャンネルへ移す（開いていたチャンネルが消えた・抜けた）。notice は、そのときに出した知らせ。
  const goGeneral = useCallback(
    (notice: ChannelNotice) => {
      // 移ったあとに、消えたチャンネルを「開いていた」と見続けない。
      shownRef.current = null
      focusNoticeRef.current = `${notice.kind}:${notice.conversationId}`
      const generalId = generalIdRef.current
      navigate(generalId === null ? `/w/${workspaceId}` : `/w/${workspaceId}/c/${generalId}`, { replace: true })
    },
    [navigate, workspaceId],
  )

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
      if (outbox.userId === user.id && outbox.result.kind === 'returned' && isChannelReason(outbox.result.reason)) {
        loadRef.current()
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [user.id])

  // ---- DM を始める（F-12・Q-126） ----
  const [startDmOpen, setStartDmOpen] = useState(false)
  const startDmButtonRef = useRef<HTMLButtonElement>(null)
  const closeStartDm = useCallback(() => {
    setStartDmOpen(false)
    // 閉じたら、フォーカスを「+」へ戻す。
    startDmButtonRef.current?.focus()
  }, [setStartDmOpen])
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
    fetchMessages(workspaceId, missingId, { kind: 'latest' }, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok && result.data.dmPartner !== null) {
          // 読める DM。一覧にまだないのは、相手が始めた空の DM（Q-127）か、一覧が古いだけ。
          // 届いた相手で、その場で開く（「見つかりません」にしない）。一覧が古いだけのときのために、1 回だけ読み直す。
          setProbe({ id: missingId, status: 'dm', partner: result.data.dmPartner })
          if (staleReloadedRef.current !== missingId) {
            staleReloadedRef.current = missingId
            loadRef.current()
          }
          return
        }
        if (result.ok) {
          // 読めた。一覧が古いだけ（作られた・招待されたばかりで、知らせがまだ届いていない）。1 回だけ読み直す。
          if (staleReloadedRef.current !== missingId) {
            staleReloadedRef.current = missingId
            loadRef.current()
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
        if (code === 'channel_deleted' && wasOpen) {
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
  }, [workspaceId, missingId, stamp, probeCount, addNotice, goGeneral, setProbeFailed])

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
  // そのことを外側（WorkspacePage）に知らせる。外側は、その間、左はしの列を出さない（列を外に出す前と同じ見た目）。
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
    (state.status === 'ready' &&
      ((conversationId === null && !searching && general === null && visible.length === 0) ||
        (conversationId !== null &&
          conversation === null &&
          dm === null &&
          currentProbeForNotFound?.status === 'notFound')))
  // 画面に出すのと同じタイミング（useLayoutEffect）で知らせる。あとから知らせると、列が一瞬、横に出る。
  useLayoutEffect(() => {
    onNotFoundChange(notFound)
  }, [notFound, onNotFoundChange])
  // 「もう一度試す」のあと、読めたが「見つかりません」になった：見出しは出ないので、待つのをやめる
  // （ページごと「見つかりません」の画面に変わる。フォーカスは、ページが変わったときと同じ扱い）。
  // （描画の途中で状態を直す、React の決まった書き方。直したら、すぐ描画し直される。）
  if (notFound && retrying) {
    setRetrying(false)
  }

  if (state.status === 'notFound') {
    return <NotFound />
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
              // 押したボタンは消える。フォーカスを、会話の名前へ移す。会話を開いていないときは、会話の列へ。
              ;(mainHeadingRef.current ?? mainRef.current)?.focus()
            }}
          />
        ))}
      </div>
    )

  // 検索の場所の条件（S-06）。形が合わないときは、外して置き換える（S-06「場所と入り口」。戻るの履歴は増やさない）。
  const search = searching ? parseSearchConditions(searchParams) : null
  if (search !== null && search.cleaned !== null && state.status !== 'gone') {
    return <Navigate to={`/w/${workspaceId}/search${search.cleaned === '' ? '' : `?${search.cleaned}`}`} replace state={location.state} />
  }

  let content
  if (state.status === 'gone') {
    // キックされた・やめた（Q-85）。一覧の列と会話の列の代わりに、退出の画面を出す。
    content = (
      <LeftWorkspaceView
        userId={user.id}
        workspaceId={workspaceId}
        reason={state.reason}
        name={state.name}
        knownChannels={state.known}
        onStillMember={load}
      />
    )
  } else if (search !== null && (state.status === 'loading' || state.status === 'error')) {
    // 検索の場所で、一覧（ワークスペースの中身）をまだ読んでいる・読めなかった（S-06「上のまとまり：条件」）。
    // 探すのは一覧を待たずに始めるので、検索の画面は出したままにし、一覧の列の場所に「読み込んでいます…」か
    // 「もう一度試す」を出す（S-05 の一覧の列と同じ出し方・同じ読み直し）。選ぶ箱は「読み込んでいます…」のまま。
    // 読めたあとと同じ並び（一覧の列・会話の列・スレッドの列の場所）に置き、読めたときに検索の画面を作り直さない（探し直さない）。
    content = (
      <>
        {/* 一覧の列は、読めたあとと同じ並び（1 つ目＝名前の行の場所、2 つ目＝検索の入力）にする。
            並びが違うと、読めたときに検索の入力が作り直され、打ちかけの文字が黙って消える。 */}
        <aside className="ws-list">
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
          <SearchEntry workspaceId={workspaceId} />
        </aside>
        <section className="ws-main ws-search-main" ref={mainRef} tabIndex={-1}>
          {noticeBoxes}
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
        </section>
        {null}
      </>
    )
  } else if (state.status === 'loading') {
    content = retrying ? (
      // 「もう一度試す」を押したあと。下の「読めなかった」と同じ形（文 1 つとボタン 1 つ）にして、
      // React が同じボタンをそのまま使うようにする（フォーカスがボタンに残る）。
      <section className="ws-main ws-notice">
        <p role="status" className="sub">
          読み込んでいます…
        </p>
        <button type="button" className="secondary" onClick={retry} aria-disabled="true">
          読み込んでいます…
        </button>
      </section>
    ) : (
      <section className="ws-main ws-notice">
        <p role="status" className="sub">
          読み込んでいます…
        </p>
      </section>
    )
  } else if (state.status === 'error') {
    content = (
      <section className="ws-main ws-notice">
        <p role="alert" className="alert-box">
          {loadFailureMessage(state.failure)}
        </p>
        <button type="button" className="secondary" onClick={retry}>
          もう一度試す
        </button>
      </section>
    )
  } else {
    const current = state.detail
    if (conversationId === null && search === null) {
      // 会話のない場所（/w/3）。このワークスペースで最後に開いていた会話へ移す。
      // 覚えていない・その会話がもう一覧にない（消された・抜けた）ときは、全員のチャンネルへ。
      const remembered = readLastPlace(user.id).conversations[String(workspaceId)]
      const target = visible.find((c) => c.id === remembered) ?? dms.find((d) => d.id === remembered) ?? general ?? visible[0]
      if (target === undefined) {
        // 開ける会話が 1 つもない。全員のチャンネルには必ず入っているので、普通は起きない。
        return <NotFound />
      }
      return <Navigate to={`/w/${workspaceId}/c/${target.id}`} replace />
    }
    const currentProbe = probe !== null && probe.id === conversationId ? probe : null
    if (conversation === null && dm === null && currentProbe?.status === 'notFound') {
      // このワークスペースの会話ではない（ほかのワークスペースの会話の番号・ない番号・入っていないプライベート）。
      return <NotFound />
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
          jumpTo={threadJumpAt}
          onJumpSettled={settleThreadJump}
          user={user}
          workspaceId={workspaceId}
          conversation={conversation}
          parentId={threadId}
          canDeleteOthers={current.isOwner}
          onClose={() => closeThread(conversation.id)}
          onChannelsStale={load}
          onStartedDm={openStartedDm}
        />
      )
    } else if (threadId !== null && dm !== null) {
      thread = (
        <ThreadPane
          key={`thread-${dm.id}-${threadId}-${threadJumpToken}`}
          jumpTo={threadJumpAt}
          onJumpSettled={settleThreadJump}
          user={user}
          workspaceId={workspaceId}
          // DM は、いつも入っている。名前は使わず、dmPartner の表示名を出す。
          conversation={{ id: dm.id, name: dm.partner.displayName, isPrivate: true, joined: true }}
          dmPartner={dm.partner}
          parentId={threadId}
          // DM のメッセージは、オーナーも消せない（F-12・F-13。会話の列と同じ）。
          canDeleteOthers={false}
          onClose={() => closeThread(dm.id)}
          onChannelsStale={load}
          onStartedDm={openStartedDm}
        />
      )
    }

    let main
    if (search !== null) {
      // 検索の結果（S-06）。会話の列の場所に出す（Q-222）。スレッドの列は出さない。
      thread = null
      main = (
        <section className="ws-main ws-search-main" ref={mainRef} tabIndex={-1}>
          {noticeBoxes}
          <SearchPane
            userId={user.id}
            workspaceId={workspaceId}
            conditions={search.conditions}
            joinedChannels={joinedChannels}
            otherChannels={otherChannels}
            dms={dms}
            onWorkspaceStale={load}
          />
        </section>
      )
    } else if (conversation !== null) {
      // スマホの幅では、スレッドの列を、会話の列の代わりに出す（Q-118。1 画面ずつ進む形の全体は、かたまり 18）。
      // 会話の列は外さずに隠す：外すと、閉じたときに作り直しになり、一覧の読み込みが終わる前は
      // 押した「スレッドで返信」がまだなく、フォーカスを戻せない（12-11 に実物の画面で見つけた）。
      const hideMain = thread !== null && narrow
      main = (
        <section className="ws-main" ref={mainRef} tabIndex={-1} hidden={hideMain}>
          {noticeBoxes}
          {/* key に会話の番号を渡して、会話を切り替えたら、確かめ・エラーの表示を作り直す。 */}
          <ConversationHeader
            key={`header-${conversation.id}`}
            workspaceId={workspaceId}
            conversation={conversation}
            headingRef={mainHeadingRef}
            onChanged={load}
            onLeftPrivate={handleLeftPrivate}
          />
          {/* key に会話の番号を渡して、会話を切り替えたら、一覧と入力欄を作り直す。 */}
          <MessagePane
            key={`messages-${conversation.id}-${mainJumpToken}`}
            jumpTo={jumpAt}
            onJumpSettled={settleMainJump}
            user={user}
            workspaceId={workspaceId}
            conversationId={conversation.id}
            joined={conversation.joined}
            // @ の候補と @channel の確かめ（F-18・A-10）に使う、チャンネルの名前と人数。
            mentionScope={{ kind: 'channel', name: conversation.name, memberCount: conversation.memberCount }}
            // オーナーは、チャンネルのほかの人のメッセージも消せる（A-01）。DM では false を渡す（下）。
            canDeleteOthers={current.isOwner}
            onFocusHeading={() => (mainHeadingRef.current ?? mainRef.current)?.focus()}
            onChannelsStale={load}
            onOpenThread={(messageId, from) => openThread(conversation.id, messageId, from)}
            // 開いているスレッドの分の「行き場のなくなった文」は、その列が出す（本流には、閉じたスレッドの分を出す。Q-125）。
            openThreadId={threadId}
            onStartedDm={openStartedDm}
            // スマホの幅でスレッドの列を出している間は、本流は隠れている（見ていない。既読にしない。Q-152）。
            concealed={thread !== null && narrow}
          />
        </section>
      )
    } else if (dm !== null) {
      // DM でも、スマホの幅では、スレッドの列を会話の列の代わりに出す（上のチャンネルと同じ。Q-118・Q-124）。
      main = (
        <section className="ws-main" ref={mainRef} tabIndex={-1} hidden={thread !== null && narrow}>
          {noticeBoxes}
          <DmHeader key={`dm-header-${dm.id}`} dm={dm} headingRef={mainHeadingRef} />
          {/* key に会話の番号を渡して、会話を切り替えたら、一覧と入力欄を作り直す。 */}
          <MessagePane
            key={`messages-${dm.id}-${mainJumpToken}`}
            jumpTo={jumpAt}
            onJumpSettled={settleMainJump}
            user={user}
            workspaceId={workspaceId}
            conversationId={dm.id}
            joined
            // DM のメッセージは、オーナーも消せない（F-12・F-13）。
            canDeleteOthers={false}
            dmPartnerGone={!dm.partner.active}
            mentionScope={{ kind: 'dm', partner: dm.partner }}
            onFocusHeading={() => (mainHeadingRef.current ?? mainRef.current)?.focus()}
            onChannelsStale={load}
            onOpenThread={(messageId, from) => openThread(dm.id, messageId, from)}
            openThreadId={threadId}
            onStartedDm={openStartedDm}
            concealed={thread !== null && narrow}
          />
        </section>
      )
    } else if (conversationId !== null && currentProbe?.status === 'deleted') {
      // 削除されたチャンネルの場所を、あとから開いた（Q-33）。一覧の列は出したまま、会話の列に知らせる。
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          {noticeBoxes}
          <p role="alert" className="alert-box">
            このチャンネルは削除されました。
          </p>
          {/* 残っている書きかけ。上の知らせの枠にもう出ているときは、2 つ並べない。 */}
          {!notices.some((n) => n.conversationId === conversationId) && (
            <Leftover userId={user.id} conversationId={conversationId} />
          )}
          {general !== null && (
            <p>
              <Link to={`/w/${workspaceId}/c/${general.id}`}>#{general.name} へ</Link>
            </p>
          )}
        </section>
      )
    } else if (currentProbe?.status === 'error') {
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          {noticeBoxes}
          <p role="alert" className="alert-box">
            {loadFailureMessage(currentProbe.failure)}
          </p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              // このボタンは、押すと消える。フォーカスを、会話の列へ移す。
              mainRef.current?.focus()
              setProbe(null)
              setProbeCount((n) => n + 1)
            }}
          >
            もう一度試す
          </button>
        </section>
      )
    } else {
      // サーバーに確かめている途中。
      main = (
        <section className="ws-main ws-notice" ref={mainRef} tabIndex={-1}>
          {noticeBoxes}
          <p role="status" className="sub">
            読み込んでいます…
          </p>
        </section>
      )
    }

    content = (
      <>
        <aside className="ws-list">
          <div className="ws-name-row">
            {/* tabIndex -1：プログラムからフォーカスを移せる（「もう一度試す」で読めたあとの行き先）。 */}
            <h1 className="ws-name" ref={workspaceHeadingRef} tabIndex={-1}>
              {current.workspace.name}
            </h1>
            {/* 設定への入り口は、オーナーにだけ出す（S-07。本当の守りは、サーバーと設定の画面の側にある）。 */}
            {current.isOwner && (
              <Link to={`/w/${workspaceId}/settings`} className="ws-settings-link">
                設定
              </Link>
            )}
          </div>
          <SearchEntry workspaceId={workspaceId} />
          <nav aria-label="チャンネル" className="ws-channels">
            <div className="ws-channels-head">
              <h2>チャンネル</h2>
              {/* 「+」は、オーナーにだけ出す。上限のときも出したままにする（押すと設定の画面に移り、理由が分かる）。 */}
              {current.isOwner && (
                <Link
                  to={`/w/${workspaceId}/settings#new-channel`}
                  className="ws-channel-add"
                  aria-label="チャンネルを作る"
                  title="チャンネルを作る"
                >
                  <span aria-hidden="true">+</span>
                </Link>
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
          <nav aria-label="ダイレクトメッセージ" className="ws-channels ws-dms">
            <div className="ws-channels-head">
              <h2>ダイレクトメッセージ</h2>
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
          {startDmOpen && (
            <StartDmDialog
              workspaceId={workspaceId}
              selfId={user.id}
              onClose={closeStartDm}
              onStarted={(id, person) => {
                setStartDmOpen(false)
                openStartedDm(id, person)
              }}
              onWorkspaceStale={load}
            />
          )}
          {/* 自分のアバター・名前とステータスは、自分の設定の画面（S-08）への入り口（S-05「一覧の列」）。
              ログアウトは、ここにも残す（S-08 にもある）。 */}
          <div className="ws-me">
            <SelfLink user={user} />
            <LogoutButton />
          </div>
        </aside>
        {main}
        {thread}
      </>
    )
  }

  return content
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
    <Link to="/me" className="ws-me-name" aria-label={`自分の設定（${me.displayName}）`}>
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
    </Link>
  )
}

// 会話の列の上：名前・説明・メンバーの数・「チャンネルから抜ける」（画面設計書の S-05）。
// DM の見出し（画面設計書の S-05「DM を開いているとき」）。相手の表示名と「@〇〇」。人数・抜けるは出さない。
function DmHeader({ dm, headingRef }: { dm: DmItem; headingRef: RefObject<HTMLHeadingElement | null> }) {
  return (
    <header className="ws-main-header">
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

function ConversationHeader({
  workspaceId,
  conversation,
  headingRef,
  onChanged,
  onLeftPrivate,
}: {
  workspaceId: number
  conversation: Conversation
  headingRef: RefObject<HTMLHeadingElement | null>
  // 人数・入っているかが変わった・チャンネルの様子が違っていたときに呼ぶ（外側が、チャンネルの一覧を読み直す）。
  onChanged: () => void
  // プライベートチャンネルから抜けたときに呼ぶ（外側が、全員のチャンネルに移して、知らせを出す）。
  onLeftPrivate: (left: Conversation) => void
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

  const questionRef = useRef<HTMLParagraphElement>(null)
  const leaveButtonRef = useRef<HTMLButtonElement>(null)
  const membersButtonRef = useRef<HTMLButtonElement>(null)
  // 画面を書き直したあとに、フォーカスを移す先（ボタンを画面から消す前に、移す先を決めておく）。
  const focusAfterRef = useRef<'question' | 'leave' | 'members' | null>(null)
  // フォーカスが、この見出しの行（人数・「抜ける」・確かめ）の中にあるか。
  // ボタンが画面から消えたとき、ブラウザは「フォーカスが外れた」という合図を出さないことがあるので、
  // 「中にあった」ことは残る。それを、下で「消えたボタンにフォーカスがあった」印に使う。
  const focusInsideRef = useRef(false)
  useLayoutEffect(() => {
    const target = focusAfterRef.current
    focusAfterRef.current = null
    if (target === 'question') {
      questionRef.current?.focus()
    } else if (target === 'leave') {
      leaveButtonRef.current?.focus()
    } else if (target === 'members') {
      membersButtonRef.current?.focus()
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
      headingRef.current?.focus()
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
    try {
      const result = await leaveChannel(workspaceId, conversation.id)
      if (result.ok) {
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
          headingRef.current?.focus()
        }
        return
      }
      const err = result.error
      if (err.kind === 'http' && (err.code === 'channel_deleted' || err.code === 'not_found')) {
        // 削除されていた・ワークスペースから外れていた。外側が読み直して、今の様子に合わせる。
        onChanged()
      }
      if (aliveRef.current) {
        setError(actionErrorMessage(err, 'チャンネルから抜けられませんでした。少ししてから、もう一度試してください。'))
      }
    } catch {
      if (aliveRef.current) {
        setError('チャンネルから抜けられませんでした。少ししてから、もう一度試してください。')
      }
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
      focusAfterRef.current = 'question'
      setConfirming(true)
      return
    }
    // パブリックは、すぐ入り直せるので、確かめずに抜ける。
    void handleLeave()
  }

  function cancelConfirm() {
    if (leavingRef.current) {
      // 返事を待っている間は、やめられない（もう送っている）。
      return
    }
    focusAfterRef.current = 'leave'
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
      {canLeave && confirming && (
        <div className="invite-confirm ws-main-confirm">
          <p ref={questionRef} tabIndex={-1}>
            #{conversation.name} から抜けますか？ また入るには、入っている人からの招待が要ります。
          </p>
          <div className="invite-actions">
            <button type="button" className="danger" aria-disabled={leaving} onClick={() => void handleLeave()}>
              {leaving ? '抜けています…' : '抜ける'}
            </button>
            <button type="button" className="secondary" aria-disabled={leaving} onClick={cancelConfirm}>
              やめる
            </button>
          </div>
        </div>
      )}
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
    target?.focus()
  }, [state])
  return (
    <nav aria-label="ワークスペース" className="ws-rail" ref={navRef}>
      {state.status === 'ready' && (
        <ul>
          {state.workspaces.map((w) => {
            // 開いていないワークスペースの未読（F-41「ワークスペースの印」）。開いているものには出さない（一覧の列で分かる）。
            const summary =
              w.id === currentId || unreadState.status !== 'ready'
                ? { unread: false, badgeCount: 0 }
                : workspaceSummary(unreadState.byWorkspace.get(w.id))
            // 数字は、DM の未読とチャンネルのメンションの合計（F-42「印とタイトル」）。
            let label = w.name
            if (summary.badgeCount >= 100) {
              label = `${w.name}（DM の未読とメンション 99 件以上）`
            } else if (summary.badgeCount > 0) {
              label = `${w.name}（DM の未読とメンション ${summary.badgeCount} 件）`
            } else if (summary.unread) {
              label = `${w.name}（未読あり）`
            }
            return (
              <li key={w.id} className="ws-rail-item">
                {/* 見える文字は最初の 1 文字だけなので、読み上げ・マウスを乗せたとき用に、名前を別に付ける。 */}
                <Link
                  to={`/w/${w.id}`}
                  className="ws-badge"
                  aria-label={label}
                  title={w.name}
                  aria-current={w.id === currentId ? 'page' : undefined}
                >
                  <span aria-hidden="true">{firstChar(w.name)}</span>
                </Link>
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
      <Link to="/workspaces/new" className="ws-badge ws-badge-add" aria-label="ワークスペースを作る" title="ワークスペースを作る">
        <span aria-hidden="true">+</span>
      </Link>
    </nav>
  )
}
