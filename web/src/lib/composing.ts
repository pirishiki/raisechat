// そのキーが、日本語などの変換の途中のものか（変換を決める Enter・変換をやめる Esc・候補を選ぶ矢印）。
// 変換の途中のキーを画面の操作（送る・保存・閉じる）に使うと、書いている文が途中で送られる・消える。
// isComposing が付かないブラウザのために、変換中を表す古い番号（229）も見る。どの部品も、これを使う（見方をそろえる）。
export function isComposingKey(event: { keyCode: number; nativeEvent: { isComposing: boolean } }): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}
