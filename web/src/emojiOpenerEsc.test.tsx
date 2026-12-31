import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connect, startEdit } from './test/editWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import { installReactions } from './test/reactionWorld.tsx'
import { findMainRowWith, findReplyBox, mainItems, makeThreadWorld, openThread, queryThreadColumn, trange } from './test/threadWorld.tsx'

// 絵文字の窓を開いたボタンにフォーカスがある時の Esc（L-221）：窓だけを閉じ、後ろのスレッドや編集の欄は残す。

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})
afterEach(() => {
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

const dialog = () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' })

async function open(strict = false) {
  const user = userEvent.setup()
  installReactions(makeThreadWorld({ messages: trange(1, 3) }))
  renderApp('/w/3/c/7', { strict })
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await connect()
  return user
}

// 欄の「絵文字を入れる」で窓を開き、開いたボタンをもう一度押し下げる（フォーカスがボタンに来る）。
async function openPicker(user: ReturnType<typeof userEvent.setup>, around: HTMLElement) {
  const button = within(around).getByRole('button', { name: '絵文字を入れる' })
  await user.click(button)
  await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus())
  act(() => button.focus())
  expect(dialog()).not.toBeNull()
  return button
}

describe('開いたボタンの Esc は、窓だけを閉じる', () => {
  it('返信の欄：スレッドは開いたまま、フォーカスは返信の欄へ。押し続けの続きが来ても閉じない', async () => {
    const user = await open()
    await openThread(user, await findMainRowWith('本文2'))
    const box = await findReplyBox()
    const button = await openPicker(user, box.closest('form') as HTMLElement)
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(dialog()).toBeNull()
    await waitFor(() => expect(box).toHaveFocus())
    expect(queryThreadColumn()).not.toBeNull()
    // キーを押したままの間、同じ Esc が、いまフォーカスのある所へ続けて届く。
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(document.activeElement as Element, { key: 'Escape', repeat: true })
    }
    expect(queryThreadColumn()).not.toBeNull()
    expect(box).toHaveFocus()
  })

  it('編集の欄：欄と書いた文が残り、フォーカスは編集の欄へ', async () => {
    const user = await open()
    const box = await startEdit(user, await findMainRowWith('本文2'))
    fireEvent.change(box, { target: { value: '本文2なおし' } })
    const button = await openPicker(user, box.closest('.msg-edit') as HTMLElement)
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(dialog()).toBeNull()
    await waitFor(() => expect(box).toHaveFocus())
    expect(box).toBeInTheDocument()
    expect(box).toHaveValue('本文2なおし')
  })
})

describe('開発用の StrictMode', () => {
  it('開いた瞬間に閉じず、フォーカスは探す欄にある', async () => {
    const user = await open(true)
    const compose = screen.getByRole('textbox', { name: 'メッセージ' })
    await user.click(within(compose.closest('form') as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
    await screen.findByRole('radiogroup', { name: '肌の色' })
    expect(dialog()).not.toBeNull()
    expect(screen.getByLabelText('絵文字を探す')).toHaveFocus()
  })
})
