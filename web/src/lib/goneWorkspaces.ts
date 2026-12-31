// このページで「外された」と分かっているワークスペース（キックされた・自分でやめた。U-09）。
//
// なぜ要るか：ファイルを選ぶ OS の窓は、画面が移ったあとにも閉じて、ファイルを渡してくる（Q-329）。
// ふつうに移ったあと（通知を押した、など）なら、窓を開いた会話の書きかけに入れる。
// しかし、そのワークスペースから外されたあとなら、入れても送れない（アップロードも断られる）ので、入れない（requirements L-19）。
// 入力の部品はもう画面にないので、外されたかどうかを、ページの中のこの印で見る。
//
// 印を付け外しするのは、画面ではなく、サーバーの答えを読む所（api/client.ts・api/workspaces.ts・api/members.ts）。
// 画面ごとに付けると、どの画面にいる時に外されたかで、付け忘れる所ができる（L-191 の問 63）。
//
// ページの中だけに持つ（読み込み直したら、退出の画面も、窓も、もうない）。

// 決まりは 1 つ：「外された」という答えは、届いたら必ず印を付ける。「入っている」という答えは、最後にそれが届いたあとに
// 聞いた物だけが、印を外す。
//
// 答えは、聞いてから届くまでのどこかの時点の様子で、画面からは、その時点が分からない。聞いている間が重なった 2 つの答えが
// 食いちがう時は、どちらが新しいか決められないので、外されたと見る（まちがえた時に、外す側はファイルが黙って書きかけに入るが、
// 付ける側は知らせが出て、選び直せる）。まちがって付いた印は、次に聞いた一覧・ワークスペースの答えで外れる。
//
// since は、最後に「外された」が届いた時の番号（届いたことがなければ 0）。
type Known = { gone: boolean; since: number }
const known = new Map<string, Known>()
// 退出の画面・書きかけの知らせで「閉じる」を押した（書きかけを隠している）。サーバーの答えでは外れず、打てる画面が出た時だけ外れる（L-192 の T20）。
const closed = new Set<string>()
let order = 0

// サーバーに聞く前に取る番号。
export function askOrder(): number {
  return ++order
}

function keyOf(userId: number, workspaceId: number): string {
  return `${userId}:${workspaceId}`
}

// 外されていた（サーバーがそう答えた・自分でやめられた）。いつ聞いた答えかは見ない。
export function markWorkspaceGone(userId: number, workspaceId: number): void {
  known.set(keyOf(userId, workspaceId), { gone: true, since: askOrder() })
}

// 読めたので、メンバーだと分かった（招待で入り直した、など）。asked は、その答えを聞く前に取った番号。
export function clearWorkspaceGone(userId: number, workspaceId: number, asked: number = askOrder()): void {
  const key = keyOf(userId, workspaceId)
  const since = known.get(key)?.since ?? 0
  if (asked > since) {
    known.set(key, { gone: false, since })
  }
}

// 入っているワークスペースの一覧が読めた。このページで開いたことのある物だけを見直す：一覧になければ外されている。
export function noteWorkspaceList(userId: number, memberOf: readonly number[], asked: number): void {
  const prefix = `${userId}:`
  for (const key of [...known.keys()]) {
    if (key.startsWith(prefix)) {
      const workspaceId = Number(key.slice(prefix.length))
      if (memberOf.includes(workspaceId)) {
        clearWorkspaceGone(userId, workspaceId, asked)
      } else {
        markWorkspaceGone(userId, workspaceId)
      }
    }
  }
}

// 書きかけを「閉じる」で隠した・打てる画面が出たので戻した（lib/leftDrafts.ts）。
export function closeWorkspaceGone(userId: number, workspaceId: number): void {
  closed.add(keyOf(userId, workspaceId))
}
export function openWorkspaceGone(userId: number, workspaceId: number): void {
  closed.delete(keyOf(userId, workspaceId))
}

export function isWorkspaceGone(userId: number, workspaceId: number): boolean {
  const key = keyOf(userId, workspaceId)
  return closed.has(key) || known.get(key)?.gone === true
}

// テストが、前のテストの印を持ちこさないために使う。
export function resetGoneWorkspaces(): void {
  known.clear()
  closed.clear()
}
