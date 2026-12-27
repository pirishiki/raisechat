import type { RefObject } from 'react'
import { ConfirmGroupContext } from '../lib/confirmGroup.ts'
import { ASK_AGAIN_CLASS, type AskAgain } from '../lib/useAskAgain.ts'
import { ConfirmBox } from './ConfirmBox.tsx'

// 「もう 1 つ作りますか？」の確かめ（L-105・Q-695）。いつ出すかは useAskAgain が決める。
// 「作る」のボタンより後ろに置く（閉じた直後にフォーカスを戻すとき、先にボタンが画面に戻っているように）。
export function AskAgainBox<E>({
  ask,
  subject,
  busy,
  mainRef,
  onMore,
  onOpen,
}: {
  ask: AskAgain<E>
  // 何の話か（「『開発』」「招待リンク」）。
  subject: (existing: E) => string
  busy: boolean
  mainRef: RefObject<HTMLButtonElement | null>
  onMore: (existing: E) => void
  // 「作ったほうを開く」。開く画面のないもの（招待リンク）では渡さない。
  onOpen?: (existing: E) => void
}) {
  const { asked } = ask
  return (
    // 自分の開け閉めは、「ほかの確かめ」に数えない。
    <ConfirmGroupContext.Provider value={null}>
      <ConfirmBox
        key={ask.round}
        open={asked !== null}
        className={ASK_AGAIN_CLASS}
        question={
          asked === null
            ? ''
            : asked.more
              ? `${subject(asked.existing)}は、ほかにも、少し前に作ったものがあります。さらに 1 つ作りますか？`
              : `${subject(asked.existing)}は、少し前に作っています。もう 1 つ作りますか？`
        }
        leadAction={
          onOpen === undefined ? undefined : { label: '作ったほうを開く', onAct: () => asked !== null && onOpen(asked.existing) }
        }
        actLabel="もう 1 つ作る"
        busyLabel="作っています…"
        // 元に戻せない操作ではないので、赤は使わない。目立つ色は 1 つだけ。
        actKind={onOpen === undefined ? 'primary' : 'secondary'}
        busy={busy}
        onAct={() => asked !== null && onMore(asked.existing)}
        onClose={() => ask.close(false)}
        returnFocus={() => mainRef.current}
        onMoveFocusLost={() => mainRef.current?.focus()}
      />
    </ConfirmGroupContext.Provider>
  )
}
