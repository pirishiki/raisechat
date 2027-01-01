import { isComposingKey } from '../lib/composing.ts'
import { useCopyNote } from '../lib/copyNote.ts'
import { UNCOVER_MS, useCovered } from '../lib/cover.ts'
import { focusAndReveal, focusNoScroll, showWhole } from '../lib/focusFrame.ts'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LeftoverItems } from '../components/LeftoverFiles.tsx'
import { ConfirmBox, type ConfirmCloseReason } from '../components/ConfirmBox.tsx'
import { useFocusRescue } from '../lib/useFocusRescue.ts'
import type { ChangeEvent, FormEvent, KeyboardEvent, Ref, RefObject } from 'react'
import type { User } from '../api/auth.ts'
import { fetchChannelMembers, joinChannel } from '../api/channels.ts'
import { isAbortError, type ApiResult } from '../api/client.ts'
import {
  conflictCurrent,
  deleteMessage,
  editMessage,
  fetchChanges,
  fetchMessage,
  fetchMessages,
  fetchThread,
  reactToMessage,
  type Message,
  type MessagePage,
  type MessageRange,
} from '../api/messages.ts'
import { EmojiPicker } from '../emoji/EmojiPicker.tsx'
import { noteEmojiUsed, takeEmojiStamp, type EmojiStamp } from '../lib/emojiMemory.ts'
import { refocusAfterOutsidePress, type PickerCloseReason } from '../emoji/pickerClose.ts'
import { ReactionBar } from './ReactionBar.tsx'
import type { ApiError } from '../api/client.ts'
import { FailureTray } from '../awayNotice/FailureTray.tsx'
import { frameBox } from '../awayNotice/frameBox.ts'
import { tailIfReachable, useAwayOperation, type AwayOperation } from '../awayNotice/useAwayFailure.ts'
import { useNotJoinedNotice } from '../awayNotice/useNotJoinedNotice.ts'
import { useAuth } from '../auth/context.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { findMentions, mentionsMe } from '../lib/mentions.ts'
import { isNarrowNow, useDotsScreen } from '../lib/narrow.ts'
import { insertRange, noteFieldFocused, noteFieldLeft, noteFieldPressed } from '../lib/insertRange.ts'
import { useTipInput } from '../lib/tipInput.ts'
import { useBodyCopyFailure } from '../awayNotice/useReadOperation.ts'
import { ReactorsDialog } from './ReactorsDialog.tsx'
import { RowDots, RowMenu, type RowAction } from './RowMenu.tsx'
import { useRowMenuHandle } from './rowMenuHandle.ts'
import { useNewestBehindFrame } from './useNewestBehindFrame.ts'
import { useMentionSuggest, type MentionPerson } from './MentionSuggest.tsx'
import {
  applyKnownChanges,
  DELETED_BY_ME,
  isGoneParent,
  isKnownDeleted,
  isTombstone,
  rememberChanges,
  type KnownChanges,
} from '../lib/messageChanges.ts'
import {
  cleanBody,
  discardPending,
  dismissLostEdit,
  DRAFTS_CHANGED_EVENT,
  forgetSentMessage,
  forgetConversationReasons,
  forgetReasons,
  isAllRemembered,
  moveEditToLost,
  withoutEditError,
  moveThreadDraftToLost,
  editAwayKey,
  readMessageDraft,
  rebaseKept,
  returnPendingToDraft,
  subscribeRemembered,
  unmarkRefused,
  writeDraftBody,
  lostFramesOf,
  threadLostEditsOf,
  threadParentsWithText,
  withoutLost,
  writeEditDraft,
  writeMessageDraft,
  type DraftPlace,
  type EditDraft,
  type LostAt,
  type LostEdit,
  type MessageDraft,
  type Refused,
} from '../lib/messageDrafts.ts'
import {
  ATTACHMENT_UNAVAILABLE_MESSAGE,
  DM_PARTNER_GONE_MESSAGE,
  NOT_JOINED_MESSAGE,
  PASSING_REASONS,
  SENT_THEN_DELETED_MESSAGE,
  reasonUnderThin,
} from '../lib/sendReasons.ts'
import { formatLastReply, formatTime, toRows } from '../lib/messageRows.ts'
import { loadFailureMessage, loadFailureOf } from '../lib/messages.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { hasUnknownLogout, isLoggingOut } from '../lib/tabGuard.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { useUnread } from '../unread/context.ts'
import { ActionLabel } from './ActionLabel.tsx'
import { MessageBody } from './MessageBody.tsx'
import { hasReturnable } from '../lib/channelNotices.ts'
import { subscribeLeftovers, useLeftover } from '../lib/leftDrafts.ts'
import { EditBox } from './MessageEditParts.tsx'
import { NewNotice } from './NewNotice.tsx'
import {
  deliver,
  channelReasonOf,
  isInFlight,
  isOutboxFor,
  OUTBOX_EVENT,
  settleGoneSends,
  wasGone,
  type OutboxDetail,
} from './outbox.ts'
import { EDIT_SAVE_EVENT, beginEditSave, isEditSaving, type EditSaveDetail } from './editSaves.ts'
import { clearComposerFocus, showComposerFor, wantsComposerFocus } from '../lib/composerFocus.ts'
import { MemberCard } from '../dms/MemberCard.tsx'
import { removeAttachment, type Attachment } from '../api/attachments.ts'
import {
  canRestore,
  composeSlot,
  discardSlot,
  doneAttachments,
  editSlot,
  slotContents,
  slotFiles,
  hasUnfinished,
  restoreAttachments,
  slotKeyOf,
  subscribeRemoved,
  readSlot,
  subscribeUploads,
  takeAll,
  type UploadTarget,
} from '../lib/attachmentUploads.ts'
import { MessageAttachments } from './MessageAttachments.tsx'
import { AttachButton, AttachmentPreviews, InterruptedNotice } from './AttachmentTray.tsx'
import { useAttachDrop, useUploadSlot } from './attachHooks.ts'
import { useMarkEditOpen, useOpenEdits } from './openEdits.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useScrollStop } from '../lib/useScrollStop.ts'
import { recountFrom } from '../lib/repeatPress.ts'
import { useNameOf } from '../lib/roster.tsx'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { LoadingSkeleton } from '../components/LoadingSkeleton.tsx'
import { PANE_SPREAD_MAX_MS, type NewerPress, unreadableState, useListState, useMiddleLoads } from './useMiddleView.ts'
import { useAskAfterList } from './useAskAfterList.ts'
import { JUMP_HIGHLIGHT_MS } from './jumpHighlight.ts'
import { LOAD_NEAR_PX, READ_BAND_PX, fromBottom, fromTop, moveByWheel, rowCandidates } from '../lib/scrollFrame.ts'
import { createKeepView, type Cause, type KeepView } from './keepView.ts'
import { SteadyText } from '../components/SteadyText.tsx'

// 隠している所（cut より後ろ）に、自分の行（削除済みでない）があるか。あれば隠すのをやめて全部描く（Q-488）。
function hidesOwn(list: Message[], cut: number, userId: number): boolean {
  return list.some((m) => !m.deleted && m.userId === userId && m.seq > cut)
}

// 一覧の最後の seq（削除済みの行もふくむ。0 件なら 0）。K10 の cut に使う（fixlist 2）。
function maxSeq(list: Message[]): number {
  let max = 0
  for (const m of list) {
    if (m.seq > max) {
      max = m.seq
    }
  }
  return max
}

// cut より後ろに、削除済みでない行があるか（「新しいメッセージ ↓」を出すか。fixlist 2）。
function hasHiddenReal(list: Message[], after: number): boolean {
  return list.some((m) => m.seq > after && !m.deleted)
}

// 会話の列の中身：メッセージの一覧と、入力欄（機能定義書の F-11、画面設計書の S-05）。
// 呼ぶ側は、key に会話の番号を渡して、会話を切り替えたら中の状態を作り直す
// （前の会話のメッセージや書きかけを、次の会話に出さないため）。
//
// parentId を渡すと、スレッドの列の中身になる（F-14）。一覧は親への返信、入力欄は返信の入力欄、
// 書きかけ・送っている文・編集中の文は「会話＋親」ごとに覚える。上に親のメッセージを出す。
// 読み方・送り方・編集・削除の決まりは本流と同じなので、同じ部品を使う（2 つ作ると、片方だけ直し忘れる）。

// この画面の中で自分が変えたメッセージ（保存・削除・返信の送信）を、同じ会話のもう 1 つの列に伝える知らせ。
// 本流とスレッドの列は別々に変化を覚えているので、知らせ（message_changed）がまだ来ていなくても、
// 本流で直した親がスレッドの列にすぐ出るように、返信を送った・消したら本流の「返信 〇〇 件」がすぐ変わるようにする。
const LOCAL_CHANGES_EVENT = 'raisechat:local-message-changes'
type LocalChanges = { from: string; userId: number; conversationId: number; messages: Message[] }

function announceLocalChanges(detail: LocalChanges): void {
  window.dispatchEvent(new CustomEvent<LocalChanges>(LOCAL_CHANGES_EVENT, { detail }))
}

// 新しい分の取り直しの種類。
//   full：新しい分（通し番号の先）と、変わったもの（編集・削除）の両方を聞く。
//   changes：変わったものだけを聞く（message_changed を受けたとき。返信は本流の通し番号を進めないので、本流の新しい分は聞かない）。
type RefreshKind = 'full' | 'changes'

// 送って、まだ「送れた」と分かっていないメッセージ（画面には、薄く出す。C-07）。会話に 1 つまで（Q-38）。
//   sending：返事を待っている（「送っています…」）
//   failed：送れなかった（「送れませんでした」と、できることのボタン）。
// refused は、サーバーに断られた印（理由と、できることの種類。覚えと同じもの）。なければ、届いたか分からない。
// error は、届いたか分からないまま断られたときの理由（ログイン切れなど。L-139）。覚えない（Q-691）。
// unreadable は、その理由が「読めない」（「本文をコピー」を出す。Q-693）。
type Outbox = {
  body: string
  clientKey: string
  attachments?: Attachment[]
  refused?: Refused
  status: 'sending' | 'failed'
  error?: string
  unreadable?: boolean
}
// 覚えてある送信を、画面に出す形にする。今も返事を待っているなら sending、もう待っていない（読み込み直したあと・断られた）なら failed。
function outboxOf(userId: number, draft: MessageDraft): Outbox | null {
  return draft.pending === null ? null : { ...draft.pending, status: isInFlight(userId, draft.pending.clientKey) ? 'sending' : 'failed' }
}
// 「本文をコピー」の知らせを出す所。メッセージの番号か、送れなかった薄いメッセージ。

// フォーカスの行き先。input は入力欄、list はメッセージの枠、
// notFound は、入力欄がなくなったあとに出るもの（「この会話は見つかりません。」の文か、「参加する」のボタン）、
// swapped は、送れなかった薄いメッセージで、消えたボタンの代わりに出たボタン（「入力欄に戻す」⇔「本文をコピー」）。
type FocusTarget = 'input' | 'list' | 'notFound' | 'swapped'

// 書きかけの覚えが変わったという知らせを受ける（閉じたスレッドに残った文を、本流の知らせの枠に出し直すため）。
function subscribeDrafts(onChange: () => void): () => void {
  window.addEventListener(DRAFTS_CHANGED_EVENT, onChange)
  return () => window.removeEventListener(DRAFTS_CHANGED_EVENT, onChange)
}

