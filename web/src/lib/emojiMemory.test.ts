// 絵文字の「最近使った絵文字」と肌の色の覚え（docs/matrix-emoji.md の 2.1・2.2・3・4、機能定義書の F-17）。
//
// 表の 1 マス = テスト 1 本。名前は「行 × 列」。期待は文書から決める（製品のコードの動きから作らない）。
// 画面がないと確かめられないこと（開いた窓の並びが動かない・色の当て方・描かない）は、ここでは「覚え」だけを見る。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as mem from './emojiMemory.ts'
import type { EmojiStamp, EmojiTone } from './emojiMemory.ts'
import * as guard from './tabGuard.ts'
import * as tabMemory from './tabMemory.ts'

// ---- 道具 ----

// 差し替える前の本物。「ほかのタブが書いた」は、このタブが書けなくてもできる。
const realSetItem = Storage.prototype.setItem
const realGetItem = Storage.prototype.getItem

const ME = 1
const OTHER = 2
const recentName = (u: number) => `raisechat:recent-emojis:${u}`
const toneName = (u: number) => `raisechat:emoji-tone:${u}`

const put = (name: string, raw: string) => realSetItem.call(localStorage, name, raw)
const putValue = (name: string, n: number, v: unknown) => put(name, JSON.stringify({ n, v }))
const raw = (name: string) => realGetItem.call(localStorage, name)
const stored = (name: string): unknown => {
  const text = raw(name)
  return text === null ? null : (JSON.parse(text) as unknown)
}
const count = (u: number) => Number(raw(guard.logoutMarkKey(u)) ?? '0')

function breakWrite() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('いっぱいです', 'QuotaExceededError')
  })
}
function breakReadWrite() {
  breakWrite()
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('読めません', 'SecurityError')
  })
}
const repair = () => vi.restoreAllMocks()

const note = (emoji: string, u = ME) => mem.noteEmojiUsed(mem.takeEmojiStamp(u), emoji)
const pick = (tone: EmojiTone, u = ME) => mem.writeEmojiTone(mem.takeEmojiStamp(u), tone)
const recent = (u = ME) => mem.readRecentEmojis(u)
const tone = (u = ME) => mem.readEmojiTone(u)

// このタブで「ログアウト」が成功した（LogoutButton と AuthProvider がすること）。
function logoutHere(u = ME) {
  tabMemory.forgetUserInTab(u)
  tabMemory.announceLogout(u)
  mem.setEmojiUser(null)
}
// ほかのタブがログアウトした（ほかのタブがしたことだけ。このタブへの知らせは tellThisTab）。
function otherTabLoggedOut(u = ME) {
  put(guard.logoutMarkKey(u), String(count(u) + 1))
  localStorage.removeItem(recentName(u))
  localStorage.removeItem(toneName(u))
}
function tellThisTab(u = ME) {
  tabMemory.receiveLogout(u)
  mem.setEmojiUser(null)
}
const expire = () => mem.setEmojiUser(null)
function login(u = ME) {
  tabMemory.consumeLogoutMark(u)
  guard.reopenUser(u)
  mem.setEmojiUser(u)
}
// 読み込み直し：ページの中の印が全部なくなる。置き場が使えるかどうかは変わらない。
function reload(u = ME) {
  mem.resetEmojiMemory()
  guard.resetTabGuard()
  mem.setEmojiUser(u)
}
const clearBrowserData = () => {
  localStorage.clear()
  sessionStorage.clear()
}

// 2 つ目のタブ：モジュールを読み直して、ページの中の印が別の写しを作る。
async function openTab() {
  vi.resetModules()
  return {
    mem: await import('./emojiMemory.ts'),
    guard: await import('./tabGuard.ts'),
    tabMemory: await import('./tabMemory.ts'),
  }
}
type Tab = Awaited<ReturnType<typeof openTab>>

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  mem.resetEmojiMemory()
  guard.resetTabGuard()
  mem.setEmojiUser(ME)
})
afterEach(() => vi.restoreAllMocks())

it('道具の確かめ：2 つ目のタブは、ページの中の印が別', async () => {
  const b = await openTab()
  expect(b.mem).not.toBe(mem)
  expire()
  expect(mem.takeEmojiStamp(ME).left).toBe(1)
  expect(b.mem.takeEmojiStamp(ME).left).toBe(0)
})

type Cell = () => void | Promise<void>
type Row = readonly [event: string, cells: readonly Cell[]]
const flatten = (columns: readonly string[], rows: readonly Row[]) =>
  rows.flatMap(([event, cells]) => {
    if (cells.length !== columns.length) {
      throw new Error(`表の「${event}」のマスが ${cells.length} 個`)
    }
    return cells.map((cell, i) => [`${event} × ${columns[i]}`, cell] as const)
  })

// ======== 2.1 「最近」の覚え ========

const NEW = '🆕'
const SKIN = '👍🏽'
const R1 = ['👍', '😀', '😁']
const R2 = ['👍', ...Array.from({ length: 15 }, (_, i) => `e${i}`)]
const MANY = Array.from({ length: 18 }, (_, i) => `m${i}`)
// R3 の形。good は、正しい中身（形の正しい文字・64 バイトまで・重なりは 1 つ・16 個まで）。
const R3: readonly { kind: string; text: string; good: string[] }[] = [
  {
    kind: '正しい中身が混ざる',
    text: JSON.stringify({ n: 0, v: ['👍', 5, null, '', '😀', '👍', 'x'.repeat(65), '\ud800', '😁', '😀'] }),
    good: ['👍', '😀', '😁'],
  },
  { kind: '長すぎる（18 個）', text: JSON.stringify({ n: 0, v: MANY }), good: MANY.slice(0, 16) },
  { kind: 'JSON でない', text: '{こわれ', good: [] },
  { kind: 'null', text: 'null', good: [] },
  { kind: '配列だけ', text: '["👍"]', good: [] },
  { kind: '回数がない', text: '{"v":["👍"]}', good: [] },
  { kind: '中身が配列でない', text: '{"n":0,"v":"👍"}', good: [] },
]
function eachR3(check: (form: (typeof R3)[number]) => void) {
  for (const form of R3) {
    put(recentName(ME), form.text)
    check(form)
  }
}

