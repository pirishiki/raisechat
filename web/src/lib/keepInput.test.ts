import { act, createElement as h, useEffect, useState, type ChangeEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installKeepInput, removeKeepInputForTest } from './keepInput.ts'

// Safari で起きる順番のまね：input の合図の途中（React の受け手の間）で、サーバーの返事の続きが動き、画面を描き直す（L-128）。
// ここは React だけの小さい画面で、本当に描き直して（flushSync）確かめる。製品の画面は src/keepInput.*.test.tsx。
let root: Root
let box: HTMLElement
let answer: () => void
const changed = vi.fn()
// 続きが動くのは、ブラウザーが出した合図の受け手が終わった時だけ。受け手の中から送った合図（写し）の間には動かない。
let original: Event | null = null
let interrupts = 1
const interrupt = (e: Event) => {
  if (e === original) {
    for (let i = 0; i < interrupts; i++) flushSync(() => answer())
  }
}

function Fields() {
  const [text, setText] = useState('前')
  const [area, setArea] = useState('前')
  const [pick, setPick] = useState('a')
  const [n, setN] = useState(0)
  useEffect(() => {
    answer = () => setN((x) => x + 1)
  }, [])
  return h('div', null, h('p', null, n),
    h('input', { value: text, onChange: (e: ChangeEvent<HTMLInputElement>) => { changed(e.target.value); setText(e.target.value) } }),
    h('textarea', { value: area, onChange: (e: ChangeEvent<HTMLTextAreaElement>) => { changed(e.target.value); setArea(e.target.value) } }),
    // 選択肢を数で作り直す（製品の検索の欄と同じく、返事のたびに選ぶ欄も描き直す）
    h('select', { value: pick, onChange: (e: ChangeEvent<HTMLSelectElement>) => { changed(e.target.value); setPick(e.target.value) } }, h('option', { value: 'a' }, 'a'), h('option', { value: 'b' }, 'b' + n)))
}

const field = (selector: string) => box.querySelector<HTMLInputElement>(selector)!

// ブラウザーや拡張が文を入れる形：React を通さずに欄の文を変えてから、合図を出す。
function put(selector: string, value: string, init: InputEventInit = {}, event?: Event) {
  const el = field(selector)
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, 'value')!.set!.call(el, value)
  original = event ?? new InputEvent('input', { bubbles: true, ...init })
  act(() => {
    el.dispatchEvent(original!)
    if (selector === 'select' && event === undefined) el.dispatchEvent(new Event('change', { bubbles: true }))
  })
  return el
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  changed.mockClear()
  interrupts = 1
  removeKeepInputForTest()
  installKeepInput()
  document.addEventListener('input', interrupt, true)
  box = document.body.appendChild(document.createElement('div'))
  root = createRoot(box)
  act(() => root.render(h(Fields)))
})
afterEach(() => {
  act(() => root.unmount())
  box.remove()
  document.removeEventListener('input', interrupt, true)
  removeKeepInputForTest()
})

