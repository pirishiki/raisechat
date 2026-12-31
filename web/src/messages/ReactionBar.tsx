import { useId, useMemo, type MouseEvent } from 'react'
import type { Reaction } from '../api/messages.ts'
import { useNameOf, useSeedPeople } from '../lib/roster.tsx'
import { FailureList } from '../awayNotice/FailureList.tsx'
import { ReactionTip } from './ReactionTip.tsx'

// メッセージの下のリアクションの並び（機能定義書の F-17、画面設計書の S-05「メッセージ 1 つの形」）。
// 送る処理と、返事を待つ間の状態は、外側（MessagePane）が持つ。できなかった時の文は、失敗の置き場にある。ここは、出すだけ。

export function ReactionBar({
  reactions,
  pending,
  notJoinedText,
  failureMatch,
  failuresVisible,
  onFailureGone,
  canAdd,
  pickerOpen,
  onToggle,
  onOpenPicker,
}: {
  reactions: Reaction[]
  // 返事を待っている絵文字（押せない見た目にし、「返事を待っています…」を結び付ける）。
  pending: readonly string[]
  // 入っていない会話で押した時の文（出さない時は null）。頼んでいないので「閉じる」はなく、下の失敗とは別に出す（決 13 の④）。
  notJoinedText: string | null
  // できなかった時の文（並びの下に出す）の、失敗の鍵の頭（react:会話:メッセージ:。後ろは絵文字）。
  failureMatch: string
  // この並びのある列が、見えているか。
  failuresVisible: boolean
  // 失敗の文が消えて、フォーカスの行き場がなくなった。emoji は、その失敗の絵文字。
  onFailureGone: (emoji: string) => void
  // 並びの終わりに「+」を出すか（会話に入っていて、スレッドの列の親でないとき。Q-148・Q-149）。
  canAdd: boolean
  // 「+」から開いた絵文字を選ぶ部品が、開いているか。
  pickerOpen: boolean
  // 絵文字のボタンを押した。add は、押したときの状態から決めた「付ける」か「取り消す」か（Q-142）。button は押したボタン。
  onToggle: (emoji: string, add: boolean, button: HTMLElement) => void
  // 「+」を押した。button は、部品の置き場と、閉じたあとのフォーカスの行き先。
  onOpenPicker: (button: HTMLElement) => void
}) {
  // 付けた人の名前は名簿から（F-03「反映」）。名簿にまだいない人は、返事の名前で入れる。
  const nameOf = useNameOf()
  const reactors = useMemo(
    () => reactions.flatMap((r) => r.users.map((u) => ({ id: u.id, displayName: u.displayName, loginId: '' }))),
    [reactions],
  )
  useSeedPeople(reactors)
  const idBase = useId()
  const waitingId = `${idBase}-waiting`
  const anyWaiting = reactions.some((r) => pending.includes(r.emoji))
  // リアクションがないときは、並びも「+」も出さない（付けるのはメッセージの操作から。S-05）。
  // 「+」から部品を開いている間に、ほかの人の取り消しで並びが空になっても、「+」は部品を閉じるまで残す
  // （置き場・閉じたあとのフォーカスの行き先・「開いている」の印が、消えないように）。
  const showBar = reactions.length > 0 || pickerOpen
  return (
    <>
      {/* 出す物がない行に、空の箱を残さない：会話の位置のしくみ（keepView）が、行の中の要素を 1 つずつ見るため。 */}
      {(showBar || notJoinedText !== null) && (
        <div className="reactions-box">
          {showBar && (
            <div className="reactions" role="group" aria-label="リアクション">
              {reactions.map((r, i) => {
                const tipId = `${idBase}-tip-${i}`
                const waiting = pending.includes(r.emoji)
                return (
                  // 返事を待っている絵文字は、誰が付けたかの札を出さない（人数と名前が、返事でこれから変わるため。index.css の data-waiting）。
                  // 読み上げには、札の文も「返事を待っています…」も結び付けたまま。
                  <span
                    key={r.emoji}
                    className="reaction-wrap"
                    data-waiting={waiting ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      className={r.mine ? 'reaction reaction-mine' : 'reaction'}
                      data-reaction={r.emoji}
                      aria-pressed={r.mine}
                      aria-label={`${r.emoji} ${r.count} 人`}
                      // 待つ間は、押せない理由も結び付ける（押しても何も起きない、を理由なしで作らない）。
                      aria-describedby={waiting ? `${tipId} ${waitingId}` : tipId}
                      aria-disabled={waiting || undefined}
                      onClick={(e: MouseEvent<HTMLButtonElement>) => {
                        e.stopPropagation()
                        if (!waiting) {
                          onToggle(r.emoji, !r.mine, e.currentTarget)
                        }
                      }}
                    >
                      <span aria-hidden="true">{r.emoji}</span>
                      <span aria-hidden="true" className="reaction-count">
                        {r.count}
                      </span>
                    </button>
                    <ReactionTip id={tipId} reaction={r} nameOf={nameOf} />
                  </span>
                )
              })}
              {canAdd && (
                <button
                  type="button"
                  className="reaction reaction-add"
                  data-reaction-add=""
                  aria-label="リアクションを付ける"
                  aria-expanded={pickerOpen}
                  onClick={(e: MouseEvent<HTMLButtonElement>) => {
                    e.stopPropagation()
                    onOpenPicker(e.currentTarget)
                  }}
                >
                  +
                </button>
              )}
            </div>
          )}
          {/* 知らせの場所（role="status"）は、いつも置いておき、中の文だけを変える
              （場所ごと後から出すと、読み上げる道具によっては読まれないため）。 */}
          {showBar && (
            <p id={waitingId} role="status" className="reactions-note">
              {anyWaiting ? '返事を待っています…' : ''}
            </p>
          )}
          {notJoinedText !== null && (
            <p role="alert" className="field-error">
              {notJoinedText}
            </p>
          )}
        </div>
      )}
      {/* 失敗の並びは、箱の外に、いつも置いておく：リアクションが 0 件の間も失敗を引き受け、箱が出入りしても作り直されない
          （作り直すと、引き受けとフォーカスの見張りが切れる）。失敗が 0 なら、何も描かない。 */}
      <FailureList
        className="reaction-failures"
        match={failureMatch}
        visible={failuresVisible}
        focusAfter={(key) => onFailureGone(key.slice(failureMatch.length))}
      />
    </>
  )
}
