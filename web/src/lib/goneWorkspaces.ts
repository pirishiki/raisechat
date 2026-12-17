// このページで「退出の画面」を出しているワークスペース（キックされた・ほかのタブでやめた。U-09）。
//
// なぜ要るか：ファイルを選ぶ OS の窓は、画面が移ったあとにも閉じて、ファイルを渡してくる（Q-329）。
// ふつうに移ったあと（通知を押した、など）なら、窓を開いた会話の書きかけに入れる。
// しかし、そのワークスペースから外されたあとなら、入れても送れない（アップロードも断られる）ので、入れない（requirements L-19）。
// 入力の部品はもう画面にないので、外されたかどうかを、ページの中のこの印で見る。
//
// ページの中だけに持つ（読み込み直したら、退出の画面も、窓も、もうない）。

const gone = new Set<string>()

function keyOf(userId: number, workspaceId: number): string {
  return `${userId}:${workspaceId}`
}

// 退出の画面を出した。
export function markWorkspaceGone(userId: number, workspaceId: number): void {
  gone.add(keyOf(userId, workspaceId))
}

// 読み直して、まだメンバーだと分かった（招待で入り直した、など）。
export function clearWorkspaceGone(userId: number, workspaceId: number): void {
  gone.delete(keyOf(userId, workspaceId))
}

export function isWorkspaceGone(userId: number, workspaceId: number): boolean {
  return gone.has(keyOf(userId, workspaceId))
}

// テストが、前のテストの印を持ちこさないために使う。
export function resetGoneWorkspaces(): void {
  gone.clear()
}
