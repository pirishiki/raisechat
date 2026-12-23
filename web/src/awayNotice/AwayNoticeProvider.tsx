import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAuth } from '../auth/context.ts'
import { EDIT_GONE_EVENT, type EditGoneDetail } from '../lib/messageDrafts.ts'
import { focusScreenTop } from '../lib/screenTop.ts'
import { AwayNoticeContext, type AwayNotice, type AwayNoticeValue } from './context.ts'

type Store = { owner: string; generation: number; notices: AwayNotice[] }

// 離れたあとの知らせを持つ入れ物。アプリ全体で 1 つ（ログイン前の画面どうしを移っても消えないように、行き先の表の外に置く）。
// 「誰のための枠か」（owner）が替わったら、中身を捨てて番号を増やす（画面設計書 4.8 の「共通の枠の表」）：
//   - 自分でログアウト・ログイン切れ（→ ログインしていない）・別の人に替わった・ログインできた（ログイン前の枠）
//   - 読み込みからやり直した（ほかのタブで一度ログアウトして、同じ人がまたログインしていた）
// 自分のプロフィールを変えただけ（人の番号は同じ）では替わらない。
export function AwayNoticeProvider({ children }: { children: ReactNode }) {
  const { state } = useAuth()
  const [store, setStore] = useState<Store>({ owner: 'loading', generation: 0, notices: [] })
  // サーバーに聞けなかった（error）ときは、誰の枠かを変えない（中身も捨てない）。
  const owner =
    state.status === 'authenticated'
      ? `user:${state.user.id}`
      : state.status === 'anonymous'
        ? 'anonymous'
        : state.status === 'loading'
          ? 'loading'
          : store.owner
  // 描く途中で替わりに気づいたら、その場で直す（子が古い番号のまま描かれないように。React の「前の描画の情報を持つ」形）。
  let current = store
  if (store.owner !== owner) {
    current = { owner, generation: store.generation + 1, notices: [] }
    setStore(current)
  }

  const add = useCallback((generation: number, key: string, text: string, info = false) => {
    setStore((prev) => {
      // 前の人（前の番号）の部品から届いた知らせは捨てる（Q-340）。
      if (prev.generation !== generation) {
        return prev
      }
      // 同じものがもう出ていたら、並びを変えずに文だけ差しかえる（その行の「閉じる」にあるフォーカスを動かさない）。
      const notices = prev.notices.some((n) => n.key === key)
        ? prev.notices.map((n) => (n.key === key ? { key, text, info } : n))
        : [...prev.notices, { key, text, info }]
      return { ...prev, notices }
    })
  }, [])
  const remove = useCallback((generation: number, key: string) => {
    setStore((prev) => {
      // 前の人（前の番号）の部品からは消さない。消すものがなければ、描き直さない。
      if (prev.generation !== generation || !prev.notices.some((n) => n.key === key)) {
        return prev
      }
      return { ...prev, notices: prev.notices.filter((n) => n.key !== key) }
    })
  }, [])
  const close = useCallback((key: string) => {
    setStore((prev) => ({ ...prev, notices: prev.notices.filter((n) => n.key !== key) }))
  }, [])

  // 覚えてある編集の文がなくなったら、その編集の失敗の知らせは、もう当てはまらない（どの道でなくなっても、ここで消す）。
  useEffect(() => {
    const onEditGone = (event: Event) => {
      const { userId, key } = (event as CustomEvent<EditGoneDetail>).detail
      setStore((prev) =>
        prev.owner === `user:${userId}` && prev.notices.some((n) => n.key === key)
          ? { ...prev, notices: prev.notices.filter((n) => n.key !== key) }
          : prev,
      )
    }
    window.addEventListener(EDIT_GONE_EVENT, onEditGone)
    return () => window.removeEventListener(EDIT_GONE_EVENT, onEditGone)
  }, [])

  const value = useMemo<AwayNoticeValue>(
    () => ({ notices: current.notices, generation: current.generation, add, remove, close }),
    [current.notices, current.generation, add, remove, close],
  )
  return <AwayNoticeContext.Provider value={value}>{children}</AwayNoticeContext.Provider>
}

// 枠そのもの。どの画面にも 1 つだけ置く（接続の帯の下、画面の中身の上）。知らせが 0 件なら何も出さない。
export function AwayNoticeFrame() {
  const value = useContext(AwayNoticeContext)
  const notices = value?.notices ?? []
  const frameRef = useRef<HTMLElement>(null)
  const countRef = useRef(notices.length)
  // フォーカスが枠の中（「閉じる」）にあるか。成功で知らせが消える（remove）と、押していないのにボタンが消えるので、
  // 行き場をなくしたフォーカスを、今出ている画面の見出しへ移す（「閉じる」を押したときと同じ行き先。画面設計書 4.8）。
  const focusInsideRef = useRef(false)
  useLayoutEffect(() => {
    if (!focusInsideRef.current) {
      return
    }
    const active = document.activeElement
    const frame = frameRef.current
    if (frame !== null && active !== null && frame.contains(active)) {
      return
    }
    focusInsideRef.current = false
    // ほかの所へ自分で移していたら、取り上げない（落ちた先が body のときだけ）。
    if (active === null || active === document.body) {
      focusScreenTop()
    }
  }, [value?.notices])
  // 新しい知らせが足されたら、枠の中だけをいちばん下まで動かす（フォーカスは動かさない）。
  // 文の差しかえ・閉じるでは動かさない。
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (frame !== null && notices.length > countRef.current) {
      frame.scrollTop = frame.scrollHeight
    }
    countRef.current = notices.length
  }, [notices.length])
  if (value === null || notices.length === 0) {
    return null
  }
  return (
    <section
      ref={frameRef}
      className="away-notices"
      aria-label="離れたあとの知らせ"
      onFocus={() => {
        focusInsideRef.current = true
      }}
      onBlur={(event) => {
        // 枠の外へ移ったときだけ（枠の中の別のボタンへ移るときは、中のまま）。
        if (event.relatedTarget === null || !event.currentTarget.contains(event.relatedTarget as Node)) {
          focusInsideRef.current = false
        }
      }}
    >
      {notices.map((notice) => (
        <div className={`${notice.info === true ? 'info-box' : 'alert-box'} away-notice`} key={notice.key}>
          <p role="alert">{notice.text}</p>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              value.close(notice.key)
              // 押したボタンは消える。フォーカスを、今出ている画面の見出しへ（画面設計書 4.8）。
              focusScreenTop()
            }}
          >
            閉じる
          </button>
        </div>
      ))}
    </section>
  )
}
