import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refocusAfterOutsidePress } from './pickerClose.ts'

// refocusAfterOutsidePress の単体テスト（画面設計書「絵文字を選ぶ部品」・機能定義書 F-17「押したものが消えるとき」）。
// 部品の外を押して閉じたあと、押す操作が終わってから、フォーカスがどこにもないときだけ refocus を呼ぶ。
// refocus には、指のスクロール・なぞり・長く押したかを渡す（Q-608）。
// マウスは pointerup のあと、指（touch）は click のあとに見る。pointercancel（スクロールになった）ときは、指を離したあとに見る（Q-542）。

// jsdom に PointerEvent がないことがあるので、ふつうの Event に pointerType を足して作る。
function pointer(type: 'pointerdown' | 'pointerup' | 'pointercancel', pointerType: string): void {
  const e = new Event(type, { bubbles: true })
  Object.defineProperty(e, 'pointerType', { value: pointerType })
  document.body.dispatchEvent(e)
}

function click(): void {
  document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
}

let other: HTMLButtonElement | null = null

beforeEach(() => {
  vi.useFakeTimers()
  other = null
})

afterEach(() => {
  // 見張りが残らないように、次の押しを起こして全部やめさせる。
  vi.advanceTimersByTime(2000)
  pointer('pointerdown', 'mouse')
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

  it.each(['touchend', 'touchcancel', 'dragend'])('pointercancel のあと、指・マウスを離したら（%s）、フォーカスが body なら 1 回だけ呼ぶ（Q-542）', (end) => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointercancel', 'touch')
    vi.advanceTimersByTime(3000)
    expect(refocus).not.toHaveBeenCalled()
    document.body.dispatchEvent(new Event(end, { bubbles: true }))
    document.body.dispatchEvent(new Event(end, { bubbles: true }))
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it.each(['touchend', 'dragend'])('押したリンクが、途中で画面から消えた：消えたリンクに届く合図（%s）で、1 回だけ呼ぶ', (end) => {
    const refocus = vi.fn()
    const link = document.createElement('a')
    const inside = document.createElement('span')
    link.append(inside)
    document.body.append(link)
    const onDown = () => refocusAfterOutsidePress(refocus)
    document.addEventListener('pointerdown', onDown, { capture: true, once: true })
    inside.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    pointer('pointercancel', 'touch')
    link.remove()
    link.dispatchEvent(new Event(end, { bubbles: true }))
    link.dispatchEvent(new Event(end, { bubbles: true }))
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  // 指の操作の種類ごとに、refocus へ渡す値（true なら、呼ぶ側は欄ではなくボタンへ戻す）。
  const GESTURES: [string, boolean, () => void][] = [
    ['マウスで押す', false, () => pointer('pointerup', 'mouse')],
    ['マウスで長く押す', false, () => (vi.advanceTimersByTime(3000), pointer('pointerup', 'mouse'))],
    ['マウスで引きずる', false, () => (pointer('pointercancel', 'mouse'), document.body.dispatchEvent(new Event('dragend', { bubbles: true })))],
    ['指で軽く押す', false, () => (vi.advanceTimersByTime(499), pointer('pointerup', 'touch'), click())],
    ['指で 0.5 秒押して、click も来る', true, () => (vi.advanceTimersByTime(500), pointer('pointerup', 'touch'), click())],
    ['指で長く押して、click が来ない', true, () => (vi.advanceTimersByTime(800), pointer('pointerup', 'touch'))],
    ['指でなぞって離す（click が来ない）', true, () => pointer('pointerup', 'touch')],
    ['指でスクロールする', true, () => (pointer('pointercancel', 'touch'), document.body.dispatchEvent(new Event('touchend', { bubbles: true })))],
    ['ペンでスクロールする', true, () => (pointer('pointercancel', 'pen'), document.body.dispatchEvent(new Event('touchend', { bubbles: true })))],
  ]
  it.each(GESTURES)('%s：スクロール・なぞり・長く押したかを %s と渡す（Q-608）', (_name, gesture, act) => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)
    act()
    vi.advanceTimersByTime(1000)
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus).toHaveBeenCalledWith(gesture)
  })

  // 引きずり（L-189）。引きずりでない pointercancel は、入口の見張り（lib/repeatPress.ts）が押しを途中で捨てた時に送るもの。
  const drag = (type: 'dragstart' | 'dragend') => document.body.dispatchEvent(new Event(type, { bubbles: true }))

  it('マウスで外を押し、引きずりでないのに pointercancel が来た（見張りが押しを捨てた）：離す合図を待たずに 1 回だけ呼ぶ', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointercancel', 'mouse')
    expect(refocus).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus).toHaveBeenCalledWith(false)
    vi.advanceTimersByTime(2000)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('Safari の引きずり：dragend を配っている途中に pointercancel が来ても、終わったあとに 1 回だけ呼ぶ', () => {
    const refocus = vi.fn()
    // lib/dragPointer.ts は、引きずった要素で dragend を聞いて、その場で pointercancel を補う（document の聞き手が呼ばれたあと）。
    document.body.addEventListener('dragend', () => pointer('pointercancel', 'mouse'), { once: true })
    refocusAfterOutsidePress(refocus)

    drag('dragstart')
    vi.advanceTimersByTime(3000)
    expect(refocus).not.toHaveBeenCalled()
    drag('dragend')
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus).toHaveBeenCalledWith(false)
  })

  it('Chrome・Firefox の引きずり（dragstart → pointercancel → dragend）：引きずっている間は呼ばず、終わったら 1 回だけ呼ぶ', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    drag('dragstart')
    pointer('pointercancel', 'mouse')
    vi.advanceTimersByTime(3000)
    expect(refocus).not.toHaveBeenCalled()
    drag('dragend')
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus).toHaveBeenCalledWith(false)
  })

  it.each(['touch', 'pen'])('指・ペン（%s）のスクロール：pointercancel だけでは呼ばず、離してから呼ぶ', (type) => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointercancel', type)
    vi.advanceTimersByTime(3000)
    expect(refocus).not.toHaveBeenCalled()
    document.body.dispatchEvent(new Event('touchend', { bubbles: true }))
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
    expect(refocus).toHaveBeenCalledWith(true)
  })

  it('スクロールの指を離したとき、フォーカスがほかにあれば呼ばない', () => {
    const refocus = vi.fn()
    focusSomewhere()
    refocusAfterOutsidePress(refocus)

    pointer('pointercancel', 'touch')
    document.body.dispatchEvent(new Event('touchend', { bubbles: true }))
    vi.advanceTimersByTime(0)
    expect(refocus).not.toHaveBeenCalled()
  })

  it('指を動かして離した（click が来ない）ときは、1 秒後に見て呼ぶ', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    pointer('pointerup', 'touch')
    vi.advanceTimersByTime(999)
    expect(refocus).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('10 秒より長く押してから離しても呼ぶ', () => {
    const refocus = vi.fn()
    refocusAfterOutsidePress(refocus)

    vi.advanceTimersByTime(15000)
    pointer('pointerup', 'mouse')
    vi.advanceTimersByTime(0)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('終わりに気づけないまま次に押したら、前の押しの見張りは呼ばない（今の押しは「次」に数えない）', () => {
    const refocus = vi.fn()
    pointer('pointerdown', 'mouse')
    refocusAfterOutsidePress(refocus)
    vi.advanceTimersByTime(0)

    pointer('pointerdown', 'mouse')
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
