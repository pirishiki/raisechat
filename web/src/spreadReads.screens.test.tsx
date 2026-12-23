import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { findBox } from './test/editWorld.tsx'
import { flush, holdClock, pass, until } from './test/heldClock.ts'
import { json, loggedIn, renderApp, stubServer, taro } from './test/helpers.tsx'

// 大ぜいに同時に届く知らせでの読み直し（L-70）の、画面ごとの場面。部品そのものの全マスは lib/spreadReader.test.ts。
// ここでは、どの画面も同じ決まりで部品につながっていることを、本物の画面を出して確かめる。

const DETAIL = 'GET /api/workspaces/3'
const channel = (id: number, name: string, over = {}) => ({
  id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 2, ...over,
})

type Held = { signal: AbortSignal | null | undefined; answer: (res?: Response) => void }

// key の読みだけ、hold を立てている間は、テストが返事を決めるまで待たせる。
function world(key: string) {
  const state = { hold: false, owner: true, dms: [] as unknown[], held: [] as Held[] }
  const handlers: Record<string, () => Response> = {
    'GET /api/me': () => json(200, { user: taro }),
    'GET /api/workspaces': () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: true }] }),
    [AFTER]: () => json(200, { messages: [], has_older: false, has_newer: false }),
    [DETAIL]: () =>
      json(200, {
        workspace: { id: 3, name: '開発チーム' },
        conversations: [channel(7, 'general', { is_general: true }), channel(9, 'dev', { is_private: true })],
        is_owner: state.owner,
        dms: state.dms,
      }),
    'GET /api/workspaces/3/members': () =>
      json(200, { members: [{ id: 1, login_id: 'taro', display_name: taro.display_name, is_owner: true }] }),
    'GET /api/unread': () => json(200, { workspaces: [] }),
    'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
    'GET /api/workspaces/3/people': () => json(200, { people: [] }),
    'GET /api/workspaces/3/conversations/9/members': () => json(200, { members: [taro], candidates: [] }),
    'GET /api/workspaces/3/conversations/9/messages': () => json(200, { messages: [], has_older: false, has_newer: false }),
  }
  const target = handlers[key]
  const server = stubServer({
    ...handlers,
    'GET /api/me': loggedIn,
    [key]: (_body, signal) => {
      if (!state.hold) {
        return target()
      }
      // 返事の中身は、聞かれた時のもの（あとから届く古い答えを作るため）。
      const snapshot = target()
      return new Promise<Response>((resolve) => state.held.push({ signal, answer: (res) => resolve(res ?? snapshot) }))
    },
  })
  return { state, server, reads: () => server.count(key) }
}

const settings = async () => {
  renderApp('/w/3/settings')
  await screen.findByRole('heading', { name: '開発チーム の設定' })
}
const pane = async () => {
  renderApp('/w/3/c/9')
  await findBox()
}

const MESSAGES = 'GET /api/workspaces/3/conversations/9/messages'
// 新しい分の取り直し（知らせのあとの読み）。開いたときの読み込み（何も付けない）とは、別に数える。
const AFTER = `${MESSAGES}?after=0`
const UNREAD = 'GET /api/unread'
const membersNotice: Record<string, unknown> = { type: 'members', workspace_id: 3 }
const messageNotice: Record<string, unknown> = { type: 'message', workspace_id: 3, conversation_id: 9, seq: 5 }

const SCREENS: { part: string; name: string; key: string; open: () => Promise<void>; notice?: Record<string, unknown> }[] = [
  { part: 'messages', name: '会話の列（Q-580）', key: AFTER, open: pane, notice: messageNotice },
  { part: 'workspace', name: 'ワークスペースの画面（チャンネルと DM の一覧）', key: DETAIL, open: pane },
  { part: 'workspaces', name: '左端の一覧', key: 'GET /api/workspaces', open: settings },
  { part: 'settings', name: '設定の画面', key: DETAIL, open: settings },
  { part: 'members', name: '設定のメンバー', key: 'GET /api/workspaces/3/members', open: settings },
  {
    part: 'startDm', name: 'DM を始める窓', key: 'GET /api/workspaces/3/people',
    open: async () => {
      await pane()
      await userEvent.click(await screen.findByRole('button', { name: 'DM を始める' }))
      await screen.findByRole('dialog', { name: 'DM を始める' })
    },
  },
  {
    part: 'channelMembers', name: 'チャンネルのメンバーの窓', key: 'GET /api/workspaces/3/conversations/9/members',
    open: async () => {
      await pane()
      await userEvent.click(await screen.findByRole('button', { name: /メンバー\s*2\s*人/ }))
      await screen.findByRole('dialog')
    },
  },
]

