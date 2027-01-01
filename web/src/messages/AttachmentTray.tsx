import { focusNoScroll } from '../lib/focusFrame.ts'
import { WholeImage } from '../components/WholeImage.tsx'
// 入力欄の添付（画面設計書の「添付のボタン」「添付の見本」。機能定義書の F-16「付け方」「送る前」「アップロードの失敗」「書きかけの添付」）。
//
// 見本の中身（アップロードの進み具合など）は、lib/attachmentUploads.ts の見本の店が持つ。ここは、出すだけ。
// 会話を移っても店のほうは残るので、戻ったときに同じ見本が出る（F-16「アップロード中にほかの会話へ移る」）。

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

import { attachmentUrl, type Attachment } from '../api/attachments.ts'
import {
  addFiles,
  dismissInterrupted,
  editMessageOf,
  hasPreview,
  hasRefusalReason,
  isSlotEnded,
  reasonHasName,
  reasonWithoutRetry,
  removeUpload,
  retryUpload,
  type SlotState,
  type UploadItem,
  type UploadTarget,
} from '../lib/attachmentUploads.ts'
import { filesOf } from './attachHooks.ts'
import { isEditSaving } from './editSaves.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { tellNotAttached } from '../lib/attachTold.ts'
import { isWorkspaceGone } from '../lib/goneWorkspaces.ts'
import { knownWorkspaceName, workspaceLabel } from '../lib/leftDrafts.ts'
import { editEndCount } from '../lib/messageDrafts.ts'
import { pickedFor, tellExpiredPick } from '../lib/signState.ts'
import { hasUnknownLogout } from '../lib/tabGuard.ts'
import { useFilePicker } from '../lib/useFilePicker.ts'

// ファイルを選ぶ窓で選べる種類（F-16「種類」）。
const ACCEPT = 'image/jpeg,image/png,image/gif,image/webp,video/mp4,video/webm'

// 退出になったため「添付していません」と知らせた回数（知らせの鍵に使う）。
let goneNotices = 0

// 窓を開いた時に覚える受け取り先。ends は、その時の「編集が終わった回数」（編集の欄でなければ、いつも 0）。
type OpenedFor = { target: UploadTarget | null; slot: string; reserved: number; placeName: string; ends: number }

// 窓を開いた編集が、もう続いていないか（保存の返事を待っている間もふくむ：もう送ってあるので、入れても効かない）。
function isEditOver({ target, slot, ends }: OpenedFor): boolean {
  const messageId = editMessageOf(slot)
  return target !== null && messageId !== null && (isEditSaving(target.userId, messageId) || editEndCount(target.userId, slot) !== ends)
}

