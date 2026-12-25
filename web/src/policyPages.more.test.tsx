import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.tsx'
import { AppRouter } from './AppRouter.tsx'
import { appRoutes } from './appRoutes.tsx'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import { json, loggedIn, notLoggedIn, pending, returnToTab, simulateLogoutInOtherTab, stubServer, type Handler } from './test/helpers.tsx'
import { LocationProbe } from './test/LocationProbe.tsx'
import { installWatch, makeWorld, removeWatch, settle, watch } from './test/mentionWorld.tsx'

// プライバシーポリシー（S-09）・利用規約（S-10）の、今回（Q-370〜Q-376）設計書に足した決まりのテスト。
// 前の担当の policyPages.test.tsx に足す分。根拠は設計書だけ：
//   画面設計書「S-09 プライバシーポリシー・S-10 利用規約（A-20）」の箇条書き（開いたときの位置・フォーカス・同じ所へのリンク・幅）、
//   同じ節の「表 1 の続き」「表に足した行」、「4.8 組み合わせの表」の S-09・S-10 の行（3 つの表）、要件定義書の Q-372・Q-374。
//
// このファイルの構成：
//   [表1の続き]  5 つの状態 × 6 つの出来事 = 30 マス。1 マス 1 本。名前は「[表1の続き 行：… × 列：…]」。
//   [表に足した行] BroadcastChannel がないブラウザ × 開いた・離れた = 2 マス。名前は「[表に足した行 …]」。
//   [4.8 表1]    S-09・S-10 の行 × 9 列（「←」・戻る・広げる・狭める・消えた/抜けた・退出・通知を押した・読み込み直し・ワークスペースを切り替える）。
//   [4.8 表2]    × 6 列（進む・中へ進む・知らせの「閉じる」・ログイン切れ・つながり直し・ほかのタブのログアウト/別の人）。
//   [4.8 表3]    × 3 列（スレッドの親が消えた・2 回押し・返事が遅れて届く）。
//                4.8 は、S-09（プライバシーポリシー）・S-10（利用規約）の 2 つで、スマホの幅（375px）で動かす。
//   [箇条書き]   開いたときの位置・戻る進むの位置・読み込み直しはブラウザ任せ・フォーカス・同じ所へのリンクは置き換え・表の枠。
//
// 「起きない」「なし」のマスの扱い：確かめられるもの（その部品が画面にない・線を張らない・何も送らない）は確かめる（テスト名に「起きない」「なし」）。
// 確かめられないものは、ここに行・列・理由を書く（表の理由をそのまま写す）：
//   表1の続き：起きない・なしのマスはない（30 マスどれも動きがある）。
//   4.8 表1 × 退出になった：起きない（ワークスペースの中の画面ではない＝退出の知らせを受ける線がない）→ 線を張らないことを確かめる
//   4.8 表1 × 開いている会話が消えた・抜けた：起きない（同上）→ 同上
//   4.8 表1 × 通知を押した：起きない（このタブには通知を出す部品がない。F-42）→ 通知を 1 つも作らない・許可も聞かないことを確かめる
//   4.8 表2 × 知らせの「閉じる」：起きない（知らせの枠がない）→ 枠・「閉じる」がないことを確かめる
//   4.8 表2 × つながり直し：起きない（このタブは線を張らない）→ 線を張らないことを確かめる
//   4.8 表3 × スレッドの親が消えた：起きない（スレッドがない）→ スレッドの部品がないことを確かめる
//   4.8 表3 × 返事が遅れて届く：起きない（サーバーに聞かない）→ ログインの確かめ以外の通信がないことを確かめる
//   このテストの環境（jsdom）で確かめられないもの：本文の幅（最大 720px・真ん中・スマホで左右 16px）・表の横スクロール・色・
//   本物のブラウザーのスクロール（この画面は window.scrollTo・scrollIntoView の呼ばれ方と window.scrollY の偽物で確かめる。Playwright で見る）。

// ---------------------------------------------------------------------
// 本文（本物の docs）
// ---------------------------------------------------------------------