const settle = (ms = 40) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
const push = (data: unknown) => act(() => lastSocket().serverSend(data))
const down = () => json(503, { code: 'internal', message: '' })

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

describe.each(SCREENS)('$name', ({ part, key, open, notice = membersNotice }) => {
  async function ready() {
    const w = world(key)
    await open()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle()
    return { ...w, before: w.reads() }
  }

  it('知らせでは、ずらす長さだけ待ってから 1 回読む。待つ間の知らせは同じ 1 回にまとめる', async () => {
    const w = await ready()
    holdClock()
    setSpreadForTest((p) => (p === part ? 90 : 0))
    push(notice)
    await pass(40)
    push(notice)
    await pass(49)
    expect(w.reads()).toBe(w.before)
    await pass(1)
    expect(w.reads()).toBe(w.before + 1)
    await pass(1000)
    expect(w.reads()).toBe(w.before + 1)
  })

  it('読んでいる途中の知らせでは、読みをやめずに読み終え、もう 1 回だけ読む（Q-583）', async () => {
    const w = await ready()
    w.state.hold = true
    push(notice)
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    push(notice)
    push(notice)
    await settle()
    expect(w.state.held).toHaveLength(1)
    expect(w.state.held[0].signal?.aborted).toBe(false)
    w.state.hold = false
    w.state.held[0].answer()
    await settle()
    expect(w.reads()).toBe(w.before + 2)
  })

  it('知らせでの読み直しに失敗したら、2 秒あとに聞き直す（Q-586）', async () => {
    const w = await ready()
    holdClock()
    w.state.hold = true
    push(notice)
    await until(() => expect(w.state.held).toHaveLength(1))
    w.state.hold = false
    w.state.held[0].answer(down())
    await flush()
    await pass(1999)
    expect(w.reads()).toBe(w.before + 1)
    await pass(1)
    expect(w.reads()).toBe(w.before + 2)
  })

  it('待っている間に画面を離れたら、読まない', async () => {
    const w = await ready()
    setSpreadForTest((p) => (p === part ? 80 : 0))
    push(notice)
    cleanup()
    await settle(150)
    expect(w.reads()).toBe(w.before)
  })
})

describe('設定の画面：断られたあとに、古い答えが届く', () => {
  it('「オーナーではなくなった」になったあと、断られる前に始めた読みの答えで、設定の画面に戻らない', async () => {
    const w = world(DETAIL)
    await settings()
    await settle()
    // タブに戻った読みが、まだオーナーだった時の答えを持ったまま遅れている。
    w.state.hold = true
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    // 別のタブで譲った（線は切れていて、知らせは届かない）。
    w.state.owner = false
    w.state.hold = false
    vi.stubGlobal('fetch', new Proxy(globalThis.fetch, {
      apply: (target, self, args: Parameters<typeof fetch>) =>
        args[1]?.method === 'POST' && String(args[0]) === '/api/workspaces/3/invites'
          ? Promise.resolve(json(404, { code: 'not_found', message: '見つかりません' }))
          : Reflect.apply(target, self, args),
    }))
    await userEvent.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    expect(await screen.findByText(/オーナーではなくなったため/)).toBeInTheDocument()
    w.state.held[0].answer()
    await settle()
    expect(screen.getByText(/オーナーではなくなったため/)).toBeInTheDocument()
  })
})