// それぞれの状態を作る。
const s = {
  r0: () => {},
  r1: () => putValue(recentName(ME), 0, R1),
  r2: () => putValue(recentName(ME), 0, R2),
  r4: () => {
    putValue(recentName(ME), 0, R1)
    put(guard.logoutMarkKey(ME), '1')
  },
  // 書けない（置き場に前の値がある）：使っても覚えず、前の値のまま（Q-607）。
  r5: () => {
    putValue(recentName(ME), count(ME), ['old1', 'old2'])
    breakWrite()
    note('page')
    expect(recent()).toEqual(['old1', 'old2'])
  },
  r5r: () => {
    putValue(recentName(ME), 0, ['old1', 'old2'])
    breakReadWrite()
    note('page2')
    note('page')
    expect(recent()).toEqual([])
  },
  r6: () => {
    putValue(recentName(ME), 0, R1)
    logoutHere()
  },
}

// R6 で何もしないこと（使っても、覚えも置き場も変わらない）。
function r6Unchanged(emoji: string) {
  s.r6()
  note(emoji)
  expect(raw(recentName(ME))).toBeNull()
  expect(recent()).toEqual([])
}

// 3 節「R0 に同じものはない」：開いた（0 個）→ ほかのタブが書く → 使う直前に読み直すので R1 の扱い。
const r0SameDash: Cell = async () => {
  const other = await openTab()
  expect(recent()).toEqual([])
  const stamp = mem.takeEmojiStamp(ME)
  other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), '👍')
  mem.noteEmojiUsed(stamp, '👍')
  expect(recent()).toEqual(['👍'])
}

// 3 節「ログアウトした人の画面は、ログインの画面に替わる」：知らせより先に押しても、窓を開いた時の印と回数がちがうので書かない。
const r6OpenDash: Cell = () => {
  s.r1()
  const stamp = mem.takeEmojiStamp(ME)
  otherTabLoggedOut()
  mem.noteEmojiUsed(stamp, NEW)
  expect(raw(recentName(ME))).toBeNull()
  tellThisTab()
  mem.noteEmojiUsed(stamp, NEW)
  expect(raw(recentName(ME))).toBeNull()
  expect(recent()).toEqual([])
}

// 3 節「新しい版が届くのは読み込み直した時で、その時は R6 ではない」。
const r6VersionDash: Cell = () => {
  s.r6()
  reload()
  note('\u{1FAFF}')
  expect(recent()).toEqual(['\u{1FAFF}'])
}

const R_COLUMNS = ['R0 なし', 'R1 1〜15', 'R2 16 個', 'R3 壊れた値', 'R4 前の回数', 'R5 書けない', 'R5r 読めない', 'R6 ログアウト済み']

// このタブでログアウト（返事待ち・失敗）：覚えは何も呼ばれない。「変わらない」。
function unchangedWhileLoggingOut(setup: () => void) {
  return () => {
    setup()
    const before = { list: recent(), text: raw(recentName(ME)) }
    guard.markLoggingOut(ME, true)
    expect({ list: recent(), text: raw(recentName(ME)) }).toEqual(before)
    guard.markLoggingOut(ME, false)
    expect({ list: recent(), text: raw(recentName(ME)) }).toEqual(before)
  }
}
const setupR3 = () => put(recentName(ME), R3[0]!.text)

function goneAfterLogoutHere() {
  logoutHere()
  expect(raw(recentName(ME))).toBeNull()
  expect(recent()).toEqual([])
}
function goneAfterOtherLogout() {
  otherTabLoggedOut()
  tellThisTab()
  expect(raw(recentName(ME))).toBeNull()
  expect(recent()).toEqual([])
}
// 入り直し：ログアウトしていたとき。
function noneAfterLogoutAndLogin(setup: () => void) {
  setup()
  logoutHere()
  login()
  expect(recent()).toEqual([])
}
// 入り直し：R1〜R3 は、ログアウトなら「なし」、ログインが切れただけなら「そのまま」。
function relogin(setup: () => void, kept: string[]) {
  setup()
  const stamp = mem.takeEmojiStamp(ME)
  expire()
  login()
  // ログインが切れたあとに届いた成功は数えない（F-17）。
  mem.noteEmojiUsed(stamp, NEW)
  expect(recent()).toEqual(kept)
  noneAfterLogoutAndLogin(setup)
}
// 別の人：その人の分だけ。前の人の印は使えない。
function otherPerson(setup: () => void) {
  setup()
  putValue(recentName(OTHER), 0, ['dog'])
  const stamp = mem.takeEmojiStamp(ME)
  expire()
  login(OTHER)
  mem.noteEmojiUsed(stamp, NEW)
  expect(stored(recentName(OTHER))).toEqual({ n: 0, v: ['dog'] })
  expect(recent(OTHER)).toEqual(['dog'])
  // 人の入れ替わりのあとに届いた成功は、前の人にも数えない（N2・R4）。
  expire()
  login()
  expect(recent()).not.toContain(NEW)
}
function afterReload(setup: () => void, kept: string[]) {
  setup()
  reload()
  expect(recent()).toEqual(kept)
}
function afterClear(setup: () => void) {
  setup()
  clearBrowserData()
  expect(recent()).toEqual([])
}
// データの版が上がる：データにない文字も、覚えに残る（描くときに外すのは画面の決まり）。
function keepsUnknown(setup: () => void) {
  setup()
  note('\u{1FAFF}')
  note(NEW)
  reload()
  expect(recent().slice(0, 2)).toEqual([NEW, '\u{1FAFF}'])
}

