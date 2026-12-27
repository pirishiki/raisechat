import { fireEvent, render } from '@testing-library/react'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RELEASE_WAIT_MS, afterCurrentPress, openPartCount, partWasOpenAt, useClosesOnOutside, type CloseAt } from './outsidePress.ts'

// 共通の部品「外を押したら閉じる」（lib/outsidePress.ts・画面設計書「4.10 長押し」の状態 5・Q-418）の決まり。
// 1. 指・ペン・マウスのどれでも、置いた瞬間（pointerdown）に閉じる（mousedown・click・blur を待たない）。
// 2. 「中」（部品の箱・開いたボタンなど）を押しても閉じない。
// 3. 開いている間だけ名簿に載る（閉じた・消えた部品は残らない）。
// 4. その押しの瞬間に開いていたかは、閉じたあとに聞いても「開いていた」と答える。

function Part({ open = true, onClose, withAnchor = false, at = 'press' }: { open?: boolean; onClose: () => void; withAnchor?: boolean; at?: CloseAt }) {
  const box = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  useClosesOnOutside(open, () => [box.current, withAnchor ? anchor.current : null], onClose, at)
  return (
    <div>
      <button ref={anchor} type="button">
        開くボタン
      </button>
      <div ref={box}>
        <span>部品の中</span>
      </div>
      <p>外</p>
    </div>
  )
}

// 押されたら、すぐに（同じ押しの中で）描き直して消える部品（本物のブラウザで、ほかの見張りより先に消える形）。
function ClosesAtOnce() {
  const [open, setOpen] = useState(true)
  const box = useRef<HTMLDivElement>(null)
  useClosesOnOutside(open, () => [box.current], () => flushSync(() => setOpen(false)))
  return (
    <div>
      {open && <div ref={box}>すぐ消える部品</div>}
      <p>外</p>
    </div>
  )
}

const press = (el: Element, pointerType: string) => fireEvent.pointerDown(el, { pointerType, pointerId: 1, isPrimary: true, button: 0 })
const release = (el: Element, pointerType: string) => fireEvent.pointerUp(el, { pointerType, pointerId: 1, isPrimary: true, button: 0 })

afterEach(() => {
  vi.useRealTimers()
})

describe('押し終わりに閉じる部品（at: release。流れの中に場所を取る部品。Q-419）', () => {
  it.each(['touch', 'mouse'])('%s：置いた瞬間は閉じず、click の処理が済んだあとに閉じる', (pointerType) => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const order: string[] = []
    const view = render(<Part onClose={() => { order.push('close'); onClose() }} at="release" />)
    const outside = view.getByText('外')
    outside.addEventListener('click', () => order.push('click'))
    press(outside, pointerType)
    expect(onClose).not.toHaveBeenCalled()
    release(outside, pointerType)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(outside, { detail: 1 })
    expect(onClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(order).toEqual(['click', 'close'])
  })

  it('スクロールになった（pointercancel）ら、すぐ閉じる', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} at="release" />)
    press(view.getByText('外'), 'touch')
    fireEvent.pointerCancel(view.getByText('外'), { pointerType: 'touch', pointerId: 1 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it(`離してから click が来ない（長押し・動かして離した）ときは、${RELEASE_WAIT_MS} ミリ秒で閉じる`, () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} at="release" />)
    press(view.getByText('外'), 'touch')
    release(view.getByText('外'), 'touch')
    vi.advanceTimersByTime(RELEASE_WAIT_MS - 1)
    expect(onClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('pointerup も click も来ないまま次の押しが始まったら、先に前の押しの分を閉じる', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} at="release" />)
    press(view.getByText('外'), 'mouse')
    expect(onClose).not.toHaveBeenCalled()
    press(view.getByText('部品の中'), 'mouse')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('押し終わりまでに消えた部品（click で別の部品に替わった）は、閉じる処理を呼ばない', () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} at="release" />)
    press(view.getByText('外'), 'mouse')
    release(view.getByText('外'), 'mouse')
    view.rerender(<Part open={false} onClose={onClose} at="release" />)
    fireEvent.click(document.body, { detail: 1 })
    vi.advanceTimersByTime(RELEASE_WAIT_MS)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('部品の中を押したときは、押し終わりにも閉じない', () => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} at="release" />)
    press(view.getByText('部品の中'), 'touch')
    release(view.getByText('部品の中'), 'touch')
    fireEvent.click(view.getByText('部品の中'), { detail: 1 })
    vi.advanceTimersByTime(RELEASE_WAIT_MS)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('置いた瞬間の記録は「開いていた」（長押しにしない。閉じるのは押し終わりでも同じ）', () => {
    const view = render(<Part onClose={() => {}} at="release" />)
    let seen: boolean | null = null
    document.addEventListener('pointerdown', (e) => (seen = partWasOpenAt(e)), { once: true })
    press(view.getByText('外'), 'touch')
    expect(seen).toBe(true)
  })
})

// 1 つ目の部品を閉じると、同じ押しの中で 2 つ目の部品も消える（すぐ描き直す）形。
function TwoParts({ onCloseSecond }: { onCloseSecond: () => void }) {
  const [showSecond, setShowSecond] = useState(true)
  return (
    <>
      <Part onClose={() => flushSync(() => setShowSecond(false))} />
      {showSecond && <Part onClose={onCloseSecond} />}
    </>
  )
}

