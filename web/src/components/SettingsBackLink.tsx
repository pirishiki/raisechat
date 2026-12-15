import type { ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { cameFromWorkspace } from '../lib/fromWorkspace.ts'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'

// ワークスペースの設定（S-07）の「戻る」（要件定義書 Q-300。スマホの幅の「←」と同じ決まり。画面設計書 4.2）。
// ワークスペースの画面から来たときは、履歴を 1 つ戻る（ブラウザの「戻る」と同じ。履歴を増やさない）。
// ほかから来たとき（URL を直接開いた・自分の設定の画面から来た）は、今の場所をワークスペースの画面に置き換える。
// 続けて 2 回押しても、動くのは 1 回だけ（U-01。共通の部品 useOncePerPlace）。
// リンクの形のまま（新しいタブで開く・リンクを写す、もできる）。行き先の href はワークスペースの画面。
export function SettingsBackLink({ workspaceId, children }: { workspaceId: number; children: ReactNode }) {
  const location = useLocation()
  const navigate = useNavigate()
  const once = useOncePerPlace()
  return (
    <Link
      to={`/w/${workspaceId}`}
      onClick={(event) => {
        // 新しいタブで開く押し方（Ctrl・中ボタンなど）は、ブラウザに任せる（この画面は移らないので、覚えない）。
        if (!isPlainLeftClick(event)) {
          return
        }
        event.preventDefault()
        if (!once.claim()) {
          return
        }
        if (cameFromWorkspace(location.state)) {
          void navigate(-1)
        } else {
          void navigate(`/w/${workspaceId}`, { replace: true })
        }
      }}
    >
      {children}
    </Link>
  )
}
