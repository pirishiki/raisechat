import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { PersonAvatar } from '../components/PersonAvatar.tsx'
import { PersonName } from '../components/PersonName.tsx'
import { SteadyText } from '../components/SteadyText.tsx'
import { useNameOf } from '../lib/roster.tsx'
import { isAbortError, type ApiError } from '../api/client.ts'
import { fetchMembers, kickMember, transferOwner, type WorkspaceMember } from '../api/members.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { loadFailureMessage, loadFailureOf, type LoadFailure } from '../lib/messages.ts'
import { useRetryOnReturn } from '../lib/useRetryOnReturn.ts'
import { isReconnect } from '../realtime/connection.ts'
import { useRealtime } from '../realtime/context.ts'
import { rereadOutcome, type ReadOutcome } from '../lib/spreadReader.ts'
import { useSpreadReader } from '../lib/useSpreadReader.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useFocusLockedRow, useKeptRows } from '../lib/useKeptRows.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { personLabel, useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { useWorkspaces } from '../workspaces/context.ts'

// S-07 ワークスペースの設定の「メンバー」のまとまり（機能定義書の F-32 キック・A-02 オーナーを譲る、画面設計書の S-07）。
//
// 一覧は、このまとまりが自分で読む（開いたとき・タブに戻ったとき・members の知らせが届いたとき）。
// 自分がオーナーでなくなっていた（ほかのタブで譲った・キックされた）と分かったら、外側に知らせる（外側が、画面ごと変える。Q-87）。

// 確かめを出している行と、その種類。key は、確かめを開いたときに作る合言葉（Q-90）。
// 届かなかったときの押し直しでは、同じ合言葉を送る（サーバーが「もう済んでいる」と分かるように）。
type Confirm = { id: number; kind: 'kick' | 'transfer'; key: string }

// 返事を待っている間に、ほかの行のボタンに添える理由（押しても何も起きない理由を、読み上げる道具にも伝える）。
// 待っている行の「やめる」にも結び付ける（返事を待つ間は、取り消しも効かないため）。
const MEMBER_BUSY_HINT = '返事を待っている間は、ほかの操作はできません。'

// 行そのものは、useKeptRows が持つ。
type ListState =
  | { status: 'loading' }
  | { status: 'ready' }
  | { status: 'error'; failure?: LoadFailure }

// 自分がオーナーでない・メンバーでないことを表す答え（外側が、画面を読み直す）。
function lostOwnership(code: string): boolean {
  return code === 'not_owner' || code === 'not_found' || code === 'kicked' || code === 'left'
}

export function MemberSection({
  workspaceId,
  workspaceName,
  onLostOwnership,
  onTransferred,
}: {
  workspaceId: number
  // 離れたあとの知らせの文に使う名前（画面設計書 4.8 操作の表）。
  workspaceName: string
  // オーナーでなくなっていたと分かったときに呼ぶ（外側が、ワークスペースを読み直す）。
  onLostOwnership: () => void
  // この画面で譲れたときに呼ぶ（外側が、「譲りました」の画面に変える）。name は、譲った相手の表示名。
  onTransferred: (name: string) => void
}) {
  // 確かめ・知らせの文の名前も、名簿の今の表示名にする（F-03「反映」）。
  const nameOf = useNameOf()
  const [list, setList] = useState<ListState>({ status: 'loading' })
  // 行。「退出させる」「譲る」を押した行は、この画面を開いている間、同じ場所に残す（L-203）。
  const keep = useKeptRows<WorkspaceMember>()
  // うまくいった操作の知らせ（読み上げる道具に伝える）。
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState<Confirm | null>(null)
  // 最後に開いた確かめの種類（閉じたあとに、どちらのボタンへフォーカスを戻すかに使う）。
  const lastKindRef = useRef<Confirm['kind']>('kick')
  // 譲ろうとした人。その人がいなくなっていても「退出させました」とは出さない（退出させたのではないため）。
  const [transferIds, setTransferIds] = useState<readonly number[]>([])
  // 返事を待っている行の番号（表示用と、2 回押しを止める用。待っている間は、ほかの行の操作もしない）。
  const [busyId, setBusyId] = useState<number | null>(null)
  const busyRef = useRef<number | null>(null)

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」。Q-334）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()
  // 離れたあとに譲れたとき、ワークスペースの一覧の「オーナー」の印を直すため。
  const { refresh: refreshWorkspaces } = useWorkspaces()

  // フォーカスの行き先に使う部品と印。
  const sectionRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  // 「もう一度試す」を押したあと、フォーカスを見出しへ移す印。
  const toHeadingRef = useRef(false)
  // フォーカスが最後にあった行の番号（行の外・どこにもないときは null）。
  const focusRowRef = useRef<number | null>(null)

  // ---- 一覧の読み込み ----
  // 一覧を 1 回でも読めたか。
  const loadedRef = useRef(false)
  const read = (signal: AbortSignal): Promise<ReadOutcome> => {
    const startedAt = keep.tick()
    return fetchMembers(workspaceId, signal)
      .then((result): ReadOutcome => {
        if (signal.aborted) {
          return 'stop'
        }
        if (result.ok) {
          loadedRef.current = true
          setList({ status: 'ready' })
          keep.read(result.data, startedAt)
          return 'ok'
        }
        const err = result.error
        if (err.kind === 'http' && lostOwnership(err.code)) {
          onLostOwnership()
          return 'stop'
        }
        // 読めなかった。前に読めた一覧があれば、それを出し続ける（後ろの読み直しの失敗で、一覧を消さない）。
        const failure = loadFailureOf(err.kind === 'http' ? err.code : undefined)
        setList((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure }))
        // 前に読めていれば、間を空けて聞き直す（知らせが来たのに、古いまま黙って残さない。Q-586）。
        // 読めなかった画面には「もう一度試す」が出ているので、自分からは聞き直さない。
        return rereadOutcome(loadedRef.current, err)
      })
      .catch((err: unknown): ReadOutcome => {
        if (signal.aborted || isAbortError(err)) {
          return 'stop'
        }
        setList((prev) => (prev.status === 'ready' ? prev : { status: 'error', failure: 'network' }))
        return loadedRef.current ? 'retry' : 'stop'
      })
  }
  const reader = useSpreadReader({ part: 'members', read })
  // 待たずに今読む（最初の 1 回・自分の操作のあと・もう一度試す）。前の読みは捨てる（古い答えで、新しい答えを上書きしない）。
  const load = useCallback(() => {
    void reader.now()
  }, [reader])

  // 待ち・やめる・片づけは、共通の部品（useSpreadReader）がする。ここは、最初の 1 回を読むだけ。
  useEffect(() => {
    load()
  }, [load, workspaceId])

  const retry = useCallback(() => {
    // 「もう一度試す」は押すと消える。フォーカスを見出しへ移す。
    toHeadingRef.current = true
    setList({ status: 'loading' })
    load()
  }, [load])
  // 読めなかったまま止まっているときは、タブに戻ってきたときに、自分から読み直す。読めているときも、後ろで読み直す。
  const retryQuietly = useCallback(() => load(), [load])
  useRetryOnReturn(true, retryQuietly)

  // キックされた・やめた・譲られた（ほかのタブ・ほかの人）は、すぐ届く知らせで読み直す（Q-84）。
  const { subscribe } = useRealtime()
  useEffect(() => {
    return subscribe((event) => {
      if (event.type === 'resync' || (event.type === 'members' && event.workspaceId === workspaceId)) {
        reader.soon(isReconnect(event))
      }
    })
  }, [subscribe, workspaceId, reader])

  const members = keep.rows

  // 確かめを出している行が、一覧から消えたら（ほかのタブで退出させた・相手がやめた）、確かめも閉じる。
  const confirmVisible = confirm !== null && members.some((m) => m.id === confirm.id && !m.isOwner) && keep.shapeOf(confirm.id) !== 'locked'
  if (confirm !== null && !confirmVisible && list.status === 'ready') {
    setConfirm(null)
  }

  // ---- フォーカス ----
  // 押した行が押せない形になったら、同じ行の押したボタンへ（チャンネルのまとまりと同じ決まり）。
  useFocusLockedRow(confirm?.id ?? null, keep.shapeOf, (id) =>
    sectionRef.current?.querySelector<HTMLElement>(`button[data-member-action="${lastKindRef.current}:${id}"]`),
  )
  // 書き直した直後（useLayoutEffect）に移す。あとで移すと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （全部のテストを同時に動かして重いと、その間を見て落ちることがあった。読み上げの人にも、その間は場所が分からない）。
  useLayoutEffect(() => {
    let toHeading = toHeadingRef.current
    toHeadingRef.current = false
    // フォーカスがあった行が、押していないのに消えた。フォーカスがどこにもなくなっていたら、見出しへ移す。
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-member-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      toHeading ||= document.activeElement === null || document.activeElement === document.body
    }
    if (toHeading) {
      headingRef.current?.focus()
    }
  })

  function openConfirm(next: Omit<Confirm, 'key'>) {
    if (busyRef.current !== null) {
      // 返事を待っている間は開かない（理由は、ボタンに結び付けた 1 行に出ている）。
      return
    }
    setNotice('')
    lastKindRef.current = next.kind
    setConfirm({ ...next, key: newClientKey() })
  }

  // 確かめを閉じる（やめる・Esc・画面ごと移った）。返事待ちの間のやめる・Esc は、ConfirmBox が止める。
  function closeConfirm() {
    setConfirm(null)
  }

  // 失敗の返事の後始末（離れたあとでも動かす）。相手がもういない・自分がオーナーでなくなっていたときは、読み直す。
  function afterFailure(err: ApiError) {
    if (err.kind === 'http' && err.code === 'client_key_mismatch') {
      // 合言葉が取り違えになっていた（ふだんは起きない）。同じ合言葉で押し続けても通らないので、作り直す。
      setConfirm((prev) => (prev === null ? prev : { ...prev, key: newClientKey() }))
    }
    if (err.kind === 'http' && err.code === 'target_not_member') {
      load()
    } else if (err.kind === 'http' && lostOwnership(err.code)) {
      onLostOwnership()
    }
  }

  async function run(member: WorkspaceMember, kind: 'kick' | 'transfer', key: string) {
    if (busyRef.current !== null) {
      return
    }
    busyRef.current = member.id
    setBusyId(member.id)
    // 押した時から、行を同じ場所に残す（返事より先に、読み直しで一覧から消えることがある。Q-1075）。
    keep.press(member.id)
    setTransferIds((prev) => (kind === 'transfer' ? [...prev, member.id] : prev.filter((id) => id !== member.id)))
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    // 文の名前は、押したときの名簿の名前。
    const who = personLabel(nameOf(member.id, member.displayName), member.loginId)
    const awayOp = beginAway(`${kind}:${workspaceId}:${member.id}`)
    const lead =
      kind === 'kick'
        ? { place: `『${workspaceName}』から `, head: `${who} を退出させられませんでした。` }
        : { place: `『${workspaceName}』の`, head: `オーナーを ${who} に譲れませんでした。` }
    try {
      const result =
        kind === 'kick'
          ? await kickMember(workspaceId, member.id, key)
          : await transferOwner(workspaceId, member.id, key)
      if (!result.ok) {
        awayOp.fail(lead, result.error)
        // 相手がもういない：行は押せない形で残す。
        const gone = result.error.kind === 'http' && result.error.code === 'target_not_member'
        keep.settle(member.id, gone ? 'gone' : 'failed', keep.tick())
        afterFailure(result.error)
        return
      }
      awayOp.done()
      if (kind === 'transfer') {
        // 一覧の「オーナー」の印を直す（設定の画面がもうなくても。4.8 操作の表）。
        refreshWorkspaces()
        // 外側（設定の画面）が「譲りました」に変える。返事より先に届いた members の知らせで読み直して、
        // 設定の画面が「オーナーではなくなった」に替わり、この部品が片づけられていても、外側はまだ同じ場所にある（Q-87）。
        // 離れていたら、外側（設定の画面）ももうないので、何も変わらない（画面もフォーカスも動かさない。U-02）。
        // 外側が、画面ごと「譲りました」に変える（フォーカスも、外側が移す）。
        onTransferred(nameOf(member.id, member.displayName))
        return
      }
      // 行は同じ場所のまま「退出させました」に替わる（フォーカスは useFocusLockedRow が、その行のボタンへ置く）。
      keep.settle(member.id, 'done', keep.tick())
      setConfirm((prev) => (prev?.id === member.id ? null : prev))
      if (away()) {
        // 離れたあとに退出させられた：画面もフォーカスも動かさない（一覧は、次に開いたときに読む）。
        return
      }
      setNotice(`${nameOf(member.id, member.displayName)}さんを退出させました。`)
      load()
    } catch {
      awayOp.fail(lead, null)
      keep.settle(member.id, 'failed', keep.tick())
    } finally {
      busyRef.current = null
      if (aliveRef.current) {
        setBusyId(null)
      }
    }
  }

  return (
    <section
      ref={sectionRef}
      className="settings-section"
      aria-labelledby="members-heading"
      // フォーカスが、どの行にあるかを覚える（その行が消えたときに、行き先を決めるため）。
      onFocus={(e) => {
        const row = e.target.closest('li[data-member-id]')
        focusRowRef.current = row === null ? null : Number(row.getAttribute('data-member-id'))
      }}
    >
      <div className="settings-heading-row">
        {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（行が消えたあとの行き先）。 */}
        <h2 id="members-heading" ref={headingRef} tabIndex={-1}>
          メンバー
        </h2>
        {list.status === 'ready' && <p className="limit-count sub">（{keep.count} 人）</p>}
      </div>

      {/* 退出させたことは、行の「退出させました」で見えるので、読み上げだけ（下の行を動かさない。Q-1037）。
          入れ物は、いつも画面に置いておく（知らせと一緒に足すと、読み上げる道具が読まないことがある）。 */}
      <p role="status" className="visually-hidden">
        {notice}
      </p>

      {list.status === 'loading' && <p className="sub">読み込んでいます…</p>}
      {list.status === 'error' && (
        <>
          <p role="alert" className="alert-box">
            {loadFailureMessage(list.failure)}
          </p>
          <button type="button" className="secondary" onClick={retry}>
            もう一度試す
          </button>
        </>
      )}
      {list.status === 'ready' && (
        <>
          <ul className="invite-list">
            {members.map((m) => {
              const nameId = `member-name-${m.id}`
              const busy = busyId === m.id
              const confirming = confirm !== null && confirm.id === m.id ? confirm.kind : null
              const confirmKey = confirm !== null && confirm.id === m.id ? confirm.key : ''
              // ほかの行の返事を待っている（この行のボタンは、押しても何も起きない。理由を結び付ける）。
              const othersBusy = busyId !== null && busyId !== m.id
              const locked = keep.shapeOf(m.id) === 'locked'
              const kicked = locked && !transferIds.includes(m.id)
              return (
                <li key={m.id} className="invite-row" data-member-id={m.id}>
                  <div className="channel-main">
                    <span id={nameId} className="channel-name person-chip">
                      <PersonAvatar userId={m.id} displayName={m.displayName} loginId={m.loginId} size={24} />
                      <PersonName userId={m.id} displayName={m.displayName} loginId={m.loginId} />
                    </span>
                    <span className="sub">
                      @{m.loginId}
                      {m.isOwner && <span className="owner-mark">オーナー</span>}
                    </span>
                  </div>
                  {m.isOwner ? null : (
                    <>
                    {/* 確かめは、出さない間も置いておく（閉じたあとに、押したボタンへフォーカスを戻すため。ConfirmBox）。 */}
                    <ConfirmBox
                      open={confirming !== null}
                      question={
                        confirming === 'transfer'
                          ? `${nameOf(m.id, m.displayName)}さんにオーナーを譲りますか？ あなたはオーナーではなくなります`
                          : `${nameOf(m.id, m.displayName)}さんを退出させますか？`
                      }
                      actLabel={confirming === 'transfer' ? '譲る' : '退出させる'}
                      busyLabel={confirming === 'transfer' ? '譲っています…' : '退出させています…'}
                      busy={busy}
                      onAct={() => {
                        if (confirming !== null) {
                          void run(m, confirming, confirmKey)
                        }
                      }}
                      onClose={closeConfirm}
                      // 閉じたあとは confirming が消えているので、最後に開いた方（lastKindRef）のボタンへ戻す。
                      returnFocus={() =>
                        sectionRef.current?.querySelector<HTMLButtonElement>(
                          `button[data-member-action="${lastKindRef.current}:${m.id}"]`,
                        ) ?? null
                      }
                      // 同じ画面のまま移って閉じ、行き場がなくなったら、開いたボタン（なければまとまりの見出し）へ（Q-335）。
                      onMoveFocusLost={() =>
                        (
                          sectionRef.current?.querySelector<HTMLButtonElement>(
                            `button[data-member-action="${lastKindRef.current}:${m.id}"]`,
                          ) ?? headingRef.current
                        )?.focus()
                      }
                      actDescribedBy={nameId}
                      cancelDescribedBy={busy ? `${nameId} member-busy-hint` : nameId}
                    />
                    {confirming === null && (
                    <div className="invite-actions">
                      <button
                        type="button"
                        className="secondary"
                        aria-describedby={othersBusy ? `${nameId} member-busy-hint` : nameId}
                        aria-disabled={othersBusy || locked}
                        data-member-action={`transfer:${m.id}`}
                        onClick={() => {
                          if (!locked) {
                            openConfirm({ id: m.id, kind: 'transfer' })
                          }
                        }}
                      >
                        オーナーを譲る
                      </button>
                      <button
                        type="button"
                        className="secondary danger-text"
                        aria-describedby={othersBusy ? `${nameId} member-busy-hint` : nameId}
                        aria-disabled={othersBusy || locked}
                        data-member-action={`kick:${m.id}`}
                        onClick={() => {
                          if (!locked) {
                            openConfirm({ id: m.id, kind: 'kick' })
                          }
                        }}
                      >
                        <SteadyText now={kicked ? '退出させました' : '退出させる'} all={['退出させる', '退出させました']} />
                      </button>
                    </div>
                    )}
                    </>
                  )}
                </li>
              )
            })}
          </ul>
          {busyId !== null && (
            // 読み上げだけ（Q-898）：出入りで、下の物が動かないように。
            <p id="member-busy-hint" className="visually-hidden">
              {MEMBER_BUSY_HINT}
            </p>
          )}
          {members.every((m) => m.isOwner) && <p className="sub">譲れる人はいません。</p>}
        </>
      )}
    </section>
  )
}
