import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { findBox } from './test/editWorld.tsx'
import { lastSocket } from './test/fakeWebSocket.ts'
import { holdClock, pass, until } from './test/heldClock.ts'
import { json, renderApp } from './test/helpers.tsx'
import { AROUND, CHANGED, LATEST_URL, POST_MSG, goTo, makeJumpWorld, notFound404, openAt, settleFor, setupJumpSuite, waitMainRow } from './test/jumpWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 途中を出している会話の列で、黙った取り直し・人が移したフォーカスが、つなぎ直しと重なる場面（L-89）。
// 名前の終わりは、場面の一覧の表のマス。
setupJumpSuite()
afterEach(() => void vi.useRealTimers())

it('読み込みを始める時に、黙った取り直しと待ちは全部やめる。読み込みは 1 回だけ/M1/E5', async () => {
  const { rereads, loads } = await retryWhileStuck(true)
  expect({ reread: rereads[0].aborted, loads: loads.map((s) => s.aborted) }).toEqual({ reread: true, loads: [false] })
  await pass(200)
  expect(loads.map((s) => s.aborted)).toEqual([false])
})

it('つなぎ直しの待ちの間に「もう一度試す」を押して読めたら、一覧は読み込み直さない/T6', async () => {
  const { w, rereads, before } = await retryWhileStuck(false)
  await until(() => expect(document.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(0))
  await pass(200)
  expect(rereads[0].aborted).toBe(true)
  expect(w.aroundCount()).toBe(before + 1)
  vi.useRealTimers()
  await waitMainRow(150)
})

it('捨てる待ちの間に送れて読み込みを始め直したら、始め直した読み込みは捨てない/M2/W1', async () => {
  const { loads } = await retryWhileStuck(true, true)
  // 送れたので、前の読み込みをやめて、最新を読み込み直す。
  await userEvent.type(await findBox(), 'やあ')
  lineBack()
  fireEvent.click(screen.getByRole('button', { name: '送信' }))
  await until(() => expect(loads.map((s) => s.aborted)).toEqual([true, false]))
  await pass(500)
  expect(loads.map((s) => s.aborted)).toEqual([true, false])
})

it('取り直しを 1 回捨てたあとでも、黙った読み込みは、次のつなぎ直しで捨てる/T13', async () => {
  const { rereads, loads } = await retryWhileStuck(true, true, true)
  expect(rereads.every((s) => s.aborted)).toBe(true)
  setSpreadForTest(() => 90)
  lineBack()
  await pass(200)
  expect(loads.map((s) => s.aborted)).toEqual([true, false])
})

it('途中を出している間にやめた取り直しの分（編集・新着）は、まわりの読み込みと「最新のメッセージへ」で出る/T21', async () => {
  const w = makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  await connect()
  // 取り直しは、最後まで返事をしない。中身がここから出ることはない。
  const rereads: AbortSignal[] = []
  w.when(CHANGED, held(rereads))
  const cursor = w.changedCount()
  w.base.editExt(150, '直した本文')
  w.addNewer(301, 301)
  push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 9999 })
  push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 301 })
  await settleFor(50)
  expect(w.changedCount()).toBeGreaterThan(cursor)
  expect(screen.queryByText('直した本文')).toBeNull()
  // 読めない画面になって、取り直しがやめられる。
  w.when(LATEST_URL, () => json(409, { code: 'user_changed', message: '人が変わっています' }), 1)
  await userEvent.click(screen.getByRole('button', { name: /最新のメッセージへ/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'もう一度試す' }))
  await waitMainRow(150)
  expect(rereads[0].aborted).toBe(true)
  expect(screen.getByText('直した本文')).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: /最新のメッセージへ/ }))
  await waitMainRow(301)
})

it('取り直しを 1 回捨てたあとの「読めなかった」の画面でも、つなぎ直したらすぐ読み込み直す/T18', async () => {
  const { loads } = await retryWhileStuck(true, true, true, false)
  setSpreadForTest(() => 90)
  lineBack()
  await pass(200)
  expect(loads.map((s) => s.aborted)).toEqual([false])
})

