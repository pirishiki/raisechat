import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refocusAfterOutsidePress } from './pickerClose.ts'

// refocusAfterOutsidePress の単体テスト（画面設計書「絵文字を選ぶ部品」・機能定義書 F-17「押したものが消えるとき」）。
// 部品の外を押して閉じたあと、押す操作が終わってから、フォーカスがどこにもないときだけ refocus を呼ぶ。
// マウスは pointerup のあと、指（touch）は click のあとに見る。pointercancel（スクロールになった）ときは見張りをやめる。

// jsdom に PointerEvent がないことがあるので、ふつうの Event に pointerType を足して作る。
function pointer(type: 'pointerup' | 'pointercancel', pointerType: string): void {
  const e = new Event(type, { bubbles: true })
  Object.defineProperty(e, 'pointerType', { value: pointerType })
  document.body.dispatchEvent(e)
}

function click(): void {
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

let other: HTMLButtonElement | null = null

beforeEach(() => {
  vi.useFakeTimers()
  other = null
})

afterEach(() => {
  // 見張りが残らないように、10 秒進めて全部やめさせる。
  vi.advanceTimersByTime(11000)
  vi.useRealTimers()
  other?.remove()
  ;(document.activeElement as HTMLElement | null)?.blur()
})

// フォーカスを body 以外のものに置く（押した場所がフォーカスを取った、を作る）。
function focusSomewhere(): void {
  other = document.createElement('button')
  document.body.appendChild(other)
  other.focus()
  expect(document.activeElement).toBe(other)
}

describe('refocusAfterOutsidePress', () => {
  it('マウス：pointerup のあと、フォーカスが body なら refocus を呼ぶ（pointerup の同じ時点ではまだ呼ばない）', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'mouse')
    expect(refocus).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('マウス：フォーカスがほかのものにあれば（押した場所がフォーカスを取った）呼ばない', () => {
    const refocus = vi.fn()
    focusSomewhere()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'mouse')
    vi.advanceTimersByTime(0)
    expect(refocus).not.toHaveBeenCalled()
  })

  it('指（touch）：pointerup では呼ばず、click のあとに呼ぶ', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'touch')
    vi.advanceTimersByTime(10)
    expect(refocus).not.toHaveBeenCalled()

    click()
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('指（touch）：click のあとでも、フォーカスがほかにあれば呼ばない', () => {
    const refocus = vi.fn()
    focusSomewhere()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'touch')
    click()
    vi.advanceTimersByTime(0)
    expect(refocus).not.toHaveBeenCalled()
  })

  it('pointercancel（画面のスクロールになった）のあとは、pointerup・click が来ても呼ばない', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointercancel', 'touch')
    pointer('pointerup', 'mouse')
    click()
    vi.advanceTimersByTime(20)
    expect(refocus).not.toHaveBeenCalled()
  })

  it('click のあとの、別の click では呼ばない（見張りが外れている）', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    click()
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)

    click()
    pointer('pointerup', 'mouse')
    vi.advanceTimersByTime(20)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('マウスの pointerup のあと 1 秒たつと、click が来ても呼ばない（見張りが外れている）', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'mouse')
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1100)
    click()
    vi.advanceTimersByTime(20)
    expect(refocus).toHaveBeenCalledTimes(1)
  })
})
