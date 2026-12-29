import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { AskAgainBox } from '../components/AskAgainBox.tsx'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { SettingsBackLink } from '../components/SettingsBackLink.tsx'
import type { User } from '../api/auth.ts'
import { isAbortError } from '../api/client.ts'
import { createInvite, fetchInvites, recentInviteOf, revokeInvite, type Invite } from '../api/invites.ts'
import { fetchWorkspace, type WorkspaceDetail } from '../api/workspaces.ts'
import { ChannelSection, NewChannelSection } from '../channels/ChannelSettings.tsx'
import { useChannelDraft } from '../lib/newChannelDraft.ts'
import { MemberSection } from '../members/MemberSection.tsx'
import { Loading, NotFound, Unreachable } from '../components/StatusPages.tsx'
import { actionErrorMessage } from '../lib/actionError.ts'
import {
  announceInvitesChanged,
  INVITES_CHANGED_EVENT,
  invitesChangedOf,
  inviteUrl,
  remainingLabel,
} from '../lib/invite.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { ConfirmGroup, ConfirmGroupContext, useConfirmGroup } from '../lib/confirmGroup.ts'
import { takeCreateKey } from '../lib/createKeys.ts'
import { beginSending, isSending, useSending } from '../lib/sending.ts'
import { useRetryOnReturn } from '../lib/useRetryOnReturn.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useAskAgain } from '../lib/useAskAgain.ts'
import { useFocusWhenGone } from '../lib/useFocusWhenGone.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { FailureText } from '../awayNotice/FailureText.tsx'
import type { Failure } from '../awayNotice/context.ts'
import { useAwayOperation, type AwayOperation } from '../awayNotice/useAwayFailure.ts'
import {
  clearSettingsDemoted,
  keepDemotedMark,
  markSettingsDemoted,
  scheduleDemotedClear,
  takeRememberedDemoted,
} from '../lib/settingsDemoted.ts'
import { knownWorkspaceName } from '../lib/leftDrafts.ts'
import type { KnownChannel } from '../lib/channelNotices.ts'
import { LeftWorkspaceView } from '../workspaces/LeftWorkspace.tsx'

// 設定の画面は、見たことのあるチャンネルを手元に持たない（書きかけは、タブに覚えた分から拾う）。
const NO_KNOWN_CHANNELS: ReadonlyMap<number, KnownChannel> = new Map()

// S-07 ワークスペースの設定（オーナーだけ）。場所は /w/（ワークスペースの番号）/settings。
// 「招待リンク」「メンバー」「チャンネル」「チャンネルを作る」の 4 つのまとまり。
export function WorkspaceSettingsPage({ user }: { user: User }) {
  const params = useParams()
  // URL の中の番号。1 以上の数字を、普通の書き方で書いたものだけを受け付ける（WorkspacePage と同じ決まり）。
  const raw = params.workspaceId
  if (raw === undefined || !/^[1-9]\d{0,14}$/.test(raw)) {
    return <NotFound />
  }
  const workspaceId = Number(raw)
  // key にワークスペースの番号を渡して、別のワークスペースの設定に移ったら、中の状態を作り直す。
  return <SettingsView key={workspaceId} user={user} workspaceId={workspaceId} />
}

// ワークスペースの読み込みの状態。notFound には、「オーナーでない」も入れる（あることを教えない。C-02）。
// error の failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。
type WorkspaceState =
  | { status: 'loading' }
  | { status: 'ready'; detail: WorkspaceDetail }
  | { status: 'notFound' }
  | { status: 'error'; failure: LoadFailure }
  // 開いている間に、オーナーでなくなった（Q-87）。transferredTo は、この画面で譲った相手の表示名（ほかのタブで変わったときは null）。
  // 「チャンネルを作る」の入力は、タブの中の覚えから出す（ここには写さない。Q-547）。
  | { status: 'demoted'; name: string; transferredTo: string | null }
  // 開いている間に、メンバーでなくなった（キックされた・やめた）。退出の画面にする（U-09・F-32・Q-311）。
  // 名前は、読めていたもの（なければタブに覚えた名前）。
  | { status: 'left'; reason: 'kicked' | 'left'; name: string | null }

// オーナーでない・メンバーでないと分かったときの、次の状態。
// この画面でオーナーとして読めていた（ready）なら、「オーナーではなくなった」を出す（Q-87）。
// 初めから読めていなかった（場所を直接開いた）なら、「見つかりません」（C-02）。
// remembered は、このタブで前に「オーナーではなくなった」を出したことがあるか（読み込み直したとき。Q-312）。
function notOwnerState(prev: WorkspaceState, remembered: string | null): WorkspaceState {
  if (prev.status === 'ready') {
    return { status: 'demoted', name: prev.detail.workspace.name, transferredTo: null }
  }
  if (prev.status === 'demoted') {
    return prev
  }
  // 読み込み直した「オーナーではなくなった」の画面（Q-312）。
  if (prev.status === 'loading' && remembered !== null) {
    return { status: 'demoted', name: remembered, transferredTo: null }
  }
  return { status: 'notFound' }
}

// メンバーでなくなった（キック・やめた）と分かったときの、次の状態（U-09。どの状態からでも退出の画面）。
function leftState(
  prev: WorkspaceState,
  reason: 'kicked' | 'left',
  knownName: string | null,
): WorkspaceState {
  if (prev.status === 'left') {
    return prev
  }
  const name = prev.status === 'ready' ? prev.detail.workspace.name : prev.status === 'demoted' ? prev.name : knownName
  return { status: 'left', reason, name }
}

// チャンネルの数の上限（Q-59）。サーバーが返さなかったときにだけ使う（決まりの本体は、サーバーにある）。
const DEFAULT_CHANNEL_LIMIT = 100

