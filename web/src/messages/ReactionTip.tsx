import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { Reaction } from '../api/messages.ts'
import { reactorsText } from '../lib/reactions.ts'

// 「誰が付けたか」の札（機能定義書の F-17、画面設計書の「4.10 長押し」）。並びのすぐ上に出す（置き場は index.css の .reaction-tip-box）。
// 出す・消すは CSS だけ（乗せた・キーボードで止まった・長押しの印）。ここは、上のすき間に入るだけの名前を書く（Q-710）。
// 札の中の文は React に書かせず、ここだけが書く（計りながら書きかえるため）。読み上げの説明は、別に全部の文を置く。

// 並びとのすき間。
const GAP_PX = 4

// 札が切られる枠（一覧）。
function scrollerOf(el: HTMLElement): HTMLElement | null {
  let p = el.parentElement
  while (p !== null && !/^(auto|scroll)$/.test(getComputedStyle(p).overflowY)) {
    p = p.parentElement
  }
  return p
}

export function ReactionTip({
  id,
  reaction,
  nameOf,
  open,
}: {
  id: string
  reaction: Reaction
  nameOf: (id: number, fallback: string) => string
  // 長押しで出しているか。外側が札を見えるところまで動かす前に計るため（見張りの知らせは、そのあとに来る）。
  open: boolean
}) {
  const tipRef = useRef<HTMLSpanElement>(null)
  const eyeRef = useRef<HTMLSpanElement>(null)
  // いま出す中身。減らした文は、計る時にだけ作る（隠れている札の分まで、描き直しのたびに作らない）。
  const nowRef = useRef({ reaction, nameOf })
  const shownRef = useRef(false)

  // 入る中で、名前が一番多い文を書く。
  const fit = useCallback(() => {
    const tip = tipRef.current
    const bar = tip?.closest<HTMLElement>('.reactions')
    const scroller = tip === null ? null : scrollerOf(tip)
    if (tip === null || !bar || scroller === null) {
      return
    }
    const write = (show: number) => {
      tip.textContent = reactorsText(nowRef.current.reaction, nowRef.current.nameOf, show)
      return tip.offsetHeight
    }
    // 1 人も入らなければ、最後に書いた「〇 人が付けました」が残る。それも入らない時は、並びに重なる（下へ出ないのは CSS が守る）。
    const room = bar.getBoundingClientRect().top - GAP_PX - scroller.getBoundingClientRect().top
    for (let show = nowRef.current.reaction.users.length; show >= 0; show--) {
      if (write(show) <= room) {
        return
      }
    }
  }, [])

  // 札が見えるようになったことを、大きさで見張る（何で見えたかは数えない。乗せた・止まった・長押しのほか、
  // 指からマウスへの持ちかえ・隠れていた列が出た時も同じ）。枠と中身の大きさ（窓の幅・上の行が増えた・消えた）も同じ見張りで受ける。
  // 見張りは最初から付けておく（見えた合図の中で足すと、ブラウザーが「知らせきれなかった」というエラーを出す）。
  useEffect(() => {
    const eye = eyeRef.current
    const scroller = eye === null ? null : scrollerOf(eye)
    // テストの環境（jsdom）には ResizeObserver がない。その時は、全部の名前を書いたままにする。
    if (eye === null || scroller === null || typeof ResizeObserver === 'undefined') {
      return
    }
    const sizes = new ResizeObserver(() => {
      const shown = eye.offsetHeight > 0
      if (shown !== shownRef.current) {
        shownRef.current = shown
        if (shown) {
          scroller.addEventListener('scroll', fit, { passive: true })
        } else {
          scroller.removeEventListener('scroll', fit)
        }
      }
      if (shown) {
        fit()
      }
    })
    sizes.observe(eye)
    sizes.observe(scroller)
    if (scroller.firstElementChild !== null) {
      sizes.observe(scroller.firstElementChild)
    }
    return () => {
      sizes.disconnect()
      scroller.removeEventListener('scroll', fit)
      shownRef.current = false
    }
  }, [fit])

  const full = reactorsText(reaction, nameOf)
  useLayoutEffect(() => {
    nowRef.current = { reaction, nameOf }
  })
  // 付けた人・名前・人数が変わったら書き直す。
  useLayoutEffect(() => {
    if (tipRef.current !== null) {
      tipRef.current.textContent = full
    }
  }, [full])
  // 見えている間は、描き直しのたびに計り直す
  // （上の行が消えたのと同時に新着が足されると、大きさが変わらないまま並びが動くことがあるため）。
  useLayoutEffect(() => {
    if (shownRef.current || open) {
      fit()
    }
  })

  return (
    <>
      <span id={id} role="tooltip" hidden>
        {full}
      </span>
      {/* 外の箱は並びと同じ大きさ、中の箱は札が動ける範囲（index.css）。 */}
      <span className="reaction-tip-box" aria-hidden="true">
        <span className="reaction-tip-range">
          <span ref={tipRef} className="reaction-tip" />
          <span className="reaction-tip-foot" />
        </span>
        <span ref={eyeRef} className="reaction-tip-eye" />
      </span>
    </>
  )
}
