import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { Attachment } from '../api/attachments.ts'
import type { UploadTarget } from '../lib/attachmentUploads.ts'
import { cleanBody } from '../lib/messageDrafts.ts'
import { AttachButton, AttachmentPreviews, InterruptedNotice } from './AttachmentTray.tsx'
import { slotSummary, useAttachDrop, useUploadSlot } from './attachHooks.ts'

// 編集の欄の添付（F-13・F-16）。slot は足す添付の入れ物、kept は残す元の添付。
export type EditAttach = {
  userId: number
  slot: string
  target: UploadTarget | null
  kept: Attachment[]
  onRemoveKept: (id: number) => void
}

// メッセージの編集の欄と、削除の確かめの窓（機能定義書の F-13、画面設計書の S-05「編集」「削除の確かめの窓」）。
// 状態と、サーバーへの呼び出しは、外側（MessagePane）が持つ。ここは出すだけ。

// スマホの幅（768px より小さい）か。スマホでは Enter は改行にし、保存はボタンだけにする（送信と同じ。F-11）。
function isNarrowScreen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches
}

// 編集の欄の高さの上限。これより長い文は、欄の中でスクロールする。
const EDIT_MAX_HEIGHT_PX = 240

export function EditBox({
  messageId,
  inputRef,
  body,
  saving,
  error,
  conflictBody,
  attachmentsChanged,
  busyNote,
  onChange,
  onSave,
  onCancel,
  attach,
}: {
  messageId: number
  inputRef: RefObject<HTMLTextAreaElement | null>
  body: string
  // 返事を待っている間（「保存しています…」。書き換えも、もう一度の保存もできない）。
  saving: boolean
  // 欄の下に出す理由（ないときは null）。
  error: string | null
  // ほかの画面で直されていたときの、今の本文（Q-94）。ないときは null。
  conflictBody: string | null
  // ほかの画面で添付も変えられていて、残す添付を今の組に合わせ直した（Q-193）。
  attachmentsChanged: boolean
  // 編集中に、ほかのメッセージの「編集」を押したか（「編集中の文があります…」を出す）。
  busyNote: boolean
  onChange: (body: string) => void
  onSave: () => void
  onCancel: () => void
  attach: EditAttach
}) {
  const uploads = useUploadSlot(attach.userId, attach.slot)
  const summary = slotSummary(uploads)
  const uploading = uploads.items.some((i) => i.status === 'waiting' || i.status === 'uploading')
  const [dragging, setDragging] = useState(false)
  const drop = useAttachDrop(attach.target, attach.slot, saving, setDragging, attach.kept.length)
  // 保存できないとき：返事を待っている・アップロードが終わっていない・本文も添付も空（F-13・F-16「本文」）。
  const cannotSave = saving || summary.unfinished || (cleanBody(body) === '' && summary.done + attach.kept.length === 0)

  // 文の長さに合わせて、欄の高さを広げる（上限まで）。
  useLayoutEffect(() => {
    const input = inputRef.current
    if (input === null) {
      return
    }
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, EDIT_MAX_HEIGHT_PX)}px`
  }, [body, inputRef])

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') {
      // 外側の窓など、ほかの Esc の受け手に渡さない。
      event.preventDefault()
      event.stopPropagation()
      onCancel()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) {
      return
    }
    // 日本語の変換を決める Enter では保存しない（変換中を表す古い番号 229 も見る）。
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return
    }
    if (isNarrowScreen()) {
      return
    }
    event.preventDefault()
    onSave()
  }

  const errorId = `edit-error-${messageId}`
  const conflictId = `edit-conflict-${messageId}`
  const busyId = `edit-busy-${messageId}`
  const uploadingId = `edit-uploading-${messageId}`
  const describedBy = [
    error !== null ? errorId : null,
    conflictBody !== null ? conflictId : null,
    busyNote ? busyId : null,
    uploading ? uploadingId : null,
  ]
    .filter((id) => id !== null)
    .join(' ')

  return (
    <div
      className={`msg-edit${dragging ? ' composer-dragging' : ''}`}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
    >
      {conflictBody !== null && (
        <div className="info-box channel-notice" id={conflictId}>
          <p role="alert">ほかの画面で、この文に直されています。このまま保存すると、置き換わります。</p>
          {attachmentsChanged && <p>添付も変えられていたため、残す添付を今の添付に合わせました（外した添付は外したままです）。</p>}
          {/* 今の本文は、選んでコピーできる（書き換えられない入力）。 */}
          <div className="leftover">
            <textarea
              readOnly
              aria-label="今の本文"
              value={conflictBody}
              rows={Math.min(Math.max(conflictBody.split('\n').length, 1), 6)}
            />
          </div>
        </div>
      )}
      {/* 読み込み直す前に、この編集の欄でアップロードの途中だったファイル（F-16「書きかけの添付」）。 */}
      <InterruptedNotice userId={attach.userId} slot={attach.slot} state={uploads} />
      <textarea
        ref={inputRef}
        aria-label="メッセージを編集"
        aria-describedby={describedBy !== '' ? describedBy : undefined}
        aria-invalid={error !== null}
        rows={1}
        value={body}
        readOnly={saving}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={drop.onPaste}
      />
      <AttachmentPreviews
        userId={attach.userId}
        slot={attach.slot}
        state={uploads}
        kept={attach.kept}
        onRemoveKept={attach.onRemoveKept}
        fieldRef={inputRef}
      />
      {uploading && (
        <p id={uploadingId} role="status" className="attach-note">
          アップロードが終わると保存できます。
        </p>
      )}
      <div className="msg-edit-buttons">
        <AttachButton target={attach.target} slot={attach.slot} blocked={saving} reserved={attach.kept.length} />
        {/* 返事を待つ間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
        <button
          type="button"
          className="primary"
          aria-disabled={cannotSave ? true : undefined}
          onClick={onSave}
        >
          {saving ? '保存しています…' : '保存'}
        </button>
        <button type="button" className="secondary" aria-disabled={saving ? true : undefined} onClick={onCancel}>
          キャンセル
        </button>
      </div>
      {error !== null && (
        <p id={errorId} className="field-error" role="alert">
          {error}
        </p>
      )}
      {busyNote && (
        <p id={busyId} className="info-box" role="status">
          編集中の文があります。保存するかキャンセルしてから、ほかのメッセージを直してください。
        </p>
      )}
    </div>
  )
}

// 削除の確かめの窓。「やめる」に最初のフォーカスを置く（Enter のうっかりで消さない）。
export function DeleteDialog({
  deleting,
  error,
  onConfirm,
  onClose,
}: {
  // 返事を待っている間か（「削除しています…」）。
  deleting: boolean
  // 窓の中に出す理由（ないときは null）。
  error: string | null
  onConfirm: () => void
  onClose: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    cancelRef.current?.focus()
  }, [])

  return (
    // 後ろの暗い幕。幕そのものを押したら閉じる（中を押したときは閉じない）。返事を待つ間は閉じない。
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deleting) {
          onClose()
        }
      }}
    >
      <div
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-message-heading"
        aria-describedby="delete-message-text"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            if (!deleting) {
              onClose()
            }
            return
          }
          if (e.key !== 'Tab') {
            return
          }
          // Tab で、窓の外（後ろの画面）へ出ないようにする。ボタンは 2 つなので、行き来させる。
          const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>('button')]
          const first = buttons[0]
          const last = buttons[buttons.length - 1]
          const active = document.activeElement
          if (e.shiftKey && (active === first || !buttons.includes(active as HTMLElement))) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && active === last) {
            e.preventDefault()
            first.focus()
          }
        }}
      >
        <h2 id="delete-message-heading">メッセージを削除しますか？</h2>
        <p id="delete-message-text">元に戻せません。</p>
        {error !== null && (
          <p role="alert" className="alert-box">
            {error}
          </p>
        )}
        <div className="dialog-buttons">
          <button
            type="button"
            className="danger"
            aria-disabled={deleting ? true : undefined}
            onClick={() => {
              if (!deleting) {
                onConfirm()
              }
            }}
          >
            {deleting ? '削除しています…' : '削除する'}
          </button>
          <button
            type="button"
            className="secondary"
            ref={cancelRef}
            aria-disabled={deleting ? true : undefined}
            onClick={() => {
              if (!deleting) {
                onClose()
              }
            }}
          >
            やめる
          </button>
        </div>
      </div>
    </div>
  )
}
