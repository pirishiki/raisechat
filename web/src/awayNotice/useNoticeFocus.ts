import { useCallback, useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'
import type { Notice } from './store.ts'

// フォーカスが「どこにもない」か（body・画面から外れた物・隠れた列の中。docs/matrix-failure-list.md の「言葉」）。
export function focusIsNowhere(): boolean {
  const active = document.activeElement
  return active === null || active === document.body || !active.isConnected || active.closest('[hidden]') !== null
}

// 赤い文の「閉じる」にフォーカスがある間に、その文が消えた時の見張り。枠と、画面の中の並びが使う（T10・表 6）。
// 書き直したあとに見て、行き場がなくなっていた時だけ onLost を呼ぶ（人がほかへ移っていたら、取り上げない）。
export function useNoticeFocus(boxRef: RefObject<HTMLElement | null>, onLost: (notice: Notice) => void) {
  // フォーカスが中にある文。書き直しでボタンが消えた時は「外れた」が届かないので、中にあったことが残る。
  const insideRef = useRef<Notice | null>(null)
  // 「閉じる」を押した文。Safari の中身（WebKit）は、押してもボタンにフォーカスを入れず、どこにもなくするので、別に覚える。
  const pressedRef = useRef<Notice | null>(null)
  useLayoutEffect(() => {
    const notice = pressedRef.current ?? insideRef.current
    if (notice === null) {
      return
    }
    pressedRef.current = null
    const lost = focusIsNowhere()
    if (!lost && boxRef.current?.contains(document.activeElement) === true) {
      return
    }
    insideRef.current = null
    if (lost) {
      onLost(notice)
    }
  })
  return {
    insideRef,
    onInside: useCallback((notice: Notice) => void (insideRef.current = notice), []),
    onPress: useCallback((notice: Notice) => void (pressedRef.current = notice), []),
    onBlur: useCallback((event: FocusEvent<HTMLElement>) => {
      // 箱の外へ移った時だけ忘れる。別のタブ・ウィンドウへ移っただけなら、この画面のフォーカスは中に残っている。
      const next = event.relatedTarget ?? document.activeElement
      if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
        insideRef.current = null
      }
    }, []),
  }
}