describe('欄に入った文を、返事の描き直しで消さない（L-128）', () => {
  it.each([['input', '後'], ['textarea', '後'], ['select', 'b'], ['textarea', '']])('%s に入れた「%s」が残り、React にも届く', (tag, value) => {
    const el = put(tag, value)
    expect(el.value).toBe(value)
    expect(changed).toHaveBeenLastCalledWith(value)
    act(() => answer())
    expect(el.value).toBe(value)
  })

  it('道具の効き目：keepInput がないと、同じ順番で入れた文が消える', () => {
    removeKeepInputForTest()
    const el = put('textarea', '後')
    expect(el.value).toBe('前')
    expect(changed).not.toHaveBeenCalled()
  })

  it('変換中の合図でも、1 回の入力に 1 回ずつ届く', () => {
    put('textarea', 'か', { isComposing: true })
    put('textarea', 'かん', { isComposing: true })
    expect(changed.mock.calls).toEqual([['か'], ['かん']])
  })

  it('写しの処理の中で、別の欄の input が出ても、その分の写しは送らない /N10', () => {
    const other = field('input')
    const heard = vi.fn()
    other.addEventListener('input', heard)
    // 写し（InputEvent でない合図）を受けた処理が、別の欄の input を出す。
    const chain = (e: Event) => {
      if (e.target === field('textarea') && !(e instanceof InputEvent)) other.dispatchEvent(new Event('input', { bubbles: true }))
    }
    window.addEventListener('input', chain, true)
    put('textarea', '後')
    window.removeEventListener('input', chain, true)
    // 写しが足されると、2 回になる。
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('もとの合図は止めない。欄でない所の合図には、写しを足さない', () => {
    const seen = vi.fn()
    window.addEventListener('input', seen)
    put('textarea', '後')
    expect(seen).toHaveBeenCalledTimes(2)
    seen.mockClear()
    box.querySelector('p')!.dispatchEvent(new Event('input', { bubbles: true }))
    expect(seen).toHaveBeenCalledTimes(1)
    window.removeEventListener('input', seen)
  })

  // 上のテストの形（聞き手の例外）は、dispatchEvent を呼んだ側へ例外が来ないので、finally がなくても通る。
  // 写しを送る呼び出しそのものが例外を出す形で、finally を確かめる。
  it('写しを送る呼び出しが例外を出しても、印は戻り、次の入力でも写しを送る /N8', () => {
    const el = field('textarea')
    const real = el.dispatchEvent
    const errors: unknown[] = []
    const quiet = (e: ErrorEvent) => {
      errors.push(e.error)
      e.preventDefault()
    }
    // もとの合図（put が出す InputEvent）は通し、写し（InputEvent でない）を送る時だけ失敗させる。
    el.dispatchEvent = function (this: Element, e: Event) {
      if (!(e instanceof InputEvent)) throw new Error('わざと')
      return real.call(this, e)
    }
    window.addEventListener('error', quiet)
    put('textarea', '1')
    window.removeEventListener('error', quiet)
    el.dispatchEvent = real
    expect(errors).toHaveLength(1)
    put('textarea', '2')
    expect(el.value).toBe('2')
    expect(changed).toHaveBeenLastCalledWith('2')
  })

  it('欄の処理が例外を出しても、次の入力でも写しを送る /N8', () => {
    const stop = () => { throw new Error('わざと') }
    const quiet = (e: ErrorEvent) => e.preventDefault()
    window.addEventListener('error', quiet)
    document.addEventListener('input', stop, { capture: true, once: true })
    put('textarea', '1')
    window.removeEventListener('error', quiet)
    put('textarea', '2')
    expect(field('textarea').value).toBe('2')
    expect(changed).toHaveBeenLastCalledWith('2')
  })

  it('2 回つけても、写しは 1 つだけ /N5', () => {
    installKeepInput()
    const seen = vi.fn()
    window.addEventListener('input', seen)
    put('textarea', '後')
    window.removeEventListener('input', seen)
    // もとの 1 つと、写しの 1 つ。
    expect(seen).toHaveBeenCalledTimes(2)
    expect(changed.mock.calls).toEqual([['後']])
  })

  it('返事の割りこみが 2 つ続いても残る /W7/K1', () => {
    interrupts = 2
    const el = put('textarea', '後')
    expect(el.value).toBe('後')
    expect(changed.mock.calls).toEqual([['後']])
  })

  it('上へ伝わらない input でも、写しは伝わるので React に届く /M7/K1', () => {
    const el = put('textarea', '拡張の文', {}, new InputEvent('input'))
    expect(el.value).toBe('拡張の文')
    expect(changed.mock.calls).toEqual([['拡張の文']])
  })

  it('拡張が選ぶ欄に input を出すと、写しの change で React に届く /M7/K2', () => {
    const el = put('select', 'b', {}, new Event('input', { bubbles: true }))
    expect(el.value).toBe('b')
    expect(changed.mock.calls).toEqual([['b']])
  })
})
