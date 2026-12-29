import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { OUTBOX_EVENT } from './messages/outbox.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import { flush, holdClock, pass } from './test/heldClock.ts'
import {
  CHANGED, J, LATEST_URL, channelDeleted410, forbidden403, makeJumpWorld, notFound404, openAt, queryMainRow, setupJumpSuite, userChanged409, waitMainRow,
} from './test/jumpWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 「最新のメッセージへ」の読み（L-93）。途中（150 番のまわり）を出している列で、今いる状態と、起きた出来事の全マス。
// 名前の終わりは、場面の一覧（docs/matrix-direct-reads.md）の表のマス（状態/出来事）。
setupJumpSuite()
afterEach(() => void vi.useRealTimers())

type Answer = 'ok' | 'down' | 'gone' | 'refused' | 'changed'
type Read = { signal: AbortSignal; done: boolean; answer: (a: Answer) => void }
const BUTTON = '最新のメッセージへ'
const FAILED = '最新のメッセージを読み込めませんでした。'

// true なら、最新の読みにすぐ答える。
let latestAnswers = false
async function world() {
  latestAnswers = false
  const w = makeJumpWorld({ count: 200 })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  await connect()
  await act(async () => void (await new Promise((r) => setTimeout(r, 60))))
  const reads: Read[] = []
  // 最新の読みは、答えを決めるまで返さない。
  w.when(LATEST_URL, (_body, signal) =>
    latestAnswers ? undefined : new Promise<Response>((resolve, reject) => {
      if (!signal) throw new Error('やめる合図が渡っていない')
      signal.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
      const call = { method: 'GET', url: '/api/workspaces/3/conversations/7/messages', path: '/api/workspaces/3/conversations/7/messages', body: undefined }
      const read: Read = {
        signal,
        done: false,
        answer: (a) => {
          read.done = true
          if (a === 'down') reject(new TypeError('Failed to fetch'))
          else if (a === 'ok') void Promise.resolve(w.dispatchDefault(call)).then(resolve)
          else void Promise.resolve((a === 'gone' ? notFound404 : a === 'changed' ? userChanged409 : forbidden403)(undefined)).then((r) => resolve(r as Response))
        },
      }
      reads.push(read)
    }),
  )
  holdClock()
  setSpreadForTest(() => 90)
  return { w, reads }
}
type World = Awaited<ReturnType<typeof world>>

const press = () => fireEvent.click(screen.getByRole('button', { name: BUTTON }))
// 自分の送信が送れた（201 番）。
function sent({ w }: World) {
  if (w.topSeq() < 201) w.addNewer(201, 201)
  const message = {
    id: 201, seq: 201, userId: 1, body: 'やあ', displayName: '山田 太郎', loginId: 'taro', createdAt: '2026-12-09T01:00:00Z',
    deleted: false, editedAt: null, parentId: null, replyCount: 0, changeSeq: 0, reactions: [], attachments: [], mentions: [],
  }
  act(() => void window.dispatchEvent(new CustomEvent(OUTBOX_EVENT, {
    detail: { userId: 1, conversationId: 7, parentId: null, clientKey: 'k'.repeat(16), result: { kind: 'sent', message } },
  })))
}
function lineBack() {
  act(() => lastSocket().serverClose(1006))
  act(() => void window.dispatchEvent(new Event('online')))
  act(() => lastSocket().serverHello())
}
async function answer(x: World, a: Answer) {
  act(() => x.reads.at(-1)?.answer(a))
  await flush(3)
}

