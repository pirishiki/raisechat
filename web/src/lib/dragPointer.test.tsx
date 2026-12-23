import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installDragPointer, removeDragPointerForTest } from './dragPointer.ts'

// Safari が引きずりのときに出しそこねる合図を補う（画面設計書 4.11「引きずりのあとの合図」）。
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

describe('4.11 引きずりのあとの合図', () => {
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
