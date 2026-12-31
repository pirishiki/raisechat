import { afterEach, describe, expect, it, vi } from 'vitest'
import { installViewportHeight, visibleArea } from './viewportHeight.ts'

// --app-height（画面の高さ）と、絵文字の窓の置き場所に使う「見えている範囲」（L-221）。

const appHeight = () => document.documentElement.style.getPropertyValue('--app-height')

let remove = () => {}
afterEach(() => remove())

describe('見えている範囲', () => {
  it('--app-height は、指で拡大していても同じ。拡大中は、見ている場所のずれを使わない', () => {
    const view = Object.assign(new EventTarget(), { height: 400, scale: 1, offsetTop: 0 })
    vi.stubGlobal('visualViewport', view)
    remove = installViewportHeight()
    expect(appHeight()).toBe('400px')
    // 拡大していない時のずれは、範囲だけを動かし、高さは変えない。
    view.offsetTop = 100
    view.dispatchEvent(new Event('resize'))
    expect(appHeight()).toBe('400px')
    expect(visibleArea()).toEqual({ top: 100, bottom: 500 })
    Object.assign(view, { height: 200, scale: 2 })
    view.dispatchEvent(new Event('resize'))
    expect(appHeight()).toBe('400px')
    expect(visibleArea()).toEqual({ top: 0, bottom: 400 })
  })

  it('測れないブラウザーでは、画面の高さを使う', () => {
    vi.stubGlobal('visualViewport', undefined)
    vi.stubGlobal('innerHeight', 700)
    expect(visibleArea()).toEqual({ top: 0, bottom: 700 })
  })
})
