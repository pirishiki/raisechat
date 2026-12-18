// 絵文字を選ぶ部品を閉じた理由（画面設計書の「絵文字を選ぶ部品」）。呼ぶ側は、理由でフォーカスの行き先を決める。
//   esc     … Esc を押した（開いたボタン・入力欄へ戻す）
//   outside … 部品の外を押した（押した場所がフォーカスを取らなかったときだけ戻す）
//   blur    … Tab などでフォーカスが部品の外へ出た（移った先をそのまま使う）
//   move    … 画面ごと移った（戻る・進む・通知・切り替え。U-05 ④）。移った先のフォーカスを取り上げないので、戻さない
export type PickerCloseReason = 'esc' | 'outside' | 'blur' | 'move'

// 部品の外を押して閉じたとき（reason が 'outside'）に呼ぶ。押す操作が終わったあとで、フォーカスがどこにもない
// （押した場所がフォーカスを取らなかった）ときだけ、refocus で（画面を動かさずに）戻す。
// 押した瞬間（pointerdown）に戻すと、そのあとのマウスの押し下げ（mousedown）がフォーカスを外して body に落とすため、
// 操作の終わりを待つ。順番は、マウスでは pointerdown → mousedown → pointerup → click、
// 指では pointerdown → pointerup → mousedown → click なので、
// マウスは pointerup のあと、指は click のあとに見る（指で pointerup のあとに戻すと、入力欄なら画面のキーボードが一瞬出る）。
// 動かして離した（click が来ない）・画面のスクロールになった（pointercancel）ときは、見張りをやめる。
// refocus は、戻す処理（開いたボタンが消えていたときの行き先も、呼ぶ側が決める）。
export function refocusAfterOutsidePress(refocus: () => void): void {
  // 押す操作が終わったあとに見る。押した場所がフォーカスを取っていれば（入力欄・ボタン）、何もしない。
  const check = () => {
    const active = document.activeElement
    if (active === null || active === document.body) {
      refocus()
    }
  }
  const stop = () => {
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('pointercancel', stop, true)
  }
  function onPointerUp(e: PointerEvent) {
    if (e.pointerType === 'mouse') {
      window.setTimeout(check, 0)
    }
    // 離したあと、click は すぐ来る（指でも 1 秒はかからない）。来なければ（動かして離した）やめる。
    window.setTimeout(stop, 1000)
  }
  function onClick() {
    stop()
    window.setTimeout(check, 0)
  }
  // 外を押して閉じる処理ではない：閉じたあと、押す操作の終わりを待ってフォーカスを戻すだけ（閉じるのは共通の部品 lib/outsidePress.ts）
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('click', onClick, true)
  document.addEventListener('pointercancel', stop, true)
  // 離したことに気づけなかった（ウィンドウの外で離した）ときも、残り続けないように、10 秒でやめる。
  window.setTimeout(stop, 10000)
}
