// 「誰が付けたか」の札を、最後に使ったもの（マウス・キー・指）の分だけ出す（画面設計書「4.10 長押し」・Q-715〜Q-717・L-137）。
//
// なぜ：札を出す道は 3 つ（マウスを乗せる・キーで止まる・長押し）ある。別々に出すと、2 つ同時に出て重なる。
// 「いま札を出してよい道」を <html> の data-tip-by の 1 つだけに持ち、CSS はその道の札しか出さない。
// どの道も出せるのは 1 つだけなので、どんな順番で使っても 2 つにならない。
//   'mouse'＝マウス／'key'＝キー／'touch'＝指・ペン／'none'＝Esc で閉じた（フォーカスかマウスが動くまで、どれも出さない）
//   なし＝開いてから、まだ何も使っていない（どれも出さない）。Firefox は、読み直した直後、マウスの合図を出さないまま :hover だけを効かせることがある。
//   それで札を出すと、マウスの場所を知らないので、札の上の押しを止められない。合図で場所を聞いてから出す。
// data-input（指かマウスか。Q-414）に混ぜないのは、指で触ったあとにキーを打っただけで、行の操作が出てしまうため。
//
// 合図は lib/longPress.ts の画面全体の見張りからもらう（聞く順番を 1 か所で決めるため）。

type By = 'mouse' | 'key' | 'touch' | 'none'
type Area = { left: number; right: number; top: number; bottom: number }

// 札を押して閉じたあと（指を離してから）、同じ所の 2 回目の押しを捨てる長さ。札の下にあったリンクを、知らないうちに開かないように。
export const REPRESS_MS = 500
// 離してから、その押しの click を待つ長さ（lib/longPress.ts の SWALLOW_AFTER_UP_MS と同じ考え）。
const CLICK_WAIT_MS = 1000

// 長押しの札を閉じるもの（会話の列・スレッドの列）。
const closers = new Set<() => void>()
export function watchTipClose(close: () => void): () => void {
  closers.add(close)
  return () => {
    closers.delete(close)
  }
}

// マウス（と、浮かせたペン）の最後の場所。
let lastMouse: { x: number; y: number } | null = null
// 札の上で始めた押し（どの指・マウスか）。until は、離したあと、ここまでに来た click を捨てる時刻（押している間は null）。
let press: { pointer: string; until: number | null } | null = null
// 最後に押した札の場所と、離した時刻（押している間は null）。
let pressedTip: { area: Area; upAt: number | null } | null = null
// Esc で札を閉じた時に、フォーカスのあったもの。
let escAt: Element | null = null
// 画面からフォーカスが離れている（別の窓・アドレスの欄。開いた直後も）。at は、離れた時にフォーカスのあったもの。
let away: { at: Element | null } | null = { at: null }

const by = (): By => (document.documentElement.dataset.tipBy as By | undefined) ?? 'mouse'

function setBy(next: By) {
  const now = by()
  if (next === document.documentElement.dataset.tipBy) {
    return
  }
  document.documentElement.dataset.tipBy = next
  // 長押しの札は、指のほかを使ったら捨てる（また指を使っても、ひとりでに出し直さない）。
  if (now === 'touch') {
    for (const close of closers) {
      close()
    }
  }
}

// :focus-visible のないブラウザーでは例外になる。ここで止まると、画面全体の見張り（長押しなど）まで止まる。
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

