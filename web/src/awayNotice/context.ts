import { createContext, useCallback, useContext, useState } from 'react'

// 離れたあとの知らせの枠（画面設計書 4.8「離れたあとの知らせの枠」。U-02・Q-338〜Q-343）。
// 返事を待つ間に画面ごと移ったあとに届いた失敗を、黙って捨てずに、どの画面にも 1 つある枠に出す。

// info は、失敗ではない知らせ（赤い枠にしない。「前に作ったものです」。Q-601）。
export type AwayNotice = { key: string; text: string; info?: boolean }

export type AwayNoticeValue = {
  notices: AwayNotice[]
  // 枠が「誰のためのものか」が替わるたびに増える番号（ログイン・ログアウト・ログイン切れ・別の人）。
  generation: number
  // generation が今の番号と同じときだけ出す（前の人の部品から届いた知らせを、新しい人に見せない。Q-340）。
  add: (generation: number, key: string, text: string, info?: boolean) => void
  // 同じ鍵の操作があとで成功したら、もう当てはまらない失敗の知らせを消す（generation が今の番号と同じときだけ。Q-345 の 4）。
  remove: (generation: number, key: string) => void
  close: (key: string) => void
}

export const AwayNoticeContext = createContext<AwayNoticeValue | null>(null)

export function useAwayNotices(): AwayNoticeValue | null {
  return useContext(AwayNoticeContext)
}

// 知らせを出す関数を返す。部品が作られたときの番号に結びつける（あとから新しい番号を読みにいかない。Q-343 の 12）。
// key は「何の・どれの」（同じものの 2 回目は、並びを変えずに文だけ差しかえる。Q-342）。
export function useAwayReporter(): (key: string, text: string, info?: boolean) => void {
  const value = useContext(AwayNoticeContext)
  // 作られたときの番号を覚える（描き直しても変えない）。
  const [generation] = useState(() => value?.generation ?? -1)
  const add = value?.add
  return useCallback(
    (key: string, text: string, info?: boolean) => {
      add?.(generation, key, text, info)
    },
    [add, generation],
  )
}

// 同じ鍵の操作が成功したときに呼ぶ関数を返す。枠に残っている古い失敗の知らせを消す（Q-345 の 4）。
// 作られたときの番号に結びつけるのは、useAwayReporter と同じ（前の人の部品から、新しい人の枠を消さない）。
export function useAwayDone(): (key: string) => void {
  const value = useContext(AwayNoticeContext)
  const [generation] = useState(() => value?.generation ?? -1)
  const remove = value?.remove
  return useCallback(
    (key: string) => {
      remove?.(generation, key)
    },
    [remove, generation],
  )
}

// 枠に出す文の後ろに付ける理由。サーバーの理由がないとき（届かない・20 秒・中の失敗）は、もう一度を促す（Q-333・Q-342）。
export const AWAY_RETRY_LATER = '少ししてから、もう一度試してください。'
