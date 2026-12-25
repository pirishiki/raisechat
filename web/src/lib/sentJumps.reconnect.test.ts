import { afterEach, expect, it, vi } from 'vitest'
import { nextOpenOrder, noteJumpSent, noteOpenOrder, openedBeforeSend } from './sentJumps.ts'
import { consumeLogoutMark, forgetUserInTab } from './tabMemory.ts'
import { logoutMarkKey, reopenUser } from './tabGuard.ts'
import { resetTabStore } from './tabStore.ts'

// 途中を開いた番号と、送った番号のくらべ方（L-93・Q-661・Q-669）。名前の終わりは、docs/matrix-direct-reads.md の場面の番号。
const ME = 1
const OTHER = 12

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('読み込み直しても覚えている。送る前に開いた 1 件（番号のない 1 件もふくむ）は最新、送ったあとの 1 件は途中。ほかの列には効かない/L20', () => {
  const before = nextOpenOrder(ME)
  resetTabStore()
  noteJumpSent(ME, 'c7')
  const later = nextOpenOrder(ME)
  resetTabStore()
  expect([before, undefined, later].map((o) => openedBeforeSend(ME, 'c7', o))).toEqual([true, true, false])
  expect(openedBeforeSend(ME, 'c7-t100', before)).toBe(false)
  expect(openedBeforeSend(ME, 'c8', undefined)).toBe(false)
  // もう一度送ると、later も「送る前」になる。ほかの列は変わらない。
  noteJumpSent(ME, 'c8')
  const eight = nextOpenOrder(ME)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'c7', later)).toBe(true)
  expect(openedBeforeSend(ME, 'c8', eight)).toBe(false)
})

it.each(['{こわれた', 'null', '[]', '3', '{"last":"x","sent":[1]}', '{"last":null,"sent":{"c7":"x"}}'])(
  'sessionStorage に書けない・中身が壊れている（%s）時も、エラーにならず、読み込み直すまでは覚えている/L21',
  (broken) => {
    sessionStorage.setItem('raisechat:sent-jumps:1', broken)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('いっぱい')
    })
    expect(openedBeforeSend(ME, 'c7', undefined)).toBe(false)
    const order = nextOpenOrder(ME)
    noteJumpSent(ME, 'c7')
    expect(openedBeforeSend(ME, 'c7', order)).toBe(true)
    resetTabStore()
    expect(openedBeforeSend(ME, 'c7', order)).toBe(false)
  },
)

it.each(['書ける', '書けない'])('ログアウトすると、その人の印は消え、そのあと書かれない。別の人の印には効かない（%s）/L23', (kind) => {
  if (kind === '書けない') {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('いっぱい')
    })
  }
  noteJumpSent(ME, 'c7')
  noteJumpSent(ME, 'c9')
  noteJumpSent(OTHER, 'c7')
  expect(openedBeforeSend(OTHER, 'c9', undefined)).toBe(false)
  forgetUserInTab(ME)
  expect(openedBeforeSend(ME, 'c7', undefined)).toBe(false)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'c7', undefined)).toBe(false)
  expect(openedBeforeSend(OTHER, 'c7', undefined)).toBe(true)
  reopenUser(ME)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'c7', undefined)).toBe(true)
})

it('ほかのタブでログアウトすると、その前に書いた印は消える/L23', () => {
  noteJumpSent(ME, 'c7')
  localStorage.setItem(logoutMarkKey(ME), '1')
  consumeLogoutMark(ME)
  expect(openedBeforeSend(ME, 'c7', undefined)).toBe(false)
})

it('覚えるのは列ごとに番号 1 つだけ。端末の時計が戻っても、番号は前より小さくならない/L24', () => {
  vi.useFakeTimers()
  vi.setSystemTime(2_000_000)
  const first = nextOpenOrder(ME)
  vi.setSystemTime(1_000)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'c7', first)).toBe(true)
  expect(openedBeforeSend(ME, 'c7', nextOpenOrder(ME))).toBe(false)
  noteJumpSent(ME, 'c7')
  expect(Object.keys((JSON.parse(sessionStorage.getItem('raisechat:sent-jumps:1') ?? '{}') as { sent: object }).sent)).toEqual(['c7'])
  // ほかの所で付いた番号（アドレスを打った時・ログアウトの前）も、一度見れば、そのあとに送った番号のほうが大きくなる。
  noteOpenOrder(ME, 9_000_000)
  noteJumpSent(ME, 'c7')
  expect(openedBeforeSend(ME, 'c7', 9_000_000)).toBe(true)
})

it('送った会話が 600 あり、送ったあとに途中を 600 回開いても、送る前の 1 件は最新、送ったあとの 1 件は全部途中/L31', () => {
  const old = nextOpenOrder(ME)
  for (let c = 1; c <= 600; c += 1) {
    noteJumpSent(ME, `c${c}`)
  }
  const later = Array.from({ length: 600 }, () => nextOpenOrder(ME))
  resetTabStore()
  expect([1, 300, 600].map((c) => openedBeforeSend(ME, `c${c}`, old))).toEqual([true, true, true])
  expect(later.filter((o) => openedBeforeSend(ME, 'c600', o))).toEqual([])
})
