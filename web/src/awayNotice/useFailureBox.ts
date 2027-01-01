import { useContext, useLayoutEffect, useMemo, useRef } from 'react'
import { AwayNoticeContext } from './context.ts'
import { useNoticeFocus } from './useNoticeFocus.ts'
import { useShownFailures } from './useShownFailure.ts'

// 頼んだことの失敗を、画面の中・窓の中に出す場所の、共通の中身（FailureList・FailureTray が使う。画面設計書 4.8 の T7）。
// 見えている間だけ、その鍵を引き受ける。引き受け手のいない失敗は、枠（AwayNoticeFrame）が出す。
export function useFailureBox(match: string | readonly string[], visible: boolean, focusAfter: (key: string) => void) {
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
  return { store, failures, boxRef, onInside, onPress, onBlur }
}
