import { useCallback, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'

// 「押した時と同じ場所に、まだいるか」の札（画面の動きの決まり U-02・4.6）。
//
// 返事を待つ間に、通知などで別の会話へ移っても、部品（会話の見出しなど）は画面に残ることがある。
// useAliveRef（部品がまだ画面にあるか）だけでは、それに気づけない。そのまま返事で画面を移すと、
// 人が自分で移った先から、勝手に連れ戻されてしまう。
//
// 使い方：送る前に const stillHere = take() で札を取り、返事のあとに stillHere() が true のときだけ、
// 画面を移す・フォーカスを動かす。false なら、サーバーで済んだことは一覧などの表示にだけ出す（U-02）。
//
// 「移った」の数え方は useCloseOnMove と同じ：場所の札（location.key）が変わり、移り方が PUSH か POP のとき。
// URL の置き換え（REPLACE）は、アプリが場所を整えるもの（幅が変わったときなど）なので数えない。
export function usePlaceTicket(): () => () => boolean {
  const location = useLocation()
  const navigationType = useNavigationType()
  // 最後に見た札と、移った回数。
  const seenRef = useRef({ key: location.key, moves: 0 })
  // 部品が画面から消えたら、どの札も外れる。
  const aliveRef = useRef(false)
  // 数え直すのは、画面を書き換えるのと同じ瞬間（useLayoutEffect）。遅れると、移ったあとのすき間に届いた返事が通ってしまう。
  useLayoutEffect(() => {
    const seen = seenRef.current
    if (location.key === seen.key) {
      return
    }
    seenRef.current = { key: location.key, moves: navigationType === 'REPLACE' ? seen.moves : seen.moves + 1 }
  }, [location.key, navigationType])
  useLayoutEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  return useCallback(() => {
    const taken = seenRef.current.moves
    return () => aliveRef.current && seenRef.current.moves === taken
  }, [])
}
