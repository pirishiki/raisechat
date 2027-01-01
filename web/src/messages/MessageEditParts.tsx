import { isComposingKey } from '../lib/composing.ts'
import { focusNoScroll } from '../lib/focusFrame.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject } from 'react'
import type { Attachment } from '../api/attachments.ts'
import { slotContents, type UploadTarget } from '../lib/attachmentUploads.ts'
import { SteadyText } from '../components/SteadyText.tsx'
import { useScrollStop } from '../lib/useScrollStop.ts'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { findMentions } from '../lib/mentions.ts'
import { cleanBody } from '../lib/messageDrafts.ts'
import { noteFieldFocused, noteFieldLeft, noteFieldPressed } from '../lib/insertRange.ts'
import { isNarrowNow } from '../lib/narrow.ts'
import { AttachButton, AttachmentPreviews, InterruptedNotice } from './AttachmentTray.tsx'
import { useAttachDrop, useUploadSlot } from './attachHooks.ts'
import { useMentionSuggest, type MentionPerson } from './MentionSuggest.tsx'

// 編集の欄の添付（F-13・F-16）。slot は足す添付の入れ物、kept は残す元の添付。
export type EditAttach = {
  userId: number
  slot: string
  target: UploadTarget | null
  // 「添付していません」の知らせに使う、この会話の呼び名（「#〇〇」か「〇〇さんとの DM」）。
  placeName: string
  kept: Attachment[]
  onRemoveKept: (id: number) => void
}
// 編集の欄の、@ の候補と @channel の確かめ（F-18・A-10・Q-171）。
export type EditMention = {
  people: readonly MentionPerson[]
  // 人を、まだ 1 回も読めていないか。
  loading: boolean
  // @channel を使える欄（チャンネルの本流のメッセージ）のときだけ、チャンネルの名前と人数。
  channel: { name: string; memberCount: number } | null
  onOpen: () => void
  // 直す前のメッセージに、もう @channel があったか（あったなら、全員にはもう届いているので確かめない）。
  hadChannel: boolean
}

// @channel の確かめを出す、チャンネルの人数の下限（入力欄と同じ。A-10）。
const channelConfirmMin = 6

// メッセージの編集の欄と、削除の確かめの窓（機能定義書の F-13、画面設計書の S-05「編集」「削除の確かめの窓」）。
// 状態と、サーバーへの呼び出しは、外側（MessagePane）が持つ。ここは出すだけ。

// スマホの幅（768px より小さい）か。スマホでは Enter は改行にし、保存はボタンだけにする（送信と同じ。F-11）。
// 幅の決まりは lib/narrow.ts の 1 か所。
const isNarrowScreen = isNarrowNow

