import { isNarrowNow } from './narrow.ts'

// スマホの幅で、一覧（.ws-messages）の中を押している間は、行の操作（.msg-actions）の「場所を取る・取らない」を変えない
// （画面設計書「4.11 押している間は、行の操作を出し入れしない」・Q-603・L-104）。
//
// なぜ：スマホの幅では、行の操作は本文の下に場所を取って出る。出る・消えるの合図はフォーカスなので、押した瞬間に
// 出入りして行が 96px ほど動き、離した所に押した物がなくなって、click が届かない（「返信 1 件」・リンク・「保存」が効かない）。
//
// どうするか：押した瞬間に、いま出ている行に印（data-actions-held）を付け、画面全体に「止めている」印（data-press-hold）を付ける。
// CSS は、止めている間、印のある行だけを出す。離してから HOLD_MS たったら印を外し、そのときのフォーカスに合わせて出し入れする。
//   - 待つのは、続けて押したとき（ダブルクリック）の 2 回目が、動いた先の別のボタンに当たらないように。
//   - 待つ間にもう一度押したら、印はそのまま引き継ぎ、離してから数え直す（「次の押し」で外すと、その押しがずれる）。
//   - キーを押したらすぐ外す（キーボードで行に入った人を待たせない）。
// 印を className ではなく data 属性にするのは、React が行を描き直しても消えないように。

// 離してから待つ長さ（Windows がダブルクリックと見なす、ふつうの間隔）。
export const HOLD_MS = 500

let holding = false
// いちばん新しい押しのあとに、ホイールで一覧を動かしたか。
let wheeled = false
// 押している指・マウス（種類と番号。マウスと指の番号は重なることがある）。
const down = new Set<string>()
const keyOf = (e: PointerEvent) => `${e.pointerType}:${e.pointerId}`
let timer: ReturnType<typeof setTimeout> | null = null

function stopTimer() {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
}

// 離して 0.5 秒たって、行の操作が新しく出たときに呼ぶもの（会話の列・スレッドの列が、見える所まで動かす。Q-606）。
const shownWatchers = new Set<(box: HTMLElement) => void>()
export function watchActionsShown(onShown: (box: HTMLElement) => void): () => void {
  shownWatchers.add(onShown)
  return () => {
    shownWatchers.delete(onShown)
  }
}

// 時間がたって終わるとき。新しく出た行の操作が、一覧の見える範囲の下にはみ出していたら、知らせる。
function releaseByTime() {
  const already = new Set(document.querySelectorAll('[data-actions-held]'))
  release()
  if (!isNarrowNow()) {
    return
  }
  const fresh = [...document.querySelectorAll<HTMLElement>('.ws-messages .msg-actions')].filter((box) => {
    const row = box.closest('.msg')
    // 長押しで出した行（.msg-active）は、出したときにもう動かしている（4.10）。
    return box.offsetHeight > 0 && row !== null && !already.has(row) && !row.classList.contains('msg-active')
  })
  if (fresh.length === 0) {
    return
  }
  // 出た直後の描画で、「見ている物を保つ」しくみ（messages/keepView.ts）が一覧を動かすことがある（ほかの行を編集中、など）。
  // その前に見ると、まだ見えていて、あとから隠れる。描画を 1 回待って、落ち着いた位置で見る。
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      // 待つ間にまた押し始めていたら、動かさない（押した物がずれる）。ホイールで動かしていたときも（上の wheeled）。
      if (!holding && !wheeled) {
        fresh.forEach(tellIfBelow)
      }
    })
  })
}

// 知らせるのは、操作の箱の上の端（＝メッセージの終わり）が見えているときだけ。画面より長いメッセージの途中を押したときに
// 動かすと、読んでいた所から離れてしまうため。
function tellIfBelow(box: HTMLElement) {
  const list = box.closest('.ws-messages')
  if (!box.isConnected || list === null || box.offsetHeight === 0) {
    return
  }
  const { top, bottom } = box.getBoundingClientRect()
  const end = list.getBoundingClientRect().bottom
  // 箱の上には 4px のすき間がある（index.css の margin-top）。
  if (bottom > end && top - 4 <= end) {
    for (const onShown of shownWatchers) {
      onShown(box)
    }
  }
}

