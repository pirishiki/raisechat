import { useContext } from 'react'
import { useLeftoversClosed } from '../lib/leftDrafts.ts'
import { useChannelDraft } from '../lib/newChannelDraft.ts'
import { WorkspacesContext } from '../workspaces/context.ts'

// 「チャンネルを作る」の失敗の文の続き。文に書き込まず、描く時に、今の様子から決める（docs/matrix-failure-list.md の T18）。
//   - 「作る」の書きかけがもうない → 付けない（残っていない物を、残っていると言わない）
//   - 左の一覧で「入っているが、オーナーでない」と分かる → 付けない（作る画面を開けない）
//   - 本人が、退出の画面・書きかけの知らせで「閉じる」を押して隠した → 付けない（隠した物を、案内の文が呼び戻さない）
// 退出させられた・やめた時は、設定の場所を開くと書きかけがそこに出るので、付ける（Q-346 の 1）。
// ワークスペースが見つからない（not_found）時は、呼ぶ側が、この部品ごと渡さない（Q-345 の 1）。
export function ChannelInputTail({ userId, workspaceId }: { userId: number; workspaceId: number }) {
  const { name, description } = useChannelDraft(userId, workspaceId)
  const closed = useLeftoversClosed(userId, workspaceId)
  const list = useContext(WorkspacesContext)?.state
  const here = list?.status === 'ready' ? list.workspaces.find((w) => w.id === workspaceId) : undefined
  if ((name.trim() === '' && description.trim() === '') || closed || here?.isOwner === false) {
    return null
  }
  return <> 入力は、作る画面を開くと残っています。</>
}
