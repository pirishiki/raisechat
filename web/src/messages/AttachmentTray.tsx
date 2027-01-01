import { focusNoScroll } from '../lib/focusFrame.ts'
import { WholeImage } from '../components/WholeImage.tsx'
// 入力欄の添付（画面設計書の「添付のボタン」「添付の見本」。機能定義書の F-16「付け方」「送る前」「アップロードの失敗」「書きかけの添付」）。
//
// 見本の中身（アップロードの進み具合など）は、lib/attachmentUploads.ts の見本の店が持つ。ここは、出すだけ。
// 会話を移っても店のほうは残るので、戻ったときに同じ見本が出る（F-16「アップロード中にほかの会話へ移る」）。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import { attachmentUrl, type Attachment } from '../api/attachments.ts'
import { expectedUser } from '../api/client.ts'
import {
  addFiles,
  dismissInterrupted,
  hasRefusalReason,
  reasonHasName,
  removeUpload,
  retryUpload,
  type SlotState,
  type UploadItem,
  type UploadTarget,
} from '../lib/attachmentUploads.ts'
import { filesOf } from './attachHooks.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { isWorkspaceGone } from '../lib/goneWorkspaces.ts'
import { knownWorkspaceName, workspaceLabel } from '../lib/leftDrafts.ts'
import { isClosed } from '../lib/tabGuard.ts'
import { useFilePicker } from '../lib/useFilePicker.ts'

// ファイルを選ぶ窓で選べる種類（F-16「種類」）。
const ACCEPT = 'image/jpeg,image/png,image/gif,image/webp,video/mp4,video/webm'

// 「添付していません」と知らせた回数（知らせの鍵に使う）。
let goneNotices = 0

