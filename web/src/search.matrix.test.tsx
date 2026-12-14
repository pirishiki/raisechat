import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLocation, json, returnToTab } from './test/helpers.tsx'
import { back, goTo } from './test/jumpWorld.tsx'
import {
  GENERAL,
  IDS_URL,
  PEOPLE_URL,
  RANDOM,
  S,
  SEARCH_URL,
  addMeetings,
  cards,
  convSelect,
  down,
  installLayoutSim,
  jiroP,
  makeSearchWorld,
  openSearch,
  optionLabels,
  queryResultsList,
  removeLayoutSim,
  saburoP,
  searchPath,
  selectedLabel,
  setupSearchSuite,
  settle,
  sidebarBox,
  topLink,
  userSelect,
  waitCards,
  wordsBox,
  type SearchWorld,
} from './test/searchWorld.tsx'
import { advance, connect, push } from './test/unreadWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」の、返事を待つ間の組み合わせ表（F）の、全部のマスのテスト（jumpMatrix.test.tsx と同じ形）。
// 根拠は、場面の一覧（s06-scenes.md）の F の表と、画面設計書の S-06「探している間」「続き」「結果を出したあとの変化」「戻ったとき」だけ。
//
// 行（待っているもの）：F1 最初の 20 件／F2 続きの 20 件／F3 読み直し／F4 戻ったときの読み直し／F5 チャンネル・メンバーの一覧の読み込み
// 列（待つ間に起きたこと）：a 条件が変わる／b もう一度「検索」／c 知らせ（直す・外す）／d profile の知らせ／e 画面を離れる・ワークスペースを替える／f ログアウト・人が変わる
// テストの名前は「S06-F（行）（列）」。行 F1〜F5 × 列 a〜f の 30 マス。

setupSearchSuite()

beforeEach(() => {
  installLayoutSim()
  document.addEventListener('click', preventNav)
})
afterEach(() => {
  removeLayoutSim()
  document.removeEventListener('click', preventNav)
})
function preventNav(e: Event) {
  // jsdom はページの外へ移れないので、リンクのクリックだけ止める（ボタンでのフォームの送信は止めない）。
  if (e.target instanceof Element && e.target.closest('a') !== null) {
    e.preventDefault()
  }
}

const MORE_URL = /^GET \/api\/workspaces\/3\/search\?.*cursor=/
const PROFILES_URL = /^GET \/api\/users\/profiles/

// 検索の画面（会議 3 件・資料 3 件のある世界）を出す。
function world(): SearchWorld {
  const w = makeSearchWorld({ second: true })
  addMeetings(w, 3, RANDOM, '会議')
  addMeetings(w, 3, RANDOM, '資料')
  return w
}

function heldCount(g: { held: { count: number } }): number {
  return g.held.count
}

// 出ている札の本文（上から）。
function texts(): string[] {
  return cards().map((c) => c.textContent ?? '')
}

async function logout(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
  const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
  if (confirm !== null) {
    await user.click(confirm)
  }
  await screen.findByRole('heading', { name: 'ログイン' })
}

// ======================================================================
// F1 最初の 20 件を待っている間
// ======================================================================

