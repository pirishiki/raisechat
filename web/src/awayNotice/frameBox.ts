// 知らせの枠（AwayNoticeFrame）が、いま画面のどこにあるか（L-203 の K17）。
// 会話の列が「一番新しいメッセージが枠に隠れているか」を、既読を決めるその瞬間に測るために使う。
// lib/cover.ts（窓・絵文字の部品など）の数には足さない：あちらは「開いていれば、どこでも見ていない」なので、
// 上の端に出るだけの枠を数えると、隠れていないメッセージまで、いつまでも既読にならない。

export type Box = { top: number; bottom: number; left: number; right: number }

let frame: HTMLElement | null = null
let last: Box | null = null
const listeners = new Set<(before: Box | null) => void>()

// いまの枠の場所。枠が出ていなければ null。
export const frameBox = (): Box | null => (frame?.isConnected === true ? frame.getBoundingClientRect() : null)

// 枠が出た・消えた・場所や高さが変わったかもしれない（枠の側が呼ぶ）。本当に変わった時だけ、変わる前の場所を付けて知らせる。
export function noteFrameBox(el: HTMLElement | null): void {
  frame = el
  const before = last
  const now = frameBox()
  last = now === null ? null : { top: now.top, bottom: now.bottom, left: now.left, right: now.right }
  const same = before === null || last === null ? before === last : before.top === last.top && before.bottom === last.bottom && before.left === last.left && before.right === last.right
  if (!same) {
    for (const tell of listeners) {
      tell(before)
    }
  }
}

export function subscribeFrameBox(tell: (before: Box | null) => void): () => void {
  listeners.add(tell)
  return () => void listeners.delete(tell)
}
