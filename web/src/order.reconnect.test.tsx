import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { findBox } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { flush, holdClock, pass } from './test/heldClock.ts'
import { renderApp } from './test/helpers.tsx'
import { DETAIL_URL, GENERAL, IDS_URL, RANDOM, cards, makeSearchWorld, notFound404, openSearch, searchPath, settle, setupSearchSuite, waitCards } from './test/searchWorld.tsx'
import { makeThreadWorld, tmk } from './test/threadWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// つなぎ直しが、ほかの出来事と続けて起きた時の、画面の動き（L-89）。名前の終わりは、場面の一覧の「段 5」の行。
setupSearchSuite()
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => void vi.useRealTimers())

// 線が切れて、つなぎ直す。
function lineBack() {
  act(() => lastSocket().serverClose(1006))
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  act(() => lastSocket().serverHello())
}
// 返事をしない（やめられたら終わる）。渡された「やめる合図」を覚える。
const silent = (signals: AbortSignal[]) => (_body: unknown, signal?: AbortSignal | null) =>
  new Promise<Response>((_resolve, reject) => {
    if (!signal) {
      throw new Error('やめる合図が渡っていない')
    }
    signals.push(signal)
    signal.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
  })

describe('検索の結果の札', () => {
  it('「まだメンバーか」を確かめる読みを捨てても、読み直しが終わってから、札を読み直す/T2', async () => {
    const w = makeSearchWorld()
    const m = w.add(GENERAL, { body: '会議の話' })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(1)
    await connect()
    await settle(80)
    // 札は「見つかりません」。外側がワークスペースを読み直すが、その読みが黙る。
    const base = w.refreshCount()
    const details: AbortSignal[] = []
    w.when(DETAIL_URL, silent(details), 1)
    w.when(IDS_URL, notFound404, 1)
    w.edit(m.id, '会議の新しい話')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(details).toHaveLength(1))
    // 答えが分からないうちは、札を読み直さない。
    await settle(80)
    expect(w.refreshCount()).toBe(base + 1)
    lineBack()
    await waitFor(() => expect(details[0].aborted).toBe(true))
    await waitFor(() => expect(cards()[0]?.textContent).toContain('会議の新しい話'))
  })

  it('1 つの会話の分だけを読みに行ったまま黙っても、読み直しは全部の札を聞く/T3', async () => {
    const w = makeSearchWorld()
    const a = w.add(GENERAL, { body: '会議の general' })
    const b = w.add(RANDOM, { body: '会議の random' })
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await connect()
    await settle(80)
    const held: AbortSignal[] = []
    w.when(IDS_URL, silent(held), 1)
    w.edit(a.id, '会議の新しい general')
    push(w.changedNotice(GENERAL))
    await waitFor(() => expect(held).toHaveLength(1))
    expect(w.refreshes().at(-1)).toEqual([a.id])
    lineBack()
    await waitFor(() => expect(held[0].aborted).toBe(true))
    await waitFor(() => expect([...(w.refreshes().at(-1) ?? [])].sort()).toEqual([a.id, b.id].sort()))
    await waitFor(() => expect(document.body.textContent).toContain('会議の新しい general'))
  })
})

// 偽のサーバーの前に立ち、holding の間は、url に合う読みに返事をしない。
function gate(url: RegExp) {
  const real = globalThis.fetch
  const g = { holding: false, reads: [] as { signal: AbortSignal | null | undefined; answer: (r: Response | Promise<Response>) => void; fail: () => void }[], real }
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET' || !url.test(String(input))) {
      return real(input, init)
    }
    return new Promise<Response>((resolve, reject) => {
      g.reads.push({ signal: init?.signal, answer: resolve, fail: () => reject(new TypeError('Failed to fetch')) })
      init?.signal?.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      if (!g.holding) {
        resolve(real(input, init))
      }
    })
  })
  return g
}
// 返事を受け取り終えるまで待つ（描き直しは待たない）。
async function received() {
  for (let i = 0; i < 2; i += 1) {
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  }
}
const live = (g: ReturnType<typeof gate>) => g.reads.filter((r) => r.signal?.aborted !== true)

