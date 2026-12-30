import { afterEach, beforeEach, expect, test, vi } from 'vitest'

vi.setConfig({ testTimeout: 120000 }) // でたらめな順を何千通りも流す。PC が混んでいる時に、時間切れで落とさない

import { STATES, T1, T2, T3, T4, T5, WAYS } from '../test/repeatPressCells.ts'
import { closedByKey, forgetPresses, isPressing, installRepeatPress, recountFrom, removeRepeatPressForTest, setWorldForTest, sincePress, stateForTest, type Stopped } from './repeatPress.ts'

// 小さな世界：四角を持った要素と、手で進める時計。場所の答えは、後ろに足したものほど手前。
let clock = 1000, queue: Array<() => void> = [], told: Stopped[] = [], got: string[] = []
const boxes = new Map<Element, { left: number; top: number; right: number; bottom: number }>()
const flush = () => { const q = queue; queue = []; q.forEach((f) => f()) }
const tick = (ms: number) => { flush(); clock += ms }
function put(id: string, x = 100, y = 100, tag = 'button', w = 60, h = 40): HTMLElement {
  const el = document.createElement(tag); el.id = id; document.body.append(el)
  boxes.set(el, { left: x - w / 2, top: y - h / 2, right: x + w / 2, bottom: y + h / 2 }); return el
}
const drop = (el: Element) => { el.remove(); boxes.delete(el) }
const at = (x: number, y: number): Element | null => (x < 0 || y < 0 ? null : inside(x, y)) // 画面の外には何もない
const inside = (x: number, y: number): Element => [...boxes].reverse().find(([el, b]) => el.isConnected && !el.hasAttribute('data-hidden') && !el.hasAttribute('data-none') && y < Number(el.getAttribute('data-clip') ?? 1e9) && x >= b.left && x < b.right && y >= b.top && y < b.bottom && !cutCorner(el, b, x, y))?.[0] ?? document.body
// 本物と同じに、右と下の端は外。data-r があれば、丸い角の外も外。
const cutCorner = (el: Element, b: { left: number; top: number; right: number; bottom: number }, x: number, y: number) => { const r = Number(el.getAttribute('data-r') ?? 0), dx = Math.max(b.left + r - x, x - (b.right - r), 0), dy = Math.max(b.top + r - y, y - (b.bottom - r), 0); return r > 0 && Math.hypot(dx, dy) > r }
// いま置かれている指。2 本目からは、本物と同じに isPrimary が false（離した合図を出さない場面は、primary: true を渡す）。
const fingers = new Set<number>(); let first = 1
type O = { x?: number; y?: number; id?: number; type?: string; time?: number; to?: Element; detail?: number; button?: number; buttons?: number; trusted?: boolean; primary?: boolean }
// 合図を 1 つ出す。届いたか（アプリの側の聞き手まで来たか）を返す。
const log: string[] = []
function fire(name: string, o: O = {}): boolean {
  log.push(name + (o.id ?? 1) + (o.button ?? '')); if (log.length > 400) log.splice(0, 300)
  const safari = process.env.SHAPE === 'safari' && name === 'click' // Safari の指の click は、番号も種類も、指とちがう
  const { x = 100, y = 100 } = o, to = o.to ?? inside(x, y), before = got.length, id = o.id ?? 1
  if (name === 'pointerdown' && (o.type ?? 'touch') === 'touch') { if (fingers.size === 0 || o.primary === true) { fingers.clear(); first = id } fingers.add(id) }
  const primary = o.primary ?? ((o.type ?? 'touch') !== 'touch' || id === first)
  if (name === 'pointerup' || name === 'pointercancel') fingers.delete(id)
  const e = new MouseEvent(name, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: o.button ?? 0, buttons: o.buttons ?? (['pointerup', 'mouseup', 'click'].includes(name) ? 0 : 1), detail: o.detail ?? (name === 'click' ? 1 : 0) })
  Object.defineProperty(e, 'human', { value: o.trusted ?? true }); if (name.startsWith('mouse')) Object.defineProperty(e, 'timeStamp', { value: o.time ?? clock }) // 本物の mousedown・mouseup には、番号も種類もない
  else Object.defineProperties(e, { timeStamp: { value: o.time ?? clock }, isPrimary: { value: primary }, pointerType: { value: o.type ?? (safari ? 'mouse' : 'touch') }, pointerId: { value: o.id ?? (safari ? 77 : 1) } })
  to.dispatchEvent(e); return got.slice(before).includes(name)
}
function hit(name: 'keydown' | 'keyup', k: string, to: Element, o: { repeat?: boolean; composing?: boolean } = {}): boolean {
  log.push(name + ':' + k); const before = got.length, e = new KeyboardEvent(name, { key: k, bubbles: true, cancelable: true, repeat: o.repeat, isComposing: o.composing })
  Object.defineProperty(e, 'timeStamp', { value: clock }); to.dispatchEvent(e); return got.length > before
}
// 1 回の押し。マウスは 押し始め→mousedown→離す→click、指は 押し始め→離す→mousedown→click。どれかが届かなければ「捨てる」。
function press(o: O = {}): string {
  const r = o.type === 'mouse' ? [fire('pointerdown', o), fire('mousedown', o), fire('pointerup', o), fire('click', o)] : [fire('pointerdown', o), fire('pointerup', o), fire('mousedown', o), fire('click', o)]
  return r.every(Boolean) ? '通す' : r[3] ? '一部だけ捨てた' : '捨てる'
}
const tool = (to: Element, o: O = {}) => (fire('click', { ...o, x: 0, y: 0, to, detail: 0 }) ? '通す' : '捨てる')
const act = (k: string, to: Element) => { const a = hit('keydown', k, to); const b = hit('keyup', k, to); return a && b ? '通す' : '捨てる' }
const by = (way: string, to: Element, o: O = {}) => (way === 'f' ? press(o) : way === 't' ? tool(to) : act(way === 'e' ? 'Enter' : ' ', to))
const swap = (a: Element, id = 'B', tag = 'button') => { drop(a); return put(id, 100, 100, tag) }

const listen = (e: Event) => got.push(e.type)
const NAMES = ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'pointercancel', 'click', 'keydown', 'keyup']
beforeEach(() => {
  document.body.innerHTML = ''; boxes.clear(); fingers.clear(); queue = []; told = []; got = []; clock = 1000
  installRepeatPress((s) => told.push(s))
  setWorldForTest({ now: () => clock, at, rect: (el) => (boxes.get(el) ?? { left: 0, top: 0, right: 1000, bottom: 1000 }) as DOMRect, later: (f) => void queue.push(f), byHuman: (e) => (e as Event & { human?: boolean }).human !== false, shown: (el) => el.isConnected && !el.hasAttribute('data-hidden') })
  NAMES.forEach((n) => document.addEventListener(n, listen, true))
})
afterEach(() => { removeRepeatPressForTest(); NAMES.forEach((n) => document.removeEventListener(n, listen, true)) })

for (const [e, , want] of T1) STATES.forEach(([s], i) => (process.env.SHAPE === 'safari' && e === 'S5' && 'PX'.includes(s) ? undefined : test)?.(`${e}/${s}`, () => { // Safari では、離す前に click が来ることはないので、その 2 マスは作らない（ふつうの形のほうで流す）
  let a = put('A'), b: HTMLElement = a; put('C', 500, 500)
  if (s === 'P') fire('pointerdown')
  if ('DQX'.includes(s)) { press(); b = swap(a); if (s !== 'D') tick(100) }
  if ('IK'.includes(s)) { act('Enter', a); b = swap(a); tick(100) }
  if (s === 'X') fire('pointerdown')
  if (s === 'K') hit('keydown', 'Enter', b)
  let reach = true
  if (e === 'S1') reach = fire('pointerdown')
  if (e === 'S2') reach = fire('pointerdown', { x: 500, y: 500, id: 9, type: 'mouse' })
  if (e === 'S3') reach = fire('mousedown')
  if (e === 'S4') reach = fire('pointerup')
  if (e === 'S5') reach = fire('click')
  if (e === 'S6') reach = tool(b) === '通す'
  if (e === 'S7') reach = fire('pointercancel')
  if (e === 'S8') reach = hit('keydown', 'Enter', b)
  if (e === 'S9') reach = hit('keyup', 'Enter', b)
  if (e === 'S10') reach = hit('keydown', 'a', b)
  if (e === 'S11') reach = hit('keydown', 'Shift', b)
  if (e === 'S12') reach = hit('keydown', 'Enter', b, { repeat: true })
  if (e === 'S13') recountFrom(a)
  const st = stateForTest(), d = st.drop && st.keyDrop ? '指とキー' : st.drop ? '指' : st.keyDrop ? 'キー' : 'なし'
  expect(`${reach ? '届く' : '捨てる'}；${st.a}；${st.i}；${d}`).toBe(want[i])
}))

for (const [h, , place, noPlace] of T2) for (const [col, want] of [['p', place], ['k', noPlace]] as const) test(`${h}/${col}`, () => {
  const a = put('A'); a.setAttribute('data-press', 'on')
  let b: HTMLElement = a
  if (h === 'H3') { b = put('B', 130, 100, 'button', 20) } // A の右の端に、前からいる
  if (h === 'H4') b = put('B', 100, 141)
  if (h === 'H6') { b = put('B'); b.setAttribute('data-hidden', '') }
  if (col === 'p') press(); else act('Enter', a)
  tick(100)
  if (h === 'H2') a.setAttribute('data-press', 'off')
  if (h === 'H4') { boxes.set(a, { left: 0, top: 0, right: 10, bottom: 10 }); boxes.set(b, { left: 70, top: 80, right: 130, bottom: 120 }) }
  if (h === 'H5') b = put('B')
  if (h === 'H6') b.removeAttribute('data-hidden')
  if (h === 'H7') b = put('B', 100, 100, 'p')
  expect(col === 'p' ? press(h === 'H3' ? { x: 122 } : {}) : act('Enter', b)).toBe(want)
  expect(told.length).toBe(want === '捨てる' && h !== 'H7' ? 1 : 0)
})

