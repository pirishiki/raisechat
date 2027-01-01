import { useLayoutEffect, useSyncExternalStore } from 'react'

// 会話の上に重なるもの（後ろを暗くした窓・絵文字を選ぶ部品・名前の札・メンションの候補・全画面の動画）が、今開いているか。
// 開いている間は、会話を「見ていない」とみなす（F-41「既読になるとき」。Q-701〜Q-704）。
// 数えるのは、開いたものが自分で届けるこの 1 か所だけ。窓は lib/useInertOutside.ts がまとめて届ける。
//
// 2 つ重なって片方だけ閉じても「まだ重なっている」と分かるよう、数で持つ。
// 閉じた理由は見ない（押した・ほかの人が消した・会話が消えた、のどれでも、部品が画面から消えたら減る）。
let covers = 0
// 重なるものを閉じてから、会話が見え続けて「見ている」とみなすまでの長さ（Q-707）。
export const UNCOVER_MS = 1000
const listeners = new Set<() => void>()

function change(by: 1 | -1): void {
  covers += by
  for (const tell of listeners) {
    tell()
  }
}

// 重なるものが開いた。返る関数で、閉じたと届ける（2 回呼んでも 1 回だけ数える）。
export function addCover(): () => void {
  change(1)
  let open = true
  return () => {
    if (open) {
      open = false
      change(-1)
    }
  }
}

export function isCovered(): boolean {
  return covers > 0
}

function subscribe(tell: () => void): () => void {
  listeners.add(tell)
  return () => listeners.delete(tell)
}

// 重なるものが開いているか。変わったら描き直す。
export function useCovered(): boolean {
  return useSyncExternalStore(subscribe, isCovered)
}

// 後ろを止めない部品（絵文字を選ぶ部品・名前の札・メンションの候補）が、描かれている間だけ届ける。
// 出たり消えたりする物を中に持つ部品は、出ているか（open）を渡す。
export function useCover(open = true): void {
  useLayoutEffect(() => (open ? addCover() : undefined), [open])
}

// 動画の ref に渡す。その動画が全画面の間だけ届ける（Q-704）。返る関数は、動画が画面から消えた時に React が呼ぶ。
// iPhone の Safari は、動画だけの全画面を使い、document には何も知らせない。動画に出る webkitbeginfullscreen・webkitendfullscreen で知る。
export function coverWhileFullscreen(video: HTMLVideoElement): () => void {
  let uncover: (() => void) | null = null
  // 2 つの合図は別々に覚える（片方の「終わった」で、もう片方の全画面を終わりにしない）。
  let byDocument = false
  let byVideo = false
  const update = () => {
    const full = byDocument || byVideo
    if (full && uncover === null) {
      uncover = addCover()
    } else if (!full && uncover !== null) {
      uncover()
      uncover = null
    }
  }
  const onChange = () => {
    byDocument = document.fullscreenElement === video
    update()
  }
  const onBegin = () => {
    byVideo = true
    update()
  }
  const onEnd = () => {
    byVideo = false
    update()
  }
  document.addEventListener('fullscreenchange', onChange)
  video.addEventListener('webkitbeginfullscreen', onBegin)
  video.addEventListener('webkitendfullscreen', onEnd)
  return () => {
    document.removeEventListener('fullscreenchange', onChange)
    video.removeEventListener('webkitbeginfullscreen', onBegin)
    video.removeEventListener('webkitendfullscreen', onEnd)
    // 全画面のまま、メッセージが消された・ほかの会話へ移った。
    byDocument = false
    byVideo = false
    update()
  }
}

// テストの間で、数を持ちこさない（test/setup.ts の afterEach）。
export function forgetCoversForTest(): void {
  covers = 0
}