describe('F1 最初の 20 件を待つ間', () => {
  it('S06-F1a 条件が変わる（一覧の列から探す）：新しい条件で探し、古い返事は捨てる', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await user.type(sidebarBox(), '資料{Enter}')
    await waitCards(3)
    gate.open()
    await settle(100)
    expect(texts().every((t) => t.includes('資料'))).toBe(true)
    expect(cards()).toHaveLength(3)
  })

  it('S06-F1a 条件が変わる（戻る・進む）：新しい条件で探し、古い返事は捨てる', async () => {
    const w = world()
    await openSearch(searchPath({ q: '資料' }))
    await waitCards(3)
    await goTo(searchPath({ q: '会議' }))
    const gate = w.hold(SEARCH_URL, 1)
    await goTo(searchPath({ q: '資料', conversation: RANDOM }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await back()
    await waitFor(() => expect(wordsBox()).toHaveValue('会議'))
    await waitCards(3)
    gate.open()
    await settle(100)
    expect(texts().every((t) => t.includes('会議'))).toBe(true)
  })

  it('S06-F1b もう一度「検索」：押せない（押しても探さない）', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    const busy = screen.getByRole('button', { name: S.SEARCHING })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    await user.click(busy)
    await user.type(wordsBox(), '{Enter}', { skipClick: true })
    await settle(80)
    expect(w.searchCount()).toBe(1)
    gate.open()
    await waitCards(3)
  })

  it('S06-F1c 知らせ：返事を出したあとで読み直す（待つ間に直された分も、今の本文になる）', async () => {
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await connect()
    const target = w.msgs.find((m) => m.body.startsWith('会議の話'))
    if (target === undefined) {
      throw new Error('世界に発言がない')
    }
    w.edit(target.id, '会議の話は直されました')
    push(w.changedNotice(RANDOM))
    await settle(80)
    // 返事を待つ間は、読み直さない（読み直す札がまだない）。
    expect(w.refreshCount()).toBe(0)
    gate.open()
    await waitCards(3)
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThanOrEqual(1))
    await waitFor(() => expect(texts().some((t) => t.includes('会議の話は直されました'))).toBe(true))
  })

  it('S06-F1d profile の知らせ：返事を出したあとで直す（今の名前になる）', async () => {
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await connect()
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    gate.open()
    await waitCards(3)
    await waitFor(() => expect(texts().every((t) => t.includes('鈴木 新次郎'))).toBe(true))
  })

  it('S06-F1e 画面を離れる：返事は捨てる（会話へ移っても、結果は出ない）', async () => {
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await goTo('/w/3/c/7')
    gate.open()
    await settle(100)
    expect(queryResultsList()).toBeNull()
    expect(cards()).toHaveLength(0)
    expect(screen.queryByText(/会議の話/)).toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    void w
  })

  it('S06-F1e ワークスペースを替える：返事は捨てる（別のワークスペースの画面に混ぜない）', async () => {
    const w = world()
    const user = userEvent.setup()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    const rail = await screen.findByRole('navigation', { name: 'ワークスペース' })
    await user.click(await waitFor(() => Array.from(rail.querySelectorAll('a')).find((a) => (a.textContent ?? '').includes('デ')) as HTMLElement))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/4/))
    gate.open()
    await settle(100)
    expect(screen.queryByText(/会議の話/)).toBeNull()
  })

  it('S06-F1f ログアウト：覚えを消す。返事は使わない', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    await logout(user)
    gate.open()
    await settle(100)
    expect(screen.queryByText(/会議の話/)).toBeNull()
    expect(screen.getByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(sessionStorage.length === 0 || Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.getItem(sessionStorage.key(i) ?? '') ?? '').every((v) => !v.includes('会議の話'))).toBe(true)
  })

  it('S06-F1f 人が変わる（C-11）：前の返事は使わず、新しい人として探し直した結果を出す', async () => {
    const w = world()
    const target = w.msgs.find((m) => m.body.startsWith('会議の話'))
    if (target === undefined) {
      throw new Error('世界に発言がない')
    }
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    w.edit(target.id, '会議の話を別の人の画面で直した')
    w.base.me = { id: saburoP.id, login_id: saburoP.login_id, display_name: saburoP.display_name }
    await returnToTab()
    await waitFor(() => expect(w.searchCount()).toBeGreaterThanOrEqual(2))
    gate.open()
    await waitCards(3)
    await settle(100)
    // 古い返事（直す前の本文）ではなく、新しい探し直しの結果。
    expect(texts().some((t) => t.includes('会議の話を別の人の画面で直した'))).toBe(true)
  })
})

// ======================================================================
// F2 続きの 20 件を待っている間
// ======================================================================

