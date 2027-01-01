import { beforeEach, expect, it } from 'vitest'
import { simulateLogoutWhileAway } from '../test/helpers.tsx'
import { readBodyCache, writeBodyCache } from './bodyCache.ts'
import { hasUnknownLogout, resetTabGuard } from './tabGuard.ts'
import { consumeLogoutMark, receiveLogout } from './tabMemory.ts'

// L-11 の段 1：R21 の土台「このタブがまだ知らないログアウトがある間」の見分け（tabGuard.ts の hasUnknownLogout）。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetTabGuard()
})

it('一度もログアウトしていなければ、知らないログアウトはない', () => {
  expect(hasUnknownLogout(1)).toBe(false)
  consumeLogoutMark(1)
  expect(hasUnknownLogout(1)).toBe(false)
})

it('ほかのタブで回数が増えてから、このタブが片づけるまでの間だけ true', () => {
  simulateLogoutWhileAway(1)
  expect(hasUnknownLogout(1)).toBe(true)
  consumeLogoutMark(1)
  expect(hasUnknownLogout(1)).toBe(false)
  // 2 回目のログアウトでも、同じに見分ける。
  simulateLogoutWhileAway(1)
  expect(hasUnknownLogout(1)).toBe(true)
  receiveLogout(1)
  expect(hasUnknownLogout(1)).toBe(false)
})

it('人ごとに見分ける', () => {
  simulateLogoutWhileAway(1)
  expect(hasUnknownLogout(2)).toBe(false)
  consumeLogoutMark(2)
  expect(hasUnknownLogout(1)).toBe(true)
})

it('開き直したページは、片づけるまで true（片づけた回数は、ページの中だけに持つ）', () => {
  simulateLogoutWhileAway(1)
  consumeLogoutMark(1)
  resetTabGuard()
  expect(hasUnknownLogout(1)).toBe(true)
  consumeLogoutMark(1)
  expect(hasUnknownLogout(1)).toBe(false)
})

it('本文の覚えは、回数が増えた時だけ消す（置き場を移しても、前と同じ）', () => {
  simulateLogoutWhileAway(1)
  consumeLogoutMark(1)
  writeBodyCache('本文', '結果')
  consumeLogoutMark(1)
  expect(readBodyCache('本文')).toBe('結果')
  simulateLogoutWhileAway(1)
  consumeLogoutMark(1)
  expect(readBodyCache('本文')).toBeUndefined()
})
