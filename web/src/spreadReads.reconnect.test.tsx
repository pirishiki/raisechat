import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findBox } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { holdClock, pass } from './test/heldClock.ts'
import { READ_RETRY_STEPS_MS, setSpreadForTest } from './lib/spreadReader.ts'
import { json, loggedIn, renderApp, stubServer, taro } from './test/helpers.tsx'
import { makeProfileWorld, waitLoaded } from './test/profileWorld.tsx'
import { makeThreadWorld, tmk } from './test/threadWorld.tsx'
import { GENERAL, makeSearchWorld, openSearch, searchPath, setupSearchSuite, waitCards } from './test/searchWorld.tsx'

// つなぎ直したとき、切れる前に始めた読みの返事が来なくても、時間切れ（20 秒）を待たずに読み直す（L-89）。
// どの画面の、どの読みでも同じになることを、本物の画面を出して確かめる。

setupSearchSuite()

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const channel = (id: number, name: string, over = {}) => ({
  id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 2, ...over,
})
const noMessages = () => json(200, { messages: [], has_older: false, has_newer: false })

function appServer() {
  stubServer({
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: true }] }),
    'GET /api/workspaces/3': () =>
      json(200, {
        workspace: { id: 3, name: '開発チーム' },
        conversations: [channel(7, 'general', { is_general: true }), channel(9, 'dev', { is_private: true })],
        is_owner: true,
        dms: [],
      }),
    'GET /api/workspaces/3/members': () =>
      json(200, { members: [{ id: 1, login_id: 'taro', display_name: taro.display_name, is_owner: true }] }),
    'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
    'GET /api/workspaces/3/people': () => json(200, { people: [] }),
    'GET /api/workspaces/3/conversations/9/members': () => json(200, { members: [taro], candidates: [] }),
    'GET /api/workspaces/3/conversations/9/messages': noMessages,
    'GET /api/workspaces/3/conversations/9/messages?after=0': noMessages,
    [`GET /api/invites/${TOKEN}`]: () => json(200, { workspace_name: '開発チーム', status: 'joinable' }),
  })
}

// 今の偽のサーバーの前に立ち、holding の間は、url に合う読みに返事をしない（やめられたら終わる）。
function gate(url: RegExp) {
  const state = { holding: false, failing: false, reads: [] as { aborted: () => boolean; held: boolean }[] }
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET' || !url.test(String(input))) {
      return real(input, init)
    }
    const signal = init?.signal
    state.reads.push({ aborted: () => signal?.aborted === true, held: state.holding })
    if (state.failing) {
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    if (!state.holding) {
      return real(input, init)
    }
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
    })
  })
  return state
}

const settle = (ms = 60) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
async function connect() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
  await settle()
}
// 切れて、つなぎ直す。online の合図で、つなぎ直しの待ちを飛ばす。
function lineBack() {
  const lines = FakeWebSocket.instances.length
  act(() => lastSocket().serverClose(1006))
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  expect(FakeWebSocket.instances).toHaveLength(lines + 1)
  act(() => lastSocket().serverHello())
}
async function reconnect() {
  lineBack()
  await settle()
}

// start：開くだけ（中身が出るのは待たない）。ready：中身が出るまで待つ。
type Screen = {
  id: string
  name: string
  // 取り直しの読み。
  url: RegExp
  // 開いたときの最初の読み（取り直しとちがうときだけ）。null は、最初の読みがこの部品にない。
  first?: RegExp | null
  server: () => void
  start: () => Promise<void> | void
  ready: () => Promise<unknown>
}

const inPane = { server: appServer, start: () => void renderApp('/w/3/c/9'), ready: findBox }
const inSettings = {
  server: appServer,
  start: () => void renderApp('/w/3/settings'),
  ready: () => screen.findByRole('heading', { name: '開発チーム の設定' }),
}
const inSearch = {
  server: () => void makeSearchWorld().add(GENERAL, { body: '会議の話' }),
  start: async () => void (await openSearch(searchPath({ q: '会議' }))),
  ready: () => waitCards(1),
}
// 窓は、会話の画面を出してから、ボタンで開く。
const dialog = (button: string | RegExp) => ({
  server: appServer,
  start: async () => {
    renderApp('/w/3/c/9')
    await findBox()
    await userEvent.click(await screen.findByRole('button', { name: button }))
  },
  ready: () => screen.findByRole('dialog'),
})