const recentRows: readonly Row[] = [
  [
    '新しい絵文字を使う',
    [
      () => {
        note(NEW)
        expect(recent()).toEqual([NEW])
        expect(stored(recentName(ME))).toEqual({ n: 0, v: [NEW] })
      },
      () => {
        s.r1()
        note(NEW)
        expect(recent()).toEqual([NEW, ...R1])
      },
      () => {
        s.r2()
        note(NEW)
        expect(recent()).toEqual([NEW, ...R2.slice(0, 15)])
      },
      () => {
        eachR3(({ kind, good }) => {
          note(NEW)
          expect(stored(recentName(ME)), kind).toEqual({ n: 0, v: [NEW, ...good].slice(0, 16) })
        })
      },
      () => {
        s.r4()
        note(NEW)
        expect(stored(recentName(ME))).toEqual({ n: 1, v: [NEW] })
      },
      () => {
        s.r5()
        note(NEW)
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        s.r5r()
        note(NEW)
        expect(recent()).toEqual([])
      },
      () => r6Unchanged(NEW),
    ],
  ],
  [
    '先頭と同じものを使う',
    [
      r0SameDash,
      () => {
        s.r1()
        note('👍')
        expect(recent()).toEqual(R1)
      },
      () => {
        s.r2()
        note('👍')
        expect(recent()).toEqual(R2)
      },
      () => {
        eachR3(({ kind, good }) => {
          const head = good[0]
          if (head === undefined) {
            return
          }
          note(head)
          expect(stored(recentName(ME)), kind).toEqual({ n: 0, v: good })
        })
      },
      () => {
        s.r4()
        note('👍')
        expect(stored(recentName(ME))).toEqual({ n: 1, v: ['👍'] })
      },
      () => {
        s.r5()
        note('old1')
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        s.r5r()
        note('old1')
        expect(recent()).toEqual([])
      },
      () => r6Unchanged('👍'),
    ],
  ],
  [
    '途中にあるものを使う',
    [
      r0SameDash,
      () => {
        s.r1()
        note('😀')
        expect(recent()).toEqual(['😀', '👍', '😁'])
      },
      () => {
        s.r2()
        note('e7')
        expect(recent()).toEqual(['e7', ...R2.filter((e) => e !== 'e7')])
      },
      () => {
        setupR3()
        note('😀')
        expect(stored(recentName(ME))).toEqual({ n: 0, v: ['😀', '👍', '😁'] })
      },
      () => {
        s.r4()
        note('😀')
        expect(stored(recentName(ME))).toEqual({ n: 1, v: ['😀'] })
      },
      () => {
        s.r5()
        note('old2')
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        s.r5r()
        note('old2')
        expect(recent()).toEqual([])
      },
      () => r6Unchanged('😀'),
    ],
  ],
  [
    '肌の色を変えたものを使う',
    [
      () => {
        note(SKIN)
        expect(recent()).toEqual([SKIN])
      },
      () => {
        s.r1()
        note(SKIN)
        expect(recent()).toEqual([SKIN, ...R1])
      },
      () => {
        s.r2()
        note(SKIN)
        expect(recent()).toEqual([SKIN, ...R2.slice(0, 15)])
      },
      () => {
        eachR3(({ kind, good }) => {
          note(SKIN)
          expect(stored(recentName(ME)), kind).toEqual({ n: 0, v: [SKIN, ...good].slice(0, 16) })
        })
      },
      () => {
        s.r4()
        note(SKIN)
        expect(stored(recentName(ME))).toEqual({ n: 1, v: [SKIN] })
      },
      () => {
        s.r5()
        note(SKIN)
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        s.r5r()
        note(SKIN)
        expect(recent()).toEqual([])
      },
      () => r6Unchanged(SKIN),
    ],
  ],
  [
    '窓を開く',
    [
      () => expect(recent()).toEqual([]),
      () => {
        s.r1()
        expect(recent()).toEqual(R1)
      },
      () => {
        s.r2()
        expect(recent()).toEqual(R2)
      },
      () => eachR3(({ kind, good }) => expect(recent(), kind).toEqual(good)),
      () => {
        s.r4()
        expect(recent()).toEqual([])
      },
      () => {
        s.r5()
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        s.r5r()
        expect(recent()).toEqual([])
      },
      r6OpenDash,
    ],
  ],
  [
    'ほかのタブが書く',
    [
      async () => {
        const other = await openTab()
        other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), 'x')
        expect(recent()).toEqual(['x'])
        note('y')
        expect(recent()).toEqual(['y', 'x'])
      },
      async () => {
        const other = await openTab()
        s.r1()
        other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), 'x')
        expect(recent()).toEqual(['x', ...R1])
        note('y')
        expect(recent()).toEqual(['y', 'x', ...R1])
      },
      async () => {
        const other = await openTab()
        s.r2()
        other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), 'x')
        note('y')
        expect(recent()).toEqual(['y', 'x', ...R2.slice(0, 14)])
      },
      async () => {
        const other = await openTab()
        setupR3()
        other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), 'x')
        expect(stored(recentName(ME))).toEqual({ n: 0, v: ['x', '👍', '😀', '😁'] })
        expect(recent()).toEqual(['x', '👍', '😀', '😁'])
      },
      async () => {
        const other = await openTab()
        s.r4()
        other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), 'x')
        expect(stored(recentName(ME))).toEqual({ n: 1, v: ['x'] })
        expect(recent()).toEqual(['x'])
      },
      () => {
        s.r5()
        putValue(recentName(ME), 0, ['x'])
        expect(recent()).toEqual(['x'])
      },
      () => {
        s.r5r()
        putValue(recentName(ME), 0, ['x'])
        expect(recent()).toEqual([])
        // また読めるようになったら、ほかのタブの分が出る（上書きしていない）。
        repair()
        expect(recent()).toEqual(['x'])
      },
      () => {
        s.r6()
        putValue(recentName(ME), 1, ['x'])
        note(NEW)
        expect(stored(recentName(ME))).toEqual({ n: 1, v: ['x'] })
      },
    ],
  ],
  [
    'このタブでログアウト（成功）',
    [
      () => goneAfterLogoutHere(),
      () => {
        s.r1()
        goneAfterLogoutHere()
      },
      () => {
        s.r2()
        goneAfterLogoutHere()
      },
      () => {
        setupR3()
        goneAfterLogoutHere()
      },
      () => {
        s.r4()
        goneAfterLogoutHere()
      },
      () => {
        s.r5()
        goneAfterLogoutHere()
        repair()
        expect(recent()).toEqual([])
      },
      () => {
        s.r5r()
        logoutHere()
        expect(recent()).toEqual([])
        repair()
        expect(recent()).toEqual([])
      },
      () => {
        // ほかのタブで先にログアウト → 入り直して使う → このタブの返事があとから届く。
        s.r6()
        putValue(recentName(ME), 1, ['x'])
        goneAfterLogoutHere()
      },
    ],
  ],
  [
    'このタブでログアウト（返事待ち・失敗）',
    [
      unchangedWhileLoggingOut(s.r0),
      unchangedWhileLoggingOut(s.r1),
      unchangedWhileLoggingOut(s.r2),
      unchangedWhileLoggingOut(setupR3),
      unchangedWhileLoggingOut(s.r4),
      unchangedWhileLoggingOut(s.r5),
      unchangedWhileLoggingOut(s.r5r),
      unchangedWhileLoggingOut(s.r6),
    ],
  ],
  [
    'ほかのタブでログアウト',
    [
      () => goneAfterOtherLogout(),
      () => {
        s.r1()
        goneAfterOtherLogout()
      },
      () => {
        s.r2()
        goneAfterOtherLogout()
      },
      () => {
        setupR3()
        goneAfterOtherLogout()
      },
      () => {
        s.r4()
        goneAfterOtherLogout()
      },
      () => {
        s.r5()
        const stamp = mem.takeEmojiStamp(ME)
        goneAfterOtherLogout()
        mem.noteEmojiUsed(stamp, NEW)
        repair()
        expect(recent()).toEqual([])
      },
      () => {
        // 回数も読めないので知らせが来ない。このページに控えがないので、残る分がない（同じ人が入り直しても出ない。Q-607）。
        s.r5r()
        const stamp = mem.takeEmojiStamp(ME)
        otherTabLoggedOut()
        login()
        mem.noteEmojiUsed(stamp, NEW)
        expect(recent()).toEqual([])
        repair()
        expect(recent()).toEqual([])
      },
      () => {
        s.r6()
        otherTabLoggedOut()
        tellThisTab()
        expect(raw(recentName(ME))).toBeNull()
        note(NEW)
        expect(recent()).toEqual([])
      },
    ],
  ],
  [
    '入り直す（同じ人）',
    [
      () => {
        expire()
        login()
        expect(recent()).toEqual([])
        noneAfterLogoutAndLogin(s.r0)
      },
      () => relogin(s.r1, R1),
      () => relogin(s.r2, R2),
      () => relogin(setupR3, ['👍', '😀', '😁']),
      () => {
        s.r4()
        login()
        expect(recent()).toEqual([])
      },
      () => {
        s.r5()
        expire()
        login()
        expect(recent()).toEqual(['old1', 'old2'])
        repair()
        noneAfterLogoutAndLogin(s.r5)
      },
      () => {
        s.r5r()
        expire()
        login()
        expect(recent()).toEqual([])
        repair()
        noneAfterLogoutAndLogin(s.r5r)
      },
      () => {
        s.r6()
        login()
        expect(recent()).toEqual([])
        note(NEW)
        expect(recent()).toEqual([NEW])
      },
    ],
  ],
  [
    '別の人が入る',
    [
      () => otherPerson(s.r0),
      () => otherPerson(s.r1),
      () => otherPerson(s.r2),
      () => otherPerson(setupR3),
      () => otherPerson(s.r4),
      () => {
        otherPerson(s.r5)
        expire()
        login()
        expect(recent()).toEqual(['old1', 'old2'])
      },
      () => {
        // 読めないので、どちらの人の分も出ない。
        s.r5r()
        expire()
        login(OTHER)
        expect(recent(OTHER)).toEqual([])
        expire()
        login()
        expect(recent()).toEqual([])
      },
      () => otherPerson(s.r6),
    ],
  ],
  [
    '読み込み直す',
    [
      () => afterReload(s.r0, []),
      () => afterReload(s.r1, R1),
      () => afterReload(s.r2, R2),
      () => afterReload(setupR3, ['👍', '😀', '😁']),
      () => afterReload(s.r4, []),
      () => afterReload(s.r5, ['old1', 'old2']),
      () => afterReload(s.r5r, []),
      () => {
        afterReload(s.r6, [])
        note(NEW)
        expect(recent()).toEqual([NEW])
        // 置き場に今の回数の分があれば R1。
        s.r6()
        putValue(recentName(ME), count(ME), ['x'])
        reload()
        expect(recent()).toEqual(['x'])
      },
    ],
  ],
  [
    'データの版が上がる',
    [
      () => expect(recent()).toEqual([]),
      () => keepsUnknown(s.r1),
      () => keepsUnknown(s.r2),
      () => keepsUnknown(setupR3),
      () => {
        s.r4()
        expect(recent()).toEqual([])
      },
      () => {
        // 前に書けた分に、データにない文字がある：そのまま残る。
        putValue(recentName(ME), 0, ['\u{1FAFF}', 'old1'])
        breakWrite()
        note(NEW)
        expect(recent()).toEqual(['\u{1FAFF}', 'old1'])
      },
      () => {
        s.r5r()
        note('\u{1FAFF}')
        expect(recent()).toEqual([])
      },
      r6VersionDash,
    ],
  ],
  [
    'ブラウザーのデータを消す',
    [
      () => afterClear(s.r0),
      () => afterClear(s.r1),
      () => afterClear(s.r2),
      () => afterClear(setupR3),
      () => afterClear(s.r4),
      () => afterClear(s.r5),
      () => {
        afterClear(s.r5r)
        repair()
        expect(recent()).toEqual([])
      },
      () => {
        s.r6()
        clearBrowserData()
        expect(recent()).toEqual([])
        note(NEW)
        expect(raw(recentName(ME))).toBeNull()
      },
    ],
  ],
]