const KIND: Record<string, (el: HTMLElement) => void> = { V9: (el) => el.setAttribute('aria-disabled', 'true'), V7: (el) => el.setAttribute('data-pressable', ''), V8: (el) => el.setAttribute('disabled', ''), V2: (el) => el.setAttribute('href', '/x') }
const TAG: Record<string, string> = { V2: 'a', V3: 'select', V4: 'textarea', V5: 'video', V6: 'label', V7: 'li', V10: 'div', V11: 'p' }
for (const [v, , want] of T3) want.forEach((w, i) => { if (!w.startsWith('起きない')) test(`${v}/${['u', 'r', 'm', 'c'][i]}`, () => {
  const a = put('A'); const keep = put('Z', 100, 100, 'span') // 押し始め・mousedown の時は、前からいた文（Z）に当たる
  press(); tick(100)
  const come = () => { drop(a); drop(keep); if (v !== 'V12') { const b = put('B', 100, 100, TAG[v] ?? 'button'); KIND[v]?.(b) } }
  // 本物の指の順：押し始め → 離す → mousedown → click。i 番目の合図の前に、別のものが来る
  const r = ['pointerdown', 'pointerup', 'mousedown', 'click'].map((name, k) => { if (k === i) come(); return fire(name) })
  expect(r).toEqual([0, 1, 2, 3].map((k) => k < i))
  expect(told.length).toBe(w === '捨てて知らせる' ? 1 : 0)
}) })

for (const [r, , want] of T4) WAYS.forEach(([w], i) => test(`${r}/${w}`, () => {
  const a = put('A'), near = put('N', 130, 100, 'button', 20)
  by(r[1]!, a)
  const b = r.startsWith('G') ? swap(a) : near
  tick(100)
  expect(by(w, b, r.startsWith('G') ? {} : { x: 122 })).toBe(want[i])
}))

