import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  RANDOM,
  S,
  addMeetings,
  cards,
  countText,
  down,
  empty200,
  expectStatus,
  makeSearchWorld,
  openSearch,
  partialText,
  resultsHeading,
  searchPath,
  server500,
  setupSearchSuite,
  settle,
  timeout503,
  topLink,
  waitCards,
} from './test/searchWorld.tsx'
import { advance } from './test/unreadWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（続き「さらに 20 件を表示」）。
// 根拠は、画面設計書の S-06「続き」と、場面の一覧（s06-scenes.md）だけ。場面の番号：C1〜C4・L1。

setupSearchSuite()

const MORE_URL = /^GET \/api\/workspaces\/3\/search\?.*cursor=/

function moreButton(): HTMLElement {
  return screen.getByRole('button', { name: S.MORE })
}

describe('C 続き', () => {
  it('S06-C1 「さらに 20 件を表示」成功：下に足し、足した最初の札のリンクへフォーカス。件数を数え直す。続きがなくなればボタンが消える', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 45)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    await expectStatus(partialText(20))
    await user.click(moreButton())
    await waitCards(40)
    // 続きは、前の返事の印（cursor）を付けて、同じ言葉で聞く。
    expect(w.searches()[1]).toMatchObject({ q: '会議', cursor: 'c20' })
    // 足した最初の札（21 番目）のリンクへフォーカス。
    await waitFor(() => expect(topLink(cards()[20] as HTMLElement)).toHaveFocus())
    await expectStatus(partialText(40))
    expect(screen.queryByText(partialText(20))).toBeNull()
    // 上の 20 件は、そのまま。重ならない。
    const texts = cards().map((c) => c.textContent)
    expect(new Set(texts).size).toBe(40)
    await user.click(moreButton())
    await waitCards(45)
    await waitFor(() => expect(topLink(cards()[40] as HTMLElement)).toHaveFocus())
    await expectStatus(countText(45))
    expect(screen.queryByRole('button', { name: S.MORE })).toBeNull()
  })

  it('S06-C2 足すものがなかった（間に消された）：ボタンが消え、フォーカスは結果の見出しへ', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 30)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    w.when(MORE_URL, empty200, 1)
    await user.click(moreButton())
    await waitFor(() => expect(screen.queryByRole('button', { name: S.MORE })).toBeNull())
    expect(cards()).toHaveLength(20)
    await waitFor(() => expect(resultsHeading()).toHaveFocus())
    await expectStatus(countText(20))
  })

  it.each([
    ['届かない', down, S.MORE_FAILED],
    ['サーバーの中の失敗（500）', server500, S.MORE_FAILED],
    ['打ち切り（search_timeout）', timeout503, S.TIMEOUT],
  ])('S06-C3 失敗（%s）：ボタンの上に文を出し、ボタンの名前は「もう一度試す」（フォーカスはボタン）。自分では聞き直さない。押すと続きを読む', async (_name, handler, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = makeSearchWorld()
    addMeetings(w, 30)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    w.when(MORE_URL, handler, 1)
    await user.click(moreButton())
    const message = await screen.findByText(text)
    const retry = screen.getByRole('button', { name: S.RETRY })
    // 文はボタンの上。フォーカスはボタンに残る。
    expect(message.compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(retry).toHaveFocus()
    // 出ている 20 件はそのまま。
    expect(cards()).toHaveLength(20)
    const calls = w.searchCount()
    await advance(120_000)
    expect(w.searchCount()).toBe(calls)
    // 人が押すと、同じ続きの印で読み、足した最初の札へ。
    await user.click(retry)
    await waitCards(30)
    expect(w.searches().at(-1)).toMatchObject({ cursor: 'c20' })
    expect(screen.queryByText(text)).toBeNull()
    await waitFor(() => expect(topLink(cards()[20] as HTMLElement)).toHaveFocus())
  })

  it('S06-C4 読み込み中にもう一度押す：二重に読まない（ボタンは「読み込んでいます…」で aria-disabled）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 30)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    const gate = w.hold(MORE_URL, 1)
    await user.click(moreButton())
    await waitFor(() => expect(gate.held.count).toBe(1))
    const busy = screen.getByRole('button', { name: S.LOADING })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).not.toBeDisabled()
    expect(busy).toHaveFocus()
    await user.click(busy)
    await user.keyboard('{Enter}')
    await settle()
    // 最初の 1 回と、続きの 1 回だけ。
    expect(w.searchCount()).toBe(2)
    gate.open()
    await waitCards(30)
    expect(w.searchCount()).toBe(2)
  })
})

describe('L1 何ページも読み足す', () => {
  it('S06-L1 400 件を 20 回に分けて読み足しても動く（札が重ならず、全部出て、最後にボタンが消える）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 400)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    for (let page = 2; page <= 20; page++) {
      await user.click(moreButton())
      await waitCards(page * 20)
    }
    await expectStatus(countText(400))
    expect(screen.queryByRole('button', { name: S.MORE })).toBeNull()
    expect(new Set(cards().map((c) => c.textContent)).size).toBe(400)
    expect(w.searchCount()).toBe(20)
    expect(w.searches().every((s) => s.q === '会議')).toBe(true)
  }, 120_000)

  it('S06-L1 続きの途中で別の言葉に替えて探すと、前の続きの印は使わない（印なしで、新しい言葉の最初の 20 件）', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    addMeetings(w, 30, RANDOM, '会議')
    addMeetings(w, 3, RANDOM, '資料')
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(20)
    await user.click(moreButton())
    await waitCards(30)
    await user.type(screen.getByLabelText(S.SIDEBAR), '資料{Enter}')
    await waitCards(3)
    expect(w.searches().at(-1)).toMatchObject({ q: '資料', cursor: null })
  })
})
