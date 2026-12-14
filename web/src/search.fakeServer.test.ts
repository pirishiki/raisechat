import { describe, expect, it } from 'vitest'
import { refreshIdsProblem } from './test/searchWorld.tsx'

// 偽のサーバーの、読み直し（?ids=）の決まりの確かめ（本物の parseRefreshIDs と同じ決まり）が、正しく見分けるか。
// これがまちがうと、画面の頼み方のまちがいを、どのテストも見逃す。
const base = '/api/workspaces/3/messages?'

describe('偽のサーバー：読み直しの ids の決まり', () => {
  it.each([
    ['1 つ', 'ids=5'],
    ['いくつか', 'ids=5,3,9'],
    ['100 個ちょうど', `ids=${Array.from({ length: 100 }, (_, i) => i + 1).join(',')}`],
  ])('決まりどおり（%s）：問題なし', (_name, query) => {
    expect(refreshIdsProblem(base + query)).toBeNull()
  })

  it.each([
    ['ids がない', ''],
    ['空', 'ids='],
    ['2 つの ids', 'ids=1&ids=2'],
    ['101 個', `ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`],
    ['同じ番号が 2 回', 'ids=1,2,1'],
    ['0', 'ids=0'],
    ['負の数', 'ids=-1'],
    ['数でない', 'ids=a'],
    ['先頭が 0', 'ids=01'],
    ['空の切れ目', 'ids=1,,2'],
  ])('決まりに合わない（%s）：問題あり', (_name, query) => {
    expect(refreshIdsProblem(base + query)).not.toBeNull()
  })
})
