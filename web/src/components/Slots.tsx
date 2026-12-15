import type { ReactNode } from 'react'

// 中の部品を、並びの位置ではなく決まった名前（key）で見分ける入れ物（要件定義書 Q-296）。
// 画面の形（読み込み中・会話・確かめの途中・検索など）ごとに並べる部品が違うと、位置がずれた部品を React が作り直し、
// 打ちかけの文字・フォーカス・返事を待つ途中が消える。中の部品にはどれも key を付ける（rules.test.ts が確かめる）。
// 形が変わっても同じ key・同じ型なら、React はそのまま使い続ける。
export function Slots({ children }: { children: ReactNode }) {
  return children
}