// 付けた相手が画面から消えるとき、その中にフォーカスがあったら、行き先を rescueRef に書く。
// React は、消す相手を画面から外す前に、ref を null で呼ぶ。そのときはまだ、フォーカスは消える相手の中にある
// （外したあとで見ても、フォーカスはもうページ全体に落ちていて、消えた相手の中にあったかどうかが分からない）。
function useVanishWatch(rescueRef: RefObject<FocusTarget | null>, target: FocusTarget): (node: HTMLElement | null) => void {
  const nodeRef = useRef<HTMLElement | null>(null)
  const vanishedRef = useRef<HTMLElement | null>(null)
  return useCallback(
    (node: HTMLElement | null) => {
      if (node === null && nodeRef.current !== null && nodeRef.current.contains(document.activeElement)) {
        rescueRef.current = target
        vanishedRef.current = nodeRef.current
      } else if (node !== null && vanishedRef.current === node) {
        // 同じものが戻った＝消えていない（開発用の StrictMode の、お試しの付け直し）。書いた行き先を取り消す。
        vanishedRef.current = null
        if (rescueRef.current === target) {
          rescueRef.current = null
        }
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

// 編集の欄の、出しているもの（文と版は、書きかけと一緒に覚える。こちらは画面の中だけ）。
// 保存の返事を待っているかは、ここではなく、ページの中に覚える（editSaves.ts。列が作り直されても分かるように。Q-541）。
type EditUi = {
  // 押した瞬間に画面が見つけた理由（送っていない。ボタンの列の下に出す）。
  error: string | null
  // サーバーに断られた・届かなかった理由（ボタンの列のすぐ上に出す）。下書きと一緒にも覚える（EditDraft の error）。
  reason: string | null
  // ほかの画面で直されていたときの、今の本文（Q-94）。
  conflict: string | null
  // 編集中に、ほかのメッセージの「編集」を押した。
  busyNote: boolean
}
const EDIT_UI_IDLE: EditUi = { error: null, reason: null, conflict: null, busyNote: false }

// 編集・削除のあとに、フォーカスを移す先（画面を書き換えた直後に移す）。
type PendingFocus =
  | { kind: 'editInput' }
  | { kind: 'editButton'; id: number }
  | { kind: 'deleteButton'; id: number }
  | { kind: 'message'; id: number | null }
  | { kind: 'lost'; id: number }
  // 編集中のメッセージが、まだ一覧に出ていないときの「編集中の文があります」の知らせ。
  | { kind: 'busyNote' }
  // リアクションのあと（F-17「押したものが消えるとき」）。emoji のボタンがあればそこへ。
  // 自分が取り消して消えていたら、同じ並びの index 番目（次のボタン）、なければ最後のボタン、並びごとなければ行へ。
  // pressed（押したボタン）にフォーカスがあるか、どこにもない（ボタンが消えた）ときだけ移す（同じ行の中の別の場所に移った人から取り上げない）。
  | { kind: 'reaction'; id: number; emoji: string; index: number; pressed: HTMLElement }
  // 部品を開いたボタン（「+」・操作の「リアクションを付ける」）へ戻す。消えていたら、行へ。
  | { kind: 'opener'; id: number; element: HTMLElement; preventScroll?: boolean }
  // 編集の欄の絵文字の部品を閉じたあと。欄へ戻し、入れたときはカーソルを caret（絵文字の後ろ）に置く。行は動かさない。
  // 欄がもうなければ、行が消えたときの順。
  | { kind: 'editCaret'; caret: number | null }

const NO_EMOJI: readonly string[] = []

// リアクションを押した順の番号（タブの中で 1 つ。会話・メッセージ・絵文字ごとに、最後に押した番号を覚える）。
// あとに回した「付ける」（M2）は、送る前に、そのあと同じ組がどこかの列で押されていないかを見る。押されていたら送らない
// （最後に押したものに合わせる。列が作り直された・本流とスレッドの列の両方に出ている、のどちらでも。Q-346 の 2）。
let reactPressSeq = 0
const lastReactPress = new Map<string, number>()
// 覚える組の上限。越えたら、いちばん前に押した組から忘れる（あとに回した「付ける」は返事を待つ間だけなので、古い組は要らない）。
const REACT_PRESS_LIMIT = 500
function markReactPress(pressKey: string): number {
  reactPressSeq += 1
  // 押し直した組は、並びの後ろへ（忘れる順を、押した順にする）。
  lastReactPress.delete(pressKey)
  lastReactPress.set(pressKey, reactPressSeq)
  if (lastReactPress.size > REACT_PRESS_LIMIT) {
    const oldest = lastReactPress.keys().next().value
    if (oldest !== undefined) {
      lastReactPress.delete(oldest)
    }
  }
  return reactPressSeq
}


// 保存が届かなかった・サーバーの中の失敗のときの文（F-13「画面に出す文」）。
const SAVE_FAILED = '保存できませんでした。少ししてから、もう一度試してください。'

// 編集を保存しようとしたら、ログインが切れていたとき（ログインし直したあとに、編集の欄の下に出る）。
const SAVE_LOGGED_OUT = 'ログインが切れていたため、保存できませんでした。もう一度保存してください。'
const SAVE_USER_CHANGED =
  '別の人がログインしていたため、保存できませんでした。画面が切り替わらないときは、読み込み直してください。'

// 編集の断りを、出す文に直す。fallback は、届かない・サーバーの中の失敗のときの文。
function changeErrorMessage(err: ApiError, fallback: string): string {
  if (err.kind === 'network' || err.status >= 500) {
    return fallback
  }
  if (err.code === 'validation') {
    return err.fields?.body ?? err.message
  }
  if (err.code === 'not_found') {
    return 'この会話は見つかりません。'
  }
  if (err.code === 'channel_deleted') {
    return 'このチャンネルは削除されました。'
  }
  return actionErrorMessage(err, fallback)
}

export function MessagePane({
  user,
  workspaceId,
  conversationId,
  joined,
  canDeleteOthers,
  onFocusHeading,
  onChannelsStale,
  listStamp,
  parentId = null,
  onOpenThread,
  openThreadId = null,
  dmPartnerGone = false,
  onStartedDm,
  concealed = false,
  mentionScope,
  jumpTo = null,
  onJumpSettled,
  onOwnSend,
  awayPlace,
}: {
  // 失敗の文に使う、この会話の呼び名（「#〇〇」か「〇〇さんとの DM」。画面設計書 4.8 操作の表）。
  awayPlace: string
  // 検索の結果から移ったときの、そのメッセージの通し番号（本流は場所の at、スレッドの列は thread_at）。
  // 渡すと、新しい 50 件ではなく、そのメッセージのまわりを出す（F-19「途中を出している会話の列」・Q-235）。
  // 呼ぶ側は、移る先が変わったら key を変えて作り直す（前の移る先のための返事を使わないため。Q-242）。
  jumpTo?: number | null
  // 途中を出すのをやめて、ふつうの動きに戻ったとき（最新まで届いた・最新を読み直した）に呼ぶ。
  // 外側が、場所から at（thread_at）を外す（読み込み直すたびに昔の位置へ戻さないため。Q-239）。作り直しはしない。
  onJumpSettled?: () => void
  // 自分が送る・送り直す・取り消すを押した、または送れた時に呼ぶ。途中を出していれば、外側が履歴のこの 1 件を覚え、
  // ほかの会話へ移って「戻る」・読み込み直した時に、途中でなく最新を開く（送った文が見えるように。Q-661）。
  onOwnSend?: () => void
  // @ の候補と @channel の確かめ（F-18・A-10）に使う、会話の様子。渡さないときは、候補を出さない。
  mentionScope?: MentionScope
  // この列が隠れているか（1100px より狭い窓で、スレッドの列を代わりに出している）。隠れている間は既読にしない（Q-152）。
  concealed?: boolean
  user: User
  workspaceId: number
  conversationId: number
  // スレッドの列のときの、親のメッセージの番号。本流のときは null（渡さない）。
  parentId?: number | null
  // 本流のとき、今開いているスレッドの親の番号（開いていなければ null）。
  // 閉じたスレッドの「行き場のなくなった文」は本流の知らせの枠に出すが、開いているスレッドの分は、その列が出す。
  openThreadId?: number | null
  // 本流のメッセージの「スレッドで返信」（thread）・「返信 〇〇 件」（replies）を押したときに呼ぶ。外側がスレッドの列を開く。
  onOpenThread?: (messageId: number, from: 'thread' | 'replies') => void
  // 自分が、このチャンネルに入っているか。入っていないパブリックチャンネルは、読めるが書けない（F-22）。
  // 入っていないときは、入力欄の場所に「参加する」を出す。
  joined: boolean
  // ほかの人のメッセージも消せるか（チャンネルのオーナー。A-01。DM では false を渡す）。
  // 本当の守りはサーバーにある。ここは「削除」を出すかだけ。
  canDeleteOthers: boolean
  // 会話の名前へフォーカスを移す（消されたメッセージの知らせを「閉じる」で消したあとの行き先）。
  onFocusHeading: () => void
  // チャンネルの今の様子が、画面の思っているものと違うと分かったときに呼ぶ
  // （削除されていた・入っていなかった・見つからなかった・参加できた）。外側が、チャンネルの一覧を読み直す。
  onChannelsStale: () => void
  // 外側の一覧が読めた回数。「会話が見つからない」と断られたあとに増えて、この列がまだ出ていたら、聞き直す（L-194）。
  listStamp: number
  // DM の相手が、もうワークスペースにいない（F-12）。入力欄の代わりに「この人はワークスペースにいません」を出す（Q-128）。
  dmPartnerGone?: boolean
  // 表示名を押して出す札の「メッセージを送る」で、DM を開けたときに呼ぶ（外側が、一覧を読み直して移る）。
  // 渡さないときは、表示名を押せる形にしない。
  // person は相手（外側が、一覧の読み直しを待たずに、その DM を一覧に先に入れるため）。
  onStartedDm?: (conversationId: number, person: { id: number; displayName: string; loginId: string }) => void
}) {
  // この人のログアウトを送っている最中か（Q-72）。この間は、送らない（押したあとに送った文が、確かめなしで消えないように）。
  const loggingOut = useAuth().loggingOutUserId === user.id
  const threadMode = parentId !== null
  // 書きかけを覚える場所（本流は会話の番号、スレッドは会話＋親の番号）。
  const place: DraftPlace = useMemo(
    () => (parentId === null ? conversationId : { conversationId, parentId }),
    [conversationId, parentId],
  )
  // この列の印。同じ画面に本流とスレッドの列の 2 つが出るので、ほかの列の知らせ・入れ物と見分けるのに使う。
  const paneId = useId()
  // 開いたときの読み込みの道（本流は会話のメッセージ、スレッドは親の返信。返事の形は同じで、スレッドには親も付く）。
  const loadPage = useCallback(
    (range: MessageRange, signal?: AbortSignal): Promise<ApiResult<MessagePage & { parent?: Message }>> =>
      parentId === null
        ? fetchMessages(workspaceId, conversationId, range, signal)
        : fetchThread(workspaceId, conversationId, parentId, range, signal),
    [workspaceId, conversationId, parentId],
  )
  // あとから動く処理（取り直し・送信の結果の知らせ）から呼ぶための、一番新しい onChannelsStale の写し。
  const staleRef = useRef(onChannelsStale)
  useEffect(() => {
    staleRef.current = onChannelsStale
  }, [onChannelsStale])

  // 列が「この会話は見つかりません。」になったあと、一覧がまだこの会話を載せていたら、読み直す（入り直した。L-194・Q-835）。
  // 中身は下で入れる（読み直しの部品が、まだないため）。
  const rereadAfterListRef = useRef<() => void>(() => {})
  // 会話が見つからない・削除された列に出す、読むだけの書きかけ（UnsentBox）。
  const unsentBoxRef = useRef<HTMLDivElement>(null)
  const listAsk = useAskAfterList(listStamp, staleRef, rereadAfterListRef)

  // 名前は名簿から出す（プロフィールが変わったら、出ているメッセージの名前も新しくなる。F-03「反映」）。
  const nameOf = useNameOf()

  // ---- @ の候補にする人（F-18） ----
  // DM は自分と相手（相手がいなければ自分だけ）。チャンネルは、候補を開くたびに、入っている人を読み直す
  // （開いている間にメンバーが変わっても、次に開いたときは今の顔ぶれで出す）。読めなかったときは、前に読めた人のまま。
  const self = useMemo<MentionPerson>(() => ({ id: user.id, loginId: user.loginId, displayName: user.displayName }), [user])
  const dmPeople = useMemo<MentionPerson[] | null>(() => {
    if (mentionScope?.kind !== 'dm') {
      return null
    }
    const p = mentionScope.partner
    return p.active ? [self, { id: p.id, loginId: p.loginId, displayName: p.displayName }] : [self]
  }, [mentionScope, self])
  // reading は、まだ 1 回も読めていない。failed は、そのまま読めなかった（候補の「読んでいます…」を消し、Enter で送れるようにする）。
  const [channelPeople, setChannelPeople] = useState<MentionPerson[] | 'reading' | 'failed'>('reading')
  const notePeopleFailed = () => setChannelPeople((prev) => (prev === 'reading' ? 'failed' : prev))
  // この列で、候補を 1 回でも開いたか（開いていない列では、つなぎ直しても読まない）。
  const peopleWantedRef = useRef(false)
  const peopleReader = useSpreadReader({
    part: 'mention-people',
    max: PANE_SPREAD_MAX_MS,
    read: (signal): Promise<ReadOutcome> =>
      fetchChannelMembers(workspaceId, conversationId, signal).then((result) => {
        if (signal.aborted) {
          return 'stop'
        }
        if (!result.ok) {
          notePeopleFailed()
          // 出すボタンがないので、まだ読めていなくても聞き直す（検索の人の箱と同じ）。
          return rereadOutcome(true, result.error)
        }
        setChannelPeople(result.data.members)
        return 'ok'
      }).catch((e: unknown) => {
        // 思わぬ失敗でも、「読んでいます…」を残さない。
        if (!signal.aborted) {
          notePeopleFailed()
        }
        throw e
      }),
  })
  const loadMentionPeople = useCallback(() => {
    if (mentionScope?.kind !== 'channel') {
      return
    }
    peopleWantedRef.current = true
    setChannelPeople((prev) => (prev === 'failed' ? 'reading' : prev))
    void peopleReader.now()
  }, [mentionScope?.kind, peopleReader])
  const { subscribe: subscribePeople } = useRealtime()
  useEffect(
    () =>
      subscribePeople((event) => {
        // 人が入った・抜けた知らせでも、候補を作り直す（F-18）。
        const changed = (event.type === 'members' || event.type === 'channels') && event.workspaceId === workspaceId
        if (peopleWantedRef.current && (event.type === 'resync' || changed)) {
          peopleReader.soon(isReconnect(event))
        }
      }),
    [subscribePeople, peopleReader, workspaceId],
  )
  const composerMention = useMemo<ComposerMention>(
    () => ({
      people: dmPeople ?? (Array.isArray(channelPeople) ? channelPeople : NO_PEOPLE),
      loading: mentionScope?.kind === 'channel' && channelPeople === 'reading',
      // @channel は、チャンネルの本流の入力欄だけ（Q-170）。
      channel:
        !threadMode && mentionScope?.kind === 'channel'
          ? { name: mentionScope.name, memberCount: mentionScope.memberCount }
          : null,
      onOpen: loadMentionPeople,
    }),
    [dmPeople, channelPeople, threadMode, mentionScope, loadMentionPeople],
  )

  // 一覧の状態と、途中を出す印（検索の結果から移った。F-19「途中を出している会話の列」・Q-235）。
  // 一覧は flags.replaceList（丸ごと置き換える）か flags.updateList（一部を書き換える）でだけ変える
  // （途中の印も一緒に変えるため。useMiddleView.ts の説明を見る）。
  const { state, stateRef, flags, initialJump, jumpView, setJumpView, latestLoad, settleJump, goLatestRef } = useListState(
    jumpTo,
    onJumpSettled,
  )
  // 「もう一度試す」を押すたび・一覧が出ていないうちに送れたときに 1 増える数。変わると、開いたときの読み込みがもう一度動く。
  const [reloadCount, setReloadCount] = useState(0)
  // 見ている物を保つしくみ（K5。lib は keepView.ts）。枠ができた mount の effect で作り、片づけで外す。
  // 位置を動かす頼み（一番下へ・移った先・編集の行）は、どれもこれを通す。
  const keepViewRef = useRef<KeepView | null>(null)
  // 既読を確かめる関数の最新（下の checkRead を、描くたびに入れ直す）。保つしくみの onShown から呼ぶので、ここで先に用意する。
  const checkReadRef = useRef<() => void>(() => {})
  // 新着の線を決める関数の最新（下の decideUnreadLine）。見なくなった時の出来事から呼ぶ。
  const decideLineRef = useRef<() => void>(() => {})
  // 保つしくみの状態か頼みが変わった（描き直して、描いたあとの layout effect で settle を呼ぶ）。
  const [viewVersion, setViewVersion] = useState(0)
  // 枠が隠れている（大きさ 0。スマホでスレッドを出している間など）。知らせのボタンを出さない（R6）。
  const [frameHidden, setFrameHidden] = useState(false)
  // 枠が低くて、知らせの丸が入らない（スマホを横にしてキーボードを出した時など）。丸を画面から外す（NewNotice.tsx）。
  const [frameLow, setFrameLow] = useState(false)
  // 一番下へ（K4）。枠がまだない間（開いた直後の読み込みの前）は、作った時に「ついていく」から始まるので何もしなくてよい。
  const followBottomRef = useRef((cause: Cause) => {
    keepViewRef.current?.followBottom(cause)
  })
  // 新しい分を読んでいる間に、押したあと動かしたので返事を使わなかったときの読み上げ（Q-487。ボタンの近くの role="status"）。
  // 持つのは、知らせた時の一覧の入れかえの回数（listGen）。途中を出し終えた・一覧が入れかわったら読み上げの場所から外す
  // （押せるボタンがないのに「もう一度押せます」を残さない。レビューの指摘 3）。
  const [newerNote, setNewerNote] = useState<number | null>(null)
  // 押した新しい分の頼み（useMiddleView の loadNewer が、読み込みの世代ごとに立てて消す）を、保つしくみにつなぐ。
  const newerPressRef = useRef<NewerPress>({
    start: (gen) => {
      setNewerNote(null)
      keepViewRef.current?.pressNewer(gen)
    },
    dropped: (gen) => keepViewRef.current?.newerDropped(gen) === true,
    beforeInsert: () => keepViewRef.current?.beforeNewerInsert(),
    announceDropped: (listGen) => setNewerNote(listGen),
    clear: (gen) => keepViewRef.current?.clearNewer(gen),
  })
  // ---- 上を読んでいる間に一番下に足された、ほかの人の行を隠す（K10・Q-483・Q-484・Q-488） ----
  // cut：描く行の最後の seq（null なら全部描く）。書くのは下の syncCut 1 つだけ。画面は state の cut で描く。
  const [cutState, setCut] = useState<number | null>(null)
  const cutRef = useRef<number | null>(null)
  // 画面に描き終えた cut（いま画面に出ている描き方の cut。null なら全部描いてある）。描き直しのあとの layout effect の先頭で書く。
  // 既読と「ここから未読」の線は、こちらで決める（Q-518）。cutRef は「次に描く」値で、syncCut が書いてから描き直しが
  // 終わるまでの間は、まだ描いていない行まで入っている。その間に既読を確かめても、描いていない行を入れないため。
  const drawnCutRef = useRef<number | null>(null)
  // 隠したまま知らせを出さない（{bottom} の頼みを待っている間。fixlist 4）。
  const [quietCut, setQuietCut] = useState(false)
  // 前回の syncCut の hiding() と、一覧を丸ごと入れかえた回数。
  const prevHidingRef = useRef(false)
  const prevListGenRef = useRef(0)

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
  // 「ここまでの変化（編集・削除）は読めた」という、会話の「変わった回数」の番号（Q-93）。
  // 開いたときの読み込みの返事で入れ、そのあとは、変わったものを聞いた返事でだけ進める
  // （古い分・新しい分の読み込みの番号で進めると、ほかの出ているメッセージの変化を読まないまま先へ進んでしまう）。
  // null は、まだ分からない（読み込み前・番号を返さない古いサーバー）。その間は、変わったものを聞かない。
  const changeCursorRef = useRef<number | null>(null)
  // この会話を開いている間に知った変化（メッセージごとの一番新しい形）。届く順に関係なく、一覧に当て直す。
  const knownRef = useRef<KnownChanges>(new Map())
  // スレッドの列の親（読んだ中で一番新しい形）。本流のときは使わない。
  const [threadParent, setThreadParent] = useState<Message | null>(null)
  // 押した瞬間・あとから動く処理から読むための写し。
  const threadParentRef = useRef<Message | null>(null)
  // 親が消えて、返信も 0 件になったと分かったときの処理（下の入力欄のところで入れる）。
  const onParentGoneRef = useRef<() => void>(() => {})
  // 本流：閉じたスレッドの親が消えたと分かったときの処理（下の「閉じたスレッドに残った文」のところで入れる）。
  const moveClosedThreadRef = useRef<(parentIds: number[]) => void>(() => {})
  // 親の新しい形が届いた。届いたものと、今の形と、覚えた変化のうち、版（changeSeq）が一番大きいものを使う
  // （読み込みが遅いと、その間の変化より古い形を持ってくることがあるため）。
  // 消されて返信も 0 件になったと分かったら、その場で、このスレッドに残っている文を知らせの枠へ移す（F-14「親が消えたあとの返信」）。
  const takeParent = useCallback((incoming: Message | null) => {
    const prev = threadParentRef.current
    let best = prev
    for (const m of [incoming, knownRef.current.get(incoming?.id ?? prev?.id ?? 0) ?? null]) {
      if (m !== null && (best === null || m.changeSeq > best.changeSeq || (best.changeSeq === DELETED_BY_ME && m.deleted))) {
        best = m
      }
    }
    if (best === prev) {
      return
    }
    threadParentRef.current = best
    setThreadParent(best)
    // 自分で消した印の形では決めない（isGoneParent）。本当の形が届いたときに決める。
    const wasGone = prev !== null && isGoneParent(prev)
    if (best !== null && isGoneParent(best) && !wasGone) {
      onParentGoneRef.current()
    }
  }, [])
  // もう読めないという断りなら、その画面に替えて true（開いたとき・取り直し・読み足しのどれも、ここを通す。L-194）。
  // 出ている一覧を「まだ読める」ように見せ続けない。
  const showUnreadable = useCallback(
    (err: ApiError): boolean => {
      const next = unreadableState(err)
      if (next === null) {
        return false
      }
      flags.replaceList(next)
      // 「メッセージが見つからない」（messageGone）は、会話は読めるので、一覧は読み直さない。書きかけは、下の効果が枠へ移す（Q-832）。
      if (next.status !== 'messageGone') {
        // 抜けた・外された・削除された。書きかけは動かさず、外側に一覧を読み直してもらう
        // （一覧から消えていたら外側が知らせを出し、まだあったら listAsk が読み直す）。
        listAsk.refused()
      }
      return true
    },
    [flags, listAsk],
  )
  // 送ったときに「返信先のメッセージは削除されました」と断られた（親の形が届く前でも、入力欄を消す）。
  const [parentRejected, setParentRejected] = useState(false)
  // そう断られた回数（描いたあとに、列を読み直すかを 1 回だけ見るため）。
  const [parentDeletedAnswers, setParentDeletedAnswers] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  // 会話の枠の中の、中身の箱（K0。column-reverse の枠の中に 1 つだけ置き、行はこの中に今の順で並ぶ）。
  const scrollBodyRef = useRef<HTMLDivElement>(null)

  // ---- 既読（F-41。本流の列だけ。スレッドの列からは既読にしない＝Q-152） ----
  // 「出し終えた」通し番号（Q-153）。本流の新しい分と、変わったもの（返信など）は別々に読むので、
  // それぞれの読み込みの返事に付く「その瞬間の会話の一番新しい通し番号」を覚え、小さいほうまでを既読にする
  // （片方だけ読めた瞬間に、もう片方にしか入っていないメッセージを、出す前に既読にしない）。
  //   seenAfterRef：本流を、新しいほうの端まで読み終えた読み込み（開いたとき・新しい分）の番号
  //   seenChangesRef：変わったものを、最後まで読み終えた読み込み（開いたとき・変わったもの）の番号
  const seenAfterRef = useRef(0)
  const seenChangesRef = useRef(0)
  // この列の一覧を、新しいほうの端まで読み終えた読み込みの番号（スレッドの列でも覚える）。遅れて届いた「送れた」の返事を、
  // 一覧に足すかを決める（L-138）。変わったものだけの読み・まだ続きのある読み・途中の読みの番号は入れない
  // （一覧に出していない行まで「もう読んだ」ことになり、自分の文がいつまでも出ない）。
  const listEndRef = useRef(0)
  // 覚えた番号が進んだら 1 増える（「既読になるとき」を確かめ直す合図）。
  const [seenVersion, setSeenVersion] = useState(0)
  const noteSeen = useCallback((which: 'after' | 'changes' | 'both', lastSeq: number | null) => {
    // 番号を返さない古いサーバーの返事は、使わない（どこまで出したか分からないため）。
    if (lastSeq === null) {
      return
    }
    if (which !== 'changes') {
      listEndRef.current = Math.max(listEndRef.current, lastSeq)
    }
    if (parentId !== null) {
      // スレッドの列からは既読にしない（Q-152）。
      return
    }
    if (which !== 'changes') {
      seenAfterRef.current = Math.max(seenAfterRef.current, lastSeq)
    }
    if (which !== 'after') {
      seenChangesRef.current = Math.max(seenChangesRef.current, lastSeq)
    }
    setSeenVersion((n) => n + 1)
  }, [parentId])
  // この列で、自分が読んだ一番大きい番号（開いたときの「どこまで読んだか」か、この列が既読にした番号）。
  // 見ていない間に届いたメッセージに「ここから未読」の線を引く場所に使う。
  const readUpToRef = useRef(0)
  // 開いたときの読み込みで、会話に入っていると分かったか（入っていない会話には、線を引かない。Q-159）。
  const countsUnreadRef = useRef(false)
  // 「ここから未読」の線を、この通し番号より後の、ほかの人の最初のメッセージの前に引く。null は引かない。
  // 一度決めたら、この列を開いている間は動かさない（Q-159）。
  const [unreadLineAfter, setUnreadLineAfter] = useState<number | null>(null)
  // 新着の線の候補（Q-463・K3b）：届いた時は「どこまで読んでいたか」を覚えるだけにし、線を引くかは、その行を描いたあとの
  // 本当の位置（見ているか）で決める。隠している間（K10）は描くまで持ち越す。
  const lineCandRef = useRef<number | null>(null)
  const { markRead, retryTick } = useUnread()
  // 今この列を「見ている」か（Q-152・K3）：枠が見えている（隠れた列は clientHeight が 0）・タブが見えている・
  // ブラウザの窓にフォーカスがある・本当の位置が一番下から READ_BAND_PX 未満（Q-437）・
  // 会話の上に重なるもの（窓・絵文字を選ぶ部品・名前の札・メンションの候補・全画面の動画）がない（Q-701〜Q-704・Q-765）。
  // 重なるものが開いてから、閉じて UNCOVER_MS たつまで true（下の CoverWatch が変える）。
  const coveredRef = useRef(false)
  // 会話の上に重なるものが開いた・閉じた時と、知らせの枠で一番新しいメッセージが隠れた・見えた時も、フォーカスと同じに確かめる（Q-701・Q-1031）。
  const onCoverChange = useCallback(() => {
    checkReadRef.current()
    decideLineRef.current()
  }, [])
  const newestBehindFrame = useNewestBehindFrame(listRef, parentId === null, onCoverChange)
  const isWatching = useCallback(() => {
    const list = listRef.current
    return (
      list !== null &&
      list.clientHeight > 0 &&
      fromBottom(list) < READ_BAND_PX &&
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      !coveredRef.current &&
      // 一番新しいメッセージが、上に重ねた知らせの枠に隠れていない（Q-1031）。
      !newestBehindFrame() &&
      // 途中を出している間は、一番下に見えているのが最新ではないので、見ていることにしない（F-19）。
      !flags.middle
    )
  }, [flags, newestBehindFrame])

  // 開いたときの読み込みの最中に、つながり直した（resync）。読み込みが通信の失敗で終わったら、
  // 「もう一度試す」を押してもらうのを待たずに読み直す（エラーの画面のときに届いた resync と同じ扱い。F-19 の表 L2×E7×R3）。
  const resyncDuringLoadRef = useRef(false)
  // 開いたときの読み込みの最中に、新着の知らせ（本流のメッセージ・スレッドの列の返信）が来た・窓やタブに戻った。
  // 読み込みが失敗したら、ずらして 1 回読み直す（エラーの画面で届いた知らせと同じ扱い。Q-510・Q-519・Q-534）。
  const noticeDuringLoadRef = useRef(false)
  // いつ取り直すか（知らせではずらす・1 本ずつ・失敗の聞き直し・片づけ）は、共通の部品（lib/spreadReader.ts）が持つ。
  // 取り直しの中身（readNew）は下で入れる（開いたときの読み込みが、あとで作る関数より先に、この部品を使うため）。
  const readNewRef = useRef<(signal: AbortSignal) => Promise<ReadOutcome>>(() => Promise.resolve('ok'))
  const newReader = useSpreadReader({
    part: parentId === null ? 'messages' : 'thread',
    max: PANE_SPREAD_MAX_MS,
    read: useCallback((signal: AbortSignal) => readNewRef.current(signal), []),
    nowWhileReading: 'again',
  })
  // 今の待ちが切れた時、まだ「読めなかった」の画面なら、一覧ごと読み直すか（Q-510 の知らせ・つなぎ直しで頼まれた）。
  // 印がなければ読み直さない（取り直しの聞き直しの待ちが残っていただけで、「もう一度試す」を押す前に勝手に読まない）。
  const rereadErrorRef = useRef(false)
  // 今の、開いたときの読み込み（返事を待っている間だけ。返事が来たら、画面に出るのを待たずに null に戻す）。
  // 一覧の状態（stateRef）は描いたあとに変わるので、「まだ返事を待っているか」はここで見る。
  //   reconnected：読み込みの途中に、つなぎ直した。ずらす待ちが切れた時、まだ返事がなければ、やめて読み込み直す
  //   （読む部品の「捨てて読み直す」と同じ。Q-654。この読み込みは部品の外にあるので、印をここに持つ）。
  const listLoadRef = useRef<{ controller: AbortController; reconnected: boolean } | null>(null)
  // その捨てる読み込み直しを、もうしたか。読み込みが 1 回終わるまで、次は捨てない（始め直しでは戻さない。
  // 戻すと、線が何度も切れた時に、いつまでも読み終わらない）。
  const droppedLoadRef = useRef(false)
  // 次の読み込みは、人が頼んだものでないか（知らせ・つなぎ直しなどで、自分から読み込み直す）。
  const autoLoadRef = useRef(false)
  // 一覧ごと読み込み直す。前の読み込みは、ここですぐやめる（次に描いたあとの片づけに任せると、その間に届いた返事で
  // 一覧が出たあとに、もう 1 回読み込んでしまう）。
  const reloadList = useCallback((by: 'user' | 'auto') => {
    listLoadRef.current?.controller.abort()
    listLoadRef.current = null
    autoLoadRef.current = by === 'auto'
    // どの理由で読み始めても、前に断られた時の待ちは終わり（残すと、読めたあとに届いた一覧で、また読み直してしまう。L-194）。
    listAsk.settle()
    setReloadCount((n) => n + 1)
  }, [listAsk])
  // ---- 開いたときの読み込み（新しい 50 件。移る先があれば、そのまわり） ----
  useEffect(() => {
    const controller = new AbortController()
    resyncDuringLoadRef.current = false
    noticeDuringLoadRef.current = false
    rereadErrorRef.current = false
    listLoadRef.current = { controller, reconnected: false }
    // 一覧を読み直す。これより前に頼んだ古い分・読み足しの返事は使わない（新しい一覧に、古い一覧の続きが混ざるため）。
    // 待っている印も下ろす（捨てる返事を待って、ボタンが押しても何もしない、にしない）。
    flags.newGeneration(autoLoadRef.current)
    // 移る先は、読み直し（「もう一度試す」・つながった）でも同じまわりを読む。ふつうの動きに戻ったあとは、新しい 50 件。
    const jumpSeq = flags.jumpSeq
    // 読み込みが終わった。画面に出るのを待たずに、返事の所で空にする
    // （出るまでの間につなぎ直す・待ちが切れると、読めた一覧をもう一度読み込んでしまう）。
    const noteLoadEnd = () => {
      listLoadRef.current = null
      droppedLoadRef.current = false
    }
    const range: MessageRange = jumpSeq === null ? { kind: 'latest' } : { kind: 'around', seq: jumpSeq }
    loadPage(range, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        noteLoadEnd()
        if (result.ok || unreadableState(result.error) === null) {
          // 読めた・ちがう理由で読めなかった。次に「見つからない」と断られたら、また一覧の読み直しから始める。
          listAsk.settle()
        }
        if (result.ok) {
          const { messages, hasOlder, hasNewer, lastChange, parent, lastSeq, readSeq } = result.data
          // まわりを読んで、まだ新しい側にある＝途中を出す。新しい側までもう出ていれば、ふつうの動きと同じ。
          const middle = jumpSeq !== null && hasNewer
          syncedSeqRef.current = messages.length > 0 ? messages[messages.length - 1].seq : 0
          // 開いたときの読み込みは、新しい端と、その瞬間の返信の数を両方読んでいる（どちらも出し終えた）。
          // 途中を出しているときは、新しい端をまだ出していないので、出し終えたことにしない（既読にしない。Q-153）。
          if (!middle) {
            noteSeen('both', lastSeq)
          }
          if (parentId === null) {
            if (readSeq !== null) {
              countsUnreadRef.current = true
              readUpToRef.current = Math.max(readUpToRef.current, readSeq)
              if (middle) {
                flags.noteJumpRead(readSeq)
              }
              // 開いたときの「どこまで読んだか」より新しい、ほかの人のメッセージがあれば、そこに線を引く。
              // 読み直し（「もう一度試す」）では、もう引いた線を動かさない。
              const hasUnread = messages.some((m) => m.seq > readSeq && m.userId !== user.id && !m.deleted)
              if (hasUnread) {
                setUnreadLineAfter((prev) => prev ?? readSeq)
              }
            }
          }
          // 読み直し（「もう一度試す」など）のときは、前に進めた番号より戻さない（戻すと、同じ変化を聞き直すだけ）。
          if (lastChange !== null) {
            changeCursorRef.current = Math.max(changeCursorRef.current ?? 0, lastChange)
          }
          if (parent !== undefined) {
            takeParent(parent)
          }
          if (jumpSeq !== null) {
            // 移った先を見せる（下の「移った先を見せる」）。一番下へは飛ばさない（新しい側までもう出ていても。F-19）。
            const target = messages.find((m) => m.seq === jumpSeq)
            if (parent !== undefined && parent.deleted && messages.length === 0) {
              // スレッドの親が消され、返信もない。F-14 の「このメッセージは削除されました。」だけを出す
              // （thread_at のないときと同じ出し方。見つからないの文を重ねない。F-19「スレッド」）。
              setJumpView(null)
            } else {
              setJumpView((prev) => ({ targetId: target?.id ?? null, missing: target === undefined, nonce: (prev?.nonce ?? 0) + 1 }))
            }
          }
          // 途中の印も、ここで一緒に変わる（hasNewer が middle）。
          flags.replaceList({
            status: 'ready',
            messages: applyKnownChanges(messages, knownRef.current),
            hasOlder,
            older: 'idle',
            hasNewer: middle,
            newer: 'idle',
          })
          if (jumpSeq === null) {
            // 読めたら、一番下（新しいところ）を見せる。一覧を入れてから頼む（K4。人の操作でない＝auto）。
            followBottomRef.current('auto')
            // 途中を開いたあとに送れて、最新を読む列に変わっていた時は、場所からも at を外す（外す物がなければ何もしない）。
            settleJump()
          }
          if (jumpSeq !== null && !middle) {
            // まわりを読んだら、もう一番新しいところまで出ていた。ふつうの動きに戻す（場所から at を外す）。
            // 読み込みの間に送れていた分は、読み込みのあとの取り直し（refreshAfterLoadRef）が出す。
            flags.takeLatestAfterLoad()
            settleJump()
          } else if (middle && flags.takeLatestAfterLoad()) {
            // 読み込みの間に、自分の送信が送れていた。途中のままにせず、最新を読み直して見せる（Q-240）。
            void goLatestRef.current(false)
          }
        } else if (!showUnreadable(result.error)) {
          const failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
          if (flags.takeLatestAfterLoad()) {
            // 読み込みの間に、自分の送信が送れていた。次の読み込みは最新にする（afterOwnSend と同じ）。
            settleJump()
          }
          // 待つ間に来た知らせの分の読み直しは、この画面を出したあとで決める（下の「読めなかったあと」）。
          flags.replaceList({ status: 'error', failure })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        noteLoadEnd()
        listAsk.settle()
        if (flags.takeLatestAfterLoad()) {
          settleJump()
        }
        flags.replaceList({ status: 'error', failure: 'network' })
      })
    return () => controller.abort()
  }, [loadPage, takeParent, reloadCount, parentId, noteSeen, user.id, settleJump, flags, setJumpView, goLatestRef, listAsk, showUnreadable])

  // 出す一覧がなくなった（読み込み直し・読めなかった・見つからない）。前に頼んだ取り直しは、待ちも読みもやめる
  // （次に一覧を出す時は、必ず丸ごと読むので要らない。黙ったまま残すと、つなぎ直した時の読み直しが、その終わりを待つ）。
  useLayoutEffect(() => {
    if (state.status !== 'ready') {
      newReader.cancel()
    }
  }, [state, newReader])

  // 読めなかったあと：読み込みの間に、つなぎ直していた・新着の知らせが来ていたら、「もう一度試す」を待たずに、ずらして
  // 1 回読み直す（Q-534）。印は、「読めなかった」を画面に出したここで見る（失敗の返事の所で見ると、返事から画面に出る
  // までの間に来た知らせの印を、だれも見ないまま残す）。読み直すのは通信の失敗の時だけ（Q-537）。
  useLayoutEffect(() => {
    if (state.status !== 'error') {
      return
    }
    const signaled = resyncDuringLoadRef.current || noticeDuringLoadRef.current
    resyncDuringLoadRef.current = false
    noticeDuringLoadRef.current = false
    if (signaled && state.failure === 'network') {
      rereadErrorRef.current = true
      newReader.soon()
    }
  }, [state, newReader])

  // 「読めなかった」から、一覧ごと読み込み直す。by は、「もう一度試す」を押した（user）か、知らせなどで自分から（auto）か。
  const retry = useCallback((by: 'user' | 'auto') => {
    flags.replaceList({ status: 'loading' })
    reloadList(by)
  }, [flags, reloadList])
  useLayoutEffect(() => {
    rereadAfterListRef.current = () => {
      if (stateRef.current.status !== 'notFound') {
        return
      }
      const focused = document.activeElement
      if (focused !== null && (focused === notFoundRef.current || unsentBoxRef.current?.contains(focused) === true)) {
        // 「見つかりません」の文も、読むだけの書きかけの欄も消える。フォーカスを置いたままにしない（K10）。
        onFocusHeading()
      }
      retry('auto')
    }
  }, [retry, stateRef, onFocusHeading])

  // ---- 押したものが消えるときの、フォーカスの行き先 ----
  // 押したボタンが画面から消えると、フォーカスは行き場を失い、キーボードや読み上げの人が場所を見失う。
  // 「フォーカスの入っているものが消えた」ことを下の useVanishWatch が覚え、画面を書き換えた直後に、
  // ここで、決めた行き先（入力欄か、メッセージの枠）へ移す。
  const rescueFocusRef = useRef<FocusTarget | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // 「読み込めなかった」の知らせと「もう一度試す」。消えたら、入力欄へ。
  const errorNoticeRef = useVanishWatch(rescueFocusRef, 'input')
  // その下に出す、読むだけの編集中の文。読み直して消えたら、同じく入力欄へ。
  const errorUnsentRef = useVanishWatch(rescueFocusRef, 'input')
  // 古い分を読むボタン。全部読み終えて消えたら、メッセージの枠へ。
  const olderBoxRef = useVanishWatch(rescueFocusRef, 'list')
  // 新しい分を読むボタンと「最新のメッセージへ」（途中を出している間）。最新まで届いて消えたら、メッセージの枠へ（F-19）。
  const newerBoxRef = useVanishWatch(rescueFocusRef, 'list')
  const latestBoxRef = useVanishWatch(rescueFocusRef, 'list')
  // 「新しいメッセージ ↓」が消えた（押した・隠している行がなくなった）時に、フォーカスがそこにあれば枠へ。
  const newNoticeRef = useVanishWatch(rescueFocusRef, 'list')
  // 送れなかったメッセージの「もう一度送る」「取り消す」。消えたら、入力欄へ。
  const failedBoxRef = useVanishWatch(rescueFocusRef, 'input')
  // その中の「入力欄に戻す」と「本文をコピー」。入力欄がなくなる・また出ると入れ替わるので、替わったボタンへ（Q-889）。
  const returnButtonRef = useVanishWatch(rescueFocusRef, 'swapped')
  const copyButtonRef = useVanishWatch(rescueFocusRef, 'swapped')
  // 「届いたあとに削除されました」の「閉じる」。次に送って消えたら、同じく入力欄へ。
  const sentDeletedRef = useVanishWatch(rescueFocusRef, 'input')
  // 入力欄と「送信」。会話が見つからないと分かって消えたら、「この会話は見つかりません。」の文へ。
  // 入っていないと分かって、入力欄が「参加する」に変わったときは、そのボタンへ。
  const composerRef = useVanishWatch(rescueFocusRef, 'notFound')
  const notFoundRef = useRef<HTMLParagraphElement>(null)
  // 「参加する」の枠。参加できて消えたら、入力欄へ。
  const joinBoxRef = useVanishWatch(rescueFocusRef, 'input')
  const joinButtonRef = useRef<HTMLButtonElement>(null)
  // DM の相手がいないときの枠（Q-128）。相手が戻って消えたら、入力欄へ。
  const goneBoxRef = useVanishWatch(rescueFocusRef, 'input')
  // 「この人はワークスペースにいません」の文。入力欄が消えて、この枠に変わったときの行き先。
  const goneTextRef = useRef<HTMLParagraphElement>(null)
  // 返事でフォーカスを移してよいか（F-19「返事でフォーカスを移すとき」）。
  // フォーカスが、頼んだときのまま・どこにもない（ページの頭）・メッセージの枠の中（文字を打つ所でない）にあるときだけ移す。
  // 待つ間に人が入力欄や別の所へ移っていたら、動かさない（打っている文字の続きが、どこにも入らなくなるため）。
  const mayTakeFocus = useCallback((): boolean => {
    const active = document.activeElement
    if (active === null || active === document.body) {
      return true
    }
    const typing =
      active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement || (active instanceof HTMLElement && active.isContentEditable)
    // どちらの列の中か（スレッドの列は .ws-thread の中）。
    const inThread = active.closest('.ws-thread') !== null
    // どちらかの列の、メッセージを書く所（入力欄・編集の欄）で打っているなら、頼んだときからそこにあっても動かさない
    // （読み込めなかった画面で打っている間に、つながり直して読み直した・本流で打っている間にスレッドの返信へ移った、など。
    // 打っている文字が先）。検索の言葉の欄など、ほかの文字の欄は、頼んだときのままなら移す（そこから移る操作をしたため）。
    if (typing && active.closest('.composer, .ws-messages') !== null) {
      return false
    }
    if (active === flags.focusAtLoad) {
      return true
    }
    // ほかの文字を打つ所（もう 1 つの列の入力欄など）にあるなら、動かさない。
    if (typing) {
      return false
    }
    // 本流は、スレッドの列にあるフォーカス（移った行・見出し）を取り上げない。両方 at で開いたときは、
    // 返事の来た順によらず、スレッドの移った先にフォーカスを置く（スレッドの列を開いた人が見たいのは、そちら）。
    if (!threadMode && inThread) {
      return false
    }
    // メッセージの枠の中（この列・もう 1 つの列。本流とスレッドを両方 at で開いたとき、先に出た本流の行にあるフォーカスは、
    // スレッドの移った先へ移す）なら移す。一覧の列・見出しなど、ほかの所は動かさない。
    // 見出し（会話の名前・スレッドの見出し）も移す。列が作り直されて行き場をなくしたフォーカスを、画面が先に見出しへ
    // 移していることがあるため（打っている文字はないので、移った先へ移してよい）。
    // 枠のすぐ上に出す知らせの文（見つかりません・探したメッセージがない）も、枠の中と同じに扱う（スクロールで隠れないように、外に置いてあるだけ）。
    // 「閉じる」ボタンはふくめない（押そうとしている人から、フォーカスを取り上げない）。
    return active.closest('.ws-messages, .gone-note, .jump-missing > .alert-box') !== null || /^H[1-6]$/.test(active.tagName)
  }, [threadMode, flags])
  // メッセージの枠へ移す決まりのときの行き先。枠が Tab の止まり場所でない（0 件・画面が替わった）なら、
  // 入力欄 → （本流で入力欄がないとき）見つからない・参加する・相手がいないの知らせ → 会話の名前（スレッドなら見出し）の順。
  // 読むもののない枠（0 件・読み込み中など）は Tab の止まり場所でない（tabindex が -1）ので、そこへは移さない（F-19「メッセージの枠へ移す決まりのとき」）。
  const focusListOrNext = useCallback(() => {
    const list = listRef.current
    if (list !== null && list.tabIndex >= 0) {
      focusNoScroll(list)
      return
    }
    if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
      return
    }
    const notice = threadMode ? null : (notFoundRef.current ?? joinButtonRef.current ?? goneTextRef.current)
    if (notice !== null) {
      focusNoScroll(notice)
    } else {
      onFocusHeading()
    }
  }, [threadMode, onFocusHeading])
  // 表示名を押して出した札。札を開いたメッセージが消された・名前の出ない行に変わったなどで、札ごと消えたら、メッセージの枠へ。
  const cardBoxRef = useVanishWatch(rescueFocusRef, 'list')
  // 画面ごと移って絵文字の部品が閉じ、フォーカスの行き場がなくなったときの行き先（メッセージの枠 → 入力欄 → 会話の名前。Q-335）。
  const armMoveRescue = useFocusRescue(focusListOrNext)
  useLayoutEffect(() => {
    let target = rescueFocusRef.current
    if (target === null) {
      return
    }
    rescueFocusRef.current = null
    // 薄いメッセージのボタンが消えた。薄いメッセージごと消えた時は、「送れませんでした」の箱が消えた時と同じ（入力欄へ）。
    // （箱ごと消える時、React は外の箱 → 中のボタンの順に ref を外すので、印は「swapped」のほうが残る。）
    let swapped: HTMLElement | null = null
    if (target === 'swapped') {
      const box = listRef.current?.querySelector('.msg-pending .msg-failed') ?? null
      swapped = box?.querySelector<HTMLElement>('[data-press="return"], [data-press="copy"]') ?? null
      target = box === null ? 'input' : 'swapped'
    }
    // 本当に消えたなら、フォーカスはページ全体（body）に落ちている。まだどこかにあるなら、移さない。
    // （開発中の StrictMode は、部品をいったん外したことにして ref を null で呼ぶが、画面からは外さない。
    //  そのときに「消えた」と見て移すと、開いたときに入れた返信の入力欄から、見出しへ取り上げてしまう。12-11 に実物の画面で見つけた）
    const active = document.activeElement
    if (active !== null && active !== document.body) {
      return
    }
    if (target === 'input' && inputRef.current !== null) {
      focusNoScroll(inputRef.current)
    } else if (swapped !== null) {
      focusNoScroll(swapped)
    } else if (target === 'list' || target === 'swapped') {
      // 替わるボタンがない（本文が空の、添付だけの文）時も、メッセージの枠へ。「取り消す」へは移さない
      // （続けて Enter を押すと、添付ごと捨ててしまうため）。
      focusListOrNext()
    } else if (threadMode) {
      // スレッドの列で、返信の入力欄がなくなった（親が消えた・見つからない）。スレッドの列の見出しへ（F-14「押したものが消えるとき」）。
      onFocusHeading()
    } else {
      // 入力欄がもうない。会話が見つからない・削除されたときは、その知らせの文へ、
      // 入っていないと分かったときは、「参加する」のボタンへ移す。
      // DM の相手がいないと分かって、入力欄が「この人はワークスペースにいません」に変わったときは、その文へ。
      focusNoScroll(notFoundRef.current ?? joinButtonRef.current ?? goneTextRef.current)
    }
  })

  // ---- 編集・削除の変化を一覧に当てる（Q-93） ----
  // 新しく届いた並びを一覧に足し、知っている変化を当て直す（古い形が届いても、新しい形に戻す）。
  const mergeKnown = useCallback(
    (current: Message[], incoming: Message[]) => applyKnownChanges(mergeMessages(current, incoming), knownRef.current),
    [],
  )
  // 自分で消した（自分の削除・消されていたと断られた）本流の親。サーバーから本当の形が届くまで覚える（上の applyKnownToList）。
  const removedByMeRef = useRef(new Set<number>())
  // 一覧に出ている形を「自分で消した」印に置き換えて覚える。本流の親なら、本当の形を待つ印も付ける。
  const rememberDeletedByMe = useCallback(
    (shown: Message): Message => {
      const removed = { ...shown, deleted: true, body: '', changeSeq: DELETED_BY_ME }
      rememberChanges(knownRef.current, [removed])
      if (parentId === null && shown.parentId === null) {
        removedByMeRef.current.add(shown.id)
      }
      return removed
    },
    [parentId],
  )
  // 知っている変化が増えたときに、編集中のメッセージが消されていないかを見る処理（下の編集のところで入れる）。
  const onKnownChangedRef = useRef<() => void>(() => {})
  // 知っている変化を、出ている一覧に当てる。
  const applyKnownToList = useCallback(() => {
    // 自分で消して本流から外した親に、サーバーから本当の形が届いた。消す前に読んだ数は古いことがあり、
    // その間に返信が入っていたら「削除されました」の形で残る（Q-116）。外したままにせず、元の場所に戻す。
    // 戻すのは、外したものだけ（ほかで消された古いメッセージを、読んでいない範囲に足さない）。
    // 覚えた印は、ここで（画面を書き換える計算の外で）片づける（計算は 2 回動くことがあるため）。
    const restore: Message[] = []
    for (const id of removedByMeRef.current) {
      const k = knownRef.current.get(id)
      if (k === undefined || k.changeSeq === DELETED_BY_ME) {
        continue
      }
      removedByMeRef.current.delete(id)
      if (isTombstone(k)) {
        restore.push(k)
      }
    }
    flags.updateList((prev) => {
      if (prev.status !== 'ready') {
        return prev
      }
      const back = restore.filter((k) => !prev.messages.some((m) => m.id === k.id))
      const messages = applyKnownChanges(back.length > 0 ? mergeMessages(prev.messages, back) : prev.messages, knownRef.current)
      return messages === prev.messages ? prev : { ...prev, messages }
    })
    // スレッドの列の親にも当てる（本流で直された・消された親が、列の親にもすぐ出る。F-14「スレッドの列の親」）。
    takeParent(null)
    onKnownChangedRef.current()
  }, [takeParent, flags])

  // ---- 新しい分の取り直し ----
  // 開いたときの読み込みの最中に、取り直しを頼まれたか。読み込みが終わったら、取り直す。
  // 読み込みは、頼まれる前の DB の中身を読んでいるかもしれない。頼みを捨てると、その間に入ったメッセージが出ない。
  const refreshAfterLoadRef = useRef(false)
  // 次の回で、新しい分（通し番号の先）も聞くか。変わったものだけを頼まれたときは立てない。
  // スレッドの列では、変わったものの中に「親が変わった・この親への新しい返信」があったときにも立てる
  // （返信は message_changed でしか知らせが来ないので、それを見て返信の新しい分を取り直す。F-14「ほかの画面へ届ける」）。
  const needAfterRef = useRef(false)

  // 取り直しを頼まれた。今すぐ部品に頼めるなら true。
  const wantRefresh = useCallback((kind: RefreshKind): boolean => {
    if (kind === 'full') {
      needAfterRef.current = true
    }
    if (stateRef.current.status === 'loading') {
      refreshAfterLoadRef.current = true
      return false
    }
    // 一覧を読めなかった間は、ここでは読み直さない。Q-510 の合図（新着の知らせ・窓やタブに戻った）は、その合図の所で
    // 読み直す（retryOnSignal・onNotice）。ここで読み直すと、「取り消す」など Q-510 の合図でない取り直しでも、
    // 「もう一度試す」を押す前に勝手に読み直してしまうため。自分の送信が送れた時は、送れた所で読み込み直す。
    return stateRef.current.status === 'ready'
  }, [stateRef])
  // 自分の合図（送れた・タブに戻った・自分の編集など）での取り直し：待たずに読む。
  const refreshNew = useCallback(async (kind: RefreshKind = 'full'): Promise<void> => {
    if (wantRefresh(kind)) {
      await newReader.now()
    }
  }, [wantRefresh, newReader])

  // 1 回の取り直し。
  const readNew = useCallback(async (signal: AbortSignal): Promise<ReadOutcome> => {
    const status = stateRef.current.status
    if (status === 'loading') {
      // 待つ間に、一覧ごとの読み込みが始まっていた。読めたあとに取り直す。
      refreshAfterLoadRef.current = true
      if (listLoadRef.current?.reconnected === true) {
        // つなぎ直しの待ちが切れても、まだ返事がない。読み込みをやめて、読み込み直す。
        droppedLoadRef.current = true
        reloadList('auto')
      }
      return 'ok'
    }
    if (status !== 'ready') {
      if (status === 'error' && rereadErrorRef.current) {
        retry('auto')
      }
      return 'ok'
    }
    // この回の結果。retry は、間を空けてもう一度聞く失敗（届かない・サーバーの中の失敗）。
    let outcome: 'ok' | 'retry' | 'stop' = 'ok'
    // 取り直せなかったときの扱い。出ている分は変えない。
    // 届かない・サーバーの中の失敗は、間を空けてもう一度聞く（知らせを受けたのに出ない、を残さない）。
    // 「見つかりません」「ログインが切れている」などは、聞き直しても変わらないので、繰り返さない。
    const failedWith = (err: ApiError): 'retry' | 'stop' => {
      // 開いている間に、チャンネルが削除された・読めなくなった（ほかのタブで抜けた）なら、その画面に替える。
      showUnreadable(err)
      return err.kind === 'network' || err.status >= 500 ? 'retry' : 'stop'
    }
    try {
      // 1 回に 50 件まで。まだ先があれば、続きを聞く。
      // 聞けなかったときは、印を戻す（間を空けてもう一度聞くとき、新しい分も聞き直す）。
      // 途中を出している間は、新しい分を最新まで読み続けない（間が抜けるので、足さない。F-19・Q-235）。
      // 変わったもの（編集・削除・返信の数・リアクション）だけを聞く。呼ぶ所（知らせ・つなぎ直し・タブに戻った・
      // 自分の編集など）が多いので、1 か所のここで止める。
      const wantAfter = needAfterRef.current && !flags.middle
      needAfterRef.current = false
      while (wantAfter) {
        const result = await loadPage({ kind: 'after', seq: syncedSeqRef.current }, signal)
        if (signal.aborted) {
          return 'stop'
        }
        if (!result.ok) {
          needAfterRef.current = true
          outcome = failedWith(result.error)
          break
        }
        const { messages, hasNewer, parent, lastSeq } = result.data
        if (parent !== undefined) {
          takeParent(parent)
        }
        if (messages.length > 0) {
          syncedSeqRef.current = messages[messages.length - 1].seq
          flags.updateList((prev) => (prev.status === 'ready' ? { ...prev, messages: mergeKnown(prev.messages, messages) } : prev))
          // ほかの人のメッセージが届いた。線を引くかは描いたあとに決める（Q-463。decideUnreadLine）。ここでは
          // 「自分が読んだところ」を候補として覚えるだけ（線が引かれた時の場所は、今までどおりその後＝Q-159）。
          if (parentId === null && countsUnreadRef.current) {
            const base = readUpToRef.current
            if (messages.some((m) => m.seq > base && m.userId !== user.id && !m.deleted)) {
              lineCandRef.current = lineCandRef.current ?? base
            }
          }
        }
        if (!hasNewer || messages.length === 0) {
          // 新しいほうの端まで読み終えた（Q-153・L-138）。
          noteSeen('after', lastSeq)
          break
        }
      }
      // 続けて、覚えた番号より後に変わったもの（編集・削除）を聞く（Q-93）。1 回に 50 件まで、まだ先があれば続ける。
      // 新しい分の取り直しと同じ時に動かす（つながった・タブに戻った・知らせを受けた、のどれでも、変化も取りこぼさない）。
      while (outcome === 'ok' && changeCursorRef.current !== null) {
        const cursor: number = changeCursorRef.current
        const result = await fetchChanges(workspaceId, conversationId, cursor, signal)
        if (signal.aborted) {
          return 'stop'
        }
        if (!result.ok) {
          outcome = failedWith(result.error)
          break
        }
        const { messages: changed, hasMore, lastSeq: changesLastSeq } = result.data
        if (changed.length > 0) {
          rememberChanges(knownRef.current, changed)
          // 届いていたのに消された、自分の送信を片づける（L-100）。下の、消えた親の片づけより先にする
          // （あとだと、親も一緒に消えたときに、消した返信が「書きかけがありました」の枠へ移る）。
          settleGoneSends(user.id, conversationId, changed)
          changeCursorRef.current = Math.max(changeCursorRef.current ?? cursor, ...changed.map((m) => m.changeSeq))
          // 本流：消えて返信も 0 件になった親の、閉じたスレッドに残っている文を、知らせの枠へ移す（Q-125）。
          moveClosedThreadRef.current(changed.filter((m) => m.parentId === null && isGoneParent(m)).map((m) => m.id))
          applyKnownToList()
          // スレッドの列：親が変わった（返信が入った・消えた・直された）か、まだ出ていない返信が入っていたら、
          // 返信の新しい分を取り直す。ほかの親への返信だけなら、聞かない（F-14「ほかの画面へ届ける」）。
          // 途中を出している間は、返信を足さない（F-14「ほかの画面へ届ける」の例外。F-19）。
          if (
            parentId !== null &&
            !flags.middle &&
            changed.some(
              (m) => m.id === parentId || (m.parentId === parentId && !m.deleted && m.seq > syncedSeqRef.current),
            )
          ) {
            needAfterRef.current = true
          }
        }
        if (!hasMore || changed.length === 0) {
          // 変わったものを、最後まで読み終えた（Q-153）。
          if (parentId === null) {
            noteSeen('changes', changesLastSeq)
            // 返信だけが入ったとき（知らせは message_changed だけ）は、本流の新しい分を聞かないので、
            // 本流の「出し終えた」番号が進まず、一番下を見ていても既読にならない（Q-154）。
            // 変わったものの番号が本流の番号より先なら、本流の新しい分も 1 回聞く（新しい分がなくても、番号が進む）。
            if (changesLastSeq !== null && changesLastSeq > seenAfterRef.current && !flags.middle) {
              needAfterRef.current = true
            }
          }
          break
        }
      }
    } catch (err) {
      // 呼び出しをやめたときは、何もしない。思わぬ失敗は、間を空けてもう一度聞く。
      return isAbortError(err) || signal.aborted ? 'stop' : 'retry'
    }
    if (outcome === 'ok' && needAfterRef.current) {
      // 新しい分を聞く印が立った（上の返信の見つけ方・途中で来た新着の知らせ）。終わったあとに、待たずにもう 1 回。
      newReader.soon()
    }
    return outcome
  }, [workspaceId, conversationId, parentId, loadPage, takeParent, mergeKnown, applyKnownToList, noteSeen, user.id, stateRef, flags, retry, reloadList, newReader, showUnreadable])
  useLayoutEffect(() => {
    readNewRef.current = readNew
  }, [readNew])

  // Q-510 の合図（新着の知らせ・窓やタブに戻った）で取り直す：一覧を読めなかった（error）間は、「もう一度試す」を
  // 押してもらうのを待たずに一覧ごと読み直す（別のタブで書いた自分の文が見えないままにしない）。会話が見つからない間は読まない。
  const retryOnSignal = useCallback(() => {
    if (stateRef.current.status === 'error') {
      // 読み直すのは通信の失敗の時だけ。ログインが切れた・別の人に替わった（userChanged・loggedOut）は、
      // 読み直しても同じに断られるので、知らせや窓に戻るたびに通信を出さない（その知らせの画面のまま）。
      if (stateRef.current.failure === 'network') {
        retry('auto')
      }
      return
    }
    if (stateRef.current.status === 'loading') {
      // 読み込みの途中に戻った。その読み込みが失敗したら、知らせのときと同じに 1 回読み直す（Q-590）。
      noticeDuringLoadRef.current = true
    }
    void refreshNew()
  }, [stateRef, retry, refreshNew])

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
    // 大ぜいに同時に届く知らせでの取り直し：ずらして読む（Q-580）。
    const refreshSoon = (kind: RefreshKind, reconnected = false) => {
      if (wantRefresh(kind)) {
        newReader.soon(reconnected)
      }
    }
    // 新着の知らせ（本流のメッセージ・スレッドの列の返信）を受けた。一覧を読めなかった間は、ずらして読み直す（Q-510・Q-519）。
    // 読み込み中なら、失敗したときに読み直せるよう印を付ける（Q-534）。ふつうのときは、取り直す。
    const onNotice = (kind: RefreshKind) => {
      const status = stateRef.current.status
      if (status === 'error') {
        // 通信の失敗の時だけ読み直す（retryOnSignal と同じ）。
        if (stateRef.current.failure === 'network') {
          rereadErrorRef.current = true
          newReader.soon()
        }
        return
      }
      if (status === 'loading') {
        noticeDuringLoadRef.current = true
      }
      refreshSoon(kind)
    }
    const unsubscribe = subscribe((event) => {
      if (event.type === 'resync') {
        if (stateRef.current.status === 'error') {
          // 一覧を読めなかったままのところへ、「つながった」の知らせが来た。
          // 通信が戻ったので、「もう一度試す」を押してもらうのを待たずに、ずらして読み直す。ログインが切れた・人が替わった
          // 画面でも読み直す（線はログインしていないとつながらないので、今度は読める見込みがある。Q-656）。
          rereadErrorRef.current = true
          newReader.soon(isReconnect(event))
          return
        }
        if (stateRef.current.status === 'loading') {
          resyncDuringLoadRef.current = true
          const load = listLoadRef.current
          if (isReconnect(event) && load !== null && !droppedLoadRef.current) {
            // 読み込みが、切れた線の向こうに残されたかもしれない。ずらしてから、前をやめて読み込み直す（readNew の先頭）。
            load.reconnected = true
            newReader.soon(true)
          }
        }
        refreshSoon('full', isReconnect(event))
        return
      }
      if (event.type === 'message_changed') {
        // 今開いている会話のメッセージが、編集・削除された（Q-93）。まだ読めていない番号なら、取り直す
        // （取り直しが、新しい分に続けて、変わったものも聞く）。番号がまだ分からない（読み込み中）ときも頼んでおく。
        if (
          event.workspaceId === workspaceId &&
          event.conversationId === conversationId &&
          (changeCursorRef.current === null || event.change > changeCursorRef.current)
        ) {
          // 変わったものだけを聞く。返信が入ったときも、この知らせだけが来る（本流の通し番号は聞き直さない。Q-114）。
          if (parentId !== null) {
            // スレッドの列では、これが新しい返信の知らせ。本流の新着の知らせと同じに扱う（読めなかった間も読み直す。Q-533）。
            onNotice('changes')
          } else {
            refreshSoon('changes')
          }
        }
        return
      }
      if (event.type !== 'message') {
        // チャンネルの一覧の知らせ（channels）は、外側（WorkspacePage）が受ける。
        return
      }
      if (parentId !== null) {
        // 本流に入ったメッセージの知らせ。スレッドの列には関係がない（返信は message_changed で届く）。
        return
      }
      if (
        event.workspaceId === workspaceId &&
        event.conversationId === conversationId &&
        event.seq > syncedSeqRef.current
      ) {
        // 大ぜいに同時に届く知らせなので、読めなかった間も、ずらして読む（全員が一度に読みに来ないため。Q-519・Q-580）。
        onNotice('full')
      }
    })
    return () => {
      unsubscribe()
    }
  }, [subscribe, wantRefresh, newReader, workspaceId, conversationId, parentId, stateRef])

  // 同じ会話のもう 1 つの列（本流とスレッドの列）で、自分が変えたメッセージ。覚えて当て、変わったものを聞き直す
  // （親の「返信 〇〇 件」・スレッドの列の親を、知らせを待たずに今の形にする）。
  useEffect(() => {
    const onLocal = (event: Event) => {
      const detail = (event as CustomEvent<LocalChanges>).detail
      if (detail.from === paneId || detail.userId !== user.id || detail.conversationId !== conversationId) {
        return
      }
      if (rememberChanges(knownRef.current, detail.messages)) {
        applyKnownToList()
      }
      void refreshNew('changes')
    }
    window.addEventListener(LOCAL_CHANGES_EVENT, onLocal)
    return () => window.removeEventListener(LOCAL_CHANGES_EVENT, onLocal)
  }, [paneId, user.id, conversationId, applyKnownToList, refreshNew])
  // 自分の変化を、もう 1 つの列に伝える。
  const tellOtherPane = useCallback(
    (messages: Message[]) => announceLocalChanges({ from: paneId, userId: user.id, conversationId, messages }),
    [paneId, user.id, conversationId],
  )

  // タブに戻ったときも、新しい分を取り直す（知らせが届かなかったときのための、二重の守り）。
  useEffect(() => {
    const run = () => retryOnSignal()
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
  }, [retryOnSignal])

  // ---- 古い分・新しい分の読み足し・最新のメッセージへ・送れたあとの読み直し（F-19。中身は useMiddleView.ts） ----
  const { loadOlder, loadNewer, goLatest, latestAfterOwn, afterOwnSend } = useMiddleLoads({
    stateRef,
    flags,
    loadPage,
    abortRef,
    takeParent,
    mergeKnown,
    noteSeen,
    parentId,
    place: awayPlace,
    failureKey: `${conversationId}:${parentId ?? ''}`,
    userId: user.id,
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
  })

  // ---- 入力欄と、送っているメッセージ ----

  // 覚えてある書きかけ（入力欄の文と、送って「送れた」とまだ分かっていない送信）。
  // 会話に戻ってきたとき・読み込み直したときに、ここから戻す。
  const [initialDraft] = useState(() => readMessageDraft(user.id, place))
  // 編集中にメッセージが消されて・スレッドの親が消えて、行き場のなくなった文（「閉じる」まで出す）。
  const [lostEdits, setLostEdits] = useState<LostEdit[]>(() => initialDraft.lostEdits ?? [])
  // この列の操作のほかでも覚えが変わるので（入り直した・相手が戻った時に、外側が断られた理由を消す。Q-1025）、覚えに合わせ直す（R1）。
  useEffect(() => {
    const sync = () => {
      const now = readMessageDraft(user.id, place).lostEdits ?? []
      setLostEdits((shown) => (JSON.stringify(shown) === JSON.stringify(now) ? shown : now))
    }
    // ほかの列を描いている途中に書かれることもあるので、描き終わってから見る。
    const stop = subscribeDrafts(() => queueMicrotask(sync))
    // 描いてから知らせを受け始めるまでの間に、もう消えていたかもしれない。
    sync()
    return stop
  }, [user.id, place])
  const [body, setBody] = useState(() => initialDraft.body)
  // 覚えてある理由（returnedError）は 1 つで、文によって出す場所が違う。
  // 「届いたあとに削除されました」は、入力欄の文の話ではないので、薄いメッセージの場所に「閉じる」つきで出す（sentDeleted）。
  // それ以外は、「入力欄に戻す」で戻した文の理由なので、入力欄の下に出す（error）。2 つは互いに消さない。
  const [sentDeleted, setSentDeleted] = useState(() => initialDraft.returnedError === SENT_THEN_DELETED_MESSAGE)
  const [error, setError] = useState<string | null>(() =>
    initialDraft.returnedError === SENT_THEN_DELETED_MESSAGE ? null : (initialDraft.returnedError ?? null),
  )
  // 送っている・送れなかったメッセージ。
  const [outbox, setOutboxState] = useState<Outbox | null>(() => outboxOf(user.id, initialDraft))
  // 押した瞬間に読むための写し（2 回押し・Enter の連打で、2 回送らないように）。
  const outboxRef = useRef(outbox)
  const setOutbox = useCallback((next: Outbox | null) => {
    outboxRef.current = next
    setOutboxState(next)
  }, [])
  // 書きかけと添付を、タブの中に覚えられているか。書いた所ごとに結果を受け取らず、覚えの側に聞く
  // （受け取り忘れた所で、知らせずに消えるため。Q-988）。
  const canRemember = useSyncExternalStore(subscribeRemembered, () => isAllRemembered(user.id))
  // 開いたときに、今の覚えを 1 回書いてみて確かめる（止められているブラウザなら、打つ前から知らせる）。
  useLayoutEffect(() => {
    writeMessageDraft(user.id, place, readMessageDraft(user.id, place))
  }, [user.id, place])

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
  // DM の相手が戻ったら、「この人はワークスペースにいません。送れませんでした。」の理由を消す。戻ってきた文は、入力欄に残す。
  // 覚えてある理由は、一覧を読めたときに外側（WorkspacePage の beforeShowRef）が、本流もスレッドもまとめて消す。
  // ここは、その知らせを受けて、出ている理由を消す。「いない」から「いる」に変わったかだけでは足りない：
  // 断られてから一覧を読み直すまでの間に相手が戻ると、一覧は一度も「いない」にならず、理由が残り続ける。
  // 知らせを受けるのは、その理由を出している間だけ。
  // 「入っていません」「見つかりません」も同じ（入り直したのに、一覧が一度も「入っていない」にならないと、理由が残る。L-140）。
  // ログイン切れ・人ちがいは、その人がログインしていると確かめた時に、AuthProvider が消す（Q-884）。
  // 薄いメッセージの下の理由も同じ。消えるのは理由の文だけで、文とボタンは残る（L-204）。
  const listReason = error !== null && PASSING_REASONS.includes(error) ? error : null
  const thinPassing = outbox?.refused?.reason !== undefined && PASSING_REASONS.includes(outbox.refused.reason) ? outbox.refused.reason : null
  useEffect(() => {
    if (listReason === null && thinPassing === null) {
      return
    }
    const sync = () => {
      const draft = readMessageDraft(user.id, place)
      if (listReason !== null && draft.returnedError !== listReason) {
        setError((shown) => (shown === listReason ? null : shown))
      }
      // 同じ送信が、断られたまま止まっている時だけ合わせる（送り直しを始めたあと・片づいたあとに、前の形へ戻さない）。
      const shown = outboxRef.current
      const kept = draft.pending
      if (shown?.refused?.reason !== undefined && kept?.refused !== undefined && kept.clientKey === shown.clientKey && kept.refused.reason === undefined) {
        setOutbox({ ...shown, refused: kept.refused })
      }
    }
    // 覚えは、ほかの列を描いている途中で書かれることもある。描いている途中に状態を変えないよう、描き終わってから見る。
    const stop = subscribeDrafts(() => queueMicrotask(sync))
    // 描いてから知らせを受け始めるまでの間に、もう消えていたかもしれない。
    sync()
    return stop
  }, [listReason, thinPassing, user.id, place, setOutbox])
  // 一覧に出ない DM（相手が始めた、まだ空の DM）は、外側の一覧では消せない。相手が戻ったと分かったときに、ここで覚えから消す
  // （上の知らせで、出ている理由も消える）。
  const partnerGoneBeforeRef = useRef(dmPartnerGone)
  useEffect(() => {
    const was = partnerGoneBeforeRef.current
    partnerGoneBeforeRef.current = dmPartnerGone
    if (!was || dmPartnerGone) {
      return
    }
    forgetConversationReasons(user.id, conversationId, [DM_PARTNER_GONE_MESSAGE])
  }, [dmPartnerGone, user.id, conversationId])

  // DM を開いた直後（窓・札の「メッセージを送る」）は、入力欄へフォーカスを置く（画面設計書の S-05）。
  // 入力欄が出たときに 1 回だけ。相手がいなくて入力欄が出ないときは、「この人はワークスペースにいません」の文へ置いて、頼みを捨てる
  // （窓・札はもう消えているので、どこにも置かないと、フォーカスがなくなる）。
  useEffect(() => {
    if (!wantsComposerFocus(conversationId)) {
      return
    }
    if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
      clearComposerFocus()
    } else if (dmPartnerGone) {
      focusNoScroll(goneTextRef.current)
      clearComposerFocus()
    }
  })
  // この会話の画面を離れる（ほかの会話へ移る・画面が消える）ときは、この会話あての頼みを捨てる。
  // 読み込みが遅くて使われないまま残ると、あとでこの会話に戻ったときに、ひとりでにフォーカスを動かしてしまう。
  // （捨てるかどうかの判断は composerFocus.ts の showComposerFor。開発用の画面の「付け外しのお試し」でも消さない。）
  useEffect(() => showComposerFor(conversationId), [conversationId])

  // 表示名を押して出す札（F-12・Q-126）。開いているメッセージの番号と、閉じたときにフォーカスを戻す表示名のボタン。
  const [cardFor, setCardFor] = useState<number | null>(null)
  const cardReturnRef = useRef<HTMLButtonElement | null>(null)
  // 外を押して閉じたとき（置いた瞬間に閉じる。指のスクロールの始まりもふくむ。Q-753）：
  // - フォーカスは、押した所が取らなかった（どこにもない・札の中に残っている）ときだけ、表示名のボタンへ戻す
  //   （押した入力欄・ボタンからフォーカスを取り上げない。絵文字を選ぶ部品の「外を押した」と同じ）。
  // - 戻すときも、一覧を動かさない（スクロールの途中で、表示名のボタンまで引き戻さない）。
  // Esc・ボタンで閉じたときは、今までどおり表示名のボタンへ戻し、見える所まで動かす。
  const closeCard = useCallback((reason?: 'outside' | 'blur') => {
    if (reason === 'blur') {
      // Tab で外へ出た：移った先を取り上げない。
      setCardFor(null)
      return
    }
    const active = document.activeElement
    const card = listRef.current?.querySelector('.member-card')
    const lost = active === null || active === document.body || card?.contains(active) === true
    setCardFor(null)
    if (reason === 'outside') {
      // 押した所がフォーカスを取らなければ、押し終わりに戻す（置いた瞬間に戻した分は、このあとブラウザーが外す）。
      refocusAfterOutsidePress(() => {
        // 列ごと消えた（別の会話へ移った、など）。行き先は、残った画面が決める。
        if (listRef.current?.isConnected !== true) {
          return
        }
        if (cardReturnRef.current?.isConnected === true) {
          cardReturnRef.current.focus({ preventScroll: true })
        } else {
          focusListOrNext()
        }
      })
    }
    if (reason !== 'outside' || lost) {
      if (reason === 'outside') {
        cardReturnRef.current?.focus({ preventScroll: true })
      } else {
        focusAndReveal(cardReturnRef.current)
      }
    }
  }, [focusListOrNext])
  // 札を開いたメッセージが、消された・名前の出ない行に変わった（古い分を読み足して前の行とまとまった）などで、
  // 札が画面から消えたら、「開いている」の覚えも消す。残すと、その行が名前つきに戻ったときに、札がひとりでに開き直り、
  // 札の中へフォーカスを奪ってしまう。札が出ているかは、画面を見て確かめる（名前を出すかの判断は、並びを描く中にあるため）。
  useEffect(() => {
    if (cardFor !== null && listRef.current?.querySelector('.member-card') == null) {
      setCardFor(null)
    }
  }, [cardFor, state])

  const joinedBeforeRef = useRef(joined)
  useEffect(() => {
    const was = joinedBeforeRef.current
    joinedBeforeRef.current = joined
    if (was || !joined) {
      return
    }
    forgetConversationReasons(user.id, conversationId, [NOT_JOINED_MESSAGE])
  }, [joined, user.id, conversationId])

  // ---- 送れたとき ----
  // message が null なのは、断られたが届いていたとき（delivered。L-139）。行の中身はないので、読み直しで出す。
  const handleSent = useCallback(
    (message: Message | null) => {
      if (parentId !== null) {
        // 返信が入った。本流の親の「返信 〇〇 件」・最後の返信の時刻を、知らせを待たずに変える（本流の列が聞き直す）。
        tellOtherPane([])
      }
      // どの形で出ている時でも、送れたことを外側に覚えてもらう（前に開いた途中へ「戻る」と、最新を出す。Q-669）。
      onOwnSend?.()
      if (stateRef.current.status !== 'ready') {
        // 一覧がまだ出ていない（読み込み中・読めなかった）。送れたメッセージを出すために、読み込み直す。
        // 移る先のまわりを読もうとしていたときも、途中のままにせず、新しい 50 件を読む（Q-240）。
        settleJump()
        flags.replaceList({ status: 'loading' })
        reloadList('auto')
        return
      }
      if (flags.middle) {
        // 途中を出している間に送れた。送った発言は、出ている範囲の続きではないので足さず、最新を読み直して見せる（Q-240）。
        latestAfterOwn()
        return
      }
      // 送れた返事では一番下へ動かさない（Q-442・Q-500）。一番下へ行くのは送った時（押した時）だけ。そのあと人が上へ戻って
      // 読んでいれば、その位置のまま。自分の行は隠さない（Q-488）ので、一番下へ戻れば見える。
      //
      // 返事の行は、送信が入った瞬間の形。遅れて届くと、一覧のほうが新しいことがある（消された・直された・ほかの文がたくさん入った。L-138）。
      // なので、一覧がまだ読んでいない番号のときだけ足す。もう読んだ番号なら、一覧が正しい（出ていないのは、消されたか、古い分へ流れたから）。
      // もう出ている行も置きかえない（あとから変わった分は、変わったものの読みが運ぶ）。
      const readTo = Math.max(syncedSeqRef.current, listEndRef.current)
      if (message !== null && message.seq > readTo) {
        flags.updateList((prev) =>
          prev.status === 'ready' && !prev.messages.some((m) => m.id === message.id)
            ? { ...prev, messages: mergeKnown(prev.messages, [message]) }
            : prev,
        )
      }
      // 間に入った、ほかの画面からの発言も取り直す。
      void refreshNew()
    },
    [parentId, tellOtherPane, onOwnSend, refreshNew, mergeKnown, settleJump, latestAfterOwn, stateRef, flags, reloadList],
  )

  // 送信の結果の知らせを受ける。送ったのがこの画面でも、消えた前の画面でも、同じように扱う
  // （返事を待っている間に、会話を移って戻ると、送った画面は消えて、この画面が新しく出ている）。
  useEffect(() => {
    // スレッドの親が、消えて返信も 0 件か。描くのを待たずに、今の写しで見る（親が見つからない時は、下の messageGone の効果が移す）。
    const parentLost = () => parentId !== null && threadParentRef.current !== null && isGoneParent(threadParentRef.current)
    const onOutbox = (event: Event) => {
      const detail = (event as CustomEvent<OutboxDetail>).detail
      // 別の人・別の会話・別の場所（本流とスレッド、別の親のスレッド）の知らせは、使わない
      // （前の人のメッセージを、新しい人の画面に出さない。C-11。返信を本流に出さない）。
      if (detail.userId !== user.id || !isOutboxFor(detail, conversationId, parentId)) {
        return
      }
      const current = outboxRef.current
      const mine = current !== null && current.clientKey === detail.clientKey
      const result = detail.result
      if (channelReasonOf(result) !== undefined) {
        // 入っていない・削除されていた・見つからなかった。チャンネルの一覧を読み直してもらう
        // （入力欄の場所を「参加する」に変える・全員のチャンネルへ移す）。
        staleRef.current()
      }
      if (result.kind === 'parentGone') {
        // 返信先がもうない（F-14「親が消えたあとの返信」「返信先が見つからない」）。送った文と書きかけは、
        // 送る仕組み（deliver）が「行き場のなくなった文」に移してある。入力欄を消し、知らせの枠に出す。
        // この知らせは、薄いメッセージがもうない（前の画面が送った）ときも使う（親がないことは変わらない）。
        onParentGoneRef.current()
        if (result.parent === 'parent_deleted') {
          setParentRejected(true)
          // 親の今の形（消された）を読み直す。本流の列も、親を一覧から外す。
          void refreshNew()
          tellOtherPane([])
          // 列が「会話が見つかりません」なら読み直す。読みの答えと続けて届くことがあるので、描いたあとに見る（下の効果）。
          setParentDeletedAnswers((n) => n + 1)
        } else {
          // 会話は読めるが、親がない（チャンネルごと削除されたと分かっている時は、その文のまま）。
          listAsk.settle()
          flags.setMessageGone()
        }
        return
      }
      if (result.kind === 'sent') {
        if (mine) {
          setOutbox(null)
        }
        handleSent(result.message)
      } else if (result.kind === 'delivered') {
        // 断られたが、文は届いていた（L-139）。送れたときと同じに片づける。入力欄に別の文があれば、それは残る。
        if (mine) {
          setOutbox(null)
        }
        handleSent(null)
      } else if (!mine) {
        // もう薄いメッセージがない（先に、取り直しで届いていた）。失敗の知らせは、使わない。
      } else if (result.kind === 'failed') {
        // 届いたか分からないまま断られた（ログイン切れなど。L-139）ときは、理由も付く。
        setOutbox({ ...current, status: 'failed', error: result.error, unreadable: result.unreadable })
      } else if (result.kind === 'gone') {
        // 届いていて、もう消されていた（L-100）。薄いメッセージを消し、文は残さない。理由があれば、その場所に出す。
        // 「送れた」とは分ける：見せる文がないので、最新を読み直さない（途中を読んでいる人の場所を動かさない）。
        setOutbox(null)
        if (result.error !== null) {
          setSentDeleted(true)
        }
      } else {
        // 断られた。印は覚えに付いている（合言葉が新しくなっていることもある）ので、覚えを読み直して出す。入力欄には触らない。
        setOutbox(outboxOf(user.id, readMessageDraft(user.id, place)))
      }
      if ((result.kind === 'failed' || result.kind === 'refused') && parentLost()) {
        // 待つ間に親が消えて（見つからなくなって）いて、送れなかった。この列にはもう入力欄がないので、
        // 理由によらず、送った文を知らせの枠へ移す（隠れたままにしない。Q-836）。
        onParentGoneRef.current()
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)

    // 知らせを受け始める前に、結果がもう出ていたかもしれない（画面を出す準備をしている、短い間）。
    // 覚える場所と見比べて、合わせる。合わせないと、「送っています…」のまま、次の文を送れなくなる。
    const current = outboxRef.current
    if (current !== null) {
      const draft = readMessageDraft(user.id, place)
      if (draft.pending?.clientKey !== current.clientKey || (current.status === 'sending' && !isInFlight(user.id, current.clientKey))) {
        // 片づいた（覚えにもうない）なら null。断られていた（合言葉が新しくなっていることもある）・届かなかったなら、その形で出す。
        // 理由と、「行き場のなくなった文」に移った文も、覚えに合わせる。
        setOutbox(outboxOf(user.id, draft))
        setSentDeleted(draft.returnedError === SENT_THEN_DELETED_MESSAGE)
        setLostEdits(draft.lostEdits ?? [])
        // 片づいて、入力欄の文も一緒に移っていたら、欄からも外す（残すと、同じ文が 2 か所に出る）。それ以外は、欄に触らない。
        // （打った文はいつもすぐ覚えに書くので、覚えが空なのは、移った時か、もともと欄が空の時だけ）
        const moved = draft.pending === null && draft.body === ''
        setBody((now) => (moved ? '' : now))
        setError((now) => (moved ? null : now))
        // 途中を出しているなら（読み込み中なら、読めたあとに）最新を読み直す（Q-240）。
        // 届いたあとに消されていたなら、見せる文がないので、読んでいる場所を動かさない（L-100）。
        if (draft.pending === null && !wasGone(user.id, current.clientKey)) {
          afterOwnSend()
        }
      }
    }
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [user.id, conversationId, parentId, place, handleSent, refreshNew, setOutbox, tellOtherPane, afterOwnSend, flags, stateRef, retry, listAsk])

  const messages = state.status === 'ready' ? state.messages : null
  // 描く行（K10）：cut があれば seq ≤ cut の行だけ（一覧の先頭からの続き）。画面に関わる値（日付の線・続けての名前・
  // 未読の線・届いたかの見分け・消したあとのフォーカスの行き先）はここから作る。データの同期（取り直しの番号・既読の候補・
  // 編集の対象を探す）は一覧（messages）から（fixlist 8）。
  // 自分の行が隠れる所に届いたら、cut が進む（描いたあと）のを待たずに、この描き直しで描く（L-116）。
  // 待つと、薄いメッセージだけが先に消えた描き直しが 1 回はさまり、中身が縮んで、読んでいる所が一番下へ飛ぶ。
  const shownMessages = useMemo(
    () =>
      messages === null || cutState === null || hidesOwn(messages, cutState, user.id)
        ? messages
        : messages.filter((m) => m.seq <= cutState),
    [messages, cutState, user.id],
  )
  const shownRef = useRef<Message[] | null>(shownMessages)
  useLayoutEffect(() => {
    shownRef.current = shownMessages
  })

  // 一覧の中に、薄いメッセージと同じ合言葉のものがあれば、その送信はもう届いている
  // （返事より先に取り直しで届いた・読み込み直したら、じつは届いていたと分かった）。
  // 薄いメッセージは出さず（同じ文を 2 つ並べない）、その送信を「送れた」ものとして忘れる。
  // 忘れるのは、画面に描くのと同じ瞬間（useLayoutEffect）。useEffect だと、薄いメッセージが消えた画面が見えてから
  // 忘れるまでの間（PC が重いと長くなる）、「送信」を押しても送らない（前の送信がまだあると見る）
  // ままになる（全体のテストの 1 回目で、まれに落ちていた。2026-12-19 に PC を重くして再現した）。
  const outboxKey = outbox?.clientKey ?? null
  // 届いたかは、描いたかではなく一覧（サーバーの今）で見る。隠している（K10）・削除済みで描かない行でも、届いていれば片づける
  // （描いた行だけで見ると、別のタブで消された自分の文が隠れたまま「送っています…」が残り、返事の失敗で「送れませんでした」になる。
  // レビューの指摘 4）。自分の行（削除済みでない）が届けば、cut を進めて全部描く（Q-488）ので、薄い行と入れかわる。
  const delivered = outboxKey !== null && messages !== null && messages.some((m) => m.clientKey === outboxKey)
  useLayoutEffect(() => {
    if (delivered && outboxKey !== null) {
      forgetSentMessage(user.id, place, outboxKey)
      if (outboxRef.current?.clientKey === outboxKey) {
        setOutbox(null)
      }
    }
  }, [delivered, outboxKey, user.id, place, setOutbox])
  const shownOutbox = delivered ? null : outbox

  // 入力欄の添付の入れ物（書きかけと同じ場所ごと。F-16「書きかけの添付」）と、アップロード先の会話（Q-181）。
  const attachSlot = composeSlot(place)
  const attachTarget = useMemo<UploadTarget>(
    () => ({ userId: user.id, workspaceId, conversationId }),
    [user.id, workspaceId, conversationId],
  )

  // 「入力欄に戻す」を押したが、添付が合わせて 10 個をこえるので戻せなかった（理由を薄いメッセージの下に出す）。覚えない。
  const [restoreBlocked, setRestoreBlocked] = useState(false)
  const restorable = useSyncExternalStore(subscribeUploads, () => canRestore(user.id, attachSlot, outbox?.attachments ?? []))
  // 「入力欄に戻す」のあとに置く、カーソルの場所。
  const fieldCaretRef = useRef<number | null>(null)

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    // 薄いメッセージがある間も書ける（L-204）。止めると、打った文字が黙って消える。
    setBody(event.target.value)
    setError(null)
    writeDraftBody(user.id, place, event.target.value)
  }

  // 入力欄の絵文字のボタンで選んだ絵文字を入れたあとの文（S-05。Q-147）。打った文と同じく、書きかけとして覚える。
  // 入ったら true。
  function insertText(value: string): boolean {
    setBody(value)
    setError(null)
    writeDraftBody(user.id, place, value)
    return true
  }

  function send() {
    // ログアウトを送っている最中は、送らない（Q-72）。理由は、入力欄の下に出ている。
    // 画面の書き換えを待たずに確かめられる印を読む（押した直後に Enter を押しても止める）。
    if (isLoggingOut(user.id)) {
      return
    }
    if (outboxRef.current !== null) {
      // 前の送信の返事を待っている・送れなかったメッセージが残っている。1 つずつ送る（Q-38）。理由は、入力欄の部品（Composer）が出す。
      return
    }
    const cleaned = cleanBody(body)
    // 添付のアップロードが終わっていない（途中・待ち・失敗・使えなくなった）間は送らない（F-16「送る前」）。
    // 理由は、送信ボタンの下・見本に出ている。
    if (hasUnfinished(user.id, attachSlot)) {
      return
    }
    const attachments = doneAttachments(user.id, attachSlot)
    if (cleaned === '' && attachments.length === 0) {
      // 空（空白だけ）で、添付もないときは、何もしない（添付があれば、本文は空でも送れる。F-16「本文」）。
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
    // 添付も、送っているメッセージに移す（入力欄の見本は空になる。送り直しでも同じ添付を送る。Q-188）。
    const pending = { body: cleaned, clientKey: newClientKey(), ...(attachments.length > 0 ? { attachments } : {}) }
    writeMessageDraft(user.id, place, { body: '', pending })
    takeAll(user.id, attachSlot)
    setBody('')
    setError(null)
    setSentDeleted(false)
    setOutbox({ ...pending, status: 'sending' })
    onOwnSend?.()
    // 送った文が見えるように、一番下を見せる。途中を出している間は、一番下に貼り付けない（送れたら最新を読み直す。Q-240）。
    if (!flags.middle) {
      // 人が押した送信：その場で一番下へ（press。動いている最中でも止めて送る）。
      followBottomRef.current('press')
    }
    // 「送信」ボタンは、入力欄が空になると押せなくなる。ボタンを押して送った人のフォーカスが
    // 行き場を失わないように、入力欄へ移す（Enter で送った人は、もう入力欄にいる）。
    focusNoScroll(inputRef.current)
    void deliver(user.id, workspaceId, place, pending, { rawBody: body })
  }

  // 「もう一度送る」。同じ合言葉で送り直す（じつは届いていたときも、2 つにならない）。
  function resend() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed' || isLoggingOut(user.id)) {
      return
    }
    // 前に断られた印と理由は、もう済んだこと。印は、覚えからも外してから送る（外さないと、返事が届かないまま読み込み直した時に
    // 「入力欄に戻す」が出て、届いていた文を 2 つ目として送れてしまう）。
    if (current.refused !== undefined) {
      unmarkRefused(user.id, place, current.clientKey)
    }
    setOutbox({ ...current, status: 'sending', refused: undefined, error: undefined, unreadable: undefined })
    onOwnSend?.()
    if (!flags.middle) {
      followBottomRef.current('press')
    }
    // 「送信」と同じに、自分で入力欄へ移す（Q-522）。押してもボタンにフォーカスが移らないブラウザー（Safari）では、
    // ボタンが消えた時の行き先の決まり（useVanishWatch）が働かず、フォーカスがメッセージの枠に残るため。
    focusNoScroll(inputRef.current)
    void deliver(
      user.id,
      workspaceId,
      place,
      {
        body: current.body,
        clientKey: current.clientKey,
        ...(current.attachments !== undefined ? { attachments: current.attachments } : {}),
      },
      { again: true },
    )
  }

  // 「取り消す」。薄いメッセージと合言葉を捨てる。文は、入力欄に戻さない（Q-39）。
  function cancelOutbox() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed') {
      return
    }
    // 断られた文かは、画面の写しではなく覚えで見る（送り直しで印を外したあと・戻ってきた直後にも、食いちがわない）。
    const stored = readMessageDraft(user.id, place).pending
    const refused = stored?.clientKey === current.clientKey && stored.refused !== undefined
    discardPending(user.id, place, current.clientKey)
    // 一緒に送った添付も捨てる（「×」と同じく、待たずにサーバーから消す。Q-189）。
    // じつは届いていてメッセージに付いていたら、サーバーは消さない（送っていない添付だけを消す）。
    for (const a of current.attachments ?? []) {
      void removeAttachment(a.id, user.id)
    }
    setOutbox(null)
    // じつは届いていたかもしれない。すぐ取り直して、届いていた分を一覧に出す
    // （出るのが遅いと、届いていないと思って同じ文を書き直し、2 つになる）。
    // 途中を出している間は、取り直しが新しい分を読まないので、最新を読み直す（Q-240）。
    // 断られた文は届いていないので、読み直さない（読んでいる場所を動かさない。Q-890）。
    if (!refused) {
      afterOwnSend()
    }
    // 押したボタンは消える。キーボードの人が場所を見失わないように、入力欄へ移す。
    focusNoScroll(inputRef.current)
  }

  // 「入力欄に戻す」（断られた文だけ。Q-882）。断られた文を、今の入力欄の文の前に、改行でつないで戻す。
  function returnToField() {
    const current = outboxRef.current
    if (current?.refused === undefined || current.status !== 'failed' || isLoggingOut(user.id)) {
      return
    }
    const files = current.attachments ?? []
    if (!canRestore(user.id, attachSlot, files)) {
      // 文だけを戻すと、添付が離ればなれになるので、何も戻さない。
      setRestoreBlocked(true)
      return
    }
    // 添付が先、文があと。逆にすると、間でページが閉じた時に、添付がどこにも残らない
    // （この順なら両方に残り、開き直した時に、見本の側から外す。lib/attachmentUploads.ts の loadUser）。
    if (files.length > 0) {
      restoreAttachments(user.id, attachSlot, files, current.refused.unavailableIds)
    }
    const next = returnPendingToDraft(user.id, place, current.clientKey)
    setOutbox(outboxOf(user.id, next))
    setBody(next.body)
    setError(next.returnedError ?? null)
    // 続きを直せるように、入力欄へ移し、カーソルは断られた文の終わりに置く（置くのは、文を書き換えたあと）。
    focusNoScroll(inputRef.current)
    fieldCaretRef.current = current.body === '' ? next.body.length : current.body.length
  }
  useLayoutEffect(() => {
    const caret = fieldCaretRef.current
    if (caret !== null) {
      fieldCaretRef.current = null
      inputRef.current?.setSelectionRange(caret, caret)
    }
  })

  // 「送った文は、届いたあとに削除されました。」の「閉じる」。
  function closeSentDeleted() {
    setSentDeleted(false)
    forgetReasons(user.id, place, [SENT_THEN_DELETED_MESSAGE])
    // 押したボタンは消える。入力欄へ、なければメッセージの枠へ。
    if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
    } else {
      focusListOrNext()
    }
  }

  // ---- 編集（F-13・Q-94・Q-95） ----

  // 編集中の文（会話の中で 1 つ）。書きかけと同じ場所に覚えてあるので、会話に戻ったとき・読み込み直したときは、そこから戻す。
  const [edit, setEditState] = useState<EditDraft | null>(() => initialDraft.edit ?? null)
  // 押した瞬間・あとから動く処理から読むための写し。
  const editRef = useRef(edit)
  // 覚えてある編集中の文に、断られたときの今の本文があれば、開いたときから出す（画面を離れている間に断られた。X1＝B）。
  const [editUi, setEditUi] = useState<EditUi>(() => ({ ...EDIT_UI_IDLE, conflict: initialDraft.edit?.conflict ?? null }))
  // 編集の保存が始まった・終わったときの、描き直しの合図（保存中かどうかは、描くときに editSaves.ts から読む）。
  const [, bumpEditSaves] = useState(0)
  // 欄の下に出す理由：画面が見つけたもの、なければ、前に保存できなかった理由。
  const editFailure = editUi.reason ?? edit?.error ?? null
  const editError = editUi.error ?? editFailure
  const editSaving = edit !== null && isEditSaving(user.id, edit.messageId)
  const editInputRef = useRef<HTMLTextAreaElement>(null)
  // 画面を書き換えた直後に、フォーカスを移す先。
  const pendingFocusRef = useRef<PendingFocus | null>(null)
  // 行の操作を「…」のメニューで出す画面か。そうでなければ、マウスを乗せると出る箱（どちらか一方だけを描く。4.10）。
  const dotsScreen = useDotsScreen()
  const rowMenu = useRowMenuHandle()
  // 「リアクションした人」の窓を開いているメッセージと、開いた「…」。
  const [whoFor, setWhoFor] = useState<{ id: number; dots: HTMLElement } | null>(null)
  // 出す物がなくなって閉じた窓の、開いた「…」。
  const [whoLost, setWhoLost] = useState<{ id: number; dots: HTMLElement } | null>(null)
  // 「本文をコピー」の知らせ（出せるのは 1 つだけ。A-11・Q-408）。
  // n は知らせを出した回数。同じ行で 2 回コピーしても、知らせを作り直して、読み上げの道具に読み直させる（key に使う）。
  // コピーできなかった時は、上の知らせの枠に出す（L-203 の ？7）。
  const beginCopyNote = useCopyNote()
  const beginCopy = useBodyCopyFailure(`copy-body:${conversationId}:${parentId ?? ''}`)
  const aliveRef = useAliveRef()

  // 編集中の文を変えて、覚える（null は、編集をやめる）。
  const setEdit = useCallback(
    (next: EditDraft | null, keepCount = false) => {
      editRef.current = next
      setEditState(next)
      writeEditDraft(user.id, place, next, keepCount)
    },
    [user.id, place],
  )

  // 人が「×」で添付を外したら、前に送れなかった・保存できなかった理由を消す（文を書き換えたときと同じ）。
  useEffect(
    () =>
      subscribeRemoved((slotKey, keepCount) => {
        if (slotKey === slotKeyOf(user.id, attachSlot)) {
          setError(null)
          writeDraftBody(user.id, place, readMessageDraft(user.id, place).body, keepCount)
          return
        }
        const current = editRef.current
        if (
          current !== null &&
          slotKey === slotKeyOf(user.id, editSlot(conversationId, current.messageId)) &&
          !isEditSaving(user.id, current.messageId)
        ) {
          setEdit(withoutEditError(current), keepCount)
          setEditUi((ui) => ({ ...ui, error: null, reason: null }))
        }
      }),
    [user.id, attachSlot, place, conversationId, setEdit],
  )

  // 編集の欄から開いた絵文字の部品が出ているか（下の picker の写し）。
  const editPickerOpenRef = useRef(false)
  // フォーカスが、編集の欄の中にあるか。欄から開いた絵文字の部品・確かめの窓の中も「欄の中」と数える（どちらも body の直下に描くため）。
  const inEditor = useCallback(
    () =>
      editInputRef.current?.closest('.msg-edit')?.contains(document.activeElement) === true ||
      (editPickerOpenRef.current && document.activeElement?.closest('.emoji-picker') != null) ||
      // 置き換えの確かめの窓（body の直下に描く）。この列の編集の欄から開いた物だけ。
      (editRef.current !== null && document.activeElement?.closest('.replace-confirm')?.querySelector(`[data-replace-of="${editRef.current.messageId}"]`) != null),
    [],
  )
  // 返事を待つ間に列が作り直された（画面ごと移った）あとの失敗を、共通の枠に出す（画面設計書 4.8「離れたあとの知らせの枠」）。
  const beginAway = useAwayOperation()
  // この列が今、スレッドの列の後ろに隠れているか（concealed の今の値。返事が来たときに読む）。
  // 編集の失敗は、いつも共通の枠にも出す（Q-1068）。隠れている間（Q-543）は、枠の文に「その会話を開くと残っています」を付ける。
  // 列は残っているので、欄や行の下の理由も今までどおり直す（「←」で戻ったときに見える）。
  const behindThreadRef = useRef(concealed)
  useLayoutEffect(() => {
    behindThreadRef.current = concealed
  }, [concealed])

  // 編集中のメッセージが消されたとき：編集の文を「行き場のなくなった文」に移して、知らせの枠に出す（C-05）。
  // 保存の返事を待っている間でも、すぐ移す（待つと、文がどこにも見えない時間ができる。遅れた返事は、下書きに触らない。Q-541）。
  // focus は、フォーカスを知らせの文へ移すか（編集の欄の中にあったとき、など）。
  const loseEdit = useCallback(
    (messageId: number, focus: boolean) => {
      // 今の編集が、もう別のメッセージのものなら、何もしない。「このメッセージはまだあるか」を聞いた返事が遅れて届く間に、
      // 文が知らせの枠へ移り、人が別のメッセージの編集を始めていることがある。閉じると、その文が画面から消える。
      if (editRef.current?.messageId !== messageId) {
        return
      }
      moveEditToLost(user.id, place, messageId)
      editRef.current = null
      setEditState(null)
      setEditUi(EDIT_UI_IDLE)
      setLostEdits(readMessageDraft(user.id, place).lostEdits ?? [])
      if (focus) {
        pendingFocusRef.current = { kind: 'lost', id: messageId }
      }
    },
    [user.id, place],
  )

  // 返事で編集の欄の中身が伸び縮みする直前に呼ぶ：ボタンの列を、見ている所として保つ（keepView の holdPart）。
  const holdEditButtons = useCallback(() => {
    keepViewRef.current?.holdPart(editInputRef.current?.closest('.msg-edit')?.querySelector<HTMLElement>('.msg-edit-buttons') ?? null)
  }, [])

  // ほかの列（この列に作り直される前の列）が出した保存の返事が来たら、返事に合わせて直された下書きから、編集の欄と知らせの枠を読み直す（Q-541）。
  // 本文の新しい形は、ここではなく tellOtherPane（LOCAL_CHANGES_EVENT）で届く。
  useEffect(() => {
    const reread = (messageId: number | null) => {
      const stored = readMessageDraft(user.id, place)
      const next = stored.edit ?? null
      const before = editRef.current
      if (before !== null && next === null && inEditor()) {
        // 欄は消える。フォーカスが欄の中にあったときだけ、行き先へ移す（人が移った先からは取り上げない）。
        const lost = (stored.lostEdits ?? []).some((l) => l.messageId === before.messageId)
        pendingFocusRef.current = lost ? { kind: 'lost', id: before.messageId } : { kind: 'editButton', id: before.messageId }
      }
      if (next !== null) {
        // 離れて戻った列でも、返事で足される理由・案内で「保存」を動かさない。
        holdEditButtons()
      }
      editRef.current = next
      setEditState(next)
      setLostEdits(stored.lostEdits ?? [])
      if (next === null) {
        setEditUi(EDIT_UI_IDLE)
      } else if (messageId === null || next.messageId === messageId) {
        // ほかの画面で直されていた、という断りだったら、今の本文も出す（下書きと一緒に覚えてある）。
        setEditUi((ui) => ({ ...ui, conflict: next.conflict ?? null }))
      }
    }
    const onSave = (event: Event) => {
      const detail = (event as CustomEvent<EditSaveDetail>).detail
      if (detail.userId !== user.id || detail.conversationId !== conversationId || detail.parentId !== parentId) {
        return
      }
      bumpEditSaves((n) => n + 1)
      if (detail.from !== paneId) {
        reread(detail.messageId)
      }
    }
    window.addEventListener(EDIT_SAVE_EVENT, onSave)
    // 描いてから受け始めるまでの間に返事が来ていたら、知らせを受けていない。今の下書きと見比べる。
    const now = readMessageDraft(user.id, place)
    if (JSON.stringify(now.edit ?? null) !== JSON.stringify(editRef.current)) {
      reread(null)
    }
    return () => window.removeEventListener(EDIT_SAVE_EVENT, onSave)
  }, [user.id, place, conversationId, parentId, paneId, inEditor, holdEditButtons])

  // スレッドの親が消えて返信も 0 件になった（ほかで消された・送ったら断られた）とき：このスレッドに残っている文
  // （書きかけ・送っている文・編集中の文）を「行き場のなくなった文」に移して、知らせの枠に出す（黙って消さない。F-14）。
  // 入力欄は、描くときに消す（parentGone）。
  useEffect(() => {
    onParentGoneRef.current = () => {
      if (parentId === null) {
        return
      }
      // 返事を待っている送信は動かさず、薄いメッセージのまま結果を待つ（断られたら、そのとき移す。Q-125）。
      const current = outboxRef.current
      const waiting = current !== null && current.status === 'sending' && isInFlight(user.id, current.clientKey)
      moveThreadDraftToLost(user.id, place, parentId, waiting ? current.clientKey : null)
      if (!waiting) {
        setOutbox(null)
      }
      setBody('')
      setError(null)
      editRef.current = null
      setEditState(null)
      setEditUi(EDIT_UI_IDLE)
      setLostEdits(readMessageDraft(user.id, place).lostEdits ?? [])
    }
  }, [parentId, user.id, place, setOutbox])

  // 送信が「返信先は消えた」と断られた時に、列が「この会話は見つかりません。」だった。そう答えたのは会話を読めたからなので、
  // 一覧を待たずに読み直して、「削除されました」を出す（L-194）。stateRef は、この効果より先に、描いた形へ替わっている。
  useLayoutEffect(() => {
    if (parentDeletedAnswers > 0 && stateRef.current.status === 'notFound') {
      retry('auto')
    }
    // 断られた時に 1 回だけ見る（読み直してまた「見つかりません」でも、ここからはくり返さない）。
  }, [parentDeletedAnswers, stateRef, retry])

  // 「このメッセージは見つかりません。」の列には入力欄がないので、残っている文を知らせの枠へ移す（Q-832）。
  // 返事を待っている送信は動かさないので、その送信が終わった時（届かない・断られた）にも、もう一度移す（Q-836）。
  // 「メッセージがない」の答えと送信の結果は、どちらが先でも、続けて届いても、描いたあとの形だけで決める。
  const messageGone = state.status === 'messageGone'
  const outboxSending = outbox?.status === 'sending'
  useLayoutEffect(() => {
    if (messageGone) {
      onParentGoneRef.current()
    }
  }, [messageGone, outboxSending])

  // ---- 閉じたスレッドに残った文（F-14「親が消えたあとの返信」の「列を閉じているとき」。ユーザーが選んだ＝Q-125） ----
  // 閉じたスレッドの「行き場のなくなった文」を、本流の知らせの枠に出す（書きかけを残したまま閉じたあとで親が消えると、
  // 本流から親が外れ、スレッドを開く入り口もなくなるので、ここに出さないと取り出せない）。
  // 覚える場所が変わった（ほかの列・送信の結果・ほかのタブ）ら読み直す。比べやすいように、文字にして受け取る。
  const threadLostText = useSyncExternalStore(subscribeDrafts, () =>
    threadMode ? '[]' : JSON.stringify(threadLostEditsOf(user.id, conversationId, openThreadId)),
  )
  const threadLost = useMemo(
    () => JSON.parse(threadLostText) as { place: { conversationId: number; parentId: number }; lost: LostEdit }[],
    [threadLostText],
  )
  // 閉じたスレッドの親が、消えて返信も 0 件になったと分かった（サーバーから届いた形で）：そのスレッドに残っている文を
  // 「行き場のなくなった文」に移す。開いているスレッドは、その列が自分で移す。返事を待っている送信は、結果に任せる。
  // （入れ物 moveClosedThreadRef は、取り直しの処理より前で作ってある）
  const openThreadIdRef = useRef(openThreadId)
  useLayoutEffect(() => {
    openThreadIdRef.current = openThreadId
  }, [openThreadId])
  useEffect(() => {
    moveClosedThreadRef.current = (parentIds) => {
      if (threadMode) {
        return
      }
      for (const id of parentIds) {
        if (id === openThreadIdRef.current) {
          continue
        }
        const place = { conversationId, parentId: id }
        const { pending } = readMessageDraft(user.id, place)
        moveThreadDraftToLost(user.id, place, id, pending !== null && isInFlight(user.id, pending.clientKey) ? pending.clientKey : null)
      }
    }
  }, [threadMode, conversationId, user.id])
  // 閉じたスレッドに文が残っている親が、まだあるかを確かめる。消えたという知らせを受けられない場面があるため：
  //   - この会話を開いていない間に消された（会話を開いたときに確かめる）
  //   - スレッドを開いている間に消された（開いている間は、本流は動かさず列に任せる。列が読み込めずにいたら、列も知らない。閉じたときに確かめる）
  //   - 閉じたスレッドへの送信が、届かずに終わった（送れなかった文が残る。そのときに確かめる）
  //   - 閉じたスレッドに、あとからファイルが入った（窓を開いたままスレッドを閉じた。残りのある親が増えたときに確かめる。R11）
  // 親は本流の一覧にも出ないので、確かめないと文が取り出せないまま残る。聞けなかったときは、間を空けてもう一度聞く。
  // いつ聞くか（つなぎ直しで捨てる・聞き直し・片づけ）は、共通の部品が持つ（L-93・Q-657）。
  // まだ答えを聞けていない親。答えが分かった親から外す。残っていれば、間を空けて残りだけ聞き直す。
  const askingThreadsRef = useRef(new Set<number>())
  // そのうち、残りのある親が増えたことだけをきっかけに聞いている親（下の R21 の見分け）。
  const grownThreadsRef = useRef(new Set<number>())
  // 「会話が見つからない」と断られたあと、一覧がまだこの会話を載せていたら、残っている親を 1 回聞き直す（L-194・Q-830）。
  // 断られた親は、次の一覧が出るまで聞かない（ほかの親の聞き直しに混ぜると、断りが続く間ずっと聞き続ける）。
  const refusedThreadsRef = useRef(new Set<number>())
  const askClosedAgainRef = useRef<() => void>(() => {})
  const closedAsk = useAskAfterList(listStamp, staleRef, askClosedAgainRef)
  const closedReader = useSpreadReader({
    part: 'closed-threads',
    max: PANE_SPREAD_MAX_MS,
    read: async (signal): Promise<ReadOutcome> => {
      const asking = askingThreadsRef.current
      const refusedParents = refusedThreadsRef.current
      const withText = new Set(threadParentsWithText(user.id, conversationId))
      for (const id of asking) {
        // 文が残っていない・開いている（列が自分で見る。閉じたときに、また頼まれる）親は、聞かない。
        if (!withText.has(id) || id === openThreadIdRef.current) {
          asking.delete(id)
          refusedParents.delete(id)
        }
      }
      let again = false
      let refused = false
      await Promise.all(
        [...asking].filter((id) => !refusedParents.has(id)).map(async (id) => {
          // スレッドの読み込みで聞く（親の今の形と「返信 〇〇 件」が一緒に返る。消された親も、消された形で返る）。
          // 「メッセージが見つからない」（message_not_found）は、ない番号・返信の番号のときだけ（消された親は 200 で返る）。
          const result = await fetchThread(workspaceId, conversationId, id, { kind: 'latest' }, signal).catch(() => null)
          if (signal.aborted) {
            return
          }
          if (result === null || (!result.ok && (result.error.kind === 'network' || result.error.status >= 500))) {
            // 聞けなかった（通信・サーバーの中の失敗）。文はそのまま残し、もう一度聞く。
            again = true
            return
          }
          // 聞き直しても変わらない断り（ログインが切れた・会話に入っていない、など）は、自分からは聞き直さない。答えは
          // まだ分かっていないので、親は残し、次につながった・つなぎ直した時に聞く。
          // 会話ごと使えなくなったときは、外側が会話の知らせに切り替え、文はその知らせの枠に出す（F-14「会話が使えなくなったとき」）。
          // 会話が見つからない・削除された（抜けた・外されたなど）は、親が消えたのではない。文は動かさず、一覧を読み直してもらう（L-194）。
          const lost = result.ok ? null : unreadableState(result.error)
          if (lost !== null && lost.status !== 'messageGone') {
            refused = true
            refusedParents.add(id)
          }
          const missing = lost?.status === 'messageGone'
          const parentGone = missing || (result.ok && isGoneParent(result.data.parent))
          if (parentGone && grownThreadsRef.current.has(id) && hasUnknownLogout(user.id)) {
            // このタブの知らないログアウトがある間は移さない（移すために書くと、前からある文が、今書いた物になる。R21 (b)）。
            // 知ったあとに移せるように、間を空けてもう一度聞く。
            again = true
            return
          }
          if (result.ok || missing) {
            asking.delete(id)
          }
          if (parentGone) {
            moveClosedThreadRef.current([id])
          }
        }),
      )
      if (!signal.aborted) {
        if (refused) {
          closedAsk.refused()
        } else if (!again && refusedParents.size === 0) {
          // どの親も、断られずに答えが出た。聞けなかった親が残る間は、待ちを変えない
          // （変えると、500 と「見つからない」が交互に来た時に、そのたびに一覧を頼んで回り続ける）。
          closedAsk.settle()
        }
      }
      return again ? 'retry' : 'ok'
    },
  })
  useLayoutEffect(() => {
    askClosedAgainRef.current = () => {
      refusedThreadsRef.current.clear()
      if (askingThreadsRef.current.size > 0) {
        closedReader.cancel()
        void closedReader.now()
      }
    }
  }, [closedReader])
  const checkClosedThreads = useCallback(
    (parentIds: number[], grown = false) => {
      if (threadMode) {
        return
      }
      const withText = new Set(threadParentsWithText(user.id, conversationId))
      const wanted = parentIds.filter((id) => withText.has(id) && id !== openThreadIdRef.current)
      if (wanted.length === 0) {
        return
      }
      for (const id of wanted) {
        if (!grown) {
          grownThreadsRef.current.delete(id)
        } else if (!askingThreadsRef.current.has(id)) {
          grownThreadsRef.current.add(id)
        }
        askingThreadsRef.current.add(id)
      }
      refusedThreadsRef.current.clear()
      // 新しい確かめなので、「見つからない」と断られたら、また一覧の読み直しから始める。
      closedAsk.settle()
      // 今の失敗の続きではないので、聞き直しの間は最初（2 秒）から数え直す。
      closedReader.cancel()
      void closedReader.now()
    },
    [threadMode, user.id, conversationId, closedReader, closedAsk],
  )
  const { subscribe: subscribeClosed } = useRealtime()
  useEffect(
    () =>
      subscribeClosed((event) => {
        // 答えを聞けていない親があるときだけ。聞き終えた親が切れている間に消えた分は、会話の取り直しが受ける。
        if (event.type === 'resync' && askingThreadsRef.current.size > 0) {
          closedReader.soon(isReconnect(event))
        }
      }),
    [subscribeClosed, closedReader],
  )
  // 会話を開いて一覧が出たら確かめる。読めなくなって、また出た時も（その間に閉じたスレッドの分を落とさない）。
  useEffect(() => {
    if (threadMode || state.status !== 'ready') {
      return
    }
    checkClosedThreads(threadParentsWithText(user.id, conversationId))
  }, [threadMode, state.status, user.id, conversationId, checkClosedThreads])
  // 残りのある親が増えたら、増えた分だけを確かめる（R11）。打つたびではなく、番号の集まりが増えた時だけ動く。
  // 開いているスレッドも集まりに入れておく：除くと、閉じた時にも「増えた」になり、下の確かめと 2 回聞く。
  // 出す物ではないので、描き直しには使わない（描き直すと、続けて届いた 2 つの返事の間に描くことになり、
  // 「返信先は消えた」と「会話が見つからない」を一緒に見て決める上の効果が効かない。L-194）。
  useEffect(() => {
    if (threadMode) {
      return
    }
    let before = new Set(threadParentsWithText(user.id, conversationId))
    let live = true
    const look = () => {
      if (!live) {
        return
      }
      const now = threadParentsWithText(user.id, conversationId)
      const added = now.filter((id) => !before.has(id))
      before = new Set(now)
      // 一覧が出ていない間に増えた分は、出た時に、上の確かめが全部を見る。
      if (added.length > 0 && stateRef.current.status === 'ready') {
        checkClosedThreads(added, true)
      }
    }
    // 書いている途中（文と添付は片方ずつ書く）・ほかの列を描いている途中にも呼ばれるので、終わってから見る。
    const stop = subscribeLeftovers(() => queueMicrotask(look))
    return () => {
      live = false
      stop()
    }
  }, [threadMode, user.id, conversationId, stateRef, checkClosedThreads])
  // スレッドを閉じた（または別のスレッドへ移った）ら、それまで開いていたスレッドを確かめる。
  const prevOpenThreadRef = useRef(openThreadId)
  useEffect(() => {
    const prev = prevOpenThreadRef.current
    prevOpenThreadRef.current = openThreadId
    if (prev !== null && prev !== openThreadId && stateRef.current.status === 'ready') {
      checkClosedThreads([prev])
    }
  }, [openThreadId, stateRef, checkClosedThreads])
  // 閉じたスレッドへの送信が、届かずに・断られて終わった（返事を待っていた送信は、親が消えた知らせのときに残してある）。確かめる。
  useEffect(() => {
    if (threadMode) {
      return
    }
    const onOutbox = (e: Event) => {
      const detail = (e as CustomEvent<OutboxDetail>).detail
      if (
        detail.userId === user.id &&
        detail.conversationId === conversationId &&
        detail.parentId !== null &&
        // 断られた時も（長すぎる文など、サーバーが親を見る前に断ると、親が消えていても分からない。L-194）。
        (detail.result.kind === 'failed' || detail.result.kind === 'refused')
      ) {
        checkClosedThreads([detail.parentId])
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [threadMode, user.id, conversationId, checkClosedThreads])

  // 知っている変化が増えたら、編集中のメッセージが消されていないかを見る（保存の返事を待っている間でも、すぐ。Q-541）。
  useEffect(() => {
    onKnownChangedRef.current = () => {
      const current = editRef.current
      if (current !== null && isKnownDeleted(knownRef.current, current.messageId)) {
        loseEdit(current.messageId, inEditor())
      }
    }
  }, [loseEdit, inEditor])

  // 「編集」を押した。
  function startEdit(message: Message) {
    const current = editRef.current
    if (current !== null) {
      if (current.messageId !== message.id) {
        // 編集は 1 つずつ。今の文を残したまま、今の欄へ戻す。
        setEditUi((ui) => ({ ...ui, busyNote: true }))
      }
      // 今の編集のメッセージが、まだ一覧に出ていない（古い分を探して読んでいる・読み込めなかった）ときは、
      // 編集の欄がない。理由は会話の上の知らせの枠に出し、フォーカスもそこへ移す（押しても何も起きない、にしない）。
      const shown = messages?.some((m) => m.id === current.messageId) === true
      pendingFocusRef.current = shown ? { kind: 'editInput' } : { kind: 'busyNote' }
      return
    }
    setEditUi(EDIT_UI_IDLE)
    // 元の添付は、残すものとして並べる（「×」で外せる。F-13「外した添付」）。
    setEdit({ messageId: message.id, body: message.body, base: message.changeSeq, kept: message.attachments })
    pendingFocusRef.current = { kind: 'editInput' }
  }

  // 書き換えたら true。
  function changeEdit(body: string): boolean {
    const current = editRef.current
    if (current === null || isEditSaving(user.id, current.messageId)) {
      return false
    }
    setEdit({ ...withoutEditError(current), body })
    // 理由は、書き換えたら消す（ほかで直された知らせは、保存するまで出したまま）。
    setEditUi((ui) => ({ ...ui, error: null, reason: null, busyNote: false }))
    return true
  }

  // 編集の欄で、元の添付を「×」で外す（保存したときに消す。F-13「外した添付」）。
  function removeKept(message: Message, id: number) {
    const current = editRef.current
    if (current === null || current.messageId !== message.id || isEditSaving(user.id, message.id)) {
      return
    }
    // 外した番号も覚える（ほかの画面で添付が変えられて合わせ直すときに、外したままにする。Q-193）。
    setEdit({ ...withoutEditError(current), kept: (current.kept ?? message.attachments).filter((a) => a.id !== id), removed: [...(current.removed ?? []), id] })
    setEditUi((ui) => ({ ...ui, error: null, reason: null, busyNote: false }))
  }

  function cancelEdit() {
    const current = editRef.current
    if (current === null || isEditSaving(user.id, current.messageId)) {
      return
    }
    setEdit(null)
    setEditUi(EDIT_UI_IDLE)
    // 足しかけたファイルは使わない（待たずにサーバーから消す。Q-189）。外しかけた元の添付は、そのまま残る（F-13「編集をやめたとき」）。
    discardSlot(user.id, editSlot(conversationId, current.messageId), true)
    // 欄は消える。そのメッセージの「編集」へ戻す。
    pendingFocusRef.current = { kind: 'editButton', id: current.messageId }
  }

  // 編集：鍵はメッセージごと。書いた文は、今も下書きに残っている（その会話を開くと出る）。
  // もう消されていた（message_deleted）ときは、書いた文を知らせの枠（F-13）に移して出すので、ここには出さない。
  // 会話が見つからない・外されたときは、その会話をもう開けないので、文の続きを付けない（Q-345 の 1）。
  // 消すのは：保存し直したとき（beginAway）・保存できたとき（done）と、枠の側がする分（EDIT_GONE_EVENT）：覚えてある編集の文がなくなった
  // （やめた・移した・捨てた）・打ち直しなどで失敗の理由が消えた（Q-1062）。
  // done も要るのは、先の失敗がログインの確かめ直しを待つ間に、もう一度保存できることがあるため（文の有無だけでは止められない。L-181）。
  // here：その編集の欄が今この画面に出ている。「その会話を開くと」は付けない（もう開いている）。行が読み込みの範囲の外なら、出ていない。
  const editFailedAway = (op: AwayOperation, messageId: number, error: ApiError | null, here: boolean) =>
    op.fail(
      `${awayPlace} のメッセージを編集できませんでした。`,
      error,
      here ? '' : tailIfReachable(error, ' 書きかけは、その会話を開くと残っています。'),
      () => readMessageDraft(user.id, place).edit?.messageId === messageId,
    )

  // アップロードの結果でも、見本の下に理由が足される・帯が消える。人が押して変わった時（選んだ・外した・もう一度）は、押した所の近くを
  // 保つ今までの動きのまま（ボタンの列を保つと、続けて押す「×」のほうが動く）。
  const editSlotKey = edit === null ? null : slotKeyOf(user.id, editSlot(conversationId, edit.messageId))
  const editSlotName = edit === null ? null : editSlot(conversationId, edit.messageId)
  useEffect(() => {
    if (editSlotKey === null || editSlotName === null) {
      return
    }
    const sendingIds = () =>
      readSlot(user.id, editSlotName)
        .items.filter((i) => i.status === 'uploading')
        .map((i) => i.localId)
    let before = sendingIds()
    return subscribeUploads(() => {
      const now = sendingIds()
      const left = before.filter((id) => !now.includes(id))
      before = now
      // 上げていた物が、まだ見本にある＝人が外したのではなく、終わった・失敗した。店の知らせは、画面を描き直す前に届く。
      if (left.some((id) => readSlot(user.id, editSlotName).items.some((i) => i.localId === id))) {
        holdEditButtons()
      }
    })
  }, [user.id, editSlotKey, editSlotName, holdEditButtons])

  // pressed：保存を決めた物（「保存」「置き換える」「送る」のボタンか、Enter を押した欄）。返事で欄が閉じた時、そこに出てきた物を、
  // 続けて押した 2 回目が動かさないように、閉じた時から 0.5 秒を数え直す（Q-1061）。
  async function saveEdit(pressed: Element | null) {
    const current = editRef.current
    if (current === null || isEditSaving(user.id, current.messageId)) {
      return
    }
    // 足す添付のアップロードが終わっていない間は保存しない（理由は欄の下に出ている。F-16「送る前」）。
    const slot = editSlot(conversationId, current.messageId)
    if (hasUnfinished(user.id, slot)) {
      return
    }
    const added = doneAttachments(user.id, slot)
    // 保存したあとの添付の組（Q-187）。今の組と同じ（外したものも足したものもない）ときは送らない（添付に触れない保存）。
    // 今の組は、一覧に出ているメッセージのもの。ほかの画面で変えられていたら、版（base）がずれてサーバーが断る（Q-94）。
    const shownAttachments = messages?.find((m) => m.id === current.messageId)?.attachments ?? []
    const keptIds = (current.kept ?? shownAttachments).map((a) => a.id)
    const unchanged =
      added.length === 0 && keptIds.length === shownAttachments.length && keptIds.every((id, i) => id === shownAttachments[i].id)
    const attachmentIds = unchanged ? undefined : [...keptIds, ...added.map((a) => a.id)]
    // 本文も添付も空のときは保存しない（本文は、添付があれば空でもよい。F-16「本文」）。
    const attachmentCount = attachmentIds?.length ?? shownAttachments.length
    if (cleanBody(current.body) === '' && attachmentCount === 0) {
      return
    }
    // 壊れた文字（絵文字の半分など）は、送る前に見つけて理由を出す（送信と同じ）。
    if (/\p{Surrogate}/u.test(current.body)) {
      setEditUi((ui) => ({ ...ui, error: 'メッセージに、使えない文字が入っています' }))
      return
    }
    const awayOp = beginAway(editAwayKey(place, current.messageId))
    const save = beginEditSave({ from: paneId, userId: user.id, conversationId, parentId, messageId: current.messageId })
    setEdit(withoutEditError(current))
    setEditUi((ui) => ({ ...ui, error: null, reason: null, busyNote: false }))
    // 返事が来たときに、この列がもうないか（作り直された・閉じた）。
    const gone = () => abortRef.current?.signal.aborted === true
    // 返事で、下書き・足した添付・編集の欄を変えてよいか（Q-541 の R3）。
    // 待つ間に、消されて文を知らせの枠へ移した・別のメッセージの編集を始めた・ログアウトした（入り直した）ときは、変えない。
    const owns = () => save.stillSame() && readMessageDraft(user.id, place).edit?.messageId === current.messageId
    // 返事のあとにフォーカスを動かしてよいか：欄の中にあるか、どこにもない（欄が消えた）ときだけ。
    // 待つ間に人が入力欄などへ移っていたら、取り上げない。
    const mayFocus = () => document.activeElement === null || document.activeElement === document.body || inEditor()
    // 失敗の理由を出す。理由は下書きと一緒に覚える：欄が今見えていなくても（行が範囲の外・列が作り直された・
    // ログインし直した）、欄が次に出たときに理由が出る。共通の枠にも、いつも出す（Q-1068。欄が画面の外にあっても気づけるように）。
    // 会話が読めない（見つからない・削除された）という理由は、今の画面に出すだけで、覚えない：
    // 次に欄が出るのは、また読めるようになったとき（招待し直された、など）で、もう当てはまらない。
    const showFailure = (text: string, error: ApiError | null) => {
      const stored = owns() ? (readMessageDraft(user.id, place).edit ?? null) : null
      if (stored === null) {
        return
      }
      const unreadable = error !== null && error.kind === 'http' && (error.code === 'not_found' || error.code === 'channel_deleted')
      const next = unreadable ? stored : { ...stored, error: text }
      writeEditDraft(user.id, place, next)
      if (!gone()) {
        holdEditButtons()
      }
      save.finish()
      editFailedAway(awayOp, current.messageId, error, !gone() && !behindThreadRef.current && editInputRef.current !== null)
      if (!gone()) {
        editRef.current = next
        setEditState(next)
        setEditUi((ui) => ({ ...ui, reason: text }))
      }
    }
    try {
      const result = await editMessage(workspaceId, conversationId, current.messageId, current.body, current.base, attachmentIds)
      // どの返事でも、下書きを直す → save.finish（保存中を外して、作り直された列に知らせる）→ この列の画面を直す、の順。
      if (result.ok) {
        awayOp.done()
        const mine = owns()
        if (mine) {
          // 足した添付は、メッセージに付いた。入れ物を空にする（サーバーからは消さない）。
          takeAll(user.id, slot)
          // 覚えてある編集中の文を消す（保存中は書き換えられないので、保存した文のまま。戻ったときに、もう一度開かないように）。
          writeEditDraft(user.id, place, null)
        }
        rememberChanges(knownRef.current, [result.data.message])
        save.finish()
        // 直した文を、ほかの列にも伝える（もう 1 つの列・この列が作り直されたあとの列。知らせの線が切れていても、すぐ出る）。
        tellOtherPane([result.data.message])
        if (gone()) {
          return
        }
        if (mine) {
          if (mayFocus()) {
            pendingFocusRef.current = { kind: 'editButton', id: current.messageId }
          }
          recountFrom(pressed)
          editRef.current = null
          setEditState(null)
          setEditUi(EDIT_UI_IDLE)
        }
        applyKnownToList()
        // 間に入った、ほかの画面の変化も取り直す。
        void refreshNew()
        return
      }
      const err = result.error
      if (err.kind === 'http' && err.code === 'edit_conflict') {
        const latest = conflictCurrent(err.raw)
        if (latest !== null) {
          // ほかの画面で直されていた（Q-94）。今の本文を見せ、次の保存は今の版で送る。書いた文は残す。
          // 版と一緒に今の本文も覚える。画面を離れている間に断られても、戻ったとき・読み込み直したときに、
          // 「ほかの画面で、この文に直されています。…」をすぐ出すため（版だけ進めると、次の保存で知らせなしに上書きする。X1＝B）。
          rememberChanges(knownRef.current, [latest])
          const stored = owns() ? (readMessageDraft(user.id, place).edit ?? null) : null
          // 残す添付も、今の組に合わせ直す（自分で外した分は外したまま。Q-193）。
          const next =
            stored === null ? null : rebaseKept({ ...stored, base: latest.changeSeq, conflict: latest.body }, latest.attachments)
          if (next !== null) {
            if (!gone()) {
              holdEditButtons()
            }
            writeEditDraft(user.id, place, next)
          }
          save.finish()
          tellOtherPane([latest])
          if (next !== null && (gone() || behindThreadRef.current)) {
            // 列が作り直された・隠れている：書いた文は残してある。戻ると、ほかの画面の文と一緒に出る（Q-94）。そのことを枠に出す。
            editFailedAway(awayOp, current.messageId, err, false)
          }
          if (!gone()) {
            if (next !== null) {
              editRef.current = next
              setEditState(next)
              setEditUi({ ...EDIT_UI_IDLE, conflict: latest.body })
            }
            applyKnownToList()
          }
          return
        }
      }
      if (err.kind === 'http' && err.code === 'message_deleted') {
        // もう消されていた。書いた文は、知らせの枠に移して出す（黙って消さない）。待つ間に知って、もう移していることもある。
        const mine = owns()
        if (gone()) {
          if (mine) {
            moveEditToLost(user.id, place, current.messageId)
          }
          save.finish()
          // 作り直された列に、消された形を取り直させる。
          tellOtherPane([])
          return
        }
        const shown = messages?.find((m) => m.id === current.messageId)
        // もうサーバーから消された形が届いているときは、古い形の印で上書きしない。
        if (shown !== undefined && !isKnownDeleted(knownRef.current, shown.id)) {
          rememberDeletedByMe(shown)
        }
        const focus = mayFocus()
        if (mine) {
          loseEdit(current.messageId, focus)
        }
        save.finish()
        tellOtherPane([])
        applyKnownToList()
        void refreshNew()
        return
      }
      if (err.kind === 'http' && err.code === 'attachment_unavailable') {
        // 足した添付のどれかが、もう使えなかった。見本に印を付け、理由を出す（F-16「使えなくなった添付で送った」）。
        const ids = Array.isArray(err.raw?.attachment_ids)
          ? err.raw.attachment_ids.filter((v): v is number => typeof v === 'number')
          : []
        if (owns()) {
          restoreAttachments(user.id, slot, [], ids)
        }
        showFailure(ATTACHMENT_UNAVAILABLE_MESSAGE, err)
        return
      }
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // 会話が読めなくなった。外側が、全員のチャンネルへ移し、書きかけ（編集中の文も）を知らせの枠に出す。
        // 後始末は、列が作り直されたあとでも必ず動かす（Q-343）。
        staleRef.current()
      }
      // ログインが切れていた：この理由は、ログインし直して戻ったあとに読む。「今切れている」ではない文にする（送信と同じ）。
      // 別の人に替わっていたときも同じ。
      const code = err.kind === 'http' ? err.code : null
      showFailure(
        code === 'unauthenticated'
          ? SAVE_LOGGED_OUT
          : code === 'user_changed'
            ? SAVE_USER_CHANGED
            : changeErrorMessage(err, SAVE_FAILED),
        err,
      )
    } catch {
      showFailure(SAVE_FAILED, null)
    } finally {
      // 失敗・思わぬ失敗のとき（ほかは、上でもう呼んである。2 回目は何もしない）。
      save.finish()
    }
  }

  // 行き場のなくなった文の知らせを「閉じる」。
  function closeLost(target: LostEdit, at: LostAt) {
    // 閉じるのは、押した枠の文だけ（同じメッセージの、ほかの文の枠は残す）。
    dismissLostEdit(user.id, place, target, at)
    setLostEdits((prev) => withoutLost(prev, target, at.nth))
    // 押したボタンは消える。会話の名前へ移す。
    onFocusHeading()
  }

  // ---- 覚えてある編集中の文のメッセージが、読み込んだ範囲にないとき（画面設計書 S-05） ----
  // サーバーに聞いた結果（どのメッセージについてか）。found：ある（出るまで古い分を読む）／error：聞けなかった。
  // 聞いている最中は、下の lookupRef だけで分かる（状態は、返事が来てから変える）。
  const [lookup, setLookup] = useState<{ messageId: number; status: 'found' | 'error' } | null>(null)
  // 今聞いている・聞き終えたメッセージの番号（同じメッセージを、続けて何度も聞かない）。
  const lookupRef = useRef<number | null>(null)
  const editTargetShown = edit !== null && messages !== null && messages.some((m) => m.id === edit.messageId)
  // 行はあるが「このメッセージは削除されました」の形（返信が残っている親）。編集の欄は出ないので、文は知らせの枠へ移す（Q-541）。
  const editTargetDeleted = edit !== null && messages !== null && messages.some((m) => m.id === edit.messageId && m.deleted)
  // 編集の欄が画面に出ている間は、「参加する」の枠の手がかりに数えない（R7）。
  useMarkEditOpen(edit !== null && editTargetShown && !editTargetDeleted ? editSlot(conversationId, edit.messageId) : null)
  const myLookup = edit !== null && lookup !== null && lookup.messageId === edit.messageId ? lookup.status : null
  // 聞けなかった・一番古いところまで読んでも出てこない（本流にないメッセージ、など）・古い分を読めなくて探すのが止まった（R12）。
  // 文を黙って隠さず、知らせの枠に出す。
  const lookupFailed =
    edit !== null &&
    !editTargetShown &&
    (myLookup === 'error' || (myLookup === 'found' && state.status === 'ready' && (!state.hasOlder || state.older === 'error')))
  // 編集の欄を出せない間（読めない列）に、読むだけの文と一緒に出す、保存できなかった理由。知らせの枠が出ていれば、そちらに同じ理由がある。
  const editReason = edit !== null && !lookupFailed ? editError : null
  useEffect(() => {
    if (state.status !== 'ready' || edit === null || (editTargetShown && !editTargetDeleted)) {
      return
    }
    if (editTargetDeleted || isKnownDeleted(knownRef.current, edit.messageId)) {
      loseEdit(edit.messageId, false)
      return
    }
    if (lookupRef.current !== edit.messageId) {
      lookupRef.current = edit.messageId
      const messageId = edit.messageId
      const signal = abortRef.current?.signal
      fetchMessage(workspaceId, conversationId, messageId, signal)
        .then((result) => {
          if (signal?.aborted === true) {
            return
          }
          if (result.ok && !result.data.deleted) {
            setLookup({ messageId, status: 'found' })
          } else if (result.ok || unreadableState(result.error)?.status === 'messageGone') {
            // 消されていた・もうない。
            if (result.ok) {
              rememberChanges(knownRef.current, [result.data])
            }
            loseEdit(messageId, false)
          } else {
            setLookup({ messageId, status: 'error' })
            if (unreadableState(result.error) !== null && editRef.current?.messageId === messageId) {
              // 会話が見つからない・削除された。文は消えたことにせず、一覧を読み直してもらう（L-194・Q-831）。
              staleRef.current()
            }
          }
        })
        .catch((err: unknown) => {
          if (signal?.aborted !== true && !isAbortError(err)) {
            setLookup({ messageId, status: 'error' })
          }
        })
      return
    }
    // ある。出るまで、古い分を読む（失敗したら止まり、知らせの枠を出す。そこの「もう一度試す」で読み直す）。
    if (myLookup === 'found' && state.hasOlder && state.older === 'idle') {
      void loadOlder()
    }
  }, [state, edit, editTargetShown, editTargetDeleted, myLookup, loseEdit, loadOlder, workspaceId, conversationId])

  // 聞き直す（知らせの枠の「もう一度試す」）。
  function retryLookup() {
    lookupRef.current = null
    setLookup(null)
  }

  // 古い分を読んで出てきたら、1 回だけ、見える場所まで送る（フォーカスは動かさない）。
  // ほかの会話から戻って、覚えてあった編集の欄が開き直したときも同じ（Q-513。最初から読み込んだ範囲にある時も、
  // 一番下ではなく編集の行を見せる。フォーカスは動かさない＝Q-515）。
  // 移る先（検索の結果・通知）があるときは、人が選んだ移る先を見せる（編集の行へは送らない）。
  const scrolledToRef = useRef<number | null>(null)
  const restoredEditIdRef = useRef<number | null>(initialDraft.edit?.messageId ?? null)
  useLayoutEffect(() => {
    const restored = edit !== null && restoredEditIdRef.current === edit.messageId && (flags.jumpSeq ?? initialJump) === null
    if ((myLookup === 'found' || restored) && editTargetShown && edit !== null && scrolledToRef.current !== edit.messageId) {
      scrolledToRef.current = edit.messageId
      // 編集の行を保つ（K6 の次の行）。人が押した時ではないので auto：動いている最中なら止まってから出す。
      keepViewRef.current?.keepRow(edit.messageId, 'nearest', 'auto')
    }
    // 移る先・覚えてあった編集の文は、開いたときだけ決まる（flags と initialJump は読むだけ）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [myLookup, editTargetShown, edit])

  // ---- 削除（F-13・A-01） ----
  // 確かめの窓を開いているメッセージ。
  const [deleteTarget, setDeleteTarget] = useState<number | null>(null)
  const deleteTargetRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    deleteTargetRef.current = deleteTarget
  })
  // 返事を待っているメッセージ（メッセージごと。返事待ちのまま画面ごと移って窓が閉じたあと、別のメッセージの窓を開いても、
  // その窓は押せる・閉じられる。同じメッセージの窓を開き直したら、返事待ちのまま見せる）。
  const [deletingIds, setDeletingIds] = useState<number[]>([])
  const deletingIdsRef = useRef(new Set<number>())
  const deleteBusy = deleteTarget !== null && deletingIds.includes(deleteTarget)

  // 最後に開いた窓のメッセージ（閉じたあとに「削除」へ戻すため）。
  const lastDeleteRef = useRef<number | null>(null)
  // 削除の窓の「削除する」（失敗の文の「閉じる」のあとの行き先。決 3）。
  const deleteActRef = useRef<HTMLButtonElement>(null)

  function openDelete(messageId: number) {
    lastDeleteRef.current = messageId
    setDeleteTarget(messageId)
  }

  function closeDelete(reason: ConfirmCloseReason) {
    const id = deleteTarget
    if (reason === 'move') {
      // 画面ごと移った（返事を待つ間でも閉じる。U-05 ④）。開いたボタンへは戻さない（移った先から取り上げない）。
      setDeleteTarget(null)
      return
    }
    if (id === null || deletingIdsRef.current.has(id)) {
      return
    }
    setDeleteTarget(null)
    // 窓は消える。そのメッセージの「削除」へ戻す（ConfirmBox の戻し先が見つからないとき＝消されていたときの行き先も、ここで決める）。
    pendingFocusRef.current = { kind: 'deleteButton', id }
  }

  // 削除の返事が来たときに、返事待ちの印を外す。
  function endDeleting(id: number) {
    deletingIdsRef.current.delete(id)
    setDeletingIds((prev) => prev.filter((x) => x !== id))
  }

  async function confirmDelete() {
    const id = deleteTarget
    if (id === null || deletingIdsRef.current.has(id)) {
      return
    }
    deletingIdsRef.current.add(id)
    setDeletingIds((prev) => [...prev, id])
    const awayOp = beginAway(`delete:${conversationId}:${id}`)
    const lead = { place: `${awayPlace} の`, head: 'メッセージを削除できませんでした。' }
    const gone = () => abortRef.current?.signal.aborted === true
    // そのメッセージの窓が、今開いているか（移って閉じた・別のメッセージの窓に替わった、なら false）。
    // 押した時の場所の札では決めない：画面ごと移ると窓は必ず閉じる（U-05 ④）ので、今そのメッセージの窓が開いていれば、
    // それは人が移った先で開き直した窓で、人はそこにいる。札で決めると、開き直した窓が成功でも閉じない。
    const windowOpen = () => !gone() && deleteTargetRef.current === id
    try {
      const result = await deleteMessage(workspaceId, conversationId, id)
      if (result.ok) {
        awayOp.done()
      }
      if (result.ok && gone()) {
        // 消せたが、この列はもうない（移って作り直された）。作り直された列は、消える前に読み込んでいることがあるので、
        // 変わったものを取り直させる（知らせの線が切れていても、消した行が残らないように。編集と同じ）。
        tellOtherPane([])
        return
      }
      if (result.ok) {
        const list = stateRef.current.status === 'ready' ? stateRef.current.messages : []
        const at = list.findIndex((m) => m.id === id)
        // 消える前の並びで、次（なければ前）のメッセージを、フォーカスの行き先に決める。
        // 行き先は描いている行から選ぶ（隠している新着の行は描いていないので、そこへは移せない。K10）。
        const drawn = shownRef.current ?? []
        const drawnAt = drawn.findIndex((m) => m.id === id)
        const next = drawnAt === -1 ? null : (drawn[drawnAt + 1]?.id ?? drawn[drawnAt - 1]?.id ?? null)
        const removed = at === -1 ? null : rememberDeletedByMe(list[at])
        // もう 1 つの列にも伝える（本流で消した親がスレッドの列の親に・返信を消したら本流の「返信 〇〇 件」に、すぐ出る）。
        tellOtherPane(removed === null ? [] : [removed])
        endDeleting(id)
        if (windowOpen()) {
          // 消せた（もう消えていたときも）。窓を閉じ、次のメッセージへ。
          setDeleteTarget(null)
          pendingFocusRef.current = { kind: 'message', id: next }
        }
        // 窓がもう閉じている（人はもう移っている・別のメッセージの窓を開いている）ときは、一覧からは消すが、
        // 窓もフォーカスも動かさない（U-02）。
        applyKnownToList()
        void refreshNew()
        return
      }
      const err = result.error
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // 後始末（外側の一覧の読み直し）は、列が作り直されたあとでも必ず動かす（編集・リアクションと同じ。Q-343）。
        staleRef.current()
      }
      awayOp.fail(lead, err)
    } catch {
      awayOp.fail(lead, null)
    } finally {
      if (!gone()) {
        endDeleting(id)
      }
    }
  }

  // ---- リアクション（F-17） ----
  // スレッドの列の親の枠（リアクションのあとのフォーカスの行き先に使う）。
  const parentBlockRef = useRef<HTMLDivElement | null>(null)
  const parentRowOf = (id: number): HTMLElement | null => {
    const block = parentBlockRef.current
    return block !== null && block.dataset.parentMsgId === String(id) ? block : null
  }
  // メッセージごとの、返事を待っている絵文字（そのボタンを押せない見た目にし、「返事を待っています…」を結び付ける。F-17）。何もないメッセージは入れない。
  // できなかった時の文と、入っていない会話で押した時の断りは、失敗の置き場が持ち、上の知らせの枠に出る（行の中に出すと、下の行がずれる。Q-938・Q-1030）。
  const [reactPending, setReactPending] = useState<Record<number, readonly string[]>>({})
  const tellNotJoined = useNotJoinedNotice()
  // 返事を待っている「メッセージと絵文字」の組と、待っている操作（true＝付ける）。画面の書き換えを待たずに 2 回押しを止める（C-04）。
  const reactWaitingRef = useRef(new Map<string, boolean>())
  // 外を押して部品を閉じたあとに、フォーカスの行き先を移すための書き換えの合図（pendingFocus は書き換えのあとに動くため）。
  const [, bumpFocus] = useState(0)
  // 開いている絵文字を選ぶ部品（どのメッセージに付けるか・開いたボタン）。edit は、そのメッセージの編集の欄に入れるとき。
  // 編集の欄の分もここに持つ：行は、読み直しなどで一覧から外れることがあるので、部品は一覧の外に描く。
  const [picker, setPicker] = useState<{ messageId: number; anchor: HTMLElement; edit: boolean } | null>(null)
  useLayoutEffect(() => {
    editPickerOpenRef.current = picker?.edit === true
  }, [picker])

  // 部品から選んだが、同じメッセージと絵文字の返事を待っていたので、あとに回した「付ける」（M2：黙って捨てない）。
  // seq は、あとに回したときの押した順の番号（markReactPress）。stamp は、選んだ時の印（送り直すときに取り直さない）。
  const reactQueueRef = useRef(new Map<string, { seq: number; stamp: EmojiStamp }>())

  const updateReactPending = useCallback((id: number, change: (pending: readonly string[]) => readonly string[]) => {
    setReactPending((prev) => {
      const next = change(prev[id] ?? NO_EMOJI)
      const copy = { ...prev }
      if (next.length === 0) {
        delete copy[id]
      } else {
        copy[id] = next
      }
      return copy
    })
  }, [])

  // 出ている中から、メッセージの今の形を探す（本流・返信の一覧か、スレッドの列の親）。
  function findShown(id: number): Message | null {
    const list = stateRef.current.status === 'ready' ? stateRef.current.messages : []
    const parent = threadParentRef.current
    return list.find((m) => m.id === id) ?? (parent !== null && parent.id === id ? parent : null)
  }

  // 絵文字を付ける（add）・取り消す。押したときの状態から決めて送る（Q-142）。返事を待ってから並びを変える（Q-143）。
  // pressed は、押した並びのボタン（部品から選んだときは null）。返事のあと、フォーカスがまだそこにあるときだけ動かす。
  // stamp は「最近使った絵文字」に数えるための印（部品を開いた時・並びのボタンを押した時のもの。lib/emojiMemory.ts）。
  async function react(message: Message, emoji: string, add: boolean, pressed: HTMLElement | null, stamp: EmojiStamp) {
    if (!joined) {
      // 入っていないパブリックチャンネル。見えるが、付けられない（Q-148）。押しても何も起きない、を作らない。
      tellNotJoined(conversationId, message.id, awayPlace)
      return
    }
    const key = `${message.id}\n${emoji}`
    const pressKey = `${conversationId}:${message.id}:${emoji}`
    const waitingAdd = reactWaitingRef.current.get(key)
    if (waitingAdd !== undefined) {
      if (pressed === null && add && !waitingAdd) {
        // 部品から選んだが、同じ絵文字の「取り消す」の返事を待っている。捨てずに、返事のあとに付ける（F-17「返事を待つ間」）。
        // 待っているのが「付ける」なら、同じ結果になるので、もう送らない。
        reactQueueRef.current.set(key, { seq: markReactPress(pressKey), stamp })
      }
      // 並びのボタンは、待つ間は押せない見た目で、理由（「返事を待っています…」）を結び付けてある。
      return
    }
    reactWaitingRef.current.set(key, add)
    markReactPress(pressKey)
    // 付ける・外すは中身がちがう：前の「付ける」の成功で、あとの「外す」の失敗に「先に押した分はできた」と書かない。
    const awayOp = beginAway(`react:${conversationId}:${message.id}:${emoji}`, add ? 'add' : 'remove')
    // 押す前の並びでの、その絵文字の場所（自分が取り消して消えたときの、フォーカスの行き先）。
    const index = message.reactions.findIndex((r) => r.emoji === emoji)
    updateReactPending(message.id, (pending) => [...pending, emoji])
    const gone = () => abortRef.current?.signal.aborted === true
    const lead = { place: `${awayPlace} の `, head: add ? `${emoji} を付けられませんでした。` : `${emoji} を外せませんでした。` }
    try {
      const result = await reactToMessage(workspaceId, conversationId, message.id, emoji, add)
      if (result.ok) {
        if (add) {
          // 付いた。列が作り直されたあとの返事でも数える（付いたのは本当なので）。
          noteEmojiUsed(stamp, emoji)
        }
        awayOp.done()
        rememberChanges(knownRef.current, [result.data.message])
        // ほかの列にも伝える（本流とスレッドの列の両方に出ている親・この列が作り直されたあとの列）。
        tellOtherPane([result.data.message])
        if (!gone()) {
          applyKnownToList()
          // 間に入った、ほかの画面の変化も取り直す。
          void refreshNew()
        }
      } else {
        const err = result.error
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted' || err.code === 'not_joined')) {
          // 会話が読めなくなった（外側が、全員のチャンネルへ移す。編集・削除と同じ）か、ほかのタブで抜けていた
          // （一覧を読み直して、「+」と「リアクションを付ける」を消し、入力欄の場所を「参加する」に変える。送信と同じ）。
          staleRef.current()
        }
        if (err.kind === 'http' && err.code === 'message_deleted') {
          // もう消されていた。取り直しで、行が消える（返信が残る親は「削除されました」になる）。作り直された列にも取り直させる。
          if (gone()) {
            tellOtherPane([])
          } else {
            void refreshNew()
          }
        }
        awayOp.fail(lead, err)
      }
    } catch {
      // 返事を読めなかった（呼び出しの外の失敗）。サーバーの中の失敗と同じ文。
      awayOp.fail(lead, null)
    } finally {
      reactWaitingRef.current.delete(key)
      const waiting = reactQueueRef.current.get(key)
      reactQueueRef.current.delete(key)
      // あとに回したあとで、同じ組をどこかの列で押していたら、あとに回した「付ける」は送らない（最後に押したものに合わせる）。
      const queued = waiting !== undefined && lastReactPress.get(pressKey) === waiting.seq ? waiting : null
      if (!gone()) {
        updateReactPending(message.id, (pending) => pending.filter((e) => e !== emoji))
        if (pressed !== null && index !== -1) {
          pendingFocusRef.current = { kind: 'reaction', id: message.id, emoji, index, pressed }
        }
      }
      if (queued !== null) {
        // あとに回した「付ける」を送る（前の操作が断られたときも。付けたいという操作は別なので、捨てない。
        // 断られれば、その理由が上の知らせの枠に出る）。メッセージがもう出ていなければ送らない（消された＝付けられない）。
        // 列が作り直されたあとでも送る（押した操作を黙って捨てない。失敗は、共通の枠に出る。Q-345 の 5）。
        // そのときは最新の一覧を持っていないので、押したときのメッセージで送る。
        const latest = findShown(message.id) ?? (gone() ? message : null)
        if (latest !== null && !latest.deleted) {
          void react(latest, emoji, true, null, queued.stamp)
        }
      }
    }
  }

  // 「+」・操作の「リアクションを付ける」・編集の欄の「絵文字を入れる」（edit）を押した。もう一度押すと閉じる。
  function openPicker(messageId: number, anchor: HTMLElement, edit = false) {
    if (picker !== null && picker.anchor === anchor) {
      // もう一度押して閉じた。押したボタンへ（押してもフォーカスを取らないブラウザで、部品の中のフォーカスが行き場をなくさない）。
      pendingFocusRef.current = { kind: 'opener', id: messageId, element: anchor }
      setPicker(null)
      return
    }
    setPicker({ messageId, anchor, edit })
  }

  // 「リアクションした人」の窓を閉じる。開いた「…」へ戻す（消えていたら、その行 → メッセージの枠の順）。
  function closeWho() {
    if (whoFor !== null) {
      pendingFocusRef.current = { kind: 'opener', id: whoFor.id, element: whoFor.dots }
      setWhoFor(null)
    }
  }
  // 画面の形が変わって、「…」とマウスの箱が入れ替わった：開いている絵文字の部品の置き場を、同じ行の新しいボタンへ付け直す（4.6）。
  useLayoutEffect(() => {
    if (picker === null || picker.edit || picker.anchor.isConnected) {
      return
    }
    const next = listRef.current?.querySelector<HTMLElement>(`[data-msg-id="${picker.messageId}"] :is([data-action="more"], [data-action="react"])`)
    if (next !== null && next !== undefined) {
      setPicker({ ...picker, anchor: next })
    }
  }, [dotsScreen, picker])
  const whoMessage = whoFor === null ? null : threadParent?.id === whoFor.id ? threadParent : (messages?.find((m) => m.id === whoFor.id) ?? null)

  // その行の、今の「…」のボタン（ない画面・行が消えた時は null）。
  const rowNow = (id: number) => listRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`) ?? parentRowOf(id)
  const dotsNow = (id: number) => rowNow(id)?.querySelector<HTMLElement>('.row-dots') ?? null
  // その行の、今の「本文をコピー」のボタン。「…」の画面に替わった時は「…」。消されたメッセージには、どちらもない。
  const copyNow = (id: number) => rowNow(id)?.querySelector<HTMLElement>('[data-action="copy"]') ?? dotsNow(id)

  // 「…」のメニューを開いている間に、「…」が消えた。行が残っていれば行へ、なければ、行が消えたときと同じ順で移す。
  function focusAfterMenu(id: number) {
    if (listRef.current?.isConnected !== true) {
      // 列ごと消えた（別の会話へ移った・スレッドを閉じた）。行き先は、残った画面が決める。
      return
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`) ?? parentRowOf(id)
    if (row !== null && row !== undefined) {
      focusAndReveal(row)
    } else {
      focusListOrNext()
    }
  }

  // 幅を狭めて、この列がスレッドの列の後ろに隠れたら、絵文字の部品を閉じる（画面設計書 4.12・Q-605）。
  // 部品は列の外（body の直下）に出ているので、残すと、見えていないメッセージに付けることになる。
  if (concealed && picker !== null) {
    setPicker(null)
  }

  // 部品で選んだ（emoji）・閉じた（emoji は null。reason は閉じた理由）。フォーカスの行き先は F-17「押したものが消えるとき」。
  function closePicker(emoji: string | null, reason: PickerCloseReason, stamp: EmojiStamp | null = null) {
    const current = picker
    if (current === null) {
      return
    }
    if (current.edit) {
      closeEditPicker(emoji, reason, stamp)
      return
    }
    if (reason === 'move') {
      // 画面ごと移った。開いたボタンへは戻さない。行き場がなくなったときだけ、行き先へ。
      armMoveRescue()
    }
    setPicker(null)
    const target = { kind: 'opener' as const, id: current.messageId, element: current.anchor }
    if (emoji !== null || reason === 'esc') {
      // 選んだ・Esc：開いたボタンへ戻す。
      pendingFocusRef.current = target
    } else if (reason === 'outside') {
      // 外を押した：押す操作が終わったあと、押した場所がフォーカスを取らなかった（どこにもない）ときだけ、
      // 画面を動かさずに戻す（部品が消えると、フォーカスが行き場をなくすため）。外の入力欄などを押したときは、そこを使う。
      // 開いたボタンが消えていたら（並びが空になった・操作の箱が閉じた）、opener の決まり（行 → メッセージの枠 → …）で移す。
      refocusAfterOutsidePress(() => {
        pendingFocusRef.current = { ...target, preventScroll: true }
        bumpFocus((n) => n + 1)
      })
    }
    // フォーカスが外へ出て閉じた（blur）ときは、移った先をそのまま使う。
    if (emoji === null || stamp === null) {
      return
    }
    const message = findShown(current.messageId)
    if (message === null || message.deleted) {
      return
    }
    // もう自分が付けている絵文字を選んだときも送る（付けたまま。サーバーは何も変えない。Q-142）。
    // 画面の形だけで止めると、取り消しの返事を待つ間に選んだ「付ける」を黙って捨てるため。
    void react(message, emoji, true, null, stamp)
  }

  // 編集の欄から開いた部品で選んだ・閉じた。行き先は編集の欄（F-13）。
  function closeEditPicker(emoji: string | null, reason: PickerCloseReason, stamp: EmojiStamp | null) {
    const opener = picker?.anchor ?? null
    setPicker(null)
    const input = editInputRef.current
    if (emoji === null || stamp === null) {
      if (reason === 'move') {
        // 画面ごと移った。行き場がなくなったときだけ、編集の欄へ。
        armEditRescue()
      } else if (reason === 'esc') {
        pendingFocusRef.current = { kind: 'editCaret', caret: null }
      } else if (reason === 'outside') {
        refocusAfterOutsidePress((byGesture) => {
          if (byGesture && opener?.isConnected === true) {
            // 指のスクロール・長押し：欄へ戻すと画面のキーボードが出るので、開いたボタンへ（Q-608）。
            opener.focus({ preventScroll: true })
            return
          }
          pendingFocusRef.current = { kind: 'editCaret', caret: null }
          bumpFocus((n) => n + 1)
        })
      }
      return
    }
    if (input === null) {
      return
    }
    // カーソルの位置に入れる。文を選んでいたら、その文と置き換える（会話の入力欄と同じ）。
    const body = input.value
    const { start, end } = insertRange(input)
    pendingFocusRef.current = { kind: 'editCaret', caret: start + emoji.length }
    if (changeEdit(body.slice(0, start) + emoji + body.slice(end))) {
      noteEmojiUsed(stamp, emoji)
    }
  }
  const armEditRescue = useFocusRescue(() => {
    if (editInputRef.current !== null) {
      focusNoScroll(editInputRef.current)
    } else {
      focusListOrNext()
    }
  })

  // 部品を開いている間に、入れ先がなくなった・書き換えられなくなった：
  //   リアクション … そのメッセージが消えた・一覧から外れた。
  //   編集の欄 … 編集が終わった・別のメッセージの編集に替わった・保存が始まった・行が一覧から外れた。
  // 出さないだけでなく「開いている」という覚えも捨てる（入れ先が戻っても、ひとりでに開き直さない）。
  // フォーカスが部品の中にあったら、部品が onVanish で知らせ、行が消えたときと同じ順
  // （メッセージの枠 → 入力欄 → 会話の名前）で移す（F-17「押したものが消えるとき」）。
  const editPickerGone =
    picker !== null &&
    picker.edit &&
    (edit === null || edit.messageId !== picker.messageId || editSaving || messages?.some((m) => m.id === picker.messageId && !m.deleted) !== true)
  const reactionPickerGone =
    picker !== null &&
    !picker.edit &&
    !(messages ?? []).some((m) => m.id === picker.messageId && !m.deleted) &&
    !(threadParent !== null && threadParent.id === picker.messageId && !threadParent.deleted)
  if (editPickerGone || reactionPickerGone) {
    setPicker(null)
  }
  // 部品が、選んだ・閉じたの知らせなしに消えた。
  function pickerVanished(gone: boolean) {
    if (!gone) {
      // 消えていなかった（StrictMode の付け直し）。
      if (rescueFocusRef.current === 'list') {
        rescueFocusRef.current = null
      }
      return
    }
    // 行き先がもう決まっている（もう一度押して閉じた・編集の文が知らせの枠へ移った）ときは、そちらに任せる。
    if (pendingFocusRef.current === null) {
      rescueFocusRef.current = 'list'
    }
  }

  // 「リアクションした人」の窓が、出す物がなくなって閉じた。下の処理より先に、行き先を入れる。
  useLayoutEffect(() => {
    if (whoLost !== null) {
      pendingFocusRef.current = { kind: 'opener', id: whoLost.id, element: whoLost.dots }
    }
  }, [whoLost])

  // 編集・削除のあとの、フォーカスの行き先。画面を書き換えた直後に移す。
  useLayoutEffect(() => {
    const target = pendingFocusRef.current
    if (target === null) {
      return
    }
    pendingFocusRef.current = null
    const list = listRef.current
    const item = (id: number | null) => (id === null ? null : list?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`))
    // 行き先の行もないとき（ほかで消されて 0 件になった、など）。メッセージの枠 → 入力欄 → 会話の名前の順。
    // 読むもののない枠（0 件・読み込み中など）は Tab の止まり場所でない（tabindex が -1）ので、そこへは移さない。そのときは入力欄へ。
    const focusFallback = () => {
      if (list !== null && list.tabIndex >= 0) {
        focusNoScroll(list)
      } else if (inputRef.current !== null) {
        focusNoScroll(inputRef.current)
      } else {
        // 入力欄もない（入っていないパブリック）。
        onFocusHeading()
      }
    }
    switch (target.kind) {
      case 'editInput': {
        const input = editInputRef.current
        if (input !== null) {
          focusNoScroll(input)
          // 欄だけでなく、編集している行ごと（名前の行も）見える所まで出す（K6。人が押した編集なので、保つしくみの reveal）。
          const row = input.closest<HTMLElement>('[data-msg-id]') ?? input
          keepViewRef.current?.reveal(row)
          // 文の最後にカーソルを置く。
          input.setSelectionRange(input.value.length, input.value.length)
        }
        break
      }
      case 'editCaret': {
        const input = editInputRef.current
        if (input === null) {
          focusFallback()
          break
        }
        focusNoScroll(input)
        if (target.caret !== null) {
          input.setSelectionRange(target.caret, target.caret)
        }
        break
      }
      case 'editButton':
      case 'deleteButton': {
        const li = item(target.id)
        const button = li?.querySelector<HTMLElement>(`[data-action="${target.kind === 'editButton' ? 'edit' : 'delete'}"], [data-action="more"]`)
        const found = button ?? li
        if (found !== null && found !== undefined) {
          focusAndReveal(found)
        } else {
          // 確かめの窓を開いている間・編集している間に、そのメッセージがほかで消された。
          focusFallback()
        }
        break
      }
      case 'message': {
        const li = item(target.id)
        if (li !== null && li !== undefined) {
          focusAndReveal(li)
        } else {
          // 消して 0 件になった。
          focusFallback()
        }
        break
      }
      case 'lost': {
        // 同じメッセージの枠が 2 つあるときは、今足した（一番あとの）枠へ。
        const notes = document.querySelectorAll<HTMLElement>(`[data-pane="${paneId}"][data-lost-id="${target.id}"]`)
        focusNoScroll(notes.item(notes.length - 1))
        break
      }
      case 'busyNote':
        focusNoScroll(document.querySelector<HTMLElement>(`[data-busy-note="${paneId}"]`))
        break
      case 'reaction': {
        // 返事を待つ間に、人がほかの場所へ移っていたら、取り上げない（同じ行の中の編集の欄・別のボタンでも）。
        // 動かすのは、押したボタンにまだいるか、どこにもない（押したボタンが消えた）ときだけ。
        const li = item(target.id) ?? parentRowOf(target.id)
        const active = document.activeElement
        if (active !== null && active !== document.body && active !== target.pressed) {
          break
        }
        const buttons = Array.from(li?.querySelectorAll<HTMLElement>('[data-reaction], [data-reaction-add]') ?? [])
        const same = buttons.find((b) => b.dataset.reaction === target.emoji)
        if (same !== undefined) {
          if (active !== same) {
            focusNoScroll(same)
          }
        } else if (buttons.length > 0) {
          // 自分が取り消して消えた。同じ場所（次のボタン）、なければ最後のボタン（「+」も含む）へ。
          focusNoScroll(buttons[target.index] ?? buttons[buttons.length - 1])
        } else if (li !== null && li !== undefined) {
          // 並びごと消えた。そのメッセージの枠へ。
          focusNoScroll(li)
        } else {
          focusFallback()
        }
        break
      }
      case 'opener': {
        // 外を押して閉じたときは、画面を動かさない（押した所から目を離させない）。
        const back = (el: HTMLElement) => {
          if (target.preventScroll === true) {
            el.focus({ preventScroll: true })
          } else {
            focusAndReveal(el)
          }
        }
        // 「…」から開いて、その「…」が作り直されていたら（画面の形が変わって戻った、など）、同じ行の今の「…」へ。
        const opener = target.element.isConnected ? target.element : target.element.matches('.row-dots') ? dotsNow(target.id) : null
        if (opener !== null) {
          back(opener)
        } else {
          // 開いたボタンが消えた（操作の箱が閉じた・メッセージが消えた）。そのメッセージの枠へ、なければ行が消えたときの順。
          const li = item(target.id) ?? parentRowOf(target.id)
          if (li !== null && li !== undefined) {
            back(li)
          } else {
            focusFallback()
          }
        }
        break
      }
    }
  })

  // フォーカスのあった一覧の中のもの（行の「スレッドで返信」「返信 〇〇 件」など）が、ほかの人の操作で行ごと消えた
  // （返信 0 件の親が消された、など）。行き場をなくしたら、上と同じ順（メッセージの枠 → 入力欄 → 会話の名前）で移す。
  // 自分の操作のあとの行き先（上の pendingFocus）が先に動くので、そちらで移したときは、ここは何もしない。
  const focusedInListRef = useRef<EventTarget | null>(null)

  // 「誰が付けたか」の札を、最後に使ったもの（マウス・キー）の分だけ出す見張り。
  useTipInput()
  // 親が消されて、消されていない返信が 0 件になった（送ったときに断られた、もふくむ）。新しい返信は書けない（スレッドの列。F-14）。
  const parentGone =
    threadMode &&
    state.status === 'ready' &&
    (parentRejected || (threadParent !== null && isGoneParent(threadParent)))
  // 会話がもう開けない（見つからない・削除された）。入力欄も「参加する」も出さない。
  const gone = state.status === 'notFound' || state.status === 'messageGone' || state.status === 'deleted'
  // 入力欄（と「参加する」）を出すか。スレッドの親が消えて返信もないときは、もう書けないので出さない（F-14）。
  const canWrite = !gone && !parentGone
  // 入力欄が出ているか（「参加する」「この人はワークスペースにいません」の画面では出ない）。
  const hasField = canWrite && joined && !dmPartnerGone
  // 薄いメッセージに「本文をコピー」を出すか：読めないと断られた（Q-693）か、断られたのに戻す入力欄がない。
  const canCopyOutbox =
    outbox !== null && outbox.status === 'failed' && outbox.body !== '' && (outbox.unreadable === true || (outbox.refused !== undefined && !hasField))
  // 戻せるようになった・「入力欄に戻す」が出ていない間は、戻せない理由を消す（また戻せなくなっても、押すまで出さない）。
  if (restoreBlocked && (restorable || !hasField || outbox?.refused === undefined)) {
    setRestoreBlocked(false)
  }

  // そのメッセージが、まだ画面にあるか。
  const alive = (id: number) => {
    const m = threadParent !== null && threadParent.id === id ? threadParent : messages?.find((one) => one.id === id)
    // スレッドの親は、返信が 1 つもなくなると、消えたのに一覧の外（threadParent）に残る。返信を断られて分かった時も同じ。
    return m !== undefined && !m.deleted && !(parentRejected && threadParent?.id === id)
  }
  // 「リアクションした人」の窓に出す物がなくなった：行が消えた・リアクションが 0 件になった・一覧ごと読めなくなった（返信先が見つからない、など）。
  // 窓を閉じ、フォーカスの行き先（whoLost）を、下の pendingFocus の処理に渡す（描いている間は、ref を書きかえられないため）。
  if (whoFor !== null && (messages === null || !alive(whoFor.id) || whoMessage?.reactions.length === 0)) {
    setWhoLost(whoFor)
    setWhoFor(null)
  }
  // 「本文をコピー」を押した（A-11・Q-408）。コピーするのは、書いたとおりの本文（押した時点の画面の本文）。
  // できた時は、押した物（箱のボタン・「…」・薄いメッセージのボタン）のそばに、小さい札を重ねる（lib/copyNote.ts。Q-1048）。
  async function copyBody(text: string, findPressed: () => HTMLElement | null) {
    const copied = beginCopyNote()
    const op = beginCopy()
    // クリップボードの仕組みがないブラウザ（http の画面など）も、断られたときと同じ扱い。
    let ok = false
    if (navigator.clipboard !== undefined) {
      try {
        await navigator.clipboard.writeText(text)
        ok = true
      } catch {
        ok = false
      }
    }
    if (!ok) {
      // 別の会話へ移ったあとなら出さない（どの文のことか分からないため）。ほかの所を押しただけなら、失敗なので知らせる。
      if (aliveRef.current) {
        op.fail()
      }
      return
    }
    op.ok()
    copied('本文をコピーしました。', findPressed)
  }
  // 一覧の外を押した（何もない所を押してフォーカスが body に落ちた、もふくむ）ら、覚えを捨てる。
  // 捨てないと、そのあとで行が消えたときに、人が一覧を離れたのに、フォーカスを一覧へ取り戻してしまう。
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || listRef.current?.contains(e.target) !== true) {
        focusedInListRef.current = null
      }
    }
    // 外を押して閉じる処理ではない：一覧の外を押したら、フォーカスの覚えを捨てるだけ（閉じる部品はない）
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [])
  useLayoutEffect(() => {
    const was = focusedInListRef.current
    if (!(was instanceof Node) || was.isConnected) {
      return
    }
    focusedInListRef.current = null
    const active = document.activeElement
    if (active !== null && active !== document.body) {
      return
    }
    const list = listRef.current
    if (list !== null && list.tabIndex >= 0) {
      focusNoScroll(list)
    } else if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
    } else {
      onFocusHeading()
    }
  })

  // ---- スクロール ----

  // 枠が隠れている間に決まった、移った先へのフォーカスの移し（枠が出た時に動かす。Q-517）。
  const jumpFocusLaterRef = useRef<(() => void) | null>(null)
  // 保つしくみを作る（K5）。枠と中身の箱はこの画面の間ずっとあるので、mount の 1 回だけ作り、片づけで外す
  // （StrictMode の 2 回目の mount でも、前のものを捨てて作り直すので、タイマー・聞き手を二重にしない＝N11）。
  useLayoutEffect(() => {
    const frame = listRef.current
    const body = scrollBodyRef.current
    if (frame === null || body === null) {
      return
    }
    const kv = createKeepView({
      frame,
      body,
      now: () => performance.now(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (id) => window.clearTimeout(id),
      // 途中を出しているか（コミットした一覧の状態から）。
      isMiddle: () => {
        const s = stateRef.current
        return s.status === 'ready' && s.hasNewer
      },
      hasRow: (id) => {
        const s = stateRef.current
        if (s.status !== 'ready') {
          return 'not-ready'
        }
        return s.messages.some((m) => m.id === id) ? 'ready-has' : 'ready-none'
      },
      rowEl: (id) => frame.querySelector<HTMLElement>(`[data-msg-id="${id}"]`),
      onVersion: () => setViewVersion((n) => n + 1),
      // 隠れていた枠が出た：既読を確かめ直す（K3）。
      // すぐには確かめない：スレッドを閉じて出た時は、このすぐあとに、押したボタンの所まで枠が動く（focusAndReveal）。
      // 動く前の位置（一番下）で決めると、まだ見えていない新着まで既読になる（Q-518・Q-700）。位置が決まったあとに確かめる。
      onShown: () => {
        queueMicrotask(() => checkReadRef.current())
        // 隠れている間に移った先が決まっていたら、出た今、そこへフォーカスを移す（Q-517）。
        const later = jumpFocusLaterRef.current
        jumpFocusLaterRef.current = null
        later?.()
      },
      onHidden: (hidden) => setFrameHidden(hidden),
      onLow: (low) => setFrameLow(low),
    })
    keepViewRef.current = kv
    // 人の入力は枠の要素で受ける（本流とスレッドの列で別々。touchmove は動きを止めないよう passive）。
    const onInput = (e: Event) => kv.onInput(e)
    const kinds = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'pointermove', 'keydown'] as const
    for (const k of kinds) {
      // 外を押して閉じる処理ではない：人がスクロールを始めた入力を数えるだけ（閉じる部品はない。K5 の動きの見分け）
      frame.addEventListener(k, onInput, { passive: true })
    }
    // 大きさの変化（枠・中身の箱・行）。行は描き直しのたびに足す（同じ要素をもう一度 observe しても 1 つのまま）。
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        kv.settle()
        // 知らせの枠に隠れていた一番新しいメッセージが、中身や入力欄の大きさが変わって見えるようになった時も、既読を確かめる（Q-1031）。
        if (frameBox() !== null) {
          checkReadRef.current()
        }
      })
      ro.observe(frame)
      ro.observe(body)
    }
    resizeObserverRef.current = ro
    return () => {
      kv.dispose()
      for (const k of kinds) {
        frame.removeEventListener(k, onInput)
      }
      ro?.disconnect()
      resizeObserverRef.current = null
      keepViewRef.current = null
    }
    // 枠はこの画面の間ずっと同じ要素。stateRef・checkReadRef は ref なので、作り直す必要はない。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const resizeObserverRef = useRef<ResizeObserver | null>(null)

  // ---- 隠す間と cut（K10） ----
  // 隠す間：保つしくみが「覚えている」・一覧が ready で途中を出していない（コミットした状態で見る。fixlist 1）・頼みがない。
  // 頼みのうち {row} は、移る先の行がまだ描かれていない間だけ隠さない（描いて出せるように）。{bottom} は隠したまま（fixlist 4）。
  function hiding(): boolean {
    const kv = keepViewRef.current
    if (kv === null || state.status !== 'ready' || state.hasNewer || kv.following()) {
      return false
    }
    const p = kv.pending()
    if (p !== null && p.kind === 'row') {
      return listRef.current?.querySelector(`[data-msg-id="${p.id}"]`) != null
    }
    return true
  }

  // cut を決める 1 か所（N20）。描き直しのあとの layout effect の先頭で呼ぶ。描き直しを頼んだら真を返す
  // （そのときは、この回の settle・未読の線・既読は次の描き直しに任せる。fixlist 3）。
  function syncCut(): boolean {
    const list = state.status === 'ready' ? state.messages : []
    const now = hiding()
    const gen = flags.listGen
    const cut = cutRef.current
    let next = cut
    if (!now) {
      // 隠す間でない：全部描く。
      next = null
    } else if (!prevHidingRef.current || cut === null) {
      // 隠す間に入った：この描き直しで全部描いたので、今の最後の行までを描く行にする。
      next = maxSeq(list)
    } else if (gen !== prevListGenRef.current) {
      // 隠す間に一覧を丸ごと入れかえた：新しい一覧は全部描く（N34）。
      next = maxSeq(list)
    } else if (hidesOwn(list, cut, user.id)) {
      // 隠している後ろに自分の行が来た：隠すのをやめて全部描く（Q-488。自分の文が見えないのは、黙って消えるのと同じ）。
      next = maxSeq(list)
    }
    prevHidingRef.current = now
    prevListGenRef.current = gen
    cutRef.current = next
    const quiet = now && keepViewRef.current?.pending()?.kind === 'bottom'
    if (quiet !== quietCut) {
      setQuietCut(quiet)
    }
    if (next !== cutState) {
      setCut(next)
      return true
    }
    return false
  }

  // 新着の線を決める（Q-463・K3b）：候補より後ろの、ほかの人の行が描かれていれば、その時の本当の位置で決める。
  // 見ていなければ線を引いて候補を消す。見ていれば引かず、候補は残す（このあとの既読の確かめで読んだ所が進めば、次に呼ばれた時に
  // 「もう読み終えた」で消える。既読を送る前に見なくなった〔フォーカスが外れた等〕なら、その時に呼ばれて線を引く。Q-463）。
  // 描かれていない（K10 で隠している）間は、候補を持ち越す。候補のあとに読んだ分は、線の場所から外す（読んだ所の後に引く）。
  function decideUnreadLine() {
    const cand = lineCandRef.current
    if (cand === null || state.status !== 'ready') {
      return
    }
    const base = Math.max(cand, readUpToRef.current)
    const drawnUpTo = drawnCutRef.current ?? Infinity
    const drawnNew = state.messages.some((m) => m.seq > base && m.seq <= drawnUpTo && m.userId !== user.id && !m.deleted)
    if (!drawnNew) {
      // 読んだ所より後ろに、ほかの人の描いた行がない：隠しているなら持ち越す。もう読み終えていれば候補を消す。
      if (!state.messages.some((m) => m.seq > base && m.userId !== user.id && !m.deleted)) {
        lineCandRef.current = null
      }
      return
    }
    if (!isWatching()) {
      lineCandRef.current = null
      setUnreadLineAfter((prev) => prev ?? base)
    }
  }

  // 描き直したあと：新しい行も大きさを見張り、見ている物を保つ（一覧・薄いメッセージ・途中の印・頼み・隠れる/出る〔concealed〕が変わったとき。fixlist 11）。
  // 行は見えるかを計らずに全部見張る（行が多いと、描き直しのたびに全部の箱を計ることになるため）。
  useLayoutEffect(() => {
    // この描き直しで画面に出した cut（state の値）を、描き終えた cut として覚える（Q-518）。
    drawnCutRef.current = cutState
    if (syncCut()) {
      return
    }
    const body = scrollBodyRef.current
    const ro = resizeObserverRef.current
    if (body !== null && ro !== null) {
      for (const row of rowCandidates(body)) {
        ro.observe(row)
      }
    }
    keepViewRef.current?.settle()
    // 保つしくみが位置を決めたあとに、新着の線を決める（K5 → K3b の順。既読〔K3〕は、このあとの useEffect）。
    decideUnreadLine()
    // 描く関数（hiding・syncCut・decideUnreadLine）は描くたびに作り直すので、依存には入れない（中で読む値は、ここに並べたものから決まる）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, shownOutbox, viewVersion, concealed, cutState])

  function handleScroll() {
    const list = listRef.current
    if (list === null) {
      return
    }
    keepViewRef.current?.onScroll()
    // 一番下の近くまで来たら、既読にする（Q-152）。
    checkRead()
    // 既読にならないまま一番下から離れた新着には、ここで線を引く（描き直しを待たない。候補が残っている時だけ。Q-463）。
    decideUnreadLine()
    // 一番上の近くまで来たら、古い分を読む。失敗したあとは、ボタンで試してもらう（スクロールのたびに聞き続けない）。
    // 新しい分は、スクロールでは読まない（li.msg-newer のボタンを押した時だけ。Q-485）。
    const current = stateRef.current
    if (fromTop(list) < LOAD_NEAR_PX && current.status === 'ready' && current.hasOlder && current.older === 'idle') {
      void loadOlder()
    }
  }

  // ---- 移った先を見せる（F-19「出し方」「返事に入っていない」） ----
  // 3 秒たった出し直しの合図。これと今の合図が同じなら、もう目立たせない。
  const [highlightDoneNonce, setHighlightDoneNonce] = useState(0)
  const missingRef = useRef<HTMLParagraphElement>(null)
  const jumpNonce = jumpView?.nonce ?? 0
  // 移った先の行（見つからないときは、その場所の次の行）を真ん中あたりに出す頼みを、保つしくみに出す（K6）。
  // 次の行もない（一番新しいところより先・0 件）ときは一番下へ。移った先は枠の外から人が押したもの（press）。
  // 出したあとは、その行そのものを覚えて保つ（画像があとから読めて高さが変わっても、移った先は動かない＝N3）。
  const showJumpTarget = useCallback(() => {
    const list = listRef.current
    const view = jumpView
    const kv = keepViewRef.current
    if (list === null || view === null || kv === null) {
      return null
    }
    const current = stateRef.current
    const seq = flags.jumpSeq ?? initialJump
    let id = view.targetId
    if (id === null && current.status === 'ready' && seq !== null) {
      id = current.messages.find((m) => m.seq > seq)?.id ?? null
    }
    if (id === null) {
      kv.followBottom('press')
      return null
    }
    kv.keepRow(id, 'center', 'press')
    return list.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
  }, [jumpView, initialJump, flags, stateRef])
  const listReady = state.status === 'ready'
  useLayoutEffect(() => {
    if (jumpNonce === 0 || !listReady) {
      return
    }
    const row = showJumpTarget()
    const missing = jumpView?.missing === true
    const rowId = row?.dataset.msgId ?? null
    const move = () => {
      if (!mayTakeFocus()) {
        // 待つ間に、人が入力欄・別の所へ移った。見せるだけで、フォーカスは動かさない。
        return
      }
      if (missing) {
        missingRef.current?.focus({ preventScroll: true })
      } else if (rowId !== null) {
        // 描き直しで行の部品が替わっていてもよいように、その時に探す。
        listRef.current?.querySelector<HTMLElement>(`[data-msg-id="${rowId}"]`)?.focus({ preventScroll: true })
      }
    }
    const list = listRef.current
    if (list !== null && list.clientHeight === 0) {
      // 枠が隠れている（スレッドだけを出している間など）：見えない所へフォーカスを入れない。
      // 枠が出た時に、移った先へ移す（Q-517。見えない所でキーボードの操作が進まないため）。
      jumpFocusLaterRef.current = move
      return
    }
    jumpFocusLaterRef.current = null
    move()
    // 状態が ready に変わったとき・出し直しの合図が変わったときだけ動かす（行の中身が変わるたびには動かさない）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpNonce, listReady])
  // 目立たせている行（3 秒）。移った先が見つからない・最新を読み直した（jumpView が null）・3 秒たったら、なし。
  const highlightId = jumpView !== null && jumpNonce !== highlightDoneNonce ? jumpView.targetId : null
  // 3 秒たったら外す。別の所へ移った・画面を離れたら、タイマーごと止める（あとで別の行が光らないように）。
  useEffect(() => {
    if (jumpNonce === 0) {
      return
    }
    const timer = setTimeout(() => setHighlightDoneNonce(jumpNonce), JUMP_HIGHLIGHT_MS)
    return () => clearTimeout(timer)
  }, [jumpNonce])
  // スレッドだけを出している間に隠れていた本流が出た時・画像があとから読めた時は、保つしくみが ResizeObserver で受けて保つ
  // （隠れている間は手順 1 で待ち、出たら覚えていた部品へ戻す＝N35）。
  // 見つからないの文を「閉じる」。フォーカスはメッセージの枠へ（F-19・Q-241）。
  function closeMissing() {
    setJumpView((prev) => (prev === null ? prev : { ...prev, missing: false }))
    // 0 件の会話では、枠が Tab の止まり場所でない。入力欄（なければ会話の名前）へ。返信が 0 件のスレッドは、親の文があるので枠へ。
    focusListOrNext()
  }

  // ---- 既読にする（F-41「既読になるとき」。Q-152・Q-153） ----
  // 本流の列で、見ている（isWatching）ときに、出し終えた番号（2 つの読み込みの小さいほう）までを既読にする。
  // 同じ番号を何度呼んでもよい（送るかどうかは useUnread の markRead が決める）。
  // 入っていない会話でも送る（サーバーは何もせず 204 を返す。Q-162。のぞいている間に参加したときも、そのまま既読にできるように）。
  function checkRead() {
    if (parentId !== null || stateRef.current.status !== 'ready' || !isWatching()) {
      return
    }
    // 既読にするのは描いた行まで（隠している新着は、描いて見えるまで既読にしない。ほかの端末の未読を消さないため。N30）。
    const drawnUpTo = drawnCutRef.current ?? Infinity
    const seq = Math.min(seenAfterRef.current, seenChangesRef.current, drawnUpTo)
    if (seq <= 0) {
      return
    }
    readUpToRef.current = Math.max(readUpToRef.current, seq)
    markRead(workspaceId, conversationId, seq)
  }
  useLayoutEffect(() => {
    checkReadRef.current = checkRead
    decideLineRef.current = decideUnreadLine
  })
  // 一覧が出た・出し終えた番号が進んだ・送れなかった既読をもう一度送ってよくなったときに、確かめる。
  // 画面を書き換えて、保つしくみが位置を決めたあと（上の useLayoutEffect のあと）に動く。
  // 見ているかは、今の本当の位置で決める（isWatching。隠れた列は clientHeight が 0 なので見ていない）。
  // 隠れていた列が出たときは、保つしくみの「出た」からも確かめる（onShown）。
  // 隠していた行を描いた（cut が変わった）ときも確かめる（描いた行まで既読にする＝N30）。
  useEffect(() => {
    checkReadRef.current()
  }, [state, seenVersion, retryTick, concealed, flags, cutState])
  // タブに戻った・窓にフォーカスが戻ったときにも、確かめる（見ていない間に届いた分を、戻ったときに既読にする）。
  useEffect(() => {
    if (parentId !== null) {
      return
    }
    // 見なくなった時（フォーカスが外れた・タブが隠れた）は、既読にならなかった新着に線を引く（候補が残っている時だけ。Q-463）。
    const onChange = () => {
      checkReadRef.current()
      decideLineRef.current()
    }
    window.addEventListener('focus', onChange)
    window.addEventListener('blur', onChange)
    document.addEventListener('visibilitychange', onChange)
    return () => {
      window.removeEventListener('focus', onChange)
      window.removeEventListener('blur', onChange)
      document.removeEventListener('visibilitychange', onChange)
    }
  }, [parentId])

  // ---- スレッドの列の親（F-14） ----
  // スレッドの列が開いたら、返信の入力欄へ。入力欄がない（入っていないパブリック）ときは、列の見出しへ（F-14「押したものが消えるとき」）。
  // 読み込みのあとで入力欄が消えた（親が消えていた・見つからない）ときは、上の「押したものが消えるとき」の見張りが見出しへ移す。
  const openedRef = useRef(false)
  useEffect(() => {
    if (parentId === null || openedRef.current) {
      return
    }
    openedRef.current = true
    if (initialJump !== null) {
      // 検索の結果から返信へ移った（thread_at）。フォーカスは、読めたあとに、その返信の行へ移す（Q-243）。
      return
    }
    if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
    } else {
      onFocusHeading()
    }
  }, [parentId, onFocusHeading, initialJump])
  // thread_at で開いたのに、移った先を見せない形で読み込みが終わった（読めなかった・見つからない・親が消され返信もない）。
  // 後回しにしたフォーカスを、ふつうに開いたときと同じ所（入力欄。なければスレッドの見出し）へ移す（どこにもない、にしない）。
  const threadFocusPendingRef = useRef(parentId !== null && initialJump !== null)
  useEffect(() => {
    if (!threadFocusPendingRef.current || state.status === 'loading') {
      return
    }
    threadFocusPendingRef.current = false
    if (state.status === 'ready' && jumpView !== null) {
      // 移った先（その返信の行・見つからないの文）へは、上の「移った先を見せる」が移す。
      return
    }
    if (!mayTakeFocus()) {
      return
    }
    if (inputRef.current !== null) {
      focusNoScroll(inputRef.current)
    } else {
      onFocusHeading()
    }
  }, [state.status, jumpView, onFocusHeading, mayTakeFocus])

  // 「ここから未読」の線を前に引くメッセージ（Q-159）：線の番号より後の、ほかの人の、消されていない最初のメッセージ。
  const hasOlderNow = state.status === 'ready' && state.hasOlder
  const unreadLineBefore = useMemo(() => {
    if (parentId !== null || unreadLineAfter === null || shownMessages === null) {
      return null
    }
    const index = shownMessages.findIndex((m) => m.seq > unreadLineAfter && m.userId !== user.id && !m.deleted)
    if (index < 0) {
      return null
    }
    // 読み込んだ一番古いメッセージが、もう「どこまで読んだか」より新しく、さらに古い分がまだあるときは、
    // 本当の最初の未読がもっと上にあるかもしれない。まちがった場所に引かず、古い分を読んで最初の未読が出てきたら、
    // そこに引く（Q-159。未読が 50 件以上あるとき・途中を出しているとき）。一番古い行が自分の発言・消されたものでも同じ
    // （その行は線の候補にならないので、候補の位置だけで見ると、本当の最初の未読より下に引いてしまう。F-19）。
    if (hasOlderNow && shownMessages[0].seq > unreadLineAfter) {
      return null
    }
    return shownMessages[index].id
  }, [parentId, unreadLineAfter, shownMessages, user.id, hasOlderNow])
  const rows = useMemo(
    () => (shownMessages === null ? [] : toRows(shownMessages, unreadLineBefore)),
    [shownMessages, unreadLineBefore],
  )

  // 薄いメッセージ（送っている・送れなかった）。一覧の一番下に出す。
  // 読み込み中（仮の行の下）・読めなかった・読めた、のどの形でも、同じ名前（key）の一覧と行にして、
  // 形が変わっても作り直さない（「もう一度送る」にあるフォーカスを、読み込みが終わったときに失わないため）。
  // 送れなかった理由。断られた理由は、出ているボタンだけを指す文に置きかえる（lib/sendReasons.ts の表）。
  const thinReason =
    shownOutbox?.refused?.reason !== undefined ? reasonUnderThin(shownOutbox.refused.reason, hasField) : (shownOutbox?.error ?? null)
  // 一覧の一番下に出すもの：送っている・送れなかったメッセージか、「届いたあとに削除されました」の理由（両方が残ることはない。
  // 次に送ると、理由は消える）。
  const outboxItem =
    shownOutbox === null ? (
      sentDeleted ? (
        <li key="sent-deleted" className="msg-sent-deleted" ref={sentDeletedRef}>
          <p role="alert" className="field-error">
            {SENT_THEN_DELETED_MESSAGE}
          </p>
          <button type="button" className="secondary" onClick={closeSentDeleted}>
            閉じる
          </button>
        </li>
      ) : null
    ) : (
      <li
        key="outbox"
        className="msg msg-head msg-pending"
        // 送れると、同じ合言葉の本物の行に替わる。見ている所を保つしくみ（keepView）が、2 つを結びつけるのに使う（L-116）。
        data-client-key={shownOutbox.clientKey}
        aria-label={shownOutbox.status === 'sending' ? '送信中のメッセージ' : '送れなかったメッセージ'}
      >
        <div className="msg-row">
          <PersonAvatar userId={user.id} displayName={user.displayName} loginId={user.loginId} size={36} />
          <div className="msg-content">
            <p className="msg-meta">
              <strong className="msg-name">{nameOf(user.id, user.displayName)}</strong>
            </p>
            <MessageBody body={shownOutbox.body} className="msg-body-pending" />
            {/* 添付の見本も、薄いメッセージと一緒に出す（F-16「送っている間・送れなかったとき」）。 */}
            <div className="msg-body-pending">
              <MessageAttachments attachments={shownOutbox.attachments ?? []} />
            </div>
            {shownOutbox.status === 'sending' ? (
              <p role="status" className="msg-pending-note">
                送っています…
              </p>
            ) : (
              // ボタンには、役ごとに別の key と data-press を付ける。同じ場所のボタンの役が替わった時に、続けて押した 2 回目を、
              // 入口の見張り（lib/repeatPress.ts）が「同じボタン」と見ないように。
              <div className="msg-failed" ref={failedBoxRef}>
                <p role="alert" className="field-error">
                  送れませんでした
                </p>
                {thinReason !== null && (
                  <p role="alert" className="field-error msg-failed-reason">
                    {thinReason}
                  </p>
                )}
                {restoreBlocked && (
                  <p role="alert" className="field-error msg-failed-reason">
                    添付が 10 個をこえるので戻せません。入力欄の添付を減らしてから、もう一度押してください。
                  </p>
                )}
                {shownOutbox.refused?.canResend !== false && (
                  <button key="resend" data-press="resend" type="button" className="secondary" onClick={resend} aria-disabled={loggingOut || undefined}>
                    もう一度送る
                  </button>
                )}
                {/* 届いたか分からない文には出さない（届いていた文を戻して送ると、2 つになる）。 */}
                {shownOutbox.refused !== undefined && hasField && (
                  <button
                    key="return"
                    ref={returnButtonRef}
                    data-press="return"
                    type="button"
                    className="secondary"
                    onClick={returnToField}
                    aria-disabled={loggingOut || undefined}
                  >
                    入力欄に戻す
                  </button>
                )}
                {/* 「取り消す」の前に、文を写せるようにする（「読めない」は、何度押しても続くことがある。Q-693。断られた文は、入力欄がない間）。 */}
                {canCopyOutbox && (
                  <button
                    key="copy"
                    ref={copyButtonRef}
                    data-press="copy"
                    type="button"
                    className="secondary"
                    onClick={(e) => {
                      const button = e.currentTarget
                      void copyBody(shownOutbox.body, () => (button.isConnected ? button : null))
                    }}
                  >
                    本文をコピー
                  </button>
                )}
                <button key="cancel" data-press="cancel" type="button" className="secondary" onClick={cancelOutbox}>
                  取り消す
                </button>
              </div>
            )}
          </div>
        </div>
      </li>
    )

  // 一覧の読み上げの名前。本流とスレッドの列が並ぶので、名前を分ける（同じ名前が 2 つあると、読み上げで区別できない）。
  const listLabel = threadMode ? '返信の一覧' : 'メッセージの一覧'

  // 本流のメッセージの下の「返信 〇〇 件」と「最後の返信 〇〇」（F-14「見え方」）。消されていない返信があるときだけ。
  // 最後の返信の時刻は <time> にしない（メッセージの時刻と取り違えないため。書いた時刻は、名前の横の <time> だけ）。
  const replySummary = (message: Message) =>
    threadMode || message.replyCount === 0 ? null : (
      <div className="msg-replies">
        <button
          type="button"
          className="msg-replies-button"
          data-action="replies"
          onClick={() => onOpenThread?.(message.id, 'replies')}
        >
          返信 {message.replyCount} 件
        </button>
        {message.lastReplyAt !== null && (
          <span className="msg-last-reply">最後の返信 {formatLastReply(message.lastReplyAt)}</span>
        )}
      </div>
    )

  // メッセージの下のリアクションの並び（F-17）。canAdd は「+」を出すか。
  const reactionBar = (message: Message, canAdd: boolean) => (
      <ReactionBar
        reactions={message.reactions}
        pending={reactPending[message.id] ?? NO_EMOJI}
        canAdd={canAdd}
        pickerOpen={picker !== null && picker.messageId === message.id && picker.anchor.dataset.reactionAdd !== undefined}
        onToggle={(emoji, add, button) => void react(message, emoji, add, button, takeEmojiStamp(user.id))}
        onOpenPicker={(button) => openPicker(message.id, button)}
      />
  )
  // 返事を待っているが、並びにまだない絵文字（部品から選んで初めて付ける時）。結び付けるボタンがないので、列に 1 つの見えない文で知らせる（K8）。
  const newReactionsWaiting = Object.entries(reactPending).flatMap(([id, pending]) => {
    const message = messages?.find((m) => m.id === Number(id)) ?? (threadParent?.id === Number(id) ? threadParent : null)
    const shown = message?.reactions ?? []
    return pending.filter((emoji) => !shown.some((r) => r.emoji === emoji))
  })

  // そのメッセージに、自分ができる操作（S-05「メッセージの操作」）。マウスの箱と「…」のメニューの両方が使う。
  const allowed = (message: Message) => {
    const mine = message.userId === user.id
    const editingThis = edit !== null && edit.messageId === message.id
    const tombstone = isTombstone(message)
    return {
      // リアクションを付けられるのは、会話に入っている人（F-17。消されたメッセージには付けられない）。
      canReact: joined && !tombstone,
      // 「スレッドで返信」は、本流のメッセージにだけ、会話に入っている人に出す。
      canThread: !threadMode && joined && onOpenThread !== undefined,
      // 本文をコピーは、本文を見られる人全員に出す。本文が空（添付だけ）・消されたメッセージには出さない（A-11・Q-408）。
      canCopy: !tombstone && message.body !== '',
      // 編集は書いた本人だけ。削除は本人と、チャンネルのオーナー（A-01）。編集中のメッセージには出さない。
      canEdit: mine && !editingThis && !tombstone,
      canDelete: (mine || canDeleteOthers) && !editingThis && !tombstone,
    }
  }

  // 「…」のメニューの中身。押した時の一覧ではなく、今の一覧から作る（開いている間に消された・編集されたら、変わる）。
  const menuActionsOf = (id: number): RowAction[] => {
    if (!dotsScreen) {
      return []
    }
    // スレッドの列の親は、メッセージの操作を出さない（Q-119）。見るだけの「リアクションした人」だけ。
    const isParent = threadParent !== null && threadParent.id === id
    const message = isParent ? threadParent : (messages?.find((m) => m.id === id) ?? null)
    if (message === null || (isParent && (message.deleted || parentRejected))) {
      return []
    }
    const can = allowed(message)
    const list: (RowAction | false)[] = [
      !isParent && can.canReact && { key: 'react', label: 'リアクションを付ける' },
      !isTombstone(message) && message.reactions.length > 0 && { key: 'who', label: 'リアクションした人' },
      !isParent && can.canThread && { key: 'thread', label: 'スレッドで返信' },
      !isParent && can.canCopy && { key: 'copy', label: '本文をコピー' },
      !isParent && can.canEdit && { key: 'edit', label: '編集' },
      !isParent && can.canDelete && { key: 'delete', label: '削除' },
    ]
    return list.filter((a) => a !== false)
  }
  // メニューで選んだ操作を動かす。使うのは、いつも今のメッセージ（開いたあとに編集されていたら、新しい本文）。
  const chooseAction = (id: number, key: RowAction['key'], dots: HTMLElement) => {
    const message = messages?.find((m) => m.id === id)
    if (key === 'who') {
      // スレッドの列の親でも選べる（親は一覧の外にある）。
      setWhoFor({ id, dots })
    } else if (key === 'react') {
      openPicker(id, dots)
    } else if (key === 'thread') {
      onOpenThread?.(id, 'thread')
    } else if (key === 'delete') {
      openDelete(id)
    } else if (message !== undefined) {
      if (key === 'copy') {
        void copyBody(message.body, () => dotsNow(id))
      } else {
        startEdit(message)
      }
    }
  }
  const dotsOf = (message: Message) =>
    dotsScreen && menuActionsOf(message.id).length > 0 ? (
      <RowDots handle={rowMenu} messageId={message.id} name={nameOf(message.userId, message.userDisplayName)} />
    ) : null

  // スレッドの列の一番上の、親のメッセージ（F-14「スレッドの列の親」）。操作は出さない（Q-119）。指の画面の「…」は、見るだけの「リアクションした人」のため。
  // リアクションのボタンは押せるが、「+」は出さない（Q-149）。
  let parentBlock = null
  if (threadMode && state.status === 'ready' && threadParent !== null) {
    let inner
    if (parentGone) {
      // 消されて、返信も残っていない。新しい返信は書けない（入力欄は出さない）。
      inner = <p className="msg-deleted">このメッセージは削除されました。</p>
    } else if (threadParent.deleted) {
      // 消されたが、返信が残っている。スレッドの会話は続けられる（Q-116）。
      inner = <p className="msg-deleted">このメッセージは削除されました</p>
    } else {
      inner = (
        <div className="msg-row">
          <PersonAvatar
            userId={threadParent.userId}
            displayName={threadParent.userDisplayName}
            loginId={threadParent.userLoginId}
            size={36}
          />
          <div className="msg-content">
            <p className="msg-meta">
              <strong className="msg-name">{nameOf(threadParent.userId, threadParent.userDisplayName)}</strong>
              <time dateTime={threadParent.createdAt}>{formatTime(threadParent.createdAt)}</time>
              {threadParent.editedAt !== null && <span className="msg-edited">（編集済み）</span>}
            </p>
            <MessageBody
              body={threadParent.body}
              mentions={threadParent.mentions}
              mentionsChannel={threadParent.mentionsChannel}
            />
            <MessageAttachments attachments={threadParent.attachments} />
            {reactionBar(threadParent, false)}
          </div>
          {dotsOf(threadParent)}
        </div>
      )
    }
    parentBlock = (
      <>
        {/* tabIndex -1：リアクションの並びが消えたときの、フォーカスの行き先（F-17「押したものが消えるとき」）。 */}
        <div
          className={
            !parentGone && mentionsMe(threadParent, user.id, joined) ? 'msg-thread-parent msg-mention-me' : 'msg-thread-parent'
          }
          ref={parentBlockRef}
          data-parent-msg-id={threadParent.id}
          tabIndex={-1}
        >
          {inner}
        </div>
        {/* 返信が 1 つ以上あるときは、親の下に区切りの線と「返信 〇〇 件」。 */}
        {!parentGone && threadParent.replyCount > 0 && (
          <div role="separator" className="msg-thread-count">
            返信 {threadParent.replyCount} 件
          </div>
        )}
      </>
    )
  }

  // 古い分を読むボタンは、読み込み中・失敗のあとも、同じ 1 つのボタンのまま名前だけ変える。
  // 別のボタンに置き換えると、押した人のフォーカスが消える。
  // 読み込み中は、disabled ではなく aria-disabled にする（disabled にすると、フォーカスが外れるブラウザがある）。
  // 2 回押しは、loadOlder の中で止めている。
  const olderBox =
    state.status === 'ready' && state.hasOlder ? (
      <div className="msg-older" ref={olderBoxRef}>
        <button
          type="button"
          className="secondary"
          onClick={() => void loadOlder()}
          aria-disabled={state.older === 'loading' ? true : undefined}
        >
          <SteadyText
            now={state.older === 'loading' ? '読み込んでいます…' : state.older === 'error' ? 'もう一度試す' : 'さらに古いメッセージを読み込む'}
            all={['さらに古いメッセージを読み込む', '読み込んでいます…', 'もう一度試す']}
          />
        </button>
      </div>
    ) : null

  // 新しい分を読むボタン（途中を出している間。F-19）。古い分のボタンと同じく、読み込み中・失敗のあとも
  // 同じ 1 つのボタンのまま名前だけ変える。薄いメッセージより上（一覧の中、薄いメッセージのすぐ前）に出す。
  const newerBox =
    state.status === 'ready' && state.hasNewer ? (
      <li className="msg-newer" ref={newerBoxRef}>
        <button
          type="button"
          className="secondary"
          onClick={() => void loadNewer()}
          // 最新への読み直し中も押せない（読み直しが終われば、その一覧に置きかわる）。理由は下の文に出す。
          aria-disabled={state.newer === 'loading' || latestLoad === 'loading' ? true : undefined}
        >
          <SteadyText
            now={state.newer === 'loading' ? '読み込んでいます…' : state.newer === 'error' ? 'もう一度試す' : 'さらに新しいメッセージを読み込む'}
            all={['さらに新しいメッセージを読み込む', '読み込んでいます…', 'もう一度試す']}
          />
        </button>
        {latestLoad === 'loading' && (
          // 読み上げだけ（見た目は、押せない形で分かる。Q-898）：出入りで、下の物が動かないように。
          <p role="status" className="visually-hidden">
            最新のメッセージを読み込んでいる間は押せません。
          </p>
        )}
      </li>
    ) : null

  // 「新しいメッセージ ↓」を出すか：隠す間（cut がある）で、隠している後ろに削除済みでない行があり、枠が見えていて、丸が入る高さがある。
  // {bottom} の頼みを待っている間は、もうすぐ一番下へ行くので出さない（fixlist 4）。
  // 捨てた知らせを読むのは、知らせた時と同じ一覧のまま、途中を出している間だけ（レビューの指摘 3）。
  const newerNoteShown = newerNote !== null && newerNote === flags.listGen && state.status === 'ready' && state.hasNewer
  const showNewNotice = cutState !== null && !quietCut && !concealed && !frameHidden && !frameLow && messages !== null && hasHiddenReal(messages, cutState)

  // 知らせの丸の上で回したホイールを、枠へ渡す。丸は枠の外の部品なので、Firefox と Safari では一覧が動かない。
  // Chrome は自分でも動かすので、元の動きを止めてから動かす（2 倍動かさない）。
  // Ctrl・Shift などを押しながら（拡大・横の動き・履歴の移動）には触らない。
  function wheelOnNotice(e: WheelEvent) {
    const frame = listRef.current
    if (frame === null || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) {
      return
    }
    // 横だけの動きも止める：続けて回す動きは、始まりを止めないと、続きを止められなくなるため。
    e.preventDefault()
    // 止められなかった（ブラウザーがもう動かし始めている）なら、任せる。
    if (!e.defaultPrevented || e.deltaY === 0) {
      return
    }
    // 人の操作として数えてから動かす（枠の上で回したときと同じ順番）。
    keepViewRef.current?.onInput(e)
    moveByWheel(frame, e)
  }

  // 「最新のメッセージへ」（途中を出している間。入力欄・「参加する」のすぐ上。F-19）。
  const latestBox =
    state.status === 'ready' && state.hasNewer ? (
      <div className="msg-latest" ref={latestBoxRef}>
        <button
          type="button"
          className="secondary"
          onClick={() => void goLatest(true)}
          aria-disabled={latestLoad === 'loading' ? true : undefined}
        >
          最新のメッセージへ
        </button>
      </div>
    ) : null

  // 読めない列の理由の文。スクロールする枠の外（すぐ上）に置く（枠は下の端から見せるので、中だと、低い画面で書きかけが長い時に上へ隠れる。L-194）。
  // tabIndex -1 は、Tab の順番には入れず、プログラムからだけフォーカスを移せるようにする印。
  const goneNotice =
    state.status === 'notFound' || state.status === 'messageGone' || state.status === 'deleted' ? (
      <p role="alert" className="alert-box gone-note" ref={notFoundRef} tabIndex={-1}>
        {state.status === 'notFound'
          ? 'この会話は見つかりません。'
          : state.status === 'messageGone'
            ? 'このメッセージは見つかりません。'
            : 'このチャンネルは削除されました。'}
      </p>
    ) : null
  // 会話を読めない間の理由と「もう一度試す」。スクロールする枠の外（すぐ上）に置く
  // （枠の中だと、低い画面で、薄いメッセージや編集中の文に押し出されて隠れる。L-244・Q-1034）。
  const loadFailedNotice =
    state.status === 'error' ? (
      <div className="msg-notice load-failed" ref={errorNoticeRef}>
        <p role="alert" className="alert-box">
          {/* スレッドが届かなかったときは、スレッドのことだと分かる文にする（F-14）。人が変わった・ログインが切れたは、本流と同じ文。 */}
          {threadMode && state.failure === 'network' ? 'スレッドを読み込めませんでした。' : loadFailureMessage(state.failure)}
        </p>
        <button type="button" className="secondary" onClick={() => retry('user')}>
          もう一度試す
        </button>
      </div>
    ) : null
  // 移った先が返事に入っていなかった（消された・番号を書き換えた）ときの文と「閉じる」（F-19・Q-241）。
  // 読み上げは、フォーカスを移して 1 回だけ読ませる（role="alert" にすると、フォーカスと合わせて 2 回読む）。
  const missingNotice =
    state.status === 'ready' && jumpView?.missing === true ? (
      <div className="msg-notice jump-missing">
        <p className="alert-box" ref={missingRef} tabIndex={-1}>
          探したメッセージは見つかりません。削除された可能性があります。
        </p>
        <button type="button" className="secondary" onClick={closeMissing}>
          閉じる
        </button>
      </div>
    ) : null

  // メッセージ 1 つの行（本流のメッセージ・スレッドの列の返信。まとめ方と日付の線は toRows が決める）。
  const renderRow = ({ message, showHeader, dateLine, unreadLine }: (typeof rows)[number]) => {
    const editingThis = edit !== null && edit.messageId === message.id
    // 消されたが、消されていない返信が残っている本流の親（Q-120）。名前・時刻・本文を出さず、操作は「スレッドで返信」だけ。
    const tombstone = isTombstone(message)
    const { canReact, canThread, canCopy, canEdit, canDelete } = allowed(message)
    const edited = message.editedAt !== null && (
      <span className="msg-edited">（編集済み）</span>
    )
    const className = [
      'msg',
      showHeader ? 'msg-head' : null,
      tombstone ? 'msg-tombstone' : null,
      // 自分宛てのメンションを含むメッセージ・返信に自分宛てのメンションがある親は、薄いオレンジ（F-18「見え方」）。
      mentionsMe(message, user.id, joined) ? 'msg-mention-me' : null,
      // 検索の結果から移った先（3 秒。F-19「出し方」）。
      highlightId === message.id ? 'msg-jump' : null,
    ]
      .filter((c) => c !== null)
      .join(' ')
    const actions = dotsScreen ? (
      dotsOf(message)
    ) :
      canReact || canThread || canCopy || canEdit || canDelete ? (
        // マウスを乗せる・キーボードで中に入ると出る（置き場は画面設計書の S-05「メッセージの操作」。4.10）。
        <div className="msg-actions" role="group" aria-label="メッセージの操作">
          {canReact && (
            <button
              type="button"
              className="secondary"
              data-action="react"
              aria-expanded={picker?.messageId === message.id && picker.anchor.dataset.action === 'react'}
              onClick={(e) => openPicker(message.id, e.currentTarget)}
            >
              <ActionLabel kind="react">リアクションを付ける</ActionLabel>
            </button>
          )}
          {canThread && (
            <button
              type="button"
              className="secondary"
              data-action="thread"
              onClick={() => onOpenThread?.(message.id, 'thread')}
            >
              <ActionLabel kind="thread">スレッドで返信</ActionLabel>
            </button>
          )}
          {canCopy && (
            <button type="button" className="secondary" data-action="copy" onClick={() => void copyBody(message.body, () => copyNow(message.id))}>
              <ActionLabel kind="copy">本文をコピー</ActionLabel>
            </button>
          )}
          {canEdit && (
            <button type="button" className="secondary" data-action="edit" onClick={() => startEdit(message)}>
              <ActionLabel kind="edit">編集</ActionLabel>
            </button>
          )}
          {canDelete && (
            <button type="button" className="secondary" data-action="delete" onClick={() => openDelete(message.id)}>
              <ActionLabel kind="delete">削除</ActionLabel>
            </button>
          )}
        </div>
      ) : null
    if (tombstone) {
      return (
        <li
          key={message.id}
          className={className}
          data-msg-id={message.id}
          data-client-key={message.clientKey}
          data-highlight={highlightId === message.id ? 'true' : undefined}
          tabIndex={-1}
        >
          {/* key：日付の線・未読の線が付いた行でも、下のふつうの行と同じ物のまま描き直す（中の「…」を作り直さない）。 */}
          <div className="msg-row" key="row">
            <span className="msg-avatar-space" aria-hidden="true" />
            <div className="msg-content">
              <p className="msg-deleted">このメッセージは削除されました</p>
              {replySummary(message)}
            </div>
            {actions}
          </div>
        </li>
      )
    }
    return (
    <li
      key={message.id}
      className={className}
      data-msg-id={message.id}
      data-client-key={message.clientKey}
      data-highlight={highlightId === message.id ? 'true' : undefined}
      // tabIndex -1：プログラムからだけフォーカスを移せる（消したあとの行き先・検索の結果から移った先）。
      tabIndex={-1}
    >
      {dateLine !== null && (
        <div role="separator" className="msg-date">
          {dateLine}
        </div>
      )}
      {unreadLine === true && (
        // 「ここから未読」の線（Q-159）。読み上げでも分かるように、区切りの役割と文を付ける。
        <div role="separator" className="msg-unread-line">
          ここから未読
        </div>
      )}
      <div className="msg-row" key="row">
        {showHeader ? (
          <PersonAvatar
            userId={message.userId}
            displayName={message.userDisplayName}
            loginId={message.userLoginId}
            size={36}
          />
        ) : (
          <span className="msg-avatar-space" aria-hidden="true" />
        )}
        <div className="msg-content">
          {showHeader ? (
            <p className="msg-meta">
              {onStartedDm === undefined ? (
                <strong className="msg-name">{nameOf(message.userId, message.userDisplayName)}</strong>
              ) : (
                // 押すと、小さい札を出す（F-12・Q-126）。
                <button
                  type="button"
                  className="msg-name msg-name-button"
                  aria-label={`${nameOf(message.userId, message.userDisplayName)}さんの札を開く`}
                  aria-expanded={cardFor === message.id}
                  onClick={(e) => {
                    cardReturnRef.current = e.currentTarget
                    setCardFor((prev) => (prev === message.id ? null : message.id))
                  }}
                >
                  {nameOf(message.userId, message.userDisplayName)}
                </button>
              )}
              <time dateTime={message.createdAt}>{formatTime(message.createdAt)}</time>
              {edited}
            </p>
          ) : (
            // まとめられた続き。名前は出さない。時刻は、読み上げとマウスを乗せたとき用に残す。
            <time className="msg-time-quiet" dateTime={message.createdAt}>
              {formatTime(message.createdAt)}
            </time>
          )}
          {showHeader && cardFor === message.id && onStartedDm !== undefined && (
            // 外の div：札が消えるときに、中にフォーカスがあったかを見るため（上の cardBoxRef）。
            <div ref={cardBoxRef}>
              <MemberCard
                workspaceId={workspaceId}
                selfId={user.id}
                person={{ id: message.userId, displayName: message.userDisplayName, loginId: message.userLoginId }}
                anchorRef={cardReturnRef}
                onClose={closeCard}
                // 札が消えて中のフォーカスの行き場がなくなったら、上の見張り（cardBoxRef）が行き先へ移す。
                onMoved={() => setCardFor(null)}
                onStarted={(id, person) => {
                  setCardFor(null)
                  onStartedDm(id, person)
                }}
                onWorkspaceStale={onChannelsStale}
              />
            </div>
          )}
          {editingThis ? (
            <EditBox
              messageId={message.id}
              inputRef={editInputRef}
              body={edit.body}
              saving={editSaving}
              error={editUi.error}
              reason={editFailure}
              conflictBody={editUi.conflict}
              attachmentsChanged={edit.attachmentsChanged === true}
              busyNote={editUi.busyNote}
              onChange={changeEdit}
              onSave={(pressed) => void saveEdit(pressed)}
              onCancel={cancelEdit}
              emojiOpen={picker !== null && picker.edit && picker.messageId === message.id}
              onOpenEmoji={(button) => openPicker(message.id, button, true)}
              attach={{
                userId: user.id,
                slot: editSlot(conversationId, message.id),
                target: attachTarget,
                placeName: awayPlace,
                kept: edit.kept ?? message.attachments,
                onRemoveKept: (id) => removeKept(message, id),
              }}
              mention={{
                people: composerMention.people,
                loading: composerMention.loading,
                // @channel を使えるのは、チャンネルの本流のメッセージだけ（返信の中ではただの文字＝カ）。
                channel:
                  message.parentId === null && mentionScope?.kind === 'channel'
                    ? { name: mentionScope.name, memberCount: mentionScope.memberCount }
                    : null,
                onOpen: composerMention.onOpen,
                hadChannel: message.mentionsChannel,
              }}
            />
          ) : (
            <>
              {/* 本文はマークダウンとして出す（F-15）。HTML のタグは動かさず、文字のまま出す（C-10）。 */}
              <MessageBody body={message.body} mentions={message.mentions} mentionsChannel={message.mentionsChannel} />
              <MessageAttachments attachments={message.attachments} />
              {/* まとめられた続きでは、名前の行がないので、本文の下に出す。 */}
              {!showHeader && edited}
            </>
          )}
          {reactionBar(message, canReact)}
          {replySummary(message)}
        </div>
        {/* 操作の箱は、日付の線・「ここから未読」の線の下の、メッセージの部分（.msg-row）に置く
            （広い幅で右上に出すとき、線の文字に重ならないように。CSS の .msg-row）。 */}
        {actions}
      </div>
    </li>
    )
  }

  let content
  if (state.status === 'loading') {
    // 読み込み中の薄い仮の行（L-24）。送っている・送れなかったメッセージは、読み込み中も隠さず仮の行の下に出す
    // （隠すと、入力欄の下の「送れなかったメッセージがあります。片づけると、次のメッセージを送れます。」が指す行がなくなる。F-11「送っている間」）。
    content = (
      <>
        <LoadingSkeleton kind={threadMode ? 'thread' : 'conversation'} />
        {outboxItem !== null && (
          <ol key="msg-list" aria-label={listLabel} className="msg-list">
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else if (state.status === 'notFound' || state.status === 'messageGone' || state.status === 'deleted') {
    content = (
      <>
        {/* 理由の文（goneNotice）は、スクロールする枠の外（すぐ上）に出す。 */}
        {/* 送っている・送れなかったメッセージは、ここでも隠さない（Q-836）。 */}
        {outboxItem !== null && (
          <ol key="msg-list" aria-label={listLabel} className="msg-list">
            {outboxItem}
          </ol>
        )}
        {/* 入力欄を出さない間も、戻した文の理由と、書いていた文を読めるようにする（一覧の答えが出るまでの間。L-194）。
            メッセージが見つからない時は、文は上の知らせの枠へ移っている。 */}
        {error !== null && (
          <p role="alert" className="field-error">
            {error}
          </p>
        )}
        {editReason !== null && (
          <p role="alert" className="field-error">
            {editReason}
          </p>
        )}
        {state.status !== 'messageGone' && (
          <UnsentBox
            boxRef={unsentBoxRef}
            userId={user.id}
            place={place}
            withInput
            // 編集の相手が見つからない時の枠（上の editNotices）が出ていれば、そちらに同じ文と添付がある。
            withEdit={!lookupFailed}
          />
        )}
      </>
    )
  } else if (state.status === 'error') {
    content = (
      <>
        {/* 理由の文と「もう一度試す」は、この枠の外（すぐ上。下の loadFailedNotice）。 */}
        {/* 編集の欄は一覧の中にあるので、読めない間は出せない。文と添付の名前を、読むだけの形で出す（Q-841）。
            入力欄は下に出たままなので、書いていた文と、その添付は、ここには出さない。
            送っている・送れなかったメッセージより上に置く（一番下から見せる時に、送った結果が隠れないように）。 */}
        {editReason !== null && (
          <p role="alert" className="field-error">
            {editReason}
          </p>
        )}
        <UnsentBox boxRef={errorUnsentRef} userId={user.id} place={place} withInput={false} withEdit={!lookupFailed} />
        {/* 一覧を読めなかったときも、送っている・送れなかったメッセージは隠さない。 */}
        {outboxItem !== null && (
          <ol key="msg-list" aria-label={listLabel} className="msg-list">
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else if (threadMode) {
    content = (
      <>
        {parentBlock}
        {olderBox}
        {(rows.length > 0 || outboxItem !== null || newerBox !== null) && (
          <ol key="msg-list" aria-label={listLabel} className="msg-list">
            {rows.map((row) => renderRow(row))}
            {newerBox}
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else if (state.messages.length === 0 && shownOutbox === null && newerBox === null && !state.hasOlder) {
    // 古い分がある間は「まだメッセージがありません」にしない（Q-526 ①）。読み込んだ分が全部消されて 0 件になっても、
    // さらに古いメッセージはある。ここで文だけにすると、古い分を読むボタンも、スクロールで読む道もなくなるため。
    content = (
      <>
        <p className="sub">
          {joined ? 'まだメッセージがありません。最初のメッセージを送りましょう' : 'まだメッセージがありません。'}
        </p>
        {/* 「届いたあとに削除されました」の理由。名前（key）は、下の形と同じにする（ほかの人の新着で形が替わっても、「閉じる」のフォーカスを失わない）。 */}
        {outboxItem !== null && (
          <ol key="msg-list" aria-label={listLabel} className="msg-list">
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else {
    content = (
      <>
        {olderBox}
        <ol key="msg-list" aria-label={listLabel} className="msg-list">
          {rows.map((row) => renderRow(row))}
          {newerBox}
          {outboxItem}
        </ol>
      </>
    )
  }

  // 読み進めるもの（メッセージ・薄いメッセージ）が出ているか。
  // 薄いメッセージは、読み込み中も仮の行の下に出すので数える。
  // スレッドの列の親も、人の書いたメッセージ。返信が 0 件でも数える（消されて返信もない親は、決まった文だけなので数えない。L-170）。
  const hasMessages =
    (state.status === 'ready' && state.messages.length > 0) || outboxItem !== null || (parentBlock !== null && !parentGone)

  // 編集中にメッセージが消されて行き場のなくなった文・覚えてある編集のメッセージを読み込めなかったときの知らせ（F-13）。
  // 編集中のメッセージが一覧に出ていないのに、別のメッセージの「編集」を押した（編集の欄がないので、ここに理由を出す）。
  const busyHidden = edit !== null && !editTargetShown && editUi.busyNote
  // その知らせにフォーカスがある間に、知らせが消えた（探していたメッセージが出てきた・編集をやめた）ときの行き先。
  // 消えた要素のフォーカスは body に落ちるので、編集の欄（なければ会話の名前）へ移す。
  const busyFocusedRef = useRef(false)
  useLayoutEffect(() => {
    if (busyHidden) {
      busyFocusedRef.current = document.activeElement?.hasAttribute('data-busy-note') === true
      return
    }
    if (busyFocusedRef.current) {
      busyFocusedRef.current = false
      if (document.activeElement === document.body || document.activeElement === null) {
        if (editInputRef.current !== null) {
          focusNoScroll(editInputRef.current)
        } else {
          onFocusHeading()
        }
      }
    }
  })
  // 「読み込めませんでした」の枠にフォーカスがある間に、枠が消えた（保存の返事が来た・消されたと分かった・行が出てきた）ときの行き先：
  // 文が知らせの枠へ移ったらその枠、行が出てきたら編集の欄、どちらでもなければ会話の名前。
  // 枠が消えても、古い分を読み直している間は、どちらになるかまだ決まらない。その間は会話の名前に置き（lookupParkedRef）、決まったら移す。
  const lookupFocusedRef = useRef<number | null>(null)
  const lookupParkedRef = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const id = lookupFocusedRef.current
    if (id === null) {
      return
    }
    const parked = lookupParkedRef.current
    if (edit !== null && lookupFailed) {
      if (parked !== null) {
        // また読めずに、枠が出直した。フォーカスはもう枠の外（会話の名前）にある。
        lookupFocusedRef.current = null
        lookupParkedRef.current = null
      }
      return
    }
    const active = document.activeElement
    const free = active === document.body || active === null || active === parked
    if (free && edit !== null && myLookup === 'found' && !editTargetShown && state.status === 'ready') {
      if (parked === null) {
        onFocusHeading()
        lookupParkedRef.current = document.activeElement
      }
      return
    }
    lookupFocusedRef.current = null
    lookupParkedRef.current = null
    if (!free) {
      return
    }
    const notes = document.querySelectorAll<HTMLElement>(`[data-pane="${paneId}"][data-lost-id="${id}"]`)
    if (notes.length > 0) {
      focusNoScroll(notes.item(notes.length - 1))
    } else if (editInputRef.current !== null) {
      focusNoScroll(editInputRef.current)
    } else {
      onFocusHeading()
    }
  })
  const editNotices =
    lostEdits.length === 0 && threadLost.length === 0 && !lookupFailed && !busyHidden ? null : (
      <div className="channel-notices">
        {busyHidden && (
          <div className="info-box channel-notice">
            {/* tabIndex -1：プログラムからフォーカスを移せる（押した「編集」の行き先）。 */}
            <p
              role="status"
              tabIndex={-1}
              data-busy-note={paneId}
              // 人がほかへ移した（何もない所を押して body に落ちた、もふくむ）ときは、「知らせにあった」の覚えを消す。
              // 知らせが消えるときにも blur が出るブラウザがあるので、まだ画面にあるときだけ（消えるときの移動は残す）。
              onBlur={(e) => {
                if (e.currentTarget.isConnected) {
                  busyFocusedRef.current = false
                }
              }}
            >
              {lookupFailed
                ? '編集中の文があります。下の「もう一度試す」か「編集をやめる」を押してから、ほかのメッセージを直してください。'
                : '編集中の文があります。そのメッセージを読み込んでいます。出てきたら、保存するかキャンセルしてから、ほかのメッセージを直してください。'}
            </p>
          </div>
        )}
        {lostFramesOf(user.id, lostEdits.map((lost) => ({ place, lost }))).map(({ key, lost, at }) => (
          // key は中身から作る。並びの番号だと、閉じた枠の「閉じる」が次の枠のものに使い回され、2 回押しで 2 つとも消える（L-189）。
          <div key={key} className="info-box channel-notice">
            {/* tabIndex -1：プログラムからフォーカスを移せる（編集中に消されて、欄が閉じたときの行き先）。 */}
            <p role="status" tabIndex={-1} data-pane={paneId} data-lost-id={lost.messageId}>
              このメッセージは削除されました。書きかけがありました。文が要るときは、コピーしてください。
            </p>
            <LostItems lost={lost} />
            <button type="button" className="secondary" onClick={() => closeLost(lost, at)}>
              閉じる
            </button>
          </div>
        ))}
        {/* 閉じたスレッドに残った文（Q-125）。出し方は、上の枠と同じ。「閉じる」で、そのスレッドの覚えから捨てる。 */}
        {lostFramesOf(user.id, threadLost).map(({ key, place: threadPlace, lost, at }) => (
          <div key={key} className="info-box channel-notice">
            {/* 上の枠の data-lost-id は付けない（本流の編集の、フォーカスの行き先ではない）。 */}
            <p role="status">
              このメッセージは削除されました。書きかけがありました。文が要るときは、コピーしてください。
            </p>
            <LostItems lost={lost} />
            <button
              type="button"
              className="secondary"
              onClick={() => {
                dismissLostEdit(user.id, threadPlace, lost, at)
                // 押したボタンは消える。会話の名前へ移す。
                onFocusHeading()
              }}
            >
              閉じる
            </button>
          </div>
        ))}
        {edit !== null && lookupFailed && (
          <div
            className="info-box channel-notice"
            // この枠にフォーカスがある間に枠が消えたら、行き先へ移す（上の lookupFocusedRef）。
            onFocus={() => {
              lookupFocusedRef.current = edit.messageId
            }}
            onBlur={(e) => {
              // 枠が消えるときにも blur が出るブラウザがあるので、まだ画面にあるときだけ「離れた」とする。
              if (e.currentTarget.isConnected) {
                lookupFocusedRef.current = null
              }
            }}
          >
            <p role="status">編集中の文がありますが、メッセージを読み込めませんでした。</p>
            {editError !== null && (
              <p role="alert" className="field-error">
                {editError}
              </p>
            )}
            <UnreadableEdit userId={user.id} place={place} />
            <div className="msg-failed">
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  // 聞き直す間、この枠は消える。フォーカスを、会話の名前へ移す。
                  retryLookup()
                  // 古い分を読めなくて止まっていたなら、それも読み直す（失敗のままだと、相手が「ある」と分かっても先へ進まない。R12）。
                  if (state.status === 'ready' && state.older === 'error') {
                    void loadOlder()
                  }
                  onFocusHeading()
                }}
              >
                もう一度試す
              </button>
              <button
                type="button"
                className="secondary"
                // 保存の返事を待つ間は、やめられない（もうサーバーに送ってある。編集の欄の「キャンセル」と同じ）。
                aria-disabled={editSaving ? true : undefined}
                onClick={() => {
                  if (isEditSaving(user.id, edit.messageId)) {
                    return
                  }
                  // 編集をやめる（文を捨てる）。押したボタンは消えるので、会話の名前へ移す。
                  setEdit(null)
                  setEditUi(EDIT_UI_IDLE)
                  // 足しかけたファイルも使わない（「キャンセル」と同じく、待たずにサーバーから消す。Q-189）。
                  discardSlot(user.id, editSlot(conversationId, edit.messageId), true)
                  retryLookup()
                  onFocusHeading()
                }}
              >
                編集をやめる
              </button>
            </div>
          </div>
        )}
      </div>
    )

  return (
    <>
      {editNotices}
      {/* 削除の確かめの窓（U-05。共通の部品の窓の形）。「やめる」に最初のフォーカスを置く（Enter のうっかりで消さない）。 */}
      <ConfirmBox
        open={deleteTarget !== null}
        form="dialog"
        question="メッセージを削除しますか？"
        detail="元に戻せません。"
        actLabel="削除する"
        actRef={deleteActRef}
        busyLabel="削除しています…"
        busy={deleteBusy}
        initialFocus="cancel"
        onAct={() => void confirmDelete()}
        onClose={closeDelete}
        // 閉じたあとの書き直しでは deleteTarget はもう null なので、最後に開いたメッセージ（lastDeleteRef）の「削除」を探す。
        // 見つからない（操作の箱が閉じている・メッセージが消された）ときは、closeDelete が決めた行き先（pendingFocusRef）が移す。
        returnFocus={() => {
          const id = lastDeleteRef.current
          return id === null ? null : (listRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"] :is([data-action="delete"], [data-action="more"])`) ?? null)
        }}
        // 同じ列のまま画面ごと移って閉じ、フォーカスの行き先がなくなったとき（Q-335）。
        onMoveFocusLost={focusListOrNext}
        // 「閉じる」のあとは「削除する」へ（頼んだボタン。決 3）。
        below={<FailureTray match={`delete:${conversationId}:${deleteTarget}`} focusAfter={() => focusNoScroll(deleteActRef.current)} />}
      />
      {/* 入れ物はいつも置いておき、中の文だけを変える（上の newReactionsWaiting）。 */}
      <p role="status" className="visually-hidden" data-new-reactions="">
        {newReactionsWaiting.length > 0 && `${newReactionsWaiting.join('、')} のリアクションの返事を待っています…`}
      </p>
      {/* 移った先が見つからなかったときの文と「閉じる」。スクロールする枠の外（すぐ上）に置く
          （枠の中だと、次のメッセージを真ん中に出すためのスクロールで、文が上へ隠れる。F-19・Q-241）。 */}
      {missingNotice}
      {goneNotice}
      {loadFailedNotice}
      {/*
        スクロールする枠は、中に押せるものが 1 つもないと、キーボードでは移れず、矢印キーで読み進められない。
        tabIndex で Tab の行き先にし、読み上げで何の枠かが分かるように、役割と名前を付ける。
        付けるのは、メッセージ・薄いメッセージ・スレッドの親の文が出ているときだけ（読み込み中でも、薄いメッセージがあれば付ける。
        読めなかったときと同じにする。Q-403）。仮の行だけ・エラー・0 件・見つかりませんのときは、
        読み進めるものがないので、何もできない Tab の止まり場所を作らない。
      */}
      <div
        // 読めなかった時は、上の端から見せる（下の端からだと、低い画面で、枠の中の編集の理由・編集中の文の頭が上に隠れる。Q-841）。
        // 送っている・送れなかったメッセージがある時は、いつもどおり下の端から（送った結果が見えるように。F-11「送っている間」）。
        // 「送った文は、届いたあとに削除されました。」だけの時は、上の端から。
        className={state.status === 'error' && shownOutbox === null ? 'ws-messages from-top' : 'ws-messages'}
        ref={listRef}
        onScroll={handleScroll}
        // 人の入力（wheel・指・キー・ポインター）は、保つしくみが枠の要素に直接付けた聞き手で受ける（下の「保つしくみを作る」）。
        // 一覧の中のどこにフォーカスがあるかを覚える（その行が、ほかの人の操作で消えたときの行き先を決めるため。下の見張り）。
        onFocus={(e) => {
          focusedInListRef.current = e.target
        }}
        onBlur={(e) => {
          // ほかの所へ移った（移り先がある）ときだけ忘れる。消えて行き場をなくしたときは、移り先がない。
          if (e.relatedTarget !== null) {
            focusedInListRef.current = null
          }
        }}
        // 読むものがない（仮の行だけ・0 件・読めなかった・見つからない）ときは、tabIndex を -1 にして Tab で止めない。
        // tabIndex を外さないのは、2 つのため。
        // ① 枠にフォーカスがあるまま中身がなくなったとき、外すと、フォーカスがどこにもない所へ落ちる（L-170）。
        // ② 仮の行が枠からあふれたとき（低い画面・キーボードが開いた）に、ブラウザが
        //   「あふれたスクロールの枠」を名前のない Tab の止まり場所にしてしまう（Chrome の決まり）。
        // 枠が Tab の止まり場所かは、tabindex があるかではなく tabIndex >= 0 で見る（上の focusListOrNext など）。
        {...(hasMessages && !gone
          ? { tabIndex: 0, role: 'region', 'aria-label': threadMode ? 'スレッドのメッセージ' : '会話のメッセージ' }
          : { tabIndex: -1 })}
      >
        {/* 中身の箱（K0）。枠は column-reverse（読めなかった時だけ column）で、この箱 1 つだけを置く（箱の中は、ふつうの上から下の順）。 */}
        <div className="msg-scroll-body" ref={scrollBodyRef}>
          {content}
        </div>
      </div>
      <RowMenu handle={rowMenu} concealed={concealed} actionsOf={menuActionsOf} onChoose={chooseAction} onBack={(dots) => (focusedInListRef.current = dots)} onLost={focusAfterMenu} />
      {whoMessage !== null && (
        <ReactorsDialog
          reactions={whoMessage.reactions}
          onClose={closeWho}
          onMoved={() => {
            armMoveRescue()
            setWhoFor(null)
          }}
        />
      )}
      {/* 「新しいメッセージ ↓」の知らせ（L-69・Q-486）：上を読んでいる間に一番下に足された、ほかの人の行を描かずに知らせる。 */}
      <NewNotice
        shown={showNewNotice}
        fits={!frameLow}
        stopped={newerNoteShown}
        buttonRef={newNoticeRef}
        // 一番下へ行き、隠していた行を描く（人が押した＝press。待ちを解いてその場で書く）。
        onPress={() => keepViewRef.current?.followBottom('press')}
        onWheel={wheelOnNotice}
      />
      {latestBox}
      {canWrite && !joined && (
        <JoinBox
          boxRef={joinBoxRef}
          buttonRef={joinButtonRef}
          userId={user.id}
          workspaceId={workspaceId}
          conversationId={conversationId}
          // 「入力欄に戻す」で戻した文の理由。断られた文そのもの（薄いメッセージ）は、参加しても入力欄に戻らないので、数えない。
          notice={error}
          hasFailed={outbox?.status === 'failed'}
          cannotRemember={!canRemember && editTargetShown}
          onChanged={onChannelsStale}
          awayPlace={awayPlace}
        />
      )}
      {canWrite && joined && dmPartnerGone && (
        <DmGoneBox
          boxRef={goneBoxRef}
          textRef={goneTextRef}
          notice={error}
          hasFailed={outbox?.status === 'failed'}
          cannotRemember={!canRemember && editTargetShown}
          userId={user.id}
          place={place}
        />
      )}
      {canWrite && joined && !dmPartnerGone && (
        <Composer
          formRef={composerRef}
          concealed={concealed}
          inputRef={inputRef}
          // 読み上げの名前と、空のときに薄く出す文（S-05。スレッドの列では「返信」「返信を書く」）。
          label={threadMode ? '返信' : 'メッセージ'}
          placeholder={threadMode ? '返信を書く' : 'メッセージを書く'}
          body={body}
          error={error}
          thin={outbox?.status ?? null}
          loggingOut={loggingOut}
          canRemember={canRemember}
          onChange={handleChange}
          onInsert={insertText}
          onSend={send}
          userId={user.id}
          attachSlot={attachSlot}
          attachTarget={attachTarget}
          mention={composerMention}
          onEmojiVanish={(gone) => {
            if (gone) {
              rescueFocusRef.current = 'notFound'
            } else if (rescueFocusRef.current === 'notFound') {
              rescueFocusRef.current = null
            }
          }}
        />
      )}
      {parentId === null && <CoverWatch coveredRef={coveredRef} onChange={onCoverChange} />}
      {picker !== null && (
        <EmojiPicker
          // 入れ先（メッセージ・編集の欄）が替わったら、別の部品として開き直す（「最近」・探す文字・印を、前の部品から持ちこさない）。
          key={`${picker.edit ? 'edit' : 'react'}-${picker.messageId}`}
          userId={user.id}
          anchor={picker.anchor}
          onPick={(emoji, stamp) => closePicker(emoji, 'esc', stamp)}
          onClose={(reason) => closePicker(null, reason)}
          onVanish={pickerVanished}
        />
      )}
    </>
  )
}

