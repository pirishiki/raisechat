import { currentPath } from './currentPath.ts'
import { isClosed, noteWritten } from './tabGuard.ts'

// 設定の画面（S-07）の「オーナーではなくなった」の印（Q-312。機能定義書の A-02「開いたままの設定の画面」）。
// 開いている間にオーナーでなくなった画面を読み込み直したとき、「見つかりません」ではなく、
// 「オーナーではなくなったため、この画面は使えません。」と「ワークスペースへ戻る」を出すために、このタブに覚える。
// 人ごと・ワークスペースごと。ログアウトで消す（tabMemory.ts の USER_KEY_KINDS）。
// またオーナーとして読めたら消す（譲り返された）。

function storageKey(userId: number, workspaceId: number): string {
  return `raisechat:settings-demoted:${userId}:${workspaceId}`
}

// name は、そのワークスペースの名前（読み込み直したときの見出しに使う）。
export function markSettingsDemoted(userId: number, workspaceId: number, name: string): void {
  // ログアウトして消した人の分は、書かない（遅れた処理で、消したものを生き返らせない。Q-67）。
  if (isClosed(userId)) {
    return
  }
  try {
    window.sessionStorage.setItem(storageKey(userId, workspaceId), name)
    noteWritten(userId, storageKey(userId, workspaceId))
  } catch {
    // 覚えられなくても、開いている間の画面は変えない（読み込み直すと「見つかりません」になるだけ）。
  }
}

// 覚えた名前。覚えていなければ null。
export function readSettingsDemoted(userId: number, workspaceId: number): string | null {
  try {
    return window.sessionStorage.getItem(storageKey(userId, workspaceId))
  } catch {
    return null
  }
}

export function clearSettingsDemoted(userId: number, workspaceId: number): void {
  try {
    window.sessionStorage.removeItem(storageKey(userId, workspaceId))
  } catch {
    // 消せなくても、動きは変えない。
  }
}

// ---- 印の寿命（画面設計書 4.8「設定の印の表」。Q-312・Q-348 の 1）----
// 画面が消えたら、すぐあと（setTimeout 0）に消す予約をする。すぐあとにするのは：
//   ・開発の確かめ（StrictMode）が、作った直後に片づけ→作り直しをする（作り直しで予約を取り消す）
//   ・片づけの時点では、移った先の場所がまだ分からない（lib/currentPath.ts が書くのは片づけのあと）
// 予約が動いたとき、場所がまだ設定の画面なら、同じ場所のまま作り直されただけ（ログインの確かめ直しで
// 「読み込んでいます…」をはさんだ、など）なので消さない（読み込み直しと同じ扱い）。
// 読み込み直し・タブを閉じる（pagehide）ときは、画面が予約を出さない（WorkspaceSettingsPage）。

const pendingClears = new Map<string, number>()

function pendingKey(userId: number, workspaceId: number): string {
  return `${userId}:${workspaceId}`
}

function settingsPathOf(workspaceId: number): string {
  return `/w/${workspaceId}/settings`
}

function cancelPending(userId: number, workspaceId: number): boolean {
  const key = pendingKey(userId, workspaceId)
  const timer = pendingClears.get(key)
  if (timer === undefined) {
    return false
  }
  window.clearTimeout(timer)
  pendingClears.delete(key)
  return true
}

// 画面を開いたとき：使う印（なければ null）。前の画面の消す予約がまだ動いていないうちに、ほかの場所から開き直したら、
// アプリの中で離れたのと同じなので、印を消して使わない。同じ場所のまま作り直されただけなら、印を使う。
export function takeRememberedDemoted(userId: number, workspaceId: number): string | null {
  if (cancelPending(userId, workspaceId) && currentPath() !== settingsPathOf(workspaceId)) {
    clearSettingsDemoted(userId, workspaceId)
    return null
  }
  return readSettingsDemoted(userId, workspaceId)
}

// 画面が出たまま（片づけのすぐあとに、同じ画面が作り直された）：消す予約をやめる。
export function keepDemotedMark(userId: number, workspaceId: number): void {
  cancelPending(userId, workspaceId)
}

// 画面が消えた（読み込み直し・タブを閉じるのではない）：すぐあとに、場所を見て消す。
export function scheduleDemotedClear(userId: number, workspaceId: number): void {
  cancelPending(userId, workspaceId)
  const key = pendingKey(userId, workspaceId)
  pendingClears.set(
    key,
    window.setTimeout(() => {
      pendingClears.delete(key)
      if (currentPath() === settingsPathOf(workspaceId)) {
        return
      }
      clearSettingsDemoted(userId, workspaceId)
    }, 0),
  )
}
