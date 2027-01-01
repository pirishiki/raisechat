// 「添付していません」の知らせ（編集が終わったあと・保存の返事を待つ間に、ファイルを選ぶ窓で選んだ物。画面設計書 4.8・Q-1026・Q-1065）。
//
// 離れたあとの知らせの置き場（awayNotice/store.ts）に入れないのは、あちらは、画面の作り直し・ログイン切れで置き場ごと替わり、
// 読む前に消えるため。人ごとにタブで覚え、共通の枠（AwayNoticeFrame）が、覚えをそのまま映す。
// 1 件に名前を 1 つ使う：書いたときのログアウトの回数も 1 件ずつ付くので、ほかのタブでログアウトした時に、その前の知らせだけが消える。

import { readTab, removeTab, tabNames, writeTab } from './tabStore.ts'

// name は覚えの名前（1 件ごとに別）、n は通し番号、place は選んだ場所の名前（「#general」など）。
export type AttachTold = { name: string; n: number; files: string[]; place: string }

const prefixOf = (userId: number) => `raisechat:attach-told:${userId}:`

// このページで使った、いちばん大きい番号。閉じた知らせの番号を使い回さない。
let used = 0

function keysOf(userId: number): { name: string; n: number }[] {
  const prefix = prefixOf(userId)
  return tabNames(prefix)
    .map((name) => ({ name, n: Number(name.slice(prefix.length)) }))
    .filter(({ n }) => Number.isSafeInteger(n) && n > 0)
    .sort((a, b) => a.n - b.n)
}

export function tellNotAttached(userId: number, files: string[], place: string): void {
  used = Math.max(used, ...keysOf(userId).map(({ n }) => n)) + 1
  writeTab(userId, `${prefixOf(userId)}${used}`, JSON.stringify({ files, place }))
}

// その人の知らせの全部を、1 つの文字にする（useSyncExternalStore は、中身が同じなら同じ値を返さないと、描き直し続ける）。
export function readAttachTold(userId: number | null): string {
  return userId === null ? '[]' : JSON.stringify(keysOf(userId).map(({ name, n }) => [name, n, readTab(name)]))
}

// 上の文字を、起きた順の並びに戻す。形の違うものは外す。
export function parseAttachTold(text: string): AttachTold[] {
  return (JSON.parse(text) as [string, number, string | null][]).flatMap(([name, n, raw]) => {
    try {
      const data = JSON.parse(raw ?? 'null') as { files?: unknown; place?: unknown } | null
      const files = Array.isArray(data?.files) ? data.files.filter((f): f is string => typeof f === 'string') : []
      return files.length > 0 ? [{ name, n, files, place: typeof data?.place === 'string' ? data.place : '' }] : []
    } catch {
      return []
    }
  })
}

export function closeAttachTold(name: string): void {
  removeTab(name)
}
