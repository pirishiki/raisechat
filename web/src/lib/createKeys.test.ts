import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKeysName, dropCreateKey, fingerprint, takeCreateKey } from './createKeys.ts'
import { consumeLogoutMark, forgetUserInTab } from './tabMemory.ts'
import { logoutMarkKey } from './tabGuard.ts'
import { canRememberInTab } from './tabStore.ts'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('結果の分からない「作る」の合言葉（C-04・Q-550）', () => {
  it('同じ人・同じ種類・同じ内容なら同じ合言葉。どれかが違えば別', () => {
    const key = takeCreateKey(1, 'create-channel:3', 'a')
    expect(takeCreateKey(1, 'create-channel:3', 'a')).toBe(key)
    expect(takeCreateKey(1, 'create-channel:3', 'b')).not.toBe(key)
    expect(takeCreateKey(1, 'create-channel:4', 'a')).not.toBe(key)
    expect(takeCreateKey(2, 'create-channel:3', 'a')).not.toBe(key)
  })

  it('結果が分かったら、その分だけを捨てる。全部なくなったら、覚えごと消す', () => {
    const a = takeCreateKey(1, 'k', 'a')
    const b = takeCreateKey(1, 'k', 'b')
    dropCreateKey(1, a)
    expect(takeCreateKey(1, 'k', 'b')).toBe(b)
    dropCreateKey(1, b)
    expect(sessionStorage.getItem(createKeysName(1))).toBeNull()
  })

  it('ログアウト（このタブ・ほかのタブ）では消えない。ログアウトのあとに結果が分かったら捨てる', () => {
    const key = takeCreateKey(1, 'k', 'a')
    localStorage.setItem(logoutMarkKey(1), '1')
    consumeLogoutMark(1)
    forgetUserInTab(1)
    expect(sessionStorage.getItem(createKeysName(1))).toContain(key)
    dropCreateKey(1, key)
    expect(sessionStorage.getItem(createKeysName(1))).toBeNull()
  })

  it('書けないブラウザでも、ページを開いている間は覚え、ログアウトでも消えない', () => {
    expect(canRememberInTab()).toBe(true)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })
    expect(canRememberInTab()).toBe(false)
    const key = takeCreateKey(1, 'k', 'a')
    forgetUserInTab(1)
    expect(takeCreateKey(1, 'k', 'a')).toBe(key)
  })

  it('覚えられるかの確かめは、あとに何も残さない', () => {
    canRememberInTab()
    expect(sessionStorage.length).toBe(0)
  })

  it('入れた文字を、そのまま置かない', () => {
    takeCreateKey(1, 'create-workspace', 'himitsu-no-namae')
    expect(sessionStorage.getItem(createKeysName(1))).not.toContain('himitsu')
  })

  it('壊れた覚えは、ないものとして扱う', () => {
    for (const raw of ['{', '{}', '[1]', '[["x","みじかい"]]']) {
      sessionStorage.setItem(createKeysName(1), raw)
      expect(takeCreateKey(1, 'k', 'a')).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
    }
  })

  it('印：1 万通りの似た名前で重ならず、長さはいつも同じ', () => {
    const marks = new Set(Array.from({ length: 10000 }, (_, i) => fingerprint(`開発${i}`)))
    expect(marks.size).toBe(10000)
    expect([...marks].every((m) => m.length === 22)).toBe(true)
  })
})
