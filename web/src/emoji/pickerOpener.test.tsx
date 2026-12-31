import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EmojiPicker } from './EmojiPicker.tsx'
import type { PickerCloseReason } from './pickerClose.ts'
import { installViewport } from '../test/mobileWorld.tsx'

// 絵文字の窓と、開いたボタン（L-221）：ボタンの押しと Esc・外にフォーカスが入った時・見えている範囲への置き直し。

const must = <T extends Element>(selector: string): T => {
  const el = document.querySelector<T>(selector)
  if (el === null) {
    throw new Error(`画面にない：${selector}`)
  }
  return el
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="絵文字を選ぶ"]')
const search = () => must<HTMLInputElement>('input[aria-label="絵文字を探す"]')
const opener = () => must<HTMLButtonElement>('button[aria-label="開く"]')
const other = () => must<HTMLInputElement>('input[aria-label="ほかの入力欄"]')

// 閉じる知らせを、来た順に覚える。
let closes: PickerCloseReason[] = []

// Esc で閉じたら、入力欄の窓と同じように、開いたボタンではない所（ほかの入力欄）へフォーカスを移す。
function Host() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  // 「消す」で窓が消える書き直しの中で、呼ぶ側がフォーカスを移す（窓の片づけが全部済む前）。
  const removed = useRef(false)
  useLayoutEffect(() => {
    if (removed.current) {
      removed.current = false
      other().focus()
    }
  })
  return (
    <div>
      <input aria-label="ほかの入力欄" />
      <button type="button" aria-label="開く" onClick={(e) => setAnchor(e.currentTarget)}>
        開く
      </button>
      {/* ほかの人の知らせで、呼ぶ側が窓ごと消す時の代わり */}
      <button
        type="button"
        aria-label="消す"
        onClick={() => {
          removed.current = true
          setAnchor(null)
        }}
      >
        消す
      </button>
      {anchor !== null && (
        <EmojiPicker
          userId={1}
          anchor={anchor}
          onPick={() => {}}
          onClose={(reason) => {
            closes.push(reason)
            if (reason === 'esc') {
              other().focus()
            }
            setAnchor(null)
          }}
        />
      )}
    </div>
  )
}

// 開いたボタンの四角（上と下）を決めて、窓を開く。
async function open(rect?: () => { top: number; bottom: number }) {
  render(
    <MemoryRouter>
      <Host />
    </MemoryRouter>,
  )
  if (rect !== undefined) {
    vi.spyOn(opener(), 'getBoundingClientRect').mockImplementation(() => {
      const { top, bottom } = rect()
      return new DOMRect(100, top, 30, bottom - top)
    })
  }
  opener().focus()
  fireEvent.click(opener())
  await waitFor(() => expect(document.querySelector('[role="radiogroup"][aria-label="肌の色"]')).not.toBeNull())
  expect(search()).toHaveFocus()
}

type View = { height: number; offsetTop: number; scale: number }

// 見えている範囲（visualViewport）を差しかえる。set で値を変え、指定した出来事を出す。
function fakeViewport(first: Partial<View>) {
  const state = Object.assign(new EventTarget(), { height: 720, offsetTop: 0, scale: 1, ...first })
  vi.stubGlobal('visualViewport', state)
  return {
    set: (next: Partial<View>, type: 'resize' | 'scroll' = 'resize') =>
      act(() => {
        Object.assign(state, next)
        state.dispatchEvent(new Event(type))
      }),
  }
}

// ページの高さ（下に出す窓の基準）。
const pageHeight = (px: number) =>
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: px })

beforeEach(() => {
  closes = []
  localStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})
afterEach(() => {
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  Reflect.deleteProperty(document.documentElement, 'clientHeight')
  localStorage.clear()
})

describe('開いたボタンの押し', () => {
  it('左の押し：ブラウザーの動きを止め、枠を出さずに、フォーカスをボタンに置く', async () => {
    await open()
    const focus = vi.spyOn(opener(), 'focus')
    // fireEvent は、既定の動きが止められたら false を返す。
    expect(fireEvent.mouseDown(opener(), { button: 0 })).toBe(false)
    expect(focus.mock.calls).toEqual([[{ preventScroll: true, focusVisible: false }]])
    expect(opener()).toHaveFocus()
    expect(dialog()).not.toBeNull()
  })

  it.each([
    ['右', 2],
    ['中', 1],
  ])('%sの押し：止めず、フォーカスも動かさない', async (_name, button) => {
    await open()
    expect(fireEvent.mouseDown(opener(), { button })).toBe(true)
    expect(search()).toHaveFocus()
    expect(dialog()).not.toBeNull()
  })

  it('閉じたあとは、ボタンの押しに手を出さない', async () => {
    await open()
    fireEvent.keyDown(search(), { key: 'Escape' })
    expect(dialog()).toBeNull()
    expect(fireEvent.mouseDown(opener(), { button: 0 })).toBe(true)
  })
})

