// 「誰が付けたか」の札を、最後に使ったもの（マウス・キー・指）の分だけ出す（画面設計書 4.10「誰が付けたかの札」・Q-715〜Q-717・L-137）。
//
// なぜ：札を出す道は 2 つ（マウスを乗せる・キーで止まる）ある。別々に出すと、2 つ同時に出て重なる。
// 「いま札を出してよい道」を <html> の data-tip-by の 1 つだけに持ち、CSS はその道の札しか出さない。
// どの道も出せるのは 1 つだけなので、どんな順番で使っても 2 つにならない。
//   'mouse'＝マウス／'key'＝キー／'touch'＝指・ペン（札は出さない。名前は「…」のメニューの「リアクションした人」で見る）／'none'＝Esc で閉じた（フォーカスかマウスが動くまで、どれも出さない）
//   なし＝開いてから、まだ何も使っていない（どれも出さない）。Firefox は、読み直した直後、マウスの合図を出さないまま :hover だけを効かせることがある。
//   それで札を出すと、マウスの場所を知らないので、札の上の押しを止められない。合図で場所を聞いてから出す。

import { useEffect } from 'react'
import { isPointerClick } from './pointerClick.ts'

type By = 'mouse' | 'key' | 'touch' | 'none'
type Area = { left: number; right: number; top: number; bottom: number }

// 札を押して閉じたあと（指を離してから）、同じ所の 2 回目の押しを捨てる長さ。札の下にあったリンクを、知らないうちに開かないように。
export const REPRESS_MS = 500
// 離してから、その押しの click を待つ長さ。
const CLICK_WAIT_MS = 1000

// マウス（と、浮かせたペン）の最後の場所。どの合図（動いた・上に来た・押した）で知った場所でも入れる。
let lastMouse: { x: number; y: number } | null = null
// 「動いた」かを比べるための、前の場所。上に来た合図は、動く前にも同じ場所で来るので、ここには（はじめの 1 回のほかは）入れない。
let movedFrom: { x: number; y: number } | null = null
// 札の上で始めた押し（どの指・マウスか）。until は、離したあと、ここまでに来た click を捨てる時刻（押している間は null）。
let press: { pointer: string; until: number | null } | null = null
// 最後に押した札の場所・その一覧と、離した時刻（押している間は null）。
let pressedTip: { area: Area; list: Element; upAt: number | null } | null = null
// 最後に押した指・マウス。離した合図が来ないと press が残るので、
// 「札を押したもの」と「最後に押したもの」が同じ時だけ止める。ちがえば、いまの押しは札と関係がない。
let lastDown: string | null = null
// Esc で札を閉じた時に、フォーカスのあったもの。
let escAt: Element | null = null
// 画面からフォーカスが離れている（別の窓・アドレスの欄。開いた直後も）。at は、離れた時にフォーカスのあったもの。
let away: { at: Element | null } | null = { at: null }

const by = (): By => (document.documentElement.dataset.tipBy as By | undefined) ?? 'mouse'

function setBy(next: By) {
  if (document.documentElement.dataset.tipBy !== next) {
    document.documentElement.dataset.tipBy = next
  }
}

// :focus-visible のないブラウザーでは例外になる。ここで止まると、画面全体の見張りまで止まる。
function isKeyFocused(el: Element | null): el is Element {
  try {
    return el?.matches(':focus-visible') === true
  } catch {
    return false
  }
}

// マウスを乗せて札を出せる画面か（CSS の @media (hover: hover) と同じ条件）。出せない画面で札があると見ると、何もない所の押しを捨ててしまう。
function canHover(): boolean {
  return typeof window.matchMedia !== 'function' || window.matchMedia('(hover: hover)').matches
}