// 会議 45 件の結果を出して、続きの返事を止める。
async function holdMore(w: SearchWorld) {
  addMeetings(w, 45, RANDOM, '続き')
  await openSearch(searchPath({ q: '続き' }))
  await waitCards(20)
  const gate = w.hold(MORE_URL, 1)
  await userEvent.setup().click(screen.getByRole('button', { name: S.MORE }))
  await waitFor(() => expect(heldCount(gate)).toBe(1))
  return gate
}

describe('F2 続きの 20 件を待つ間', () => {
  it('S06-F2a 条件が変わる：続きの返事は捨てる', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = await holdMore(w)
    await user.type(sidebarBox(), '会議{Enter}')
    await waitCards(3)
    gate.open()
    await settle(100)
    expect(cards()).toHaveLength(3)
    expect(texts().every((t) => t.includes('会議'))).toBe(true)
  })

  it('S06-F2b もう一度「検索」：探し直し、続きの返事は捨てる', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = await holdMore(w)
    await user.click(screen.getByRole('button', { name: S.SEARCH }))
    await waitFor(() => expect(w.searches().filter((s) => s.cursor === null && s.q === '続き').length).toBe(2))
    await waitCards(20)
    gate.open()
    await settle(100)
    // 続きの 20 件は足さない（探し直しの最初の 20 件のまま）。
    expect(cards()).toHaveLength(20)
  })

  it('S06-F2c 知らせ：足したあとで、足した分も読み直す', async () => {
    const w = world()
    const gate = await holdMore(w)
    await connect()
    await settle(80)
    const base = w.refreshCount()
    // 結果は新しい順に 20 件ずつ。新しいほうから 26 番目は、待っている続き（21〜40 番目）に入る。
    const added = w.msgs.filter((m) => m.body.startsWith('続き')).sort((a, b) => b.id - a.id)
    const first = added[25]
    if (first === undefined) {
      throw new Error('世界に発言がない')
    }
    // 続きに入る発言を、待つ間に直す。
    w.edit(first.id, '続きの話を待つ間に直した')
    push(w.changedNotice(RANDOM))
    gate.open()
    await waitCards(40)
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(base))
    const last = w.refreshes().at(-1) ?? []
    expect(last).toContain(first.id)
    await waitFor(() => expect(texts().some((t) => t.includes('続きの話を待つ間に直した'))).toBe(true))
  })

  it('S06-F2d profile の知らせ：足したあとで、足した分も今の名前', async () => {
    const w = world()
    const gate = await holdMore(w)
    await connect()
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    gate.open()
    await waitCards(40)
    await waitFor(() => expect(texts().every((t) => t.includes('鈴木 新次郎'))).toBe(true))
  })

  it('S06-F2e 画面を離れる：続きの返事は捨てる', async () => {
    const w = world()
    const gate = await holdMore(w)
    await goTo('/w/3/c/7')
    gate.open()
    await settle(100)
    expect(cards()).toHaveLength(0)
    expect(queryResultsList()).toBeNull()
  })

  it('S06-F2c 知らせで全部外れた（絞り込みの会話が読めなくなった）：続きの返事のあと、別の条件で「検索」を押しても、見出しへフォーカスを取らない', async () => {
    // レビューで見つけた：続きの返事が届いたとき、結果がもう出ていない（この会話では探せません）と、
    // 「足したあとのフォーカスの頼み」が使われずに残り、次に結果が出たときに見出しへ移していた。
    const user = userEvent.setup()
    const w = world()
    addMeetings(w, 25, RANDOM, '続き')
    w.add(GENERAL, { body: '続きの general' })
    await openSearch(searchPath({ q: '続き', conversation: RANDOM }))
    await waitCards(20)
    await connect()
    await settle(80)
    // 続きの返事を、合図まで止める（足すものがない返事にする）。
    let open: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      open = resolve
    })
    w.when(MORE_URL, async () => {
      await wait
      return json(200, { results: [], has_more: false, cursor: '' })
    }, 1)
    await user.click(screen.getByRole('button', { name: S.MORE }))
    w.deleteChannel(RANDOM)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(screen.getAllByText(S.CONV_GONE).length).toBeGreaterThan(0))
    open()
    await settle(100)
    // 絞り込みを外して探す。フォーカスは「検索」のボタンのまま（S-06「フォーカス」）。
    await user.selectOptions(convSelect(), '')
    const button = screen.getByRole('button', { name: S.SEARCH })
    await user.click(button)
    await waitCards(1)
    await settle(50)
    expect(button).toHaveFocus()
  })

  it('S06-F2f ログアウト：続きの返事は使わない・覚えを消す', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = await holdMore(w)
    await logout(user)
    gate.open()
    await settle(100)
    expect(cards()).toHaveLength(0)
    expect(screen.getByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
  })
})

