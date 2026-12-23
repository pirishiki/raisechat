import { useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react'

// フォーカスのあった欄が、押していないのに画面から消えたとき、フォーカスを fallback へ移す
// （消えたままだと、フォーカスが行き場をなくし、キーボードと読み上げの人が、今の場所を見失う）。
// 返した onFocus・onBlur を、消えることのある欄か、その入れ物に付ける。
//
// 見分け方：React が部品を消すときは onBlur が起きない。だから「中にフォーカスがあった覚えが残っているのに、
// 今はどこにもない」なら、欄ごと消えた。
export function useFocusWhenGone(fallback: RefObject<HTMLElement | null>) {
  const insideRef = useRef(false)
  useLayoutEffect(() => {
    if (insideRef.current && (document.activeElement === null || document.activeElement === document.body)) {
      insideRef.current = false
      fallback.current?.focus()
    }
  })
  return {
    onFocus: () => {
      insideRef.current = true
    },
    onBlur: (event: FocusEvent) => {
      // 別の窓・タブへ移っただけのときも onBlur が起きるが、このページの中のフォーカスの場所（activeElement）は変わらない。
      // そのときは、まだ中にあると数える（戻ってきたときに、欄が消えていたら困るため）。
      insideRef.current =
        event.currentTarget.contains(event.relatedTarget) || document.activeElement === event.target
    },
  }
}