describe('ワークスペースの画面：DM の並び（Q-135）', () => {
  const dm = (id: number, name: string) => ({ id, partner: { id: id + 100, login_id: 'u' + id, display_name: name, active: true } })
  const order = () =>
    [...document.querySelectorAll('a[href^="/w/3/c/"]')]
      .map((a) => a.getAttribute('href'))
      .filter((h) => h === '/w/3/c/21' || h === '/w/3/c/22')
  const message = (id: number) => ({ type: 'message', workspace_id: 3, conversation_id: id, seq: 1 })

  it('読んでいる途中に channels と DM の知らせが来ても、古い答えで並びを戻さない', async () => {
    const w = world(DETAIL)
    w.state.dms = [dm(21, '一郎'), dm(22, '二郎')]
    await pane()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle()
    expect(order()).toEqual(['/w/3/c/21', '/w/3/c/22'])
    w.state.hold = true
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    push(message(22))
    push({ type: 'channels', workspace_id: 3 })
    await settle()
    expect(order()).toEqual(['/w/3/c/22', '/w/3/c/21'])
    // 1 本目は、二郎のメッセージより前の並びで答える。
    w.state.held[0].answer()
    await waitFor(() => expect(w.state.held).toHaveLength(2))
    expect(order()).toEqual(['/w/3/c/22', '/w/3/c/21'])
  })

  it('ずらす待ちの間でも、DM の並べ替えはすぐする', async () => {
    const w = world(DETAIL)
    w.state.dms = [dm(21, '一郎'), dm(22, '二郎')]
    await pane()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle()
    setSpreadForTest((p) => (p === 'workspace' ? 199 : 0))
    push({ type: 'channels', workspace_id: 3 })
    push(message(22))
    expect(order()).toEqual(['/w/3/c/22', '/w/3/c/21'])
  })
})

describe('会話の列：自分の合図・読めなかった画面・失敗と知らせの重なり', () => {
  async function ready() {
    const w = world(AFTER)
    await pane()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle()
    return { ...w, before: w.reads() }
  }
  const RETRY = 'もう一度試す'

  it('ずらす待ちの間に窓へ戻ったら、待たずに 1 回だけ読む', async () => {
    const w = await ready()
    setSpreadForTest((p) => (p === 'messages' ? 90 : 0))
    push(messageNotice)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await settle(20)
    expect(w.reads()).toBe(w.before + 1)
    await settle(150)
    expect(w.reads()).toBe(w.before + 1)
  })

  it('読めなかった画面は、つなぎ直した合図でも、ずらして読み直す', async () => {
    const w = world(MESSAGES)
    w.state.hold = true
    renderApp('/w/3/c/9')
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    w.state.held[0].answer(down())
    await screen.findByRole('button', { name: RETRY })
    w.state.hold = false
    holdClock()
    setSpreadForTest((p) => (p === 'messages' ? 90 : 0))
    act(() => lastSocket().serverHello())
    await pass(89)
    expect(w.reads()).toBe(1)
    await pass(1)
    expect(w.reads()).toBe(2)
    await until(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument())
    await until(() => expect(screen.queryByRole('button', { name: RETRY })).toBeNull())
  })

  it('読み込みの途中につなぎ直し、その読み込みが失敗したら、ずらして 1 回読み直す', async () => {
    const w = world(MESSAGES)
    w.state.hold = true
    renderApp('/w/3/c/9')
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    act(() => lastSocket().serverHello())
    holdClock()
    setSpreadForTest((p) => (p === 'messages' ? 90 : 0))
    w.state.held[0].answer(down())
    await flush()
    await pass(89)
    expect(w.reads()).toBe(1)
    w.state.hold = false
    await pass(1)
    expect(w.reads()).toBe(2)
    await until(() => expect(screen.queryByRole('button', { name: RETRY })).toBeNull())
  })

  it('読んでいる途中に知らせが来て、その読みが失敗したら、すぐではなく、ずらして読み直す', async () => {
    const w = await ready()
    w.state.hold = true
    push(messageNotice)
    await waitFor(() => expect(w.state.held).toHaveLength(1))
    push({ ...messageNotice, seq: 6 })
    holdClock()
    setSpreadForTest((p) => (p === 'messages' ? 90 : 0))
    w.state.hold = false
    w.state.held[0].answer(down())
    await flush()
    await pass(89)
    expect(w.reads()).toBe(w.before + 1)
    await pass(1)
    expect(w.reads()).toBe(w.before + 2)
  })
})

describe('未読：ずらす幅（Q-584）', () => {
  it.each([[0, 100], [0.999, 199]])('乱数 %f なら、%i ミリ秒の 1ms 前までは読まず、ちょうどで読む', async (random, ms) => {
    const w = world(UNREAD)
    await settings()
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle()
    const before = w.reads()
    vi.useFakeTimers()
    setSpreadForTest(null)
    vi.spyOn(Math, 'random').mockReturnValue(random)
    push(membersNotice)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms - 1)
    })
    expect(w.reads()).toBe(before)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(w.reads()).toBe(before + 1)
  })
})
