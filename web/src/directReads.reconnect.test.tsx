import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeKnownChannels } from './lib/channelNotices.ts'
import { writeMessageDraft } from './lib/messageDrafts.ts'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { OUTBOX_EVENT } from './messages/outbox.ts'
import { findBox } from './test/editWorld.tsx'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { holdClock, pass } from './test/heldClock.ts'
import { json, loggedIn, renderApp, stubServer, taro } from './test/helpers.tsx'
import { makeJumpWorld, openAt, setupJumpSuite, waitMainRow } from './test/jumpWorld.tsx'
import { makeThreadWorld, trange } from './test/threadWorld.tsx'

// 前は共通の部品（SpreadReader）を通らず、つなぎ直しても読み直さなかった 6 つの読み（L-93）。
// 名前の終わりは、場面の一覧（docs/matrix-direct-reads.md）の表のマス（部品/場面）。

setupJumpSuite()

const channel = (id: number, name: string, over = {}) => ({
  id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 2, ...over,
})
function appServer() {
  const empty = () => json(200, { messages: [], has_older: false, has_newer: false })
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
    'GET /api/workspaces/3/conversations/9/members': () => json(200, { members: [taro], candidates: [] }),
    'GET /api/workspaces/3/conversations/9/messages': empty,
    'GET /api/workspaces/3/conversations/9/messages?after=0': empty,
    'GET /api/workspaces/5': () => json(404, { code: 'kicked', message: '外されました' }),
  })
}

// 今の偽のサーバーの前に立ち、url に合う読みを数える。holding の間は返事をせず、failing の間は届かない。
function gate(url: RegExp) {
  const state = { holding: false, failing: false, reads: [] as (() => boolean)[] }
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET' || !url.test(String(input))) {
      return real(input, init)
    }
    const signal = init?.signal
    state.reads.push(() => signal?.aborted === true)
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
const settle = (ms = 60) => act(async () => void (await new Promise((r) => setTimeout(r, ms))))
const say = (data: unknown) => act(() => lastSocket().serverSend(data))
// 切れて、つなぎ直す。online の合図で、つなぎ直しの待ちを飛ばす。
function lineBack() {
  act(() => lastSocket().serverClose(1006))
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}
const press = () => fireEvent.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
const focusWindow = () => act(() => void window.dispatchEvent(new Event('focus')))
const outbox = (parentId: number | null, result: unknown) =>
  act(() => void window.dispatchEvent(new CustomEvent(OUTBOX_EVENT, {
    detail: { userId: 1, conversationId: 7, parentId, clientKey: 'k'.repeat(16), result },
  })))
const sentMessage = {
  id: 301, seq: 301, userId: 1, body: 'やあ', displayName: '山田 太郎', loginId: 'taro', createdAt: '2026-12-09T01:00:00Z',
  deleted: false, editedAt: null, parentId: null, replyCount: 0, changeSeq: 0, reactions: [], attachments: [], mentions: [],
}

type Part = {
  id: string
  name: string
  url: RegExp
  // 画面を開く（hello はまだ）。
  open: () => Promise<unknown>
  // 読みを始めさせる。null は、開くだけで始まる。
  start: (() => unknown) | null
  // 自分の操作で読む（R8）。
  own: () => void
  // 最初の hello・何も読んでいない時のつなぎ直しで、何回読むか。
  hello: number
  idle: number
}
const openJump = async () => {
  makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
}
const openDev = async () => {
  renderApp('/w/3/c/9')
  await findBox()
}
const PARTS: Part[] = [
  {
    id: 'Q1', name: '最新のメッセージへ（送れたあとの自動の分）', url: /\/conversations\/7\/messages$/, open: openJump,
    start: () => outbox(null, { kind: 'sent', message: sentMessage }), own: () => outbox(null, { kind: 'sent', message: sentMessage }), hello: 0, idle: 0,
  },
  {
    id: 'Q2', name: '最新のメッセージへ（押した分）', url: /\/conversations\/7\/messages$/, open: openJump, start: press, own: press, hello: 0, idle: 0,
  },
  {
    id: 'Q3', name: '招待リンクの一覧', url: /\/workspaces\/3\/invites$/, start: null, own: focusWindow, hello: 1, idle: 1,
    open: async () => {
      appServer()
      return () => renderApp('/w/3/settings')
    },
  },
  {
    id: 'Q4', name: '@ の候補の人', url: /\/conversations\/9\/members$/, hello: 0, idle: 1,
    open: async () => {
      appServer()
      await openDev()
    },
    start: async () => userEvent.type(await findBox(), '@'),
    own: () => {
      const box = screen.getByRole('textbox', { name: 'メッセージ' })
      fireEvent.change(box, { target: { value: '' } })
      fireEvent.change(box, { target: { value: '@' } })
    },
  },
  {
    id: 'Q5', name: '抜けたワークスペースに残った書きかけの見回り', url: /\/api\/workspaces\/5$/, start: null, own: focusWindow, hello: 1, idle: 1,
    open: async () => {
      appServer()
      writeMessageDraft(1, 50, { body: '残った文', pending: null })
      writeKnownChannels(1, 5, new Map([[50, { name: 'general', isPrivate: false, joined: true }]]))
      return () => renderApp('/w/3/c/9')
    },
  },
  {
    id: 'Q6', name: 'ログインの確かめ直し', url: /\/api\/me$/, hello: 1, idle: 1,
    open: async () => {
      appServer()
      await openDev()
    },
    start: () => say({ type: 'profile', user_id: 1 }), own: () => say({ type: 'profile', user_id: 1 }),
  },
  {
    id: 'Q7', name: '閉じたスレッドの、親の確かめ', url: /\/messages\/2\/replies$/, start: null, own: () => outbox(2, { kind: 'failed' }), hello: 0, idle: 0,
    open: async () => {
      makeThreadWorld({ messages: trange(1, 3) })
      writeMessageDraft(1, { conversationId: 7, parentId: 2 }, { body: '残った返信', pending: null })
      return () => renderApp('/w/3/c/7')
    },
  },
]

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

