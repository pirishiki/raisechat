// Safari が、マウスの引きずりのときに出しそこねる合図を、入口の 1 か所で補う（画面設計書 4.11「引きずりのあとの合図」）。
//
// リンク・画像・選んだ文字を引きずると、Chrome と Firefox は「押しはやめになった」合図（pointercancel）を出す。
// Safari は出さない（離した合図の pointerup も来ない）。さらに、次の押しでは pointerdown を出さず、mousedown だけを出す
// （2026-12-23 に WebKit の実物で測った）。そのままだと、pointerdown・pointercancel を聞く所が全部、
// 「まだ押している」と思い続けたり、次の押しに気づかなかったりする（押した物がずれて効かない・外を押しても閉じない）。
//
// 聞く所を 1 つずつ直すのではなく、出なかった合図をここで作って出す。合図がふつうに出るブラウザでは、何もしない。

let installed = false
// 押したままのマウス（離した・やめになった合図がまだのもの）。
let pressed: PointerEvent | null = null
// pointercancel を補ったので、次の mousedown の前に pointerdown が出ない（Safari）。
let owed: PointerEvent | null = null
// いちばん新しい指の押し。指で押すと、ブラウザがまねの mousedown を同じ場所に出すので、それをマウスの押しと数えないために覚える。
let finger: { x: number; y: number } | null = null
const NEAR_PX = 30

function send(type: 'pointerdown' | 'pointercancel', target: EventTarget, from: PointerEvent, at: MouseEvent) {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: type === 'pointerdown',
      composed: true,
      pointerId: from.pointerId,
      pointerType: 'mouse',
      isPrimary: true,
      clientX: at.clientX,
      clientY: at.clientY,
      button: type === 'pointerdown' ? at.button : 0,
      buttons: type === 'pointerdown' ? at.buttons : 0,
      shiftKey: at.shiftKey,
      ctrlKey: at.ctrlKey,
      altKey: at.altKey,
      metaKey: at.metaKey,
    }),
  )
}

const onPointerDown = (e: PointerEvent) => {
  if (e.pointerType === 'mouse') {
    pressed = e
    owed = null
  } else {
    finger = { x: e.clientX, y: e.clientY }
  }
}

const onPointerEnd = (e: PointerEvent) => {
  if (e.pointerType === 'mouse') {
    pressed = null
  }
}

const onPointerMove = (e: PointerEvent) => {
  if (e.pointerType === 'mouse') {
    finger = null
  }
}

const onDragStart = (e: DragEvent) => {
  // 引きずっている間に、元の行が消される・描き直されると、dragend は window まで届かない。元の要素で直接聞く。
  e.target?.addEventListener('dragend', (end) => onDragEnd(end as DragEvent), { once: true })
}

function onDragEnd(e: DragEvent) {
  // Chrome・Firefox では、dragend より前に pointercancel が来て、pressed はもう空。
  if (pressed === null) {
    return
  }
  const from = pressed
  const target = e.target instanceof Node && e.target.isConnected ? e.target : document
  send('pointercancel', target, from, e)
  owed = from
}

const onMouseDown = (e: MouseEvent) => {
  if (owed === null || e.target === null) {
    return
  }
  const byFinger = finger !== null && Math.hypot(e.clientX - finger.x, e.clientY - finger.y) < NEAR_PX
  if (!byFinger) {
    // mousedown を聞く所より先に、本物と同じ順番（pointerdown → mousedown）で届く。owed は onPointerDown が空にする。
    send('pointerdown', e.target, owed, e)
  }
}

const LISTENERS = [
  ['pointerdown', onPointerDown],
  ['pointerup', onPointerEnd],
  ['pointercancel', onPointerEnd],
  ['pointermove', onPointerMove],
  ['dragstart', onDragStart],
  ['mousedown', onMouseDown],
] as const

// アプリの始まりに 1 回だけ付ける（main.tsx）。
export function installDragPointer(): void {
  if (installed) {
    return
  }
  installed = true
  for (const [type, run] of LISTENERS) {
    // 外を押して閉じる処理ではない：出なかった合図を補うだけ。
    window.addEventListener(type, run as EventListener, true)
  }
}

export function removeDragPointerForTest(): void {
  installed = false
  pressed = null
  owed = null
  finger = null
  for (const [type, run] of LISTENERS) {
    window.removeEventListener(type, run as EventListener, true)
  }
}
