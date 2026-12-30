import { useLayoutEffect, type RefObject } from 'react'
import { addCover } from './cover.ts'
import { useMovedAway } from './useCloseOnMove.ts'

// 後ろを暗くした窓（aria-modal）を開いている間、窓のほかの画面を inert にする（画面の動きの決まり U-05 ⑥・Q-336）。
// inert にした所は、読み上げる道具にも読まれず、Tab でも押しても届かない（aria-modal だけでは、読み上げる道具によっては後ろが読めた）。
//
// 窓は body の直下に描き（components/ModalLayer.tsx。列の中に描くと、列が隠れたとき窓も見えなくなる。Q-604）、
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

// いま開いている、いちばん上の窓（後ろの窓は inert の中にある）。なければ null。
export function topDialog(): Element | null {
  return [...document.querySelectorAll('[aria-modal="true"]')].findLast((dialog) => dialog.closest('[inert]') === null) ?? null
}

// enabled：窓の形のときだけ true（ふだんの確かめの枠は、後ろの画面を止めない）。
// 画面ごと移ったら、移った先を描くのと同時に外す（移った先の画面が、自分のフォーカスを置けるように）。
export function useInertOutside(ref: RefObject<HTMLElement | null>, enabled = true): void {
  const moved = useMovedAway()
  useLayoutEffect(() => {
    const root = ref.current
    if (!enabled || moved || root === null) {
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
    // 後ろの会話は、窓を開いている間「見ていない」（既読にしない。lib/cover.ts）。
    const uncover = addCover()
    const observer = new MutationObserver(markAll)
    for (const parent of parents) {
      observer.observe(parent, { childList: true })
    }
    // 閉じたら（窓が画面から消えたら）外す。
    // 使う側の注意：戻し先への focus() は、窓が消えた書き直しのあとの効果（useLayoutEffect か useEffect）で呼ぶ。
    // 子の後片づけ（ここ）はその効果より先に動くので、そこでは inert はもう外れている。
    // 押した処理（ハンドラ）の中で、閉じる setState と同時に focus() を呼ぶと、窓がまだ画面にあり、戻し先が inert なので、
    // 本物のブラウザーでは効かず、フォーカスが body に落ちる（PR #40 の差分レビューで 2 か所見つかった）。
    // テストの準備（test/setup.ts）は、inert の中への focus() を何もしない形にして、この誤りを落とす。
    return () => {
      observer.disconnect()
      uncover()
      for (const el of marked) {
        removeInert(el)
      }
    }
  }, [ref, enabled, moved])
}
