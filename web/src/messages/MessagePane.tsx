import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LeftoverFiles } from '../components/LeftoverFiles.tsx'
import type { ChangeEvent, FormEvent, KeyboardEvent, MouseEvent, RefObject } from 'react'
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
import { refocusAfterOutsidePress, type PickerCloseReason } from '../emoji/pickerClose.ts'
import { ReactionBar } from './ReactionBar.tsx'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { findMentions, mentionsMe } from '../lib/mentions.ts'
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
  draftBodyApartFromPending,
  forgetSentMessage,
  moveEditToLost,
  moveThreadDraftToLost,
  readMessageDraft,
  rebaseKept,
  sameLost,
  threadLostEditsOf,
  threadParentsWithText,
  writeEditDraft,
  writeMessageDraft,
  type DraftPlace,
  type EditDraft,
  type LostEdit,
} from '../lib/messageDrafts.ts'
import { formatLastReply, formatTime, toRows } from '../lib/messageRows.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { isLoggingOut } from '../lib/tabGuard.ts'
import { useRealtime } from '../realtime/context.ts'
import { useUnread } from '../unread/context.ts'
import { MessageBody } from './MessageBody.tsx'
import { DeleteDialog, EditBox } from './MessageEditParts.tsx'
import {
  deliver,
  ATTACHMENT_UNAVAILABLE_MESSAGE,
  DM_PARTNER_GONE_MESSAGE,
  isChannelReason,
  isInFlight,
  isOutboxFor,
  NOT_JOINED_MESSAGE,
  OUTBOX_EVENT,
  type OutboxDetail,
} from './outbox.ts'
import { clearComposerFocus, showComposerFor, wantsComposerFocus } from '../lib/composerFocus.ts'
import { MemberCard } from '../dms/MemberCard.tsx'
import { removeAttachment, type Attachment } from '../api/attachments.ts'
import {
  composeSlot,
  discardSlot,
  doneAttachments,
  editSlot,
  hasUnfinished,
  restoreAttachments,
  takeAll,
  type UploadTarget,
} from '../lib/attachmentUploads.ts'
import { MessageAttachments } from './MessageAttachments.tsx'
import { AttachButton, AttachmentPreviews, InterruptedNotice } from './AttachmentTray.tsx'
import { slotSummary, useAttachDrop, useUploadSlot } from './attachHooks.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useNameOf } from '../lib/roster.tsx'
import { PersonAvatar } from '../components/PersonAvatar.tsx'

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
      // これより新しいメッセージが、まだあるか。true の間が「途中を出している」（検索の結果から移った。F-19・Q-235）。
      // ふつうに開いたとき（新しい 50 件）は、いつも false。
      hasNewer: boolean
      // 新しい分の読み足し（「さらに新しいメッセージを読み込む」）の状態。
      newer: 'idle' | 'loading' | 'error'
    }

// 送って、まだ「送れた」と分かっていないメッセージ（画面には、薄く出す。C-07）。会話に 1 つまで（Q-38）。
//   sending：返事を待っている（「送っています…」）
//   failed：送れなかった（「送れませんでした」「もう一度送る」「取り消す」）
type Outbox = { body: string; clientKey: string; attachments?: Attachment[]; status: 'sending' | 'failed' }

// フォーカスの行き先。input は入力欄、list はメッセージの枠、
// notFound は、入力欄がなくなったあとに出るもの（「この会話は見つかりません。」の文か、「参加する」のボタン）。
type FocusTarget = 'input' | 'list' | 'notFound'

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

// 編集の欄の、出しているもの（文と版は、書きかけと一緒に覚える。こちらは画面の中だけ）。
type EditUi = {
  // 返事を待っている間。
  saving: boolean
  // 欄の下に出す理由。
  error: string | null
  // ほかの画面で直されていたときの、今の本文（Q-94）。
  conflict: string | null
  // 編集中に、ほかのメッセージの「編集」を押した。
  busyNote: boolean
}
const EDIT_UI_IDLE: EditUi = { saving: false, error: null, conflict: null, busyNote: false }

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

// リアクションの、メッセージごとの状態（F-17「返事を待つ間」「できなかったとき」）。
type ReactUi = {
  // 返事を待っている絵文字（そのボタンを押せない見た目にし、「返事を待っています…」を結び付ける）。
  pending: string[]
  error: string | null
  // error が、入っていない会話で押したときに画面が出した「このチャンネルに入っていません」か（Q-148）。
  // そのあと会話に入ったら、この文だけを隠す。サーバーが返した同じ文（一覧が古くて「入っている」と見えていた）は、
  // 次に押すまで出し続ける（隠すと、押しても何も起きず理由も出ない、になる）。
  notJoinedHere: boolean
}
const REACT_UI_IDLE: ReactUi = { pending: [], error: null, notJoinedHere: false }

// リアクションが届かない・サーバーの中の失敗のときの文（F-17「できなかったとき」）。
const REACT_ADD_FAILED = 'リアクションを付けられませんでした。少ししてから、もう一度試してください。'
const REACT_REMOVE_FAILED = 'リアクションを取り消せませんでした。少ししてから、もう一度試してください。'
// 入っていないパブリックチャンネルで押したとき（Q-148。サーバーの断りの文と同じ）。
const REACT_NOT_JOINED = 'このチャンネルに入っていません'


// 保存・削除が届かなかった・サーバーの中の失敗のときの文（F-13「画面に出す文」）。
const SAVE_FAILED = '保存できませんでした。少ししてから、もう一度試してください。'
const DELETE_FAILED = '削除できませんでした。少ししてから、もう一度試してください。'

// 編集・削除の断りを、出す文に直す。fallback は、届かない・サーバーの中の失敗のときの文。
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

// 一番下の近くを見ているとみなす、下からの長さ。
const STICK_TO_BOTTOM_PX = 40
// 一番上の近くまで来たとみなす、上からの長さ。ここまで来たら、古い分を読みにいく。
const LOAD_OLDER_PX = 80
// 検索の結果から移った先を、目立たせておく長さ（F-19「出し方」）。
const JUMP_HIGHLIGHT_MS = 3000
// 新しい分の取り直しに失敗したとき、もう一度聞くまでに待つ長さ。失敗が続くたびに、次の段へ進む（最後の段が上限）。
const REFRESH_RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]

