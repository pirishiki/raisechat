import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { ConfirmCloseReason } from '../components/ConfirmBox.tsx'
import type { ConfirmGroup } from './confirmGroup.ts'

// 「もう 1 つ作りますか？」の状態（L-105・Q-695）。ワークスペースと招待リンクの「作る」が使う。
// 決まりの本体は、機能定義書の U-05。ここは、いつ出す・閉じる・フォーカスをどこへ移すか、だけを持つ。
// 送る・合言葉・離れたあとの知らせは、使う側が持つ。

// 確かめの枠の印（フォーカスが中にあるかを見る）。
export const ASK_AGAIN_CLASS = 'ask-again'

// 出している確かめ。more は、「もう 1 つ作る」がまた断られて、聞き直しているか。
// text は、確かめを出せないとき・すぐ閉じたときに、代わりに出す文。
export type Asked<E> = { existing: E; more: boolean; text: string }

export type AskAgain<E> = {
  asked: Asked<E> | null
  // 出すたびに 1 増える。枠の key に使い、聞き直すたびに枠を作り直す（0.5 秒を数え直し、フォーカスも問いの文へ移る）。
  round: number
  // 「作る」の結果の文。ほかの操作の知らせとは別に持つ（あとから来た別の知らせで、消えないように）。
  notice: string
  error: string | null
  fail: (text: string) => void
  // 前に作ったものが返った、などの知らせ。
  tell: (text: string) => void
  // 送る前に呼ぶ。more は、「もう 1 つ作る」で送るか。
  begin: (more: boolean) => void
  // 「前に作っている」と断られた。確かめを出すか、出せないときは文だけを出す。
  refused: (existing: E, more: boolean, text: string) => void
  // 閉じる。focusMain なら、フォーカスが確かめの中にあった・どこにもないとき、「作る」へ移す。
  close: (focusMain: boolean) => void
  // 「やめる」・Esc など、確かめの枠の側で閉じた。
  closedByBox: (reason: ConfirmCloseReason, early: boolean) => void
  clearResult: () => void
}

function isNowhere(el: Element | null): boolean {
  return el === null || el === document.body
}

export function useAskAgain<E>(
  group: ConfirmGroup | null,
  mainRef: RefObject<HTMLElement | null>,
  nameRef?: RefObject<HTMLElement | null>,
): AskAgain<E> {
  const [asked, setAsked] = useState<Asked<E> | null>(null)
  const [round, setRound] = useState(0)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState<string | null>(null)
  // 返事が届いた時に読むための、今の値の控え（返事を待つ関数の中の asked は、押した時のままなので）。
  const askedRef = useRef(false)
  // 送る時に、フォーカスがあった所。
  const pressedRef = useRef<Element | null>(null)
  // 閉じた書き直しのあとに、「作る」へフォーカスを移すか。
  const focusMainRef = useRef(false)

  const put = useCallback((next: Asked<E> | null) => {
    askedRef.current = next !== null
    setAsked(next)
  }, [])

  // ほかの確かめが開いたら、返事を待つ間でも閉じる（送った分は進む）。フォーカスは、開いたほうのまま。
  useLayoutEffect(() => group?.watch(() => put(null)), [group, put])

  // 確かめの間は「作る」を隠しているので、閉じて「作る」が戻った書き直しの直後に移す。
  useLayoutEffect(() => {
    if (focusMainRef.current && mainRef.current !== null) {
      focusMainRef.current = false
      if (isNowhere(document.activeElement)) {
        mainRef.current.focus()
      }
    }
  })

  const clearResult = useCallback(() => {
    setNotice('')
    setError(null)
  }, [])

  const close = useCallback(
    (focusMain: boolean) => {
      if (!askedRef.current) {
        return
      }
      const active = document.activeElement
      focusMainRef.current = focusMain && (isNowhere(active) || active?.closest(`.${ASK_AGAIN_CLASS}`) != null)
      put(null)
    },
    [put],
  )

  // 「作る」をすばやく 2 回押すと、2 回目が、ボタンのあった所に出た「やめる」に当たることがある（返事が速く、知らせの文が消えて
  // 場所がずれたときなど）。確かめが一瞬で消えると、何が起きたか分からないので、出て 0.5 秒より前の「やめる」では、断りの文を残す。
  function closedByBox(reason: ConfirmCloseReason, early: boolean) {
    const text = asked?.text
    close(false)
    if (reason === 'cancel' && early && text !== undefined) {
      setNotice(text)
    }
  }

  function begin(more: boolean) {
    pressedRef.current = document.activeElement
    clearResult()
    if (!more) {
      put(null)
      group?.closeIdle()
    }
  }

  function refused(existing: E, more: boolean, text: string) {
    // 待つ間に、人がほかの欄・ボタンへ移っていたら、打っている字やフォーカスを取り上げない。
    // どこにもないときは、移っていない（Safari は、ボタンを押してもフォーカスが移らない）。
    const active = document.activeElement
    const stayed =
      isNowhere(active) ||
      active === pressedRef.current ||
      active === mainRef.current ||
      active === (nameRef?.current ?? null) ||
      active?.closest(`.${ASK_AGAIN_CLASS}`) != null
    if (stayed && group?.anyOpen() !== true) {
      put({ existing, more, text })
      setRound((n) => n + 1)
      return
    }
    put(null)
    setNotice(text)
  }

  return { asked, round, notice, error, fail: setError, tell: setNotice, begin, refused, close, closedByBox, clearResult }
}
