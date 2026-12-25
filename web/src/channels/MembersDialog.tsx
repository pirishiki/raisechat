import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { PersonName } from '../components/PersonName.tsx'
import { useNameOf } from '../lib/roster.tsx'
import { fetchChannelMembers, inviteToChannel, type ChannelMembers, type Person } from '../api/channels.ts'
import { isAbortError } from '../api/client.ts'
import { actionErrorMessage } from '../lib/actionError.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayDone } from '../awayNotice/context.ts'
import { useAwayFailure } from '../awayNotice/useAwayFailure.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { ModalLayer } from '../components/ModalLayer.tsx'
import { useInertOutside } from '../lib/useInertOutside.ts'

// 「プライベートチャンネルへの招待」の窓（F-23・Q-60。画面設計書の S-05）。
// 入っている人の一覧と、招待できる人（まだ入っていない、ワークスペースのメンバー）の一覧を出す。
// 出すのは、プライベートチャンネルで、自分が入っているときだけ（呼ぶ側が決める）。

type ListState =
  | { status: 'loading' }
  | { status: 'ready'; list: ChannelMembers }
  | { status: 'error'; failure: LoadFailure }

export function MembersDialog({
  workspaceId,
  conversationId,
  channelName,
  onClose,
  onMoved,
  onChanged,
}: {
  workspaceId: number
  conversationId: number
  channelName: string
  // 閉じる。呼ぶ側が、フォーカスを「メンバー 〇 人」のボタンへ戻す。
  onClose: () => void
  // 画面ごと移った（戻る・進む・通知・切り替え）ので閉じる（U-05 ④・Q-315）。
  // 移った先の画面からフォーカスを奪わないように、onClose（ボタンへ戻す）とは分ける。
  onMoved: () => void
  // 人が増えた・チャンネルの様子が違っていたときに呼ぶ（呼ぶ側が、チャンネルの一覧を読み直す）。
  onChanged: () => void
}) {
  // 知らせの文の名前も、名簿の今の表示名にする（F-03「反映」）。
  const nameOf = useNameOf()
  const [state, setState] = useState<ListState>({ status: 'loading' })
  const [error, setError] = useState<string | null>(null)
  // うまくいった操作の知らせ（読み上げる道具に伝える）。
  const [notice, setNotice] = useState('')
  // 招待の返事を待っている相手の番号（表示用と、2 回押しを止める用）。
  const [invitingIds, setInvitingIds] = useState<number[]>([])
  const invitingRef = useRef(new Set<number>())

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったか（窓は閉じる）を見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」）。
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()
  useCloseOnMove(onMoved)
  // 一覧を 1 回でも読めたか。
  const loadedRef = useRef(false)
  const headingRef = useRef<HTMLHeadingElement>(null)

  const read = (signal: AbortSignal): Promise<ReadOutcome> =>
    fetchChannelMembers(workspaceId, conversationId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          loadedRef.current = true
          setState({ status: 'ready', list: result.data })
          return 'ok'
        }
        const err = result.error
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
          // もう読めない（抜けた・削除された）。窓を閉じて、外側に、チャンネルの一覧を読み直してもらう。
          onChanged()
          onClose()
          return 'stop'
        }
        // 読めなかった。前に読めた一覧があれば、それを出し続ける。
        const failure = loadFailureOf(err.kind === 'http' ? err.code : undefined)
        setState((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure }))
        // 前に読めていれば、間を空けて聞き直す（知らせが来たのに、古いまま黙って残さない。Q-586）。
        // 読めなかった画面には「もう一度試す」が出ているので、自分からは聞き直さない。
        return rereadOutcome(loadedRef.current, err)
      })
      .catch((err: unknown): ReadOutcome => {
        if (signal.aborted || isAbortError(err)) {
          return 'stop'
        }
        setState((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure: 'network' }))
        return loadedRef.current ? 'retry' : 'stop'
      })
  const reader = useSpreadReader({ part: 'channelMembers', read })
  // 待たずに今読む（最初の 1 回・自分の操作のあと・もう一度試す）。前の読みは捨てる（古い答えで、新しい答えを上書きしない）。
  const load = useCallback(() => {
    void reader.now()
  }, [reader])

  // 待ち・やめる・片づけは、共通の部品（useSpreadReader）がする。ここは、最初の 1 回を読むだけ。
  useEffect(() => {
    load()
  }, [load, workspaceId, conversationId])

  // 開いたら、フォーカスを見出しへ移す（読み上げる道具が、何の窓かを読む）。
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  // フォーカスのあった行が、押していないのに消えた（ほかの人がその人を招待した・読み直したら候補から外れていた）。
  // フォーカスがどこにもなくなると、Esc も Tab も、この窓に届かなくなる。画面を書き直すたびに確かめて、見出しへ戻す。
  // 「窓の外にある」ときも戻す（窓が開いている間、フォーカスは窓の中にあるはず）。
  const dialogRef = useRef<HTMLDivElement>(null)
  // 開いている間、後ろの画面を inert にする（読み上げ・Tab・押しで後ろへ届かない。U-05 ⑥・Q-336）。
  useInertOutside(dialogRef)
  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.contains(document.activeElement)) {
      headingRef.current?.focus()
    }
  })

  // ほかの人が入った・抜けた・招待したときは、すぐ届く知らせで、一覧を読み直す。
  // ワークスペースからキックされた・やめた人（members の知らせ。Q-84）も、チャンネルから外れるので読み直す
  // （読み直さないと、もういない人が「入っている人」「招待できる人」に残り、押すと断られる）。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      if (
        event.type === 'resync' ||
        ((event.type === 'channels' || event.type === 'members') && event.workspaceId === workspaceId)
      ) {
        reader.soon(isReconnect(event))
      }
    })
  }, [subscribe, workspaceId, reader])

  async function handleInvite(person: Person) {
    if (invitingRef.current.has(person.id)) {
      return
    }
    invitingRef.current.add(person.id)
    setInvitingIds((prev) => [...prev, person.id])
    setError(null)
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 文の名前は、押したときの名簿の名前。鍵はチャンネルと人ごと（4.8 操作の表）。
    const awayKey = `invite-channel:${conversationId}:${person.id}`
    const awayLead = `#${channelName} に ${nameOf(person.id, person.displayName)}さん を招待できませんでした。`
    try {
      const result = await inviteToChannel(workspaceId, conversationId, person.id)
      if (result.ok) {
        doneAway(awayKey)
      }
      if (result.ok && away()) {
        // 離れたあとに招待できた：画面もフォーカスも動かさず、一覧だけ直す（U-02）。
        onChanged()
        return
      }
      if (result.ok) {
        // 相手を、「招待できる人」から「入っている人」へ移す。
        setState((prev) =>
          prev.status === 'ready'
            ? {
                status: 'ready',
                list: {
                  members: prev.list.members.some((m) => m.id === person.id)
                    ? prev.list.members
                    : [...prev.list.members, person],
                  candidates: prev.list.candidates.filter((c) => c.id !== person.id),
                },
              }
            : prev,
        )
        setNotice(`${nameOf(person.id, person.displayName)} を招待しました。`)
        // 押したボタンは消える。フォーカスを、見出しへ移す。
        headingRef.current?.focus()
        onChanged()
        // 一覧を聞いている途中だったら、聞き直す（途中の答えは、招待の前のものかもしれない）。
        if (reader.busy || !loadedRef.current) {
          load()
        }
        return
      }
      const err = result.error
      if (away()) {
        // 後始末（一覧の読み直し）は、離れたあとでも動かす。
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
          onChanged()
        }
        failAway(awayKey, awayLead, err)
        return
      }
      if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'channel_deleted')) {
        // 自分が、もう招待できない（抜けた・削除された）。窓を閉じる。
        onChanged()
        onClose()
        return
      }
      if (err.kind === 'http' && err.code === 'target_not_member') {
        // 相手が、もうワークスペースにいない。一覧を読み直して、候補から外す。
        load()
      }
      setError(actionErrorMessage(err, '招待できませんでした。少ししてから、もう一度試してください。'))
    } catch {
      if (away()) {
        failAway(awayKey, awayLead, null)
      } else {
        setError('招待できませんでした。少ししてから、もう一度試してください。')
      }
    } finally {
      invitingRef.current.delete(person.id)
      if (aliveRef.current) {
        setInvitingIds((prev) => prev.filter((id) => id !== person.id))
      }
    }
  }

  return (
    // 後ろの暗い幕。幕そのものを押したら閉じる（中を押したときは閉じない）。窓は列の外に描く（ModalLayer）。
    <ModalLayer>
      <div
        className="dialog-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            // ブラウザの既定の動き（フォーカスを外して body に落とす）を止める。閉じたあとの戻し先から、外されないように。
            e.preventDefault()
            onClose()
          }
        }}
      >
        <div
          className="dialog"
          ref={dialogRef}
          role="dialog"
          // 窓の中の文字を押したとき、フォーカスを窓に残す（body に落ちると、Esc が窓に届かない）。Tab の止まり場所にはしない。
          tabIndex={-1}
          aria-modal="true"
          aria-labelledby="members-dialog-heading"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onClose()
              return
            }
            if (e.key !== 'Tab') {
              return
            }
            // Tab で、窓の外（後ろの画面）へ出ないようにする。最後のボタンの次は最初へ、最初の前は最後へ回す。
            const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>('button')]
            if (buttons.length === 0) {
              e.preventDefault()
              return
            }
            const first = buttons[0]
            const last = buttons[buttons.length - 1]
            const active = document.activeElement
            if (e.shiftKey && (active === first || !buttons.includes(active as HTMLElement))) {
              e.preventDefault()
              last.focus()
            } else if (!e.shiftKey && active === last) {
              e.preventDefault()
              first.focus()
            }
          }}
        >
          <h2 id="members-dialog-heading" ref={headingRef} tabIndex={-1}>
            #{channelName} のメンバー
          </h2>
          {error !== null && (
            <p role="alert" className="alert-box">
              {error}
            </p>
          )}
          {/* 入れ物は、いつも画面に置いておく（知らせと一緒に足すと、読み上げる道具が読まないことがある）。 */}
          <p role="status" className="sub status-line">
            {notice}
          </p>

          {state.status === 'loading' && (
            <p role="status" className="sub">
              読み込んでいます…
            </p>
          )}
          {state.status === 'error' && (
            <>
              <p role="alert" className="alert-box">
                {loadFailureMessage(state.failure)}
              </p>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  // このボタンは、押すと消える。フォーカスを、見出しへ移す。
                  headingRef.current?.focus()
                  setState({ status: 'loading' })
                  load()
                }}
              >
                もう一度試す
              </button>
            </>
          )}
          {state.status === 'ready' && (
            <>
              <h3 id="members-in-heading">入っている人（{state.list.members.length} 人）</h3>
              <ul className="person-list" aria-labelledby="members-in-heading">
                {state.list.members.map((p) => (
                  <li key={p.id} className="person-row">
                    <span className="person-name person-chip">
                      <PersonAvatar userId={p.id} displayName={p.displayName} loginId={p.loginId} size={24} />
                      <span>
                        <PersonName userId={p.id} displayName={p.displayName} loginId={p.loginId} /> <span className="sub">@{p.loginId}</span>
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
              <h3 id="members-candidates-heading">招待できる人</h3>
              {state.list.candidates.length === 0 ? (
                <p className="sub">招待できる人はいません。</p>
              ) : (
                <ul className="person-list" aria-labelledby="members-candidates-heading">
                  {state.list.candidates.map((p) => {
                    const inviting = invitingIds.includes(p.id)
                    const nameId = `candidate-name-${p.id}`
                    return (
                      <li key={p.id} className="person-row">
                        <span id={nameId} className="person-name person-chip">
                          <PersonAvatar userId={p.id} displayName={p.displayName} loginId={p.loginId} size={24} />
                          <span>
                            <PersonName userId={p.id} displayName={p.displayName} loginId={p.loginId} /> <span className="sub">@{p.loginId}</span>
                          </span>
                        </span>
                        {/* 送っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
                        <button
                          type="button"
                          className="secondary"
                          aria-describedby={nameId}
                          aria-disabled={inviting}
                          onClick={() => void handleInvite(p)}
                        >
                          {inviting ? '招待しています…' : '招待する'}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
          <button type="button" className="secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </ModalLayer>
  )
}
