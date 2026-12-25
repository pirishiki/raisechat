import { createContext, useContext } from 'react'
import type { Location } from 'react-router'

// ルーターが今持っている場所（画面の描き直しを待たない）。
// 場所が変わってから画面を描き直すまでには、短い間がある。その間に届いた返事が、描いた時の場所（useLocation）をもとに場所を
// 書きかえると、押された「戻る」を取り消してしまうので、書きかえる前にこれで見る（Q-668）。渡すのは AppRouter.tsx。
export const LiveLocationContext = createContext<(() => Location) | null>(null)

export function useLiveLocation(): () => Location {
  const read = useContext(LiveLocationContext)
  if (read === null) {
    throw new Error('AppRouter の中で使ってください')
  }
  return read
}
