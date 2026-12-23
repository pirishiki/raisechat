import { describe, expect, it } from 'vitest'
import { insertRange, noteFieldPressed, noteFieldUsed } from './insertRange.ts'

// 本物のブラウザは、文の入った状態で作った欄のカーソルを 0 と答える。jsdom は末尾と答えるので、0 に置いて再現する。
function field(value: string, at: number, end = at) {
  const el = document.createElement('textarea')
  el.value = value
  el.setSelectionRange(at, end)
  return el
}

describe('入れる場所', () => {
  it('一度も使っていない欄は、ブラウザが先頭と答えても、文の最後', () => {
    expect(insertRange(field('したがき', 0))).toEqual({ start: 4, end: 4 })
  })

  it('使った欄は、カーソルの位置・選んだ範囲のまま（先頭に置いたなら先頭）', () => {
    const el = field('したがき', 1, 3)
    noteFieldUsed(el)
    expect(insertRange(el)).toEqual({ start: 1, end: 3 })
    el.setSelectionRange(0, 0)
    expect(insertRange(el)).toEqual({ start: 0, end: 0 })
  })

  it('初めてフォーカスが入ったとき、カーソルが先頭のままなら最後へ。2 回目からは動かさない。選んだ範囲も動かさない', () => {
    const el = field('したがき', 0)
    noteFieldUsed(el)
    expect(el.selectionStart).toBe(4)
    el.setSelectionRange(0, 0)
    noteFieldUsed(el)
    expect(el.selectionStart).toBe(0)
    const chosen = field('したがき', 0, 2)
    noteFieldUsed(chosen)
    expect([chosen.selectionStart, chosen.selectionEnd]).toEqual([0, 2])
  })

  it('押して入ったときは動かさない（Firefox は、フォーカスより先に、押した場所へカーソルを置く）', () => {
    const el = field('したがき', 0)
    noteFieldPressed(el)
    noteFieldUsed(el)
    expect(insertRange(el)).toEqual({ start: 0, end: 0 })
  })

  it.each(['pointerup', 'pointercancel', 'mouseup'])('押したがフォーカスが入らず、離した（%s）：使ったことにしない（スクロールバー・なぞったとき）', (type) => {
    const el = field('したがき', 0)
    noteFieldPressed(el)
    window.dispatchEvent(new Event(type))
    expect(insertRange(el)).toEqual({ start: 4, end: 4 })
    noteFieldUsed(el)
    expect(el.selectionStart).toBe(4)
  })

  it('印は欄ごと。空の欄は 0', () => {
    noteFieldUsed(field('あ', 0))
    expect(insertRange(field('い', 0))).toEqual({ start: 1, end: 1 })
    expect(insertRange(field('', 0))).toEqual({ start: 0, end: 0 })
  })
})