// クリップの印のボタンと、隠したファイルを選ぶ窓。
// reserved は、見本の外にもう付いている添付の数（編集の欄の元の添付。10 個の上限に数える）。
export function AttachButton({
  target,
  slot,
  blocked = false,
  reserved = 0,
  placeName = '',
}: {
  target: UploadTarget | null
  slot: string
  // 編集の欄だけが渡す、会話の呼び名（「添付していません」の知らせに出す）。
  placeName?: string
  // 編集の保存の返事を待つ間（もう送ってあるので、足しても効かない）。
  blocked?: boolean
  reserved?: number
}) {
  // ファイルを選ぶ窓。開いている間の 2 回目の押しは何もしない（U-05 ②・Q-316）。
  const picker = useFilePicker()
  const openedNow = (): OpenedFor => ({ target, slot, reserved, placeName, ends: target === null ? 0 : editEndCount(target.userId, slot) })
  // 選ばれたファイルを受け取る先。窓を開いた会話のもの（今の値。画面から外れたら、外れたときの値のまま）。
  const latestRef = useRef<OpenedFor>({ target, slot, reserved, placeName, ends: 0 })
  useEffect(() => {
    latestRef.current = openedNow()
  })
  // 選ばれたファイルの受け取り。React の onChange ではなく、input に直接付ける。
  // OS の窓が開いている間に通知などで画面が移ると、input は画面から外れ、React の onChange は届かない。
  // それでも、選ばれたものは捨てずに、窓を開いた会話の書きかけに入れる（U-02・Q-329）。
  // 入れない時と、その知らせ方（上から順に見る。1 つの答えは、どれか 1 つだけを通る）：
  //   R14 自分でログアウトしたあと・別の人の画面：何も出さない（Q-69）。ログインが切れた：ログインの画面で知らせる（L-19・Q-1020）
  //   ①   そのワークスペースから外された：共通の枠で知らせる（L-192 の T22）
  //   ②   親・編集中のメッセージが消えた（終わった入れ物）：addFiles が、行き場のなくなった文に名前を足す。
  //       保存の返事を待っている間でも、こちらが先（編集の文も、もうそこへ移っている）
  //   ③④ 編集の保存の返事を待っている・編集が終わった：共通の枠で知らせる（Q-1026・Q-1044）
  const beginAway = useAwayOperation()
  // 窓を開いたときの受け取り先（開いている間に、同じ部品のまま別の会話へ替わっても、開いた会話へ入れる）。
  const openedForRef = useRef<OpenedFor | null>(null)
  const attachedRef = useRef(new WeakSet<HTMLInputElement>())
  const pickerRef = picker.inputRef
  const inputRef = useCallback(
    (input: HTMLInputElement | null) => {
      pickerRef(input)
      if (input === null || attachedRef.current.has(input)) {
        return
      }
      attachedRef.current.add(input)
      input.addEventListener('change', () => {
        const files = filesOf(input.files)
        // 同じファイルをもう一度選べるように、選んだものを空にしておく。
        input.value = ''
        const now = openedForRef.current ?? latestRef.current
        openedForRef.current = null
        if (files.length === 0 || now.target === null) {
          return
        }
        const t = now.target
        // この部品が画面に残っているなら、窓を開いた人の画面のまま。
        const where = input.isConnected ? 'here' : pickedFor(t.userId)
        if (where === 'expired') {
          tellExpiredPick()
          return
        }
        if (where === 'gone') {
          return
        }
        if (!input.isConnected) {
          if (isWorkspaceGone(t.userId, t.workspaceId)) {
            const from = workspaceLabel(knownWorkspaceName(t.userId, t.workspaceId))
            // 鍵は 1 回ごとに別にする：同じにすると、2 件目の知らせが 1 件目を消し、入っていないファイルに気づけない（問 62）。
            goneNotices += 1
            beginAway(`attach-gone:${t.workspaceId}:${now.slot}:${goneNotices}`).tell(
              `選んだファイル（${files.map((f) => f.name).join('、')}）は、${from}から退出になったため、添付していません。入り直しているときは、その会話を開いて、もう一度選んでください。`,
            )
            return
          }
        }
        if (!isSlotEnded(t.userId, now.slot) && isEditOver(now)) {
          tellNotAttached(
            t.userId,
            files.map((f) => f.name),
            now.placeName,
          )
          return
        }
        // 画面の作り直し中に、このタブの知らないログアウトがまたあった：入れると、入れ物の古い物が、今書いた物になる（R21 (b)）。
        if (where === 'waiting' && hasUnknownLogout(t.userId)) {
          return
        }
        addFiles(t, now.slot, files, now.reserved, where === 'waiting')
      })
    },
    [pickerRef, beginAway],
  )
  if (target === null) {
    return null
  }
  return (
    <>
      <button
        type="button"
        className="secondary composer-attach"
        aria-label="ファイルを添付"
        // 書き換えられない間（編集の保存の返事を待つ間）は押せない。
        aria-disabled={blocked || undefined}
        onClick={() => {
          if (!blocked) {
            openedForRef.current = openedNow()
            picker.open()
          }
        }}
      >
        <span aria-hidden="true">📎</span>
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        tabIndex={-1}
      />
    </>
  )
}

// アップロードの途中だったファイルの知らせ（入力欄のすぐ上。F-16「書きかけの添付」）。
// goneRef は、入力欄のない枠（相手がいない DM）で出す時だけ渡す、「閉じる」のあとのフォーカスの行き先。
// その時は選ぶ所がないので、「もう一度選んでください。」とは言わない。
export function InterruptedNotice({
  userId,
  slot,
  state,
  goneRef,
}: {
  userId: number
  slot: string
  state: SlotState
  goneRef?: RefObject<HTMLElement | null>
}) {
  if (state.interrupted.length === 0) {
    return null
  }
  return (
    <div role="status" className="info-box attach-interrupted">
      <p>
        アップロードの途中だったファイルがあります：{state.interrupted.map((f) => f.name).join('、')}。
        {goneRef === undefined ? 'もう一度選んでください。' : 'ファイルは添付していません。'}
      </p>
      <button
        type="button"
        className="secondary"
        onClick={() => {
          if (goneRef !== undefined) {
            // 押したボタンは消えるので、先に移しておく。
            focusNoScroll(goneRef.current)
          }
          dismissInterrupted(userId, slot, goneRef !== undefined)
        }}
      >
        閉じる
      </button>
    </div>
  )
}

