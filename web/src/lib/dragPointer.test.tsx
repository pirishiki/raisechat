import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installDragPointer, removeDragPointerForTest } from './dragPointer.ts'
import { installRepeatPress, isPressing, removeRepeatPressForTest, setWorldForTest, type Stopped } from './repeatPress.ts'

// Safari が引きずりのときに出しそこねる合図を補う（画面設計書 4.10「引きずりのあとの合図」）。
// ブラウザごとの合図の順番は、2026-12-23 に Chromium・Firefox・WebKit の実物で測ったもの。

let seen: string[] = []
const note = (e: Event) => {
  const p = e as PointerEvent
  seen.push(e.type.startsWith('pointer') ? `${e.type}:${p.pointerType}:${p.pointerId}:${(e.target as HTMLElement).id ?? ''}` : e.type)
}
const TYPES = ['pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'click']
const el = (id: string) => document.getElementById(id) as HTMLElement
const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true, clientX: 10, clientY: 10, button: 0, buttons: 1 }
const touch = { ...mouse, pointerType: 'touch', pointerId: 2, clientX: 200, clientY: 200 }

beforeEach(() => {
  document.body.innerHTML = '<a id="link" href="#x">リンク</a><button id="next">次</button>'
  installDragPointer()
  seen = []
  TYPES.forEach((t) => document.addEventListener(t, note, true))
})
afterEach(() => {
  TYPES.forEach((t) => document.removeEventListener(t, note, true))
  removeDragPointerForTest()
  document.body.innerHTML = ''
})

function dragInSafari() {
  fireEvent.pointerDown(el('link'), mouse)
  fireEvent.mouseDown(el('link'), mouse)
  fireEvent.dragStart(el('link'))
  fireEvent.dragEnd(el('link'))
}