describe.each(PARTS)('$name', ({ id, url, open, start, own, hello, idle }) => {
  // 開いて、最初の読み（開くだけで始まる部品）を mode の返事にする。hello まで済ませる。
  async function begin(mode: 'holding' | 'failing' | 'ok', greet = true) {
    const render = await open()
    const g = gate(url)
    g.holding = mode === 'holding'
    g.failing = mode === 'failing'
    if (typeof render === 'function') {
      render()
      await waitFor(() => expect(g.reads.length).toBeGreaterThan(0))
    }
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    if (greet) {
      act(() => lastSocket().serverHello())
      await settle()
    }
    return g
  }
  async function stuck() {
    const g = await begin('holding')
    if (start !== null) {
      await start()
    }
    await waitFor(() => expect(g.reads.length).toBeGreaterThan(0))
    await settle()
    expect(g.reads.at(-1)?.()).toBe(false)
    return g
  }

  it(`読んでいる途中につなぎ直したら、前の読みを捨てて読み直す/${id}/R1`, async () => {
    const g = await stuck()
    const at = g.reads.length
    g.holding = false
    lineBack()
    await settle()
    expect({ dropped: g.reads[at - 1](), reread: g.reads.length > at }).toEqual({ dropped: true, reread: true })
  })

  it(`切れていない線の「取り直して」では、今の読みをやめない/${id}/R2`, async () => {
    const g = await stuck()
    const at = g.reads.length
    say({ type: 'resync' })
    await settle()
    expect({ dropped: g.reads[at - 1](), reads: g.reads.length }).toEqual({ dropped: false, reads: at })
  })

  it(`届かなかったあとにつなぎ直したら、待たずに読む（押した「最新のメッセージへ」だけは読まない）/${id}/R3`, async () => {
    const g = await begin('failing')
    if (start !== null) {
      await start()
    }
    await settle()
    const at = g.reads.length
    expect(at).toBeGreaterThan(0)
    g.failing = false
    lineBack()
    await settle()
    // 押して読めなかっただけの時は、人がもう一度押すまで読まない（途中を読んでいる人を、勝手に最新へ移さない）。
    expect(g.reads.length > at).toBe(id !== 'Q2')
  })

  it(`最初の hello では、決まった回数だけ読む/${id}/R4`, async () => {
    const g = await begin('ok', false)
    await settle()
    const at = g.reads.length
    act(() => lastSocket().serverHello())
    await settle()
    expect(g.reads.length - at).toBe(hello)
  })

  it(`捨てて読み直した読みも黙ったら、次のつなぎ直しでは捨てない/${id}/R5`, async () => {
    const g = await stuck()
    lineBack()
    await settle()
    const at = g.reads.length
    lineBack()
    await settle()
    expect({ dropped: g.reads[at - 1](), reads: g.reads.length }).toEqual({ dropped: false, reads: at })
  })

  it(`捨てる待ちの途中で画面を離れたら、待ちが切れても読まない/${id}/R6`, async () => {
    const g = await stuck()
    const at = g.reads.length
    holdClock()
    setSpreadForTest(() => 90)
    lineBack()
    expect(g.reads[at - 1]()).toBe(false)
    cleanup()
    await pass(300)
    expect({ dropped: g.reads[at - 1](), reads: g.reads.length }).toEqual({ dropped: true, reads: at })
  })

  it(`何も読んでいない時につなぎ直したら、決まった回数だけ読む/${id}/R7`, async () => {
    const g = await begin('ok')
    // 途中を出している列は、押すと最新へ移ってしまう。@ の候補は、1 回開いて読み終えておく。
    if (id === 'Q4') {
      await start?.()
    }
    await settle()
    const at = g.reads.length
    lineBack()
    await settle()
    expect(g.reads.length - at).toBe(idle)
  })

  it(`捨てる待ちの途中で、自分の操作でも読むことになっても、読みは 1 本だけ/${id}/R8`, async () => {
    const g = await stuck()
    const at = g.reads.length
    holdClock()
    setSpreadForTest(() => 90)
    lineBack()
    own()
    // 自分の操作は、捨てる待ちを待たずに読む（読んでいる途中の「最新のメッセージへ」・見回りは、待ちが切れてから）。
    expect(g.reads[at - 1]()).toBe(!['Q1', 'Q2', 'Q5'].includes(id))
    await pass(300)
    expect(g.reads[at - 1]()).toBe(true)
    expect(g.reads.filter((aborted) => !aborted())).toHaveLength(1)
  })
})
