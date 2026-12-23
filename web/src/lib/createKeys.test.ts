import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKeysPrefix, fingerprint, takeCreateKey } from './createKeys.ts'
import { consumeLogoutMark, forgetUserInTab } from './tabMemory.ts'
import { logoutMarkKey } from './tabGuard.ts'
import { canRememberInTab, resetTabStore } from './tabStore.ts'

const take = (userId: number, kind: string, content: string) => takeCreateKey(userId, kind, content).clientKey
const stored = () => Object.keys(sessionStorage).filter((name) => name.startsWith(createKeysPrefix(1)))
function breakStorage() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('いっぱいです', 'QuotaExceededError')
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetTabStore()
})
afterEach(() => vi.restoreAllMocks())

describe('結果の分からない「作る」の合言葉（C-04・Q-600）', () => {
  it('同じ人・同じ種類・同じ内容なら同じ合言葉。どれかが違えば別', () => {
    const key = take(1, 'create-channel:3', 'a')
    expect(take(1, 'create-channel:3', 'a')).toBe(key)
    expect(take(1, 'create-channel:3', 'b')).not.toBe(key)
    expect(take(1, 'create-channel:4', 'a')).not.toBe(key)
    expect(take(2, 'create-channel:3', 'a')).not.toBe(key)
  })

  it('結果が分かったら、その分だけを捨てる', () => {
    const a = takeCreateKey(1, 'k', 'a')
    const b = takeCreateKey(1, 'k', 'b')
    a.settled()
    expect(take(1, 'k', 'b')).toBe(b.clientKey)
    b.settled()
    expect(stored()).toEqual([])
  })

  it('前の送信の結果が遅れて分かっても、あとから覚えた別の合言葉は捨てない', () => {
    const old = takeCreateKey(1, 'k', 'a')
    old.settled()
    const now = take(1, 'k', 'a')
    old.settled()
    expect(take(1, 'k', 'a')).toBe(now)
  })

  it('ログアウト（このタブ・ほかのタブ）では消えない。ログアウトのあとに結果が分かったら捨てる', () => {
    const a = takeCreateKey(1, 'k', 'a')
    localStorage.setItem(logoutMarkKey(1), '1')
    consumeLogoutMark(1)
    forgetUserInTab(1)
    expect(stored()).toHaveLength(1)
    a.settled()
    expect(stored()).toEqual([])
  })

  it('入れ物がいっぱいで新しい分を書けなくても、前に書いた別の分は、読み込み直しても残る', () => {
    const invite = take(1, 'invite-create:3', '')
    const spy = breakStorage()
    take(1, 'create-channel:3', 'b')
    spy.mockRestore()
    resetTabStore()
    expect(take(1, 'invite-create:3', '')).toBe(invite)
  })

  it('書けないブラウザでも、ページを開いている間は覚え、ログアウトでも消えない', () => {
    expect(canRememberInTab()).toBe(true)
    breakStorage()
    expect(canRememberInTab()).toBe(false)
    const key = take(1, 'k', 'a')
    forgetUserInTab(1)
    expect(take(1, 'k', 'a')).toBe(key)
  })

  it('覚えられるかの確かめは、あとに何も残さない', () => {
    canRememberInTab()
    expect(sessionStorage.length).toBe(0)
  })

  it('入れた文字を、そのまま置かない', () => {
    take(1, 'create-workspace', 'himitsu-no-namae')
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('himitsu')
  })

  it('形の違う覚えは使わず、新しく作る', () => {
    take(1, 'k', 'a')
    const [name] = stored()
    sessionStorage.setItem(name as string, 'みじかい')
    expect(take(1, 'k', 'a')).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
  })

  it('印：1 万通りの似た名前で重ならず、長さはいつも同じ', () => {
    const marks = new Set(Array.from({ length: 10000 }, (_, i) => fingerprint(`開発${i}`)))
    expect(marks.size).toBe(10000)
    expect([...marks].every((m) => m.length === 22)).toBe(true)
  })
})
