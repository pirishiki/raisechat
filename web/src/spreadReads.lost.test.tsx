import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Roster } from './lib/roster.tsx'
import { json, loggedIn, renderApp, stubServer } from './test/helpers.tsx'
import { lastSocket } from './test/fakeWebSocket.ts'

// L-70 の直しの前からあった穴のテスト（合図が捨てられる・片づけたあとに読む）。
// 直す前のコードで落ちることを確かめてから、直す（起きる場面かどうかを、読むだけでなく動かして確かめるため）。

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const UNREACHABLE = /サーバーに届きません/
const ASK = '『開発チーム』に参加しますか？'

// 招待の確かめの返事を、テストが 1 本ずつ決める。
function inviteWorld() {
  const asks: { ok: () => void; down: () => void }[] = []
  stubServer({
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [] }),
    'GET /api/unread': () => json(200, { workspaces: [] }),
    [`GET /api/invites/${TOKEN}`]: () =>
      new Promise<Response>((resolve, reject) => {
        asks.push({
          ok: () => resolve(json(200, { workspace_name: '開発チーム', status: 'joinable' })),
          down: () => reject(new TypeError('Failed to fetch')),
        })
      }),
  })
  return asks
}
const hello = () => act(() => lastSocket().serverHello())
const answer = (fn: () => void) =>
  act(async () => {
    fn()
    await new Promise((r) => setTimeout(r, 20))
  })

describe('招待の画面：確かめの途中に来た、つながった合図', () => {
  it('「もう一度試す」の途中につながり直し、その確かめが届かなければ、もう 1 回確かめる', async () => {
    const asks = inviteWorld()
    renderApp(`/invite/${TOKEN}`)
    await waitFor(() => expect(asks).toHaveLength(1))
    await answer(asks[0].down)
    expect(screen.getByText(UNREACHABLE)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'もう一度試す' }))
    await waitFor(() => expect(asks).toHaveLength(2))
    hello()
    await answer(asks[1].down)
    await waitFor(() => expect(asks).toHaveLength(3))
    await answer(asks[2].ok)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('最初の確かめの途中に最初の hello が来て、その確かめが届かなければ、もう 1 回確かめる', async () => {
    const asks = inviteWorld()
    renderApp(`/invite/${TOKEN}`)
    await waitFor(() => expect(asks).toHaveLength(1))
    hello()
    await answer(asks[0].down)
    await waitFor(() => expect(asks).toHaveLength(2))
    await answer(asks[1].ok)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })
})

describe('名簿：読みが並んで、両方とも失敗したとき', () => {
  // 読みを 2 本並べる：1 本目が飛んでいる間に、新しい人が名簿に入る。
  async function twoFailedReads() {
    vi.useFakeTimers()
    const fails: (() => void)[] = []
    const fetchMock = vi.fn(() => new Promise<Response>((_r, reject) => fails.push(() => reject(new TypeError('Failed to fetch')))))
    vi.stubGlobal('fetch', fetchMock)
    const roster = new Roster()
    roster.seed(1, '太郎', 'taro')
    await vi.advanceTimersByTimeAsync(0)
    roster.seed(2, '次郎', 'jiro')
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < fails.length; i += 1) {
      fails[i]()
      await vi.advanceTimersByTimeAsync(0)
    }
    return { roster, fetchMock }
  }

  it('聞き直しの待ちは 1 本だけにする', async () => {
    const { roster } = await twoFailedReads()
    expect(vi.getTimerCount()).toBe(1)
    roster.stop()
  })

  it('画面が外れたら、もう読みに行かない', async () => {
    const { roster, fetchMock } = await twoFailedReads()
    roster.stop()
    const before = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(before)
  })
})
