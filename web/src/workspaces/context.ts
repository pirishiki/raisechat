import { createContext, useContext } from 'react'
import type { Workspace } from '../api/workspaces.ts'

// 入っているワークスペースの一覧の状態。
// loading: サーバーに聞いているところ / ready: 読めた / error: 読めなかった
// 「読めなかった」と「0 個」は分ける（読めなかっただけの人を、「ワークスペースを作る」画面に送らないため）。
export type WorkspacesState =
  | { status: 'loading' }
  | { status: 'ready'; workspaces: Workspace[] }
  // userChanged は、サーバーが「ログインしている人が変わっている」と断ったとき true（C-11）。出す文を変える。
  | { status: 'error'; userChanged?: boolean }

export type WorkspacesContextValue = {
  state: WorkspacesState
  // 聞き直す。聞いている間は「読みこんでいます」の状態になる。「もう一度試す」で使う。
  reload: () => void
  // 画面はそのままで、うしろで聞き直す。失敗しても、前に読めた一覧は消さない。
  refresh: () => void
  // 作ったワークスペースを、一覧に足す（読みこみ直しを待たずに、印を出すため）。
  // 足せたら true。この一覧がもう片づけられていた（別の人の画面に切りかわった）ときは、何もせず false。
  add: (workspace: Workspace) => boolean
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
