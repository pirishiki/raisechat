import { useSyncExternalStore } from 'react'
import { wipeStamp } from './tabGuard.ts'

// 「作る」のサーバーの応答を待っている間の覚え（機能定義書の F-21「応答を待つ間」・Q-547）。
//
// なぜ、画面の部品の中で覚えないか：応答を待つ間に離れて戻ると、部品は作り直され、「送っている最中」を知らない。
// すると、もう一度押せて、応答の届く順番しだいで、合言葉が消えて 2 つできる。
// ページの中に 1 つだけ覚えれば、戻った画面も「作っています…」のまま、打てず、押せない（編集の保存＝editSaves.ts と同じ考え）。
// 読み込み直すと空になる（そのときは、もう誰も応答を待っていない）。

const sending = new Set<string>()
const listeners = new Set<() => void>()

// 鍵に「その人の分を消した回数」を入れる。ログアウトして入り直したら、前の送信は、もう「送っている最中」に数えない。
function keyOf(userId: number, what: string): string {
  return `${userId}:${wipeStamp(userId)}:${what}`
}

function notify(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

export function isSending(userId: number, what: string): boolean {
  return sending.has(keyOf(userId, what))
}

// 送り始める。stillSame は「始めたときから、その人の分を消していないか」（消していたら、覚えに触らない）。
// finish は「応答が届いた」。覚えを片づけたあとに呼ぶ（2 回呼んでもよい）。
export function beginSending(userId: number, what: string): { stillSame: () => boolean; finish: () => void } {
  const stamp = wipeStamp(userId)
  const key = keyOf(userId, what)
  sending.add(key)
  notify()
  return {
    stillSame: () => wipeStamp(userId) === stamp,
    finish: () => {
      if (sending.delete(key)) {
        notify()
      }
    },
  }
}

export function useSending(userId: number, what: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => isSending(userId, what),
  )
}

// テストが、前のテストの覚えを持ちこさない・ページの読み込み直しをまねるために使う。
export function resetSending(): void {
  sending.clear()
}
