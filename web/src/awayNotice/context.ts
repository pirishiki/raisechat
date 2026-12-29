import { createContext, useContext } from 'react'

// 離れたあとの知らせの枠（画面設計書 4.8「離れたあとの知らせの枠」。U-02・Q-338〜Q-343）。
// 返事を待つ間に画面ごと移ったあとに届いた失敗を、黙って捨てずに、どの画面にも 1 つある枠に出す。

// info は、失敗ではない知らせ（赤い枠にしない。「前に作ったものです」。Q-601）。
export type AwayNotice = { key: string; text: string; info?: boolean }

// 枠へ知らせを出しうる操作 1 回分。
export type AwayOp = {
  // 部品が作られたときの、枠の番号。
  generation: number
  // 何の・どれの（同じものの 2 回目は、並びを変えずに文だけ差しかえる。Q-342）。
  key: string
  // 始めた順。
  start: number
  // 同じ鍵で、頼む中身が変わる操作だけが使う（リアクションの付ける・外す）。
  want: string
}

export type AwayNoticeValue = {
  notices: AwayNotice[]
  // 枠が「誰のためのものか」が替わるたびに増える番号（ログイン・ログアウト・ログイン切れ・別の人）。
  generation: number
  // 操作を始めた。サーバーに頼む前に呼ぶ（L-181）。want は、同じ鍵で頼む中身（リアクションの付ける・外す）。
  begin: (generation: number, key: string, want: string) => AwayOp
  // 知らせを出す。generation が今の番号と同じときだけ（前の人の部品から届いた知らせを、新しい人に見せない。Q-340）。
  // 失敗は、あとから頼んだ同じ鍵の操作がもう成功していたら出さない（L-181）。
  add: (op: AwayOp, text: string, info?: boolean) => void
  // 成功した。先に頼んだものの失敗の知らせを消し、あとから届く失敗のために覚える（Q-345 の 4・L-181）。
  done: (op: AwayOp) => void
  close: (key: string) => void
}

export const AwayNoticeContext = createContext<AwayNoticeValue | null>(null)

export function useAwayNotices(): AwayNoticeValue | null {
  return useContext(AwayNoticeContext)
}

// 枠に出す文の後ろに付ける理由。サーバーの理由がないとき（届かない・20 秒・中の失敗）は、もう一度を促す（Q-333・Q-342）。
export const AWAY_RETRY_LATER = '少ししてから、もう一度試してください。'
