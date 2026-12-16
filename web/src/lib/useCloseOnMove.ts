import { useEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'

// 画面ごと移った（戻る・進む・通知・切り替え）ら、重なり（確かめ・窓）を閉じる（画面の動きの決まり U-05 ④・Q-315）。
// 移っても部品が画面に残る作り（会話の見出し・一覧の下のログアウト・窓）では、閉じないと、
// 移った先の画面の上に、前の画面の確かめ・窓が残ってしまう。
//
// 「移った」は、場所の札（location.key）が変わり、その移り方が履歴を足す（PUSH）か、戻る・進む（POP）のとき。
// URL の置き換え（REPLACE）は数えない。アプリの中の置き換えは、どれも人が移ったのではなく、アプリが場所を整えるもの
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
