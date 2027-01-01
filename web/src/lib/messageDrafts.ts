// メッセージの書きかけ（入力欄の文と、送信の合言葉）を、タブの中に、人ごと・会話ごとに覚える（機能定義書の F-11・Q-30）。
//
// なぜ覚えるか：
//   - ほかの会話に移って戻ったとき・読み込み直したとき・ログインし直したときに、書きかけを残すため。
//   - 送ったのに返事が届かず、読み込み直してから送り直したときも、同じ合言葉を使うため
//     （合言葉が変わると、サーバーは別の送信と見て、同じメッセージが 2 つできる。C-04）。
//
// 覚える場所は sessionStorage（このタブだけ・タブを閉じると消える）。人ごとに名前を分け、別の人には出さない。
// sessionStorage に書けないとき（入れ物がいっぱい・ブラウザの設定で止められている）は、ページの中（下の memory）に覚える。
// このときは、会話を移って戻っても残るが、読み込み直すと消える。
//
// 覚える単位は「場所」：会話の本流（会話の番号）か、スレッド（会話の番号と親の番号。F-14「返信の書きかけ」）。
// スレッドの分は、本流の分とは別に覚える。会話ごとに残りを集める・消す処理（チャンネルの削除・抜ける・退出の枠）は、
// その会話のスレッドの分もまとめて扱う（下の threadPlacesOf・clearMessageDraft）。

import { fromStoredAttachments, removeAttachment, type Attachment } from '../api/attachments.ts'
import {
  composeSlot,
  discardConversationSlots,
  editSlot,
  endSlot,
  hasUnsavedAttachments,
  heldUploadReasons,
  slotKeyOf,
  storeUnsavedAttachments,
  subscribeUploads,
  takeSlotFiles,
  threadParentsWithFiles,
  type FileReason,
} from './attachmentUploads.ts'
import { CLIENT_KEY_PATTERN } from './newWorkspaceDraft.ts'
import { draftsStorageKey as storageKey, storeDrafts } from './pendingFiles.ts'
import { SENT_THEN_DELETED_MESSAGE, uploadCodesOf } from './sendReasons.ts'
import { hasUnknownLogout, isClosed, logoutCount } from './tabGuard.ts'

// 「断られた」の印（断りの返事が来た時だけ、薄いメッセージに付ける）。
// canResend：直さなくても、あとで送れるか（入っていない・相手がいない・ログインが切れていた、など）。
// reason：薄いメッセージのすぐ下に出す理由（当てはまらなくなったら、これだけを消す）。
// unavailableIds：使えなくなった添付の番号（入力欄に戻す時に、印を付ける）。
export type Refused = { canResend: boolean; reason?: string; unavailableIds?: number[] }

// 送って、まだ「送れた」と分かっていない送信。refused がなければ、返事を待っているか、届いたか分からない。
export type PendingSend = { body: string; clientKey: string; attachments?: Attachment[]; refused?: Refused }

// 書きかけを覚える場所。数は会話の本流、{ conversationId, parentId } はスレッド。
export type DraftPlace = number | { conversationId: number; parentId: number }

// 場所を、覚えるときの名前（表の鍵）にする。本流は「7」、スレッドは「7/123」。
function placeKey(place: DraftPlace): string {
  return typeof place === 'number' ? String(place) : `${place.conversationId}/${place.parentId}`
}

// 鍵の形（本流か、スレッド）。形の違う鍵は、覚えていないものとして扱う。
const PLACE_KEY_PATTERN = /^[1-9]\d*(\/[1-9]\d*)?$/

export type MessageDraft = {
  // 入力欄に入っている文（入れたまま）。
  body: string
  // 送って、まだ「送れた」と分かっていない送信（画面には、薄いメッセージとして出す。C-07）。
  // body は、送った文を直したもの（cleanBody）。送り直すときは、この合言葉をもう一度使う。
  // 入力欄の文（上の body）とは別に持つ。送ったとき、文は入力欄からこちらへ移る。
  // attachments は、一緒に送った添付（F-16。なければ省く）。送り直すときも同じ添付を送る（Q-188）。
  pending: PendingSend | null
  // 次のどちらか 1 つの理由（同時には残らない。どちらも、次に送った時に消える）。
  //   ① 断られた文を「入力欄に戻す」で戻した時の、断られた理由。入力欄の下に出す。入力欄を書き換えたら消す。
  //   ② 送った文が届いていて、もう消されていた（SENT_THEN_DELETED_MESSAGE。L-100・Q-687）。薄いメッセージの場所に「閉じる」つきで出す。
  //      打っても消さない。消すのは「閉じる」・次に送った時・ログアウトだけ（下の keptReason が引きつぐ）。
  // 会話を移って戻っても・読み込み直しても出せるように覚える。
  returnedError?: string
  // 編集中の文（F-13・Q-95）。会話の中で 1 つだけ。なければ null。
  // 書くときに省く（undefined）と、覚えてある分をそのまま残す（入力欄の書きかけだけを書き直す処理が、
  // 編集中の文を黙って消さないように）。消すときは null を渡す。
  edit?: EditDraft | null
  // 編集中にメッセージが消されて、行き場のなくなった文（F-13「編集中のメッセージが、ほかで消された」）。
  // 知らせの枠で「閉じる」を押すまで覚える。書くときに省くと、覚えてある分を残す。
  lostEdits?: LostEdit[]
}

// 編集中の文。base は、編集を始めたときのメッセージの版（changeSeq。Q-94）。
// conflict は、保存を断られた（ほかの画面で直されていた）ときの今の本文。あれば、編集の欄の上に出す。
// 画面を離れている間に断られても、戻ったとき・読み込み直したときに、すぐ知らせるため（X1＝B）。
// kept は、残す元の添付（F-13「外した添付」）。「×」で外すと、ここから除く。保存するまでサーバーには何もしない。
// 省いたとき（かたまり 14 より前に覚えた文）は、添付に触れない（保存のときに添付の組を送らない）。
// removed は、この編集で「×」で外した元の添付の番号。ほかの画面で添付が変えられて保存を断られたとき、残す添付を
// サーバーの今の組に合わせ直しても、自分で外した分は外したままにするために覚える（Q-193）。
// attachmentsChanged は、合わせ直して残す添付が変わったか（編集の欄の上に「添付も変えられています」を出す）。
// error は、保存できなかった理由（送信の returnedError と同じ。返事が来たときに編集の欄が見えていなくても、
// 欄が次に出たときに理由が出るように。Q-541）。書き換えたら消す。
export type EditDraft = {
  messageId: number
  body: string
  base: number
  error?: string
  conflict?: string
  kept?: Attachment[]
  removed?: number[]
  attachmentsChanged?: true
}

