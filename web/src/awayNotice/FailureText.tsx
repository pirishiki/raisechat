import { useId, type MouseEvent } from 'react'
import { AWAY_EARLIER_DONE, withPeriod } from './context.ts'
import type { Notice } from './store.ts'

// 失敗の文（か、失敗でない知らせ）1 つと、その「閉じる」。枠と、画面の中の並び（FailureList）が、同じ形で使う（T8・Q-825）。
// すばやい 2 回押しは、アプリの入口の見張り（lib/repeatPress.ts）が止めるので、ここでは止めない。
export function FailureText({
  notice,
  inFrame = false,
  waiting = '',
  onInside,
  onClose,
}: {
  notice: Notice
  // 枠の中か。枠では、文の前に「どこの」を付ける（Z8）。
  inFrame?: boolean
  // 「閉じる」を受けない間の、見た目の class（枠だけ。useNoticeGuard.ts）。
  waiting?: string
  // 「閉じる」にフォーカスが入った。
  onInside: (notice: Notice) => void
  onClose: (event: MouseEvent) => void
}) {
  // 失敗ごとに別の id（鍵には空白が入ることがあるので、id には使わない）。
  const textId = `${useId()}-${notice.op.start}`
  return (
    <div className={`${notice.info ? 'info-box' : 'alert-box'} away-notice${waiting}`} onFocus={() => onInside(notice)}>
      {/* key に頼みの番号：頼み直してまた失敗したら、新しい要素にする（使い回すと、読み上げる道具が読まないことがある。T7）。
          data-failure は、使う側が新しい文を見つけるための印（枠の文には付けない）。 */}
      <p key={notice.op.start} id={textId} role="alert" data-failure={inFrame ? undefined : notice.op.key}>
        {inFrame && notice.place}
        {notice.head}
        {notice.earlierDone ? withPeriod(notice.reason) : notice.reason}
        {notice.tail}
        {notice.earlierDone && AWAY_EARLIER_DONE}
      </p>
      <button type="button" className="secondary" aria-describedby={textId} onClick={onClose}>
        閉じる
      </button>
    </div>
  )
}
