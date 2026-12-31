import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Roster } from './lib/roster.tsx'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { findBox } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { flush, holdClock, pass, until } from './test/heldClock.ts'
import { json, loggedIn, renderApp, stubServer, taro } from './test/helpers.tsx'

// 知らせでの読み直し（L-70）の決まりのうち、わざと壊しても落ちるテストがなかったもの（Q-581〜Q-586）。
// 検索の画面の分は spreadReads.search.test.tsx。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

describe('名簿（Q-582・Q-585）', () => {
  // 呼ばれた回ごとの「聞いた人の番号」と、その返事を持つ偽のサーバー。
  function profileServer() {
    const asks: { ids: string; fail: () => void }[] = []
    const state = { hold: false }
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const ids = new URL(String(input), 'http://localhost').searchParams.get('ids') ?? ''
        return new Promise<Response>((resolve, reject) => {
          asks.push({ ids, fail: () => reject(new TypeError('Failed to fetch')) })
          if (!state.hold) {
            resolve(json(200, { profiles: [] }))
          }
        })
      }),
    )
    return { asks, state }
  }

  async function loaded() {
    vi.useFakeTimers()
    const server = profileServer()
    const roster = new Roster()
    roster.seed(1, '太郎', 'taro')
    await vi.advanceTimersByTimeAsync(0)
    expect(server.asks).toHaveLength(1)
    setSpreadForTest((p) => (p === 'roster' ? 150 : 0))
    return { ...server, roster }
  }

  it.each([
    ['profile の知らせ', (r: Roster) => r.refreshOne(1)],
    ['つなぎ直し（resync）', (r: Roster) => r.refreshAll()],
  ])('Q-582 %s：ずらす長さの前は読まず、ちょうどで読む', async (_name, notice) => {
    const { asks, roster } = await loaded()
    notice(roster)
    await vi.advanceTimersByTimeAsync(149)
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(asks).toHaveLength(2)
    roster.stop()
  })

  it('Q-585 読んでいる途中で止めて始め直したら、聞いていた人をもう一度読む', async () => {
    vi.useFakeTimers()
    const { asks, state } = profileServer()
    state.hold = true
    const roster = new Roster()
    roster.seed(7, '太郎', 'taro')
    await vi.advanceTimersByTimeAsync(0)
    expect(asks.map((a) => a.ids)).toEqual(['7'])
    roster.stop()
    roster.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(asks.map((a) => a.ids)).toEqual(['7', '7'])
    roster.stop()
  })

  it('Q-585 失敗のあとの聞き直しを待つ間は、人が増えても読まず、聞き直しにまとめる', async () => {
    vi.useFakeTimers()
    const { asks, state } = profileServer()
    state.hold = true
    const roster = new Roster()
    roster.seed(1, '太郎', 'taro')
    await vi.advanceTimersByTimeAsync(0)
    asks[0].fail()
    await vi.advanceTimersByTimeAsync(0)
    state.hold = false
    roster.seed(2, '次郎', 'jiro')
    await vi.advanceTimersByTimeAsync(1999)
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(asks).toHaveLength(2)
    expect(asks[1].ids.split(',').sort()).toEqual(['1', '2'])
    roster.stop()
  })
})

// ---- 画面 ----

const DETAIL = 'GET /api/workspaces/3'
const LIST = 'GET /api/workspaces'
const MESSAGES = 'GET /api/workspaces/3/conversations/9/messages'
const AFTER = `${MESSAGES}?after=0`
const channel = (id: number, name: string, over = {}) => ({
  id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 2, ...over,
})
const down = () => json(503, { code: 'internal', message: '' })
const notFound = () => json(404, { code: 'not_found', message: '見つかりません' })
const kicked = () => json(403, { code: 'kicked', message: '' })
const detail = () =>
  json(200, {
    workspace: { id: 3, name: '開発チーム' },
    conversations: [channel(7, 'general', { is_general: true }), channel(9, 'dev', { is_private: true })],
    is_owner: true,
    dms: [],
  })
const list = () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: true }] })

// detail・list の返事は、テストの途中で差しかえられる。
function world() {
  const state: { detail: () => Response; list: () => Response } = { detail, list }
  const server = stubServer({
    'GET /api/me': loggedIn,
    [LIST]: () => state.list(),
    [DETAIL]: () => state.detail(),
    [AFTER]: () => json(200, { messages: [], has_older: false, has_newer: false }),
    'GET /api/workspaces/3/members': () =>
      json(200, { members: [{ id: 1, login_id: 'taro', display_name: taro.display_name, is_owner: true }] }),
    'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
    'GET /api/unread': () => json(200, { workspaces: [] }),
  })
  return { state, server, details: () => server.count(DETAIL), lists: () => server.count(LIST) }
}

const push = (data: unknown) => act(() => lastSocket().serverSend(data))
const channelsNotice = { type: 'channels', workspace_id: 3 }
const retryButton = () => screen.getByRole('button', { name: 'もう一度試す' })

// 線をつないで、最初の読み直しを済ませる。
async function connected() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40))
  })
}

