import { render } from '@testing-library/react'
import { createElement, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteFieldFocused, noteFieldLeft, noteFieldPressed } from './insertRange.ts'

// 欄に戻った時のカーソル（docs/matrix-mention-loading.md の表 5）。本物のブラウザーの測った動きをまねる：
//   W＝WebKit（合図の時は先頭。Tab なら、合図のあとで先頭に置く。focus() なら、合図のあとで元に戻る）／他＝Chromium・Firefox（離れた時のまま）。
type Kind = 'W' | '他'
type How = 'Tab' | 'focus()' | '押す'
let read: [number, number][]
let el: HTMLTextAreaElement
const at = (): [number, number] => [el.selectionStart, el.selectionEnd]
beforeEach(() => { vi.useFakeTimers(); read = []; el = document.createElement('textarea'); document.body.append(el) })
afterEach(() => { vi.useRealTimers(); el.remove() })
function enter(kind: Kind, how: How, press: [number, number] = [2, 2]) {
  const real = at()
  if (how === '押す') noteFieldPressed(el)
  if (kind === 'W') el.setSelectionRange(0, 0)
  noteFieldFocused(el, () => read.push(at()))
  if (how === '押す') { el.setSelectionRange(press[0], press[1]); window.dispatchEvent(new Event('pointerup')) }
  else if (kind === 'W') { const to = how === 'Tab' ? [0, 0] : real; el.setSelectionRange(to[0], to[1]) }
}
const done = () => vi.runAllTimers()
const start = (value: string, caret: [number, number]) => { el.value = value; el.setSelectionRange(0, 0); enter('他', 'Tab'); done(); el.setSelectionRange(...caret); read = [] }

// 一覧の表 5 の列の名前
const COL = { Tab: 'Tab', 'focus()': 'focus()', 押す: '押して入る' } as const

