import { useCallback, useLayoutEffect, useRef } from 'react'

// 画面ごと移って重なり（札・絵文字の部品・画像を大きく見る幕など）が閉じたあと、フォーカスの行き場がなくなったら、
// 使う側の行き先へ移す（U-05 ④・Q-335）。
//
// 同じ列が残ったまま移ったとき（スレッドを開いた URL から「戻る」など）は、移った先の画面がフォーカスを置かないので、
// 重なりの中にあったフォーカスが body に落ちる。別の会話へ移ったときは、列ごと作り直されるので、この部品も消えて何もしない。
//
// 使い方：const arm = useFocusRescue(rescue)。閉じる直前に arm() を呼び、閉じる書き直しをする。
// 書き直しの直後（useLayoutEffect）に、フォーカスがどこにもないときだけ rescue を呼ぶ（移った先が置いていたら取り上げない）。
// setTimeout などで「あとで」移さない（すき間にフォーカスがどこにもなくなる。rules.test.ts が見る）。
// arm(false) は、印を取り消す（消えたと思った部品が、付け直しただけだったとき）。
export function useFocusRescue(rescue: () => void): (on?: boolean) => void {
  const armedRef = useRef(false)
  const rescueRef = useRef(rescue)
  useLayoutEffect(() => {
    rescueRef.current = rescue
  })
  // 書き直しのたびに見る（閉じる書き直しの直後に、印が立っていれば確かめる）。
  useLayoutEffect(() => {
    if (!armedRef.current) {
      return
    }
    armedRef.current = false
    const active = document.activeElement
    if (active === null || active === document.body || !active.isConnected) {
      rescueRef.current()
    }
  })
  return useCallback((on = true) => {
    armedRef.current = on
  }, [])
}
