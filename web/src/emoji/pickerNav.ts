import type { EmojiEntry } from './emojiData.ts'

// 絵文字を選ぶ部品の、キーボードでの動き（画面設計書の「絵文字を選ぶ部品」）。

// 1 行に並べる数。
export const COLUMNS = 8

// 種類ごとのまとまり。name は見出し（探しているときは null）。start は、全部を通した番号の始まり。
export type Section = { name: string | null; start: number; members: EmojiEntry[] }

// ↑↓ で動いた先の番号。種類ごとに行が新しく始まるので、種類の中の行と列で数える（見た目の列のまま動く）。
// 種類の境目では、となりの種類の、同じ列（その行にその列がなければ行の最後）へ。行き先がなければ null。
export function moveVertical(sections: Section[], index: number, down: boolean): number | null {
  const s = sections.findIndex((sec) => index >= sec.start && index < sec.start + sec.members.length)
  if (s === -1) {
    return null
  }
  const sec = sections[s]
  const local = index - sec.start
  const col = local % COLUMNS
  const next = local + (down ? COLUMNS : -COLUMNS)
  if (next >= 0 && next < sec.members.length) {
    return sec.start + next
  }
  if (down && Math.floor(local / COLUMNS) < Math.floor((sec.members.length - 1) / COLUMNS)) {
    // 同じ種類の次の行が、この列まで届かない（最後の行が短い）。その行の最後へ。
    return sec.start + sec.members.length - 1
  }
  const other = sections[s + (down ? 1 : -1)]
  if (other === undefined) {
    return null
  }
  if (down) {
    return other.start + Math.min(col, other.members.length - 1)
  }
  // 上の種類の最後の行の、同じ列（その行が短ければ行の最後）。
  const lastRowStart = Math.floor((other.members.length - 1) / COLUMNS) * COLUMNS
  return other.start + Math.min(lastRowStart + col, other.members.length - 1)
}
