import { useCallback, useEffect, useRef, useState } from 'react'

// 開いてから 0.5 秒たったか（画面の動きの決まり U-05 ②・Q-316）。
// 開くボタンを続けて 2 回押すと、2 回目の押しが、開いたばかりの確かめの「元に戻せないボタン」に当たることがある。
// そこで、開いてから 0.5 秒未満の押しは受けない（0.5 秒ちょうどは受ける）。
// その間、ボタンは薄くして押せない見た目にする（Q-330。黙って受けない、はしない）。
//
// 測るのは setTimeout（開いた＝この部品が画面に出た時から）。PC の時計を変えても、ずれない。
// 「開いた」ごとに数え直すため、使う側は、確かめを開くたびに部品を作り直す（閉じたら画面から消す）。
//
// 返すもの：
//   armed：見た目用（薄くするか）。画面の書き直しで変わる。
//   isArmed()：押した瞬間に読む用。0.5 秒になった瞬間から true（書き直しを待たない）。
//     見た目用だけで決めると、0.5 秒ちょうどから書き直しまでのすき間の押しを、黙って受けなくなる。
export const ARM_MS = 500

// 待つ長さ。ふだんは 0.5 秒。テストだけが setArmMsForTest で変える（Q-331 ⑤）：
// テストでは、ふだん 0（開いてすぐ押せる）にし、0.5 秒を確かめるテストだけ本物の 0.5 秒に戻す。
let armMs = ARM_MS

export function setArmMsForTest(ms: number): void {
  // テストの外（本番の画面）では効かない。うっかり呼ばれても、0.5 秒は変わらない（Claude のレビューの指摘）。
  // 本番の組み立てでは MODE が 'production' に置き換わり、この関数は何もしない形になる。
  if (import.meta.env.MODE !== 'test') {
    return
  }
  armMs = ms
}

// いまの待つ長さ（部品ごとでなく、出来事ごとに待つ所が使う。@ の候補）。
export function armWaitMs(): number {
  return armMs
}

export function useArmed(): { armed: boolean; isArmed: () => boolean } {
  // 待つ長さが 0 なら、はじめから押せる（タイマーの 1 回り分も待たない）。
  const [startMs] = useState(() => armMs)
  const [armed, setArmed] = useState(startMs === 0)
  const armedRef = useRef(startMs === 0)
  useEffect(() => {
    if (startMs === 0) {
      return
    }
    const timer = setTimeout(() => {
      armedRef.current = true
      setArmed(true)
    }, startMs)
    return () => clearTimeout(timer)
  }, [startMs])
  const isArmed = useCallback(() => armedRef.current, [])
  return { armed, isArmed }
}
