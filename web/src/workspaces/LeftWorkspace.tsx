import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { OnceLink } from '../components/OnceLink.tsx'
import type { KnownChannel } from '../lib/channelNotices.ts'
import { LeftoverFiles } from '../components/LeftoverFiles.tsx'
import { closeLeftovers, collectLeftovers, hasLeftovers, subscribeLeftovers, workspaceLabel, type Leftover, type Leftovers } from '../lib/leftDrafts.ts'
import { focusIsNowhere, focusScreenTop } from '../lib/screenTop.ts'
import { useWorkspaces } from './context.ts'

// キックされた・やめたワークスペースの画面（機能定義書の F-32「退出の画面」、画面設計書の S-05「自分がキックされた・やめた」）、
// と、もう入っていないワークスペースの書きかけの知らせの枠（Q-88）。

// 書きかけの名前の所。チャンネルは「#〇〇」、DM は「〇〇さんとの DM」（F-12）。
function leftoverLabel(l: Leftover): string {
  return l.dm ? `${l.name}さんとの DM` : `#${l.name}`
}

// 選んでコピーできる、書き換えられない入力。押すと全部を選ぶ（コピーしやすいように）。
function CopyText({ label, hintId, text }: { label: string; hintId: string; text: string }) {
  return (
    <textarea
      readOnly
      aria-label={label}
      aria-describedby={hintId}
      rows={Math.min(Math.max(text.split('\n').length, 2), 6)}
      value={text}
      onFocus={(e) => e.currentTarget.select()}
    />
  )
}

// 残っている書きかけの全部（会話ごとの分と「チャンネルを作る」の分）と「閉じる」。
// 退出の画面（会話の画面から・設定の画面から）と、ほかのワークスペースの知らせの、3 つの場所が使う：
// 見せる物と「閉じる」で隠れる物が、場所ごとにちがわないように（T12）。
function LeftoverFields({
  userId,
  workspaceId,
  id,
  leftovers,
  hint,
}: {
  userId: number
  workspaceId: number
  id: string
  leftovers: Leftovers
  // 頭の文。null なら出さない。
  hint: string | null
}) {
  const { talks, channelText } = leftovers
  const hintId = `${id}-hint-${workspaceId}`
  const channelId = `${id}-channel-draft-${workspaceId}`
  return (
    <>
      {hint !== null && (
        <div className="leftover">
          <p id={hintId}>{hint}</p>
          {talks.map((l) => (
            <div key={l.conversationId} className="leftover-item">
              <p className="leftover-name">{leftoverLabel(l)}</p>
              {l.text !== '' && <CopyText label={`${leftoverLabel(l)} の書きかけの文`} hintId={hintId} text={l.text} />}
              <LeftoverFiles names={l.fileNames} />
            </div>
          ))}
        </div>
      )}
      {channelText !== '' && (
        // 設定の画面の A-02 と同じ文と形（Q-311）。
        <div className="leftover">
          <p id={channelId}>「チャンネルを作る」に入れてあった文です。要るときは、コピーしてください。</p>
          <CopyText label="チャンネルを作るの書きかけ" hintId={channelId} text={channelText} />
        </div>
      )}
      {/* 消さずに隠すだけなので、サーバーに確かめない（T11）。隠れたあとのフォーカスは useLeftovers が見る。 */}
      <button type="button" className="secondary" onClick={() => closeLeftovers(userId, workspaceId)}>
        閉じる
      </button>
    </>
  )
}

// 残っている書きかけ。写しを持たず、いつも今の覚えと「閉じた印」から出す（T12・Z11）。
// visible が false の間は、残っていても「出していない」と数える（左の一覧にまた出たワークスペースの知らせ）。
function useLeftovers(userId: number, workspaceId: number, visible: boolean, extra?: ReadonlyMap<number, KnownChannel>): Leftovers | null {
  // 中身が同じなら描き直さないように、文字にして比べる。
  const read = useCallback(() => {
    const now = visible ? collectLeftovers(userId, workspaceId, extra) : null
    return now !== null && hasLeftovers(now) ? JSON.stringify(now) : null
  }, [userId, workspaceId, visible, extra])
  const text = useSyncExternalStore(subscribeLeftovers, read)
  // 出ていた欄が消えた（「閉じる」・空になった・一覧にまた出た）：書き直したあとに見て、行き場がなくなっていた時だけ、見出しへ移す。
  // 理由では分けない。入力欄などほかの所にいる人は、動かさない（T16 の①②・Z7）。
  const shownRef = useRef(false)
  useLayoutEffect(() => {
    if (shownRef.current && text === null && focusIsNowhere()) {
      focusScreenTop()
    }
    shownRef.current = text !== null
  }, [text])
  return useMemo(() => (text === null ? null : (JSON.parse(text) as Leftovers)), [text])
}

