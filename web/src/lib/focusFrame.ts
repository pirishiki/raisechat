// アプリが動かす focus の入口（かたまり 18 ③・fixlist 9・N36）。
// 引数なしの el.focus() は、会話の枠（.ws-messages）の中の要素なら、枠をその要素まで勝手に動かしてしまう。
// 枠を動かすのは「見ている所を保つしくみ」（messages/keepView.ts）だけにしたいので、focus はここを通す。
//   focusNoScroll：自動で移す・返事のあとに移す。枠の中の要素なら枠を動かさない。
//   focusAndReveal：人の操作で閉じて元の場所へ戻す。枠の中の要素なら、保つしくみに「見える所まで出して」と頼む。
// 枠の外の要素（入力欄・一覧の行・見出しなど）は、どちらも今までどおり el.focus()（その要素のまわりの箱は見える所まで動く）。

type Revealer = (el: HTMLElement, whole?: HTMLElement) => void

// 枠ごとの「見える所まで出す」係（保つしくみが作られたときに登録し、終わるときに外す）。
const revealers = new WeakMap<Element, Revealer>()

export function registerFrameRevealer(frame: Element, reveal: Revealer): () => void {
  revealers.set(frame, reveal)
  return () => {
    if (revealers.get(frame) === reveal) {
      revealers.delete(frame)
    }
  }
}

function frameOf(el: HTMLElement): Element | null {
  return el.closest('.ws-messages')
}

export function focusNoScroll(el: HTMLElement | null | undefined): void {
  if (el === null || el === undefined) {
    return
  }
  if (frameOf(el) !== null) {
    el.focus({ preventScroll: true })
  } else {
    el.focus()
  }
}

// whole：el を含む、まとめて見せたい物（確かめの枠など）。省くと el だけを見せる。
export function focusAndReveal(el: HTMLElement | null | undefined, whole?: HTMLElement | null): void {
  if (el === null || el === undefined) {
    return
  }
  const frame = frameOf(el)
  if (frame === null) {
    el.focus()
    return
  }
  el.focus({ preventScroll: true })
  // 枠そのものへの focus は、枠を動かす必要がない。係がまだない（作られる前）なら、動かさないまま。
  if (frame !== el) {
    revealers.get(frame)?.(el, whole ?? el)
  }
}
