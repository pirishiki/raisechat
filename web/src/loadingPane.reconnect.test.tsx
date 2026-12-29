import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { findBox } from './test/editWorld.tsx'
import { json, renderApp } from './test/helpers.tsx'
import { flush, holdClock, pass, until } from './test/heldClock.ts'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { makeThreadWorld, tmk } from './test/threadWorld.tsx'

// 会話の列の「開いたときの読み込み」の、状態 × 出来事（L-89）。名前の終わりは、場面の一覧の表のマス。
// 状態は、線が 1 回つながったあと（最初の hello が、読み込みの途中に来ている）で作る。

type Held = { url: string; signal: AbortSignal | null | undefined; answer: (r: Response | Promise<Response>) => void; fail: () => void }
const LIST = /\/conversations\/7\/messages$/
const AFTER = /\/conversations\/7\/messages\?after=/

// 時計を止めたあと（lineBack のあと）は、手で進める。
const waitIn = async (ms: number) => {
  if (vi.isFakeTimers()) {
    await flush()
    await pass(ms)
    await flush()
    return
  }
  await act(async () => { await new Promise((r) => setTimeout(r, ms)) })
}
// act の中で待つ間は、画面の書き換えがたまる。先に 1 回出してから待つ（1 回で待つと、書き換えのあとに始まる待ちが切れるのを見られない）。
const settle = async (ms = 60) => {
  await waitIn(10)
  await waitIn(ms)
}
const missing = () => json(404, { code: 'not_found', message: '見つかりません' })

const REPLIES = /\/messages\/5\/replies$/
function world(thread: boolean) {
  const server = makeThreadWorld({ messages: [tmk(5)] })
  const list = thread ? REPLIES : LIST
  const real = globalThis.fetch
  const g = {
    server, holding: true, lists: [] as Held[], afters: 0,
    // 送信の返事を止めておく。
    holdPost: false, posts: [] as (() => void)[],
    pass: (() => real(`/api/workspaces/3/conversations/7/messages${thread ? '/5/replies' : ''}`)) as () => Promise<Response>,
  }
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const get = (init?.method ?? 'GET') === 'GET'
    if (get && AFTER.test(url)) g.afters++
    if (!get && LIST.test(url) && g.holdPost) return new Promise<Response>((resolve) => g.posts.push(() => resolve(real(input, init))))
    if (!get || !list.test(url)) return real(input, init)
    return new Promise<Response>((resolve, reject) => {
      const held: Held = { url, signal: init?.signal, answer: resolve, fail: () => reject(new TypeError('Failed to fetch')) }
      init?.signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      g.lists.push(held)
      if (!g.holding) resolve(real(input, init))
    })
  })
  return g
}
type G = ReturnType<typeof world>

