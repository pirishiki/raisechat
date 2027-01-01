import { useCallback, useContext, useEffect } from 'react'
import { AwayNoticeContext } from './context.ts'
import { useAwayOperation } from './useAwayFailure.ts'

// 入っていないパブリックチャンネルでリアクションを押した時の断り（機能定義書 F-17・Q-148・Q-1030。L-203 の K23）。上の知らせの枠に出す。
//
// ここに分けたわけ：サーバーに頼まないので、「送る前に始めて、成功も知らせる」形（rules.test.ts が見る形）に書けない（useAvatarFailures.ts と同じ）。
// 鍵は、頼んで断られた時（react:…）と分ける：同じにすると、抜ける前に頼んだ分の失敗が、後から出したこの断りより古いと数えられて、黙って消える。
const keyOf = (conversationId: number) => `react-notjoined:${conversationId}:`

export function useNotJoinedNotice(): (conversationId: number, messageId: number, place: string) => void {
  const beginAway = useAwayOperation()
  return useCallback(
    (conversationId, messageId, place) => {
      // 1 つのメッセージに 1 件。何度押しても増えず、場所も変わらない（頼み直しではないので、前の文を消さずに、その場で差しかえる）。
      beginAway(`${keyOf(conversationId)}${messageId}`, '', true).fail(
        { place: `${place} の`, head: 'メッセージにリアクションを付けられませんでした。' },
        { kind: 'http', status: 403, code: 'not_joined', message: 'このチャンネルに入っていません' },
      )
    },
    [beginAway],
  )
}

// 入っていると分かったチャンネルの断りを消す（I6）。このタブで参加した時も、ほかのタブで参加した時も、一覧の読み直しで分かる。
// 会話の列ではなく、一覧を持つ側で使う：断りを出したあと、ほかの会話へ移っていても消えるように。
export function useDropNotJoinedNotices(channels: readonly { id: number; joined: boolean }[]): void {
  const store = useContext(AwayNoticeContext)
  useEffect(() => {
    for (const c of channels) {
      if (c.joined) {
        store?.drop(keyOf(c.id))
      }
    }
  }, [store, channels])
}
