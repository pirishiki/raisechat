import { useEffect, useRef } from 'react'
import { RELEASE_WAIT_MS } from './outsidePress.ts'

// 「…」のメニュー（行の操作＝messages/RowMenu.tsx・会話の見出し＝pages/ChannelMenu.tsx）の、開いている間の共通の守り
// （画面設計書 4.10）。外の押し・スクロールは透明な幕が受ける。画面の大きさが変わったら付け直す。
// 呼ぶ側は、幕（Menu.Backdrop）に backdrop を渡し、箱と幕のクラスを .row-menu・.row-menu-back にする。

// 開いてすぐの押し（「…」を続けて押した 2 回目）では閉じない（U-05 ②）。付け直した直後の項目の押しも、同じ長さだけ受けない。
export const MENU_ARM_MS = 500

export function useMenuShield<T extends { at: number; dots: HTMLElement }>({
  open,
  opened,
  close,
  replace,
}: {
  open: boolean
  // 開いた時刻と「…」のボタン。
  opened: T | null
  close: () => void
  // 「…」の今の場所へ付け直す（部品がひとりでに追う時は渡さない）。
  replace?: () => void
}) {
  const closeRef = useRef(close)
  const replaceRef = useRef(replace)
  useEffect(() => {
    closeRef.current = close
    replaceRef.current = replace
  })
  // 画面の大きさが変わった（回した・キーボードが出た・引っこんだ）時だけは、「…」の今の場所へ付け直す。
  // 前の場所のままだと、メニューが画面の外へ出る。一覧も見ている所を合わせ直すので、それが済んだ次の描画で測る。
  // 動いた時刻を覚え、そのあと 0.5 秒は項目の押しを受けない：打っている途中に「…」を押すと、キーボードが引っこんで
  // メニューが動くので、ねらった物と別の項目が指の下に来る。
  const movedAtRef = useRef(-MENU_ARM_MS)
  useEffect(() => {
    if (!open) {
      return
    }
    let frame = 0
    const onResize = () => {
      movedAtRef.current = Date.now()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          movedAtRef.current = Date.now()
          replaceRef.current?.()
        })
      })
    }
    window.addEventListener('resize', onResize)
    // iPhone のキーボードは画面の上に重なり、見えている高さだけが変わる（lib/viewportHeight.ts）。
    window.visualViewport?.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.visualViewport?.removeEventListener('resize', onResize)
      cancelAnimationFrame(frame)
    }
  }, [open])
  // 読み上げの道具は、幕を通らずに後ろの物を押せる。その時は、押した物を動かしたうえで、メニューを閉じる
  // （もう一方の列の「…」を押した時に、メニューが 2 つ残らないように）。指・ペン・マウスの押しは幕が受けるので、
  // 幕より後ろの物に「押した」が届いたら、道具かキーが押したもの（道具ごとの合図の形のちがいには頼らない）。
  // 項目と幕をまたいで押して離した時も、両方をふくむ箱に届いて、ここで閉じる（何も選ばない）。
  useEffect(() => {
    if (!open) {
      return
    }
    const onClick = (e: MouseEvent) => {
      const target = e.target
      if (!(target instanceof Element) || target.closest('.row-menu, .row-menu-back') !== null) {
        return
      }
      // 開いた「…」と、それをふくむ物：開いた押しの続き（押した所と離した所がちがうと、両方をふくむ物に届く）。
      if (opened === null || target.contains(opened.dots) || opened.dots.contains(target)) {
        return
      }
      closeRef.current()
    }
    // 外を押して閉じる処理ではない：指・ペン・マウスの外の押しは幕が受ける。ここは、読み上げの道具・キーの「押した」だけ。
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [open, opened])
  const justOpened = () => opened !== null && Date.now() - opened.at < MENU_ARM_MS
  // 幕への押し。閉じるのは押し終わりで、次の 3 つのどれか：「押した」（click）が来た・スクロールになった（pointercancel）・
  // 離して 0.5 秒たっても click が来ない（右クリック・長く押した）。続けて次を押したら、待つのをやめて、次の押しに任せる
  // （押している途中で幕が消えると、離した時の click が下の物に当たる）。2 本目の指は数えない。
  // 幕の上で押し始めたものだけを数える：マウスでは「…」を押した瞬間に幕が出て、その押しの「離した」が幕に届く。
  // early＝開いてすぐに押し始めたもの。続けて押した 2 回目とみなして、閉じない。
  const pressRef = useRef<'early' | 'late' | null>(null)
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(releaseTimerRef.current), [open])
  const endPress = () => {
    clearTimeout(releaseTimerRef.current)
    const early = pressRef.current === 'early' || justOpened()
    pressRef.current = null
    if (!early) {
      closeRef.current()
    }
  }
  return {
    justOpened,
    // 付け直した直後か。
    justMoved: () => Date.now() - movedAtRef.current < MENU_ARM_MS,
    // 開き直した時に、前の押しを忘れる。
    forgetPress: () => {
      pressRef.current = null
    },
    backdrop: {
      onPointerDown: (e: { isPrimary: boolean }) => {
        if (e.isPrimary) {
          clearTimeout(releaseTimerRef.current)
          pressRef.current = justOpened() ? 'early' : 'late'
        }
      },
      onPointerUp: (e: { isPrimary: boolean }) => {
        if (e.isPrimary && pressRef.current !== null) {
          clearTimeout(releaseTimerRef.current)
          releaseTimerRef.current = setTimeout(endPress, RELEASE_WAIT_MS)
        }
      },
      onPointerCancel: (e: { isPrimary: boolean }) => {
        if (e.isPrimary && pressRef.current !== null) {
          endPress()
        }
      },
      // フォーカスを、どこにもない所へ落とさない。
      onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
      // 離し終わってから閉じる。下の物には何も届かない。
      onClick: endPress,
    },
  }
}