// 見本の「×」を押したあとのフォーカスの行き先（F-16「押したものが消えるとき」）。
// 次の見本の「×」→ ないときは前の見本の「×」→ それもないときは文を書く欄（相手がいない DM の枠では「この人はワークスペースにいません」の文）。
// 見本は番号（key）で並べているので、残る見本のボタンは、外したあとも同じものが画面に残る。
// そのため、外す前に行き先を決めて、先にフォーカスを移しておけばよい（押したボタンが消えても迷子にならない）。
function focusAfterRemove(button: HTMLElement, fieldRef: RefObject<HTMLElement | null>): void {
  // 断られた行の並びと見本の並びを、続けて 1 つの並びとして数える。
  const list = button.closest('.attach-tray')
  const buttons = Array.from(list?.querySelectorAll<HTMLButtonElement>('.attach-remove') ?? [])
  const i = buttons.indexOf(button as HTMLButtonElement)
  const next = i >= 0 ? (buttons[i + 1] ?? buttons[i - 1]) : undefined
  if (next !== undefined) {
    focusNoScroll(next)
    return
  }
  focusNoScroll(fieldRef.current)
}

// 見本 1 つ。絵と「×」だけ。うまくいかなかった理由は、並びの上の行に出す（ReasonRow）。
function Preview({
  userId,
  slot,
  item,
  fieldRef,
  locked,
  noField,
  banded,
}: {
  userId: number
  slot: string
  item: UploadItem
  fieldRef: RefObject<HTMLElement | null>
  locked: boolean
  noField: boolean
  // 上に帯（band）を重ねているか。
  banded: boolean
}) {
  const percent = Math.round(item.progress * 100)
  const src = item.previewUrl ?? (item.kind === 'image' && item.attachment !== null ? attachmentUrl(item.attachment.id) : null)
  const bad = item.status === 'unavailable' || item.status === 'failed' || item.status === 'refused' ? ` attach-preview-${item.status}` : ''
  return (
    <li className={`attach-preview${bad}`} data-upload={item.localId}>
      <div className="attach-thumb">
        {item.kind === 'image' && src !== null ? (
          <ThumbImage src={src} fileName={item.fileName} />
        ) : (
          <span className="attach-thumb-video">
            <span aria-hidden="true">{item.kind === 'video' ? '🎬' : '🖼'}</span>
            <span className="attach-thumb-name">{item.fileName}</span>
          </span>
        )}
        <button
          type="button"
          className="attach-remove"
          aria-label={`${item.fileName} を外す`}
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) {
              return
            }
            focusAfterRemove(e.currentTarget, fieldRef)
            removeUpload(userId, slot, item.localId, noField)
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
        {/* 進みの線と「待っています」は、絵の枠の中に重ねる。枠の下に足すと、終わった時に見本の高さが変わり、まわりの「×」が動く（L-203）。 */}
        {item.status === 'uploading' && (
          <div
            className="attach-progress"
            role="progressbar"
            aria-label={`${item.fileName} をアップロードしています ${percent}%`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
        )}
        {/* 帯と同じ場所なので、帯がある間は読み上げだけに残す。 */}
        {item.status === 'waiting' && <p className={banded ? 'visually-hidden' : 'attach-wait'}>待っています</p>}
      </div>
    </li>
  )
}

