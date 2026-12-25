import { useLocation, useNavigate } from 'react-router'
import { cameFromList } from '../lib/narrow.ts'
import { usePlaceLeft, useStepBack } from '../lib/stepBack.ts'
import { useOncePerPlace } from '../lib/useOncePerPlace.ts'
import { countLabel } from '../unread/context.ts'

// スマホの幅の、会話の画面・検索の結果の画面・見つからない会話の「←」（画面設計書 4.1・4.2）。
// 「一覧から来た」の印がある場所では履歴を 1 つ戻り（ブラウザの「戻る」と同じ動き）、
// ない場所（通知・札・URL を直接開いた、など）では、今の場所を一覧の画面に置き換える。
// badgeCount は、このワークスペースのほかの会話の「DM の未読＋メンション」の数（0・未読を読めていないときは null か 0）。
export function BackToList({ workspaceId, badgeCount }: { workspaceId: number; badgeCount: number | null }) {
  const location = useLocation()
  const navigate = useNavigate()
  const left = usePlaceLeft()
  const stepBack = useStepBack()
  // 続けて 2 回押したとき、履歴を 2 つ戻ってアプリの外へ出ないように、2 回目は何もしない（U-01）。
  const once = useOncePerPlace()

  const count = badgeCount ?? 0
  const label =
    count >= 100 ? '一覧へ戻る（DM の未読とメンション 99 件以上）' : count > 0 ? `一覧へ戻る（DM の未読とメンション ${count} 件）` : '一覧へ戻る'

  return (
    <button
      type="button"
      className="back-button"
      // 同じ部品の印（Q-296）。置き場が見出しの中と「←」だけの行で違い、形が変わると作り直されるので、
      // フォーカスがあったまま消えたら、外側（WorkspacePage）が、新しく出た同じ印のボタンへ移す。
      data-twin="back"
      aria-label={label}
      onClick={() => {
        // もうほかの 1 件へ移っている（この画面は描き直しの前）・止めた移動を戻している途中。重ねて動かさない。
        if (left() || !once.claim()) {
          return
        }
        const toList = () => void navigate(`/w/${workspaceId}`, { replace: true })
        if (cameFromList(location.state)) {
          stepBack(toList)
        } else {
          toList()
        }
      }}
    >
      <span aria-hidden="true">←</span>
      {count > 0 && (
        <span className="unread-count" aria-hidden="true">
          {countLabel(count)}
        </span>
      )}
    </button>
  )
}
