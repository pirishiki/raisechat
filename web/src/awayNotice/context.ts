import { createContext } from 'react'
import type { NoticeStore } from './store.ts'

// 頼んだことの失敗の置き場（画面設計書 4.8。U-02・Q-338〜Q-343・Q-867）。中身と決まりは store.ts。
// 値が替わるのは、誰のための置き場かが替わった時だけ（中身が変わった時は、出している部品だけが描き直す。T10）。
export const AwayNoticeContext = createContext<NoticeStore | null>(null)

// 先に頼んだ同じことができていたときに、失敗の文の後ろに足す文（Q-779）。
export const AWAY_EARLIER_DONE = '先に押した分はできたので、今の様子を確かめてください。'
// サーバーの理由には「。」で終わらないものがある（「このチャンネルは削除されました」など）ので、足す前に補う。
export const withPeriod = (text: string) => `${text}${/[。！？]$/.test(text) ? '' : '。'}`

// サーバーの理由がないときの理由（T6・Q-844）。「〜できませんでした。」は頭にあるので、ここでは言わない。
//   届かない・20 秒返事がない
export const AWAY_CHECK_NETWORK = '通信を確かめて、もう一度試してください。'
//   サーバーの中の失敗・思わぬ失敗
export const AWAY_RETRY_LATER = '少ししてから、もう一度試してください。'