const docsDir = `${resolve(process.cwd(), '..', 'docs').replaceAll('\\', '/')}/`
const DOCS = {
  privacy: { text: readFileSync(`${docsDir}privacy-policy.md`, 'utf8'), title: 'プライバシーポリシー', path: '/privacy', other: '利用規約', otherPath: '/terms' },
  terms: { text: readFileSync(`${docsDir}terms.md`, 'utf8'), title: '利用規約', path: '/terms', other: 'プライバシーポリシー', otherPath: '/privacy' },
} as const
type Kind = keyof typeof DOCS
const KINDS: Kind[] = ['privacy', 'terms']
const h2Of = (k: Kind) => [...DOCS[k].text.matchAll(/^## (.+)$/gm)].map((m) => m[1] as string)

// ---------------------------------------------------------------------
// 道具：画面を出す（場所の札を 1 つずつ変える）・位置の偽物・心拍を聞く
// ---------------------------------------------------------------------

let router: ReturnType<typeof createMemoryRouter>
// 場所の札（location.key）は、テストごとに変える（画面の「最後に見ていた位置」の覚えは、札ごと。札が同じだと前のテストの覚えを読んでしまう）。
let keySeq = 0

function mount(path: string) {
  const hashAt = path.indexOf('#')
  const pathname = hashAt < 0 ? path : path.slice(0, hashAt)
  const hash = hashAt < 0 ? '' : path.slice(hashAt)
  router = createMemoryRouter(
    appRoutes(
      <>
        <App />
        <LocationProbe />
      </>,
    ),
    { initialEntries: [{ pathname, search: '', hash, key: `more-${++keySeq}` }] },
  )
  return render(<AppRouter router={router} />)
}

const hashNow = () => decodeURIComponent(router.state.location.hash)
const pathNow = () => router.state.location.pathname
const back = async () => {
  await act(async () => {
    await router.navigate(-1)
  })
}
const forward = async () => {
  await act(async () => {
    await router.navigate(1)
  })
}

// 偽物の BroadcastChannel。同じ名前のものどうしに、別のタブとして知らせが届く。
class FakeBroadcastChannel {
  static all: FakeBroadcastChannel[] = []
  name: string
  onmessage: ((event: MessageEvent) => void) | null = null
  constructor(name: string) {
    this.name = name
    FakeBroadcastChannel.all.push(this)
  }
  postMessage(data: unknown): void {
    for (const other of FakeBroadcastChannel.all) {
      if (other !== this && other.name === this.name) {
        queueMicrotask(() => other.onmessage?.({ data } as MessageEvent))
      }
    }
  }
  close(): void {
    FakeBroadcastChannel.all = FakeBroadcastChannel.all.filter((c) => c !== this)
  }
}

let heard: boolean[] = []
let listener: FakeBroadcastChannel | null = null
const sentTrue = () => heard.includes(true)

class FakeNotification {
  static permission = 'granted'
  static instances: FakeNotification[] = []
  static requestPermission = vi.fn(async () => 'granted')
  onclick: ((e: Event) => void) | null = null
  title: string
  options: NotificationOptions | undefined
  constructor(title: string, options?: NotificationOptions) {
    this.title = title
    this.options = options
    FakeNotification.instances.push(this)
  }
  close(): void {}
}

// ---- スクロールの位置の偽物 ----
// 本物のブラウザーのように：window.scrollY が今の位置。scrollTo・scrollIntoView で位置が変わり、
// スクロールの知らせ（scroll）は、そのあとの次の動きで届く（その場では届かない。画面の覚えが、場所の札を替える前に上書きされないか見るため）。
let scrollY = 0
const later = () => {
  setTimeout(() => window.dispatchEvent(new Event('scroll')), 0)
}
// 人が（または本物のブラウザーが）スクロールした。
function userScroll(y: number) {
  scrollY = y
  act(() => {
    window.dispatchEvent(new Event('scroll'))
  })
}
const SCROLLED_INTO_VIEW_AT = 700
const scrollToCalls = () => vi.mocked(window.scrollTo).mock.calls.map((c) => [(c as unknown[])[0], (c as unknown[])[1]])
const intoViewContexts = () => vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[]
const clearScrollCalls = () => {
  vi.mocked(window.scrollTo).mockClear()
  vi.mocked(Element.prototype.scrollIntoView).mockClear()
}

const savedWidth = window.innerWidth
function setWidth(px: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: px })
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
  watch.focus = true
  FakeBroadcastChannel.all = []
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
  heard = []
  listener = new FakeBroadcastChannel('raisechat-tab-watch')
  listener.onmessage = (e) => {
    heard.push((e.data as { watched: boolean }).watched)
  }
  FakeNotification.instances = []
  FakeNotification.requestPermission.mockClear()
  vi.stubGlobal('Notification', FakeNotification)
  scrollY = 0
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY })
  Element.prototype.scrollIntoView = vi.fn(function () {
    // 本物のブラウザーは、位置が変わらなければ scroll の知らせを出さない。
    if (scrollY !== SCROLLED_INTO_VIEW_AT) {
      scrollY = SCROLLED_INTO_VIEW_AT
      later()
    }
  })
  vi.spyOn(window, 'scrollTo').mockImplementation(((...args: unknown[]) => {
    const first = args[0]
    const next = typeof first === 'object' && first !== null ? ((first as { top?: number }).top ?? 0) : ((args[1] as number | undefined) ?? 0)
    if (next !== scrollY) {
      scrollY = next
      later()
    }
  }) as typeof window.scrollTo)
  document.title = 'RaiseChat'
})

afterEach(() => {
  listener?.close()
  removeWatch()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  Reflect.deleteProperty(window, 'scrollY')
  Reflect.deleteProperty(performance, 'getEntriesByType')
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: savedWidth })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- ログインの状態（表の行） ----

type Row = 'out' | 'checking' | 'down' | 'in1' | 'in0'
const meMode = { v: 'out' as 'out' | 'in' | 'other' | 'down' | 'expired' | 'pending' }
let gate = pending()
const jiroMe = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const meHandler: Handler = (body) => {
  switch (meMode.v) {
    case 'out':
    case 'expired':
      return notLoggedIn(body)
    case 'in':
      return loggedIn(body)
    case 'other':
      return json(200, { user: jiroMe })
    case 'down':
      return Promise.reject(new TypeError('Failed to fetch'))
    case 'pending':
      return gate.handler(body)
  }
}

