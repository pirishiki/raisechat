import { useEffect, useRef } from 'react'
import { focusScreenTop } from './screenTop.ts'

// 窓・絵文字の部品を閉じたとき、開いた所のある列が隠れていたら（スレッドを開いたまま幅を狭めた）、
// フォーカスを、今出ている画面の見出しへ移す（画面設計書 4.12・Q-604・Q-605）。
//
// 閉じたあとの戻し先（開いたボタン・次のメッセージなど）は、使う側がそれぞれ決めている。隠れた列の中の物へは、
// ブラウザは focus() しても動かないので、そのままだとフォーカスがどこにもなくなる。戻し先ごとに「隠れていたら」を
// 書くと書きもれるので、閉じたあとに 1 か所で見る。列が見えているときは何もしない（今までの戻し先のまま）。
//
// この片づけ（useEffect の後片づけ）は、部品が画面から消え、使う側の戻し（useLayoutEffect）が済んだあとに動く。
//
// openedIn：開いた所（列の中の要素）。開いたときに 1 回だけ呼ぶ。閉じるまでに、開いた行ごと消えることがあるので
// （ほかの人がメッセージを消した）、外側の要素も全部覚えておき、まだ画面にあるいちばん内側のもので、列が隠れているかを見る。
// 画面ごと片づけられた（ログアウト・別のページへ移った）ときは、残るのが画面の外枠だけで、隠れていないので、何もしない
// （次の画面が行き先を決める）。
export function useOpenerHiddenRescue(openedIn: () => Element | null): void {
  const openedInRef = useRef(openedIn)
  useEffect(() => {
    const chain: Element[] = []
    for (let el = openedInRef.current(); el !== null; el = el.parentElement) {
      chain.push(el)
    }
    return () => {
      const place = chain.find((el) => el.isConnected)
      if (place === undefined || place.closest('[hidden]') === null) {
        return
      }
      const active = document.activeElement
      if (active === null || active === document.body || active.closest('[hidden]') !== null) {
        focusScreenTop()
      }
    }
  }, [])
}
