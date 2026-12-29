// 入力欄の「入れる場所」（絵文字を、カーソルの位置に入れる・選んだ文と置き換える）。
//
// 文の入った状態で作られた欄（下書き・編集の途中の文を出し直した欄）は、まだ一度も使っていないとき、
// ブラウザがカーソルを先頭（0）と答える（Chrome・Firefox・Safari の中身の 3 つとも。2026-12-23 に実物で測った）。
// そのまま使うと、文の先頭に入ってしまう。一度もフォーカスしていない欄は、文の最後に入れる。
// 欄を作ったときに setSelectionRange で動かす方法は使わない（iPhone で、それだけでキーボードが出る恐れがあるため）。

import { flushSync } from 'react-dom'

const used = new WeakSet<HTMLTextAreaElement>()
// 今、押している途中の欄。
let pressed: HTMLTextAreaElement | null = null

// 欄の onPointerDown と onMouseDown で呼ぶ（指では、離したあとにブラウザがまねの mousedown を出し、そこでフォーカスが入る。
// 長く押した時は、押している間に入る）。離したら捨てる：スクロールバーを触っただけ・なぞっただけで、使ったことにしない。
// 離した合図が届かないこともあるので、次のキー・別の所の押し・窓やタブを離れた時にも捨てる（L-159）。
export function noteFieldPressed(input: HTMLTextAreaElement): void {
  pressed = input
  if (entering?.input === input) {
    // 窓に戻った合図のすぐあとに押した。押した場所を、前の場所で上書きしない。
    entering.back = null
  }
  const release = (e: Event) => {
    // 要素の blur もここを通る。窓を離れた時（window の blur）だけ見る。
    if (e.type === 'blur' && e.target instanceof Node) {
      return
    }
    // 同じ押しの続き（指のあとの、まねの mousedown）・2 本目の指では捨てない。
    if (e.type === 'pointerdown' && ((e as PointerEvent).isPrimary === false || (e.target instanceof Node && input.contains(e.target)))) {
      return
    }
    pressed = null
    for (const type of RELEASES) {
      window.removeEventListener(type, release, true)
    }
  }
  for (const type of RELEASES) {
    // 外を押して閉じる処理ではない：押している途中の印を、離したら捨てるだけ
    window.addEventListener(type, release, true)
  }
}
const RELEASES = ['pointerup', 'pointercancel', 'mouseup', 'blur', 'visibilitychange', 'keydown', 'pointerdown'] as const

// 欄の onFocus で呼ぶ。初めてフォーカスが入ったとき、カーソルが先頭のままなら、文の最後へ置く
// （Tab や画面の側のフォーカスで入って続きを打つと、文の先頭に入ってしまうため）。
// 押して入ったとき（先に noteFieldPressed）は動かさない：Firefox は、フォーカスより先に、押した場所へカーソルを置く。
export function noteFieldUsed(input: HTMLTextAreaElement): void {
  if (used.has(input)) {
    return
  }
  used.add(input)
  if (pressed !== input && input.selectionStart === 0 && input.selectionEnd === 0) {
    input.setSelectionRange(input.value.length, input.value.length)
  }
}

// 欄を離れた時の、カーソル（選んでいた範囲）と文。
type Caret = { start: number; end: number; direction: HTMLTextAreaElement['selectionDirection']; value: string }
const left = new WeakMap<HTMLTextAreaElement, Caret>()
// フォーカスが入ったばかりで、カーソルの場所がまだ決まっていない欄。
let entering: { input: HTMLTextAreaElement; back: Caret | null; cancel: () => void } | null = null

// 欄の onFocus で呼ぶ。カーソルの場所が決まってから、then を呼ぶ（then の中では、カーソルの場所が信用できる）。
// WebKit（Safari の中身）は、フォーカスの合図の時にはいつもカーソルを先頭と答え、Tab で入った時は、合図のあとで本当に先頭へ置く
// （ほかの 2 つは、離れた時の場所のまま。2026-12-29 に実物で測った）。合図の中で動かしても上書きされるので、
// 合図の処理が全部終わったあと（遅くとも、次にキーを押す・離す合図を受ける前）に、離れた時の場所へ戻す。
export function noteFieldFocused(input: HTMLTextAreaElement, then: () => void): void {
  entering?.cancel()
  const byPress = pressed === input
  const first = !used.has(input)
  noteFieldUsed(input)
  const kept = left.get(input)
  const last = input.value.length
  // 戻す場所。初めて入った・離れている間に文が変わったなら、文の最後。押して入ったなら、押した場所のまま（戻さない）。
  const place: { input: HTMLTextAreaElement; back: Caret | null; cancel: () => void } = { input, back: null, cancel: () => cancel() }
  place.back = byPress ? null : !first && kept?.value === input.value ? kept : { start: last, end: last, direction: 'none', value: input.value }
  const cancel = () => {
    clearTimeout(timer)
    window.removeEventListener('keydown', settle, true)
    window.removeEventListener('keyup', settle, true)
    entering = null
  }
  const settle = () => {
    cancel()
    const { back } = place
    if (back !== null && input.selectionStart === 0 && input.selectionEnd === 0) {
      // 決まるまでの間に文が替わったら、前の場所は使えないので、文の最後へ。
      const to = back.value === input.value ? back : { start: input.value.length, end: input.value.length, direction: 'none' as const }
      input.setSelectionRange(to.start, to.end, to.direction)
    }
    // その場で描き直す：次のキーの前に呼ばれた時、React がまとめて描くのを待つと、Firefox ではキーの処理に間に合わない。
    flushSync(then)
  }
  const timer = setTimeout(settle, 0)
  window.addEventListener('keydown', settle, true)
  window.addEventListener('keyup', settle, true)
  entering = place
}

// 欄の onBlur で呼ぶ。戻った時のために、カーソルの場所を覚える。
export function noteFieldLeft(input: HTMLTextAreaElement): void {
  if (entering?.input === input) {
    // 場所が決まる前に離れた（Tab で通り過ぎた）。今のカーソルは信用できないので、戻すはずだった場所を覚える。
    const { back, cancel } = entering
    cancel()
    if (back !== null) {
      left.set(input, back)
      return
    }
  }
  left.set(input, { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection, value: input.value })
}

export function insertRange(input: HTMLTextAreaElement): { start: number; end: number } {
  const last = input.value.length
  return used.has(input) ? { start: input.selectionStart, end: input.selectionEnd } : { start: last, end: last }
}
