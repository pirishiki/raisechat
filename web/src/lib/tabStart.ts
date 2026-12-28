// Firefox で、文を押したあとの Tab がページの先頭へ飛ぶのを防ぐ。入口の 1 か所で直す（L-171）。
//
// 見出し・知らせの文・メッセージの行などは、アプリからだけフォーカスを移せる印（tabindex="-1"）を付けている。
// その中の文をマウスで押すと、フォーカスと一緒に、押した所に文字の選択の位置が残る。Firefox は次の Tab をその位置から探し、
// その物の中に、進む向きの押せるものがもうないと、ページの先頭へ飛ばす（Chrome・Safari は次のものへ進む）。
// その時だけ、Tab が動く直前に選択を外すと、Firefox も、フォーカスのある所から次へ進む。
// 進む向きに押せるものが残っていれば、外さない（外すと、Firefox が押した所を忘れ、窓の最初のボタンなどへ戻ってしまう）。

// Tab で止まれるか。隠れている・押せないものは、ブラウザーも飛ばすので数えない。
// inert は見なくてよい：付くのは窓が開いている間の窓の外だけで（U-05 ⑥）、その時フォーカスは窓の中にある。
const canStop = (el: Element) =>
  el instanceof HTMLElement &&
  el.tabIndex >= 0 &&
  !el.matches(':disabled') &&
  // checkVisibility がない環境（テストの jsdom・古いブラウザー）では、見えていることにする。
  (typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true }))

const onKeyDown = (e: KeyboardEvent) => {
  // Ctrl+Tab（タブの切り替え）などでは、選んだ文字を残す。
  if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey) {
    return
  }
  const active = document.activeElement
  const selection = window.getSelection()
  if (
    !(active instanceof HTMLElement) ||
    active === document.body ||
    active.tabIndex >= 0 ||
    selection === null ||
    selection.rangeCount === 0 ||
    !active.contains(selection.getRangeAt(0).startContainer)
  ) {
    return
  }
  // Firefox は、選択の始まりから探す。なぞって選んだ時も、始まりだけで比べる。
  const start = selection.getRangeAt(0).cloneRange()
  start.collapse(true)
  const ahead = Array.from(active.querySelectorAll('*')).some((el) => {
    const side = start.comparePoint(el, 0)
    return (e.shiftKey ? side < 0 : side > 0) && canStop(el)
  })
  if (!ahead) {
    selection.removeAllRanges()
  }
}

// 2 回呼んでも、同じ関数なので 1 つしか付かない。
export function installTabStart(): void {
  window.addEventListener('keydown', onKeyDown, true)
}

export function removeTabStartForTest(): void {
  window.removeEventListener('keydown', onKeyDown, true)
}