// クリップの印のボタンと、隠したファイルを選ぶ窓。
// reserved は、見本の外にもう付いている添付の数（編集の欄の元の添付。10 個の上限に数える）。
export function AttachButton({
  target,
  slot,
  blocked = false,
  reserved = 0,
}: {
  target: UploadTarget | null
  slot: string
  // 編集の保存の返事を待つ間（もう送ってあるので、足しても効かない）。
  blocked?: boolean
  reserved?: number
}) {
  // ファイルを選ぶ窓。開いている間の 2 回目の押しは何もしない（U-05 ②・Q-316）。
  const picker = useFilePicker()
  // 選ばれたファイルを受け取る先。窓を開いた会話のもの（今の値。画面から外れたら、外れたときの値のまま）。
  const latestRef = useRef({ target, slot, reserved })
  useEffect(() => {
    latestRef.current = { target, slot, reserved }
  })
  // 選ばれたファイルの受け取り。React の onChange ではなく、input に直接付ける。
  // OS の窓が開いている間に通知などで画面が移ると、input は画面から外れ、React の onChange は届かない。
  // それでも、選ばれたものは捨てずに、窓を開いた会話の書きかけに入れる（U-02・Q-329）。
  // ただし、その人がもうログインしていない・ログアウトした・人が変わった・そのワークスペースから外された
  // （退出の画面）ときは、入れない（送れないものを書きかけに残さない。requirements L-19・Q-69）。
  // 外されたせいの時だけは、選んだ本人がまだ使っているので、黙って捨てず、共通の枠で知らせる（L-192 の T22）。
  const beginAway = useAwayOperation()
  // 窓を開いたときの受け取り先（開いている間に、同じ部品のまま別の会話へ替わっても、開いた会話へ入れる）。
  const openedForRef = useRef<{ target: UploadTarget | null; slot: string; reserved: number } | null>(null)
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
        if (!input.isConnected) {
          const t = now.target
          if (expectedUser() !== t.userId || isClosed(t.userId)) {
            return
          }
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
        addFiles(now.target, now.slot, files, now.reserved)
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
            openedForRef.current = { target, slot, reserved }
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
  // 見本の並びと断られた行の並びを、続けて 1 つの並びとして数える。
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

// 見本 1 つ。loud は、失敗の文を読み上げるか（「もう書けない」と断られた時だけ。AttachmentPreviews）。
function Preview({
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
  const percent = Math.round(item.progress * 100)
  const src = item.previewUrl ?? (item.kind === 'image' && item.attachment !== null ? attachmentUrl(item.attachment.id) : null)
  return (
    <li className={`attach-preview${item.status === 'unavailable' ? ' attach-preview-unavailable' : ''}`}>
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
      </div>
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
      {item.status === 'waiting' && <p className="attach-note">待っています</p>}
      {item.status === 'failed' && (
        <>
          <p className="attach-error" role={loud ? 'alert' : undefined}>
            {item.error}
          </p>
          {!noField && (
            <button
              type="button"
              className="secondary attach-retry"
              aria-label={`${item.fileName} をもう一度アップロード`}
              aria-disabled={locked || undefined}
              onClick={(e) => {
                if (locked) {
                  return
                }
                // 「もう一度」は消えて、見本は進み具合に戻る。その見本の「×」へ（F-16「押したものが消えるとき」）。
                focusNoScroll(e.currentTarget.closest('li')?.querySelector<HTMLButtonElement>('.attach-remove'))
                retryUpload(userId, slot, item.localId)
              }}
            >
              もう一度
            </button>
          )}
        </>
      )}
      {item.status === 'unavailable' && <p className="attach-error">{item.error}</p>}
    </li>
  )
}

// 断られた行 1 つ（選び直さないと通らないファイル。名前・理由・「×」だけ。R1b）。
// 断られた時に読み上げるのは loud の行だけ（AttachmentPreviews）。
function RefusedRow({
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
  return (
    <li className="attach-refused">
      <p className="attach-error" role={loud ? 'alert' : undefined}>
        {!reasonHasName(item) && <span>{item.fileName}：</span>}
        {item.error}
      </p>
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

// 見本の並びと、そのあとの断られた行。kept は、編集の欄の残す元の添付（前に並べる）。
// fieldRef は、文を書く欄（見本が全部なくなったときのフォーカスの行き先）。
// locked は、外せない間（編集の保存の返事を待つ間。もう送ってあるので、外しても効かない）。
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
}: {
  userId: number
  slot: string
  state: SlotState
  kept?: Attachment[]
  onRemoveKept?: (id: number) => void
  fieldRef: RefObject<HTMLElement | null>
  locked?: boolean
  noField?: boolean
}) {
  // 新しく断られた行を、1 回だけ読み上げる。行ごとに読み上げると、90 個断られた時に 90 回続くので、
  // 1 つならその行の文を、2 つ以上なら数だけを読む。会話を開いた時にもうあった行は、読み上げない。
  // 「もう書けない」と断られた見本も一緒に数える。「もう一度」でまた断られたら、また読む（なくなった行は、覚えから外す）。
  const refused = state.items.filter((i) => i.status === 'refused')
  const toldIds = state.items.filter(hasRefusalReason).map((i) => i.localId)
  const [heard, setHeard] = useState(() => ({ slot, ids: toldIds, fresh: [] as string[] }))
  const fresh = toldIds.filter((id) => !heard.ids.includes(id))
  if (heard.slot !== slot || fresh.length > 0 || heard.ids.some((id) => !toldIds.includes(id))) {
    setHeard({ slot, ids: toldIds, fresh: heard.slot !== slot ? [] : fresh.length > 0 ? fresh : heard.fresh })
  }
  const loud = (item: UploadItem) => heard.fresh.length === 1 && heard.fresh[0] === item.localId && hasRefusalReason(item)
  if (state.items.length + kept.length === 0) {
    return null
  }
  return (
    <div className="attach-tray">
      {state.items.length - refused.length + kept.length > 0 && (
        <ul className="attach-previews" aria-label="添付">
          {kept.map((a) => (
            <KeptPreview key={`kept-${a.id}`} attachment={a} onRemove={() => onRemoveKept?.(a.id)} fieldRef={fieldRef} locked={locked} />
          ))}
          {state.items
            .filter((i) => i.status !== 'refused')
            .map((item) => (
              <Preview key={item.localId} userId={userId} slot={slot} item={item} fieldRef={fieldRef} locked={locked} noField={noField} loud={loud(item)} />
            ))}
        </ul>
      )}
      {refused.length > 0 && (
        <ul className="attach-refusals">
          {refused.map((item) => (
            <RefusedRow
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