describe('2.1 「最近」の覚え', () => {
  it.each(flatten(R_COLUMNS, recentRows))('%s', async (_name, cell) => {
    await cell()
  })
})

// ======== 2.2 肌の色の覚え ========

const T_COLUMNS = ['T0 元の色', 'T1 5 色のどれか', 'T2 壊れた値', 'T3 前の回数', 'T4 書けない・読めない', 'T5 ログアウト済み']

const T2 = [
  '{こわれ',
  'null',
  '3',
  '{"n":0}',
  '{"n":0,"v":6}',
  '{"n":0,"v":-1}',
  '{"n":0,"v":1.5}',
  '{"n":0,"v":"3"}',
  '{"v":3}',
]
function eachT2(check: (form: string) => void) {
  for (const form of T2) {
    put(toneName(ME), form)
    check(form)
  }
}
const t = {
  t0: () => {},
  t1: () => putValue(toneName(ME), 0, 3),
  t2: () => put(toneName(ME), '{"n":0,"v":6}'),
  t3: () => {
    putValue(toneName(ME), 0, 3)
    put(guard.logoutMarkKey(ME), '1')
  },
  t5: () => {
    putValue(toneName(ME), 0, 3)
    logoutHere()
  },
}
// T4 は「書けない」と「読めない」の 2 通り。置き場の前の色は 1。page を選んでも覚えず、old のまま（Q-607）。
const T4_KINDS = [
  { kind: '書けない', breaks: breakWrite, old: 1 },
  { kind: '読めない', breaks: breakReadWrite, old: 0 },
] as const
function eachT4(check: (form: (typeof T4_KINDS)[number]) => void, page: EmojiTone = 4) {
  for (const form of T4_KINDS) {
    repair()
    clearBrowserData()
    mem.resetEmojiMemory()
    guard.resetTabGuard()
    mem.setEmojiUser(ME)
    putValue(toneName(ME), 0, 1)
    form.breaks()
    pick(page)
    expect(tone(), form.kind).toBe(form.old)
    check(form)
  }
}

