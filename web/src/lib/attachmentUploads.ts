// 入力欄の添付の見本（機能定義書の F-16「送る前」「アップロードの失敗」「書きかけの添付」。Q-185・Q-186・Q-189）。
//
// なぜ、画面の部品の外に置くか：
//   アップロードは何十秒もかかることがある。その間に会話を移っても、続けて送り、戻ったら結果が出ているようにする
//   （F-16「アップロード中にほかの会話へ移る」）。部品の中に持つと、部品が消えたときに一緒に消えてしまう。
//
// 覚える単位は「入れ物（slot）」：入力欄 1 つ分。本流・スレッドは書きかけの場所（DraftPlace）と同じ、編集の欄は
// 「edit:メッセージの番号」。人ごとに分ける。
//
// 終わった添付（サーバーに置いた添付）は、書きかけと同じく sessionStorage に覚える（読み込み直しても残る）。
// アップロードの途中のファイルは、ファイルの中身をタブに覚えられないので、名前だけを覚えておき、
// 読み込み直したあとに「アップロードの途中だったファイルがあります」と出す（黙って消さない）。

import { fromStoredAttachments, probeUpload, removeAttachment, uploadAttachment, type Attachment, type UploadHandle } from '../api/attachments.ts'
import { expectedUser } from '../api/client.ts'
import type { DraftPlace } from './messageDrafts.ts'
import { storeDrafts, storedPendingFileIds } from './pendingFiles.ts'
import { hasUnknownLogout, isClosed, logoutCount } from './tabGuard.ts'
import { flushUploadCancels, resetUploadCancelsForTest } from './uploadCancels.ts'

// 1 つのタブで同時にアップロードする数（画像・動画を合わせて。Q-185）。
export const MAX_PARALLEL_UPLOADS = 3
// 1 メッセージに付けられる数（F-16）。
export const MAX_ATTACHMENTS = 10

// 大きさの上限（F-16。サーバーと同じ。画面は選んだときに先に確かめる）。
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_VIDEO_BYTES = 100 * 1024 * 1024

// 使える種類（ブラウザが教えてくれる種類で先に見る。本当の確かめは、サーバーが中身で行う）。
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm'])

// 動画の縦横を測るのを待つ長さ（最大 5 秒。測れなければ、縦横なしでアップロードを始める）。
// テストも、この数から境目を作る（画面設計書 5 の T2）。
export const VIDEO_MEASURE_WAIT_MS = 5000

// 画面に出す文（F-16「断りの文」が本体）。
export const MSG_UNSUPPORTED = 'この種類のファイルは添付できません。'
export const MSG_TOO_MANY = '添付は 1 つのメッセージに 10 個までです。'
export const MSG_NETWORK = 'アップロードできませんでした。通信を確かめて、もう一度試してください。'
export const MSG_SERVER = 'アップロードできませんでした。少ししてから、もう一度試してください。'
export const MSG_UNAVAILABLE = '使えなくなりました'
// 当てはまらなくなった断りの理由の代わりに出す文（入り直した・DM の相手が戻った。R5・Q-1021）。
export const MSG_UPLOAD_AGAIN = 'アップロードできませんでした。もう一度試してください。'
// 「もう一度」のボタンがない所に出す、失敗の文（Q-1086。押す所がないのに、やり直しを勧めない）。
export const MSG_UPLOAD_FAILED = 'アップロードできませんでした。'
export function msgTooLarge(name: string): string {
  return `${name} は大きすぎます（画像は 10MB、動画は 100MB まで）。`
}
export function msgTooManyPixels(name: string): string {
  return `${name} は縦か横が大きすぎます（10,000 ピクセルまで）。`
}

// 選び直さないと通らない断りの番号（画面が先に断る時も、サーバーと同じ番号を使う）。この断りのファイルは「断られた行」になる（R1b）。
// ここにない番号の断りは、「もう一度」のある失敗にする（理由の分からないまま、ファイルを使えなくしない）。
const CODE_TOO_LARGE = 'attachment_too_large'
const CODE_TOO_MANY_PIXELS = 'attachment_too_many_pixels'
const CODE_UNSUPPORTED = 'attachment_unsupported'
const CODE_TOO_MANY = 'too_many_attachments'
const CODE_TOO_MANY_UNSENT = 'too_many_unsent_attachments'

// 断りの番号から、断られた行に出す理由を作る。選び直さないと通らない断りでなければ null。
function refusalReason(code: string, name: string, message = ''): string | null {
  switch (code) {
    case CODE_TOO_LARGE:
      return msgTooLarge(name)
    case CODE_TOO_MANY_PIXELS:
      return msgTooManyPixels(name)
    case CODE_UNSUPPORTED:
      return MSG_UNSUPPORTED
    case CODE_TOO_MANY:
      return MSG_TOO_MANY
    case CODE_TOO_MANY_UNSENT:
      return message !== '' ? message : MSG_UPLOAD_FAILED
    default:
      return null
  }
}

// 理由の文に、もうファイル名が入っている断りか（入っていなければ、画面が前に「〇〇：」を付ける）。
export function reasonHasName({ code }: { code?: string }): boolean {
  return code === CODE_TOO_LARGE || code === CODE_TOO_MANY_PIXELS
}

// その会話には「もう書けない」断り（R5）。場所が戻れば同じファイルで通るので、「もう一度」のある失敗のまま、理由を持つ。
const GONE_CODES: ReadonlySet<string> = new Set(['not_found', 'channel_deleted', 'not_joined', 'dm_partner_gone'])
// その理由が当てはまらなくなった行の番号（文は MSG_UPLOAD_AGAIN）。番号をなくさないのは、読み込み直した時に
// 「途中だったファイル」へ混ざらず、断られた行のまま残すため。
const CODE_PASSED = 'reason_passed'

// 断りの番号を持つ行か（断られた行・「もう書けない」行）。読み込み直すと、どちらも断られた行になる。
function keepsReason(item: UploadItem): boolean {
  return item.status === 'refused' || (item.status === 'failed' && item.code !== undefined)
}

// 見本を出す物か。断られた物のうち、種類（kind）が残っているのは、返事で断られた物だけ（Q-1109）。
export function hasPreview(item: UploadItem): boolean {
  return item.status !== 'refused' || item.kind !== null
}

// 今も当てはまる断りの理由を持つ行か。
export function hasRefusalReason(item: UploadItem): boolean {
  return keepsReason(item) && item.code !== CODE_PASSED
}

