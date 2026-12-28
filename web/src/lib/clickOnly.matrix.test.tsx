import { act, createEvent, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refocusAfterOutsidePress } from '../emoji/pickerClose.ts'
import { forgetOpenPartsForTest, RELEASE_WAIT_MS, useClosesOnOutside } from './outsidePress.ts'

// 外を押すと閉じる部品が待つ click は、指・ペン・マウスの離しの分だけ（L-144・Q-719）。docs/matrix-click-only.md の B12〜B17。
// 長押しの分（表 1・B1〜B11）は、長押しをやめたのでなくなった（docs/matrix-row-menu.md の R2）。
// キーの Enter・click() は、指やマウスの合図なしに click だけを送る（detail が 0。3 つのブラウザーで測った）。
// Windows の読み上げの道具（UI Automation）は、Chromium ではマウスと同じ合図を全部送り（E8 と同じ）、
// Firefox では pointerdown を送らず、detail が 1・pointerType が空の click を送る（E11。どちらも実物で測った）。
// テストの名前の終わりは、一覧の「/行」。

const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement
const OUT = { clientX: 400, clientY: 400 }
const finger = { pointerType: 'touch', pointerId: 5, isPrimary: true }
// マウスの番号は、わざと指と同じにする（重なることがある）
const mouse = { pointerType: 'mouse', pointerId: 5, isPrimary: true }
type Who = typeof finger

const adv = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const down = (id: string, who: Who = finger, at = OUT) => fireEvent.pointerDown(get(id), { ...who, ...at, buttons: 1 })
const up = (id: string, who: Who = finger, at = OUT) => fireEvent.pointerUp(get(id), { ...who, ...at, buttons: 0 })
const pointerClick = (id: string) => fireEvent.click(get(id), { detail: 1 })
const toolClick = (id = 'other') => fireEvent.click(get(id), { detail: 0 })
// Firefox で、Windows の読み上げの道具が押した形
const firefoxToolClick = (id = 'other') => {
  fireEvent.mouseDown(get(id), { detail: 1 })
  fireEvent.mouseUp(get(id), { detail: 1 })
  const e = createEvent.click(get(id), { detail: 1 })
  Object.defineProperty(e, 'pointerType', { value: '' })
  fireEvent(get(id), e)
}
beforeEach(() => {
  vi.useFakeTimers()
  render(
    <>
      <button data-testid="main-reaction">👍</button>
      <button data-testid="other">ほか</button>
    </>,
  )
})
afterEach(() => {
  vi.useRealTimers()
})

describe('押し終わりを待っている間の、道具の押し', () => {
  // 外を押すと閉じる部品（押し終わりに閉じるもの）を開く
  const openPart = () => {
    const onClose = vi.fn()
    function Part() {
      useClosesOnOutside(true, () => [], onClose, 'release')
      return null
    }
    render(<Part />)
    return onClose
  }
  const tools: [string, () => void][] = [
    ['道具', () => toolClick()],
    ['Firefox の道具', () => firefoxToolClick()],
    [
      'Enter',
      () => {
        fireEvent.keyDown(get('other'), { key: 'Enter' })
        toolClick()
      },
    ],
  ]

  it('部品の外に指を置いたまま、道具や Enter で押しても、部品はまだ閉じない（下の行がずれない）。離しの click で閉じる /B12', () => {
    for (const [, tool] of tools) {
      const onClose = openPart()
      down('main-reaction')
      tool()
      tool()
      adv(10)
      expect(onClose).not.toHaveBeenCalled()
      up('main-reaction')
      pointerClick('main-reaction')
      adv(0)
      expect(onClose).toHaveBeenCalledTimes(1)
      forgetOpenPartsForTest()
    }
  })

  it('部品の外を押して離し、離しの click の前に道具で押しても、部品はまだ閉じない。click が来なければ 0.5 秒で閉じる /B13', () => {
    const onClose = openPart()
    down('main-reaction')
    adv(50)
    up('main-reaction')
    toolClick()
    adv(10)
    expect(onClose).not.toHaveBeenCalled()
    adv(RELEASE_WAIT_MS)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // 絵文字の部品の外を指で押して閉じた形（閉じる所から始める）
  const closePicker = () => {
    const refocus = vi.fn()
    get('main-reaction').addEventListener('pointerdown', () => refocusAfterOutsidePress(refocus), { once: true })
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    down('main-reaction')
    adv(50)
    return refocus
  }

  it('絵文字の部品の外に指を置いたまま、道具や Enter で押しても、まだフォーカスを戻さない。離しの click で 1 回だけ戻す /B14', () => {
    for (const [, tool] of tools) {
      const refocus = closePicker()
      tool()
      tool()
      adv(10)
      expect(refocus).not.toHaveBeenCalled()
      up('main-reaction')
      pointerClick('main-reaction')
      adv(10)
      expect(refocus).toHaveBeenCalledTimes(1)
      adv(1100)
      expect(refocus).toHaveBeenCalledTimes(1)
    }
  })

  it('絵文字の部品の外を押し、道具で押したあと、離しの click が来なくても、1 秒でフォーカスを戻す /B15', () => {
    const refocus = closePicker()
    toolClick()
    up('main-reaction')
    adv(999)
    expect(refocus).not.toHaveBeenCalled()
    adv(1)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('部品の外をマウスで押したまま、道具や Enter で押しても、部品はまだ閉じない。離しの click で閉じる /B16', () => {
    for (const [, tool] of tools) {
      const onClose = openPart()
      down('main-reaction', mouse)
      tool()
      adv(10)
      expect(onClose).not.toHaveBeenCalled()
      up('main-reaction', mouse)
      pointerClick('main-reaction')
      adv(0)
      expect(onClose).toHaveBeenCalledTimes(1)
      forgetOpenPartsForTest()
    }
  })

  it('絵文字の部品の外をマウスで押したまま、道具や Enter で押しても、まだフォーカスを戻さない。離したら 1 回だけ戻す /B17', () => {
    for (const [, tool] of tools) {
      const refocus = vi.fn(() => get('other').focus())
      get('main-reaction').addEventListener('pointerdown', () => refocusAfterOutsidePress(refocus), { once: true })
      act(() => (document.activeElement as HTMLElement | null)?.blur())
      down('main-reaction', mouse)
      adv(50)
      tool()
      adv(10)
      expect(refocus).not.toHaveBeenCalled()
      up('main-reaction', mouse)
      pointerClick('main-reaction')
      adv(1100)
      expect(refocus).toHaveBeenCalledTimes(1)
    }
  })
})
