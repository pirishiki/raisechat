import { useLayoutEffect, type RefObject } from 'react'

// 後ろを暗くした窓（aria-modal）を開いている間、窓のほかの画面を inert にする（画面の動きの決まり U-05 ⑥・Q-336）。
// inert にした所は、読み上げる道具にも読まれず、Tab でも押しても届かない（aria-modal だけでは、読み上げる道具によっては後ろが読めた）。
//
// 窓は画面の中の今の場所に置いたまま（body の直下へ移すと、幅が変わって列が隠れたときの決まり Q-319 が変わる）、
// 窓から body までの各段で、窓へ続く道でない要素を inert にする。こうすると、窓と、窓へ続く道の要素のほかは、全部 inert になる。
// 開いている間に後ろへ足された要素（新しいメッセージの行・知らせなど）も、足されたときに inert にする（MutationObserver）。
//
// 窓の上に窓が重なったとき、先に閉じた窓が、まだ開いている窓のための inert を外さないよう、要素ごとに数える。
const inertCount = new Map<Element, number>()

function addInert(el: Element): void {
  const n = inertCount.get(el) ?? 0
  if (n === 0) {
    el.setAttribute('inert', '')
  }
  inertCount.set(el, n + 1)
}

function removeInert(el: Element): void {
  const n = inertCount.get(el) ?? 0
  if (n <= 1) {
    inertCount.delete(el)
    el.removeAttribute('inert')
    return
  }
  inertCount.set(el, n - 1)
}

// enabled：窓の形のときだけ true（ふだんの確かめの枠は、後ろの画面を止めない）。
export function useInertOutside(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useLayoutEffect(() => {
    const root = ref.current
    if (!enabled || root === null) {
      return
    }
    // 窓へ続く道（窓そのものから、body のすぐ下まで）。
    const path: Element[] = []
    for (let el: Element | null = root; el !== null && el !== document.body; el = el.parentElement) {
      path.push(el)
    }
    const parents = path.map((el) => el.parentElement).filter((el): el is HTMLElement => el !== null)
    const marked = new Set<Element>()
    const markAll = () => {
      for (const parent of parents) {
        for (const child of parent.children) {
          if (!path.includes(child) && !marked.has(child)) {
            addInert(child)
            marked.add(child)
          }
        }
      }
    }
    markAll()
    const observer = new MutationObserver(markAll)
    for (const parent of parents) {
      observer.observe(parent, { childList: true })
    }
    // 閉じたら（窓が画面から消えたら）外す。閉じた書き直しのフォーカスの戻し（使う側の useLayoutEffect）より先に外れる
    // （子の後片づけが先に動く）ので、開いたボタンへ戻すときに、ボタンが inert のまま、にはならない。
    return () => {
      observer.disconnect()
      for (const el of marked) {
        removeInert(el)
      }
    }
  }, [ref, enabled])
}
