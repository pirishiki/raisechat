import { useEffect, useRef } from 'react'
import type { Reaction } from '../api/messages.ts'
import { ModalLayer } from '../components/ModalLayer.tsx'
import { useNameOf } from '../lib/roster.tsx'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useInertOutside } from '../lib/useInertOutside.ts'
import { ignoreRepeatedPressAt } from '../lib/useOncePerPlace.ts'

// 「リアクションした人」の窓（F-17「誰が付けたか」）。指の画面では、絵文字に乗せて名前を見ることができないため。
export function ReactorsDialog({ reactions, onClose, onMoved }: { reactions: Reaction[]; onClose: () => void; onMoved: () => void }) {
  const nameOf = useNameOf()
  const boxRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  useInertOutside(boxRef)
  useCloseOnMove(onMoved)
  useEffect(() => {
    // 絵文字が多いと「閉じる」は下にある。窓を下まで送らず、最初の絵文字から見せる。
    closeRef.current?.focus({ preventScroll: true })
  }, [])
  return (
    <ModalLayer>
      <div
        className="dialog-backdrop"
        ref={boxRef}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            // ブラウザの既定の動き（フォーカスを外して body に落とす）を止める。
            e.preventDefault()
            // 続けて押した 2 回目が、幕の下にあった物に当たらないように。
            ignoreRepeatedPressAt(e)
            onClose()
          }
        }}
      >
        <div
          className="dialog reactors"
          role="dialog"
          // 窓の中の文字を押したとき、フォーカスを窓に残す（body に落ちると、Esc が窓に届かない）。
          tabIndex={-1}
          aria-modal="true"
          aria-labelledby="reactors-heading"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onClose()
            } else if (e.key === 'Tab') {
              // 押せるものは「閉じる」だけ。窓の外へ出ない。
              e.preventDefault()
              closeRef.current?.focus({ preventScroll: true })
            }
          }}
        >
          <h2 id="reactors-heading">リアクションした人</h2>
          <ul>
            {reactions.map((r) => {
              const rest = r.count - r.users.length
              return (
                <li key={r.emoji}>
                  <span className="reactors-emoji">{r.emoji}</span>
                  <span>
                    {r.users.map((u) => nameOf(u.id, u.displayName)).join('、')}
                    {rest > 0 ? ` ほか ${rest} 人` : ''}
                  </span>
                </li>
              )
            })}
          </ul>
          <button
            type="button"
            className="secondary"
            ref={closeRef}
            onClick={(e) => {
              ignoreRepeatedPressAt(e)
              onClose()
            }}
          >
            閉じる
          </button>
        </div>
      </div>
    </ModalLayer>
  )
}
