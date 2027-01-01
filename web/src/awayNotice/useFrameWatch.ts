import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

// 知らせの枠の場所が変わったかもしれない時に、check を呼ぶ（L-203 の K14・K18）。
//   moved が true：アプリか画面の都合で変わった（描き直した・接続の帯が出入りした・幅や向きやキーボードで大きさが変わった・窓が閉じた）。
//   moved が false：人が枠の中を送った・拡大した画面をずらした。場所を覚え直すだけで、「動いた知らせ」とは扱わない。
// 接続の帯は別の部品なので、枠は描き直されない。帯の分だけ画面の中身の高さが変わるので、並びの大きさを見張って気づく。
export function useFrameWatch(frameRef: RefObject<HTMLElement | null>, shown: boolean, check: (moved: boolean) => void): void {
  const latest = useRef(check)
  useLayoutEffect(() => {
    latest.current = check
    check(true)
  })
  useEffect(() => {
    const frame = frameRef.current
    if (!shown || frame === null) {
      return
    }
    const moved = () => latest.current(true)
    const slid = () => latest.current(false)
    const viewport = window.visualViewport
    window.addEventListener('resize', moved)
    viewport?.addEventListener('resize', moved)
    viewport?.addEventListener('scroll', slid)
    frame.addEventListener('scroll', slid)
    // テストの環境（jsdom）には ResizeObserver がない。
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(moved)
    for (const el of [frame, ...(frame.parentElement?.parentElement?.children ?? [])]) {
      sizes?.observe(el)
    }
    // 窓を開け閉めすると、枠をふくむ後ろの画面に inert が付く・外れる（lib/useInertOutside.ts）。
    const inert = new MutationObserver(moved)
    inert.observe(document.documentElement, { attributes: true, attributeFilter: ['inert'], subtree: true })
    return () => {
      window.removeEventListener('resize', moved)
      viewport?.removeEventListener('resize', moved)
      viewport?.removeEventListener('scroll', slid)
      frame.removeEventListener('scroll', slid)
      sizes?.disconnect()
      inert.disconnect()
    }
  }, [frameRef, shown])
}
