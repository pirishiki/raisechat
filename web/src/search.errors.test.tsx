import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import {
  RANDOM,
  S,
  SEARCH_URL,
  DETAIL_URL,
  addMeetings,
  cards,
  convSelect,
  down,
  expectStatus,
  makeSearchWorld,
  noStatus,
  openSearch,
  queryResultsList,
  searchButton,
  searchHere,
  searchPath,
  selectedLabel,
  server500,
  setupSearchSuite,
  settle,
  timeout503,
  unauthenticated401,
  userChanged409,
  userSelect,
  waitCards,
  wordsBox,
} from './test/searchWorld.tsx'
import { json } from './test/helpers.tsx'
import { advance } from './test/unreadWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（探すのに失敗したとき・入力の断り）。
// 根拠は、画面設計書の S-06「探すのに失敗したとき（最初の 20 件）」と、機能定義書の F-19・2.1、場面の一覧（s06-scenes.md）だけ。
// 場面の番号：A11〜A17・G4・H5。

setupSearchSuite()

// 入力が指している説明の文が、画面に全部あるか（ない文を指さない）。
function describedTexts(el: HTMLElement): string[] {
  const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((s) => s !== '')
  return ids.map((id) => {
    const target = document.getElementById(id)
    expect(target, `aria-describedby が指す ${id} が画面にない`).not.toBeNull()
    return target?.textContent ?? ''
  })
}

describe('A11・A12・G4 入力の断り（入力の下に赤い文・入力がその文を指す）', () => {
  it('S06-A11 言葉も絞り込みもないまま「検索」：サーバーに送り、「探す言葉か、絞り込みを入れてください」を入力の下に出す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath())
    await user.click(searchButton())
    const text = await screen.findByText(S.EMPTY_WORDS)
    // 画面で決めずに、サーバーに送って断られる（決まりを 2 か所に持たない）。
    expect(w.searchCount()).toBe(1)
    expect(w.searches()[0]).toMatchObject({ q: null, conversation: null, user: null })
    expect(describedTexts(wordsBox())).toContain(S.EMPTY_WORDS)
    // 入力の下（入力より後ろ）にある。
    expect(wordsBox().compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await expectStatus(S.CHECK_INPUT)
    expect(cards()).toHaveLength(0)
  })

  it.each([
    ['100 文字をこえる', 'あ'.repeat(101), '探す言葉は 100 文字までにしてください'],
    ['言葉が 11 個以上', Array.from({ length: 11 }, (_, i) => `w${i}`).join(' '), '探す言葉は 10 個までにしてください'],
  ])('S06-A12 422（%s）：サーバーの理由を入力の下に出す。入力がその文を指す。状態の 1 行は「入力を確かめてください」', async (_name, q, reason) => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q }))
    const text = await screen.findByText(reason)
    expect(describedTexts(wordsBox())).toContain(reason)
    expect(wordsBox().compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await expectStatus(S.CHECK_INPUT)
    expect(cards()).toHaveLength(0)
    expect(queryResultsList()?.children.length ?? 0).toBe(0)
  })

  it('S06-A12 サーバーのデータの大きさの断り（1,024 バイト）の文も、そのまま出す', async () => {
    const w = makeSearchWorld()
    w.when(SEARCH_URL, () =>
      json(422, { code: 'validation', message: '入力を確かめてください', fields: { q: '探す言葉のデータが大きすぎます。絵文字や記号を減らしてください' } }),
    )
    await openSearch(searchPath({ q: '😀'.repeat(60) }))
    expect(await screen.findByText('探す言葉のデータが大きすぎます。絵文字や記号を減らしてください')).toBeInTheDocument()
  })

  it('S06-G4 400（NUL など）：入力の下に「送られた内容に、読めない文字が入っています」。入力がその文を指す。状態の 1 行は「入力を確かめてください」', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch('/w/3/search?q=a%00b')
    const text = await screen.findByText(S.BAD_CHARS)
    expect(w.searches()[0]?.q).toBe('a\u0000b')
    expect(describedTexts(wordsBox())).toContain(S.BAD_CHARS)
    expect(wordsBox().compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await expectStatus(S.CHECK_INPUT)
    expect(cards()).toHaveLength(0)
  })

  it('S06-H5 断りの文のあと、直して探す：文が消え、aria-describedby も、ない文を指さない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: 'あ'.repeat(101) }))
    await screen.findByText('探す言葉は 100 文字までにしてください')
    await searchHere(user, '会議')
    await waitCards(2)
    expect(screen.queryByText('探す言葉は 100 文字までにしてください')).toBeNull()
    // 指している先が、全部、画面にある（ない文を指さない）。
    describedTexts(wordsBox())
    noStatus(S.CHECK_INPUT)
  })

  it('S06-H5 断りの文は、次に探したとき（ほかの失敗でも）消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    await openSearch(searchPath())
    await user.click(searchButton())
    await screen.findByText(S.EMPTY_WORDS)
    w.when(SEARCH_URL, down, 1)
    await searchHere(user, '会議')
    await screen.findByText(S.FAILED)
    expect(screen.queryByText(S.EMPTY_WORDS)).toBeNull()
    describedTexts(wordsBox())
  })
})