async function reconnect() {
  act(() => lastSocket().serverClose(1006))
  act(() => { window.dispatchEvent(new Event('online')) })
  act(() => lastSocket().serverHello())
  await settle()
}
async function m1(thread = false): Promise<G> {
  const g = world(thread)
  renderApp(thread ? '/w/3/c/7?thread=5' : '/w/3/c/7')
  await waitFor(() => expect(g.lists).toHaveLength(1))
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => lastSocket().serverHello())
  await settle()
  expect(g.lists).toHaveLength(1)
  return g
}
// つなぎ直したが、ずらす待ちはまだ切れていない所まで。ここから先は、時計を手で進める（混んだ PC で、操作の間に待ちが切れないように）。
function lineBack() {
  holdClock()
  setSpreadForTest(() => 90)
  act(() => lastSocket().serverClose(1006))
  act(() => { window.dispatchEvent(new Event('online')) })
  act(() => lastSocket().serverHello())
}
const changed = () => json(409, { code: 'user_changed', message: '人が変わっています' })
const ENTER: Record<string, (thread?: boolean) => Promise<G>> = {
  M1: m1,
  // つなぎ直して、読み込み直す待ちの途中。
  M2: async (thread) => {
    const g = await m1(thread)
    lineBack()
    return g
  },
  // つなぎ直して、読み込み直した読み込みの途中。
  M3: async (thread) => {
    const g = await m1(thread)
    await reconnect()
    expect(g.lists).toHaveLength(2)
    return g
  },
  M4: async (thread) => {
    const g = await m1(thread)
    g.lists[0].answer(g.pass())
    if (!thread) await screen.findByText('本文5')
    await settle()
    return g
  },
  M5: async (thread) => {
    const g = await m1(thread)
    g.lists[0].fail()
    await settle()
    // 途中に来た hello の分で 1 回読み直す（Q-534）。それも届かない。
    g.lists.at(-1)?.fail()
    await settle()
    await screen.findByRole('button', { name: 'もう一度試す' })
    return g
  },
  // 断られて、一覧を読み直したあとの聞き直し（L-194）も断られて、止まっている。
  M6: async () => {
    const g = await m1()
    g.lists[0].answer(missing())
    await settle()
    expect(g.lists).toHaveLength(2)
    g.lists[1].answer(missing())
    await settle()
    return g
  },
  M7: async (thread) => {
    const g = await m1(thread)
    g.lists[0].answer(changed())
    await settle()
    expect(g.lists).toHaveLength(1)
    return g
  },
}
const notice = { type: 'message', workspace_id: 3, conversation_id: 7, seq: 99 }
const FIRE: Record<string, (g: G) => Promise<void>> = {
  E1: async () => { await reconnect(); await settle(150) },
  E3: async () => { act(() => lastSocket().serverSend(notice)); await settle() },
  E4: async () => { act(() => { window.dispatchEvent(new Event('focus')) }); await settle() },
  E5: () => settle(150),
  E7: async (g) => { g.lists.at(-1)?.answer(g.pass()); await settle(150) },
  E8: async (g) => { g.lists.at(-1)?.fail(); await settle(150) },
  E9: async (g) => { g.lists.at(-1)?.answer(missing()); await settle(150) },
  E10: async (g) => { g.lists.at(-1)?.answer(changed()); await settle(150) },
  W1: async () => {
    await userEvent.type(await findBox(), 'やあ')
    await userEvent.click(screen.getByRole('button', { name: '送信' }))
    await settle(150)
  },
  W3: async () => { cleanup(); await settle(150) },
}
// lists：一覧ごとの読み込みが始まった数／afters：取り直しをしたか／dropped：前の読み込みをやめたか／shown：文が出ているか
type Want = { lists: number; afters: number; dropped: boolean; shown: boolean }
const w = (lists: number, afters: number, dropped: boolean, shown: boolean): Want => ({ lists, afters, dropped, shown })
// E9・M6：会話が見つからないと断られたら、新しい一覧が出るたびに 1 回だけ聞き直す（L-194）。つなぎ直し・窓に戻った時も、一覧が出るので 1 回。
const CELLS: Record<string, Want> = {
  'M1/E1': w(1, 0, true, false), 'M1/E3': w(0, 0, false, false), 'M1/E4': w(0, 0, false, false),
  'M1/E7': w(0, 1, false, true), 'M1/E8': w(1, 0, false, false), 'M1/E9': w(1, 0, false, false),
  'M1/W1': w(1, 0, true, false), 'M1/W3': w(0, 0, true, false),
  'M2/E1': w(1, 0, true, false), 'M2/E5': w(1, 0, true, false),
  'M2/E7': w(0, 1, false, true), 'M2/E8': w(1, 0, false, false), 'M2/E9': w(1, 0, false, false),
  'M2/W3': w(0, 0, true, false),
  'M3/E1': w(0, 0, false, false), 'M3/E3': w(0, 0, false, false), 'M3/E4': w(0, 0, false, false),
  'M3/E7': w(0, 1, false, true), 'M3/E8': w(0, 0, false, false), 'M3/E9': w(1, 0, false, false),
  'M3/W1': w(1, 0, true, false), 'M3/W3': w(0, 0, true, false),
  'M4/E1': w(0, 1, false, true), 'M4/E3': w(0, 1, false, true), 'M4/E4': w(0, 1, false, true),
  'M4/W1': w(0, 1, false, true), 'M4/W3': w(0, 0, false, false),
  'M5/E1': w(1, 0, false, false), 'M5/E3': w(1, 0, false, false), 'M5/E4': w(1, 0, false, false),
  'M5/W1': w(1, 0, false, false), 'M5/W3': w(0, 0, false, false),
  'M1/E10': w(0, 0, false, false), 'M2/E10': w(0, 0, false, false), 'M3/E10': w(0, 0, false, false),
  'M7/E1': w(1, 0, false, false), 'M7/E3': w(0, 0, false, false), 'M7/E4': w(0, 0, false, false), 'M7/W1': w(1, 0, false, false), 'M7/W3': w(0, 0, false, false),
  'M6/E1': w(1, 0, false, false), 'M6/E3': w(0, 0, false, false), 'M6/E4': w(1, 0, false, false), 'M6/W3': w(0, 0, false, false),
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })
afterEach(() => { vi.useRealTimers(); cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear() })

