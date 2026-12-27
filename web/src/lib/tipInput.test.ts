import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dropMenuIfOnTip,
  forgetTipPress,
  isPressOnTip,
  REPRESS_MS,
  resetTipInputForTest,
  tipOnClick,
  tipOnFocusIn,
  tipOnKeyDown,
  tipOnLongPressShown,
  tipOnMouseDown,
  tipOnPointerCancel,
  tipOnPointerDown,
  tipOnPointerMove,
  tipOnPointerOut,
  tipOnPointerOver,
  tipOnPointerUp,
  tipOnWindowBlur,
  tipOnWindowFocus,
  watchTipClose,
} from './tipInput.ts'

// 「誰が付けたか」の札を、最後に使ったものの分だけ出す（Q-715〜Q-717・L-137）。
// 本物の置き場と順番は、実物のブラウザーで確かめた（docs/matrix-one-tip.md）。ここは、番の替わり方と、時間の境目を守る。

let a: HTMLButtonElement
let b: HTMLButtonElement
let input: HTMLTextAreaElement
let closed = 0
let stopWatch = () => {}
// jsdom は :focus-visible をまねないことがあるので、ここで決める。
let keyFocus = true
const realMatches = Element.prototype.matches

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, x: left, y: top, width: right - left, height: bottom - top, toJSON: () => null }) as DOMRect

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = `
    <div class="ws-messages">
      <span class="reaction-wrap"><button class="reaction" id="a"></button><span class="reaction-tip-box"><span class="reaction-tip"></span></span></span>
      <span class="reaction-wrap"><button class="reaction" id="b"></button><span class="reaction-tip-box"><span class="reaction-tip"></span></span></span>
    </div><textarea></textarea>`
  document.querySelector('.ws-messages')!.getBoundingClientRect = () => rect(0, 0, 500, 500)
  document.querySelectorAll('.reaction-tip').forEach((t) => (t.getBoundingClientRect = () => rect(100, 100, 300, 140)))
  a = document.querySelector('#a')!
  b = document.querySelector('#b')!
  input = document.querySelector('textarea')!
  keyFocus = true
  Element.prototype.matches = (function (this: Element, s: string) {
    return s === ':focus-visible' ? keyFocus && this === document.activeElement : realMatches.call(this, s)
  }) as typeof realMatches
  closed = 0
  stopWatch = watchTipClose(() => closed++)
})
afterEach(() => {
  stopWatch()
  Element.prototype.matches = realMatches
  resetTipInputForTest()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

const by = () => document.documentElement.dataset.tipBy ?? 'mouse'
const pointer = (x: number, y: number, more: Partial<PointerEvent> = {}) =>
  ({ clientX: x, clientY: y, pointerType: 'mouse', pointerId: 1, isPrimary: true, buttons: 0, movementX: 0, movementY: 0, target: document.querySelector('.ws-messages'), ...more }) as PointerEvent
const finger = (x: number, y: number, more: Partial<PointerEvent> = {}) => pointer(x, y, { pointerType: 'touch', pointerId: 5, ...more })
const key = (k: string, more: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { key: k, cancelable: true, ...more })
  const stop = vi.spyOn(e, 'stopPropagation')
  tipOnKeyDown(e)
  return e.defaultPrevented && stop.mock.calls.length > 0
}
const click = (detail = 1) => {
  const e = new MouseEvent('click', { cancelable: true, detail })
  return tipOnClick(e) && e.defaultPrevented
}
const focus = (el: HTMLElement) => {
  el.focus()
  tipOnFocusIn({ target: el } as unknown as FocusEvent)
}
const moveMouse = (x = 400, y = 400) => {
  tipOnPointerMove(pointer(x - 5, y, { movementX: 5 }))
  tipOnPointerMove(pointer(x, y))
}
// キーで a に止まって、札が出ている形
const keyTip = () => {
  a.focus()
  key('Tab')
}

describe('番の替わり方（Q-715）', () => {
  it('開いた直後は、マウスの場所を合図で聞くまで、どの札も出さない（印を付けない）', () => {
    // Firefox は、読み直した直後、合図を出さないまま :hover だけを効かせることがある。
    expect(document.documentElement.dataset.tipBy).toBeUndefined()
    tipOnPointerOver(pointer(400, 400))
    expect(document.documentElement.dataset.tipBy).toBe('mouse')
  })

  it('止まっているマウスの合図でも、まだ何も使っていなければ場所が分かるので出す。キーの番は替えない', () => {
    tipOnPointerMove(pointer(400, 400))
    expect(document.documentElement.dataset.tipBy).toBe('mouse')
    resetTipInputForTest()
    key('a')
    tipOnPointerOver(pointer(400, 400))
    tipOnPointerMove(pointer(400, 400))
    expect(by()).toBe('key')
  })

  it('キー・マウス・長押しで替わる', () => {
    key('a')
    expect(by()).toBe('key')
    moveMouse()
    expect(by()).toBe('mouse')
    tipOnLongPressShown()
    expect(by()).toBe('touch')
  })

  it('長押しの札は、キー・マウスの動き・マウスの押しで捨てる。指の押しでは捨てない', () => {
    for (const [use, want] of [[() => key('a'), 1], [() => moveMouse(), 1], [() => tipOnPointerDown(pointer(400, 400)), 1], [() => tipOnPointerDown(finger(400, 400)), 0]] as const) {
      resetTipInputForTest()
      closed = 0
      tipOnLongPressShown()
      use()
      expect(closed).toBe(want)
    }
  })

  it('場所の変わらないマウスの合図は数えない（Safari は、止まっていても出す）', () => {
    moveMouse(400, 400)
    key('a')
    tipOnPointerMove(pointer(400, 400))
    expect(by()).toBe('key')
    tipOnPointerMove(pointer(401, 400))
    expect(by()).toBe('mouse')
  })

  it('浮かせたペンはマウスと同じ。押したあとに浮いただけなら、指の番のまま（Q-410）', () => {
    key('a')
    tipOnPointerMove(pointer(10, 10, { pointerType: 'pen', movementX: 1 }))
    expect(by()).toBe('mouse')
    tipOnPointerDown(pointer(10, 10, { pointerType: 'pen' }))
    tipOnPointerMove(pointer(20, 20, { pointerType: 'pen' }))
    expect(by()).toBe('touch')
  })

  it('フォーカスが動いただけでは替えない。画面の外から、別のボタンへ入った時だけキーの番にする', () => {
    focus(input)
    moveMouse()
    focus(a)
    expect(by()).toBe('mouse')
    tipOnWindowBlur()
    focus(a)
    expect(by()).toBe('mouse')
    tipOnWindowBlur()
    focus(b)
    expect(by()).toBe('key')
  })
})

describe('窓を離れている間に、アプリがフォーカスを移した', () => {
  it('戻った時の focusin では替えない。戻ったあと、キーで別のボタンへ入ったら替える', () => {
    moveMouse()
    a.focus()
    tipOnWindowBlur()
    b.focus()
    tipOnWindowFocus()
    focus(b)
    expect(by()).toBe('mouse')
    tipOnWindowBlur()
    tipOnWindowFocus()
    focus(a)
    expect(by()).toBe('key')
  })

  it('戻った時にフォーカスがどこにもなくても、同じボタンへ戻っただけなら替えない', () => {
    a.focus()
    moveMouse()
    tipOnWindowBlur()
    a.blur()
    tipOnWindowFocus()
    focus(a)
    expect(by()).toBe('mouse')
  })
})

describe('Esc（Q-717）', () => {
  it('キーの札・長押しの札が見えていれば、札だけを閉じて、だれにも渡さない。次の Esc は渡す', () => {
    keyTip()
    expect(key('Escape')).toBe(true)
    expect(by()).toBe('none')
    expect(key('Escape')).toBe(false)
    a.closest('.reaction-wrap')!.setAttribute('data-tip-open', 'true')
    input.focus()
    tipOnLongPressShown()
    expect(key('Escape')).toBe(true)
    expect(closed).toBe(1)
  })

  it('押し続けは、2 回目から捨てる', () => {
    expect(key('Escape')).toBe(false)
    expect(key('Escape', { repeat: true })).toBe(true)
  })

  it.each([
    ['マウスの札', () => moveMouse()],
    ['変換中', () => undefined],
    ['一覧の外', () => a.parentElement!.querySelectorAll('.reaction-tip').forEach((t) => (t.getBoundingClientRect = () => rect(100, -60, 300, 0)))],
    ['隠れた列（大きさ 0）', () => (document.querySelector('.ws-messages')!.getBoundingClientRect = () => rect(0, 0, 0, 0))],
    ['返事待ち', () => a.closest('.reaction-wrap')!.setAttribute('data-waiting', 'true')],
  ])('%s では横取りしない', (name, change) => {
    keyTip()
    change()
    expect(key('Escape', { isComposing: name === '変換中' })).toBe(false)
  })

  it('閉じた札は、キーを押しても、窓から戻っても出し直さない。フォーカスが動けば出す', () => {
    keyTip()
    key('Escape')
    key('Shift')
    tipOnWindowBlur()
    focus(a)
    expect(by()).toBe('none')
    key('Tab')
    focus(b)
    expect(by()).toBe('key')
  })
})

describe('札の上の押し（Q-716）', () => {
  it('札の上なら click・中クリック・メニューを捨てる。外なら捨てない', () => {
    keyTip()
    tipOnPointerDown(finger(200, 120))
    const menu = new MouseEvent('contextmenu', { cancelable: true, clientX: 200, clientY: 120 })
    dropMenuIfOnTip(menu)
    expect(menu.defaultPrevented).toBe(true)
    tipOnPointerUp(finger(200, 120))
    expect(click()).toBe(true)
    expect(click()).toBe(false)
    keyTip()
    vi.advanceTimersByTime(REPRESS_MS + 1)
    tipOnPointerDown(finger(200, 141))
    tipOnPointerUp(finger(200, 141))
    expect(click()).toBe(false)
  })

  it.each([
    [REPRESS_MS, true],
    [REPRESS_MS + 1, false],
  ])('離して %i ミリ秒あとの、同じ所の 2 回目を捨てるか：%s', (ms, dropped) => {
    keyTip()
    tipOnPointerDown(finger(200, 120))
    vi.advanceTimersByTime(400)
    tipOnPointerUp(finger(200, 120))
    click()
    vi.advanceTimersByTime(ms)
    tipOnPointerDown(finger(200, 120))
    tipOnPointerUp(finger(200, 120))
    expect(click()).toBe(dropped)
  })

  it('click が来なければ、1 秒で覚えを捨てる', () => {
    keyTip()
    tipOnPointerDown(finger(200, 120))
    tipOnPointerUp(finger(200, 120))
    vi.advanceTimersByTime(1000)
    expect(isPressOnTip()).toBe(true)
    vi.advanceTimersByTime(1)
    expect(isPressOnTip()).toBe(false)
  })

  it('スクロールになったら、すぐ覚えを捨てる。窓を離れただけなら残す（離した合図と click は、この画面に来る）', () => {
    keyTip()
    tipOnPointerDown(finger(200, 120))
    tipOnPointerCancel(finger(200, 120))
    expect(isPressOnTip()).toBe(false)
    keyTip()
    tipOnPointerDown(pointer(200, 120))
    tipOnWindowBlur()
    expect(isPressOnTip()).toBe(true)
    keyTip()
    tipOnPointerDown(finger(200, 120))
    tipOnWindowBlur()
    expect(isPressOnTip()).toBe(true)
  })

  it('離した合図が届かず、マウスがボタンなしで動いたら、覚えを捨てる', () => {
    keyTip()
    tipOnPointerDown(pointer(200, 120))
    tipOnPointerMove(pointer(210, 120, { buttons: 0 }))
    expect(isPressOnTip()).toBe(false)
  })

  it('指で札を押している間に、マウスの click が来ても、指の覚えは残す', () => {
    keyTip()
    tipOnPointerDown(finger(200, 120))
    tipOnPointerDown(pointer(400, 400))
    tipOnPointerUp(pointer(400, 400))
    expect(click()).toBe(false)
    tipOnPointerUp(finger(200, 120))
    expect(click()).toBe(true)
  })

  it('押している途中のキー（Ctrl の押し続けなど）では、覚えを消さない。離したあとのキーでも消さない（Enter の click だけ通す。L-144）', () => {
    keyTip()
    tipOnPointerDown(pointer(200, 120))
    key('Control', { repeat: true })
    tipOnPointerUp(pointer(200, 120))
    expect(click()).toBe(true)
    keyTip()
    tipOnPointerDown(finger(200, 120))
    tipOnPointerUp(finger(200, 120))
    key('Enter')
    expect(click(0)).toBe(false)
    expect(click()).toBe(true)
  })

  it('札を押しても、フォーカスを動かさない', () => {
    keyTip()
    tipOnPointerDown(pointer(200, 120))
    const down = new MouseEvent('mousedown', { cancelable: true, clientX: 200, clientY: 120 })
    tipOnMouseDown(down)
    expect(down.defaultPrevented).toBe(true)
  })
})

describe('マウスを乗せる仕組みのない画面・浮かせたペン', () => {
  // マウスの場所に a がある形
  const hoverA = (type: string) => {
    document.elementFromPoint = () => a
    tipOnPointerOver(pointer(20, 20, { pointerType: type }))
    tipOnPointerMove(pointer(21, 20, { pointerType: type, movementX: 1 }))
  }
  afterEach(() => {
    vi.unstubAllGlobals()
    delete (document as Partial<Document>).elementFromPoint
  })
  it('乗せて出せる画面では、札の上の指の押しを捨てる', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    hoverA('mouse')
    tipOnPointerDown(finger(200, 120))
    expect(isPressOnTip()).toBe(true)
  })
  it('乗せても札の出ない画面では、札があるはずの所の押しを捨てない', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    hoverA('pen')
    tipOnPointerDown(finger(200, 120))
    expect(isPressOnTip()).toBe(false)
  })
  it.each(['mouse', 'pen'])('%s が画面から離れたあとは、前の場所の札で押しを捨てない', (type) => {
    hoverA(type)
    tipOnPointerOut(pointer(21, 20, { pointerType: type, relatedTarget: null }))
    tipOnPointerDown(finger(200, 120))
    expect(isPressOnTip()).toBe(false)
  })
})

