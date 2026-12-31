import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Link } from 'react-router'
import { isComposingKey } from '../lib/composing.ts'
import { firstChar } from '../lib/firstChar.ts'
import { holdFocus } from '../lib/holdFocus.ts'
import { loadFailureMessage } from '../lib/messages.ts'
import { countLabel, useUnread } from '../unread/context.ts'
import { otherWorkspaceSummary, summarySuffix } from './badges.ts'
import { useWorkspaces } from './context.ts'
import { isPlainLeftClick, useOncePerPlace } from '../lib/useOncePerPlace.ts'
import { OnceLink } from '../components/OnceLink.tsx'
import { FROM_WORKSPACE_STATE } from '../lib/fromWorkspace.ts'
import { useCloseOnMove } from '../lib/useCloseOnMove.ts'
import { useClosesOnOutside } from '../lib/outsidePress.ts'
import { useFocusRescue } from '../lib/useFocusRescue.ts'

// スマホの幅のワークスペースの切り替え（画面設計書 4.3）。
// name があれば「〇〇 ▾」のボタン（一覧の画面の上の名前）、null なら「ワークスペースを選ぶ」ボタン
// （名前を出せない画面＝退出の画面・読み込めなかった・見つからないワークスペース）。
// 押すと、すぐ下にワークスペースの一覧と「ワークスペースを作る」を出す。
export function WorkspaceSwitcher({
  currentId,
  name,
  onOpenChange,
}: {
  currentId: number
  name: string | null
  // 開いた・閉じたを外側へ知らせる（開いたまま広げたときに、外側がフォーカスをワークスペースの列へ移すため。4.6）。
  onOpenChange?: (open: boolean) => void
}) {
  const { state, refresh } = useWorkspaces()
  const { state: unreadState } = useUnread()
  const [open, setOpenState] = useState(false)
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  // 外側への知らせは、最新の関数で呼ぶ（effect の依存に入れない）。
  const onOpenChangeRef = useRef(onOpenChange)
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange
  })
  const setOpen = (next: boolean) => {
    setOpenState(next)
    onOpenChangeRef.current?.(next)
  }
  // 閉じたまま外れる（作り直される）ときも、外側の「開いている」を消す。
  useEffect(() => () => onOpenChangeRef.current?.(false), [])

  // ほかのワークスペースの未読の合計（ボタンの右の点・数字。ワークスペースの列の印と同じ決まり）。
  let otherUnread = false
  let otherCount = 0
  if (state.status === 'ready') {
    for (const w of state.workspaces) {
      const s = otherWorkspaceSummary(w.id, currentId, unreadState)
      otherUnread ||= s.unread
      otherCount += s.badgeCount
    }
  }
  const suffix = summarySuffix({ unread: otherUnread, badgeCount: otherCount })

  // 行を押して移るのは 1 回だけ（続けて 2 回押しても、履歴に 2 つ積まない。4.3）。
  // 共通の部品 useOncePerPlace で見張る（U-01。場所が変わったら忘れ、戻ってきたら、また押せる）。
  const once = useOncePerPlace()

  // 開いている間に一覧が変わり、フォーカスのあった行が消えたら、名前のボタンへ戻す（4.3）。
  const focusInMenuRef = useRef(false)
  useLayoutEffect(() => {
    if (!open || !focusInMenuRef.current) {
      return
    }
    const active = document.activeElement
    if (active === null || active === document.body || !active.isConnected) {
      focusInMenuRef.current = false
      buttonRef.current?.focus()
    }
  })

  // 外を押したら閉じる（共通の部品。lib/outsidePress.ts。フォーカスは、押した所のまま）。
  useClosesOnOutside(open, () => [rootRef.current], () => {
    setOpenState(false)
    onOpenChangeRef.current?.(false)
  })

  const close = (returnFocus: boolean) => {
    setOpen(false)
    focusInMenuRef.current = false
    if (returnFocus) {
      buttonRef.current?.focus()
    }
  }

  // 画面ごと移った（戻る・進む・通知）ら閉じる（U-05 ④）。別のワークスペースへ移ったときは、画面ごと作り直されるので、ここは通らない。
  // 同じ一覧の画面のまま移ったとき、一覧の中の行にフォーカスがあると、閉じて行が消え、行き場がなくなる。
  // そのときだけ名前のボタンへ戻す（移った先の画面がフォーカスを置いていたら、取り上げない。Q-335）。
  const armMoveRescue = useFocusRescue(() => buttonRef.current?.focus())
  useCloseOnMove(() => {
    if (!open) {
      return
    }
    armMoveRescue()
    close(false)
  })

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && open && !isComposingKey(event)) {
      event.preventDefault()
      close(true)
    }
  }

  // 読み上げの名前（画面設計書 4.3 の文のまま）に、ほかのワークスペースの未読の文（ワークスペースの列と同じ）を足す。
  const label = (name === null ? 'ワークスペースを選ぶ' : `${name}（ワークスペースを切り替える）`) + suffix

  return (
    <div
      className="ws-switcher"
      ref={rootRef}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        // 名前のボタンでなく、一覧の中の行・ボタンにフォーカスが入ったか。
        focusInMenuRef.current = (event.target as Node) !== buttonRef.current
      }}
      onBlur={(event) => {
        // Tab で一覧の外へ出たら閉じる（フォーカスは、移った先のまま）。
        const next = event.relatedTarget
        if (open && next instanceof Node && rootRef.current?.contains(next) !== true) {
          close(false)
        }
      }}
    >
      <button
        type="button"
        ref={buttonRef}
        className="ws-switcher-button"
        // 同じ部品の印（Q-296）。読み込み中の「ワークスペースを選ぶ」と、読めたあとの一覧の列の名前のボタンは置き場が違い、
        // 読めると作り直されるので、フォーカスがあったまま消えたら、外側（WorkspacePage）が、新しいほうへ移す。
        data-twin="switcher"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        // 開く前から置く：閉じている時に押して開いたあとの Esc も、ボタンに届くように（4.3）。
        onMouseDown={(event) => holdFocus(event, event.currentTarget)}
        onClick={() => {
          if (open) {
            close(true)
          } else {
            setOpen(true)
          }
        }}
      >
        <span className="ws-switcher-name">{name ?? 'ワークスペースを選ぶ'}</span>
        <span aria-hidden="true"> ▾</span>
        {otherCount > 0 ? (
          <span className="unread-count" aria-hidden="true">
            {countLabel(otherCount)}
          </span>
        ) : (
          otherUnread && <span className="ws-channel-dot" aria-hidden="true" />
        )}
      </button>
      {open && (
        // 行や余白を押した時に、一覧の箱がフォーカスを取る（取らないと、Safari では外の見出しへ移り、押し終わる前に一覧が閉じる）。
        <div id={menuId} className="ws-switcher-menu" tabIndex={-1}>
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
              <button type="button" className="secondary" onClick={() => refresh()}>
                もう一度試す
              </button>
            </>
          )}
          {state.status === 'ready' && (
            <ul aria-label="ワークスペース">
              {state.workspaces.map((w) => {
                const s = otherWorkspaceSummary(w.id, currentId, unreadState)
                const current = w.id === currentId
                return (
                  <li key={w.id}>
                    <Link
                      to={`/w/${w.id}`}
                      aria-current={current ? 'page' : undefined}
                      aria-label={`${w.name}${summarySuffix(s)}`}
                      onClick={(event) => {
                        if (current) {
                          // 今のワークスペース：閉じるだけ（4.3）。
                          event.preventDefault()
                          close(true)
                          return
                        }
                        // 新しいタブで開く押し方（Ctrl・中ボタンなど）は、この画面は移らないので、覚えない（ブラウザに任せる）。
                        if (!isPlainLeftClick(event)) {
                          return
                        }
                        if (!once.claim()) {
                          // 続けて 2 回押した。1 回目の移り先へ向かっている途中なので、何もしない。
                          event.preventDefault()
                        }
                      }}
                    >
                      <span className="ws-badge ws-switcher-badge" aria-hidden="true">
                        {firstChar(w.name)}
                      </span>
                      <span className="ws-switcher-item-name">{w.name}</span>
                      {s.badgeCount > 0 ? (
                        <span className="unread-count" aria-hidden="true">
                          {countLabel(s.badgeCount)}
                        </span>
                      ) : (
                        s.unread && <span className="ws-channel-dot" aria-hidden="true" />
                      )}
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
          {/* 印（fromWorkspace）を付ける。S-04 の「戻る」が、履歴を 1 つ戻れば、ここへ帰れると分かるように（Q-304）。 */}
          <OnceLink to="/workspaces/new" state={FROM_WORKSPACE_STATE} className="ws-switcher-new">
            ワークスペースを作る
          </OnceLink>
        </div>
      )}
    </div>
  )
}
