import { act, fireEvent, render } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLongPress } from './longPress.ts'

// 「誰が付けたか」の札（Q-715〜Q-717・L-137）が、画面全体の見張り（lib/longPress.ts）につながっているか。
// tipInput.test.ts は関数を直接呼ぶ。ここは、window に本物と同じ合図を送って、つなぎと、ほかの押しを黙って捨てないことを見る。
// テストの環境は配置を計算しないので、札の四角と「その点にある物」をここで決める。

const opened = vi.fn()
const pressed = vi.fn()

function List({ name }: { name: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<string | null>(null)
  useLongPress(
    ref,
    (t) => {
      if (t.kind === 'reaction') {
        setTip(t.emoji)
      }
      return t.kind === 'reaction'
    },
    () => setTip(null),
    () => setTip(null),
  )
  return (
    <div className="ws-messages" ref={ref} data-testid={name}>
      <div className="msg" data-msg-id="1">
        <a href="#x" data-testid="link" onClick={opened}>
          札の下のリンク
        </a>
        {['👍', '🎉'].map((e) => (
          <span key={e} className="reaction-wrap" data-tip-open={tip === e ? 'true' : undefined}>
            <button className="reaction" data-reaction={e} data-testid={e} onClick={pressed}>
              {e}
            </button>
            <span className="reaction-tip-box">
              <span className="reaction-tip" data-testid={`tip-${e}`} />
            </span>
          </span>
        ))}
      </div>
    </div>
  )
}

const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement
const by = () => document.documentElement.dataset.tipBy
const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, x: left, y: top, width: right - left, height: bottom - top, toJSON: () => null }) as DOMRect
// 札の中の点・外の点
const IN = { clientX: 200, clientY: 120 }
const OUT = { clientX: 400, clientY: 400 }
const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true }
const finger = { pointerType: 'touch', pointerId: 5, isPrimary: true }
const pen = { pointerType: 'pen', pointerId: 9, isPrimary: true }
type At = { clientX: number; clientY: number }

const press = (el: Element, who: object, at: At, more: object = {}) => fireEvent.pointerDown(el, { ...who, ...at, buttons: 1, ...more })
const lift = (el: Element, who: object, at: At) => fireEvent.pointerUp(el, { ...who, ...at, buttons: 0 })
// 押して離して、click まで。戻り値：click が止められなかったか
const tap = (el: Element, who: object, at: At) => {
  press(el, who, at)
  lift(el, who, at)
  return fireEvent.click(el, { ...at, detail: 1 })
}
// マウスを絵文字の上に乗せる（札が出る）
const hover = (el: Element, who: object = mouse) => {
  document.elementFromPoint = () => el
  fireEvent.pointerMove(document.body, { ...who, clientX: 5, clientY: 5, movementX: 1, buttons: 0 })
  fireEvent.pointerOver(el, { ...who, clientX: 20, clientY: 20, buttons: 0 })
  fireEvent.pointerMove(el, { ...who, clientX: 21, clientY: 20, movementX: 1, buttons: 0 })
}
const longPress = (el: Element) => {
  press(el, finger, { clientX: 20, clientY: 20 })
  act(() => vi.advanceTimersByTime(500))
  lift(el, finger, { clientX: 20, clientY: 20 })
}
const keyTip = (id = '👍') => {
  fireEvent.keyDown(document.body, { key: 'Tab' })
  act(() => get(id).focus())
}
const realMatches = Element.prototype.matches

beforeEach(() => {
  vi.useFakeTimers()
  opened.mockClear()
  pressed.mockClear()
  Element.prototype.matches = function (this: Element, s: string) {
    return s === ':focus-visible' ? this === document.activeElement : realMatches.call(this, s)
  } as typeof realMatches
})
const show = () => {
  const view = render(
    <>
      <List name="main" />
      <button data-testid="other">ほかのボタン</button>
      <div data-testid="picker" className="emoji-picker" />
      <div className="msg-new-wrap">
        <button data-testid="notice">↓</button>
      </div>
    </>,
  )
  get('main').getBoundingClientRect = () => rect(0, 0, 500, 500)
  for (const e of ['👍', '🎉']) {
    get(`tip-${e}`).getBoundingClientRect = () => rect(100, 100, 300, 140)
  }
  return view
}
afterEach(() => {
  Element.prototype.matches = realMatches
  delete (document as Partial<Document>).elementFromPoint
  vi.useRealTimers()
})

