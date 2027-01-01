import { useLayoutEffect, useRef, useState } from 'react'
import { FromWorkspaceBackLink } from '../components/SettingsBackLink.tsx'
import { canNameEntry, hasPreviousInApp } from '../lib/stepBack.ts'
import { OnceLink } from '../components/OnceLink.tsx'
import type { User } from '../api/auth.ts'
import { leaveWorkspace } from '../api/members.ts'
import type { WorkspaceListItem } from '../api/workspaces.ts'
import { ConfirmBox } from '../components/ConfirmBox.tsx'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { PersonName } from '../components/PersonName.tsx'
import { SteadyText } from '../components/SteadyText.tsx'
import { ProfileSection } from './ProfileSection.tsx'
import { forgetWorkspace } from '../lib/lastPlace.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { loadFailureMessage } from '../lib/messages.ts'
import { NotifySettings } from '../notify/NotifySettings.tsx'
import { useWorkspaces } from '../workspaces/context.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { useFocusLockedRow, useKeptRows } from '../lib/useKeptRows.ts'
import { usePlaceTicket } from '../lib/usePlaceTicket.ts'
import { useAwayOperation } from '../awayNotice/useAwayFailure.ts'
import { PolicyLinks } from '../components/PolicyLinks.tsx'

// S-08 自分の設定。場所は /me。かたまり 17 では「そのほか」のまとまりだけ（Q-80）。
// ブラウザの通知のまとまりは、かたまり 13 で「そのほか」の上に足した。プロフィール（かたまり 15）は一番上に足した。
export function MePage({ user }: { user: User }) {
  // 行き先を名指しできない古いブラウザーで「今から数えて」戻ると、ブラウザの「戻る」と重なった時に確かめが飛ばされ、
  // 変えた欄が消える。変えた欄がある間は、履歴を動かさずに止められる「置き換え」にする（Q-676）。
  const unsavedRef = useRef(false)
  // 止めた移動を戻している途中に「戻る」を押した時、確かめを出し直す（ProfileSection が入れる）。
  const askBackRef = useRef<() => void>(() => {})
  const canStepBack = () => hasPreviousInApp() && (canNameEntry() || !unsavedRef.current)
  return (
    <main className="settings-page">
      <h1>自分の設定</h1>
      <p>
        {/* 前の画面へ。このアプリの中から来ていなければ（URL を直接開いた）、今の場所を最初の画面「/」に置き換える（U-01・Q-328）。 */}
        <FromWorkspaceBackLink to="/" canStepBack={canStepBack} onLeft={() => askBackRef.current()}>
          戻る
        </FromWorkspaceBackLink>
      </p>
      {/* 変えた欄があって確かめを出し、「残る」を押したら、移るのは取りやめ。「戻る」をまた押せるようにする。 */}
      <ProfileSection user={user} unsavedRef={unsavedRef} askBackRef={askBackRef} />
      <NotifySettings userId={user.id} />
      <section className="settings-section" aria-labelledby="me-other-heading">
        <h2 id="me-other-heading">そのほか</h2>
        <p>
          <PersonName userId={user.id} displayName={user.displayName} loginId={user.loginId} />（@{user.loginId}）としてログインしています。
        </p>
        <div>
          <LogoutButton />
        </div>
        <LeaveList userId={user.id} />
        {/* 新しいタブで開くので、このタブの URL は変わらず、保存しないで移るときの確かめも出ない（Q-353）。 */}
        <PolicyLinks />
      </section>
    </main>
  )
}

// 返事を待っている間に、ほかの行の「やめる」に添える理由。
// 待っている行の「キャンセル」にも結び付ける（返事を待つ間は、取り消しも効かないため）。
const LEAVE_BUSY_HINT = '返事を待っている間は、ほかの操作はできません。'