const tall = (y: number) => () => { const a = put('A', 100, 100, 'button', 60, 80); press(); drop(a); put('B', 100, 100, 'button', 60, 80); tick(100); return press({ y }) }
const run: Record<string, () => string> = {}
const after = (ms: number, o: O = {}) => () => { const a = put('A'); press(); swap(a); tick(ms); return press(o) }
Object.assign(run, { L1: after(0), L2: after(499), L3: after(500), L4: after(501), L14: after(100, { x: 124 }), L15: after(100, { x: 125 }), L16: tall(124), L17: tall(125), L26: () => { const a = put('A'); press(); swap(a); tick(100); return [fire('pointerdown', { button: 2 }), fire('mousedown', { button: 2 })].every(Boolean) ? '通す' : '捨てる' } })
run.L5 = () => { const a = put('A'); fire('pointerdown'); clock += 600; fire('pointerup'); fire('mousedown'); fire('click'); swap(a); tick(100); return press() }
run.L6 = () => { const a = put('A'); press(); swap(a); clock += 700; flush(); return press({ time: 1150 }) }
run.L7 = () => { const a = put('A'); press(); swap(a); tick(1000); return press({ time: 200 }) }
run.L8 = () => { const a = put('A'); press(); swap(a); tick(400); const d = fire('pointerdown'); clock += 300; const r = [fire('pointerup'), fire('mousedown'), fire('click')]; return d || r.some(Boolean) ? '届いた' : '捨てる。離すまで、まるごと' }
const third = (ms: number) => () => { const a = put('A'); press(); swap(a); tick(250); expect(press()).toBe('捨てる'); tick(ms - 250); return press() }
run.L9 = third(499); run.L10 = third(501)
const again = (ms: number) => () => { const a = put('A'); press(); tick(2000); recountFrom(a); swap(a); tick(ms); return press() }
run.L11 = again(500); run.L12 = again(501)
run.L13 = () => { const a = put('A'); put('N', 130, 100, 'button', 20); press(); tick(1000); press({ x: 122 }); tick(1000); recountFrom(a); swap(a); tick(100); return press() === '通す' ? '効かない。B への押しは通す' : '捨てる' }
const pull = (b: Element, y: number) => [fire('pointerdown', { y }), fire('pointerup', { y }), fire('mousedown', { y, to: b }), fire('click', { y, to: b })].every(Boolean) ? '通す' : '捨てる'
run.L18 = () => { const a = put('A'); const p = pull(a, 132); tick(200); return p === '通す' && pull(a, 132) === '通す' ? '2 回とも通す' : '捨てる' }
run.L19 = () => { put('A', 100, 160); const b = put('B', 100, 100); fire('pointerdown', { y: 145 }); fire('pointerup', { y: 145 }); fire('mousedown', { y: 145 }); fire('click', { y: 145 }); tick(200); return pull(b, 132) }
const during = (type: string, tag: string) => () => { const a = put('A'); fire('pointerdown', { type }); drop(a); put('B', 100, 100, tag); fire('pointerup', { type }); fire('mousedown', { type }); const r = fire('click', { type, to: type === 'mouse' ? document.body : undefined }); return (r ? '通す（何も起きない）' : '捨てて') + (told[0]?.why === 'moved' ? '、「画面が変わった」と知らせる' : '') }
run.L20 = during('touch', 'button')
run.L21 = () => { const a = put('A'); const o = { type: 'mouse' }; fire('pointerdown', o); fire('mousedown', o); drop(a); put('B'); fire('pointerup', o); return fire('click', { ...o, to: document.body }) && told.length === 0 ? '通す（何も起きない）' : '捨てる' }
run.L22 = () => during('touch', 'p')() + (told.length === 0 ? '。知らせない' : '')
run.L23 = () => { const a = put('A', 100, 100, 'button', 400); const o = { type: 'mouse' }; fire('pointerdown', o); fire('mousedown', o); fire('pointerup', { ...o, x: 200 }); fire('click', { ...o, x: 200 }); drop(a); put('B', 100, 100, 'button', 400); tick(100); return press({ ...o, x: 200 }) }
run.L24 = () => { const l = put('L', 100, 100, 'label') as HTMLLabelElement, i = put('i', 300, 300, 'input'); l.htmlFor = 'i'; const p = press(); return p === '通す' && tool(i) === '通す' ? '2 つとも通す' : '捨てる' }
run.L25 = () => { const a = put('A', 100, 100, 'textarea'); hit('keydown', 'Enter', a, { composing: true }); const b = swap(a); tick(50); return stateForTest().i === 'なし' && act('Enter', b) === '通す' ? '変換中のは覚えない。2 回目は通す' : '捨てる' }
run.L27 = () => { const a = put('A'); fire('pointerdown'); fire('pointercancel'); swap(a); tick(100); return press() === '通す' ? '通す。押していないため' : '捨てる' }
run.L28 = () => { const a = put('A'); press(); swap(a); tick(100); fire('pointerdown'); fire('pointercancel'); return told.length === 0 && !stateForTest().drop ? '知らせない' : '知らせる' }
run.L29 = () => { const a = put('A'); put('C', 500, 500); press(); swap(a); tick(100); fire('pointerdown'); const c = press({ x: 500, y: 500, id: 9, type: 'mouse' }); const r = [fire('pointerup'), fire('mousedown', { id: 1 }), fire('click')]; return c === '通す' && !r[0] && !r[2] ? '別の指は通す。1 本目は離すまで捨てる' : `${c} ${r.join()}` }
run.L30 = () => { put('A'); const b = put('B', 140, 100, 'button', 20); press({ x: 121 }); tick(100); boxes.set(b, { left: 128.3, top: 80, right: 148.3, bottom: 120 }); const r = [fire('pointerdown', { x: 131 }), fire('pointerup', { x: 131 }), fire('mousedown', { x: 129 }), fire('click', { x: 129 })]; return r.every(Boolean) ? '通す' : '捨てる' }
run.L31 = () => { const a = put('A'); act('Enter', a); const b = swap(a); tick(100); expect(hit('keydown', 'Enter', b)).toBe(false); window.dispatchEvent(new Event('blur')); return !stateForTest().keyDrop && hit('keyup', 'Enter', b) ? '届く。印は残っていない' : '捨てる' }
run.L32 = () => { const a = put('A'), c = put('C', 500, 500); press(); tick(100); expect(tool(c)).toBe('通す'); swap(a); tick(200); return press() }
run.L33 = () => { const a = put('A'); fire('click', { detail: 0, trusted: false }); swap(a); tick(100); return stateForTest().i === 'なし' && press() === '通す' ? 'アプリの click は覚えない。通す' : '捨てる' }
run.L34 = () => { put('A'); put('N', 130, 100, 'button', 20); press(); tick(100); const o = { x: 122 }; fire('pointerdown', o); fire('pointerup', o); fire('mousedown', o); put('B'); boxes.set(document.getElementById('B')!, { left: 110, top: 80, right: 150, bottom: 120 }); const r = fire('click', o), st = (tick(0), stateForTest()); return !r && st.a === 'A' && st.i === 'A' ? '捨てる。覚えは 1 回目のまま' : `変わった ${st.a} ${st.i}` }
run.L35 = () => { const o = { type: 'mouse' }, li = put('R', 300, 100, 'li', 500); li.setAttribute('data-pressable', ''); put('A', 100, 100, 'a', 100, 100).setAttribute('href', '/x'); fire('pointerdown', o); fire('mousedown', o); fire('pointerup', { ...o, x: 300 }); return fire('click', { ...o, x: 300, to: li }) && told.length === 0 ? '通す' : '捨てる' }
run.L36 = () => { const a = put('A'), c = put('C', 500, 500), far = { x: 500, y: 500 }; press(); tick(1000); press(far); tick(600); recountFrom(a); drop(c); put('D', 500, 500); tick(100); return press(far) === '通す' ? '通す。C の時刻は延びない' : '捨てる' }
run.L37 = () => { const a = put('A'); hit('keydown', 'Enter', a); window.dispatchEvent(new Event('blur')); tick(1000); expect(tool(a)).toBe('通す'); const b = swap(a); tick(100); return tool(b) === '捨てる' ? '2 つ目を捨てる' : '通す' }
run.L38 = () => { const a = put('A'); pull(a, 132); const b = swap(a); tick(100); return act('Enter', b) }
run.L39 = () => { put('R', 100, 100, 'button', 300); const a = put('A'); press(); drop(a); tick(100); return press() }
run.L40 = () => { const a = put('A'), o = { type: 'mouse' }; a.setAttribute('data-press', 'cancel'); fire('pointerdown', o); fire('mousedown', o); a.setAttribute('data-press', 'pick'); fire('pointerup', o); return !fire('click', o) && told[0]?.why === 'moved' ? '捨てて、「画面が変わった」と知らせる' : '通す' }
run.L41 = () => { const a = put('A'); put('C', 500, 500); press(); swap(a); tick(100); fire('pointerdown'); const c = press({ x: 500, y: 500, id: 2, primary: false }), r = [fire('pointerup'), fire('mousedown'), fire('click')]; return c === '通す' && !r.some(Boolean) ? 'C は通る。1 本目は捨てたまま' : `${c} ${r.join()}` }
run.L42 = () => { put('A'); put('C', 500, 500); fire('pointerdown'); return fire('click', { x: 500, y: 500, id: 2, primary: false }) && told.length === 0 ? '通す。知らせない' : '捨てる' }
run.L43 = () => { const a = put('A'); fire('pointerdown'); swap(a); got = []; const r = fire('pointerup'); return got.join() === 'pointercancel' && !fire('mousedown') && !fire('click') && !r ? '「やめになった」がアプリに届く' : got.join() }
run.L44 = () => { const a = put('A'), o = { type: 'mouse' }; press(o); swap(a); tick(100); fire('pointerdown', o); fire('mousedown', o); fire('pointerup', o); const r = { ...o, button: 2 }; return [fire('pointerdown', r), fire('mousedown', r), fire('pointerup', r), fire('mouseup', r)].every(Boolean) && !stateForTest().drop ? '右の押しは全部届く。印は残っていない' : '捨てる' }
run.L45 = () => { const a = put('A'), o = { type: 'mouse' }; fire('pointerdown', o); fire('mousedown', o); fire('pointerup', o); tick(3000); fire('pointerup', { ...o, button: 2 }); swap(a); tick(100); return press(o) === '通す' ? '覚えの時刻は延びない' : '捨てる' }
run.L46 = () => { put('W', 100, 100, 'div', 800, 800); put('D', 100, 100, 'div', 200, 200); put('A', 188, 100, 'button', 20, 20); press({ x: 196 }); tick(100); return press({ x: 203 }) }
const shifted = (ms: number) => () => { const a = put('A'); fire('pointerdown'); swap(a); fire('pointerup'); fire('mousedown'); fire('click'); expect(told[0]?.why).toBe('moved'); tick(ms); return press() }
run.L47 = shifted(100); run.L48 = shifted(600)
run.L58 = () => { const a = put('A'); fire('pointerdown'); swap(a); fire('pointerup'); expect(told[0]?.why).toBe('moved'); tick(100); return press() }
run.L59 = () => { const a = put('A'); put('N', 130, 100, 'button', 20); press(); void a; tick(100); const o = { x: 122 }; fire('pointerdown', o); fire('pointerup', o); fire('mousedown', o); tick(300); const b = put('B'); boxes.set(b, { left: 110, top: 80, right: 150, bottom: 120 }); expect(fire('click', o)).toBe(false); tick(400); return press(o) }
run.L60 = () => { const a = put('A'), tapS = () => { fire('pointerdown'); fire('pointerup'); fire('mousedown'); return fire('click', { id: 1000, type: 'mouse' }) }; const one = tapS(); swap(a); tick(100); return one && !tapS() ? '1 回目は通し、2 回目は捨てる' : '通す' }
run.L61 = () => { const a = put('A', 100, 100, 'button', 60), n = put('N', 164, 100, 'button', 60); press({ x: 127 }); drop(a); boxes.set(n, { left: 100, top: 80, right: 160, bottom: 120 }); tick(100); return press({ x: 133 }) }
run.L62 = () => { put('A'); const r = [isPressing()]; fire('pointerdown'); r.push(isPressing()); fire('pointerup'); r.push(isPressing()); fire('mousedown'); fire('click'); fire('pointerdown'); fire('pointercancel'); r.push(isPressing()); return r.join() === 'false,true,false,false' ? '押している間だけ「はい」' : r.join() }
run.L63 = () => { const a = put('A'), was = console.error; let n = 0; console.error = () => n++; press(); swap(a); setWorldForTest({ now: () => clock, byHuman: () => true, at: () => { throw new Error('わざと') }, later: (f) => void queue.push(f) }); tick(100); const r = press(); console.error = was; return r === '通す' && n > 0 && stateForTest().a === 'なし' ? '押しは通す。覚えは消す' : r + n + stateForTest().a }
run.L64 = () => { const a = put('A'), was = console.error; console.error = () => {}; removeRepeatPressForTest(); installRepeatPress(() => { throw new Error('わざと') }); setWorldForTest({ now: () => clock, at, rect: (el) => boxes.get(el) as DOMRect, later: (f) => void queue.push(f), byHuman: () => true, shown: (el) => el.isConnected }); press(); const b = swap(a); tick(100); const r = [press(), tool(b), act(' ', b)]; console.error = was; return r.every((v) => v === '捨てる') ? '指・道具・キーとも、まるごと捨てる' : r.join() }
const between = (o: O) => () => { const a = put('A'); put('C', 500, 500); press(); swap(a); tick(100); const r = [fire('pointerdown'), fire('pointerup')], far = { x: 500, y: 500, ...o }, c = [fire('pointerdown', far)]; if (o.type === 'mouse') c.push(fire('mousedown', far)); r.push(fire('mousedown'), fire('click')); c.push(fire('pointerup', far)); if (o.type !== 'mouse') c.push(fire('mousedown', far)); c.push(fire('click', far)); return !r.some(Boolean) && c.every(Boolean) ? 'C は通る。1 本目は最後まで捨てる' : r.join() + ' ' + c.join() }
run.L65 = between({ type: 'mouse', id: 9 }); run.L66 = between({ id: 2, primary: false })
run.L67 = () => { const a = put('A', 100, 90, 'button', 60, 40), b = put('B', 400, 400); pull(a, 115); drop(a); boxes.set(b, { left: 70, top: 70, right: 130, bottom: 110 }); tick(150); const two = pull(b, 115); tick(150); const three = pull(b, 115), key = act('Enter', b); return [two, three, key].join() === '捨てる,捨てる,捨てる' ? '3 回目も Enter も捨てる' : [two, three, key].join() }
run.L68 = () => { put('A'); const m = { type: 'mouse' }; fire('pointerdown', m); fire('mousedown', m); fire('pointerup', { ...m, button: 2 }); const one = isPressing(); fire('pointerdown', m); window.dispatchEvent(new Event('blur')); return !one && !isPressing() ? 'どちらも「いいえ」に戻る' : '「はい」のまま' }
run.L69 = () => { put('A'); put('C', 500, 500); const m = { type: 'mouse', id: 1, x: 500, y: 500 }; const c = [fire('pointerdown', m), fire('mousedown', m)], f = [fire('pointerdown', { id: 5 }), fire('pointerup', { id: 5 }), fire('mousedown'), fire('click', { id: 1, type: 'mouse' })]; c.push(fire('pointerup', m), fire('click', m)); return [...c, ...f].every(Boolean) && told.length === 0 ? 'どちらも通す' : c.join() + ' ' + f.join() }
run.L70 = () => { const l = put('L', 100, 100, 'label') as HTMLLabelElement, i = put('i', 300, 300, 'input'); l.htmlFor = 'i'; const p = press(); drop(l); return p === '通す' && tool(i) === '通す' && told.length === 0 ? '2 つとも通す' : '捨てる' }
run.L71 = () => { const a = put('A', 100, 100, 'p'); fire('pointerdown'); drop(a); put('B'); clock += 700; const r = fire('pointerup'); return !r && told.length === 0 ? '捨てるが、知らせない' : String(told.length) }
run.L72 = () => { const a = put('A'); press(); const b = swap(a, 'B', 'textarea'); tick(100); hit('keydown', 'Process', b, { composing: true }); tick(100); return act('Enter', b) }
run.L73 = () => { const a = put('A'), b = put('B', 500, 500); act('Enter', a); a.setAttribute('data-hidden', ''); tick(100); return act('Enter', b) }
run.L74 = () => { put('K', 100, 100, 'button', 45, 26).setAttribute('data-r', '13'); put('N', 149, 100, 'button', 45, 26).setAttribute('data-r', '13'); press({ x: 118 }); tick(100); return press({ x: 130 }) }
run.L75 = () => { put('A'); const b = put('B', 100, 141); press({ y: 118 }); tick(100); boxes.set(document.getElementById('A')!, { left: 70, top: 39, right: 130, bottom: 79 }); boxes.set(b, { left: 70, top: 80, right: 130, bottom: 120 }); return press({ y: 100 }) }
run.L76 = () => { const o = { type: 'pen' }, li = put('R', 300, 100, 'li', 500); li.setAttribute('data-pressable', ''); put('A', 100, 100, 'a', 100, 100).setAttribute('href', '/x'); fire('pointerdown', o); fire('pointerup', { ...o, x: 300 }); fire('mousedown', o); return fire('click', { ...o, x: 300, to: li }) && told.length === 0 ? '通す' : '捨てる' }
run.L77 = () => { const a = put('A'), was = console.error; let failed = 0; console.error = () => void failed++; const w = { now: () => clock, rect: (el: Element) => (boxes.get(el) ?? { left: 0, top: 0, right: 1000, bottom: 1000 }) as DOMRect, later: (f: () => void) => void queue.push(f), byHuman: () => true, shown: (el: Element) => el.isConnected }, r = [fire('pointerdown')]; setWorldForTest({ ...w, at: () => { throw new Error('わざと') } }); r.push(fire('pointerdown', { id: 9, x: 500 })); setWorldForTest({ ...w, at }); swap(a); r.push(fire('pointerup'), fire('mousedown'), fire('click')); console.error = was; expect(failed).toBe(1); return r.every(Boolean) && told.length === 0 ? '通す（見張りの失敗で、人の押しを止めない）' : r.join() }
run.L78 = () => { const a = put('A'); press(); swap(a); tick(100); const o = { id: 2 }; expect([fire('pointerdown', o), fire('pointerup', o)].some(Boolean)).toBe(false); tick(600); return press({ id: 3 }) }
run.L79 = () => { const row = put('row', 120, 100, 'li', 300, 60); row.setAttribute('data-pressable', ''); const k = put('K', 100, 100, 'button', 45, 26), n = put('N', 149, 100, 'button', 45, 26); for (const b of [k, n]) { b.setAttribute('data-r', '13'); row.append(b) } press({ x: 118 }); boxes.set(row, { left: -30, top: 70, right: 270, bottom: 160 }); tick(100); return press({ x: 130 }) }
run.L80 = () => { put('R', 100, 100, 'button', 300); const a = put('A'); press(); a.setAttribute('data-hidden', ''); tick(100); return press() }
run.L81 = () => { const a = put('A'), was = console.error; put('C', 500, 500); console.error = () => {}; press(); swap(a); tick(100); const w = { now: () => clock, rect: (el: Element) => (boxes.get(el) ?? { left: 0, top: 0, right: 1000, bottom: 1000 }) as DOMRect, later: (f: () => void) => void queue.push(f), byHuman: () => true }, r = [fire('pointerdown')]; setWorldForTest({ ...w, at: () => { throw new Error('わざと') } }); fire('pointerdown', { x: 500, y: 500, id: 9 }); setWorldForTest({ ...w, at }); r.push(fire('pointerup'), fire('mousedown'), fire('click')); console.error = was; return r.some(Boolean) ? r.join() : '1 本目は、離すまで捨てる' }
run.L83 = () => { put('A'); press(); tick(100); expect([fire('pointerdown', { id: 3 }), fire('pointerup', { id: 3 })].every(Boolean)).toBe(true); put('B', 142, 100, 'button', 40); expect(fire('pointerdown', { id: 4, x: 123 })).toBe(false); return fire('click', { id: 3 }) ? '1 本目は通す' : '捨てる' }
run.L82 = () => { const a = put('A'); fire('pointerdown'); fire('pointerup'); swap(a); tick(9000); return !fire('click', { id: 55 }) && told.length === 1 ? '捨てて、1 回だけ知らせる' : '通す' }
const area = (el: Element, left: number, top: number, right: number, bottom: number) => void boxes.set(el, { left, top, right, bottom })
const mk = (id: string, left: number, top: number, right: number, bottom: number, tag = 'button') => { const el = put(id, 0, 0, tag); area(el, left, top, right, bottom); return el }
const second = () => { const a = put('A'); press(); swap(a); tick(100) }
run.L84 = () => { second(); const r = [fire('pointerdown'), fire('pointerup'), fire('mousedown')]; tick(1100); r.push(fire('click')); tick(5000); document.body.innerHTML = ''; boxes.clear(); second(); r.push(fire('pointerdown'), fire('pointerup')); tick(1100); r.push(fire('mousedown'), fire('click')); return r.some(Boolean) ? r.join() : '捨てる' }
run.L85 = () => { const a = put('A'); fire('pointerdown'); fire('pointerup'); fire('mousedown'); swap(a); tick(1100); return !fire('click') && told.length === 1 ? '捨てて、1 回だけ知らせる' : '通す' }
run.L86 = () => { mk('I', 0, 40, 300, 120); const p = mk('P', 0, 80, 300, 200); press({ y: 110 }); p.setAttribute('data-none', ''); tick(100); return press({ y: 110 }) }
run.L87 = () => { const pane = mk('pane', 0, 0, 400, 400, 'div'), i = mk('I', 50, 60, 250, 140); pane.append(i); i.setAttribute('data-clip', '90'); const a = mk('A', 50, 95, 90, 125); press({ x: 80, y: 110 }); i.removeAttribute('data-clip'); drop(a); tick(100); return press({ x: 100, y: 110 }) }
run.L88 = () => { let bad = 0, all = 0; for (const r of [0, 6, 13]) for (let x = 109; x < 124; x++) for (let y = 88; y < 113; y += 2) { document.body.innerHTML = ''; boxes.clear(); tick(5000); const row = mk('row', 0, 60, 300, 140, 'li'); mk('X', 60, 88, 104, 112); const n = mk('N', 108, 87, 153, 113); n.setAttribute('data-r', String(r)); press(); area(row, 0, 60, 300, 160); tick(100); if (at(x, y) === n) { all++; bad += press({ x, y }) === '通す' ? 0 : 1 } } return bad === 0 && all > 500 ? '全部通す' : bad + '/' + all }
run.L89 = () => { const a = mk('A', 0, 40, 300, 118); mk('F', 0, 126, 300, 200); press({ y: 110 }); area(a, 0, 40, 300, 111); mk('N', 0, 111, 300, 119); tick(100); return press({ y: 115 }) }
run.L90 = () => { mk('A', 60, 60, 140, 104); press(); tick(100); mk('N', 0, 111, 300, 119, 'a').setAttribute('href', '/'); return press({ y: 115 }) }
run.L91 = () => { mk('I', 0, 20, 300, 104); const p = mk('P', 0, 96, 300, 200); press({ y: 105 }); drop(p); tick(100); return press({ y: 100 }) }
run.L92 = () => { const o = { x: 118, id: 2 }, out: string[] = []; for (const late of [false]) { document.body.innerHTML = ''; boxes.clear(); told = []; tick(5000); const a = put('A', 100, 100, 'button', 20); put('N', 122, 100, 'button', 20); press(); drop(a); put('B', 100, 100, 'button', 20); tick(100); const r = [fire('pointerdown'), fire('pointerup')], c = [fire('pointerdown', o)]; r.push(fire('mousedown')); if (late) c.push(fire('pointerup', o)); r.push(fire('click')); if (!late) c.push(fire('pointerup', o)); c.push(fire('mousedown', o), fire('click', o)); out.push(!r.some(Boolean) && c.every(Boolean) && told.length === 1 ? '' : late + ' ' + r.join() + ' ' + c.join() + ' ' + told.length) } return out.join('') || '指 1 だけ捨てる。指 2 は通す。知らせは 1 回' }
run.L93 = () => { const m = { type: 'mouse', id: 1 }, a = put('A', 100, 100, 'button', 200); press(m); drop(a); put('B', 100, 100, 'button', 200); tick(100); const r = [fire('pointerdown', m), fire('mousedown', m), fire('mousedown', { ...m, button: 2 }), fire('mouseup', { ...m, x: 130 }), fire('click', { ...m, x: 130 })]; r.splice(2, 1); return r.some(Boolean) ? r.join() : '捨てる' }
run.L94 = () => { const m = { type: 'mouse', id: 1 }; put('A'); fire('pointerdown', { ...m, button: 2 }); fire('mousedown', { ...m, button: 2 }); fire('mousedown', m); const on = isPressing(); fire('mouseup', { ...m, x: 400 }); fire('pointerup', { ...m, button: 2, x: 400 }); return on && !isPressing() ? '「押している途中」が残らない' : '残る' }
run.L95 = () => { const a = mk('A', 70, 70, 130, 110), b = mk('B', 370, 380, 430, 420); pull(a, 115); drop(a); area(b, 70, 70, 130, 110); tick(150); const o = { y: 115 }, p = { y: 115, id: 2 }; fire('pointerdown', o); fire('pointerup', o); fire('pointerdown', p); fire('mousedown', { ...o, to: b }); const r = [fire('click', { ...o, to: b })]; fire('pointerup', p); fire('mousedown', { ...p, to: b }); r.push(fire('click', { ...p, to: b })); return r.some(Boolean) ? r.join() : 'どちらも、動かさない' }
run.L97 = () => { const l = put('L', 100, 100, 'label') as HTMLLabelElement, i = put('i', 300, 300, 'input'); l.htmlFor = 'i'; expect(press()).toBe('通す'); drop(l); area(i, 70, 80, 130, 120); clock += 100; return press() }
run.L98 = () => { put('C', 500, 500); second(); const r = [fire('pointerdown'), fire('pointerup')]; tick(1100); const c = fire('pointerdown', { id: 2, x: 500, y: 500 }); r.push(fire('mousedown'), fire('click')); return c && !r.some(Boolean) ? '捨てる' : r.join() }
run.L99 = () => { put('A'); press(); tick(100); const n = mk('N', 0, 131, 300, 139, 'a'); n.setAttribute('href', '/'); return pull(n, 120) }
run.L100 = () => { const o = { x: 118, id: 2 }, a = put('A', 100, 100, 'button', 20); put('N', 122, 100, 'button', 20); press(); drop(a); put('B', 100, 100, 'button', 20); tick(100); const r = [fire('pointerdown'), fire('pointerup')], c = [fire('pointerdown', o), fire('pointerup', o)]; r.push(fire('mousedown'), fire('click')); c.push(fire('mousedown', o), fire('click', process.env.SHAPE === 'safari' ? { x: 118 } : o)); return !r.some(Boolean) && c.every(Boolean) ? '指 1 は捨てる。指 2 は通す' : r.join() + ' ' + c.join() }
run.L101 = () => { put('A', 100, 100, 'button', 20); put('N', 122, 100, 'button', 20); const m = { type: 'mouse', id: 1 }, o = { x: 118, id: 5 }, c = [fire('pointerdown', m), fire('mousedown', m), fire('pointerdown', o), fire('pointerup', o), fire('mousedown', o), fire('click', process.env.SHAPE === 'safari' ? { ...o, id: 1, type: 'mouse' } : o), fire('pointerup', m), fire('mouseup', m), fire('click', m)]; c.splice(7, 1); return c.every(Boolean) && told.length === 0 ? 'どちらも通す' : c.join() + told.length }
run.L102 = () => { second(); const o = { id: 2 }, r = [fire('pointerdown', o), fire('pointerdown', { id: 3 }), fire('pointerup', { id: 3 }), fire('pointerup', o)]; const c = (id: number) => fire('click', process.env.SHAPE === 'safari' ? {} : { id }); r.push(fire('mousedown'), c(3), fire('mousedown'), c(2)); return !r.some(Boolean) && told.length > 0 ? 'どちらも捨てる' : r.join() }
run.L103 = () => { mk('I', 0, 0, 300, 300); const p = mk('P', 80, 80, 240, 240); p.setAttribute('data-r', '80'); press({ x: 106, y: 106 }); drop(p); tick(100); return press({ x: 85, y: 85 }) }
run.L104 = () => { mk('K', 60, 80, 104, 120); const n = mk('N', 108, 80, 150, 120); press({ x: 130 }); mk('Z', 400, 400, 420, 420); tick(5000); press({ x: 100 }); area(n, 106, 80, 170, 120); tick(100); return press({ x: 110 }) }
const stale = () => { second(); fire('pointerdown', { id: 2 }); clock += 700; fire('pointerup', { id: 2 }); tick(60000); told = []; return document.getElementById('B')! }
run.L105 = () => { drop(stale()); const l = put('L', 100, 100, 'label') as HTMLLabelElement, i = put('i', 300, 300, 'input'); l.addEventListener('click', (e) => e.preventDefault()); l.htmlFor = 'i'; return press({ id: 3 }) === '通す' && fire('click', { to: i, id: 3 }) && told.length === 0 ? '2 つとも通す' : '捨てる' }
run.L106 = () => { const r: boolean[] = []; for (const x of [101, 108]) { document.body.innerHTML = ''; boxes.clear(); stale(); r.push(fire('pointerdown', { id: 3, x: 101 }), fire('pointerup', { id: 3, x: 108 }), fire('mousedown', { x }), fire('click', process.env.SHAPE === 'safari' ? { x } : { x, id: 3 })) } return r.every(Boolean) && told.length === 0 ? '通す' : r.join() }
run.L107 = () => { put('C', 500, 500); second(); const o = { id: 2 }, r = [fire('pointerdown', o), fire('pointerup', o)], c = press({ x: 500, y: 500, id: 1, type: 'mouse' }); r.push(fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? {} : o)); return !r.some(Boolean) && c === '通す' ? '指は捨てる。マウスは通す' : r.join() + c }
run.L108 = () => { const a = put('A'), m = { id: 1, type: 'mouse' }; fire('pointerdown', m); fire('mousedown', m); fire('pointerup', m); swap(a); tick(60000); return [fire('pointerdown', { id: 5 }), fire('pointerup', { id: 5 }), fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? m : { id: 5 })].every(Boolean) && told.length === 0 ? '通す' : '捨てる' }
run.L109 = () => { stale(); const m = { id: 1, type: 'mouse' }; fire('pointerdown', { ...m, button: 2, buttons: 2 }); const r = [fire('mousedown', { ...m, buttons: 3 }), fire('click', { ...m, buttons: 2 })]; return r.every(Boolean) && told.length === 0 ? '通す' : r.join() }
run.L110 = () => { put('A', 100, 100, 'button', 20); const n = put('N', 122, 100, 'button', 20), m = { x: 118, id: 1, type: 'mouse' }; press(); drop(document.getElementById('A')!); put('B', 100, 100, 'button', 20); void n; tick(100); const r = [fire('pointerdown', { id: 2 }), fire('pointerup', { id: 2 })], c = [fire('pointerdown', m), fire('mousedown', m)]; r.push(fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? {} : { id: 2 })); c.push(fire('pointerup', m), fire('click', m)); return !r.some(Boolean) && c.every(Boolean) && told.length === 1 ? '指は捨てる。マウスは通す' : r.join() + ' ' + c.join() + told.length }
run.L111 = () => { const m = { id: 1, type: 'mouse' }; second(); const r = [fire('pointerdown', m), fire('mousedown', m), fire('pointerup', m)]; put('C', 300, 300); const c = [fire('mousedown', { x: 300, y: 300, id: 7 }), fire('click', { x: 300, y: 300, id: 7 })]; return !r.some(Boolean) && c.every(Boolean) ? '前の押しは捨てたまま。離れた click は通す' : r.join() + ' ' + c.join() }
run.L112 = () => { mk('row', 0, 60, 300, 140, 'li'); mk('X', 60, 80, 104, 120); const n = mk('N', 108, 80, 122, 120); press(); area(n, 108, 80, 126, 120); tick(100); return press({ x: 120 }) }
run.L113 = () => { const m = { id: 1, type: 'mouse' }, a = put('A'); press(m); drop(a); put('B', 100, 100, 'button', 200); tick(100); const o = { ...m, x: 130 }, r = [fire('pointerdown', m), fire('mousedown', m), fire('pointerup', o), fire('mouseup', o), fire('click', o)]; return r.some(Boolean) ? r.join() : '捨てる' }
run.L114 = () => { second(); fire('pointerdown', { id: 2 }); fire('pointerup', { id: 2 }); tick(60000); told = []; const o = { id: 3, x: 100.6 }; return [fire('pointerdown', o), fire('pointerup', o), fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? {} : { id: 3 })].every(Boolean) && told.length === 0 ? '通す' : '捨てる' }
run.L115 = () => { const m = { id: 1, type: 'mouse' }, a = put('A'); a.setAttribute('disabled', ''); fire('pointerdown', m); fire('pointerup', m); swap(a); tick(60000); fire('pointerdown', { ...m, button: 2, buttons: 2 }); fire('mousedown', { ...m, button: 2, buttons: 2 }); const r = [fire('mousedown', { ...m, buttons: 3 }), fire('mouseup', { ...m, buttons: 2 }), fire('click', { ...m, buttons: 2 })]; fire('pointerup', { ...m, button: 2 }); return r.every(Boolean) && told.length === 0 ? '通す' : r.join() + told.length }
run.L116 = () => { const a = put('A', 100, 100, 'button', 20); put('N', 122, 100, 'button', 20); press(); drop(a); tick(50); const p = { x: 113, id: 2 }, m = { id: 1, type: 'mouse', x: 122 }; fire('pointerdown', p); fire('pointerup', p); fire('pointerdown', m); fire('mousedown', m); fire('pointerup', m); const b = put('B', 112, 100, 'button', 24), d = [fire('mousedown', p), fire('click', process.env.SHAPE === 'safari' ? { x: 113 } : p), fire('click', m)]; tick(50); return d.some(Boolean) ? d.join() : act('Enter', b) }
run.L117 = () => { put('C', 500, 500); second(); const r = [fire('pointerdown'), fire('pointerup')]; tick(1100); const c = fire('pointerdown', { x: 500, y: 500 }); r.push(fire('mousedown'), fire('click')); return c && !r.some(Boolean) && told.length === 1 ? '1 本目は捨てたまま' : c + r.join() }
run.L118 = () => { const m = { id: 1, type: 'mouse' }; put('C', 500, 500); second(); const r = [fire('pointerdown', m), fire('mousedown', m), fire('pointerup', m)]; tick(600); const c = fire('pointerdown', { x: 500, y: 500, id: 5 }); r.push(fire('click', m)); return c && !r.some(Boolean) && told.length === 1 ? 'マウスは捨てたまま' : c + r.join() }
run.L119 = () => { const o = { id: 7, type: 'pen' }; put('C', 500, 500); second(); const r = [fire('pointerdown', o), fire('pointerup', o)]; tick(600); const c = fire('pointerdown', { x: 500, y: 500, id: 5 }); r.push(fire('mousedown'), fire('click', o)); return c && !r.some(Boolean) && told.length === 1 ? 'ペンは捨てたまま' : c + r.join() }
run.L120 = () => { const m = { id: 1, type: 'mouse', x: 130 }; second(); fire('pointerdown', { id: 2 }); fire('pointerup', { id: 2 }); drop(document.getElementById('B')!); put('W', 100, 100, 'button', 300, 80); tick(60000); told = []; const r = [fire('pointerdown', m), fire('mousedown', m)], u = { ...m, x: 100, buttons: 2 }; fire('mousedown', { ...m, button: 2, buttons: 3 }); r.push(fire('mouseup', u), fire('click', u)); fire('pointerup', { ...m, x: 100, button: 2 }); return r.every(Boolean) && told.length === 0 ? '通す' : r.join() + told.length }
const near14 = (late: number) => { second(); fire('pointerdown', { id: 2, y: 115 }); fire('pointerup', { id: 2, y: 115 }); tick(60000); told = []; const to = document.getElementById('B')!, o = { id: 3, y: 132, to }, s = { y: 118 }; return [fire('pointerdown', o), fire('pointerup', o), (tick(late), fire('mousedown', s)), fire('click', process.env.SHAPE === 'safari' ? s : { ...s, id: 3 })].every(Boolean) && told.length === 0 ? '通す' : '捨てる' }
run.L121 = () => near14(0)
run.L122 = () => near14(400)
run.L123 = () => { second(); fire('pointerdown', { id: 2 }); fire('pointerup', { id: 2 }); tick(60000); const r = { id: 1, type: 'mouse', button: 2 }; return [fire('pointerdown', { ...r, buttons: 2 }), fire('mousedown', { ...r, buttons: 2 }), fire('pointerup', r), fire('mouseup', r)].every(Boolean) ? '右の押しは全部届く' : '捨てる' }
run.L124 = () => { put('A', 100, 100, 'button', 20); fire('pointerdown'); fire('pointerup'); put('B', 122, 100, 'button', 20); tick(400); fire('pointerdown', { x: 118, id: 2 }); return [fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? {} : { id: 1 })].every(Boolean) && told.length === 0 ? '1 本目は通す' : '捨てる' }
run.L125 = () => { const a = put('A', 100, 100, 'button', 20); put('N', 122, 100, 'button', 20); press(); drop(a); put('B', 100, 100, 'button', 20); tick(400); const o = { x: 118, id: 2 }; fire('pointerdown'); fire('pointerup'); tick(220); fire('pointerdown', o); fire('pointerup', o); tick(100); const r = [fire('mousedown'), fire('click', process.env.SHAPE === 'safari' ? {} : { id: 1 })], c = [fire('mousedown', { x: 118 }), fire('click', process.env.SHAPE === 'safari' ? { x: 118 } : o)]; return !r.some(Boolean) && c.every(Boolean) ? '1 本目は捨てる。2 本目は通す' : r.join() + ' ' + c.join() }
run.L126 = () => { second(); tick(380); fire('pointerdown', { id: 2, y: 115 }); fire('pointerup', { id: 2, y: 115 }); told = []; tick(30); const to = document.getElementById('B')!, o = { id: 3, y: 132, to }, s = { y: 118 }, r = [fire('pointerdown', o)]; tick(50); r.push(fire('pointerup', o), fire('mousedown', s), fire('click', process.env.SHAPE === 'safari' ? s : { ...s, id: 3 })); return r.every(Boolean) && told.length === 0 ? '通す' : r.join() + told.length }
run.L127 = () => { const a = put('A'); fire('pointerdown', { id: 2, y: 115 }); fire('pointerup', { id: 2, y: 115 }); drop(a); const to = put('V', 100, 100, 'div', 400, 400); tick(30); const o = { id: 3, y: 132, to }, s = { y: 118 }; fire('pointerdown', o); tick(40); fire('pointerup', o); return [fire('mousedown', s), fire('click', process.env.SHAPE === 'safari' ? s : { ...s, id: 3 })].some(Boolean) ? '幕に届く' : '捨てる' }
const saf = process.env.SHAPE === 'safari'
const ck = (o: O, late = 0): O => (saf ? { x: o.x, y: o.y, to: o.to, time: clock + late } : { ...o, time: clock + late })
const res = (r: boolean[]) => (r.some(Boolean) ? (r.every(Boolean) ? '通す' : '一部') : '捨てる')
const slideSnap = (hold: number) => () => { const a = put('A'); press({ y: 108 }); const b = swap(a); tick(450); fire('pointerdown', { id: 2, y: 132 }); tick(hold); fire('pointerup', { id: 2, y: 143 }); const s = { id: 2, y: 118, to: b }; return res([fire('mousedown', s), fire('click', ck(s))]) + told.length }
const dropSlide = (hold: number) => () => { const a = put('A'); press({ y: 110 }); const b = swap(a); tick(450); const d = fire('pointerdown', { id: 2, y: 119 }); tick(hold); const u = fire('pointerup', { id: 2, y: 134 }); const s = { id: 2, y: 109, to: b }; return res([d, u, fire('mousedown', s), fire('click', ck(s))]) + told.length }
const stale2 = (x: number, y: number, cx: number, cy: number, gap = 600, late = 60) => () => { const a = put('A'); a.setAttribute('disabled', ''); fire('pointerdown', { id: 2 }); fire('pointerup', { id: 2 }); drop(a); const b = put('B'); tick(gap); const o = { id: 3, x, y, to: inside(x, y) }; fire('pointerdown', o); fire('pointerup', o); tick(late); const s = { id: 3, x: cx, y: cy, to: b }; return res([fire('mousedown', s), fire('click', ck(s))]) + told.length }
const lost = (way: 'key' | 'mouse', out: boolean) => () => { const a = put('A', 12, 100, 'button', 20), e = put('E', 500, 500); press({ x: 6 }); tick(50); const o = { id: 2, x: 6 }; fire('pointerdown', o); const far = { x: 500, y: 500, type: 'mouse', id: 9 }; if (way === 'key') act('Enter', e); else press(far); drop(e); const f = put('F', 500, 500); tick(50); if (out) put('B', 12, 100, 'button', 20); fire('pointerup', { id: 2, x: out ? -5 : 6 }); if (!out) put('B', 12, 100, 'button', 20); const c = res([fire('mousedown', o), fire('click', ck(o))]); void a; tick(50); return c + '→' + (way === 'key' ? act('Enter', f) : press(far)) }
const words = (f: () => string, good: string, want: string) => { const r = f(); return r === good ? want : r }
run.L130 = () => words(slideSnap(20), '捨てる1', '捨てて、知らせは 1 回')
run.L131 = () => words(dropSlide(80), '捨てる1', '捨てて、知らせは 1 回')
run.L132 = () => words(stale2(100, 124, 100, 110), '通す0', '通す')
run.L133 = () => { const a = put('A', 100, 100, 'button', 20); const n = put('N', 122, 100, 'button', 20); press({ type: 'mouse', id: 9, x: 108, y: 112 }); drop(a); put('B', 100, 100, 'button', 20); tick(100); const m = { type: 'mouse', id: 9, x: 108, y: 112 }; expect(fire('pointerdown', m)).toBe(false); fire('mousedown', m); tick(300); const o = { id: 2, x: 118, y: 131 }; fire('pointerdown', o); fire('pointerup', o); tick(60); const s = { id: 2, x: 118, y: 117, to: n }; return res([fire('mousedown', s), fire('click', ck(s))]) }
run.L134 = () => words(lost('key', true), '捨てる→捨てる', '指も 2 回目の Enter も捨てる')
run.L135 = () => words(lost('key', false), '捨てる→捨てる', '指も 2 回目の Enter も捨てる')
run.L136 = () => words(() => { put('A', 12, 100, 'button', 20); const m = { type: 'mouse', id: 9, x: 6 }; press(m); tick(100); fire('pointerdown', m); fire('mousedown', m); const u = { ...m, x: -5, to: document as unknown as Element }; fire('pointerup', u); fire('mouseup', u); fire('click', u); return String(told.length) }, '0', '知らせは出ない')
run.L139 = () => { second(); tick(380); const f = { id: 2 }, m = { id: 9, type: 'mouse' }; fire('pointerdown', f); fire('pointerup', f); tick(60); const r = [fire('pointerdown', m), fire('mousedown', m)], c = fire('click', ck(f)); tick(20); r.push(fire('pointerup', m), fire('click', m)); return !c && r.every(Boolean) ? '指の click は捨てる。マウスは通す' : c + ' ' + r }
run.L140 = () => words(lost('mouse', false), '捨てる→捨てる', '指も 2 回目のマウスも捨てる')
const pinchKeys = () => { const e = put('E', 500, 500), a = put('A'); press(); act('Enter', e); drop(e); put('F', 500, 500); tick(200); const o = { id: 2, x: 85 }, m = { id: 9, type: 'mouse', x: 115 }; fire('pointerdown', o); fire('pointerup', o); fire('pointerdown', m); fire('mousedown', m); fire('pointerup', m); flush(); swap(a); const r = [fire('click', ck(o)), fire('click', m)]; expect(r).toEqual([false, false]); flush() }
run.L141 = () => { pinchKeys(); tick(350); return act('Enter', document.getElementById('F')!) }
run.L142 = () => { pinchKeys(); tick(350); return press() }
const closedBy = (how: (c: Element) => string) => () => { const a = put('A'), c = put('C', 500, 500); press(); tick(600); expect(how(c)).toBe('通す'); recountFrom(a); swap(a); tick(100); return press() }
run.L143 = closedBy((c) => act('Enter', c)); run.L144 = closedBy((c) => tool(c))
run.L145 = () => { const a = put('A'); press(); tick(600); hit('keydown', 'a', a); recountFrom(a); swap(a); tick(100); return press() }
run.L150 = () => { const a = put('A'), c = put('C', 500, 500); press({ type: 'mouse' }); tick(300); act('Enter', c); tick(300); hit('keydown', 'x', c); recountFrom(a); swap(a); tick(100); return press({ type: 'mouse' }) }
const stays = (r: boolean[]) => (r.every(Boolean) ? '「押している途中」のまま' : '離したと見た ' + r.join())
run.L151 = () => { put('A'); const r: boolean[] = [], m = { type: 'mouse', id: 1 }, p = { type: 'pen', id: 8 }; for (const [held, hover] of [[p, m], [m, p]]) { fire('pointerdown', held); fire('pointermove', { ...hover, x: 500, y: 500, buttons: 0 }); r.push(isPressing()); fire('pointerup', held); fire('click', held); expect(isPressing()).toBe(false) } return stays(r) }
run.L152 = () => { put('A'); put('C', 500, 500); const m = { type: 'mouse', id: 1 }, f = { x: 500, y: 500, id: 5 }; fire('pointerdown', m); fire('mousedown', m); fire('pointerdown', f); fire('pointerup', f); fire('mousedown', f); fire('mouseup', f); fire('click', ck(f)); return stays([isPressing()]) }
run.L153 = () => { put('A'); put('C', 500, 500); fire('pointerdown', { id: 5 }); press({ x: 500, y: 500, id: 6 }); return stays([isPressing()]) }
run.L154 = () => { put('A'); const m = { type: 'mouse', id: 1 }, r = { ...m, button: 2 }; fire('pointerdown', m); fire('mousedown', m); fire('mousedown', { ...r, buttons: 3 }); fire('mouseup', { ...r, buttons: 1 }); return stays([isPressing()]) }
run.L155 = () => { put('A'); put('C', 500, 500); const m = { x: 500, y: 500, type: 'mouse', id: 1 }; fire('pointerdown', { id: 5 }); tick(9900); press(m); const on = isPressing(); tick(200); press(m); return on && !isPressing() ? '10 秒たつまでの押しでは残り、10 秒を過ぎた押しで消える' : `${on} ${isPressing()}` }
const byEsc = (wait: number) => () => { const a = put('A'); press({ type: 'mouse' }); tick(wait); hit('keydown', 'Escape', document.body); closedByKey(); recountFrom(a); swap(a); tick(100); return press({ type: 'mouse' }) }
run.L156 = byEsc(600); run.L157 = byEsc(100)
const M1 = { type: 'mouse', id: 1 }, FAR = { ...M1, x: 500, y: 500 }
run.L159 = () => { put('C', 500, 500); second(); const r = [fire('pointerdown', M1), fire('mousedown', M1)], c = press(FAR); r.push(fire('pointerup', M1), fire('mouseup', M1), fire('click', M1)); return c === '通す' && !r.some(Boolean) && !isPressing() ? '道具は通す。2 回目は捨てたまま' : c + ' ' + r.join() + isPressing() }
run.L160 = () => { put('C', 500, 500); const a = put('A'); fire('pointerdown', M1); fire('mousedown', M1); expect(press(FAR)).toBe('通す'); fire('pointerup', M1); expect(fire('click', M1)).toBe(true); swap(a); tick(100); return press(M1) }
run.L161 = () => { second(); const r = [fire('pointerdown', M1), fire('mousedown', M1)]; press(M1); r.push(fire('pointerup', M1), fire('click', M1)); return r.some(Boolean) ? r.join() : '2 回目は捨てたまま' }
run.L162 = () => { put('L', 100, 100, 'a').setAttribute('href', '#'); const t = put('T', 100, 100, 'span'); t.setAttribute('data-press-closes', ''); const r = [fire('pointerdown'), fire('pointerup')]; drop(t); r.push(fire('mousedown'), fire('click')); return r[0] && !r[3] && told.length === 0 ? '捨てて、知らせない' : r.join() + told.length }
run.L163 = () => { put('A'); const p = { type: 'pen', id: 8 }; fire('pointerdown', p); const on = isPressing(); tick(1000); press(p); return on && !isPressing() ? '「押している途中」が残らない' : '残る' }
run.L164 = () => {
  const bad: string[] = [], T: Record<string, O> = { m: { type: 'mouse', id: 1 }, p: { type: 'pen', id: 8 }, t: { id: 5 } }
  for (const [u, o] of ['mm', 'mp', 'mt', 'pm', 'pt', 'tm']) for (const order of ['UuOo', 'UOuo', 'UOou', 'OUuo', 'OUou']) {
    document.body.innerHTML = ''; boxes.clear(); fingers.clear(); tick(60000); told = []; put('C', 500, 500); second()
    const got: Record<string, boolean[]> = { u: [], o: [] }
    for (const s of order) {
      const who = s.toLowerCase(), kind = (who === 'u' ? u : o)!, at = who === 'u' ? T[kind]! : { ...T[kind]!, x: 500, y: 500 }, r = got[who]!, m = kind === 'm'
      if (s !== who) { r.push(fire('pointerdown', at)); if (m) r.push(fire('mousedown', at)) } else { r.push(fire('pointerup', at)); if (!m) r.push(fire('mousedown', at)); r.push(fire('mouseup', at), fire('click', kind === 't' ? ck(at) : at)) }
      tick(20)
    }
    // 捨てた押しの mouseup は、ownerAt が見分けられれば止まる。通す側は、全部届く
    if (got.u!.some(Boolean) || !got.o!.every(Boolean) || told.length !== 1 || isPressing()) bad.push(u! + o! + ' ' + order + ' ' + got.u!.map(Number).join('') + '/' + got.o!.map(Number).join('') + ' 知らせ' + told.length + (isPressing() ? ' 途中' : ''))
  }
  return bad.length === 0 ? '2 回目だけを捨て、もう片方は通す。知らせは 1 回' : bad.join('\n')
}
run.L165 = () => { put('A'); const m = { type: 'mouse', id: 1 }, r: boolean[] = []; fire('pointerdown', m); fire('mousedown', { ...m, detail: 1 }); r.push(isPressing()); tick(1000); fire('pointerdown', m); fire('mousedown', { ...m, detail: 1 }); fire('pointerup', m); fire('click', m); r.push(!isPressing()); fire('pointerdown', m); fire('mousedown', { ...m, detail: 1 }); tick(10100); press(); r.push(!isPressing()); return r.every(Boolean) ? '「押している途中」が残らない' : r.join() }
run.L166 = () => { const i = put('i', 300, 300, 'input'), a = put('A'); press(); tick(50); const f = { id: 2 }, g = { id: 3, x: 118 }; fire('pointerdown', f); fire('pointerdown', g); fire('pointerup', f); hit('keydown', 'a', i); fire('pointerup', g); swap(a); for (const q of [f, g]) { fire('mousedown', q); fire('click', ck(q)) } return act('Enter', i) }
run.L167 = () => { second(); const p = { type: 'pen', id: 8 }; fire('pointerdown', p); tick(600); const m = [fire('pointerdown', M1), fire('mousedown', M1)], r = [fire('pointerup', p)]; fire('mousedown', p); fire('mouseup', p); r.push(fire('click', p)); m.push(fire('pointerup', M1), fire('mouseup', M1), fire('click', M1)); return !r.some(Boolean) && m.every(Boolean) && told.length === 1 && !isPressing() ? 'ペンだけを捨て、マウスは通す' : r.join() + '/' + m.join() + told.length }
run.L168 = () => { put('C', 500, 500); second(); const r = [fire('pointerdown', M1), fire('mousedown', M1)], c = [press(FAR), press(FAR)]; r.push(fire('pointerup', M1), fire('mouseup', M1), fire('click', M1)); return c.every((s) => s === '通す') && !r.some(Boolean) && told.length === 1 ? '道具は 2 回とも通す。2 回目は捨てたまま' : c.join() + r.join() + told.length }
run.L169 = () => { second(); expect(fire('pointerdown')).toBe(false); tick(60000); told = []; const o = { x: 102 }, r = [fire('pointerdown', { x: 110 }), fire('pointerup', o), fire('mousedown', o), fire('click', ck(o))]; return r.every(Boolean) && told.length === 0 ? '通す' : r.join() + told.length }
run.L170 = () => { second(); expect(fire('pointerdown', M1)).toBe(false); fire('mousedown', M1); fire('pointermove', { ...M1, x: 300, buttons: 0 }); tick(60000); told = []; const d = { ...M1, x: 110 }, o = { ...M1, x: 102 }, r = [fire('pointerdown', d), fire('mousedown', d), fire('pointerup', o), fire('mouseup', o), fire('click', o)]; return r.every(Boolean) && told.length === 0 ? '通す' : r.join() + told.length }
run.L146 = () => { const a = put('A'); press(); tick(600); forgetPresses(); recountFrom(a); swap(a); tick(100); return press() }
run.L147 = () => { put('A'); fire('pointerdown', { id: 5 }); const on = isPressing(); tick(1000); press({ id: 6, primary: true }); return on && !isPressing() ? '「押している途中」が残らない' : '残る' }
run.L148 = () => { put('A'); const m = { type: 'mouse' }; fire('pointerdown', m); fire('mousedown', m); tick(1000); fire('pointermove', { ...m, buttons: 1 }); const on = isPressing(); fire('pointermove', { ...m, buttons: 0 }); return on && !isPressing() && sincePress() === 1000 ? '「押している途中」が残らず、最後の合図の時刻は変わらない' : `残る ${isPressing()} ${sincePress()}` }
run.L149 = () => { put('A'); const m = { type: 'mouse', id: 1 }; fire('mousedown', m); const on = isPressing(); fire('mouseup', m); return on && !isPressing() ? '「押している途中」が残らない' : '残る' }
run.L138 = () => { const a = put('A', 10, 100, 'button', 40); fire('pointerdown', { x: 6 }); drop(a); const b = put('B', 10, 100, 'button', 40); fire('pointerup', { x: -5 }); const s = { x: -5, to: b }; return res([fire('mousedown', s), fire('click', ck(s))]) }
run.L137 = () => words(() => { const b = put('B'); b.setAttribute('disabled', ''); fire('pointerdown', { id: 2, y: 112 }); fire('pointerup', { id: 2, y: 112 }); tick(100); b.removeAttribute('disabled'); const a = put('A', 100, 100, 'button', 60, 60); tick(420); expect(press({ id: 3, y: 126 })).toBe('通す'); drop(a); tick(100); const o = { id: 4, y: 126 }; const r = [fire('pointerdown', o), fire('pointerup', o)]; tick(60); const s = { id: 4, y: 112, to: b }; r.push(fire('mousedown', s), fire('click', ck(s))); return res(r) + told.length }, '捨てる1', '捨てて、知らせは 1 回')
run.L129 = () => { const to = put('A', 12, 100, 'button', 20); press({ x: 6 }); tick(100); const o = { x: -5, to }, s = { x: 6 }, r = [fire('pointerdown', s), fire('pointerup', o), fire('mousedown', s), fire('click', s)]; return r.every(Boolean) && told.length === 0 ? '通す' : '捨てる' }
run.L128 = () => { const a = put('A', 100, 100, 'button', 20), n = put('N', 122, 100, 'button', 20), i = put('i', 300, 300, 'input'); press(); drop(a); tick(50); const q = { id: 3, x: 118 }; fire('pointerdown', q); hit('keydown', 'a', i); fire('pointerup', q); drop(n); put('Z', 122, 100, 'button', 20); const r = [fire('mousedown', q), fire('click', process.env.SHAPE === 'safari' ? { x: 118 } : q)]; return r.some(Boolean) ? r.join() : act('Enter', i) }
run.L158 = () => { const a = put('A', 100, 100, 'button', 20), n = put('N', 122, 100, 'button', 20), i = put('i', 300, 300, 'input'); press(); drop(a); tick(50); const q = { id: 3, x: 118 }; fire('pointerdown', q); fire('pointerup', q); hit('keydown', 'a', i); drop(n); put('Z', 122, 100, 'button', 20); const r = [fire('mousedown', q), fire('click', process.env.SHAPE === 'safari' ? { x: 118 } : q)]; return r.some(Boolean) ? r.join() : act('Enter', i) }
run.L96 = () => { const l = put('L', 100, 100, 'label') as HTMLLabelElement, i = put('i', 300, 300, 'input'); l.htmlFor = 'i'; const p = tool(l); drop(l); return p === '通す' && tool(i) === '通す' && told.length === 0 ? '2 つとも通す' : '捨てる' }
run.L49 = () => { const a = put('A'); a.setAttribute('data-press', 'on'); hit('keydown', ' ', a); a.setAttribute('data-press', 'off'); hit('keyup', ' ', a); return !fire('click', { x: 0, y: 0, to: a, detail: 0 }) && told[0]?.why === 'moved' ? '捨てて、「画面が変わった」と知らせる' : '通す' }
run.L50 = () => { const a = put('A'), o = { detail: 1, type: '', id: -1 }; expect(fire('click', o)).toBe(true); swap(a); tick(100); return !fire('click', o) && told.length === 1 ? '2 つ目を捨てる' : '通す' }
const typing = (k: string, shiftKey: boolean) => () => { const t = put('T', 300, 300, 'textarea'), a = put('A'); press(); drop(a); tick(100); const e = new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }); Object.defineProperty(e, 'timeStamp', { value: clock }); got = []; t.dispatchEvent(e); return got.length === 1 && !e.defaultPrevented ? told.length === 0 ? '届く。知らせない' : '知らせる' : '捨てる' }
run.L51 = typing(' ', false); run.L52 = typing('Enter', true); run.L53 = typing('Enter', false)
run.L54 = () => { const a = put('A'); press(); swap(a); tick(100); fire('pointerdown'); let n = 0; const f = () => n++; document.addEventListener('touchstart', f); fire('touchstart'); document.removeEventListener('touchstart', f); return n === 1 ? '届く' : '捨てる' }
run.L55 = () => { put('I', 100, 60, 'button', 300, 120); const a = put('A', 100, 100, 'li', 300, 36); a.setAttribute('role', 'option'); press(); drop(a); tick(100); return press() }
run.L56 = () => { put('I', 100, 60, 'button', 300, 120); const a = put('A', 100, 100, 'li', 300, 36); a.setAttribute('role', 'option'); press({ y: 85 }); drop(a); tick(100); return press({ y: 75 }) }
run.L57 = () => { const a = put('A'), n = put('N', 130, 100, 'button', 20), o = { type: 'mouse', x: 122 }; press({ type: 'mouse' }); tick(100); void a; expect(fire('pointerdown', o)).toBe(true); drop(n); const b = put('B', 130, 100, 'button', 20); void b; expect(fire('mousedown', o)).toBe(false); got = []; fire('pointerup', o); return got.join() === 'pointercancel' && !fire('click', o) ? '「やめになった」がアプリに届く' : got.join() }
for (const [l, , want] of T5) test(l, () => { expect(run[l]!()).toBe(want) })

