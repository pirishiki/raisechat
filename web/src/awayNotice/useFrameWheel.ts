import { useEffect, type RefObject } from 'react'
import { moveByWheel } from '../lib/scrollFrame.ts'

// その向きへ、まだ送れるか（会話の枠は下の端が 0 で上が負なので、動ける両端を求めて比べる）。
function canMove(el: Element, dy: number): boolean {
  const range = el.scrollHeight - el.clientHeight
  if (range <= 0 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) {
    return false
  }
  const upsideDown = getComputedStyle(el).flexDirection === 'column-reverse'
  const [top, bottom] = upsideDown ? [-range, 0] : [0, range]
  return dy < 0 ? el.scrollTop > top + 1 : el.scrollTop < bottom - 1
}

// その点で枠の下にある物から外へたどって、その向きへまだ送れる一覧を探す。
function listAt(frame: HTMLElement, x: number, y: number, dy: number): Element | null {
  let el = document.elementsFromPoint(x, y).find((found) => !frame.contains(found)) ?? null
  while (el !== null && !(el instanceof HTMLElement && canMove(el, dy))) {
    el = el.parentElement
  }
  return el
}

// 重ねた知らせの枠の上で回したホイールを、枠の中を送り切ったら、下の一覧へ届ける（L-203 の K15）。
// 枠は一覧の外の部品なので、何もしないと、枠の上では一覧が動かない。
// Ctrl・Shift などを押しながら（拡大・横の動き・履歴の移動）には触らない。
export function useFrameWheel(frameRef: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const frame = frameRef.current
    if (!shown || frame === null) {
      return
    }
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || e.altKey || e.metaKey || e.deltaY === 0 || canMove(frame, e.deltaY)) {
        return
      }
      // 指している点の下が会話の見出しなど送れない所でも、人からは「枠の下の一覧」に見える。なければ、枠のすぐ下の点でも探す。
      const list =
        listAt(frame, e.clientX, e.clientY, e.deltaY) ?? listAt(frame, e.clientX, frame.getBoundingClientRect().bottom + 1, e.deltaY)
      // ページ全体を送る画面（ログイン前）は、ブラウザーが自分で送る。
      if (!(list instanceof HTMLElement) || list === document.documentElement || list === document.body) {
        return
      }
      e.preventDefault()
      // 止められなかった（ブラウザーがもう動かし始めている）なら、任せる。
      if (!e.defaultPrevented) {
        return
      }
      // 一覧の上で回したときと同じ順番：人の操作として数えてもらってから（読んでいる所を保つしくみ・検索の一覧が聞いている）、動かす。
      list.dispatchEvent(new WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, clientX: e.clientX, clientY: e.clientY }))
      moveByWheel(list, e)
    }
    // React の onWheel は、ブラウザの動きを止められない（passive）ので、要素に直接付ける。
    frame.addEventListener('wheel', onWheel, { passive: false })
    return () => frame.removeEventListener('wheel', onWheel)
  }, [frameRef, shown])
}
