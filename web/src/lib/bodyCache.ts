import type { ReactNode } from 'react'

// メッセージの本文を読んだ結果（見せ方）の覚え（Q-106）。会話を切りかえて戻ったときや、同じ本文が並んだときに、
// 読み直さない（重い本文で、画面が何度も止まらないように）。覚えるのは新しいものから 500 件まで、
// かつ本文の文字数の合計 50 万文字まで（重い本文ばかり覚えて、メモリーを使いすぎないように）。
// ログアウトしたら全部消す（clearBodyCache。F-02 の「ログアウトで、タブに覚えたものを消す」と同じ考え）。
// 鍵は本文の文字だけ。同じ本文なら、だれが見ても同じ見え方になるため。
// 人ごとに見せ方を変える設定（リンクの開き方を選べる、など）を足すときは、その設定も鍵に入れること
// （入れないと、別の設定で読んだ結果が出てしまう）。
const cacheLimit = 500
const cacheCharLimit = 500_000
const cache = new Map<string, ReactNode>()
let cacheChars = 0

export function readBodyCache(body: string): ReactNode | undefined {
  const hit = cache.get(body)
  if (hit !== undefined) {
    // 使ったものを新しい側へ移す（古いものから捨てるため）。
    cache.delete(body)
    cache.set(body, hit)
  }
  return hit
}

export function writeBodyCache(body: string, result: ReactNode): void {
  if (cache.has(body)) {
    return
  }
  cache.set(body, result)
  cacheChars += body.length
  // 古いものから捨てる。
  while (cache.size > cacheLimit || cacheChars > cacheCharLimit) {
    const oldest = cache.keys().next().value!
    cache.delete(oldest)
    cacheChars -= oldest.length
  }
}

export function clearBodyCache(): void {
  cache.clear()
  cacheChars = 0
}

// テスト用：今覚えている件数。
export function bodyCacheSize(): number {
  return cache.size
}
