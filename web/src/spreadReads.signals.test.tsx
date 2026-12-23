import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import { json, loggedIn, renderApp, stubServer } from './test/helpers.tsx'

// 読み直しの合図（つながった・窓に戻った）が、来る時によって捨てられないことのテスト（Q-589・Q-590）。
// 返事は、テストが 1 本ずつ決める。

afterEach(() => {
  setSpreadForTest(() => 0)
  vi.unstubAllGlobals()
})

type Ask = { ok: () => void; down: () => void }

// 返事を待たせる受け口。頼まれるたびに asks に 1 つ入る。
const hold = (asks: Ask[], body: unknown) => () =>
  new Promise<Response>((resolve, reject) => {
    asks.push({ ok: () => resolve(json(200, body)), down: () => reject(new TypeError('Failed to fetch')) })
  })

// 本物の時計で少し進める。「これ以上読まない」を確かめる所と、返事を画面に出す所で使う（短くても、混んでも、結果は変わらない）。
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms))
const answer = (fn: () => void) =>
  act(async () => {
    fn()
    await settle()
  })
const focusWindow = () => window.dispatchEvent(new Event('focus'))

const base = {
  'GET /api/me': loggedIn,
  'GET /api/workspaces': () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: true }] }),
  'GET /api/unread': () => json(200, { workspaces: [] }),
}

describe('招待の画面', () => {
  const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
  const UNREACHABLE = /サーバーに届きません/
  const ASK = '『開発チーム』に参加しますか？'

  async function open(): Promise<Ask[]> {
    const asks: Ask[] = []
    stubServer({ ...base, [`GET /api/invites/${TOKEN}`]: hold(asks, { workspace_name: '開発チーム', status: 'joinable' }) })
    renderApp(`/invite/${TOKEN}`)
    await waitFor(() => expect(asks).toHaveLength(1))
    return asks
  }

  // act の中では、返事が処理されても画面は描き直されない。そのすき間に合図を入れる。
  const answerThen = (fn: () => void, signal: () => void) =>
    act(async () => {
      fn()
      await settle()
      signal()
    })

  it('届かなかった返事のあと、描き直す前につながった合図が来ても、確かめ直す（Q-589）', async () => {
    const asks = await open()
    await answerThen(asks[0].down, () => lastSocket().serverHello())
    await waitFor(() => expect(asks).toHaveLength(2))
    await answer(asks[1].ok)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it.each([
    ['窓に戻った', focusWindow],
    ['つながった', () => lastSocket().serverHello()],
  ])('答えが分かったあと、描き直す前に「%s」が来ても、確かめ直さない（Q-313・Q-589）', async (_name, signal) => {
    const asks = await open()
    await answerThen(asks[0].ok, signal)
    await act(() => settle())
    expect(asks).toHaveLength(1)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('確かめの途中につながった合図が来ても、答えが分かれば、確かめ直さない（Q-313）', async () => {
    const asks = await open()
    act(() => lastSocket().serverHello())
    await answer(asks[0].ok)
    expect(asks).toHaveLength(1)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('最初の確かめの途中に窓へ戻り、その確かめが届かなければ、もう 1 回確かめる', async () => {
    const asks = await open()
    act(() => void focusWindow())
    await answer(asks[0].down)
    await waitFor(() => expect(asks).toHaveLength(2))
    await answer(asks[1].ok)
    expect(screen.getByText(ASK)).toBeInTheDocument()
  })

  it('つながった合図での確かめ直しは、ずらす長さだけ待ってから始める', async () => {
    const asks = await open()
    await answer(asks[0].down)
    expect(screen.getByText(UNREACHABLE)).toBeInTheDocument()
    // 待ちが切れることのない長さにして、合図だけでは始まらないことを見る。
    setSpreadForTest(() => 199)
    vi.useFakeTimers()
    try {
      act(() => lastSocket().serverHello())
      await act(() => vi.advanceTimersByTimeAsync(198))
      expect(asks).toHaveLength(1)
      await act(() => vi.advanceTimersByTimeAsync(1))
      expect(asks).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('「もう一度試す」をすばやく 2 回押しても、確かめは 1 回（Q-305）', async () => {
    const asks = await open()
    await answer(asks[0].down)
    const button = screen.getByRole('button', { name: 'もう一度試す' })
    await userEvent.dblClick(button)
    await act(() => settle())
    expect(asks).toHaveLength(2)
  })
})

describe('最初の読み込みの途中に窓へ戻り、その読み込みが届かなかった（Q-590）', () => {
  const detail = {
    workspace: { id: 3, name: '開発チーム' },
    conversations: [{ id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 2 }],
    is_owner: true,
    dms: [],
  }
  const world = (key: string, body: unknown) => {
    const asks: Ask[] = []
    stubServer({
      ...base,
      'GET /api/workspaces/3': () => json(200, detail),
      'GET /api/workspaces/3/members': () => json(200, { members: [{ id: 1, login_id: 'taro', display_name: '太郎', is_owner: true }] }),
      'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
      [key]: hold(asks, body),
    })
    return asks
  }

  it('会話の列：失敗のあと、押さなくても 1 回読み直す', async () => {
    const asks = world('GET /api/workspaces/3/conversations/7/messages', { messages: [], has_more: false })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(asks).toHaveLength(1))
    act(() => void focusWindow())
    await act(() => settle())
    // 読み込みの途中には、2 本目を打たない。
    expect(asks).toHaveLength(1)
    await answer(asks[0].down)
    await waitFor(() => expect(asks).toHaveLength(2))
    // 2 本目も届かなければ、合図はもう使い終わっているので、「もう一度試す」で止まる（打ち続けない）。
    await answer(asks[1].down)
    await act(() => settle(150))
    expect(asks).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
  })

  it('設定の画面：戻った時に読み直し、前の読みが届かなくても、読めた画面になる', async () => {
    const asks = world('GET /api/workspaces/3', detail)
    renderApp('/w/3/settings')
    await waitFor(() => expect(asks.length).toBeGreaterThan(0))
    const before = asks.length
    act(() => void focusWindow())
    await waitFor(() => expect(asks.length).toBeGreaterThan(before))
    // 戻る前の読みは、どれも届かない。戻ったあとの読みは届く。
    await answer(() => asks.forEach((a, i) => (i < before ? a.down() : a.ok())))
    expect(await screen.findByRole('heading', { name: /メンバー/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'もう一度試す' })).not.toBeInTheDocument()
  })
})