// 会話の上に重なるもの（窓・絵文字を選ぶ部品・名前の札・メンションの候補・全画面の動画）が開いた・閉じたら知らせる（何も描かない）。
// 会話の列が自分で受けないわけ：重なるものが消えた瞬間に列ごと描き直すと、行き場をなくしたフォーカスを、
// 消えた部品が決まりの場所へ戻す前に、列が一覧の枠へ移してしまう（U-05 ④・Q-335）。
// 閉じたことは、UNCOVER_MS 待ってから知らせる：
// - ほかの会話や「←」を押して離れる時、部品は指を置いた瞬間に閉じ、移るまでの一瞬だけ会話が見える。
//   その一瞬で既読にすると、読んでいない新着の印が消える（待つ間に移れば、この部品ごと消えて知らせない）。
// - 閉じると開いたボタンへ戻って枠が動くことがある。動く前の位置で決めない（Q-700 と同じ）。
function CoverWatch({ coveredRef, onChange }: { coveredRef: RefObject<boolean>; onChange: () => void }) {
  const covered = useCovered()
  // 印は、描いたのと同じ瞬間に付ける（会話の列が既読や線を確かめるより先）。
  useLayoutEffect(() => {
    if (covered) {
      coveredRef.current = true
    }
  }, [covered, coveredRef])
  useEffect(() => {
    if (covered) {
      onChange()
      return
    }
    if (!coveredRef.current) {
      return
    }
    const timer = setTimeout(() => {
      coveredRef.current = false
      onChange()
    }, UNCOVER_MS)
    return () => clearTimeout(timer)
  }, [covered, coveredRef, onChange])
  return null
}