// 3 節：T5 の画面は、ログインの画面に替わる。知らせより先に押しても書かない。
const t5Dash: Cell = () => {
  t.t1()
  const stamp = mem.takeEmojiStamp(ME)
  otherTabLoggedOut()
  mem.writeEmojiTone(stamp, 5)
  mem.writeEmojiTone(stamp, 0)
  expect(raw(toneName(ME))).toBeNull()
  tellThisTab()
  mem.writeEmojiTone(stamp, 5)
  expect(raw(toneName(ME))).toBeNull()
  expect(tone()).toBe(0)
}
// 3 節：T2・T3 では元の色が選んであるので、押しても選び直しにならない。別の色 → 元の色なら、T1 の出来事になる。
function viaAnotherColor(setup: () => void) {
  setup()
  expect(tone()).toBe(0)
  pick(2)
  expect(tone()).toBe(2)
  pick(0)
  expect(tone()).toBe(0)
}

function toneGone(leave: () => void) {
  leave()
  expect(raw(toneName(ME))).toBeNull()
  expect(tone()).toBe(0)
}
const leaveHere = () => logoutHere()
const leaveOther = () => {
  otherTabLoggedOut()
  tellThisTab()
}
function toneOtherPerson(setup: () => void) {
  setup()
  putValue(toneName(OTHER), 0, 5)
  const stamp = mem.takeEmojiStamp(ME)
  expire()
  login(OTHER)
  mem.writeEmojiTone(stamp, 2)
  expect(tone(OTHER)).toBe(5)
  expect(raw(toneName(ME)) ?? '').not.toContain('"v":2')
}
function toneRelogin(setup: () => void, kept: number) {
  setup()
  const stamp = mem.takeEmojiStamp(ME)
  expire()
  login()
  mem.writeEmojiTone(stamp, 5)
  expect(tone()).toBe(kept)
  setup()
  logoutHere()
  login()
  expect(tone()).toBe(0)
}
function toneReload(setup: () => void, kept: number) {
  setup()
  reload()
  expect(tone()).toBe(kept)
}
function toneClear(setup: () => void) {
  setup()
  clearBrowserData()
  expect(tone()).toBe(0)
}
async function toneFromOtherTab(setup: () => void) {
  setup()
  const other: Tab = await openTab()
  other.mem.writeEmojiTone(other.mem.takeEmojiStamp(ME), 5)
  expect(tone()).toBe(5)
}
const OTHER_TONES: readonly EmojiTone[] = [1, 2, 4, 5]

