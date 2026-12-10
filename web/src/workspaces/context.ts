import { createContext, useContext } from 'react'
import type { WorkspaceListItem } from '../api/workspaces.ts'
import type { LoadFailure } from '../lib/messages.ts'

// 入っているワークスペースの一覧の状態。
// loading: サーバーに聞いているところ / ready: 読めた / error: 読めなかった
// 「読めなかった」と「0 個」は分ける（読めなかっただけの人を、「ワークスペースを作る」画面に送らないため）。
export type WorkspacesState =
  | { status: 'loading' }
  // loadId は、この一覧を読んだ読み込みの番号（読み込みを始めるたびに 1 増える）。
  // 「ある操作のあとに始めた読み込みの答えか」を見分けるのに使う（refresh の返す番号と比べる）。
  | { status: 'ready'; workspaces: WorkspaceListItem[]; loadId: number }
  // failure は、読めなかった理由（届かない・人が変わっている・ログインが切れている）。出す文を変える。
  | { status: 'error'; failure?: LoadFailure }

export type WorkspacesContextValue = {
  state: WorkspacesState
  // 聞き直す。聞いている間は「読み込んでいます」の状態になる。「もう一度試す」で使う。
  reload: () => void
  // 画面はそのままで、後ろで聞き直す。失敗しても、前に読めた一覧は消さない。
  // 返すのは、この読み込みの番号（state の loadId がこれ以上になったら、この呼び出しのあとに始めた読み込みの答え）。
  refresh: () => number
  // 作ったワークスペースを、一覧に足す（読み込み直しを待たずに、印を出すため）。
  // 足せたら true。この一覧がもう片づけられていた（別の人の画面に切り替わった）ときは、何もせず false。
  add: (workspace: WorkspaceListItem) => boolean
}

export const WorkspacesContext = createContext<WorkspacesContextValue | null>(null)

// ワークスペースの一覧を使う。WorkspacesProvider の中でだけ使える。
export function useWorkspaces(): WorkspacesContextValue {
  const value = useContext(WorkspacesContext)
  if (value === null) {
    throw new Error('useWorkspaces は WorkspacesProvider の中で使ってください')
  }
  return value
}