// ほかの画面で直されていて保存を断られたとき（Q-94）、残す添付をサーバーの今の組に合わせ直す（Q-193）。
// 今の組から、自分で外した分だけを除く（ほかの画面で足された添付は残る・外された添付は消える）。
// 残す添付が変わったら、attachmentsChanged を付ける（いちど付いたら、保存するまで外さない）。
// kept がない（添付に触れない、前の形の）編集は、そのまま返す。
export function rebaseKept(edit: EditDraft, latest: Attachment[]): EditDraft {
  if (edit.kept === undefined) {
    return edit
  }
  const removed = new Set(edit.removed ?? [])
  const kept = latest.filter((a) => !removed.has(a.id))
  const same = kept.length === edit.kept.length && kept.every((a, i) => a.id === edit.kept?.[i]?.id)
  return { ...edit, kept, ...(same && edit.attachmentsChanged !== true ? {} : { attachmentsChanged: true as const }) }
}

// 行き場のなくなった編集の文。
// fileNames は、一緒に付けていた添付の名前（知らせに出す。F-16「もう送れない書きかけの添付」）。
// attachmentIds は、そのうちサーバーに置けた添付の番号（「閉じる」でサーバーから消す。Q-189）。
// reasons は、断られた添付の理由（名前の下に出す。当てはまらなくなったら、理由だけを消す。R13・Q-1022・Q-1025）。
// 添付だけで文がないときは、body は空。
export type LostEdit = { messageId: number; body: string; fileNames?: string[]; attachmentIds?: number[]; reasons?: FileReason[] }

// 何も覚えていないときに、読む側へ返す形。
const NONE: MessageDraft = { body: '', pending: null }

// 全部を消すときに書く形（編集の分も、はっきり null・空にする。省くと残ってしまう）。
const EMPTY: MessageDraft = { body: '', pending: null, edit: null, lostEdits: [] }

// 書きかけを作る。理由（returnedError）は、あるときだけ付ける。編集の分（edit・lostEdits）は、渡されたものをそのまま付ける。
function makeDraft(
  body: string,
  pending: MessageDraft['pending'],
  returnedError?: string,
  extra: Pick<MessageDraft, 'edit' | 'lostEdits'> = {},
): MessageDraft {
  const base: MessageDraft = { body, pending, ...extra }
  return returnedError !== undefined && returnedError !== '' ? { ...base, returnedError } : base
}

// 入力欄を書き換えても残す理由（送った文が、届いたあとに消されていた）。
function keptReason(draft: MessageDraft): string | undefined {
  return draft.returnedError === SENT_THEN_DELETED_MESSAGE ? draft.returnedError : undefined
}

// 覚えるときの 1 つ分：書きかけと、それを書いたときの「その人がログアウトした回数」（tabGuard.ts の logoutCount）。
// ほかのタブでログアウトして回数が増えたら、増える前に書いた分だけを消す（Q-73）。外へは書きかけだけを返す。
type Stored = { draft: MessageDraft; n: number }

// sessionStorage に書けなかった分を、ページの中に覚えておく場所。人の番号 → 会話の番号（文字）→ 書きかけ。
// 「消した」も、空の書きかけとして覚える（sessionStorage に古い分が残っていても、消したほうを使うため）。
// 次に sessionStorage に書けたら、その人の分は sessionStorage に全部入るので、ここからは消す。
const memory = new Map<number, Map<string, Stored>>()

// ページの中に覚えた分を、全部忘れる。テストが、前のテストの分を持ちこさないために使う。
export function resetMessageDraftMemory(): void {
  memory.clear()
  closedLost.clear()
}

// 理由だけが残っているときも、覚える（文を戻さない断り・添付だけの送信の断りでも、戻ったときに理由を出す。L-100）。
function isEmpty(draft: MessageDraft): boolean {
  return (
    draft.body === '' &&
    draft.pending === null &&
    (draft.returnedError ?? '') === '' &&
    (draft.edit ?? null) === null &&
    (draft.lostEdits ?? []).length === 0
  )
}

// 正の整数か（メッセージの番号）。
function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

// 覚えてある編集中の文を、使える形に直す。形が違えば null。
function toEdit(v: unknown): EditDraft | null {
  if (
    !isRecord(v) ||
    !isPositiveInt(v.messageId) ||
    typeof v.body !== 'string' ||
    typeof v.base !== 'number' ||
    !Number.isSafeInteger(v.base) ||
    v.base < 0
  ) {
    return null
  }
  // error・conflict は、文字のときだけ付ける（形の違うものは、ないものとして扱う）。kept は、並びのときだけ付ける。
  return {
    messageId: v.messageId,
    body: v.body,
    base: v.base,
    ...(typeof v.error === 'string' ? { error: v.error } : {}),
    ...(typeof v.conflict === 'string' ? { conflict: v.conflict } : {}),
    ...(Array.isArray(v.kept) ? { kept: fromStoredAttachments(v.kept) } : {}),
    ...(Array.isArray(v.removed) ? { removed: v.removed.filter(isPositiveInt) } : {}),
    ...(v.attachmentsChanged === true ? { attachmentsChanged: true as const } : {}),
  }
}