const toneRows: readonly Row[] = [
  [
    '窓を開く',
    [
      () => expect(tone()).toBe(0),
      () => {
        for (const v of [1, 2, 3, 4, 5]) {
          putValue(toneName(ME), 0, v)
          expect(tone()).toBe(v)
        }
      },
      () => eachT2((form) => expect(tone(), form).toBe(0)),
      () => {
        t.t3()
        expect(tone()).toBe(0)
      },
      () => eachT4(({ kind, old }) => expect(tone(), kind).toBe(old)),
      t5Dash,
    ],
  ],
  [
    '同じ色を選ぶ',
    [
      () => {
        pick(0)
        expect(tone()).toBe(0)
      },
      () => {
        t.t1()
        pick(3)
        expect(tone()).toBe(3)
      },
      () => viaAnotherColor(t.t2),
      () => viaAnotherColor(t.t3),
      () =>
        eachT4(({ kind, old }) => {
          pick(old)
          expect(tone(), kind).toBe(old)
        }),
      t5Dash,
    ],
  ],
  [
    'ちがう色を選ぶ',
    [
      () => {
        for (const v of [1, 2, 3, 4, 5] as const) {
          pick(v)
          expect(tone()).toBe(v)
        }
      },
      () => {
        t.t1()
        for (const v of OTHER_TONES) {
          pick(v)
          expect(stored(toneName(ME))).toEqual({ n: 0, v })
        }
      },
      () =>
        eachT2((form) => {
          pick(2)
          expect(stored(toneName(ME)), form).toEqual({ n: 0, v: 2 })
        }),
      () => {
        t.t3()
        pick(2)
        expect(stored(toneName(ME))).toEqual({ n: 1, v: 2 })
      },
      () =>
        eachT4(({ kind, old }) => {
          pick(2)
          expect(tone(), kind).toBe(old)
        }),
      t5Dash,
    ],
  ],
  [
    '元の色を選ぶ',
    [
      () => {
        pick(0)
        expect(tone()).toBe(0)
      },
      () => {
        t.t1()
        pick(0)
        expect(tone()).toBe(0)
      },
      () => viaAnotherColor(t.t2),
      () => viaAnotherColor(t.t3),
      () =>
        eachT4(({ kind, old }) => {
          pick(0)
          expect(tone(), kind).toBe(old)
        }),
      t5Dash,
    ],
  ],
  [
    'ほかのタブが書く',
    [
      () => toneFromOtherTab(t.t0),
      () => toneFromOtherTab(t.t1),
      () => toneFromOtherTab(t.t2),
      () => toneFromOtherTab(t.t3),
      () =>
        eachT4(({ kind }) => {
          putValue(toneName(ME), 0, 5)
          expect(tone(), kind).toBe(kind === '書けない' ? 5 : 0)
        }),
      () => {
        t.t5()
        putValue(toneName(ME), 1, 5)
        pick(2)
        expect(stored(toneName(ME))).toEqual({ n: 1, v: 5 })
      },
    ],
  ],
  [
    'ログアウト・人が替わる・…（このタブでログアウト）',
    [
      () => toneGone(leaveHere),
      () => {
        t.t1()
        toneGone(leaveHere)
      },
      () => {
        t.t2()
        toneGone(leaveHere)
      },
      () => {
        t.t3()
        toneGone(leaveHere)
      },
      () =>
        eachT4(({ kind }) => {
          logoutHere()
          expect(tone(), kind).toBe(0)
          repair()
          expect(tone(), kind).toBe(0)
          expect(raw(toneName(ME)), kind).toBeNull()
        }),
      () => {
        t.t5()
        putValue(toneName(ME), 1, 5)
        toneGone(leaveHere)
      },
    ],
  ],
  [
    'ログアウト・人が替わる・…（ほかのタブでログアウト）',
    [
      () => toneGone(leaveOther),
      () => {
        t.t1()
        toneGone(leaveOther)
      },
      () => {
        t.t2()
        toneGone(leaveOther)
      },
      () => {
        t.t3()
        toneGone(leaveOther)
      },
      () =>
        eachT4(({ kind }) => {
          otherTabLoggedOut()
          if (kind === '書けない') {
            tellThisTab()
          } else {
            expire()
          }
          expect(tone(), kind).toBe(0)
        }),
      () => {
        t.t5()
        leaveOther()
        expect(raw(toneName(ME))).toBeNull()
        pick(2)
        expect(tone()).toBe(0)
      },
    ],
  ],
  [
    'ログアウト・人が替わる・…（人が替わる）',
    [
      () => toneOtherPerson(t.t0),
      () => toneOtherPerson(t.t1),
      () => toneOtherPerson(t.t2),
      () => toneOtherPerson(t.t3),
      () =>
        eachT4(({ kind, old }) => {
          expire()
          login(OTHER)
          expect(tone(OTHER), kind).toBe(0)
          expire()
          login()
          expect(tone(), kind).toBe(old)
        }),
      () => toneOtherPerson(t.t5),
    ],
  ],
  [
    'ログアウト・人が替わる・…（入り直す）',
    [
      () => toneRelogin(t.t0, 0),
      () => toneRelogin(t.t1, 3),
      () => toneRelogin(t.t2, 0),
      () => {
        t.t3()
        login()
        expect(tone()).toBe(0)
      },
      () => {
        eachT4(({ kind, old }) => {
          expire()
          login()
          expect(tone(), kind).toBe(old)
        })
        eachT4(({ kind }) => {
          logoutHere()
          login()
          expect(tone(), kind).toBe(0)
        })
      },
      () => {
        t.t5()
        login()
        expect(tone()).toBe(0)
        pick(2)
        expect(tone()).toBe(2)
      },
    ],
  ],
  [
    'ログアウト・人が替わる・…（読み込み直す）',
    [
      () => toneReload(t.t0, 0),
      () => toneReload(t.t1, 3),
      () => toneReload(t.t2, 0),
      () => toneReload(t.t3, 0),
      () =>
        eachT4(({ kind, old }) => {
          reload()
          expect(tone(), kind).toBe(old)
        }),
      () => {
        toneReload(t.t5, 0)
        pick(2)
        expect(tone()).toBe(2)
      },
    ],
  ],
  [
    'ログアウト・人が替わる・…（データを消す）',
    [
      () => toneClear(t.t0),
      () => toneClear(t.t1),
      () => toneClear(t.t2),
      () => toneClear(t.t3),
      () =>
        eachT4(({ kind }) => {
          clearBrowserData()
          expect(tone(), kind).toBe(0)
        }),
      () => {
        t.t5()
        clearBrowserData()
        pick(2)
        expect(raw(toneName(ME))).toBeNull()
        expect(tone()).toBe(0)
      },
    ],
  ],
]

describe('2.2 肌の色の覚え', () => {
  it.each(flatten(T_COLUMNS, toneRows))('%s', async (_name, cell) => {
    await cell()
  })

  it('書けない間に選んだ色は、書けるようになっても、ほかのタブが選んだ色を上書きしない（Q-607）', () => {
    putValue(toneName(ME), 0, 3)
    breakWrite()
    pick(4)
    putValue(toneName(ME), 0, 5)
    repair()
    expect(tone()).toBe(5)
  })
})

// ======== 4 節：手順 ========

