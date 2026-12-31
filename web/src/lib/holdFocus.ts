// 開いたボタンを押しても、フォーカスをそのボタンに置いたままにする（画面設計書の「絵文字を選ぶ部品」と 4.3。L-221）。
// Safari は、ボタンを押してもフォーカスをボタンに置かず、外側の見出しなどへ移す。すると、出ている窓や一覧は「外へ出た」と見て閉じ、
// 続く click が開き直すので、もう一度押しても閉じない。Esc も、ボタンに届かない。
// そこで、ボタンの mousedown でブラウザーの動きを止め、自分で置く。右・中のボタンは、メニューなどの動きを変えないように止めない。
export function holdFocus(e: Pick<MouseEvent, 'button' | 'preventDefault'>, button: HTMLElement): void {
  if (e.button !== 0) {
    return
  }
  e.preventDefault()
  // focusVisible: false は、押しただけなのにキーボード用の枠が出るのを止める。
  const options: FocusOptions & { focusVisible?: boolean } = { preventScroll: true, focusVisible: false }
  button.focus(options)
}
