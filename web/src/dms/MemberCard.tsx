import { useEffect, useRef, useState, type RefObject } from 'react'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { startDm } from '../api/dms.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { Avatar } from '../components/Avatar.tsx'
import { usePerson } from '../lib/roster.tsx'
import { useAliveRef } from '../lib/useAliveRef.ts'

// メッセージの表示名を押すと出る、小さい札（画面設計書の S-05「メンバーの名前を押したとき」。F-12・Q-126）。
// アバター・表示名・「@〇〇」と、自分でなければ「メッセージを送る」。ステータスは、かたまり 15 で足す。

const START_FAILED = 'DM を始められませんでした。少ししてから、もう一度試してください。'

export type CardPerson = {
  id: number
  displayName: string
  // ユーザー ID。届かないとき（古い形の返事）は空で、そのときは「@〇〇」を出さない。
  loginId: string
}

export function MemberCard({
  workspaceId,
  selfId,
  person,
  anchorRef,
  onClose,
  onMoved,
  onStarted,
  onWorkspaceStale,
}: {
  workspaceId: number
  selfId: number
  person: CardPerson
  // 札を開いた表示名のボタン。ここを押したときは「札の外」と見ない（押したボタンの側で閉じる。閉じた直後に開き直さないように）。
  anchorRef: RefObject<HTMLElement | null>
  // 閉じる（Esc・札の外を押した）。呼ぶ側が、フォーカスを表示名へ戻す。
  onClose: () => void
  // 画面ごと移った（U-05 ④）。呼ぶ側が札を閉じる。表示名へはフォーカスを戻さない（移った先から取り上げない）。
  onMoved: () => void
  // DM を開けた。person は相手（この札の人）。呼ぶ側が、札を閉じて、その DM へ移る。
  onStarted: (conversationId: number, person: CardPerson) => void
  // 自分がワークスペースにいないと分かった。呼ぶ側が、ワークスペースを読み直す（退出の画面になる）。
  onWorkspaceStale: () => void
}) {
  const self = person.id === selfId
  const [starting, setStarting] = useState(false)
  const startingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const sendRef = useRef<HTMLButtonElement>(null)
  const aliveRef = useAliveRef()
  // 名前・アバター・ステータスは名簿から（札を開いている間に変わっても、新しいものになる。F-03「反映」）。
  const shown = usePerson(person.id, { displayName: person.displayName, loginId: person.loginId })

  // 開いたら、「メッセージを送る」へ（自分の札では、札そのものへ）フォーカスを移す。
  useEffect(() => {
    ;(sendRef.current ?? cardRef.current)?.focus()
  }, [])

  // 画面ごと移ったら閉じる（U-05 ④）。残すと、札の「メッセージを送る」が前の画面の操作になる。
  useCloseOnMove(onMoved)

  // 札の外を押したら閉じる。onClose は毎回変わることがあるので、写しを読む。
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (
        cardRef.current !== null &&
        e.target instanceof Node &&
        !cardRef.current.contains(e.target) &&
        anchorRef.current?.contains(e.target) !== true
      ) {
        closeRef.current()
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [anchorRef])

  async function handleSend() {
    if (startingRef.current) {
      return
    }
    startingRef.current = true
    setStarting(true)
    setError(null)
    try {
      const result = await startDm(workspaceId, person.id)
      if (!aliveRef.current) {
        return
      }
      if (result.ok) {
        onStarted(result.data, person)
        return
      }
      const err = result.error
      // not_found：自分が、このワークスペースのメンバーでない（相手がいないときは target_not_member。Q-136）。
      if (err.kind === 'http' && (err.code === 'kicked' || err.code === 'left' || err.code === 'not_found')) {
        onWorkspaceStale()
        return
      }
      setError(actionErrorMessage(err, START_FAILED))
    } catch {
      if (aliveRef.current) {
        setError(START_FAILED)
      }
    } finally {
      startingRef.current = false
      if (aliveRef.current) {
        setStarting(false)
      }
    }
  }

  return (
    <div
      className="member-card"
      ref={cardRef}
      role="group"
      aria-label={`${shown.displayName}さんの札`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="member-card-head">
        <Avatar userId={shown.id} displayName={shown.displayName} avatarUrl={shown.avatarUrl} size={36} />
        <span>
          <strong>{shown.displayName}</strong>
          {shown.loginId !== '' && <span className="sub"> @{shown.loginId}</span>}
        </span>
      </div>
      {(shown.statusEmoji !== '' || shown.statusText !== '') && (
        // ステータス（あれば）。絵文字がなく文だけのときは、文だけ（代わりの絵文字を出さない。Q-205）。
        <p className="member-card-status">
          {shown.statusEmoji !== '' && <span className="status-emoji">{shown.statusEmoji}</span>}
          {shown.statusText !== '' && <span>{shown.statusText}</span>}
        </p>
      )}
      {error !== null && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      {!self && (
        // 待っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。
        <button
          type="button"
          className="primary"
          ref={sendRef}
          aria-disabled={starting}
          onClick={() => void handleSend()}
        >
          {starting ? '開いています…' : 'メッセージを送る'}
        </button>
      )}
    </div>
  )
}