// 「もう一度」のボタンがない所（断られた行・相手がいない DM の枠・読むだけの部品）に出す理由の文（Q-1086）。
// 今も当てはまる断りの理由は、そのまま出す。ほかは、覚えてある文がやり直しを勧めているので（通信・混雑・当てはまらなくなった理由）、
// 失敗したことだけを出す。文の中身ではなく番号で決める：サーバーの文（「少し待ってから…」など）は、いくつもあるため。
// canPick は、そこにファイルを選ぶ所（📎）があるか。「送るか外してから、もう一度選んでください。」は、ある所にだけ出す。
export function reasonWithoutRetry({ code, reason }: { code?: string; reason: string | null }, canPick: boolean): string {
  if (reason === null || code === undefined || code === CODE_PASSED || (code === CODE_TOO_MANY_UNSENT && !canPick)) {
    return MSG_UPLOAD_FAILED
  }
  return reason
}

// 添付 1 つの、断られた理由（行き場のなくなった文へ移す時に持っていく。R13）。
export type FileReason = { name: string; code: string; reason: string }

// refused は、断られた物（送信を止めない・10 個に数えない）。返事で断られた物は見本が残る。選んだ瞬間に断られた物と、
// 読み込み直したあとの物は、絵がないので行だけ（どちらかは hasPreview で分ける。Q-1109）。
export type UploadStatus = 'waiting' | 'uploading' | 'done' | 'failed' | 'unavailable' | 'refused'

// 見本 1 つ。
export type UploadItem = {
  // 画面の中だけの番号（サーバーの番号は、終わってから attachment に入る）。
  localId: string
  fileName: string
  // 断られた行は、絵を出さないので null。
  kind: 'image' | 'video' | null
  status: UploadStatus
  // 送った割合（0〜1）。
  progress: number
  // 終わったときの、サーバーの添付。
  attachment: Attachment | null
  // 失敗の文（failed・unavailable）・断られた理由（refused）。
  error: string | null
  // 断りの番号（refused と、「もう書けない」断りの failed のとき）。
  code?: string
  // 見本の絵の URL（選んだファイルなら、手元のファイルの URL。覚えてあった添付なら、サーバーの URL は画面が作る）。
  previewUrl: string | null
  // 選んだ時のログアウトの回数。サーバーか画面に断られたことのある行だけが持ち、「もう一度」で状態が変わっても変えない（R21 (a)）。
  // この行は、断られても名前を残す。だから、入れ物の回数があとから新しくなっても、ログアウトより前に選んだ行だと分かるようにする
  // （ないと、ほかのタブでログアウトしたあとに、前のファイルの名前が残る）。
  n?: number
}

// アップロードの途中だったファイル。n は UploadItem と同じ（断られたことのある行だけ）。
export type InterruptedFile = { name: string; n?: number }

// 入れ物 1 つの中身。
export type SlotState = {
  items: UploadItem[]
  // 読み込み直す前に、アップロードの途中だったファイル（「閉じる」まで出す）。
  interrupted: InterruptedFile[]
}

const EMPTY_SLOT: SlotState = { items: [], interrupted: [] }

// 入れ物の中身の数え方・名前の集め方は、ここだけで決める（送れるか・10 個・出す物があるかが、場所ごとにずれないように。R1b）。
export type SlotContents = {
  // 送れる添付（終わった物）。
  done: Attachment[]
  // 終わっていない見本（途中・待ち・失敗・使えなくなった）がある。あれば送れない。断られた行は、送信を止めないので入れない。
  unfinished: boolean
  // 10 個に数える見本の数（断られた行は数えない）。
  counted: number
  // 残っている物の名前の全部（断られた行・アップロードの途中だったファイルもふくむ）。空なら、何も残っていない。
  names: string[]
}

export function slotContents(state: SlotState): SlotContents {
  const live = state.items.filter((i) => i.status !== 'refused')
  return {
    done: live.flatMap((i) => (i.status === 'done' && i.attachment !== null ? [i.attachment] : [])),
    unfinished: live.some((i) => i.status !== 'done'),
    counted: live.length,
    names: [...state.items.map((i) => i.fileName), ...state.interrupted.map((f) => f.name)],
  }
}

// アップロード先（入れ物が、どの会話の添付か。Q-181）。
export type UploadTarget = { userId: number; workspaceId: number; conversationId: number }

// ページの中の、入れ物ごとの中身。鍵は「人の番号|入れ物」。
const slots = new Map<string, SlotState>()
// 選んだファイル（もう一度送るため。読み込み直すと消える）と、送っている途中の止め方。
// n は、選んだ時のログアウトの回数（断られた時に、行へ移す）。このタブがログアウトを知った時に生き延びた物は、
// その時の回数に付け直す（forgetAttachmentDrafts。Q-1090）。
// keepCount は、断られた行の「もう一度」で始めたアップロードと、画面の作り直し中に選ばれた物（どちらも、前は走らなかった物）。
// 知らないログアウトがある間は、その進み具合・返事で、入れ物の回数を変えない（R21 (d)）。
type PickedFile = {
  file: File
  target: UploadTarget
  slotKey: string
  size: { width: number; height: number } | null
  n: number
  keepCount: boolean
}
const files = new Map<string, PickedFile>()
const handles = new Map<string, UploadHandle>()
// 送るのを待っている見本（選んだ順）。
const queue: string[] = []
let active = 0
let counter = 0
// 覚えてある分を、このページで読み直し済みの人（読み込み直したあとに 1 回だけ「途中だった」に変える）。
const loadedUsers = new Set<number>()
// 入れ物ごとの、書いたときのログアウトの回数（StoredSlot の n と同じ）。
const slotN = new Map<string, number>()
// 今の中身を sessionStorage に書けていない入れ物（いっぱい・止められている）。中身はページの中（slots）にだけある。
// 文の側の memory（messageDrafts.ts）と同じ役目：これがある間は「覚えておけません」と知らせ、次に書ける時に書き直す。
const unsaved = new Set<string>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const l of listeners) {
    l()
  }
}

export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// 人が「×」で添付を外したときの合図。前に送れなかった・保存できなかった理由を、文を書き換えたときと同じく消す
// （「印の付いた添付を外して…」が、外したあとも残っていると、直っていないように見える）。
// 足したとき・「もう一度」では出さない：使えない添付の印が残っていれば、理由はまだ当てはまる。
// keepCount は、続けて書く書きかけも、書いたときの回数を変えずに書く印（断られた行の「×」。R21 (c)）。
type RemovedListener = (slotKey: string, keepCount: boolean) => void
const removeListeners = new Set<RemovedListener>()

function emitRemoved(slotKey: string, keepCount: boolean): void {
  for (const l of removeListeners) {
    l(slotKey, keepCount)
  }
}