describe('会話の画面', () => {
  it('「新しい分も聞く」頼みを持っていったまま黙っても、読み直しは新しい分を聞く/T5', async () => {
    const w = makeThreadWorld({ messages: [tmk(5)] })
    const g = gate(/\/conversations\/7\/messages\?after=/)
    renderApp('/w/3/c/7')
    await findBox()
    await connect()
    await settle(80)
    g.holding = true
    const before = g.reads.length
    w.msgs.push(tmk(6))
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 6 })
    await waitFor(() => expect(g.reads).toHaveLength(before + 1))
    g.holding = false
    lineBack()
    await waitFor(() => expect(g.reads[before].signal?.aborted).toBe(true))
    expect(await screen.findByText('本文6')).toBeInTheDocument()
  })

  it('つなぎ直しの待ちの間にタブへ戻っても、生きている読みは 1 本だけ/T7', async () => {
    makeThreadWorld({ messages: [tmk(5)] })
    const g = gate(/\/api\/workspaces\/3$/)
    renderApp('/w/3/c/7')
    await findBox()
    await connect()
    await settle(80)
    g.holding = true
    push({ type: 'resync' })
    await settle(20)
    const before = g.reads.length
    expect(live(g).length).toBeGreaterThan(0)
    setSpreadForTest(() => 90)
    holdClock()
    lineBack()
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    act(() => void window.dispatchEvent(new Event('focus')))
    await pass(200)
    // 前の読みはどれもやめて、残るのは最後の 1 本。
    expect(g.reads.length - before).toBeGreaterThanOrEqual(1)
    expect(g.reads.length - before).toBeLessThanOrEqual(2)
    expect(g.reads.slice(before - 1).filter((r) => r.signal?.aborted !== true)).toEqual([g.reads.at(-1)])
  })

  // 開いたときの読み込みの返事を止めた所まで。
  async function heldLoad(spread: number) {
    makeThreadWorld({ messages: [tmk(5)] })
    const g = gate(/\/conversations\/7\/messages$/)
    g.holding = true
    renderApp('/w/3/c/7')
    await waitFor(() => expect(g.reads).toHaveLength(1))
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    act(() => lastSocket().serverHello())
    await settle(20)
    setSpreadForTest(() => spread)
    holdClock()
    return g
  }
  const answerFirst = async (g: ReturnType<typeof gate>) => {
    g.reads[0].answer(g.real('/api/workspaces/3/conversations/7/messages'))
    await received()
  }
  const line = () => {
    lastSocket().serverClose(1006)
    window.dispatchEvent(new Event('online'))
    lastSocket().serverHello()
  }

  it('待ちが切れてから次の読み込みが始まるまでの間に、前の返事が届いても、一覧を出してから消さない/T14', async () => {
    const g = await heldLoad(60)
    // act の中では、描き直しは最後にまとめて行われる。待ち切れ → 前の返事 → 描き直し、の順になる。
    await act(async () => {
      line()
      await vi.advanceTimersByTimeAsync(60)
      await answerFirst(g)
    })
    await flush()
    // 前の読み込みは、待ちが切れた時にやめてある。返事は使わない。
    expect({ dropped: g.reads[0].signal?.aborted, reads: g.reads.length }).toEqual({ dropped: true, reads: 2 })
    expect(screen.queryByText('本文5')).toBeNull()
    g.reads[1].answer(g.real('/api/workspaces/3/conversations/7/messages'))
    await flush()
    expect(screen.getByText('本文5')).toBeInTheDocument()
    cleanup()
  })

  it.each([0, 60])('返事が届いてから画面に出るまでの間につなぎ直しても、読めた一覧を読み込み直さない（ずらし %i）/T15', async (spread) => {
    const g = await heldLoad(spread)
    await act(async () => {
      await answerFirst(g)
      line()
    })
    await flush()
    await pass(200)
    expect(screen.getByText('本文5')).toBeInTheDocument()
    expect(g.reads).toHaveLength(1)
    cleanup()
  })

  it('返事が届いてから画面に出るまでの間に待ちが切れても、読めた一覧を読み込み直さない/T9', async () => {
    const g = await heldLoad(60)
    // 返事 → 待ち切れ → 描き直し、の順になる。
    await act(async () => {
      line()
      await answerFirst(g)
      await vi.advanceTimersByTimeAsync(120)
    })
    await flush()
    await pass(200)
    expect(screen.getByText('本文5')).toBeInTheDocument()
    expect(g.reads).toHaveLength(1)
    cleanup()
  })
})