describe('表 5：欄に戻った時のカーソル', () => {
  for (const kind of ['W', '他'] as const) {
    for (const how of ['Tab', 'focus()', '押す'] as const) {
      const spot: [number, number] = [2, 2]
      const want = (v: [number, number]) => (how === '押す' ? spot : v)
      it(`初めて入る（${kind}） /T1/${COL[how]}`, () => { el.value = 'hi @ji'; el.setSelectionRange(0, 0); enter(kind, how); done(); expect([at(), read]).toEqual([want([6, 6]), [want([6, 6])]]) })
      it(`文の最後で離れて戻る（${kind}） /T2/${COL[how]}`, () => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter(kind, how); done(); expect([at(), read]).toEqual([want([6, 6]), [want([6, 6])]]) })
      it(`途中で離れて戻る（${kind}） /T3/${COL[how]}`, () => { start('hi @ji', [3, 3]); noteFieldLeft(el); enter(kind, how); done(); expect(at()).toEqual(want([3, 3])) })
      it(`文を選んで離れて戻る（${kind}） /T4/${COL[how]}`, () => { start('hi @ji', [2, 5]); noteFieldLeft(el); enter(kind, how); done(); expect(at()).toEqual(want([2, 5])) })
      it(`自分で先頭に置いて離れて戻る（${kind}） /T5/${COL[how]}`, () => { start('hi @ji', [0, 0]); noteFieldLeft(el); enter(kind, how); done(); expect(at()).toEqual(want([0, 0])) })
      it(`離れている間に文が変わった（絵文字を入れた・場所も決めた）（${kind}） /T6/${COL[how]}`, () => { start('hi @ji', [6, 6]); noteFieldLeft(el); el.value = 'hi 😀@ji'; el.setSelectionRange(5, 5); enter(kind, how); done(); expect(at()).toEqual(how === '押す' ? spot : kind === 'W' && how === 'Tab' ? [8, 8] : [5, 5]) })
      it(`空の欄（${kind}） /T7/${COL[how]}`, () => { start('', [0, 0]); noteFieldLeft(el); enter(kind, how, [0, 0]); done(); expect([at(), read.length]).toEqual([[0, 0], 1]) })
    }
  }
  it.each(['W', '他'] as const)('文の最後で離れて、文の先頭を押して戻る：押した場所（%s） /T14', (kind) => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter(kind, '押す', [0, 0]); done(); expect(at()).toEqual([0, 0]) })
  it('戻ってすぐ（場所が決まる前）に次のキー：先に戻してから、キーが届く /T8', () => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter('W', 'Tab'); let seen: [number, number] | null = null; el.addEventListener('keydown', () => { seen = at() }); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', bubbles: true })); expect(seen).toEqual([6, 6]); done(); expect(read).toEqual([[6, 6]]) })
  it('Tab で通り過ぎて（場所が決まる前に離れて）、また戻る：前の場所 /T9', () => { start('hi @ji', [3, 3]); noteFieldLeft(el); enter('W', 'Tab'); noteFieldLeft(el); done(); expect(read).toEqual([]); enter('W', 'Tab'); done(); expect(at()).toEqual([3, 3]) })
  it('初めて入ってすぐ離れ、また戻る：文の最後 /T10', () => { el.value = 'hi @ji'; el.setSelectionRange(0, 0); enter('W', 'Tab'); noteFieldLeft(el); enter('W', 'Tab'); done(); expect(at()).toEqual([6, 6]) })
  it('選んだ向き（後ろから前へ）も戻る /T11', () => { start('hi @ji', [6, 6]); el.setSelectionRange(2, 5, 'backward'); noteFieldLeft(el); enter('W', 'Tab'); done(); expect([at(), el.selectionDirection]).toEqual([[2, 5], 'backward']) })
  it('場所が決まる前に、ほかの欄へ移った：前の欄は動かさず、読まない /T12', () => { start('hi @ji', [3, 3]); noteFieldLeft(el); enter('W', 'Tab'); const other = document.createElement('textarea'); let n = 0; noteFieldLeft(el); noteFieldFocused(other, () => { n++ }); done(); expect([read, n, at()]).toEqual([[], 1, [0, 0]]); noteFieldLeft(other); enter('W', 'Tab'); done(); expect(at()).toEqual([3, 3]) })
  it('場所が決まる前に、文が替わった（ほかのタブで送った・届いた書きかけ）：前の場所でなく、文の最後 /T13', () => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter('W', 'Tab'); el.value = '長い文に替わった'; el.setSelectionRange(0, 0); done(); expect(at()).toEqual([8, 8]) })
  it('窓に戻った合図のすぐあとに、文の先頭を押した：押した場所のまま /T15', () => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter('W', 'Tab'); noteFieldPressed(el); el.setSelectionRange(0, 0); done(); expect(at()).toEqual([0, 0]); window.dispatchEvent(new Event('pointerup')) })
  it('絵文字の部品：フォーカスのあとで、文とカーソルを決める：決めた場所のまま /T16', () => { start('hi @ji', [3, 3]); noteFieldLeft(el); enter('W', 'focus()'); el.value = 'hi 😀@ji'; el.setSelectionRange(5, 5); done(); expect([at(), read]).toEqual([[5, 5], [[5, 5]]]) })
  it('場所が決まる前の Enter：候補を描き終えてから、キーが届く（Firefox は、合図の間に描き直しを待たない） /T17', () => {
    function Box() { const [open, setOpen] = useState(false); openIt = () => setOpen(true); return createElement('i', { id: 'list' }, open ? '出た' : '') }
    let openIt = () => undefined as void
    render(createElement(Box))
    start('hi @ji', [6, 6]); noteFieldLeft(el); noteFieldFocused(el, () => openIt())
    let seen: string | null | undefined = null
    el.addEventListener('keydown', () => { seen = document.getElementById('list')?.textContent })
    // act で包むと、描き直しがたまってしまい、本物の順番にならない。
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }, was = env.IS_REACT_ACT_ENVIRONMENT
    env.IS_REACT_ACT_ENVIRONMENT = false
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    env.IS_REACT_ACT_ENVIRONMENT = was
    expect(seen).toBe('出た')
  })
  it('場所が決まる前に、部品が消え（離れた合図は来ない）、ほかの欄へ移った：前の分は何もせず、次の欄は決まる /T18', () => { start('hi @ji', [6, 6]); noteFieldLeft(el); enter('W', 'Tab'); el.remove(); const other = document.createElement('textarea'); other.value = 'abc'; other.setSelectionRange(0, 0); let n = 0; noteFieldFocused(other, () => { n++ }); other.setSelectionRange(0, 0); done(); expect([read, n, other.selectionStart]).toEqual([[], 1, 3]); document.body.append(el) })
})
