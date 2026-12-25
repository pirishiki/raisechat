import { useCallback, useEffect, useRef, useState } from 'react'
import { PersonName } from '../components/PersonName.tsx'
import { isAbortError } from '../api/client.ts'
import { fetchPeople, startDm, type Person } from '../api/dms.ts'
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

// 「DM を始める」の窓（機能定義書の F-12「始め方」「相手を選べる人」、画面設計書の S-05「DM を始める」）。
// 今のメンバーのうち自分でない人を、1 人 1 つのボタンで並べる。押すと DM を開く。

type ListState =
  | { status: 'loading' }
  | { status: 'ready'; people: Person[] }
  | { status: 'error'; failure: LoadFailure }

const START_FAILED = 'DM を始められませんでした。少ししてから、もう一度試してください。'

export function StartDmDialog({
  workspaceId,
  selfId,
  onClose,
  onMoved,
  onStarted,
  onWorkspaceStale,
  opener,
}: {
  workspaceId: number
  // 自分の番号（一覧から外す）。
  selfId: number
  // 閉じる。呼ぶ側が、フォーカスを「+」へ戻す。
  onClose: () => void
  // 画面ごと移った（戻る・進む・通知・切り替え）ので閉じる（U-05 ④・Q-315）。
  // 移った先の画面からフォーカスを奪わないように、onClose（「+」へ戻す）とは分ける。
  onMoved: () => void
  // DM を開けた。person は相手。呼ぶ側が、一覧を読み直して、その DM へ移る（入力欄へのフォーカスも、呼ぶ側が頼む）。
  onStarted: (conversationId: number, person: Person) => void
  // 自分がワークスペースにいない・見つからないと分かった。呼ぶ側が、ワークスペースを読み直す（退出の画面になる）。
  onWorkspaceStale: () => void
  // 開いた「+」（一覧の列の中）。閉じたとき、その列が隠れていたら、フォーカスは今出ている画面の見出しへ（4.12）。
  opener: () => Element | null
}) {
  const [state, setState] = useState<ListState>({ status: 'loading' })
  const [error, setError] = useState<string | null>(null)
  // 返事を待っている相手の番号。待っている間は、ほかのボタンも押せない（2 つ開かないように）。
  const [startingId, setStartingId] = useState<number | null>(null)
  const startingRef = useRef(false)

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったか（窓は閉じる）を見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」）。
  const takeTicket = usePlaceTicket()
  const failAway = useAwayFailure()
  // 同じ鍵の操作が成功したら、枠の古い失敗の知らせを消す（Q-345 の 4）。
  const doneAway = useAwayDone()
  // 候補を 1 回でも読めたか。
  const loadedRef = useRef(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  // 開いている間、後ろの画面を inert にする（読み上げ・Tab・押しで後ろへ届かない。U-05 ⑥・Q-336）。
  useInertOutside(dialogRef)
  useCloseOnMove(onMoved)

  const read = (signal: AbortSignal): Promise<ReadOutcome> =>
    fetchPeople(workspaceId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          loadedRef.current = true
          setState({ status: 'ready', people: result.data.filter((p) => p.id !== selfId) })
          return 'ok'
        }
        const err = result.error
        if (err.kind === 'http' && (err.code === 'not_found' || err.code === 'kicked' || err.code === 'left')) {
          // 自分が、もうこのワークスペースにいない。窓を閉じて、外側にワークスペースを読み直してもらう。
          onWorkspaceStale()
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
  const reader = useSpreadReader({ part: 'startDm', read })
  // 待たずに今読む（最初の 1 回・自分の操作のあと・もう一度試す）。前の読みは捨てる（古い答えで、新しい答えを上書きしない）。
  const load = useCallback(() => {
    void reader.now()
  }, [reader])

  // 待ち・やめる・片づけは、共通の部品（useSpreadReader）がする。ここは、最初の 1 回を読むだけ。
  useEffect(() => {
    load()
  }, [load, workspaceId])

  // 開いたら、フォーカスを見出しへ移す（読み上げる道具が、何の窓かを読む）。
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  // フォーカスのあった行が、押していないのに消えた（相手がやめて、読み直したら候補から外れた）。
  // フォーカスが窓の外へ出ると、Esc も Tab も届かなくなる。画面を書き直すたびに確かめて、見出しへ戻す。
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog !== null && !dialog.contains(document.activeElement)) {
      headingRef.current?.focus()
    }
  })

  // メンバーが変わった（キック・やめる・入り直す）ときは、すぐ届く知らせで読み直す。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === 'resync' || (event.type === 'members' && event.workspaceId === workspaceId)) {
        reader.soon(isReconnect(event))
      }
    })
  }, [subscribe, workspaceId, reader])

  async function handleStart(person: Person) {
    if (startingRef.current) {
      return
    }
    startingRef.current = true
    setStartingId(person.id)
    setError(null)
    const stillHere = takeTicket()
    // 窓が閉じた・画面ごと移ったか（どちらも、窓の中には出せない）。
    const away = () => !aliveRef.current || !stillHere()
    const awayKey = `start-dm:${workspaceId}:${person.id}`
    const awayLead = `${person.displayName}さんとの DM を始められませんでした。`
    try {
      const result = await startDm(workspaceId, person.id)
      if (result.ok) {
        doneAway(awayKey)
        if (away()) {
          // 離れたあとに始められた：移さず、一覧に足すだけ（ワークスペースを読み直す。U-02・4.8 操作の表）。
          onWorkspaceStale()
          return
        }
        onStarted(result.data, person)
        return
      }
      const err = result.error
      // not_found：自分が、このワークスペースのメンバーでない（相手がいないときは、どの場合も target_not_member。Q-136）。
      // 読み直し（後始末）は、離れたあとでも必ず動かす（4.8「返事の結果ごとの決まり」）。
      if (err.kind === 'http' && (err.code === 'kicked' || err.code === 'left' || err.code === 'not_found')) {
        onWorkspaceStale()
        if (away()) {
          failAway(awayKey, awayLead, err)
          return
        }
        onClose()
        return
      }
      if (away()) {
        failAway(awayKey, awayLead, err)
        return
      }
      if (err.kind === 'http' && err.code === 'target_not_member') {
        // 相手が、もうワークスペースにいない。押したボタンは読み直しで消えるので、フォーカスを見出しへ移してから読み直す。
        headingRef.current?.focus()
        load()
      }
      setError(actionErrorMessage(err, START_FAILED))
    } catch {
      if (away()) {
        failAway(awayKey, awayLead, null)
      } else {
        setError(START_FAILED)
      }
    } finally {
      startingRef.current = false
      if (aliveRef.current) {
        setStartingId(null)
      }
    }
  }

  const waiting = startingId !== null

  return (
    // 後ろの暗い幕。幕そのものを押したら閉じる（中を押したときは閉じない）。窓は列の外に描く（ModalLayer）。
    <ModalLayer opener={opener}>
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
          aria-labelledby="start-dm-heading"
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
          <h2 id="start-dm-heading" ref={headingRef} tabIndex={-1}>
            DM を始める
          </h2>
          {error !== null && (
            <p role="alert" className="alert-box">
              {error}
            </p>
          )}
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
          {state.status === 'ready' &&
            (state.people.length === 0 ? (
              <p className="sub">DM を送れる人はいません。</p>
            ) : (
              <>
                {/* 待っている間の理由。ほかのボタンに結び付ける（押せない理由が、読み上げで分かるように。Q-92 と同じ形）。 */}
                {waiting && (
                  <p id="start-dm-waiting" className="sub">
                    返事を待っている間は、ほかの操作はできません。
                  </p>
                )}
                <ul className="person-list" aria-labelledby="start-dm-heading">
                  {state.people.map((p) => {
                    const mine = startingId === p.id
                    return (
                      <li key={p.id} className="person-row">
                        {/* 待っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
                        <button
                          type="button"
                          className="person-pick"
                          aria-disabled={waiting}
                          aria-describedby={waiting && !mine ? 'start-dm-waiting' : undefined}
                          onClick={() => void handleStart(p)}
                        >
                          {mine ? (
                            '開いています…'
                          ) : (
                            <>
                              <PersonName userId={p.id} displayName={p.displayName} loginId={p.loginId} /> <span className="sub">@{p.loginId}</span>
                            </>
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </>
            ))}
          <button type="button" className="secondary" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </ModalLayer>
  )
}
