import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { OnceLink } from '../components/OnceLink.tsx'
import { fetchWorkspace } from '../api/workspaces.ts'
import type { KnownChannel } from '../lib/channelNotices.ts'
import { LeftoverFiles } from '../components/LeftoverFiles.tsx'
import { collectLeftovers, discardLeftovers, type Leftover } from '../lib/leftDrafts.ts'
import { OUTBOX_EVENT, type OutboxDetail } from '../messages/outbox.ts'
import { useWorkspaces } from './context.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useFocusWhenGone } from '../lib/useFocusWhenGone.ts'
import { clearChannelDraft } from '../lib/newChannelDraft.ts'

// キックされた・やめたワークスペースの画面（機能定義書の F-32「退出の画面」、画面設計書の S-05「自分がキックされた・やめた」）、
// と、もう入っていないワークスペースの書きかけの知らせの枠（Q-88）。

// 書きかけの名前の所。チャンネルは「#〇〇」、DM は「〇〇さんとの DM」（F-12）。
function leftoverLabel(l: Leftover): string {
  return l.dm ? `${l.name}さんとの DM` : `#${l.name}`
}

// 残っている書きかけを、チャンネルの名前ごとに出す（Q-81・Q-88）。選んでコピーできる、書き換えられない入力。
function LeftoverList({ leftovers, hintId, hint }: { leftovers: Leftover[]; hintId: string; hint: string }) {
  return (
    <div className="leftover">
      <p id={hintId}>{hint}</p>
      {leftovers.map((l) => (
        <div key={l.conversationId} className="leftover-item">
          <p className="leftover-name">{leftoverLabel(l)}</p>
          {/* 押すと全部を選ぶ（コピーしやすいように）。 */}
          {l.text !== '' && (
            <textarea
              readOnly
              aria-label={`${leftoverLabel(l)} の書きかけの文`}
              aria-describedby={hintId}
              rows={Math.min(Math.max(l.text.split('\n').length, 2), 6)}
              value={l.text}
              onFocus={(e) => e.currentTarget.select()}
            />
          )}
          <LeftoverFiles names={l.fileNames} />
        </div>
      ))}
    </div>
  )
}

// 「閉じる」を押したあと、捨てる前の確かめの結果。
//   discarded：もう入っていないと確かめて、捨てた。
//   member：今は入っている（ほかのタブ・ウィンドウで入り直した）。捨てていない（書きかけは、そのワークスペースで使える）。
//   unknown：確かめられなかった（届かない・サーバーの失敗）。捨てていない。
type CloseResult = 'discarded' | 'member' | 'unknown'

const CLOSE_FAILED = '確かめられませんでした。通信を確かめて、もう一度押してください。'

// 残っている書きかけを持つ。送っている途中だった文が、あとから「送れなかった」と分かって薄いメッセージとして残ったら、読み直す。
function useLeftovers(userId: number, workspaceId: number, extra?: ReadonlyMap<number, KnownChannel>) {
  const [leftovers, setLeftovers] = useState(() => collectLeftovers(userId, workspaceId, extra))
  // 「閉じる」の確かめの返事を待っている間（2 回押しを止める・ボタンの文を変える）と、確かめられなかったときの文。
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const [closeError, setCloseError] = useState<string | null>(null)
  const extraRef = useRef(extra)
  const aliveRef = useAliveRef()
  useEffect(() => {
    const onOutbox = (event: Event) => {
      const detail = (event as CustomEvent<OutboxDetail>).detail
      if (detail.userId === userId) {
        setLeftovers(collectLeftovers(userId, workspaceId, extraRef.current))
      }
    }
    window.addEventListener(OUTBOX_EVENT, onOutbox)
    return () => window.removeEventListener(OUTBOX_EVENT, onOutbox)
  }, [userId, workspaceId])
  // 捨てる前に、今も入っていないかをサーバーに確かめる。
  // 枠・退出の画面を出したあとに、ほかのタブ・ウィンドウで入り直していることがある（招待リンクで入っても、知らせは来ない）。
  // そのまま捨てると、今入っているワークスペースの書きかけが、黙って消える。
  const close = useCallback(async (): Promise<CloseResult | null> => {
    if (closingRef.current) {
      return null
    }
    closingRef.current = true
    setClosing(true)
    setCloseError(null)
    let outcome: CloseResult = 'unknown'
    try {
      const result = await fetchWorkspace(workspaceId)
      if (result.ok) {
        outcome = 'member'
      } else if (
        result.error.kind === 'http' &&
        (result.error.code === 'kicked' || result.error.code === 'left' || result.error.code === 'not_found')
      ) {
        discardLeftovers(userId, workspaceId, extraRef.current)
        outcome = 'discarded'
      }
    } catch {
      // 届かなかった。捨てない。
    } finally {
      closingRef.current = false
    }
    if (!aliveRef.current) {
      // 返事を待つ間に、この画面が片づけられた（ほかのワークスペースへ移った）。続き（画面の読み直しなど）は動かさない。
      // 片づけられた画面の読み直しは、古い写しで、タブの中の知らせを書き直してしまうことがあるため。
      return null
    }
    setClosing(false)
    if (outcome === 'discarded') {
      setLeftovers([])
    } else if (outcome === 'unknown') {
      setCloseError(CLOSE_FAILED)
    }
    return outcome
  }, [userId, workspaceId, aliveRef])
  return { leftovers, close, closing, closeError }
}