// 行き場のなくなった文の枠の中身（文・添付の名前・断られた理由）。
function LostItems({ lost }: { lost: LostEdit }) {
  return (
    <div className="leftover">
      <LeftoverItems
        texts={lost.body === '' ? [] : [{ label: '書いていた文', body: lost.body }]}
        files={{ names: lost.fileNames ?? [], reasons: lost.reasons ?? [] }}
      />
    </div>
  )
}

// 入力欄・編集の欄を出せない列に出す、この場所の書きかけ（入力欄の分と、編集の欄の分）。覚えと入れ物の今の中身を読む（R1）。
function useUnsent(userId: number, place: DraftPlace, withInput: boolean, withEdit: boolean) {
  return useLeftover(
    useCallback(() => {
      const draft = readMessageDraft(userId, place)
      const edit = withEdit ? (draft.edit ?? null) : null
      const conversationId = typeof place === 'number' ? place : place.conversationId
      const files = [
        ...(withInput ? [slotFiles(userId, composeSlot(place))] : []),
        ...(edit === null ? [] : [slotFiles(userId, editSlot(conversationId, edit.messageId))]),
      ]
      return {
        texts: [
          ...(withInput ? [{ label: '書いていた文', body: draft.body }] : []),
          ...(edit === null ? [] : [{ label: '編集中の文', body: edit.body }]),
        ],
        files: { names: files.flatMap((f) => f.names), reasons: files.flatMap((f) => f.reasons) },
      }
    }, [userId, place, withInput, withEdit]),
  )
}