// ======================================================================
// F3 読み直しを待っている間
// ======================================================================

// 会議 3 件の結果を出し、線をつなぎ、知らせで始まる読み直しの返事を止める。
async function holdRefresh(w: SearchWorld) {
  await openSearch(searchPath({ q: '会議' }))
  await waitCards(3)
  await connect()
  await settle(80)
  const base = w.refreshCount()
  const gate = w.hold(IDS_URL, 1)
  push(w.changedNotice(RANDOM))
  await waitFor(() => expect(heldCount(gate)).toBe(1))
  return { gate, base }
}

describe('F3 読み直しを待つ間', () => {
  it('S06-F3a 条件が変わる：読み直しの返事は捨てる（別の条件の結果に混ぜない）', async () => {
    const user = userEvent.setup()
    const w = world()
    const { gate } = await holdRefresh(w)
    await user.type(sidebarBox(), '資料{Enter}')
    await waitCards(3)
    const target = w.msgs.find((m) => m.body.startsWith('会議の話'))
    if (target !== undefined) {
      w.edit(target.id, '会議の話を直した')
    }
    gate.open()
    await settle(100)
    expect(texts().every((t) => t.includes('資料'))).toBe(true)
    expect(cards()).toHaveLength(3)
  })

  it('S06-F3b もう一度「検索」：読み直しの返事は捨てる（探し直した結果が残る）', async () => {
    const user = userEvent.setup()
    const w = world()
    const { gate } = await holdRefresh(w)
    const target = w.msgs.find((m) => m.body.startsWith('会議の話'))
    if (target === undefined) {
      throw new Error('世界に発言がない')
    }
    w.edit(target.id, '会議の話を探し直しの前に直した')
    await user.click(screen.getByRole('button', { name: S.SEARCH }))
    await waitFor(() => expect(texts().some((t) => t.includes('探し直しの前に直した'))).toBe(true))
    gate.open()
    await settle(100)
    // 古い時点の返事（直す前の本文）で上書きされない。
    expect(texts().some((t) => t.includes('探し直しの前に直した'))).toBe(true)
  })

  it('S06-F3c 知らせ：返事のあとで、まとめてもう 1 回だけ読み直す', async () => {
    const w = world()
    const { gate, base } = await holdRefresh(w)
    push(w.changedNotice(RANDOM))
    push(w.changedNotice(RANDOM))
    await settle(80)
    expect(w.refreshCount()).toBe(base + 1)
    gate.open()
    await waitFor(() => expect(w.refreshCount()).toBe(base + 2))
    await settle(100)
    expect(w.refreshCount()).toBe(base + 2)
  })

  it('S06-F3d profile の知らせ：読み直しの返事のあとも、今の名前', async () => {
    const w = world()
    const { gate } = await holdRefresh(w)
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    gate.open()
    await waitFor(() => expect(texts().every((t) => t.includes('鈴木 新次郎'))).toBe(true))
  })

  it('S06-F3e 画面を離れる：聞き直しを止める（失敗が続いても、離れたあとは呼ばない）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = world()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    await connect()
    await settle(80)
    w.when(IDS_URL, down)
    push(w.changedNotice(RANDOM))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThanOrEqual(2))
    await goTo('/w/3/c/7')
    await settle(50)
    const after = w.refreshCount()
    await advance(120_000)
    expect(w.refreshCount()).toBe(after)
  })

  it('S06-F3f ログアウト：聞き直しを止める', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = world()
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(3)
    await connect()
    await settle(80)
    w.when(IDS_URL, down)
    push(w.changedNotice(RANDOM))
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThanOrEqual(2))
    await logout(user)
    await settle(50)
    const after = w.refreshCount()
    await advance(120_000)
    expect(w.refreshCount()).toBe(after)
  })
})

