import { useCallback, useEffect, useRef } from 'react'
import { ARM_MS } from './useArmed.ts'

// ファイルを選ぶ OS の窓を開く（画面の動きの決まり U-05 ②・Q-316）。
// 「ファイルを添付」などを続けて 2 回押すと、窓が 2 回開こうとする（2 つ目が出る・1 つ目が閉じる、はブラウザによる）。
// そこで、窓が開いている間の 2 回目は何もしない。
//
// 窓が閉じたことは、次のどれかで知る（どれか 1 つでも来たら、また押せる）：
//   ・change：ファイルを選んだ
//   ・cancel：選ばずに閉じた（古いブラウザは出さない）
//   ・ページにフォーカスが戻った（window の focus）・タブが見える状態に戻った
//   ・開いてから 0.5 秒たったあとに、ページのどこかが押された・キーが押された
//     （窓が開いている間は、ページは押せない。cancel も focus も来ないブラウザで、ボタンが二度と押せなくならないための逃げ道）。
//     0.5 秒より前の押しは、2 回押しの 2 回目なので、逃げ道に数えない。
//
// 使い方：input の ref に inputRef を渡し（input があとから画面に出ても合図を付けられるように、関数の ref にしてある）、
// ボタンの押しで open() を呼ぶ。input の onChange では、いつもどおりファイルを受け取る。
export function useFilePicker() {
  const inputElRef = useRef<HTMLInputElement | null>(null)
  // 窓を開いた時刻（performance.now()）。閉じていれば null。
  const openedAtRef = useRef<number | null>(null)

  const reset = useCallback(() => {
    openedAtRef.current = null
  }, [])

  // input が画面に出た・消えたときに呼ばれる。選んだ・やめたの合図を、その input に付け外しする。
  const inputRef = useCallback(
    (input: HTMLInputElement | null) => {
      inputElRef.current?.removeEventListener('change', reset)
      inputElRef.current?.removeEventListener('cancel', reset)
      inputElRef.current = input
      input?.addEventListener('change', reset)
      input?.addEventListener('cancel', reset)
    },
    [reset],
  )

  // ページの側の合図（input があってもなくても同じ）。
  useEffect(() => {
    // ページの押し・キー：開いてから 0.5 秒たったあとのものだけ、窓が閉じた印にする。
    const onPageAction = () => {
      const at = openedAtRef.current
      if (at !== null && performance.now() - at >= ARM_MS) {
        reset()
      }
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        reset()
      }
    }
    window.addEventListener('focus', reset)
    document.addEventListener('visibilitychange', onVisible)
    // 押しの受け手より先に聞く（capture）。押した先のボタンが open() を呼ぶ前に、閉じた印を付けておく。
    // 外を押して閉じる処理ではない：ファイルを選ぶ窓（ブラウザのもの）が閉じたかを知るだけ
    document.addEventListener('pointerdown', onPageAction, true)
    document.addEventListener('keydown', onPageAction, true)
    return () => {
      window.removeEventListener('focus', reset)
      document.removeEventListener('visibilitychange', onVisible)
      document.removeEventListener('pointerdown', onPageAction, true)
      document.removeEventListener('keydown', onPageAction, true)
    }
  }, [reset])

  const open = useCallback(() => {
    if (openedAtRef.current !== null) {
      // 窓を開いている間の 2 回目は、何もしない。
      return
    }
    openedAtRef.current = performance.now()
    inputElRef.current?.click()
  }, [])

  return { inputRef, open }
}