describe('会話の列の、開いたときの読み込み', () => {
  it.each(Object.entries(CELLS))('/%s', async (cell, want) => {
    const [m, e] = cell.split('/')
    const g = await ENTER[m]()
    const lists = g.lists.length
    const afters = g.afters
    const last = g.lists.at(-1)
    const wasOver = ['M4', 'M5', 'M6', 'M7'].includes(m)
    await FIRE[e](g)
    expect({
      lists: g.lists.length - lists,
      afters: g.afters - afters,
      dropped: !wasOver && last?.signal?.aborted === true,
      shown: screen.queryByText('本文5') !== null,
    }).toEqual(want)
  })
})

describe('会話の列の、開いたときの読み込み（道のりが要るマス）', () => {
  const look = (g: G, from: number) => g.lists.length - from
  const typeAndSend = async () => {
    await userEvent.type(await findBox(), 'やあ')
    await userEvent.click(screen.getByRole('button', { name: '送信' }))
  }

  it.each([
    ['M2/E3', () => act(() => lastSocket().serverSend(notice))],
    ['M2/E4', () => act(() => { window.dispatchEvent(new Event('focus')) })],
  ] as const)('待ちの途中の合図では、待ちより先に読まない/%s', async (_cell, signal) => {
    const g = await ENTER.M2()
    const from = g.lists.length
    signal()
    await waitIn(20)
    expect(look(g, from)).toBe(0)
  })

  it('打っておいた文を待ちの間に送れたら、読み込み直しは 1 回だけ/M2/W1', async () => {
    const g = await ENTER.M1()
    await userEvent.type(await findBox(), 'やあ')
    lineBack()
    const from = g.lists.length
    fireEvent.click(screen.getByRole('button', { name: '送信' }))
    await settle(200)
    expect({ lists: look(g, from), dropped: g.lists[from - 1].signal?.aborted }).toEqual({ lists: 1, dropped: true })
  })

  it.each([['M4/E5', 'M4', 0], ['M5/E5', 'M5', 1], ['M7/E5', 'M7', 1]] as const)('合図で置いた待ちが切れた時に、1 回だけ読む/%s', async (_cell, state, lists) => {
    const g = await ENTER[state]()
    const from = g.lists.length
    const afters = g.afters
    lineBack()
    await waitIn(5)
    expect([look(g, from), g.afters - afters]).toEqual([0, 0])
    await settle(150)
    expect([look(g, from), g.afters - afters]).toEqual(lists === 1 ? [1, 0] : [0, 1])
  })

  it('捨てた読み込みが届かずに終わったら、次の読み込みは、つなぎ直しでまた 1 回捨てられる/M3/E8', async () => {
    const g = await ENTER.M3()
    g.lists.at(-1)?.fail()
    await settle()
    setSpreadForTest(null)
    await userEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
    const from = g.lists.length
    await settle()
    expect(g.lists.at(-1)?.signal?.aborted).toBe(false)
    await reconnect()
    await settle(200)
    expect({ lists: look(g, from), dropped: g.lists[from - 1].signal?.aborted }).toEqual({ lists: 1, dropped: true })
  })

  it('捨てたあとに送れて始め直した読み込みは、次のつなぎ直しで捨てない/T20', async () => {
    const g = await ENTER.M3()
    await typeAndSend()
    await settle(150)
    const from = g.lists.length
    await reconnect()
    await settle(200)
    expect({ lists: look(g, from), dropped: g.lists[from - 1].signal?.aborted }).toEqual({ lists: 0, dropped: false })
  })

  it('「見つかりません」になったあとに待ちが切れても、その分は読まない（読むのは、一覧を見た聞き直しの 1 回だけ。L-194）/M6/E5', async () => {
    const g = await ENTER.M2()
    g.lists[0].answer(missing())
    const from = g.lists.length
    await settle(200)
    expect(look(g, from)).toBe(1)
  })

  it('「見つかりません」の画面で、前に押した送信が送れたら、読み込み直す/M6/W1', async () => {
    const g = await ENTER.M1()
    g.holdPost = true
    await typeAndSend()
    await settle()
    g.lists[0].answer(missing())
    await settle()
    g.lists[1].answer(missing())
    await settle()
    await screen.findByText('この会話は見つかりません。')
    const from = g.lists.length
    g.posts[0]()
    await settle(100)
    expect(look(g, from)).toBe(1)
  })

  // スレッドの列：返信を送ったら、親が見つからないと断られた。
  const GONE = 'このメッセージは見つかりません。'
  async function refuse(g: G) {
    g.server.msgs.length = 0
    await userEvent.type(await screen.findByRole('textbox', { name: /返信/ }), 'やあ')
    await userEvent.click(screen.getAllByRole('button', { name: '送信' }).at(-1)!)
    await settle(100)
    await screen.findByText(GONE)
  }
  it.each(['M1', 'M3', 'M4', 'M5', 'M7'])('返信が断られたら「見つかりません」になり、読まない/%s/W2', async (state) => {
    const g = await ENTER[state](true)
    const from = g.lists.length
    await refuse(g)
    expect(look(g, from)).toBe(0)
  })
  it('待ちの間に返信が断られたら、待ちが切れても読まない/M2/W2', async () => {
    const g = await ENTER.M1(true)
    g.server.msgs.length = 0
    await userEvent.type(await screen.findByRole('textbox', { name: /返信/ }), 'やあ')
    lineBack()
    const from = g.lists.length
    fireEvent.click(screen.getAllByRole('button', { name: '送信' }).at(-1)!)
    await until(() => expect(screen.getByText(GONE)).toBeInTheDocument())
    await settle(200)
    expect(look(g, from)).toBe(0)
  })
  it.each([
    ['M6/E7', (g: G) => g.lists.at(-1)?.answer(json(200, { messages: [], has_older: false, has_newer: false, parent: null })), false],
    ['M6/E8', (g: G) => g.lists.at(-1)?.fail(), false],
    ['M6/E9', (g: G) => g.lists.at(-1)?.answer(json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' })), true],
    ['M6/E10', (g: G) => g.lists.at(-1)?.answer(changed()), false],
    // 会話のほうが見つからない（その間に抜けた）：その文に替わる。書いていた文は、もう枠にある。
    ['M6/E9', (g: G) => g.lists.at(-1)?.answer(json(404, { code: 'not_found', message: '見つかりません' })), false],
  ] as const)('断られたあとに、前の読み込みの返事が来た/%s', async (_cell, answer, gone) => {
    const g = await ENTER.M1(true)
    await refuse(g)
    expect(g.lists.at(-1)?.signal?.aborted).toBe(false)
    answer(g)
    await settle(20)
    expect(screen.queryByText(GONE) !== null).toBe(gone)
  })
})
