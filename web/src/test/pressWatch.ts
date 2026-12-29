import { act, createEvent, fireEvent } from '@testing-library/react'
import { installRepeatPress, removeRepeatPressForTest, setWorldForTest, type Stopped } from '../lib/repeatPress.ts'

// 続けて押した 2 回目を捨てる見張り（lib/repeatPress.ts）を、テストの中で付ける。アプリでは入口（main.tsx）で付くので、renderApp だけでは付かない。
// アプリと同じに、ほかの聞き手より先に付ける（画面を開く前に呼ぶ）。
// jsdom は場所を持たないので、「いま指の下にいちばん手前で見えているもの」を、押す時に渡して決める。本物の場所は、ブラウザーで見る。
let under: Element | null = null
let stopped: Stopped[] = []
// 見張りの時計は、手で進める（passTime）。本物の時計だと、PC が混んでいる時に 0.5 秒を過ぎて、テストが揺れる。
let clock = 0

export function watchPresses(): void {
  under = null
  stopped = []
  clock = 1000
  installRepeatPress((s) => stopped.push(s))
  setWorldForTest({
    now: () => clock,
    at: () => (under?.isConnected === true ? under : null),
    rect: () => ({ left: 0, top: 0, right: 1000, bottom: 1000 }),
    byHuman: () => true,
    shown: (el) => el.isConnected,
  })
}
export const unwatchPresses = (): void => removeRepeatPressForTest()
export const stoppedPresses = (): readonly Stopped[] => stopped
export function passTime(ms: number): void {
  clock += ms
}

type Place = { clientX: number; clientY: number }
type Kind = 'pointerDown' | 'pointerUp' | 'mouseDown' | 'mouseUp' | 'click'
function send(kind: Kind, el: Element, at: Place, type: string): void {
  const down = kind === 'pointerDown' || kind === 'mouseDown'
  const e = createEvent[kind](el, { pointerType: type, pointerId: 3, isPrimary: true, detail: 1, button: 0, buttons: down ? 1 : 0, ...at })
  Object.defineProperty(e, 'timeStamp', { value: clock })
  fireEvent(el, e)
}
// 押し始めだけ・離すだけ。指は、離したあとに mousedown が来る。
export function pressDown(el: Element, at: Place, type = 'mouse'): void {
  under = el
  send('pointerDown', el, at, type)
  if (type === 'mouse') {
    send('mouseDown', el, at, type)
  }
}
export function pressUp(el: Element, at: Place, type = 'mouse'): void {
  send('pointerUp', el, at, type)
  if (type !== 'mouse') {
    send('mouseDown', el, at, type)
  }
  send('mouseUp', el, at, type)
}
export function pressClick(el: Element, at: Place, type = 'mouse'): void {
  send('click', el, at, type)
}
// 1 回の押しを、本物と同じ順で出す。
export async function pressOn(el: Element, at: Place, type = 'mouse'): Promise<void> {
  pressDown(el, at, type)
  pressUp(el, at, type)
  pressClick(el, at, type)
  // 押しの処理が終わったところまで進める（見張りは、そこから 0.5 秒を数える）。
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}