const PARTS: Screen[] = [
  { id: 'P1', name: '会話の列', url: /\/conversations\/9\/messages\?after=/, first: /\/conversations\/9\/messages$/, ...inPane },
  {
    id: 'P2', name: 'スレッドの列', url: /\/messages\/5\/replies\?after=/, first: /\/messages\/5\/replies$/,
    server: () => void makeThreadWorld({ messages: [tmk(5)] }),
    start: () => void renderApp('/w/3/c/7?thread=5'),
    ready: () => screen.findByRole('textbox', { name: /返信/ }),
  },
  { id: 'P3', name: 'ワークスペースの画面', url: /\/api\/workspaces\/3$/, ...inPane },
  { id: 'P4', name: '左端の一覧', url: /\/api\/workspaces$/, ...inPane },
  { id: 'P5', name: '未読', url: /\/api\/unread$/, ...inPane },
  { id: 'P6', name: '名簿', url: /profiles\?ids=/, ...inPane },
  { id: 'P7', name: '設定の画面', url: /\/api\/workspaces\/3$/, ...inSettings },
  { id: 'P8', name: '設定のメンバー', url: /\/api\/workspaces\/3\/members$/, ...inSettings },
  { id: 'P9', name: 'DM を始める窓', url: /\/people$/, ...dialog('DM を始める') },
  { id: 'P10', name: 'チャンネルのメンバーの窓', url: /\/conversations\/9\/members$/, ...dialog(/メンバー\s*2\s*人/) },
  {
    id: 'P11', name: '設定のプロフィール', url: /\/api\/me\/profile$/,
    server: () => void makeProfileWorld(), start: () => void renderApp('/me'), ready: waitLoaded,
  },
  { id: 'P12', name: '検索の結果の札', url: /\/messages\?ids=/, first: null, ...inSearch },
  { id: 'P13', name: '検索の人の箱', url: /\/people$/, ...inSearch },
]
const INVITE = /\/api\/invites\//

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 名前の終わりは、場面の一覧の表のマス（部品/場面）。
describe.each(PARTS)('$name', ({ id, url, first, server, start, ready }) => {
  async function open() {
    server()
    const g = gate(url)
    await start()
    await ready()
    await connect()
    return g
  }
  // 知らせで始めた読みに、返事が来ない所まで進める。
  async function stuck() {
    const g = await open()
    g.holding = true
    const before = g.reads.length
    act(() => lastSocket().serverSend({ type: 'resync' }))
    await settle()
    expect(g.reads).toHaveLength(before + 1)
    return { g, before }
  }

  it(`読んでいる途中につなぎ直したら、前の読みを捨てて読み直す/${id}/R1`, async () => {
    const { g, before } = await stuck()
    g.holding = false
    await reconnect()
    expect({ dropped: g.reads[before].aborted(), reread: g.reads.length - before - 1 }).toEqual({ dropped: true, reread: 1 })
  })

  it(`切れていない線で「取り直して」が来ても、今の読みはやめない（Q-583）/${id}/R2`, async () => {
    const { g, before } = await stuck()
    act(() => lastSocket().serverSend({ type: 'resync' }))
    await settle()
    expect(g.reads).toHaveLength(before + 1)
    expect(g.reads[before].aborted()).toBe(false)
  })

  it(`聞き直しを待つ間につなぎ直したら、待たずに読む（未読だけは聞き直しの段を待つ。Q-493）/${id}/R3`, async () => {
    const g = await open()
    if (id === 'P5') {
      // 段の長さまで見るので、時計は手で進める。
      holdClock()
      g.failing = true
      act(() => lastSocket().serverSend({ type: 'resync' }))
      await pass(0)
      g.failing = false
      const at = g.reads.length
      lineBack()
      await pass(READ_RETRY_STEPS_MS[0] - 100)
      expect(g.reads).toHaveLength(at)
      await pass(200)
      expect(g.reads).toHaveLength(at + 1)
      return
    }
    g.failing = true
    act(() => lastSocket().serverSend({ type: 'resync' }))
    await settle()
    g.failing = false
    const before = g.reads.length
    await reconnect()
    expect(g.reads.length).toBeGreaterThan(before)
  })

  if (first !== null) {
    it(`最初の読みの途中につなぎ直したら、捨てて読み直す/${id}/R4`, async () => {
      server()
      const g = gate(first ?? url)
      g.holding = true
      await start()
      await waitFor(() => expect(g.reads).toHaveLength(1))
      await connect()
      expect(g.reads).toHaveLength(1)
      g.holding = false
      await reconnect()
      expect({ dropped: g.reads[0].aborted(), reads: g.reads.length }).toEqual({ dropped: true, reads: 2 })
    })
  }

  it(`捨てて読み直した読みも黙ったら、2 回目のつなぎ直しでは捨てない/${id}/R5`, async () => {
    const { g, before } = await stuck()
    await reconnect()
    const again = g.reads.length
    expect(again).toBe(before + 2)
    await reconnect()
    expect(g.reads).toHaveLength(again)
    expect(g.reads[again - 1].aborted()).toBe(false)
  })

  it(`捨てる待ちの途中で画面を離れたら、待ちが切れても読まない/${id}/R6`, async () => {
    const { g } = await stuck()
    const before = g.reads.length
    holdClock()
    setSpreadForTest(() => 90)
    lineBack()
    expect(g.reads.at(-1)?.aborted()).toBe(false)
    cleanup()
    await pass(300)
    expect(g.reads).toHaveLength(before)
    expect(g.reads.at(-1)?.aborted()).toBe(true)
  })

  it(`何も読んでいない時につなぎ直したら、1 回だけ読む/${id}/R7`, async () => {
    const g = await open()
    const before = g.reads.length
    await reconnect()
    expect(g.reads).toHaveLength(before + 1)
  })
})