function arrange(row: Row) {
  gate = pending()
  meMode.v = row === 'checking' ? 'pending' : row === 'down' ? 'down' : row === 'out' ? 'out' : 'in'
  if (row === 'in1') {
    const w = makeWorld({ dms: [] })
    w.on('GET /api/me', meHandler)
    return
  }
  stubServer({ 'GET /api/me': meHandler })
}

const ROWS: Row[] = ['out', 'checking', 'down', 'in1', 'in0']
const ROW_NAME: Record<Row, string> = {
  out: 'ログインしていない',
  checking: 'ログインを確かめている途中',
  down: 'サーバーに届かない',
  in1: 'ログインしている（ワークスペース 1 個以上）',
  in0: 'ログインしている（ワークスペース 0 個）',
}
const fetched = () => vi.mocked(globalThis.fetch).mock.calls.map((c) => String(c[0]))

// ---- 画面の部品 ----

const pageEl = (k: Kind) => document.querySelector(`[data-page="${k}"]`) as HTMLElement | null
const h1 = (k: Kind) => screen.findByRole('heading', { level: 1, name: DOCS[k].title })
const exitLink = () => screen.getByRole('link', { name: '最初の画面へ' })
const otherLink = (k: Kind) => screen.getAllByRole('link', { name: DOCS[k].other })[0] as HTMLElement
const toc = () => screen.getByLabelText('目次')
const tocLink = (name: string) => within(toc()).getByRole('link', { name })
const headingOf = (name: string) => screen.getByRole('heading', { name })
// 本文の中のリンク（出口の行・目次のものではない）。
const bodyLink = (k: Kind, name: string) => {
  const title = screen.getByRole('heading', { level: 1, name: DOCS[k].title })
  const found = screen
    .getAllByRole('link', { name })
    .filter((a) => !toc().contains(a) && title.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)
  expect(found.length, `本文の中の「${name}」のリンク`).toBeGreaterThan(0)
  return found[0] as HTMLElement
}

async function open(k: Kind, row: Row = 'out', suffix = '') {
  arrange(row)
  const r = mount(`${DOCS[k].path}${suffix}`)
  await h1(k)
  return r
}

async function quiet(ms = 60) {
  await settle(ms)
}

// 修飾キー・中ボタンで押す（この画面は動かない）。
function modifiedClicks(el: HTMLElement) {
  const seen: boolean[] = []
  const record = (e: Event) => {
    seen.push(e.defaultPrevented)
    if (e.target instanceof Element && e.target.closest('a') !== null) {
      e.preventDefault()
    }
  }
  document.addEventListener('click', record)
  for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }]) {
    fireEvent.click(el, init)
  }
  fireEvent(el, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
  document.removeEventListener('click', record)
  return seen
}

// ---- 「読み込み直し・アプリの外から戻る」：ページを読み込んだ最初のページ（画面の持つ「最初に出したページか」の印が立ったまま）で開く ----
// 画面は、アプリを読み込んでから最初に出したページかを、部品の外の印で持つ。同じファイルの中の前のテストが印を下ろすので、
// 部品を読み直した（モジュールを作り直した）画面で、読み込んだばかりのタブを作る。
async function openAsFreshDocument(row: Row, path: string, navigationType: 'reload' | 'back_forward' | 'navigate') {
  arrange(row)
  Object.defineProperty(performance, 'getEntriesByType', {
    configurable: true,
    value: (type: string) => (type === 'navigation' ? [{ type: navigationType }] : []),
  })
  vi.resetModules()
  const { createMemoryRouter: freshCreate } = await import('react-router')
  const { default: FreshApp } = await import('./App.tsx')
  const { AppRouter: FreshRouter } = await import('./AppRouter.tsx')
  const { appRoutes: freshRoutes } = await import('./appRoutes.tsx')
  const hashAt = path.indexOf('#')
  const pathname = hashAt < 0 ? path : path.slice(0, hashAt)
  const hash = hashAt < 0 ? '' : path.slice(hashAt)
  const r = freshCreate(freshRoutes(<FreshApp />), { initialEntries: [{ pathname, search: '', hash, key: `fresh-${++keySeq}` }] })
  router = r as unknown as typeof router
  render(<FreshRouter router={r} />)
  await screen.findByRole('heading', { level: 1 })
  await quiet(80)
}

const isHeading = (el: Element | null) => /^H[1-6]$/.test(el?.tagName ?? '')

// ======================================================================
// [表1の続き] 5 つの状態 × 6 つの出来事
// ======================================================================

const COL = {
  forward: 'ブラウザの「進む」',
  link: '本文の中のリンク（ページの中の見出し・もう片方のページの見出し）',
  modified: 'Ctrl・中ボタンなどで押した',
  enter: 'Enter を押したまま（キーの繰り返し）',
  visible: 'タブが見えなくなった・また見えた',
  reload: '読み込み直したときの位置',
} as const
const cell = (row: Row, col: string, what: string) => `[表1の続き 行：${ROW_NAME[row]} × 列：${col}] ${what}`

