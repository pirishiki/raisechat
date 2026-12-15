import { useCallback, useEffect, useMemo, useRef, type MouseEvent } from 'react'
import { useLocation } from 'react-router'

// 「その場所で 1 回だけ」の見張り（画面の動きの決まり U-01「続けて 2 回押しても動くのは 1 回だけ」・Q-300）。
// 移るボタン・リンクを続けて 2 回押すと、1 回目の移り先へ向かっている途中に 2 回目が来て、
// 履歴を 2 つ戻る（アプリの外へ出る）・2 つ積む（「戻る」で同じ画面に戻る）ことがある。
// そこで、押した場所の札（location.key）を覚え、同じ札のまま来た 2 回目は何もしない。
// 場所が変わったら忘れる（進む・戻るで同じ場所に戻ってきたら、また押せる）。
//
// claim()：今の場所で、まだ押していなければ true を返して覚える。もう押していれば false（何もしない）。
// release()：移るのが取りやめになった（確かめで「残る」を押した、など）とき、覚えを消して、また押せるようにする。
//
// 2 回押しの見張りは、この部品だけで書く（機械の検査 rules.test.ts の Q-300 が、ほかの場所に書いていないかを見る）。
export function useOncePerPlace() {
  const location = useLocation()
  const claimedRef = useRef<string | null>(null)
  useEffect(() => {
    claimedRef.current = null
  }, [location.key])
  const claim = useCallback(() => {
    if (claimedRef.current === location.key) {
      return false
    }
    claimedRef.current = location.key
    return true
  }, [location.key])
  const release = useCallback(() => {
    claimedRef.current = null
  }, [])
  // 場所が変わらない間は同じ入れ物を返す（使う側の useCallback が、描くたびに作り直されないように）。
  return useMemo(() => ({ claim, release }), [claim, release])
}

// ふつうの左クリック（新しいタブ・新しいウィンドウで開く押し方ではない）か。
// Ctrl・⌘・Shift・Alt を押しながら・中ボタンで押したリンクは、ブラウザが別のタブなどで開き、この画面は移らない。
// そのときに「押した」と覚えると、この画面で次に押したときに黙って何もしなくなるので、覚えない。
export function isPlainLeftClick(event: MouseEvent<HTMLElement>) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}
