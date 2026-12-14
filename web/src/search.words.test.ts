import { afterEach, describe, expect, it } from 'vitest'
import { findHits } from './search/searchWords.ts'

// 当たりを見た目の 1 文字に広げる（Q-254）しくみが、Intl.Segmenter のないブラウザーでも壊れないか。

const original = Intl.Segmenter

afterEach(() => {
  Object.defineProperty(Intl, 'Segmenter', { value: original, configurable: true, writable: true })
})

describe('findHits：Intl.Segmenter がないとき', () => {
  it('広げずに、当たった符号の範囲のまま返す（エラーにしない）', () => {
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true, writable: true })
    const text = '前👨\u200d👩\u200d👧後'
    const at = text.indexOf('👩')
    expect(findHits(text, ['👩'])).toEqual([{ start: at, end: at + '👩'.length }])
  })

  it('あるときは、見た目の 1 文字全部に広げる', () => {
    const text = '前👨\u200d👩\u200d👧後'
    expect(findHits(text, ['👩'])).toEqual([{ start: 1, end: text.length - 1 }])
  })
})
