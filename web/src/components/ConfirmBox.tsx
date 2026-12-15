import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useArmed } from '../lib/useArmed.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'

// 確かめの共通の部品（画面の動きの決まり U-05・Q-331）。
// 「元に戻せない操作」の前に出す確かめは、全部この部品で出す（機械の検査 rules.test.ts が、直書きを落とす）。
// 決まりは、この部品の中だけに書く：
//   ① Esc は「やめる」と同じ。一番上の 1 つだけを閉じ、開いたボタンへフォーカスを戻す。返事を待つ間は、Esc も「やめる」も効かない（Q-317・Q-318）。
//   ② 開いてから 0.5 秒未満は、元に戻せないボタンの押しを受けない。その間は薄くする（Q-316・Q-330）。
//   ④ 画面ごと移ったら閉じる（返事を待つ間でも。Q-315）。返事のあとに画面を動かさないのは、使う側が usePlaceTicket で見る。
//
// 使い方：この部品は、確かめを出さない間も画面に置いたまま、open で開け閉めする。
//   閉じても画面に残るのは、「やめる」・Esc で閉じたあとに、開いたボタン（確かめの間は隠れていて、閉じると戻ってくる）へ、
//   閉じた書き直しの直後（useLayoutEffect）にフォーカスを戻すため。setTimeout などで「あとで」戻すと、
//   ボタンが戻るまでの間、フォーカスがどこにもなくなる（機械の検査 rules.test.ts が「あとで」の focus() を落とす）。
//   中の確かめの枠は、開くたびに作り直す（0.5 秒は、開いた時から数え直す）。

export type ConfirmCloseReason = 'cancel' | 'escape' | 'move'

type Props = {
  // 開いているか（使う側が持つ）。
  open: boolean
  // 問いの文。
  question: ReactNode
  // 元に戻せないボタンの文と、返事を待つ間の文（「削除しています…」など）。
  actLabel: string
  busyLabel?: string
  // 「やめる」（S-08 の「やめる」だけは「キャンセル」。Q-89）。
  cancelLabel?: string
  actKind?: 'danger' | 'primary'
  // 返事を待っている間（使う側が持つ）。
  busy?: boolean
  onAct: () => void
  // 閉じる（使う側が open を false にする）。reason が 'move' のときは、返事を待つ間でも閉じる。
  onClose: (reason: ConfirmCloseReason) => void
  // やめる・Esc のあとに、フォーカスを戻す先（開いたボタン）。必ず渡す（渡し忘れは型で止める。Q-331 ④）。
  // 閉じた書き直しのあとに呼ぶ（そのとき画面にあるものを返す）。
  returnFocus: () => HTMLElement | null
  // 開いたときにフォーカスを置く所（ふだんは問いの文。@channel だけは「やめる」＝Enter のうっかりで送らない）。
  initialFocus?: 'question' | 'cancel'
  // 各ボタンに結び付ける説明（どの行のボタンか、など）。
  actDescribedBy?: string
  cancelDescribedBy?: string
  // 読み上げる道具に伝える名前。
  label?: string
  className?: string
  // 問いの文とボタンの間に出すもの（失敗の文など）。
  children?: ReactNode
  // 出し方。'inline'＝ボタンのそばに出す枠（ふだん）。'dialog'＝後ろを暗くした窓（メッセージの削除。Tab は窓の中だけを回る）。
  form?: 'inline' | 'dialog'
  // 窓の形のときの、問いの下の説明（「元に戻せません。」など）。
  detail?: ReactNode
}

export function ConfirmBox({ open, returnFocus, onClose, ...rest }: Props) {
  // 「やめる」・Esc で閉じたので、閉じた書き直しのあとにフォーカスを戻す、の印。
  const returnPendingRef = useRef(false)
  // 最新の戻し先（閉じたあとの書き直しで、その時の画面から探す）。
  const returnFocusRef = useRef(returnFocus)
  useLayoutEffect(() => {
    returnFocusRef.current = returnFocus
  })

  // 閉じた書き直しの直後に、開いたボタンへ戻す。
  // その間に人が自分でほかへフォーカスを移していた・戻し先が画面にないときは、動かさない。
  useLayoutEffect(() => {
    if (open || !returnPendingRef.current) {
      return
    }
    returnPendingRef.current = false
    const target = returnFocusRef.current()
    const active = document.activeElement
    const lost = active === null || active === document.body || !active.isConnected
    if (target !== null && target.isConnected && lost) {
      target.focus()
    }
  }, [open])

  if (!open) {
    return null
  }
  return (
    <ConfirmPanel
      {...rest}
      onClose={(reason) => {
        // 画面ごと移ったときは、戻さない（移った先の画面のフォーカスを奪わない）。
        returnPendingRef.current = reason !== 'move'
        onClose(reason)
      }}
    />
  )
}

