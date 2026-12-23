import { useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useOpenerHiddenRescue } from '../lib/useOpenerHiddenRescue.ts'

// 後ろを暗くした窓（aria-modal）は、全部この部品の中に描く（画面設計書 4.12・Q-604。rules.test.ts が見る）。
//
// 窓を、開いた所（会話の列など）の中ではなく、body の直下に描く。列の中に描くと、スレッドを開いたまま幅を狭めて
// 列ごと隠れたとき（hidden）に、窓も見えなくなり、後ろを止める仕組み（useInertOutside）だけが残って、
// 画面のどこも押せなくなる（L-103）。React の上では今までの場所の子のままなので、出来事（onKeyDown など）の伝わり方は変わらない。
//
// opener：開いたボタン。窓を、開いた列の外で使うとき（「DM を始める」の窓）だけ渡す。渡さなければ、この部品を置いた所を見る。
export function ModalLayer({ opener, children }: { opener?: () => Element | null; children: ReactNode }) {
  // 開いた所の目印。どの列の中で開いたかを、画面の上で調べるために置く（見えず・読まれない）。
  const markRef = useRef<HTMLSpanElement>(null)
  // 目印そのものも hidden なので、調べるのは、その親（列の中）から。
  useOpenerHiddenRescue(() => opener?.() ?? markRef.current?.parentElement ?? null)
  return (
    <>
      <span ref={markRef} hidden />
      {createPortal(children, document.body)}
    </>
  )
}