describe('開いたボタンの Esc', () => {
  it('窓を閉じる。知らせは Esc の 1 回だけで、外側には届かない', async () => {
    await open()
    act(() => opener().focus())
    const outside = vi.fn()
    document.addEventListener('keydown', outside)
    fireEvent.keyDown(opener(), { key: 'Escape' })
    document.removeEventListener('keydown', outside)
    expect(dialog()).toBeNull()
    // 閉じる時にほかの入力欄へフォーカスが移るが、「外へ出た」の知らせは重ねない。
    expect(other()).toHaveFocus()
    expect(closes).toEqual(['esc'])
    expect(outside).not.toHaveBeenCalled()
  })

  it('窓の中の Esc も、知らせは 1 回だけ', async () => {
    await open()
    fireEvent.keyDown(search(), { key: 'Escape' })
    expect(other()).toHaveFocus()
    expect(closes).toEqual(['esc'])
  })

  it.each([
    ['isComposing', { isComposing: true }],
    ['keyCode 229', { keyCode: 229 }],
  ])('変換中（%s）は閉じない', async (_name, init) => {
    await open()
    act(() => opener().focus())
    fireEvent.keyDown(opener(), { key: 'Escape', ...init })
    expect(dialog()).not.toBeNull()
    expect(closes).toEqual([])
  })
})

describe('外の物にフォーカスが入った時', () => {
  it('窓でもボタンでもない物に入ると閉じる。知らせは 1 回', async () => {
    await open()
    act(() => other().focus())
    expect(dialog()).toBeNull()
    expect(closes).toEqual(['blur'])
  })

  it('いったんどこにもなくなってから外の物に入っても閉じる（画面の端から Tab で出た形）', async () => {
    await open()
    act(() => search().blur())
    expect(document.body).toHaveFocus()
    expect(dialog()).not.toBeNull()
    act(() => other().focus())
    expect(closes).toEqual(['blur'])
  })

  it('開いたボタンに入っただけでは閉じない', async () => {
    await open()
    act(() => opener().focus())
    expect(dialog()).not.toBeNull()
    expect(closes).toEqual([])
  })

  it('フォーカスのある絵文字が絞り込みで消えて、どこにもなくなっただけでは閉じない', async () => {
    await open()
    const cell = must<HTMLButtonElement>('[data-cell="0"]')
    act(() => cell.focus())
    fireEvent.change(search(), { target: { value: 'ぞぞぞぞ' } })
    expect(cell.isConnected).toBe(false)
    expect(document.body).toHaveFocus()
    expect(dialog()).not.toBeNull()
    expect(closes).toEqual([])
    // 絞り込みを打つ人のフォーカスは、探す欄にある。欄へ戻しても、開いたまま。
    act(() => search().focus())
    expect(closes).toEqual([])
  })

  it('呼ぶ側が窓を消した時は、閉じる知らせを出さない', async () => {
    await open()
    fireEvent.click(must('button[aria-label="消す"]'))
    expect(dialog()).toBeNull()
    expect(other()).toHaveFocus()
    expect(closes).toEqual([])
  })
})

describe('広い幅：見えている範囲の中に置き直す', () => {
  it.each(['resize', 'scroll'] as const)('キーボードで低くなる・見ている場所がずれる（%s）', async (type) => {
    vi.stubGlobal('innerHeight', 720)
    const view = fakeViewport({})
    await open(() => ({ top: 620, bottom: 650 }))
    expect(dialog()?.style.top).toBe('256px')
    view.set({ height: 400 }, type)
    expect(dialog()?.style.top).toBe('36px')
    view.set({ offsetTop: 100 }, type)
    expect(dialog()?.style.top).toBe('136px')
  })

  it('次の描画でボタンが動いたら、その次の描画で、今の位置へ置き直す', async () => {
    const view = fakeViewport({})
    let top = 100
    await open(() => ({ top, bottom: top + 30 }))
    expect(dialog()?.style.top).toBe('134px')
    view.set({ height: 700 })
    // 会話の並びが送りの位置を直すのは、次の描画のあと。
    requestAnimationFrame(() => {
      top = 200
    })
    expect(dialog()?.style.top).toBe('134px')
    await waitFor(() => expect(dialog()?.style.top).toBe('234px'))
  })

  it('指 2 本の拡大では動かさない', async () => {
    vi.stubGlobal('innerHeight', 720)
    const view = fakeViewport({})
    await open(() => ({ top: 620, bottom: 650 }))
    const before = dialog()?.style.cssText
    view.set({ scale: 2, height: 360, offsetTop: 100 })
    expect(dialog()?.style.cssText).toBe(before)
  })
})

describe('スマホの幅：下の窓をキーボードの上に出す', () => {
  const place = () => [dialog()?.style.bottom, dialog()?.style.maxHeight]

  it('縦・見ている場所のずれ・横向き。キーボードが閉じると下へ戻る', async () => {
    installViewport(true)
    pageHeight(667)
    const view = fakeViewport({ height: 667 })
    await open()
    expect(place()).toEqual(['0px', '659px'])
    view.set({ height: 367 })
    expect(place()).toEqual(['300px', '359px'])
    view.set({ offsetTop: 100 }, 'scroll')
    expect(place()).toEqual(['200px', '359px'])
    pageHeight(375)
    view.set({ height: 175, offsetTop: 0 })
    expect(place()).toEqual(['200px', '167px'])
    // 見ている場所が下の端までずれると、覆われた高さは 0。それでも、見える高さをこえない。
    view.set({ offsetTop: 200 }, 'scroll')
    expect(place()).toEqual(['0px', '167px'])
    view.set({ height: 375, offsetTop: 0 })
    expect(place()).toEqual(['0px', '367px'])
  })

  it('高さの端数（1px 以下の差）では浮かせない', async () => {
    installViewport(true)
    pageHeight(667)
    fakeViewport({ height: 666.4 })
    await open()
    expect(dialog()?.style.bottom).toBe('0px')
  })
})
