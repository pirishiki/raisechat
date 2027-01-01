import { useCallback, useLayoutEffect, useState, type RefObject } from 'react'

// 窓の中の、縦に送れる箱（一覧・下の知らせの置き場）に付ける物（L-203 の K16）。
// 中身が箱からあふれて送れる間だけ、Tab の止まり場所にして名前を付ける（送れないのに止まる場所を作らない）。
// あふれていない間も tabindex は外さず -1 にする：箱にフォーカスがあるまま中身が減った時、外すとフォーカスがどこにもなくなるため。
export function useScrollStop(ref: RefObject<HTMLElement | null>, name: string): { tabIndex: number; role?: 'region'; 'aria-label'?: string } {
  const [overflows, setOverflows] = useState(false)
  const measure = useCallback(() => {
    const el = ref.current
    if (el !== null) {
      setOverflows(el.scrollHeight > el.clientHeight + 1)
    }
  }, [ref])
  // 描き直しのたびに見る（行が増えた・文が足された）。付く物は高さを変えないので、2 回目は同じ値になり、描き直しは続かない。
  useLayoutEffect(() => {
    measure()
  })
  // 箱の大きさだけが変わった時（向き・文字の大きさ・キーボード・ほかの所が広がった）。テストの環境には ResizeObserver がない。
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null || typeof ResizeObserver === 'undefined') {
      return
    }
    const sizes = new ResizeObserver(measure)
    sizes.observe(el)
    return () => sizes.disconnect()
  }, [ref, measure])
  return overflows ? { tabIndex: 0, role: 'region', 'aria-label': name } : { tabIndex: -1 }
}