describe('[表1の続き] ブラウザの「進む」', () => {
  const what = '次の場所へ。その場所で最後に見ていた位置に戻す（Q-372）'
  for (const row of ROWS) {
    it(cell(row, COL.forward, what), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      await quiet()
      userScroll(400) // 場所 A で 400 まで読んだ
      await user.click(tocLink('窓口'))
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      await quiet() // 移った先 B で、ブラウザーが見出しへ動かした位置が、B の位置になる
      userScroll(900) // B で 900 まで読んだ
      await back()
      await waitFor(() => expect(hashNow()).toBe(''))
      expect(scrollToCalls().at(-1)).toEqual([0, 400])
      await quiet()
      clearScrollCalls()
      await forward()
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      expect(scrollToCalls().at(-1)).toEqual([0, 900])
      // 戻るのではなく進んだ位置を使うので、見出しへは動かし直さない（B で読んでいた位置を上書きしない）。
      expect(intoViewContexts()).toEqual([])
      expect(pathNow()).toBe('/privacy')
    })
  }
})

describe('[表1の続き] 本文の中のリンク', () => {
  const what = 'ページの中：その見出しへ（同じタブ・履歴に 1 つ足す。同じ所なら置き換える）。もう片方のページの見出し：そのページのその見出しへ'
  for (const row of ROWS) {
    it(cell(row, COL.link, what), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      // ページの中の見出しへ：履歴に 1 つ足す（PUSH）。フォーカスもその見出しへ。
      await user.click(bodyLink('privacy', '窓口'))
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      expect(router.state.historyAction).toBe('PUSH')
      expect(document.activeElement).toBe(headingOf('窓口'))
      expect(intoViewContexts()).toContain(headingOf('窓口'))
      // 同じ所のリンクをもう一度：置き換え（履歴に足さない）。
      fireEvent.click(bodyLink('privacy', '窓口'))
      await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'))
      expect(hashNow()).toBe('#窓口')
      await back()
      await waitFor(() => expect(hashNow()).toBe(''))
      // もう片方のページの見出しへ（利用規約の本文の「窓口」→ /privacy#窓口）。
      await user.click(otherLink('privacy'))
      await waitFor(() => expect(pathNow()).toBe('/terms'))
      await h1('terms')
      await user.click(bodyLink('terms', '窓口'))
      await waitFor(() => expect(pathNow()).toBe('/privacy'))
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      await waitFor(() => expect(document.activeElement).toBe(headingOf('窓口')))
      expect(document.title).toBe('プライバシーポリシー - RaiseChat')
      await back()
      await waitFor(() => expect(pathNow()).toBe('/terms'))
      await back()
      await waitFor(() => expect(pathNow()).toBe('/privacy'))
      expect(hashNow()).toBe('')
    })
  }
})

describe('[表1の続き] Ctrl・中ボタンなどで押した', () => {
  const what = 'このタブは動かず、2 回押しにも数えない（U-01）'
  for (const row of ROWS) {
    it(cell(row, COL.modified, what), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      await quiet()
      const before = { path: pathNow(), hash: hashNow(), active: document.activeElement, scroll: scrollToCalls().length }
      // 目次・本文の中のリンク・もう片方のページ・出口：どれも、ブラウザに任せる（この画面は止めない・動かさない）。
      for (const el of [tocLink('窓口'), bodyLink('privacy', '窓口'), otherLink('privacy'), exitLink()]) {
        const seen = modifiedClicks(el)
        expect(seen.length).toBeGreaterThan(0)
        expect(seen.every((p) => !p), '画面が止めていない').toBe(true)
      }
      await quiet()
      expect(pathNow()).toBe(before.path)
      expect(hashNow()).toBe(before.hash)
      expect(document.activeElement).toBe(before.active)
      expect(scrollToCalls()).toHaveLength(before.scroll)
      expect(sentTrue()).toBe(false)
      // 数えていないので、そのあとのふつうの 1 回は動く（本文の中のリンクで）。
      await user.click(bodyLink('privacy', '窓口'))
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
    })
  }
})

describe('[表1の続き] Enter を押したまま（キーの繰り返し）', () => {
  const what = '1 回目で移り、フォーカスが移った先の見出しへ移るので、2 回目以降はリンクに当たらない'
  for (const row of ROWS) {
    it(cell(row, COL.enter, what), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      // 目次のリンクにフォーカスを置いて、Enter を押したまま（繰り返し 5 回）。
      act(() => {
        tocLink('窓口').focus()
      })
      await user.keyboard('{Enter>5/}')
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      await quiet()
      expect(document.activeElement).toBe(headingOf('窓口'))
      // 履歴に足されたのは 1 つだけ：1 つ戻ると、印のない場所。
      await back()
      await waitFor(() => expect(hashNow()).toBe(''))
      expect(pathNow()).toBe('/privacy')
      // もう片方のページへのリンクでも同じ：1 回だけ移り、フォーカスはページの名前の見出しへ。
      act(() => {
        otherLink('privacy').focus()
      })
      await user.keyboard('{Enter>5/}')
      await waitFor(() => expect(pathNow()).toBe('/terms'))
      await quiet()
      expect(document.activeElement).toBe(await h1('terms'))
      await back()
      await waitFor(() => expect(pathNow()).toBe('/privacy'))
    })
  }
})