function SettingsView({ user, workspaceId }: { user: User; workspaceId: number }) {
  // 招待リンクの「もう 1 つ作りますか？」を、この画面のほかの確かめと同時に出さないための入れ物（L-105）。
  const [confirmGroup] = useState(() => new ConfirmGroup())
  const [state, setState] = useState<WorkspaceState>({ status: 'loading' })
  // 読めた回数。読めるたびに 1 増える。
  const [stamp, setStamp] = useState(0)
  // この画面で削除できたチャンネルの番号。読み直しが済むまで、一覧と数から外しておく
  // （読み直せなかったときも、消えたチャンネルを出し続けない）。
  const [deletedIds, setDeletedIds] = useState<number[]>([])
  // 「オーナーではなくなった」の印（Q-312）は、読み込み直したときだけ使う。開いたときに 1 回だけ読み、
  // アプリの中でこの画面を離れたら消す（あとで /me の「設定へ」・URL で開き直したときは「見つかりません」。Q-312）。
  // 読み込み直し・タブを閉じるときは消さない（下の pagehide で分ける）。
  // 印の寿命の決まりは lib/settingsDemoted.ts（画面設計書 4.8「設定の印の表」）。
  const [rememberedDemoted] = useState(() => takeRememberedDemoted(user.id, workspaceId))
  useEffect(() => {
    // 片づけのすぐあとに同じ画面が作り直された（開発の確かめ）：消す予約をやめる。
    keepDemotedMark(user.id, workspaceId)
    // ページごと離れる（読み込み直し・タブを閉じる）ときは、ブラウザが pagehide を出す。そのあとに画面の片づけが
    // 動いても（動く環境もある）、印は消さない（読み込み直したあとに使うため）。
    // ブラウザの一時保存（bfcache。persisted）に入るだけのときは、戻ると同じ画面が続くので、離れたことにしない。
    let unloading = false
    const onPageHide = (event: PageTransitionEvent) => {
      unloading = !event.persisted
    }
    const onPageShow = () => {
      unloading = false
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      if (!unloading) {
        scheduleDemotedClear(user.id, workspaceId)
      }
    }
  }, [user.id, workspaceId])

  // ワークスペースと、チャンネルの一覧を読む。開いたとき・「もう一度試す」のほかに、後ろでも読み直す
  // （チャンネルを削除した・channels の知らせが届いた・タブに戻ってきた）。
  // 設定の画面を 1 回でも読めたか。
  const loadedRef = useRef(false)
  const read = (signal: AbortSignal): Promise<ReadOutcome> =>
    fetchWorkspace(workspaceId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok && result.data.isOwner) {
          clearSettingsDemoted(user.id, workspaceId)
          // 「見つかりません」は、後ろの読み直し（つながり直し・知らせ）で聞き直さない（Q-313・Q-314）。
          // あとからオーナーになっていても、画面はそのまま（「最初の画面へ」から入り直せば、設定の画面になる）。
          setState((prev) =>
            prev.status === 'notFound'
              ? prev
              : { status: 'ready', detail: result.data },
          )
          setStamp((n) => n + 1)
          loadedRef.current = true
          return 'ok'
        } else if (!result.ok && result.error.kind === 'http' && (result.error.code === 'kicked' || result.error.code === 'left')) {
          // メンバーでなくなった（キック・やめた）。どの状態からでも、退出の画面にする（U-09・Q-311）。
          const reason = result.error.code
          const knownName = knownWorkspaceName(user.id, workspaceId)
          setState((prev) => leftState(prev, reason, knownName))
        } else if (result.ok || (result.error.kind === 'http' && result.error.code === 'not_found')) {
          // オーナーでない・メンバーでない。オーナーでない人には、設定の画面があることも見せない（「見つかりません」）。
          // ただし、この画面を開いている間にオーナーでなくなったときは、そのことを出す（Q-87）。
          // 読み込み直したときも、このタブで出していたなら同じ（Q-312）。
          setState((prev) => notOwnerState(prev, rememberedDemoted))
        } else {
          // 読めなかった。前に読めたものがあれば、それを出し続ける（後ろの読み直しの失敗で、画面を消さない）。
          // ログインが切れていた・人が変わっていたときは、通信のせいにしない（理由を分けて持つ）。
          const failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
          setState((prev) =>
            prev.status === 'ready' || prev.status === 'demoted' || prev.status === 'left' ? prev : { status: 'error', failure },
          )
          // 前に読めていれば、間を空けて聞き直す（知らせが来たのに、古いまま黙って残さない。Q-586）。
          return rereadOutcome(loadedRef.current, result.error)
        }
        return 'stop'
      })
      .catch((err: unknown): ReadOutcome => {
        if (signal.aborted || isAbortError(err)) {
          return 'stop'
        }
        setState((prev) =>
          prev.status === 'ready' || prev.status === 'demoted' || prev.status === 'left'
            ? prev
            : { status: 'error', failure: 'network' },
        )
        return loadedRef.current ? 'retry' : 'stop'
      })
  const reader = useSpreadReader({ part: 'settings', read })
  // 待たずに今読む（最初の 1 回・自分の操作のあと・もう一度試す）。前の読みは捨てる（古い答えで、新しい答えを上書きしない）。
  const load = useCallback(() => {
    void reader.now()
  }, [reader])

  // 「オーナーではなくなった」を出したら、タブに覚える（読み込み直しても同じ画面にする。Q-312）。
  const demotedName = state.status === 'demoted' ? state.name : null
  useEffect(() => {
    if (demotedName !== null) {
      markSettingsDemoted(user.id, workspaceId, demotedName)
    }
  }, [demotedName, user.id, workspaceId])

  // 待ち・やめる・片づけは、共通の部品（useSpreadReader）がする。ここは、最初の 1 回を読むだけ。
  useEffect(() => {
    load()
  }, [load])

  // 操作が「見つかりません」と断られた（オーナーでなくなっていた）。開いている間に変わったなら、そのことを出す（Q-87）。
  const onNotFound = useCallback(() => {
    setState((prev) => notOwnerState(prev, null))
    // 断られる前に始めた読み込みが飛んでいると、その答え（まだオーナー）で設定の画面に戻ってしまう。捨てて読み直す。
    load()
  }, [load])
  // メンバーのまとまりが、オーナーでなくなっていたと気づいた。読み直して、今の様子に合わせる。
  const onLostOwnership = useCallback(() => load(), [load])
  // この画面で、オーナーを譲れた（A-02）。画面ごと「譲りました」に変える。
  // サーバーは、返事より先に members の知らせを送るので、知らせで読み直して、先に「オーナーではなくなった」
  // （相手なし）になっていることがある。そのときも、相手の名前を入れて「譲りました」にする（Q-87）。
  const onTransferred = useCallback((name: string) => {
    setState((prev) => {
      if (prev.status === 'ready') {
        return { status: 'demoted', name: prev.detail.workspace.name, transferredTo: name }
      }
      if (prev.status === 'demoted' && prev.transferredTo === null) {
        return { ...prev, transferredTo: name }
      }
      return prev
    })
    // 譲る前に始めた読み込み（タブに戻った・知らせで始めたもの）が飛んでいると、その答え（譲る前の「オーナー」）で
    // 設定の画面に戻ってしまう。読み直して、古い読み込みを捨てる（今の答えは「オーナーでない」なので、demoted のまま）。
    load()
  }, [load])
  const retry = useCallback(() => {
    loadedRef.current = false
    setState({ status: 'loading' })
    load()
  }, [load])
  // 読めなかったまま止まっているときは、このタブに戻ってきたときに、自分から読み直す。
  useRetryOnReturn(state.status === 'error', retry)
  // 読めているときも、タブに戻ってきたら、後ろで読み直す（ほかのタブで作った・削除したチャンネルを合わせる）。
  // 読み込み中も、今から読み直す（戻る前に始めた読みが届かなかったときに、「もう一度試す」のまま止まらない。Q-590）。
  useRetryOnReturn(state.status === 'ready' || state.status === 'loading', load)

  // チャンネルが作られた・削除された・人が入った・抜けたときは、すぐ届く知らせで読み直す（Q-56）。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      // members：オーナーが変わった・自分がキックされた（Q-84）。読み直すと、オーナーでなくなったことが分かる（Q-87）。
      if (
        event.type === 'resync' ||
        ((event.type === 'channels' || event.type === 'members') && event.workspaceId === workspaceId)
      ) {
        reader.soon(isReconnect(event))
      }
    })
  }, [subscribe, workspaceId, reader])

  const onDeleted = useCallback(
    (conversationId: number) => {
      setDeletedIds((prev) => (prev.includes(conversationId) ? prev : [...prev, conversationId]))
      load()
    },
    [load],
  )

  switch (state.status) {
    case 'loading':
      return <Loading />
    case 'notFound':
      return <NotFound />
    case 'error':
      return <Unreachable failure={state.failure} onRetry={retry} />
    case 'left':
      return (
        <main className="settings-page">
          <LeftView userId={user.id} workspaceId={workspaceId} reason={state.reason} name={state.name} onStillMember={retry} />
        </main>
      )
    case 'demoted':
      return (
        <DemotedView
          userId={user.id}
          workspaceId={workspaceId}
          name={state.name}
          transferredTo={state.transferredTo}
        />
      )
    case 'ready': {
      const { detail } = state
      const all = detail.conversations.filter((c) => c.kind === 'channel')
      const channels = all.filter((c) => !deletedIds.includes(c.id))
      // 数は、サーバーが数えたものを使う。この画面で削除して、まだ読み直せていない分は、引いておく。
      const count = (detail.channelCount ?? all.length) - (all.length - channels.length)
      const limit = detail.channelLimit ?? DEFAULT_CHANNEL_LIMIT
      return (
        <ConfirmGroupContext.Provider value={confirmGroup}>
        <main className="settings-page">
          <h1>{detail.workspace.name} の設定</h1>
          <p>
            <SettingsBackLink workspaceId={workspaceId}>戻る</SettingsBackLink>
          </p>
          <InviteSection userId={user.id} workspaceId={workspaceId} workspaceName={detail.workspace.name} onNotFound={onNotFound} />
          <MemberSection
            workspaceId={workspaceId}
            workspaceName={detail.workspace.name}
            onLostOwnership={onLostOwnership}
            onTransferred={onTransferred}
          />
          <ChannelSection
            workspaceId={workspaceId}
            channels={channels}
            count={count}
            limit={limit}
            onDeleted={onDeleted}
            onReload={load}
          />
          <NewChannelSection
            userId={user.id}
            workspaceId={workspaceId}
            count={count}
            limit={limit}
            stamp={stamp}
            onReload={load}
            onNotFound={onNotFound}
          />
        </main>
        </ConfirmGroupContext.Provider>
      )
    }
  }
}