describe('4.10 引きずりのあとの合図', () => {
  it('Safari：引きずりが終わったら pointercancel を補う。次の押しは、mousedown の前に pointerdown を補う。その次からは補わない', () => {
    dragInSafari()
    expect(seen).toEqual(['pointerdown:mouse:1:link', 'mousedown', 'pointercancel:mouse:1:link'])
    seen = []
    fireEvent.mouseDown(el('next'), { ...mouse, clientX: 50, ctrlKey: true })
    fireEvent.pointerUp(el('next'), mouse)
    fireEvent.click(el('next'))
    // window で先に聞くので、mousedown が document に届く前に、pointerdown が全部に届いている。
    expect(seen).toEqual(['pointerdown:mouse:1:next', 'mousedown', 'pointerup:mouse:1:next', 'click'])
    seen = []
    fireEvent.pointerDown(el('next'), mouse)
    fireEvent.mouseDown(el('next'), mouse)
    expect(seen).toEqual(['pointerdown:mouse:1:next', 'mousedown'])
  })

  it('補った pointerdown は、押した場所・ボタン・一緒に押したキーを引きつぐ', () => {
    dragInSafari()
    let got: PointerEvent | null = null
    el('next').addEventListener('pointerdown', (e) => (got = e))
    fireEvent.mouseDown(el('next'), { clientX: 51, clientY: 62, button: 2, buttons: 2, ctrlKey: true })
    expect(got).toMatchObject({ clientX: 51, clientY: 62, button: 2, buttons: 2, ctrlKey: true, isPrimary: true, bubbles: true })
  })

  it('Chrome・Firefox（pointercancel がふつうに来る）：何も補わない', () => {
    fireEvent.pointerDown(el('link'), mouse)
    fireEvent.dragStart(el('link'))
    fireEvent.pointerCancel(el('link'), mouse)
    fireEvent.dragEnd(el('link'))
    fireEvent.pointerDown(el('next'), mouse)
    fireEvent.mouseDown(el('next'), mouse)
    expect(seen).toEqual(['pointerdown:mouse:1:link', 'pointercancel:mouse:1:link', 'pointerdown:mouse:1:next', 'mousedown'])
  })

  it('引きずらない押し・指の押しのあとの、まねの mousedown では、何も補わない', () => {
    fireEvent.pointerDown(el('link'), mouse)
    fireEvent.pointerUp(el('link'), mouse)
    fireEvent.pointerDown(el('next'), touch)
    fireEvent.pointerUp(el('next'), touch)
    fireEvent.mouseDown(el('next'), touch)
    expect(seen.filter((s) => s.startsWith('pointerdown'))).toHaveLength(2)
  })

  it('マウスで押して離したあと、指で引きずる：マウスの合図は補わない', () => {
    fireEvent.pointerDown(el('link'), mouse)
    fireEvent.pointerUp(el('link'), mouse)
    seen = []
    fireEvent.pointerDown(el('link'), touch)
    fireEvent.dragStart(el('link'))
    fireEvent.pointerCancel(el('link'), touch)
    fireEvent.dragEnd(el('link'))
    expect(seen).toEqual(['pointerdown:touch:2:link', 'pointercancel:touch:2:link'])
  })

  it('引きずりのあとに指で押す：まねの mousedown では補わない。そのあとのマウスの押しでは補う', () => {
    dragInSafari()
    fireEvent.pointerDown(el('next'), touch)
    fireEvent.pointerUp(el('next'), touch)
    seen = []
    fireEvent.mouseDown(el('next'), touch)
    expect(seen).toEqual(['mousedown'])
    // マウスを動かさずに、別の場所で押した。
    fireEvent.mouseDown(el('link'), mouse)
    expect(seen).toEqual(['mousedown', 'pointerdown:mouse:1:link', 'mousedown'])
  })

  it('引きずりのあとに指で押し、マウスを同じ場所へ動かして押す：補う', () => {
    dragInSafari()
    fireEvent.pointerDown(el('next'), touch)
    fireEvent.pointerUp(el('next'), touch)
    fireEvent.pointerMove(el('next'), { ...touch, pointerType: 'mouse', pointerId: 1 })
    seen = []
    fireEvent.mouseDown(el('next'), touch)
    expect(seen).toEqual(['pointerdown:mouse:1:next', 'mousedown'])
  })

  it('引きずっている間に、元の要素が消えた：それでも pointercancel を補う', () => {
    const link = el('link')
    fireEvent.pointerDown(link, mouse)
    fireEvent.dragStart(link)
    link.remove()
    fireEvent.dragEnd(link)
    expect(seen.at(-1)).toBe('pointercancel:mouse:1:')
  })

  it('アプリの始まり（main.tsx）で付けている', () => {
    expect(readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8')).toMatch(/^installDragPointer\(\)$/m)
  })
})

// 入口では、この部品のあとに、続けて押した 2 回目を捨てる見張り（lib/repeatPress.ts）を付ける（docs/matrix-double-press.md の K1）。
describe('L-189 補った押し始めも、見張りは人の押しとして数える', () => {
  let stopped: Stopped[] = []
  let under: Element | null = null
  beforeEach(() => {
    stopped = []
    installRepeatPress((s) => stopped.push(s))
    // 時計は止めておく（本物だと、PC が混んでいる時に 0.5 秒を過ぎて揺れる）。補った合図の時刻も、同じ値になる。
    vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValue(5000)
    setWorldForTest({ byHuman: () => true, now: () => 5000, at: () => under, rect: () => ({ left: 0, top: 0, right: 500, bottom: 500 }), shown: (e) => e.isConnected })
  })
  afterEach(() => {
    removeRepeatPressForTest()
    vi.restoreAllMocks()
  })
  const at = { ...mouse, clientX: 100, clientY: 100, detail: 1 }
  // Safari の引きずりのあとの押し：pointerdown が出ず、mousedown から始まる。
  function pressAfterDrag(target: HTMLElement) {
    under = target
    fireEvent.mouseDown(target, at)
    fireEvent.pointerUp(target, { ...at, buttons: 0 })
    fireEvent.mouseUp(target, { ...at, buttons: 0 })
    fireEvent.click(target, { ...at, buttons: 0 })
  }

  it('続きの click まで 1 つの押し：1 回だけ届き、終わったら「押している途中」ではない。そのあとの 2 回目は止める', async () => {
    let clicks = 0
    el('next').addEventListener('click', () => {
      clicks++
      el('next').outerHTML = '<button id="other">別</button>'
    })
    dragInSafari()
    pressAfterDrag(el('next'))
    expect(clicks).toBe(1)
    expect(stopped).toEqual([])
    expect(isPressing()).toBe(false)
    await new Promise((r) => setTimeout(r, 0))
    let others = 0
    el('other').addEventListener('click', () => others++)
    under = el('other')
    fireEvent.pointerDown(el('other'), at)
    fireEvent.mouseDown(el('other'), at)
    fireEvent.pointerUp(el('other'), { ...at, buttons: 0 })
    fireEvent.mouseUp(el('other'), { ...at, buttons: 0 })
    fireEvent.click(el('other'), { ...at, buttons: 0 })
    expect(others).toBe(0)
    expect(stopped.map((s) => s.why)).toEqual(['again'])
  })

  it('補った押し始めで役が替わったら、続きの click は、その押し始めとくらべて止める（mousedown を新しい押しと数えない）', () => {
    let clicks = 0
    el('next').setAttribute('data-press', 'on')
    el('next').addEventListener('pointerdown', () => el('next').setAttribute('data-press', 'off'))
    el('next').addEventListener('click', () => clicks++)
    dragInSafari()
    pressAfterDrag(el('next'))
    expect(clicks).toBe(0)
    expect(stopped.map((s) => s.why)).toEqual(['moved'])
  })
})