describe('[表1の続き] タブが見えなくなった・また見えた', () => {
  const what = '心拍は送らないまま（見えても「見られている」と送らない。Q-352）'
  for (const row of ROWS) {
    it(cell(row, COL.visible, what), async () => {
      await open('privacy', row)
      await quiet(150)
      expect(sentTrue()).toBe(false)
      watch.visible = false
      watch.focus = false
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('blur'))
      await quiet(150)
      expect(sentTrue()).toBe(false)
      watch.visible = true
      watch.focus = true
      document.dispatchEvent(new Event('visibilitychange'))
      await returnToTab()
      await quiet(300)
      // また見えても、このページを出している間は「見られている」と送らない。「見られていない」はすぐ送っている。
      expect(sentTrue()).toBe(false)
      expect(heard).toContain(false)
      expect(pathNow()).toBe('/privacy')
      expect(document.title).toBe('プライバシーポリシー - RaiseChat')
    })
  }
})

describe('[表1の続き] 読み込み直したときの位置', () => {
  const what = 'ブラウザが覚えた位置（Q-372）。画面はページの頭へ飛ばさず・見出しへも動かさない'
  for (const row of ROWS) {
    it(cell(row, COL.reload, what), async () => {
      await openAsFreshDocument(row, '/privacy', 'reload')
      expect(pathNow()).toBe('/privacy')
      expect(scrollToCalls()).toEqual([])
      expect(intoViewContexts()).toEqual([])
      expect(isHeading(document.activeElement)).toBe(false)
      expect(sentTrue()).toBe(false)
    })
  }
})

// ======================================================================
// [表に足した行] ブラウザの違い：タブどうしの連絡の線（BroadcastChannel）がない
// ======================================================================

describe('[表に足した行] BroadcastChannel がないブラウザ', () => {
  const noChannel = () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    expect(typeof BroadcastChannel).toBe('undefined')
  }

  it('[表に足した行 行：BroadcastChannel がない × 列：開いた] 何も送らない（線がないので、ほかのタブは知りようがない。F-42 と同じ）。本文は出る・画面は壊れない', async () => {
    noChannel()
    await open('privacy', 'in1')
    await quiet(200)
    expect(heard).toEqual([])
    expect(pageEl('privacy')).not.toBeNull()
    expect(screen.queryByText('画面の表示に失敗しました。最初の画面から開き直してください。')).not.toBeInTheDocument()
    expect(document.title).toBe('プライバシーポリシー - RaiseChat')
  })

  it('[表に足した行 行：BroadcastChannel がない × 列：離れた] 何も送らない。離れても画面は壊れず、移る・題が戻る', async () => {
    const user = userEvent.setup()
    noChannel()
    await open('privacy', 'in0')
    await user.click(exitLink())
    await waitFor(() => expect(pathNow()).toBe('/workspaces/new'))
    await quiet(300)
    expect(heard).toEqual([])
    expect(document.title).toBe('RaiseChat')
    expect(screen.queryByText('画面の表示に失敗しました。最初の画面から開き直してください。')).not.toBeInTheDocument()
  })
})

// ======================================================================
// [4.8] 組み合わせの表（いまいる画面 × 起きた出来事）の S-09・S-10 の行。スマホの幅（375px）で
// ======================================================================