// 段 5：合図を混ぜた順番。毎回、守る決まりを見る。
test('順番を混ぜる（I1〜I6）', () => {
  let seed = 7; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 400; round++) {
    document.body.innerHTML = ''; boxes.clear(); queue = []; removeRepeatPressForTest(); NAMES.forEach((n) => document.removeEventListener(n, listen, true)); 
    installRepeatPress((s) => told.push(s)); setWorldForTest({ now: () => clock, at, rect: (el) => (boxes.get(el) ?? { left: 0, top: 0, right: 1000, bottom: 1000 }) as DOMRect, later: (f) => void queue.push(f), byHuman: () => true, shown: (el) => el.isConnected }); NAMES.forEach((n) => document.addEventListener(n, listen, true))
    clock += 5000; let n = 0, cur: Element = put('t' + n++), born = clock, lastEnd = -1e9, first: Element | null = null, bornBefore = true
    for (let k = 0; k < 12; k++) {
      const r = rnd(6)
      if (r === 0) { drop(cur); cur = put('t' + n++); born = clock }
      else if (r === 1) tick([20, 150, 499, 501, 900][rnd(5)]!)
      else if (r === 2) hit('keydown', ['a', 'Shift'][rnd(2)]!, cur)
      else if (r === 3) { fire('pointerdown'); fire('pointercancel'); expect(stateForTest().drop).toBe(false) } // I6
      else {
        flush(); const tb = told.length, res = press({ type: rnd(2) ? 'mouse' : 'touch' }), soon = clock - lastEnd <= 500
        bornBefore = cur === first || !(soon && first !== null)
        expect(res).toBe(bornBefore ? '通す' : '捨てる') // I1・I2・I3・I5
        expect(told.length - tb).toBe(res === '捨てる' ? 1 : 0); expect(stateForTest().drop).toBe(false) // I4・I6
        if (res === '通す') { first = cur; lastEnd = clock; flush() }
      }
    }
    void born
  }
})