describe('4 節の手順（覚えで書ける分）', () => {
  it('S1：👍 を付ける → 返事の前にログアウト → 入り直す → 成功の返事：「最近」は 0 個のまま', () => {
    const stamp = mem.takeEmojiStamp(ME)
    logoutHere()
    login()
    mem.noteEmojiUsed(stamp, '👍')
    expect(recent()).toEqual([])
    expect(raw(recentName(ME))).toBeNull()
  })

  it('S4：窓を開く → ほかのタブで 3 個使う → 窓の「最近」から選ぶ → 開き直す：ほかのタブの 3 個も残る', async () => {
    const other = await openTab()
    note('b')
    note('a')
    const stamp = mem.takeEmojiStamp(ME)
    const shown = recent()
    for (const emoji of ['x', 'y', 'z']) {
      other.mem.noteEmojiUsed(other.mem.takeEmojiStamp(ME), emoji)
    }
    // 開いたときに読んだ一覧は、手元で変わらない。
    expect(shown).toEqual(['a', 'b'])
    mem.noteEmojiUsed(stamp, 'b')
    expect(recent()).toEqual(['b', 'z', 'y', 'x', 'a'])
  })

  it('S10：1 つ使う → 書けなくなる → 使う → ほかのタブが使う → 書けるようになる → 使う → 読み込み直す：書けた分は全部残り、書けない間の分だけが入らない', () => {
    note('a')
    breakWrite()
    note('lost')
    putValue(recentName(ME), 0, ['x', 'a'])
    repair()
    note('b')
    reload()
    expect(recent()).toEqual(['b', 'x', 'a'])
  })
})

// ======== 4 節の最後：乱数で並べる（N1〜N4・N7） ========

// 種から決まる乱数（mulberry32）。
function random(seed: number) {
  let a = seed
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return (((x ^ (x >>> 14)) >>> 0) % n)
  }
}

// ---- 手本（文書の決まりだけで作る小さなモデル）----
type Entry<V> = { n: number; v: V }
type Person = { count: number; epoch: number; recent: Entry<string[]> | null; tone: Entry<number> | null }
type Page = {
  user: number | null
  // ログアウトの知らせが、まだ届いていない人。
  pending: number | null
  closed: Set<number>
  wiped: Map<number, number>
  left: Map<number, number>
}
type Stamp = { u: number; wiped: number; left: number; logouts: number }
type Held = { real: EmojiStamp; model: Stamp; emoji: string }

const newPage = (): Page => ({
  user: null,
  pending: null,
  closed: new Set(),
  wiped: new Map(),
  left: new Map(),
})