function release() {
  stopTimer()
  down.clear()
  if (!holding) {
    return
  }
  holding = false
  delete document.documentElement.dataset.pressHold
  for (const row of document.querySelectorAll<HTMLElement>('[data-actions-held]')) {
    delete row.dataset.actionsHeld
  }
}

// 指・マウスを置いた。入力の種類の印（data-input）を書きかえる前に呼ぶ（書きかえると、出ていた操作が消えるため。lib/longPress.ts）。
export function holdOnPointerDown(e: PointerEvent): void {
  wheeled = false
  // 1 本目の指・マウスなら、離しを取りこぼした前の番号を捨てる（同じ種類だけ。指を置いたままマウスで押すことがある）。
  if (e.isPrimary) {
    for (const key of [...down]) {
      if (key.startsWith(`${e.pointerType}:`)) {
        down.delete(key)
      }
    }
  }
  if (holding) {
    down.add(keyOf(e))
    stopTimer()
    // 待っている間に長押しで出た行も、この押しの間は出したままにする。
    holdShownRows(e)
    return
  }
  // 一覧の外（入力欄・窓など）は、行が動いても、押した物は動かない。
  if (!(e.target instanceof Element) || e.target.closest('.ws-messages') === null) {
    return
  }
  down.add(keyOf(e))
  holding = true
  holdShownRows(e)
  document.documentElement.dataset.pressHold = ''
}

// いま操作が出ている行に、出したままの印を付ける（広い幅は、重ねて出して場所を取らないので付けない）。
function holdShownRows(e: PointerEvent): void {
  if (!isNarrowNow()) {
    return
  }
  for (const box of document.querySelectorAll<HTMLElement>('.ws-messages .msg-actions')) {
    const row = box.closest<HTMLElement>('.msg')
    // 指の長押しで出した行（.msg-active）を指で押したときは、今までどおり、押した click ですぐ閉じる（Q-603）。
    const byLongPress = e.pointerType !== 'mouse' && row?.classList.contains('msg-active') === true
    if (row !== null && box.offsetHeight > 0 && !byLongPress) {
      row.dataset.actionsHeld = ''
    }
  }
}

// 離した・スクロールになった（pointercancel）。
export function holdOnPointerEnd(e: PointerEvent): void {
  down.delete(keyOf(e))
  waitThenRelease()
}

// マウスが、ボタンを押していないのに動いた：離したことが届いていない（スクロールバーをつかんだ・右ボタンのメニューが出た、など）。
export function holdOnPointerMove(e: PointerEvent): void {
  if (e.pointerType === 'mouse' && e.buttons === 0 && down.has(keyOf(e))) {
    holdOnPointerEnd(e)
  }
}

// click が来た（指では、離したあとに来る）。ここから数え直す。
export function holdOnClick(): void {
  waitThenRelease()
}

const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta']
const MOVES = ['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
export function holdOnKeyDown(e: KeyboardEvent): void {
  // Shift・Ctrl などだけでは外さない（Ctrl を押しながらリンクを押す、の前に行がずれないように）。
  // 押している覚えがある間は、移動のキーだけで外す（文字を選びながらの Ctrl+C では外さない。移動のキーで外すのは、
  // 離したことが届いていないときに、Tab で移った行の操作が見えないままにならないように）。
  if (MODIFIERS.includes(e.key) || (down.size > 0 && !MOVES.includes(e.key))) {
    return
  }
  release()
}

// ホイールで一覧を動かした：自分で場所を選んでいるので、このあと操作が出ても、一覧を動かさない（引き戻さない。Q-606）。
export function holdOnWheel(): void {
  wheeled = true
}

// 窓の外へ移った（別のタブ・別のアプリ）。離しの合図が来ないことがあるので、押している覚えを捨てて、数え始める。
export function holdOnWindowBlur(): void {
  down.clear()
  waitThenRelease()
}

function waitThenRelease() {
  if (!holding || down.size > 0) {
    return
  }
  stopTimer()
  timer = setTimeout(releaseByTime, HOLD_MS)
}

// 止めている間、この行の操作が出たままになっているか（lib/longPress.ts の「見えていたか」）。
export function isActionsHeld(row: Element): boolean {
  return row instanceof HTMLElement && row.dataset.actionsHeld !== undefined
}

export function resetPressHoldForTest(): void {
  release()
}
