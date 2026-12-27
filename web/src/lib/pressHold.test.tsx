import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubNarrowScreen } from '../test/editWorld.tsx'
import { useLongPress } from './longPress.ts'
import { HOLD_MS, watchActionsShown } from './pressHold.ts'

// 押している間は、行の操作を出し入れしない（画面設計書「4.11 押している間は、行の操作を出し入れしない」・Q-603）。
// テストの環境は CSS の見た目を計算しないので、index.css の「出す条件」と同じ式（shown）で、行の操作が場所を取っているかを出す。
// 式と index.css が同じことは、いちばん下のテストで見る。本物の配置は、本物のブラウザ（Playwright）で確かめた。

let activeRow: string | null = null

function List({ onLongPress = () => false }: { onLongPress?: () => boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useLongPress(ref, onLongPress, () => {}, () => {})
  return (
    <>
      <div className="ws-messages" ref={ref}>
        {['a', 'b', 'c'].map((id) => (
          <div key={id} className={activeRow === id ? 'msg msg-active' : 'msg'} data-testid={id} data-msg-id={id} tabIndex={-1}>
            <button data-testid={`${id}-link`}>返信 1 件</button>
            <div className="msg-actions">
              <button data-testid={`${id}-edit`}>編集</button>
            </div>
          </div>
        ))}
      </div>
      <textarea data-testid="composer" />
    </>
  )
}

const root = document.documentElement
const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement

// index.css（スマホの幅）の「出す条件」。フォーカスのある行は、マウスのときだけ（指の印が付くと消える）。
function shown(row: HTMLElement): boolean {
  if (row.classList.contains('msg-active')) {
    return true
  }
  if (root.dataset.pressHold !== undefined) {
    return row.dataset.actionsHeld !== undefined
  }
  return row.contains(document.activeElement) && root.dataset.input !== 'touch'
}
const open = () => ['a', 'b', 'c'].filter((id) => shown(get(id))).join('')

beforeEach(() => {
  activeRow = null
  stubNarrowScreen()
  vi.useFakeTimers()
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const row = this.closest<HTMLElement>('.msg')
      return this.classList.contains('msg-actions') && row !== null && shown(row) ? 92 : 0
    },
  })
})
afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

type Kind = 'mouse' | 'touch'
const ptr = (kind: Kind, id = 1) => ({ pointerType: kind, pointerId: id, isPrimary: id === 1, bubbles: true })
// ブラウザの順：マウスは pointerdown のすぐあと、指は離したあとに、フォーカスが移る。
function press(id: string, kind: Kind = 'mouse', n = 1) {
  fireEvent.pointerDown(get(id), ptr(kind, n))
  if (kind === 'mouse') {
    get(id).focus()
  }
}
function lift(id: string, kind: Kind = 'mouse', n = 1) {
  fireEvent.pointerUp(get(id), ptr(kind, n))
  if (kind === 'touch') {
    get(id).focus()
  }
  fireEvent.click(get(id), { detail: 1 })
}
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))

