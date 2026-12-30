import { useLayoutEffect, useRef } from 'react'

// 「外を押したら閉じる部品」の共通の部品（画面設計書 4.10「外を押したら閉じる部品」。Q-418・Q-419）。
// 絵文字を選ぶ部品・名前の札・ワークスペースの一覧・メンションの候補は、どれもこれで閉じる。
//
// なぜ 1 か所にまとめるか：
// - 閉じる合図をそろえる。部品ごとに mousedown・blur などばらばらだと、指で長く押した時（mousedown も click も来ない）に
//   閉じない部品ができた（PR 前の再レビュー）。
//   ここでは、指・ペン・マウスのどれでも、外の押しで必ず閉じる。
// - 押しを聞く処理を 1 つにして、閉じる順番を決める。開いている部品は、このモジュールの名簿だけが知っている（開いている間だけ載る）。
// 外の押しを聞く処理を、ほかの所に新しく書かない（rules.test が見張る）。
//
// いつ閉じるか：外に置いた瞬間（pointerdown）。部品はどれも、場所を取らずに重ねて出す（名前の札・メンションの候補は
// lib/floatBeside.ts）ので、閉じても下の物は動かず、押した物はその 1 回で動く。離した合図を待たないので、
// 合図が届かない・指とマウスを一緒に使う時でも、閉じ方は変わらない（Q-753。前は場所を取る部品だけ「押し終わり」に閉じていた）。

// 離してから、click を待つ長さ（「…」のメニューが、開いた指の押し終わりを見るのに使う）。指の短い押しの click は、
// 離してすぐ（数十ミリ秒）に来る。来ないのは、長く押した時（Android はその後の click を出さない）・動かして離した時。
export const RELEASE_WAIT_MS = 500

type Part = {
  // この部品の「中」（ここを押しても閉じない）。部品の箱と、開いたボタン・入力欄など。
  inside: () => ReadonlyArray<Node | null | undefined>
  close: () => void
}

const parts = new Set<Part>()
let installed = false

// 部品を閉じる。ほかの部品を閉じた拍子に消えた部品（もう名簿にない）は呼ばない（古い閉じる処理が、
// 余計にフォーカスを動かさないように）。1 つが失敗しても、残りは閉じる（失敗は最後に投げ直す）。
function closeAll(list: Iterable<Part>) {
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
  if (failure !== null) {
    throw failure
  }
}

function closeOutsideOf(target: EventTarget | null) {
  if (target instanceof Node) {
    closeAll([...parts].filter((part) => !part.inside().some((node) => node?.contains(target) === true)))
  }
}

// 続けて押した 2 回目は、入口の見張り（lib/repeatPress.ts。ここより先に付く）が捨てるので、ここには届かない。
const onPointerDown = (e: PointerEvent) => closeOutsideOf(e.target)

function install() {
  if (installed) {
    return
  }
  installed = true
  // いちばん先（window の capture）で聞く。押した先の部品が止めても（stopPropagation）、閉じるのは必ず動く。
  window.addEventListener('pointerdown', onPointerDown, true)
}

// テストの間で、名簿と聞き手を持ちこさない（test/setup.ts の afterEach。数えたあとで呼ぶ）。
// 聞き手も外すのは、アプリと同じに、入口の見張り（lib/repeatPress.ts）より後に付け直すため。
export function forgetOpenPartsForTest(): void {
  parts.clear()
  window.removeEventListener('pointerdown', onPointerDown, true)
  installed = false
}

// 今開いている部品の数（テストで「何も開いていないときは 0」を確かめる）。
export function openPartCount(): number {
  return parts.size
}

// 外を押したら閉じる。open の間だけ名簿に載る。inside と onClose は、毎回変わってよい（いつも最新のものを使う）。
export function useClosesOnOutside(
  open: boolean,
  inside: () => ReadonlyArray<Node | null | undefined>,
  onClose: () => void,
): void {
  const insideRef = useRef(inside)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    insideRef.current = inside
    onCloseRef.current = onClose
  })
  // 名簿に載せる・外すのは、描いたのと同じ瞬間（useLayoutEffect）。useEffect は画面に描いたあとで動くので、
  // 部品が見えてから名簿に載るまで・消えてから名簿を外れるまでの間に押されると、外を押しても閉じず、消えた部品の閉じる処理も呼ぶため。
  useLayoutEffect(() => {
    if (!open) {
      return
    }
    install()
    const part: Part = {
      inside: () => insideRef.current(),
      close: () => onCloseRef.current(),
    }
    parts.add(part)
    return () => {
      parts.delete(part)
    }
  }, [open])
}