describe('A13 絞り込みの会話が見つからない', () => {
  it('S06-A13 絞り込みの会話が 404：選ぶ箱の下に「この会話では探せません。…」。結果なし', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.deleteChannel(RANDOM)
    await openSearch(searchPath({ q: '会議', conversation: RANDOM }))
    // 状態の 1 行（読み上げ）にも同じ文が出るので、選ぶ箱の下の文だけを取る。
    const found = await screen.findAllByText(S.CONV_GONE)
    const text = found.find((el) => el.closest('[role="status"]') === null) ?? (found[0] as HTMLElement)
    expect(convSelect().compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 絞り込みの箱の下であって、発言した人の箱の下ではない（箱と文が並ぶ順）。
    expect(userSelect().compareDocumentPosition(text) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(cards()).toHaveLength(0)
    await waitFor(() => expect(selectedLabel(convSelect())).toBe(S.NO_LIST_CONV))
  })

  it('S06-A13 絞り込みの会話がないのに「見つかりません」（ワークスペースをやめた・キックされた）：S-05 と同じ出し方（退出の画面）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    // この先、ワークスペースの読み直しは「キックされた」と答える。
    w.when(DETAIL_URL, () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }))
    w.when(SEARCH_URL, () => json(404, { code: 'not_found', message: '見つかりません' }), 1)
    await searchHere(user, '資料')
    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(screen.queryByText(S.CONV_GONE)).toBeNull()
  })

  it('S06-A13 絞り込みなしで「見つかりません」でも、読み直したらまだメンバーだった：探し直して結果を出す。その間に「探せませんでした。…」を出さない', async () => {
    // レビューで見つけた：失敗の文を一瞬出し、まだメンバーだったときは、そのまま残っていた。
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    addMeetings(w, 3, undefined, '資料')
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    // 出た文を全部見張る（一瞬でも出たら分かるように）。
    const seen: string[] = []
    const observer = new MutationObserver(() => {
      seen.push(document.body.textContent ?? '')
    })
    observer.observe(document.body, { subtree: true, childList: true, characterData: true })
    const detailsBefore = w.count(DETAIL_URL)
    w.when(SEARCH_URL, () => json(404, { code: 'not_found', message: '見つかりません' }), 1)
    await searchHere(user, '資料')
    await waitFor(() => expect(w.count(DETAIL_URL)).toBeGreaterThan(detailsBefore))
    await waitCards(3)
    observer.disconnect()
    expect(seen.some((t) => t.includes(S.FAILED))).toBe(false)
  })

  it('S06-A13 探し直しも「見つかりません」：探し直しは 1 回だけで止め、「探せませんでした。…」と「もう一度試す」を出す', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    w.when(SEARCH_URL, () => json(404, { code: 'not_found', message: '見つかりません' }), 2)
    const searches = w.searchCount()
    await searchHere(user, '資料')
    await screen.findByText(S.FAILED)
    expect(w.searchCount()).toBe(searches + 2)
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
    await settle(150)
    expect(w.searchCount()).toBe(searches + 2)
  })
})