it('黙った取り直しを残して「見つかりません」になり、送れて始まった読み込みも黙ったら、次のつなぎ直しで捨てる/T19', async () => {
  const w = makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  await connect()
  // 送信の返事を止めておく。取り直しは黙り、つなぎ直しで 1 回捨てられて、また黙る。
  const post = w.hold(POST_MSG)
  await userEvent.type(await findBox(), 'やあ')
  await userEvent.click(screen.getByRole('button', { name: '送信' }))
  const rereads: AbortSignal[] = []
  w.when(CHANGED, held(rereads))
  push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
  await settleFor(50)
  act(() => lastSocket().serverClose(1006))
  act(() => { window.dispatchEvent(new Event('online')) })
  act(() => lastSocket().serverHello())
  await settleFor(50)
  expect(rereads.map((s) => s.aborted)).toEqual([true, false])
  // 押した読みと、一覧を読み直したあとの聞き直し（L-194。元の場所を読む）の両方を断る。
  w.when(LATEST_URL, notFound404, 1)
  w.when(AROUND, notFound404, 1)
  await userEvent.click(screen.getByRole('button', { name: /最新のメッセージへ/ }))
  await screen.findByText('この会話は見つかりません。')
  const loads: AbortSignal[] = []
  w.when(LATEST_URL, held(loads))
  act(() => post.open())
  await waitFor(() => expect(loads).toHaveLength(1))
  setSpreadForTest(() => 90)
  lineBack()
  await pass(200)
  expect(loads.map((s) => s.aborted)).toEqual([true, false])
})

it('会話を開いた時は、フォーカスのあった所を覚える（検索の欄から移ったら、移った先へ）/T16', async () => {
  makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7')
  const box = screen.getByRole('textbox', { name: 'メッセージを探す' })
  await userEvent.click(box)
  await goTo('/w/3/c/7?at=150')
  await waitMainRow(150)
  await waitFor(() => expect(box).not.toHaveFocus())
})

it('「もう一度試す」を押したあとに検索の欄へ戻って打っていたら、フォーカスを取り上げない/T16', async () => {
  const w = makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7')
  await connect()
  const box = screen.getByRole('textbox', { name: 'メッセージを探す' })
  // 1 回目の読み込みは、検索の欄から頼んで、届かない。
  await userEvent.click(box)
  w.when(AROUND, () => Promise.reject(new TypeError('Failed to fetch')), 1)
  await goTo('/w/3/c/7?at=150')
  const retry = await screen.findByRole('button', { name: 'もう一度試す' })
  const load = w.hold(AROUND)
  await userEvent.click(retry)
  await userEvent.click(box)
  await userEvent.type(box, 'かい')
  act(() => load.open())
  await waitMainRow(150)
  await settleFor(100)
  expect(box).toHaveFocus()
})

// 途中（150 番）を開き、読み込みを待つ間に、検索の欄へ移って打つ。
async function typeWhileLoading(first: (body: unknown, signal?: AbortSignal | null) => Promise<Response>, times = 1) {
  const w = makeJumpWorld({ count: 300 })
  w.when(AROUND, first, times)
  renderApp('/w/3/c/7?at=150')
  await waitFor(() => expect(w.aroundCount()).toBeGreaterThan(0))
  await connect()
  await settleFor(50)
  const box = screen.getByRole('textbox', { name: 'メッセージを探す' })
  await userEvent.click(box)
  await userEvent.type(box, 'かい')
  return { w, box }
}

it('検索の欄で打っている間に、つなぎ直しで読み込み直しても、フォーカスを取り上げない/T16', async () => {
  const loads: AbortSignal[] = []
  const { w, box } = await typeWhileLoading(held(loads))
  act(() => lastSocket().serverClose(1006))
  act(() => { window.dispatchEvent(new Event('online')) })
  act(() => lastSocket().serverHello())
  await waitMainRow(150)
  await settleFor(100)
  expect({ dropped: loads[0].aborted, loads: w.aroundCount() }).toEqual({ dropped: true, loads: 2 })
  expect(box).toHaveFocus()
})

