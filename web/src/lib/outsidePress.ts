import { useLayoutEffect, useRef } from 'react'
import { isPointerClick } from './pointerClick.ts'

// 「外を押したら閉じる部品」の共通の部品（画面設計書「4.10 長押し」の状態 5。Q-418・Q-419）。
// 絵文字を選ぶ部品・名前の札・ワークスペースの一覧・メンションの候補は、どれもこれで閉じる。
//
// なぜ 1 か所にまとめるか：
// - 閉じる合図をそろえる。部品ごとに mousedown・blur などばらばらだと、指の長押し（mousedown も click も来ない）で
//   閉じない部品ができ、長押しも効かず、押しても何も起きない形になった（PR 前の再レビュー）。
//   ここでは、指・ペン・マウスのどれでも、外の押しで必ず閉じる。
// - 長押しの見張り（lib/longPress.ts）が「指を置いた瞬間に、部品が開いていたか」を確かに知れるようにする。
//   部品の名前や DOM の印を並べて探す形では、新しい部品で漏れ、いつも出ている要素に印を付け間違えると全部の長押しが
//   黙って止まる。開いている部品は、このモジュールの名簿だけが知っている（開いている間だけ載る）。
// - 押しを聞く処理を 1 つにして、閉じる処理と「開いていたか」の記録の順番を決める。本物のブラウザでは、
//   リスナーごとに小さい仕事（microtask）が流れ、閉じた部品の描き直しが、次のリスナーより先に済むことがあるため。
// 外の押しを聞く処理を、ほかの所に新しく書かない（rules.test が見張る）。
//
// いつ閉じるか（部品ごとに選ぶ。Q-419）：
// - 'press'（置いた瞬間）：画面の上に浮かぶ部品（絵文字を選ぶ部品・ワークスペースの一覧）。閉じても、下の物は動かない。
// - 'release'（押し終わり）：画面の流れの中に場所を取る部品（名前の札・メンションの候補）。置いた瞬間に閉じると、
//   その分だけ下の行がずれ、離したときの「押した」（click）が、ねらった物と別の物に当たるおそれがあるため、
//   押した物が動き終わってから閉じる。押し終わりは、次のどれか早いもの：
//     指・マウスの click が来た（その click の処理が済んでから）・スクロールになった（pointercancel。すぐ）・
//     離してから RELEASE_WAIT_MS たっても click が来ない（長押し・動かして離した）・次の押しが始まった。
//   （2026-12-19 ユーザーが A に決めた）

export type CloseAt = 'press' | 'release'

// 離してから、click を待つ長さ。指の短い押しの click は、離してすぐ（数十ミリ秒）に来る。
// 来ないのは、長押し（Android はその後の click を出さない）・動かして離したときで、そのときはこの長さで閉じる。
export const RELEASE_WAIT_MS = 500

type Part = {
  // この部品の「中」（ここを押しても閉じない）。部品の箱と、開いたボタン・入力欄など。
  inside: () => ReadonlyArray<Node | null | undefined>
  close: () => void
  at: CloseAt
}

const parts = new Set<Part>()
// 最後の押し（pointerdown）と、その瞬間に開いていた部品があったか。
let lastDown: { event: Event; open: boolean } | null = null
// 押し終わりに閉じる部品と、押し終わりまで待たせた処理（afterCurrentPress）。
let pendingParts = new Set<Part>()
let pendingRuns: Array<() => void> = []
// 押している最中か（pointerdown から pointerup・pointercancel まで）。
let pressing = false
let releaseTimer: ReturnType<typeof setTimeout> | null = null
let installed = false

// 部品を閉じる。ほかの部品を閉じた拍子に消えた部品（もう名簿にない）は呼ばない（古い閉じる処理が、
// 余計にフォーカスを動かさないように）。1 つが失敗しても、残りは閉じる（失敗は最後に投げ直す）。
function closeAll(list: Iterable<Part>, runs: Array<() => void> = []) {
  let failure: unknown = null
  for (const part of list) {
    if (!parts.has(part)) {
      continue
    }
    try {
      part.close()
    } catch (error) {
      failure ??= error
    }
  }
  for (const run of runs) {
    try {
      run()
    } catch (error) {
      failure ??= error
    }
  }
  if (failure !== null) {
    throw failure
  }
}

// 押し終わりに閉じるものを、今閉じる。
function flushRelease() {
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }
  const list = [...pendingParts]
  const runs = pendingRuns
  pendingParts = new Set()
  pendingRuns = []
  closeAll(list, runs)
}

