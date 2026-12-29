import { useEffect, useRef, useState, type RefObject } from 'react'

// 「会話が見つからない」と断られたあとの、聞き直しの決まり（L-194・Q-830・Q-835）。
//
// 断られただけでは、抜けた・外されたのか、抜けてすぐ入り直したのかが分からない。決めるのは外側の一覧：
//   - 断られたら、一覧の読み直しを 1 回頼む。一覧から会話が消えていたら、外側がこの列ごと片づける
//   - 新しい一覧が出ても、この列がまだあったら（まだ開ける会話）、1 回だけ聞き直す
//   - 聞き直しも断られたら、一覧の読み直しは頼まない。次に新しい一覧が出た時（知らせ・つなぎ直し・窓に戻った）に、また 1 回聞く
//     （聞いている間にもう新しい一覧が出ていたら、すぐ聞く。その間に入り直したのかもしれないため）
// 聞き直しは一覧 1 つにつき 1 回なので、断りが続いても自分からは回り続けず、戻れないまま残りもしない。
//
// listStamp：外側の一覧が読めた回数。staleRef：一覧の読み直しを頼む。askRef：聞き直す（同期で読み始める）。
export type AskAfterList = {
  // 会話が見つからないと断られた。もう一覧を待っている間は、何もしない（一覧を何度も頼まない）。
  refused: () => void
  // 断られなかった・新しく読み始めた。待ちをやめ、次に断られたら、また一覧の読み直しから始める。
  settle: () => void
}

export function useAskAfterList(
  listStamp: number,
  staleRef: RefObject<() => void>,
  askRef: RefObject<() => void>,
): AskAfterList {
  const stampRef = useRef(listStamp)
  // この一覧より新しいものが出たら聞く。null は、待っていない。
  const waitRef = useRef<number | null>(null)
  // 今の聞き直しを始めた時に見た一覧。null は、一覧を見て始めた聞き直しではない。
  const askedRef = useRef<number | null>(null)
  // 断られた時に、もう新しい一覧が出ていた。描いたあとに下の効果を動かして、聞き直す。
  const [again, setAgain] = useState(0)
  useEffect(() => {
    stampRef.current = listStamp
    if (waitRef.current !== null && listStamp > waitRef.current) {
      waitRef.current = null
      askRef.current()
      // 聞き始める所（列の読み込み直しなど）が settle を呼ぶので、印はそのあとで付ける。
      askedRef.current = listStamp
    }
  }, [listStamp, again, askRef])
  // 開いた時の読み込みの効果が頼るので、ずっと同じ物を返す（替わると、一覧を丸ごと読み直してしまう）。1 回だけ作る。
  const [ask] = useState<AskAfterList>(() => ({
    refused: () => {
      if (waitRef.current !== null) {
        return
      }
      const asked = askedRef.current
      askedRef.current = null
      waitRef.current = asked ?? stampRef.current
      if (asked === null) {
        staleRef.current()
      } else if (stampRef.current > asked) {
        setAgain((n) => n + 1)
      }
    },
    settle: () => {
      waitRef.current = null
      askedRef.current = null
    },
  }))
  return ask
}
