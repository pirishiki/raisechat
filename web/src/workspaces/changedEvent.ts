import { expectedUser } from '../api/client.ts'

// 「この人の入っているワークスペースが変わった」という、ページの中の知らせ。
//
// なぜ要るか：ログインしている人の招待リンクの画面（S-03）は、ほかの画面とは別の外側（ワークスペースの一覧の入れ物）を持つ。
// 参加の返事を待つ間に、ほかの画面へ移ると、S-03 の外側は片づけられ、移った先の外側は、参加の前に一覧を読んでいる。
// 返事が来たとき、移った先の一覧に足すために、この知らせで読み直してもらう（画面設計書 4.8 操作の表「招待から参加」。Q-306）。
export const WORKSPACES_CHANGED_EVENT = 'raisechat:workspaces-changed'

export function announceWorkspacesChanged(userId: number): void {
  window.dispatchEvent(new CustomEvent(WORKSPACES_CHANGED_EVENT, { detail: { userId } }))
}

// 知らせが、今この画面の人のものか（別の人に替わったあとの、前の人の知らせでは読み直さない。Q-340）。
export function isForCurrentUser(event: Event): boolean {
  const detail = (event as CustomEvent<unknown>).detail
  if (typeof detail !== 'object' || detail === null) {
    return false
  }
  const userId = (detail as { userId?: unknown }).userId
  return typeof userId === 'number' && userId === expectedUser()
}