// 「チャンネルを作る」に入れてあった文（コピーできる形で残すもの）。タブの中の覚えを、そのまま映す：
// 応答を待っていたものがあとから作れたら、もう残さない。
function useLeftChannelText(userId: number, workspaceId: number): string {
  const draft = useChannelDraft(userId, workspaceId)
  return [draft.name, draft.description].filter((s) => s.trim() !== '').join('\n')
}

// メンバーでなくなった設定の画面（U-09・Q-311）。入力した文も出す。
function LeftView(props: {
  userId: number
  workspaceId: number
  reason: 'kicked' | 'left'
  name: string | null
  onStillMember: () => void
}) {
  const text = useLeftChannelText(props.userId, props.workspaceId)
  return <LeftWorkspaceView {...props} knownChannels={NO_KNOWN_CHANNELS} channelDraftText={text} />
}

// 開いている間にオーナーでなくなった設定の画面（Q-87。画面設計書の S-07「メンバー」）。
// 「チャンネルを作る」に入れてあった名前・説明は、消さずに、コピーできる形で残す（書いたものを黙って隠さない）。
function DemotedView({
  userId,
  workspaceId,
  name,
  transferredTo,
}: {
  userId: number
  workspaceId: number
  name: string
  transferredTo: string | null
}) {
  const messageRef = useRef<HTMLParagraphElement>(null)
  // 画面が切り替わったら、フォーカスを文へ移す（押したボタン・入力は、まとまりごと消えるため）。
  useEffect(() => {
    messageRef.current?.focus()
  }, [])
  const draftText = useLeftChannelText(userId, workspaceId)
  // 待っていた「作る」が成功すると、下の欄は消える。欄にフォーカスがあったら、上の文へ移す。
  const leftoverFocus = useFocusWhenGone(messageRef)
  return (
    <main className="settings-page">
      <h1>{name} の設定</h1>
      <p ref={messageRef} tabIndex={-1} role="status" className="info-box">
        {transferredTo !== null
          ? `「${name}」のオーナーを${transferredTo}さんに譲りました。この画面は、オーナーだけが使えます。`
          : 'オーナーではなくなったため、この画面は使えません。'}
      </p>
      <p>
        {/* 「戻る」と同じ決まり（Q-300）。 */}
        <SettingsBackLink workspaceId={workspaceId}>ワークスペースへ戻る</SettingsBackLink>
      </p>
      {draftText !== '' && (
        <div className="leftover" {...leftoverFocus}>
          <p id="demoted-draft-hint">「チャンネルを作る」に入れてあった文です。要るときは、コピーしてください。</p>
          <textarea
            readOnly
            aria-label="チャンネルを作るの書きかけ"
            aria-describedby="demoted-draft-hint"
            rows={Math.min(Math.max(draftText.split('\n').length, 2), 6)}
            value={draftText}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>
      )}
    </main>
  )
}

