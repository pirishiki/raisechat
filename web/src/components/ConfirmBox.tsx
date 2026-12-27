import { useId, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { isComposingKey } from '../lib/composing.ts'
import { useConfirmGroup } from '../lib/confirmGroup.ts'
import { ignoreRepeatedPressAt } from '../lib/useOncePerPlace.ts'
import { focusAndReveal } from '../lib/focusFrame.ts'
import { useArmed } from '../lib/useArmed.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useInertOutside } from '../lib/useInertOutside.ts'
import { ModalLayer } from './ModalLayer.tsx'

// 確かめの共通の部品（画面の動きの決まり U-05・Q-331）。
// 「元に戻せない操作」の前に出す確かめは、全部この部品で出す（機械の検査 rules.test.ts が、直書きを落とす）。
// 決まりの本体は、機能定義書 U-05（①Esc・②0.5 秒・④移ったら閉じる・⑥窓の後ろ）と、画面設計書 4.8「確かめの部品の表」。
// ここには書き写さない（2 か所に書くと、直すときに食い違う）。決まりは、この部品の中だけで守る。
//
// 使い方：この部品は、確かめを出さない間も画面に置いたまま、open で開け閉めする。
//   閉じても画面に残るのは、「やめる」・Esc で閉じたあとに、開いたボタン（確かめの間は隠れていて、閉じると戻ってくる）へ、
//   閉じた書き直しの直後（useLayoutEffect）にフォーカスを戻すため。setTimeout などで「あとで」戻すと、
//   ボタンが戻るまでの間、フォーカスがどこにもなくなる（機械の検査 rules.test.ts が「あとで」の focus() を落とす）。
//   中の確かめの枠は、開くたびに作り直す（0.5 秒は、開いた時から数え直す）。

// 'other'＝同じ画面で「作る」を押したので閉じる（lib/confirmGroup.ts。S-04・S-07 だけ）。フォーカスは動かさない。
export type ConfirmCloseReason = 'cancel' | 'escape' | 'move' | 'other'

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
  actKind?: 'danger' | 'primary' | 'secondary'
  // 一番前に置く、もう 1 つのボタン（「作ったほうを開く」）。目立つ色。受けない間の決まりは、上のボタンと同じ。
  leadAction?: { label: string; onAct: () => void }
  // 返事を待っている間（使う側が持つ）。
  busy?: boolean
  onAct: () => void
  // 閉じる（使う側が open を false にする）。reason が 'move' のときは、返事を待つ間でも閉じる。
  // early：開いてから 0.5 秒たつ前に閉じたか（開く前に押したつもりの 2 回目が、「やめる」に当たったかもしれない）。
  onClose: (reason: ConfirmCloseReason, early: boolean) => void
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
  // 画面ごと移って閉じたとき、フォーカスが確かめの中にあって、閉じたあとに行き場がなくなったら呼ぶ。
  // 行き先は使う側が決める（機能定義書 U-05 ④・Q-335）。移った先の画面がフォーカスを置いていたら、呼ばない。
  // 必ず渡す（渡し忘れると、確かめの中にあったフォーカスが迷子になる。再レビューで 10 か所中 9 か所の渡し忘れが見つかった）。
  onMoveFocusLost: () => void
}