// いま一覧の中に見えている札の場所（一覧の枠で切れた分は除く）。なければ null。
function seenTip(): Area | null {
  const way = by()
  let wrap: Element | null = null
  if (way === 'key') {
    wrap = isKeyFocused(document.activeElement) ? document.activeElement.closest('.reaction-wrap') : null
  } else if (way === 'touch') {
    wrap = document.querySelector('.reaction-wrap[data-tip-open]')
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
  return area.left < area.right && area.top < area.bottom ? area : null
}

const isIn = (a: Area, e: MouseEvent) => e.clientX >= a.left && e.clientX <= a.right && e.clientY >= a.top && e.clientY <= a.bottom
const wayOf = (e: PointerEvent): By => (e.pointerType === 'mouse' ? 'mouse' : 'touch')
// マウスと指の番号は重なることがあるので、種類と合わせて見る。
const pointerOf = (e: PointerEvent) => `${e.pointerType}:${e.pointerId}`

export function tipOnKeyDown(e: KeyboardEvent): void {
  away = null
  // 押している途中のキー（Ctrl を押したままのクリックなど）では、押しの覚えを消さない。
  if (press === null || press.until !== null) {
    press = null
    pressedTip = null
  }
  // 変換中の Esc は、変換の取り消し。
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) {
    // Esc で閉じた札は、フォーカスが動くまで出し直さない。
    if (by() !== 'none' || document.activeElement !== escAt) {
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

// 別の窓・アドレスの欄へ移った。離した合図が来ないことがあるので、押しの覚えも捨てる（次の Enter を捨てないように）。
export function tipOnWindowBlur(): void {
  away = { at: document.activeElement }
  forgetTipPress()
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
  const area = seenTip()
  if (area !== null && isIn(area, e) && !isPressOnHovered(e)) {
    // 札は、離すまで残す（すぐ消すと、このあとの合図やブラウザのメニューが、下に隠れたリンクに届く）。
    press = { pointer: pointerOf(e), until: null }
    pressedTip = { area, upAt: null }
    return
  }
  if (press !== null && press.until === null && press.pointer !== pointerOf(e) && !e.isPrimary) {
    // 札を押している間の、2 本目の指。
    return
  }
  const again = pressedTip !== null && pressedTip.upAt !== null && Date.now() - pressedTip.upAt <= REPRESS_MS && isIn(pressedTip.area, e)
  if (again) {
    press = { pointer: pointerOf(e), until: null }
  } else if (press === null || press.until !== null || press.pointer.startsWith(`${e.pointerType}:`)) {
    // 同じ種類の 1 本目がまた来た＝前の指を離した合図は届いていない。覚えを残すと、次の長押しや右クリックまで捨てる。
    // 指で札を押している間に、マウスでほかの所を押しても、指の覚えは残す。
    press = null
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
  const moved = lastMouse === null ? Boolean(e.movementX || e.movementY) : lastMouse.x !== e.clientX || lastMouse.y !== e.clientY
  lastMouse = { x: e.clientX, y: e.clientY }
  showMouseTipIfUnused()
  // ペンで押したあと離して浮いただけでは、札を出さない（短く押した時は出さない。Q-410）。
  if (moved && !(e.pointerType === 'pen' && by() === 'touch')) {
    setBy('mouse')
  }
}

// マウスが何かの上に来た（開いた直後は、動かさなくても来る）。
export function tipOnPointerOver(e: PointerEvent): void {
  if (lastMouse === null && (e.pointerType === 'mouse' || (e.pointerType === 'pen' && e.buttons === 0))) {
    lastMouse = { x: e.clientX, y: e.clientY }
    showMouseTipIfUnused()
  }
}

// マウスが窓の外へ出た・浮かせたペンが画面から離れた（行き先がない）。
export function tipOnPointerOut(e: PointerEvent): void {
  if (e.pointerType !== 'touch' && e.relatedTarget === null) {
    lastMouse = null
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

// 長押しで何かを出した：指の番にする（指を置いている間に、マウスやキーを使っていても）。
export function tipOnLongPressShown(): void {
  setBy('touch')
}

// いまの押しが、札の上で始まったか。
export function isPressOnTip(): boolean {
  return press !== null && (press.until === null || Date.now() <= press.until)
}

// 札を押しても、フォーカスは動かさない（札の下の行へ移ると、キーで見ていた所を見失う）。
export function tipOnMouseDown(e: MouseEvent): void {
  if (isPressOnTip() && pressedTip !== null && isIn(pressedTip.area, e)) {
    e.preventDefault()
  }
}

// 札の上で始めた押しなら捨てて true を返す（下のリンク・画像・ボタンを動かさない）。
export function dropIfOnTip(e: Event): boolean {
  if (!isPressOnTip()) {
    return false
  }
  e.preventDefault()
  e.stopPropagation()
  return true
}

// 中クリック・右クリックのメニュー：札の上の時だけ捨てる（指で札を押している間に、マウスでほかの所を押したものは捨てない）。
export function dropMenuIfOnTip(e: MouseEvent): void {
  if (pressedTip !== null && isIn(pressedTip.area, e)) {
    dropIfOnTip(e)
  }
}

// 札を押した click：札を閉じるだけ。
export function tipOnClick(e: MouseEvent): boolean {
  if (press !== null && press.until === null) {
    // まだ押したまま＝この click は、同時に使っているほかのもの（指で札を押している間の、マウスの click）。
    return false
  }
  if (!dropIfOnTip(e)) {
    press = null
    return false
  }
  press = null
  for (const close of closers) {
    close()
  }
  return true
}

export function resetTipInputForTest(): void {
  setBy('mouse')
  delete document.documentElement.dataset.tipBy
  lastMouse = null
  forgetTipPress()
  escAt = null
  away = { at: null }
}