// いま一覧の中に見えている札の場所（一覧の枠で切れた分は除く）と、その一覧。なければ null。
function seenTip(): { area: Area; list: Element } | null {
  const way = by()
  let wrap: Element | null = null
  if (way === 'key') {
    wrap = isKeyFocused(document.activeElement) ? document.activeElement.closest('.reaction-wrap') : null
  } else if (way === 'mouse' && lastMouse !== null && canHover() && typeof document.elementFromPoint === 'function') {
    // :hover は、指を置いた時にはもう指の場所へ移っていることがあるので、マウスの最後の場所で見る。
    wrap = document.elementFromPoint(lastMouse.x, lastMouse.y)?.closest('.reaction')?.closest('.reaction-wrap') ?? null
  }
  const box = wrap?.querySelector<HTMLElement>('.reaction-tip-box')
  const tip = box?.querySelector('.reaction-tip')
  const list = wrap?.closest('.ws-messages')
  // 返事を待っている絵文字は、札を出していない。
  if (!wrap || !box || !tip || !list || wrap.hasAttribute('data-waiting')) {
    return null
  }
  // マウスの札は、上の理由でもう隠れていることがあるので、出した形で計る（描く前に戻すので、見えない）。
  const shown = box.style.display
  if (way === 'mouse') {
    box.style.display = 'block'
  }
  const t = tip.getBoundingClientRect()
  box.style.display = shown
  const l = list.getBoundingClientRect()
  const area = { left: Math.max(t.left, l.left), right: Math.min(t.right, l.right), top: Math.max(t.top, l.top), bottom: Math.min(t.bottom, l.bottom) }
  return area.left < area.right && area.top < area.bottom ? { area, list } : null
}

const isIn = (a: Area, e: MouseEvent) => e.clientX >= a.left && e.clientX <= a.right && e.clientY >= a.top && e.clientY <= a.bottom
const wayOf = (e: PointerEvent): By => (e.pointerType === 'mouse' ? 'mouse' : 'touch')
// マウスと指の番号は重なることがあるので、種類と合わせて見る。
const pointerOf = (e: PointerEvent) => `${e.pointerType}:${e.pointerId}`

export function tipOnKeyDown(e: KeyboardEvent): void {
  away = null
  // 札の場所だけ忘れる（キーで出したメニューを捨てない）。押している途中のキー（Ctrl を押したままのクリックなど）では残す。
  // 押しの覚え（press）は残す：離しの click は、キーのあとに来ても捨てる。
  if (press === null || press.until !== null) {
    pressedTip = null
  }
  // 変換中の Esc は、変換の取り消し。
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) {
    // Esc で閉じた札は、フォーカスが動くまで出し直さない。
    // 押し続けの合図では替えない（Shift などを押したままマウスを動かすと、札がちらつく）。
    if (!e.repeat && (by() !== 'none' || document.activeElement !== escAt)) {
      setBy('key')
    }
    return
  }
  // 1 回の Esc で閉じるのは 1 つだけ（U-05）。押し続けの 2 回目からは、だれにも渡さない。
  if (e.repeat || (by() !== 'mouse' && seenTip() !== null)) {
    e.preventDefault()
    e.stopPropagation()
  }
  escAt = document.activeElement
  setBy('none')
}

// フォーカスが動いた。フォーカスはアプリも動かす（行が消えた後など）ので、動いただけでは「キーを使った」と見ない。見るのは 2 つだけ：
// - Esc で閉じたあと、ほかへ動いた。
// - 画面の外（アドレスの欄など）から、離れた時とちがうボタンへ入ってきた（キーの合図は画面に来ない）。
//   同じボタンなら、別の窓から戻っただけ。
export function tipOnFocusIn(e: FocusEvent): void {
  const from = away
  away = null
  const target = e.target instanceof Element ? e.target : null
  if (target === null || target.closest('.reaction-wrap') === null || !isKeyFocused(target)) {
    return
  }
  if (by() === 'none' ? target !== escAt : from !== null && target !== from.at) {
    setBy('key')
  }
}

// 別の窓・アドレスの欄へ移った。押しの覚えは捨てない（窓のフォーカスだけが移った時は、離した合図と click がこの画面に来る）。
export function tipOnWindowBlur(): void {
  away = { at: document.activeElement }
}

// 窓に戻った。離れている間にアプリがフォーカスを移していたら、そこから入ってきたのは人ではない（次の focusin で札を出さない）。
// フォーカスがどこにもなければ、離れた時の場所のまま。
export function tipOnWindowFocus(): void {
  const now = document.activeElement
  if (away !== null && now !== null && now !== document.body) {
    away.at = now
  }
}

export function forgetTipPress(): void {
  press = null
  pressedTip = null
}

// マウスか浮かせたペンで、乗せている絵文字そのものを押したか。札が並びに重なっていても、絵文字の押しは捨てない。
function isPressOnHovered(e: PointerEvent): boolean {
  if (by() !== 'mouse' || e.pointerType === 'touch') {
    return false
  }
  if (e.pointerType === 'mouse') {
    return true
  }
  const pressed = e.target instanceof Element ? e.target.closest('.reaction') : null
  return pressed !== null && lastMouse !== null && document.elementFromPoint(lastMouse.x, lastMouse.y)?.closest('.reaction') === pressed
}