describe('閉じる途中で消えた部品', () => {
  it('ほかの部品を閉じた拍子に消えた部品は、閉じる処理を呼ばない（古い処理が余計にフォーカスを動かさない）', () => {
    const second = vi.fn()
    const view = render(<TwoParts onCloseSecond={second} />)
    expect(openPartCount()).toBe(2)
    press(view.getAllByText('外')[0] as HTMLElement, 'touch')
    // 1 つ目は閉じる処理を呼ばれても開いたまま（このテストの部品は自分では消えない）。2 つ目は消えて名簿から外れた。
    expect(openPartCount()).toBe(1)
    expect(second).not.toHaveBeenCalled()
  })
})

describe('押し終わりまで待たせる（afterCurrentPress。押しのせいで外れたフォーカスで閉じるとき）', () => {
  it('押していないとき（Tab など）は、すぐ呼ぶ', () => {
    const run = vi.fn()
    afterCurrentPress(run)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('押している間に呼ばれたら、click の処理のあとに呼ぶ', () => {
    vi.useFakeTimers()
    render(<Part onClose={() => {}} />)
    const run = vi.fn()
    press(document.body, 'mouse')
    afterCurrentPress(run)
    expect(run).not.toHaveBeenCalled()
    release(document.body, 'mouse')
    fireEvent.click(document.body, { detail: 1 })
    vi.advanceTimersByTime(0)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('外を押したら閉じる（lib/outsidePress.ts）', () => {
  it.each(['touch', 'pen', 'mouse'])('%s：外に置いた瞬間に閉じる（離すのを待たない）', (pointerType) => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    press(view.getByText('外'), pointerType)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('部品の中を押しても閉じない', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    press(view.getByText('部品の中'), 'touch')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('「中」に入れた開くボタンを押しても閉じない（ボタンの側で閉じる。ここで閉じると、押したあとに開き直してしまう）', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} withAnchor />)
    press(view.getByRole('button', { name: '開くボタン' }), 'mouse')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('「中」に入れていない開くボタンを押せば閉じる', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    press(view.getByRole('button', { name: '開くボタン' }), 'mouse')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('押した先が止めても（stopPropagation）、閉じる（いちばん先で聞く）', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    const outside = view.getByText('外')
    outside.addEventListener('pointerdown', (e) => e.stopPropagation())
    document.addEventListener('pointerdown', (e) => e.stopPropagation(), { capture: true, once: true })
    press(outside, 'touch')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('開いていない（open が false）ときは、名簿に載らず、押しても閉じる処理を呼ばない', () => {
    const onClose = vi.fn()
    const view = render(<Part open={false} onClose={onClose} />)
    expect(openPartCount()).toBe(0)
    press(view.getByText('外'), 'touch')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('開いている間だけ名簿に載る（閉じる・消えると外れる）', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    expect(openPartCount()).toBe(1)
    view.rerender(<Part open={false} onClose={onClose} />)
    expect(openPartCount()).toBe(0)
    view.rerender(<Part onClose={onClose} />)
    expect(openPartCount()).toBe(1)
    view.unmount()
    expect(openPartCount()).toBe(0)
  })

  it('閉じる処理が毎回変わっても、最新のものを呼ぶ', () => {
    const first = vi.fn()
    const second = vi.fn()
    const view = render(<Part onClose={first} />)
    view.rerender(<Part onClose={second} />)
    press(view.getByText('外'), 'touch')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('2 つ開いていれば、外の押しで 2 つとも閉じる（閉じる途中で名簿が変わっても、取りこぼさない）', () => {
    const a = vi.fn()
    const view = render(
      <>
        <ClosesAtOnce />
        <Part onClose={a} />
      </>,
    )
    expect(openPartCount()).toBe(2)
    press(view.getAllByText('外')[1] as HTMLElement, 'touch')
    expect(a).toHaveBeenCalledTimes(1)
    expect(view.queryByText('すぐ消える部品')).toBeNull()
  })

  it('その押しの瞬間に開いていたかは、部品がすぐ消えたあと（あとの見張り）に聞いても「開いていた」', () => {
    const view = render(<ClosesAtOnce />)
    let seenAfter: boolean | null = null
    let countAfter = -1
    const later = (e: Event) => {
      seenAfter = partWasOpenAt(e)
      countAfter = openPartCount()
    }
    document.addEventListener('pointerdown', later, { once: true })
    press(view.getByText('外'), 'touch')
    // 名簿はもう空（部品は消えた）が、この押しの瞬間は開いていた。
    expect(countAfter).toBe(0)
    expect(seenAfter).toBe(true)
  })

  it('何も開いていない押しでは「開いていなかった」', () => {
    const view = render(<Part open={false} onClose={() => {}} />)
    let seen: boolean | null = null
    const later = (e: Event) => {
      seen = partWasOpenAt(e)
    }
    document.addEventListener('pointerdown', later, { once: true })
    press(view.getByText('外'), 'touch')
    expect(seen).toBe(false)
  })

  it('まだここで扱っていない押し（先に聞いた見張り）には、今の名簿で答える', () => {
    render(<Part onClose={() => {}} />)
    expect(partWasOpenAt(new Event('pointerdown'))).toBe(true)
  })
})