describe('まだ読めていない画面は、自分から聞き直さない（Q-586）', () => {
  it('Q-586 設定の画面：最初の読みが 503 なら、60 秒たっても 1 回だけ', async () => {
    const w = world()
    w.state.detail = down
    holdClock()
    renderApp('/w/3/settings')
    await until(() => expect(retryButton()).toBeInTheDocument())
    await pass(60_000)
    expect(w.details()).toBe(1)
  })

  it('Q-586 左端の一覧：最初の読みが 503 なら、60 秒たっても 1 回だけ', async () => {
    const w = world()
    w.state.list = down
    holdClock()
    renderApp('/')
    await until(() => expect(retryButton()).toBeInTheDocument())
    await pass(60_000)
    expect(w.lists()).toBe(1)
  })
})

describe('一度読めたあとに「読めない画面」になったら、そこからは自分で聞き直さない（Q-586）', () => {
  it('Q-586 ワークスペースの画面：退出の画面の「閉じる」はサーバーに聞かず（L-192 の T11）、そのあとの読み直しが 503 でも聞き直さない', async () => {
    const w = world()
    renderApp('/w/3/c/9')
    await userEvent.type(await findBox(), '書きかけ')
    await connected()
    w.state.detail = kicked
    push({ type: 'members', workspace_id: 3 })
    const close = await screen.findByRole('button', { name: '閉じる' })
    let asked = 0
    w.state.detail = () => {
      asked += 1
      return down()
    }
    holdClock()
    fireEvent.click(close)
    await flush()
    await pass(60_000)
    expect(asked).toBe(0)
    push({ type: 'members', workspace_id: 3 })
    await until(() => expect(asked).toBe(1))
    await flush()
    await pass(60_000)
    expect(asked).toBe(1)
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('Q-586 ワークスペースの画面：「見つかりません」のあとの「読めなかった」と「もう一度試す」は、聞き直さない', async () => {
    const w = world()
    renderApp('/w/3/c/9')
    await findBox()
    await connected()
    w.state.detail = notFound
    push(channelsNotice)
    await screen.findByRole('link', { name: /最初の画面へ/ })
    holdClock()
    w.state.detail = down
    const before = w.details()
    act(() => lastSocket().serverSend({ type: 'resync' }))
    await until(() => expect(retryButton()).toBeInTheDocument())
    await pass(60_000)
    expect(w.details()).toBe(before + 1)
    fireEvent.click(retryButton())
    await until(() => expect(retryButton()).not.toHaveAttribute('aria-disabled'))
    await pass(60_000)
    expect(w.details()).toBe(before + 2)
  })

  it('Q-586 左端の一覧：読み直し（reload）が 503 なら聞き直さない。「もう一度試す」のあとも同じ', async () => {
    const w = world()
    renderApp('/w/3/c/9')
    await findBox()
    await connected()
    // ワークスペースが「見つかりません」になると、左端の一覧を「読み込んでいます」に戻して読み直す。
    w.state.detail = notFound
    w.state.list = down
    const before = w.lists()
    holdClock()
    push(channelsNotice)
    await until(() => expect(w.lists()).toBe(before + 1))
    await flush()
    await pass(60_000)
    expect(w.lists()).toBe(before + 1)
    fireEvent.click(screen.getByRole('link', { name: /最初の画面へ/ }))
    await until(() => expect(retryButton()).toBeInTheDocument())
    fireEvent.click(retryButton())
    await flush()
    await pass(60_000)
    expect(w.lists()).toBe(before + 2)
  })

  it('Q-586 設定の画面：退出の画面の「閉じる」はサーバーに聞かない（L-192 の T11）。読めないまま開いた時は、「もう一度試す」のあとも聞き直さない', async () => {
    const w = world()
    renderApp('/w/3/settings')
    await userEvent.type(await screen.findByLabelText(/^名前（1〜50 文字/), '作りかけ')
    await connected()
    w.state.detail = kicked
    push({ type: 'members', workspace_id: 3 })
    const close = await screen.findByRole('button', { name: '閉じる' })
    let asked = 0
    w.state.detail = () => {
      asked += 1
      return down()
    }
    holdClock()
    fireEvent.click(close)
    await flush()
    await pass(60_000)
    expect(asked).toBe(0)
    cleanup()
    renderApp('/w/3/settings')
    await until(() => expect(retryButton()).toBeInTheDocument())
    await pass(60_000)
    expect(asked).toBe(1)
    fireEvent.click(retryButton())
    await until(() => expect(asked).toBe(2))
    await flush()
    await pass(60_000)
    expect(asked).toBe(2)
  })
})

describe('会話の列：ずらす幅（Q-584）', () => {
  it.each([
    [0, 0],
    [0.5, 50],
    [0.999, 99],
  ])('Q-584 乱数 %f なら、%i ミリ秒の 1ms 前までは読まず、ちょうどで読む', async (random, ms) => {
    const w = world()
    renderApp('/w/3/c/9')
    await findBox()
    await connected()
    const reads = () => w.server.count(AFTER)
    const before = reads()
    holdClock()
    setSpreadForTest(null)
    vi.spyOn(Math, 'random').mockReturnValue(random)
    push({ type: 'message', workspace_id: 3, conversation_id: 9, seq: 5 })
    if (ms > 0) {
      await pass(ms - 1)
      expect(reads()).toBe(before)
      await pass(1)
    } else {
      await flush()
    }
    expect(reads()).toBe(before + 1)
  })
})