export function subscribeRemoved(listener: RemovedListener): () => void {
  removeListeners.add(listener)
  return () => {
    removeListeners.delete(listener)
  }
}

// アップロードが「もう書けない」と断られた合図（R5）。画面がワークスペースの一覧をすぐ読み直す（送信が断られたときと同じ）。
// 読み直さないと、断りの前に聞いた古い一覧が届いて、出したばかりの当てはまる理由を消す。
type GoneListener = (target: UploadTarget) => void
const goneListeners = new Set<GoneListener>()

export function subscribeUploadGone(listener: GoneListener): () => void {
  goneListeners.add(listener)
  return () => {
    goneListeners.delete(listener)
  }
}

// 終わった入れ物（R4）：欄が二度と出ない入れ物（親が消えたスレッド・消されたメッセージの編集）と、あとから入ったファイルの受け口。
// 印を付けるのは、残っている物を「行き場のなくなった文」へ移す関数（messageDrafts.ts）。受け口も、その時に一緒に渡してもらう
// （messageDrafts.ts はこのファイルを読みこんでいるので、ここから読み返すと、読み込みが輪になる）。
// 印は外さない（メッセージの番号は使い回されない）。覚えはページの中だけ（ファイルを選ぶ窓は、読み込み直しをまたがない）。
type KeepLate = (files: { names: string[]; ids: number[]; reasons: FileReason[] }) => void
const endedSlots = new Map<string, KeepLate>()

export function endSlot(userId: number, slot: string, keep: KeepLate): void {
  endedSlots.set(slotKeyOf(userId, slot), keep)
}

export function isSlotEnded(userId: number, slot: string): boolean {
  return endedSlots.has(slotKeyOf(userId, slot))
}

// 入力欄の入れ物の名前（書きかけの場所と同じ分け方：本流は「7」、スレッドは「7/123」）。
export function composeSlot(place: DraftPlace): string {
  return typeof place === 'number' ? String(place) : `${place.conversationId}/${place.parentId}`
}

// 編集の欄の入れ物の名前（メッセージごと）。会話の番号も入れる（会話ごとに集める・消すため。下の conversationSlots）。
export function editSlot(conversationId: number, messageId: number): string {
  return `edit:${conversationId}:${messageId}`
}

// 編集の欄の入れ物なら、そのメッセージの番号。ほかの入れ物なら null。
export function editMessageOf(slot: string): number | null {
  const match = /^edit:\d+:(\d+)$/.exec(slot)
  return match === null ? null : Number(match[1])
}

// その会話の入れ物（本流・スレッド・編集の欄）の名前を、全部集める。
function conversationSlots(userId: number, conversationId: number): string[] {
  loadUser(userId)
  const out: string[] = []
  for (const key of slots.keys()) {
    if (userOf(key) !== userId) {
      continue
    }
    const name = slotNameOf(key)
    if (name === String(conversationId) || name.startsWith(`${conversationId}/`) || name.startsWith(`edit:${conversationId}:`)) {
      out.push(name)
    }
  }
  return out
}

export function slotKeyOf(userId: number, slot: string): string {
  return `${userId}|${slot}`
}

function userOf(slotKey: string): number {
  return Number(slotKey.split('|')[0])
}

function slotNameOf(slotKey: string): string {
  return slotKey.slice(slotKey.indexOf('|') + 1)
}

// ---- 覚える（sessionStorage） ----

// n は、その入れ物を書いたときの「その人がログアウトした回数」（tabGuard.ts の logoutCount）。
// ほかのタブでログアウトして回数が増えたら、増える前に書いた入れ物だけを消す（書きかけの文と同じ。Q-73）。
// done は、サーバーに置けた添付（使えなくなったものも含む。並びの順）。unavailable は、そのうち「使えなくなりました」の印が
// 付いた添付の番号（読み込み直しても印を残す。印だけ消えて、送れない理由の分からない見本にしない）。
// rowN は、断られたことのある行が上がった添付の、選んだ時の回数（添付の番号から引く）。
// refused は断られた行と「もう書けない」行（読み込み直すとファイルの中身がないので、どちらも名前・理由・「×」だけの行になる）。
// どちらも、ない時は欄ごと書かない（前の版が書いた形と同じになる）。
type StoredName = string | { name: string; n: number }
type StoredRefused = { name: string; code: string; reason: string; n: number }
type StoredSlot = {
  done: Attachment[]
  unavailable: number[]
  rowN?: Record<string, number>
  inflight: StoredName[]
  interrupted: StoredName[]
  refused?: StoredRefused[]
  n: number
}

// 欄の並びをそろえて作る（storeSlot が、覚えてある物と文字でくらべるため）。
function makeStored(v: Required<StoredSlot>): StoredSlot {
  return {
    done: v.done,
    unavailable: v.unavailable,
    ...(Object.keys(v.rowN).length > 0 ? { rowN: v.rowN } : {}),
    inflight: v.inflight,
    interrupted: v.interrupted,
    ...(v.refused.length > 0 ? { refused: v.refused } : {}),
    n: v.n,
  }
}

function toStoredName(name: string, n: number | undefined): StoredName {
  return n === undefined ? name : { name, n }
}

function fromStoredName(v: StoredName): InterruptedFile {
  return typeof v === 'string' ? { name: v } : v
}

function storageKey(userId: number): string {
  return `raisechat:attachment-drafts:${userId}`
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// 回数がない・形が違うときは 0（ログアウトがあれば、その前に書いたものとして扱う）。
function toCount(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
}

function isText(v: unknown): v is string {
  return typeof v === 'string' && v !== ''
}

function toNames(v: unknown): StoredName[] {
  return !Array.isArray(v)
    ? []
    : v.flatMap((x: unknown): StoredName[] => (isText(x) ? [x] : isRecord(x) && isText(x.name) ? [{ name: x.name, n: toCount(x.n) }] : []))
}

function toStoredRefused(v: unknown): StoredRefused[] {
  return !Array.isArray(v)
    ? []
    : v.flatMap((x: unknown) =>
        isRecord(x) && isText(x.name) && isText(x.code) && isText(x.reason)
          ? [{ name: x.name, code: x.code, reason: x.reason, n: toCount(x.n) }]
          : [],
      )
}

function readStored(userId: number): Map<string, StoredSlot> {
  const out = new Map<string, StoredSlot>()
  try {
    const raw = window.sessionStorage.getItem(storageKey(userId))
    const data: unknown = raw === null ? null : JSON.parse(raw)
    if (isRecord(data)) {
      for (const [slot, v] of Object.entries(data)) {
        if (!isRecord(v)) {
          continue
        }
        const done = fromStoredAttachments(v.done)
        const unavailable = Array.isArray(v.unavailable) ? v.unavailable.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x)) : []
        const rowN = isRecord(v.rowN) ? Object.fromEntries(Object.entries(v.rowN).map(([id, n]) => [id, toCount(n)])) : {}
        out.set(
          slot,
          makeStored({
            done,
            unavailable,
            rowN,
            inflight: toNames(v.inflight),
            interrupted: toNames(v.interrupted),
            refused: toStoredRefused(v.refused),
            n: toCount(v.n),
          }),
        )
      }
    }
  } catch {
    // 読めないときは、覚えていないものとして扱う。
  }
  return out
}

