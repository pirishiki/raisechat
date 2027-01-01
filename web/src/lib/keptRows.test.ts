import { describe, expect, it } from 'vitest'
import { seeded } from '../test/seeded.ts'
import { keptAfterRead, mergeKept, type Kept } from './keptRows.ts'

// 一覧から外れても残す行の並び（L-203 の K6・K27・I15）。前からある行の順は、何度読み直しても同じ。
const rows = (...ids: number[]) => ids.map((id) => ({ id }))
const merge = (prev: number[], next: number[], kept: number[]) => mergeKept(rows(...prev), rows(...next), (id) => kept.includes(id)).map((r) => r.id)

describe('keptAfterRead', () => {
  const after = (kept: Kept, startedAt: number, listed: boolean) => keptAfterRead(new Map([[3, kept]]), startedAt, () => listed).has(3)
  it.each(['done', 'gone'] as const)('%s の行は、結果のあとに始めた読みで一覧にまたいた時だけ、ふつうの行に戻す（①c・①f）', (phase) => {
    expect(after({ phase, at: 5 }, 6, true)).toBe(false)
    // 結果より前に始めた読みは、結果の前の様子かもしれない。
    expect(after({ phase, at: 5 }, 4, true)).toBe(true)
    expect(after({ phase, at: 5 }, 6, false)).toBe(true)
  })
  it.each(['waiting', 'failed'] as const)('%s の行は、読み直しでは変えない', (phase) => expect(after({ phase, at: 0 }, 9, true)).toBe(true))
})

describe('mergeKept', () => {
  it('外れた行は、残す物だけが同じ場所に残る', () => {
    expect(merge([2, 3, 4, 5], [2, 5], [3])).toEqual([2, 3, 5])
    expect(merge([2, 3, 4], [], [2, 4])).toEqual([2, 4])
    expect(merge([2, 3], [4], [])).toEqual([4])
  })
  it('初めて読んだ時と、新しく増えた行は、読んだ一覧の順のとおり', () => {
    expect(merge([], [2, 3, 4], [])).toEqual([2, 3, 4])
    expect(merge([2, 4], [1, 2, 3, 4, 5], [])).toEqual([1, 2, 3, 4, 5])
  })
  it('[I15] 残した行の前後が出入りしても、残した行が一覧に戻っても、前からある行は入れ替わらない', () => {
    // 2 が外れる → 2 が戻る → 残していた 3 も戻る。
    const first = merge([2, 3, 4], [4], [3])
    const second = merge(first, [2, 4], [3])
    const third = merge(second, [2, 3, 4], [3])
    expect(third.filter((id) => second.includes(id))).toEqual(second)
  })
  it('[I15] 読んだ一覧の順が替わっても（表示名の変更など）、前からある行は入れ替わらない。中身は新しい方', () => {
    expect(merge([2, 3, 4], [4, 3, 2], [])).toEqual([2, 3, 4])
    expect(mergeKept([{ id: 2, name: '前' }], [{ id: 2, name: '今' }], () => true)).toEqual([{ id: 2, name: '今' }])
  })
  it('順番を混ぜても、入れ替わらない・重ならない・読んだ行と残す行が全部ある（3,000 列 × 20 回）', () => {
    for (let seed = 0; seed < 3000; seed++) {
      const r = seeded(seed)
      let now: number[] = []
      for (let i = 0; i < 20; i++) {
        const next = [1, 2, 3, 4, 5, 6].filter(() => r.int(2) === 0)
        const kept = [1, 2, 3, 4, 5, 6].filter(() => r.int(3) === 0)
        const after = merge(now, next, kept)
        const stay = now.filter((id) => next.includes(id) || kept.includes(id))
        expect(after.filter((id) => now.includes(id)), `種 ${seed}：${now} ＋ ${next}（残す ${kept}）→ ${after}`).toEqual(stay)
        expect([...after].sort()).toEqual([...new Set([...stay, ...next])].sort())
        now = after
      }
    }
  })
})
