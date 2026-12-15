// ワークスペースの画面の「設定」「+」から来た場所に付ける印（location.state の fromWorkspace。要件定義書 Q-300）。
// 設定の画面（S-07）の「戻る」は、この印があれば履歴を 1 つ戻り、なければ置き換える。
export const FROM_WORKSPACE_STATE = { fromWorkspace: true } as const

export function cameFromWorkspace(state: unknown): boolean {
  return typeof state === 'object' && state !== null && (state as { fromWorkspace?: unknown }).fromWorkspace === true
}
