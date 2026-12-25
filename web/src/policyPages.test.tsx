import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.tsx'
import { AppRouter } from './AppRouter.tsx'
import { appRoutes } from './appRoutes.tsx'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import { json, loggedIn, notLoggedIn, pending, returnToTab, simulateLogoutInOtherTab, stubServer, taro, type Handler } from './test/helpers.tsx'
import { LocationProbe } from './test/LocationProbe.tsx'
import { installWatch, makeWorld, notifyEvent, removeWatch, settle, watch } from './test/mentionWorld.tsx'
import { makeProfileWorld } from './test/profileWorld.tsx'

// プライバシーポリシー（S-09・/privacy）と利用規約（S-10・/terms）のページと、S-01・S-02・S-08 のリンクのテスト
// （A-20・Q-289・Q-350〜Q-357）。根拠は設計書だけ：
//   機能定義書 A-20・2.2・2.4（U-01・U-07）・F-42「タブが 2 つ以上のとき」、
//   画面設計書の「1. 画面の一覧」「画面の移り方」「2. 見た目の決まり」・S-01・S-02・S-08・S-09・S-10、要件定義書の Q-355・Q-352 など。
//
// このファイルの構成：
//   [表1] S-09・S-10 の「組み合わせの表」（このタブの状態 5 行 × 出来事 11 列 = 55 マス）。1 マス 1 本。名前は「[表1 行：… × 列：…]」。
//         「起きない」のマスのうち、起きないことを確かめられるものは確かめ（テスト名に「起きない」）、確かめられないものは
//         下の「起きないマスの一覧」に行・列・理由を書く。
//   [表2] 「元の画面（リンクを置いた画面）の表」（5 行 × 2 列 = 10 マス）。1 マス 1 本。名前は「[表2 行：… × 列：…]」。
//   [箇条書き] S-09・S-10 の節の箇条書きの決まり、S-01・S-02・S-08 のリンク、Q-355 の URL の境目、画面の移り方の例外。
//
// 起きないマスの一覧（テストに書けないもの。表の理由をそのまま写す）：
//   表1 ログインしていない × ほかのタブで自分でログアウトした：起きない（ログインしていない）
//   表1 ログインしていない × ログインの期限が切れた：起きない（ログインしていない）
//   表1 ログインしている（ワークスペース 1 個以上）× ほかのタブでログインした：起きない（もうログインしている。ほかのタブのログインの画面は、
//        ログインしたあとの画面に移る＝このタブからは何も起こせない）
//   表1 ログインしている（ワークスペース 0 個）× ほかのタブでログインした：起きない（同上）
//   表1 ログインしている（ワークスペース 0 個）× 自分宛てのメンション・DM が届いた：起きない（ワークスペースがないので、メンション・DM は来ない）
//   （表1 の「ログインしていない／確かめている途中／サーバーに届かない × メンション・DM が届いた」は、線（WebSocket）を張らないことを確かめる）
//   このテストの環境（jsdom）で確かめられないもの：本文の幅（最大 720px・真ん中・スマホで左右 16px）・表の横スクロール・長い英字の折り返し・色
//   （CSS を読まないため。Playwright で見る）。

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
const h3Of = (k: Kind) => [...DOCS[k].text.matchAll(/^### (.+)$/gm)].map((m) => m[1] as string)

// ---------------------------------------------------------------------
// 道具：画面を出す（URL の # も見られるように、自前のルーターで出す）・心拍を聞く・状態を作る
// ---------------------------------------------------------------------

let router: ReturnType<typeof createMemoryRouter>

function mount(path: string) {
  router = createMemoryRouter(
    appRoutes(
      <>
        <App />
        <LocationProbe />
      </>,
    ),
    { initialEntries: [path] },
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

// 偽物の BroadcastChannel（notify.test.tsx と同じ形）。同じ名前のものどうしに、別のタブとして知らせが届く。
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

// 別のタブとして、「見られている」の心拍を聞く。このタブが送った分だけが入る。
let heard: boolean[] = []
let listener: FakeBroadcastChannel | null = null

// 偽物の通知（出された通知を残す）。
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
  vi.stubGlobal('Notification', FakeNotification)
  // 本物のブラウザーのスクロールの道具を、見張れる偽物に（jsdom には scrollIntoView がない）。
  Element.prototype.scrollIntoView = vi.fn()
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  document.title = 'RaiseChat'
})

afterEach(() => {
  listener?.close()
  removeWatch()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: savedWidth })
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- ログインの状態 ----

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

// 表の行（このタブの状態）を作る。ワークスペースは、1 個以上は偽物のサーバー（3・4）、0 個は stubServer の既定。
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

const fetched = () => vi.mocked(globalThis.fetch).mock.calls.map((c) => String(c[0]))

// 出口の押し先（ログインの状態ごと）。
async function expectExitDestination(row: Row) {
  if (row === 'out') {
    await waitFor(() => expect(pathNow()).toBe('/login'))
  } else if (row === 'in1') {
    await waitFor(() => expect(pathNow()).toMatch(/^\/w\/\d+\/c\/\d+$/))
  } else if (row === 'in0') {
    await waitFor(() => expect(pathNow()).toBe('/workspaces/new'))
  }
}

// ---- 画面の部品を探す ----

const pageEl = (k: Kind) => document.querySelector(`[data-page="${k}"]`) as HTMLElement | null
const h1 = (k: Kind) => screen.findByRole('heading', { level: 1, name: DOCS[k].title })
const exitLink = () => screen.getByRole('link', { name: '最初の画面へ' })
// もう片方のページへのリンク（出口の行の分。本文の中の同じ名前のリンクは数えない）。
const otherLink = (k: Kind) => screen.getAllByRole('link', { name: DOCS[k].other })[0] as HTMLElement
const toc = () => screen.getByLabelText('目次')
const tocLink = (name: string) => within(toc()).getByRole('link', { name })
const headingOf = (name: string) => screen.getByRole('heading', { name })

async function open(k: Kind, row: Row = 'out', suffix = '') {
  arrange(row)
  const r = mount(`${DOCS[k].path}${suffix}`)
  await h1(k)
  return r
}

// URL を開いた（読み込んだばかりのタブの最初のページ）ときの形で開く。
// 画面は「アプリを読み込んでから最初に出したページか」を部品の外の印で持ち、同じファイルの前のテストがその印を下ろす。
// メモリの行き先は、開いた直後が「戻る・進む」と同じ扱い（POP）になるので、印が下りたままだと
// 「覚えのない戻る・進む」としてブラウザに任せてしまう。部品を読み直して、印が立った新しいタブを作る。
async function openFresh(k: Kind, row: Row = 'out', suffix = '') {
  arrange(row)
  Object.defineProperty(performance, 'getEntriesByType', {
    configurable: true,
    value: (type: string) => (type === 'navigation' ? [{ type: 'navigate' }] : []),
  })
  vi.resetModules()
  const fresh = await import('react-router')
  const { default: FreshApp } = await import('./App.tsx')
  const { AppRouter: FreshRouter } = await import('./AppRouter.tsx')
  const { appRoutes: freshRoutes } = await import('./appRoutes.tsx')
  const { LocationProbe: FreshProbe } = await import('./test/LocationProbe.tsx')
  const r = fresh.createMemoryRouter(
    freshRoutes(
      <>
        <FreshApp />
        <FreshProbe />
      </>,
    ),
    { initialEntries: [`${DOCS[k].path}${suffix}`] },
  )
  router = r as unknown as typeof router
  render(<FreshRouter router={r} />)
  await h1(k)
}

async function quiet(ms = 150) {
  await settle(ms)
}

const sentTrue = () => heard.includes(true)

// 修飾キー・中ボタンで押す（この画面は動かない）。jsdom は、ページの外へ移れないので、リンクのクリックの標準の動きだけを止める。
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

// ======================================================================
// [表1] S-09・S-10 の組み合わせの表：このタブの状態 × 起きた出来事
// ======================================================================

const ROW_NAME: Record<Row, string> = {
  out: 'ログインしていない',
  checking: 'ログインを確かめている途中',
  down: 'サーバーに届かない',
  in1: 'ログインしている（ワークスペース 1 個以上）',
  in0: 'ログインしている（ワークスペース 0 個）',
}
const COL = {
  open: '開いた（リンクから新しいタブ・URL を直接・読み込み直し）',
  exit: '「最初の画面へ」を押した',
  link: 'もう片方のページのリンク・目次を押した',
  back: 'ブラウザの「戻る」',
  loginElsewhere: 'ほかのタブでログインした',
  logoutElsewhere: 'ほかのタブで自分でログアウトした',
  otherPerson: 'ほかのタブで別の人がログインし直した',
  expired: 'ログインの期限が切れた',
  mention: '自分宛てのメンション・DM が届いた',
  width: '幅が変わった',
  release: '新しい版を出した',
} as const

const ROWS: Row[] = ['out', 'checking', 'down', 'in1', 'in0']
const cellName = (row: Row, col: string, what: string) => `[表1 行：${ROW_NAME[row]} × 列：${col}] ${what}`

// 本文を出していること（どの状態でも同じ）。
async function expectBodyShown(k: Kind = 'privacy') {
  expect(pageEl(k)).not.toBeNull()
  expect(await h1(k)).toBeInTheDocument()
  expect(toc()).toBeInTheDocument()
}

describe('[表1] 開いた', () => {
  const what: Record<Row, string> = {
    out: '本文を出す。題を変え、心拍を送らない',
    checking: '本文をすぐ出す（確かめを待たない）。「読み込んでいます…」に替えない',
    down: '本文を出す（サーバーに聞かない）。「サーバーに届きません」に替えない',
    in1: '本文を出す（ログインしている人も移さない）。心拍を送らない',
    in0: '本文を出す（同上。S-04 へ移さない）。心拍を送らない',
  }
  for (const row of ROWS) {
    it(cellName(row, COL.open, what[row]), async () => {
      await open('privacy', row)
      await quiet()
      await expectBodyShown()
      expect(pathNow()).toBe('/privacy')
      expect(document.title).toBe('プライバシーポリシー - RaiseChat')
      expect(sentTrue()).toBe(false)
      // 「見られていない」を、すぐ送っている（ほかのタブの通知を止めないため）。
      expect(heard).toContain(false)
      if (row === 'checking') {
        expect(screen.queryByText('読み込んでいます…')).not.toBeInTheDocument()
      }
      if (row === 'down') {
        expect(screen.queryByText(/サーバーに届きません/)).not.toBeInTheDocument()
      }
      expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
      // 本文のために、文書の取りこみ（通信）はしない。
      expect(fetched().filter((u) => /privacy|terms|\.md/.test(u))).toEqual([])
    })
  }
})

describe('[表1] 「最初の画面へ」を押した', () => {
  it(cellName('out', COL.exit, 'S-02 へ（ログインのあとは「最初の画面」の決まりどおり）。心拍をまた送り、題を戻す'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'out')
    await quiet()
    expect(sentTrue()).toBe(false)
    await user.click(exitLink())
    await expectExitDestination('out')
    await screen.findByRole('heading', { name: 'ログイン' })
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
    await waitFor(() => expect(sentTrue()).toBe(true), { timeout: 3000 })
  })

  it(cellName('checking', COL.exit, '「読み込んでいます…」のあと、確かめの結果で振り分ける（ログインしていなければ S-02 へ）。題を戻す'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'checking')
    await user.click(exitLink())
    expect(await screen.findByText('読み込んでいます…')).toBeInTheDocument()
    expect(document.title).toBe('RaiseChat')
    await act(async () => {
      gate.resolve(await notLoggedIn(undefined))
    })
    await expectExitDestination('out')
  })

  it(cellName('down', COL.exit, '「サーバーに届きません」と「もう一度試す」（今の決まりどおり）。題を戻す'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'down')
    await user.click(exitLink())
    expect(await screen.findByRole('alert')).toHaveTextContent('サーバーに届きません')
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
    expect(document.title).toBe('RaiseChat')
  })

  it(cellName('in1', COL.exit, '最後に開いていたワークスペースへ。心拍をまた送る。題を戻す'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'in1')
    await quiet()
    expect(sentTrue()).toBe(false)
    await user.click(exitLink())
    await expectExitDestination('in1')
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
    await waitFor(() => expect(sentTrue()).toBe(true), { timeout: 3000 })
  })

  it(cellName('in0', COL.exit, 'S-04 へ。心拍をまた送る。題を戻す'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'in0')
    await quiet()
    await user.click(exitLink())
    await expectExitDestination('in0')
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
    await waitFor(() => expect(sentTrue()).toBe(true), { timeout: 3000 })
  })
})