// ---- 残りの長さを数える時計 ----
//
// サーバーがくれるのは「残りの秒」。受け取ってから何秒たったかを、この PC で数えて引く
// （期限の日時そのものを、この PC の時計と比べない。この PC の時計が何分かずれていても、残りは正しく出る）。
// 「何秒たったか」は、2 つの時計で数える。
//   - perf：ページを開いてからの長さ（performance.now）。PC の時計を直しても、飛ばない。
//           ただし、PC が眠っている間は、進まないブラウザがある。
//   - date：PC の時計（Date.now）。眠っている間も進む。ただし、時計を直すと飛ぶ。
// 2 つのうち、長くたったほうを使う（残りを長く見せすぎない）。
// 2 つが食いちがったら（眠っていた・時計を直した）、一覧をサーバーから読み直して、合わせ直す。
type Clock = { perf: number; date: number }

function readClock(): Clock {
  return { perf: performance.now(), date: Date.now() }
}

// 2 つの時計の食いちがいを、「ずれた」と見る大きさ。
const CLOCK_DRIFT_MS = 5_000

// 一覧に出すリンク 1 つ。received は、サーバーから受け取ったときの時計。
type Row = { invite: Invite; received: Clock }

// 残りの長さ（ミリ秒）。
function remainingMs(row: Row, now: Clock): number {
  const elapsed = Math.max(now.perf - row.received.perf, now.date - row.received.date, 0)
  return row.invite.remainingSeconds * 1000 - elapsed
}

function drifted(row: Row, now: Clock): boolean {
  return Math.abs(now.perf - row.received.perf - (now.date - row.received.date)) > CLOCK_DRIFT_MS
}

// 一覧に出すか。期限が切れたリンクは出さない。
// ただし、2 つの時計が食いちがっている行は、短くたったほうの時計でまだ残りがあれば、出し続ける
// （PC の時計を進めただけで、使えるリンクを黙って消さない。本当の残りは、読み直しで分かる）。
function visible(row: Row, now: Clock): boolean {
  if (remainingMs(row, now) > 0) {
    return true
  }
  if (!drifted(row, now)) {
    return false
  }
  const shortest = Math.max(Math.min(now.perf - row.received.perf, now.date - row.received.date), 0)
  return row.invite.remainingSeconds * 1000 - shortest > 0
}

// 時計が食いちがっていて、残りの長さが分からない間に出す文。
const REMAINING_UNKNOWN = '残りを確かめ直しています…'

type ListState = { status: 'loading' } | { status: 'ready'; rows: Row[] } | { status: 'error'; failure: LoadFailure }

// 残りの長さを直す間隔（S-07：1 分ごと）。
const TICK_MS = 60_000

// 操作のあとに、フォーカス（キーボードで今いる場所）を移す先。
//   - revoke：その行の「無効にする」ボタン（確かめを「やめる」で閉じたとき）
//   - heading：見出し「招待リンク」（行が一覧から消えたとき。消えた行のボタンには、戻れない）
type FocusTarget = { kind: 'revoke'; id: number } | { kind: 'heading' }

// 招待リンクを作れず、サーバーが理由の文を返さなかったときの文。
const CREATE_FAILED = 'リンクを作れませんでした。少ししてから、もう一度試してください。'

