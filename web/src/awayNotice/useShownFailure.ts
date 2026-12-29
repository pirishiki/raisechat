import { useSyncExternalStore } from 'react'
import { insideOf, useAwayNotices, withEarlierDone, type Failure } from './context.ts'

const watchNothing = () => () => undefined

// 画面の中の赤い文を、いまどう出すか（L-184）。出さないときは null。
// 成功が届いたときに state を消す処理は持たない。「どの頼みの失敗か」と、届いた成功から、描くたびに決める。
// 人が替わると成功の覚えは空になるが、赤い文を持つ部品も一緒に作り直されるので、消えていた文がまた出ることはない。
// だから、成功と失敗のどちらが先に届いても、同じ答えになる。答えが変わったときだけ、使っている部品を描き直す。
export function useShownFailure(failure: Failure | null): string | null {
  const away = useAwayNotices()
  const inside = failure === null ? null : insideOf(failure)
  const op = inside?.op ?? null
  const verdict = useSyncExternalStore(op === null || away === null ? watchNothing : away.watch, () =>
    op === null || away === null ? 'plain' : away.verdictOf(op),
  )
  if (inside === null || verdict === 'settled') {
    return null
  }
  return verdict === 'earlierDone' ? withEarlierDone(inside.text) : inside.text
}