// 置き換えの窓の中の、置き換わる文。長ければ、この箱の中で送る（「置き換える」「やめる」を画面の外へ押し出さない）。
function ReplacedText({ text, messageId }: { text: string; messageId: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const stop = useScrollStop(ref, '置き換わる文')
  return (
    <div ref={ref} className="replace-text" data-replace-of={messageId} {...stop}>
      {text}
    </div>
  )
}

export function EditBox({
  messageId,
  inputRef,
  body,
  saving,
  error,
  reason,
  conflictBody,
  attachmentsChanged,
  busyNote,
  onChange,
  onSave,
  onCancel,
  emojiOpen,
  onOpenEmoji,
  attach,
  mention,
}: {
  mention: EditMention
  messageId: number
  inputRef: RefObject<HTMLTextAreaElement | null>
  body: string
  // 返事を待っている間（「保存中…」。書き換えも、もう一度の保存もできない）。
  saving: boolean
  // 押した瞬間に画面が見つけた理由。ボタンの列の下に出す（ないときは null）。
  error: string | null
  // サーバーに断られた・届かなかった理由。ボタンの列のすぐ上に出す（返事で下に足すと、一番下を見ている時に、ボタンが上へ動くため。L-203）。
  reason: string | null
  // ほかの画面で直されていたときの、今の本文（Q-94）。ないときは null。
  conflictBody: string | null
  // ほかの画面で添付も変えられていて、残す添付を今の組に合わせ直した（Q-193）。
  attachmentsChanged: boolean
  // 編集中に、ほかのメッセージの「編集」を押したか（「編集中の文があります…」を出す）。
  busyNote: boolean
  onChange: (body: string) => void
  // pressed：保存を決めた物（ボタンか、Enter を押した欄）。
  onSave: (pressed: Element | null) => void
  onCancel: () => void
  // 絵文字を選ぶ部品（外側が、一覧の外に描く）が、この欄から開いているか。
  emojiOpen: boolean
  // 絵文字のボタンを押した。button は、部品の置き場。
  onOpenEmoji: (button: HTMLElement) => void
  attach: EditAttach
}) {
  const uploads = useUploadSlot(attach.userId, attach.slot)
  const summary = slotContents(uploads)
  const uploading = uploads.items.some((i) => i.status === 'waiting' || i.status === 'uploading')
  const [dragging, setDragging] = useState(false)
  const drop = useAttachDrop(attach.target, attach.slot, saving, setDragging, attach.kept.length)
  // 保存できないとき：返事を待っている・アップロードが終わっていない・本文も添付も空（F-13・F-16「本文」）。
  const cannotSave = saving || summary.unfinished || (cleanBody(body) === '' && summary.done.length + attach.kept.length === 0)

  // @channel の確かめ（すぐ下）を開いているか。
  const [confirmChannel, setConfirmChannel] = useState(false)
  // @ の候補（F-18）。
  const suggest = useMentionSuggest({
    inputRef,
    body,
    onInsert: onChange,
    people: mention.people,
    loading: mention.loading,
    allowChannel: mention.channel !== null,
    onOpen: mention.onOpen,
    // 編集の欄は会話の一覧の中にあるので、候補も一覧の中身に付けて重ねる（上のホイール・指で、一覧が動く）。
    inList: true,
    // 確かめを出している間は、候補を重ねない。
    disabled: saving || (confirmChannel && mention.channel !== null),
  })

  // @channel を足して保存するときの確かめ（Q-171）。
  // 開いたときに「やめる」へフォーカスを置くのは、ConfirmBox（initialFocus="cancel"）。
  // 文が変わって @channel がなくなったら、確かめは閉じる（書き直しの途中で閉じる）。
  if (confirmChannel && !findMentions(body).channel) {
    setConfirmChannel(false)
  }

  // ほかの画面の文を置き換える確かめの窓（Q-1059）。開いた時に見せた「今の本文」を覚え、違う文になったら閉じて、案内へ戻す。
  const [replacing, setReplacing] = useState<string | null>(null)
  if (replacing !== null && (replacing !== conflictBody || saving)) {
    setReplacing(null)
  }
  const replaceRef = useRef<HTMLButtonElement>(null)
  // 「置き換える」・今の本文が変わった、で窓が閉じ、フォーカスの行き場がなくなったら、欄へ（「やめる」・Esc・画面を移った時は ConfirmBox がする）。
  const wasAskingRef = useRef(false)
  useLayoutEffect(() => {
    const asking = replacing !== null
    if (wasAskingRef.current && !asking && (document.activeElement === null || document.activeElement === document.body)) {
      focusNoScroll(inputRef.current)
    }
    wasAskingRef.current = asking
  }, [replacing, inputRef])
  const sendRef = useRef<HTMLButtonElement>(null)

  // 「保存」を押した・Enter。ほかの画面で直されていたら、先に置き換えてよいかを聞く。「置き換える」のあとに、@channel の確かめ（Q-1071）。
  function trySave(pressed: Element | null) {
    // 保存できないとき・使えない文字があるとき（押した瞬間に断る）は、窓を開かない（聞いても保存しないので）。
    if (conflictBody !== null && !cannotSave && !/\p{Surrogate}/u.test(body)) {
      suggest.dismiss()
      setReplacing(conflictBody)
      return
    }
    checkChannel(pressed)
  }

  function checkChannel(pressed: Element | null) {
    const channel = mention.channel
    // 保存できないとき（返事を待っている・アップロードの途中・本文も添付も空）は、確かめを開かない（保存しないので）。
    if (
      !cannotSave &&
      channel !== null &&
      !mention.hadChannel &&
      channel.memberCount >= channelConfirmMin &&
      cleanBody(body) !== '' &&
      findMentions(body).channel
    ) {
      suggest.dismiss()
      setConfirmChannel(true)
      return
    }
    onSave(pressed)
  }

  // 確かめだけを閉じる（編集はやめない）。やめる・Esc のあとに入力欄へ戻すのは、ConfirmBox の returnFocus。
  function closeConfirm() {
    setConfirmChannel(false)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // 候補が開いていれば、上下・Enter・Tab・Esc は候補の操作に使う（Esc で編集をやめない）。
    if (suggest.onKeyDown(event)) {
      return
    }
    if (event.key === 'Escape') {
      // 日本語の変換をやめる Esc では、編集をやめない（書いた文が消えるため）。外側（スレッドの列）も閉じさせない。
      if (isComposingKey(event)) {
        event.stopPropagation()
        return
      }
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
    if (isComposingKey(event)) {
      return
    }
    if (isNarrowScreen()) {
      return
    }
    event.preventDefault()
    if (event.repeat) {
      // 押し続けの Enter では保存しない（会話の入力欄と同じ。Q-542）。
      return
    }
    trySave(event.currentTarget)
  }

  const errorId = `edit-error-${messageId}`
  const reasonId = `edit-reason-${messageId}`
  const conflictId = `edit-conflict-${messageId}`
  const busyId = `edit-busy-${messageId}`
  const uploadingId = `edit-uploading-${messageId}`
  const describedBy = [
    error !== null ? errorId : null,
    reason !== null ? reasonId : null,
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
          {/* 高さは、編集の欄と同じく CSS の写しで決める（行の数で決めると、折り返した行が切れる。Q-1063）。 */}
          <div className="leftover now-text" data-value={conflictBody}>
            <textarea readOnly aria-label="今の本文" value={conflictBody} rows={1} />
          </div>
        </div>
      )}
      <ConfirmBox
        open={replacing !== null}
        form="dialog"
        className="replace-confirm"
        question="ほかの画面の文を置き換えますか？"
        actLabel="置き換える"
        actRef={replaceRef}
        onAct={() => {
          // 窓は、返事を待たずに閉じる（Q-1074。失敗は上の知らせの枠、また違っていたら案内に戻る）。フォーカスは、下の効果が欄へ移す
          // （ここではまだ、窓の後ろが inert なので効かない）。
          const pressed = replaceRef.current
          setReplacing(null)
          checkChannel(pressed)
        }}
        onClose={() => setReplacing(null)}
        returnFocus={() => inputRef.current}
        onMoveFocusLost={() => focusNoScroll(inputRef.current)}
      >
        {/* 窓が案内を隠すので、置き換わる文を窓の中でも読めるようにする。 */}
        <ReplacedText text={replacing ?? ''} messageId={messageId} />
      </ConfirmBox>
      {/* 読み込み直す前に、この編集の欄でアップロードの途中だったファイル（F-16「書きかけの添付」）。 */}
      <InterruptedNotice userId={attach.userId} slot={attach.slot} state={uploads} />
      <div className="msg-edit-field">
        {suggest.list}
        {/* @channel の確かめ（A-10）。欄のすぐ上に出す。出さない間も置いておく（閉じたあとに入力欄へ戻すため。ConfirmBox）。 */}
        <ConfirmBox
          open={confirmChannel && mention.channel !== null}
          className="mention-confirm"
          label="全員への通知の確かめ"
          question={`#${mention.channel?.name ?? ''} の ${mention.channel?.memberCount ?? 0} 人全員に通知します。送りますか？`}
          actLabel="送る"
          actKind="primary"
          // Enter のうっかりで全員を呼ばないように、開いたら「やめる」へ（A-10）。
          initialFocus="cancel"
          onAct={() => {
            // 確かめは消える。入力欄へは、閉じる前にその場で移す（入力欄はいつも画面にある。会話の入力欄の @channel と同じ）。
            // 移さないと、保存の返事を待つ間（失敗したらそのあとも）、フォーカスがどこにもない。
            const pressed = sendRef.current
            focusNoScroll(inputRef.current)
            setConfirmChannel(false)
            onSave(pressed)
          }}
          actRef={sendRef}
          onClose={closeConfirm}
          returnFocus={() => inputRef.current}
          // 同じ会話のまま移って閉じ、行き場がなくなったら編集の欄へ（編集中の文は残す。Q-335）。
          onMoveFocusLost={() => focusNoScroll(inputRef.current)}
        />
        {/* 欄の高さは CSS で決める（Q-434）：包みの ::after に今の文の写しを描き、textarea と同じマスに重ねる。
            写しの高さで行が伸び、textarea もその高さになる（上限は CSS の max-height）。 */}
        <div className="msg-edit-row">
        <div className="grow-wrap" data-value={body}>
        <textarea
          ref={inputRef}
          aria-label="メッセージを編集"
          aria-describedby={describedBy !== '' ? describedBy : undefined}
          aria-invalid={error !== null || reason !== null}
          {...suggest.inputProps}
          rows={1}
          value={body}
          readOnly={saving}
          onChange={(e) => {
            suggest.onType()
            onChange(e.target.value)
          }}
          onPointerDown={(e) => noteFieldPressed(e.currentTarget)}
          onMouseDown={(e) => noteFieldPressed(e.currentTarget)}
          onFocus={(e) => {
            // 打ちかけの @ に戻ったら、候補をまた出す（Q-776）。カーソルの場所が決まってから読む。
            noteFieldFocused(e.currentTarget, suggest.onEnter)
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={(e) => {
            // キーでカーソルが動いたら（左右・上下・Home・PageUp など）、候補を読み直す。動かないキーなら、何も変わらない。
            // Tab だけは、欄に入った合図のほうで読む。
            if (e.key !== 'Tab') {
              suggest.onCaretMove()
            }
          }}
          onClick={suggest.onCaretMove}
          onBlur={(e) => {
            noteFieldLeft(e.currentTarget)
            suggest.close()
          }}
          onPaste={drop.onPaste}
        />
        </div>
          {/* 会話の入力欄と同じ「絵文字を入れる」（L-27）。文の横に置く。 */}
          <button
            type="button"
            className="secondary composer-emoji"
            aria-label="絵文字を入れる"
            aria-expanded={emojiOpen}
            aria-disabled={saving || undefined}
            onClick={(e) => {
              if (!saving) {
                onOpenEmoji(e.currentTarget)
              }
            }}
          >
            <span aria-hidden="true">😀</span>
          </button>
        </div>
      </div>
      <AttachmentPreviews
        userId={attach.userId}
        slot={attach.slot}
        state={uploads}
        kept={attach.kept}
        onRemoveKept={attach.onRemoveKept}
        fieldRef={inputRef}
        locked={saving}
        band={{ id: uploadingId, text: 'アップロードが終わると保存できます。', on: uploading }}
      />
      {/* 読み上げは、同じ失敗を出す上の知らせの枠がする（両方で読むと 2 回になる）。欄に戻った時は、欄の説明として読む。 */}
      {reason !== null && (
        <p id={reasonId} className="field-error">
          {reason}
        </p>
      )}
      <div className="msg-edit-buttons">
        <AttachButton target={attach.target} slot={attach.slot} placeName={attach.placeName} blocked={saving} reserved={attach.kept.length} />
        {/* 返事を待つ間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
        <button
          type="button"
          className="primary"
          aria-disabled={cannotSave ? true : undefined}
          onClick={(e) => trySave(e.currentTarget)}
        >
          <SteadyText now={saving ? '保存中…' : '保存'} all={['保存', '保存中…']} />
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

