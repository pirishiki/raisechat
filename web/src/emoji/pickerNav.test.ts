import { describe, expect, it } from 'vitest'
import type { EmojiEntry } from './emojiData.ts'
import { COLUMNS, moveVertical, type Section } from './pickerNav.ts'

// 絵文字を選ぶ部品の ↑↓（画面設計書「絵文字を選ぶ部品」）：見た目の同じ列へ動く。
// 種類の境目では、となりの種類の同じ列へ。その行が短ければ行の最後。一番上の行の ↑・一番下の行の ↓ は動かない（null）。

function section(name: string, start: number, size: number): Section {
  const members = Array.from({ length: size }, (_, i) => ({ emoji: `${name}${i}` }) as unknown as EmojiEntry)
  return { name, start, members }
}

// 1 つ目：20 個（行は 8・8・4）。2 つ目：3 個（行は 3）。3 つ目：16 個（8・8）。
const A = section('A', 0, 20)
const B = section('B', 20, 3)
const C = section('C', 23, 16)
const sections = [A, B, C]

describe('moveVertical', () => {
  it('同じ種類の中では、8 つ先・8 つ前（同じ列）', () => {
    expect(COLUMNS).toBe(8)
    expect(moveVertical(sections, 2, true)).toBe(10)
    expect(moveVertical(sections, 10, false)).toBe(2)
  })

  it('次の行が短くてその列がないときは、その行の最後（同じ種類の中）', () => {
    // 行 2（16〜19）は 4 つ。行 1 の列 6（番号 14）から ↓ → 行 2 の最後（19）
    expect(moveVertical(sections, 14, true)).toBe(19)
    // 列 3 なら、そのまま 19
    expect(moveVertical(sections, 11, true)).toBe(19)
    // 列 2 なら 18
    expect(moveVertical(sections, 10, true)).toBe(18)
  })

  it('種類の境目で ↓：となりの種類の最初の行の同じ列。その行が短ければ行の最後', () => {
    // A の最後の行（16〜19）の列 1（17）から ↓ → B の列 1（21）
    expect(moveVertical(sections, 17, true)).toBe(21)
    // A の最後の行の列 3（19）から ↓ → B は 3 個で列 3 がない → B の最後（22）
    expect(moveVertical(sections, 19, true)).toBe(22)
    // B（1 行だけ）の列 2（22）から ↓ → C の列 2（25）
    expect(moveVertical(sections, 22, true)).toBe(25)
  })

  it('種類の境目で ↑：となりの種類の最後の行の同じ列。その行が短ければ行の最後', () => {
    // B の列 1（21）から ↑ → A の最後の行（16〜19）の列 1（17）
    expect(moveVertical(sections, 21, false)).toBe(17)
    // C の列 6（29）から ↑ → B の最後の行は 3 個で列 6 がない → B の最後（22）
    expect(moveVertical(sections, 29, false)).toBe(22)
    // C の列 2（25）から ↑ → B の列 2（22）
    expect(moveVertical(sections, 25, false)).toBe(22)
    // B の列 0（20）から ↑ → A の最後の行の列 0（16）
    expect(moveVertical(sections, 20, false)).toBe(16)
  })

  it('一番上の種類の最初の行の ↑・一番下の種類の最後の行の ↓ は、行き先なし（null。↑ は呼ぶ側が探す欄へ戻す）', () => {
    expect(moveVertical(sections, 0, false)).toBeNull()
    expect(moveVertical(sections, 7, false)).toBeNull()
    expect(moveVertical(sections, 38, true)).toBeNull()
    expect(moveVertical(sections, 31, true)).toBeNull()
  })

  it('どの種類にも入らない番号は null', () => {
    expect(moveVertical(sections, 99, true)).toBeNull()
  })
})
