import { useContext, useLayoutEffect, useRef } from 'react'
import { showWhole } from '../lib/focusFrame.ts'
import { isPointerClick } from '../lib/pointerClick.ts'
import { useScrollStop } from '../lib/useScrollStop.ts'
import { AwayNoticeContext } from './context.ts'
import { FailureText } from './FailureText.tsx'
import { NoticeStore } from './store.ts'
import { useFailureBox } from './useFailureBox.ts'
import { useFrameWatch } from './useFrameWatch.ts'
import { useNoticeGuard } from './useNoticeGuard.ts'

const EMPTY = new NoticeStore()

// 窓の下の、決まった置き場（画面設計書 4.8「窓の形と、窓の中の失敗の置き場」。Q-894・Q-1036。L-203 の K3・K25）。
// 一覧やボタンより下に置き、文が出ても消えても、その上の物が動かないようにする：
//   - 高さの上限は画面の 3 割で、中を送る（CSS の .dialog-tray）。一度広がったら、窓を閉じるまで縮めない。
//   - 新しい文が足されたら、そこまで送る（低い画面で、置き場が窓の下に隠れている時は、窓も見える所まで送る）。
//   - 出てすぐ・動いてすぐの 0.5 秒は「閉じる」を受けない（すぐ上の物を押すつもりの指で、読む前に閉じないように。下へは通さない）。
export function FailureTray({ match, focusAfter }: { match: string; focusAfter: (key: string) => void }) {
  const { store, failures, boxRef, onInside, onPress, onBlur } = useFailureBox(match, true, focusAfter)
  const guard = useNoticeGuard(useContext(AwayNoticeContext) ?? EMPTY, failures, boxRef, 'tray')
  const stop = useScrollStop(boxRef, '失敗の知らせ')
  // いちばん新しく出した頼みの番号。「閉じる」で減った時・理由だけが差しかわった時は、送らない。
  const newestRef = useRef(0)
  useLayoutEffect(() => {
    const newest = Math.max(0, ...failures.map((n) => n.op.start))
    if (newest > newestRef.current) {
      newestRef.current = newest
      const box = boxRef.current
      if (box !== null) {
        box.scrollTop = box.scrollHeight
        showWhole(box.lastElementChild as HTMLElement | null)
      }
    }
  }, [failures, boxRef])
  const keptRef = useRef(0)
  useFrameWatch(boxRef, true, (moved) => {
    // 今までで一番高かった高さを CSS へ渡す（上限と小さいほうを、CSS が最低の高さにする）。
    const box = boxRef.current
    if (box !== null && box.offsetHeight > keptRef.current) {
      keptRef.current = box.offsetHeight
      box.style.setProperty('--tray-kept', `${keptRef.current}px`)
    }
    guard.measure(moved)
  })
  return (
    <div ref={boxRef} className="dialog-tray" onBlur={onBlur} {...stop}>
      {failures.map((notice) => (
        <FailureText
          key={notice.id}
          notice={notice}
          waiting={guard.waiting.get(notice.op.key)}
          onInside={onInside}
          onClose={(event) => {
            if (!guard.accepts(notice.op.key, isPointerClick(event.nativeEvent))) {
              return
            }
            onPress(notice)
            store?.close(notice.id)
          }}
        />
      ))}
    </div>
  )
}