// 会話が見つからない・削除された・読み込めなかった列に出す、まだ送っていない書きかけ（書いていた文・編集中の文・添付の名前と断られた理由。L-194）。
// 書く欄を出せない間も、選んでコピーできるようにする。戻れたら、入力欄に戻る。
function UnsentBox({
  boxRef,
  userId,
  place,
  withInput,
  withEdit,
}: {
  boxRef: Ref<HTMLDivElement>
  userId: number
  place: DraftPlace
  // 入力欄の分・編集の欄の分を出すか（ほかの所に出ている分は、2 度出さない）。
  withInput: boolean
  withEdit: boolean
}) {
  const { texts, files } = useUnsent(userId, place, withInput, withEdit)
  const shown = texts.filter((t) => t.body.trim() !== '')
  const hintId = useId()
  if (shown.length === 0 && files.names.length === 0) {
    return null
  }
  return (
    <div className="leftover unsent-box" ref={boxRef}>
      <p id={hintId}>まだ送っていない書きかけです。要るときは、コピーしてください。</p>
      <LeftoverItems texts={shown} files={files} hintId={hintId} />
    </div>
  )
}

// 編集の相手を読めなかった時の枠の中の、編集中の文と、編集の欄に足した添付（L-228）。
function UnreadableEdit({ userId, place }: { userId: number; place: DraftPlace }) {
  const { texts, files } = useUnsent(userId, place, false, true)
  return (
    <div className="leftover">
      <LeftoverItems texts={texts} files={files} />
    </div>
  )
}

