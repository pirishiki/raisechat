import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType } from 'react-router'

// 画面ごと移った（戻る・進む・通知・切り替え）ら、重なり（確かめ・窓）を閉じる（画面の動きの決まり U-05 ④・Q-315）。
// 移っても部品が画面に残る作り（会話の見出し・一覧の下のログアウト・窓）では、閉じないと、
// 移った先の画面の上に、前の画面の確かめ・窓が残ってしまう。
//
// 「移った」は、場所の札（location.key）が変わり、その移り方が履歴を足す（PUSH）か、戻る・進む（POP）のとき。
// URL の置き換え（REPLACE）は数えない。アプリの中の置き換えは、「ログイン」と「新規登録」の行き来（Q-675。画面ごと替わる）の
// ほかは、人が移ったのではなく、アプリが場所を整えるもの
// （幅が変わったとき＝一覧の画面を広げると最後の会話へ置き換わる〔4.6〕・消えたチャンネルから全員のチャンネルへ・
// 検索の条件・途中へ移る印）で、それで閉じると「幅が変わっても残す（U-05 ③・Q-319）」などに反するため。
// スマホの幅の「←」の置き換えは、会話の画面ごと片づけられるので、その画面の確かめ・窓はそこで消える。
// 重なり（確かめ・窓）は、この部品で閉じる（機械の検査 rules.test.ts が、窓の部品で使っているかを見る）。
export function useCloseOnMove(onMove: () => void): void {
  const location = useLocation()
  const navigationType = useNavigationType()
  // 最後に見た札。
  const seenKeyRef = useRef(location.key)
  // 呼ぶたびに作り直される関数を渡されても、最新のものを呼ぶ（効果を作り直さないように）。
  const onMoveRef = useRef(onMove)
  useEffect(() => {
    onMoveRef.current = onMove
  })
  useEffect(() => {
    if (location.key === seenKeyRef.current) {
      return
    }
    seenKeyRef.current = location.key
    if (navigationType === 'REPLACE') {
      // アプリが場所を整えただけ。移っていない。
      return
    }
    onMoveRef.current()
  }, [location.key, navigationType])
}

// 開いてから、画面ごと移ったか（移った先を描くのと同じ描き直しで true になる）。
// 後ろを暗くした窓の inert（lib/useInertOutside.ts）が使う。上の useCloseOnMove が使う側へ「閉じて」と言うのは、
// 移った先を描いたあとなので、それまで inert が残ると、移った先の画面が自分のフォーカスを置けない
// （スレッドを開いたときの返信の入力欄など。inert の中への focus() は効かない）。そこで、inert は移った先を描くのと同時に外す。
// 窓そのものは、すぐあとに閉じる（それまではフォーカスを持っていて、移った先が置かなければ、閉じたあとの決まり〔Q-335〕で移す）。
export function useMovedAway(): boolean {
  const location = useLocation()
  const navigationType = useNavigationType()
  const [seenKey, setSeenKey] = useState(location.key)
  const [moved, setMoved] = useState(false)
  if (location.key !== seenKey) {
    setSeenKey(location.key)
    // 置き換え（REPLACE）は、移ったに数えない（上と同じ）。
    if (navigationType !== 'REPLACE') {
      setMoved(true)
    }
  }
  return moved
}