describe('招待の画面', () => {
  async function open(mode: 'holding' | 'failing' | 'ok') {
    appServer()
    const g = gate(INVITE)
    g.holding = mode === 'holding'
    g.failing = mode === 'failing'
    renderApp(`/invite/${TOKEN}`)
    await waitFor(() => expect(g.reads.length).toBeGreaterThan(0))
    await settle()
    return g
  }

  it('最初の確かめの途中につなぎ直したら、捨てて確かめ直す/P14/R4', async () => {
    const g = await open('holding')
    await connect()
    g.holding = false
    await reconnect()
    expect({ dropped: g.reads[0].aborted(), reads: g.reads.length }).toEqual({ dropped: true, reads: 2 })
  })

  it('「もう一度試す」の確かめが黙ったままつなぎ直したら、捨てて確かめ直す/P14/R1', async () => {
    const g = await open('failing')
    await connect()
    g.failing = false
    g.holding = true
    const before = g.reads.length
    await userEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    await waitFor(() => expect(g.reads).toHaveLength(before + 1))
    g.holding = false
    await reconnect()
    expect({ dropped: g.reads[before].aborted(), reread: g.reads.length - before - 1 }).toEqual({ dropped: true, reread: 1 })
  })

  it('切れていない線の「取り直して」では、今の確かめをやめない/P14/R2', async () => {
    const g = await open('holding')
    await connect()
    act(() => lastSocket().serverSend({ type: 'resync' }))
    await settle()
    expect(g.reads).toHaveLength(1)
    expect(g.reads[0].aborted()).toBe(false)
  })

  it('「届きません」の画面でつなぎ直したら、確かめ直す/P14/R3', async () => {
    const g = await open('failing')
    await connect()
    const before = g.reads.length
    g.failing = false
    await reconnect()
    expect(g.reads.length).toBeGreaterThan(before)
    expect(await screen.findByRole('button', { name: /参加する/ })).toBeVisible()
  })

  it('捨てて確かめ直した読みも黙ったら、2 回目のつなぎ直しでは捨てない/P14/R5', async () => {
    const g = await open('holding')
    await connect()
    await reconnect()
    expect(g.reads).toHaveLength(2)
    await reconnect()
    expect(g.reads).toHaveLength(2)
    expect(g.reads[1].aborted()).toBe(false)
  })

  it('答えが分かったあとは、つなぎ直しても確かめ直さない（Q-313）/P14/R7', async () => {
    const g = await open('ok')
    await connect()
    const before = g.reads.length
    await reconnect()
    expect(g.reads).toHaveLength(before)
  })

  it('捨てる待ちの途中で画面を離れたら、待ちが切れても確かめない/P14/R6', async () => {
    const g = await open('holding')
    await connect()
    holdClock()
    setSpreadForTest(() => 90)
    lineBack()
    expect(g.reads[0].aborted()).toBe(false)
    cleanup()
    await pass(300)
    expect(g.reads).toHaveLength(1)
    expect(g.reads[0].aborted()).toBe(true)
  })
})