// 入れ物の中身が変わった。覚える。書けなくても、ページの中には残る（書きかけと同じ考え方）。
function persist(slotKey: string): void {
  unsaved.add(slotKey)
  storeUnsaved(userOf(slotKey))
}

// その人の、まだ書けていない入れ物を書く。1 つずつ書くので、大きい入れ物が書けなくても、ほかの入れ物は書ける。
// 1 つ書けたら、小さくなって場所が空いたかもしれないので、残りをもう一度試す。
function storeUnsaved(userId: number): void {
  let wrote = true
  while (wrote) {
    wrote = false
    for (const slotKey of unsaved) {
      if (userOf(slotKey) === userId && storeSlot(slotKey)) {
        unsaved.delete(slotKey)
        wrote = true
      }
    }
  }
}

// 書けていない添付を書き直す。呼ぶのは 2 か所：
//   - 文の側が書けた時（文が小さくなって、場所が空いたかもしれない。messageDrafts.ts）
//   - 同じ人が入り直して、書かせない印を外した時（AuthProvider の acceptUser）
export function storeUnsavedAttachments(userId: number): void {
  const before = unsaved.size
  storeUnsaved(userId)
  if (unsaved.size !== before) {
    emit()
  }
}

// その人の添付に、覚えられていない分があるか（読み込み直すと、なくなる）。
export function hasUnsavedAttachments(userId: number): boolean {
  return [...unsaved].some((slotKey) => userOf(slotKey) === userId)
}

// 入れ物 1 つの今の中身を、覚える形にして書く。書けたら（書かなくてよい時も）true。書けない・今は書かせない時は false（まだ書けていない分として残る）。
function storeSlot(slotKey: string): boolean {
  const userId = userOf(slotKey)
  const slot = slotNameOf(slotKey)
  const state = slots.get(slotKey) ?? EMPTY_SLOT
  // ログアウトして消した人の分は、書かない（遅れて終わったアップロードで、消したものを生き返らせない。Q-67）。
  // 「書けた」とは答えず、まだ書けていない分に残す：ページの中に残っている入れ物（ログアウトのあとに書いた分）が、この間に
  // 変わる・片づけで行が消えることがある。同じ人が入り直した時に書かないと（AuthProvider の acceptUser）、読み込み直した時に、
  // 消えたはずの名前が戻る・上がった添付が「途中だった」に戻る。消した入れ物は、ここの分からも外してあるので、書かれない。
  if (isClosed(userId)) {
    return false
  }
  const entry = makeStored({
    done: state.items.flatMap((i) => ((i.status === 'done' || i.status === 'unavailable') && i.attachment !== null ? [i.attachment] : [])),
    unavailable: state.items.flatMap((i) => (i.status === 'unavailable' && i.attachment !== null ? [i.attachment.id] : [])),
    rowN: Object.fromEntries(state.items.flatMap((i) => (i.attachment !== null && i.n !== undefined ? [[String(i.attachment.id), i.n]] : []))),
    inflight: state.items
      .filter((i) => i.status === 'waiting' || i.status === 'uploading' || (i.status === 'failed' && !keepsReason(i)))
      .map((i) => toStoredName(i.fileName, i.n)),
    interrupted: state.interrupted.map((f) => toStoredName(f.name, f.n)),
    refused: state.items.flatMap((i) =>
      keepsReason(i) ? [{ name: i.fileName, code: i.code ?? '', reason: i.error ?? '', n: i.n ?? 0 }] : [],
    ),
    n: slotN.get(slotKey) ?? logoutCount(userId),
  })
  const next = slotContents(state).names.length === 0 ? undefined : entry
  const all = readStored(userId)
  // 覚えてある物と同じなら、書かない（送った割合が変わっただけの時など。失う物がないのに「覚えておけません」を出さない）。
  if (JSON.stringify(all.get(slot)) === JSON.stringify(next)) {
    return true
  }
  if (next === undefined) {
    all.delete(slot)
  } else {
    all.set(slot, next)
  }
  return storeDrafts(storageKey(userId), all)
}

// その人の覚えてある分を、ページの中へ読み込む（ページを開いて最初の 1 回だけ）。
// 前のページでアップロードの途中だった（inflight）ファイルは、もう送られていないので「途中だった」に移す。
function loadUser(userId: number): void {
  if (loadedUsers.has(userId)) {
    return
  }
  loadedUsers.add(userId)
  for (const [slot, stored] of readStored(userId)) {
    const key = slotKeyOf(userId, slot)
    // 薄いメッセージが同じ添付を持っていたら、入力欄の見本からは外す。「送信」「入力欄に戻す」の途中（文と添付の片方だけを書いた所）で
    // ページが閉じた形。両方に残すと、片方の「×」や「取り消す」で、もう片方の添付までサーバーから消える。
    const sent = new Set(storedPendingFileIds(userId, slot))
    const items: UploadItem[] = stored.done.filter((a) => !sent.has(a.id)).map((a) => {
      const gone = stored.unavailable.includes(a.id)
      return {
        localId: nextId(),
        fileName: a.fileName,
        kind: a.kind,
        status: gone ? 'unavailable' : 'done',
        progress: 1,
        attachment: a,
        error: gone ? MSG_UNAVAILABLE : null,
        previewUrl: null,
        ...(stored.rowN?.[a.id] !== undefined ? { n: stored.rowN[a.id] } : {}),
      }
    })
    for (const r of stored.refused ?? []) {
      items.push(refusedItem(r.name, r.code, r.reason, r.n))
    }
    slots.set(key, { items, interrupted: [...stored.interrupted, ...stored.inflight].map(fromStoredName) })
    // 読み込んだだけなので、書いたときの回数はそのまま（今の回数にすると、前のログアウトの前に書いた分が消えなくなる）。
    slotN.set(key, stored.n)
    persist(key)
  }
}

function nextId(): string {
  counter += 1
  return `u${counter}`
}

