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

// 画面の中に出す失敗の文 1 つ（赤い文）。どの頼みの失敗かと一緒に持つ（L-184）。
// 作るのは、頼みの失敗なら AwayOperation の here、サーバーに頼んでいない断りなら plainFailure だけ。
// 中身は INSIDE でしか読み書きできない。ほかの所で手で作る・文だけを取り出して描く、と書くと、組み立てで止まる
// （それを許すと、できたあとも残る赤い文が、また作れてしまう）。
const INSIDE = Symbol('failure')
export type Failure = { readonly [INSIDE]: { op: AwayOp | null; text: string } }
// op が null のものは、いつもそのまま出す。
export const failureOf = (op: AwayOp | null, text: string): Failure => ({ [INSIDE]: { op, text } })
export const insideOf = (failure: Failure) => failure[INSIDE]
export const plainFailure = (text: string): Failure => failureOf(null, text)

// 失敗の文を、いまどう出すか。頼んだ順と、届いた成功だけで決まる（L-181・L-184）。
//   settled：あとに頼んだ同じ鍵の操作が成功した。もう当てはまらないので、出さない。
//   earlierDone：先に頼んだ同じことが、この頼みを始めたあとにできた。文を足して出す。
//   plain：そのまま出す。
export type Verdict = 'settled' | 'earlierDone' | 'plain'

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
  // 画面の中の赤い文を、いまどう出すか（枠と同じ決め方）。答えが変わりうるとき（成功が届いた）に、watch の相手を呼ぶ。
  verdictOf: (op: AwayOp) => Verdict
  watch: (onChange: () => void) => () => void
}

export const AwayNoticeContext = createContext<AwayNoticeValue | null>(null)

export function useAwayNotices(): AwayNoticeValue | null {
  return useContext(AwayNoticeContext)
}

// 先に頼んだ同じことができていたときに、失敗の文の後ろに足す文（Q-779）。
export const AWAY_EARLIER_DONE = '先に押した分はできたので、今の様子を確かめてください。'
// サーバーの理由には「。」で終わらないものがある（「このチャンネルは削除されました」など）ので、足す前に補う。
export const withEarlierDone = (text: string) => `${text}${/[。！？]$/.test(text) ? '' : '。'}${AWAY_EARLIER_DONE}`

// 枠に出す文の後ろに付ける理由。サーバーの理由がないとき（届かない・20 秒・中の失敗）は、もう一度を促す（Q-333・Q-342）。
export const AWAY_RETRY_LATER = '少ししてから、もう一度試してください。'
