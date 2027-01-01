import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { focusScreenTop } from '../lib/screenTop.ts'

// 重ねた知らせの枠と、フォーカスの見張り（画面設計書 4.8。L-203 の K14・Q-1054・Q-1072）。
//   - フォーカスのある物が枠に隠れた・アプリが枠の下の物へフォーカスを移した：枠のいちばん新しい「閉じる」へ移し、もとの物を覚える。
//   - その「閉じる」がなくなった（閉じた・文が自分で消えた）：もとの物が見えていれば戻す。まだ隠れていれば、次の「閉じる」へ。
//   - 人が自分でほかへ動いた：もとの物を忘れる（あとで横から取り上げない）。
//   - 文字を打つ欄からは移さない。人が Tab で枠の下へ入った時も移さない（移すと、そこから先へ進めなくなる）。

// 文字を打つ欄か。
const isTyping = (el: Element) =>
  el.matches('textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=file], [type=range], [type=color]), [contenteditable=""], [contenteditable=true]')

// 人がフォーカスを動かすキー。
const MOVE_KEYS = /^(Tab|F6|Arrow.*|Home|End|PageUp|PageDown)$/

// 見えている部分の四角。送る箱の外へ出て切れている分は除く（もともと見えていない物を「枠に隠れた」と数えないため）。
function visibleBox(el: Element) {
  const own = el.getBoundingClientRect()
  const box = { top: own.top, bottom: own.bottom, left: own.left, right: own.right }
  for (let p = el.parentElement; p !== null && p !== document.body; p = p.parentElement) {
    if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowY)) {
      const r = p.getBoundingClientRect()
      box.top = Math.max(box.top, r.top)
      box.bottom = Math.min(box.bottom, r.bottom)
      box.left = Math.max(box.left, r.left)
      box.right = Math.min(box.right, r.right)
    }
  }
  return box
}

// el の、見えている部分の真ん中が、枠の下にあるか（半分以上隠れたら「隠れた」とみなす）。
export function isUnderFrame(el: Element, frame: HTMLElement | null): boolean {
  if (frame === null || frame.contains(el) || frame.closest('[inert]') !== null) {
    return false
  }
  const box = visibleBox(el)
  const cover = frame.getBoundingClientRect()
  const x = (box.left + box.right) / 2
  const y = (box.top + box.bottom) / 2
  if (box.bottom <= box.top || box.right <= box.left || y < cover.top || y > cover.bottom || x < cover.left || x > cover.right) {
    return false
  }
  if (typeof document.elementFromPoint !== 'function') {
    return true
  }
  // メニュー・絵文字の部品など、枠より上に重なる物の中なら、隠れていない。その点のいちばん手前の物で見分ける。
  // 出て 0.5 秒の枠は押しを通す形（pointer-events: none）なので、調べる間だけ外す（描く前に戻すので、見た目も押しも変わらない）。
  const before = frame.style.pointerEvents
  frame.style.pointerEvents = 'auto'
  const front = document.elementFromPoint(x, y)
  frame.style.pointerEvents = before
  return front !== null && frame.contains(front)
}

export function useFrameFocus(
  frameRef: RefObject<HTMLElement | null>,
  shown: boolean,
  // いちばん新しい知らせの「閉じる」へ移した時に呼ぶ（続けて押したキーを受けないようにする）。
  onMoved: () => void,
) {
  // もとの物（戻り先）。
  const backRef = useRef<HTMLElement | null>(null)
  // 前に見た時、フォーカスのある物が枠の下だったか。「隠れた」その時だけ移すため。
  const underRef = useRef(false)
  // この部品が自分でフォーカスを動かしている間。
  const movingRef = useRef(false)
  const onMovedRef = useRef(onMoved)
  // 下の見張り（描いた直後に動く）より先に、今の中身に合わせておく。
  useLayoutEffect(() => {
    onMovedRef.current = onMoved
  })

  const focusSelf = (el: HTMLElement, options?: FocusOptions) => {
    movingRef.current = true
    el.focus(options)
    movingRef.current = false
    return document.activeElement === el
  }
  const toNewestClose = (from: HTMLElement): boolean => {
    const close = [...(frameRef.current?.querySelectorAll<HTMLElement>('.away-notice > button') ?? [])].at(-1)
    if (close === undefined || !focusSelf(close)) {
      return false
    }
    backRef.current = from
    underRef.current = false
    onMovedRef.current()
    return true
  }
  const toNewestCloseRef = useRef(toNewestClose)
  useLayoutEffect(() => {
    toNewestCloseRef.current = toNewestClose
  })

  useEffect(() => {
    if (!shown) {
      return
    }
    // 人が自分で動かしているところか：フォーカスを動かすキー（Tab・矢印など）かマウスを、押してから離すまで。
    // ほかのキーは、押した結果としてアプリが動かす（Enter・Space でボタンを押した、Esc で閉じた、など）。
    // 印は、時間ではなく終わりの合図で捨てる：合図とフォーカスの移動の間が空くブラウザーがあるため。
    // 離した合図が届かない時（押したまま、ほかの窓へ移った・物を引きずった）は、blur と dragend で捨てる。
    let byHuman = false
    const onKeyDown = (e: KeyboardEvent) => void (byHuman = MOVE_KEYS.test(e.key))
    const onMouseDown = () => void (byHuman = true)
    const onEnd = () => void (byHuman = false)
    const onFocusIn = (e: FocusEvent) => {
      const to = e.target
      // 枠の中で次の「閉じる」へ移っただけなら、もとの物は覚えたままにする（全部閉じたら戻れるように）。
      if (movingRef.current || !(to instanceof HTMLElement) || frameRef.current?.contains(to) === true) {
        return
      }
      backRef.current = null
      underRef.current = isUnderFrame(to, frameRef.current)
      if (underRef.current && !byHuman && !isTyping(to)) {
        toNewestCloseRef.current(to)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onEnd, true)
    // 外を押して閉じる処理ではない：人が押して動かしたフォーカスかを見分けるだけ（閉じる部品はない）
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onEnd, true)
    window.addEventListener('dragend', onEnd, true)
    window.addEventListener('blur', onEnd)
    // 外を押して閉じる処理ではない：アプリが枠の下へ移したフォーカスを、枠の「閉じる」へ移すだけ
    document.addEventListener('focusin', onFocusIn)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onEnd, true)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onEnd, true)
      window.removeEventListener('dragend', onEnd, true)
      window.removeEventListener('blur', onEnd)
      document.removeEventListener('focusin', onFocusIn)
    }
  }, [shown, frameRef])

  return {
    // 枠が出た・動いた：フォーカスのある物が隠れたら移す。added：新しい知らせが足された。
    check: (added: boolean) => {
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || active === document.body || frameRef.current?.contains(active) === true || isTyping(active)) {
        underRef.current = false
        return
      }
      const under = isUnderFrame(active, frameRef.current)
      if (!(under && (added || !underRef.current) && toNewestClose(active))) {
        underRef.current = under
      }
    },
    // フォーカスのあった「閉じる」がなくなった。画面は送らない（読んでいる所を動かさない）。
    onLost: () => {
      const back = backRef.current
      backRef.current = null
      if (back !== null && back.isConnected && back.closest('[hidden], [inert]') === null) {
        if (isUnderFrame(back, frameRef.current) ? toNewestClose(back) : focusSelf(back, { preventScroll: true })) {
          return
        }
      }
      // 見出しも枠の下なら、上の見張り（focusin）が、次の「閉じる」へ移す。
      focusScreenTop(true)
    },
  }
}