export function ConfirmBox({ open, returnFocus, onClose, onMoveFocusLost, ...rest }: Props) {
  // 閉じた書き直しのあとにすること。'return'＝「やめる」・Esc で閉じたので、開いたボタンへ戻す。
  // 'rescue'＝画面ごと移って閉じ、フォーカスが中にあったので、行き場がなくなっていたら使う側の行き先へ。
  const returnPendingRef = useRef<'return' | 'rescue' | null>(null)
  const onMoveFocusLostRef = useRef(onMoveFocusLost)
  // 最新の戻し先（閉じたあとの書き直しで、その時の画面から探す）。
  const returnFocusRef = useRef(returnFocus)
  useLayoutEffect(() => {
    returnFocusRef.current = returnFocus
    onMoveFocusLostRef.current = onMoveFocusLost
  })

  // 閉じた書き直しの直後に、開いたボタンへ戻す。
  // その間に人が自分でほかへフォーカスを移していた・戻し先が画面にないときは、動かさない。
  useLayoutEffect(() => {
    const pending = returnPendingRef.current
    if (open || pending === null) {
      return
    }
    returnPendingRef.current = null
    const active = document.activeElement
    const lost = active === null || active === document.body || !active.isConnected
    if (!lost) {
      return
    }
    if (pending === 'rescue') {
      onMoveFocusLostRef.current()
      return
    }
    const target = returnFocusRef.current()
    if (target !== null && target.isConnected) {
      // 会話の枠の中（編集の欄など）なら、保つしくみを通して見せる。じかに focus すると、枠の位置がずれるため（L-107）。
      focusAndReveal(target)
    }
  }, [open])

  if (!open) {
    return null
  }
  return (
    <ConfirmPanel
      {...rest}
      onClose={(reason, focusInside, early) => {
        // 画面ごと移ったときは、開いたボタンへは戻さない（移った先の画面のフォーカスを奪わない）。
        // ただし中にフォーカスがあったら、閉じたあとに行き場がなくなっていないかを見る（Q-335）。
        returnPendingRef.current = reason === 'other' ? null : reason !== 'move' ? 'return' : focusInside ? 'rescue' : null
        onClose(reason, early)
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
  leadAction,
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
}: Omit<Props, 'open' | 'returnFocus' | 'onClose' | 'onMoveFocusLost'> & {
  // focusInside：閉じる時に、フォーカスがこの枠の中にあったか。
  onClose: (reason: ConfirmCloseReason, focusInside: boolean, early: boolean) => void
}) {
  const { armed, isArmed } = useArmed()
  const questionRef = useRef<HTMLHeadingElement & HTMLParagraphElement>(null)
  const headingId = useId()
  const detailId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  // 枠の一番外（窓の形では後ろの幕）。フォーカスが中にあるかを見る。
  const rootRef = useRef<HTMLDivElement>(null)
  const focusInside = () => rootRef.current?.contains(document.activeElement) === true
  // 窓の形のときだけ、開いている間、後ろの画面を inert にする（U-05 ⑥・Q-336）。
  useInertOutside(rootRef, form === 'dialog')

  // 画面ごと移ったら閉じる（返事を待つ間でも）。
  useCloseOnMove(() => onClose('move', focusInside(), !isArmed()))

  // 同じ画面の「もう 1 つ作りますか？」に、開いていることを伝える（入れ物を置いた画面だけ。lib/confirmGroup.ts）。
  const group = useConfirmGroup()
  const entryRef = useRef({ busy, onClose })
  useLayoutEffect(() => {
    entryRef.current = { busy, onClose }
  })
  useLayoutEffect(
    () => group?.join({ isBusy: () => entryRef.current.busy, close: () => entryRef.current.onClose('other', false, false) }),
    [group],
  )

  // 開いたら、フォーカスを問いの文（または「やめる」）へ。開いた時に 1 回だけなので、開いた時の値を覚えて使う。
  const initialFocusRef = useRef(initialFocus)
  useLayoutEffect(() => {
    if (initialFocusRef.current === 'cancel') {
      // 問いの文も一緒に見えるように、確かめの枠ごと見せる。
      focusAndReveal(cancelRef.current, rootRef.current)
    } else {
      focusAndReveal(questionRef.current, rootRef.current)
    }
  }, [])

  function close(reason: 'cancel' | 'escape') {
    if (busy) {
      // 返事を待っている間は、やめられない（もう送っている）。
      return
    }
    onClose(reason, focusInside(), !isArmed())
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (form === 'dialog' && event.key === 'Tab') {
      trapTab(event)
      return
    }
    if (event.key !== 'Escape' || isComposingKey(event)) {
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

  function pressAct(event: MouseEvent<HTMLElement>, act: () => void) {
    // 開いて 0.5 秒未満・返事を待つ間・押したすぐあと（2 回押し）は受けない。
    if (!isArmed() || busy || actedRef.current) {
      return
    }
    actedRef.current = true
    // すぐ失敗して閉じると（通信が切れている、など）、2 回目が、上がってきた部品に当たる。「やめる」と同じに捨てる。
    ignoreRepeatedPressAt(event)
    act()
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
      {leadAction !== undefined && (
        <button type="button" className="primary" aria-disabled={busy || !armed} onClick={(event) => pressAct(event, leadAction.onAct)}>
          {leadAction.label}
        </button>
      )}
      <button
        type="button"
        className={actKind}
        aria-describedby={actDescribedBy}
        aria-disabled={busy || !armed}
        onClick={(event) => pressAct(event, onAct)}
      >
        {busy && busyLabel !== undefined ? busyLabel : actLabel}
      </button>
      <button
        ref={cancelRef}
        type="button"
        className="secondary"
        aria-describedby={cancelDescribedBy}
        aria-disabled={busy}
        onClick={(event) => {
          if (!busy) {
            // 閉じると、下の部品が「やめる」のあった所へ上がってくる。すばやく 2 回押した 2 回目を、そこへ当てない
            // （ワークスペースを作る画面では「ログアウト」に当たり、確かめなしでログアウトした。L-105 のレビュー）。
            ignoreRepeatedPressAt(event)
          }
          close('cancel')
        }}
      >
        {cancelLabel}
      </button>
    </>
  )

  if (form === 'dialog') {
    return (
      // 窓は、列の外（body の直下）に描く（ModalLayer。列が隠れても、窓は見えたまま）。
      <ModalLayer>
        {/* 後ろの暗い幕。幕そのものを押したら「やめる」と同じ（中を押したときは閉じない）。返事を待つ間は閉じない。
        幕を押したときは、ブラウザの既定の動き（フォーカスを外して body に落とす）を止める。
        落ちると、Tab が後ろの画面へ出て、Esc も窓に届かなくなる（返事待ちで閉じないとき・閉じて戻すまでの間）。 */}
        <div
          ref={rootRef}
          className="dialog-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault()
              if (!busy) {
                // 幕を続けて 2 回押した 2 回目を、後ろの画面の部品に当てない（「やめる」と同じ）。
                ignoreRepeatedPressAt(e)
              }
              close('cancel')
            }
          }}
        >
          {/* tabIndex -1：窓の中の文字を押したとき、フォーカスを窓に残す（body に落とさない）。Tab の止まり場所にはしない。 */}
          <div
            className={className === undefined ? 'dialog' : `dialog ${className}`}
            role="alertdialog"
            tabIndex={-1}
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
      </ModalLayer>
    )
  }

  return (
    <div
      ref={rootRef}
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
