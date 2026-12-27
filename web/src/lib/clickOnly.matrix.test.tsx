import { act, createEvent, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { refocusAfterOutsidePress } from '../emoji/pickerClose.ts'
import { LONG_PRESS_MS, SWALLOW_AFTER_UP_MS, useLongPress } from './longPress.ts'
import { forgetOpenPartsForTest, RELEASE_WAIT_MS, useClosesOnOutside } from './outsidePress.ts'

// 長押しのあとに捨てる click は、指の離しの分だけ（L-144・Q-719）。docs/matrix-click-only.md の全マス。
// キーの Enter・click() は、指やマウスの合図なしに click だけを送る（detail が 0。3 つのブラウザーで測った）。
// Windows の読み上げの道具（UI Automation）は、Chromium ではマウスと同じ合図を全部送り（E8 と同じ）、
// Firefox では pointerdown を送らず、detail が 1・pointerType が空の click を送る（E11。どちらも実物で測った）。
// テストの名前の終わりは、一覧の「/行/列」か「/行」。

// どのボタンが何回動いたか
let n = { target: 0, other: 0 }
const onOtherClick = vi.fn()

function List({ name }: { name: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useLongPress(
    ref,
    () => true,
    () => onOtherClick(name),
    () => {},
  )
  const hit = () => {
    n.target++
  }
  return (
    <div className="ws-messages" ref={ref}>
      <div className="msg" data-msg-id="1" data-testid={`${name}-row`}>
        <a href="#x" data-testid={`${name}-link`} onClick={hit}>
          リンク
        </a>
        <span className="reaction-wrap">
          <button className="reaction" data-reaction="👍" data-testid={`${name}-reaction`} onClick={hit}>
            👍
          </button>
          <span className="reaction-tip-box">
            <span className="reaction-tip" data-testid={`${name}-tip`} />
          </span>
        </span>
        <div className="msg-actions">
          <button data-testid={`${name}-action`} onClick={hit}>
            編集
          </button>
        </div>
      </div>
    </div>
  )
}

const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement
const rect = (l: number, t: number, r: number, b: number) => ({ left: l, top: t, right: r, bottom: b, x: l, y: t, width: r - l, height: b - t, toJSON: () => null }) as DOMRect
const IN = { clientX: 200, clientY: 120 }
const OUT = { clientX: 400, clientY: 400 }
const finger = { pointerType: 'touch', pointerId: 5, isPrimary: true }
const finger2 = { pointerType: 'touch', pointerId: 6, isPrimary: false }
const pen = { pointerType: 'pen', pointerId: 9, isPrimary: true }
// マウスの番号は、わざと指と同じにする（重なることがある）
const mouse = { pointerType: 'mouse', pointerId: 5, isPrimary: true }
type Who = typeof finger

const adv = (ms: number) => act(() => vi.advanceTimersByTime(ms))
const down = (id: string, who: Who = finger, at = OUT) => fireEvent.pointerDown(get(id), { ...who, ...at, buttons: 1 })
const up = (id: string, who: Who = finger, at = OUT) => fireEvent.pointerUp(get(id), { ...who, ...at, buttons: 0 })
const pointerClick = (id: string) => fireEvent.click(get(id), { detail: 1 })
const toolClick = (id = 'other') => fireEvent.click(get(id), { detail: 0 })
// Firefox で、Windows の読み上げの道具が押した形
const firefoxToolClick = (id = 'other') => {
  fireEvent.mouseDown(get(id), { detail: 1 })
  fireEvent.mouseUp(get(id), { detail: 1 })
  const e = createEvent.click(get(id), { detail: 1 })
  Object.defineProperty(e, 'pointerType', { value: '' })
  fireEvent(get(id), e)
}
// キーで絵文字に止まり、札が出ている形
const keyTip = () => {
  fireEvent.keyDown(document.body, { key: 'Tab' })
  act(() => get('main-reaction').focus())
}
const mark = () => document.documentElement.dataset.input
const mouseOver = (id: string | null) => {
  document.elementFromPoint = () => (id === null ? null : get(id))
  fireEvent.pointerMove(document.body, { ...mouse, clientX: 5, clientY: 5, movementX: 1, buttons: 0 })
}

const realMatches = Element.prototype.matches
beforeEach(() => {
  vi.useFakeTimers()
  n = { target: 0, other: 0 }
  onOtherClick.mockClear()
  // テストの環境は :focus-visible を知らないので、フォーカスのあるものとする。
  Element.prototype.matches = function (this: Element, s: string) {
    return s === ':focus-visible' ? this === document.activeElement : realMatches.call(this, s)
  } as typeof realMatches
  // スレッドの列と並べて出す
  render(
    <>
      <List name="main" />
      <List name="thread" />
      <button data-testid="other" onClick={() => n.other++}>
        ほか
      </button>
    </>,
  )
  for (const name of ['main', 'thread']) {
    get(`${name}-tip`).getBoundingClientRect = () => rect(100, 100, 300, 140)
    get(`${name}-row`).parentElement!.getBoundingClientRect = () => rect(0, 0, 500, 500)
  }
})
afterEach(() => {
  Element.prototype.matches = realMatches
  vi.useRealTimers()
})

// 列：いまの状態。target＝指が押している物。held＝まだ指を置いている。keeps＝離しの click で target が動くか。
type State = { key: string; name: string; target: string; held: boolean; moves: number; enter: () => void }
const STATES: State[] = [
  { key: 'S0', name: '何も待っていない', target: 'main-reaction', held: false, moves: 1, enter: () => {} },
  {
    key: 'S1',
    name: '長押しで、指を置いたまま',
    target: 'main-reaction',
    held: true,
    moves: 0,
    enter: () => {
      down('main-reaction')
      adv(LONG_PRESS_MS)
    },
  },
  {
    key: 'S2',
    name: '長押しして離した直後',
    target: 'main-reaction',
    held: false,
    moves: 0,
    enter: () => {
      down('main-reaction')
      adv(LONG_PRESS_MS)
      up('main-reaction')
      adv(200)
    },
  },
  {
    key: 'S3',
    name: '長押しして離し、1 秒を過ぎた',
    target: 'main-reaction',
    held: false,
    moves: 1,
    enter: () => {
      down('main-reaction')
      adv(LONG_PRESS_MS)
      up('main-reaction')
      adv(SWALLOW_AFTER_UP_MS + 1)
    },
  },
  {
    key: 'S4',
    name: '見えていない操作のボタンを指で押して離した直後',
    target: 'main-action',
    held: false,
    moves: 0,
    enter: () => {
      down('main-action')
      adv(50)
      up('main-action')
    },
  },
  {
    key: 'S5',
    name: 'マウスで見えている操作のボタンに、指を置いたまま',
    target: 'main-action',
    held: true,
    moves: 1,
    enter: () => {
      mouseOver('main-row')
      down('main-action')
      adv(50)
      expect(mark()).toBe('mouse')
    },
  },
  {
    key: 'S6',
    name: 'マウスで見えている操作のボタンを、指で押して離した直後',
    target: 'main-action',
    held: false,
    moves: 1,
    enter: () => {
      mouseOver('main-row')
      down('main-action')
      adv(50)
      up('main-action')
      expect(mark()).toBe('mouse')
    },
  },
  {
    key: 'S7',
    name: '札を指で押して離した直後',
    target: 'main-link',
    held: false,
    moves: 0,
    enter: () => {
      keyTip()
      down('main-link', finger, IN)
      adv(50)
      up('main-link', finger, IN)
    },
  },
  {
    key: 'S8',
    name: '見えていない操作のボタンに、指を置いたまま',
    target: 'main-action',
    held: true,
    moves: 0,
    enter: () => {
      down('main-action')
      adv(50)
    },
  },
  {
    key: 'S9',
    name: '札に、指を置いたまま',
    target: 'main-link',
    held: true,
    moves: 0,
    enter: () => {
      keyTip()
      down('main-link', finger, IN)
      adv(50)
    },
  },
  {
    key: 'S10',
    name: '札を指で押して離し、1 秒を過ぎた',
    target: 'main-link',
    held: false,
    moves: 1,
    enter: () => {
      keyTip()
      down('main-link', finger, IN)
      adv(50)
      up('main-link', finger, IN)
      adv(SWALLOW_AFTER_UP_MS + 1)
    },
  },
]

// 指の離しの click（まだ置いていれば、離してから）
const releaseClick = (s: State) => {
  if (s.held) {
    up(s.target)
  }
  pointerClick(s.target)
}
const waitsMark = (s: State) => s.key === 'S5' || s.key === 'S6'
// 道具・キーの押しのあと、指の印がまだ付いていないこと（付くと CSS がボタンを消し、離しの click が外れる）
const markStays = (s: State) => {
  adv(10)
  if (waitsMark(s)) {
    expect(mark()).toBe('mouse')
  }
}

type Event = { key: string; name: string; when?: (s: State) => boolean; run: (s: State) => void; want: (s: State) => { target: number; other: number } }
const EVENTS: Event[] = [
  {
    key: 'E1',
    name: '道具で、ほかのボタンを押す',
    run: (s) => {
      toolClick()
      markStays(s)
      if (waitsMark(s)) {
        // 置いてから 1 秒ちょうどで付く（ここまでに 60ms たっている）
        adv(939)
        expect(mark()).toBe('mouse')
        adv(1)
        expect(mark()).toBe('touch')
      }
    },
    want: () => ({ target: 0, other: 1 }),
  },
  {
    key: 'E2',
    name: '道具で、続けて 2 回押す',
    run: (s) => {
      toolClick()
      toolClick()
      markStays(s)
    },
    want: () => ({ target: 0, other: 2 }),
  },
  { key: 'E3', name: '指の離しの click が来る', run: releaseClick, want: (s) => ({ target: s.moves, other: 0 }) },
  {
    key: 'E4',
    name: '道具で押したあと、指の離しの click が来る',
    run: (s) => {
      toolClick()
      markStays(s)
      releaseClick(s)
    },
    want: (s) => ({ target: s.moves, other: 1 }),
  },
  {
    key: 'E5',
    name: '指の離しの click のあと、道具で押す',
    run: (s) => {
      releaseClick(s)
      toolClick()
    },
    want: (s) => ({ target: s.moves, other: 1 }),
  },
  {
    key: 'E6',
    name: 'Enter で、ほかのボタンを押す',
    run: (s) => {
      fireEvent.keyDown(get('other'), { key: 'Enter' })
      toolClick()
      markStays(s)
    },
    want: () => ({ target: 0, other: 1 }),
  },
  {
    key: 'E7',
    name: 'Shift を押したあと、指の離しの click が来る',
    run: (s) => {
      fireEvent.keyDown(document.body, { key: 'Shift' })
      markStays(s)
      releaseClick(s)
    },
    want: (s) => ({ target: s.moves, other: 0 }),
  },
  {
    key: 'E8',
    name: 'マウスで、ほかのボタンを押す',
    run: (s) => {
      down('other', mouse)
      up('other', mouse)
      pointerClick('other')
      if (waitsMark(s)) {
        // マウスを使ったので、あとからも指の印は付かない
        adv(1000)
        expect(mark()).toBe('mouse')
      }
    },
    want: () => ({ target: 0, other: 1 }),
  },
  {
    key: 'E9',
    name: '別の指で、ほかのボタンを短く押す',
    run: (s) => {
      const who = s.held ? finger2 : finger
      down('other', who)
      adv(50)
      up('other', who)
      pointerClick('other')
    },
    want: () => ({ target: 0, other: 1 }),
  },
  {
    key: 'E10',
    name: 'スクロールになったあと、道具で押し、次の click も来る',
    when: (s) => s.held || s.key === 'S0',
    run: (s) => {
      if (!s.held) {
        down(s.target)
      }
      fireEvent.pointerCancel(get(s.target), finger)
      expect(mark()).toBe('touch')
      toolClick()
      pointerClick(s.target)
    },
    want: () => ({ target: 1, other: 1 }),
  },
  {
    key: 'E11',
    name: 'Firefox の道具（detail が 1）で押したあと、指の離しの click が来る',
    run: (s) => {
      firefoxToolClick()
      markStays(s)
      releaseClick(s)
    },
    want: (s) => ({ target: s.moves, other: 1 }),
  },
]

describe('長押しのあとに捨てる click（表 1）', () => {
  for (const e of EVENTS) {
    for (const s of STATES.filter((x) => e.when?.(x) ?? true)) {
      it(`${s.name}：${e.name} /${e.key}/${s.key}`, () => {
        s.enter()
        e.run(s)
        expect(n).toEqual(e.want(s))
        // 待っていた指の印は、いつかは付く（付かないと、指で触っているのに「乗せると出る」のまま）
        if (waitsMark(s) && ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E9', 'E10', 'E11'].includes(e.key)) {
          adv(1000)
          expect(mark()).toBe('touch')
        }
      })
    }
  }
})

describe('表 1 のほか', () => {
  const holdAndLift = (id = 'main-reaction', who: Who = finger) => {
    down(id, who)
    adv(LONG_PRESS_MS)
    up(id, who)
  }

  it('長押しした物そのものを道具で押すと動き、離しの click は捨てる /B1', () => {
    holdAndLift()
    toolClick('main-reaction')
    expect(n.target).toBe(1)
    pointerClick('main-reaction')
    expect(n.target).toBe(1)
  })

  it('道具の押しは「ほかの所の押し」として伝わり、どちらの列の出した物も閉じる /B2', () => {
    holdAndLift()
    toolClick()
    expect(onOtherClick.mock.calls.map((c) => c[0] as string)).toEqual(['main', 'thread'])
  })

  it('離しの click は「ほかの所の押し」として伝わらない（出した物が閉じない） /B3', () => {
    holdAndLift()
    pointerClick('main-reaction')
    expect(onOtherClick).not.toHaveBeenCalled()
  })

  it('ペンでも同じ /B4', () => {
    holdAndLift('main-reaction', pen)
    toolClick()
    pointerClick('main-reaction')
    expect(n).toEqual({ target: 0, other: 1 })
  })

  it('スレッドの列で長押しし、会話の列を道具で押す /B5', () => {
    holdAndLift('thread-reaction')
    toolClick('main-reaction')
    pointerClick('thread-reaction')
    expect(n.target).toBe(1)
  })

  it('離して 1 秒ちょうどまで：道具は動き、離しの click は捨てる /B6', () => {
    holdAndLift()
    adv(SWALLOW_AFTER_UP_MS)
    toolClick()
    pointerClick('main-reaction')
    expect(n).toEqual({ target: 0, other: 1 })
  })

  it('道具で押したボタンが、ほかの物を続けて押す（ファイルを選ぶ欄など）ときも、どちらも動く /B7', () => {
    get('other').addEventListener('click', () => get('main-link').click(), { once: true })
    holdAndLift()
    toolClick()
    expect(n).toEqual({ target: 1, other: 1 })
  })

  it('札を押した直後に、キーで出したメニューは止めない /B8', () => {
    keyTip()
    down('main-link', finger, IN)
    up('main-link', finger, IN)
    fireEvent.keyDown(document.body, { key: 'ContextMenu' })
    fireEvent.pointerMove(document.body, { ...mouse, clientX: 1, clientY: 1, movementX: 1 })
    let stopped = false
    const see = (e: globalThis.Event) => {
      stopped = e.defaultPrevented
    }
    get('main-link').addEventListener('contextmenu', see)
    const passed = fireEvent.contextMenu(get('main-link'), IN)
    expect(passed && !stopped).toBe(true)
  })

  it('指を置いたまま、キーと道具をくり返しても、離しの click は捨てる /B9', () => {
    down('main-reaction')
    adv(LONG_PRESS_MS)
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(document.body, { key: 'a', repeat: i > 0 })
      toolClick()
    }
    up('main-reaction')
    fireEvent.keyDown(document.body, { key: 'a' })
    pointerClick('main-reaction')
    expect(n).toEqual({ target: 0, other: 3 })
  })

  it('click が来ないまま、次に指で短く押すと動く /B10', () => {
    holdAndLift()
    fireEvent.keyDown(document.body, { key: 'a' })
    toolClick()
    down('main-reaction')
    adv(50)
    up('main-reaction')
    pointerClick('main-reaction')
    expect(n).toEqual({ target: 1, other: 1 })
  })

  // 離した合図が届かなかった指（Q-722）。ブラウザーは、次の指に同じ番号を使うことがある。
  describe('長押しのあと、離した合図が届かないまま、次に指で短く押すと動く', () => {
    for (const [name, pointerId] of [['同じ番号', 5], ['ちがう番号', 7]] as const) {
      it.each([['そのまま', false], ['間にキーを押す', true]] as const)(`${name}・%s`, (_name, key) => {
        down('main-reaction')
        adv(LONG_PRESS_MS + 5000)
        if (key) {
          fireEvent.keyDown(document.body, { key: 'Shift' })
        }
        const next = { ...finger, pointerId }
        down('main-reaction', next)
        adv(50)
        up('main-reaction', next)
        pointerClick('main-reaction')
        expect(n.target).toBe(1)
      })
    }

    // ペンを置いた時だけを見る。同じ番号のペンを離した後は、まだ正しくない（要件定義書の L-155）。
    it('番号が同じでもペンなら、置いただけでは、置いたままの指の印を消さない', () => {
      down('main-reaction')
      adv(LONG_PRESS_MS)
      down('other', { ...pen, pointerId: finger.pointerId })
      up('main-reaction')
      pointerClick('main-reaction')
      expect(n.target).toBe(0)
    })
  })

  // 続けて起きる順番：合図を混ぜて 600 通り流し、1 つごとに決まりを確かめる。
  it('合図の順番を混ぜても、道具の押しは必ず動き、長押しの離しは動かない /B11', () => {
    // 決まった種から作る乱数（落ちたら同じ順番で流し直せる）
    let seed = 144
    const pick = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * max)
    }
    const seen: Record<string, number> = {}
    const count = (k: string) => {
      seen[k] = (seen[k] ?? 0) + 1
    }
    mouseOver(null)
    for (let round = 0; round < 600; round++) {
      const trace: string[] = []
      // 離しの click を捨てるはずか。長押し・見えない操作・札の上なら捨てる。
      const kind = ['短い押し', '長押し', '見えない操作', '札'][pick(4)] as string
      let drops = kind !== '短い押し'
      const check = (label: string, act1: () => void, want: typeof n) => {
        const before = { ...n }
        act1()
        trace.push(label)
        count(label)
        expect({ target: n.target - before.target, other: n.other - before.other }, `${round}: ${trace.join(' → ')}`).toEqual(want)
      }
      const noise = (lifted: boolean) => {
        for (let k = pick(4); k > 0; k--) {
          const what = pick(lifted ? 8 : 7)
          if (what < 3) {
            fireEvent.keyDown(document.body, { key: ['Shift', 'a', 'Escape', 'Enter'][pick(4)] })
            trace.push('キー')
          } else if (what < 6) {
            check('道具', () => (pick(2) === 0 ? toolClick() : firefoxToolClick()), { target: 0, other: 1 })
          } else if (what === 6) {
            check('マウス', () => {
              down('other', mouse)
              up('other', mouse)
              pointerClick('other')
            }, { target: 0, other: 1 })
            // 離したあとに何かを置いたら、もう捨てない（今までどおりの例外）
            drops &&= !lifted
          } else {
            adv(SWALLOW_AFTER_UP_MS + 1)
            trace.push('1 秒を過ぎる')
            drops = false
          }
        }
      }
      // 前の回の覚え（同じ所の 2 回目・指の印の待ち）を持ちこさない
      adv(1500)
      act(() => (document.activeElement as HTMLElement | null)?.blur())
      const target = kind === '見えない操作' ? 'main-action' : kind === '札' ? 'main-link' : 'main-reaction'
      if (kind === '札') {
        keyTip()
      }
      const at = kind === '札' ? IN : OUT
      down(target, finger, at)
      adv(kind === '長押し' ? LONG_PRESS_MS : 50)
      trace.push(kind)
      noise(false)
      if (pick(5) === 0) {
        fireEvent.pointerCancel(get(target), { ...finger, ...at })
        trace.push('スクロール')
        drops = false
      } else {
        up(target, finger, at)
        trace.push('離す')
      }
      noise(true)
      if (pick(3) > 0) {
        check(drops ? '捨てる click' : '動く click', () => pointerClick(target), { target: drops ? 0 : 1, other: 0 })
        drops = false
      }
      noise(true)
    }
    // どの道も、本当に通ったこと
    for (const k of ['道具', 'マウス', '捨てる click', '動く click']) {
      expect(seen[k], k).toBeGreaterThan(100)
    }
  })

  // 外を押すと閉じる部品（押し終わりに閉じるもの）を開く
  const openPart = () => {
    const onClose = vi.fn()
    function Part() {
      useClosesOnOutside(true, () => [], onClose, 'release')
      return null
    }
    render(<Part />)
    return onClose
  }
  const tools: [string, () => void][] = [
    ['道具', () => toolClick()],
    ['Firefox の道具', () => firefoxToolClick()],
    [
      'Enter',
      () => {
        fireEvent.keyDown(get('other'), { key: 'Enter' })
        toolClick()
      },
    ],
  ]

  it('部品の外に指を置いたまま、道具や Enter で押しても、部品はまだ閉じない（下の行がずれない）。離しの click で閉じる /B12', () => {
    for (const [, tool] of tools) {
      const onClose = openPart()
      down('main-reaction')
      tool()
      tool()
      adv(10)
      expect(onClose).not.toHaveBeenCalled()
      up('main-reaction')
      pointerClick('main-reaction')
      adv(0)
      expect(onClose).toHaveBeenCalledTimes(1)
      forgetOpenPartsForTest()
    }
  })

  it('部品の外を押して離し、離しの click の前に道具で押しても、部品はまだ閉じない。click が来なければ 0.5 秒で閉じる /B13', () => {
    const onClose = openPart()
    down('main-reaction')
    adv(50)
    up('main-reaction')
    toolClick()
    adv(10)
    expect(onClose).not.toHaveBeenCalled()
    adv(RELEASE_WAIT_MS)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  // 絵文字の部品の外を指で押して閉じた形（閉じる所から始める）
  const closePicker = () => {
    const refocus = vi.fn()
    get('main-reaction').addEventListener('pointerdown', () => refocusAfterOutsidePress(refocus), { once: true })
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    down('main-reaction')
    adv(50)
    return refocus
  }

  it('絵文字の部品の外に指を置いたまま、道具や Enter で押しても、まだフォーカスを戻さない。離しの click で 1 回だけ戻す /B14', () => {
    for (const [, tool] of tools) {
      const refocus = closePicker()
      tool()
      tool()
      adv(10)
      expect(refocus).not.toHaveBeenCalled()
      up('main-reaction')
      pointerClick('main-reaction')
      adv(10)
      expect(refocus).toHaveBeenCalledTimes(1)
      adv(1100)
      expect(refocus).toHaveBeenCalledTimes(1)
    }
  })

  it('絵文字の部品の外を押し、道具で押したあと、離しの click が来なくても、1 秒でフォーカスを戻す /B15', () => {
    const refocus = closePicker()
    toolClick()
    up('main-reaction')
    adv(999)
    expect(refocus).not.toHaveBeenCalled()
    adv(1)
    expect(refocus).toHaveBeenCalledTimes(1)
  })

  it('部品の外をマウスで押したまま、道具や Enter で押しても、部品はまだ閉じない。離しの click で閉じる /B16', () => {
    for (const [, tool] of tools) {
      const onClose = openPart()
      down('main-reaction', mouse)
      tool()
      adv(10)
      expect(onClose).not.toHaveBeenCalled()
      up('main-reaction', mouse)
      pointerClick('main-reaction')
      adv(0)
      expect(onClose).toHaveBeenCalledTimes(1)
      forgetOpenPartsForTest()
    }
  })

  it('絵文字の部品の外をマウスで押したまま、道具や Enter で押しても、まだフォーカスを戻さない。離したら 1 回だけ戻す /B17', () => {
    for (const [, tool] of tools) {
      const refocus = vi.fn(() => get('other').focus())
      get('main-reaction').addEventListener('pointerdown', () => refocusAfterOutsidePress(refocus), { once: true })
      act(() => (document.activeElement as HTMLElement | null)?.blur())
      down('main-reaction', mouse)
      adv(50)
      tool()
      adv(10)
      expect(refocus).not.toHaveBeenCalled()
      up('main-reaction', mouse)
      pointerClick('main-reaction')
      adv(1100)
      expect(refocus).toHaveBeenCalledTimes(1)
    }
  })
})
