// 検索の結果から移った先を、目立たせておく長さ（F-19「出し方」）。
// 部品だけを export しているファイル（MessagePane.tsx）から部品でないものを export すると、作りながら画面を直す仕組み
// （Fast Refresh）が効かなくなるので、ここに分けている。テストも、この数から境目を作る（画面設計書 5 の T2）。
export const JUMP_HIGHLIGHT_MS = 3000
