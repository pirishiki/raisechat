import type { UnreadState } from '../unread/context.ts'
import { workspaceSummary } from '../unread/context.ts'

// 開いていないワークスペースの未読の印（F-41「ワークスペースの印」・F-42「印とタイトル」）。
// ワークスペースの列の印と、スマホの幅のワークスペースの一覧（画面設計書 4.3）の両方が、この 1 つの決まりを使う。
// 開いているワークスペースには出さない（一覧の列で分かる）。未読をまだ読めていないときも出さない。
export function otherWorkspaceSummary(
  workspaceId: number,
  currentId: number,
  unreadState: UnreadState,
): { unread: boolean; badgeCount: number } {
  if (workspaceId === currentId || unreadState.status !== 'ready') {
    return { unread: false, badgeCount: 0 }
  }
  return workspaceSummary(unreadState.byWorkspace.get(workspaceId))
}

// 名前のあとに足す読み上げの文（設計書の文と一字一句そろえる）。数字は DM の未読とチャンネルのメンションの合計。
export function summarySuffix(summary: { unread: boolean; badgeCount: number }): string {
  if (summary.badgeCount >= 100) {
    return '（DM の未読とメンション 99 件以上）'
  }
  if (summary.badgeCount > 0) {
    return `（DM の未読とメンション ${summary.badgeCount} 件）`
  }
  return summary.unread ? '（未読あり）' : ''
}