describe('4.11 押している間は、行の操作を出し入れしない（スマホの幅・マウス）', () => {
  it('操作の出ていない行を押す：離すまで出ない。離して 0.5 秒で出る', () => {
    render(<List />)
    press('b-link')
    expect(open()).toBe('')
    wait(3000)
    expect(open()).toBe('')
    lift('b-link')
    wait(HOLD_MS - 1)
    expect(open()).toBe('')
    wait(1)
    expect(open()).toBe('b')
  })

  it('ほかの行に操作が出ている：離すまで出たまま（消えてずれない）。離して 0.5 秒で入れ替わる', () => {
    render(<List />)
    get('a').focus()
    expect(open()).toBe('a')
    press('b-link')
    expect(open()).toBe('a')
    lift('b-link')
    expect(open()).toBe('a')
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('出ている操作のボタンを押す：出たまま', () => {
    render(<List />)
    get('a').focus()
    press('a-edit')
    expect(open()).toBe('a')
    lift('a-edit')
    wait(HOLD_MS)
    expect(open()).toBe('a')
  })

  it('2 回押し：1 回目のあと 0.5 秒たたずに押すと、引き継いで、離してから数え直す', () => {
    render(<List />)
    get('a').focus()
    press('b-link')
    lift('b-link')
    wait(HOLD_MS - 1)
    press('b-link')
    wait(HOLD_MS * 2)
    expect(open()).toBe('a')
    lift('b-link')
    wait(HOLD_MS - 1)
    expect(open()).toBe('a')
    wait(1)
    expect(open()).toBe('b')
  })

  it('待っている間に一覧の外（入力欄）を押しても、押している間は変わらない', () => {
    render(<List />)
    get('a').focus()
    press('b-link')
    lift('b-link')
    press('composer')
    wait(HOLD_MS * 2)
    expect(open()).toBe('a')
    lift('composer')
    wait(HOLD_MS)
    expect(open()).toBe('')
  })

  it('一覧の外だけを押したときは、今までどおり、すぐ閉じる', () => {
    render(<List />)
    get('a').focus()
    press('composer')
    expect(open()).toBe('')
  })

  it('スクロール・引きずりになった（pointercancel）：0.5 秒で終わる', () => {
    render(<List />)
    get('a').focus()
    press('b-link')
    fireEvent.pointerCancel(get('b-link'), ptr('mouse'))
    wait(HOLD_MS)
    expect(open()).toBe('b')
    expect(document.querySelector('[data-actions-held]')).toBeNull()
  })

  it('押したまま別のアプリへ移った（離しが届かない）：止めが残らない', () => {
    render(<List />)
    press('b-link')
    fireEvent.blur(window)
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('離しを取りこぼしたあとの次の押しで、数え直す（止めが残らない）', () => {
    render(<List />)
    // 指の番号は、触るたびに変わる。前の番号の離しは、もう来ない。
    const finger = (pointerId: number) => ({ pointerType: 'touch', pointerId, isPrimary: true, bubbles: true })
    get('a').focus()
    fireEvent.pointerDown(get('b-link'), finger(5))
    fireEvent.pointerDown(get('b-link'), finger(6))
    fireEvent.pointerUp(get('b-link'), finger(6))
    fireEvent.click(get('b-link'), { detail: 1 })
    expect(open()).toBe('a')
    wait(HOLD_MS)
    expect(open()).toBe('')
    expect(root.dataset.pressHold).toBeUndefined()
  })

  it('キーを押したら、待たずに終わる。押しながらのキーでは終わらない', () => {
    render(<List />)
    press('b-link')
    fireEvent.keyDown(get('b-link'), { key: 'Shift' })
    fireEvent.keyDown(get('b-link'), { key: 'c', ctrlKey: true })
    expect(open()).toBe('')
    lift('b-link')
    // 離したあとでも、Ctrl だけでは終わらない（Ctrl を押しながら次のリンクを押す）。
    fireEvent.keyDown(get('b-link'), { key: 'Control' })
    expect(open()).toBe('')
    fireEvent.keyDown(get('b-link'), { key: 'Tab' })
    expect(open()).toBe('b')
  })

  it('離したことが届かない（右ボタンのメニュー・スクロールバー）：マウスを動かしたら数え始める', () => {
    render(<List />)
    press('b-link')
    fireEvent.pointerMove(get('b-link'), { ...ptr('mouse'), buttons: 1 })
    wait(HOLD_MS * 2)
    expect(open()).toBe('')
    fireEvent.pointerMove(get('b-link'), { ...ptr('mouse'), buttons: 0 })
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('離したことが届かないまま Tab を押した：待たずに終わる', () => {
    render(<List />)
    press('b-link')
    fireEvent.keyDown(get('b-link'), { key: 'Tab' })
    expect(open()).toBe('b')
  })

  it('押している間に、出ていた行が消える・幅が広がる：止めは残らない', () => {
    render(<List />)
    get('a').focus()
    press('b-link')
    get('a').remove()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
    lift('b-link')
    wait(HOLD_MS)
    expect(root.dataset.pressHold).toBeUndefined()
    expect(document.querySelector('[data-actions-held]')).toBeNull()
  })

  it('右ボタンで押す：離すまで動かない', () => {
    render(<List />)
    get('a').focus()
    fireEvent.pointerDown(get('b-link'), { ...ptr('mouse'), button: 2, buttons: 2 })
    get('b-link').focus()
    expect(open()).toBe('a')
    fireEvent.pointerUp(get('b-link'), { ...ptr('mouse'), button: 2 })
    fireEvent.contextMenu(get('b-link'))
    expect(open()).toBe('a')
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('押している間に行が描き直されても、出たまま', () => {
    const view = render(<List />)
    get('a').focus()
    press('b-link')
    view.rerender(<List />)
    expect(open()).toBe('a')
  })

  it('広い幅では、出たままの印を付けない（行の操作は場所を取らない）', () => {
    vi.unstubAllGlobals()
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
    render(<List />)
    get('a').focus()
    press('b-link')
    expect(document.querySelector('[data-actions-held]')).toBeNull()
  })
})

describe('4.11 指', () => {
  it('マウスで出ていた行があるとき、指で押す：指の印が付いても、離すまで出たまま', () => {
    render(<List />)
    get('a').focus()
    press('b-link', 'touch')
    expect(root.dataset.input).toBe('touch')
    expect(open()).toBe('a')
    lift('b-link', 'touch')
    expect(open()).toBe('a')
    wait(HOLD_MS)
    expect(open()).toBe('')
  })

  it('出たまま（待っている間）の操作のボタンを指で押したら、効く（見えていないボタンとして捨てない）', () => {
    render(<List />)
    const clicked: string[] = []
    get('a-edit').addEventListener('click', () => clicked.push('a-edit'))
    get('a').focus()
    press('b-link', 'touch')
    lift('b-link', 'touch')
    expect(open()).toBe('a')
    press('a-edit', 'touch')
    lift('a-edit', 'touch')
    expect(clicked).toEqual(['a-edit'])
  })

  it('長押しで出した行（msg-active）は、待たずに、すぐ閉じる（今までどおり）', () => {
    activeRow = 'a'
    const view = render(<List />)
    expect(open()).toBe('a')
    press('b-link', 'touch')
    expect(open()).toBe('a')
    lift('b-link', 'touch')
    activeRow = null
    view.rerender(<List />)
    expect(open()).toBe('')
  })

  it('長押しで出した行も、マウスで押したときは、離して 0.5 秒まで出たまま（下の物がずれない）', () => {
    activeRow = 'a'
    const view = render(<List />)
    press('b-link')
    lift('b-link')
    activeRow = null
    view.rerender(<List />)
    expect(open()).toBe('a')
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('長押しで出して離したすぐあと（0.5 秒以内）にマウスで押す：その行も、離して 0.5 秒まで出たまま', () => {
    const view = render(<List onLongPress={() => true} />)
    press('b', 'touch')
    wait(500)
    activeRow = 'b'
    view.rerender(<List onLongPress={() => true} />)
    lift('b', 'touch')
    wait(100)
    press('c-link')
    lift('c-link')
    activeRow = null
    view.rerender(<List onLongPress={() => true} />)
    expect(open()).toBe('b')
    wait(HOLD_MS)
    expect(open()).toBe('c')
  })

  it('指を置いたままマウスで押し、指だけ離す：マウスを離すまで終わらない（番号が同じでも）', () => {
    render(<List />)
    get('a').focus()
    press('a-link', 'touch')
    press('b-link', 'mouse')
    fireEvent.pointerUp(get('a-link'), ptr('touch'))
    wait(HOLD_MS * 2)
    expect(open()).toBe('a')
    lift('b-link', 'mouse')
    wait(HOLD_MS)
    expect(open()).toBe('b')
  })

  it('長押しは、指を離す前に出る（止めに止められない）', () => {
    const view = render(<List onLongPress={() => true} />)
    press('b', 'touch')
    wait(500)
    activeRow = 'b'
    view.rerender(<List onLongPress={() => true} />)
    expect(open()).toBe('b')
  })

  it('click が離しより遅れて届いたら、click から数え直す', () => {
    render(<List />)
    get('a').focus()
    press('b-link', 'touch')
    fireEvent.pointerUp(get('b-link'), ptr('touch'))
    wait(300)
    fireEvent.click(get('b-link'), { detail: 1 })
    wait(HOLD_MS - 1)
    expect(open()).toBe('a')
    wait(1)
    expect(open()).toBe('')
  })

  it('2 本目の指が残っている間は終わらない', () => {
    render(<List />)
    get('a').focus()
    press('b-link', 'touch', 1)
    press('c-link', 'touch', 2)
    fireEvent.pointerUp(get('b-link'), ptr('touch', 1))
    wait(HOLD_MS * 2)
    expect(open()).toBe('a')
    fireEvent.pointerUp(get('c-link'), ptr('touch', 2))
    wait(HOLD_MS)
    expect(open()).toBe('')
  })
})

describe('4.11 出た操作が見える範囲の下に隠れるとき（Q-606）', () => {
  // 一覧の見える範囲の下の端は 500。操作の箱は、上の端 top から高さ 92。
  function place(top: number) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return (this.classList.contains('ws-messages') ? { top: 0, bottom: 500 } : { top, bottom: top + 92 }) as DOMRect
    })
  }
  const told: string[] = []
  // 描画 2 回分（位置が落ち着くのを待つ）。
  const FRAMES = 40
  let stop = () => {}
  beforeEach(() => {
    told.length = 0
    stop = watchActionsShown((box) => told.push(box.closest<HTMLElement>('.msg')?.dataset.testid ?? ''))
  })
  afterEach(() => {
    stop()
    vi.restoreAllMocks()
  })
  const pressB = () => {
    press('b-link')
    lift('b-link')
    wait(HOLD_MS)
    expect(open()).toBe('b')
    wait(FRAMES)
  }

  for (const [name, top, want] of [
    ['全部見えている（下の端ちょうど）：動かさない', 408, []],
    ['1px でも隠れる：動かす', 409, ['b']],
    ['メッセージの終わりがちょうど下の端：動かす', 504, ['b']],
    ['メッセージの終わりが見えていない（長いメッセージの途中を押した）：動かさない', 505, []],
  ] as const) {
    it(name, () => {
      place(top)
      render(<List />)
      pressB()
      expect(told).toEqual(want)
    })
  }

  it('前から出ていた行・押している間・キーで出たときは、動かさない', () => {
    place(450)
    render(<List />)
    get('b').focus()
    press('b-link')
    wait(HOLD_MS * 2)
    lift('b-link')
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual([])
    press('a-link')
    lift('a-link')
    fireEvent.keyDown(get('a-link'), { key: 'Tab' })
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual([])
  })

  it('離したあと、ホイールで一覧を動かしていたら、動かさない（引き戻さない）。次の押しでは、また動かす', () => {
    place(450)
    render(<List />)
    press('b-link')
    lift('b-link')
    fireEvent.wheel(get('b-link'))
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual([])
    press('a-link')
    lift('a-link')
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual(['a'])
  })

  it('長押しで出した行・広い幅では、知らせない', () => {
    place(450)
    activeRow = 'a'
    const view = render(<List />)
    press('b-link', 'touch')
    lift('b-link', 'touch')
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual([])
    activeRow = null
    view.rerender(<List />)
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
    press('b-link')
    lift('b-link')
    wait(HOLD_MS + FRAMES)
    expect(told).toEqual([])
  })

  it('出た直後にまた押し始めたら、動かさない（押した物がずれる）', () => {
    place(450)
    render(<List />)
    press('b-link')
    lift('b-link')
    wait(HOLD_MS)
    press('b-link')
    wait(FRAMES)
    expect(told).toEqual([])
  })
})

describe('4.11 順番を混ぜる', () => {
  // 不変条件：① 一覧の中を押してから click が済むまで、出ている行は変わらない。
  //           ② 何も押さずに 0.5 秒たったら、止めは残らず、出ている行はフォーカスのある行だけ。
  const SEEDS = 100
  const random = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  it(`${SEEDS} とおりの順番で、2 つの不変条件が破れない`, { timeout: 30_000 }, () => {
    render(<List />)
    const targets = ['a', 'a-link', 'a-edit', 'b', 'b-link', 'b-edit', 'c-link', 'composer']
    for (let seed = 1; seed <= SEEDS; seed++) {
      const next = random(seed)
      const log: string[] = []
      for (let step = 0; step < 12; step++) {
        const id = targets[Math.floor(next() * targets.length)]
        const kind: Kind = next() < 0.8 ? 'mouse' : 'touch'
        const how = next()
        const inside = id !== 'composer'
        const before = open()
        log.push(`${kind}:${id}:${how.toFixed(2)}`)
        press(id, kind)
        if (inside) {
          expect(open(), `seed ${seed} ${log.join(' ')}`).toBe(before)
        }
        wait(Math.floor(next() * 900))
        if (inside) {
          expect(open(), `seed ${seed} ${log.join(' ')}`).toBe(before)
        }
        if (how < 0.7) {
          lift(id, kind)
          if (inside) {
            expect(open(), `seed ${seed} ${log.join(' ')}`).toBe(before)
          }
        } else if (how < 0.8) {
          fireEvent.pointerCancel(get(id), ptr(kind))
        } else if (how < 0.9) {
          fireEvent.blur(window)
        } else {
          lift(id, kind)
          fireEvent.keyDown(get(id), { key: 'Tab' })
          expect(root.dataset.pressHold, `seed ${seed}`).toBeUndefined()
        }
        wait(Math.floor(next() * 900))
      }
      wait(HOLD_MS)
      expect(root.dataset.pressHold, `seed ${seed} ${log.join(' ')}`).toBeUndefined()
      expect(document.querySelector('[data-actions-held]')).toBeNull()
      const focused = document.activeElement?.closest<HTMLElement>('.msg')?.dataset.testid ?? ''
      expect(open()).toBe(root.dataset.input === 'touch' ? '' : focused)
    }
  })
})

describe('index.css の行の操作の箱：見えないときは押しを受けない（Q-407・Q-414。スレッドの列では 1 つ上の行に重なる）', () => {
  const plain = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ selectors: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')), body: m[2] }))
    .filter((r) => r.selectors.some((s) => s.endsWith('.msg-actions')))

  it('もとの決まりは、見えず・押しを受けない', () => {
    const base = rules.filter((r) => r.selectors.includes('.msg-actions') && /opacity:\s*0/.test(r.body))
    expect(base).toHaveLength(1)
    expect(base[0].body).toMatch(/pointer-events:\s*none/)
  })

  it('見せる決まりは、どれも押せるようにもする。見せない決まりは、押せるようにしない', () => {
    const shows = rules.filter((r) => /opacity:\s*1/.test(r.body))
    expect(shows.length).toBeGreaterThanOrEqual(3)
    expect(rules.filter((r) => /opacity:\s*1/.test(r.body) !== /pointer-events:\s*auto/.test(r.body)).map((r) => r.selectors)).toEqual([])
  })
})

describe('4.11 index.css の「出す条件」', () => {
  // コメントを除いた、スマホの幅の部分から、行の操作に場所を取らせる（max-height: none）決まりの条件を全部拾う。
  const plain = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const selectors = [...plain.matchAll(/([^{}]+)\{[^{}]*max-height:\s*none[^{}]*\}/g)]
    .flatMap((m) => m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')))
    .filter((s) => s.includes('.msg-actions'))

  it('場所を取らせる条件は、どれも「止めていないとき」「止めている行」「長押しの行」のどれか（足したときに、止めを忘れない）', () => {
    expect(selectors.length).toBeGreaterThanOrEqual(5)
    const forgot = selectors.filter(
      (s) => !s.includes(':not([data-press-hold])') && !s.startsWith(':root[data-press-hold] .msg[data-actions-held]') && s !== '.msg-active .msg-actions',
    )
    expect(forgot).toEqual([])
    expect(selectors).toContain(':root[data-press-hold] .msg[data-actions-held] .msg-actions')
    // 出したままの行は、見えて押せる。
    expect(plain).toMatch(/:root\[data-press-hold\] \.msg\[data-actions-held\] \.msg-actions\s*\{\s*opacity: 1;\s*pointer-events: auto;/)
  })
})