// 覚えてある、行き場のなくなった文の並びを、使える形に直す。形の違うものは外す。
function toLostEdits(v: unknown): LostEdit[] {
  if (!Array.isArray(v)) {
    return []
  }
  return v.flatMap((item) => {
    if (!isRecord(item) || !isPositiveInt(item.messageId) || typeof item.body !== 'string') {
      return []
    }
    const fileNames = Array.isArray(item.fileNames)
      ? item.fileNames.filter((n): n is string => typeof n === 'string' && n !== '')
      : []
    const attachmentIds = Array.isArray(item.attachmentIds) ? item.attachmentIds.filter(isPositiveInt) : []
    // 理由の欄がない（前の版が覚えた）・形が違うときは、理由なしで読む。
    const reasons = Array.isArray(item.reasons)
      ? item.reasons.flatMap((r: unknown) =>
          isRecord(r) && typeof r.name === 'string' && typeof r.code === 'string' && typeof r.reason === 'string' && r.reason !== ''
            ? [{ name: r.name, code: r.code, reason: r.reason }]
            : [],
        )
      : []
    // 文も添付もないものは、出すものがないので外す。
    if (item.body === '' && fileNames.length === 0) {
      return []
    }
    return [
      {
        messageId: item.messageId,
        body: item.body,
        ...(fileNames.length > 0 ? { fileNames } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        ...(reasons.length > 0 ? { reasons } : {}),
      },
    ]
  })
}

// 本文を、サーバーが保存するときと同じ形に直す（サーバーの message.CleanBody と同じ決まり）。
// 改行の書き方を 1 つ（LF）にそろえ、前後の空白（改行も含む）を取る。
//
// 空白の集まりは、サーバー（Go の strings.TrimSpace）と同じ Unicode の White_Space にする。
// JavaScript の trim() は、集まりが少し違う（「次の行」U+0085 を取らず、「幅のない空白」U+FEFF を取る）。
// 違うままだと、サーバーには同じ本文なのに、画面が別の送信と見て別の合言葉を付けることがある。
export function cleanBody(body: string): string {
  return body
    .replace(/\r\n?/g, '\n')
    .replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// 覚えてある「断られた」の印を、使える形に直す。形が違えば、印はないものとして扱う（文は残る）。
function toRefused(v: unknown): Refused | undefined {
  if (!isRecord(v) || typeof v.canResend !== 'boolean') {
    return undefined
  }
  const ids = Array.isArray(v.unavailableIds) ? v.unavailableIds.filter(isPositiveInt) : []
  return {
    canResend: v.canResend,
    ...(typeof v.reason === 'string' && v.reason !== '' ? { reason: v.reason } : {}),
    ...(ids.length > 0 ? { unavailableIds: ids } : {}),
  }
}

// 覚えてある 1 つ分を、使える形に直す。形の違うところは、ないものとして扱う。
function toDraft(v: unknown): MessageDraft {
  if (!isRecord(v)) {
    return NONE
  }
  const body = typeof v.body === 'string' ? v.body : ''
  let pending: MessageDraft['pending'] = null
  if (
    isRecord(v.pending) &&
    typeof v.pending.body === 'string' &&
    typeof v.pending.clientKey === 'string' &&
    CLIENT_KEY_PATTERN.test(v.pending.clientKey)
  ) {
    const attachments = fromStoredAttachments(v.pending.attachments)
    const refused = toRefused(v.pending.refused)
    pending = {
      body: v.pending.body,
      clientKey: v.pending.clientKey,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(refused !== undefined ? { refused } : {}),
    }
  }
  // 編集の分は、あるときだけ付ける（読む側は、ないときを null・空として扱う）。
  const edit = toEdit(v.edit)
  const lostEdits = toLostEdits(v.lostEdits)
  return makeDraft(body, pending, typeof v.returnedError === 'string' ? v.returnedError : undefined, {
    ...(edit !== null ? { edit } : {}),
    ...(lostEdits.length > 0 ? { lostEdits } : {}),
  })
}

// 書く分（next）のうち、省かれた編集の分（edit・lostEdits が undefined）を、覚えてある分（prev）で埋める。
function withKeptEdits(next: MessageDraft, prev: MessageDraft | undefined): MessageDraft {
  return {
    ...next,
    edit: next.edit === undefined ? (prev?.edit ?? null) : next.edit,
    lostEdits: next.lostEdits === undefined ? (prev?.lostEdits ?? []) : next.lostEdits,
  }
}

// その人の、全部の会話の書きかけを読む。会話の番号（文字）から引く表で返す。
// 表は Map で持つ（普通のオブジェクトだと、もとからある名前を引いたときに、関数が出てくることがある）。
function readEntries(userId: number): Map<string, Stored> {
  const all = new Map<string, Stored>()
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (isRecord(data)) {
      for (const [key, value] of Object.entries(data)) {
        if (PLACE_KEY_PATTERN.test(key)) {
          const draft = toDraft(value)
          if (!isEmpty(draft)) {
            // 回数がない（前の版が覚えた）・形が違うときは 0（ログアウトがあれば、その前に書いたものとして扱う）。
            const n = isRecord(value) && Number.isSafeInteger(value.n) && (value.n as number) >= 0 ? (value.n as number) : 0
            all.set(key, { draft, n })
          }
        }
      }
    }
  } catch {
    // 読めないときは、sessionStorage には覚えていないものとして扱う。
  }
  // ページの中に覚えた分（sessionStorage に書けなかった分）を、上から重ねる。こちらのほうが新しい。
  for (const [key, entry] of memory.get(userId) ?? []) {
    if (isEmpty(entry.draft)) {
      all.delete(key)
    } else {
      all.set(key, entry)
    }
  }
  return all
}

function readAll(userId: number): Map<string, MessageDraft> {
  return new Map([...readEntries(userId)].map(([key, entry]) => [key, entry.draft]))
}

// 表を sessionStorage に書く。書けたら true（書けなければ、呼ぶ側が、ページの中に覚える）。
function storeEntries(userId: number, all: Map<string, Stored>): boolean {
  return storeDrafts(storageKey(userId), new Map([...all].map(([key, entry]) => [key, { ...entry.draft, n: entry.n }])))
}

// 文と添付は、同じ入れ物（sessionStorage）を分け合う。片方が小さくなると、もう片方が書けるようになることがある。
// だから、どちらかが書けたら、書けていないほうも書き直す（文が書けた → writeMessageDraft、添付が変わった → 下の見張り）。
// 「送信」「入力欄に戻す」は、文と添付を片方ずつ動かすので、書き直さないと、間の書けなかった分が、知らせなしに消える（Q-988）。
subscribeUploads(() => {
  for (const userId of [...memory.keys()]) {
    if (isClosed(userId) || !storeEntries(userId, readEntries(userId))) {
      continue
    }
    memory.delete(userId)
    storeUnsavedAttachments(userId)
    notifyChanged(userId)
  }
})

// その人の文と添付を、全部このタブに覚えられているか。覚えられていない分は、ページの中にだけあり、読み込み直すと消える
// （画面は、false の間「覚えておけません」と知らせる）。
export function isAllRemembered(userId: number): boolean {
  return isClosed(userId) || (!memory.has(userId) && !hasUnsavedAttachments(userId))
}

// isAllRemembered が変わったかもしれない時の知らせ。
export function subscribeRemembered(listener: () => void): () => void {
  window.addEventListener(DRAFTS_CHANGED_EVENT, listener)
  const offUploads = subscribeUploads(listener)
  return () => {
    window.removeEventListener(DRAFTS_CHANGED_EVENT, listener)
    offUploads()
  }
}

export function readMessageDraft(userId: number, place: DraftPlace): MessageDraft {
  return readAll(userId).get(placeKey(place)) ?? NONE
}

// その人の書きかけの全部を、1 回読んだもの。会話・場所をいくつも見る処理は、これを 1 回読んで下の draftsIn に渡す：
// 場所ごとに readMessageDraft を呼ぶと、そのたびに全部を読み直すので、返信の書きかけが 200 件で 1 回 0.1 秒かかった。
export type DraftTable = ReadonlyMap<string, MessageDraft>
export function readDraftTable(userId: number): DraftTable {
  return readAll(userId)
}

// その会話の書きかけの全部。本流が先頭（なければ空の書きかけ）で、そのあとにスレッドが、親の番号の順（threadPlacesOf と同じ）。
export function draftsIn(table: DraftTable, conversationId: number): { place: DraftPlace; draft: MessageDraft }[] {
  const prefix = `${conversationId}/`
  const threads = [...table]
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, draft]) => ({ place: { conversationId, parentId: Number(key.slice(prefix.length)) }, draft }))
    .sort((a, b) => a.place.parentId - b.place.parentId)
  return [{ place: conversationId, draft: table.get(placeKey(conversationId)) ?? NONE }, ...threads]
}