// うまくいかなかった添付の理由の行 1 つ（見本の並びの上に出す。Q-1099）。
//   失敗した・使えなくなった見本：名前・理由（失敗なら「もう一度」も）。外す「×」は、見本にある。
//   断られた（選び直さないと通らない）ファイル：名前・理由。返事で断られた物は見本が残るので、「×」も見本にある（Q-1109）。
//   選んだ瞬間に断られた物と、読み込み直したあとの物は、見本がないので、行に「×」を出す（R1b）。
// 断られた時に読み上げるのは loud の行だけ（AttachmentPreviews）。
function ReasonRow({
  userId,
  slot,
  item,
  fieldRef,
  locked,
  noField,
  loud,
}: {
  userId: number
  slot: string
  item: UploadItem
  fieldRef: RefObject<HTMLElement | null>
  locked: boolean
  noField: boolean
  loud: boolean
}) {
  const refused = item.status === 'refused'
  // 「もう一度」のない失敗（相手がいない DM の枠）と、断られた行は、やり直しを勧めない文にする。
  const plain = refused || (item.status === 'failed' && noField)
  return (
    <li className="attach-reason" data-upload={item.localId}>
      <p className="attach-error" role={loud ? 'alert' : undefined}>
        {!reasonHasName(item) && <span>{item.fileName}：</span>}
        {plain ? reasonWithoutRetry({ code: item.code, reason: item.error }, refused && !noField) : item.error}
      </p>
      {item.status === 'failed' && !noField && (
        <button
          type="button"
          className="secondary attach-retry"
          aria-label={`${item.fileName} をもう一度アップロード`}
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) {
              return
            }
            // 「もう一度」は行ごと消えて、見本は進み具合に戻る。その見本の「×」へ（F-16「押したものが消えるとき」）。
            focusNoScroll(
              e.currentTarget.closest('.attach-tray')?.querySelector<HTMLButtonElement>(`.attach-preview[data-upload="${item.localId}"] .attach-remove`),
            )
            retryUpload(userId, slot, item.localId)
          }}
        >
          もう一度
        </button>
      )}
      {!hasPreview(item) && (
        <button
          type="button"
          className="attach-remove"
          aria-label={`${item.fileName} を外す`}
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) {
              return
            }
            focusAfterRemove(e.currentTarget, fieldRef)
            removeUpload(userId, slot, item.localId, noField)
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
      )}
    </li>
  )
}

// 編集の欄の、残す元の添付の見本 1 つ（「×」で外す。保存するまでサーバーには何もしない。F-13「外した添付」）。
function KeptPreview({
  attachment,
  onRemove,
  fieldRef,
  locked,
}: {
  attachment: Attachment
  onRemove: () => void
  fieldRef: RefObject<HTMLElement | null>
  locked: boolean
}) {
  return (
    <li className="attach-preview">
      <div className="attach-thumb">
        {attachment.kind === 'image' ? (
          <ThumbImage src={attachmentUrl(attachment.id)} fileName={attachment.fileName} />
        ) : (
          <span className="attach-thumb-video">
            <span aria-hidden="true">🎬</span>
            <span className="attach-thumb-name">{attachment.fileName}</span>
          </span>
        )}
        <button type="button" className="attach-remove" aria-label={`${attachment.fileName} を外す`}
          aria-disabled={locked || undefined}
          onClick={(e) => {
            if (locked) {
              return
            }
            focusAfterRemove(e.currentTarget, fieldRef)
            onRemove()
          }}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </li>
  )
}