function runSeed(seed: number, tabs: Tab[], stats: { nonEmpty: number; longest: number; tones: number }) {
  const rand = random(seed)
  const log: string[] = []
  let writeBroken = false
  let readBroken = false
  const people = new Map<number, Person>(
    [ME, OTHER].map((u) => [u, { count: 0, epoch: 0, recent: null, tone: null }]),
  )
  const person = (u: number) => people.get(u)!
  const pages = tabs.map(newPage)
  const held: Held[][] = tabs.map(() => [])

  repair()
  clearBrowserData()
  for (const tab of tabs) {
    tab.mem.resetEmojiMemory()
    tab.guard.resetTabGuard()
  }

  const seen = (u: number) => (readBroken ? 0 : person(u).count)
  const applyBreak = () => {
    repair()
    if (readBroken) {
      breakReadWrite()
    } else if (writeBroken) {
      breakWrite()
    }
  }
  const stampOf = (page: Page, u: number): Stamp => ({
    u,
    wiped: page.wiped.get(u) ?? 0,
    left: page.left.get(u) ?? 0,
    logouts: seen(u),
  })
  const canWrite = (page: Page, st: Stamp) => {
    const now = stampOf(page, st.u)
    return !page.closed.has(st.u) && now.wiped === st.wiped && now.left === st.left && now.logouts === st.logouts
  }
  function read<V>(entry: Entry<V> | null, u: number): V | undefined {
    return !readBroken && entry !== null && entry.n === person(u).count ? entry.v : undefined
  }
  const readRecent = (u: number) => read(person(u).recent, u) ?? []
  const readTone = (u: number) => read(person(u).tone, u) ?? 0

  const setUser = (i: number, u: number | null) => {
    const page = pages[i]!
    if (page.user !== null && page.user !== u) {
      page.left.set(page.user, (page.left.get(page.user) ?? 0) + 1)
    }
    page.user = u
    tabs[i]!.mem.setEmojiUser(u)
  }
  const close = (page: Page, u: number) => {
    page.closed.add(u)
    page.wiped.set(u, (page.wiped.get(u) ?? 0) + 1)
  }
  const notify = (i: number) => {
    const page = pages[i]!
    const u = page.pending!
    page.pending = null
    close(page, u)
    tabs[i]!.tabMemory.receiveLogout(u)
    setUser(i, null)
  }

  const noteWith = (i: number, h: Held) => {
    const page = pages[i]!
    const u = h.model.u
    // 書けないときは、何も変わらない（Q-607）。
    if (canWrite(page, h.model) && !writeBroken) {
      const next = [h.emoji, ...readRecent(u).filter((e) => e !== h.emoji)].slice(0, 16)
      person(u).recent = { n: seen(u), v: next }
    }
    tabs[i]!.mem.noteEmojiUsed(h.real, h.emoji)
  }
  const toneWith = (i: number, h: Held, value: EmojiTone) => {
    const page = pages[i]!
    const u = h.model.u
    if (canWrite(page, h.model) && !writeBroken) {
      person(u).tone = { n: seen(u), v: value }
    }
    tabs[i]!.mem.writeEmojiTone(h.real, value)
  }
  // 窓を開く（＝印を取る）。絵文字には、人と「何回目のログアウトのあとか」を書いておく。
  const open = (i: number): Held => {
    const page = pages[i]!
    const u = page.user!
    return {
      real: tabs[i]!.mem.takeEmojiStamp(u),
      model: stampOf(page, u),
      emoji: `u${u}e${person(u).epoch}-${rand(40)}`,
    }
  }

  function step() {
    const i = rand(tabs.length)
    const page = pages[i]!
    const u = rand(2) + 1
    const usable = page.user !== null && page.pending === null
    // 3 個に 1 個の種は、使う手を多くする（16 個の上限に届くように）。
    const often = seed % 3 === 0 && rand(10) < 8
    switch (often ? (page.user === null ? 0 : 2) : rand(14)) {
      case 0:
      case 1: {
        if (page.pending !== null) {
          return
        }
        log.push(`タブ${i} に人${u} がログイン`)
        tabs[i]!.tabMemory.consumeLogoutMark(u)
        tabs[i]!.guard.reopenUser(u)
        page.closed.delete(u)
        setUser(i, u)
        return
      }
      case 2:
      case 3:
      case 4: {
        if (!usable) {
          return
        }
        const h = open(i)
        log.push(`タブ${i} で ${h.emoji} を使う`)
        noteWith(i, h)
        return
      }
      case 5: {
        if (!usable) {
          return
        }
        const h = open(i)
        log.push(`タブ${i} で返事待ち ${h.emoji}`)
        held[i]!.push(h)
        return
      }
      case 6: {
        const h = held[i]!.shift()
        if (h === undefined) {
          return
        }
        if (rand(2) === 0) {
          log.push(`タブ${i} に ${h.emoji} の返事`)
          noteWith(i, h)
        } else {
          const value = rand(6) as EmojiTone
          log.push(`タブ${i} の前の窓（人${h.model.u}）で肌の色 ${value}`)
          toneWith(i, h, value)
        }
        return
      }
      case 7: {
        if (!usable) {
          return
        }
        const value = rand(6) as EmojiTone
        log.push(`タブ${i} で肌の色 ${value}`)
        toneWith(i, open(i), value)
        return
      }
      case 8: {
        if (!usable) {
          return
        }
        const who = page.user!
        log.push(`タブ${i} で人${who} がログアウト`)
        tabs[i]!.tabMemory.forgetUserInTab(who)
        tabs[i]!.tabMemory.announceLogout(who)
        close(page, who)
        const p = person(who)
        p.recent = null
        p.tone = null
        p.epoch += 1
        if (!writeBroken) {
          p.count += 1
        }
        setUser(i, null)
        pages.forEach((other, j) => {
          if (j !== i && other.user === who) {
            other.pending = who
            // 回数を増やせなかったときは知らせが出ない：そのタブは「ログインが切れた」と分かる。
            if (writeBroken) {
              other.pending = null
              setUser(j, null)
            }
          }
        })
        return
      }
      case 9: {
        if (page.pending !== null) {
          log.push(`タブ${i} に知らせが届く`)
          notify(i)
        } else if (page.user !== null) {
          log.push(`タブ${i} のログインが切れる`)
          setUser(i, null)
        }
        return
      }
      case 10: {
        log.push(`タブ${i} を読み込み直す`)
        const who = page.pending === null ? page.user : null
        tabs[i]!.mem.resetEmojiMemory()
        tabs[i]!.guard.resetTabGuard()
        pages[i] = newPage()
        held[i] = []
        if (who !== null) {
          setUser(i, who)
        }
        return
      }
      case 11: {
        const mode = rand(4)
        writeBroken = mode === 1 || mode === 2
        readBroken = mode === 2
        log.push(`置き場：${readBroken ? '読めない・書けない' : writeBroken ? '書けない' : '使える'}`)
        applyBreak()
        return
      }
      case 12: {
        const p = person(u)
        const kind = rand(3)
        log.push(`人${u} の置き場を壊す（${kind}）`)
        if (kind === 0) {
          put(recentName(u), '{こわれ')
          p.recent = null
          put(toneName(u), '{こわれ')
          p.tone = null
        } else if (kind === 1) {
          put(recentName(u), '{"n":0,"v":"文字"}')
          p.recent = null
          put(toneName(u), '{"n":0,"v":9}')
          p.tone = null
        } else if (p.recent !== null) {
          const good = p.recent.v
          putValue(recentName(u), p.recent.n, [7, '', ...good, ...good, 'x'.repeat(65)])
        }
        return
      }
      default: {
        // ブラウザーのデータを消す。届いていない知らせは、先に届ける。
        if (rand(4) !== 0) {
          return
        }
        log.push('ブラウザーのデータを消す')
        pages.forEach((other, j) => {
          if (other.pending !== null) {
            notify(j)
          }
        })
        clearBrowserData()
        for (const p of people.values()) {
          p.count = 0
          p.recent = null
          p.tone = null
        }
      }
    }
  }

  function check() {
    pages.forEach((page, i) => {
      const u = page.user
      if (u === null || page.pending !== null) {
        return
      }
      const list = tabs[i]!.mem.readRecentEmojis(u)
      stats.nonEmpty += list.length > 0 ? 1 : 0
      stats.longest = Math.max(stats.longest, list.length)
      stats.tones += tabs[i]!.mem.readEmojiTone(u) > 0 ? 1 : 0
      // N1
      expect(list.length).toBeLessThanOrEqual(16)
      expect(new Set(list).size).toBe(list.length)
      // N3・N4：出るのは、この人の、今のログアウトの回のあとに使ったものだけ。
      for (const emoji of list) {
        expect(emoji.startsWith(`u${u}e${person(u).epoch}-`), `${emoji} が人${u} に出た`).toBe(true)
      }
      // N1・N2（順番）
      expect(list, `タブ${i} の「最近」`).toEqual(readRecent(u))
      expect(tabs[i]!.mem.readEmojiTone(u), `タブ${i} の肌の色`).toBe(readTone(u))
    })
  }

  try {
    for (let n = 0; n < 40; n++) {
      step()
      check()
    }
  } catch (error) {
    throw new Error(`種 ${seed} で失敗。手順：\n${log.map((l, n) => `${n + 1}. ${l}`).join('\n')}\n${String(error)}`, {
      cause: error,
    })
  } finally {
    repair()
  }
}

describe('乱数で並べる（N1〜N4・N7）', () => {
  it('2 人 × 2 つのタブ、種 60 個 × 40 手', async () => {
    const first = { mem, guard, tabMemory }
    const tabs: Tab[] = [first, await openTab()]
    const stats = { nonEmpty: 0, longest: 0, tones: 0 }
    for (let seed = 1; seed <= 60; seed++) {
      runSeed(seed, tabs, stats)
    }
    // 手順が空回りしていないこと（覚えが何度も出ている）。
    expect(stats.longest).toBe(16)
    expect(stats.tones).toBeGreaterThan(100)
    expect(stats.nonEmpty).toBeGreaterThan(500)
  })
})