// 出来事を混ぜた順に続けて、1 手ごとに決まりが守られているかを見る（docs/matrix-one-tip.md の B21 と同じ考え）。
describe('混ぜた順', () => {
  afterEach(() => {
    delete (document as Partial<Document>).elementFromPoint
  })
  it.each([1, 7, 21, 99, 1234])('種 %i：隠れたものは押せず、見えていない時の押しと Esc は止めない', (seed) => {
    let x = seed
    const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n
    let mouse: HTMLElement | null = null
    let open: HTMLElement | null = null
    const show = (el: HTMLElement | null) => {
      open?.closest('.reaction-wrap')!.removeAttribute('data-tip-open')
      open = el
      el?.closest('.reaction-wrap')!.setAttribute('data-tip-open', '')
    }
    const stop = watchTipClose(() => show(null))
    // マウスは、a の上（20,20）・b の上（40,20）・何もない所（400,400）
    document.elementFromPoint = (px) => (px === 20 ? a : px === 40 ? b : document.body)
    const focused = () => (document.activeElement === a || document.activeElement === b ? document.activeElement : null)
    // CSS と同じ決まりで、いま見えている札
    const shown = () => {
      const way = document.documentElement.dataset.tipBy
      return way === 'mouse' ? mouse : way === 'key' ? focused() : way === 'touch' ? open : null
    }
    // 札を押して閉じた直後の 0.5 秒は、見えていなくても同じ所を捨てる
    let quietUntil = -1
    const did = { 札を押す: 0, 外を押す: 0, 札のEsc: 0, 素通しのEsc: 0 }
    for (let i = 0; i < 400; i++) {
      const what = `種 ${seed} の ${i} 手目`
      const k = rnd(9)
      if (k <= 1) {
        mouse = [a, b, null][rnd(3)]
        const at = mouse === a ? 20 : mouse === b ? 40 : 400
        moveMouse(at, mouse ? 20 : 400)
      } else if (k === 2) {
        const el = [a, b, input][rnd(3)]
        key('Tab')
        focus(el)
      } else if (k === 3) {
        key('x')
        quietUntil = -1
      } else if (k === 4) {
        const el = [a, b][rnd(2)]
        tipOnPointerDown(finger(20, 20, { target: el }))
        vi.advanceTimersByTime(500)
        show(el)
        tipOnLongPressShown()
        expect(shown(), what).toBe(el)
        tipOnPointerUp(finger(20, 20))
        // 長押しのあとの click は lib/longPress.ts が捨てて、覚えも消す
        forgetTipPress()
        quietUntil = -1
      } else if (k <= 6) {
        const inTip = rnd(2) === 0
        const at = inTip ? 200 : 400
        const y = inTip ? 120 : 400
        const covered = inTip && shown() !== null
        const quiet = inTip && Date.now() <= quietUntil
        tipOnPointerDown(finger(at, y))
        vi.advanceTimersByTime(30)
        tipOnPointerUp(finger(at, y))
        expect(click(), what).toBe(covered || quiet)
        if (covered) {
          expect(shown(), what).toBeNull()
          quietUntil = Date.now() + REPRESS_MS
          did.札を押す++
        } else if (!quiet) {
          // ほかを押したら、同じ所の次の押しは捨てない
          quietUntil = -1
          did.外を押す++
        }
      } else if (k === 7) {
        const own = shown() !== null && by() !== 'mouse'
        expect(key('Escape'), what).toBe(own)
        expect(shown(), what).toBeNull()
        quietUntil = -1
        did[own ? '札のEsc' : '素通しのEsc']++
      } else {
        vi.advanceTimersByTime([100, 700][rnd(2)])
      }
      if (k === 2) {
        quietUntil = -1
      }
    }
    stop()
    // どの手も本当に動いたこと（何も確かめずに通らないように）
    expect(Object.values(did).every((n) => n > 0), JSON.stringify(did)).toBe(true)
  })
})

describe('古いブラウザー', () => {
  it(':focus-visible を知らなくても、例外を出さない（画面全体の見張りを止めない）', () => {
    key('Tab')
    a.focus()
    Element.prototype.matches = (function (this: Element, s: string) {
      if (s === ':focus-visible') throw new SyntaxError(s)
      return realMatches.call(this, s)
    }) as typeof realMatches
    expect(() => {
      tipOnPointerDown(finger(1, 1))
      tipOnFocusIn({ target: a } as unknown as FocusEvent)
    }).not.toThrow()
  })

  it(':has は使わない（知らないブラウザーでは、querySelector が例外になる）', () => {
    const code = readFileSync('src/lib/tipInput.ts', 'utf8').replace(/\/\/.*$/gm, '')
    expect(code).not.toContain(':has')
  })
})
