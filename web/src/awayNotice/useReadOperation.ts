import { useCallback, useContext, useEffect } from 'react'
import type { ApiError } from '../api/client.ts'
import { AwayNoticeContext } from './context.ts'
import { useAwayOperation, type AwayOperation } from './useAwayFailure.ts'

// サーバーに書かない操作（検索・読み足し・コピー・端末の覚え）の失敗を、同じ置き場に入れる（L-203 の K24・？7・？8）。
// 決まりは useAwayOperation と同じ：始める前に呼んで前の文を消し、ok か fail で結果を知らせる。
//
// 名前を分けたわけ：書く操作には「送る前に始める・成功も知らせる・失敗は 2 つの道で知らせる」という形を rules.test.ts が見張っている。
// 読む操作は、やめた時（打ち切り・世代ちがい）に何も知らせないのが正しいので、同じ見張りにかけられない（ok と fail がそろっているかだけを見る）。
export type ReadOperation = { ok: () => void } & Pick<AwayOperation, 'fail' | 'revise'>

export function useReadOperation(): (key: string) => ReadOperation {
  const begin = useAwayOperation()
  return useCallback((key) => {
    const op = begin(key)
    return { ok: op.done, fail: op.fail, revise: op.revise }
  }, [begin])
}

// 頭の後ろに付ける理由を、画面が決める時の、断りの形。
export const reasonOnly = (message: string): ApiError => ({ kind: 'http', status: 422, code: 'refused', message })

// 「本文をコピー」の失敗（？7・表⑭）。どの行かは文に入れないので、その列がなくなったら（別の会話へ移った・スレッドを閉じた）消す。
export function useBodyCopyFailure(key: string): () => { ok: () => void; fail: () => void } {
  const begin = useReadOperation()
  const store = useContext(AwayNoticeContext)
  useEffect(() => () => store?.drop(key), [store, key])
  return useCallback(() => {
    const op = begin(key)
    return { ok: op.ok, fail: () => op.fail('本文をコピーできませんでした。', reasonOnly('本文の文字を選んで、コピーしてください。')) }
  }, [begin, key])
}
