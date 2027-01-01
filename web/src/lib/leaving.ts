import { useSyncExternalStore } from 'react'
import { generation, logoutCount } from './tabGuard.ts'

// 「チャンネルから抜ける」の返事を待っている会話の覚え（機能定義書の A-06・Q-1033・Q-1069）。人と会話ごと。
//
// 見出しの中で覚えないのは、返事を待つ間に別の会話へ移って戻ると、見出しが作り直されて、待っていることを忘れるため
// （「…」の中がまた押せて、2 回送れる）。編集の保存（messages/editSaves.ts）と同じく、ページの中に 1 つだけ覚える。
// 読み込み直すと空になる（そのときは、もう誰も返事を待っていない）。

const waiting = new Set<string>()
const listeners = new Set<() => void>()

// ログアウトして入り直したあとは、前の分は数えない（editSaves.ts と同じ印）。
const keyOf = (userId: number, conversationId: number) => `${userId}:${generation(userId)}:${logoutCount(userId)}:${conversationId}`

function tell(): void {
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function isLeaving(userId: number, conversationId: number): boolean {
  return waiting.has(keyOf(userId, conversationId))
}

// 頼む前に呼ぶ。返る関数は「返事が来た」（何回呼んでも 1 回分）。
export function beginLeaving(userId: number, conversationId: number): () => void {
  const key = keyOf(userId, conversationId)
  waiting.add(key)
  tell()
  return () => {
    if (waiting.delete(key)) {
      tell()
    }
  }
}

// その会話の返事を待っているか。変わったら描き直す。
export function useLeaving(userId: number, conversationId: number): boolean {
  return useSyncExternalStore(subscribe, () => isLeaving(userId, conversationId))
}

// テストが、前のテストの覚えを持ちこさないために使う。
export function resetLeaving(): void {
  waiting.clear()
}
