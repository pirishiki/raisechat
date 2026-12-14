import { afterEach, describe, expect, it, vi } from 'vitest'
import { readSearchMemory, writeSearchMemory, type SearchMemoryEntry } from './search/searchMemory.ts'

// 検索の結果の覚え（sessionStorage）を、入れ物がいっぱいのときに、どう書くか（S-06「戻ったとき」）。
// レビューで見つけた：覚えが 1 つだけのとき、「古いものから半分消す」で今のものまで消し、空の一覧を書いて「書けた」と返していた。

const USER = 1
const WS = 3

function entry(key: string, body: string): SearchMemoryEntry {
  return {
    locationKey: key,
    workspaceId: WS,
    conditions: { q: body, conversation: null, user: null },
    words: [body],
    hits: [],
    hasMore: false,
    cursor: '',
    clickedId: 1,
    clickedTop: 0,
  }
}

// 書く値の大きさが limit をこえたら、いっぱいにする。
function limitStorage(limit: number) {
  const set = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (value.length > limit) {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    }
    set.call(this, key, value)
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('S06-L2 入れ物がいっぱいのときの覚え方', () => {
  it('覚えが今の 1 つだけで、それも入らない：今のものを消して「書けた」とは言わない（false を返し、読んでも出てこない）', () => {
    limitStorage(60)
    const now = entry('k1', 'あ'.repeat(200))
    expect(writeSearchMemory(USER, now)).toBe(false)
    expect(readSearchMemory(USER, WS, 'k1')).toBeNull()
  })

  it('前の覚えがあり、今のものだけなら入る：前のものを消して今のものを残す（true を返し、読める）', () => {
    const old = entry('k1', 'い'.repeat(200))
    expect(writeSearchMemory(USER, old)).toBe(true)
    const now = entry('k2', 'う'.repeat(200))
    // 1 つ分は入るが、2 つ分は入らない大きさ。
    const one = JSON.stringify({ page: 'x'.repeat(40), entries: [now] }).length
    limitStorage(one + 20)
    expect(writeSearchMemory(USER, now)).toBe(true)
    expect(readSearchMemory(USER, WS, 'k2')).toEqual(now)
    expect(readSearchMemory(USER, WS, 'k1')).toBeNull()
  })
})