const STATES: Record<string, { name: string; enter: (x: World) => unknown }> = {
  N1: { name: '途中を出しているだけ', enter: () => {} },
  N2: { name: '自動で読んでいる', enter: sent },
  N3: { name: '押して読んでいる', enter: press },
  N4: { name: '押して読んでいる間に、送れた', enter: (x) => { press(); sent(x) } },
  N5: { name: '押して、読めなかった', enter: async (x) => { press(); await flush(2); await answer(x, 'down') } },
  N6: { name: '読めなくて、聞き直しを待っている', enter: async (x) => { sent(x); await flush(2); await answer(x, 'down') } },
  N7: { name: '読めなくて、つなぎ直しでずらして待っている', enter: async (x) => { sent(x); await flush(2); await answer(x, 'down'); lineBack() } },
  N8: { name: '自動で読んで、聞き直しても変わらない断りで止まった', enter: async (x) => { sent(x); await flush(2); await answer(x, 'refused') } },
  N9: { name: '自動で読んでいて、捨てる待ちがある', enter: async (x) => { sent(x); await flush(2); lineBack() } },
  N10: { name: '捨てて読み直した読みの途中', enter: async (x) => { sent(x); await flush(2); lineBack(); await pass(95) } },
  N11: { name: '押して読んでいて、「もう 1 回」の印がある', enter: async () => { press(); await flush(2); push({ type: 'resync' }) } },
  N12: { name: '押して読んでいて、捨てる待ちがある', enter: async () => { press(); await flush(2); lineBack() } },
  N13: { name: '押した読みを捨てて、読み直した途中', enter: async () => { press(); await flush(2); lineBack(); await pass(95) } },
  N14: { name: '捨てて読み直した途中に、もう一度つなぎ直した', enter: async (x) => { sent(x); await flush(2); lineBack(); await pass(95); lineBack() } },
  N15: { name: '自動で読んでいて、「もう 1 回」の印だけがある', enter: async (x) => { sent(x); await flush(2); push({ type: 'resync' }) } },
  N16: { name: '押して読んでいる間に送れて、捨てる待ちがある', enter: async (x) => { press(); sent(x); await flush(2); lineBack() } },
  N17: { name: '押して読んでいる間に送れて、捨てて読み直した途中', enter: async (x) => { press(); sent(x); await flush(2); lineBack(); await pass(95) } },
  N18: { name: '押して読んでいる間に送れて、捨てて読み直した途中に、もう一度つなぎ直した', enter: async (x) => { press(); sent(x); await flush(2); lineBack(); await pass(95); lineBack() } },
}

// 見た目：gone は、ボタンがない（最新が出た・画面が替わった）。
function look(): 'idle' | 'loading' | 'error' | 'gone' {
  const button = screen.queryByRole('button', { name: BUTTON })
  if (button === null) return 'gone'
  if (button.getAttribute('aria-disabled') === 'true') return 'loading'
  return screen.queryByText(FAILED) === null ? 'idle' : 'error'
}
// 出来事のあとの、増えた読みの数・生きている読みの数・見た目。
type After = [more: number, live: number, look: ReturnType<typeof look>]
type Event = { name: string; run: (x: World) => unknown; wait: number; want: Partial<Record<string, After>>; also?: (state: string) => unknown }

