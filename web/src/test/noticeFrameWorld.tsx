import { act, fireEvent, render } from '@testing-library/react'
import { vi } from 'vitest'
import { NoticeStore } from '../awayNotice/store.ts'
import { NoticeScreen } from './NoticeScreen.tsx'

// 重ねた知らせの枠と、その下の画面だけの、小さな世界（L-203）。jsdom は場所を測れないので、四角を偽物にする：
//   枠は top から。高さは中の知らせの合計（上限 200）。知らせは上から積み、高さは 60 ＋ 文の長さ。
//   下の物は data-y（上の端）で、高さは data-h（なければ 30）。

// 帯の分の下がり。
let frameTop = 0
export const setFrameTop = (y: number) => void (frameTop = y)

const box = (top: number, height: number) => ({ x: 0, y: top, top, bottom: top + height, left: 0, right: 375, width: 375, height, toJSON: () => ({}) }) as DOMRect
const heightOf = (n: Element) => 60 + (n.textContent?.length ?? 0)
const notices = () => Array.from(document.querySelectorAll('.away-notice'))
export function rectOf(el: Element): DOMRect {
  if (el.matches('.away-notices')) return box(frameTop, Math.min(200, notices().reduce((sum, n) => sum + heightOf(n), 0)))
  const notice = el.closest('.away-notice')
  if (notice !== null) {
    const top = frameTop + notices().slice(0, notices().indexOf(notice)).reduce((sum, n) => sum + heightOf(n), 0)
    return el === notice ? box(top, heightOf(notice)) : box(top + heightOf(notice) - 30, 30)
  }
  const y = el.getAttribute('data-y')
  return y === null ? box(0, 0) : box(Number(y), Number(el.getAttribute('data-h') ?? 30))
}
// front：その点で、枠より手前に出ている物（メニューなど）の選び方。
export function fakeRects(front: string | null = null): void {
  frameTop = 0
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return rectOf(this)
  })
  const inside = (el: Element | null, y: number) => el !== null && y >= rectOf(el).top && y <= rectOf(el).bottom
  document.elementFromPoint = (_x: number, y: number) =>
    [front === null ? null : document.querySelector(front), document.querySelector('.away-notices'), ...document.querySelectorAll('[data-y]')].find((el) => inside(el, y)) ?? document.body
}
export function forgetFakes(): void {
  delete (document as { elementFromPoint?: unknown }).elementFromPoint
}

export function startFrame() {
  const store = new NoticeStore()
  const view = render(<NoticeScreen store={store} />)
  const find = (text: string) => {
    const found = notices().find((n) => n.textContent?.includes(text))
    if (found === undefined) throw new Error(`知らせがない: ${text}`)
    return found
  }
  const closeOf = (text: string) => find(text).querySelector('button') as HTMLButtonElement
  return {
    store,
    find,
    closeOf,
    moveTo: (page: string) => view.rerender(<NoticeScreen store={store} page={page} />),
    fail: (key: string, reason: string) => act(() => store.fail(store.begin(key, '', false), { place: '', head: '', reason, tail: '' })),
    texts: () => notices().map((n) => n.querySelector('p')?.textContent),
    el: (name: string) => Array.from(document.querySelectorAll<HTMLElement>('h1, button, input')).find((e) => e.textContent === name || e.getAttribute('aria-label') === name) as HTMLElement,
    // 指・マウス（detail が 1）と、キー（detail が 0）。
    tap: (text: string) => void fireEvent.click(closeOf(text), { detail: 1 }),
    press: (text: string) => void fireEvent.click(closeOf(text), { detail: 0 }),
    // アプリが移す・人が Tab で移す。
    appFocus: (el: HTMLElement) => act(() => el.focus()),
    tabTo: (el: HTMLElement) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Tab' })
      act(() => el.focus())
      fireEvent.keyUp(document.activeElement ?? document.body, { key: 'Tab' })
    },
    // 窓を開く・閉じる（後ろが inert になる）。
    setInert: (on: boolean) =>
      act(async () => {
        if (on) view.getByTestId('dialog').setAttribute('aria-modal', 'true')
        else view.getByTestId('dialog').removeAttribute('aria-modal')
        view.getByTestId('screen').toggleAttribute('inert', on)
      }),
  }
}
export const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