function hasPending() {
  return pendingParts.size > 0 || pendingRuns.length > 0
}

const onPointerDown = (e: PointerEvent) => {
  // 前の押しの「押し終わり」がまだなら（click も pointerup も来なかった）、先に済ませる。
  if (hasPending()) {
    flushRelease()
  }
  lastDown = { event: e, open: parts.size > 0 }
  pressing = true
  const target = e.target
  if (!(target instanceof Node)) {
    return
  }
  const now: Part[] = []
  for (const part of parts) {
    if (part.inside().some((node) => node?.contains(target) === true)) {
      continue
    }
    if (part.at === 'release') {
      pendingParts.add(part)
    } else {
      now.push(part)
    }
  }
  closeAll(now)
}

const onPointerUp = () => {
  pressing = false
  if (hasPending() && releaseTimer === null) {
    releaseTimer = setTimeout(flushRelease, RELEASE_WAIT_MS)
  }
}

// スクロールになった：click は来ないので、すぐ閉じる。
const onPointerCancel = () => {
  pressing = false
  if (hasPending()) {
    flushRelease()
  }
}

// click が来た：押した物の処理（この click を受ける部品の処理）が先に済むよう、この合図の処理が終わってから閉じる。
// 読み上げの道具・キーの Enter の click（lib/pointerClick.ts）は、押し終わりではない（まだ指を置いているかもしれない）。
const onClick = (e: MouseEvent) => {
  if (!isPointerClick(e) || !hasPending()) {
    return
  }
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer)
  }
  releaseTimer = setTimeout(flushRelease, 0)
}

function install() {
  if (installed) {
    return
  }
  installed = true
  // いちばん先（window の capture）で聞く。押した先の部品が止めても（stopPropagation。長押しのあとの click を捨てるときも）、
  // 閉じる・記録するは必ず動く。
  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('click', onClick, true)
}

// その押し（pointerdown）の瞬間に、外を押したら閉じる部品が開いていたか。
// この押しを、まだここで扱っていない（呼ぶ側のリスナーが先に動いた）ときは、今の名簿で答える（まだ何も閉じていない）。
export function partWasOpenAt(event: Event): boolean {
  if (lastDown !== null && lastDown.event === event) {
    return lastDown.open
  }
  return parts.size > 0
}

// 押している最中（または押し終わりを待っている間）なら、押し終わりまで待ってから run を呼ぶ。そうでなければ、すぐ呼ぶ。
// 流れの中に場所を取る部品を、押しのせいで（フォーカスが外れたなど）閉じるときに使う（Q-419。押した物がずれないように）。
export function afterCurrentPress(run: () => void): void {
  if (pressing || hasPending()) {
    install()
    pendingRuns.push(run)
    return
  }
  run()
}

// テストの間で、名簿と最後の押しを持ちこさない（test/setup.ts の afterEach。数えたあとで呼ぶ）。
export function forgetOpenPartsForTest(): void {
  parts.clear()
  lastDown = null
  pendingParts = new Set()
  pendingRuns = []
  pressing = false
  if (releaseTimer !== null) {
    clearTimeout(releaseTimer)
    releaseTimer = null
  }
}

// 今開いている部品の数（テストで「何も開いていないときは 0」を確かめる）。
export function openPartCount(): number {
  return parts.size
}

// 外を押したら閉じる。open の間だけ名簿に載る。inside と onClose は、毎回変わってよい（いつも最新のものを使う）。
// at：いつ閉じるか（上の「いつ閉じるか」）。
export function useClosesOnOutside(
  open: boolean,
  inside: () => ReadonlyArray<Node | null | undefined>,
  onClose: () => void,
  at: CloseAt = 'press',
): void {
  const insideRef = useRef(inside)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    insideRef.current = inside
    onCloseRef.current = onClose
  })
  // 名簿に載せる・外すのは、描いたのと同じ瞬間（useLayoutEffect）。useEffect は画面に描いたあとで動くので、
  // 部品が見えてから名簿に載るまで・消えてから名簿を外れるまでの間に押されると、長押しを止められず、消えた部品の閉じる処理も呼ぶため。
  useLayoutEffect(() => {
    if (!open) {
      return
    }
    install()
    const part: Part = {
      inside: () => insideRef.current(),
      close: () => onCloseRef.current(),
      at,
    }
    parts.add(part)
    return () => {
      parts.delete(part)
      pendingParts.delete(part)
    }
  }, [open, at])
}
