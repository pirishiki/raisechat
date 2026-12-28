import { fireEvent, render } from '@testing-library/react'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { describe, expect, it, vi } from 'vitest'
import { openPartCount, useClosesOnOutside } from './outsidePress.ts'

// 共通の部品「外を押したら閉じる」（lib/outsidePress.ts・画面設計書 4.10「外を押したら閉じる部品」・Q-418）の決まり。
// 1. 指・ペン・マウスのどれでも、置いた瞬間（pointerdown）に閉じる（mousedown・click・blur を待たない）。
// 2. 「中」（部品の箱・開いたボタンなど）を押しても閉じない。
// 3. 開いている間だけ名簿に載る（閉じた・消えた部品は残らない）。

function Part({ open = true, onClose, withAnchor = false }: { open?: boolean; onClose: () => void; withAnchor?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  useClosesOnOutside(open, () => [box.current, withAnchor ? anchor.current : null], onClose)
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

describe('外を押したら閉じる（lib/outsidePress.ts）', () => {
  it('離した合図・「押した」（click）が来なくても、置いた瞬間にもう閉じていて、あとから来ても 2 回は呼ばない', () => {
    const onClose = vi.fn()
    const view = render(<Part onClose={onClose} />)
    press(view.getByText('外'), 'touch')
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.pointerUp(view.getByText('外'), { pointerType: 'touch', pointerId: 1, isPrimary: true })
    fireEvent.click(view.getByText('外'), { detail: 1 })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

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
})