// ======================================================================
// F4 戻ったときの読み直しを待っている間
// ======================================================================

// 検索（会議 3 件）→ 先頭の札を押して会話へ → 戻る。戻ったときの読み直しの返事を止める。
// count：「会議」の結果の数（会話 7 の発言を足したときは 4）。
async function holdRestoreRefresh(w: SearchWorld, count = 3) {
  const user = userEvent.setup()
  await openSearch(searchPath({ q: '会議' }))
  await waitCards(count)
  await user.click(topLink(cards()[0] as HTMLElement))
  await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/\d+(\?at=\d+)?$/))
  const gate = w.hold(IDS_URL, 1)
  await back()
  await waitCards(count)
  await waitFor(() => expect(heldCount(gate)).toBe(1))
  return { gate, user }
}

describe('F4 戻ったときの読み直しを待つ間', () => {
  it('S06-F4a 条件が変わる：読み直しの返事は捨てる', async () => {
    const w = world()
    // 会話 7 の発言を、検索の結果にする。
    const g = makeSearchWorldGeneral(w)
    void g
    const { gate, user } = await holdRestoreRefresh(w, 4)
    await user.type(sidebarBox(), '資料{Enter}')
    await waitCards(3)
    gate.open()
    await settle(100)
    expect(texts().every((t) => t.includes('資料'))).toBe(true)
  })

  it('S06-F4b もう一度「検索」：探し直し、読み直しの返事は捨てる', async () => {
    const w = world()
    const { gate, user } = await holdRestoreRefresh(w)
    const searches = w.searchCount()
    await user.click(screen.getByRole('button', { name: S.SEARCH }))
    await waitFor(() => expect(w.searchCount()).toBe(searches + 1))
    gate.open()
    await settle(100)
    expect(cards()).toHaveLength(3)
  })

  it('S06-F4c 知らせ：返事のあとで、まとめてもう 1 回', async () => {
    const w = world()
    const { gate } = await holdRestoreRefresh(w)
    await connect()
    await settle(60)
    const before = w.refreshCount()
    push(w.changedNotice(RANDOM))
    push(w.changedNotice(RANDOM))
    await settle(80)
    expect(w.refreshCount()).toBe(before)
    gate.open()
    await waitFor(() => expect(w.refreshCount()).toBeGreaterThan(before))
  })

  it('S06-F4d profile の知らせ：返事のあとも今の名前', async () => {
    const w = world()
    const { gate } = await holdRestoreRefresh(w)
    await connect()
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    gate.open()
    await waitFor(() => expect(texts().every((t) => t.includes('鈴木 新次郎'))).toBe(true))
  })

  it('S06-F4e 画面を離れる：読み直しの返事は捨てる（会話の画面に影響しない）', async () => {
    const w = world()
    const { gate } = await holdRestoreRefresh(w)
    await goTo('/w/3/c/7')
    gate.open()
    await settle(100)
    expect(queryResultsList()).toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('S06-F4f ログアウト：覚えは使わない（消えたまま。返事で書き戻さない）', async () => {
    const w = world()
    const { gate, user } = await holdRestoreRefresh(w)
    await logout(user)
    gate.open()
    await settle(100)
    for (let i = 0; i < sessionStorage.length; i++) {
      expect(sessionStorage.getItem(sessionStorage.key(i) ?? '') ?? '').not.toContain('会議の話')
    }
    expect(cards()).toHaveLength(0)
  })
})

// 会話 7（general）に「会議」の発言を足す（戻ったとき用：会話 7 へ移れる結果にする）。
function makeSearchWorldGeneral(w: SearchWorld) {
  return [w.add(GENERAL, { body: '会議の general 発言' })]
}

// ======================================================================
// F5 チャンネル・メンバーの一覧を読み込んでいる間
// ======================================================================

describe('F5 一覧を読み込む間', () => {
  it('S06-F5a 条件が変わる：選ぶ箱を、新しい場所の番号で「読み込んでいます…」にする。届いたら名前', async () => {
    const w = world()
    const gate = w.hold(PEOPLE_URL, 1)
    await openSearch(searchPath({ q: '会議', user: jiroP.id }))
    expect(selectedLabel(userSelect())).toBe(S.LOADING)
    await goTo(searchPath({ q: '資料', user: saburoP.id }))
    await waitFor(() => expect(wordsBox()).toHaveValue('資料'))
    expect(selectedLabel(userSelect())).toBe(S.LOADING)
    gate.open()
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('佐藤 三郎（@saburo）'))
  })

  it('S06-F5b もう一度「検索」：探すのは一覧を待たない', async () => {
    const user = userEvent.setup()
    const w = world()
    const gate = w.hold(PEOPLE_URL, 1)
    await openSearch(searchPath({ q: '会議', user: jiroP.id }))
    await waitCards(3)
    await user.click(screen.getByRole('button', { name: S.SEARCH }))
    await waitFor(() => expect(w.searchCount()).toBe(2))
    expect(selectedLabel(userSelect())).toBe(S.LOADING)
    gate.open()
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
  })

  it('S06-F5c 知らせ（members）：一覧を読み直す', async () => {
    const w = world()
    await openSearch(searchPath({ q: '会議', user: jiroP.id }))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
    await connect()
    await settle(80)
    const before = w.count(PEOPLE_URL)
    const gate = w.hold(PEOPLE_URL, 1)
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(heldCount(gate)).toBe(1))
    expect(w.count(PEOPLE_URL)).toBe(before + 1)
    gate.open()
    await waitCards(3)
  })

  it('S06-F5d profile の知らせ：名前を読み直す（選ぶ箱の名前が今の名前になる）', async () => {
    const w = world()
    await openSearch(searchPath({ q: '会議', user: jiroP.id }))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
    await connect()
    await settle(80)
    w.rename(jiroP.id, '鈴木 新次郎')
    push({ type: 'profile', user_id: jiroP.id })
    await waitFor(() => expect(optionLabels(userSelect())).toContain('鈴木 新次郎（@jiro）'))
    expect(w.count(PROFILES_URL)).toBeGreaterThan(0)
  })

  it('S06-F5e 画面を離れる：一覧の返事は捨てる（会話の画面は壊れず、戻ると一覧を読み直して名前が出る）', async () => {
    const w = world()
    const gate = w.hold(PEOPLE_URL, 1)
    await openSearch(searchPath({ q: '会議', user: jiroP.id }))
    await goTo('/w/3/c/7')
    gate.open()
    await settle(100)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(screen.queryByText('画面の表示に失敗しました。最初の画面から開き直してください。')).toBeNull()
    await goTo(searchPath({ q: '会議', user: jiroP.id }))
    await waitFor(() => expect(selectedLabel(userSelect())).toBe('鈴木 次郎（@jiro）'))
    expect(convSelect()).toBeInTheDocument()
  })

  it('S06-F5f ログアウト・人が変わる（C-11）：前の人の一覧は使わず、新しい人として読み直す', async () => {
    const w = world()
    const gate = w.hold(PEOPLE_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    w.base.me = { id: saburoP.id, login_id: saburoP.login_id, display_name: saburoP.display_name }
    await returnToTab()
    await waitFor(() => expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(1))
    gate.open()
    await settle(100)
    // 新しい人の画面として、一覧を読み直した（「自分（〇〇）」は新しい人の名前）。
    await waitFor(() => expect(optionLabels(userSelect())).toContain('自分（佐藤 三郎）'))
  })
})
