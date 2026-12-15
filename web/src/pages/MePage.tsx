import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import type { User } from '../api/auth.ts'
import { leaveWorkspace } from '../api/members.ts'
import type { WorkspaceListItem } from '../api/workspaces.ts'
import { LogoutButton } from '../components/LogoutButton.tsx'
import { PersonName } from '../components/PersonName.tsx'
import { ProfileSection } from './ProfileSection.tsx'
import { actionErrorMessage } from '../lib/actionError.ts'
import { forgetWorkspace } from '../lib/lastPlace.ts'
import { newClientKey } from '../lib/newWorkspaceDraft.ts'
import { loadFailureMessage } from '../lib/messages.ts'
import { NotifySettings } from '../notify/NotifySettings.tsx'
import { useWorkspaces } from '../workspaces/context.ts'
import { useAliveRef } from '../lib/useAliveRef.ts'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'

// S-08 自分の設定。場所は /me。かたまり 17 では「そのほか」のまとまりだけ（Q-80）。
// ブラウザの通知のまとまりは、かたまり 13 で「そのほか」の上に足した。プロフィール（かたまり 15）は一番上に足した。
export function MePage({ user }: { user: User }) {
  const navigate = useNavigate()
  const location = useLocation()
  // 「戻る」を続けて 2 回押しても、動くのは 1 回だけ（U-01・Q-300。2 つ戻ってアプリの外へ出ない）。
  const once = useOncePerPlace()
  return (
    <main className="settings-page">
      <h1>自分の設定</h1>
      <p>
        {/* 前の画面へ。このアプリの中から来ていなければ（URL を直接開いた）、今の場所を最初の画面「/」に置き換える（U-01・Q-328）。 */}
        <Link
          to="/"
          onClick={(e) => {
            // 新しいタブで開く押し方（Ctrl・中ボタンなど）は、ブラウザに任せる（この画面は移らないので、覚えない）。
            if (!isPlainLeftClick(e)) {
              return
            }
            e.preventDefault()
            if (!once.claim()) {
              return
            }
            if (location.key !== 'default') {
              void navigate(-1)
            } else {
              void navigate('/', { replace: true })
            }
          }}
        >
          戻る
        </Link>
      </p>
      {/* 変えた欄があって確かめを出し、「残る」を押したら、移るのは取りやめ。「戻る」をまた押せるようにする。 */}
      <ProfileSection user={user} onStay={once.release} />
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
      </section>
    </main>
  )
}

// 返事を待っている間に、ほかの行の「やめる」に添える理由。
// 待っている行の「キャンセル」にも結び付ける（返事を待つ間は、取り消しも効かないため）。
const LEAVE_BUSY_HINT = '返事を待っている間は、ほかの操作はできません。'

// フォーカスの行き先（ボタンを画面から消す前に決めておく）。
type FocusTarget = { kind: 'heading' } | { kind: 'leave'; id: number }

