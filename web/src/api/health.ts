// サーバーの状態。
// ok: サーバーも DB も動いている / db_down: サーバーは動いているが DB につながらない / unreachable: サーバーに届かない
export type Health = 'ok' | 'db_down' | 'unreachable'

// 「自分で呼び出しをやめた」ときのエラーかどうか。
// エラーの種類（instanceof）ではなく名前で見分ける。動かす環境によって、同じ名前でも別の種類として作られることがあるため。
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}

// サーバーに「動いていますか」と聞く。
// 失敗しても例外を投げず、状態として返す（呼ぶ側が、画面に出す文を選ぶだけですむように）。
export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  let res: Response
  try {
    res = await fetch('/api/health', { signal })
  } catch (err) {
    // 画面を閉じたなどで呼び出しをやめたときは、「届かない」とはちがうので、そのまま知らせる。
    if (isAbortError(err)) {
      throw err
    }
    return 'unreachable'
  }

  if (res.ok) {
    return 'ok'
  }
  // 503 は、サーバーが「DB につながらない」と答えたとき。
  if (res.status === 503) {
    return 'db_down'
  }
  // それ以外（502・504 など）は、あいだの仕組みがサーバーに届かなかったとき。
  return 'unreachable'
}