// その会話のスレッドのうち、何か覚えてある場所を、親の番号の順で返す。
export function threadPlacesOf(userId: number, conversationId: number): { conversationId: number; parentId: number }[] {
  const prefix = `${conversationId}/`
  return [...readAll(userId).keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => ({ conversationId, parentId: Number(key.slice(prefix.length)) }))
    .sort((a, b) => a.parentId - b.parentId)
}

// 編集の保存の失敗を、共通の枠（離れたあとの知らせ）に出すときの鍵。メッセージごと。
// （スレッドの列の親には「編集」が出ない＝Q-119 ので、同じメッセージが 2 つの列で編集中になることはない）
export function editAwayKey(place: DraftPlace, messageId: number): string {
  return `edit:${typeof place === 'number' ? place : place.conversationId}:${messageId}`
}

// 覚えてある編集の文がなくなった・その失敗の理由が消えた、というページの中の知らせ。
// 共通の枠（AwayNoticeProvider）が受けて、その編集の失敗の知らせ（「書きかけは、その会話を開くと残っています。」）を消す。
// 消す所を操作ごとに書くと漏れるので、書きかけを書く 1 か所から知らせる（Q-541 の R3）。
export const EDIT_GONE_EVENT = 'raisechat:edit-gone'
export type EditGoneDetail = { userId: number; key: string }

// 編集が終わった回数（人・編集の欄の入れ物ごと。ページの中だけ）。ファイルを選ぶ窓を開いた時と、答えが届いた時でくらべ、
// 同じ編集がまだ続いているかを見る（R16・Q-1026）。
//   - 「その編集が今あるか」で見ないのは、やめてすぐ編集し直すと、前の窓のファイルが新しい編集に入るため。
//   - 編集の始まりには何も付けない（読み込み直して覚えから戻った編集に付け忘れると、続いている編集のファイルまで断る）。
// 増やすのは 2 か所だけ：覚えを書く口（writeMessageDraft）と、ログアウトの片づけ（forgetMessageDrafts。書く口を通らない）。
// 行き場のなくなった文へ移した時も増えるが、窓の答えは、終わった入れ物の印（endSlot）を先に見るので、効かない。
const editEnds = new Map<string, number>()

export function editEndCount(userId: number, slot: string): number {
  return editEnds.get(slotKeyOf(userId, slot)) ?? 0
}

function noteEditEnded(userId: number, conversationId: number, messageId: number): void {
  const key = slotKeyOf(userId, editSlot(conversationId, messageId))
  editEnds.set(key, (editEnds.get(key) ?? 0) + 1)
}

// 書きかけを覚える。覚えられたら true、覚えられなかったら false を返す（画面の知らせは、isAllRemembered を見て出る）。
// keepCount は、このタブの知らないログアウトがある間、書いたときの回数を前のままにする（前からある文を、新しく書いた物にしない。R21）。
// dropping は、もう送れない会話の知らせの「閉じる」（clearMessageDraft）。編集がなくなっても「終わった」に数えない：
// あとから選んだファイルは入れ物に入れ、断られた名前を、その知らせにもう一度出すため（入れずに断ると、行き先がない）。
export function writeMessageDraft(userId: number, place: DraftPlace, given: MessageDraft, keepCount = false, dropping = false): boolean {
  const key = placeKey(place)
  // ログアウトして消した人の分は、書かない（遅れて届いた返事・片づけで、消したものを生き返らせない。Q-67）。
  // 画面はもう消えるところなので、「覚えられませんでした」の知らせは出さない（true を返す）。
  if (isClosed(userId)) {
    return true
  }
  // 省かれた編集の分は、覚えてある分を残す（入力欄の書きかけだけを書き直す処理が、編集中の文を消さないように）。
  const prev = readAll(userId).get(key)
  const draft = withKeptEdits(given, prev)
  const editBefore = prev?.edit?.messageId
  if (editBefore !== undefined && draft.edit?.messageId !== editBefore) {
    // 覚えてある編集の文がなくなる（保存できた・やめた・知らせの枠へ移した・捨てた）。どの道でも、必ずここを通る。
    window.dispatchEvent(new CustomEvent<EditGoneDetail>(EDIT_GONE_EVENT, { detail: { userId, key: editAwayKey(place, editBefore) } }))
    if (!dropping) {
      noteEditEnded(userId, typeof place === 'number' ? place : place.conversationId, editBefore)
    }
  } else if (editBefore !== undefined && prev?.edit?.error !== undefined && draft.edit?.error === undefined) {
    // 編集は続いているが、失敗の理由が消えた（打ち直した・添付を外した・保存し直した）。枠に出ている同じ失敗も、もう当てはまらない（Q-1062・Q-1068）。
    window.dispatchEvent(new CustomEvent<EditGoneDetail>(EDIT_GONE_EVENT, { detail: { userId, key: editAwayKey(place, editBefore) } }))
  }
  // ほかの会話の分（ほかの画面が書いた分も）を消さないように、書く直前に読み直して、そこへ足す。
  // 読んだ分には、ページの中に覚えた分も重なっている。書けたら、全部が sessionStorage に入る。
  const all = readEntries(userId)
  const n = (keepCount && hasUnknownLogout(userId) ? all.get(key)?.n : undefined) ?? logoutCount(userId)
  if (isEmpty(draft)) {
    // 何も残っていない会話の分は、持たない。
    all.delete(key)
  } else {
    // 書いた会話の分にだけ、今の回数を付ける（ほかの会話の分は、書いたときの回数のまま）。
    all.set(key, { draft, n })
  }
  if (storeEntries(userId, all)) {
    memory.delete(userId)
    storeUnsavedAttachments(userId)
    notifyChanged(userId)
    return true
  }
  // 書けなかった（入れ物がいっぱい・ブラウザの設定で止められている）。ページの中に覚える。
  // 覚えないと、送っている途中で会話を移ったときに、送った文がどこにも残らない。
  let mine = memory.get(userId)
  if (mine === undefined) {
    mine = new Map()
    memory.set(userId, mine)
  }
  mine.set(key, {
    // 編集の分は、あるときだけ付ける（sessionStorage から読んだときと同じ形にそろえる）。
    draft: makeDraft(draft.body, draft.pending, draft.returnedError, {
      ...((draft.edit ?? null) !== null ? { edit: draft.edit } : {}),
      ...((draft.lostEdits ?? []).length > 0 ? { lostEdits: draft.lostEdits } : {}),
    }),
    n,
  })
  notifyChanged(userId)
  return false
}

