// 「ワークスペースを作る」画面の、作りかけ（入れた名前）を、タブの中に覚える。送信の合言葉は createKeys.ts。
//
// なぜ覚えるか：ログインが切れてログインの画面に移ったあと・ほかの画面へ離れて戻ったとき・読み込み直したときに、
// 名前を残すため（機能定義書の F-21）。
//
// 覚える場所は sessionStorage（このタブだけ・タブを閉じると消える）。人ごとに名前を分け、別の人には出さない。
// 書けないときは、このページを開いている間だけ覚える（tabStore.ts）。

import { useMemo } from 'react'
import { removeTab, useTabValue, writeTab } from './tabStore.ts'

export function draftName(userId: number): string {
  return `raisechat:new-workspace-draft:${userId}`
}

// サーバーが受け付ける合言葉の形。
export const CLIENT_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/

// 覚えてある名前（入れたまま）を、画面にそのまま映す（画面は写しを持たない。Q-547）。
export function useDraft(userId: number): string {
  const raw = useTabValue(draftName(userId))
  return useMemo(() => parseDraft(raw), [raw])
}

function parseDraft(raw: string | null): string {
  try {
    const data: unknown = JSON.parse(raw ?? 'null')
    const name = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).name : ''
    return typeof name === 'string' ? name : ''
  } catch {
    return ''
  }
}

// 名前を覚える。書けないときの控えと知らせは、tabStore.ts が受け持つ。
export function writeDraft(userId: number, name: string): void {
  writeTab(userId, draftName(userId), JSON.stringify({ name }))
}

// 作れた：名前を空にする（応答を待つ間は打てないので、覚えてある名前は、送ったもの）。
export function clearDraft(userId: number): void {
  removeTab(draftName(userId))
}

// 合言葉を引くときの名前の形。サーバーと同じように、前後の空白を取り、文字の形をそろえてから比べる
// （「 開発 」と「開発」を、別の送信にしないため）。
//
// 空白の取り方は、サーバー（Go の strings.TrimSpace）と同じ文字の集まり（Unicode の White_Space）にする。
// JavaScript の trim() は、集まりが少し違う（「次の行」U+0085 を取らず、「幅のない空白」U+FEFF を取る）。
// 違うままだと、サーバーには同じ名前なのに、画面が別の送信と見て別の合言葉を付け、2 つできることがある。
// 同じ決まりを、サーバー側は names_test.go、こちらは newWorkspaceDraft.test.ts で、同じ文字で確かめている。
export function draftKeyName(name: string): string {
  return name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '').normalize('NFC')
}

// 新しい合言葉を作る。当てられない乱数で、サーバーの受け付ける形（英数字と - で 36 文字か 32 文字）。
export function newClientKey(): string {
  // randomUUID は、HTTPS か localhost でだけ使える。使えない場所では、乱数から自分で作る。
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