// 理由の行の並びと、その下の見本の並び。kept は、編集の欄の残す元の添付（前に並べる）。
// fieldRef は、文を書く欄（見本が全部なくなったときのフォーカスの行き先）。
// locked は、外せない間（編集の保存の返事を待つ間。もう送ってあるので、外しても効かない）。
// band は、見本の並びに重ねて出す 1 本の帯の文（アップロードが終わるまで送れない・保存できない理由。Q-1046）。見本の上に重ねるので、
// 出ても消えても、まわりは動かない。押しは CSS で下へ通す。on は、上げている物がある間（見本が必ず 1 つある）。
// 帯の高さの分は、on でない間も data-band の見えない写しが取っておく（文字を大きくして帯が折り返しても、終わった時に高さが変わらない）。
// notice は、理由の行と見本の並びの間に置く知らせ（アップロードの途中だったファイル）。返事で足される理由の行は、いつも一番上に伸びるので、
// 知らせの「閉じる」も、見本の「×」も、その下のボタンも動かない（欄は下から積む。Q-1099）。
// noField は、入力欄のない枠（相手がいない DM）で出す時。「もう一度」を出さず（送る先がないので、押しても通らない。R3）、「×」だけにする。
export function AttachmentPreviews({
  userId,
  slot,
  state,
  kept = [],
  onRemoveKept,
  fieldRef,
  locked = false,
  noField = false,
  band = null,
  notice = null,
}: {
  userId: number
  slot: string
  state: SlotState
  kept?: Attachment[]
  onRemoveKept?: (id: number) => void
  fieldRef: RefObject<HTMLElement | null>
  locked?: boolean
  noField?: boolean
  band?: { id: string; text: string; on: boolean } | null
  notice?: ReactNode
}) {
  // 新しく断られた行を、1 回だけ読み上げる。行ごとに読み上げると、90 個断られた時に 90 回続くので、
  // 1 つならその行の文を、2 つ以上なら数だけを読む。会話を開いた時にもうあった行は、読み上げない。
  // 「もう書けない」と断られた見本も一緒に数える。「もう一度」でまた断られたら、また読む（なくなった行は、覚えから外す）。
  const shown = state.items.filter(hasPreview)
  const toldIds = state.items.filter(hasRefusalReason).map((i) => i.localId)
  const [heard, setHeard] = useState(() => ({ slot, ids: toldIds, fresh: [] as string[] }))
  const fresh = toldIds.filter((id) => !heard.ids.includes(id))
  if (heard.slot !== slot || fresh.length > 0 || heard.ids.some((id) => !toldIds.includes(id))) {
    setHeard({ slot, ids: toldIds, fresh: heard.slot !== slot ? [] : fresh.length > 0 ? fresh : heard.fresh })
  }
  const loud = (item: UploadItem) => heard.fresh.length === 1 && heard.fresh[0] === item.localId && hasRefusalReason(item)
  // 理由の行の順：新しく出た物ほど上（下に足すと、先に出ていた行の「もう一度」「×」が上へ動くため）。「もう一度」がまた失敗したら、新しく出た物に数える。
  // 一度に出た分（会話を開いた時にもうあった分もふくむ）どうしは、見本の順。
  const badIds = state.items.filter((i) => i.status === 'failed' || i.status === 'unavailable' || i.status === 'refused').map((i) => i.localId)
  const [order, setOrder] = useState(() => ({ slot, ids: badIds }))
  const old = order.slot === slot ? order.ids.filter((id) => badIds.includes(id)) : []
  const ids = [...badIds.filter((id) => !old.includes(id)), ...old]
  if (order.slot !== slot || ids.join() !== order.ids.join()) {
    setOrder({ slot, ids })
  }
  if (state.items.length + kept.length === 0) {
    return notice
  }
  return (
    <div className="attach-tray" data-band={band?.text}>
      {ids.length > 0 && (
        <div className="attach-reasons">
          <ul aria-label="添付できなかった理由">
            {ids.flatMap((id) => state.items.filter((i) => i.localId === id)).map((item) => (
              <ReasonRow
                key={item.localId}
                userId={userId}
                slot={slot}
                item={item}
                fieldRef={fieldRef}
                locked={locked}
                noField={noField}
                loud={loud(item)}
              />
            ))}
          </ul>
        </div>
      )}
      {notice}
      {shown.length + kept.length > 0 && (
        <ul className="attach-previews" aria-label="添付">
          {kept.map((a) => (
            <KeptPreview key={`kept-${a.id}`} attachment={a} onRemove={() => onRemoveKept?.(a.id)} fieldRef={fieldRef} locked={locked} />
          ))}
          {shown.map((item) => (
            <Preview key={item.localId} userId={userId} slot={slot} item={item} fieldRef={fieldRef} locked={locked} noField={noField} banded={band?.on === true} />
          ))}
        </ul>
      )}
      {band?.on === true && (
        <p id={band.id} role="status" className="attach-band">
          {band.text}
        </p>
      )}
      {heard.fresh.length > 1 && heard.fresh.every((id) => toldIds.includes(id)) && (
        <p key={heard.fresh[0]} className="visually-hidden" role="alert">
          添付できなかったファイルが {heard.fresh.length} 個あります。
        </p>
      )}
    </div>
  )
}

// 見本の絵。読めなかったら「🖼 とファイル名」にする（壊れた絵や、途中で切れた半分の絵を残さない。L-179）。
// 読めなくても、送る・保存は今までどおりできる。場所が替わったら、もう一度読む。
function ThumbImage({ src, fileName }: { src: string; fileName: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const label = `画像：${fileName}`
  if (failedSrc === src) {
    return (
      <span className="attach-thumb-video" role="img" aria-label={label}>
        <span aria-hidden="true">🖼</span>
        <span className="attach-thumb-name">{fileName}</span>
      </span>
    )
  }
  return <WholeImage src={src} alt={label} onBroken={() => setFailedSrc(src)} />
}
