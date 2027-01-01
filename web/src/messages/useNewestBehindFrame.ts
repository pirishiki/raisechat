import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { frameBox, subscribeFrameBox, type Box } from '../awayNotice/frameBox.ts'
import { UNCOVER_MS } from '../lib/cover.ts'

// 一番新しいメッセージ（描いてある本物の行の最後。送っている途中の薄い行は数えない）の見えている所に、枠が 1px でも重なっているか。
// 会話の枠の外へ送られて見えていない分は除く（上の見出しの裏に回った長いメッセージを「枠に隠れた」と数えないため）。
function newestBehind(list: HTMLElement | null, cover: Box | null): boolean {
  const newest = cover === null ? undefined : [...(list?.querySelectorAll('[data-msg-id]') ?? [])].at(-1)
  if (list === null || cover === null || newest === undefined) {
    return false
  }
  const row = newest.getBoundingClientRect()
  const pane = list.getBoundingClientRect()
  const high = Math.min(row.bottom, pane.bottom, cover.bottom) - Math.max(row.top, pane.top, cover.top)
  const wide = Math.min(row.right, pane.right, cover.right) - Math.max(row.left, pane.left, cover.left)
  return high >= 1 && wide >= 1
}

// 知らせの枠と既読（機能定義書 F-41。Q-940・Q-1031。L-203 の K17）。返す関数は「枠のせいで、一番新しいメッセージをまだ見ていないか」。
//   - 隠れているかは、聞かれたその時に測る。印を付けておく形だと、枠が出たのと新着が描かれたのが前後した時に、測る前に既読になる（G1）。
//   - 枠が消えた・縮んだ・動いて見えるようになった時は、UNCOVER_MS 待ってから確かめ直す（窓などを閉じた時と同じ。Q-707）。
//     待つ間に会話を移れば、この部品ごと消えて既読にしない（G2）。待つ間にまた隠れたら、待ちを取り消す（G4）。
export function useNewestBehindFrame(listRef: RefObject<HTMLElement | null>, enabled: boolean, onChange: () => void): () => boolean {
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useLayoutEffect(() => {
    if (!enabled) {
      return
    }
    const stop = () => {
      clearTimeout(timerRef.current)
      timerRef.current = undefined
    }
    const off = subscribeFrameBox((before) => {
      if (newestBehind(listRef.current, frameBox())) {
        stop()
        onChange()
      } else if (newestBehind(listRef.current, before)) {
        // 前の待ちの途中でも、今見えたところから数え直す。
        stop()
        timerRef.current = setTimeout(() => {
          timerRef.current = undefined
          onChange()
        }, UNCOVER_MS)
      }
    })
    return () => {
      off()
      stop()
    }
  }, [listRef, enabled, onChange])
  return useCallback(() => timerRef.current !== undefined || newestBehind(listRef.current, frameBox()), [listRef])
}
