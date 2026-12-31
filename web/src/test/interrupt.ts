// Safari で起きる順番のまね：input・click の聞き手の間で、返事の続きが画面を描き直す（L-128）。
// jsdom は、聞き手と聞き手の間に何も動かさないので、描き直しで React が欄にすること
// （最後に描いた値・選びを書き戻す）を、聞き手の中でそのままする。テストが終わると、ひとりでに外れる。
import { onTestFinished } from 'vitest'

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
type Props = { value?: unknown; checked?: boolean }

function reactProps(el: Element): Props {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
  return key === undefined ? {} : (el as unknown as Record<string, Props>)[key]
}

// React が持っている値を、欄に書き戻す（描き直しと同じ）。ラジオは、同じ組を全部。
export function writeBack(el: Field): void {
  if (el instanceof HTMLInputElement && el.type === 'radio') {
    for (const one of document.querySelectorAll<HTMLInputElement>('input[type=radio]')) {
      const { checked } = reactProps(one)
      if (one.name === el.name && checked !== undefined) {
        one.checked = checked
      }
    }
    return
  }
  const { value } = reactProps(el)
  if (value !== undefined && value !== null && el.value !== String(value)) {
    el.value = String(value)
  }
}

const isField = (el: EventTarget | null): el is Field =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement

// これから先の「もとの合図」のたびに、欄を書き戻す。keepInput の聞き手より後に付ける（WebKit の「1 つ目の聞き手のあと」と同じ順番）。
// run は、書き戻しと同じ時に、ほかのこと（待たせてある返事を渡すなど）をする所。times 回ぶん、続けて書き戻す。
// 返すのは、外す関数と、割りこんだ回数。
export function interruptInput(run: () => void = () => {}, times = 1): { stop: () => void; count: () => number } {
  let count = 0
  const on = (e: Event) => {
    const el = e.target
    // 写し（keepInput が送る合図）は InputEvent ではないので、割りこまない。選ぶ欄は、もとが input・写しが change。
    if (!isField(el) || !(e instanceof InputEvent || el instanceof HTMLSelectElement)) {
      return
    }
    count++
    for (let i = 0; i < times; i++) {
      run()
      writeBack(el)
    }
  }
  window.addEventListener('input', on, true)
  const stop = () => window.removeEventListener('input', on, true)
  onTestFinished(stop)
  return { stop, count: () => count }
}

// ラジオの押し（click）の途中の描き直し。行きの段で、React が受け取る前に、選びを書き戻す。
export function interruptClick(run: () => void = () => {}): { stop: () => void; count: () => number } {
  let count = 0
  const on = (e: Event) => {
    const el = e.target
    if (el instanceof HTMLInputElement && el.type === 'radio') {
      count++
      run()
      writeBack(el)
    }
  }
  document.addEventListener('click', on, true)
  const stop = () => document.removeEventListener('click', on, true)
  onTestFinished(stop)
  return { stop, count: () => count }
}
