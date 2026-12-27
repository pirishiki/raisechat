import { fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPointerClick } from './pointerClick.ts'

// 指・ペン・マウスの click と、道具・キーの click の見分け（画面設計書 4.10・Q-719・L-144）。
// マウス・指・キー・click()・Firefox の道具の組は、2026-12-28 に本物のブラウザーで測ったもの。ペンと、pointerType のない古いブラウザーは測っていない。
describe('指・マウスで押した click か', () => {
  const make = (detail: number, pointerType: string | undefined) => {
    const e = new MouseEvent('click', { detail })
    Object.defineProperty(e, 'pointerType', { value: pointerType })
    return e
  }
  it.each([
    ['マウス', 1, 'mouse', true],
    ['指（Chromium・Firefox）', 1, 'touch', true],
    ['ペン', 1, 'pen', true],
    ['続けて押した 2 回目', 2, 'mouse', true],
    ['pointerType のない古いブラウザーの指・マウス', 1, undefined, true],
    ['キーの Enter・click()', 0, '', false],
    ['pointerType のない古いブラウザーのキー', 0, undefined, false],
    ['Firefox で、Windows の読み上げの道具', 1, '', false],
  ] as const)('%s', (_name, detail, pointerType, want) => {
    expect(isPointerClick(make(detail, pointerType))).toBe(want)
  })
})

describe('テストの道具（user-event）の click も、本物と同じ形で来る', () => {
  let got: MouseEvent[] = []
  const button = document.createElement('button')
  const see = (e: MouseEvent) => got.push(e)
  beforeEach(() => {
    got = []
    document.body.append(button)
    button.addEventListener('click', see)
  })
  afterEach(() => {
    button.removeEventListener('click', see)
    button.remove()
  })
  const types = () => got.map((e) => (e as PointerEvent).pointerType)

  it('マウス・指は種類が入り、キーは空のまま', async () => {
    const user = userEvent.setup()
    await user.click(button)
    await user.pointer({ keys: '[TouchA]', target: button })
    await user.click(button)
    button.focus()
    await user.keyboard('{Enter}')
    expect(types()).toEqual(['mouse', 'touch', 'mouse', ''])
    expect(got.map(isPointerClick)).toEqual([true, true, true, false])
  })

  it('fireEvent の click は変えない', () => {
    fireEvent.click(button)
    expect(got.map(isPointerClick)).toEqual([false])
  })
})