// DM の相手が、もうワークスペースにいないときに、入力欄の場所に出す枠（F-12・Q-128）。
// 入力欄の書きかけは、消さずに出す：文は選んでコピーできる形、添付は入力欄と同じ見本と行（「×」だけ。「もう一度」は出さない。R6・Q-957）。
// 送れなかった文は、薄いメッセージにある。相手が戻ったら、入力欄に戻る。
function DmGoneBox({
  boxRef,
  textRef,
  notice,
  hasFailed,
  cannotRemember,
  userId,
  place,
}: {
  // この枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  boxRef: (node: HTMLElement | null) => void
  textRef: RefObject<HTMLParagraphElement | null>
  // 「入力欄に戻す」で戻した文の、断られた理由（ないときは null）。
  notice: string | null
  // 送れなかったメッセージが残っているか（上を読んでいても、残っていると気づけるように。Q-891）。
  hasFailed: boolean
  // 開いている編集の欄の書きかけを、覚えられていないか（入力欄がないので、知らせをここに出す）。
  cannotRemember: boolean
  userId: number
  // どこの入力欄の分か（本流・スレッド）。
  place: DraftPlace
}) {
  // 出すのは、覚えと入れ物の今の中身（R1）。編集の欄は、相手がいなくても開いたままなので、ここには出さない。
  const text = useLeftover(useCallback(() => readMessageDraft(userId, place).body, [userId, place]))
  const slot = composeSlot(place)
  const uploads = useUploadSlot(userId, slot)
  // 本流とスレッドの列に 1 つずつ出るので、同じ id にしない。
  const hintId = useId()
  return (
    <div className="composer join-box dm-gone" ref={boxRef}>
      {notice !== null && (
        <p className="field-error" role="alert">
          {notice}
        </p>
      )}
      {hasFailed && <FailedLeft />}
      {/* tabIndex -1：入力欄が消えたときの、フォーカスの行き先。 */}
      <p className="sub" ref={textRef} tabIndex={-1}>
        この人はワークスペースにいません
      </p>
      {(text !== '' || slotContents(uploads).names.length > 0) && (
        <div className="leftover">
          <p id={hintId}>書きかけは、この人がワークスペースに戻ると入力欄に戻ります。</p>
          <LeftoverItems texts={text === '' ? [] : [{ label: '書きかけの文', body: text }]} hintId={hintId} selectAll />
        </div>
      )}
      <InterruptedNotice userId={userId} slot={slot} state={uploads} goneRef={textRef} />
      <AttachmentPreviews userId={userId} slot={slot} state={uploads} fieldRef={textRef} noField />
      {cannotRemember && <CannotRemember />}
    </div>
  )
}