test('配置を混ぜる（I1・I3）：1 回目に、その点に見えていたか', () => {
  let seed = 11; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  let stopped = 0, passed = 0, extra = 0; const bad: string[] = []
  for (let k = 0; k < 1500; k++) {
    document.body.innerHTML = ''; boxes.clear(); told = []; tick(5000)
    const els = Array.from({ length: 2 + rnd(5) }, (_, i) => put('e' + i, 60 + rnd(80), 60 + rnd(80), rnd(3) ? 'button' : 'div', 24 + rnd(120), 24 + rnd(60)))
    const type = rnd(2) ? 'mouse' : 'touch', first = at(100, 100), old = [...boxes].map(([el, b]) => [el, { ...b }] as const)
    press({ type }); for (const el of els) if (el === first || rnd(4) === 0) drop(el)
    if (rnd(2)) put('new', 100, 100, 'button', 24 + rnd(60), 24 + rnd(40))
    tick(rnd(400)); const x = 76 + rnd(49), y = 76 + rnd(49), now = at(x, y)
    if ([...boxes.values(), ...old.map((o) => o[1])].some((b) => [b.left, b.right].some((v) => Math.abs(v - x) < 3) || [b.top, b.bottom].some((v) => Math.abs(v - y) < 3))) continue // 端の 3px は表 5 で見る
    const was = [...old].reverse().find(([, b]) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom)?.[0] ?? document.body
    const want = now === first || now === was ? '通す' : '捨てる', res = press({ x, y, type })
    if (want === '捨てる') { stopped++; if (res !== '捨てる') bad.push(`${k}: (${x},${y}) ${now!.id} was ${(was as Element).id} first ${first!.id} ` + old.map(([el, b]) => `${el.id}[${el.tagName[0]} ${b.left},${b.top},${b.right},${b.bottom}]`).join(' ')) } else { passed++; if (res !== '通す') extra++ }
  }
  expect(bad.slice(0, 6), `止めもれ ${bad.length}`).toEqual([])
  expect(stopped).toBeGreaterThan(100); expect(passed).toBeGreaterThan(100); console.log('配置', { stopped, passed, extra })
  expect(extra / passed, `止めすぎ ${extra}/${passed}`).toBe(0)
})