// 入っているワークスペースごとの「やめる」（A-05）。
function LeaveList({ userId }: { userId: number }) {
  const { state, reload, refresh } = useWorkspaces()
  const [notice, setNotice] = useState('')
  // 「やめますか？」と確かめているワークスペースの番号。
  const [confirmId, setConfirmId] = useState<number | null>(null)
  // 返事を待っているワークスペースの番号（表示用と、2 回押しを止める用）。
  const [busyId, setBusyId] = useState<number | null>(null)
  const busyRef = useRef<number | null>(null)
  // 行。「やめる」を押した行は、この画面を開いている間、同じ場所に残す（L-203）。
  // 一覧は外側（WorkspacesProvider）が読むので、替わったら、残す行を重ねる（描画の途中で状態を直す、React の決まった書き方）。
  // 読み込みの番号（loadId）を渡す：やめたあとに始めた読み込みの一覧にまたいれば（ほかのタブで入り直した）、押せるふつうの行に戻す。
  // やめる前に始めた読み込みの答えが、同じころに届いても、戻さない。
  const keep = useKeptRows<WorkspaceListItem>()
  const [seen, setSeen] = useState<typeof state | null>(null)
  if (seen !== state) {
    setSeen(state)
    if (state.status === 'ready') {
      keep.read(state.workspaces, state.loadId)
    }
  }
  // 確かめを開いたときに作る合言葉（Q-90）。届かなかったときの押し直しでは、同じものを送る。
  const leaveKeyRef = useRef<string>('')

  const aliveRef = useAliveRef()
  // 返事を待つ間に画面ごと移ったかを見る札と、そのときの失敗の出し先（画面設計書 4.8「離れたあとの知らせの枠」。Q-334）。
  const takeTicket = usePlaceTicket()
  const beginAway = useAwayOperation()

  const workspaces = keep.rows

  // 確かめを出している行が、一覧から消えた・オーナーになった（ほかのタブでやめた・キックされた・譲られた）ら、確かめも閉じる。
  const confirmVisible = confirmId !== null && workspaces.some((w) => w.id === confirmId && !w.isOwner) && keep.shapeOf(confirmId) !== 'locked'
  // 届いた一覧を、まだ重ねていない描画では見ない（行がないと見まちがえる）。
  if (confirmId !== null && !confirmVisible && state.status === 'ready' && seen === state) {
    setConfirmId(null)
  }

  // ---- フォーカス（S-07 のメンバーのまとまりと同じ決まり。押していない行が消えたら、小見出しへ） ----
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  // 「もう一度試す」を押したあと、フォーカスを小見出しへ移す印。
  const toHeadingRef = useRef(false)
  const focusRowRef = useRef<number | null>(null)
  useFocusLockedRow(confirmId, keep.shapeOf, (id) => sectionRef.current?.querySelector<HTMLElement>(`button[data-leave-id="${id}"]`))
  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    let toHeading = toHeadingRef.current
    toHeadingRef.current = false
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-workspace-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      toHeading ||= document.activeElement === null || document.activeElement === document.body
    }
    if (toHeading) {
      headingRef.current?.focus()
    }
  })
  function openConfirm(id: number) {
    if (busyRef.current !== null) {
      return
    }
    setNotice('')
    leaveKeyRef.current = newClientKey()
    setConfirmId(id)
  }

  // 確かめを閉じる（キャンセル・Esc・画面ごと移った）。返事待ちの間のキャンセル・Esc は、ConfirmBox が止める。
  // フォーカスを「やめる」へ戻すのは、ConfirmBox の returnFocus。
  function closeConfirm() {
    setConfirmId(null)
  }

  async function handleLeave(workspace: WorkspaceListItem) {
    if (busyRef.current !== null) {
      return
    }
    busyRef.current = workspace.id
    setBusyId(workspace.id)
    // 押した時から、行を同じ場所に残す（返事より先に、読み直しで一覧から消えることがある。Q-1075）。
    keep.press(workspace.id)
    setNotice('')
    const stillHere = takeTicket()
    const away = () => !aliveRef.current || !stillHere()
    const awayOp = beginAway(`leave-workspace:${workspace.id}`)
    const lead = `『${workspace.name}』をやめられませんでした。`
    try {
      const result = await leaveWorkspace(workspace.id, leaveKeyRef.current)
      if (result.ok) {
        // 覚えた場所から消す（次にログインしたとき、やめたワークスペースへ送らない）。
        forgetWorkspace(userId, workspace.id)
        // 行は同じ場所のまま「やめました」に替わる（フォーカスは useFocusLockedRow が、その行のボタンへ置く）。
        // 番号は、今始めた読み込みの 1 つ前（今始めた読み込みからは「やめたあと」の様子）。
        keep.settle(workspace.id, 'done', refresh() - 1)
        setConfirmId(null)
        awayOp.done()
        if (away()) {
          // 離れたあと：画面もフォーカスも動かさない（一覧は上で読み直した。U-02）。
          return
        }
        setNotice(`${workspace.name} をやめました。`)
        return
      }
      const err = result.error
      if (err.kind === 'http' && err.code === 'client_key_mismatch') {
        // 合言葉が取り違えになっていた（ふだんは起きない）。同じ合言葉で押し続けても通らないので、作り直す。
        leaveKeyRef.current = newClientKey()
      }
      if (
        err.kind === 'http' &&
        (err.code === 'owner_cannot_leave' || err.code === 'kicked' || err.code === 'not_found')
      ) {
        // 古い一覧だった（ほかのタブでオーナーを譲られた・キックされた）。一覧を読み直して、今の様子に合わせる。
        const loadId = refresh()
        if (err.code === 'kicked') {
          // ほかの人に外されていた：行は「外されました」の押せない形（Q-1095）。番号は、できた時（上）と同じ数え方。
          awayOp.fail(lead, err)
          keep.settle(workspace.id, 'gone', loadId - 1)
          return
        }
      }
      awayOp.fail(lead, err)
      keep.settle(workspace.id, 'failed', 0)
    } catch {
      awayOp.fail(lead, null)
      keep.settle(workspace.id, 'failed', 0)
    } finally {
      busyRef.current = null
      if (aliveRef.current) {
        setBusyId(null)
      }
    }
  }

  return (
    <div
      ref={sectionRef}
      onFocus={(e) => {
        const row = e.target.closest('li[data-workspace-id]')
        focusRowRef.current = row === null ? null : Number(row.getAttribute('data-workspace-id'))
      }}
    >
      {/* tabIndex -1：Tab キーでは止まらないが、プログラムからフォーカスを移せる（行が消えたあとの行き先）。 */}
      <h3 ref={headingRef} tabIndex={-1}>
        ワークスペースをやめる
      </h3>
      {/* やめられたことは、行の「やめました」で見えるので、読み上げだけ（下の行を動かさない。Q-1037）。 */}
      <p role="status" className="visually-hidden">
        {notice}
      </p>
      {state.status === 'loading' && <p className="sub">読み込んでいます…</p>}
      {state.status === 'error' && (
        <>
          <p role="alert" className="alert-box">
            {loadFailureMessage(state.failure)}
          </p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              toHeadingRef.current = true
              reload()
            }}
          >
            もう一度試す
          </button>
        </>
      )}
      {state.status === 'ready' && workspaces.length === 0 && <p className="sub">入っているワークスペースはありません。</p>}
      {state.status === 'ready' && workspaces.length > 0 && (
        <ul className="invite-list">
          {workspaces.map((w) => {
            const nameId = `me-ws-name-${w.id}`
            const busy = busyId === w.id
            const othersBusy = busyId !== null && busyId !== w.id
            const locked = keep.shapeOf(w.id) === 'locked'
            // 自分がやめた時だけ「やめました」（Q-1095）。外されたとサーバーが答えた時は「外されました」。
            // 失敗したあとで一覧から消えた時は、外されたのか、返事だけ届かずやめられていたのかが分からないので、今の様子だけを書く。
            const leaveLabel = !locked ? 'やめる' : keep.doneByMe(w.id) ? 'やめました' : keep.isGone(w.id) ? '外されました' : '入っていません'
            return (
              <li key={w.id} className="invite-row" data-workspace-id={w.id}>
                <div className="channel-main">
                  <span id={nameId} className="channel-name">
                    {w.name}
                  </span>
                </div>
                {w.isOwner ? (
                  <p className="sub">
                    オーナーをしているため、やめられません。先に、ワークスペースの設定でオーナーを譲ってください。{' '}
                    <OnceLink to={`/w/${w.id}/settings`} aria-describedby={nameId}>
                      設定へ
                    </OnceLink>
                  </p>
                ) : (
                  <>
                  {/* 確かめは、出さない間も置いておく（閉じたあとに「やめる」へフォーカスを戻すため。ConfirmBox）。 */}
                  <ConfirmBox
                    open={confirmId === w.id}
                    question={`${w.name} をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。`}
                    actLabel="やめる"
                    busyLabel="やめています…"
                    // ここだけ「キャンセル」（「やめる」が 2 つ並ばないように。Q-89）。
                    cancelLabel="キャンセル"
                    busy={busy}
                    onAct={() => void handleLeave(w)}
                    onClose={closeConfirm}
                    returnFocus={() =>
                      sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-leave-id="${w.id}"]`) ?? null
                    }
                    // 同じ画面のまま移って閉じ、行き場がなくなったら、開いたボタン（なければまとまりの見出し）へ（Q-335）。
                    onMoveFocusLost={() =>
                      (sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-leave-id="${w.id}"]`) ?? headingRef.current)?.focus()
                    }
                    actDescribedBy={nameId}
                    cancelDescribedBy={busy ? `${nameId} me-busy-hint` : nameId}
                  />
                  {confirmId !== w.id && (
                  <div className="invite-actions">
                    {/* ほかの行の返事を待っている間は、押しても何も起きない。理由を結び付ける。 */}
                    <button
                      type="button"
                      className="secondary danger-text"
                      aria-describedby={othersBusy ? `${nameId} me-busy-hint` : nameId}
                      aria-disabled={othersBusy || locked}
                      data-leave-id={w.id}
                      onClick={() => {
                        if (!locked) {
                          openConfirm(w.id)
                        }
                      }}
                    >
                      <SteadyText now={leaveLabel} all={['やめる', 'やめました', '外されました', '入っていません']} />
                    </button>
                  </div>
                  )}
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {state.status === 'ready' && busyId !== null && (
        // 読み上げだけ（Q-898）：出入りで、下の物が動かないように。
        <p id="me-busy-hint" className="visually-hidden">
          {LEAVE_BUSY_HINT}
        </p>
      )}
    </div>
  )
}
