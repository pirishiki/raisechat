import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { flush, holdClock, pass, until } from './test/heldClock.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import {
  GENERAL,
  IDS_URL,
  PEOPLE_URL,
  RANDOM,
  S,
  SEARCH_URL,
  addMeetings,
  badRequest400,
  cards,
  down,
  makeSearchWorld,
  openSearch,
  searchButton,
  searchPath,
  setupSearchSuite,
  settle,
  waitCards,
  wordsBox,
  type SearchWorld,
} from './test/searchWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 検索の画面の、大ぜいに同時に届く知らせでの読み直し（L-70。Q-581〜Q-583）。
// 結果の札（searchHits）と、発言した人の選ぶ箱（searchPeople）は、別々にずらして 1 本ずつ読む。

setupSearchSuite()

afterEach(() => {
  vi.useRealTimers()
})

// 時計を止めたまま、探し直す（user-event は使えないので、fireEvent で打ち替えて押す）。
function searchAgain(text: string) {
  fireEvent.change(wordsBox(), { target: { value: text } })
  fireEvent.click(searchButton())
}

const people = (w: SearchWorld) => w.count(PEOPLE_URL)
const members = { type: 'members', workspace_id: 3 }
const spread = (part: string, ms: number) => setSpreadForTest((p) => (p === part ? ms : 0))

async function live(w: SearchWorld, n: number) {
  await openSearch(searchPath({ q: '会議' }))
  await waitCards(n)
  await connect()
  await settle(80)
  return { hits: w.refreshCount(), people: people(w) }
}

describe('結果の札', () => {
  it('知らせでは、ずらす長さだけ待ってから 1 回読む。待つ間に来た別の会話の知らせも、同じ 1 回にまとめる', async () => {
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の general' })
    const b = w.add(RANDOM, { body: '会議の random' })
    const base = await live(w, 2)
    holdClock()
    spread('searchHits', 150)
    push(w.changedNotice(GENERAL))
    await pass(60)
    push(w.changedNotice(RANDOM))
    await pass(89)
    expect(w.refreshCount()).toBe(base.hits)
    await pass(1)
    expect(w.refreshCount()).toBe(base.hits + 1)
    expect([...(w.refreshes().at(-1) ?? [])].sort()).toEqual([a.id, b.id].sort())
  })

  it('ずらす待ちの間に「続き」を読んでも、待ちは消えず、足した札までまとめて 1 回で読む', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 25)
    const base = await live(w, 20)
    holdClock()
    spread('searchHits', 199)
    push(members)
    fireEvent.click(screen.getByRole('button', { name: S.MORE }))
    await until(() => expect(cards()).toHaveLength(25))
    expect(w.refreshCount()).toBe(base.hits)
    await pass(198)
    expect(w.refreshCount()).toBe(base.hits)
    await pass(1)
    expect(w.refreshCount()).toBe(base.hits + 1)
    expect(w.refreshes().at(-1)).toHaveLength(25)
  })

  it('「続き」を読む間に来た知らせのあと、足した札も読み直す', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 25)
    await live(w, 20)
    const gate = w.hold(SEARCH_URL, 1)
    await userEvent.click(screen.getByRole('button', { name: S.MORE }))
    await waitFor(() => expect(gate.held.count).toBe(1))
    push(members)
    await settle(80)
    gate.open()
    await waitCards(25)
    await waitFor(() => expect(w.refreshes().at(-1)).toHaveLength(25))
  })

  it('ずらす待ちの間に探し直したら、前の結果の読み直しはしない', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    w.add(GENERAL, { body: '予定の話' })
    const base = await live(w, 1)
    holdClock()
    spread('searchHits', 150)
    push(w.changedNotice(GENERAL))
    searchAgain('予定')
    await until(() => expect(cards()[0]?.textContent).toContain('予定の話'))
    await pass(1000)
    expect(w.refreshCount()).toBe(base.hits)
  })

  it('読んでいる途中に知らせが来て、その読みが聞き直さない失敗でも、知らせの分は読む', async () => {
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, 1)
    let answer: (res: Response) => void = () => {}
    w.when(IDS_URL, () => new Promise<Response>((resolve) => (answer = resolve)), 1)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(w.refreshCount()).toBe(base.hits + 1))
    w.edit(m.id, '会議の新しい話')
    push(w.changedNotice(GENERAL))
    answer((await badRequest400({} as never, undefined as never)) as Response)
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の新しい話'), { timeout: 3500 })
  })

  it('探した返事が届いてから画面に出るまでの間に来た知らせでも、結果を読み直す', async () => {
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の話' })
    const gate = w.hold(SEARCH_URL, 1)
    await openSearch(searchPath({ q: '会議' }))
    await waitFor(() => expect(gate.held.count).toBe(1))
    await connect()
    await settle()
    w.edit(m.id, '会議の新しい話')
    const base = w.refreshCount()
    // act の中では、描き直しは最後にまとめて行われる。返事のあと・描き直しの前に、知らせを届ける。
    await act(async () => {
      gate.open()
      await new Promise((r) => setTimeout(r, 30))
      lastSocket().serverSend(w.changedNotice(GENERAL))
    })
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の新しい話'))
    expect(w.refreshCount()).toBeGreaterThan(base)
  })
})

describe('発言した人の選ぶ箱', () => {
  it('知らせでは、ずらす長さだけ待ってから 1 回読む。待つ間に探し直しても、待ちは消えない', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    w.add(GENERAL, { body: '予定の話' })
    const base = await live(w, 1)
    holdClock()
    spread('searchPeople', 199)
    push(members)
    push({ type: 'profile', user_id: 2 })
    searchAgain('予定')
    await until(() => expect(cards()[0]?.textContent).toContain('予定の話'))
    expect(people(w)).toBe(base.people)
    await pass(199)
    expect(people(w)).toBe(base.people + 1)
  })

  it('読んでいる途中の知らせでは、読みを並べず、終わってからもう 1 回だけ読む', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, 1)
    const gate = w.hold(PEOPLE_URL, 1)
    push(members)
    await waitFor(() => expect(gate.held.count).toBe(1))
    push(members)
    push(members)
    await settle(80)
    expect(people(w)).toBe(base.people + 1)
    gate.open()
    await waitFor(() => expect(people(w)).toBe(base.people + 2))
    await settle(80)
    expect(people(w)).toBe(base.people + 2)
  })
})

describe('結果の札：聞き直しを待つ間と、読んでいる途中の合図', () => {
  it('Q-581 聞き直しを待つ間の知らせでは、待ちを変えない（2 秒の前は読まない）', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, 1)
    holdClock()
    w.when(IDS_URL, down, 1)
    push(w.changedNotice(GENERAL))
    await until(() => expect(w.refreshCount()).toBe(base.hits + 1))
    await flush()
    push(w.changedNotice(GENERAL))
    await flush()
    await pass(1999)
    expect(w.refreshCount()).toBe(base.hits + 1)
    await pass(1)
    expect(w.refreshCount()).toBe(base.hits + 2)
  })

  it('Q-583 読んでいる途中の自分の合図（pageshow）では、今の読みを捨てず、終わってからもう 1 回読む', async () => {
    const w = makeSearchWorld()
    w.add(GENERAL, { body: '会議の話' })
    const base = await live(w, 1)
    const gate = w.hold(IDS_URL, 1)
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(gate.held.count).toBe(1))
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await settle(80)
    expect(w.refreshCount()).toBe(base.hits + 1)
    gate.open()
    await waitFor(() => expect(w.refreshCount()).toBe(base.hits + 2))
  })
})