export function tipOnPointerDown(e: PointerEvent): void {
  away = null
  if (e.pointerType === 'mouse') {
    // 引きずりや右クリックのメニューのあとは、動いた合図が来ないまま押すことがある。
    lastMouse = { x: e.clientX, y: e.clientY }
    movedFrom = lastMouse
  }
  lastDown = pointerOf(e)
  const seen = seenTip()
  // 札の上に、ほかの部品（絵文字を選ぶ部品など）が重なっていれば、押したのはその部品。
  // 一覧の外でも「新しいメッセージ ↓」の丸だけは、札より下にある（index.css の z-index）ので、札を押したと見る。
  const under = e.target instanceof Element && e.target.closest('.ws-messages, .msg-new-wrap') !== null
  if (seen !== null && isIn(seen.area, e) && under && !isPressOnHovered(e)) {
    // 札は、離すまで残す（すぐ消すと、このあとの合図やブラウザのメニューが、下に隠れたリンクに届く）。
    press = { pointer: pointerOf(e), until: null }
    pressedTip = { ...seen, upAt: null }
    return
  }
  if (press !== null && press.until === null && press.pointer !== pointerOf(e) && !e.isPrimary) {
    // 札を押している間の、2 本目の指。
    return
  }
  // 札のあった一覧がもうなければ、同じ場所でも別の画面。
  const again = pressedTip !== null && pressedTip.upAt !== null && pressedTip.list.isConnected && Date.now() - pressedTip.upAt <= REPRESS_MS && isIn(pressedTip.area, e)
  if (again) {
    press = { pointer: pointerOf(e), until: null }
  } else if (press === null || press.until !== null || press.pointer === pointerOf(e)) {
    // 指で札を押している間に、マウスでほかの所を押しても、指の覚えは残す。
    // ほかを押したあとは、同じ所の押しも「続けて押した 2 回目」ではない。
    forgetTipPress()
  }
  setBy(wayOf(e))
}

// まだ何も使っていなければ、マウスの番にする（場所が分かったので、札を出してよい）。
function showMouseTipIfUnused() {
  if (document.documentElement.dataset.tipBy === undefined) {
    setBy('mouse')
  }
}

export function tipOnPointerMove(e: PointerEvent): void {
  // 浮かせたペンは、マウスと同じに乗せられる。画面に付いている間は、指と同じ。
  if (e.pointerType !== 'mouse' && !(e.pointerType === 'pen' && e.buttons === 0)) {
    return
  }
  // ボタンを押していないのに動いた：離した合図が届いていない。
  if (press !== null && press.until === null && press.pointer === pointerOf(e) && e.buttons === 0) {
    forgetTipPress()
  }
  // Safari は、マウスが止まっていても、一覧が動くと同じ場所の合図を出す。場所が変わった時だけ「マウスを使った」と見る。
  const moved = movedFrom === null ? Boolean(e.movementX || e.movementY) : movedFrom.x !== e.clientX || movedFrom.y !== e.clientY
  lastMouse = { x: e.clientX, y: e.clientY }
  movedFrom = lastMouse
  showMouseTipIfUnused()
  // ペンで押したあと離して浮いただけでは、札を出さない（短く押した時は出さない。Q-410）。
  if (moved && !(e.pointerType === 'pen' && by() === 'touch')) {
    setBy('mouse')
  }
}

// マウスが何かの上に来た（開いた直後は、動かさなくても来る）。
export function tipOnPointerOver(e: PointerEvent): void {
  if (e.pointerType === 'mouse' || (e.pointerType === 'pen' && e.buttons === 0)) {
    lastMouse = { x: e.clientX, y: e.clientY }
    movedFrom ??= lastMouse
    showMouseTipIfUnused()
  }
}

// マウスが窓の外へ出た・浮かせたペンが画面から離れた（行き先がない）。
export function tipOnPointerOut(e: PointerEvent): void {
  if (e.pointerType !== 'touch' && e.relatedTarget === null) {
    lastMouse = null
    movedFrom = null
  }
}

