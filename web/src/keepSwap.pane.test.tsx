import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderApp } from './test/helpers.tsx'
import { createFakeFrame, installFakeLayout, setAutoFrame } from './test/fakeFrame.ts'
import { fireResize, installFakeResizeObserver } from './test/fakeResizeObserver.ts'
import { makeJumpWorld, settleFor, waitMainRow } from './test/jumpWorld.tsx'
import { gate } from './test/threadWorld.tsx'
import { installWatch, removeWatch } from './test/unreadWorld.tsx'

// 本物の画面（MessagePane）で、薄い行と本物の行に同じ合言葉の目印が付き、読んでいる文が動かないこと（L-116 の①）。
// しくみだけの表のテストは messages/keepSwap.test.ts。

// 0 件の会話でも同じように引けるよう、名前ではなく class で引く。
const listBox = () => document.querySelector('.ws-messages') as HTMLElement

let undo: (() => void)[] = []
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
  const layout = installFakeLayout()
  setAutoFrame({ clientHeight: 40 })
  undo = [installFakeResizeObserver(), layout]
})
afterEach(() => {
  undo.forEach((f) => f())
  removeWatch()
  localStorage.clear()
  sessionStorage.clear()
})

describe('送った文を読んでいる間に、送れた返事が来る', () => {
  it.each([
    ['N10', 60, '薄い行の合言葉と本物の行の合言葉が同じで、文の始まりが動かない'],
    // 上に行がないと、薄い行だけが先に消えた描き直しがはさまった時に、中身が枠より低くなって一番下へ寄せられる。
    ['N24', 0, '上に行のない会話でも、薄い行と本物の行が同じ描き直しで入れかわり、動かない'],
  ])('境目/%s', async (_name, count, _what) => {
    const w = makeJumpWorld({ count })
    const hold = gate()
    w.base.on('POST /api/workspaces/3/conversations/7/messages', hold.handler)
    const user = userEvent.setup()
    renderApp('/w/3/c/7')
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitFor(() => expect(document.querySelector('.ws-messages')).not.toBeNull())
    if (count > 0) {
      await waitMainRow(count)
    }
    const f = createFakeFrame({ adopt: listBox() })
    fireResize()
    await user.type(box, 'いま送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const pending = listBox().querySelector('.msg-pending') as HTMLElement
    const key = pending.getAttribute('data-client-key')
    expect(key).toMatch(/\S/)
    const body = pending.querySelector('.msg-body') as HTMLElement
    fireEvent.wheel(f.frame, { deltaY: -10 })
    f.userScrollTo(f.fromBottom() - f.topOf(body) - 5)
    f.flushScroll()
    await settleFor(500)
    const before = f.topOf(body)
    expect(before).toBeCloseTo(-5, 0)
    hold.open()
    await waitFor(() => expect(listBox().querySelector('.msg-pending')).toBeNull())
    const real = listBox().querySelector(`[data-msg-id][data-client-key="${key}"]`) as HTMLElement
    f.flushScroll()
    await settleFor(500)
    expect(f.topOf(real.querySelector('.msg-body') as HTMLElement)).toBeCloseTo(before, 0)
  })
})
