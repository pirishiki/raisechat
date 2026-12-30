import { fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installPressNotice, removePressNoticeForTest, showPressNotice } from './pressNotice.ts'
import { installRepeatPress, removeRepeatPressForTest, setWorldForTest, type Stopped } from './repeatPress.ts'

// 押しを止めた時の知らせ（L-189 の K6・Q-806・Q-818）。色・重なり・読み上げは jsdom で見られないので、本物のブラウザーで見る。

const AGAIN = '続けて押されたので、止めました。もう一度押してください。'
const MOVED = '画面が変わったので、止めました。もう一度押してください。'
const notes = () => [...document.querySelectorAll<HTMLElement>('.press-note')]
const at = (x: number, y: number, more: Partial<Stopped> = {}): Stopped => ({ why: 'again', x, y, bottom: y, target: null, ...more })

beforeEach(() => {
  document.body.innerHTML = '<button id="a">A</button><input id="field">'
  installPressNotice()
})
afterEach(() => {
  removePressNoticeForTest()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

// 出して、文が入るまで進める。
async function show(stopped: Stopped = at(100, 300)): Promise<HTMLElement> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  showPressNotice(stopped)
  await vi.advanceTimersByTimeAsync(100)
  return notes()[0]
}

describe('出し方', () => {
  it('読み上げの欄（role="status"）を先に空で置き、0.1 秒後に文を入れる', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    showPressNotice(at(100, 300))
    expect(notes()).toHaveLength(1)
    expect(notes()[0]).toHaveAttribute('role', 'status')
    expect(notes()[0]).toBeEmptyDOMElement()
    vi.advanceTimersByTime(99)
    expect(notes()[0]).toBeEmptyDOMElement()
    vi.advanceTimersByTime(1)
    expect(notes()[0]).toHaveTextContent(AGAIN)
  })

  it('画面が変わって止めた時は、文がちがう', async () => {
    expect(await show(at(100, 300, { why: 'moved' }))).toHaveTextContent(MOVED)
  })

  it('続けて止めたら、作り直して 1 つだけ出す（同じ文でも、もう一度読み上げるように）', async () => {
    const first = await show()
    const second = await show()
    expect(notes()).toEqual([second])
    expect(second).not.toBe(first)
  })

  it('フォーカスを動かさない', async () => {
    document.getElementById('field')!.focus()
    await show()
    expect(document.getElementById('field')).toHaveFocus()
  })
})

describe('窓が開いている時は、窓の中に出す', () => {
  it('窓が 1 つ', async () => {
    document.body.innerHTML = '<div id="d" role="dialog" aria-modal="true" aria-label="窓"></div>'
    expect((await show()).parentElement).toBe(document.getElementById('d'))
  })

  it('窓の上に窓：後ろの窓（inert）ではなく、いちばん上の窓', async () => {
    document.body.innerHTML = '<div inert><div role="dialog" aria-modal="true" aria-label="下"></div></div><div id="top" role="dialog" aria-modal="true" aria-label="上"></div>'
    expect((await show()).parentElement).toBe(document.getElementById('top'))
  })

  it('窓がなければ body の直下', async () => {
    expect((await show()).parentElement).toBe(document.body)
  })
})

