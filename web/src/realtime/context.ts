import { createContext, useContext } from 'react'
import type { RealtimeEvent, RealtimeStatus } from './connection.ts'

export type RealtimeListener = (event: RealtimeEvent) => void

export type RealtimeContextValue = {
  // 線の状態。reconnecting の間、画面の上に帯を出す。
  status: RealtimeStatus
  // 知らせを受け取る。返る関数を呼ぶと、受け取るのをやめる。
  subscribe: (listener: RealtimeListener) => () => void
}

// RealtimeProvider の外で使ったときの値。線はなく、知らせは 1 つも届かない
// （部品を 1 つだけ出すテストなどで、そのまま動くように）。
const NO_REALTIME: RealtimeContextValue = {
  status: 'connecting',
  subscribe: () => () => {},
}

export const RealtimeContext = createContext<RealtimeContextValue>(NO_REALTIME)

// つなぎっぱなしの線の状態と、知らせを使う。
export function useRealtime(): RealtimeContextValue {
  return useContext(RealtimeContext)
}
