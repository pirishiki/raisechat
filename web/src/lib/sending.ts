import { useSyncExternalStore } from 'react'

// 「作る」のサーバーの応答を待っている間の覚え（機能定義書の F-21「応答を待つ間」・Q-547）。
//
// なぜ、画面の部品の中で覚えないか：応答を待つ間に離れて戻ると、部品は作り直され、「送っている最中」を知らない。
// すると、もう一度押せて、応答の届く順番しだいで、合言葉が消えて 2 つできる。
// ページの中に 1 つだけ覚えれば、戻った画面も「作っています…」のまま、打てず、押せない（編集の保存＝editSaves.ts と同じ考え）。
// 読み込み直すと空になる（そのときは、もう誰も応答を待っていない）。

const sending = new Set<string>()
const listeners = new Set<() => void>()

// ログアウトして入り直しても、同じ人なら待ち続ける（Q-549）。書きかけと合言葉はログアウトで消えているので、
// ここで待つのをやめると、同じ名前で押し直したときに 2 つできる。
function keyOf(userId: number, what: string): string {
  return `${userId}:${what}`
}

function notify(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

export function isSending(userId: number, what: string): boolean {
  return sending.has(keyOf(userId, what))
}

// 送り始める。返り値の関数は「応答が届いた」。覚えを片づけたあとに呼ぶ（2 回呼んでもよい）。
export function beginSending(userId: number, what: string): () => void {
  const key = keyOf(userId, what)
  sending.add(key)
  notify()
  return () => {
    if (sending.delete(key)) {
      notify()
    }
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
