import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useArmed } from '../lib/useArmed.ts'

// 「新しいメッセージ ↓」の知らせ（L-69・L-109）。枠の下の右の端に、丸「↓」を重ねて浮かべる。
// 丸は「出て 0.5 秒 → ふつう → 押して 0.5 秒」の順に進む：
//   出て 0.5 秒：薄くし、押しは丸の下にある物へ届ける（押す直前に丸が出たときの押しまちがいを防ぐ。Q-620）
//   ふつう：押すと一番下へ行く
//   押して 0.5 秒：薄い丸を残し、押しを受けて何もしない（続けて 2 回押したときに、2 回目が下のリンクを開かないように）
// 画面から外れて出直したら、また「出て 0.5 秒」から始める（部品を作り直すので、useArmed が数え直す）。
export function NewNotice({
  shown,
  fits,
  stopped,
  buttonRef,
  onPress,
  onWheel,
}: {
  // 知らせを出すか。
  shown: boolean
  // 枠に、丸が入る高さがあるか（NOTICE_MIN_FRAME）。押したあとの薄い丸も、入らない間は出さない。
  fits: boolean
  // 押した新しい分を、押したあとに動かしたのでやめた（Q-487）。
  stopped: boolean
  // 丸が消えるときのフォーカスの行き先を決める見張り。
  buttonRef: (node: HTMLElement | null) => void
  onPress: () => void
  // 丸の上で回したホイール。丸は枠の外の部品なので、枠を動かすのは呼び出し側。
  onWheel: (e: WheelEvent) => void
}) {
  // 押したばかり（薄い丸を残している間）か。この間に新しい知らせが要るときは、終わってから出す。
  const [pressed, setPressed] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const onWheelRef = useRef(onWheel)
  useLayoutEffect(() => {
    onWheelRef.current = onWheel
  })
  useEffect(() => {
    const wrap = wrapRef.current
    if (wrap === null) {
      return
    }
    // React の onWheel は、ブラウザの動きを止められない（passive）ので、要素に直接付ける。
    const listener = (e: WheelEvent) => onWheelRef.current(e)
    wrap.addEventListener('wheel', listener, { passive: false })
    return () => wrap.removeEventListener('wheel', listener)
  }, [])
  return (
    // 枠のすぐあと（入力欄の前）に置く、高さ 0 の入れ物。会話の並びの大きさを変えない。
    <div className="msg-new-wrap" ref={wrapRef}>
      {/* 読み上げの場所（role="status"）は文より先に置き、中身の文だけを出し入れする（出た時に 1 回読む）。 */}
      <p role="status" className="visually-hidden">
        {shown ? '新しいメッセージがあります。' : ''}
        {stopped ? '読み込みをやめました。もう一度押せます' : ''}
      </p>
      {pressed ? (
        <PressedDot fits={fits} onEnd={() => setPressed(false)} />
      ) : (
        shown && (
          <Dot
            buttonRef={buttonRef}
            onPress={() => {
              setPressed(true)
              onPress()
            }}
          />
        )
      )}
    </div>
  )
}

// 押せる丸。出て 0.5 秒の間の素通しは、CSS（.msg-new-fresh の pointer-events: none）で行う。
// キー（Enter・Space）は、丸へ移ってから押すので押しまちがいにならない。はじめから効く。
function Dot({ buttonRef, onPress }: { buttonRef: (node: HTMLElement | null) => void; onPress: () => void }) {
  const { armed } = useArmed()
  return (
    <button
      type="button"
      className={`msg-new-notice${armed ? '' : ' msg-new-fresh'}`}
      ref={buttonRef}
      onClick={onPress}
    >
      {/* 見た目は矢印だけ。言葉は、読み上げの名前のために置いておく。 */}
      <span className="visually-hidden">新しいメッセージ ↓</span>
      <DownArrow />
    </button>
  )
}

// 押したあとに 0.5 秒だけ残す、薄い丸。押せる部品ではない（読み上げにも、Tab の順番にも入れない）。
function PressedDot({ fits, onEnd }: { fits: boolean; onEnd: () => void }) {
  const { armed } = useArmed()
  const onEndRef = useRef(onEnd)
  useLayoutEffect(() => {
    onEndRef.current = onEnd
  })
  useEffect(() => {
    if (armed) {
      onEndRef.current()
    }
  }, [armed])
  // 見せない間も、0.5 秒は数え続ける（部品は残す）。
  if (!fits) {
    return null
  }
  return (
    <span
      aria-hidden="true"
      className="msg-new-notice msg-new-pressed"
      // 押しても、今のフォーカス（枠へ移してある）を外さない。
      onMouseDown={(e) => e.preventDefault()}
    >
      <DownArrow />
    </span>
  )
}

// 丸の中の「↓」。文字にせず線で描く（読み上げの名前に、矢印が 2 つ入らないように）。
function DownArrow() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M6 13l6 6 6-6" />
    </svg>
  )
}
