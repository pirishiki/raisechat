import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EmojiPicker } from './emoji/EmojiPicker.tsx'
import { connect, startEdit, type User } from './test/editWorld.tsx'
import { pending, renderApp } from './test/helpers.tsx'
import { installReactions } from './test/reactionWorld.tsx'
import { mainItems, mainRowWith, makeThreadWorld, trange } from './test/threadWorld.tsx'

// 絵文字（L-27）の PR 前のレビューで見つけたもの：開き直した欄に入れる場所・開発用の StrictMode・確かめ直しの間の覚え。

const users = vi.hoisted(() => ({ seen: [] as (number | null)[] }))
vi.mock('./lib/emojiMemory.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/emojiMemory.ts')>()
  return {
    ...real,
    setEmojiUser: (id: number | null) => {
      users.seen.push(id)
      real.setEmojiUser(id)
    },
  }
})

beforeEach(() => {
  users.seen = []
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})
afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

async function pick(user: User, glyph: string) {
  const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  await within(dialog).findByRole('group', { name: 'スマイリーと感情' }, { timeout: 10000 })
  await user.click(Array.from(dialog.querySelectorAll<HTMLElement>('button')).find((b) => b.textContent === glyph) as HTMLElement)
}

async function open(opts: { strict?: boolean } = {}) {
  const w = makeThreadWorld({ messages: trange(1, 3) })
  installReactions(w)
  const view = renderApp('/w/3/c/7', opts)
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return { w, view }
}
const compose = () => screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement
const composeButton = () => within(compose().closest('form') as HTMLElement).getByRole('button', { name: '絵文字を入れる' })

// 開き直した欄を、本物のブラウザと同じ「カーソルは先頭」にする（jsdom は末尾にする）。
const atHead = (box: HTMLTextAreaElement) => act(() => box.setSelectionRange(0, 0))

describe('文の入った欄が開き直ったあと、欄に触らずに絵文字を入れる：文の最後に入る', () => {
  it('入力欄の書きかけ・編集の途中の文', async () => {
    const user = userEvent.setup()
    const first = await open()
    await connect()
    fireEvent.change(compose(), { target: { value: 'したがき' } })
    const box = (await startEdit(user, mainRowWith('本文2'))) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '本文2なおし' } })
    first.view.unmount()

    await open()
    const again = (await screen.findByRole('textbox', { name: 'メッセージを編集' })) as HTMLTextAreaElement
    expect(again).toHaveValue('本文2なおし')
    expect(again).not.toHaveFocus()
    atHead(again)
    atHead(compose())
    await user.click(within(again.closest('.msg-edit') as HTMLElement).getByRole('button', { name: '絵文字を入れる' }))
    await pick(user, '😀')
    expect(again).toHaveValue('本文2なおし😀')
    await user.click(composeButton())
    await pick(user, '😀')
    expect(compose()).toHaveValue('したがき😀')
    // 使ったあとは、置いたカーソルの位置に入る（先頭でも）。
    atHead(compose())
    await user.click(composeButton())
    await pick(user, '🎉')
    expect(compose()).toHaveValue('🎉したがき😀')
  })
})

describe('開発用の StrictMode（外す → 同じものを付け直す）', () => {
  it('窓は「消えた」と知らせても、付け直したらすぐ取り消す。本当に消えたときは、取り消さない', async () => {
    const anchor = document.createElement('button')
    document.body.append(anchor)
    const vanish = vi.fn()
    const tree = (shown: boolean) => (
      <StrictMode>
        <MemoryRouter>{shown && <EmojiPicker userId={1} anchor={anchor} onPick={() => {}} onClose={() => {}} onVanish={vanish} />}</MemoryRouter>
      </StrictMode>
    )
    const view = render(tree(true))
    await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus())
    const told = vanish.mock.calls.map((c) => c[0] as boolean)
    expect(told.filter((g) => g).length).toBe(told.filter((g) => !g).length)
    expect(told.at(-1)).not.toBe(true)
    view.rerender(tree(false))
    expect(vanish).toHaveBeenLastCalledWith(true)
    anchor.remove()
  })

  it('入力欄の窓を開いたあと、フォーカスがどこにもない間に書き直しがあっても、入力欄へ取り上げない', async () => {
    const user = userEvent.setup()
    await open({ strict: true })
    await user.click(composeButton())
    await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus())
    // フォーカスが移る途中（focusout と focusin の間）は、どこにもない。その間に書き直しが起きる。
    act(() => composeButton().focus())
    act(() => {
      composeButton().blur()
      window.dispatchEvent(new Event('resize'))
    })
    fireEvent.change(screen.getByLabelText('絵文字を探す'), { target: { value: 'x' } })
    fireEvent.change(compose(), { target: { value: 'あ' } })
    expect(compose()).not.toHaveFocus()
  })
})

describe('つなぎ：欄を押して入ったとき・リアクションの窓', () => {
  it('開き直した欄の先頭を押してから絵文字を入れる：押した所（先頭）に入る', async () => {
    const user = userEvent.setup()
    const first = await open()
    fireEvent.change(compose(), { target: { value: 'したがき' } })
    first.view.unmount()
    await open()
    const box = compose()
    act(() => box.blur())
    // ブラウザの順番（Firefox）：押した場所へカーソルを置く → フォーカスが入る。
    fireEvent.mouseDown(box)
    atHead(box)
    act(() => box.focus())
    fireEvent.mouseUp(box)
    await user.click(composeButton())
    await pick(user, '😀')
    expect(box).toHaveValue('😀したがき')
  })

  it('StrictMode：リアクションの窓を開いたあと、フォーカスがどこにもない間に書き直しがあっても、メッセージの枠へ取り上げない', async () => {
    const user = userEvent.setup()
    await open({ strict: true })
    await user.click(within(mainRowWith('本文2')).getByRole('button', { name: 'リアクションを付ける' }))
    const search = await screen.findByLabelText('絵文字を探す')
    await waitFor(() => expect(search).toHaveFocus())
    act(() => search.blur())
    // 列を書き直す（入力欄に打つ）。
    fireEvent.change(compose(), { target: { value: 'あ' } })
    expect(document.body).toHaveFocus()
  })
})

describe('人が替わったことを絵文字の覚えに伝える合図（AuthProvider）', () => {
  it('ログインを確かめている間は、だれもいないとは言わない。答えが来てから人を伝える', async () => {
    const w = makeThreadWorld({ messages: trange(1, 3) })
    const me = pending()
    w.on('GET /api/me', me.handler)
    renderApp('/w/3/c/7')
    await act(async () => {})
    expect(users.seen).toEqual([])
  })
})
