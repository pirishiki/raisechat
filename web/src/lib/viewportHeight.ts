// スマホのキーボードが出ても、入力欄と「送信」が隠れないようにする（画面設計書 4.7）。
// Android の Chrome は、index.html の viewport の interactive-widget=resizes-content で、画面の高さがキーボードを除いた高さになる。
// iPhone の Safari はその設定を使わず、キーボードが画面の上に重なる。そこで、今見えている高さ（visualViewport）を測り、
// CSS の --app-height に入れる（#root の高さに使う）。測れないブラウザでは何もしない（CSS は 100% のまま）。

// 今見えている範囲の上と下（画面の上からの px）。--app-height と、絵文字を選ぶ部品の置き場所が、同じ値を使う。
// 指で拡大している間は、見えている高さ（CSS の px）が倍率の分だけ小さくなる。倍率を掛けて戻し、
// キーボードで減った分だけが効くようにする（拡大しただけで画面の作りが縮まないように）。
// 拡大している間の offsetTop は、見ている場所を動かしただけなので使わない。
export function visibleArea(): { top: number; bottom: number } {
  const viewport = window.visualViewport
  if (viewport == null) {
    return { top: 0, bottom: window.innerHeight }
  }
  const top = viewport.scale === 1 ? viewport.offsetTop : 0
  return { top, bottom: top + Math.round(viewport.height * viewport.scale) }
}

export function installViewportHeight(): () => void {
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null
  if (viewport == null) {
    return () => {}
  }
  const root = document.documentElement
  const update = () => {
    const { top, bottom } = visibleArea()
    root.style.setProperty('--app-height', `${bottom - top}px`)
  }
  update()
  viewport.addEventListener('resize', update)
  return () => {
    viewport.removeEventListener('resize', update)
    root.style.removeProperty('--app-height')
  }
}