const EVENTS: Record<string, Event> = {
  O1: {
    name: '押す', run: press, wait: 300,
    want: { N1: [1, 1, 'loading'], N2: [0, 1, 'loading'], N3: [0, 1, 'loading'], N4: [0, 1, 'loading'], N5: [1, 1, 'loading'], N6: [1, 1, 'loading'], N7: [1, 1, 'loading'], N8: [1, 1, 'loading'], N9: [1, 1, 'loading'], N10: [0, 1, 'loading'], N11: [0, 1, 'loading'], N12: [1, 1, 'loading'], N13: [0, 1, 'loading'], N14: [0, 1, 'loading'], N15: [0, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 1, 'loading'], N18: [0, 1, 'loading'] },
  },
  O2: {
    name: '送れた', run: sent, wait: 300,
    want: { N1: [1, 1, 'loading'], N2: [0, 1, 'loading'], N3: [0, 1, 'loading'], N4: [0, 1, 'loading'], N5: [1, 1, 'loading'], N6: [1, 1, 'loading'], N7: [1, 1, 'loading'], N8: [1, 1, 'loading'], N9: [1, 1, 'loading'], N10: [0, 1, 'loading'], N11: [0, 1, 'loading'], N12: [1, 1, 'loading'], N13: [0, 1, 'loading'], N14: [0, 1, 'loading'], N15: [0, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 1, 'loading'], N18: [0, 1, 'loading'] },
  },
  O3: {
    name: 'つなぎ直した', run: lineBack, wait: 300,
    want: { N1: [0, 0, 'idle'], N2: [1, 1, 'loading'], N3: [1, 1, 'loading'], N4: [1, 1, 'loading'], N5: [0, 0, 'error'], N6: [1, 1, 'loading'], N7: [1, 1, 'loading'], N8: [1, 1, 'loading'], N9: [1, 1, 'loading'], N10: [0, 1, 'loading'], N11: [1, 1, 'loading'], N12: [1, 1, 'loading'], N13: [0, 1, 'loading'], N14: [0, 1, 'loading'], N15: [1, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 1, 'loading'], N18: [0, 1, 'loading'] },
  },
  O4: {
    name: 'サーバーの「取り直して」', run: () => push({ type: 'resync' }), wait: 300,
    want: { N1: [0, 0, 'idle'], N2: [0, 1, 'loading'], N3: [0, 1, 'loading'], N4: [0, 1, 'loading'], N5: [0, 0, 'error'], N6: [1, 1, 'loading'], N7: [1, 1, 'loading'], N8: [1, 1, 'loading'], N9: [1, 1, 'loading'], N10: [0, 1, 'loading'], N11: [0, 1, 'loading'], N12: [1, 1, 'loading'], N13: [0, 1, 'loading'], N14: [0, 1, 'loading'], N15: [0, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 1, 'loading'], N18: [0, 1, 'loading'] },
  },
  O5: {
    name: '読めた', run: (x) => answer(x, 'ok'), wait: 70_000,
    want: { N2: [0, 0, 'gone'], N3: [0, 0, 'gone'], N4: [0, 0, 'gone'], N9: [0, 0, 'gone'], N10: [0, 0, 'gone'], N11: [0, 0, 'gone'], N12: [0, 0, 'gone'], N13: [0, 0, 'gone'], N14: [0, 0, 'gone'], N15: [0, 0, 'gone'], N16: [0, 0, 'gone'], N17: [0, 0, 'gone'], N18: [0, 0, 'gone'] },
    also: (state) => {
      expect(queryMainRow(200)).not.toBeNull()
      if (!['N3', 'N11', 'N12', 'N13'].includes(state)) expect(queryMainRow(201)).not.toBeNull()
    },
  },
  O6: {
    name: '届かない', run: (x) => answer(x, 'down'), wait: 2_100,
    want: { N2: [1, 1, 'loading'], N3: [0, 0, 'error'], N4: [1, 1, 'loading'], N9: [1, 1, 'loading'], N10: [1, 1, 'loading'], N11: [0, 0, 'error'], N12: [0, 0, 'error'], N13: [0, 0, 'error'], N14: [1, 1, 'loading'], N15: [1, 1, 'loading'], N16: [1, 1, 'loading'], N17: [1, 1, 'loading'], N18: [1, 1, 'loading'] },
  },
  O7: {
    // 会話が見つからない。一覧にはまだあるので、1 回だけ聞き直して戻る（L-194）。送れた分があれば最新を、なければ元の場所を出す。
    name: '画面が替わる断り', wait: 70_000,
    run: async (x) => {
      latestAnswers = true
      await answer(x, 'gone')
    },
    also: (state) => {
      const own = !['N3', 'N11', 'N12', 'N13'].includes(state)
      expect([queryMainRow(201) !== null, queryMainRow(150) !== null]).toEqual([own, !own])
    },
    want: { N2: [0, 0, 'gone'], N3: [0, 0, 'idle'], N4: [0, 0, 'gone'], N9: [0, 0, 'gone'], N10: [0, 0, 'gone'], N11: [0, 0, 'idle'], N12: [0, 0, 'idle'], N13: [0, 0, 'idle'], N14: [0, 0, 'gone'], N15: [0, 0, 'gone'], N16: [0, 0, 'gone'], N17: [0, 0, 'gone'], N18: [0, 0, 'gone'] },
  },
  O8: {
    name: '聞き直しても変わらない断り', run: (x) => answer(x, 'refused'), wait: 15_000,
    want: { N2: [0, 0, 'error'], N3: [0, 0, 'error'], N4: [0, 0, 'error'], N9: [1, 1, 'loading'], N10: [0, 0, 'error'], N11: [0, 0, 'error'], N12: [0, 0, 'error'], N13: [0, 0, 'error'], N14: [1, 1, 'loading'], N15: [1, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 0, 'error'], N18: [1, 1, 'loading'] },
  },
  O9: {
    name: '読み足しで、最新まで出た', wait: 70_000,
    run: async () => {
      fireEvent.click(screen.getByRole('button', { name: J.NEWER }))
      await flush(5)
    },
    want: { N1: [0, 0, 'gone'], N5: [0, 0, 'gone'], N6: [0, 0, 'gone'], N7: [0, 0, 'gone'], N8: [0, 0, 'gone'] },
    also: (state) => {
      if (state !== 'N1' && state !== 'N5') expect(queryMainRow(201)).not.toBeNull()
    },
  },
  O10: { name: '待ちが切れた', run: () => {}, wait: 2_100, want: { N6: [1, 1, 'loading'], N7: [1, 1, 'loading'], N9: [1, 1, 'loading'], N12: [1, 1, 'loading'], N16: [1, 1, 'loading'] } },
  O11: {
    name: '会話を離れる', run: () => cleanup(), wait: 70_000,
    want: { N1: [0, 0, 'gone'], N2: [0, 0, 'gone'], N3: [0, 0, 'gone'], N4: [0, 0, 'gone'], N5: [0, 0, 'gone'], N6: [0, 0, 'gone'], N7: [0, 0, 'gone'], N8: [0, 0, 'gone'], N9: [0, 0, 'gone'], N10: [0, 0, 'gone'], N11: [0, 0, 'gone'], N12: [0, 0, 'gone'], N13: [0, 0, 'gone'], N14: [0, 0, 'gone'], N15: [0, 0, 'gone'], N16: [0, 0, 'gone'], N17: [0, 0, 'gone'], N18: [0, 0, 'gone'] },
  },
  O12: {
    name: 'ほかの読みで、出す一覧がなくなった', wait: 70_000,
    run: async ({ w }) => {
      w.when(CHANGED, channelDeleted410)
      push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 9999 })
      await pass(95)
      await flush(3)
    },
    want: { N1: [0, 0, 'gone'], N2: [0, 0, 'gone'], N3: [0, 0, 'gone'], N4: [0, 0, 'gone'], N5: [0, 0, 'gone'], N6: [0, 0, 'gone'], N7: [0, 0, 'gone'], N8: [0, 0, 'gone'], N9: [0, 0, 'gone'], N10: [0, 0, 'gone'], N11: [0, 0, 'gone'], N12: [0, 0, 'gone'], N13: [0, 0, 'gone'], N14: [0, 0, 'gone'], N15: [0, 0, 'gone'], N16: [0, 0, 'gone'], N17: [0, 0, 'gone'], N18: [0, 0, 'gone'] },
  },
  O14: {
    name: 'ログイン切れ・人が替わった断り。すぐに「もう一度試す」', wait: 300,
    run: async (x) => {
      // ずらす長さ 0：断りの返事と同じ瞬間に、「もう 1 回」の読みが動く。
      setSpreadForTest(() => 0)
      await answer(x, 'changed')
    },
    want: { N2: [0, 0, 'gone'], N3: [0, 0, 'gone'], N4: [0, 0, 'gone'], N9: [0, 0, 'gone'], N10: [0, 0, 'gone'], N11: [0, 0, 'gone'], N12: [0, 0, 'gone'], N13: [0, 0, 'gone'], N14: [0, 0, 'gone'], N15: [0, 0, 'gone'], N16: [0, 0, 'gone'], N17: [0, 0, 'gone'], N18: [0, 0, 'gone'] },
    also: async (state) => {
      latestAnswers = true
      fireEvent.click(screen.getByRole('button', { name: 'もう一度試す' }))
      await flush(5)
      // 送れた分があれば最新を、なければ元の場所を出す。
      const own = !['N3', 'N11', 'N12', 'N13'].includes(state)
      expect([queryMainRow(201) !== null, queryMainRow(150) !== null]).toEqual([own, !own])
    },
  },
  O13: {
    name: '窓に戻った', run: () => act(() => void window.dispatchEvent(new Event('focus'))), wait: 300,
    want: { N1: [0, 0, 'idle'], N2: [0, 1, 'loading'], N3: [0, 1, 'loading'], N4: [0, 1, 'loading'], N5: [0, 0, 'error'], N6: [0, 0, 'error'], N7: [1, 1, 'loading'], N8: [0, 0, 'error'], N9: [1, 1, 'loading'], N10: [0, 1, 'loading'], N11: [0, 1, 'loading'], N12: [1, 1, 'loading'], N13: [0, 1, 'loading'], N14: [0, 1, 'loading'], N15: [0, 1, 'loading'], N16: [1, 1, 'loading'], N17: [0, 1, 'loading'], N18: [0, 1, 'loading'] },
  },
}

for (const [state, { name: stateName, enter }] of Object.entries(STATES)) {
  describe(stateName, () => {
    for (const [event, { name, run, wait, want, also }] of Object.entries(EVENTS)) {
      const after = want[state]
      if (after === undefined) continue
      it(`${name}/${state}/${event}`, async () => {
        const x = await world()
        await enter(x)
        await flush(3)
        const before = x.reads.length
        await run(x)
        await flush(3)
        await pass(wait)
        await flush(3)
        expect([x.reads.length - before, x.reads.filter((r) => !r.signal.aborted && !r.done).length, look()]).toEqual(after)
        await also?.(state)
      })
    }
  })
}