export function MessagePane({
  user,
  workspaceId,
  conversationId,
  joined,
  canDeleteOthers,
  onFocusHeading,
  onChannelsStale,
  parentId = null,
  onOpenThread,
  openThreadId = null,
  dmPartnerGone = false,
  onStartedDm,
  concealed = false,
  mentionScope,
  jumpTo = null,
  onJumpSettled,
}: {
  // 検索の結果から移ったときの、そのメッセージの通し番号（本流は場所の at、スレッドの列は thread_at）。
  // 渡すと、新しい 50 件ではなく、そのメッセージのまわりを出す（F-19「途中を出している会話の列」・Q-235）。
  // 呼ぶ側は、移る先が変わったら key を変えて作り直す（前の移る先のための返事を使わないため。Q-242）。
  jumpTo?: number | null
  // 途中を出すのをやめて、ふつうの動きに戻ったとき（最新まで届いた・最新を読み直した）に呼ぶ。
  // 外側が、場所から at（thread_at）を外す（読み込み直すたびに昔の位置へ戻さないため。Q-239）。作り直しはしない。
  onJumpSettled?: () => void
  // @ の候補と @channel の確かめ（F-18・A-10）に使う、会話の様子。渡さないときは、候補に自分だけを出す。
  mentionScope?: MentionScope
  // この列が隠れているか（スマホの幅で、スレッドの列を代わりに出している）。隠れている間は既読にしない（Q-152）。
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
  const [channelPeople, setChannelPeople] = useState<MentionPerson[]>([])
  const peopleAbortRef = useRef<AbortController | null>(null)
  const loadMentionPeople = useCallback(() => {
    if (mentionScope?.kind !== 'channel') {
      return
    }
    peopleAbortRef.current?.abort()
    const controller = new AbortController()
    peopleAbortRef.current = controller
    void fetchChannelMembers(workspaceId, conversationId, controller.signal).then((result) => {
      if (controller.signal.aborted || !result.ok) {
        return
      }
      setChannelPeople(result.data.members)
    })
  }, [mentionScope?.kind, workspaceId, conversationId])
  useEffect(() => () => peopleAbortRef.current?.abort(), [])
  const composerMention = useMemo<ComposerMention>(
    () => ({
      people: dmPeople ?? (channelPeople.length > 0 ? channelPeople : [self]),
      // @channel は、チャンネルの本流の入力欄だけ（Q-170）。
      channel:
        !threadMode && mentionScope?.kind === 'channel'
          ? { name: mentionScope.name, memberCount: mentionScope.memberCount }
          : null,
      onOpen: loadMentionPeople,
    }),
    [dmPeople, channelPeople, self, threadMode, mentionScope, loadMentionPeople],
  )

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

  // ---- 途中を出す（検索の結果から移った。F-19「途中を出している会話の列」・Q-235） ----
  // 今、まわりを読みにいく通し番号。ふつうの動きに戻ったら null（そのあとの「もう一度試す」は、新しい 50 件を読む）。
  // 移る先は、作ったときの値を使う。外側は、移る先が変わったら作り直す。途中を出すのをやめて at を外したあとに
  // 渡される null で、開いたときの読み込みが動き直さないようにする（動き直すと、見ていた所を新しい 50 件で置き換えてしまう）。
  const [initialJump] = useState(jumpTo)
  const jumpRef = useRef<number | null>(initialJump)
  // 途中を出しているか（新しい側にまだある）。一覧の状態（hasNewer）と同じだが、あとから動く処理（取り直し・知らせ）が
  // 画面の書き換えを待たずに読めるよう、変えるときに一緒に書く。
  const middleRef = useRef(false)
  // 移った先：目立たせて見せる行（見つからなければ null）・見つからないの文を出すか。nonce は出し直しの合図。
  const [jumpView, setJumpView] = useState<{ targetId: number | null; missing: boolean; nonce: number } | null>(null)
  // 人がスクロールしたか（ホイール・指・キー・スクロールバー）。それまでは、画像が読めて高さが変わっても、
  // 移った先を見える所に保つ。新しい分の読み足しも、人がスクロールしたときだけ（画面が自分で動かしたときは読まない）。
  const userScrolledRef = useRef(false)
  // 「最新のメッセージへ」の読み直しの状態。
  const [latestLoad, setLatestLoad] = useState<'idle' | 'loading' | 'error'>('idle')
  const latestLoadingRef = useRef(false)
  // 送れたあとの最新の読み直しを、間を空けてもう一度読む待ちと、続けて失敗した回数（下の scheduleLatestRetry）。
  const latestRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestFailuresRef = useRef(0)
  // 人が押した「最新のメッセージへ」の読み込みの最中に、自分の送信が送れた・取り消した。その読み込みが失敗したら、
  // 送れたあとの読み直しと同じく、自動でもう一度読む（送った文がまだ出ていないため。Q-247）。
  const ownSendPendingRef = useRef(false)
  // 読み込みを頼んだときに、フォーカスがあった所（押したボタン・検索の結果のリンク・どこにもない。下の mayTakeFocus）。
  const focusAtLoadRef = useRef<Element | null>(null)
  // 一覧を読み直す（最新へ）たびに 1 つ進める番号。読み足し・古い分は、頼んだときの番号を覚えておき、
  // 返事が来たときに番号が進んでいたら、その返事を使わない（最新の一覧に古い時点の分が混ざって、間が空く・消えるため。F-19）。
  const pageGenRef = useRef(0)
  // 古い分・新しい分を読んでいる最中か（2 回押しで二重に読まない）。
  const olderLoadingRef = useRef(false)
  const newerLoadingRef = useRef(false)
  // 開いたときの読み込みが終わる前に、自分の送信が送れた（Q-240）。読めたら、途中のままにせず最新を読み直す。
  const latestAfterLoadRef = useRef(false)
  // 「最新のメッセージへ」と同じ読み直し（下で入れる）。focusList は、読めたらメッセージの枠へフォーカスを移すか
  // （ボタンを押したときは移す。送れたときは、入力欄に残す）。
  const goLatestRef = useRef<(focusList: boolean) => Promise<void>>(async () => {})
  // まわりを読んだときの「どこまで読んだか」。読み足して最初の未読が出てきたら、そこに線を引く（Q-159）。
  const jumpReadSeqRef = useRef<number | null>(null)
  const onJumpSettledRef = useRef(onJumpSettled)
  useEffect(() => {
    onJumpSettledRef.current = onJumpSettled
  }, [onJumpSettled])
  // ふつうの動きに戻す（最新まで届いた・最新を読み直した・送れた）。外側が、場所から at を外す。1 回だけ知らせる。
  const settledRef = useRef(false)
  const settleJump = useCallback(() => {
    jumpRef.current = null
    middleRef.current = false
    if (!settledRef.current && initialJump !== null) {
      settledRef.current = true
      onJumpSettledRef.current?.()
    }
  }, [initialJump])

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
  // 送ったときに「返信先のメッセージは削除されました」と断られた（親の形が届く前でも、入力欄を消す）。
  const [parentRejected, setParentRejected] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  // 一番下を見ているか。見ているときだけ、新しいメッセージが来たら下へ送る
  // （古いところを読んでいる人を、勝手に下へ動かさない）。
  const stickToBottomRef = useRef(true)

  // ---- 既読（F-41。本流の列だけ。スレッドの列からは既読にしない＝Q-152） ----
  // 「出し終えた」通し番号（Q-153）。本流の新しい分と、変わったもの（返信など）は別々に読むので、
  // それぞれの読み込みの返事に付く「その瞬間の会話の一番新しい通し番号」を覚え、小さいほうまでを既読にする
  // （片方だけ読めた瞬間に、もう片方にしか入っていないメッセージを、出す前に既読にしない）。
  //   seenAfterRef：本流を、新しいほうの端まで読み終えた読み込み（開いたとき・新しい分）の番号
  //   seenChangesRef：変わったものを、最後まで読み終えた読み込み（開いたとき・変わったもの）の番号
  const seenAfterRef = useRef(0)
  const seenChangesRef = useRef(0)
  // 覚えた番号が進んだら 1 増える（「既読になるとき」を確かめ直す合図）。
  const [seenVersion, setSeenVersion] = useState(0)
  const noteSeen = useCallback((which: 'after' | 'changes' | 'both', lastSeq: number | null) => {
    // 番号を返さない古いサーバーの返事は、使わない（どこまで出したか分からないため）。
    if (lastSeq === null) {
      return
    }
    if (which !== 'changes') {
      seenAfterRef.current = Math.max(seenAfterRef.current, lastSeq)
    }
    if (which !== 'after') {
      seenChangesRef.current = Math.max(seenChangesRef.current, lastSeq)
    }
    setSeenVersion((n) => n + 1)
  }, [])
  // この列で、自分が読んだ一番大きい番号（開いたときの「どこまで読んだか」か、この列が既読にした番号）。
  // 見ていない間に届いたメッセージに「ここから未読」の線を引く場所に使う。
  const readUpToRef = useRef(0)
  // 開いたときの読み込みで、会話に入っていると分かったか（入っていない会話には、線を引かない。Q-159）。
  const countsUnreadRef = useRef(false)
  // 「ここから未読」の線を、この通し番号より後の、ほかの人の最初のメッセージの前に引く。null は引かない。
  // 一度決めたら、この列を開いている間は動かさない（Q-159）。
  const [unreadLineAfter, setUnreadLineAfter] = useState<number | null>(null)
  const { markRead, retryTick } = useUnread()
  // 今この列を「見ている」か（Q-152）：列が隠れていない・タブが見えている・ブラウザの窓にフォーカスがある・一番下まで送られている。
  const concealedRef = useRef(concealed)
  useLayoutEffect(() => {
    concealedRef.current = concealed
  }, [concealed])
  const isWatching = useCallback(
    () =>
      !concealedRef.current &&
      document.visibilityState === 'visible' &&
      document.hasFocus() &&
      stickToBottomRef.current &&
      // 途中を出している間は、一番下に見えているのが最新ではないので、見ていることにしない（F-19）。
      !middleRef.current,
    [],
  )

  // 開いたときの読み込みの最中に、つながり直した（resync）。読み込みが通信の失敗で終わったら、
  // 「もう一度試す」を押してもらうのを待たずに読み直す（エラーの画面のときに届いた resync と同じ扱い。F-19 の表 L2×E7×R3）。
  const resyncDuringLoadRef = useRef(false)
  // ---- 開いたときの読み込み（新しい 50 件。移る先があれば、そのまわり） ----
  useEffect(() => {
    const controller = new AbortController()
    resyncDuringLoadRef.current = false
    // 一覧を読み直す。これより前に頼んだ古い分・読み足しの返事は使わない（新しい一覧に、古い一覧の続きが混ざるため）。
    // 待っている印も下ろす（捨てる返事を待って、ボタンが押しても何もしない、にしない）。
    pageGenRef.current += 1
    olderLoadingRef.current = false
    newerLoadingRef.current = false
    focusAtLoadRef.current = document.activeElement
    // 移る先は、読み直し（「もう一度試す」・つながった）でも同じまわりを読む。ふつうの動きに戻ったあとは、新しい 50 件。
    const jumpSeq = jumpRef.current
    const range: MessageRange = jumpSeq === null ? { kind: 'latest' } : { kind: 'around', seq: jumpSeq }
    loadPage(range, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) {
          return
        }
        if (result.ok) {
          const { messages, hasOlder, hasNewer, lastChange, parent, lastSeq, readSeq } = result.data
          // まわりを読んで、まだ新しい側にある＝途中を出す。新しい側までもう出ていれば、ふつうの動きと同じ。
          const middle = jumpSeq !== null && hasNewer
          middleRef.current = middle
          syncedSeqRef.current = messages.length > 0 ? messages[messages.length - 1].seq : 0
          if (parentId === null) {
            // 開いたときの読み込みは、本流の新しい端と、その瞬間の返信の数を両方読んでいる（どちらも出し終えた）。
            // 途中を出しているときは、新しい端をまだ出していないので、出し終えたことにしない（既読にしない。Q-153）。
            if (!middle) {
              noteSeen('both', lastSeq)
            }
            if (readSeq !== null) {
              countsUnreadRef.current = true
              readUpToRef.current = Math.max(readUpToRef.current, readSeq)
              if (middle) {
                jumpReadSeqRef.current = readSeq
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
          if (jumpSeq === null) {
            // 読めたら、一番下（新しいところ）を見せる。
            stickToBottomRef.current = true
          } else {
            // 移った先を見せる（下の「移った先を見せる」）。一番下へは飛ばさない（新しい側までもう出ていても。F-19）。
            stickToBottomRef.current = false
            const target = messages.find((m) => m.seq === jumpSeq)
            if (parent !== undefined && parent.deleted && messages.length === 0) {
              // スレッドの親が消され、返信もない。F-14 の「このメッセージは削除されました。」だけを出す
              // （thread_at のないときと同じ出し方。見つからないの文を重ねない。F-19「スレッド」）。
              setJumpView(null)
            } else {
              setJumpView((prev) => ({ targetId: target?.id ?? null, missing: target === undefined, nonce: (prev?.nonce ?? 0) + 1 }))
            }
          }
          setState({
            status: 'ready',
            messages: applyKnownChanges(messages, knownRef.current),
            hasOlder,
            older: 'idle',
            hasNewer: middle,
            newer: 'idle',
          })
          if (jumpSeq !== null && !middle) {
            // まわりを読んだら、もう一番新しいところまで出ていた。ふつうの動きに戻す（場所から at を外す）。
            // 読み込みの間に送れていた分は、読み込みのあとの取り直し（refreshAfterLoadRef）が出す。
            latestAfterLoadRef.current = false
            settleJump()
          } else if (middle && latestAfterLoadRef.current) {
            // 読み込みの間に、自分の送信が送れていた。途中のままにせず、最新を読み直して見せる（Q-240）。
            latestAfterLoadRef.current = false
            void goLatestRef.current(false)
          }
        } else if (result.error.kind === 'http' && result.error.code === 'not_found') {
          setState({ status: 'notFound' })
          // 一覧にはあるのに、開けなかった（ほかのタブで抜けた、など）。一覧を読み直してもらう。
          // スレッドの「見つかりません」は、ふつうは親の番号が違うだけ（チャンネルは読める）。それでも、
          // チャンネルから抜けていたのかもしれないので、一覧は読み直してもらう（読み直すだけで、害はない）。
          staleRef.current()
        } else if (result.error.kind === 'http' && result.error.code === 'channel_deleted') {
          setState({ status: 'deleted' })
          staleRef.current()
        } else {
          const failure = loadFailureOf(result.error.kind === 'http' ? result.error.code : undefined)
          if (latestAfterLoadRef.current) {
            // 読み込みの間に、自分の送信が送れていた。次の読み込みは最新にする（上の afterOwnSend と同じ）。
            latestAfterLoadRef.current = false
            settleJump()
          }
          if (failure === 'network' && resyncDuringLoadRef.current) {
            // 待つ間につながり直していた。通信は戻ったので、同じところをもう 1 回読む。
            resyncDuringLoadRef.current = false
            setReloadCount((n) => n + 1)
            return
          }
          setState({ status: 'error', failure })
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return
        }
        if (latestAfterLoadRef.current) {
          latestAfterLoadRef.current = false
          settleJump()
        }
        if (resyncDuringLoadRef.current) {
          resyncDuringLoadRef.current = false
          setReloadCount((n) => n + 1)
          return
        }
        setState({ status: 'error', failure: 'network' })
      })
    return () => controller.abort()
  }, [loadPage, takeParent, reloadCount, parentId, noteSeen, user.id, settleJump])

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
  // 新しい分を読むボタンと「最新のメッセージへ」（途中を出している間）。最新まで届いて消えたら、メッセージの枠へ（F-19）。
  const newerBoxRef = useVanishWatch(rescueFocusRef, 'list')
  const latestBoxRef = useVanishWatch(rescueFocusRef, 'list')
  // 送れなかったメッセージの「もう一度送る」「取り消す」。消えたら、入力欄へ。
  const failedBoxRef = useVanishWatch(rescueFocusRef, 'input')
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
    if (active === focusAtLoadRef.current) {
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
    return active.closest('.ws-messages') !== null || /^H[1-6]$/.test(active.tagName)
  }, [threadMode])
  // メッセージの枠へ移す決まりのときの行き先。枠が Tab の止まり場所でない（0 件・画面が替わった）なら、
  // 入力欄 → （本流で入力欄がないとき）見つからない・参加する・相手がいないの知らせ → 会話の名前（スレッドなら見出し）の順。
  // 0 件の枠には tabindex がなく、focus() が効かずに body に落ちるため（F-19「メッセージの枠へ移す決まりのとき」）。
  const focusListOrNext = useCallback(() => {
    const list = listRef.current
    if (list !== null && list.hasAttribute('tabindex')) {
      list.focus()
      return
    }
    if (inputRef.current !== null) {
      inputRef.current.focus()
      return
    }
    const notice = threadMode ? null : (notFoundRef.current ?? joinButtonRef.current ?? goneTextRef.current)
    if (notice !== null) {
      notice.focus()
    } else {
      onFocusHeading()
    }
  }, [threadMode, onFocusHeading])
  // 表示名を押して出した札。札を開いたメッセージが消された・名前の出ない行に変わったなどで、札ごと消えたら、メッセージの枠へ。
  const cardBoxRef = useVanishWatch(rescueFocusRef, 'list')
  useLayoutEffect(() => {
    const target = rescueFocusRef.current
    if (target === null) {
      return
    }
    rescueFocusRef.current = null
    // 本当に消えたなら、フォーカスはページ全体（body）に落ちている。まだどこかにあるなら、移さない。
    // （開発中の StrictMode は、部品をいったん外したことにして ref を null で呼ぶが、画面からは外さない。
    //  そのときに「消えた」と見て移すと、開いたときに入れた返信の入力欄から、見出しへ取り上げてしまう。12-11 に実物の画面で見つけた）
    const active = document.activeElement
    if (active !== null && active !== document.body) {
      return
    }
    if (target === 'input' && inputRef.current !== null) {
      inputRef.current.focus()
    } else if (target === 'list') {
      focusListOrNext()
    } else if (threadMode) {
      // スレッドの列で、返信の入力欄がなくなった（親が消えた・見つからない）。スレッドの列の見出しへ（F-14「押したものが消えるとき」）。
      onFocusHeading()
    } else {
      // 入力欄がもうない。会話が見つからない・削除されたときは、その知らせの文へ、
      // 入っていないと分かったときは、「参加する」のボタンへ移す。
      // DM の相手がいないと分かって、入力欄が「この人はワークスペースにいません」に変わったときは、その文へ。
      ;(notFoundRef.current ?? joinButtonRef.current ?? goneTextRef.current)?.focus()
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
    setState((prev) => {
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
  }, [takeParent])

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
  // 次の回で、新しい分（通し番号の先）も聞くか。変わったものだけを頼まれたときは立てない。
  // スレッドの列では、変わったものの中に「親が変わった・この親への新しい返信」があったときにも立てる
  // （返信は message_changed でしか知らせが来ないので、それを見て返信の新しい分を取り直す。F-14「ほかの画面へ届ける」）。
  const needAfterRef = useRef(false)

  const refreshNew = useCallback(async (kind: RefreshKind = 'full') => {
    if (kind === 'full') {
      needAfterRef.current = true
    }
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
    // 取り直せなかったときの扱い。出ている分は変えない。
    // 届かない・サーバーの中の失敗は、間を空けてもう一度聞く（知らせを受けたのに出ない、を残さない）。
    // 「見つかりません」「ログインが切れている」などは、聞き直しても変わらないので、繰り返さない。
    const failedWith = (err: ApiError): 'retry' | 'stop' => {
      if (err.kind === 'http' && (err.code === 'channel_deleted' || err.code === 'not_found')) {
        // 開いている間に、チャンネルが削除された・読めなくなった（ほかのタブで抜けた）。
        // 出ている一覧を「まだ読める」ように見せ続けない。外側に、チャンネルの一覧を読み直してもらう
        // （外側が、全員のチャンネルへ移して、知らせを出す）。
        setState({ status: err.code === 'channel_deleted' ? 'deleted' : 'notFound' })
        staleRef.current()
      }
      return err.kind === 'network' || err.status >= 500 ? 'retry' : 'stop'
    }
    try {
      do {
        refreshAgainRef.current = false
        outcome = 'ok'
        // 1 回に 50 件まで。まだ先があれば、続きを聞く。
        // 聞けなかったときは、印を戻す（間を空けてもう一度聞くとき、新しい分も聞き直す）。
        // 途中を出している間は、新しい分を最新まで読み続けない（間が抜けるので、足さない。F-19・Q-235）。
        // 変わったもの（編集・削除・返信の数・リアクション）だけを聞く。呼ぶ所（知らせ・つなぎ直し・タブに戻った・
        // 自分の編集など）が多いので、1 か所のここで止める。
        const wantAfter = needAfterRef.current && !middleRef.current
        needAfterRef.current = false
        while (wantAfter) {
          const signal = abortRef.current?.signal
          const result = await loadPage({ kind: 'after', seq: syncedSeqRef.current }, signal)
          if (signal?.aborted === true) {
            outcome = 'stop'
            return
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
            setState((prev) => (prev.status === 'ready' ? { ...prev, messages: mergeKnown(prev.messages, messages) } : prev))
            // 見ていない間に、ほかの人のメッセージが届いた。線がまだなければ、自分が読んだところの後に引く（Q-159）。
            if (parentId === null && countsUnreadRef.current && !isWatching()) {
              const base = readUpToRef.current
              if (messages.some((m) => m.seq > base && m.userId !== user.id && !m.deleted)) {
                setUnreadLineAfter((prev) => prev ?? base)
              }
            }
          }
          if (!hasNewer || messages.length === 0) {
            // 本流を、新しいほうの端まで読み終えた（Q-153）。
            if (parentId === null) {
              noteSeen('after', lastSeq)
            }
            break
          }
        }
        // 続けて、覚えた番号より後に変わったもの（編集・削除）を聞く（Q-93）。1 回に 50 件まで、まだ先があれば続ける。
        // 新しい分の取り直しと同じ時に動かす（つながった・タブに戻った・知らせを受けた、のどれでも、変化も取りこぼさない）。
        while (outcome === 'ok' && changeCursorRef.current !== null) {
          const signal = abortRef.current?.signal
          const cursor: number = changeCursorRef.current
          const result = await fetchChanges(workspaceId, conversationId, cursor, signal)
          if (signal?.aborted === true) {
            outcome = 'stop'
            return
          }
          if (!result.ok) {
            outcome = failedWith(result.error)
            break
          }
          const { messages: changed, hasMore, lastSeq: changesLastSeq } = result.data
          if (changed.length > 0) {
            rememberChanges(knownRef.current, changed)
            changeCursorRef.current = Math.max(changeCursorRef.current ?? cursor, ...changed.map((m) => m.changeSeq))
            // 本流：消えて返信も 0 件になった親の、閉じたスレッドに残っている文を、知らせの枠へ移す（Q-125）。
            moveClosedThreadRef.current(changed.filter((m) => m.parentId === null && isGoneParent(m)).map((m) => m.id))
            applyKnownToList()
            // スレッドの列：親が変わった（返信が入った・消えた・直された）か、まだ出ていない返信が入っていたら、
            // 返信の新しい分を取り直す。ほかの親への返信だけなら、聞かない（F-14「ほかの画面へ届ける」）。
            // 途中を出している間は、返信を足さない（F-14「ほかの画面へ届ける」の例外。F-19）。
            if (
              parentId !== null &&
              !middleRef.current &&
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
              if (changesLastSeq !== null && changesLastSeq > seenAfterRef.current && !middleRef.current) {
                needAfterRef.current = true
              }
            }
            break
          }
        }
        // 頼まれ直した・新しい分を聞く印が立った（上の返信の見つけ方）。もう 1 回まわす。
        // 聞けなかった回は、ここで止めて、間を空けてからもう一度聞く（下の finally）。
      } while (refreshAgainRef.current || (outcome === 'ok' && needAfterRef.current))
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
  }, [workspaceId, conversationId, parentId, loadPage, takeParent, mergeKnown, applyKnownToList, noteSeen, isWatching, user.id])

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
        if (stateRef.current.status === 'loading') {
          resyncDuringLoadRef.current = true
        }
        void refreshNew()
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
          void refreshNew('changes')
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
        void refreshNew()
      }
    })
  }, [subscribe, refreshNew, retry, workspaceId, conversationId, parentId])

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
  // 古い分を上に足す直前の、スクロールの場所。足したあと、見ていた場所が動かないように直すのに使う。
  const anchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)

  const loadOlder = useCallback(async () => {
    const current = stateRef.current
    // 最新を読み直している間は、始めない（返事が最新の一覧に混ざって、間が空くため。F-19）。
    if (
      current.status !== 'ready' ||
      !current.hasOlder ||
      current.messages.length === 0 ||
      olderLoadingRef.current ||
      latestLoadingRef.current
    ) {
      return
    }
    olderLoadingRef.current = true
    setState((prev) => (prev.status === 'ready' ? { ...prev, older: 'loading' } : prev))
    const signal = abortRef.current?.signal
    const gen = pageGenRef.current
    try {
      const result = await loadPage({ kind: 'before', seq: current.messages[0].seq }, signal)
      if (signal?.aborted === true) {
        return
      }
      if (pageGenRef.current !== gen) {
        // 待つ間に最新を読み直した。この返事は使わない（ボタンの見た目は、最新の読み直しが戻す）。
        return
      }
      if (result.ok) {
        const list = listRef.current
        if (list !== null) {
          anchorRef.current = { scrollHeight: list.scrollHeight, scrollTop: list.scrollTop }
        }
        const { messages, hasOlder, parent } = result.data
        if (parent !== undefined) {
          takeParent(parent)
        }
        setState((prev) =>
          prev.status === 'ready' ? { ...prev, messages: mergeKnown(prev.messages, messages), hasOlder, older: 'idle' } : prev,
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
      // 捨てた返事（番号が進んだ）は、新しく頼んだ読み込みの印を下ろさない。
      if (pageGenRef.current === gen) {
        olderLoadingRef.current = false
      }
    }
  }, [loadPage, takeParent, mergeKnown])

  // 読み足し・最新の読み直しが、通信ではなく、会話が読めなくなった理由で断られた。
  // 開いている会話のほかの読み込みと同じ出し方にする（F-11「読み込めなかったとき」。F-19）。
  // 戻り値は、その出し方に変えたか（変えなかったら、呼んだ側が「もう一度試す」を出す）。
  const showGoneIfSo = useCallback((err: ApiError): boolean => {
    if (err.kind === 'http' && (err.code === 'channel_deleted' || err.code === 'not_found')) {
      middleRef.current = false
      setState({ status: err.code === 'channel_deleted' ? 'deleted' : 'notFound' })
      staleRef.current()
      return true
    }
    // ログインが切れた・人が変わった（C-11）：開いたときの読み込みが同じ理由で失敗したときと同じく、理由の文と「もう一度試す」。
    // 「通信を確かめて」とは出さない（通信のせいではないため）。ログインの確かめ直しは、呼び出しの共通の部分が始めている。
    // 「もう一度試す」は、移る先のまわりを読み直す（まだ at を外していないため）。
    if (err.kind === 'http' && (err.code === 'unauthenticated' || err.code === 'user_changed')) {
      middleRef.current = false
      setState({ status: 'error', failure: loadFailureOf(err.code) })
      return true
    }
    return false
  }, [])

  // ---- 新しい分の読み足し（途中を出している間。F-19「さらに新しいメッセージを読み込む」） ----
  const loadNewer = useCallback(async () => {
    const current = stateRef.current
    if (current.status !== 'ready' || !current.hasNewer || newerLoadingRef.current || latestLoadingRef.current) {
      return
    }
    newerLoadingRef.current = true
    focusAtLoadRef.current = document.activeElement
    setState((prev) => (prev.status === 'ready' ? { ...prev, newer: 'loading' } : prev))
    const signal = abortRef.current?.signal
    const gen = pageGenRef.current
    try {
      const result = await loadPage({ kind: 'after', seq: syncedSeqRef.current }, signal)
      // 待っている間に、最新を読み直した（読み直しの最中もふくむ。もう途中ではない）。この返事は使わない。
      if (signal?.aborted === true || !middleRef.current || pageGenRef.current !== gen) {
        // 今は、途中でなくなる道ではいつも一覧ごと置き換わり、見た目も戻る。それでも、置き換えない道が
        // あとから増えたときに「読み込み中」のまま押せない、にならないよう、自分の分だけ戻しておく。
        if (signal?.aborted !== true && pageGenRef.current === gen) {
          setState((prev) => (prev.status === 'ready' && prev.newer === 'loading' ? { ...prev, newer: 'idle' } : prev))
        }
        return
      }
      if (!result.ok) {
        if (!showGoneIfSo(result.error)) {
          setState((prev) => (prev.status === 'ready' ? { ...prev, newer: 'error' } : prev))
        }
        return
      }
      const { messages, hasNewer, parent, lastSeq } = result.data
      if (parent !== undefined) {
        takeParent(parent)
      }
      if (messages.length > 0) {
        syncedSeqRef.current = messages[messages.length - 1].seq
      }
      // 最初の未読が、読み足した分に出てきた。まわりを読んだときの「どこまで読んだか」で線を引く（Q-159）。
      const readSeq = jumpReadSeqRef.current
      if (
        parentId === null &&
        readSeq !== null &&
        messages.some((m) => m.seq > readSeq && m.userId !== user.id && !m.deleted)
      ) {
        setUnreadLineAfter((prev) => prev ?? readSeq)
      }
      const reached = !hasNewer || messages.length === 0
      if (reached) {
        // 一番新しいところまで出た。ここからは、ふつうの動き（届いた発言を足す・一番下にいれば既読）。
        middleRef.current = false
      }
      setState((prev) =>
        prev.status === 'ready'
          ? { ...prev, messages: mergeKnown(prev.messages, messages), hasNewer: !reached, newer: 'idle' }
          : prev,
      )
      if (reached) {
        if (parentId === null) {
          // 本流を、新しいほうの端まで読み終えた（Q-153）。
          noteSeen('after', lastSeq)
        }
        settleJump()
        // 途中の間に足さなかった知らせを読み落とさないよう、1 回取り直す（F-19）。
        void refreshNewRef.current()
      }
    } catch (err) {
      if (!isAbortError(err)) {
        setState((prev) => (prev.status === 'ready' ? { ...prev, newer: 'error' } : prev))
      }
    } finally {
      // 捨てた返事（番号が進んだ）は、新しく頼んだ読み込みの印を下ろさない。
      if (pageGenRef.current === gen) {
        newerLoadingRef.current = false
      }
    }
  }, [loadPage, takeParent, mergeKnown, noteSeen, settleJump, showGoneIfSo, parentId, user.id])

  // ---- 最新のメッセージへ（途中を出している間。F-19「最新のメッセージへ」・Q-240） ----
  // ふつうに開いたときと同じく、新しい 50 件を読み直して一番下を出す。
  const [focusListSoon, setFocusListSoon] = useState(0)
  const scheduleLatestRetry = useCallback(() => {
    if (abortRef.current?.signal.aborted === true) {
      return
    }
    const step = Math.min(latestFailuresRef.current, REFRESH_RETRY_STEPS_MS.length - 1)
    latestFailuresRef.current += 1
    latestRetryTimerRef.current = setTimeout(() => {
      latestRetryTimerRef.current = null
      // まだ途中を出しているときだけ（その間に人が押して読めた・ほかの道で最新になったなら、もう要らない）。
      if (middleRef.current) {
        void goLatestRef.current(false)
      }
    }, REFRESH_RETRY_STEPS_MS[step])
  }, [])
  // この画面が消えたら、待っている「もう一度読む」をやめる。
  useEffect(() => {
    return () => {
      if (latestRetryTimerRef.current !== null) {
        clearTimeout(latestRetryTimerRef.current)
        latestRetryTimerRef.current = null
      }
    }
  }, [])
  // 最新の読み直しが失敗した。待つ間に返事を捨てた読み足し・古い分の「読み込み中」を、押せる見た目に戻す。
  const releaseOtherLoads = useCallback(() => {
    setState((prev) =>
      prev.status === 'ready'
        ? { ...prev, older: prev.older === 'loading' ? 'idle' : prev.older, newer: prev.newer === 'loading' ? 'idle' : prev.newer }
        : prev,
    )
  }, [])
  // 送れたあと（focusList が false）の最新の読み直しが、通信の失敗で終わったときの、もう一度読む待ち（Q-247）。
  // 送った文は、薄いメッセージが消えて一覧にもまだ出ていない。押さずに待っても出るよう、取り直しと同じ間隔（2・4・8・16・30 秒）で読み直す
  // （送れなかったと思って打ち直し、同じ文が 2 つになるのを防ぐ）。
  const goLatest = useCallback(
    async (focusList: boolean) => {
      if (latestLoadingRef.current) {
        return
      }
      // 待っている「もう一度読む」は、今読むのでやめる（ボタンを押したときも）。
      if (latestRetryTimerRef.current !== null) {
        clearTimeout(latestRetryTimerRef.current)
        latestRetryTimerRef.current = null
      }
      // 人が押したときは、間隔を最初（2 秒）から数え直す。
      if (focusList) {
        latestFailuresRef.current = 0
      }
      latestLoadingRef.current = true
      // これより前に頼んだ読み足し・古い分の返事は、もう使わない（上の pageGenRef）。
      pageGenRef.current += 1
      focusAtLoadRef.current = document.activeElement
      setLatestLoad('loading')
      const signal = abortRef.current?.signal
      try {
        const result = await loadPage({ kind: 'latest' }, signal)
        if (signal?.aborted === true) {
          return
        }
        if (!result.ok) {
          // 画面が替わった（ログイン切れ・見つからない・削除）ときも、ボタンを押せる見た目に戻す（また途中を出したときに残さない）。
          const gone = showGoneIfSo(result.error)
          setLatestLoad(gone ? 'idle' : 'error')
          // 送れたあとの読み直しで、届かない・サーバーの中の失敗なら、間を空けてもう一度読む（聞き直しても変わらない断りは繰り返さない）。
          if (gone) {
            ownSendPendingRef.current = false
          } else if ((!focusList || ownSendPendingRef.current) && (result.error.kind === 'network' || result.error.status >= 500)) {
            scheduleLatestRetry()
          }
          // 待つ間に捨てた読み足し・古い分のボタンを、押せる見た目に戻す。
          releaseOtherLoads()
          return
        }
        const { messages, hasOlder, lastChange, parent, lastSeq, readSeq } = result.data
        latestFailuresRef.current = 0
        ownSendPendingRef.current = false
        middleRef.current = false
        syncedSeqRef.current = messages.length > 0 ? messages[messages.length - 1].seq : 0
        if (parentId === null) {
          noteSeen('both', lastSeq)
          if (readSeq !== null) {
            countsUnreadRef.current = true
            readUpToRef.current = Math.max(readUpToRef.current, readSeq)
            // 開いたときと同じく、この返事の「どこまで読んだか」で線を引き直す（F-19「ここから未読」の線）。
            const hasUnread = messages.some((m) => m.seq > readSeq && m.userId !== user.id && !m.deleted)
            setUnreadLineAfter(hasUnread ? readSeq : null)
          }
        }
        if (lastChange !== null) {
          changeCursorRef.current = Math.max(changeCursorRef.current ?? 0, lastChange)
        }
        if (parent !== undefined) {
          takeParent(parent)
        }
        stickToBottomRef.current = true
        setJumpView(null)
        setLatestLoad('idle')
        setState({
          status: 'ready',
          messages: applyKnownChanges(messages, knownRef.current),
          hasOlder,
          older: 'idle',
          hasNewer: false,
          newer: 'idle',
        })
        settleJump()
        if (focusList) {
          setFocusListSoon((n) => n + 1)
        }
        // 待つ間に届いた知らせ（新しい発言・編集・削除・つなぎ直し）・送れた発言は、この返事に入っていないことがある
        // （途中の間は、知らせを受けても新しい分を聞かない）。読めたら、いつも 1 回取り直す（F-19「読み込みの返事を待つ間」）。
        void refreshNewRef.current()
      } catch (err) {
        if (!isAbortError(err)) {
          setLatestLoad('error')
          releaseOtherLoads()
          if (!focusList || ownSendPendingRef.current) {
            scheduleLatestRetry()
          }
        }
      } finally {
        latestLoadingRef.current = false
        // 待つ間に頼まれていた古い分・読み足しの返事は、もう使わない（番号で捨てる）。待っている印を下ろし、
        // ボタンを押したらすぐ読みにいけるようにする（捨てる返事が遅いと、押しても何もしない、が長く続くため）。
        olderLoadingRef.current = false
        newerLoadingRef.current = false
      }
    },
    [loadPage, takeParent, noteSeen, settleJump, showGoneIfSo, releaseOtherLoads, scheduleLatestRetry, parentId, user.id],
  )
  useEffect(() => {
    goLatestRef.current = goLatest
  }, [goLatest])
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
    if (latestLoadingRef.current) {
      // 最中の読み直しが失敗したら、自動でもう一度読んでもらう（上の ownSendPendingRef）。
      ownSendPendingRef.current = true
      return
    }
    void goLatest(false)
  }, [goLatest])

  // 自分の送信が送れた・「取り消す」を押したあと（Q-240）。途中を出している間は、最新を読み直して見せる。
  // 開いたときの読み込みの最中なら、読めたあとに読み直す。ふつうのときは、今までどおり新しい分を取り直す。
  const afterOwnSend = useCallback(() => {
    if (middleRef.current) {
      latestAfterOwn()
      return
    }
    if (stateRef.current.status === 'error' && jumpRef.current !== null) {
      // まわりの読み込みが失敗している間に、送れた・取り消した。次の読み込み（「もう一度試す」・つながり直し）は最新にする
      // （届いていたかを確かめるため。途中のまわりを読み直すと、送った発言が見えず、打ち直して二重になる。F-19）。
      settleJump()
      return
    }
    if (stateRef.current.status === 'loading' && jumpRef.current !== null) {
      latestAfterLoadRef.current = true
    }
    void refreshNew()
  }, [latestAfterOwn, refreshNew, settleJump])

  // ---- 入力欄と、送っているメッセージ ----

  // 覚えてある書きかけ（入力欄の文と、送って「送れた」とまだ分かっていない送信）。
  // 会話に戻ってきたとき・読み込み直したときに、ここから戻す。
  const [initialDraft] = useState(() => readMessageDraft(user.id, place))
  // 編集中にメッセージが消されて・スレッドの親が消えて、行き場のなくなった文（「閉じる」まで出す）。
  const [lostEdits, setLostEdits] = useState<LostEdit[]>(() => initialDraft.lostEdits ?? [])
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
    writeMessageDraft(user.id, place, { ...initialDraft, body: draftBodyApartFromPending(initialDraft) }),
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
  // DM の相手が戻ったら、「この人はワークスペースにいません。送れませんでした。」の理由を消す（参加し直しと同じ形）。
  // 覚えてある理由も消す。戻ってきた文は、入力欄に残す。
  const [prevPartnerGone, setPrevPartnerGone] = useState(dmPartnerGone)
  if (prevPartnerGone !== dmPartnerGone) {
    setPrevPartnerGone(dmPartnerGone)
    if (!dmPartnerGone && error === DM_PARTNER_GONE_MESSAGE) {
      setError(null)
    }
  }
  const partnerGoneBeforeRef = useRef(dmPartnerGone)
  useEffect(() => {
    const was = partnerGoneBeforeRef.current
    partnerGoneBeforeRef.current = dmPartnerGone
    if (!was || dmPartnerGone) {
      return
    }
    const draft = readMessageDraft(user.id, conversationId)
    if (draft.returnedError === DM_PARTNER_GONE_MESSAGE) {
      writeMessageDraft(user.id, conversationId, { body: draft.body, pending: draft.pending })
    }
  }, [dmPartnerGone, user.id, conversationId])

  // DM を開いた直後（窓・札の「メッセージを送る」）は、入力欄へフォーカスを置く（画面設計書の S-05）。
  // 入力欄が出たときに 1 回だけ。相手がいなくて入力欄が出ないときは、「この人はワークスペースにいません」の文へ置いて、頼みを捨てる
  // （窓・札はもう消えているので、どこにも置かないと、フォーカスがなくなる）。
  useEffect(() => {
    if (!wantsComposerFocus(conversationId)) {
      return
    }
    if (inputRef.current !== null) {
      inputRef.current.focus()
      clearComposerFocus()
    } else if (dmPartnerGone) {
      goneTextRef.current?.focus()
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
  const closeCard = useCallback(() => {
    setCardFor(null)
    cardReturnRef.current?.focus()
  }, [])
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
    const draft = readMessageDraft(user.id, place)
    if (draft.returnedError === NOT_JOINED_MESSAGE) {
      writeMessageDraft(user.id, place, { body: draft.body, pending: draft.pending })
    }
  }, [joined, user.id, place])

  // ---- 送れたとき ----
  const handleSent = useCallback(
    (message: Message) => {
      if (parentId !== null) {
        // 返信が入った。本流の親の「返信 〇〇 件」・最後の返信の時刻を、知らせを待たずに変える（本流の列が聞き直す）。
        tellOtherPane([])
      }
      if (stateRef.current.status !== 'ready') {
        // 一覧がまだ出ていない（読み込み中・読めなかった）。送れたメッセージを出すために、読み込み直す。
        // 移る先のまわりを読もうとしていたときも、途中のままにせず、新しい 50 件を読む（Q-240）。
        settleJump()
        setState({ status: 'loading' })
        setReloadCount((n) => n + 1)
        return
      }
      if (middleRef.current) {
        // 途中を出している間に送れた。送った発言は、出ている範囲の続きではないので足さず、最新を読み直して見せる（Q-240）。
        latestAfterOwn()
        return
      }
      // 自分が送ったら、一番下を見せる。
      stickToBottomRef.current = true
      setState((prev) => (prev.status === 'ready' ? { ...prev, messages: mergeKnown(prev.messages, [message]) } : prev))
      // 間に入った、ほかの画面からの発言も取り直す。
      void refreshNew()
    },
    [parentId, tellOtherPane, refreshNew, mergeKnown, settleJump, latestAfterOwn],
  )

  // 送信の結果の知らせを受ける。送ったのがこの画面でも、消えた前の画面でも、同じように扱う
  // （返事を待っている間に、会話を移って戻ると、送った画面は消えて、この画面が新しく出ている）。
  useEffect(() => {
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
      if (result.kind === 'returned' && isChannelReason(result.reason)) {
        // 入っていない・削除されていた・見つからなかった。チャンネルの一覧を読み直してもらう
        // （入力欄の場所を「参加する」に変える・全員のチャンネルへ移す）。
        staleRef.current()
      }
      if (result.kind === 'returned' && (result.reason === 'parent_deleted' || result.reason === 'parent_not_found')) {
        // 返信先がもうない（F-14「親が消えたあとの返信」「返信先が見つからない」）。送った文と書きかけは、
        // 送る仕組み（deliver）が「行き場のなくなった文」に移してある。入力欄を消し、知らせの枠に出す。
        // この知らせは、薄いメッセージがもうない（前の画面が送った）ときも使う（親がないことは変わらない）。
        onParentGoneRef.current()
        if (result.reason === 'parent_deleted') {
          setParentRejected(true)
          // 親の今の形（消された）を読み直す。本流の列も、親を一覧から外す。
          void refreshNew()
          tellOtherPane([])
        } else {
          setState({ status: 'notFound' })
        }
        return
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
        setBody(draftBodyApartFromPending(readMessageDraft(user.id, place)))
        setError(result.error)
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)

    // 知らせを受け始める前に、結果がもう出ていたかもしれない（画面を出す準備をしている、短い間）。
    // 覚える場所と見比べて、合わせる。合わせないと、「送っています…」のまま、入力欄が止まり続ける。
    const current = outboxRef.current
    if (current !== null) {
      const draft = readMessageDraft(user.id, place)
      if (draft.pending === null || draft.pending.clientKey !== current.clientKey) {
        // 送れた・文が書きかけに戻った。戻ったときは、覚えてある理由も出す。
        // スレッドで返信先がもうなかったときは、文は「行き場のなくなった文」に移っている。それも出す。
        setOutbox(null)
        setBody(draftBodyApartFromPending(draft))
        setError(draft.returnedError ?? null)
        setLostEdits(draft.lostEdits ?? [])
        // 途中を出しているなら（読み込み中なら、読めたあとに）最新を読み直す（Q-240）。
        afterOwnSend()
      } else if (current.status === 'sending' && !isInFlight(user.id, current.clientKey)) {
        setOutbox({ ...current, status: 'failed' })
      }
    }
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [user.id, conversationId, parentId, place, handleSent, refreshNew, setOutbox, tellOtherPane, afterOwnSend])

  const messages = state.status === 'ready' ? state.messages : null

  // 一覧の中に、薄いメッセージと同じ合言葉のものがあれば、その送信はもう届いている
  // （返事より先に取り直しで届いた・読み込み直したら、じつは届いていたと分かった）。
  // 薄いメッセージは出さず（同じ文を 2 つ並べない）、その送信を「送れた」ものとして忘れる。
  const outboxKey = outbox?.clientKey ?? null
  const delivered = outboxKey !== null && messages !== null && messages.some((m) => m.clientKey === outboxKey)
  useEffect(() => {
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

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    if (outboxRef.current !== null) {
      // 薄いメッセージがある間は、書き換えられない（Q-38）。
      return
    }
    setBody(event.target.value)
    setError(null)
    setCanRemember(writeMessageDraft(user.id, place, { body: event.target.value, pending: null }))
  }

  // 入力欄の絵文字のボタンで選んだ絵文字を入れたあとの文（S-05。Q-147）。打った文と同じく、書きかけとして覚える。
  function insertText(value: string) {
    if (outboxRef.current !== null) {
      // 薄いメッセージがある間は、書き換えられない（Q-38）。
      return
    }
    setBody(value)
    setError(null)
    setCanRemember(writeMessageDraft(user.id, place, { body: value, pending: null }))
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
    setCanRemember(writeMessageDraft(user.id, place, { body: '', pending }))
    takeAll(user.id, attachSlot)
    setBody('')
    setError(null)
    setOutbox({ ...pending, status: 'sending' })
    // 送った文が見えるように、一番下を見せる。途中を出している間は、一番下に貼り付けない（送れたら最新を読み直す。Q-240）。
    if (!middleRef.current) {
      stickToBottomRef.current = true
    }
    // 「送信」ボタンは、入力欄が空になると押せなくなる。ボタンを押して送った人のフォーカスが
    // 行き場を失わないように、入力欄へ移す（Enter で送った人は、もう入力欄にいる）。
    inputRef.current?.focus()
    void deliver(user.id, workspaceId, place, pending, body)
  }

  // 「もう一度送る」。同じ合言葉で送り直す（じつは届いていたときも、2 つにならない）。
  function resend() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed' || isLoggingOut(user.id)) {
      return
    }
    setOutbox({ ...current, status: 'sending' })
    if (!middleRef.current) {
      stickToBottomRef.current = true
    }
    void deliver(user.id, workspaceId, place, {
      body: current.body,
      clientKey: current.clientKey,
      ...(current.attachments !== undefined ? { attachments: current.attachments } : {}),
    })
  }

  // 「取り消す」。薄いメッセージと合言葉を捨てる。文は、入力欄に戻さない（Q-39）。
  function cancelOutbox() {
    const current = outboxRef.current
    if (current === null || current.status !== 'failed') {
      return
    }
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
    afterOwnSend()
    // 押したボタンは消える。キーボードの人が場所を見失わないように、入力欄へ移す。
    inputRef.current?.focus()
  }

  // ---- 編集（F-13・Q-94・Q-95） ----

  // 編集中の文（会話の中で 1 つ）。書きかけと同じ場所に覚えてあるので、会話に戻ったとき・読み込み直したときは、そこから戻す。
  const [edit, setEditState] = useState<EditDraft | null>(() => initialDraft.edit ?? null)
  // 押した瞬間・あとから動く処理から読むための写し。
  const editRef = useRef(edit)
  // 覚えてある編集中の文に、断られたときの今の本文があれば、開いたときから出す（画面を離れている間に断られた。X1＝B）。
  const [editUi, setEditUi] = useState<EditUi>(() => ({ ...EDIT_UI_IDLE, conflict: initialDraft.edit?.conflict ?? null }))
  const editSavingRef = useRef(false)
  const editInputRef = useRef<HTMLTextAreaElement>(null)
  // 画面を書き換えた直後に、フォーカスを移す先。
  const pendingFocusRef = useRef<PendingFocus | null>(null)
  // スマホの幅で、押して操作を出しているメッセージ（Q-97）。
  const [activeId, setActiveId] = useState<number | null>(null)

  // 編集中の文を変えて、覚える（null は、編集をやめる）。
  const setEdit = useCallback(
    (next: EditDraft | null) => {
      editRef.current = next
      setEditState(next)
      setCanRemember(writeEditDraft(user.id, place, next))
    },
    [user.id, place],
  )

  // 編集中のメッセージが消されたとき：編集の文を「行き場のなくなった文」に移して、知らせの枠に出す（C-05）。
  // focus は、フォーカスが編集の欄の中にあったか（あれば、知らせの文へ移す）。
  const loseEdit = useCallback(
    (messageId: number, focus: boolean) => {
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
        const pending = readMessageDraft(user.id, place).pending
        moveThreadDraftToLost(user.id, place, id, pending !== null && isInFlight(user.id, pending.clientKey) ? pending.clientKey : null)
      }
    }
  }, [threadMode, conversationId, user.id])
  // 閉じたスレッドに文が残っている親が、まだあるかを確かめる。消えたという知らせを受けられない場面があるため：
  //   - この会話を開いていない間に消された（会話を開いたときに確かめる）
  //   - スレッドを開いている間に消された（開いている間は、本流は動かさず列に任せる。列が読み込めずにいたら、列も知らない。閉じたときに確かめる）
  //   - 閉じたスレッドへの送信が、届かずに終わった（送れなかった文が残る。そのときに確かめる）
  // 親は本流の一覧にも出ないので、確かめないと文が取り出せないまま残る。聞けなかったときは、間を空けてもう一度聞く。
  const checkingThreadsRef = useRef(new Set<number>())
  const checkClosedThreadsRef = useRef<(parentIds: number[], failures?: number) => void>(() => {})
  useEffect(() => {
    // 聞けずに、もう一度聞くのを待っている親（親ごとに 1 本だけ）。
    const timers = new Map<number, ReturnType<typeof setTimeout>>()
    checkClosedThreadsRef.current = (parentIds, failures = 0) => {
      const signal = abortRef.current?.signal
      if (threadMode || signal?.aborted === true) {
        return
      }
      const withText = new Set(threadParentsWithText(user.id, conversationId))
      for (const id of parentIds) {
        // 文が残っていない・開いている（列が自分で見る）・もう聞いている親は、聞かない。
        if (!withText.has(id) || id === openThreadIdRef.current || checkingThreadsRef.current.has(id)) {
          continue
        }
        // 待っている聞き直しがあれば、それをやめて今聞く（同じ親の聞き直しを 2 本並べない）。
        const waiting = timers.get(id)
        if (waiting !== undefined) {
          clearTimeout(waiting)
          timers.delete(id)
        }
        checkingThreadsRef.current.add(id)
        // スレッドの読み込みで聞く（親の今の形と「返信 〇〇 件」が一緒に返る。消された親も、消された形で返る）。
        // 404 は、ない番号・返信の番号のときだけ（消されて返信が残る親は 404 にならない）。
        const ask = fetchThread(workspaceId, conversationId, id, { kind: 'latest' }, signal).catch(() => null)
        void ask.then((result) => {
          checkingThreadsRef.current.delete(id)
          if (signal?.aborted === true) {
            return
          }
          if (result !== null && result.ok) {
            if (isGoneParent(result.data.parent)) {
              moveClosedThreadRef.current([id])
            }
            return
          }
          if (result !== null && result.error.kind === 'http' && result.error.code === 'not_found') {
            moveClosedThreadRef.current([id])
            return
          }
          // 聞き直しても変わらない断り（ログインが切れた・会話に入っていない、など）は、聞き直さない。
          // 会話ごと使えなくなったときは、外側が会話の知らせに切り替え、文はその知らせの枠に出す（F-14「会話が使えなくなったとき」）。
          if (result !== null && result.error.kind === 'http' && result.error.status < 500) {
            return
          }
          // 聞けなかった（通信・サーバーの中の失敗）。文はそのまま残し、間を空けてもう一度聞く（取り直しと同じく、だんだん長く。最長 1 分）。
          const timer = setTimeout(() => {
            timers.delete(id)
            checkClosedThreadsRef.current([id], failures + 1)
          }, Math.min(2000 * 2 ** failures, 60_000))
          timers.set(id, timer)
        })
      }
    }
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer)
      }
    }
  }, [threadMode, user.id, workspaceId, conversationId])
  // 会話を開いて一覧が出たら、1 回確かめる。
  const checkedOnOpenRef = useRef(false)
  useEffect(() => {
    if (threadMode || state.status !== 'ready' || checkedOnOpenRef.current) {
      return
    }
    checkedOnOpenRef.current = true
    checkClosedThreadsRef.current(threadParentsWithText(user.id, conversationId))
  }, [threadMode, state.status, user.id, conversationId])
  // スレッドを閉じた（または別のスレッドへ移った）ら、それまで開いていたスレッドを確かめる。
  const prevOpenThreadRef = useRef(openThreadId)
  useEffect(() => {
    const prev = prevOpenThreadRef.current
    prevOpenThreadRef.current = openThreadId
    if (prev !== null && prev !== openThreadId && stateRef.current.status === 'ready') {
      checkClosedThreadsRef.current([prev])
    }
  }, [openThreadId])
  // 閉じたスレッドへの送信が、届かずに終わった（返事を待っていた送信は、親が消えた知らせのときに残してある）。確かめる。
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
        detail.result.kind === 'failed'
      ) {
        checkClosedThreadsRef.current([detail.parentId])
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [threadMode, user.id, conversationId])

  // 知っている変化が増えたら、編集中のメッセージが消されていないかを見る。保存の返事を待っている間は、その返事に任せる。
  useEffect(() => {
    onKnownChangedRef.current = () => {
      const current = editRef.current
      if (current !== null && !editSavingRef.current && isKnownDeleted(knownRef.current, current.messageId)) {
        const inEditor = editInputRef.current?.closest('.msg-edit')?.contains(document.activeElement) === true
        loseEdit(current.messageId, inEditor)
      }
    }
  }, [loseEdit])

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
      setActiveId(null)
      return
    }
    setEditUi(EDIT_UI_IDLE)
    // 元の添付は、残すものとして並べる（「×」で外せる。F-13「外した添付」）。
    setEdit({ messageId: message.id, body: message.body, base: message.changeSeq, kept: message.attachments })
    setActiveId(null)
    pendingFocusRef.current = { kind: 'editInput' }
  }

  function changeEdit(body: string) {
    const current = editRef.current
    if (current === null || editSavingRef.current) {
      return
    }
    setEdit({ ...current, body })
    // 理由は、書き換えたら消す（ほかで直された知らせは、保存するまで出したまま）。
    setEditUi((ui) => ({ ...ui, error: null, busyNote: false }))
  }

  // 編集の欄で、元の添付を「×」で外す（保存したときに消す。F-13「外した添付」）。
  function removeKept(message: Message, id: number) {
    const current = editRef.current
    if (current === null || current.messageId !== message.id || editSavingRef.current) {
      return
    }
    // 外した番号も覚える（ほかの画面で添付が変えられて合わせ直すときに、外したままにする。Q-193）。
    setEdit({ ...current, kept: (current.kept ?? message.attachments).filter((a) => a.id !== id), removed: [...(current.removed ?? []), id] })
    setEditUi((ui) => ({ ...ui, error: null, busyNote: false }))
  }

  function cancelEdit() {
    const current = editRef.current
    if (current === null || editSavingRef.current) {
      return
    }
    setEdit(null)
    setEditUi(EDIT_UI_IDLE)
    // 足しかけたファイルは使わない（待たずにサーバーから消す。Q-189）。外しかけた元の添付は、そのまま残る（F-13「編集をやめたとき」）。
    discardSlot(user.id, editSlot(conversationId, current.messageId), true)
    // 欄は消える。そのメッセージの「編集」へ戻す。
    pendingFocusRef.current = { kind: 'editButton', id: current.messageId }
  }

  async function saveEdit() {
    const current = editRef.current
    if (current === null || editSavingRef.current) {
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
    editSavingRef.current = true
    setEditUi((ui) => ({ ...ui, saving: true, error: null, busyNote: false }))
    const gone = () => abortRef.current?.signal.aborted === true
    try {
      const result = await editMessage(workspaceId, conversationId, current.messageId, current.body, current.base, attachmentIds)
      if (result.ok) {
        // 足した添付は、メッセージに付いた。入れ物を空にする（サーバーからは消さない）。
        takeAll(user.id, slot)
        rememberChanges(knownRef.current, [result.data.message])
        // 覚えてある編集中の文が、保存した文のままなら、消す（画面が消えていても。戻ったときに、もう一度開かないように）。
        const stored = readMessageDraft(user.id, place).edit ?? null
        if (stored !== null && stored.messageId === current.messageId && stored.body === current.body) {
          writeEditDraft(user.id, place, null)
        }
        if (gone()) {
          return
        }
        // もう 1 つの列に伝えるのは、この画面があるときだけ（消えた前の画面からは、今の画面の様子を変えない。
        // 今の画面は、自分で知らせを受けて、取り直しで知る）。
        tellOtherPane([result.data.message])
        editRef.current = null
        setEditState(null)
        setEditUi(EDIT_UI_IDLE)
        applyKnownToList()
        pendingFocusRef.current = { kind: 'editButton', id: current.messageId }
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
          const stored = readMessageDraft(user.id, place).edit ?? null
          if (stored !== null && stored.messageId === current.messageId) {
            // 残す添付も、今の組に合わせ直す（自分で外した分は外したまま。Q-193）。
            writeEditDraft(user.id, place, rebaseKept({ ...stored, base: latest.changeSeq, conflict: latest.body }, latest.attachments))
          }
          if (gone()) {
            return
          }
          tellOtherPane([latest])
          if (editRef.current?.messageId === current.messageId) {
            editRef.current = rebaseKept({ ...editRef.current, base: latest.changeSeq, conflict: latest.body }, latest.attachments)
            setEditState(editRef.current)
          }
          setEditUi({ saving: false, error: null, conflict: latest.body, busyNote: false })
          applyKnownToList()
          return
        }
      }
      if (err.kind === 'http' && err.code === 'message_deleted') {
        // もう消されていた。書いた文は、知らせの枠に移して出す（黙って消さない）。
        const shown = messages?.find((m) => m.id === current.messageId)
        if (shown !== undefined) {
          rememberDeletedByMe(shown)
        }
        if (gone()) {
          moveEditToLost(user.id, place, current.messageId)
          return
        }
        tellOtherPane([])
        editSavingRef.current = false
        loseEdit(current.messageId, true)
        applyKnownToList()
        void refreshNew()
        return
      }
      if (err.kind === 'http' && err.code === 'attachment_unavailable') {
        // 足した添付のどれかが、もう使えなかった。見本に印を付け、理由を出す（F-16「使えなくなった添付で送った」）。
        const ids = Array.isArray(err.raw?.attachment_ids)
          ? err.raw.attachment_ids.filter((v): v is number => typeof v === 'number')
          : []
        restoreAttachments(user.id, slot, [], ids)
        if (!gone()) {
          setEditUi((ui) => ({ ...ui, error: ATTACHMENT_UNAVAILABLE_MESSAGE }))
        }
        return
      }
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // 会話が読めなくなった。外側が、全員のチャンネルへ移し、書きかけ（編集中の文も）を知らせの枠に出す。
        staleRef.current()
      }
      if (!gone()) {
        setEditUi((ui) => ({ ...ui, error: changeErrorMessage(err, SAVE_FAILED) }))
      }
    } catch {
      if (!gone()) {
        setEditUi((ui) => ({ ...ui, error: SAVE_FAILED }))
      }
    } finally {
      editSavingRef.current = false
      if (!gone()) {
        setEditUi((ui) => ({ ...ui, saving: false }))
      }
    }
  }

  // 行き場のなくなった文の知らせを「閉じる」。
  function closeLost(target: LostEdit) {
    // 閉じるのは、押した枠の文だけ（同じメッセージの、ほかの文の枠は残す）。
    dismissLostEdit(user.id, place, target)
    setLostEdits((prev) => prev.filter((l) => !sameLost(l, target)))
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
  const myLookup = edit !== null && lookup !== null && lookup.messageId === edit.messageId ? lookup.status : null
  // 聞けなかった・一番古いところまで読んでも出てこない（本流にないメッセージ、など）。文を黙って隠さず、知らせの枠に出す。
  const lookupFailed =
    edit !== null &&
    !editTargetShown &&
    (myLookup === 'error' || (myLookup === 'found' && state.status === 'ready' && !state.hasOlder))
  useEffect(() => {
    if (state.status !== 'ready' || edit === null || editTargetShown) {
      return
    }
    if (isKnownDeleted(knownRef.current, edit.messageId)) {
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
          } else if (result.ok || (result.error.kind === 'http' && result.error.code === 'not_found')) {
            // 消されていた・もうない。
            if (result.ok) {
              rememberChanges(knownRef.current, [result.data])
            }
            loseEdit(messageId, false)
          } else {
            setLookup({ messageId, status: 'error' })
          }
        })
        .catch((err: unknown) => {
          if (signal?.aborted !== true && !isAbortError(err)) {
            setLookup({ messageId, status: 'error' })
          }
        })
      return
    }
    // ある。出るまで、古い分を読む（失敗したときは、上の「もう一度試す」に任せる）。
    if (myLookup === 'found' && state.hasOlder && state.older === 'idle') {
      void loadOlder()
    }
  }, [state, edit, editTargetShown, myLookup, loseEdit, loadOlder, workspaceId, conversationId])

  // 聞き直す（知らせの枠の「もう一度試す」）。
  function retryLookup() {
    lookupRef.current = null
    setLookup(null)
  }

  // 古い分を読んで出てきたら、1 回だけ、見える場所まで送る（フォーカスは動かさない）。
  const scrolledToRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (myLookup === 'found' && editTargetShown && edit !== null && scrolledToRef.current !== edit.messageId) {
      scrolledToRef.current = edit.messageId
      stickToBottomRef.current = false
      listRef.current?.querySelector(`[data-msg-id="${edit.messageId}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [myLookup, editTargetShown, edit])

  // ---- 削除（F-13・A-01） ----
  const [deleteTarget, setDeleteTarget] = useState<number | null>(null)
  const [deleteUi, setDeleteUi] = useState<{ deleting: boolean; error: string | null }>({ deleting: false, error: null })
  const deletingRef = useRef(false)

  function openDelete(messageId: number) {
    setDeleteUi({ deleting: false, error: null })
    setDeleteTarget(messageId)
    setActiveId(null)
  }

  function closeDelete() {
    const id = deleteTarget
    if (deletingRef.current) {
      return
    }
    setDeleteTarget(null)
    if (id !== null) {
      // 窓は消える。そのメッセージの「削除」へ戻す。
      pendingFocusRef.current = { kind: 'deleteButton', id }
    }
  }

  async function confirmDelete() {
    const id = deleteTarget
    if (id === null || deletingRef.current) {
      return
    }
    deletingRef.current = true
    setDeleteUi({ deleting: true, error: null })
    const gone = () => abortRef.current?.signal.aborted === true
    try {
      const result = await deleteMessage(workspaceId, conversationId, id)
      if (gone()) {
        return
      }
      if (result.ok) {
        // 消せた（もう消えていたときも）。消える前の並びで、次（なければ前）のメッセージを、フォーカスの行き先に決める。
        const list = stateRef.current.status === 'ready' ? stateRef.current.messages : []
        const at = list.findIndex((m) => m.id === id)
        const next = at === -1 ? null : (list[at + 1]?.id ?? list[at - 1]?.id ?? null)
        const removed = at === -1 ? null : rememberDeletedByMe(list[at])
        // もう 1 つの列にも伝える（本流で消した親がスレッドの列の親に・返信を消したら本流の「返信 〇〇 件」に、すぐ出る）。
        tellOtherPane(removed === null ? [] : [removed])
        deletingRef.current = false
        setDeleteTarget(null)
        setDeleteUi({ deleting: false, error: null })
        pendingFocusRef.current = { kind: 'message', id: next }
        applyKnownToList()
        void refreshNew()
        return
      }
      const err = result.error
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        staleRef.current()
      }
      setDeleteUi({ deleting: false, error: changeErrorMessage(err, DELETE_FAILED) })
    } catch {
      if (!gone()) {
        setDeleteUi({ deleting: false, error: DELETE_FAILED })
      }
    } finally {
      deletingRef.current = false
    }
  }

  // ---- リアクション（F-17） ----
  // スレッドの列の親の枠（リアクションのあとのフォーカスの行き先に使う）。
  const parentBlockRef = useRef<HTMLDivElement | null>(null)
  const parentRowOf = (id: number): HTMLElement | null => {
    const block = parentBlockRef.current
    return block !== null && block.dataset.parentMsgId === String(id) ? block : null
  }
  // メッセージごとの、返事を待つ間・できなかったときの状態。何もないメッセージは入れない。
  const [reactUi, setReactUi] = useState<Record<number, ReactUi>>({})
  // 返事を待っている「メッセージと絵文字」の組と、待っている操作（true＝付ける）。画面の書き換えを待たずに 2 回押しを止める（C-04）。
  const reactWaitingRef = useRef(new Map<string, boolean>())
  // 外を押して部品を閉じたあとに、フォーカスの行き先を移すための書き換えの合図（pendingFocus は書き換えのあとに動くため）。
  const [, bumpFocus] = useState(0)
  // 開いている絵文字を選ぶ部品（どのメッセージに付けるか・開いたボタン）。
  const [picker, setPicker] = useState<{ messageId: number; anchor: HTMLElement } | null>(null)

  // 部品から選んだが、同じメッセージと絵文字の返事を待っていたので、あとに回した「付ける」（M2：黙って捨てない）。
  const reactQueueRef = useRef(new Set<string>())

  const updateReactUi = useCallback((id: number, change: (ui: ReactUi) => ReactUi) => {
    setReactUi((prev) => {
      const next = change(prev[id] ?? REACT_UI_IDLE)
      const copy = { ...prev }
      if (next.pending.length === 0 && next.error === null) {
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
  async function react(message: Message, emoji: string, add: boolean, pressed: HTMLElement | null) {
    if (!joined) {
      // 入っていないパブリックチャンネル。見えるが、付けられない（Q-148）。押しても何も起きない、を作らない。
      updateReactUi(message.id, (ui) => ({ ...ui, error: REACT_NOT_JOINED, notJoinedHere: true }))
      return
    }
    const key = `${message.id}\n${emoji}`
    const waitingAdd = reactWaitingRef.current.get(key)
    if (waitingAdd !== undefined) {
      if (pressed === null && add && !waitingAdd) {
        // 部品から選んだが、同じ絵文字の「取り消す」の返事を待っている。捨てずに、返事のあとに付ける（F-17「返事を待つ間」）。
        // 待っているのが「付ける」なら、同じ結果になるので、もう送らない。
        reactQueueRef.current.add(key)
      }
      // 並びのボタンは、待つ間は押せない見た目で、理由（「返事を待っています…」）を結び付けてある。
      return
    }
    reactWaitingRef.current.set(key, add)
    // 押す前の並びでの、その絵文字の場所（自分が取り消して消えたときの、フォーカスの行き先）。
    const index = message.reactions.findIndex((r) => r.emoji === emoji)
    updateReactUi(message.id, (ui) => ({ pending: [...ui.pending, emoji], error: null, notJoinedHere: false }))
    const fallback = add ? REACT_ADD_FAILED : REACT_REMOVE_FAILED
    const gone = () => abortRef.current?.signal.aborted === true
    let error: string | null = null
    try {
      const result = await reactToMessage(workspaceId, conversationId, message.id, emoji, add)
      if (result.ok) {
        rememberChanges(knownRef.current, [result.data.message])
        if (!gone()) {
          // もう 1 つの列にも伝える（本流とスレッドの列の両方に出ている親など）。
          tellOtherPane([result.data.message])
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
        if (err.kind === 'http' && err.code === 'message_deleted' && !gone()) {
          // もう消されていた。取り直しで、行が消える（返信が残る親は「削除されました」になる）。
          void refreshNew()
        }
        // 届かない・20 秒返事がないときは「送れませんでした。…」（F-17「できなかったとき」）。
        // 編集・削除は、届かないときもサーバーの中の失敗と同じ文にする決まり（F-13）なので、ここで分ける。
        error = err.kind === 'network' ? actionErrorMessage(err, fallback) : changeErrorMessage(err, fallback)
      }
    } catch {
      // 返事を読めなかった（呼び出しの外の失敗）。サーバーの中の失敗と同じ文。
      error = fallback
    } finally {
      reactWaitingRef.current.delete(key)
      const queued = reactQueueRef.current.delete(key)
      if (!gone()) {
        updateReactUi(message.id, (ui) => ({ pending: ui.pending.filter((e) => e !== emoji), error, notJoinedHere: false }))
        if (pressed !== null && index !== -1) {
          pendingFocusRef.current = { kind: 'reaction', id: message.id, emoji, index, pressed }
        }
        if (queued) {
          // あとに回した「付ける」を送る（前の操作が断られたときも。付けたいという操作は別なので、捨てない。
          // 断られれば、その理由が並びの下に出る）。メッセージがもう出ていなければ送らない（消された＝付けられない）。
          const latest = findShown(message.id)
          if (latest !== null && !latest.deleted) {
            void react(latest, emoji, true, null)
          }
        }
      }
    }
  }

  // 「+」・操作の「リアクションを付ける」を押した。もう一度押すと閉じる。
  function openPicker(messageId: number, anchor: HTMLElement) {
    if (picker !== null && picker.anchor === anchor) {
      // もう一度押して閉じた。押したボタンへ（押してもフォーカスを取らないブラウザで、部品の中のフォーカスが行き場をなくさない）。
      pendingFocusRef.current = { kind: 'opener', id: messageId, element: anchor }
      setPicker(null)
      return
    }
    setActiveId(null)
    setPicker({ messageId, anchor })
  }

  // 部品で選んだ（emoji）・閉じた（emoji は null。reason は閉じた理由）。フォーカスの行き先は F-17「押したものが消えるとき」。
  function closePicker(emoji: string | null, reason: PickerCloseReason) {
    const current = picker
    if (current === null) {
      return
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
    if (emoji === null) {
      return
    }
    const message = findShown(current.messageId)
    if (message === null || message.deleted) {
      return
    }
    // もう自分が付けている絵文字を選んだときも送る（付けたまま。サーバーは何も変えない。Q-142）。
    // 画面の形だけで止めると、取り消しの返事を待つ間に選んだ「付ける」を黙って捨てるため。
    void react(message, emoji, true, null)
  }

  // 部品を開いている間に、そのメッセージが消えた（ほかの人の操作）。部品を閉じ、フォーカスが部品の中にあったら、
  // 行が消えたときと同じ順（メッセージの枠 → 入力欄 → 会話の名前）で移す（F-17「押したものが消えるとき」）。
  const pickerTargetGone =
    picker !== null &&
    !(messages ?? []).some((m) => m.id === picker.messageId && !m.deleted) &&
    !(threadParent !== null && threadParent.id === picker.messageId && !threadParent.deleted)
  // 部品は、下で出さなくなる（pickerTargetGone のときは出さない）。覚えた picker は、次に開くときに置き換わる。
  // 部品が消えてフォーカスがどこにもなくなった（部品の中にあった）ときだけ、移す。1 つの部品につき 1 回。
  const pickerGoneHandledRef = useRef<object | null>(null)
  useLayoutEffect(() => {
    if (!pickerTargetGone || picker === null || pickerGoneHandledRef.current === picker) {
      return
    }
    pickerGoneHandledRef.current = picker
    const active = document.activeElement
    if (active === null || active === document.body) {
      pendingFocusRef.current = { kind: 'message', id: null }
    }
  })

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
    // 0 件のメッセージの枠は Tab の止まり場所でない（tabindex がない）ので、focus() が効かず body に落ちる。そのときは入力欄へ。
    const focusFallback = () => {
      if (list?.hasAttribute('tabindex') === true) {
        list.focus()
      } else if (inputRef.current !== null) {
        inputRef.current.focus()
      } else {
        // 入力欄もない（入っていないパブリック）。
        onFocusHeading()
      }
    }
    switch (target.kind) {
      case 'editInput': {
        const input = editInputRef.current
        if (input !== null) {
          input.focus()
          // 文の最後にカーソルを置く。
          input.setSelectionRange(input.value.length, input.value.length)
        }
        break
      }
      case 'editButton':
      case 'deleteButton': {
        const li = item(target.id)
        const button = li?.querySelector<HTMLElement>(`[data-action="${target.kind === 'editButton' ? 'edit' : 'delete'}"]`)
        const found = button ?? li
        if (found !== null && found !== undefined) {
          found.focus()
        } else {
          // 確かめの窓を開いている間・編集している間に、そのメッセージがほかで消された。
          focusFallback()
        }
        break
      }
      case 'message': {
        const li = item(target.id)
        if (li !== null && li !== undefined) {
          li.focus()
        } else {
          // 消して 0 件になった。
          focusFallback()
        }
        break
      }
      case 'lost': {
        // 同じメッセージの枠が 2 つあるときは、今足した（一番あとの）枠へ。
        const notes = document.querySelectorAll<HTMLElement>(`[data-pane="${paneId}"][data-lost-id="${target.id}"]`)
        notes.item(notes.length - 1)?.focus()
        break
      }
      case 'busyNote':
        document.querySelector<HTMLElement>(`[data-busy-note="${paneId}"]`)?.focus()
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
            same.focus()
          }
        } else if (buttons.length > 0) {
          // 自分が取り消して消えた。同じ場所（次のボタン）、なければ最後のボタン（「+」も含む）へ。
          ;(buttons[target.index] ?? buttons[buttons.length - 1]).focus()
        } else if (li !== null && li !== undefined) {
          // 並びごと消えた。そのメッセージの枠へ。
          li.focus()
        } else {
          focusFallback()
        }
        break
      }
      case 'opener': {
        // 外を押して閉じたときは、画面を動かさない（押した所から目を離させない）。
        const options = { preventScroll: target.preventScroll === true }
        if (target.element.isConnected) {
          target.element.focus(options)
        } else {
          // 開いたボタンが消えた（操作の箱が閉じた・メッセージが消えた）。そのメッセージの枠へ、なければ行が消えたときの順。
          const li = item(target.id) ?? parentRowOf(target.id)
          if (li !== null && li !== undefined) {
            li.focus(options)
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
  // 一覧の外を押した（何もない所を押してフォーカスが body に落ちた、もふくむ）ら、覚えを捨てる。
  // 捨てないと、そのあとで行が消えたときに、人が一覧を離れたのに、フォーカスを一覧へ取り戻してしまう。
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || listRef.current?.contains(e.target) !== true) {
        focusedInListRef.current = null
      }
    }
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
    if (list?.hasAttribute('tabindex') === true) {
      list.focus()
    } else if (inputRef.current !== null) {
      inputRef.current.focus()
    } else {
      onFocusHeading()
    }
  })

  // ---- スクロール ----

  function handleScroll() {
    const list = listRef.current
    if (list === null) {
      return
    }
    const fromBottom = list.scrollHeight - list.scrollTop - list.clientHeight
    // 途中を出している間は、一番下に貼り付けない（新しい分を足しても、見ていた所を動かさない。F-19）。
    stickToBottomRef.current = !middleRef.current && fromBottom < STICK_TO_BOTTOM_PX
    // 一番下まで来たら、既読にする（Q-152）。
    checkRead()
    // 一番上の近くまで来たら、古い分を読む。失敗したあとは、ボタンで試してもらう（スクロールのたびに聞き続けない）。
    const current = stateRef.current
    if (list.scrollTop < LOAD_OLDER_PX && current.status === 'ready' && current.hasOlder && current.older === 'idle') {
      void loadOlder()
    }
    // 途中を出している間に、人が一番下の近くまで来たら、新しい分を読み足す。画面が自分で移った先へ動かしたスクロールでは読まない。
    // 失敗したあとは、ボタンで試してもらう。
    if (
      userScrolledRef.current &&
      // 「一番下から 80px 以内」（80 ちょうども入る。F-19「読み足し」）。
      fromBottom <= LOAD_OLDER_PX &&
      current.status === 'ready' &&
      current.hasNewer &&
      current.newer === 'idle'
    ) {
      void loadNewer()
    }
  }

  // 人がスクロールした印（ホイール・指・キー・スクロールバーを押した）。プログラムが動かしたスクロールと見分けるため。
  function markUserScroll() {
    userScrolledRef.current = true
  }

  // ---- 移った先を見せる（F-19「出し方」「返事に入っていない」） ----
  // 3 秒たった出し直しの合図。これと今の合図が同じなら、もう目立たせない。
  const [highlightDoneNonce, setHighlightDoneNonce] = useState(0)
  const missingRef = useRef<HTMLParagraphElement>(null)
  const jumpNonce = jumpView?.nonce ?? 0
  // 移った先の行（見つからないときは、その場所の次の行）を真ん中あたりに出し、フォーカスを移す。
  // 一番下へ送る上の useLayoutEffect のあとに動く（宣言の順）。
  const showJumpTarget = useCallback(() => {
    const list = listRef.current
    const view = jumpView
    if (list === null || view === null) {
      return
    }
    const current = stateRef.current
    const seq = jumpRef.current ?? initialJump
    let id = view.targetId
    if (id === null && current.status === 'ready' && seq !== null) {
      id = current.messages.find((m) => m.seq > seq)?.id ?? null
    }
    const row = id === null ? null : list.querySelector<HTMLElement>(`[data-msg-id="${id}"]`)
    if (row !== null) {
      row.scrollIntoView({ block: 'center' })
    } else {
      // 次の行もない（一番新しいところより先・0 件）。一番下を見せる。
      list.scrollTop = list.scrollHeight
    }
    return row
  }, [jumpView, initialJump])
  const listReady = state.status === 'ready'
  useLayoutEffect(() => {
    if (jumpNonce === 0 || !listReady) {
      return
    }
    userScrolledRef.current = false
    const row = showJumpTarget()
    if (!mayTakeFocus()) {
      // 待つ間に、人が入力欄・別の所へ移った。見せるだけで、フォーカスは動かさない。
      return
    }
    if (jumpView?.missing === true) {
      missingRef.current?.focus({ preventScroll: true })
    } else {
      row?.focus({ preventScroll: true })
    }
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
  // スマホの幅で、隠れていた本流が出た（スレッドの列を閉じた）。隠れている間は大きさがなく、移った先を真ん中に出せていない。
  // 人がまだスクロールしていなければ、出し直す（F-19「スマホの幅でスレッドの列を出している間」）。
  useLayoutEffect(() => {
    if (concealed || jumpNonce === 0 || jumpView === null || userScrolledRef.current) {
      return
    }
    showJumpTarget()
    // 隠れていたのが出たときだけ動かす。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [concealed])
  // 画像などがあとから読めて高さが変わっても、人がスクロールするまでは、移った先を見える所に保つ。
  useEffect(() => {
    const list = listRef.current
    if (list === null || jumpNonce === 0) {
      return
    }
    const onLoad = () => {
      if (!userScrolledRef.current) {
        showJumpTarget()
      }
    }
    // 画像・動画の load は外へ伝わらないので、捕まえる側（capture）で受ける。
    list.addEventListener('load', onLoad, true)
    list.addEventListener('loadedmetadata', onLoad, true)
    return () => {
      list.removeEventListener('load', onLoad, true)
      list.removeEventListener('loadedmetadata', onLoad, true)
    }
  }, [jumpNonce, showJumpTarget])
  // 見つからないの文を「閉じる」。フォーカスはメッセージの枠へ（F-19・Q-241）。
  function closeMissing() {
    setJumpView((prev) => (prev === null ? prev : { ...prev, missing: false }))
    // 0 件の会話では、枠が Tab の止まり場所でない。入力欄（なければ会話の名前）へ。
    focusListOrNext()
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

  // ---- 既読にする（F-41「既読になるとき」。Q-152・Q-153） ----
  // 本流の列で、見ている（isWatching）ときに、出し終えた番号（2 つの読み込みの小さいほう）までを既読にする。
  // 同じ番号を何度呼んでもよい（送るかどうかは useUnread の markRead が決める）。
  // 入っていない会話でも送る（サーバーは何もせず 204 を返す。Q-162。のぞいている間に参加したときも、そのまま既読にできるように）。
  function checkRead() {
    if (parentId !== null || stateRef.current.status !== 'ready' || !isWatching()) {
      return
    }
    const seq = Math.min(seenAfterRef.current, seenChangesRef.current)
    if (seq <= 0) {
      return
    }
    readUpToRef.current = Math.max(readUpToRef.current, seq)
    markRead(workspaceId, conversationId, seq)
  }
  const checkReadRef = useRef(checkRead)
  useLayoutEffect(() => {
    checkReadRef.current = checkRead
  })
  // 一覧が出た・出し終えた番号が進んだ・送れなかった既読をもう一度送ってよくなったときに、確かめる。
  // 画面を書き換えて、一番下へ送ったあと（上の useLayoutEffect のあと）に動く。
  // スレッドの列を閉じて、本流が見えるようになったときも（concealed）。
  useEffect(() => {
    // 途中でなくなった（開いたらもう最新まで出ていた・読み足しで届いた）のに、人がまだスクロールしていないと、
    // 「一番下を見ている」の印が立たない。中身が枠より短くスクロールできないときは、いつまでも立たず既読にならない。
    // 今の位置で一番下が見えているかを計り直す（F-19「既読」。移った先を真ん中に出していて一番下が見えていなければ、立てない）。
    const list = listRef.current
    // 隠れている（スマホの幅でスレッドの列を代わりに出している）間は、大きさがなく、いつも「一番下」と計れてしまうので計らない
    // （出たときに、移った先を真ん中に出し直してから、人のスクロールで決まる）。
    if (list !== null && !concealed && list.clientHeight > 0 && !middleRef.current && !stickToBottomRef.current) {
      const fromBottom = list.scrollHeight - list.scrollTop - list.clientHeight
      if (fromBottom < STICK_TO_BOTTOM_PX) {
        stickToBottomRef.current = true
      }
    }
    checkReadRef.current()
  }, [state, seenVersion, retryTick, concealed])
  // タブに戻った・窓にフォーカスが戻ったときにも、確かめる（見ていない間に届いた分を、戻ったときに既読にする）。
  useEffect(() => {
    if (parentId !== null) {
      return
    }
    const onChange = () => checkReadRef.current()
    window.addEventListener('focus', onChange)
    document.addEventListener('visibilitychange', onChange)
    return () => {
      window.removeEventListener('focus', onChange)
      document.removeEventListener('visibilitychange', onChange)
    }
  }, [parentId])

  // ---- スレッドの列の親（F-14） ----
  // 親が消されて、消されていない返信が 0 件になった（送ったときに断られた、もふくむ）。新しい返信は書けない。
  const parentGone =
    threadMode &&
    state.status === 'ready' &&
    (parentRejected || (threadParent !== null && isGoneParent(threadParent)))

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
      inputRef.current.focus()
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
      inputRef.current.focus()
    } else {
      onFocusHeading()
    }
  }, [state.status, jumpView, onFocusHeading, mayTakeFocus])

  // 「ここから未読」の線を前に引くメッセージ（Q-159）：線の番号より後の、ほかの人の、消されていない最初のメッセージ。
  const hasOlderNow = state.status === 'ready' && state.hasOlder
  const unreadLineBefore = useMemo(() => {
    if (parentId !== null || unreadLineAfter === null || messages === null) {
      return null
    }
    const index = messages.findIndex((m) => m.seq > unreadLineAfter && m.userId !== user.id && !m.deleted)
    if (index < 0) {
      return null
    }
    // 読み込んだ一番古いメッセージが、もう「どこまで読んだか」より新しく、さらに古い分がまだあるときは、
    // 本当の最初の未読がもっと上にあるかもしれない。まちがった場所に引かず、古い分を読んで最初の未読が出てきたら、
    // そこに引く（Q-159。未読が 50 件以上あるとき・途中を出しているとき）。一番古い行が自分の発言・消されたものでも同じ
    // （その行は線の候補にならないので、候補の位置だけで見ると、本当の最初の未読より下に引いてしまう。F-19）。
    if (hasOlderNow && messages[0].seq > unreadLineAfter) {
      return null
    }
    return messages[index].id
  }, [parentId, unreadLineAfter, messages, user.id, hasOlderNow])
  const rows = useMemo(
    () => (messages === null ? [] : toRows(messages, unreadLineBefore)),
    [messages, unreadLineBefore],
  )

  // 薄いメッセージ（送っている・送れなかった）。一覧の一番下に出す。
  const outboxItem =
    shownOutbox === null ? null : (
      <li
        className="msg msg-head msg-pending"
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
  const reactionBar = (message: Message, canAdd: boolean) => {
    const ui = reactUi[message.id] ?? REACT_UI_IDLE
    return (
      <ReactionBar
        reactions={message.reactions}
        pending={ui.pending}
        // 「このチャンネルに入っていません」は、参加して書けるようになったら消す（事実が戻ったら消す）。
        error={joined && ui.notJoinedHere ? null : ui.error}
        canAdd={canAdd}
        pickerOpen={picker !== null && picker.messageId === message.id && picker.anchor.dataset.reactionAdd !== undefined}
        onToggle={(emoji, add, button) => void react(message, emoji, add, button)}
        onOpenPicker={(button) => openPicker(message.id, button)}
      />
    )
  }

  // スレッドの列の一番上の、親のメッセージ（F-14「スレッドの列の親」）。操作は出さない（Q-119）。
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
    ) : null

  // 新しい分を読むボタン（途中を出している間。F-19）。古い分のボタンと同じく、読み込み中・失敗のあとも
  // 同じ 1 つのボタンのまま名前だけ変える。薄いメッセージより上（一覧の中、薄いメッセージのすぐ前）に出す。
  const newerBox =
    state.status === 'ready' && state.hasNewer ? (
      <li className="msg-newer" ref={newerBoxRef}>
        {state.newer === 'error' && (
          <p role="alert" className="field-error">
            新しいメッセージを読み込めませんでした。
          </p>
        )}
        <button
          type="button"
          className="secondary"
          onClick={() => void loadNewer()}
          aria-disabled={state.newer === 'loading' ? true : undefined}
        >
          {state.newer === 'loading'
            ? '読み込んでいます…'
            : state.newer === 'error'
              ? 'もう一度試す'
              : 'さらに新しいメッセージを読み込む'}
        </button>
      </li>
    ) : null

  // 「最新のメッセージへ」（途中を出している間。入力欄・「参加する」のすぐ上。F-19）。
  const latestBox =
    state.status === 'ready' && state.hasNewer ? (
      <div className="msg-latest" ref={latestBoxRef}>
        {latestLoad === 'error' && (
          <p role="alert" className="field-error">
            最新のメッセージを読み込めませんでした。
          </p>
        )}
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
    const mine = message.userId === user.id
    const editingThis = edit !== null && edit.messageId === message.id
    // 消されたが、消されていない返信が残っている本流の親（Q-120）。名前・時刻・本文を出さず、操作は「スレッドで返信」だけ。
    const tombstone = isTombstone(message)
    // 「スレッドで返信」は、本流のメッセージにだけ、会話に入っている人に出す（S-05「メッセージの操作」）。
    const canThread = !threadMode && joined && onOpenThread !== undefined
    // 編集は書いた本人だけ。削除は本人と、チャンネルのオーナー（A-01）。編集中のメッセージには出さない。
    const canEdit = mine && !editingThis && !tombstone
    const canDelete = (mine || canDeleteOthers) && !editingThis && !tombstone
    // リアクションを付けられるのは、会話に入っている人（F-17。消されたメッセージには付けられない）。
    const canReact = joined && !tombstone
    const edited = message.editedAt !== null && (
      <span className="msg-edited">（編集済み）</span>
    )
    const className = [
      'msg',
      showHeader ? 'msg-head' : null,
      tombstone ? 'msg-tombstone' : null,
      activeId === message.id ? 'msg-active' : null,
      // 自分宛てのメンションを含むメッセージ・返信に自分宛てのメンションがある親は、薄いオレンジ（F-18「見え方」）。
      mentionsMe(message, user.id, joined) ? 'msg-mention-me' : null,
      // 検索の結果から移った先（3 秒。F-19「出し方」）。
      highlightId === message.id ? 'msg-jump' : null,
    ]
      .filter((c) => c !== null)
      .join(' ')
    const actions =
      canReact || canThread || canEdit || canDelete ? (
        // マウスを乗せる・キーボードで中に入る・（スマホの幅で）押すと、右上に出る。
        <div className="msg-actions" role="group" aria-label="メッセージの操作">
          {canReact && (
            <button
              type="button"
              className="secondary"
              data-action="react"
              aria-expanded={picker?.messageId === message.id && picker.anchor.dataset.action === 'react'}
              onClick={(e) => openPicker(message.id, e.currentTarget)}
            >
              リアクションを付ける
            </button>
          )}
          {canThread && (
            <button
              type="button"
              className="secondary"
              data-action="thread"
              onClick={() => {
                setActiveId(null)
                onOpenThread(message.id, 'thread')
              }}
            >
              スレッドで返信
            </button>
          )}
          {canEdit && (
            <button type="button" className="secondary" data-action="edit" onClick={() => startEdit(message)}>
              編集
            </button>
          )}
          {canDelete && (
            <button type="button" className="secondary" data-action="delete" onClick={() => openDelete(message.id)}>
              削除
            </button>
          )}
        </div>
      ) : null
    // スマホの幅では、押すと操作が出る（長押しはかたまり 18。Q-97）。
    // 操作のボタン・編集の欄・「返信 〇〇 件」・表示名のボタンと札の中を押したときは、ここまで上がってきても何もしない
    // （ボタンの側で消した「押して出した操作」を、ここで出し直さないため）。
    const onRowClick = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest('.msg-actions, .msg-edit, .msg-replies, .msg-name-button, .member-card, .reactions-box') !== null
      ) {
        return
      }
      setActiveId(message.id)
    }
    if (tombstone) {
      return (
        <li
          key={message.id}
          className={className}
          data-msg-id={message.id}
          data-highlight={highlightId === message.id ? 'true' : undefined}
          tabIndex={-1}
          onClick={onRowClick}
        >
          <div className="msg-row">
            <span className="msg-avatar-space" aria-hidden="true" />
            <div className="msg-content">
              <p className="msg-deleted">このメッセージは削除されました</p>
              {replySummary(message)}
            </div>
          </div>
          {actions}
        </li>
      )
    }
    return (
    <li
      key={message.id}
      className={className}
      data-msg-id={message.id}
      data-highlight={highlightId === message.id ? 'true' : undefined}
      // tabIndex -1：プログラムからだけフォーカスを移せる（消したあとの行き先・検索の結果から移った先）。
      tabIndex={-1}
      onClick={onRowClick}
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
      <div className="msg-row">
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
              saving={editUi.saving}
              error={editUi.error}
              conflictBody={editUi.conflict}
              attachmentsChanged={edit.attachmentsChanged === true}
              busyNote={editUi.busyNote}
              onChange={changeEdit}
              onSave={() => void saveEdit()}
              onCancel={cancelEdit}
              attach={{
                userId: user.id,
                slot: editSlot(conversationId, message.id),
                target: attachTarget,
                kept: edit.kept ?? message.attachments,
                onRemoveKept: (id) => removeKept(message, id),
              }}
              mention={{
                people: composerMention.people,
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
      </div>
      {actions}
    </li>
    )
  }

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
        {threadMode ? 'このメッセージは見つかりません。' : 'この会話は見つかりません。'}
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
            {/* スレッドが届かなかったときは、スレッドのことだと分かる文にする（F-14）。人が変わった・ログインが切れたは、本流と同じ文。 */}
            {threadMode && state.failure === 'network' ? 'スレッドを読み込めませんでした。' : loadFailureMessage(state.failure)}
          </p>
          <button type="button" className="secondary" onClick={retry}>
            もう一度試す
          </button>
        </div>
        {/* 一覧を読めなかったときも、送っている・送れなかったメッセージは隠さない。 */}
        {outboxItem !== null && (
          <ol aria-label={listLabel} className="msg-list">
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
          <ol aria-label={listLabel} className="msg-list">
            {rows.map((row) => renderRow(row))}
            {newerBox}
            {outboxItem}
          </ol>
        )}
      </>
    )
  } else if (state.messages.length === 0 && outboxItem === null && newerBox === null) {
    content = (
      <>
        <p className="sub">
          {joined ? 'まだメッセージがありません。最初のメッセージを送りましょう' : 'まだメッセージがありません。'}
        </p>
      </>
    )
  } else {
    content = (
      <>
        {olderBox}
        <ol aria-label={listLabel} className="msg-list">
          {rows.map((row) => renderRow(row))}
          {newerBox}
          {outboxItem}
        </ol>
      </>
    )
  }

  // 読み進めるもの（メッセージ・薄いメッセージ）が出ているか。
  const hasMessages = (state.status === 'ready' && state.messages.length > 0) || (state.status !== 'loading' && outboxItem !== null)

  // 会話がもう開けない（見つからない・削除された）。入力欄も「参加する」も出さない。
  const gone = state.status === 'notFound' || state.status === 'deleted'
  // 入力欄（と「参加する」）を出すか。スレッドの親が消えて返信もないときは、もう書けないので出さない（F-14）。
  const canWrite = !gone && !parentGone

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
          editInputRef.current.focus()
        } else {
          onFocusHeading()
        }
      }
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
        {lostEdits.map((lost, index) => (
          // 同じメッセージの枠が 2 つあることがあるので、並びの番号も鍵に入れる。
          <div key={`lost:${lost.messageId}:${index}`} className="info-box channel-notice">
            {/* tabIndex -1：プログラムからフォーカスを移せる（編集中に消されて、欄が閉じたときの行き先）。 */}
            <p role="status" tabIndex={-1} data-pane={paneId} data-lost-id={lost.messageId}>
              このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。
            </p>
            <div className="leftover">
              {lost.body !== '' && (
                <textarea
                  readOnly
                  aria-label="書いていた文"
                  value={lost.body}
                  rows={Math.min(Math.max(lost.body.split('\n').length, 2), 6)}
                />
              )}
              <LeftoverFiles names={lost.fileNames ?? []} />
            </div>
            <button type="button" className="secondary" onClick={() => closeLost(lost)}>
              閉じる
            </button>
          </div>
        ))}
        {/* 閉じたスレッドに残った文（Q-125）。出し方は、上の枠と同じ。「閉じる」で、そのスレッドの覚えから捨てる。 */}
        {threadLost.map(({ place: threadPlace, lost }, index) => (
          <div key={`thread-lost:${threadPlace.parentId}:${lost.messageId}:${index}`} className="info-box channel-notice">
            <p role="status" tabIndex={-1} data-pane={paneId} data-lost-id={lost.messageId}>
              このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。
            </p>
            <div className="leftover">
              {lost.body !== '' && (
                <textarea
                  readOnly
                  aria-label="書いていた文"
                  value={lost.body}
                  rows={Math.min(Math.max(lost.body.split('\n').length, 2), 6)}
                />
              )}
              <LeftoverFiles names={lost.fileNames ?? []} />
            </div>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                dismissLostEdit(user.id, threadPlace, lost)
                // 押したボタンは消える。会話の名前へ移す。
                onFocusHeading()
              }}
            >
              閉じる
            </button>
          </div>
        ))}
        {edit !== null && lookupFailed && (
          <div className="info-box channel-notice">
            <p role="status">編集中の文がありますが、メッセージを読み込めませんでした。</p>
            <div className="leftover">
              <textarea
                readOnly
                aria-label="編集中の文"
                value={edit.body}
                rows={Math.min(Math.max(edit.body.split('\n').length, 2), 6)}
              />
            </div>
            <div className="msg-failed">
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  // 聞き直す間、この枠は消える。フォーカスを、会話の名前へ移す。
                  retryLookup()
                  onFocusHeading()
                }}
              >
                もう一度試す
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  // 編集をやめる（文を捨てる）。押したボタンは消えるので、会話の名前へ移す。
                  setEdit(null)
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
      {deleteTarget !== null && (
        <DeleteDialog deleting={deleteUi.deleting} error={deleteUi.error} onConfirm={() => void confirmDelete()} onClose={closeDelete} />
      )}
      {/* 移った先が見つからなかったときの文と「閉じる」。スクロールする枠の外（すぐ上）に置く
          （枠の中だと、次のメッセージを真ん中に出すためのスクロールで、文が上へ隠れる。F-19・Q-241）。 */}
      {missingNotice}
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
        // 人がスクロールした印（プログラムが動かしたスクロールと見分ける。F-19）。
        onWheel={markUserScroll}
        onTouchStart={markUserScroll}
        onKeyDown={markUserScroll}
        onPointerDown={markUserScroll}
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
        {...(hasMessages && !gone
          ? { tabIndex: 0, role: 'region', 'aria-label': threadMode ? 'スレッドのメッセージ' : '会話のメッセージ' }
          : {})}
      >
        {content}
      </div>
      {latestBox}
      {canWrite && !joined && (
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
      {canWrite && joined && dmPartnerGone && (
        <DmGoneBox
          boxRef={goneBoxRef}
          textRef={goneTextRef}
          notice={error}
          text={[outbox?.body ?? '', body].filter((part) => part !== '').join('\n')}
        />
      )}
      {canWrite && joined && !dmPartnerGone && (
        <Composer
          formRef={composerRef}
          inputRef={inputRef}
          // 読み上げの名前と、空のときに薄く出す文（S-05。スレッドの列では「返信」「返信を書く」）。
          label={threadMode ? '返信' : 'メッセージ'}
          placeholder={threadMode ? '返信を書く' : 'メッセージを書く'}
          body={body}
          error={error}
          locked={outbox !== null}
          hasFailed={outbox !== null && outbox.status === 'failed'}
          loggingOut={loggingOut}
          canRemember={canRemember}
          onChange={handleChange}
          onInsert={insertText}
          onSend={send}
          userId={user.id}
          attachSlot={attachSlot}
          attachTarget={attachTarget}
          mention={composerMention}
        />
      )}
      {picker !== null && !pickerTargetGone && (
        <EmojiPicker
          anchor={picker.anchor}
          onPick={(emoji) => closePicker(emoji, 'esc')}
          onClose={(reason) => closePicker(null, reason)}
        />
      )}
    </>
  )
}

// DM の相手が、もうワークスペースにいないときに、入力欄の場所に出す枠（F-12・Q-128）。
// 書きかけ・送れていない文は、消さずに、選んでコピーできる形で出す。相手が戻ったら、入力欄に戻る。
function DmGoneBox({
  boxRef,
  textRef,
  notice,
  text,
}: {
  // この枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  boxRef: (node: HTMLElement | null) => void
  textRef: RefObject<HTMLParagraphElement | null>
  // 送ろうとして断られたときの理由（ないときは null）。
  notice: string | null
  // 残っている文（送れていない文と、入力欄の書きかけ）。なければ空。
  text: string
}) {
  return (
    <div className="composer join-box dm-gone" ref={boxRef}>
      {notice !== null && (
        <p className="field-error" role="alert">
          {notice}
        </p>
      )}
      {/* tabIndex -1：入力欄が消えたときの、フォーカスの行き先。 */}
      <p className="sub" ref={textRef} tabIndex={-1}>
        この人はワークスペースにいません
      </p>
      {text !== '' && (
        <div className="leftover">
          <p id="dm-gone-hint">書きかけの文は、この人がワークスペースに戻ると入力欄に戻ります。</p>
          {/* 押すと全部を選ぶ（コピーしやすいように）。 */}
          <textarea
            readOnly
            aria-label="書きかけの文"
            aria-describedby="dm-gone-hint"
            rows={Math.min(Math.max(text.split('\n').length, 2), 6)}
            value={text}
            onFocus={(e) => e.currentTarget.select()}
          />
        </div>
      )}
    </div>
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
  // 説明の文の id。本流とスレッドの列に 1 つずつ出るので、同じ id にしない。
  const hintId = useId()
  const aliveRef = useAliveRef()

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
        <p id={hintId} className="sub">
          このチャンネルに参加すると、書き込めます。
          {hasDraft && '書きかけの文は、参加すると入力欄に戻ります。'}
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

// @channel の確かめを出す、チャンネルの人数の下限（A-10・Q-171）。
const channelConfirmMin = 6

// 会話の様子（@ の候補と @channel の確かめに使う）。
export type MentionScope =
  | { kind: 'channel'; name: string; memberCount: number }
  | { kind: 'dm'; partner: { id: number; loginId: string; displayName: string; active: boolean } }

// 入力欄に渡す、@ の候補と @channel の確かめの中身。channel は、@channel を使える入力欄（チャンネルの本流）のときだけ。
type ComposerMention = {
  people: readonly MentionPerson[]
  channel: { name: string; memberCount: number } | null
  onOpen: () => void
}

// 入力欄と「送信」（F-11）。本文の決まり（文字の数など）は、サーバーだけが確かめる。
// 送る処理と状態は、外側（MessagePane）が持つ。ここは、出すだけ。
function Composer({
  formRef,
  inputRef,
  label,
  placeholder,
  body,
  error,
  locked,
  hasFailed,
  loggingOut,
  canRemember,
  onChange,
  onInsert,
  onSend,
  userId,
  attachSlot,
  attachTarget,
  mention,
}: {
  // @ の候補と @channel の確かめ（F-18）。
  mention: ComposerMention
  // 入力欄の枠が消えるときに、フォーカスが中にあったかを見るための ref（外側の useVanishWatch）。
  formRef: (node: HTMLElement | null) => void
  inputRef: RefObject<HTMLTextAreaElement | null>
  // 入力欄の読み上げの名前と、空のときに薄く出す文。
  label: string
  placeholder: string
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
  // 絵文字のボタンで選んだ絵文字を入れたあとの、入力欄の文全部。
  onInsert: (value: string) => void
  onSend: () => void
  // 添付の入れ物（F-16）。
  userId: number
  attachSlot: string
  attachTarget: UploadTarget | null
}) {
  const uploads = useUploadSlot(userId, attachSlot)
  const summary = slotSummary(uploads)
  // アップロードの途中・待っている見本があるか（「アップロードが終わると送信できます。」を出す）。
  const uploading = uploads.items.some((i) => i.status === 'waiting' || i.status === 'uploading')
  // ファイルを運んで、入力欄の上にいる間（枠を青い点線にする）。
  const [dragging, setDragging] = useState(false)
  const drop = useAttachDrop(attachTarget, attachSlot, locked, setDragging)
  // 入力欄の絵文字のボタン（S-05。Q-147）。開いている部品の置き場（押したボタン）。
  const [emojiAnchor, setEmojiAnchor] = useState<HTMLElement | null>(null)
  // 絵文字を入れたあとに置くカーソルの場所（画面を書き換えたあとに置く）。
  const caretRef = useRef<number | null>(null)

  // 選んだ（emoji）・閉じた（emoji は null。reason は閉じた理由）。
  function pickEmoji(emoji: string | null, reason: PickerCloseReason | null) {
    // 外を押して閉じたときは、押した場所がフォーカスを取らなかったときだけ、押す操作が終わったあとに戻す
    // （行き場をなくさない。指では click のあとに見るので、外を押した途中で画面のキーボードは出ない）。Tab で外へ出たときは、移った先のまま。
    const refocus = emoji !== null || reason === 'esc'
    setEmojiAnchor(null)
    const input = inputRef.current
    if (input === null) {
      return
    }
    if (refocus) {
      input.focus()
    } else if (reason === 'outside') {
      // 押す操作が終わったあと、フォーカスがどこにもないときだけ戻す（pickerClose.ts の refocusAfterOutsidePress）。
      refocusAfterOutsidePress(() => {
        // 入力欄は、部品と同じ入力の箱の中にある。箱ごと消えていたら（会話を移った）、移った先の画面が行き先を決める。
        if (input.isConnected) {
          input.focus({ preventScroll: true })
        }
      })
    }
    // 書き換えられない間（薄いメッセージがある）は入れない。部品を開いている間に入力欄を離れずに送ることはできない
    // （送るには入力欄かボタンへ移る＝部品が閉じる）ので、ここに来るのは別の画面の操作で書き換えられなくなったときだけ。
    // その理由は、入力欄の下に出ている。
    if (emoji === null || locked) {
      return
    }
    // カーソルの位置に入れる。文を選んでいたら、その文と置き換える。
    const start = input.selectionStart ?? body.length
    const end = input.selectionEnd ?? start
    caretRef.current = start + emoji.length
    onInsert(body.slice(0, start) + emoji + body.slice(end))
  }

  useLayoutEffect(() => {
    const caret = caretRef.current
    const input = inputRef.current
    if (caret === null || input === null) {
      return
    }
    caretRef.current = null
    // カーソルは、入れた絵文字の後ろ。
    input.setSelectionRange(caret, caret)
  }, [body, inputRef])

  // 文の長さに合わせて、入力欄の高さを広げる（1 行から、上限まで）。
  useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) {
      return
    }
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, COMPOSER_MAX_HEIGHT_PX)}px`
  }, [body, inputRef])

  // 送れないとき：送っている・ログアウトの途中・アップロードが終わっていない・本文も添付も空（F-11・F-16「送る前」）。
  const cannotSend = locked || loggingOut || summary.unfinished || (cleanBody(body) === '' && summary.done === 0)

  // @ の候補（F-18）。
  const suggest = useMentionSuggest({
    inputRef,
    body,
    onInsert,
    people: mention.people,
    allowChannel: mention.channel !== null,
    onOpen: mention.onOpen,
    disabled: locked,
  })

  // @channel の確かめ（A-10・Q-171）を出しているか。
  const [confirmChannel, setConfirmChannel] = useState(false)
  const confirmCancelRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (confirmChannel) {
      // 開いたら「やめる」にフォーカス（Enter のうっかりで全員を呼ばない）。
      confirmCancelRef.current?.focus()
    }
  }, [confirmChannel])
  // 文が変わって @channel がなくなったら、確かめは閉じる（確かめた中身と送る中身を食いちがわせない）。
  // 書き直しの途中で閉じる（効果の中で閉じると、1 回だけ古い確かめを描いてしまう）。
  if (confirmChannel && !findMentions(body).channel) {
    setConfirmChannel(false)
  }

  // 送る前に、6 人以上のチャンネルで @channel があれば確かめる。
  function trySend() {
    const channel = mention.channel
    // 送れないとき（アップロードの途中・本文も添付も空など）は、確かめを開かない（送らないので。理由は欄の下に出ている）。
    if (!cannotSend && channel !== null && channel.memberCount >= channelConfirmMin && findMentions(body).channel) {
      setConfirmChannel(true)
      return
    }
    onSend()
  }

  function closeConfirm() {
    setConfirmChannel(false)
    inputRef.current?.focus()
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
    // isComposing が付かないブラウザのために、変換中を表す古い番号（229）も見る。
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return
    }
    if (isNarrowScreen()) {
      // スマホの幅では、Enter は改行。送信はボタンだけ。
      return
    }
    event.preventDefault()
    trySend()
  }

  // 説明の文の id。本流とスレッドの列に 1 つずつ出るので、列ごとに分ける。
  const idBase = useId()
  const errorId = `${idBase}-error`
  const blockedId = `${idBase}-blocked`
  const loggingOutId = `${idBase}-logging-out`
  const uploadingId = `${idBase}-uploading`
  // 入力欄が指す説明の文。出ている文だけを指す（ない文を指さない）。
  const describedBy = [
    error !== null ? errorId : null,
    hasFailed ? blockedId : null,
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
      <InterruptedNotice userId={userId} slot={attachSlot} state={uploads} />
      {dragging && (
        <p className="composer-drop-note" aria-hidden="true">
          ここに落として添付
        </p>
      )}
      {suggest.list}
      {confirmChannel && mention.channel !== null && (
        // @channel の確かめ（A-10）。入力欄のすぐ上に出す。
        <div className="mention-confirm" role="group" aria-label="全員への通知の確かめ">
          <p>
            #{mention.channel.name} の {mention.channel.memberCount} 人全員に通知します。送りますか？
          </p>
          <div className="mention-confirm-actions">
            <button
              type="button"
              className="primary"
              onClick={() => {
                // 1 回だけ送る（2 回押しても、閉じたあとは押せない）。
                setConfirmChannel(false)
                onSend()
                inputRef.current?.focus()
              }}
            >
              送る
            </button>
            <button
              type="button"
              className="secondary"
              ref={confirmCancelRef}
              onClick={closeConfirm}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  closeConfirm()
                }
              }}
            >
              やめる
            </button>
          </div>
        </div>
      )}
      <div className="composer-row">
        <textarea
          ref={inputRef}
          aria-label={label}
          aria-describedby={describedBy !== '' ? describedBy : undefined}
          aria-invalid={error !== null}
          {...suggest.inputProps}
          rows={1}
          value={body}
          onChange={onChange}
          onKeyDown={handleKeyDown}
          onPaste={drop.onPaste}
          onKeyUp={(e) => {
            // 左右のキー・Home・End でカーソルが動いたら、候補を読み直す。
            if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End') {
              if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
                suggest.onCaretMove()
              }
            }
          }}
          onClick={suggest.onCaretMove}
          // 入力欄を離れたら、候補は閉じる（候補を押して決めるときは、押してもフォーカスが動かない作り）。
          onBlur={suggest.close}
          // 薄いメッセージがある間は、書き換えられないようにする。
          // disabled にしないのは、入力欄からカーソルが外れないようにするため。
          readOnly={locked}
          placeholder={placeholder}
        />
        <button
          type="button"
          className="secondary composer-emoji"
          aria-label="絵文字を入れる"
          aria-expanded={emojiAnchor !== null}
          // 薄いメッセージがある間は、書き換えられない（理由は、下の文に出ている）。
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) {
              return
            }
            if (emojiAnchor !== null) {
              // もう一度押して閉じた。押したボタンにフォーカスを置く（押してもフォーカスを取らないブラウザでは、
              // 部品の中にあったフォーカスが行き場をなくすため）。
              const button = e.currentTarget
              setEmojiAnchor(null)
              button.focus()
              return
            }
            setEmojiAnchor(e.currentTarget)
          }}
        >
          <span aria-hidden="true">😀</span>
        </button>
        <AttachButton target={attachTarget} slot={attachSlot} blocked={locked} />
        <button
          type="submit"
          className="primary"
          disabled={cannotSend}
        >
          送信
        </button>
      </div>
      <AttachmentPreviews userId={userId} slot={attachSlot} state={uploads} fieldRef={inputRef} />
      {uploading && (
        <p id={uploadingId} role="status" className="attach-note">
          アップロードが終わると送信できます。
        </p>
      )}
      {emojiAnchor !== null && (
        <EmojiPicker
          anchor={emojiAnchor}
          onPick={(emoji) => pickEmoji(emoji, null)}
          onClose={(reason) => pickEmoji(null, reason)}
        />
      )}
      {error !== null && (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      )}
      {hasFailed && (
        <p id={blockedId} role="status" className="info-box">
          送れなかったメッセージがあります。「もう一度送る」か「取り消す」を選ぶと、次のメッセージを書けます。
        </p>
      )}
      {loggingOut && (
        <p id={loggingOutId} role="status" className="info-box">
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