// 「もう片方のページのリンク・目次を押した」：そのページ・その見出しへ（同じタブ。履歴に 1 つ足す）。
describe('[表1] もう片方のページのリンク・目次を押した', () => {
  const what = 'そのページ・その見出しへ（同じタブ。履歴に 1 つ足す）'
  for (const row of ROWS) {
    it(cellName(row, COL.link, row === 'out' ? what : `同上（${what}）`), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      // 目次：その見出しへ。URL の後ろに印が付き、履歴に 1 つ足される。
      await user.click(tocLink('窓口'))
      await waitFor(() => expect(hashNow()).toBe('#窓口'))
      expect(pathNow()).toBe('/privacy')
      // もう片方のページ：同じタブで移る（履歴に 1 つ足す）。
      await user.click(otherLink('privacy'))
      await waitFor(() => expect(pathNow()).toBe('/terms'))
      await h1('terms')
      expect(pageEl('terms')).not.toBeNull()
      // 履歴に 1 つずつ足されたので、戻ると 1 つ前（#窓口 つきの /privacy）、もう 1 回で印のない /privacy。
      await back()
      await waitFor(() => expect(pathNow()).toBe('/privacy'))
      expect(hashNow()).toBe('#窓口')
      await back()
      await waitFor(() => expect(hashNow()).toBe(''))
      expect(pathNow()).toBe('/privacy')
    })
  }
})