// 「閉じる」のボタンと、確かめられなかったときの文。
function CloseButton({
  closing,
  closeError,
  onClick,
}: {
  closing: boolean
  closeError: string | null
  onClick: () => void
}) {
  return (
    <>
      {closeError !== null && (
        <p role="alert" className="alert-box">
          {closeError}
        </p>
      )}
      {/* 確かめている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
      <button type="button" className="secondary" aria-disabled={closing} onClick={onClick}>
        {closing ? '確かめています…' : '閉じる'}
      </button>
    </>
  )
}

// 退出の画面。一覧の列と会話の列の代わりに出す（ワークスペースの列は、外側が出したままにする）。
export function LeftWorkspaceView({
  userId,
  workspaceId,
  reason,
  name,
  knownChannels,
  onStillMember,
  channelDraftText,
}: {
  userId: number
  workspaceId: number
  // kicked：キックされた。left：自分でやめた（ほかのタブで）。
  reason: 'kicked' | 'left'
  // 画面が知っていたワークスペースの名前。知らなければ null（名前なしの文にする）。
  name: string | null
  // 画面が手元に持っている「見たことのあるチャンネル」（タブに書けなかった分も、書きかけを拾うため）。
  knownChannels: ReadonlyMap<number, KnownChannel>
  // 「閉じる」の確かめで、今は入っていると分かったとき（入り直していた）。外側が読み直して、ふだんの画面に戻す。
  onStillMember: () => void
  // 設定の画面（S-07）から退出の画面になったときの、「チャンネルを作る」に入れてあった文（Q-311）。空なら出さない。
  channelDraftText?: string
}) {
  const { state, refresh } = useWorkspaces()
  const { leftovers, close, closing, closeError } = useLeftovers(userId, workspaceId, knownChannels)
  const headingRef = useRef<HTMLHeadingElement>(null)
  // 「チャンネルを作る」の書きかけ。チャンネルの書きかけと同じ「閉じる」で捨てる（捨てたら出さない）。
  // 外側が、タブの中の覚えをそのまま映している（捨てると、ここも空になる）。
  const channelDraft = channelDraftText ?? ''
  // 待っていた「チャンネルを作る」が成功すると、その欄（ほかになければ「閉じる」ごと）が消える。フォーカスがあったら、見出しへ移す。
  const leftoverFocus = useFocusWhenGone(headingRef)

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
        {(leftovers.length > 0 || channelDraft !== '') && (
          <div className="info-box" {...leftoverFocus}>
            {leftovers.length > 0 && (
              <LeftoverList
                leftovers={leftovers}
                hintId={`left-ws-hint-${workspaceId}`}
                hint="書きかけの文がありました。もう送れないため、要るときは、コピーしてください。"
              />
            )}
            {channelDraft !== '' && (
              // 設定の画面の A-02 と同じ文と形（Q-311）。
              <div className="leftover">
                <p id={`left-ws-channel-draft-${workspaceId}`}>「チャンネルを作る」に入れてあった文です。要るときは、コピーしてください。</p>
                <textarea
                  readOnly
                  aria-label="チャンネルを作るの書きかけ"
                  aria-describedby={`left-ws-channel-draft-${workspaceId}`}
                  rows={Math.min(Math.max(channelDraft.split('\n').length, 2), 6)}
                  value={channelDraft}
                  onFocus={(e) => e.currentTarget.select()}
                />
              </div>
            )}
            <CloseButton
              closing={closing}
              closeError={closeError}
              onClick={() => {
                void close().then((outcome) => {
                  if (outcome === 'discarded') {
                    // 「チャンネルを作る」の書きかけも、同じく捨てる（もう作れない）。
                    clearChannelDraft(userId, workspaceId)
                    // 押したボタンは消える。フォーカスを、見出しへ。
                    headingRef.current?.focus()
                  } else if (outcome === 'member') {
                    // 入り直していた。左の一覧と画面を読み直す（書きかけは、ふだんの画面の入力欄に戻る）。
                    refresh()
                    onStillMember()
                  }
                })
              }}
            />
          </div>
        )}
      </Fragment>
    </section>
  )
}

// もう入っていないワークスペースの書きかけの知らせの枠 1 つ（Q-88）。
export function LeftDraftsNotice({
  userId,
  workspaceId,
  name,
  onClosed,
}: {
  userId: number
  workspaceId: number
  name: string | null
  // 「閉じる」を押して、枠を外すとき（外側が、フォーカスを会話の名前へ移し、この枠を外す）。
  // 捨てたとき（もう入っていない）と、捨てずに閉じたとき（入り直していた。書きかけは、そのワークスペースで使える）。
  onClosed: () => void
}) {
  const { refresh } = useWorkspaces()
  const { leftovers, close, closing, closeError } = useLeftovers(userId, workspaceId)
  if (leftovers.length === 0) {
    return null
  }
  const label = name === null ? '前に入っていたワークスペース' : `「${name}」`
  return (
    <div className="info-box channel-notice">
      {/* 自分の操作で出たものではないので、フォーカスは移さない（画面設計書の S-05）。 */}
      <LeftoverList
        leftovers={leftovers}
        hintId={`left-drafts-hint-${workspaceId}`}
        hint={`${label}には、もう入っていないため、書きかけの文を送れません。要るときは、コピーしてください。`}
      />
      <CloseButton
        closing={closing}
        closeError={closeError}
        onClick={() => {
          void close().then((outcome) => {
            if (outcome === 'member') {
              // 入り直していた。左の一覧を読み直す（このワークスペースが、また出る）。
              refresh()
            }
            if (outcome === 'discarded' || outcome === 'member') {
              onClosed()
            }
          })
        }}
      />
    </div>
  )
}