export function tipOnPointerUp(e: PointerEvent): void {
  if (press !== null && press.until === null && press.pointer === pointerOf(e)) {
    press.until = Date.now() + CLICK_WAIT_MS
    if (pressedTip !== null && pressedTip.upAt === null) {
      pressedTip.upAt = Date.now()
    }
    setBy(wayOf(e))
  }
}

// スクロールになった：click は来ない。
export function tipOnPointerCancel(e: PointerEvent): void {
  if (press !== null && press.pointer === pointerOf(e)) {
    forgetTipPress()
    setBy(wayOf(e))
  }
}

// いちばん新しい押しが、札の上で始まったか（ほかの指やマウスが札を押さえていても、こちらの右クリックは止めない）。
export function isPressOnTip(): boolean {
  return press !== null && press.pointer === lastDown && (press.until === null || Date.now() <= press.until)
}

// 札を押しても、フォーカスは動かさない（札の下の行へ移ると、キーで見ていた所を見失う）。
export function tipOnMouseDown(e: MouseEvent): void {
  if (isPressOnTip()) {
    e.preventDefault()
  }
}

function drop(e: Event) {
  e.preventDefault()
  e.stopPropagation()
}

// 札の上で始めた押しの、中クリックと右クリックのメニュー：捨てる（下に隠れたリンクなどを動かさない）。
// 場所も見るのは、マウスを離した合図が来なかったあとに、キーで出したメニューまで捨てないため。
export function dropMenuIfOnTip(e: MouseEvent): void {
  if (isPressOnTip() && pressedTip !== null && isIn(pressedTip.area, e)) {
    drop(e)
  }
}

// 札を押した click なら捨てて、札を閉じるだけにする（true を返す）。
export function tipOnClick(e: MouseEvent): boolean {
  // 指・マウスで押していない click（読み上げの道具・キーの Enter など。lib/pointerClick.ts）は、札の押しではない。
  // まだ押したまま（until が null）なら、この click は、同時に使っているほかのもの（指で札を押している間の、マウスの click）。
  if (!isPointerClick(e) || press === null || press.until === null) {
    return false
  }
  // 指を離したあとの click は、間にマウスで押していても来る。だから「最後に押したものか」は見ない。
  const fresh = Date.now() <= press.until
  press = null
  if (!fresh) {
    return false
  }
  drop(e)
  return true
}

// 画面全体の見張り。最初の一覧が付いたときに 1 度だけ付け、外さない（最後に使ったものを、一覧のない画面へ移っても覚えておくため）。
let installed = false
export function useTipInput(): void {
  useEffect(() => {
    if (installed) {
      return
    }
    installed = true
    // 外を押して閉じる処理ではない：札を出してよい道（マウス・キー・指）を決める見張り
    window.addEventListener('pointerdown', tipOnPointerDown, true)
    window.addEventListener('pointermove', tipOnPointerMove, true)
    window.addEventListener('pointerover', tipOnPointerOver, true)
    window.addEventListener('pointerout', tipOnPointerOut, true)
    window.addEventListener('pointerup', tipOnPointerUp, true)
    window.addEventListener('pointercancel', tipOnPointerCancel, true)
    // 札を押しても、下の行へフォーカスを移さない。外を押して閉じる処理ではない：札の下の行を守るだけ
    window.addEventListener('mousedown', tipOnMouseDown, true)
    window.addEventListener('keydown', tipOnKeyDown, true)
    // 外を押して閉じる処理ではない：キーで札のある絵文字へ入ってきたかを見る
    window.addEventListener('focusin', tipOnFocusIn, true)
    window.addEventListener('blur', tipOnWindowBlur)
    window.addEventListener('focus', tipOnWindowFocus)
    // 札の上の中クリック・右クリックでも、下に隠れたリンクを開かない・メニューを出さない。
    window.addEventListener('auxclick', dropMenuIfOnTip, true)
    window.addEventListener('contextmenu', dropMenuIfOnTip, true)
    document.addEventListener('click', tipOnClick, true)
    // 「戻る」「進む」で画面が替わったら、札を押した覚えを持ちこさない。
    window.addEventListener('popstate', forgetTipPress)
  }, [])
}

export function resetTipInputForTest(): void {
  setBy('mouse')
  delete document.documentElement.dataset.tipBy
  lastMouse = null
  movedFrom = null
  lastDown = null
  forgetTipPress()
  escAt = null
  away = { at: null }
}