describe('[表1] ブラウザの「戻る」', () => {
  const what = '1 つ前の場所へ（新しいタブで開いたときは前がないので動かない。ブラウザの決まり）'
  for (const row of ROWS) {
    it(cellName(row, COL.back, row === 'out' ? what : `同上（${what}）`), async () => {
      const user = userEvent.setup()
      await open('privacy', row)
      // 前がないとき（新しいタブで開いた）は動かない。
      await back()
      await quiet(50)
      expect(pathNow()).toBe('/privacy')
      expect(pageEl('privacy')).not.toBeNull()
      // ページ・目次で移ったあとは、1 つ前の場所へ戻る。
      await user.click(otherLink('privacy'))
      await waitFor(() => expect(pathNow()).toBe('/terms'))
      await back()
      await waitFor(() => expect(pathNow()).toBe('/privacy'))
      await h1('privacy')
    })
  }
})

describe('[表1] ほかのタブでログインした', () => {
  it(cellName('out', COL.loginElsewhere, '何も変えない（出口を押せば、そのときの状態で振り分ける）'), async () => {
    const user = userEvent.setup()
    await open('privacy', 'out')
    meMode.v = 'in'
    await returnToTab()
    await quiet()
    expect(pathNow()).toBe('/privacy')
    await expectBodyShown()
    // 出口を押すと、そのときの状態（ログイン済み）で振り分ける。
    await user.click(exitLink())
    await waitFor(() => expect(pathNow()).not.toBe('/privacy'))
    expect(pathNow()).not.toBe('/login')
  })

  it(cellName('checking', COL.loginElsewhere, '何も変えない'), async () => {
    await open('privacy', 'checking')
    await returnToTab()
    await quiet()
    expect(pathNow()).toBe('/privacy')
    await expectBodyShown()
    await act(async () => {
      gate.resolve(await loggedIn(undefined))
    })
    await quiet()
    expect(pathNow()).toBe('/privacy')
    await expectBodyShown()
  })

  it(cellName('down', COL.loginElsewhere, '何も変えない'), async () => {
    await open('privacy', 'down')
    meMode.v = 'in'
    await returnToTab()
    await quiet()
    expect(pathNow()).toBe('/privacy')
    await expectBodyShown()
  })
})

describe('[表1] ほかのタブで自分でログアウトした', () => {
  const what = '何も変えない（ログインの画面へ移さない）'
  for (const row of ['checking', 'down', 'in1', 'in0'] as const) {
    it(cellName(row, COL.logoutElsewhere, what), async () => {
      await open('privacy', row)
      simulateLogoutInOtherTab(1)
      meMode.v = 'out'
      await returnToTab()
      await quiet(250)
      expect(pathNow()).toBe('/privacy')
      await expectBodyShown()
      expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
      expect(sentTrue()).toBe(false)
    })
  }
})

describe('[表1] ほかのタブで別の人がログインし直した', () => {
  const what = '何も変えない'
  for (const row of ROWS) {
    it(cellName(row, COL.otherPerson, what), async () => {
      await open('privacy', row)
      if (row !== 'checking') {
        meMode.v = 'other'
      }
      await returnToTab()
      await quiet(250)
      expect(pathNow()).toBe('/privacy')
      await expectBodyShown()
      expect(sentTrue()).toBe(false)
      if (row === 'checking') {
        await act(async () => {
          gate.resolve(json(200, { user: jiroMe }))
        })
        await quiet()
        expect(pathNow()).toBe('/privacy')
      }
    })
  }
})

describe('[表1] ログインの期限が切れた', () => {
  const what = '何も変えない（ログインの画面へ移さない）'
  it(cellName('checking', COL.expired, what), async () => {
    await open('privacy', 'checking')
    await act(async () => {
      gate.resolve(await notLoggedIn(undefined))
    })
    await quiet(250)
    expect(pathNow()).toBe('/privacy')
    await expectBodyShown()
  })
  for (const row of ['down', 'in1', 'in0'] as const) {
    it(cellName(row, COL.expired, what), async () => {
      await open('privacy', row)
      meMode.v = 'expired'
      await returnToTab()
      await quiet(250)
      expect(pathNow()).toBe('/privacy')
      await expectBodyShown()
      expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    })
  }
})

describe('[表1] 自分宛てのメンション・DM が届いた', () => {
  for (const row of ['out', 'checking', 'down'] as const) {
    it(cellName(row, COL.mention, '起きない（線はログインしたあとの画面だけが張る）。線（WebSocket）を張らないことを確かめる'), async () => {
      await open('privacy', row)
      await quiet(250)
      expect(FakeWebSocket.instances).toHaveLength(0)
    })
  }

  it(cellName('in1', COL.mention, 'このタブは心拍を送らないので、ほかのタブ（見られていない）が通知を出す。このタブには通知を出す部品がないので、このタブは通知を出さない'), async () => {
    localStorage.setItem('raisechat.notify.on.1', '1')
    await open('privacy', 'in1')
    await quiet(250)
    // このタブは「見られている」と送らない（送ると、ほかのタブの通知が止まる）。
    expect(sentTrue()).toBe(false)
    // 線があれば、メンションの知らせを流しても、このタブは通知を出さない（出す部品がない）。
    act(() => {
      for (const s of FakeWebSocket.instances) {
        s.serverHello()
        s.serverSend(notifyEvent({ message_id: 7001 }))
      }
    })
    await quiet(250)
    expect(FakeNotification.instances).toHaveLength(0)
    expect(sentTrue()).toBe(false)
    expect(pathNow()).toBe('/privacy')
  })
})

