// lib/focusFrame.ts：アプリが動かす focus の入口（fixlist 9・N36）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusAndReveal, focusNoScroll, registerFrameRevealer } from './focusFrame.ts'

function build() {
  const frame = document.createElement('div')
  frame.className = 'ws-messages'
  const inside = document.createElement('button')
  frame.appendChild(inside)
  const outside = document.createElement('button')
  document.body.append(frame, outside)
  return { frame, inside, outside }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('focusNoScroll', () => {
  it('会話の枠の中の要素は preventScroll で移す（枠を動かさない）。枠の外の要素は、ふつうの focus', () => {
    const { inside, outside } = build()
    const a = vi.spyOn(inside, 'focus')
    const b = vi.spyOn(outside, 'focus')
    focusNoScroll(inside)
    focusNoScroll(outside)
    expect(a).toHaveBeenCalledWith({ preventScroll: true })
    expect(b).toHaveBeenCalledWith()
    expect(document.activeElement).toBe(outside)
  })

  it('null・undefined では何もしない', () => {
    expect(() => {
      focusNoScroll(null)
      focusNoScroll(undefined)
    }).not.toThrow()
  })
})

describe('focusAndReveal', () => {
  it('枠の中の要素は preventScroll で移し、その枠の係に「見える所へ出して」と頼む', () => {
    const { frame, inside } = build()
    const reveal = vi.fn()
    const off = registerFrameRevealer(frame, reveal)
    focusAndReveal(inside)
    expect(document.activeElement).toBe(inside)
    expect(reveal).toHaveBeenCalledWith(inside, inside)
    off()
    focusAndReveal(inside)
    expect(reveal).toHaveBeenCalledTimes(1)
  })

  it('枠そのものへの focus は、係に頼まない（枠を動かす必要がない）', () => {
    const { frame } = build()
    frame.tabIndex = 0
    const reveal = vi.fn()
    registerFrameRevealer(frame, reveal)
    focusAndReveal(frame)
    expect(reveal).not.toHaveBeenCalled()
  })

  it('外した係が、あとから同じ枠に登録された新しい係を消さない', () => {
    const { frame, inside } = build()
    const first = vi.fn()
    const second = vi.fn()
    const offFirst = registerFrameRevealer(frame, first)
    registerFrameRevealer(frame, second)
    offFirst()
    focusAndReveal(inside)
    expect(second).toHaveBeenCalledWith(inside, inside)
    expect(first).not.toHaveBeenCalled()
  })
})
