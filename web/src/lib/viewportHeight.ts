// スマホのキーボードが出ても、入力欄と「送信」が隠れないようにする（画面設計書 4.7）。
// Android の Chrome は、index.html の viewport の interactive-widget=resizes-content で、画面の高さがキーボードを除いた高さになる。
// iPhone の Safari はその設定を使わず、キーボードが画面の上に重なる。そこで、今見えている高さ（visualViewport）を測り、
// CSS の --app-height に入れる（#root の高さに使う）。測れないブラウザでは何もしない（CSS は 100% のまま）。
export function installViewportHeight(): () => void {
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null
  if (viewport == null) {
    return () => {}
  }
  const root = document.documentElement
  const update = () => {
    // 指で拡大している間は、見えている高さ（CSS の px）が倍率の分だけ小さくなる。倍率を掛けて戻し、
    // キーボードで減った分だけが高さに効くようにする（拡大しただけで画面の作りが縮まないように）。
    root.style.setProperty('--app-height', `${Math.round(viewport.height * viewport.scale)}px`)
  }
  update()
  viewport.addEventListener('resize', update)
  return () => {
    viewport.removeEventListener('resize', update)
    root.style.removeProperty('--app-height')
  }
}