describe('[表1] 幅が変わった', () => {
  const what = '本文の幅だけ変わる（画面の入れ替わり・移動・心拍は起きない）'
  for (const row of ROWS) {
    it(cellName(row, COL.width, row === 'out' ? what : `同上（${what}）`), async () => {
      await open('privacy', row)
      await quiet()
      const heading = await h1('privacy')
      setWidth(375)
      await quiet(100)
      // 同じページ・同じ要素のまま（出し直さない）。出口もそのまま。
      expect(await h1('privacy')).toBe(heading)
      expect(pathNow()).toBe('/privacy')
      expect(exitLink()).toBeInTheDocument()
      expect(otherLink('privacy')).toBeInTheDocument()
      expect(sentTrue()).toBe(false)
      setWidth(1280)
      await quiet(100)
      expect(await h1('privacy')).toBe(heading)
    })
  }
})

describe('[表1] 新しい版を出した', () => {
  const what = '読み込み直すまで前の本文のまま（本文は画面のファイルの中にある。本文のための通信をしない）'
  for (const row of ROWS) {
    it(cellName(row, COL.release, row === 'out' ? what : `同上（${what}）`), async () => {
      await open('privacy', row)
      const before = document.body.textContent
      await returnToTab()
      await quiet(250)
      expect(document.body.textContent).toBe(before)
      expect(fetched().filter((u) => /privacy|terms|\.md|\.js|assets/.test(u))).toEqual([])
    })
  }
})

// ======================================================================
// [表2] 元の画面（リンクを置いた画面）の表：元の画面の状態 × 出来事
// ======================================================================

// 新しいタブで開くリンクを押したときの、元のタブの確かめ。
function linkRecorder() {
  const seen: { prevented: boolean }[] = []
  const record = (e: Event) => {
    if (e.target instanceof Element && e.target.closest('a') !== null) {
      seen.push({ prevented: e.defaultPrevented })
      // jsdom はページの外へ移れないので、標準の動きは止める（新しいタブに開く動きの代わり）。
      e.preventDefault()
    }
  }
  document.addEventListener('click', record)
  return { seen, stop: () => document.removeEventListener('click', record) }
}

const TERMS_LINK = '利用規約（新しいタブで開きます）'
const PRIVACY_LINK = 'プライバシーポリシー（新しいタブで開きます）'
const policyLinks = () => [screen.getByRole('link', { name: TERMS_LINK }), screen.getByRole('link', { name: PRIVACY_LINK })]

const ROW2 = {
  signup: 'S-01（入力あり）',
  signupWait: 'S-01（「登録しています…」の返事待ち）',
  signupInvite: 'S-01（招待リンクから来た）',
  login: 'S-02',
  me: 'S-08（変えた欄あり）',
} as const
const COL2 = { press: 'リンクを押した（クリック・Enter・Ctrl・中ボタン）', twice: '続けて 2 回押した' } as const

type Snapshot = { path: string; values: string[]; active: Element | null }
const snap = (): Snapshot => ({
  path: router.state.location.pathname + router.state.location.search,
  values: [...document.querySelectorAll('input, textarea')].map((e) => (e as HTMLInputElement).value),
  active: document.activeElement,
})

async function typeSignup(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('表示名'), '山田 太郎')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
}