describe('札の上の押し（Q-716）', () => {
  it('キーの札を指で押すと、札が閉じるだけ。フォーカスは動かさない', () => {
    show()
    keyTip()
    press(get('tip-👍'), finger, IN)
    lift(get('tip-👍'), finger, IN)
    expect(fireEvent.mouseDown(get('tip-👍'), IN)).toBe(false)
    expect(fireEvent.click(get('tip-👍'), { ...IN, detail: 1 })).toBe(false)
    expect(by()).toBe('touch')
  })

  it('マウスの札（下の物に当たる）を指で押しても、下のリンクは開かない', () => {
    show()
    hover(get('👍'))
    tap(get('link'), finger, IN)
    expect(opened).not.toHaveBeenCalled()
    // 0.5 秒たてば開く
    vi.advanceTimersByTime(501)
    tap(get('link'), finger, IN)
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('札の上の中クリック・右クリックのメニューは止める。ほかの所は止めない', () => {
    show()
    keyTip()
    press(get('tip-👍'), mouse, IN)
    expect(fireEvent.contextMenu(get('tip-👍'), IN)).toBe(false)
    expect(fireEvent(get('tip-👍'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, ...IN }))).toBe(false)
    lift(get('tip-👍'), mouse, IN)
    // 札を押したあと、ほかの所を押して出したメニュー
    press(get('other'), mouse, OUT)
    expect(fireEvent.contextMenu(get('other'), OUT)).toBe(true)
    expect(fireEvent.mouseDown(get('other'), OUT)).toBe(true)
  })

  it('札の上の長押しは、下の物の長押しにしない', () => {
    show()
    hover(get('👍'))
    press(get('🎉'), finger, IN)
    act(() => vi.advanceTimersByTime(500))
    expect(document.querySelector('[data-tip-open]')).toBeNull()
  })

  it.each([
    ['マウス', mouse],
    ['ペン', pen],
  ])('%s で乗せている絵文字そのものは、札が重なっていても押せる', (_, who) => {
    show()
    hover(get('👍'), who)
    tap(get('👍'), who, IN)
    expect(pressed).toHaveBeenCalledTimes(1)
  })

  it('札を長押しで閉じたあとも、0.5 秒以内の同じ所の押しは捨てる', () => {
    show()
    hover(get('👍'))
    press(get('link'), finger, IN)
    act(() => vi.advanceTimersByTime(600))
    lift(get('link'), finger, IN)
    fireEvent.click(get('link'), { ...IN, detail: 1 })
    vi.advanceTimersByTime(100)
    tap(get('link'), finger, IN)
    expect(opened).not.toHaveBeenCalled()
  })

  it.each([
    ['指', finger],
    ['ペン', pen],
  ])('%s で押さえている間に窓のフォーカスだけが移っても、下のリンクは開かない', (_, who) => {
    show()
    hover(get('👍'))
    press(get('link'), who, IN)
    fireEvent.blur(window)
    lift(get('link'), who, IN)
    fireEvent.click(get('link'), { ...IN, detail: 1 })
    expect(opened).not.toHaveBeenCalled()
  })

  it('札を押して離しても click が来なかった時、1 秒たってからの click は捨てない', () => {
    show()
    hover(get('👍'))
    press(get('link'), finger, IN)
    lift(get('link'), finger, IN)
    vi.advanceTimersByTime(1001)
    fireEvent.click(get('link'), { ...IN, detail: 1 })
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('マウスを離した合図が来なかったあと、キーで出したメニューは捨てない', () => {
    show()
    keyTip()
    press(get('tip-👍'), mouse, IN)
    fireEvent.blur(window)
    expect(fireEvent.contextMenu(get('other'), OUT)).toBe(true)
  })

  it('札の下にある「新しいメッセージ ↓」の丸も押さない', () => {
    show()
    hover(get('👍'))
    expect(tap(get('notice'), finger, IN)).toBe(false)
  })

  it('指で札を押している間に、マウスでほかを押しても、離した指の click で下のリンクは開かない', () => {
    show()
    hover(get('👍'))
    press(get('link'), finger, IN)
    press(get('other'), mouse, OUT)
    lift(get('other'), mouse, OUT)
    expect(fireEvent.click(get('other'), { ...OUT, detail: 1 })).toBe(true)
    lift(get('link'), finger, IN)
    fireEvent.click(get('link'), { ...IN, detail: 1 })
    expect(opened).not.toHaveBeenCalled()
  })

  it('右クリックのメニューなどのあと、マウスが動かないまま押して出た札でも、指で押した下のリンクは開かない', () => {
    show()
    hover(get('other'))
    // マウスは絵文字の上へ来たが、動いた合図は届いていない
    document.elementFromPoint = (x) => (x === 60 ? get('👍') : get('other'))
    press(get('👍'), mouse, { clientX: 60, clientY: 20 })
    lift(get('👍'), mouse, { clientX: 60, clientY: 20 })
    tap(get('link'), finger, IN)
    expect(opened).not.toHaveBeenCalled()
  })
})

describe('ほかの押しを、黙って捨てない', () => {
  it.each([
    ['マウス', mouse],
    ['ペン', pen],
  ])('%s で札を押さえたまま（離した合図が来なくても）、指の長押しで札が出る', (_, who) => {
    show()
    keyTip()
    press(get('tip-👍'), who, IN)
    longPress(get('🎉'))
    expect(document.querySelector('[data-tip-open]')).toBe(get('🎉').closest('.reaction-wrap'))
    expect(by()).toBe('touch')
  })

  it('離した合図の来なかった指のあと、次の指の長押しで札が出る', () => {
    show()
    keyTip()
    press(get('tip-👍'), { ...finger, pointerId: 77 }, IN)
    longPress(get('🎉'))
    expect(document.querySelector('[data-tip-open]')).not.toBeNull()
  })

  it('離した合図の来なかった指のあと、次の指で同じ場所を長押ししたメニューは止めない', () => {
    show()
    keyTip()
    press(get('tip-👍'), { ...finger, pointerId: 77 }, IN)
    press(get('other'), finger, OUT)
    const menu = new PointerEvent('contextmenu', { bubbles: true, cancelable: true, pointerType: 'touch', ...IN })
    expect(fireEvent(get('other'), menu)).toBe(true)
  })

  it('離した合図の来なかった指のあと、マウスだけを使っても、同じ場所の押し・メニュー・文字の選択は止めない', () => {
    show()
    keyTip()
    press(get('tip-👍'), finger, IN)
    fireEvent.blur(window)
    // マウスでほかの所を押して、札は消えている
    tap(get('other'), mouse, OUT)
    press(get('link'), mouse, IN)
    expect(fireEvent.mouseDown(get('link'), IN)).toBe(true)
    expect(fireEvent.contextMenu(get('link'), IN)).toBe(true)
    lift(get('link'), mouse, IN)
    fireEvent.click(get('link'), { ...IN, detail: 1 })
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['「戻る」で画面が替わったら', () => window.dispatchEvent(new PopStateEvent('popstate'))],
    ['札のあった一覧だけがなくなったら', () => get('thread').parentElement?.remove()],
  ])('札を押したあと、%s、同じ場所の押しは捨てない', (_, change) => {
    render(<List name="other-list" />)
    const shell = document.createElement('div')
    document.body.append(shell)
    const view = render(<List name="thread" />, { container: shell })
    const thread = get('thread')
    thread.getBoundingClientRect = () => rect(0, 0, 500, 500)
    const emoji = thread.querySelector('.reaction') as HTMLElement
    ;(thread.querySelector('.reaction-tip') as HTMLElement).getBoundingClientRect = () => rect(100, 100, 300, 140)
    hover(emoji)
    tap(thread.querySelector('a') as HTMLElement, finger, IN)
    expect(opened).not.toHaveBeenCalled()
    change()
    vi.advanceTimersByTime(100)
    tap(get('other-list').querySelector('a') as HTMLElement, finger, IN)
    expect(opened).toHaveBeenCalledTimes(1)
    view.unmount()
    shell.remove()
  })

  it('札を押したあと、ほかの所を押したら、同じ場所の次の押しは捨てない', () => {
    show()
    keyTip()
    tap(get('tip-👍'), finger, IN)
    vi.advanceTimersByTime(100)
    tap(get('other'), finger, OUT)
    vi.advanceTimersByTime(100)
    tap(get('link'), finger, IN)
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('札を押したあと、ひとりでに別の画面へ替わったら、同じ場所のボタンの押しは捨てない', () => {
    const view = show()
    hover(get('👍'))
    tap(get('link'), finger, IN)
    expect(opened).not.toHaveBeenCalled()
    view.rerender(<button data-testid="login" onClick={opened} />)
    vi.advanceTimersByTime(100)
    tap(get('login'), finger, IN)
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('札の上に重なっている部品の押しは捨てない', () => {
    show()
    hover(get('👍'))
    expect(tap(get('picker'), finger, IN)).toBe(true)
    keyTip()
    expect(tap(get('picker'), finger, IN)).toBe(true)
  })

  it('札を押した直後でも、読み上げの道具などが送る click だけの押しは捨てない', () => {
    show()
    keyTip()
    press(get('tip-👍'), mouse, IN)
    lift(get('tip-👍'), mouse, IN)
    // 読み上げの道具・キーの click は detail が 0
    fireEvent.click(get('link'), { clientX: 0, clientY: 0, detail: 0 })
    expect(opened).toHaveBeenCalledTimes(1)
  })
})

describe('番の替わり方のつなぎ（Q-715・Q-717）', () => {
  it('キーを押したままマウスを動かしても、押し続けの合図でキーの番に戻さない（札がちらつく）', () => {
    show()
    fireEvent.keyDown(document.body, { key: 'Shift' })
    expect(by()).toBe('key')
    hover(get('👍'))
    expect(by()).toBe('mouse')
    fireEvent.keyDown(document.body, { key: 'Shift', repeat: true })
    expect(by()).toBe('mouse')
  })

  it('絵文字に入った時の合図（上に来た → 動いた。同じ場所）でも、マウスの番に替える', () => {
    show()
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 5, clientY: 5, movementX: 1, buttons: 0 })
    fireEvent.keyDown(document.body, { key: 'a' })
    fireEvent.pointerOver(get('👍'), { ...mouse, clientX: 20, clientY: 20, buttons: 0 })
    fireEvent.pointerMove(get('👍'), { ...mouse, clientX: 20, clientY: 20, buttons: 0 })
    expect(by()).toBe('mouse')
  })

  it('動いた合図なしで押したあと、止まったままのマウスの合図（Safari）では、キーの札を消さない', () => {
    show()
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 5, clientY: 5, movementX: 1, buttons: 0 })
    tap(get('other'), mouse, OUT)
    keyTip()
    fireEvent.pointerMove(get('other'), { ...mouse, ...OUT, buttons: 0 })
    expect(by()).toBe('key')
  })

  it('マウスが窓の外へ出たら、前の場所の札で押しを捨てない', () => {
    show()
    hover(get('👍'))
    fireEvent.pointerOut(get('👍'), { ...mouse, relatedTarget: null })
    tap(get('link'), finger, IN)
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('画面の外から、キーで絵文字へ入ってきたら、キーの番にする', () => {
    show()
    tap(get('other'), mouse, OUT)
    // 画面の中でフォーカスが動いただけなら替えない
    act(() => get('👍').focus())
    expect(by()).toBe('mouse')
    fireEvent.blur(window)
    act(() => get('🎉').focus())
    expect(by()).toBe('key')
  })

  it('窓を離れている間にアプリがフォーカスを移していたら、戻った時に替えない', () => {
    show()
    tap(get('other'), mouse, OUT)
    act(() => get('👍').focus())
    fireEvent.blur(window)
    // 離れている間は、フォーカスの合図なしで場所だけが替わる
    const now = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(get('🎉'))
    // fireEvent.focus は focusin も送るので、窓の合図だけを送る
    window.dispatchEvent(new FocusEvent('focus'))
    fireEvent.focusIn(get('🎉'))
    now.mockRestore()
    expect(by()).toBe('mouse')
  })

  it('開いた直後、マウスが動かなくても、上に来た合図で場所が分かれば札を出す', () => {
    show()
    expect(by()).toBeUndefined()
    fireEvent.pointerOver(get('👍'), { ...mouse, clientX: 20, clientY: 20, buttons: 0 })
    expect(by()).toBe('mouse')
  })
})
