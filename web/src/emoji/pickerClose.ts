import { isPointerClick } from '../lib/pointerClick.ts'

// これより長く押していたら、長押しと見る（ブラウザーの長押しと同じくらいの長さ）。
const LONG_PRESS_MS = 500

// 絵文字を選ぶ部品を閉じた理由（画面設計書の「絵文字を選ぶ部品」）。呼ぶ側は、理由でフォーカスの行き先を決める。
//   esc     … Esc を押した（開いたボタン・入力欄へ戻す）
//   outside … 部品の外を押した（押した場所がフォーカスを取らなかったときだけ戻す）
//   blur    … Tab などで、部品でも開いたボタンでもない物にフォーカスが入った（移った先をそのまま使う）
//   move    … 画面ごと移った（戻る・進む・通知・切り替え。U-05 ④）。移った先のフォーカスを取り上げないので、戻さない
export type PickerCloseReason = 'esc' | 'outside' | 'blur' | 'move'

// 部品の外を押して閉じたとき（reason が 'outside'）に呼ぶ。押す操作が終わったあとで、フォーカスがどこにもない
// （押した場所がフォーカスを取らなかった）ときだけ、refocus で（画面を動かさずに）戻す。
// 押した瞬間（pointerdown）に戻すと、そのあとのマウスの押し下げ（mousedown）がフォーカスを外して body に落とすため、
// 操作の終わりを待つ。順番は、マウスでは pointerdown → mousedown → pointerup → click、
// 指では pointerdown → pointerup → mousedown → click なので、
// マウスは pointerup のあと、指は click のあとに見る（指で pointerup のあとに戻すと、入力欄なら画面のキーボードが一瞬出る）。
// 指を動かして離した（click が来ない）ときは、離して 1 秒後に見る。画面のスクロール・引きずりになった（pointercancel）ときは、
// 指を離した（touchend）・引きずり終わった（dragend）あとに見る。見ないと、フォーカスがどこにもないまま残る（Q-542）。
// マウスで、引きずりでないのに pointercancel が来るのは、入口の見張り（lib/repeatPress.ts）が押しを途中で捨てて、離した時に送ったもの。
// 押しはもう終わっていて、離した合図も届かないので、そこで見る。
// 終わりに気づけなかった（ウィンドウの外で離した、など）ときは、次に押したときに見張りをやめる。
// refocus は、戻す処理（開いたボタンが消えていたときの行き先も、呼ぶ側が決める）。
// byGesture は、指（ペン）のスクロール・なぞり・長押しだったとき true。文を打つ欄へ戻すと画面のキーボードが出て一覧を隠すので、
// 呼ぶ側は、欄ではなく開いたボタンへ戻す（Q-608）。
export function refocusAfterOutsidePress(refocus: (byGesture: boolean) => void): void {
  const startedAt = performance.now()
  const pointerType = (window.event as PointerEvent | null | undefined)?.pointerType
  let byGesture = false
  let dragging = false
  // 押す操作が終わったあとに見る。押した場所がフォーカスを取っていれば（入力欄・ボタン）、何もしない。
  const check = () => {
    const active = document.activeElement
    if (active === null || active === document.body) {
      refocus(byGesture)
    }
  }
  // 押した相手と、その外側の要素。スクロールの途中で画面から消えると、指を離した合図（touchend）・引きずり終わった合図（dragend。
  // 引きずったリンクに届く）は、消えた要素の中だけに届き、document には来ない。
  const pressed = (window.event?.composedPath() ?? []).filter((el) => el instanceof Element)
  const endings = ['touchend', 'touchcancel', 'dragend'] as const
  let watching = true
  const stop = () => {
    watching = false
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('pointercancel', onCancel, true)
    document.removeEventListener('pointerdown', onNextPress, true)
    document.removeEventListener('dragstart', onDragStart, true)
    endings.forEach((type) => {
      document.removeEventListener(type, onEnd, true)
      pressed.forEach((el) => el.removeEventListener(type, onEnd, true))
    })
  }
  function onPointerUp(e: PointerEvent) {
    const mouse = e.pointerType === 'mouse'
    if (mouse) {
      window.setTimeout(check, 0)
    } else if (performance.now() - startedAt >= LONG_PRESS_MS) {
      // 長押し（ブラウザによっては、離したあとに click も来る）。
      byGesture = true
    }
    // 離したあと、click は すぐ来る（指でも 1 秒はかからない）。来なければ（動かして離した）、そこで見て、やめる。
    window.setTimeout(() => {
      if (watching) {
        stop()
        if (!mouse) {
          byGesture = true
          check()
        }
      }
    }, 1000)
  }
  // スクロール・引きずりになった。このあと pointerup・click は来ないので、指・マウスを離すのを待つ。
  function onCancel(e: PointerEvent) {
    if (e.pointerType === 'mouse' && !dragging) {
      onEnd()
      return
    }
    byGesture = e.pointerType !== 'mouse'
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('click', onClick, true)
    for (const type of endings) {
      // 外を押して閉じる処理ではない：もう閉じたあとで、指・マウスを離すのを待つだけ
      document.addEventListener(type, onEnd, true)
      pressed.forEach((el) => el.addEventListener(type, onEnd, true))
    }
  }
  function onEnd() {
    stop()
    window.setTimeout(check, 0)
  }
  // 引きずり始めた（pointercancel より先に来る）。終わりは、ここから聞く：Safari では、pointercancel（lib/dragPointer.ts が補う）が
  // dragend を配っている途中に来るので、それから聞き始めると、もう届かない。
  function onDragStart() {
    dragging = true
    // 外を押して閉じる処理ではない：もう閉じたあとで、引きずり終わるのを待つだけ
    document.addEventListener('dragend', onEnd, true)
    pressed.forEach((el) => el.addEventListener('dragend', onEnd, true))
  }
  // 次に押した（同じ操作の 2 本目の指は数えない）。前の押しの見張りは終わり。
  // ただし、指を置いたままマウスで押した時（種類がちがう）は、今度の押しもフォーカスを外すことがあるので、見張りを今度の押しへ移す。
  function onNextPress(e: PointerEvent) {
    if (e.isPrimary !== false) {
      stop()
      if (pointerType !== undefined && e.pointerType !== pointerType) {
        refocusAfterOutsidePress(refocus)
      }
    }
  }
  // 読み上げの道具・キーの Enter の click（lib/pointerClick.ts）は、この押しの終わりではない。
  function onClick(e: MouseEvent) {
    if (!isPointerClick(e)) {
      return
    }
    stop()
    window.setTimeout(check, 0)
  }
  // 外を押して閉じる処理ではない：閉じたあと、押す操作の終わりを待ってフォーカスを戻すだけ（閉じるのは共通の部品 lib/outsidePress.ts）
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('pointercancel', onCancel, true)
  document.addEventListener('dragstart', onDragStart, true)
  // 今の押し（pointerdown）を配り終えてから足す（今の押しを「次の押し」と数えない）。
  window.setTimeout(() => {
    if (watching) {
      // 外を押して閉じる処理ではない：前の押しの見張りをやめるだけ
      document.addEventListener('pointerdown', onNextPress, true)
    }
  }, 0)
}