// 元の画面ごとの準備。返すのは、「元の画面がそのまま」を確かめる関数。
const INVITE_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
async function prepare(which: keyof typeof ROW2, user: ReturnType<typeof userEvent.setup>) {
  if (which === 'signup') {
    stubServer({ 'GET /api/me': notLoggedIn })
    mount('/signup')
    await typeSignup(user)
  } else if (which === 'signupWait') {
    const slow = pending()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': slow.handler })
    mount('/signup')
    await typeSignup(user)
    await user.click(screen.getByRole('button', { name: '登録する' }))
    await screen.findByRole('button', { name: '登録しています…' })
    return { slow }
  } else if (which === 'signupInvite') {
    stubServer({
      'GET /api/me': notLoggedIn,
      [`GET /api/invites/${INVITE_TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }),
    })
    mount(`/invite/${INVITE_TOKEN}`)
    await screen.findByText('『開発チーム』に招待されています。登録すると、そのまま参加します。')
    await typeSignup(user)
  } else if (which === 'login') {
    stubServer({ 'GET /api/me': notLoggedIn })
    mount('/login')
    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  } else {
    makeProfileWorld()
    mount('/me')
    const box = await screen.findByRole('textbox', { name: '表示名' })
    await waitFor(() => expect(box).toHaveValue('山田 太郎'))
    await user.clear(box)
    await user.type(box, '新しい名前')
  }
  return { slow: null }
}

describe('[表2] 元の画面の表（リンクを置いた画面 × 押し方）', () => {
  for (const which of Object.keys(ROW2) as (keyof typeof ROW2)[]) {
    it(`[表2 行：${ROW2[which]} × 列：${COL2.press}] 新しいタブでページを開く。元のタブは、入力（パスワードもふくむ）・フォーカス・URL がそのまま${which === 'me' ? '。保存しないで移るときの確かめは出ない' : ''}${which === 'signupWait' ? '。登録はそのまま続き、終わったら今までどおり移る' : ''}${which === 'signupInvite' ? '。招待の知らせと戻り先はそのまま' : ''}`, async () => {
      const user = userEvent.setup()
      const { slow } = await prepare(which, user)
      const before = snap()
      const rec = linkRecorder()
      try {
        for (const link of policyLinks()) {
          // クリック（fireEvent は、フォーカスを動かさない。ブラウザーが新しいタブを開いても、元のタブのフォーカスは動かない）。
          fireEvent.click(link)
          // Ctrl・中ボタン。
          fireEvent.click(link, { ctrlKey: true })
          fireEvent.click(link, { button: 1 })
          fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
        }
      } finally {
        rec.stop()
      }
      // どれも、この画面の決まり（移る・確かめ）が止めていない（止めたら、ブラウザーは新しいタブを開けない）。
      expect(rec.seen.length).toBeGreaterThan(0)
      expect(rec.seen.every((s) => !s.prevented)).toBe(true)
      await quiet(100)
      const after = snap()
      expect(after.path).toBe(before.path)
      expect(after.values).toEqual(before.values)
      expect(after.active).toBe(before.active)
      expect(screen.queryByText('保存していない変更があります。移ると消えます。')).not.toBeInTheDocument()
      if (which === 'signupInvite') {
        expect(screen.getByText('『開発チーム』に招待されています。登録すると、そのまま参加します。')).toBeInTheDocument()
        expect(router.state.location.search).toContain('next=')
      }
      if (which === 'signupWait') {
        expect(screen.getByRole('button', { name: '登録しています…' })).toHaveAttribute('aria-disabled', 'true')
        await act(async () => {
          slow?.resolve(json(201, { user: taro }))
        })
        expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
      }
    })

    it(`[表2 行：${ROW2[which]} × 列：${COL2.twice}] ${which === 'signupWait' ? '同上' : '新しいタブが 2 つ開く（ブラウザが押した数だけ開く）。元のタブは動かない'}`, async () => {
      const user = userEvent.setup()
      const { slow } = await prepare(which, user)
      const before = snap()
      const rec = linkRecorder()
      try {
        const [terms] = policyLinks()
        fireEvent.click(terms as HTMLElement)
        fireEvent.click(terms as HTMLElement)
      } finally {
        rec.stop()
      }
      // 2 回とも、リンクの標準の動き（新しいタブ）に任せている＝数えて止めたりしない。
      expect(rec.seen).toHaveLength(2)
      expect(rec.seen.every((s) => !s.prevented)).toBe(true)
      await quiet(100)
      const after = snap()
      expect(after.path).toBe(before.path)
      expect(after.values).toEqual(before.values)
      expect(after.active).toBe(before.active)
      if (which === 'signupWait') {
        await act(async () => {
          slow?.resolve(json(201, { user: taro }))
        })
        expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
      }
    })
  }
})

// ======================================================================
// [箇条書き] S-01・S-02・S-08 のリンク
// ======================================================================

describe('S-01・S-02・S-08 のリンク（Q-350・Q-351・Q-353）', () => {
  const sentence = '登録すると、利用規約とプライバシーポリシーに同意したものとします（どちらも新しいタブで開きます）。'
  const SR = '（新しいタブで開きます）'

  function linkShape() {
    const [terms, privacy] = policyLinks() as [HTMLElement, HTMLElement]
    expect(terms).toHaveAttribute('href', '/terms')
    expect(privacy).toHaveAttribute('href', '/privacy')
    for (const a of [terms, privacy]) {
      expect(a).toHaveAttribute('target', '_blank')
      expect(a).toHaveAttribute('rel', 'noopener noreferrer')
    }
    return { terms, privacy }
  }

  it('[S-01] 「登録する」のすぐ上に文を出す。「利用規約」「プライバシーポリシー」の語がリンク。読み上げの名前に「（新しいタブで開きます）」が付く', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    mount('/signup')
    await screen.findByRole('button', { name: '登録する' })
    const { terms, privacy } = linkShape()
    expect(terms).toHaveTextContent(/^利用規約/)
    expect(privacy).toHaveTextContent(/^プライバシーポリシー/)
    // 文：読み上げだけの文（リンクの名前に足した分）を除いて、設計書の文になる。
    const container = [...document.querySelectorAll('p, div, small, label')].filter((e) => e.contains(terms) && e.contains(privacy)).at(-1) as HTMLElement
    expect(container).toBeDefined()
    expect((container.textContent ?? '').replaceAll(SR, '').replace(/\s+/g, '')).toContain(sentence.replace(/\s+/g, ''))
    // 「登録する」のすぐ上：文と「登録する」の間に、入力・ボタン・リンクがない。
    const submit = screen.getByRole('button', { name: '登録する' })
    expect(terms.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const all = [...document.querySelectorAll('input, button, a, textarea, select')]
    const between = all.filter(
      (e) => e !== terms && e !== privacy && e !== submit && privacy.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING && e.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(between).toEqual([])
    // チェックの欄は置かない。
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('[S-01] 同意したことを DB に記録しない（登録の送信に、同意の項目を足さない）', async () => {
    const user = userEvent.setup()
    const server = stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': () => json(201, { user: taro }) })
    mount('/signup')
    await typeSignup(user)
    await user.click(screen.getByRole('button', { name: '登録する' }))
    await waitFor(() => expect(server.count('POST /api/signup')).toBe(1))
    const body = server.calls.find((c) => c.key === 'POST /api/signup')?.body
    expect(JSON.stringify(body)).not.toMatch(/agree|consent|terms|policy|同意/i)
  })

  it('[S-02] 「はじめての人は」「新規登録」の下に、「利用規約」「プライバシーポリシー」のリンクを並べ、後ろに「（どちらも新しいタブで開きます）」。名前・開き方は S-01 と同じ', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    mount('/login')
    await screen.findByRole('button', { name: 'ログイン' })
    const { terms, privacy } = linkShape()
    const signup = screen.getByRole('link', { name: '新規登録' })
    expect(signup.compareDocumentPosition(terms) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 利用規約 → プライバシーポリシーの順。
    expect(terms.compareDocumentPosition(privacy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 後ろの「（どちらも新しいタブで開きます）」。
    const container = [...document.querySelectorAll('p, div, small, li')].filter((e) => e.contains(terms) && e.contains(privacy)).at(-1) as HTMLElement
    expect((container.textContent ?? '').replaceAll(SR, '')).toContain('（どちらも新しいタブで開きます）')
    const text = container.textContent ?? ''
    expect(text.indexOf('（どちらも新しいタブで開きます）')).toBeGreaterThan(text.indexOf('プライバシーポリシー'))
  })

  it('[S-08] 「そのほか」のまとまりの一番下に、「利用規約」「プライバシーポリシー」のリンクを並べ、後ろに「（どちらも新しいタブで開きます）」。名前・開き方は S-01 と同じ', async () => {
    makeProfileWorld()
    mount('/me')
    await screen.findByRole('textbox', { name: '表示名' })
    const { terms, privacy } = linkShape()
    const others = headingOf('そのほか')
    const logout = screen.getByRole('button', { name: 'ログアウト' })
    expect(others.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(logout.compareDocumentPosition(terms) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(terms.compareDocumentPosition(privacy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 「そのほか」の見出しより後ろの押せるもののうち、最後の 2 つがこのリンク（一番下）。
    const after = [...document.querySelectorAll('a, button')].filter((e) => others.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(after.slice(-2)).toEqual([terms, privacy])
    const container = [...document.querySelectorAll('p, div, small, li')].filter((e) => e.contains(terms) && e.contains(privacy)).at(-1) as HTMLElement
    expect((container.textContent ?? '').replaceAll(SR, '')).toContain('（どちらも新しいタブで開きます）')
  })

  it('[Q-353] リンクを置くのは S-01・S-02・S-08 の 3 つだけ（招待リンクの画面 S-03・ワークスペースを作る S-04・メインの画面 S-05・ワークスペースの設定 S-07 にはない）', async () => {
    const outside = async (path: string, row: Row) => {
      arrange(row)
      mount(path)
      await quiet(250)
      expect(screen.queryByRole('link', { name: TERMS_LINK })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: PRIVACY_LINK })).not.toBeInTheDocument()
      expect(document.body.textContent).not.toContain('（どちらも新しいタブで開きます）')
      cleanup()
    }
    // S-03（招待の画面。使えるリンク・登録の画面へ移る前の「参加しますか？」も含む）。
    meMode.v = 'in'
    makeWorld({ dms: [] }).on(`GET /api/invites/${INVITE_TOKEN}`, () => json(200, { workspace_name: '開発チーム', status: 'joinable' }))
    mount(`/invite/${INVITE_TOKEN}`)
    await screen.findByText('『開発チーム』に参加しますか？')
    expect(screen.queryByRole('link', { name: TERMS_LINK })).not.toBeInTheDocument()
    cleanup()
    await outside('/workspaces/new', 'in0')
    await outside('/w/3/c/7', 'in1')
    await outside('/w/3/settings', 'in1')
  })
})

// ======================================================================
// [箇条書き] S-09・S-10 のページの決まり
// ======================================================================

describe.each(KINDS)('S-09・S-10 の決まり（%s）', (k) => {
  const doc = DOCS[k]

  it('[印] ページの根の要素に data-page="privacy"／"terms" が付く', async () => {
    await open(k)
    expect(pageEl(k)).not.toBeNull()
    expect(pageEl(k)?.contains(await h1(k))).toBe(true)
    expect(document.querySelectorAll('[data-page]')).toHaveLength(1)
  })

  it('[上から] 出口の行（「最初の画面へ」→ もう片方のページ）→ 本文の一番上の見出し → 初めの段落（定めた日）→ 目次 → 本文の残り', async () => {
    await open(k)
    const exit = exitLink()
    const other = otherLink(k)
    const title = await h1(k)
    const first = screen.getByText(/^定めた日：/)
    const tocEl = toc()
    const firstH2 = headingOf(h2Of(k)[0] as string)
    const order = [exit, other, title, first, tocEl, firstH2]
    for (let i = 0; i + 1 < order.length; i++) {
      expect(
        (order[i] as Element).compareDocumentPosition(order[i + 1] as Element) & Node.DOCUMENT_POSITION_FOLLOWING,
        `${i} 番目と ${i + 1} 番目の順`,
      ).toBeTruthy()
    }
    // 目次は、初めの段落のあと・最初の ## 見出しの前にしかない（目次の中の見出しに当たる語を除く）。
    expect(tocEl.contains(firstH2)).toBe(false)
  })

  it('[出口の行] 「最初の画面へ」は「/」へのリンク。もう片方のページへのリンクの名前と行き先は決まっている', async () => {
    await open(k)
    expect(exitLink()).toHaveAttribute('href', '/')
    expect(otherLink(k)).toHaveAttribute('href', doc.otherPath)
    // 出口の行のリンクは、新しいタブで開かない（同じタブで移る）。
    expect(exitLink()).not.toHaveAttribute('target', '_blank')
    expect(otherLink(k)).not.toHaveAttribute('target', '_blank')
  })

  it('[出口の行] ログインの状態で出し分けない（5 つの状態のどれでも、同じ 2 つのリンクが本文の上にある）', async () => {
    for (const row of ROWS) {
      await open(k, row)
      await quiet(60)
      expect(exitLink()).toHaveAttribute('href', '/')
      expect(otherLink(k)).toHaveAttribute('href', doc.otherPath)
      cleanup()
    }
  })

  it('[出口の行] どの幅にも出る（スマホの幅 375px でも出口がある。U-07）', async () => {
    setWidth(375)
    await open(k)
    expect(exitLink()).toBeInTheDocument()
    expect(otherLink(k)).toBeInTheDocument()
  })

  it('[目次] 読み上げの名前は「目次」。中身は ## の見出しの一覧（文と順が本文と同じ）。### は入れない', async () => {
    await open(k)
    const names = within(toc()).getAllByRole('link').map((a) => a.textContent)
    expect(names).toEqual(h2Of(k))
    for (const h3 of h3Of(k)) {
      expect(within(toc()).queryByRole('link', { name: h3 })).not.toBeInTheDocument()
    }
  })

  it.each(h2Of(k).map((h) => [h]))('[目次] 「%s」を押すと、その見出しへ移り、フォーカスもその見出しへ移る。URL の後ろに印（#…）が付く', async (name) => {
    const user = userEvent.setup()
    await open(k)
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    expect(pathNow()).toBe(doc.path)
    const target = headingOf(name)
    expect(document.activeElement).toBe(target)
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target)
  })

  it('[目次] 続けて 2 回押しても、移るのは 1 回だけ（履歴に足すのも 1 つ）', async () => {
    const user = userEvent.setup()
    await open(k)
    const name = h2Of(k)[1] as string
    await user.dblClick(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
    await back()
    await waitFor(() => expect(hashNow()).toBe(''))
    expect(pathNow()).toBe(doc.path)
  })

  it('[目次] Ctrl・Cmd・Shift・中ボタンで押したときは、このタブは動かず、数えない（そのあとのふつうの 1 回は動く）', async () => {
    const user = userEvent.setup()
    await open(k)
    const name = h2Of(k)[0] as string
    const seen = modifiedClicks(tocLink(name))
    expect(seen.every((p) => !p)).toBe(true)
    expect(hashNow()).toBe('')
    expect(pathNow()).toBe(doc.path)
    await user.click(tocLink(name))
    await waitFor(() => expect(hashNow()).toBe(`#${name}`))
  })

  it('[出口・ページどうしのリンク] 続けて 2 回押しても、移るのは 1 回だけ', async () => {
    const user = userEvent.setup()
    await open(k, 'in0')
    await user.dblClick(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet(100)
    expect(pathNow()).toBe(doc.otherPath)
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
  })

  it('[出口] 「最初の画面へ」を続けて 2 回押しても、移るのは 1 回だけ（履歴に足すのは 1 つ）', async () => {
    const user = userEvent.setup()
    await open(k, 'in0')
    await user.dblClick(exitLink())
    await expectExitDestination('in0')
    await back()
    await waitFor(() => expect(pathNow()).toBe(doc.path))
  })

  it('[出口・ページどうしのリンク] Ctrl・Cmd・Shift・中ボタンで押したときは、このタブは動かず、数えない（そのあとのふつうの 1 回は動く）', async () => {
    const user = userEvent.setup()
    await open(k, 'in0')
    for (const el of [exitLink(), otherLink(k)]) {
      const seen = modifiedClicks(el)
      expect(seen.every((p) => !p)).toBe(true)
      expect(pathNow()).toBe(doc.path)
    }
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
  })

  it('[印つきの URL] 印の付いた URL を開いたときも、その見出しへ移り、フォーカスもその見出しへ移る', async () => {
    const name = h2Of(k).at(-1) as string
    await openFresh(k, 'out', `#${name}`)
    const target = headingOf(name)
    await waitFor(() => expect(document.activeElement).toBe(target))
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target)
  })

  it('[印つきの URL] 印が URL の形（%XX）に直されていても、同じ見出しへ移る', async () => {
    const name = h2Of(k)[0] as string
    await openFresh(k, 'out', `#${encodeURIComponent(name)}`)
    await waitFor(() => expect(document.activeElement).toBe(headingOf(name)))
  })

  it('[ない印] ない見出しの印の URL は、ページの頭から出す（見出しへ移さない・フォーカスも置かない）', async () => {
    await openFresh(k, 'out', '#ない見出し')
    await quiet()
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.filter((c) => /^H[1-6]$/.test((c as Element).tagName ?? ''))).toEqual([])
    expect(/^H[1-6]$/.test((document.activeElement as Element | null)?.tagName ?? '')).toBe(false)
    expect(scrolledToTop()).toBe(true)
  })

  it('[ページの頭] 開いたときは、ページの頭から出す（前のページのスクロールの位置を持ちこまない）', async () => {
    document.documentElement.scrollTop = 600
    await openFresh(k)
    await quiet()
    expect(scrolledToTop()).toBe(true)
  })

  it('[ページの頭] もう片方のページへ移ったときも、ページの頭から出す', async () => {
    const user = userEvent.setup()
    await open(k)
    document.documentElement.scrollTop = 600
    vi.mocked(window.scrollTo).mockClear()
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet()
    expect(scrolledToTop()).toBe(true)
  })

  it(`[題] タブの題は「${doc.title} - RaiseChat」。ページを離れたら「RaiseChat」に戻す`, async () => {
    const user = userEvent.setup()
    await open(k, 'in0')
    expect(document.title).toBe(`${doc.title} - RaiseChat`)
    await user.click(exitLink())
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
  })

  it('[題] もう片方のページへ移ると、そのページの題になる（RaiseChat に戻って、すぐ付け直す）', async () => {
    const user = userEvent.setup()
    await open(k)
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await waitFor(() => expect(document.title).toBe(`${doc.other} - RaiseChat`))
  })

  it('[題] ページを出している間に、画面を閉じる（取り外す）と、題は「RaiseChat」に戻る', async () => {
    const r = await open(k)
    expect(document.title).toBe(`${doc.title} - RaiseChat`)
    r.unmount()
    expect(document.title).toBe('RaiseChat')
  })

  it('[心拍] このページを出している間は「見られている」を送らず、「見られていない」を送る（見られていても）。離れたら、また送る', async () => {
    const user = userEvent.setup()
    watch.focus = true
    await open(k, 'in0')
    await quiet(300)
    expect(sentTrue()).toBe(false)
    expect(heard).toContain(false)
    await user.click(exitLink())
    await waitFor(() => expect(sentTrue()).toBe(true), { timeout: 3000 })
  })

  it('[心拍] ページを出している間にタブに戻ってきた（focus・表示が変わる）ときも、「見られている」を送らない', async () => {
    await open(k, 'in0')
    watch.visible = false
    document.dispatchEvent(new Event('visibilitychange'))
    watch.visible = true
    document.dispatchEvent(new Event('visibilitychange'))
    await returnToTab()
    await quiet(300)
    expect(sentTrue()).toBe(false)
  })

  it('[心拍] もう片方のページへ移っても（このページの中の移動）、ずっと「見られている」を送らない', async () => {
    const user = userEvent.setup()
    await open(k, 'in0')
    await user.click(otherLink(k))
    await waitFor(() => expect(pathNow()).toBe(doc.otherPath))
    await quiet(300)
    expect(sentTrue()).toBe(false)
  })

  it('[サーバー] ページは、サーバーに何も聞かない（ログインの確かめ GET /api/me のほかの呼び出しがない。ログインしていない人）', async () => {
    await open(k, 'out')
    await quiet(250)
    expect(fetched().filter((u) => u !== '/api/me')).toEqual([])
    expect(FakeWebSocket.instances).toHaveLength(0)
  })

  it('[本文] 見出し（#・##・###）が、本文の本体のとおりに出る（# は 1 つ、## は目次と同じ数・文、### も同じ）', async () => {
    await open(k)
    const heads = screen.getAllByRole('heading')
    expect(heads.filter((h) => h.tagName === 'H1').map((h) => h.textContent)).toEqual([doc.title])
    expect(heads.filter((h) => h.tagName === 'H2').map((h) => h.textContent)).toEqual(h2Of(k))
    expect(heads.filter((h) => h.tagName === 'H3').map((h) => h.textContent)).toEqual(h3Of(k))
  })

  it('[本文] 太字・コードの名前・箇条書き・番号つきの箇条書き・表・リンクが、書き方の印のまま出ず、形になって出る', async () => {
    await open(k)
    const text = document.body.textContent ?? ''
    for (const raw of ['**', '](', '| ---', '```', '`']) {
      expect(text.includes(raw), `「${raw}」がそのまま出ている`).toBe(false)
    }
    // 太字（**…**）は strong に。
    for (const m of doc.text.matchAll(/\*\*([^*]+)\*\*/g)) {
      expect([...document.querySelectorAll('strong, b')].some((e) => e.textContent === m[1]), `太字「${m[1]}」`).toBe(true)
    }
    // コードの名前（`…`）は等幅の要素に。
    for (const m of doc.text.matchAll(/`([^`]+)`/g)) {
      expect([...document.querySelectorAll('code')].some((e) => e.textContent === m[1]), `コード「${m[1]}」`).toBe(true)
    }
    // 箇条書き・番号つきの箇条書き。
    const bullets = [...doc.text.matchAll(/^- (.+)$/gm)].length
    const numbered = [...doc.text.matchAll(/^\d+\. (.+)$/gm)].length
    const items = document.querySelectorAll('li').length
    expect(items).toBeGreaterThanOrEqual(bullets + numbered - 0)
    expect([...document.querySelectorAll('ol li')].filter((li) => !toc().contains(li))).toHaveLength(numbered)
    // 表。
    const tables = [...doc.text.matchAll(/^\|[ -|]*---[ -|]*\|$/gm)].length
    expect(screen.queryAllByRole('table')).toHaveLength(tables)
    // 外のサイトへのリンクは出ない。
    expect([...document.querySelectorAll('a')].filter((a) => /^(https?:)?\/\//.test(a.getAttribute('href') ?? ''))).toEqual([])
  })

  it('[本文] 本文の中のリンク（[文](先)）が、文と先のとおりに出る（# はページの中・/privacy・/terms・mailto: など）', async () => {
    await open(k)
    const anchors = [...document.querySelectorAll('main a, [data-page] a, a')]
    const hrefs = anchors.map((a) => ({ text: a.textContent ?? '', href: decodeURIComponent(a.getAttribute('href') ?? '') }))
    for (const m of doc.text.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)) {
      const [, text, dest] = m as unknown as [string, string, string]
      const ok = hrefs.some((h) => h.text === text && (h.href === dest || h.href === `${doc.path}${dest}`))
      expect(ok, `リンク「${text}」→ ${dest}`).toBe(true)
    }
  })

  it('[本文] 本文の初めの段落（定めた日）は、見出しのすぐ後ろ（出口の行と目次の間）に 1 つだけ出る', async () => {
    await open(k)
    expect(screen.getAllByText(/^定めた日：/)).toHaveLength(1)
  })

  it('[本文] 公開のときに書く目印は、今はそのまま画面に出る（公開の前に check:release が止める）', async () => {
    await open(k)
    const markers = [...doc.text.matchAll(/【公開のときに書く：[^】]*】/g)].map((m) => m[0])
    expect(markers.length).toBeGreaterThan(0)
    for (const m of new Set(markers)) {
      expect(document.body.textContent).toContain(m)
    }
  })
})

// ページの頭に出した、の確かめ：scrollTo(0, 0)・scrollTop = 0・先頭へ scrollIntoView のどれか。
function scrolledToTop(): boolean {
  const calls = vi.mocked(window.scrollTo).mock.calls
  const viaScrollTo = calls.some((c) => {
    const a = c as unknown[]
    if (typeof a[0] === 'object' && a[0] !== null) {
      return ((a[0] as { top?: number }).top ?? 0) === 0
    }
    return (a[1] ?? 0) === 0
  })
  return viaScrollTo || document.documentElement.scrollTop === 0 || document.scrollingElement?.scrollTop === 0
}

// ======================================================================
// [箇条書き] 本文の中の、もう片方のページの中へのリンク
// ======================================================================

describe('本文の中のリンクを押す', () => {
  it('[利用規約 → プライバシーポリシーの窓口] 利用規約の本文の「窓口」を押すと、/privacy の「窓口」の見出しへ移り、フォーカスも移る', async () => {
    const user = userEvent.setup()
    await open('terms', 'out')
    await user.click(screen.getByRole('link', { name: '窓口' }))
    await waitFor(() => expect(pathNow()).toBe('/privacy'))
    await waitFor(() => expect(hashNow()).toBe('#窓口'))
    const target = await screen.findByRole('heading', { name: '窓口' })
    await waitFor(() => expect(document.activeElement).toBe(target))
    expect(document.title).toBe('プライバシーポリシー - RaiseChat')
  })

  it('[プライバシーポリシーの中のリンク] 本文の「窓口」を押すと、同じページの「窓口」の見出しへ移り、フォーカスも移る', async () => {
    const user = userEvent.setup()
    await open('privacy', 'out')
    const link = screen.getAllByRole('link', { name: '窓口' })[0] as HTMLElement
    await user.click(link)
    await waitFor(() => expect(hashNow()).toBe('#窓口'))
    await waitFor(() => expect(document.activeElement).toBe(headingOf('窓口')))
  })
})

// ======================================================================
// [Q-355] URL の境目
// ======================================================================

describe('URL の境目（Q-355）', () => {
  it.each([
    ['/privacy/', 'privacy'],
    ['/PRIVACY', 'privacy'],
    ['/Privacy', 'privacy'],
    ['/terms/', 'terms'],
    ['/TERMS', 'terms'],
  ] as const)('%s は、行き先の仕組みの既定のまま、同じページ（%s）を出す（ログインしていない人）', async (path, kind) => {
    arrange('out')
    mount(path)
    expect(await h1(kind)).toBeInTheDocument()
    expect(pageEl(kind)).not.toBeNull()
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
  })

  it.each([['/privacy/'], ['/PRIVACY'], ['/terms/'], ['/TERMS']])('%s は、ログインしている人も同じページ（移さない）', async (path) => {
    arrange('in1')
    mount(path)
    await screen.findByRole('heading', { level: 1 })
    await quiet(150)
    expect(document.querySelector('[data-page="privacy"], [data-page="terms"]')).not.toBeNull()
    expect(pathNow().toLowerCase().replace(/\/$/, '')).toBe(path.toLowerCase().replace(/\/$/, ''))
  })

  it.each([['/privacy/x'], ['/terms/x'], ['/privacy/x/y']])('%s は、今までどおり「見つかりません」の決まり（ログインしていなければログインの画面へ）', async (path) => {
    arrange('out')
    mount(path)
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(document.querySelector('[data-page="privacy"], [data-page="terms"]')).toBeNull()
  })

  it.each([['/privacy/x'], ['/terms/x']])('%s は、ログインしている人には「見つかりません。」と出す（ポリシーのページは出さない）', async (path) => {
    arrange('in1')
    mount(path)
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(document.querySelector('[data-page="privacy"], [data-page="terms"]')).toBeNull()
  })
})

// ======================================================================
// [画面の移り方の例外] 誰でも開ける S-09・S-10 は移さない（ログインしている人も）
// ======================================================================

describe('画面の移り方の例外（画面設計書「画面の移り方」・C-01）', () => {
  it.each(KINDS)('%s：ログインしていない人を S-02 に移さない（戻り先 next も付かない）', async (k) => {
    await open(k, 'out')
    await quiet(200)
    expect(pathNow()).toBe(DOCS[k].path)
    expect(router.state.location.search).toBe('')
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
  })

  it.each(KINDS)('%s：ログインしている人（ワークスペース 1 個以上）を、ログインしたあとの画面に移さない', async (k) => {
    await open(k, 'in1')
    await quiet(200)
    expect(pathNow()).toBe(DOCS[k].path)
    expect(screen.queryByRole('navigation', { name: 'チャンネル' })).not.toBeInTheDocument()
  })

  it.each(KINDS)('%s：ログインしている人（ワークスペース 0 個）を、ワークスペースを作る画面 S-04 に移さない', async (k) => {
    await open(k, 'in0')
    await quiet(200)
    expect(pathNow()).toBe(DOCS[k].path)
  })

  it('S-01・S-02 は今までどおり、ログインしている人を移す（例外は S-09・S-10 だけ）', async () => {
    arrange('in0')
    mount('/login')
    await waitFor(() => expect(pathNow()).toBe('/workspaces/new'))
  })

  it('ログインしていない人が S-04 を開くと、今までどおり S-02 へ移す（例外を広げない）', async () => {
    arrange('out')
    mount('/workspaces/new')
    await waitFor(() => expect(pathNow()).toBe('/login'))
  })
})
