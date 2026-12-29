import { useShownFailure } from './useShownFailure.ts'
import type { Failure } from './context.ts'

// 画面の中の赤い文（L-184）。失敗がない・もう当てはまらないときは、何も描かない。
export function FailureText({ failure, className }: { failure: Failure | null; className: string }) {
  const text = useShownFailure(failure)
  return text === null ? null : (
    <p role="alert" className={className}>
      {text}
    </p>
  )
}
