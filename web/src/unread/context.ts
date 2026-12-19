import { createContext, useContext } from 'react'
import type { UnreadConversation } from '../api/unread.ts'

// 未読（F-41）の状態。
//   loading：まだ 1 回も読めていない（印を何も出さない）
//   ready：読めた。byWorkspace は、ワークスペースの番号 → （会話の番号 → 未読）。未読のない会話は入らない
// 読めなかったときは、前に読めた中身を出し続ける（1 回も読めていなければ loading のまま、何も出さない）。
export type UnreadState =
  | { status: 'loading' }
  | { status: 'ready'; byWorkspace: ReadonlyMap<number, ReadonlyMap<number, UnreadConversation>> }

export type UnreadContextValue = {
  state: UnreadState
  // 会話を、通し番号 seq まで既読にする（Q-153・Q-156）。画面の太字・数字は、すぐ消す。
  // 同じ番号を何度呼んでもよい（送るのは、まだ送っていない大きい番号のときだけ）。
  markRead: (workspaceId: number, conversationId: number, seq: number) => void
  // 送れなかった既読を、もう一度送ってよくなるたびに進む数。会話の列は、これが変わったら「既読になるとき」を確かめ直す。
  retryTick: number
}

// UnreadProvider の外で使ったときの値（部品を 1 つだけ出すテストなど）。印は出さず、既読も送らない。
const NO_UNREAD: UnreadContextValue = {
  state: { status: 'loading' },
  markRead: () => {},
  retryTick: 0,
}

export const UnreadContext = createContext<UnreadContextValue>(NO_UNREAD)

export function useUnread(): UnreadContextValue {
  return useContext(UnreadContext)
}

// 読めなかったとき・既読を送れなかったときに、もう一度するまでに待つ長さ。失敗が続くたびに、次の段へ進む（F-41「数え方」）。
export const UNREAD_RETRY_STEPS_MS = [2000, 4000, 8000, 16000, 30000]

// 大ぜいに同時に届く知らせで読み直すとき、ずらす幅（F-41「読み直しをずらす」。Q-393）。長さは 0〜199ms の整数。
export const UNREAD_JITTER_MS = 200

// テストだけが差しかえる、ずらす長さを返す関数（Q-422）。null なら本物の乱数。
// Math.random そのものは差しかえない（つなぎ直しの待ちも Math.random を使うため）。
let jitterForTest: (() => number) | null = null

export function setUnreadJitterForTest(fn: (() => number) | null): void {
  // テストの外（本番の画面）では効かない（useArmed の setArmMsForTest と同じ）。
  if (import.meta.env.MODE !== 'test') {
    return
  }
  jitterForTest = fn
}

// ずらす長さ（ms）。0〜199 の整数に丸める：0 未満・NaN・-Infinity は 0、200 以上・Infinity は 199、端数は切り捨て。
export function unreadJitterMs(): number {
  const raw = jitterForTest !== null ? jitterForTest() : Math.random() * UNREAD_JITTER_MS
  if (!(raw > 0)) {
    return 0
  }
  if (raw >= UNREAD_JITTER_MS) {
    return UNREAD_JITTER_MS - 1
  }
  return Math.floor(raw)
}

// タブのタイトルの、数を付けないときの形（index.html の <title> と同じ）。
export const BASE_TITLE = 'RaiseChat'

// 印・タブのタイトルに出す数の形（100 以上は「99+」。Q-158）。
export function countLabel(count: number): string {
  return count >= 100 ? '99+' : String(count)
}

// ワークスペース 1 つの未読のまとめ：未読があるか・印の数字（DM の未読の数とメンションの数の合計。F-42「印とタイトル」）。
// メンションだけがある（未読のない）チャンネル・DM も、印の数字に入れる（Q-167・Q-176。DM のメンションの数は、
// 未読に入らない分だけなので、DM の未読の数と二重にならない）。
export function workspaceSummary(
  conversations: ReadonlyMap<number, UnreadConversation> | undefined,
): { unread: boolean; badgeCount: number } {
  let badgeCount = 0
  let unread = false
  for (const c of conversations?.values() ?? []) {
    if (c.count > 0) {
      unread = true
      if (c.isDm) {
        badgeCount += c.count
      }
    }
    badgeCount += c.mentionCount
  }
  return { unread, badgeCount }
}