// 開いている間の確かめの枠。開くたびに作り直される（閉じると画面から消える）。
function ConfirmPanel({
  question,
  actLabel,
  busyLabel,
  cancelLabel = 'やめる',
  actKind = 'danger',
  busy = false,
  onAct,
  onClose,
  initialFocus = 'question',
  actDescribedBy,
  cancelDescribedBy,
  label,
  className,
  children,
  form = 'inline',
  detail,
}: Omit<Props, 'open' | 'returnFocus'>) {
  const { armed, isArmed } = useArmed()
  const questionRef = useRef<HTMLHeadingElement & HTMLParagraphElement>(null)
  const headingId = useId()
  const detailId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)

  // 画面ごと移ったら閉じる（返事を待つ間でも）。
  useCloseOnMove(() => onClose('move'))

  // 開いたら、フォーカスを問いの文（または「やめる」）へ。開いた時に 1 回だけなので、開いた時の値を覚えて使う。
  const initialFocusRef = useRef(initialFocus)
  useLayoutEffect(() => {
    if (initialFocusRef.current === 'cancel') {
      cancelRef.current?.focus()
    } else {
      questionRef.current?.focus()
    }
  }, [])

  function close(reason: 'cancel' | 'escape') {
    if (busy) {
      // 返事を待っている間は、やめられない（もう送っている）。
      return
    }
    onClose(reason)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (form === 'dialog' && event.key === 'Tab') {
      trapTab(event)
      return
    }
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) {
      return
    }
    // 外側（スレッドの列・窓など）の Esc には渡さない（一番上の 1 つだけを閉じる）。
    event.preventDefault()
    event.stopPropagation()
    close('escape')
  }

  // 元に戻せないボタンを押した印（2 回押しで 2 回動かさない。U-05 ②）。
  // busy だけで止めると、押してから画面が書き直されるまでの間の 2 回目が通ってしまう
  // （「移る」は、ルーターの移動が画面に届くのが次の書き直しなので、すばやい 2 回目が、もう移っている所でもう一度移ろうとして、エラーになった）。
  // 印は、押したあとに画面が書き直されたら外す。そのときには、返事待ち（busy で止まる）・閉じた・失敗の文が出た、のどれかになっている。
  // 書き直しのたびに外すので、使う側が押しを受けずに何もしなかったときも、次の書き直しでまた押せる（押せないまま残らない）。
  const actedRef = useRef(false)
  useLayoutEffect(() => {
    actedRef.current = false
  })

  function pressAct() {
    // 開いて 0.5 秒未満・返事を待つ間・押したすぐあと（2 回押し）は受けない。
    if (!isArmed() || busy || actedRef.current) {
      return
    }
    actedRef.current = true
    onAct()
  }

  // 窓の形のとき、Tab で窓の外（後ろの画面）へ出ないようにする。中の押せるものの最初と最後で折り返す。
  function trapTab(event: KeyboardEvent<HTMLDivElement>) {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('button')]
    if (items.length === 0) {
      return
    }
    const first = items[0]
    const last = items[items.length - 1]
    const active = document.activeElement
    // 問いの見出し（tabIndex -1）にいるときの Shift+Tab も、最後へ回す。
    if (event.shiftKey && (active === first || !items.includes(active as HTMLElement))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const buttons = (
    <>
        {/* 送っている間・開いて 0.5 秒の間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
        <button
          type="button"
          className={actKind}
          aria-describedby={actDescribedBy}
          aria-disabled={busy || !armed}
          onClick={pressAct}
        >
          {busy && busyLabel !== undefined ? busyLabel : actLabel}
        </button>
        <button
          ref={cancelRef}
          type="button"
          className="secondary"
          aria-describedby={cancelDescribedBy}
          aria-disabled={busy}
          onClick={() => close('cancel')}
        >
          {cancelLabel}
        </button>
    </>
  )

  if (form === 'dialog') {
    return (
      // 後ろの暗い幕。幕そのものを押したら「やめる」と同じ（中を押したときは閉じない）。返事を待つ間は閉じない。
      <div
        className="dialog-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            close('cancel')
          }
        }}
      >
        <div
          className={className === undefined ? 'dialog' : `dialog ${className}`}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby={headingId}
          aria-describedby={detail === undefined ? undefined : detailId}
          onKeyDown={onKeyDown}
        >
          <h2 id={headingId} ref={questionRef} tabIndex={-1}>
            {question}
          </h2>
          {detail !== undefined && <p id={detailId}>{detail}</p>}
          {children}
          <div className="dialog-buttons">{buttons}</div>
        </div>
      </div>
    )
  }

  return (
    <div
      className={className === undefined ? 'invite-confirm' : `invite-confirm ${className}`}
      role="group"
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {/* tabIndex -1：Tab キーでは止まらないが、開いたときにフォーカスを置ける。 */}
      <p ref={questionRef} tabIndex={-1}>
        {question}
      </p>
      {children}
      <div className="invite-actions">{buttons}</div>
    </div>
  )
}
