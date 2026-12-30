import type { AwayOperation } from '../awayNotice/useAwayFailure.ts'
import { closedByKey } from '../lib/repeatPress.ts'
import { isComposingKey } from '../lib/composing.ts'
import { focusNoScroll } from '../lib/focusFrame.ts'
import { Fragment, useCallback, useId, useRef } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import type { User } from '../api/auth.ts'
import { MessagePane } from './MessagePane.tsx'
import { PersonName } from '../components/PersonName.tsx'
import type { ApiError } from '../api/client.ts'

// スレッドの列（機能定義書の F-14、画面設計書の S-05「スレッドの列の細かいところ」）。
// 上の行（見出し「スレッド」・会話の名前・「閉じる」）と、親・返信・返信の入力欄（中身は MessagePane のスレッドの形）。
// 呼ぶ側は、key に会話と親の番号を渡して、別のスレッドを開いたら中の状態を作り直す
// （前のスレッドの返信や書きかけを、次のスレッドに出さないため）。
export function ThreadPane({
  user,
  workspaceId,
  conversation,
  parentId,
  dmPartner = null,
  canDeleteOthers,
  onClose,
  onChannelsStale,
  listStamp,
  onStartedDm,
  jumpTo = null,
  onJumpSettled,
  onOwnSend,
  alone = false,
  notices = null,
  onDeleteFailedAway,
  awayPlace,
}: {
  // 返信の削除の返事を待つ間に移り、あとから消せなかったと分かったとき（MessagePane と同じ。U-02・Q-333）。
  onDeleteFailedAway: (op: AwayOperation, error: ApiError | null) => void
  // 離れたあとの知らせの文に使う、この会話の呼び名（MessagePane に渡す）。
  awayPlace: string
  // 会話の列の代わりに、この列だけを出しているか（1100px より狭い窓）。上の行の「閉じる」の代わりに「←」（読み上げは「会話へ戻る」）を出す（画面設計書 4.1・4.13）。
  alone?: boolean
  // この列だけを出している時に、一番上に出す知らせの枠（会話の列は隠れているため。4.4・4.13・L-23）。
  notices?: ReactNode
  // 検索の結果から返信へ移ったときの、その返信の通し番号（場所の thread_at。F-19・Q-243）。
  jumpTo?: number | null
  // 途中を出すのをやめたとき。外側が、場所から thread_at を外す。
  onJumpSettled?: () => void
  // 自分が送った・取り消した時（MessagePane の説明を見る）。
  onOwnSend?: () => void
  user: User
  workspaceId: number
  // チャンネルのとき：名前・プライベートか・入っているか。DM のときは、名前の代わりに dmPartner の表示名を出す。
  conversation: { id: number; name: string; isPrivate: boolean; joined: boolean }
  parentId: number
  // DM のスレッドのときの相手（F-12）。チャンネルでは null。相手がもういない（active が false）ときは、返信も送れない。
  dmPartner?: { id: number; loginId: string; displayName: string; active: boolean } | null
  // ほかの人の返信も消せるか（チャンネルのオーナー。A-01。DM では false）。
  canDeleteOthers: boolean
  // 「閉じる」・Esc。外側が、場所（URL）から ?thread を外し、開くときに押したボタンへフォーカスを戻す。
  onClose: () => void
  onChannelsStale: () => void
  // 一覧が読めた回数（MessagePane の説明を見る）。
  listStamp: number
  // 返信の表示名を押して出す札の「メッセージを送る」で、DM を開けたとき（F-12・Q-126。会話の列と同じ）。
  onStartedDm?: (conversationId: number, person: { id: number; displayName: string; loginId: string }) => void
}) {
  const headingId = useId()
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusHeading = useCallback(() => focusNoScroll(headingRef.current), [])

  // Esc で閉じる。編集の欄・確かめの窓が開いているときは、そちらの Esc が先（それぞれが preventDefault で知らせる）。
  // 列の中にフォーカスがあるときだけ（会話の列を触っているときの Esc で、スレッドを閉じない）。
  function handleKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) {
      return
    }
    event.preventDefault()
    // スレッドの中の札（MemberCard）も一緒に消える。人が閉じたので、札の「メッセージを送る」からは数え直さない（L-189 の K9）。
    closedByKey()
    onClose()
  }

  return (
    // 中の部品は、決まった名前（key）で置く（要件定義書 Q-296。幅が変わって知らせの枠が出入りしても、ほかを作り直さない）。
    <aside className="ws-thread" aria-labelledby={headingId} onKeyDown={handleKeyDown}>
      <Fragment key="notices">{notices}</Fragment>
      <div key="header" className="ws-thread-header">
        {alone && (
          // 押す・Esc は、並べている時の「閉じる」と同じ（外側が、足した履歴を 1 つ戻すか、置き換えて閉じる）。
          <button type="button" className="back-button" aria-label="会話へ戻る" onClick={onClose}>
            <span aria-hidden="true">←</span>
          </button>
        )}
        <div className="ws-thread-title">
          {/* tabIndex -1：プログラムからフォーカスを移せる（入力欄がないときの、開いたときの行き先など）。 */}
          <h2 id={headingId} ref={headingRef} tabIndex={-1}>
            スレッド
          </h2>
          <p className="sub ws-thread-channel">
            {dmPartner !== null ? (
              // DM は、会話の列の見出しと同じく、相手の表示名（「#」も鍵の印も付けない）。
              <PersonName userId={dmPartner.id} displayName={dmPartner.displayName} loginId={dmPartner.loginId} />
            ) : conversation.isPrivate ? (
              <>
                <span className="lock" role="img" aria-label="プライベート">
                  🔒
                </span>
                {conversation.name}
              </>
            ) : (
              // 「#」と名前の間で改行しないよう、改行しない空白（&nbsp;）でつなぐ。
              <>#&nbsp;{conversation.name}</>
            )}
          </p>
        </div>
        {!alone && (
          <button type="button" className="secondary" aria-label="スレッドを閉じる" onClick={onClose}>
            閉じる
          </button>
        )}
      </div>
      <MessagePane
        key="messages"
        user={user}
        workspaceId={workspaceId}
        conversationId={conversation.id}
        parentId={parentId}
        joined={conversation.joined}
        canDeleteOthers={canDeleteOthers}
        dmPartnerGone={dmPartner !== null && !dmPartner.active}
        // @ の候補（F-18）。返信の中では @channel は使えないので、チャンネルの人数は 0 にしておく（Q-170）。
        // 注意：スレッドの列の親は今は編集できない（Q-119）。親を編集できるようにするときは、本当の人数を渡すこと
        // （0 のままだと、編集で @channel を足しても確かめ（A-10）が出ない）。
        mentionScope={dmPartner !== null ? { kind: 'dm', partner: dmPartner } : { kind: 'channel', name: conversation.name, memberCount: 0 }}
        // スレッドの列の中の「会話の名前」は、この列の見出しに読みかえる（F-14「押したものが消えるとき」）。
        onFocusHeading={focusHeading}
        onChannelsStale={onChannelsStale}
        listStamp={listStamp}
        onStartedDm={onStartedDm}
        jumpTo={jumpTo}
        onJumpSettled={onJumpSettled}
        onOwnSend={onOwnSend}
        onDeleteFailedAway={onDeleteFailedAway}
        awayPlace={awayPlace}
      />
    </aside>
  )
}
