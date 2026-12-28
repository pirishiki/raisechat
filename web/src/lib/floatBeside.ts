// 名前の札・メンションの候補を、付ける相手（表示名のボタン・入力欄）のそばに、場所を取らずに重ねる部品（画面設計書 4.10）。
// 場所の計算は、公式の部品 Floating UI（フローティング・ユーアイ）に任せる。決まりは札と候補で同じ：
// - 相手のすぐ上に 4px あけて出す。上に場所がなければ下。端から 8px 以上あける。
// - 入りきらなければ低くして、中でスクロールする（.float-box の --room。96px より低くはしない）。
// - 相手が動いたら（新着・スクロール・入力欄が高くなった）付いていき、相手が見えなくなったら端で止まる。
import { autoUpdate, detectOverflow, flip, offset, shift, size, useFloating, type Middleware, type MiddlewareState } from '@floating-ui/react-dom'
import { useLayoutEffect, type CSSProperties } from 'react'

const GAP_PX = 4
const EDGE_PX = 8
const MIN_HEIGHT_PX = 96

// 端とみなす所：会話の一覧の中の相手なら一覧の枠、そうでなければ画面。
function edges(state: MiddlewareState) {
  const { reference } = state.elements
  const frame = reference instanceof Element ? reference.closest('.ws-messages') : null
  return { boundary: frame ?? ('clippingAncestors' as const), padding: EDGE_PX }
}

// 相手が見えなくなっても、閉じずに端で止めて見せ続ける（見えないボタンにフォーカスを残さない）。
const stopAtEdge: Middleware = {
  name: 'stopAtEdge',
  async fn(state) {
    const { top, bottom } = await detectOverflow(state, edges(state))
    if (top > 0) {
      return { y: state.y + top }
    }
    // 下へはみ出した分だけ上げる。ただし、上の端はこえない。
    return bottom > 0 ? { y: state.y - Math.min(bottom, -top) } : {}
  },
}

// anchor は付ける相手。inList は、箱が会話の一覧の中にあるか。wide は、箱の幅を相手にそろえるか。
// 返した setBox を箱の ref に、style を箱の style に渡す（箱には .float-box も付ける）。
export function useFloatBeside(
  open: boolean,
  anchor: () => HTMLElement | null,
  inList: boolean,
  wide = false,
): { setBox: (node: HTMLElement | null) => void; style: CSSProperties } {
  const { refs, floatingStyles } = useFloating({
    open,
    // 会話の一覧の中の箱は、画面でなく一覧の中身に付けて重ねる：上で回したホイール・指のなぞりで、ブラウザーが一覧を動かす。
    strategy: inList ? 'absolute' : 'fixed',
    transform: false,
    placement: 'top-start',
    middleware: [
      offset(GAP_PX),
      flip(edges),
      shift(edges),
      size((state) => ({
        ...edges(state),
        apply({ availableHeight, rects, elements: { floating } }) {
          floating.style.setProperty('--room', `${Math.max(MIN_HEIGHT_PX, availableHeight)}px`)
          if (wide) {
            floating.style.width = `${rects.reference.width}px`
          }
        },
      })),
      stopAtEdge,
    ],
    whileElementsMounted: autoUpdate,
  })
  useLayoutEffect(() => {
    refs.setReference(open ? anchor() : null)
  })
  return { setBox: refs.setFloating, style: floatingStyles }
}

// 重ねた箱の中だけを動かして、中の行（row）を、箱の端から pad だけ内側に見せる。もう見えていれば動かさない。
// scrollIntoView は、外側の会話の一覧まで動かすので使わない（会話の一覧を動かすのは keepView.ts だけ）。
export function revealInBox(box: HTMLElement, row: HTMLElement, pad: number): void {
  const at = row.getBoundingClientRect()
  const frame = box.getBoundingClientRect()
  box.scrollTop += Math.min(0, at.top - frame.top - pad) + Math.max(0, at.bottom - frame.bottom + pad)
}
