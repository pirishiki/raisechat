import { useCallback, useContext, useMemo } from 'react'
import type { ApiError } from '../api/client.ts'
import { AwayNoticeContext } from './context.ts'
import { useAwayOperation, type AwayOperation } from './useAwayFailure.ts'
import { useShownFailures } from './useShownFailure.ts'

// プロフィール画像の失敗の知らせ（機能定義書 F-03・Q-993〜Q-996。docs/matrix-avatar-keep.md の K19）。
// 画面がある間は画像の下の FailureList（match に AVATAR_FAILURE_KEYS）、画面がなくなれば移った先の枠に出る。
// 消えるのは、次の画像を送り始めた・「閉じる」・送りの成功だけ（保存・「画像を外す」では消えない）。
//
// ここに分けたわけ：断り（送る前に画面が断る）と「使えなくなりました」（確かめて分かる）は、頼んだことの失敗ではないので、
// 「送る前に始めて、成功も知らせる」形（rules.test.ts が見る形）に書けない。どの順で始めるかの決まりを、この 1 か所に置く。

// 断りと送りの失敗は、鍵がちがうので両方出る。「使えなくなりました」は、送りの失敗と同じ鍵（出ていれば替わる）。
const REFUSED = 'profile-avatar-pick'
const SEND = 'profile-avatar-send'
export const AVATAR_FAILURE_KEYS = [REFUSED, SEND]
const SEND_ONLY = [SEND]

// 送り 1 回分。
export type AvatarSend = {
  done: () => void
  // message は画像の下に出す文。error はサーバーの返事。
  fail: (message: string, error: ApiError) => void
}

function failWith(op: AwayOperation, message: string, error: ApiError | null = null) {
  // ログイン切れ・別の人（C-11）は、置き場の決まり（確かめ直して、画面ごと替わる）に任せるので、返事をそのまま渡す。
  const byLogin = error !== null && error.kind === 'http' && (error.code === 'unauthenticated' || error.code === 'user_changed')
  op.fail({ place: 'プロフィール画像：', head: '' }, byLogin ? error : { kind: 'http', status: 400, code: 'avatar', message })
}

export function useAvatarFailures() {
  const beginAway = useAwayOperation()
  // 送りの失敗（か「使えなくなりました」）の文が、いま出ているか。「もう一度」は、これと一緒に消える（Q-994）。
  const sendShown = useShownFailures(useContext(AwayNoticeContext), SEND_ONLY).length > 0

  // 画面が、選んだ画像を断った（種類・大きさ）。
  const refuse = useCallback((message: string) => failWith(beginAway(REFUSED), message), [beginAway])
  // 送り始める。前の断りと、前の送りの失敗の文を消す。送る前に呼ぶ（返事が前後しても、頼んだ順で決められるように）。
  const beginSend = useCallback((): AvatarSend => {
    beginAway(REFUSED)
    const op = beginAway(SEND)
    return { done: op.done, fail: (message, error) => failWith(op, message, error) }
  }, [beginAway])
  // 送りをやめた。前の送りの失敗の文を消す。
  const cancelSend = useCallback(() => void beginAway(SEND), [beginAway])
  // 前に選んだ画像が使えなくなった。番号は、分かった時に取る：確かめを頼んだ時の番号だと、待つ間に次の送りが失敗した時、
  // 古い失敗と数えられて、見本だけが黙って元に戻る。
  const unavailable = useCallback((message: string) => failWith(beginAway(SEND, '', true), message), [beginAway])

  return useMemo(() => ({ sendShown, refuse, beginSend, cancelSend, unavailable }), [sendShown, refuse, beginSend, cancelSend, unavailable])
}
