import type { ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { cameFromWorkspace } from '../lib/fromWorkspace.ts'
import { usePlaceLeft, useStepBack } from '../lib/stepBack.ts'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'

// ワークスペースの画面から来たかで動きを変える「戻る」（要件定義書 Q-300・Q-304。U-01。スマホの幅の「←」と同じ決まり。画面設計書 4.2）。
// ワークスペースの画面から来たとき（場所に fromWorkspace の印がある）は、履歴を 1 つ戻る（ブラウザの「戻る」と同じ。履歴を増やさない）。
// ほかから来たとき（URL を直接開いた・自分の設定の画面から来た・ログインのあと）は、今の場所を行き先に置き換える。
// 続けて 2 回押しても、動くのは 1 回だけ（U-01。共通の部品 useOncePerPlace）。
// リンクの形のまま（新しいタブで開く・リンクを写す、もできる）。行き先の href は to。
// canStepBack：1 つ戻ってよいかの見分け方（自分の設定の「戻る」は、印ではなく、アプリの中に 1 つ前があるかで見る）。
// onLeft：もう移っている・止めた移動を戻している途中に押した時に呼ぶ（自分の設定で、確かめを出し直すため）。
export function FromWorkspaceBackLink({
  to,
  children,
  canStepBack = cameFromWorkspace,
  onLeft,
}: {
  to: string
  children: ReactNode
  canStepBack?: (state: unknown) => boolean
  onLeft?: () => void
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const left = usePlaceLeft()
  const stepBack = useStepBack()
  const once = useOncePerPlace()
  return (
    <Link
      to={to}
      onClick={(event) => {
        // 新しいタブで開く押し方（Ctrl・中ボタンなど）は、ブラウザに任せる（この画面は移らないので、覚えない）。
        if (!isPlainLeftClick(event)) {
          return
        }
        event.preventDefault()
        // もうほかの 1 件へ移っている（この画面は描き直しの前）・止めた移動を戻している途中。重ねて動かさない。
        if (left()) {
          onLeft?.()
          return
        }
        if (!once.claim()) {
          return
        }
        const replace = () => void navigate(to, { replace: true })
        if (canStepBack(location.state)) {
          stepBack(replace)
        } else {
          replace()
        }
      }}
    >
      {children}
    </Link>
  )
}

// ワークスペースの設定（S-07）の「戻る」。行き先はワークスペースの画面。
export function SettingsBackLink({ workspaceId, children }: { workspaceId: number; children: ReactNode }) {
  return <FromWorkspaceBackLink to={`/w/${workspaceId}`}>{children}</FromWorkspaceBackLink>
}