// 書きかけを覚えられない間の知らせ（F-11「書きかけを覚えられないブラウザ」）。入力欄の上と、入力欄がない画面で編集の欄を開いている間の枠に出す。
function CannotRemember() {
  return (
    <p role="status" className="info-box">
      このブラウザでは、書きかけを覚えておけません。送信のあと、返事が来ないうちに画面を読み込み直して送り直すと、同じメッセージが
      2 つできることがあります。
    </p>
  )
}

// 入力欄がない画面で、送れなかったメッセージが残っていることを知らせる文（K9・Q-891）。
// 「片づけると送れます」は付けない（片づけても、参加するまで・相手が戻るまでは送れないため）。
function FailedLeft() {
  return (
    <p role="status" className="info-box">
      送れなかったメッセージがあります。
    </p>
  )
}

// 入っていないパブリックチャンネルで、入力欄の場所に出す「参加する」（F-22）。
function JoinBox({
  boxRef,
  buttonRef,
  userId,
  workspaceId,
  conversationId,
  notice,
  hasFailed,
  cannotRemember,
  onChanged,
  awayPlace,
}: {
  // この枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  boxRef: (node: HTMLElement | null) => void
  buttonRef: RefObject<HTMLButtonElement | null>
  userId: number
  workspaceId: number
  conversationId: number
  // 「入力欄に戻す」で戻した文の、断られた理由（ないときは null）。
  notice: string | null
  // 送れなかったメッセージが残っているか（Q-891）。
  hasFailed: boolean
  // 開いている編集の欄の書きかけを、覚えられていないか（DmGoneBox と同じ）。
  cannotRemember: boolean
  // 参加できた・チャンネルの様子が違っていたときに呼ぶ（外側が、チャンネルの一覧を読み直す）。
  onChanged: () => void
  // 失敗の文に使う、このチャンネルの呼び名（「#〇〇」）。
  awayPlace: string
}) {
  // 参加すれば欄に戻る書きかけが、このチャンネルのどこかにあるか（本流・返信・編集。R7）。
  const openEdits = useOpenEdits()
  const hasDraft = useLeftover(useCallback(() => hasReturnable(userId, conversationId, openEdits), [userId, conversationId, openEdits]))
  const [joining, setJoining] = useState(false)
  // 押した瞬間に読むための写し（2 回押しで、2 回送らないように）。
  const joiningRef = useRef(false)
  // 説明の文の id。本流とスレッドの列に 1 つずつ出るので、同じ id にしない。
  const hintId = useId()
  const aliveRef = useAliveRef()
  const beginAway = useAwayOperation()

  async function handleJoin() {
    if (joiningRef.current) {
      return
    }
    joiningRef.current = true
    setJoining(true)
    const awayOp = beginAway(`join-channel:${conversationId}`)
    const lead = `${awayPlace} に入れませんでした。`
    try {
      const result = await joinChannel(workspaceId, conversationId)
      if (result.ok) {
        awayOp.done()
        // 入れた。外側が一覧を読み直すと、この枠が消えて、入力欄が出る。
        onChanged()
        return
      }
      const err = result.error
      awayOp.fail(lead, err)
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // もう参加できない（削除された・プライベートになることはないが、ワークスペースから外れた、など）。
        // 外側が一覧を読み直して、今の様子に合わせる（失敗の文は上の知らせの枠にあるので、この枠が消えても残る）。
        onChanged()
      }
    } catch {
      awayOp.fail(lead, null)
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
      {hasFailed && <FailedLeft />}
      <div className="join-row">
        <p id={hintId} className="sub">
          このチャンネルに参加すると、書き込めます。
          {hasDraft && '書きかけは、参加すると元の欄に戻ります。'}
        </p>
        {/* 送っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
        <button
          type="button"
          className="primary"
          ref={buttonRef}
          aria-describedby={hintId}
          aria-disabled={joining}
          onClick={() => void handleJoin()}
        >
          <SteadyText now={joining ? '参加しています…' : '参加する'} all={['参加する', '参加しています…']} />
        </button>
      </div>
      {cannotRemember && <CannotRemember />}
    </div>
  )
}

// スマホの幅（768px より小さい）か。スマホでは Enter は改行にし、送信はボタンだけにする（F-11）。
// 幅の決まりは lib/narrow.ts の 1 か所。
const isNarrowScreen = isNarrowNow

// @channel の確かめを出す、チャンネルの人数の下限（A-10・Q-171）。
const channelConfirmMin = 6

// まだ読めていない間の、@ の候補の人（毎回同じ物を渡す）。
const NO_PEOPLE: readonly MentionPerson[] = []

// 会話の様子（@ の候補と @channel の確かめに使う）。
export type MentionScope =
  | { kind: 'channel'; name: string; memberCount: number }
  | { kind: 'dm'; partner: { id: number; loginId: string; displayName: string; active: boolean } }

// 入力欄に渡す、@ の候補と @channel の確かめの中身。channel は、@channel を使える入力欄（チャンネルの本流）のときだけ。
type ComposerMention = {
  people: readonly MentionPerson[]
  // 人を、まだ 1 回も読めていないか。
  loading: boolean
  channel: { name: string; memberCount: number } | null
  onOpen: () => void
}

// 前のメッセージが片づいていない間に「送信」・Enter を押した時の理由（L-204 の K8）。
const SENDING_TEXT = '前のメッセージを送っています。届いたら送れます。'
const FAILED_TEXT = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'
// 読み上げの欄（role="status"）は、先に空で置き、あとから文を入れないと、読まれないことがある（lib/pressNotice.ts と同じ）。
const HELD_FILL_MS = 100

// 出てから HELD_FILL_MS たったか。
function useHeldFilled(): boolean {
  const [filled, setFilled] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setFilled(true), HELD_FILL_MS)
    return () => clearTimeout(timer)
  }, [])
  return filled
}

// 送っている間の理由。入力欄のすぐ上に重ねて出す（K7。見た目は index.css の .send-held-note）。押すたびに、別の key で作り直す（もう一度読み上げる）。
function SendHeldNote() {
  const filled = useHeldFilled()
  return (
    <div role="status" className="send-held-note">
      {filled ? SENDING_TEXT : ''}
    </div>
  )
}

// 止まっている間の理由（Q-956）。浮かべると、片づけるためのボタン（「入力欄に戻す」など）を隠すので、入力欄の上にいつも出ている文を目立たせる。
// ここは、その文に重ねる枠と、目に見えない読み上げの箱。文は作り直さず、押すたびに、こちらを別の key で作り直す。
// again：目立っている間に、また押した。枠を 0.1 秒消してから付け直し、押したことが目でも分かるようにする。
function LeftHeldMark({ again }: { again: boolean }) {
  const filled = useHeldFilled()
  return (
    <>
      {(filled || !again) && <div aria-hidden="true" className="held-frame" />}
      <div role="status" className="visually-hidden">
        {filled ? FAILED_TEXT : ''}
      </div>
    </>
  )
}

// 入力欄と「送信」（F-11）。本文の決まり（文字の数など）は、サーバーだけが確かめる。
// 送る処理と状態は、外側（MessagePane）が持つ。ここは、出すだけ。
function Composer({
  formRef,
  concealed,
  inputRef,
  label,
  placeholder,
  body,
  error,
  thin,
  loggingOut,
  canRemember,
  onChange,
  onInsert,
  onSend,
  userId,
  attachSlot,
  attachTarget,
  mention,
  onEmojiVanish,
}: {
  // @ の候補と @channel の確かめ（F-18）。
  mention: ComposerMention
  // 絵文字の部品にフォーカスがあるまま、入力欄ごと消える（部品は入力欄の外に描くので、formRef では分からない）。
  onEmojiVanish: (gone: boolean) => void
  // 入力欄の枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  formRef: (node: HTMLElement | null) => void
  // この列が、スレッドの列の後ろに隠れているか（1100px より狭い窓）。
  concealed: boolean
  inputRef: RefObject<HTMLTextAreaElement | null>
  // 入力欄の読み上げの名前と、空のときに薄く出す文。
  label: string
  placeholder: string
  body: string
  error: string | null
  // 薄いメッセージ（送っている・送れなかった・ない）。ある間も書けるが、送るのは 1 つずつ（Q-38・L-204）。
  thin: 'sending' | 'failed' | null
  // ログアウトを送っている最中か。この間は送れない（Q-72）。
  loggingOut: boolean
  canRemember: boolean
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void
  // 絵文字のボタンで選んだ絵文字を入れたあとの、入力欄の文全部。入ったら true。
  onInsert: (value: string) => boolean
  onSend: () => void
  // 添付の入れ物（F-16）。
  userId: number
  attachSlot: string
  attachTarget: UploadTarget | null
}) {
  const uploads = useUploadSlot(userId, attachSlot)
  const summary = slotContents(uploads)
  // アップロードの途中・待っている見本があるか（「アップロードが終わると送信できます。」を出す）。
  const uploading = uploads.items.some((i) => i.status === 'waiting' || i.status === 'uploading')
  // ファイルを運んで、入力欄の上にいる間（枠を青い点線にする）。
  const [dragging, setDragging] = useState(false)
  const drop = useAttachDrop(attachTarget, attachSlot, false, setDragging)
  // 入力欄の絵文字のボタン（S-05。Q-147）。開いている部品の置き場（押したボタン）。
  const [emojiAnchor, setEmojiAnchor] = useState<HTMLElement | null>(null)
  // 列が隠れたら閉じる（リアクションの部品と同じ。残すと、見えていない入力欄に入る。Q-605）。
  if (concealed && emojiAnchor !== null) {
    setEmojiAnchor(null)
  }
  // 絵文字を入れたあとに置くカーソルの場所（画面を書き換えたあとに置く）。
  const caretRef = useRef<number | null>(null)
  // 画面ごと移って絵文字の部品が閉じ、フォーカスの行き場がなくなったとき（Q-335）。
  const armComposerRescue = useFocusRescue(() => focusNoScroll(inputRef.current))

  // 選んだ（emoji）・閉じた（emoji は null。reason は閉じた理由）。
  function pickEmoji(emoji: string | null, reason: PickerCloseReason | null, stamp: EmojiStamp | null = null) {
    // 外を押して閉じたときは、押した場所がフォーカスを取らなかったときだけ、押す操作が終わったあとに戻す
    // （行き場をなくさない。指では click のあとに見るので、外を押した途中で画面のキーボードは出ない）。Tab で外へ出たときは、移った先のまま。
    const refocus = emoji !== null || reason === 'esc'
    if (reason === 'move') {
      // 画面ごと移った。すぐには入力欄へ戻さない。行き場がなくなったときだけ、開いた所（入力欄）へ（Q-335）。
      armComposerRescue()
    }
    const opener = emojiAnchor
    setEmojiAnchor(null)
    const input = inputRef.current
    if (input === null) {
      return
    }
    if (refocus) {
      focusNoScroll(input)
    } else if (reason === 'outside') {
      // 押す操作が終わったあと、フォーカスがどこにもないときだけ戻す（pickerClose.ts の refocusAfterOutsidePress）。
      refocusAfterOutsidePress((byGesture) => {
        // 入力欄は、部品と同じ入力の箱の中にある。箱ごと消えていたら（会話を移った）、移った先の画面が行き先を決める。
        if (byGesture && opener?.isConnected === true) {
          // 指のスクロール・長押し：入力欄へ戻すと画面のキーボードが出るので、開いたボタンへ（Q-608）。
          opener.focus({ preventScroll: true })
        } else if (input.isConnected) {
          input.focus({ preventScroll: true })
        }
      })
    }
    if (emoji === null || stamp === null) {
      return
    }
    // カーソルの位置に入れる。文を選んでいたら、その文と置き換える。
    const { start, end } = insertRange(input)
    if (onInsert(body.slice(0, start) + emoji + body.slice(end))) {
      caretRef.current = start + emoji.length
      noteEmojiUsed(stamp, emoji)
    }
  }

  useLayoutEffect(() => {
    const caret = caretRef.current
    const input = inputRef.current
    if (caret === null || input === null) {
      return
    }
    caretRef.current = null
    // カーソルは、入れた絵文字の後ろ。文が変わらない（選んでいた 👍 を 👍 で置き換えた）ときも、部品が閉じる書き直しで置く。
    input.setSelectionRange(caret, caret)
  })

  // 本文も見本もない（F-11。断られた行は送る物ではないので、あっても「ない」に数える）。この間は、押しても何も出さない。
  const empty = cleanBody(body) === '' && summary.counted === 0
  // 「送信」を押せないとき：空・ログアウトの途中・アップロードが終わっていない（F-16「送る前」）。
  // 前のメッセージが片づいていない間は、押せるままにして、押した時に理由を出す（押せなくすると、入口の見張り（lib/repeatPress.ts）が
  // 押しを止めた時にも、何も知らせられない）。理由は 1 つだけで、アップロードの理由より先（K8）。
  const cannotSend = empty || loggingOut || (thin === null && summary.unfinished)
  // 止めた時の知らせ。薄いメッセージの様子が変わった・列が隠れた・入力欄が空になったら消す（ひとりでに次の理由は出さない）。
  const [held, setHeld] = useState<{ key: number; why: 'sending' | 'failed' } | null>(null)
  if (held !== null && (held.why !== thin || concealed || empty)) {
    setHeld(null)
  }

  // 止まった薄いメッセージがある間の、入力欄の上の文（K9。Q-1047）。
  const leftRef = useRef<HTMLParagraphElement>(null)
  // ボタンの列より上の箱（案内と添付）。低い画面で中を送れる間だけ、Tab で止まる。
  const aboveRef = useRef<HTMLDivElement>(null)
  const aboveStop = useScrollStop(aboveRef, '入力欄の知らせと添付')

  // @channel の確かめ（すぐ下）を開いているか。
  const [confirmChannel, setConfirmChannel] = useState(false)
  // @ の候補（F-18）。
  const suggest = useMentionSuggest({
    inputRef,
    body,
    onInsert,
    people: mention.people,
    loading: mention.loading,
    allowChannel: mention.channel !== null,
    onOpen: mention.onOpen,
    // 確かめを出している間は、候補を重ねない。
    disabled: confirmChannel && mention.channel !== null,
  })

  // @channel の確かめ（A-10・Q-171）を出しているか。
  // 開いたときに「やめる」へフォーカスを置くのは、ConfirmBox（initialFocus="cancel"。Enter のうっかりで全員を呼ばない）。
  // 文が変わって @channel がなくなったら、確かめは閉じる（確かめた中身と送る中身を食いちがわせない）。
  // 書き直しの途中で閉じる（効果の中で閉じると、1 回だけ古い確かめを描いてしまう）。
  if (confirmChannel && !findMentions(body).channel) {
    setConfirmChannel(false)
  }

  // 送る前に、6 人以上のチャンネルで @channel があれば確かめる。
  function trySend() {
    if (thin !== null && !cannotSend && !isLoggingOut(userId)) {
      // 前のメッセージが片づいていない。送らずに理由を出し、続きを書けるように入力欄へ戻す。
      suggest.dismiss()
      setHeld((prev) => ({ key: (prev?.key ?? 0) + 1, why: thin }))
      focusNoScroll(inputRef.current)
      // 低い窓で欄の上の文が切れていると、押しても何も出ないように見える。その時だけ、文が見える所まで動かす（Q-980）。あとからは動かさない（Q-981）。
      showWhole(leftRef.current)
      return
    }
    const channel = mention.channel
    // 送れないとき（アップロードの途中・本文も添付も空など）は、確かめを開かない（送らないので。理由は欄の上に出ている）。
    if (!cannotSend && channel !== null && channel.memberCount >= channelConfirmMin && findMentions(body).channel) {
      suggest.dismiss()
      setConfirmChannel(true)
      return
    }
    onSend()
  }

  // 確かめを閉じる（やめる・Esc・画面ごと移った）。やめる・Esc のあとに入力欄へ戻すのは、ConfirmBox の returnFocus。
  function closeConfirm() {
    setConfirmChannel(false)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    trySend()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 候補が開いていれば、上下・Enter・Tab・Esc は候補の操作に使う。
    if (suggest.onKeyDown(event)) {
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) {
      return
    }
    // 日本語の変換を決める Enter では送らない。
    if (isComposingKey(event)) {
      return
    }
    if (isNarrowScreen()) {
      // スマホの幅では、Enter は改行。送信はボタンだけ。
      return
    }
    event.preventDefault()
    if (event.repeat) {
      // 押し続けの Enter では送らない：絵文字・@ の候補を Enter で選ぶ・Enter でスレッドを開くと、押したままの Enter が
      // ここへ届き、書きかけの文が送られてしまう（Q-542）。
      return
    }
    trySend()
  }

  // 説明の文の id。本流とスレッドの列に 1 つずつ出るので、列ごとに分ける。
  const idBase = useId()
  const errorId = `${idBase}-error`
  const failedId = `${idBase}-failed`
  const waitingId = `${idBase}-waiting`
  const loggingOutId = `${idBase}-logging-out`
  const uploadingId = `${idBase}-uploading`
  // 入力欄が指す説明の文。出ている文だけを指す（ない文を指さない）。
  const describedBy = [
    error !== null ? errorId : null,
    thin === 'failed' ? failedId : null,
    loggingOut ? loggingOutId : null,
    uploading ? uploadingId : null,
  ]
    .filter((id) => id !== null)
    .join(' ')

  return (
    <form
      className={`composer${dragging ? ' composer-dragging' : ''}`}
      ref={formRef}
      onSubmit={handleSubmit}
      noValidate
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
    >
      {/* ボタンの列より上の物は、1 つの箱に入れる。会話の一覧を縮めても入りきらない低い画面では、この箱だけが縮んで中で送る
          （「送信」を画面の外へ押し出さない）。箱は下の端から見せる（CSS の column-reverse）ので、上に物が足されても、見えている所は動かない。 */}
      <div className="composer-above" ref={aboveRef} {...aboveStop}>
        <div className="composer-above-in">
          {/* 返事でひとりでに出る・消える案内は、全部ここ（欄の一番上）に置く。欄は下から積むので、ここが伸び縮みしても、
              下の見本の「×」・「閉じる」・「送信」は動かない（L-203。Q-1047）。ボタンの列より下に足してよいのは、押した瞬間の断りだけ。 */}
          <div className="composer-notes">
            {thin === 'failed' && (
              <div className="held-left">
                <p ref={leftRef} id={failedId} role="status" className={held === null ? 'info-box' : 'info-box held-on'}>
                  {FAILED_TEXT}
                </p>
                {held?.why === 'failed' && <LeftHeldMark key={held.key} again={held.key > 1} />}
              </div>
            )}
            {loggingOut && (
              <p id={loggingOutId} role="status" className="info-box">
                ログアウトしています。この間は、メッセージを送れません。
              </p>
            )}
            {!canRemember && <CannotRemember />}
          </div>
          <AttachmentPreviews
            userId={userId}
            slot={attachSlot}
            state={uploads}
            notice={<InterruptedNotice userId={userId} slot={attachSlot} state={uploads} />}
            fieldRef={inputRef}
            band={{ id: uploadingId, text: 'アップロードが終わると送信できます。', on: uploading }}
          />
        </div>
      </div>
      {dragging && (
        <p className="composer-drop-note" aria-hidden="true">
          ここに落として添付
        </p>
      )}
      {suggest.list}
      {/* @channel の確かめ（A-10）。入力欄のすぐ上に出す。出さない間も置いておく（閉じたあとに入力欄へ戻すため。ConfirmBox）。 */}
      <ConfirmBox
        open={confirmChannel && mention.channel !== null}
        className="mention-confirm"
        label="全員への通知の確かめ"
        question={`#${mention.channel?.name ?? ''} の ${mention.channel?.memberCount ?? 0} 人全員に通知します。送りますか？`}
        actLabel="送る"
        actKind="primary"
        initialFocus="cancel"
        onAct={() => {
          // 1 回だけ送る（2 回押しても、閉じたあとは押せない）。入力欄へは、閉じる前にその場で移す（入力欄はいつも画面にある）。
          focusNoScroll(inputRef.current)
          setConfirmChannel(false)
          onSend()
        }}
        onClose={closeConfirm}
        returnFocus={() => inputRef.current}
        // 同じ会話のまま移って閉じ、行き場がなくなったら入力欄へ（確かめを開いた所。Q-335）。
        onMoveFocusLost={() => focusNoScroll(inputRef.current)}
      />
      <div className="composer-row">
        {held?.why === 'sending' && <SendHeldNote key={held.key} />}
        {/* 入力欄の高さは CSS で決める（Q-434）：包みの ::after に今の文の写しを描き、textarea と同じマスに重ねる。
            JS で高さを書かないので、打っている間にカーソル・変換中の文字・欄の中の位置が動かない。上限は CSS の max-height。 */}
        <div className="grow-wrap" data-value={body}>
        <textarea
          ref={inputRef}
          aria-label={label}
          aria-describedby={describedBy !== '' ? describedBy : undefined}
          aria-invalid={error !== null}
          {...suggest.inputProps}
          rows={1}
          value={body}
          onChange={(e) => {
            suggest.onType()
            onChange(e)
          }}
          onPointerDown={(e) => noteFieldPressed(e.currentTarget)}
          onMouseDown={(e) => noteFieldPressed(e.currentTarget)}
          onFocus={(e) => {
            // 打ちかけの @ に戻ったら、候補をまた出す（Q-776）。カーソルの場所が決まってから読む。
            noteFieldFocused(e.currentTarget, suggest.onEnter)
          }}
          onKeyDown={handleKeyDown}
          onPaste={drop.onPaste}
          onKeyUp={(e) => {
            // キーでカーソルが動いたら（左右・上下・Home・PageUp など）、候補を読み直す。動かないキーなら、何も変わらない。
            // Tab だけは、欄に入った合図のほうで読む。
            if (e.key !== 'Tab') {
              suggest.onCaretMove()
            }
          }}
          onClick={suggest.onCaretMove}
          // 入力欄を離れたら、候補は閉じる（候補を押して決めるときは、押してもフォーカスが動かない作り）。
          onBlur={(e) => {
            noteFieldLeft(e.currentTarget)
            suggest.close()
          }}
          placeholder={placeholder}
        />
        </div>
        <button
          type="button"
          className="secondary composer-emoji"
          aria-label="絵文字を入れる"
          aria-expanded={emojiAnchor !== null}
          onClick={(e) => {
            if (emojiAnchor !== null) {
              // もう一度押して閉じた。押したボタンにフォーカスを置く（押してもフォーカスを取らないブラウザでは、
              // 部品の中にあったフォーカスが行き場をなくすため）。
              const button = e.currentTarget
              setEmojiAnchor(null)
              focusNoScroll(button)
              return
            }
            setEmojiAnchor(e.currentTarget)
          }}
        >
          <span aria-hidden="true">😀</span>
        </button>
        <AttachButton target={attachTarget} slot={attachSlot} />
        <button
          type="submit"
          // 前のメッセージが片づいていない間は、見た目だけ薄くする（押すと理由が出る。上の cannotSend）。押す前にも分かるように、説明を付ける。
          className={thin === null ? 'primary' : 'primary composer-held'}
          aria-describedby={thin === null ? undefined : thin === 'failed' ? failedId : waitingId}
          disabled={cannotSend}
        >
          送信
        </button>
      </div>
      {emojiAnchor !== null && (
        <EmojiPicker
          userId={userId}
          anchor={emojiAnchor}
          onPick={(emoji, stamp) => pickEmoji(emoji, null, stamp)}
          onClose={(reason) => pickEmoji(null, reason)}
          onVanish={(gone) => {
            // 入力欄が残っていれば入力欄へ、入力欄ごと消えたなら外側が行き先を決める。
            armComposerRescue(gone)
            onEmojiVanish(gone)
          }}
        />
      )}
      {error !== null && (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      )}
      {thin === 'sending' && (
        <p id={waitingId} className="visually-hidden">
          {SENDING_TEXT}
        </p>
      )}
    </form>
  )
}
