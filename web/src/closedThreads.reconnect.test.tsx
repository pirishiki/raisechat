import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft, writeMessageDraft } from './lib/messageDrafts.ts'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { OUTBOX_EVENT } from './messages/outbox.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import { flush, holdClock, pass, until } from './test/heldClock.ts'
import { json, renderApp } from './test/helpers.tsx'
import { T, closeButton, mainItems, mainRowWith, makeThreadWorld, noticeOf, queryThreadColumn, readonlyBoxWith, trange } from './test/threadWorld.tsx'
import { connect, push } from './test/editWorld.tsx'

// 閉じたスレッドに残った書きかけの、親の確かめ（F-14・Q-125・Q-657。L-93）。今いる状態と、起きた出来事の全マス。
// 名前の終わりは、場面の一覧（docs/matrix-direct-reads.md）の表のマス（状態/出来事）。
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: () => {} })
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

type Answer = 'here' | 'gone' | 'missing' | 'down' | 'refused'
type Read = { parent: number; signal: AbortSignal; done: boolean; answer: (a: Answer) => void }
const TEXT = '残った返信'
const draft = (parentId: number, body: string) => writeMessageDraft(1, { conversationId: 7, parentId }, { body, pending: null })

// 2 番（と、two なら 3 番）のスレッドに文を残して、会話を開く。確かめは、答えを決めるまで返さない。
async function world(two: boolean) {
  draft(2, TEXT)
  if (two) draft(3, 'もう 1 つの返信')
  const w = makeThreadWorld({ messages: trange(1, 5) })
  const reads: Read[] = []
  const passed: number[] = []
  const real = globalThis.fetch
  let greeted = false
  let greet = () => {}
  const greeting = new Promise<void>((resolve) => { greet = resolve })
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const m = /\/messages\/(\d+)\/replies$/.exec(String(input))
    // 一覧は、最初の hello のあとに出す（読みの途中に hello が来ると、「もう 1 回」の印が付いた状態から始まる）。
    if (/\/messages$/.test(String(input)) && !greeted) return greeting.then(() => real(input, init))
    // 開いている列（2 番か 4 番）の読みは、そのまま通す。
    if (m === null) return real(input, init)
    if (queryThreadColumn() !== null && m[1] !== '3') {
      passed.push(Number(m[1]))
      return real(input, init)
    }
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal
      if (!signal) throw new Error('やめる合図が渡っていない')
      signal.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      const read: Read = {
        parent: Number(m[1]), signal, done: false,
        answer: (a) => {
          read.done = true
          if (a === 'down') reject(new TypeError('Failed to fetch'))
          else if (a === 'refused') resolve(json(403, { code: 'forbidden', message: 'この会話には入っていません。' }))
          else if (a === 'missing') resolve(json(404, { code: 'message_not_found', message: 'このメッセージは見つかりません。' }))
          else {
            if (a === 'gone') w.deleteExt(read.parent)
            void real(input).then(resolve)
          }
        },
      }
      reads.push(read)
    })
  })
  renderApp('/w/3/c/7')
  await connect()
  greeted = true
  greet()
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await waitFor(() => expect(reads).toHaveLength(two ? 2 : 1))
  await act(async () => void (await new Promise((r) => setTimeout(r, 60))))
  holdClock()
  setSpreadForTest(() => 90)
  return { w, reads, passed }
}
type World = Awaited<ReturnType<typeof world>>
// parent を書かなければ、生きている最後の読みに答える。
async function answer(x: World, a: Answer, parent?: number) {
  act(() => x.reads.findLast((r) => (parent === undefined || r.parent === parent) && !r.done && !r.signal.aborted)?.answer(a))
  await flush(4)
}
function lineBack() {
  act(() => lastSocket().serverClose(1006))
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}
const openThread = async (text: string) => {
  fireEvent.click([...mainRowWith(text).querySelectorAll('button')].find((b) => /スレッドで返信/.test(b.getAttribute('aria-label') ?? b.textContent ?? '')) as HTMLElement)
  await until(() => expect(queryThreadColumn()?.querySelector('textarea')).toBeTruthy())
}
// 閉じたスレッドへの送信が、届かずに終わった。
const sendFailed = () =>
  act(() => void window.dispatchEvent(new CustomEvent(OUTBOX_EVENT, {
    detail: { userId: 1, conversationId: 7, parentId: 2, clientKey: 'k'.repeat(16), result: { kind: 'failed' } },
  })))
