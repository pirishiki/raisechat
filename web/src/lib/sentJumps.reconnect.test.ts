import { afterEach, expect, it, vi } from 'vitest'
import { noteFreshJump, noteJumpSent, openedBeforeSend } from './sentJumps.ts'
import { consumeLogoutMark, forgetUserInTab } from './tabMemory.ts'
import { logoutMarkKey, reopenUser } from './tabGuard.ts'
import { resetTabStore } from './tabStore.ts'

// 途中を開いたあとに送ったことの覚え（L-93・Q-661・Q-668）。名前の終わりは、docs/matrix-direct-reads.md の場面の番号。
const ME = 1
const OTHER = 12

afterEach(() => {
  vi.restoreAllMocks()
})

it('読み込み直しても覚えている。送る前の 1 件（知らない 1 件もふくむ）は最新、送ったあとの 1 件は途中。ほかの列には効かない/L20', () => {
  noteFreshJump(ME, 'k1', 'c7')
  resetTabStore()
  noteJumpSent(ME, 'c7')
  noteFreshJump(ME, 'k3', 'c7')
  resetTabStore()
  expect(['k1', 'k2', 'k3'].map((k) => openedBeforeSend(ME, k, 'c7'))).toEqual([true, true, false])
  expect(openedBeforeSend(ME, 'k1', 'c7-t100')).toBe(false)
  expect(openedBeforeSend(ME, 'k1', 'c8')).toBe(false)
  // もう一度送ると、k3 も「送る前」になる。ほかの列の 1 件は変わらない。
  noteJumpSent(ME, 'c8')
  noteFreshJump(ME, 'k4', 'c8')
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'k3', 'c7')).toBe(true)
  expect(openedBeforeSend(ME, 'k4', 'c8')).toBe(false)
})

it.each(['{こわれた', 'null', '[]', '{"sent":3,"fresh":[null,{"key":1}]}'])('sessionStorage に書けない・中身が壊れている（%s）時も、エラーにならず、読み込み直すまでは覚えている/L21', (broken) => {
  sessionStorage.setItem('raisechat:sent-jumps:1', broken)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('いっぱい')
  })
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(false)
  noteFreshJump(ME, 'k1', 'c7')
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(true)
  resetTabStore()
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(false)
})

it.each(['書ける', '書けない'])('ログアウトすると、その人の印は消え、そのあと書かれない。別の人の印には効かない（%s）/L23', (kind) => {
  if (kind === '書けない') {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('いっぱい')
    })
  }
  noteJumpSent(ME, 'c7')
  noteJumpSent(ME, 'c9')
  noteJumpSent(OTHER, 'c7')
  expect(openedBeforeSend(OTHER, 'k1', 'c9')).toBe(false)
  forgetUserInTab(ME)
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(false)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(false)
  expect(openedBeforeSend(OTHER, 'k1', 'c7')).toBe(true)
  reopenUser(ME)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(true)
})

it('ほかのタブでログアウトすると、その前に書いた印は消える/L23', () => {
  noteJumpSent(ME, 'c7')
  localStorage.setItem(logoutMarkKey(ME), '1')
  consumeLogoutMark(ME)
  expect(openedBeforeSend(ME, 'k1', 'c7')).toBe(false)
})

it('送ったあとに開いた途中は 500 件まで覚え、あふれたら古い順に忘れる（忘れた 1 件は最新が出る）/L24', () => {
  noteJumpSent(ME, 'c7')
  for (let i = 1; i <= 501; i += 1) {
    noteFreshJump(ME, `k${i}`, 'c7')
  }
  expect(['k1', 'k2', 'k501'].map((k) => openedBeforeSend(ME, k, 'c7'))).toEqual([true, false, false])
})

it('送った会話が 600 あり、送ったあとに途中を 600 回開いても、送る前に開いた 1 件は最新。新しく開いた 1 件は途中/L31', () => {
  for (let c = 1; c <= 600; c += 1) {
    noteJumpSent(ME, `c${c}`)
  }
  for (let i = 1; i <= 600; i += 1) {
    noteFreshJump(ME, `k${i}`, 'c600')
  }
  resetTabStore()
  expect([1, 300, 600].map((c) => openedBeforeSend(ME, 'old', `c${c}`))).toEqual([true, true, true])
  expect(openedBeforeSend(ME, 'k600', 'c600')).toBe(false)
})
