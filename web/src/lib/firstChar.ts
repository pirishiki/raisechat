// 名前の最初の 1 文字を返す（ワークスペースの印に使う）。
// 見た目の 1 文字で切る。絵文字は、いくつかの部品がつながって 1 文字になっているものがある
// （家族の絵文字・旗・肌の色つきなど）。部品の途中で切ると、別の絵文字やこわれた文字になる。
export function firstChar(text: string): string {
  if (typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    for (const { segment } of segmenter.segment(text)) {
      return segment
    }
    return ''
  }
  // 古いブラウザ：見た目の 1 文字では切れないが、少なくとも文字の半分（サロゲートの片方）では切らない。
  return Array.from(text)[0] ?? ''
}
