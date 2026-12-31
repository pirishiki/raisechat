import { useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { AwayNoticeContext } from './context.ts'
import { FailureText } from './FailureText.tsx'
import { useNoticeFocus } from './useNoticeFocus.ts'
import { useShownFailures } from './useShownFailure.ts'

// 頼んだことの失敗を、頼んだ場所の近くに出す並び（画面設計書 4.8「画面の中に出す失敗の文」・docs/matrix-failure-list.md の T7）。
// 見えている間だけ、その鍵を引き受ける。引き受け手のいない失敗は、枠（AwayNoticeFrame）が出す。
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
  const store = useContext(AwayNoticeContext)
  // match は、描くたびに新しい配列でもよい（中身の文字で見分ける。鍵に改行は入らない）。
  const matchText = typeof match === 'string' ? match : match.join('\n')
  const patterns = useMemo(() => matchText.split('\n'), [matchText])
  const failures = useShownFailures(store, patterns)
  // 描く前（useLayoutEffect）に引き受けるので、枠と場所の両方に出る瞬間・どちらにもない瞬間は、人には見えない。
  useLayoutEffect(() => (visible ? store?.claim(patterns) : undefined), [store, patterns, visible])

  const boxRef = useRef<HTMLDivElement>(null)
  const { insideRef, onInside, onPress, onBlur } = useNoticeFocus(boxRef, (notice) => {
    if (store?.has(notice.id) === true) {
      // 文は残っている＝この場所が隠れた。文と一緒に枠へ移る（表 6 の C3）。
      store.noteStray()
    } else {
      focusAfter(notice.op.key)
    }
  })
  // この部品ごと消えた。場所がなくなる時の今の決まり（窓なら開いたボタンへ戻す）が先で、まだどこにもない時だけ、枠が見出しへ移す。
  useLayoutEffect(
    () => () => {
      if (insideRef.current !== null) {
        store?.noteStray()
      }
    },
    [insideRef, store],
  )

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
