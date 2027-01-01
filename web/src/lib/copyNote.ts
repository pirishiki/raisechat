import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/react-dom'
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { topDialog } from './useInertOutside.ts'

// コピーできた時の小さい札（L-203 の段 17・Q-1048。画面設計書の 4.10「コピーの札」）。
// 行の中に文を足すと、下の行が動いて押しまちがえるので、押した物のすぐそばに、場所を取らずに重ねる。
// - いつも 1 つだけ。次に「コピー」を押すと前の札は消え、できたら新しい札が出る。
// - 少しで、ひとりでに消える。ほかの所を押しただけでは消さない（できたことが、分からないままにならないように）。
// - 押しは下へ通す（見た目は index.css の .copy-note）。
// - 画面を移る・相手（行・リンク）がなくなると消える。返事を待つ間に移った時は、出さない。

// 札が見えている長さ。
const SHOW_MS = 2000
// 読み上げの欄（role="status"）は、先に空で置き、あとから文を入れないと、読まれないことがある。その間の長さ（pressNotice.ts と同じ）。
const FILL_MS = 100
// 相手から空ける長さと、画面の端から空ける長さ。
const GAP_PX = 8
const EDGE_PX = 8

// 札を付ける相手。出している間に画面が描き直されることがあるので、いつも今の物を探す。もうなければ null。
type Find = () => HTMLElement | null
type Owner = { turn: number }

let note: { owner: Owner; find: Find; stop: () => void } | null = null
// コピーを押した順と、札を出した一番新しい順：返事が前後しても、前に押した方の札で差しかえない。
let pressed = 0
let latest = 0

function hide(): void {
  note?.stop()
  note = null
}

function show(owner: Owner, text: string, find: Find, anchor: HTMLElement): void {
  hide()
  const box = document.createElement('div')
  box.className = 'copy-note'
  box.setAttribute('role', 'status')
  // 後ろを暗くした窓が開いていれば、いちばん上の窓の中へ（窓の外は inert で、読み上げに届かない）。
  ;(topDialog() ?? document.body).append(box)
  let last = anchor.getBoundingClientRect()
  const target = {
    getBoundingClientRect: () => (last = find()?.getBoundingClientRect() ?? last),
    contextElement: anchor,
  }
  const place = async () => {
    try {
      const at = await computePosition(target, box, {
        strategy: 'fixed',
        placement: 'top',
        // 上に入らなければ下へ。左右の端と、相手が画面の外にある時は、画面の中へ寄せる。
        middleware: [offset(GAP_PX), flip({ crossAxis: false, padding: EDGE_PX }), shift({ crossAxis: true, padding: EDGE_PX })],
      })
      Object.assign(box.style, { left: `${at.x}px`, top: `${at.y}px` })
    } catch (error) {
      console.error(error) // 計算に失敗しても、札は出す（場所は CSS のまま、画面の左上）
    }
  }
  let unfollow = () => {}
  const fill = setTimeout(() => {
    box.textContent = text
    // 新着やスクロールで相手が動いたら、付いていく。
    unfollow = autoUpdate(target, box, () => void place())
  }, FILL_MS)
  const end = setTimeout(hide, FILL_MS + SHOW_MS)
  note = {
    owner,
    find,
    stop: () => {
      clearTimeout(fill)
      clearTimeout(end)
      unfollow()
      box.remove()
    },
  }
}

// 返す関数を「コピー」を押した時に呼び、コピーできたら、その返り値を呼ぶ（text は札の文、find は札を付ける相手）。
export function useCopyNote(): () => (text: string, find: Find) => void {
  const ownerRef = useRef<Owner>({ turn: 0 })
  useEffect(() => {
    const owner = ownerRef.current
    const leave = () => {
      // 待っている返事の札も、あとから出さない（どの画面のことか分からない）。
      owner.turn += 1
      if (note?.owner === owner) {
        hide()
      }
    }
    // 部品が外れない移り方（同じ会話のまま、「戻る」でスレッドを閉じる）でも消す。
    window.addEventListener('popstate', leave)
    return () => {
      window.removeEventListener('popstate', leave)
      leave()
    }
  }, [])
  // 描き直しで相手がなくなった（ほかの人がメッセージを消した・リンクを無効にした）。毎回見るので、依存の並びは書かない。
  useLayoutEffect(() => {
    if (note?.owner === ownerRef.current && note.find() === null) {
      hide()
    }
  })
  return useCallback(() => {
    hide()
    pressed += 1
    const order = pressed
    const owner = ownerRef.current
    const { turn } = owner
    return (text, find) => {
      const anchor = find()
      if (owner.turn !== turn || order < latest || anchor === null) {
        return
      }
      latest = order
      show(owner, text, find, anchor)
    }
  }, [])
}
