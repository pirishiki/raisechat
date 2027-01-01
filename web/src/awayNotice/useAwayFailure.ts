import { useCallback, useContext, useState, type ReactNode } from 'react'
import type { ApiError } from '../api/client.ts'
import { useAuth } from '../auth/context.ts'
import { LOGGED_OUT_MESSAGE, USER_CHANGED_MESSAGE } from '../lib/messages.ts'
import { isLoggingOut, whenLogoutEnds } from '../lib/tabGuard.ts'
import { AWAY_CHECK_NETWORK, AWAY_RETRY_LATER, AwayNoticeContext } from './context.ts'

// ログインが切れたと言われたのに、確かめ直しても状態が変わらなかったとき（確かめ直しが届かない・古い返事だった）の理由（Q-343）。
export const AWAY_AUTH_UNKNOWN = 'ログインの状態を確かめられませんでした。画面が切り替わらないときは、読み込み直してください。'

// 頭の後ろに付ける理由（画面設計書 4.8「返事の結果ごとの決まり」。T6）。サーバーの理由があればそれ。
export function awayReason(error: ApiError | null): string {
  if (error === null) {
    return AWAY_RETRY_LATER
  }
  if (error.kind === 'network') {
    return AWAY_CHECK_NETWORK
  }
  if (error.code === 'internal' || error.message === '') {
    return AWAY_RETRY_LATER
  }
  return error.message
}

// 人の呼び方（「〇〇（@〇〇）さん」。Q-843）。同じ表示名の人を見分けるため。ユーザー ID を知らない時（古い形の返事）は付けない。
export const personLabel = (name: string, loginId: string) => `${name}${loginId === '' ? '' : `（@${loginId}）`}さん`

// 失敗の文の頭：どの相手の、何ができなかったか。place は、枠に出す時だけ前に付ける「どこの」（『ワークスペース名』の・#名前 の）。
export type FailureHead = string | { place: string; head: string }

// 操作 1 回分。
export type AwayOperation = {
  // 成功した（画面に残っていても、離れていても、必ず呼ぶ）。古い失敗の文を消し、あとから届く古い失敗も出さない。
  done: () => void
  // 失敗した。いる・離れたを分けず、いつもこれを呼ぶ（画面の中に出すか枠に出すかは、置き場が決める。T1・T14）。
  // head の後ろに、error から決めた理由を付ける。
  // tail は、理由のさらに後ろに付ける文（「 書きかけは、その会話を開くと残っています。」など。操作の表）。
  // stillTrue は、ログイン切れの時に、まだ当てはまるかを、出す時と確かめ直しのあとに見る関数（待つ間に編集をやめた、など。渡さなければ、いつも出す）。
  fail: (head: FailureHead, error: ApiError | null, tail?: ReactNode, stillTrue?: () => boolean) => void
  // 出した失敗の理由を差しかえる。null なら消す（欄を打ち直した。useFieldRefusals.ts）。閉じた・頼み直したあとなら何もしない。
  revise: (reason: string | null) => void
  // 失敗ではない知らせ（赤い枠にしない。Q-601）。about は、どの物のことか（store.ts の Notice）。
  tell: (text: string, about?: string) => void
  // この頼みで出した知らせを消す（もう当てはまらない）。失敗の文は消さない。
  untell: () => void
}

// 操作を始める関数を返す。サーバーに頼む前に呼び、返ってきたもので結果を知らせる。
// 頼んだ順を覚えるので、2 回頼んで返事が前後しても、成功したことを「できませんでした」と知らせない（L-181）。
// key は「何の・どれの」。want は、同じ鍵で頼む中身が変わるときだけ渡す（リアクションの付ける・外す）。
// keepOld は、頼み直しではないもの（プロフィール画像が「使えなくなりました」。useAvatarFailures.ts）だけが渡す：
// 前の失敗の文を消さず、その場で差しかえる。頼み直しは、どの操作でも前の文を消す（Q-1082）。
//
// ログイン切れ・別の人（unauthenticated・user_changed）の失敗は、すぐに出し、ログインの状態を確かめ直した結果で直す
// （確かめ直しは 20 秒かかることがあり、その間何も出ないと、押したことが無視されたように見える。問 61・Q-966）：
//   - 状態が本当に替わった（ログインしていない・別の人）なら、置き場ごと替わるので、文も一緒に消える
//     （ログインの画面へ移ること・新しい人の画面になることが知らせ。Q-340）。
//   - 替わらなかったなら、理由を「確かめられませんでした」に差しかえる。その間に閉じた・頼み直した文は、戻さない（store.ts の revise）。
//   - 自分のログアウトを送っている途中なら、すぐには出さない（ログアウトできれば画面ごと替わり、赤い文が一瞬見えるだけになる）。
//     確かめの結果とログアウトの返事がそろってから、まだログインしたままなら出す（ログアウトできなかった時に、失敗を黙って捨てない）。
export function useAwayOperation(): (key: string, want?: string, keepOld?: boolean) => AwayOperation {
  const current = useContext(AwayNoticeContext)
  const { state, recheck } = useAuth()
  // 部品が作られたときの置き場に結びつける（描き直しても、あとから新しい人の置き場を読みにいかない。Q-343 の 12）。
  // 結果は、その置き場の live に入れる：同じ人がログインし直していたら、いまの画面の置き場になる（Q-1107）。
  const [store] = useState(current)
  // その置き場の人。ログインしていない画面では null。
  const [userId] = useState(state.status === 'authenticated' ? state.user.id : null)
  return useCallback(
    (key: string, want = '', keepOld = false) => {
      const op = store?.live.begin(key, want, keepOld) ?? { key, want, start: 0 }
      return {
        done: () => store?.live.done(op),
        fail: (lead, error, tail = '', stillTrue = () => true) => {
          const text = { ...(typeof lead === 'string' ? { place: '', head: lead } : lead), tail }
          if (error !== null && error.kind === 'http' && (error.code === 'unauthenticated' || error.code === 'user_changed')) {
            const expired = error.code === 'unauthenticated'
            // 確かめ直しても状態が替わらなかった時の理由。別の人（409）は、すぐ出す文と同じ。
            const unknown = expired ? AWAY_AUTH_UNKNOWN : USER_CHANGED_MESSAGE
            if (userId !== null && isLoggingOut(userId)) {
              void recheck().then(async (result) => {
                await whenLogoutEnds(userId)
                // ログアウトできた時は、置き場ごと替わっているので、ここで入れても、どこにも出ない。
                if (result !== 'anonymous' && stillTrue()) {
                  store?.live.fail(op, { ...text, reason: unknown })
                }
              })
              return
            }
            if (!stillTrue()) {
              void recheck()
              return
            }
            // ログインの画面にいる間に届いた：読むのは入り直したあとなので、「ログインし直してください」とは言わない（Q-1110・Q-1111）。
            store?.live.fail(op, { ...text, reason: expired && !store.live.isAway ? LOGGED_OUT_MESSAGE : unknown })
            void recheck().then((result) => {
              if (!stillTrue()) {
                store?.live.revise(op, null)
              } else if (result !== 'anonymous') {
                // 本当に切れていた（anonymous）時は、画面が替わる前の一瞬も、今の文のままにする。
                store?.live.revise(op, unknown)
              }
            })
            return
          }
          store?.live.fail(op, { ...text, reason: awayReason(error) })
        },
        revise: (reason) => store?.live.revise(op, reason),
        tell: (text, about) => store?.live.tell(op, text, about),
        untell: () => store?.live.untell(op),
      }
    },
    [store, recheck, userId],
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