// 断られた行を作る。
function refusedItem(fileName: string, code: string, reason: string, n: number): UploadItem {
  return { localId: nextId(), fileName, kind: null, status: 'refused', progress: 0, attachment: null, error: reason, code, previewUrl: null, n }
}

function getSlot(slotKey: string): SlotState {
  loadUser(userOf(slotKey))
  return slots.get(slotKey) ?? EMPTY_SLOT
}

// keepCount は、このタブの知らないログアウトがある間、書いたときの回数を前のままにする（中に残っている前の物を、新しく書いた物にしない。R21）。
function setSlot(slotKey: string, next: SlotState, keepCount = false): void {
  slots.set(slotKey, next)
  const userId = userOf(slotKey)
  if (!(keepCount && hasUnknownLogout(userId) && slotN.has(slotKey))) {
    slotN.set(slotKey, logoutCount(userId))
  }
  persist(slotKey)
  emit()
}

// 行がもうない時（「×」で外した・ログアウトで片づけた）は、何も書かない。
function updateItem(slotKey: string, localId: string, change: Partial<UploadItem>, keepCount = false): void {
  const state = getSlot(slotKey)
  if (!state.items.some((i) => i.localId === localId)) {
    return
  }
  setSlot(slotKey, { ...state, items: state.items.map((i) => (i.localId === localId ? { ...i, ...change } : i)) }, keepCount)
}

// 入れ物の今の中身（画面が useSyncExternalStore で読む。同じ中身なら同じものを返す）。
export function readSlot(userId: number, slot: string): SlotState {
  return getSlot(slotKeyOf(userId, slot))
}

// ---- 選ぶ ----

function kindOf(file: File): 'image' | 'video' | null {
  if (IMAGE_TYPES.has(file.type)) {
    return 'image'
  }
  if (VIDEO_TYPES.has(file.type)) {
    return 'video'
  }
  return null
}

// 動画の縦横を、ブラウザで読んで測る（Q-183）。読めなければ null（5 秒で諦める）。
function measureVideo(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    let url: string
    try {
      url = URL.createObjectURL(file)
    } catch {
      resolve(null)
      return
    }
    const video = document.createElement('video')
    let done = false
    const finish = (v: { width: number; height: number } | null) => {
      if (done) {
        return
      }
      done = true
      clearTimeout(timer)
      URL.revokeObjectURL(url)
      video.removeAttribute('src')
      resolve(v)
    }
    const timer = setTimeout(() => finish(null), VIDEO_MEASURE_WAIT_MS)
    video.preload = 'metadata'
    video.muted = true
    video.onloadedmetadata = () => {
      const w = video.videoWidth
      const h = video.videoHeight
      finish(w >= 1 && h >= 1 && w <= 10000 && h <= 10000 ? { width: w, height: h } : null)
    }
    video.onerror = () => finish(null)
    video.src = url
  })
}

// 選んだファイル 1 つを、送る前に画面で確かめる。counted は、もう付いている数。code は断りの番号（通るなら null）。
type Checked = { name: string; kind: 'image' | 'video' | null; code: string | null }