// 「招待リンク」のまとまり（F-24・F-31）。
function InviteSection({
  userId,
  workspaceId,
  workspaceName,
  onNotFound,
}: {
  userId: number
  workspaceId: number
  // 離れたあとの知らせの文に使う名前（画面設計書 4.8 操作の表）。
  workspaceName: string
  onNotFound: () => void
}) {
  const [list, setList] = useState<ListState>({ status: 'loading' })
  // 今の時計。1 分ごと・一番近い期限のときに進めて、残りの長さを直し、期限が切れたリンクを一覧から消す。
  const [now, setNow] = useState<Clock>(readClock)
  const [error, setError] = useState<Failure | null>(null)
  // うまくいった操作の知らせ（「リンクを作りました。」など）。画面を読み上げる道具に伝えるためのもの。
  const [notice, setNotice] = useState('')
  // 「無効にできませんでした」が出ているリンクの番号。
  const [errorId, setErrorId] = useState<number | null>(null)
  // 「新しいリンクを作る」のサーバーの応答を待っているか。離れて戻った画面でも押せないように、ページの中に 1 つだけ覚える（Q-548）。
  const sendingName = `invite-create:${workspaceId}`
  const creating = useSending(userId, sendingName)
  // 少し前に作っていたときの「もう 1 つ作りますか？」と、「作る」の結果の文（L-105）。
  // 上の error・notice とは別に持つ（「無効にする」の結果で、作れなかった理由が消えないように）。
  const mainRef = useRef<HTMLButtonElement>(null)
  const ask = useAskAgain<{ id: number }>(useConfirmGroup(), mainRef)
  // 「無効にしますか？」と確かめているリンクの番号。
  const [confirmId, setConfirmId] = useState<number | null>(null)
  // 無効にする返事を待っているリンクの番号（表示用と、2 回押しを止める用）。
  const [revokingIds, setRevokingIds] = useState<number[]>([])
  const revokingRef = useRef(new Set<number>())
  // コピーの結果（どのリンクで、できたか）。
  const [copied, setCopied] = useState<{ id: number; ok: boolean } | null>(null)

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」。Q-334）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()
  // 一覧を 1 回でも読めたか。
  const loadedRef = useRef(false)
  // 無効にしようとして「見つかりません」と返った操作。もう無効だったのか、オーナーでなくなったのかは、この返事だけでは分からない。
  // 次に一覧を読めたら、まだオーナーで、リンクはもう無効だった（できていた）と分かるので、そこで成功と知らせる（L-184）。
  const goneOpsRef = useRef<AwayOperation[]>([])

  // フォーカスを移すための道具。
  const sectionRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const focusTargetRef = useRef<FocusTarget | null>(null)

  // 一覧をサーバーに聞く。画面はそのままで、答えが来たときにだけ状態を書き換える。
  const read = (signal: AbortSignal): Promise<ReadOutcome> =>
    fetchInvites(workspaceId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          const received = readClock()
          loadedRef.current = true
          setNow(received)
          setList({ status: 'ready', rows: result.data.map((invite) => ({ invite, received })) })
          goneOpsRef.current.splice(0).forEach((op) => op.done())
          return 'ok'
        }
        if (result.error.kind === 'http' && result.error.code === 'not_found') {
          // もうオーナーでない・メンバーでない。設定の画面ごと「見つかりません」にする。
          onNotFound()
          return 'stop'
        }
        // 読めなかった。前に読めた一覧があれば、それを出し続ける（通信が少し切れただけで、一覧を消さない）。
        // まだ 1 回も読めていないときだけ、「読めなかった」にする（「0 個」とは出さない）。
        // ログインが切れていた・人が変わっていたときは、通信のせいにしない。
        const failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
        setList((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure }))
        // 前に読めていれば、間を空けて聞き直す（Q-586 と同じ）。
        return rereadOutcome(loadedRef.current, result.error)
      })
      .catch((): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        setList((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure: 'network' }))
        return loadedRef.current ? 'retry' : 'stop'
      })
  // いつ読むか（つなぎ直しではずらす・1 本ずつ・聞き直し・片づけ）は、共通の部品が持つ（L-93）。
  const reader = useSpreadReader({ part: 'invites', read })
  // 待たずに今読む。前の読みは捨てる（遅い古い答えが、あとから届いて、新しい答えを上書きしないように）。
  const load = useCallback(() => {
    void reader.now()
  }, [reader])

  // 最初に 1 回読む。
  useEffect(() => {
    load()
  }, [load])

  // つながった・つなぎ直した（resync）：切れていた間の分を読み直す（U-04）。
  const { subscribe } = useRealtime()
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === 'resync') {
          reader.soon(isReconnect(event))
        }
      }),
    [subscribe, reader],
  )

  // このタブに戻ってきたときに、後ろで読み直す（ほかのタブで作った・無効にしたリンクを、一覧に合わせる）。
  // 一覧が「読めなかった」のまま止まっているときも、ここで読み直される。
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

  // 前に開いていた設定の画面（片づけ済み）が送った「作る」「無効にする」で、リンクが変わった、という知らせを受けて、
  // 一覧を読み直す（今の一覧には、作ったリンクが入っていない・無効にしたリンクが残っているかもしれない）。
  useEffect(() => {
    const onChanged = (event: Event) => {
      if (invitesChangedOf(event) === workspaceId) {
        load()
      }
    }
    window.addEventListener(INVITES_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(INVITES_CHANGED_EVENT, onChanged)
  }, [workspaceId, load])

  // 1 分ごとに、今の時計を進める。
  useEffect(() => {
    const timer = window.setInterval(() => setNow(readClock()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  // 一番近い期限のときにも、時計を進める（1 分ごとだけだと、切れたリンクが、最長 1 分、一覧に残る）。
  useEffect(() => {
    if (list.status !== 'ready') {
      return
    }
    const waits = list.rows.map((row) => remainingMs(row, now)).filter((ms) => ms > 0)
    if (waits.length === 0) {
      return
    }
    // 少しだけ遅らせて、期限をちょうど過ぎてから進める。
    const timer = window.setTimeout(() => setNow(readClock()), Math.min(...waits) + 50)
    return () => window.clearTimeout(timer)
  }, [list, now])

  // 2 つの時計が食いちがったら（PC が眠っていた・時計を直した）、一覧を読み直して、残りの長さを合わせ直す。
  // 読み直せなかったときは、次に時計を進めたとき（1 分後）に、また試す。
  useEffect(() => {
    if (list.status === 'ready' && list.rows.some((row) => drifted(row, now))) {
      load()
    }
  }, [list, now, load])

  // 期限が切れていないリンクだけを出す。
  const rows = list.status === 'ready' ? list.rows.filter((row) => visible(row, now)) : []
  // 確かめを出している行が、今も一覧にあるか。
  const confirmVisible = confirmId !== null && rows.some((row) => row.invite.id === confirmId)
  // 確かめを出していた行が一覧から消えたら、確かめも閉じる。開いたままにすると、同じ行があとで
  // 一覧に戻ったとき（時計のずれを直した読み直し、など）に、押していないのに確かめが開く。
  // （描画の途中で状態を直す、React の決まった書き方。直したら、すぐ描画し直される。）
  if (confirmId !== null && !confirmVisible && list.status === 'ready') {
    setConfirmId(null)
  }
  // 無効にできなかったと出したリンクが、一覧から消えた（返事だけが届かず、無効にはなっていた・期限が切れた）。もう当てはまらない文を消す。
  if (errorId !== null && list.status === 'ready' && !rows.some((row) => row.invite.id === errorId)) {
    setErrorId(null)
    setError(null)
  }
  // フォーカスが最後にあった行の番号（行の外・どこにもないときは null）。
  const focusRowRef = useRef<number | null>(null)

  // フォーカスを移す。画面を書き直すたびに動かし、移す先が決まっているときだけ移す
  // （ボタンを画面から消すと、キーボードのフォーカスがどこにもなくなる。消す前に、移す先を決めておく）。
  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    let target = focusTargetRef.current
    focusTargetRef.current = null
    // フォーカスがあった行が、押していないのに消えた（期限が切れた・読み直したらなくなっていた）。
    // フォーカスがどこにもなくなっていたら、見出しへ移す。
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-invite-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      if (target === null && document.activeElement === document.body) {
        target = { kind: 'heading' }
      }
    }
    if (target === null) {
      return
    }
    if (target.kind === 'revoke') {
      const button = sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-revoke-id="${target.id}"]`)
      if (button) {
        button.focus()
        return
      }
      // その行が、もうない。見出しへ移す。
    }
    headingRef.current?.focus()
  })

  // 自分の操作（作った・無効にした）の結果を、一覧に当てはめたあとで呼ぶ。
  // 一覧を聞いている途中だったら、聞き直す。途中の呼び出しは、操作の前に出したものかもしれない。
  // その答え（作ったリンクが入っていない・無効にしたリンクが残っている一覧）があとから届くと、
  // 今当てはめた結果が、古い中身で上書きされる。聞き直すと、古い呼び出しはやめになる。
  // まだ 1 回も一覧を読めていないとき（読み込み中・読めなかった）も、聞き直す。
  // そのときは、結果を当てはめる一覧がないので、聞き直さないと、作ったリンクが画面に出ないままになる。
  function reloadIfLoading() {
    if (reader.busy || !loadedRef.current) {
      load()
    }
  }

  // afterId は、「もう 1 つ作る」のとき、確かめで見せた番号（L-105）。
  async function handleCreate(afterId?: number) {
    if (isSending(userId, sendingName)) {
      return
    }
    const more = afterId !== undefined
    // ほかの操作（「無効にする」）の結果の文は消さない（無効にできていないことに、気づけなくなる）。
    ask.begin(more)

    // 合言葉。前の送信の返事がまだ分かっていなければ、同じものを使う。なければ作って、送る前に覚える。
    const { clientKey, settled } = takeCreateKey(userId, sendingName, '')
    const finishSending = beginSending(userId, sendingName)
    // 結果が分かったら（作れた・はっきり断られた）、合言葉を捨てる。次に押したときは、別の送信になる。
    // これは、下の「この部品がまだ画面にあるか」の確かめより前に、必ず行う。
    // 設定の画面を離れたあとに返事が届いたときも、捨てないと、使い終わった合言葉がタブの中に残り、
    // 次に開いた画面の「作る」が、前と同じ送信になる（押しても、新しいリンクができない）。
    const settle = (created: boolean) => {
      // 捨てるのは、今送った合言葉のときだけ（あとの送信が覚えた別の合言葉を、消さない）。
      settled()
      if (created && !aliveRef.current) {
        // この部品は、もう片づけられている。今出ている設定の画面に、結果を伝える。
        announceInvitesChanged(workspaceId)
      }
    }

    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    const awayOp = beginAway(`invite-create:${workspaceId}`)
    const awayLead = `『${workspaceName}』の招待リンクを作れませんでした。`
    try {
      const result = await createInvite(workspaceId, clientKey, afterId)
      if (result.ok) {
        settle(true)
        const { invite, replayed } = result.data
        const left = away()
        // 離れたあとに、前に作ったリンクが返っただけのときは、一覧が増えないので、共通の枠で知らせる（Q-601）。
        if (left && replayed) {
          awayOp.tell(`『${workspaceName}』の招待リンクは、前に作ったものです。新しくは作っていません。`)
        }
        // 知らせ（上）のあとで呼ぶ：先に呼ぶと、残っていた失敗が消えてから足すので、知らせの並びが変わる（画面設計書 4.8）。
        awayOp.done()
        if (left) {
          // 離れたあと：画面もフォーカスも動かさない（作れたリンクは、次に開いたときの一覧に出る。U-02）。
          if (aliveRef.current) {
            // 同じ画面が残ったまま、場所だけが変わった。一覧は、自分で読み直す。
            load()
          }
          return
        }
        ask.close(true)
        const row: Row = { invite, received: readClock() }
        // 一覧の先頭に足す（新しい順）。もうあれば（同じ送信が 2 回届いたときなど）、入れ替えるだけ。
        setList((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', rows: [row, ...prev.rows.filter((r) => r.invite.id !== row.invite.id)] }
            : prev,
        )
        // 前に作ったリンクが返っただけなのに「作りました。」と出すと、増えない理由が分からない（Q-601）。
        // この知らせは、あとから届いた「無効にする」の結果で消えないように、「作る」の結果の所に出す。
        if (replayed) {
          ask.tell('前に作ったリンクです。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。')
        } else {
          ask.tell('リンクを作りました。')
        }
        reloadIfLoading()
        return
      }
      const err = result.error
      const existing = recentInviteOf(err)
      if (existing !== null) {
        // 少し前に作った、使えるリンクがある（別のタブ・返事が届かなかった送信）。新しくは作られていない。
        // 合言葉は捨てない：遅れている前の送信があとから届いても、「もう 1 つ作る」と合わせて 1 つしかできないように。
        // 一覧を読み直して、前に作ったリンクを出す。
        if (aliveRef.current) {
          load()
        } else {
          announceInvitesChanged(workspaceId)
        }
        if (away()) {
          // 失敗ではないので、赤くない枠に出す（Q-601 と同じ）。あとで作れたら消える。
          awayOp.tell(
            `『${workspaceName}』の招待リンクは、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。`,
          )
        } else {
          ask.refused(
            existing,
            more,
            '招待リンクは、少し前に作っています。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。',
          )
        }
        return
      }
      // 届かなかった・サーバーの中の失敗（500 番台）・ログインが切れていたときは、作られたかどうかが
      // 分からない・やり直す送信なので、合言葉を残す。
      // はっきり断られたとき（もうオーナーでない・上限・合言葉がもう使えない・形が違う）は、作られていないので、捨てる。
      const refused =
        err.kind === 'http' &&
        (err.code === 'not_found' ||
          err.code === 'invite_limit' ||
          err.code === 'client_key_used' ||
          err.code === 'bad_request')
      if (refused) {
        settle(false)
      }
      if (away()) {
        // 合言葉の後始末（settle）は上で済んでいる。失敗は共通の枠へ（黙って捨てない）。
        awayOp.fail(awayLead, err)
        return
      }
      if (err.kind === 'http' && err.code === 'not_found') {
        onNotFound()
        return
      }
      ask.close(true)
      // 近くに「無効にする」のボタンもあるので、どのボタンを押すかを文に入れる。
      ask.fail(
        err.kind === 'network'
          ? '送れませんでした。通信を確かめて、もう一度「新しいリンクを作る」を押してください。'
          : actionErrorMessage(err, CREATE_FAILED),
      )
    } catch {
      if (away()) {
        awayOp.fail(awayLead, null)
      } else {
        ask.close(true)
        ask.fail(CREATE_FAILED)
      }
    } finally {
      finishSending()
    }
  }

  // 確かめを開く。
  function openConfirm(inviteId: number) {
    setError(null)
    setNotice('')
    // 前の「作る」の結果も消す（作ったリンクを無効にしたあとに「作りました。」、上限が空いたあとに「10 個までです」を残さない）。
    ask.clearResult()
    setConfirmId(inviteId)
  }

  // 確かめを閉じる（やめる・Esc・画面ごと移った）。返事待ちの間のやめる・Esc は、ConfirmBox が止める。
  // フォーカスを「無効にする」へ戻すのは、ConfirmBox の returnFocus。
  function closeConfirm() {
    setConfirmId(null)
  }

  async function handleRevoke(inviteId: number) {
    if (revokingRef.current.has(inviteId)) {
      return
    }
    revokingRef.current.add(inviteId)
    setRevokingIds((prev) => [...prev, inviteId])
    setError(null)
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    const awayOp = beginAway(`invite-revoke:${workspaceId}:${inviteId}`)
    const awayLead = `『${workspaceName}』の招待リンクを無効にできませんでした。`
    try {
      const result = await revokeInvite(workspaceId, inviteId)
      const gone = !result.ok && result.error.kind === 'http' && result.error.code === 'not_found'
      if (result.ok) {
        awayOp.done()
      }
      if ((result.ok || gone) && away()) {
        // 離れたあと（この部品が片づけられた・残ったまま別の履歴へ移った）。今出ている一覧から消してもらう（L-184）。
        // 「見つかりません」も、その行はもう使えないので同じ。
        announceInvitesChanged(workspaceId)
      }
      if (away()) {
        // 離れたあと：無効にできたなら、画面もフォーカスも動かさない。
        // できなかったときは、共通の枠に出す（U-02・Q-334）。「見つかりません」も出す：もう無効だったのか、
        // オーナーでなくなって無効にできなかったのかを、離れたあとの画面では見分けられないため（黙らない。Q-345 の 2）。
        if (!result.ok) {
          awayOp.fail(awayLead, result.error)
        }
        return
      }
      // 無効にできた。「見つかりません」と返ったときも、一覧からは消す
      // （このワークスペースの使えるリンクではない、ということ。出したままにしない）。
      // そのあと一覧を読み直す。もうオーナーでなくなっていたのなら、読み直しが「見つかりません」になり、
      // 設定の画面ごと閉じる。
      if (result.ok || gone) {
        setList((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', rows: prev.rows.filter((r) => r.invite.id !== inviteId) }
            : prev,
        )
        // 行が消えるので、フォーカスを見出しへ移す。ただし、待っている間に、ほかの場所（別の行のボタンなど）へ
        // 自分で移っていた人のフォーカスは、動かさない。
        const active = document.activeElement
        const row = sectionRef.current?.querySelector(`li[data-invite-id="${inviteId}"]`)
        if (active === null || active === document.body || (row !== null && row !== undefined && row.contains(active))) {
          focusTargetRef.current = { kind: 'heading' }
        }
        // 閉じるのは、この行の確かめだけ（待っている間に開いた、別の行の確かめは閉じない）。
        setConfirmId((prev) => (prev === inviteId ? null : prev))
        setNotice('リンクを無効にしました。')
        if (gone) {
          goneOpsRef.current.push(awayOp)
          load()
        } else {
          reloadIfLoading()
        }
        return
      }
      // 無効にできなかった。確かめの行は開いたままにして、もう一度押せるようにする。
      setErrorId(inviteId)
      setError(awayOp.here(actionErrorMessage(result.error, '無効にできませんでした。少ししてから、もう一度試してください。')))
    } catch {
      if (away()) {
        awayOp.fail(awayLead, null)
      } else {
        setErrorId(inviteId)
        setError(awayOp.here('無効にできませんでした。少ししてから、もう一度試してください。'))
      }
    } finally {
      revokingRef.current.delete(inviteId)
      if (aliveRef.current) {
        setRevokingIds((prev) => prev.filter((id) => id !== inviteId))
      }
    }
  }

  async function handleCopy(invite: Invite) {
    let ok = false
    try {
      // clipboard は、HTTPS か localhost でだけ使える。ないブラウザでは、ここで例外になる。
      await navigator.clipboard.writeText(inviteUrl(invite.token))
      ok = true
    } catch {
      ok = false
    }
    if (aliveRef.current) {
      setCopied({ id: invite.id, ok })
    }
  }

  return (
    <section
      ref={sectionRef}
      className="settings-section"
      aria-labelledby="invite-heading"
      // フォーカスが、どの行にあるかを覚える（その行が消えたときに、行き先を決めるため）。
      onFocus={(e) => {
        const row = e.target.closest('li[data-invite-id]')
        focusRowRef.current = row === null ? null : Number(row.getAttribute('data-invite-id'))
      }}
    >
      {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（行が消えたあとの行き先）。 */}
      <h2 id="invite-heading" ref={headingRef} tabIndex={-1}>
        招待リンク
      </h2>
      <p className="sub">
        リンクを渡した人が、このワークスペースに参加できます。期限は 7 日で、何人でも使えます。使えるリンクは 10
        個までです。
      </p>

      <FailureText failure={error} className="alert-box" />
      {/* うまくいった操作の知らせ。入れ物は、いつも画面に置いておく
          （知らせと一緒に入れ物を足すと、読み上げる道具が読まないことがある）。 */}
      <p role="status" className="sub status-line">
        {notice}
      </p>

      {/* 「作る」の結果（作れなかった理由と、確かめを出せないときの断りの文）。上の、ほかの操作の知らせとは分ける。 */}
      {ask.error !== null && (
        <p role="alert" className="alert-box">
          {ask.error}
        </p>
      )}
      <p role="status" className="sub status-line">
        {ask.notice}
      </p>

      {/* 送っている間は、disabled ではなく aria-disabled にする。disabled にすると、キーボードで押した人の
          フォーカスが、ボタンから外れてどこにもなくなる。押されても、handleCreate が何もしない。 */}
      {ask.asked === null && (
        <button ref={mainRef} type="button" className="primary" onClick={() => void handleCreate()} aria-disabled={creating}>
          {creating ? '作っています…' : '新しいリンクを作る'}
        </button>
      )}
      <AskAgainBox
        ask={ask}
        subject={() => '招待リンク'}
        busy={creating}
        mainRef={mainRef}
        onMore={(existing) => void handleCreate(existing.id)}
      />

      {list.status === 'loading' && (
        <p role="status" className="sub">
          読み込んでいます…
        </p>
      )}
      {list.status === 'error' && (
        <>
          <p role="alert" className="alert-box">
            {loadFailureMessage(list.failure)}
          </p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              // このボタンは、押すと消える。フォーカスを、見出しへ移す。
              focusTargetRef.current = { kind: 'heading' }
              setList({ status: 'loading' })
              load()
            }}
          >
            もう一度試す
          </button>
        </>
      )}
      {list.status === 'ready' && rows.length === 0 && <p className="sub">使えるリンクはありません。</p>}
      {rows.length > 0 && (
        <ul className="invite-list">
          {rows.map((row) => {
            const { invite } = row
            // この行の「残り」の文の名前。入力とボタンに結び付けて、読み上げる道具が
            // 「どのリンクのボタンか」を、残りの長さで言い分けられるようにする。
            const remainingId = `invite-remaining-${invite.id}`
            const revoking = revokingIds.includes(invite.id)
            return (
              <li key={invite.id} className="invite-row" data-invite-id={invite.id}>
                <div className="invite-main">
                  {/* 書き換えられない入力に、リンクの全部を出す（選んでコピーできるように）。押すと、全部を選ぶ。 */}
                  <input
                    type="text"
                    readOnly
                    aria-label="招待リンク"
                    aria-describedby={remainingId}
                    value={inviteUrl(invite.token)}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <span id={remainingId} className="invite-remaining">
                    {drifted(row, now) ? REMAINING_UNKNOWN : remainingLabel(Math.floor(remainingMs(row, now) / 1000))}
                  </span>
                </div>
                {/* 確かめは、出さない間も置いておく（閉じたあとに「無効にする」へフォーカスを戻すため。ConfirmBox）。 */}
                <ConfirmBox
                    open={confirmId === invite.id}
                    question="このリンクを無効にしますか？ 渡した相手は入れなくなります。"
                    actLabel="無効にする"
                    busyLabel="無効にしています…"
                    busy={revoking}
                    onAct={() => void handleRevoke(invite.id)}
                    onClose={closeConfirm}
                    returnFocus={() =>
                      sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-revoke-id="${invite.id}"]`) ??
                      null
                    }
                    // 同じ画面のまま移って閉じ、行き場がなくなったら、開いたボタン（なければまとまりの見出し）へ（Q-335）。
                    onMoveFocusLost={() =>
                      (
                        sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-revoke-id="${invite.id}"]`) ??
                        headingRef.current
                      )?.focus()
                    }
                    actDescribedBy={remainingId}
                    cancelDescribedBy={remainingId}
                  />
                {confirmId !== invite.id && (
                  <div className="invite-actions">
                    <button
                      type="button"
                      className="secondary"
                      aria-describedby={remainingId}
                      onClick={() => void handleCopy(invite)}
                    >
                      コピー
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      aria-describedby={remainingId}
                      data-revoke-id={invite.id}
                      onClick={() => openConfirm(invite.id)}
                    >
                      無効にする
                    </button>
                  </div>
                )}
                {/* コピーの結果。入れ物は、いつも置いておく（上の知らせと同じ理由）。 */}
                <span role="status" className={`status-line ${copied?.id === invite.id && !copied.ok ? 'field-error' : 'sub'}`}>
                  {copied?.id === invite.id
                    ? copied.ok
                      ? 'コピーしました'
                      : 'コピーできませんでした。リンクを選んで、コピーしてください。'
                    : ''}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