test('何も変わらない画面（I3・I5）：丸い角・親子・折り返し・寄せでも、何も捨てない', () => {
  let seed = 23; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const bad: string[] = []
  for (let k = 0; k < 2500; k++) {
    document.body.innerHTML = ''; boxes.clear(); told = []; tick(5000)
    // 行（押せることもある）の中に、すき間 4 の丸い札を並べる。ときどき、上に重なる別の箱も置く
    const row = put('row', 100, 100, rnd(2) ? 'li' : 'div', 300, 120), h = 20 + rnd(20), w = 24 + rnd(50), r = [0, 6, 13][rnd(3)]!
    if (rnd(2)) row.setAttribute('data-pressable', '')
    for (let i = 0; i < 9; i++) { const b = put('c' + i, 30 + (i % 4) * (w + 4), 70 + Math.floor(i / 4) * (h + 4), 'button', w, h); b.setAttribute('data-r', String(r)); row.append(b) }
    if (rnd(3) === 0) put('over', 60 + rnd(80), 60 + rnd(80), 'div', 20 + rnd(60), 20 + rnd(40))
    // 少しでも見えているボタンだけが、寄せの相手になる
    const visible = (el: Element, b: { left: number; top: number; right: number; bottom: number }) => { for (let px = b.left + 0.5; px < b.right; px++) for (let py = b.top + 0.5; py < b.bottom; py++) if (at(px, py) === el) return true; return false }
    for (let i = 0; i < 3; i++) {
      const x = 60 + rnd(80), y = 60 + rnd(80), type = rnd(2) ? 'mouse' : 'touch'
      // 指の寄せ：押し始めは押した所、mousedown と click は 12px 以内のボタンへ
      const near = type === 'touch' && rnd(2) ? [...boxes].find(([el, b]) => el.tagName === 'BUTTON' && x > b.left - 12 && x < b.right + 12 && y > b.top - 12 && y < b.bottom + 12 && visible(el, b))?.[0] : undefined
      const res = near === undefined ? press({ x, y, type }) : [fire('pointerdown', { x, y }), fire('pointerup', { x, y }), fire('mousedown', { x, y, to: near }), fire('click', { x, y, to: near })].every(Boolean) ? '通す' : '捨てる'
      if (res !== '通す' || told.length > 0) bad.push(k + '-' + i + ' (' + x + ',' + y + ') ' + type + ' ' + (near?.id ?? '') + ' ' + res + JSON.stringify(told.map((t) => t.why)) + JSON.stringify(stateForTest()) + clock)
      tick(rnd(300))
    }
  }
  expect(bad.slice(0, 5), '止めすぎ ' + bad.length).toEqual([])
}, 120000)