describe.each(KINDS)('[4.8] S-09・S-10 の行（375px）：%s', (k) => {
  const doc = DOCS[k]
  const name = (table: string, col: string, what: string) => `[4.8 ${table} 行：S-09・S-10（${doc.title}） × 列：${col}] ${what}`
  const phone = async (row: Row = 'out') => {
    setWidth(375)
    return open(k, row)
  }
  const someH2 = () => h2Of(k)[2] as string

  // ---- 表 1：「←」・戻る・広げる・狭める・消えた/抜けた・退出・通知を押した・読み込み直し・ワークスペースを切り替える ----

  it(name('表1', '「←」', 'なし（上の出口の行で移る）。「一覧へ戻る」の「←」はなく、出口の行で移れる'), async () => {
    await phone('in0')
    expect(screen.queryByRole('button', { name: '一覧へ戻る' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '一覧へ戻る' })).not.toBeInTheDocument()
    const user = userEvent.setup()
    await user.click(exitLink())
    await waitFor(() => expect(pathNow()).toBe('/workspaces/new'))
  })

  it(name('表1', 'ブラウザの「戻る」', '前の場所。そのページで最後に見ていた位置に戻す（Q-372）'), async () => {
    const user = userEvent.setup()
    await phone()
    await quiet()
    userScroll(520)
    await user.click(tocLink(someH2()))
    await waitFor(() => expect(hashNow()).toBe(`#${someH2()}`))
    await quiet()
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(scrollToCalls().at(-1)).toEqual([0, 520])
    expect(pathNow()).toBe(doc.path)
  })

  it(name('表1', '広げる', '同じ画面（本文の幅だけ変わる）'), async () => {
    await phone()
    await quiet()
    const heading = await h1(k)
    const calls = scrollToCalls().length
    setWidth(1280)
    await quiet(100)
    expect(await h1(k)).toBe(heading)
    expect(pathNow()).toBe(doc.path)
    expect(scrollToCalls()).toHaveLength(calls)
    expect(sentTrue()).toBe(false)
  })

  it(name('表1', '狭める（PC の幅の同じ場所から）', 'ここに着く（本文の幅だけ変わる）'), async () => {
    setWidth(1280)
    await open(k)
    await quiet()
    const heading = await h1(k)
    const calls = scrollToCalls().length
    setWidth(375)
    await quiet(100)
    expect(await h1(k)).toBe(heading)
    expect(pathNow()).toBe(doc.path)
    expect(scrollToCalls()).toHaveLength(calls)
    expect(exitLink()).toBeInTheDocument()
  })

  it(name('表1', '開いている会話が消えた・抜けた', '起きない（ワークスペースの中の画面ではない）。線を張らず、会話の部品がない'), async () => {
    await phone('in1')
    await quiet(250)
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(screen.queryByRole('navigation', { name: 'チャンネル' })).not.toBeInTheDocument()
    expect(pathNow()).toBe(doc.path)
  })

  it(name('表1', '退出になった', '起きない（同上）。退出の画面にならない'), async () => {
    await phone('in1')
    await quiet(250)
    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(screen.queryByText(/退出/)).not.toBeInTheDocument()
    expect(pathNow()).toBe(doc.path)
  })

  it(name('表1', '通知を押した', '起きない（このタブには通知を出す部品がない。F-42）。通知を作らず、許可も聞かない'), async () => {
    await phone('in1')
    await quiet(250)
    expect(FakeNotification.instances).toHaveLength(0)
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /通知/ })).not.toBeInTheDocument()
  })

  it(name('表1', '読み込み直し', '同じ画面。位置はブラウザが覚えた位置（Q-372）'), async () => {
    setWidth(375)
    await openAsFreshDocument('out', doc.path, 'reload')
    expect(pathNow()).toBe(doc.path)
    expect(scrollToCalls()).toEqual([])
    expect(intoViewContexts()).toEqual([])
  })

  it(name('表1', 'ワークスペースを切り替える', 'なし（名前のボタンがない）'), async () => {
    await phone('in1')
    await quiet()
    expect(screen.queryByRole('button', { name: /ワークスペースを選ぶ/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  // ---- 表 2：進む・中へ進む・知らせの「閉じる」・ログイン切れ・つながり直し・ほかのタブのログアウト/別の人 ----

  it(name('表2', 'ブラウザの「進む」', '次の場所。その場所で最後に見ていた位置に戻す（Q-372）'), async () => {
    const user = userEvent.setup()
    await phone()
    await quiet()
    userScroll(310)
    await user.click(tocLink(someH2()))
    await waitFor(() => expect(hashNow()).toBe(`#${someH2()}`))
    await quiet()
    userScroll(860)
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    await quiet()
    clearScrollCalls()
    await forward()
    await waitFor(() => expect(hashNow()).toBe(`#${someH2()}`))
    expect(scrollToCalls().at(-1)).toEqual([0, 860])
  })

  it(name('表2', '中へ進む操作', '目次・本文のリンク → 同じページの見出し（同じ所なら履歴に積まない）。もう片方のページ → そのページ（フォーカスはページの名前の見出し。U-06）'), async () => {
    const user = userEvent.setup()
    await phone()
    await user.click(tocLink(someH2()))
    await waitFor(() => expect(hashNow()).toBe(`#${someH2()}`))
    expect(router.state.historyAction).toBe('PUSH')
    fireEvent.click(tocLink(someH2()))
    await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'))
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: doc.other })))
  })

  it(name('表2', '知らせの「閉じる」', '起きない（知らせの枠がない）。枠も「閉じる」もない'), async () => {
    await phone('in1')
    await quiet(250)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '閉じる' })).not.toBeInTheDocument()
  })

  it(name('表2', 'ログイン切れ', '何も変えない（ログインの画面へ移さない）'), async () => {
    await phone('in1')
    await quiet()
    meMode.v = 'expired'
    await returnToTab()
    await quiet(250)
    expect(pathNow()).toBe(doc.path)
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    expect(await h1(k)).toBeInTheDocument()
  })

  it(name('表2', 'つながり直し', '起きない（このタブは線を張らない）。ネットワークが戻っても線を張らない'), async () => {
    await phone('in1')
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('online'))
    await returnToTab()
    await quiet(250)
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it(name('表2', 'ほかのタブで、ログアウト・別の人がログイン', '何も変えない（ログインの画面へ移さない）'), async () => {
    await phone('in1')
    await quiet()
    simulateLogoutInOtherTab(1)
    meMode.v = 'out'
    await returnToTab()
    await quiet(250)
    expect(pathNow()).toBe(doc.path)
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    meMode.v = 'other'
    await returnToTab()
    await quiet(250)
    expect(pathNow()).toBe(doc.path)
    expect(await h1(k)).toBeInTheDocument()
    expect(sentTrue()).toBe(false)
  })

  // ---- 表 3：スレッドの親が消えた・2 回押し・返事が遅れて届く ----

  it(name('表3', 'スレッドの親が消えた', '起きない（スレッドがない）。スレッドの部品がない'), async () => {
    await phone('in1')
    await quiet(250)
    expect(screen.queryByRole('heading', { name: 'スレッド' })).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(router.state.location.search).toBe('')
  })

  it(name('表3', '2 回押し', '出口・もう片方のページ・目次を続けて 2 回：移るのは 1 回だけ（ダブルクリックの 2 回目は捨てる。S-09）'), async () => {
    const user = userEvent.setup()
    await phone('in0')
    // 目次：履歴に足すのは 1 つ。
    await user.dblClick(tocLink(someH2()))
    await waitFor(() => expect(hashNow()).toBe(`#${someH2()}`))
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(pathNow()).toBe(doc.path)
    // もう片方のページ：1 回だけ（1 つ戻ると、元のページ）。
    await user.dblClick(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet(100)
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
    // 出口：1 回だけ（1 つ戻ると、元のページ）。
    await user.dblClick(exitLink())
    await waitFor(() => expect(pathNow()).toBe('/workspaces/new'))
    await quiet(100)
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
  })

  it(name('表3', '返事が遅れて届く', '起きない（サーバーに聞かない）。ログインの確かめのほかに通信がない'), async () => {
    await phone('out')
    await quiet(300)
    expect(fetched().filter((u) => u !== '/api/me')).toEqual([])
    expect(FakeWebSocket.instances).toHaveLength(0)
  })
})

