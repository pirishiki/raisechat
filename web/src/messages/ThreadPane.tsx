import { useCallback, useId, useRef } from 'react'
import type { KeyboardEvent } from 'react'
import type { User } from '../api/auth.ts'
import { MessagePane } from './MessagePane.tsx'

// スレッドの列（機能定義書の F-14、画面設計書の S-05「スレッドの列の細かいところ」）。
// 上の行（見出し「スレッド」・会話の名前・「閉じる」）と、親・返信・返信の入力欄（中身は MessagePane のスレッドの形）。
// 呼ぶ側は、key に会話と親の番号を渡して、別のスレッドを開いたら中の状態を作り直す
// （前のスレッドの返信や書きかけを、次のスレッドに出さないため）。
export function ThreadPane({
  user,
  workspaceId,
  conversation,
  parentId,
  canDeleteOthers,
  onClose,
  onChannelsStale,
}: {
  user: User
  workspaceId: number
  conversation: { id: number; name: string; isPrivate: boolean; joined: boolean }
  parentId: number
  // ほかの人の返信も消せるか（チャンネルのオーナー。A-01）。
  canDeleteOthers: boolean
  // 「閉じる」・Esc。外側が、場所（URL）から ?thread を外し、開くときに押したボタンへフォーカスを戻す。
  onClose: () => void
  onChannelsStale: () => void
}) {
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusHeading = useCallback(() => headingRef.current?.focus(), [])

  // Esc で閉じる。編集の欄・確かめの窓が開いているときは、そちらの Esc が先（それぞれが preventDefault で知らせる）。
  // 列の中にフォーカスがあるときだけ（会話の列を触っているときの Esc で、スレッドを閉じない）。
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) {
      return
    }
    event.preventDefault()
    onClose()
  }

  return (
    <aside className="ws-thread" aria-labelledby={headingId} onKeyDown={handleKeyDown}>
      <div className="ws-thread-header">
        <div className="ws-thread-title">
          {/* tabIndex -1：プログラムからフォーカスを移せる（入力欄がないときの、開いたときの行き先など）。 */}
          <h2 id={headingId} ref={headingRef} tabIndex={-1}>
            スレッド
          </h2>
          <p className="sub ws-thread-channel">
            {conversation.isPrivate ? (
              <span className="lock" role="img" aria-label="プライベート">
                🔒
              </span>
            ) : (
              // 「#」と名前の間で改行しないよう、改行しない空白（&nbsp;）でつなぐ。
              <>#&nbsp;</>
            )}
            {conversation.name}
          </p>
        </div>
        <button type="button" className="secondary" aria-label="スレッドを閉じる" onClick={onClose}>
          閉じる
        </button>
      </div>
      <MessagePane
        user={user}
        workspaceId={workspaceId}
        conversationId={conversation.id}
        parentId={parentId}
        joined={conversation.joined}
        canDeleteOthers={canDeleteOthers}
        // スレッドの列の中の「会話の名前」は、この列の見出しに読みかえる（F-14「押したものが消えるとき」）。
        onFocusHeading={focusHeading}
        onChannelsStale={onChannelsStale}
      />
    </aside>
  )
}