describe('消える時', () => {
  const press = (type: string, init: MouseEventInit) => () => fireEvent(document.getElementById('a')!, new MouseEvent(type, { bubbles: true, ...init }))
  const click = (detail: number, pointerType: string) => () => {
    const e = new MouseEvent('click', { bubbles: true, detail })
    Object.defineProperty(e, 'pointerType', { value: pointerType })
    fireEvent(document.getElementById('a')!, e)
  }
  const key = (init: KeyboardEventInit) => () => fireEvent.keyDown(document.getElementById('field')!, init)
  it.each([
    ['次の押し始め', press('pointerdown', {}), true],
    ['右のボタンの押し始め', press('pointerdown', { button: 2 }), true],
    ['右を押したまま左を押した（mousedown だけが来る）', press('mousedown', { buttons: 3 }), true],
    ['読み上げの道具・キーの click（回数 0）', click(0, ''), true],
    ['Firefox の読み上げの道具の click（種類が空）', click(1, ''), true],
    ['文字のキー', key({ key: 'a' }), true],
    ['変換中のキー', key({ key: 'Process', isComposing: true }), true],
    ['Esc', key({ key: 'Escape' }), true],
    ['ページを離れる（pagehide）', () => fireEvent(window, new Event('pagehide')), true],
    ['止めた押しの続き：離した', press('pointerup', {}), false],
    ['止めた押しの続き：mousedown', press('mousedown', { buttons: 1 }), false],
    ['止めた押しの続き：mouseup', press('mouseup', {}), false],
    ['止めた押しの続き：click（指）', click(1, 'touch'), false],
    ['止めたキーの続き：離した', () => fireEvent.keyUp(document.getElementById('field')!, { key: 'Enter' }), false],
    ['押し続けのキー', key({ key: 'Enter', repeat: true }), false],
    ['Shift だけ', key({ key: 'Shift' }), false],
    ['Ctrl だけ', key({ key: 'Control' }), false],
    ['Alt だけ', key({ key: 'Alt' }), false],
    ['⌘ だけ', key({ key: 'Meta' }), false],
    ['スクロール', () => fireEvent.scroll(window), false],
    ['画面の回転・大きさ', () => fireEvent(window, new Event('resize')), false],
  ] as const)('%s', async (_name, act, gone) => {
    await show()
    act()
    expect(notes()).toHaveLength(gone ? 0 : 1)
  })

  it('文が入る前に消えたら、あとから出ない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    showPressNotice(at(100, 300))
    fireEvent.keyDown(document.body, { key: 'a' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(notes()).toHaveLength(0)
  })

  it('キーを食べない（Esc は、窓・部品にそのまま届く）', async () => {
    await show()
    const heard = vi.fn<(e: Event) => void>()
    document.addEventListener('keydown', heard, { once: true })
    expect(fireEvent.keyDown(document.getElementById('field')!, { key: 'Escape' })).toBe(true)
    expect(heard).toHaveBeenCalledTimes(1)
  })
})

// 画面 375×667、知らせ 200×60 とみなす（jsdom は大きさを 0 と答えるため）。
describe('場所', () => {
  beforeEach(() => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(375)
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(667)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.className === 'press-note' ? 200 : 375
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.className === 'press-note' ? 60 : 667
    })
  })
  it.each([
    ['押した所の 20px 上、左右はまん中', at(187, 300), 87, 220],
    ['左の端：8px あける', at(10, 300), 8, 220],
    ['右の端：8px あける', at(370, 300), 167, 220],
    ['上に入らない：20px 下', at(187, 40), 87, 60],
    ['キー：止めた相手の 20px 上', at(187, 300, { bottom: 340 }), 87, 220],
    ['キーで、上に入らない：止めた相手の下の端から 20px 下（相手を隠さない）', at(187, 10, { bottom: 54 }), 87, 74],
    ['キーの相手が画面の上の外：上の端に寄せる', at(187, -200, { bottom: -160 }), 87, 8],
    ['キーの相手が画面の下の外：下の端に寄せる', at(187, 900, { bottom: 940 }), 87, 599],
  ])('%s', async (_name, stopped, left, top) => {
    const { style } = await show(stopped)
    expect([style.left, style.top]).toEqual([`${left}px`, `${top}px`])
  })

  it('計算に失敗しても、知らせは出る（場所は CSS の左上のまま）', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => {
      throw new Error('わざと')
    })
    const box = await show()
    expect(box).toHaveTextContent(AGAIN)
    expect(box.style.left).toBe('')
    expect(failed).toHaveBeenCalledTimes(1)
  })
})

describe('入口の見張りとつなぐ（main.tsx と同じ順番）', () => {
  let now: Element
  const touch = { pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0, clientX: 100, clientY: 100 }
  // 指の 1 回の押し。届いた click の数を返す。
  function tap(): number {
    let clicks = 0
    const count = () => (clicks += 1)
    document.addEventListener('click', count)
    fireEvent.pointerDown(now, touch)
    fireEvent.pointerUp(now, touch)
    fireEvent.mouseDown(now, touch)
    fireEvent.mouseUp(now, touch)
    const e = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 100, clientY: 100 })
    Object.defineProperty(e, 'pointerType', { value: 'touch' })
    fireEvent(now, e)
    document.removeEventListener('click', count)
    return clicks
  }
  // 押したものが消えて、同じ場所に別のボタンが来る。
  function replace(): void {
    const next = document.createElement('button')
    next.textContent = '別のボタン'
    now.replaceWith(next)
    now = next
  }
  // 時計は手で決める（本物だと、PC が混んでいる時に 0.5 秒を過ぎて揺れる）。
  function setClock(ms: number): void {
    vi.spyOn(Date, 'now').mockReturnValue(ms)
    vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValue(ms)
  }
  beforeEach(() => {
    now = document.getElementById('a')!
    setClock(10_000)
    installRepeatPress(showPressNotice)
    // 場所の答えは、いまのボタン 1 つだけ。
    setWorldForTest({
      now: () => Date.now(),
      at: () => now,
      rect: () => ({ left: 0, top: 0, right: 200, bottom: 200 }),
      later: (run) => void run(),
      byHuman: () => true,
      shown: (el) => el.isConnected,
    })
  })
  afterEach(() => {
    removeRepeatPressForTest()
    vi.restoreAllMocks()
  })

  it('2 回目を止めたら知らせが出て、続きの合図では消えない。3 回目も止め、知らせは 1 つのまま', async () => {
    expect(tap()).toBe(1)
    expect(notes()).toHaveLength(0)
    replace()
    expect(tap()).toBe(0)
    const [second] = notes()
    expect(second).toBeDefined()
    expect(tap()).toBe(0)
    expect(notes()).toHaveLength(1)
    expect(notes()[0]).not.toBe(second)
    await waitFor(() => expect(notes()[0]).toHaveTextContent(AGAIN))
  })

  it('知らせが出たあと、0.5 秒を過ぎてもう一度押すと、知らせは消えて、押しは働く', () => {
    tap()
    replace()
    tap()
    expect(notes()).toHaveLength(1)
    setClock(10_501)
    expect(tap()).toBe(1)
    expect(notes()).toHaveLength(0)
  })
})