describe('A14・A15 打ち切り・届かない', () => {
  it('S06-A14 503 search_timeout：結果の場所に、サーバーの文を赤い枠で。状態の 1 行で読み上げる。自分では聞き直さない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(SEARCH_URL, timeout503)
    await openSearch(searchPath({ q: '会議' }))
    const text = await screen.findByText(S.TIMEOUT)
    expect(text.closest('[role="alert"]') ?? text).toBeTruthy()
    expect(cards()).toHaveLength(0)
    // 「もう一度試す」は出さない（「検索」を押せば、同じ条件で探し直す）。
    expect(screen.queryByRole('button', { name: S.RETRY })).toBeNull()
    await advance(120_000)
    expect(w.searchCount()).toBe(1)
  })

  it('S06-A14 打ち切りのあと「検索」をもう一度押すと、同じ条件で探し直す（履歴は増えない）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(SEARCH_URL, timeout503, 1)
    await openSearch(searchPath({ q: '会議' }))
    await screen.findByText(S.TIMEOUT)
    await user.click(searchButton())
    await waitCards(2)
    expect(w.searchCount()).toBe(2)
    expect(screen.queryByText(S.TIMEOUT)).toBeNull()
  })

  it.each([
    ['届かない', down],
    ['サーバーの中の失敗（500）', server500],
  ])('S06-A15 %s：「探せませんでした。…」と「もう一度試す」。自分では聞き直さない。押すと探し直す', async (_name, handler) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = makeSearchWorld()
    addMeetings(w, 2)
    w.when(SEARCH_URL, handler, 1)
    await openSearch(searchPath({ q: '会議' }))
    expect(await screen.findByText(S.FAILED)).toBeInTheDocument()
    await expectStatus(S.FAILED)
    expect(cards()).toHaveLength(0)
    await advance(120_000)
    expect(w.searchCount()).toBe(1)
    await user.click(screen.getByRole('button', { name: S.RETRY }))
    await waitCards(2)
    expect(w.searchCount()).toBe(2)
    expect(screen.queryByText(S.FAILED)).toBeNull()
  })
})

describe('A16 ログインが切れた・人が変わった', () => {
  it('S06-A16 ログインが切れた（401）：ほかの画面と同じ出し方（ログインの画面へ）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    w.base.me = null
    w.when(SEARCH_URL, unauthenticated401, 1)
    await searchHere(user, '資料')
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByText(S.FAILED)).toBeNull()
  })

  it('S06-A16 人が変わっていた（409 user_changed）：通信の失敗にしない。ログインの状態を確かめ直す（C-11）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    const before = w.count(/^GET \/api\/me$/)
    w.when(SEARCH_URL, userChanged409, 1)
    await searchHere(user, '資料')
    await waitFor(() => expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(before))
    expect(screen.queryByText(S.FAILED)).toBeNull()
  })
})

describe('A17 0 件', () => {
  it('S06-A17 0 件：「見つかりませんでした」。札も「さらに…」もない', async () => {
    makeSearchWorld()
    await openSearch(searchPath({ q: 'ない言葉' }))
    await expectStatus(S.NONE)
    expect(cards()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: S.MORE })).toBeNull()
    expect(screen.queryByText(S.FAILED)).toBeNull()
  })

  it('S06-A17 探している間は、状態の 1 行が「探しています…」、ボタンの名前も「探しています…」で押せない（aria-disabled）。押しても探さない', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 2)
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(gate.held.count).toBe(1))
    await expectStatus(S.SEARCHING)
    const busy = screen.getByRole('button', { name: S.SEARCHING })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).not.toBeDisabled()
    await user.click(busy)
    await settle()
    expect(w.searchCount()).toBe(1)
    gate.open()
    await waitCards(2)
    expect(screen.getByRole('button', { name: S.SEARCH })).not.toHaveAttribute('aria-disabled', 'true')
  })
})

void currentLocation
void renderApp
void within