const frames = () => screen.queryAllByText(T.DELETED_NOTICE).length

const STATES: Record<string, { name: string; two?: true; enter: (x: World) => unknown }> = {
  C1: { name: '聞く親がない（聞き終えた）', enter: (x) => answer(x, 'here') },
  C2: { name: '聞いている', enter: () => {} },
  C3: { name: '聞き直しを待っている', enter: (x) => answer(x, 'down') },
  C4: { name: '2 つ聞いて、1 つだけ答えが来た', two: true, enter: (x) => answer(x, 'here', 3) },
  C5: { name: '聞いていて、捨てる待ちがある', enter: lineBack },
  C6: { name: '捨てて聞き直した途中', enter: async () => { lineBack(); await pass(95) } },
  C7: { name: '2 つ聞いて、1 つは答えが来て、1 つは聞き直しを待っている', two: true, enter: async (x) => { await answer(x, 'here', 3); await answer(x, 'down') } },
  C8: { name: '聞き直しても変わらない断りで、止まっている', enter: (x) => answer(x, 'refused') },
  C9: { name: '届かなくて、つなぎ直しでずらして待っている', enter: async (x) => { await answer(x, 'down'); lineBack() } },
  C10: { name: '捨てて聞き直した途中に、もう一度つなぎ直した', enter: async () => { lineBack(); await pass(95); lineBack() } },
  C11: { name: '2 つ聞いて、1 つは答えが来て、捨てる待ちがある', two: true, enter: async (x) => { await answer(x, 'here', 3); lineBack() } },
  C12: { name: '2 つ聞いて、1 つは届かず、もう 1 つは黙っている', two: true, enter: (x) => answer(x, 'down', 3) },
}
// 出来事のあとに聞いた親・生きている読みの親・知らせの枠の数。
type After = [asked: number[], live: number[], frames: number]
type Event = { name: string; run: (x: World) => unknown; wait: number; want: Partial<Record<string, After>> }
const EVENTS: Record<string, Event> = {
  V1: {
    name: '文の残る別のスレッドを閉じる', wait: 300,
    run: async () => {
      draft(4, '4 番への返信')
      await openThread('本文4')
      fireEvent.click(closeButton())
      await until(() => expect(queryThreadColumn()).toBeNull())
    },
    want: { C1: [[4], [4], 0], C2: [[2, 4], [2, 4], 0], C3: [[2, 4], [2, 4], 0], C4: [[2, 4], [2, 4], 0], C5: [[2, 4], [2, 4], 0], C6: [[2, 4], [2, 4], 0], C7: [[2, 4], [2, 4], 0], C8: [[2, 4], [2, 4], 0], C9: [[2, 4], [2, 4], 0], C10: [[2, 4], [2, 4], 0], C11: [[2, 4], [2, 4], 0], C12: [[2, 3, 4], [2, 3, 4], 0] },
  },
  V2: {
    name: '聞いている親のスレッドを開いて、つなぎ直す', wait: 15_000,
    run: async (x) => {
      await openThread('本文2')
      await flush(5)
      x.passed.length = 0
      lineBack()
      await pass(300)
      // 開いている列は、続き（after）で取り直す。親の確かめ（付け足しのない読み）は来ない。
      expect(x.passed).toEqual([])
    },
    want: { C1: [[], [], 0], C2: [[], [], 0], C3: [[], [], 0], C4: [[], [], 0], C5: [[], [], 0], C6: [[], [2], 0], C7: [[], [], 0], C8: [[], [], 0], C9: [[], [], 0], C10: [[], [2], 0], C11: [[], [], 0], C12: [[3], [3], 0] },
  },
  V3: {
    name: 'つなぎ直した', run: lineBack, wait: 300,
    want: { C1: [[], [], 0], C2: [[2], [2], 0], C3: [[2], [2], 0], C4: [[2], [2], 0], C5: [[2], [2], 0], C6: [[], [2], 0], C7: [[2], [2], 0], C8: [[2], [2], 0], C9: [[2], [2], 0], C10: [[], [2], 0], C11: [[2], [2], 0], C12: [[2, 3], [2, 3], 0] },
  },
  V4: { name: '親はある', run: (x) => answer(x, 'here'), wait: 15_000, want: { C2: [[], [], 0], C4: [[], [], 0], C5: [[], [], 0], C6: [[], [], 0], C10: [[], [], 0], C11: [[], [], 0], C12: [[3], [3], 0] } },
  V5: { name: '親は消えていた', run: (x) => answer(x, 'gone'), wait: 15_000, want: { C2: [[], [], 1], C4: [[], [], 1], C5: [[], [], 1], C6: [[], [], 1], C10: [[], [], 1], C11: [[], [], 1], C12: [[3], [3], 1] } },
  V5b: { name: '親が見つからない', run: (x) => answer(x, 'missing'), wait: 15_000, want: { C2: [[], [], 1], C4: [[], [], 1], C5: [[], [], 1], C6: [[], [], 1], C10: [[], [], 1], C11: [[], [], 1], C12: [[3], [3], 1] } },
  V6: { name: '届かない', run: (x) => answer(x, 'down'), wait: 2_100, want: { C2: [[2], [2], 0], C4: [[2], [2], 0], C5: [[2], [2], 0], C6: [[2], [2], 0], C10: [[2], [2], 0], C11: [[2], [2], 0], C12: [[2, 3], [2, 3], 0] } },
  V7: { name: '聞き直しても変わらない断り', run: (x) => answer(x, 'refused'), wait: 15_000, want: { C2: [[], [], 0], C4: [[], [], 0], C5: [[2], [2], 0], C6: [[], [], 0], C10: [[2], [2], 0], C11: [[2], [2], 0], C12: [[2, 3], [2, 3], 0] } },
  V8: {
    name: '会話を離れる', run: () => cleanup(), wait: 70_000,
    want: { C1: [[], [], 0], C2: [[], [], 0], C3: [[], [], 0], C4: [[], [], 0], C5: [[], [], 0], C6: [[], [], 0], C7: [[], [], 0], C8: [[], [], 0], C9: [[], [], 0], C10: [[], [], 0], C11: [[], [], 0], C12: [[], [], 0] },
  },
  V9: {
    name: '文がなくなってから、つなぎ直す', wait: 15_000,
    run: () => {
      draft(2, '')
      lineBack()
    },
    want: { C1: [[], [], 0], C2: [[], [], 0], C3: [[], [], 0], C4: [[], [], 0], C5: [[], [], 0], C6: [[], [2], 0], C7: [[], [], 0], C8: [[], [], 0], C9: [[], [], 0], C10: [[], [2], 0], C11: [[], [], 0], C12: [[3], [3], 0] },
  },
  V10: {
    name: '親が消えた知らせで、先に枠へ移る', wait: 2_100,
    run: async (x) => {
      x.w.deleteExt(2)
      push(noticeOf(x.w))
      await pass(95)
      await until(() => expect(frames()).toBe(1))
      if (x.reads.some((r) => !r.done)) await answer(x, 'here')
    },
    want: { C1: [[], [], 1], C2: [[], [], 1], C3: [[], [], 1], C4: [[], [], 1], C5: [[], [], 1], C6: [[], [], 1], C7: [[], [], 1], C8: [[], [], 1], C9: [[], [], 1], C10: [[], [], 1], C11: [[], [], 1], C12: [[3], [3], 1] },
  },
  V11: {
    name: '閉じたスレッドへの送信が、届かずに終わる', wait: 300,
    run: sendFailed,
    want: { C1: [[2], [2], 0], C2: [[2], [2], 0], C3: [[2], [2], 0], C4: [[2], [2], 0], C5: [[2], [2], 0], C6: [[2], [2], 0], C7: [[2], [2], 0], C8: [[2], [2], 0], C9: [[2], [2], 0], C10: [[2], [2], 0], C11: [[2], [2], 0], C12: [[2, 3], [2, 3], 0] },
  },
  V12: {
    name: 'サーバーの「取り直して」', run: () => push({ type: 'resync' }), wait: 300,
    want: { C1: [[], [], 0], C2: [[], [2], 0], C3: [[2], [2], 0], C4: [[], [2], 0], C5: [[2], [2], 0], C6: [[], [2], 0], C7: [[2], [2], 0], C8: [[2], [2], 0], C9: [[2], [2], 0], C10: [[], [2], 0], C11: [[2], [2], 0], C12: [[], [2], 0] },
  },
  V15: {
    name: '聞いている親のスレッドを開いて、閉じる', wait: 300,
    run: async () => {
      await openThread('本文2')
      fireEvent.click(closeButton())
      await until(() => expect(queryThreadColumn()).toBeNull())
    },
    want: { C1: [[2], [2], 0], C2: [[2], [2], 0], C3: [[2], [2], 0], C4: [[2], [2], 0], C5: [[2], [2], 0], C6: [[2], [2], 0], C7: [[2], [2], 0], C8: [[2], [2], 0], C9: [[2], [2], 0], C10: [[2], [2], 0], C11: [[2], [2], 0], C12: [[2, 3], [2, 3], 0] },
  },
  V13: {
    name: '会話ごと使えなくなった', wait: 70_000,
    run: async (x) => {
      x.w.deletedChannels.add(7)
      x.w.removeChannel(7)
      push({ type: 'channels', workspace_id: 3 })
      await pass(95)
      await flush(4)
    },
    want: { C1: [[], [], 0], C2: [[], [], 0], C3: [[], [], 0], C4: [[], [], 0], C5: [[2], [], 0], C6: [[], [], 0], C7: [[], [], 0], C8: [[], [], 0], C9: [[2], [], 0], C10: [[], [], 0], C11: [[2], [], 0], C12: [[], [], 0] },
  },
  V14: {
    name: '窓に戻った', run: () => act(() => void window.dispatchEvent(new Event('focus'))), wait: 300,
    want: { C1: [[], [], 0], C2: [[], [2], 0], C3: [[], [], 0], C4: [[], [2], 0], C5: [[2], [2], 0], C6: [[], [2], 0], C7: [[], [], 0], C8: [[], [], 0], C9: [[2], [2], 0], C10: [[], [2], 0], C11: [[2], [2], 0], C12: [[], [2], 0] },
  },
}

