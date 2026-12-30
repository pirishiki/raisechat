import { waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { freezeWhen } from './test/frozenOpen.ts'
import { advance, installWatch, jiro, makeWorld, mk, openApp, removeWatch } from './test/unreadWorld.tsx'
import { UNREAD_RETRY_STEPS_MS } from './unread/context.ts'

// 場面の一覧（docs/matrix-false-success.md）の S8。ほかのマスは falseSuccess.matrix.test.tsx。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
})

afterEach(() => {
  removeWatch()
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

it('既読に HTML の 200 が続く → 送れたことにせず、2・4・8・16・30・30・30 秒と間を空けて送り直す /S8', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const w = makeWorld({ msgs: { 7: [mk(1, jiro)] } })
  w.readHandler = () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
  // 1 回目の既読を送り、送り直しのタイマーが置かれた所で時計を止める（待ちの長さを 1 ミリ秒まで見るため）。
  const clock = await freezeWhen(
    async () => {
      await openApp()
      await waitFor(() => expect(w.reads()).toHaveLength(1))
    },
    { timer: UNREAD_RETRY_STEPS_MS[0], site: 'UnreadProvider.tsx' },
  )
  let sent = 1
  let left = clock.left(UNREAD_RETRY_STEPS_MS[0])
  for (const next of [4000, 8000, 16000, 30000, 30000, 30000]) {
    // 1 ミリ秒手前ではまだ送らず、ちょうどで 1 回だけ送る。
    await advance(left - 1)
    expect(w.reads()).toHaveLength(sent)
    await advance(1)
    sent += 1
    expect(w.reads()).toHaveLength(sent)
    left = next
  }
  clock.resume()
})