// 書きかけが変わった、というページの中の知らせ。detail は人の番号。
// ログアウトの確かめ（LogoutButton）が、送れていないメッセージがなくなった（送れた・取り消した）ことに気づくのに使う。
export const DRAFTS_CHANGED_EVENT = 'raisechat:drafts-changed'

function notifyChanged(userId: number): void {
  window.dispatchEvent(new CustomEvent<number>(DRAFTS_CHANGED_EVENT, { detail: userId }))
}

// 入力欄の文だけを書く（打った・絵文字を入れた）。覚えられたら true。
// 薄いメッセージは、覚えてあるものをそのまま残す。画面の写しから書かないのは、待つ間に片づいた送信を、打っただけで生き返らせないため。
export function writeDraftBody(userId: number, place: DraftPlace, body: string, keepCount = false): boolean {
  const draft = readMessageDraft(userId, place)
  return writeMessageDraft(userId, place, makeDraft(body, draft.pending, keptReason(draft)), keepCount)
}

// 断られた印を、薄いメッセージに付ける。覚えてある合言葉が違うときは、何もしない（もう別の送信になっている）。
// newKey は、合言葉を新しくする時だけ渡す（同じ合言葉の別の行がある、と断られた。そのままだと、その行が一覧に届いた時に、
// 届いたものとして片づけられ、文が消える）。
export function markRefused(userId: number, place: DraftPlace, clientKey: string, refused: Refused, newKey = clientKey): void {
  const draft = readMessageDraft(userId, place)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return
  }
  writeMessageDraft(userId, place, { ...draft, pending: { ...draft.pending, clientKey: newKey, refused } })
}

// 断られた印を外す（「もう一度送る」を押した時）。外さずに送ると、返事が届かないまま読み込み直した時に「入力欄に戻す」が出て、
// 届いていた文を 2 つ目として送れてしまう。覚えられたら true。
export function unmarkRefused(userId: number, place: DraftPlace, clientKey: string): boolean {
  const draft = readMessageDraft(userId, place)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return true
  }
  const { refused: _refused, ...pending } = draft.pending
  return writeMessageDraft(userId, place, { ...draft, pending })
}

// 行き場のなくなった文から、断りの番号が codes の添付の理由を外す（文と名前は残す）。外す物がなければ、同じ物を返す。
function withoutFileReasons(lost: LostEdit, codes: readonly string[]): LostEdit {
  const left = lost.reasons?.filter((r) => !codes.includes(r.code)) ?? []
  if (left.length === (lost.reasons?.length ?? 0)) {
    return lost
  }
  const { reasons: _reasons, ...rest } = lost
  return left.length > 0 ? { ...rest, reasons: left } : rest
}

// reasons のどれかの理由を覚えているか（薄いメッセージの印・入力欄の理由・行き場のなくなった文の添付の理由の、どれでも）。
export function hasReason(userId: number, place: DraftPlace, reasons: readonly string[]): boolean {
  const draft = readMessageDraft(userId, place)
  const codes = uploadCodesOf(reasons)
  return (
    reasons.includes(draft.returnedError ?? '') ||
    reasons.includes(draft.pending?.refused?.reason ?? '') ||
    (draft.lostEdits ?? []).some((l) => withoutFileReasons(l, codes) !== l)
  )
}

// 当てはまらなくなった理由を、その場所の覚えから消す（入り直した・相手が戻った・ログインし直した）。
// 消すのは、薄いメッセージの印・入力欄の理由・行き場のなくなった文の添付の理由の、理由の文だけ。
// 薄いメッセージの印（ボタンの種類）・書いた文・添付の名前は残す。画面には、覚えが変わった知らせで伝わる。
export function forgetReasons(userId: number, place: DraftPlace, reasons: readonly string[]): void {
  const draft = readMessageDraft(userId, place)
  const { pending } = draft
  const lost = draft.lostEdits ?? []
  // 添付の理由は、このタブの知らないログアウトがある間は消さない（消すために書くと、古い文が今書いた物になる。R21 (b)）。
  const codes = hasUnknownLogout(userId) ? [] : uploadCodesOf(reasons)
  const nextLost = lost.map((l) => withoutFileReasons(l, codes))
  const lostChanged = nextLost.some((l, i) => l !== lost[i])
  if (!reasons.includes(draft.returnedError ?? '') && !reasons.includes(pending?.refused?.reason ?? '') && !lostChanged) {
    return
  }
  let next = pending
  if (pending?.refused !== undefined && reasons.includes(pending.refused.reason ?? '')) {
    const { reason: _reason, ...refused } = pending.refused
    next = { ...pending, refused }
  }
  writeMessageDraft(userId, place, {
    ...draft,
    pending: next,
    returnedError: reasons.includes(draft.returnedError ?? '') ? undefined : draft.returnedError,
    ...(lostChanged ? { lostEdits: nextLost } : {}),
  })
}

// その会話（本流・スレッドの全部・添付の入れ物の全部）に今ある理由を集め、あとで消す関数を返す。
// サーバーに聞いてから消す時は、聞く前に集める（聞いている間に断られた、新しい理由は消さない）。
// 添付は、書きかけの場所からたどらず、入れ物の側から集める（添付だけの書きかけは、書きかけの覚えに何も残らないため）。
export function heldReasons(userId: number, conversationId: number, reasons: readonly string[]): () => void {
  const places = [conversationId, ...threadPlacesOf(userId, conversationId)].filter((place) => hasReason(userId, place, reasons))
  const forgetUploads = heldUploadReasons(userId, conversationId, uploadCodesOf(reasons))
  return () => {
    for (const place of places) {
      forgetReasons(userId, place, reasons)
    }
    forgetUploads()
  }
}

// その会話に今ある理由を、すぐ消す。
export function forgetConversationReasons(userId: number, conversationId: number, reasons: readonly string[]): void {
  heldReasons(userId, conversationId, reasons)()
}

// その人の、全部の場所から消す（ログインの理由だけに使う。添付の行は、ログインの理由を持たないので回らない）。
export function forgetReasonsEverywhere(userId: number, reasons: readonly string[]): void {
  for (const key of readAll(userId).keys()) {
    const [conversationId, parentId] = key.split('/').map(Number)
    forgetReasons(userId, parentId === undefined ? (conversationId as number) : { conversationId: conversationId as number, parentId }, reasons)
  }
}