test('何でも混ぜる（I5・I6）：指・マウス・2 本目の指・キー・道具・途中の入れ替え・窓を離れる、のあと、2 秒たてば必ず働く', () => {
  let seed = 31; const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  for (let k = 0; k < 1500; k++) {
    document.body.innerHTML = ''; boxes.clear(); told = []; let n = 0, cur: HTMLElement = put('t0'); put('C', 500, 500)
    const O = [{}, { type: 'mouse', id: 9 }, { x: 500, y: 500, id: 2 }, { x: 500, y: 500, type: 'mouse', id: 9 }, { type: 'mouse', id: 9, button: 2 }]
    for (let i = 0; i < 14; i++) {
      const o = O[rnd(O.length)]!, r = rnd(12)
      if (r < 6) fire(['pointerdown', 'pointerup', 'mousedown', 'click', 'mouseup', 'pointercancel'][r]!, o)
      else if (r === 6) { drop(cur); cur = put('t' + ++n) } else if (r === 7) tick(rnd(400)); else if (r === 8) hit(rnd(2) ? 'keydown' : 'keyup', ['Enter', ' ', 'a', 'Shift'][rnd(4)]!, cur)
      else if (r === 9) tool(cur); else if (r === 10) window.dispatchEvent(new Event('blur')); else press(o)
    }
    for (const id of [1, 2, 9]) fire('pointercancel', { id, type: id === 9 ? 'mouse' : 'touch' }) // 押したままの指・マウスは、ここで終わる
    tick(2000); told = []; log.push('|')
    expect(press({ type: rnd(2) ? 'mouse' : 'touch' }), String(k)).toBe('通す'); expect(told.length).toBe(0); // click の来なかった印は残ってよい。次の押しが働けばよい
    tick(2000); hit('keyup', 'Enter', cur); expect(act('Enter', cur), String(k)).toBe('通す'); expect(tool(cur)).toBe('通す')
  }
}, 120000)

test('sincePress：最後に押してからの時間（動画の操作を出す時を決める。問 1）', () => {
  const a = put('A'); expect(sincePress()).toBe(Infinity)
  fire('pointerdown'); tick(700); expect(sincePress()).toBe(0) // 押している途中は 0
  fire('pointerup'); tick(100); expect(sincePress()).toBe(100)
  fire('mousedown'); fire('click'); tick(300); expect(sincePress()).toBe(300) // 続きの合図からも数える
  swap(a); expect(press()).toBe('捨てる'); tick(200); expect(sincePress()).toBe(200) // 捨てた押しからも数える
  hit('keydown', 'x', document.body); expect(sincePress()).toBe(200) // キーは数えない
})
