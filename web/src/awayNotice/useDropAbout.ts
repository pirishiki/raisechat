import { useCallback, useContext } from 'react'
import { AwayNoticeContext } from './context.ts'

// その物のことを言っている枠の知らせを消す関数（作ったリンクを無効にした、など。tell の about と同じ文字列を渡す。store.ts の dropAbout）。
// どの頼みで出したかは問わない：画面を離れて戻ったあとでは、知らせを出した頼みの控えを、画面はもう持っていないため。
export function useDropAbout(): (about: string) => void {
  const store = useContext(AwayNoticeContext)
  return useCallback((about) => store?.dropAbout(about), [store])
}
