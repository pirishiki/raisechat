import { FailureText } from './FailureText.tsx'
import { useFailureBox } from './useFailureBox.ts'

// 頼んだことの失敗を、頼んだ場所の近くに出す並び（画面設計書 4.8「画面の中に出す失敗の文」・docs/matrix-failure-list.md の T7）。
// 窓の中では、これではなく、下の決まった置き場（FailureTray）を使う。
//
// 高さの上限・位置は、ここに書かない（使う側の外の箱の CSS で決める）。失敗が 0 なら、何も描かない（余白も出ない）。
// 失敗が 0 の間も、この部品は画面に置いたままにする：最後の文が消えた時の、フォーカスの行き先のため。
export function FailureList({
  match,
  visible = true,
  focusAfter,
  className,
}: {
  // どの鍵を描くか（「:」で終わる物は、それで始まる鍵の全部。store.ts の matches）。
  match: string | readonly string[]
  // 入っている列が、見えているか（列の hidden と同じ条件を渡す。窓の後ろで押せないだけの時は true。T13）。
  visible?: boolean
  // 文が消えて（「閉じる」・できた）、フォーカスの行き場がなくなった時に、移す（決 3）。key は、消えた失敗の鍵。
  focusAfter: (key: string) => void
  className?: string
}) {
  const { store, failures, boxRef, onInside, onPress, onBlur } = useFailureBox(match, visible, focusAfter)
  if (!visible || failures.length === 0) {
    return null
  }
  return (
    <div ref={boxRef} className={className === undefined ? 'failure-list' : `failure-list ${className}`} onBlur={onBlur}>
      {failures.map((notice) => (
        <FailureText
          key={notice.id}
          notice={notice}
          onInside={onInside}
          onClose={() => {
            onPress(notice)
            store?.close(notice.id)
          }}
        />
      ))}
    </div>
  )
}
