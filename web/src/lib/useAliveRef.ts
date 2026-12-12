import { useLayoutEffect, useRef, type RefObject } from 'react'

// この部品が、まだ画面にあるか（true の間だけ、届いた返事で画面を動かしてよい）。
//
// 人が変わる・ページが変わると、部品は片づけられる。そのあとに届いた前の人の返事で、新しい人の画面を
// 移したり、前の人のものを足したりしないために、返事の側でこの印を見る。
//
// 印を外すのは useLayoutEffect の後片づけ（画面を書き換えるのと同じ瞬間に動く）。
// useEffect の後片づけは、画面を書き換えたあと少し遅れて動くので、そこで外すと
// 「画面はもう新しい人なのに、前の部品はまだ生きている」すき間ができ、そこに返事が届くと
// 新しい人の画面が前の人の場所へ移ってしまう（12-13 に、テストがまれに落ちて見つかった）。
export function useAliveRef(): RefObject<boolean> {
  const aliveRef = useRef(false)
  useLayoutEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  return aliveRef
}
