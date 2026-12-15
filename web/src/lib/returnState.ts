// ログインが切れてログインの画面へ移るときに、元の場所の印（location.state）を覚えておき、
// ログインし直して同じ場所へ戻るときに付け直す（要件定義書 Q-299）。
// 戻り先は URL（?next=）でしか渡らないので、印（「一覧から来た」「スレッドで足した 1 件」など）が消えると、
// スマホの幅の「←」が置き換えになり、履歴に一覧が 2 つ並んで、次のブラウザの「戻る」が何も変えない。
//
// 名前は「raisechat:return-state:人の番号」（tabMemory.ts の USER_KEY_KINDS に入れてあり、ログアウトで消える）。
// 中身は { path：戻り先の場所, state：印 }。戻り先が違う場所なら使わない（古い印を、別の場所に付けない）。

import { isClosed, noteWritten } from './tabGuard.ts'

const keyOf = (userId: number) => `raisechat:return-state:${userId}`

// 覚える。自分でログアウトした人の分は書かない（isClosed）。書けなくても、印なしで戻るだけ。
export function saveReturnState(userId: number, path: string, state: unknown): void {
  if (isClosed(userId)) {
    return
  }
  // 印がない場所なら、覚えることもない（前に覚えた古い分は消しておく）。
  if (state === null || state === undefined) {
    forgetReturnState(userId)
    return
  }
  try {
    window.sessionStorage.setItem(keyOf(userId), JSON.stringify({ path, state }))
    // 書いたときのログアウトの回数を覚える（Q-73）。
    noteWritten(userId, keyOf(userId))
  } catch {
    // 書けなかった（容量・中身が JSON にできない）。印なしで戻る。
  }
}

// 戻り先 path の印を読む（消さない。消すのは、付け直したあとの forgetReturnState）。
// 覚えていない・壊れている・場所が違うときは null。
export function readReturnState(userId: number, path: string): unknown {
  let raw: string | null
  try {
    raw = window.sessionStorage.getItem(keyOf(userId))
  } catch {
    return null
  }
  if (raw === null) {
    return null
  }
  try {
    const data = JSON.parse(raw) as unknown
    if (typeof data !== 'object' || data === null) {
      return null
    }
    const { path: saved, state } = data as { path?: unknown; state?: unknown }
    if (saved !== path || typeof state !== 'object' || state === null) {
      return null
    }
    return state
  } catch {
    return null
  }
}

export function forgetReturnState(userId: number): void {
  try {
    window.sessionStorage.removeItem(keyOf(userId))
  } catch {
    // 消せなくても、場所が違えば使わないので、別の場所に付くことはない。
  }
}