// 入っているワークスペースごとの「やめる」（A-05）。
function LeaveList({ userId }: { userId: number }) {
  const { state, reload, refresh } = useWorkspaces()
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  // 「やめますか？」と確かめているワークスペースの番号。
  const [confirmId, setConfirmId] = useState<number | null>(null)
  // 返事を待っているワークスペースの番号（表示用と、2 回押しを止める用）。
  const [busyId, setBusyId] = useState<number | null>(null)
  const busyRef = useRef<number | null>(null)
  // この画面でやめたワークスペース。一覧を読み直せるまで、出さない（読み直せなかったときも、やめたものを出し続けない）。
  const [leftIds, setLeftIds] = useState<number[]>([])
  // やめたあとに始めた読み込みの番号（refresh の返す番号）。その番号以上の読み込みの一覧が届いたら、leftIds を空にする。
  // その一覧は、やめたあとの今の様子なので、やめたものは入っていない（入っていれば、ほかのタブで入り直した）。
  // 空にしないと、ほかのタブで入り直しても、この画面に出ず、もう一度やめられない。
  // 番号で見るのは、やめる前に始めた読み込みの答えが、同じころに届いたとき、やめたものを一瞬また出さないため。
  // 読み直しに失敗したときは、番号の進んだ一覧が届かないので、やめたものは出さないまま。
  const clearLeftAfterRef = useRef<number | null>(null)
  useEffect(() => {
    const after = clearLeftAfterRef.current
    if (after !== null && state.status === 'ready' && state.loadId >= after) {
      clearLeftAfterRef.current = null
      setLeftIds([])
    }
  }, [state])
  // 確かめを開いたときに作る合言葉（Q-90）。届かなかったときの押し直しでは、同じものを送る。
  const leaveKeyRef = useRef<string>('')

  const aliveRef = useAliveRef()

  const workspaces: WorkspaceListItem[] =
    state.status === 'ready' ? state.workspaces.filter((w) => !leftIds.includes(w.id)) : []

  // 確かめを出している行が、一覧から消えた・オーナーになった（ほかのタブでやめた・キックされた・譲られた）ら、確かめも閉じる。
  const confirmVisible = confirmId !== null && workspaces.some((w) => w.id === confirmId && !w.isOwner)
  if (confirmId !== null && !confirmVisible && state.status === 'ready') {
    setConfirmId(null)
  }

  // ---- フォーカス（S-07 のメンバーのまとまりと同じ決まり。行が消えたら、小見出しへ） ----
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const questionRef = useRef<HTMLParagraphElement | null>(null)
  const focusTargetRef = useRef<FocusTarget | null>(null)
  const focusRowRef = useRef<number | null>(null)
  // 書き直した直後（useLayoutEffect）に動かす。あとで動かすと、行が消えてからの短い間、フォーカスが行き場をなくす
  // （読み上げの人には、その間は場所が分からない。メンバーの画面のテストが、全部を同時に動かして重いときに落ちて見つかった）。
  useLayoutEffect(() => {
    let target = focusTargetRef.current
    focusTargetRef.current = null
    const focusRow = focusRowRef.current
    if (focusRow !== null && sectionRef.current?.querySelector(`li[data-workspace-id="${focusRow}"]`) == null) {
      focusRowRef.current = null
      if (target === null && (document.activeElement === null || document.activeElement === document.body)) {
        target = { kind: 'heading' }
      }
    }
    if (target === null) {
      return
    }
    if (target.kind === 'leave') {
      const button = sectionRef.current?.querySelector<HTMLButtonElement>(`button[data-leave-id="${target.id}"]`)
      if (button) {
        button.focus()
        return
      }
    }
    headingRef.current?.focus()
  })
  useEffect(() => {
    if (confirmVisible) {
      questionRef.current?.focus()
    }
  }, [confirmVisible, confirmId])

  function openConfirm(id: number) {
    if (busyRef.current !== null) {
      return
    }
    setError(null)
    setNotice('')
    leaveKeyRef.current = newClientKey()
    setConfirmId(id)
  }

  function cancelConfirm(id: number) {
    if (busyRef.current !== null) {
      // 返事を待っている間は、やめられない（もう送っている）。
      return
    }
    focusTargetRef.current = { kind: 'leave', id }
    setConfirmId(null)
  }

  async function handleLeave(workspace: WorkspaceListItem) {
    if (busyRef.current !== null) {
      return
    }
    busyRef.current = workspace.id
    setBusyId(workspace.id)
    setError(null)
    setNotice('')
    const fallback = 'やめられませんでした。少ししてから、もう一度試してください。'
    try {
      const result = await leaveWorkspace(workspace.id, leaveKeyRef.current)
      if (result.ok) {
        // 覚えた場所から消す（次にログインしたとき、やめたワークスペースへ送らない）。
        forgetWorkspace(userId, workspace.id)
        clearLeftAfterRef.current = refresh()
        if (!aliveRef.current) {
          return
        }
        const active = document.activeElement
        const row = sectionRef.current?.querySelector(`li[data-workspace-id="${workspace.id}"]`)
        if (active === null || active === document.body || (row != null && row.contains(active))) {
          focusTargetRef.current = { kind: 'heading' }
        }
        setConfirmId(null)
        setLeftIds((prev) => [...prev, workspace.id])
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
        refresh()
      }
      if (aliveRef.current) {
        setError(actionErrorMessage(err, fallback))
      }
    } catch {
      if (aliveRef.current) {
        setError(fallback)
      }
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
      {error !== null && (
        <p role="alert" className="alert-box">
          {error}
        </p>
      )}
      <p role="status" className="sub status-line">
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
              focusTargetRef.current = { kind: 'heading' }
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
                    <Link to={`/w/${w.id}/settings`} aria-describedby={nameId}>
                      設定へ
                    </Link>
                  </p>
                ) : confirmId === w.id ? (
                  <div className="invite-confirm">
                    <p ref={questionRef} tabIndex={-1}>
                      {w.name} をやめますか？ 入っていたチャンネルから外れます。また入るには、招待リンクが要ります。
                    </p>
                    <div className="invite-actions">
                      {/* 送っている間は、disabled ではなく aria-disabled にする（フォーカスを、ボタンに残す）。 */}
                      <button
                        type="button"
                        className="danger"
                        aria-describedby={nameId}
                        aria-disabled={busy}
                        onClick={() => void handleLeave(w)}
                      >
                        {busy ? 'やめています…' : 'やめる'}
                      </button>
                      {/* ここだけ「キャンセル」（「やめる」が 2 つ並ばないように。Q-89）。 */}
                      <button
                        type="button"
                        className="secondary"
                        aria-describedby={busy ? `${nameId} me-busy-hint` : nameId}
                        aria-disabled={busy}
                        onClick={() => cancelConfirm(w.id)}
                      >
                        キャンセル
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="invite-actions">
                    {/* ほかの行の返事を待っている間は、押しても何も起きない。理由を結び付ける。 */}
                    <button
                      type="button"
                      className="secondary danger-text"
                      aria-describedby={othersBusy ? `${nameId} me-busy-hint` : nameId}
                      aria-disabled={othersBusy}
                      data-leave-id={w.id}
                      onClick={() => openConfirm(w.id)}
                    >
                      やめる
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {state.status === 'ready' && busyId !== null && (
        <p id="me-busy-hint" className="sub">
          {LEAVE_BUSY_HINT}
        </p>
      )}
    </div>
  )
}