// 退出の画面。一覧の列と会話の列の代わりに出す（ワークスペースの列は、外側が出したままにする）。
export function LeftWorkspaceView({
  userId,
  workspaceId,
  reason,
  name,
  knownChannels,
}: {
  userId: number
  workspaceId: number
  // kicked：キックされた。left：自分でやめた（ほかのタブで）。
  reason: 'kicked' | 'left'
  // 画面が知っていたワークスペースの名前。知らなければ null（名前なしの文にする）。
  name: string | null
  // 画面が手元に持っている「見たことのあるチャンネル」（タブに書けなかった分も、書きかけを拾うため）。
  knownChannels?: ReadonlyMap<number, KnownChannel>
}) {
  const { state } = useWorkspaces()
  const leftovers = useLeftovers(userId, workspaceId, true, knownChannels)
  const headingRef = useRef<HTMLHeadingElement>(null)

  // 画面が切り替わったら、フォーカスを見出しへ移す（フォーカスのあった入力欄・ボタンは、会話の列ごと消えるため）。
  useLayoutEffect(() => {
    headingRef.current?.focus()
  }, [])

  const title =
    reason === 'kicked'
      ? name === null
        ? 'このワークスペースから退出になりました'
        : `「${name}」から退出になりました`
      : name === null
        ? 'このワークスペースをやめました'
        : `「${name}」をやめました`

  // 移り先：ほかに入っているワークスペースのうち、一番前に入ったもの。なければ「新しいワークスペースを作る」。
  // 一覧をまだ読めていないときは、どちらも出さない（「0 個」とまちがえて、作る画面に誘わない）。
  const others = state.status === 'ready' ? state.workspaces.filter((w) => w.id !== workspaceId) : null

  return (
    // 中の部品は、決まった名前（key）で置く（要件定義書 Q-296）。
    <section className="ws-main ws-notice ws-left">
      {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる。 */}
      <h1 key="title" ref={headingRef} tabIndex={-1} className="ws-left-title">
        {title}
      </h1>
      <Fragment key="next">
        {others !== null &&
          (others.length > 0 ? (
            <p>
              <OnceLink to={`/w/${others[0].id}`}>「{others[0].name}」へ移る</OnceLink>
            </p>
          ) : (
            <p>
              <OnceLink to="/workspaces/new">新しいワークスペースを作る</OnceLink>
            </p>
          ))}
      </Fragment>
      <Fragment key="leftovers">
        {leftovers !== null && (
          <div className="info-box">
            <LeftoverFields
              userId={userId}
              workspaceId={workspaceId}
              id="left-ws"
              leftovers={leftovers}
              hint={leftovers.talks.length === 0 ? null : '書きかけの文がありました。もう送れないため、要るときは、コピーしてください。'}
            />
          </div>
        )}
      </Fragment>
    </section>
  )
}

// もう入っていないワークスペースの書きかけの知らせの枠 1 つ（Q-88）。
// 左の一覧にまた出た時も、外側は部品を外さずに visible を false にする：消えたあとのフォーカスを、同じ見張りで見るため（T16 の②）。
export function LeftDraftsNotice({ userId, workspaceId, name, visible }: { userId: number; workspaceId: number; name: string | null; visible: boolean }) {
  const leftovers = useLeftovers(userId, workspaceId, visible)
  if (leftovers === null) {
    return null
  }
  return (
    <div className="info-box channel-notice">
      {/* 自分の操作で出たものではないので、フォーカスは移さない（画面設計書の S-05）。 */}
      <LeftoverFields
        userId={userId}
        workspaceId={workspaceId}
        id="left-drafts"
        leftovers={leftovers}
        hint={`${workspaceLabel(name)}には、もう入っていないため、書きかけの文を送れません。要るときは、コピーしてください。`}
      />
    </div>
  )
}
