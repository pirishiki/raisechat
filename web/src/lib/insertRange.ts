// 入力欄の「入れる場所」（絵文字を、カーソルの位置に入れる・選んだ文と置き換える）。
//
// 文の入った状態で作られた欄（下書き・編集の途中の文を出し直した欄）は、まだ一度も使っていないとき、
// ブラウザがカーソルを先頭（0）と答える（Chrome・Firefox・Safari の中身の 3 つとも。2026-12-23 に実物で測った）。
// そのまま使うと、文の先頭に入ってしまう。一度もフォーカスしていない欄は、文の最後に入れる。
// 欄を作ったときに setSelectionRange で動かす方法は使わない（iPhone で、それだけでキーボードが出る恐れがあるため）。

const used = new WeakSet<HTMLTextAreaElement>()
// 今、押している途中の欄。
let pressed: HTMLTextAreaElement | null = null

// 欄の onPointerDown と onMouseDown で呼ぶ（指では、離したあとにブラウザがまねの mousedown を出し、そこでフォーカスが入る。
// 長く押した時は、押している間に入る）。離したら捨てる：スクロールバーを触っただけ・なぞっただけで、使ったことにしない。
// 離した合図が届かないこともあるので、次のキー・別の所の押し・窓やタブを離れた時にも捨てる（L-159）。
export function noteFieldPressed(input: HTMLTextAreaElement): void {
  pressed = input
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

export function insertRange(input: HTMLTextAreaElement): { start: number; end: number } {
  const last = input.value.length
  return used.has(input) ? { start: input.selectionStart, end: input.selectionEnd } : { start: last, end: last }
}