for (const [state, { name: stateName, two, enter }] of Object.entries(STATES)) {
  describe(stateName, () => {
    for (const [event, { name, run, wait, want }] of Object.entries(EVENTS)) {
      const after = want[state]
      if (after === undefined) continue
      it(`${name}/${state}/${event}`, async () => {
        const x = await world(two === true)
        await enter(x)
        const before = x.reads.length
        await run(x)
        await flush(3)
        await pass(wait)
        await flush(3)
        const live = x.reads.filter((r) => !r.signal.aborted && !r.done).map((r) => r.parent)
        expect([x.reads.slice(before).map((r) => r.parent), live, frames()]).toEqual(after)
        if (after[2] === 1) expect(readonlyBoxWith(TEXT)).toBeDefined()
        else if (event !== 'V9') expect(readMessageDraft(1, { conversationId: 7, parentId: 2 }).body).toBe(TEXT)
      })
    }
  })
}

describe('聞き直しの間隔', () => {
  it('文がなくなってからつなぎ直した時、黙っている読みが時間切れで終わったら、もう聞かない/P3', async () => {
    const x = await world(false)
    await EVENTS.V9.run(x)
    await pass(95)
    const at = x.reads.length
    await pass(70_000)
    expect(x.reads.length).toBe(at)
  })

  it('何回も届かずに間が延びたあとでも、別のスレッドを閉じたら今聞き、それも届かなければ 2 秒後に聞き直す/P2', async () => {
    const x = await world(false)
    await answer(x, 'down')
    await pass(2_100)
    await answer(x, 'down')
    await pass(4_100)
    await answer(x, 'down')
    await EVENTS.V1.run(x)
    await flush(3)
    expect(x.reads.filter((r) => !r.done).map((r) => r.parent)).toEqual([2, 4])
    await answer(x, 'here', 2)
    await answer(x, 'down', 4)
    const at = x.reads.length
    await pass(1_900)
    expect(x.reads.length).toBe(at)
    await pass(200)
    expect(x.reads.slice(at).map((r) => r.parent)).toEqual([4])
  })
})