// ======================================================================
// [箇条書き] 開いたときの位置（Q-372）・フォーカス・同じ所へのリンク・幅
// ======================================================================

describe.each(KINDS)('S-09・S-10 の位置・フォーカスの決まり（%s）', (k) => {
  const doc = DOCS[k]

  it('[位置：リンク・目次・URL] 目次を押すと印の見出しへ移る。前のスクロールの位置を持ちこまず、印のない場所はページの頭から', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(900)
    const name = h2Of(k)[1] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    expect(intoViewContexts()).toContain(headingOf(name))
    expect(document.activeElement).toBe(headingOf(name))
    // もう片方のページへリンクで移る：ページの頭から（前のページの 900 を持ちこまない）。
    userScroll(900)
    clearScrollCalls()
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    expect(scrollToCalls().at(-1)).toEqual([0, 0])
  })

  it('[位置：リンクで開き直した場所は、前に見ていた位置を使わない] 戻る・進むでない移動は、その場所に前に来て 400 まで読んでいても、印の見出しかページの頭から', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(400)
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    userScroll(800)
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
    await quiet()
    expect(scrollToCalls().at(-1)).toEqual([0, 400])
    // 同じリンクをもう一度押す：新しい場所なので、ページの頭から（前の 800 には戻さない）。
    clearScrollCalls()
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    expect(scrollToCalls().at(-1)).toEqual([0, 0])
  })

  it('[位置：「戻る」] 目次から見出しへ移ったあと「戻る」を押すと、ページの頭ではなく、読んでいた位置に戻る（見出しへも動かし直さない）', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(640)
    const name = h2Of(k)[3] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await quiet()
    clearScrollCalls()
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(scrollToCalls().at(-1)).toEqual([0, 640])
    expect(scrollToCalls().filter((c) => c[1] === 0)).toEqual([])
    expect(intoViewContexts()).toEqual([])
  })

  it('[位置：「進む」] 「戻る」で戻ったあと「進む」を押すと、進んだ先で最後に見ていた位置に戻る', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(200)
    const name = h2Of(k)[4] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await quiet()
    userScroll(1500)
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    await quiet()
    clearScrollCalls()
    await forward()
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    expect(scrollToCalls().at(-1)).toEqual([0, 1500])
  })

  it('[位置：「戻る」の連続] 2 つ前の場所へ戻っても、それぞれの場所の最後の位置に戻る（場所ごとに覚える）', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(100)
    const names = [h2Of(k)[1] as string, h2Of(k)[2] as string]
    await user.click(tocLink(names[0] as string))
    await waitFor(() => expect(hashNow()).toBe(`#${names[0]}`))
    await quiet()
    userScroll(300)
    await user.click(tocLink(names[1] as string))
    await waitFor(() => expect(hashNow()).toBe(`#${names[1]}`))
    await quiet()
    userScroll(500)
    await back()
    await waitFor(() => expect(hashNow()).toBe(`#${names[0]}`))
    expect(scrollToCalls().at(-1)).toEqual([0, 300])
    await quiet()
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(scrollToCalls().at(-1)).toEqual([0, 100])
  })

  it.each([['reload'], ['back_forward']] as const)('[位置：%s] タブを読み込み直した・アプリの外から「戻る」で来たときは、ブラウザが覚えた位置に任せる（頭へも見出しへも動かさない）', async (type) => {
    // 印のある URL でも、画面は動かさず、フォーカスも置かない。
    await openAsFreshDocument('out', `${doc.path}#${h2Of(k)[1] as string}`, type)
    expect(scrollToCalls()).toEqual([])
    expect(intoViewContexts()).toEqual([])
    expect(isHeading(document.activeElement)).toBe(false)
  })

  it('[位置：覚えのない場所へ「戻る」「進む」] 最初のページでなくても、その場所の覚えがなければ、スクロールも見出しへの移動・フォーカスもせず、ブラウザに任せる', async () => {
    const user = userEvent.setup()
    await open(k) // 場所 A：スクロールしない＝位置の覚えがない
    await quiet()
    const name = h2Of(k)[1] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await quiet()
    // 場所 B で、見出しへ動いた位置（700）を見たことにしない：B の覚えを消すため、B から先へ 1 つ進んで、また B に戻る場合は別の話。ここは A へ戻る。
    clearScrollCalls()
    const focusedBefore = document.activeElement // 目次で移った見出し（同じ画面なので、そのまま残る）
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    await quiet()
    expect(scrollToCalls()).toEqual([])
    expect(intoViewContexts()).toEqual([])
    expect(document.activeElement).toBe(focusedBefore) // フォーカスを動かさない
  })

  it('[位置：覚えのない場所へ「進む」] 戻る・進むのどちらでも、覚えがなければブラウザに任せる（B の覚えがない形：B で一度もスクロールの知らせが来ない）', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    // B へ移ったとき、ブラウザーが位置を変えない（同じ 700 のまま）なら B の覚えはできない。
    userScroll(SCROLLED_INTO_VIEW_AT)
    const name = h2Of(k)[1] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await quiet()
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    await quiet()
    clearScrollCalls()
    const focusedBefore = document.activeElement
    await forward()
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await quiet()
    expect(scrollToCalls()).toEqual([])
    expect(intoViewContexts()).toEqual([])
    expect(document.activeElement).toBe(focusedBefore)
  })

  it('[フォーカス：「戻る」「進む」] 戻る・進むでは、フォーカスを動かさない（覚えのある場所でも）', async () => {
    const user = userEvent.setup()
    await open(k)
    await quiet()
    userScroll(300)
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    userScroll(450)
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
    await quiet()
    expect(scrollToCalls().at(-1)).toEqual([0, 300])
    expect(isHeading(document.activeElement)).toBe(false)
    await forward()
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    expect(isHeading(document.activeElement)).toBe(false)
  })

  it('[位置：読み込み直しでない] 新しいタブで URL を開いた（ナビゲーションの種類が navigate）ときは、印の見出しへ移る', async () => {
    const name = h2Of(k)[1] as string
    await openAsFreshDocument('out', `${doc.path}#${name}`, 'navigate')
    expect(intoViewContexts()).toContain(headingOf(name))
  })

  it('[フォーカス] もう片方のページへ移ったとき、フォーカスはページの名前の見出し（#）へ移る', async () => {
    const user = userEvent.setup()
    await open(k)
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: doc.other })))
    // 目次の同じページの見出しへ移るときは、その見出し。
    const name = h2Of(k === 'privacy' ? 'terms' : 'privacy')[0] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(document.activeElement).toBe(headingOf(name)))
  })

  it('[フォーカス] URL を開いたとき・ない印のときは、フォーカスを置かない', async () => {
    await open(k, 'out')
    await quiet(100)
    expect(isHeading(document.activeElement)).toBe(false)
    cleanupAll()
    await open(k, 'out', '#ない見出し')
    await quiet(100)
    expect(isHeading(document.activeElement)).toBe(false)
    expect(document.activeElement === document.body || document.activeElement === null).toBe(true)
  })

  it('[同じ所へのリンク] 同じ見出しの目次をもう一度押しても、履歴に積まず置き換える（「戻る」で 1 つ前の場所に戻れる）', async () => {
    const user = userEvent.setup()
    await open(k)
    const name = h2Of(k)[1] as string
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    expect(router.state.historyAction).toBe('PUSH')
    fireEvent.click(tocLink(name))
    await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'))
    fireEvent.click(tocLink(name))
    await quiet(50)
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(pathNow()).toBe(doc.path)
  })

  it('[同じ所へのリンク] 印のある URL を開いた直後に、同じ見出しの目次を押しても置き換える。別の見出しなら積む', async () => {
    const user = userEvent.setup()
    const a = h2Of(k)[0] as string
    const b = h2Of(k)[1] as string
    await open(k, 'out', `#${a}`)
    fireEvent.click(tocLink(a))
    await waitFor(() => expect(router.state.historyAction).toBe('REPLACE'))
    await user.click(tocLink(b))
    await waitFor(() => expect(hashNow()).toBe(`#${b}`))
    expect(router.state.historyAction).toBe('PUSH')
    await back()
    await waitFor(() => expect(hashNow()).toBe(`#${a}`))
  })

  it('[同じ所へのリンク] 印のないページの頭にいるとき、出口の行のもう片方のページは同じ所ではない（積む）。同じページ名への本文のリンクも、別のページなら積む', async () => {
    const user = userEvent.setup()
    await open(k)
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    expect(router.state.historyAction).toBe('PUSH')
  })

  it('[幅：表の枠] 本文の表は、キーボードの Tab で枠に入れる。読み上げの名前は「表」', async () => {
    const user = userEvent.setup()
    await open(k)
    const tables = screen.queryAllByRole('table')
    const expected = [...doc.text.matchAll(/^\|[ -|]*---[ -|]*\|$/gm)].length
    expect(tables).toHaveLength(expected)
    if (expected === 0) {
      // 本文に表がなければ、確かめる枠がない（表があるページ（プライバシーポリシー）で確かめる）。
      expect(k).toBe('terms')
      return
    }
    for (const table of tables) {
      const frame = table.closest('[tabindex="0"]') as HTMLElement | null
      expect(frame, '表を包む、Tab で入れる枠').not.toBeNull()
      expect(frame).toHaveAccessibleName('表')
    }
    // 実際に Tab で入れる（見出しの tabindex=-1 は Tab の順に入らない）。
    const frame = (tables[0] as HTMLElement).closest('[tabindex="0"]') as HTMLElement
    for (let i = 0; i < 400 && document.activeElement !== frame; i++) {
      await user.tab()
    }
    expect(document.activeElement).toBe(frame)
  })
})

function cleanupAll() {
  // 同じテストの中で、画面をもう一度出し直す（前の画面を片づける）。
  document.body.innerHTML = ''
}