// 断られた文（薄いメッセージ）を、書きかけに戻す（「入力欄に戻す」を押したとき）。
// 覚えてある合言葉が違うときは、何もしない（もう別の送信になっている）。戻したあとの書きかけを返す。
// 入力欄に別の文が残っていたら、戻す文のあとに改行を入れて続ける（どちらの文も捨てない）。どちらかが空なら、改行は入れない。
// 断られた理由は、入力欄の理由になる。文と一緒に覚えて、その会話を次に開いたときにも出せるようにする。
export function returnPendingToDraft(
  userId: number,
  place: DraftPlace,
  clientKey: string,
  error = readMessageDraft(userId, place).pending?.refused?.reason,
): MessageDraft {
  const draft = readMessageDraft(userId, place)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return draft
  }
  // 入力欄が空白だけの時は、断られた文だけにする（断られた文が空＝添付だけの時は、入力欄の文のまま）。
  const parts = [draft.pending.body, cleanBody(draft.body) === '' ? '' : draft.body].filter((part) => part !== '')
  const next = makeDraft(parts.join('\n'), null, error)
  writeMessageDraft(userId, place, next)
  return next
}

// 送った文（薄いメッセージ）を捨てる（「取り消す」を押したとき。Q-39）。入力欄の書きかけは残す。
// 覚えてある合言葉が違うときは、何もしない。
export function discardPending(userId: number, place: DraftPlace, clientKey: string): void {
  const draft = readMessageDraft(userId, place)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return
  }
  writeMessageDraft(userId, place, makeDraft(draft.body, null, keptReason(draft)))
}

// 送れた送信の分だけを、覚えてある書きかけから消す。
// 覚えてある合言葉が、送れた合言葉と違うときは、何もしない（返事を待っている間に書いた、別の書きかけ。消さない）。
// 同じときは、合言葉を忘れる。入力欄の文は、送った文と同じでも残す（待つ間に、わざと同じ文を打った人の文）。
// error は、届いたあとに消されていたと分かったときの理由（文は戻さず、理由だけを覚える。L-100）。
export function forgetSentMessage(userId: number, place: DraftPlace, clientKey: string, error?: string): void {
  const draft = readMessageDraft(userId, place)
  if (draft.pending === null || draft.pending.clientKey !== clientKey) {
    return
  }
  writeMessageDraft(userId, place, makeDraft(draft.body, null, error))
}

// その会話の書きかけを、全部消す（その会話のスレッドの分も。F-14「会話が使えなくなったとき」）。
// 添付の書きかけ（入力欄・編集の欄の見本・送っていた添付・行き場のなくなった文の添付）も捨て、サーバーからも消す
// （もう送れない書きかけの知らせの「閉じる」から呼ぶ。F-16「もう送れない書きかけの添付」・Q-189）。
export function clearMessageDraft(userId: number, conversationId: number): void {
  const places: DraftPlace[] = [...threadPlacesOf(userId, conversationId), conversationId]
  for (const place of places) {
    removeDraftAttachments(userId, readMessageDraft(userId, place))
    writeMessageDraft(userId, place, EMPTY, false, true)
  }
  discardConversationSlots(userId, conversationId)
}

// 書きかけが持っている添付（送っていた添付・行き場のなくなった文の添付）を、サーバーから消す。
// 送れていたメッセージに付いた添付は、サーバーが消さない（送っていない添付だけを消す）。
function removeDraftAttachments(userId: number, draft: MessageDraft): void {
  const ids = [
    ...(draft.pending?.attachments ?? []).map((a) => a.id),
    ...(draft.lostEdits ?? []).flatMap((l) => l.attachmentIds ?? []),
  ]
  for (const id of ids) {
    void removeAttachment(id, userId)
  }
}

// 添付の名前・番号・断られた理由を、行き場のなくなった文に足す。
function withFiles(item: LostEdit, files: { names: string[]; ids: number[]; reasons: FileReason[] }): LostEdit {
  if (files.names.length === 0) {
    return item
  }
  return {
    ...item,
    fileNames: [...(item.fileNames ?? []), ...files.names],
    attachmentIds: [...(item.attachmentIds ?? []), ...files.ids],
    ...(files.reasons.length > 0 ? { reasons: [...(item.reasons ?? []), ...files.reasons] } : {}),
  }
}

// その入れ物の欄は、もう二度と出ない（R4）。あとから入るファイル（開いたままだった窓で選んだ物）は、行き場のなくなった文に、
// 新しい 1 件として足す。今ある 1 件には足さない：枠の key は中身から作るので、枠が作り直され、「閉じる」のフォーカスが落ちる。
// 移す物が 0 件の時も呼ぶ（窓を開いただけで、まだ何も選んでいないことがある）。
function endSlotAt(userId: number, place: DraftPlace, slot: string, messageId: number): void {
  endSlot(userId, slot, (files) => {
    const draft = readMessageDraft(userId, place)
    writeMessageDraft(userId, place, { ...draft, lostEdits: [...(draft.lostEdits ?? []), withFiles({ messageId, body: '' }, files)] })
  })
}