it('検索の欄で打っている間に、届かなかった読み込みを自分から読み込み直しても、フォーカスを取り上げない/T17', async () => {
  let fail = () => {}
  const { w, box } = await typeWhileLoading(() => new Promise((_resolve, reject) => { fail = () => reject(new TypeError('Failed to fetch')) }))
  act(() => fail())
  await waitMainRow(150)
  await settleFor(100)
  expect(w.aroundCount()).toBe(2)
  expect(box).toHaveFocus()
})

it('検索の欄で打っている間に、窓へ戻った合図で読み込み直しても、フォーカスを取り上げない/T17', async () => {
  const down = () => Promise.reject(new TypeError('Failed to fetch'))
  const { w, box } = await typeWhileLoading(down, 2)
  // 途中に来た hello の分の読み直しも届かず、読めなかった画面で止まっている。
  await screen.findByRole('button', { name: 'もう一度試す' })
  expect(w.aroundCount()).toBe(2)
  act(() => { window.dispatchEvent(new Event('focus')) })
  await waitMainRow(150)
  await settleFor(100)
  expect(w.aroundCount()).toBe(3)
  expect(box).toHaveFocus()
})

// 返事をしない（やめられたら終わる）。渡された「やめる合図」を覚える。
const held = (list: AbortSignal[]) => (_body: unknown, signal?: AbortSignal | null) =>
  new Promise<Response>((_resolve, reject) => {
    if (!signal) throw new Error('やめる合図が渡っていない')
    list.push(signal)
    signal.addEventListener('abort', () => reject(new DOMException('やめた', 'AbortError')))
  })

// 線が切れて、つなぎ直す。ここから先は、時計を手で進める（混んだ PC で、操作の間に待ちが切れないように）。
function lineBack() {
  holdClock()
  act(() => lastSocket().serverClose(1006))
  act(() => { window.dispatchEvent(new Event('online')) })
  act(() => lastSocket().serverHello())
}

// 黙った取り直しを残したまま、エラーの画面になり、つなぎ直しの待ちの間に「もう一度試す」を押した所まで。
// retryFirst なら、つなぎ直す前に押した所まで。droppedOnce なら、その前に 1 回つなぎ直して、取り直しを 1 回捨てておく。
// press が false なら、「もう一度試す」は押さない。
async function retryWhileStuck(holdLoad: boolean, retryFirst = false, droppedOnce = false, press = true) {
  // 1. 途中（150 番）を出している間に、取り直しが黙る。
  const w = makeJumpWorld({ count: 300 })
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  await connect()
  const rereads: AbortSignal[] = []
  w.when(CHANGED, held(rereads))
  push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
  await settleFor(50)
  expect(rereads).toHaveLength(1)
  if (droppedOnce) {
    act(() => lastSocket().serverClose(1006))
    act(() => { window.dispatchEvent(new Event('online')) })
    act(() => lastSocket().serverHello())
    await settleFor(50)
    expect(rereads.map((s) => s.aborted)).toEqual([true, false])
  }
  // 2. 「最新のメッセージへ」が「人が変わっています」と断られて、エラーの画面になる。
  w.when(LATEST_URL, () => json(409, { code: 'user_changed', message: '人が変わっています' }), 1)
  await userEvent.click(screen.getByRole('button', { name: /最新のメッセージへ/ }))
  const retry = await screen.findByRole('button', { name: 'もう一度試す' })
  // 3. つなぎ直しの待ちの間に「もう一度試す」を押す。
  const loads: AbortSignal[] = []
  if (holdLoad) {
    w.when(LATEST_URL, held(loads))
    w.when(AROUND, held(loads))
  }
  // URL に ?at=150 が残っているので、150 番のまわりから読み直す。
  const before = w.aroundCount()
  if (retryFirst) {
    setSpreadForTest(() => 400)
  } else {
    setSpreadForTest(() => 95)
    lineBack()
  }
  if (press) {
    act(() => retry.click())
  }
  return { w, rereads, loads, before }
}
