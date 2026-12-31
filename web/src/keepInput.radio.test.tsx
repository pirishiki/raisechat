import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeWorld, mk } from './test/editWorld.tsx'
import { renderApp } from './test/helpers.tsx'
import { interruptClick } from './test/interrupt.ts'

// ラジオ（チャンネルの種類・絵文字の肌の色）の選びを、描き直しで戻さない（L-128）。
// 割りこみは test/interrupt.ts のまね：押し（click）を React が受け取る前に、React が持っている選びを書き戻す。

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

const settle = (ms = 30) => act(async () => void (await new Promise((r) => setTimeout(r, ms))))

async function openSettings() {
  makeWorld({ isOwner: true })
  renderApp('/w/3/settings')
  await screen.findByRole('heading', { name: '開発チーム の設定' })
}
const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement

async function openPicker() {
  makeWorld({ messages: [mk(1)] })
  renderApp('/w/3/c/7')
  fireEvent.click(await screen.findByRole('button', { name: '絵文字を入れる' }))
  await waitFor(() => expect(document.querySelectorAll('[aria-label="肌の色"] input').length).toBe(6))
  return [...document.querySelectorAll<HTMLInputElement>('[aria-label="肌の色"] input')]
}
const checkedTone = (tones: HTMLInputElement[]) => tones.findIndex((t) => t.checked)

describe('ラジオ：描き直しが押しに重なっても、選びが残る', () => {
  it('チャンネルの種類：押しの途中の描き直しで、プライベートが戻らない /W1/K3', async () => {
    await openSettings()
    const cut = interruptClick(() => window.dispatchEvent(new Event('focus')))
    fireEvent.click(radio(/^プライベート/))
    cut.stop()
    await settle()
    expect(cut.count()).toBe(1)
    expect(radio(/^プライベート/).checked).toBe(true)
    expect(radio(/^パブリック/).checked).toBe(false)
  })

  it('肌の色：コピーの知らせを消す描き直しが押しに重なっても、押した色が残る /W5/K3', async () => {
    const tones = await openPicker()
    const cut = interruptClick()
    // 交互に押す（戻る形は、2 回に 1 回しか目に見えないため）。
    for (const i of [3, 1, 4, 2, 5, 0]) {
      fireEvent.click(tones[i]!)
      await settle(5)
      expect(checkedTone(tones)).toBe(i)
    }
    cut.stop()
    expect(cut.count()).toBe(6)
  })

  it('種類：矢印キーと Space で選ぶ途中に描き直しが重なっても、選びが残る /M1/K3', async () => {
    await openSettings()
    const user = userEvent.setup()
    const cut = interruptClick()
    act(() => radio(/^パブリック/).focus())
    await user.keyboard('{ArrowDown}')
    await settle()
    expect(radio(/^プライベート/).checked).toBe(true)
    await user.keyboard('{ArrowUp}')
    await settle()
    expect(radio(/^パブリック/).checked).toBe(true)
    act(() => radio(/^プライベート/).focus())
    await user.keyboard(' ')
    await settle()
    expect(radio(/^プライベート/).checked).toBe(true)
    cut.stop()
    expect(cut.count()).toBeGreaterThanOrEqual(3)
  })
})
