import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation } from './test/helpers.tsx'
import { begin, openWsList, wsItem } from './test/mobileWorld.tsx'

// ワークスペースの切り替えの一覧（4.3）：押した時のフォーカスの置き場と、Esc で閉じること（L-221）。

const button = () => screen.getByRole('button', { name: /（ワークスペースを切り替える）/ })
const isOpen = () => wsItem('ワークスペースを作る') !== null

describe('ワークスペースの一覧の押しとフォーカス', () => {
  it('閉じている時に名前のボタンを押す：フォーカスはボタンに置かれ、Esc で閉じる', async () => {
    const s = begin('/w/3')
    await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ })
    const focus = vi.spyOn(button(), 'focus')
    expect(fireEvent.mouseDown(button(), { button: 0 })).toBe(false)
    expect(focus.mock.calls).toEqual([[{ preventScroll: true, focusVisible: false }]])
    fireEvent.mouseUp(button())
    fireEvent.click(button())
    expect(isOpen()).toBe(true)
    expect(button()).toHaveFocus()
    await s.user.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
    expect(button()).toHaveFocus()
  })

  it('一覧の余白を押す：開いたままで、Esc で閉じて名前のボタンへ戻る', async () => {
    const s = begin('/w/3')
    await openWsList(s)
    const box = document.getElementById(button().getAttribute('aria-controls') ?? '') as HTMLElement
    await s.user.click(box)
    expect(isOpen()).toBe(true)
    expect(box).toHaveFocus()
    await s.user.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
    expect(button()).toHaveFocus()
  })

  it('ほかのワークスペースの行を押す：移って、一覧は閉じる', async () => {
    const s = begin('/w/3')
    await openWsList(s)
    await s.user.click(screen.getByRole('link', { name: /デザイン/ }))
    await waitFor(() => expect(currentLocation()).toBe('/w/4'))
    await waitFor(() => expect(isOpen()).toBe(false))
  })

  it('名前のボタンの右の押し：ブラウザーの動きを止めず、フォーカスを置き直さない', async () => {
    const s = begin('/w/3')
    await openWsList(s)
    const focus = vi.spyOn(button(), 'focus')
    expect(fireEvent.mouseDown(button(), { button: 2 })).toBe(true)
    expect(focus).not.toHaveBeenCalled()
  })
})