// スレッドの親が消えた・見つからなくなったとき（F-14「親が消えたあとの返信」）、そのスレッドに残っている文
// （送って「送れた」と分かっていない文・入力欄の書きかけ・編集中の文）を、「行き場のなくなった文」に移す。
// 知らせの枠（「このメッセージは削除されました。書きかけがありました。…」）に出し、「閉じる」まで覚える。
// messageId は、枠の印に使う番号（親の番号）。移した文があれば true。
// keepPendingKey：この合言葉の送信は、まだ返事を待っている。動かさずに残し、送信の結果に任せる
// （親が消えていたらサーバーが断り、そのとき移す。送れていたら、その返信は残る。先に移すと、送れたのに知らせの枠にも残り、
//  送り直すと同じ返信が 2 つできる）。
export function moveThreadDraftToLost(
  userId: number,
  place: DraftPlace,
  messageId: number,
  keepPendingKey: string | null = null,
): boolean {
  const draft = readMessageDraft(userId, place)
  const lost = [...(draft.lostEdits ?? [])]
  const keep = draft.pending !== null && draft.pending.clientKey === keepPendingKey ? draft.pending : null
  // 送った文・入力欄の文・編集中の文の順に、空でないものを移す。前からある枠と同じ文でも、まとめずに足す
  // （移した文は覚えから消すので、同じ文が 2 度移ることはない。同じなのは、わざと 2 回書いた文）。
  const texts = [keep === null ? (draft.pending?.body ?? '') : '', draft.body, draft.edit?.body ?? '']
  // 添付も一緒に移す：送っていた添付（残す送信のものは除く）・入力欄の見本・編集の欄の見本（F-16「もう送れない書きかけの添付」）。
  const fromPending = keep === null ? (draft.pending?.attachments ?? []) : []
  // 送っていた添付が、断られて入力欄にも戻っていることがある（同じ添付）。入力欄からは除いて、名前を 2 度出さない。
  const pendingIds = new Set(fromPending.map((a) => a.id))
  const fromSlot = takeSlotFiles(userId, composeSlot(place), pendingIds)
  const conversationId = typeof place === 'number' ? place : place.conversationId
  endSlotAt(userId, place, composeSlot(place), messageId)
  if (draft.edit != null) {
    endSlotAt(userId, place, editSlot(conversationId, draft.edit.messageId), messageId)
  }
  const fromEdit = draft.edit != null ? takeSlotFiles(userId, editSlot(conversationId, draft.edit.messageId), pendingIds) : { names: [], ids: [], reasons: [] }
  const files = {
    names: [...fromPending.map((a) => a.fileName), ...fromSlot.names, ...fromEdit.names],
    ids: [...fromPending.map((a) => a.id), ...fromSlot.ids, ...fromEdit.ids],
    reasons: [...fromSlot.reasons, ...fromEdit.reasons],
  }
  let moved = false
  let filesPlaced = false
  for (const body of texts) {
    if (body.trim() === '') {
      continue
    }
    const item = { messageId, body }
    // 添付は、最初に移した文に付ける。
    lost.push(filesPlaced ? item : withFiles(item, files))
    filesPlaced = true
    moved = true
  }
  if (!filesPlaced && files.names.length > 0) {
    // 文がない（添付だけの書きかけ）：添付だけの知らせにする（黙って消さない）。
    lost.push(withFiles({ messageId, body: '' }, files))
    moved = true
  }
  writeMessageDraft(userId, place, makeDraft('', keep, keptReason(draft), { edit: null, lostEdits: lost }))
  return moved
}

// 本流の列に出す、閉じたスレッドの「行き場のなくなった文」。開いているスレッド（openParentId）の分は、その列が出すので除く。
export function threadLostEditsOf(
  userId: number,
  conversationId: number,
  openParentId: number | null,
): { place: { conversationId: number; parentId: number }; lost: LostEdit }[] {
  // 画面を描くたび・入力のたびに呼ばれるので、覚える場所は 1 回だけ読む。
  const all = readAll(userId)
  const prefix = `${conversationId}/`
  const out: { place: { conversationId: number; parentId: number }; lost: LostEdit }[] = []
  const keys = [...all.keys()].filter((key) => key.startsWith(prefix))
  for (const key of keys) {
    const parentId = Number(key.slice(prefix.length))
    if (parentId === openParentId) {
      continue
    }
    for (const lost of all.get(key)?.lostEdits ?? []) {
      out.push({ place: { conversationId, parentId }, lost })
    }
  }
  // 親の番号の順（threadPlacesOf と同じ並び。同じ中身なら同じ文字になり、画面を描き直さない）。
  return out.sort((a, b) => a.place.parentId - b.place.parentId)
}

// 閉じたスレッドのうち、まだ行き場のある文（入力欄の書きかけ・送った文・編集中の文）か添付が残っている親の番号。
// 本流の列が、開いたとき・この集まりが増えたときに、その親がまだあるかを確かめるのに使う（消されていたら、知らせの枠へ移す）。
export function threadParentsWithText(userId: number, conversationId: number): number[] {
  // 覚えと添付が変わるたびに呼ばれるので、覚える場所は 1 回だけ読む。
  const prefix = `${conversationId}/`
  const withText = [...readAll(userId)]
    .filter(([key, draft]) => key.startsWith(prefix) && (draft.body.trim() !== '' || draft.pending !== null || (draft.edit ?? null) !== null))
    .map(([key]) => Number(key.slice(prefix.length)))
  // 添付だけの書きかけは、上の覚えに出ないので、添付の入れ物の側の親を足す。
  return [...new Set([...withText, ...threadParentsWithFiles(userId, conversationId)])].sort((a, b) => a - b)
}

// 編集中の文から、前に保存できなかった理由を外す（書き換えた・もう一度保存する）。
export function withoutEditError(edit: EditDraft): EditDraft {
  const { error: _error, ...rest } = edit
  return rest
}

// 編集中の文を覚える・消す（null）。入力欄の書きかけと送っている文は、そのまま残す。覚えられたら true。
export function writeEditDraft(userId: number, place: DraftPlace, edit: EditDraft | null, keepCount = false): boolean {
  const draft = readMessageDraft(userId, place)
  return writeMessageDraft(userId, place, { ...draft, edit }, keepCount)
}

// 編集中のメッセージが消されたとき、編集中の文を「行き場のなくなった文」に移す（F-13）。
// 覚えてある編集中の文が、そのメッセージのものでなければ、何もしない。文が空なら、捨てるだけ（出す文がない）。
// 移した（出す文がある）ときは true。
//
// 同じメッセージの知らせがもうあっても、文が違えば足す（捨てない）。
// 例：前に行き場をなくした文の枠を閉じないまま、同じメッセージの別の文が、また行き場をなくした。別の文なので、両方を出す。
// （保存の返事を待つ間は書き足せないので、1 回の保存から 2 つになることはない。Q-541）
// まったく同じ文（同じメッセージ・同じ本文）が 2 度来たときだけ、1 つにまとめる。
export function moveEditToLost(userId: number, place: DraftPlace, messageId: number): boolean {
  const conversationId = typeof place === 'number' ? place : place.conversationId
  // 下で早く戻る時（移す文がない）も、メッセージは消えている。先に印を付ける。
  endSlotAt(userId, place, editSlot(conversationId, messageId), messageId)
  const draft = readMessageDraft(userId, place)
  const edit = draft.edit ?? null
  if (edit === null || edit.messageId !== messageId) {
    return false
  }
  const lost = draft.lostEdits ?? []
  // 編集の欄で足しかけていた添付も、知らせへ移す（F-16「もう送れない書きかけの添付」）。
  const files = takeSlotFiles(userId, editSlot(conversationId, messageId))
  const keepText = edit.body.trim() !== '' && !lost.some((l) => sameLost(l, { messageId, body: edit.body }))
  const keep = keepText || files.names.length > 0
  writeMessageDraft(userId, place, {
    ...draft,
    edit: null,
    lostEdits: keep ? [...lost, withFiles({ messageId, body: keepText ? edit.body : '' }, files)] : lost,
  })
  return keep
}

