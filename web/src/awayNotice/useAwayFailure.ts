import { useCallback, useState } from 'react'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { AWAY_RETRY_LATER, failureOf, useAwayNotices, type AwayOp, type Failure } from './context.ts'

// ログインが切れたと言われたのに、確かめ直しても状態が変わらなかったとき（確かめ直しが届かない・古い返事だった）の理由（Q-343）。
export const AWAY_AUTH_UNKNOWN = 'ログインの状態を確かめられませんでした。画面が切り替わらないときは、読み込み直してください。'

// 枠に出す文の後ろに付ける理由（画面設計書 4.8「返事の結果ごとの決まり」）。
// サーバーの理由があればそれ。届かない・20 秒返事がない・サーバーの中の失敗・思わぬ失敗（null）は、もう一度を促す。
export function awayReason(error: ApiError | null): string {
  if (error === null || error.kind === 'network') {
    return AWAY_RETRY_LATER
  }
  if (error.code === 'internal' || error.message === '') {
    return AWAY_RETRY_LATER
  }
  return error.message
}

// 枠へ知らせを出しうる操作 1 回分。
export type AwayOperation = {
  // 成功した（画面に残っていても、離れていても、必ず呼ぶ）。古い失敗の知らせを消し、あとから届く古い失敗も出さない。
  done: () => void
  // 返事を待つ間に画面ごと移ったあとに届いた失敗を、共通の枠に出す（U-02・Q-338〜Q-343）。
  // lead は「#〇〇 から抜けられませんでした。」のような、どこの・何をが分かる文（操作の表）。後ろに理由を付ける。
  // tail は、理由のさらに後ろに付ける文（「 書きかけは、その会話を開くと残っています。」など。操作の表）。
  // stillTrue は、ログインの確かめ直しを待ったあとで、まだ当てはまるかを見る関数（待つ間に編集をやめた、など。渡さなければ、いつも出す）。
  fail: (lead: string, error: ApiError | null, tail?: string, stillTrue?: () => boolean) => void
  // 画面にいる間に届いた失敗を、画面の中の赤い文にする（L-184）。返ってきたものを state に入れ、FailureText で描く。
  here: (text: string) => Failure
  // 失敗ではない知らせ（赤い枠にしない。Q-601）。
  tell: (text: string) => void
}

// 操作を始める関数を返す。サーバーに頼む前に呼び、返ってきたもので結果を知らせる。
// 頼んだ順を覚えるので、2 回頼んで返事が前後しても、成功したことを「できませんでした」と知らせない（L-181）。
// key は「何の・どれの」。want は、同じ鍵で頼む中身が変わるときだけ渡す（リアクションの付ける・外す）。
//
// ログイン切れ・別の人（unauthenticated・user_changed）の失敗は、ログインの状態を確かめ直してから決める：
//   - 状態が本当に替わった（ログインしていない・別の人）なら、枠の番号が替わるので、この知らせは捨てられる
//     （ログインの画面へ移ること・新しい人の画面になることが知らせ。Q-340）。
//   - 替わらなかったなら、理由つきで枠に出す（黙って捨てない）。
// どちらになるかは枠の側（番号）が決めるので、ここでは確かめ直しを待ってから出すだけでよい。
export function useAwayOperation(): (key: string, want?: string) => AwayOperation {
  const value = useAwayNotices()
  const { recheck } = useAuth()
  // 部品が作られたときの番号に結びつける（描き直しても、あとから新しい番号を読みにいかない。Q-343 の 12）。
  const [generation] = useState(() => value?.generation ?? -1)
  const begin = value?.begin
  const add = value?.add
  const done = value?.done
  return useCallback(
    (key: string, want = '') => {
      const op: AwayOp = begin?.(generation, key, want) ?? { generation, key, want, start: 0 }
      return {
        done: () => done?.(op),
        fail: (lead, error, tail = '', stillTrue = () => true) => {
          if (error !== null && error.kind === 'http' && (error.code === 'unauthenticated' || error.code === 'user_changed')) {
            const reason = error.code === 'unauthenticated' ? AWAY_AUTH_UNKNOWN : USER_CHANGED_MESSAGE
            void recheck().then(() => {
              if (stillTrue()) {
                add?.(op, `${lead}${reason}${tail}`)
              }
            })
            return
          }
          add?.(op, `${lead}${awayReason(error)}${tail}`)
        },
        here: (text) => failureOf(op, text),
        tell: (text) => add?.(op, text, true),
      }
    },
    [generation, begin, add, done, recheck],
  )
}

// 文の続き（「書きかけは、その会話を開くと残っています。」など）を付けてよいかを、理由で決める（Q-345 の 1）。
// 見つからない・外された・入っていない（not_found・kicked・left・not_joined）ときは、その会話・その画面をもう開けないので、
// 続きを付けない（開けない場所へ案内する、うその文にしない）。削除された（channel_deleted）ときは、その場所を開くと
// 「このチャンネルは削除されました。」と一緒に書きかけが出る（Q-65）ので、付ける。
const UNREACHABLE_CODES = new Set(['not_found', 'kicked', 'left', 'not_joined'])
export function tailIfReachable(error: ApiError | null, tail: string): string {
  if (error !== null && error.kind === 'http' && UNREACHABLE_CODES.has(error.code)) {
    return ''
  }
  return tail
}
