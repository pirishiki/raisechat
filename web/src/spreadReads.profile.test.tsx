import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setSpreadForTest } from './lib/spreadReader.ts'
import { connect, networkDown, push, settle } from './test/editWorld.tsx'
import { flush, holdClock, pass } from './test/heldClock.ts'
import { lastSocket } from './test/fakeWebSocket.ts'
import { json, renderApp } from './test/helpers.tsx'
import { T, makeProfileWorld, nameBox, profile, replaceStatus, section, statusBox, waitLoaded } from './test/profileWorld.tsx'

// 設定のプロフィールの読み直し（L-70。Q-582・Q-583・Q-585）。
// つなぎ直した合図（全員に同時に来る）はずらし、自分のプロフィールの知らせ（自分のタブだけに来る）は待たずに読む。

const GET_PROFILE = 'GET /api/me/profile'
const mine = { type: 'profile', user_id: 1 }

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

const reads = (s: ReturnType<typeof makeProfileWorld>) => s.w.count(/^GET \/api\/me\/profile$/)

async function openMe() {
  const s = makeProfileWorld()
  renderApp('/me')
  await waitLoaded()
  await connect()
  await settle()
  return { s, before: reads(s) }
}

// 読みの返事を、テストが 1 本ずつ決める。
function holdReads(s: ReturnType<typeof makeProfileWorld>) {
  const held: { answer: (res: Response) => void; fail: () => void }[] = []
  s.w.on(GET_PROFILE, () =>
    new Promise<Response>((resolve, reject) =>
      held.push({ answer: resolve, fail: () => reject(new TypeError('Failed to fetch')) }),
    ),
  )
  return held
}
const act0 = (fn: () => void) =>
  act(async () => {
    fn()
    await Promise.resolve()
  })

describe('設定のプロフィール', () => {
  it('つなぎ直した合図では、ずらす長さだけ待ってから 1 回読む', async () => {
    const { s, before } = await openMe()
    holdClock()
    setSpreadForTest((p) => (p === 'myProfile' ? 150 : 0))
    act(() => lastSocket().serverHello())
    await pass(149)
    expect(reads(s)).toBe(before)
    await pass(1)
    expect(reads(s)).toBe(before + 1)
  })

  it('自分のプロフィールの知らせでは、待たずに読む。待っていた読みは、その 1 回にまとめる', async () => {
    const { s, before } = await openMe()
    holdClock()
    setSpreadForTest((p) => (p === 'myProfile' ? 150 : 0))
    act(() => lastSocket().serverHello())
    push(mine)
    await flush()
    expect(reads(s)).toBe(before + 1)
    await pass(1000)
    expect(reads(s)).toBe(before + 1)
  })

  it('読んでいる途中の知らせでは、読みを並べず、終わってからもう 1 回だけ読む（Q-585）', async () => {
    const { s, before } = await openMe()
    const held = holdReads(s)
    push(mine)
    await waitFor(() => expect(held).toHaveLength(1))
    push(mine)
    push(mine)
    await settle()
    expect(held).toHaveLength(1)
    await act0(() => held[0].answer(json(200, profile(1, 'taro', '途中の値', { version: 2 }))))
    await waitFor(() => expect(held).toHaveLength(2))
    // 途中の答えも、画面に当てる。
    expect(nameBox()).toHaveValue('途中の値')
    await act0(() => held[1].answer(json(200, profile(1, 'taro', '最後の値', { version: 3 }))))
    await waitFor(() => expect(nameBox()).toHaveValue('最後の値'))
    await settle()
    expect(reads(s)).toBe(before + 2)
  })

  it('知らせが 2 回来て読みが失敗しても、聞き直しは 1 本だけ', async () => {
    const { s, before } = await openMe()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    s.w.on(GET_PROFILE, networkDown)
    push(mine)
    push(mine)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    const after = reads(s)
    expect(after - before).toBeLessThanOrEqual(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2200)
    })
    expect(reads(s) - after).toBeLessThanOrEqual(1)
  })

  it('離れたあとは、失敗の聞き直しをしない', async () => {
    const { s } = await openMe()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const held = holdReads(s)
    push(mine)
    await waitFor(() => expect(held).toHaveLength(1))
    cleanup()
    held[0].fail()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(held).toHaveLength(1)
  })

  it('読めなかった画面は、つなぎ直したら自分で読み直す。押すところだったボタンのフォーカスは見出しへ移す', async () => {
    const s = makeProfileWorld()
    let down = true
    s.w.on(GET_PROFILE, (_body, signal) => (down ? networkDown(_body, signal) : (undefined as unknown as Response)))
    renderApp('/me')
    const button = await within(await screen.findByRole('region', { name: 'プロフィール' })).findByRole('button', { name: T.RETRY })
    await connect()
    await settle()
    act(() => button.focus())
    down = false
    await connect()
    await waitFor(() => expect(nameBox()).toHaveValue('山田 太郎'))
    expect(screen.getByRole('heading', { name: 'プロフィール' })).toHaveFocus()
  })

  it('最初の読みの途中に知らせが来ても、先に出た画面で書き始めた欄は、もう 1 回の読みで消えない', async () => {
    const s = makeProfileWorld()
    const held = holdReads(s)
    renderApp('/me')
    await waitFor(() => expect(held).toHaveLength(1))
    await connect()
    push(mine)
    await act0(() => held[0].answer(json(200, profile(1, 'taro', '山田 太郎', { version: 1 }))))
    await waitFor(() => expect(held).toHaveLength(2))
    await waitLoaded()
    await replaceStatus(userEvent.setup(), '会議中')
    await act0(() => held[1].answer(json(200, profile(1, 'taro', '新しい名前', { status_text: '休み', version: 2 }))))
    await waitFor(() => expect(nameBox()).toHaveValue('新しい名前'))
    expect(statusBox()).toHaveValue('会議中')
    expect(section()).toBeInTheDocument()
  })
})