function checkFile(file: File, counted: number): Checked {
  const name = file.name !== '' ? file.name : 'file'
  const kind = kindOf(file)
  if (kind === null) {
    return { name, kind, code: CODE_UNSUPPORTED }
  }
  if (file.size > (kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) {
    return { name, kind, code: CODE_TOO_LARGE }
  }
  return { name, kind, code: counted >= MAX_ATTACHMENTS ? CODE_TOO_MANY : null }
}

function localReason(code: string, name: string): string {
  return refusalReason(code, name) ?? MSG_UPLOAD_FAILED
}

// 終わった入れ物に入ったファイルの、名前と手元の断りの理由（数え方は addFiles と同じ。送らないので、番号はない）。
function lateFiles(picked: File[], reserved: number): { names: string[]; ids: number[]; reasons: FileReason[] } {
  const names: string[] = []
  const reasons: FileReason[] = []
  let counted = reserved
  for (const file of picked) {
    const { name, code } = checkFile(file, counted)
    names.push(name)
    if (code === null) {
      counted += 1
    } else {
      reasons.push({ name, code, reason: localReason(code, name) })
    }
  }
  return { names, ids: [], reasons }
}

// ファイルを選んだ（ボタン・落とす・貼りつける。F-16「付け方」）。数・種類・大きさを先に確かめ、通るものを並べて送り始める。
// 断ったものは、1 つにつき 1 つの断られた行にする（名前・理由・「×」。次に選んでも消えない。R1b）。
// reserved は、見本の外にもう付いている添付の数（編集の欄で残す元の添付）。10 個の上限に一緒に数える（F-13「編集できるもの」）。
// keepCount は、上の PickedFile の keepCount（画面の作り直し中に選ばれた物）。
export function addFiles(target: UploadTarget, slot: string, picked: File[], reserved = 0, keepCount = false): void {
  const slotKey = slotKeyOf(target.userId, slot)
  // 終わった入れ物（窓を開いている間に、親・編集の相手が消えた）：もう送れず、出す欄もない。送らずに、行き場のなくなった文へ足す。
  // このタブの知らないログアウトがある間は足さない（足すために書くと、前からある文が、今書いた物になる。R21 (b)）。
  const keepLate = endedSlots.get(slotKey)
  if (keepLate !== undefined && !hasUnknownLogout(target.userId)) {
    keepLate(lateFiles(picked, reserved))
    return
  }
  const state = getSlot(slotKey)
  const n = logoutCount(target.userId)
  const items = [...state.items]
  let counted = slotContents(state).counted + reserved
  for (const file of picked) {
    const { name, kind, code } = checkFile(file, counted)
    if (code !== null) {
      items.push(refusedItem(name, code, localReason(code, name), n))
      continue
    }
    counted += 1
    const localId = nextId()
    let previewUrl: string | null = null
    if (kind === 'image') {
      try {
        previewUrl = URL.createObjectURL(file)
      } catch {
        previewUrl = null
      }
    }
    items.push({ localId, fileName: name, kind, status: 'waiting', progress: 0, attachment: null, error: null, previewUrl })
    files.set(localId, { file, target, slotKey, size: null, n, keepCount })
    queue.push(localId)
  }
  setSlot(slotKey, { ...state, items })
  pump()
}

// 待っている見本を、同時に 3 つまで送る（Q-185）。
function pump(): void {
  while (active < MAX_PARALLEL_UPLOADS && queue.length > 0) {
    const localId = queue.shift() as string
    const entry = files.get(localId)
    if (entry === undefined) {
      continue
    }
    active += 1
    void start(localId).finally(() => {
      active -= 1
      pump()
    })
  }
}

async function start(localId: string): Promise<void> {
  const entry = files.get(localId)
  if (entry === undefined) {
    return
  }
  const { file, target, slotKey } = entry
  const item = getSlot(slotKey).items.find((i) => i.localId === localId)
  if (item === undefined) {
    return
  }
  const update = (change: Partial<UploadItem>) => updateItem(slotKey, localId, change, entry.keepCount)
  update({ status: 'uploading', progress: 0, error: null })
  if (item.kind === 'video' && entry.size === null) {
    entry.size = await measureVideo(file)
  }
  // 測っている間に外された。
  if (!files.has(localId)) {
    return
  }
  // 待っている間に、ほかのタブで人が変わった（ログアウトして別の人で入った）。選んだ人のファイルを、
  // 今の人のものとして送らない（C-11）。送らずに「もう一度」を出す（元の人で入り直せば送れる）。
  if (expectedUser() !== target.userId) {
    update({ status: 'failed', progress: 0, error: MSG_SERVER })
    return
  }
  // 前に送れなかったアップロードの取り消しを、先に送る（残った見えない添付で、30 個の枠をふさいだまま始めない）。
  await flushUploadCancels(target.userId)
  // 送っている間に外された・人が変わった。
  if (!files.has(localId)) {
    return
  }
  if (expectedUser() !== target.userId) {
    update({ status: 'failed', progress: 0, error: MSG_SERVER })
    return
  }
  const handle = uploadAttachment(target.userId, target.workspaceId, target.conversationId, file, item.fileName, entry.size, (ratio) => {
    update({ progress: ratio })
  })
  handles.set(localId, handle)
  const result = await handle.result
  handles.delete(localId)
  if ('aborted' in result) {
    return
  }
  if (result.ok) {
    files.delete(localId)
    update({ status: 'done', progress: 1, attachment: result.data, error: null })
    return
  }
  let err = result.error
  if (err.kind === 'network') {
    // 届かなかった。サーバーが本文を読まずに断った（ログインしていない・人が変わった）のかもしれないので、理由を聞き直す（Q-195）。
    const why = await probeUpload(target.userId, target.workspaceId, target.conversationId)
    // 聞いている間に「×」で外された・ログアウトで忘れた。
    if (!files.has(localId)) {
      return
    }
    if (why !== null) {
      err = why
    }
  }
  if (err.kind === 'network' || err.status >= 500 || err.code === 'unauthenticated' || err.code === 'user_changed') {
    // もう一度送れば通るかもしれない失敗。見本に「もう一度」を出す。
    update({ status: 'failed', error: err.kind === 'network' ? MSG_NETWORK : MSG_SERVER })
    return
  }
  if (err.status === 429) {
    // 短い時間に選びすぎた・同時に送りすぎた（機能定義書の 2.6）。待てば通るので、ファイルは外さず、理由と「もう一度」を出す。
    update({ status: 'failed', error: err.message !== '' ? err.message : MSG_SERVER })
    return
  }
  // サーバーの断り。見本から外さない（名前を黙って消さない。I4）。ここからの行は、選んだ時の回数を持つ（R21 (a)）。
  const reason = refusalReason(err.code, item.fileName, err.message)
  if (reason === null) {
    // 選び直さなくても通るかもしれない断り（会話に書けない・理由の分からない断り）。サーバーの文と「もう一度」を出す。
    const gone = GONE_CODES.has(err.code)
    update({ status: 'failed', error: err.message !== '' ? err.message : MSG_SERVER, n: entry.n, ...(gone ? { code: err.code } : {}) })
    // このタブの知らないログアウトがある間は、読み直さない（読み直しの続きで、古い名前を新しく書いた物にしない。R21 (b)）。
    if (gone && !hasUnknownLogout(target.userId)) {
      for (const l of goneListeners) {
        l(target)
      }
    }
    return
  }
  // 選び直さないと通らない断り。「断られた」に変える（F-16「アップロードの失敗」）。手元のファイルは、もう送らない。
  // 種類と手元の絵は残し、見本を同じ場所に出したままにする（Q-1109。絵は、外した・送った・ログアウトした時に放す）。
  files.delete(localId)
  update({ status: 'refused', progress: 0, error: reason, code: err.code, n: entry.n })
}

// 見本を並びから外す（サーバーには何もしない）。
function dropItem(slotKey: string, localId: string, keepCount = false): UploadItem | null {
  const state = getSlot(slotKey)
  const item = state.items.find((i) => i.localId === localId) ?? null
  if (item === null) {
    return null
  }
  if (item.previewUrl !== null) {
    URL.revokeObjectURL(item.previewUrl)
  }
  files.delete(localId)
  const qi = queue.indexOf(localId)
  if (qi >= 0) {
    queue.splice(qi, 1)
  }
  setSlot(slotKey, { ...state, items: state.items.filter((i) => i.localId !== localId) }, keepCount || item.n !== undefined)
  return item
}

// 「もう一度」（失敗した見本）。
export function retryUpload(userId: number, slot: string, localId: string): void {
  const slotKey = slotKeyOf(userId, slot)
  const item = getSlot(slotKey).items.find((i) => i.localId === localId)
  const entry = files.get(localId)
  if (item === undefined || item.status !== 'failed' || entry === undefined) {
    return
  }
  entry.keepCount ||= item.n !== undefined
  updateItem(slotKey, localId, { status: 'waiting', progress: 0, error: null, code: undefined }, entry.keepCount)
  queue.push(localId)
  pump()
}

// その会話の全部の入れ物（本流・スレッド・編集の欄）で、断りの番号が codes の行を集め、あとで理由を替える関数を返す（R5）。
// 集めるのと替えるのを分けるのは、サーバーに聞いている間に断られた、新しい理由を消さないため。
export function heldUploadReasons(userId: number, conversationId: number, codes: readonly string[]): () => void {
  const held = conversationSlots(userId, conversationId).flatMap((slot) =>
    readSlot(userId, slot)
      .items.filter((i) => keepsReason(i) && codes.includes(i.code ?? ''))
      .map((item) => ({ slotKey: slotKeyOf(userId, slot), item })),
  )
  return () => {
    // 知らないログアウトがある間は替えない（替えると、ログアウトより前の入れ物が、今書いた物になる。R21 (b)）。
    if (hasUnknownLogout(userId)) {
      return
    }
    for (const { slotKey, item } of held) {
      // 行は変わるたびに作り直すので、同じ物なら、集めてから何も起きていない（「もう一度」でまた断られた行は替えない）。
      if (getSlot(slotKey).items.includes(item)) {
        updateItem(slotKey, item.localId, { error: MSG_UPLOAD_AGAIN, code: CODE_PASSED })
      }
    }
  }
}

// 「×」（F-16「送る前」・Q-189）。途中なら送るのをやめ、終わっていればサーバーから消す。
// keepCount は、相手がいない DM の枠の「×」（前は押せなかった物）。断られた行の「×」と同じく、知らないログアウトがある間、
// 続けて書く書きかけもふくめて、書いたときの回数を変えない（R21 (c)）。
export function removeUpload(userId: number, slot: string, localId: string, keepCount = false): void {
  const slotKey = slotKeyOf(userId, slot)
  emitRemoved(slotKey, keepCount || getSlot(slotKey).items.some((i) => i.localId === localId && i.n !== undefined))
  handles.get(localId)?.abort()
  handles.delete(localId)
  const item = dropItem(slotKey, localId, keepCount)
  if (item?.attachment != null) {
    void removeAttachment(item.attachment.id, userId)
  }
}

// 入れ物の、終わった添付（送るときに使う）。
export function doneAttachments(userId: number, slot: string): Attachment[] {
  return slotContents(readSlot(userId, slot)).done
}

// アップロードの途中・待ち・失敗の見本があるか（あれば送れない。F-16「送る前」）。
export function hasUnfinished(userId: number, slot: string): boolean {
  return slotContents(readSlot(userId, slot)).unfinished
}

// 送った・保存した。入れ物を空にする（サーバーの添付は、メッセージに付いたので消さない）。断られた行も、ここで消える。
// 「アップロードの途中だった」の知らせは、入力欄なら「閉じる」まで残す（F-16「書きかけの添付」）。
// 編集の欄は保存すると閉じて、もう出す場所がないので、一緒に片づける（見えないまま覚え続けない）。
export function takeAll(userId: number, slot: string): void {
  const slotKey = slotKeyOf(userId, slot)
  const state = getSlot(slotKey)
  for (const item of state.items) {
    if (item.previewUrl !== null) {
      URL.revokeObjectURL(item.previewUrl)
    }
    files.delete(item.localId)
  }
  setSlot(slotKey, { ...state, items: [], interrupted: slot.startsWith('edit:') ? [] : state.interrupted })
}

// 入れ物に、list の添付を戻せるか（今の見本の全部と合わせて 10 個まで。数え方は addFiles と同じ）。
export function canRestore(userId: number, slot: string, list: readonly Attachment[]): boolean {
  const state = readSlot(userId, slot)
  const have = new Set(state.items.map((i) => i.attachment?.id))
  return slotContents(state).counted + list.filter((a) => !have.has(a.id)).length <= MAX_ATTACHMENTS
}

// 入れ物に、添付を戻す（断られた文を「入力欄に戻す」で戻す時。unavailableIds の添付には印を付ける）。
export function restoreAttachments(userId: number, slot: string, list: Attachment[], unavailableIds: number[] = []): void {
  const slotKey = slotKeyOf(userId, slot)
  const state = getSlot(slotKey)
  const have = new Set(state.items.flatMap((i) => (i.attachment !== null ? [i.attachment.id] : [])))
  const back: UploadItem[] = list
    .filter((a) => !have.has(a.id))
    .map((a) => ({
      localId: nextId(),
      fileName: a.fileName,
      kind: a.kind,
      status: unavailableIds.includes(a.id) ? 'unavailable' : 'done',
      progress: 1,
      attachment: a,
      error: unavailableIds.includes(a.id) ? MSG_UNAVAILABLE : null,
      previewUrl: null,
    }))
  // 戻す添付は前に、そのあとに書いている間に足したものを並べる（送ったときの順を保つ）。
  const items = [...back, ...state.items].map((i) =>
    i.attachment !== null && unavailableIds.includes(i.attachment.id) ? { ...i, status: 'unavailable' as const, error: MSG_UNAVAILABLE } : i,
  )
  setSlot(slotKey, { ...state, items })
}

// 入れ物を全部捨てる（編集の「キャンセル」・もう送れない書きかけの「閉じる」。Q-189）。
// removeServer が true なら、終わった添付もサーバーから消す。
export function discardSlot(userId: number, slot: string, removeServer: boolean): void {
  const slotKey = slotKeyOf(userId, slot)
  const state = getSlot(slotKey)
  for (const item of state.items) {
    handles.get(item.localId)?.abort()
    handles.delete(item.localId)
    if (removeServer && item.attachment !== null) {
      void removeAttachment(item.attachment.id, userId)
    }
  }
  for (const item of state.items) {
    dropItem(slotKey, item.localId)
  }
  setSlot(slotKey, EMPTY_SLOT)
}

// 「アップロードの途中だったファイルがあります」の「閉じる」。keepCount は removeUpload と同じ（相手がいない DM の枠）。
export function dismissInterrupted(userId: number, slot: string, keepCount = false): void {
  const slotKey = slotKeyOf(userId, slot)
  setSlot(slotKey, { ...getSlot(slotKey), interrupted: [] }, keepCount)
}

// その会話の入れ物（本流・スレッド・編集）にある、添付の名前（もう送れない書きかけの知らせに出す。F-16）。
export function conversationFileNames(userId: number, conversationId: number): string[] {
  return conversationFiles(userId, conversationId).names
}

// 入れ物 1 つの、添付の名前。断られた行・アップロードの途中だったファイルの名前も入れる（黙って消さない）。
export function slotFileNames(userId: number, slot: string): string[] {
  return slotContents(readSlot(userId, slot)).names
}

// 入力欄のない所に、読むだけで出す添付：残っている名前の全部と、断られた理由（components/LeftoverFiles.tsx が出す。R1・R2）。
export type LeftFiles = { names: string[]; reasons: FileReason[] }

function reasonsOf(items: UploadItem[]): FileReason[] {
  return items.map((i) => ({ name: i.fileName, code: i.code ?? '', reason: i.error ?? '' }))
}

// 入れ物 1 つの分（会話の列の中に出す）。当てはまらなくなった理由の行は、失敗したことだけを出す（reasonWithoutRetry）。
export function slotFiles(userId: number, slot: string): LeftFiles {
  const state = readSlot(userId, slot)
  return { names: slotContents(state).names, reasons: reasonsOf(state.items.filter(keepsReason)) }
}

// その会話の入れ物の全部の分（知らせの枠・退出の画面に出す）。当てはまらなくなった理由は出さない
// （もう開けない会話なので、名前だけで足りる）。
export function conversationFiles(userId: number, conversationId: number): LeftFiles {
  const states = conversationSlots(userId, conversationId).map((slot) => readSlot(userId, slot))
  return {
    names: states.flatMap((state) => slotContents(state).names),
    reasons: states.flatMap((state) => reasonsOf(state.items.filter(hasRefusalReason))),
  }
}

// その会話のスレッドのうち、入力欄の入れ物に添付が残っている親の番号（見本・断られた行・アップロードの途中だったファイル）。
// 文がなく添付だけの書きかけは、書きかけの覚え（messageDrafts.ts）には何も残らないので、入れ物の側から数える。
export function threadParentsWithFiles(userId: number, conversationId: number): number[] {
  const prefix = `${conversationId}/`
  return conversationSlots(userId, conversationId)
    .filter((slot) => slot.startsWith(prefix) && slotFileNames(userId, slot).length > 0)
    .map((slot) => Number(slot.slice(prefix.length)))
}

// その会話の入れ物を全部捨てる（もう送れない書きかけの知らせの「閉じる」。サーバーの添付も消す。Q-189）。
export function discardConversationSlots(userId: number, conversationId: number): void {
  for (const slot of conversationSlots(userId, conversationId)) {
    discardSlot(userId, slot, true)
  }
}

// 入れ物の添付を、行き場のなくなった文の知らせへ移すために取り出す（F-16「もう送れない書きかけの添付」）。
// 名前は全部（アップロードの途中・失敗のものも。黙って消さない）、番号はサーバーに置けた添付だけ（「閉じる」で消す）。
// 途中のアップロードは止め、入れ物は空にする（サーバーの添付は消さない。知らせの「閉じる」が消す）。
// skipIds の添付は、名前にも番号にも入れない（ほかから同じ添付をもう移しているとき。送っていた添付が、断られて入力欄にも
// 戻っている場合など。同じ名前を 2 度出さない）。
// 断られたことのある行は、選んだあとにログアウトがあれば移さない（このタブがまだ片づけていない間も。R21 (a)）。
// 断られた理由も、今も当てはまるものだけを移す（reasons。R13）。
export function takeSlotFiles(
  userId: number,
  slot: string,
  skipIds: ReadonlySet<number> = new Set(),
): { names: string[]; ids: number[]; reasons: FileReason[] } {
  const state = readSlot(userId, slot)
  const count = logoutCount(userId)
  const fresh = ({ n }: { n?: number }) => n === undefined || n >= count
  const items = state.items.filter((i) => fresh(i) && (i.attachment === null || !skipIds.has(i.attachment.id)))
  // アップロードの途中だったファイルの名前も移す（入れ物を空にすると、知らせも消えるため）。
  const { names } = slotContents({ items, interrupted: state.interrupted.filter(fresh) })
  const ids = items.flatMap((i) => (i.attachment !== null ? [i.attachment.id] : []))
  const reasons = reasonsOf(items.filter(hasRefusalReason))
  if (slotContents(state).names.length > 0) {
    discardSlot(userId, slot, false)
  }
  return { names, ids, reasons }
}

// その人の添付の書きかけを忘れる（ログアウト。書きかけの文と一緒に消す。Q-67）。送っている途中のものも止める。
// olderThan を渡したとき（ほかのタブでログアウトしたとき。Q-69・Q-73）：回数 olderThan より前に書いた入れ物だけを消す。
// 入れ物の回数が新しくても、断られたことのある行は、その行を選んだ時の回数が古ければ消す（R21 (a)）。
// サーバーの添付は、24 時間の片づけに任せる（送れていないメッセージが使っているかもしれないため。Q-70）。
// 何か消したら true。
export function forgetAttachmentDrafts(userId: number, olderThan?: number): boolean {
  loadUser(userId)
  const old = (n: number) => olderThan === undefined || n < olderThan
  const oldRow = ({ n }: { n?: number }) => n !== undefined && old(n)
  let removed = false
  const trimmed: string[] = []
  for (const key of [...slots.keys()]) {
    if (userOf(key) !== userId) {
      continue
    }
    const state = slots.get(key) ?? EMPTY_SLOT
    const whole = old(slotN.get(key) ?? 0)
    const gone = whole ? state.items : state.items.filter(oldRow)
    if (!whole && gone.length === 0 && !state.interrupted.some(oldRow)) {
      continue
    }
    for (const item of gone) {
      handles.get(item.localId)?.abort()
      handles.delete(item.localId)
      const qi = queue.indexOf(item.localId)
      if (qi >= 0) {
        queue.splice(qi, 1)
      }
      if (item.previewUrl !== null) {
        URL.revokeObjectURL(item.previewUrl)
      }
      files.delete(item.localId)
    }
    removed = true
    if (!whole) {
      // 行だけを消す。入れ物の回数は変えない。
      slots.set(key, { items: state.items.filter((i) => !oldRow(i)), interrupted: state.interrupted.filter((f) => !oldRow(f)) })
      trimmed.push(key)
      continue
    }
    slots.delete(key)
    slotN.delete(key)
    unsaved.delete(key)
  }
  // 生き延びた見本（知る前に届いた進み具合で、入れ物が新しくなっていた）は、選んだ時の回数を、今の回数に付け直す（Q-1090）。
  // 付け直さないと、このあと断られた時に、行が古い回数を持ち、次にタブへ戻った時に、画面に出ている行が黙って消える。
  // この人の分だけを付け直す。次のログアウトでは回数が増えるので、今までどおり消える。
  if (olderThan !== undefined) {
    for (const entry of files.values()) {
      if (entry.target.userId === userId) {
        entry.n = Math.max(entry.n, olderThan)
      }
    }
  }
  // 覚えの分も消す。画面に出ているのは上の入れ物だけなので、「消した」（画面の作り直しが要る）には数えない：
  // 覚えに書けない間は、消したつもりの分が残り、タブに戻るたびに「消した」になる。
  const all = readStored(userId)
  for (const [slot, entry] of all) {
    if (old(entry.n)) {
      all.delete(slot)
    }
  }
  // 消せないときは、ページの中の分だけ。
  storeDrafts(storageKey(userId), all)
  // 行だけを消した入れ物を、覚えにも書く。
  trimmed.forEach(persist)
  if (removed) {
    emit()
  }
  return removed
}

// テスト用：ページの中の覚えを全部忘れる（読み込み直しをまねる）。
export function resetAttachmentUploadsForTest(): void {
  for (const h of handles.values()) {
    h.abort()
  }
  resetUploadCancelsForTest()
  slots.clear()
  files.clear()
  handles.clear()
  queue.length = 0
  active = 0
  loadedUsers.clear()
  slotN.clear()
  unsaved.clear()
  endedSlots.clear()
  emit()
}