// 行き場のなくなった文の、中身の印（メッセージの番号・本文・添付の名前・添付の番号）。見分けるのも、画面の枠の key も、これ 1 つから作る（Q-846）。
// ただつなげると、本文と名前の境目がわからなくなるので、JSON にする。
// 断られた理由（reasons）は入れない：理由だけが消えた時に枠が作り直され、押そうとした「閉じる」が替わってしまう（R13）。
function lostContent(l: LostEdit): string {
  return JSON.stringify([l.messageId, l.body, l.fileNames ?? [], l.attachmentIds ?? []])
}

// 同じ中身か（まだ送り終わっていない添付には番号がないので、別のファイルでも、名前が同じなら同じ中身になる）。
function sameLost(a: LostEdit, b: LostEdit): boolean {
  return lostContent(a) === lostContent(b)
}

// 同じ中身の枠が 2 つ以上ある時の、どれか。nth は今の並びでの順番、order は枠の key に使う番号（閉じた枠の番号は使い回さない）。
export type LostAt = { nth: number; order: number }
export type LostFrame<P extends DraftPlace = DraftPlace> = { key: string; place: P; lost: LostEdit; at: LostAt }

// 閉じた枠の番号（場所と中身ごと。ページの中だけ）。使い回すと、上の枠を閉じた時に、React が上の枠の「閉じる」をそのまま下の枠のものにする。
// すると、続けて押した 2 回目が「同じボタン」に見え、入口の見張り（lib/repeatPress.ts）を通って、読んでいない 2 つ目も消える（L-189 の K10）。
const closedLost = new Map<string, Set<number>>()
const lostGroup = (userId: number, place: DraftPlace, lost: LostEdit) => `${userId}:${placeKey(place)}:${lostContent(lost)}`

// 画面に出す枠にする（枠ごとに key を付ける）。key は中身から作り、並びの番号は使わない。
export function lostFramesOf<P extends DraftPlace>(userId: number, list: ReadonlyArray<{ place: P; lost: LostEdit }>): LostFrame<P>[] {
  const last = new Map<string, LostAt>()
  return list.map(({ place, lost }) => {
    const group = lostGroup(userId, place, lost)
    const before = last.get(group) ?? { nth: -1, order: -1 }
    const at = { nth: before.nth + 1, order: before.order + 1 }
    while (closedLost.get(group)?.has(at.order) === true) {
      at.order += 1
    }
    last.set(group, at)
    return { key: `${group}#${at.order}`, place, lost, at }
  })
}

// 並びから、その枠 1 つだけを除く（同じ中身がほかにあっても、残す）。
export function withoutLost(list: LostEdit[], target: LostEdit, nth: number): LostEdit[] {
  const same = list.flatMap((l, i) => (sameLost(l, target) ? [i] : []))
  const gone = same[Math.min(nth, same.length - 1)]
  return list.filter((_, i) => i !== gone)
}

// 行き場のなくなった文の知らせを「閉じる」（その枠だけを捨てる。同じメッセージのほかの文・同じ中身の別の枠は残す）。
export function dismissLostEdit(userId: number, place: DraftPlace, target: LostEdit, at: LostAt = { nth: 0, order: 0 }): void {
  const group = lostGroup(userId, place, target)
  closedLost.set(group, new Set(closedLost.get(group)).add(at.order))
  // 一緒に付けていた添付も、待たずにサーバーから消す（Q-189）。
  for (const id of target.attachmentIds ?? []) {
    void removeAttachment(id, userId)
  }
  const draft = readMessageDraft(userId, place)
  writeMessageDraft(userId, place, {
    ...draft,
    lostEdits: withoutLost(draft.lostEdits ?? [], target, at.nth),
  })
}

// その人に、送れていないメッセージ（送っている最中・送れなかった＝薄いメッセージ）が、このタブに 1 つでもあるか。
// ログアウトの前の確かめ（Q-68）に使う。
export function hasUnsentMessages(userId: number): boolean {
  for (const draft of readAll(userId).values()) {
    if (draft.pending !== null) {
      return true
    }
  }
  return false
}

// その人の書きかけを、このタブから消す（ログアウト。Q-67）。ページの中に覚えた控えも消す。
// 何か消したら true。
//
// olderThan を渡したとき（ほかのタブでログアウトしたとき。Q-69・Q-73）：
//   回数 olderThan より前に書いた分だけを消し、それ以降に書いた分（ログアウトのあとに書いたもの）は残す。
//   消す分のうち、送れていないメッセージ（薄いメッセージ）だけは残す（押したタブの確かめからは、このタブの
//   中身が見えないため。Q-70）。薄いメッセージは、断られた印も丸ごと残す（印の理由は、アプリの決まった文）。入力欄の文と、その理由は消す。
// 渡さないとき（このタブで自分でログアウトしたとき）：全部消す。
export function forgetMessageDrafts(userId: number, olderThan?: number): boolean {
  // 閉じた枠の番号の覚えにも、書いていた文が入っている。ページの中にも残さない。
  closedLost.clear()
  const before = readEntries(userId)
  const kept = new Map<string, Stored>()
  let removed = false
  for (const [key, entry] of before) {
    if (olderThan !== undefined && entry.n >= olderThan) {
      kept.set(key, entry)
    } else if (olderThan !== undefined && entry.draft.pending !== null) {
      // 編集中の文・行き場のなくなった文も、入力欄の文と同じく消す（送ったつもりの文ではないため）。
      // （ここは覚えてある分と重ねずに、そのまま書くので、省けば「ない」になる）
      kept.set(key, { draft: { body: '', pending: entry.draft.pending }, n: entry.n })
      // 入力欄の文か理由か編集の分があったなら、それは消した。
      removed ||=
        entry.draft.body !== '' ||
        entry.draft.returnedError !== undefined ||
        (entry.draft.edit ?? null) !== null ||
        (entry.draft.lostEdits ?? []).length > 0
    } else {
      removed = true
    }
  }
  if (!removed) {
    return false
  }
  // 片づけで本当に消えた編集だけを「終わった」に数える（残った編集は続いているので、その窓のファイルは入れる）。
  for (const [key, { draft }] of before) {
    if (draft.edit != null && kept.get(key)?.draft.edit == null) {
      noteEditEnded(userId, Number(key.split('/')[0]), draft.edit.messageId)
    }
  }
  memory.delete(userId)
  if (!storeEntries(userId, kept)) {
    // sessionStorage に書けない・消せないときは、ページの中に覚える。
    // 消した会話は空の書きかけとして覚え、sessionStorage に残った古い分より、こちらを使わせる。
    const mine = new Map<string, Stored>()
    for (const key of before.keys()) {
      mine.set(key, kept.get(key) ?? { draft: EMPTY, n: 0 })
    }
    memory.set(userId, mine)
  }
  // 覚えられていない文を忘れると、「覚えておけません」が要らなくなる。出ている画面に知らせる。
  notifyChanged(userId)
  return true
}
