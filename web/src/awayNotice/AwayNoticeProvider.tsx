import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useAuth } from '../auth/context.ts'
import { EDIT_GONE_EVENT, type EditGoneDetail } from '../lib/messageDrafts.ts'
import { focusScreenTop } from '../lib/screenTop.ts'
import { AwayNoticeContext, withEarlierDone, type AwayNotice, type AwayNoticeValue, type AwayOp, type Verdict } from './context.ts'

// op は、その知らせを出した操作。earlierDone は、先に頼んだ同じことができていたか（文を足す）。
type Notice = AwayNotice & { op: AwayOp; earlierDone: boolean }
type Store = { owner: string; generation: number; notices: Notice[] }
// at は、成功が届いた時の番号（始めた順の番号と、同じ数え方）。
type Success = AwayOp & { at: number }

const sameKey = (s: Success, op: AwayOp) => s.generation === op.generation && s.key === op.key
// 成功 s は、op よりあとに頼んだものか。そうなら、op の失敗はもう当てはまらない（今の様子は、あとのほうで決まっている。L-181）。
const isNewer = (s: Success, op: AwayOp) => sameKey(s, op) && s.start > op.start
// 成功 s は、op より先に頼んだ同じことで、op を始めたあとに届いたか。そうなら、失敗の文に AWAY_EARLIER_DONE を足す。
// 出さずに捨てないのは、間にほかの人・ほかのタブ・自分が元に戻していると、本当の失敗が黙って消えるため（Q-777）。
// 今どうなっているかは枠からは分からないので、「できています」と言い切らず、確かめてもらう文にする。
const isEarlierTwin = (s: Success, op: AwayOp) => sameKey(s, op) && s.want === op.want && s.start < op.start && s.at > op.start
// 失敗をどう出すか。枠も、画面の中の赤い文（L-184）も、これだけで決める。
const judge = (successes: Success[], op: AwayOp): Verdict =>
  successes.some((s) => isNewer(s, op)) ? 'settled' : successes.some((s) => isEarlierTwin(s, op)) ? 'earlierDone' : 'plain'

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

  // 始めた順・成功が届いた順を数える番号と、届いた成功。鍵と中身ごとに、いちばん新しい 1 つだけ覚える。
  const clockRef = useRef(0)
  const successesRef = useRef(new Map<string, Success>())
  // 画面の中に出ている赤い文（L-184）。成功が届くたびに、出し方が変わらないかを見てもらう。
  const watchersRef = useRef(new Set<() => void>())
  const verdictOf = useCallback((op: AwayOp) => judge([...successesRef.current.values()], op), [])
  const watch = useCallback((onChange: () => void) => {
    watchersRef.current.add(onChange)
    return () => void watchersRef.current.delete(onChange)
  }, [])
  // 枠の番号が替わったら（人が替わった・ログアウト）、前の人の成功の覚えも捨てる（鍵に、招待リンクの文字などが入るため）。
  const generationRef = useRef(current.generation)
  useLayoutEffect(() => {
    generationRef.current = current.generation
    successesRef.current.clear()
  }, [current.generation])
  const begin = useCallback(
    (generation: number, key: string, want: string): AwayOp => ({ generation, key, want, start: ++clockRef.current }),
    [],
  )
  const add = useCallback((op: AwayOp, text: string, info = false) => {
    const { generation, key } = op
    // 失敗でない知らせは、成功のあとでも、そのまま出す。
    const verdict = info ? 'plain' : verdictOf(op)
    // 失敗が届く前に、あとから頼んだほうが成功していた。
    if (verdict === 'settled') {
      return
    }
    const notice = { key, text, info, op, earlierDone: verdict === 'earlierDone' }
    setStore((prev) => {
      // 前の人（前の番号）の部品から届いた知らせは捨てる（Q-340）。
      if (prev.generation !== generation) {
        return prev
      }
      // あとから頼んだものの失敗がもう出ていたら、古いほうの文に戻さない。
      if (prev.notices.some((n) => n.key === key && n.op.start > op.start)) {
        return prev
      }
      // 同じものがもう出ていたら、並びを変えずに文だけ差しかえる（その行の「閉じる」にあるフォーカスを動かさない）。
      const notices = prev.notices.some((n) => n.key === key)
        ? prev.notices.map((n) => (n.key === key ? notice : n))
        : [...prev.notices, notice]
      return { ...prev, notices }
    })
  }, [verdictOf])
  const done = useCallback((op: AwayOp) => {
    const { generation, key, want } = op
    if (generation !== generationRef.current) {
      return
    }
    const id = JSON.stringify([generation, key, want])
    const success = { ...op, start: Math.max(op.start, successesRef.current.get(id)?.start ?? 0), at: ++clockRef.current }
    successesRef.current.set(id, success)
    watchersRef.current.forEach((onChange) => onChange())
    setStore((prev) => {
      // 前の人（前の番号）の部品からは変えない。変えるものがなければ、描き直さない。
      const settled = (n: Notice) => isNewer(success, n.op)
      const addsDone = (n: Notice) => n.info !== true && !n.earlierDone && isEarlierTwin(success, n.op)
      if (prev.generation !== generation || !prev.notices.some((n) => settled(n) || addsDone(n))) {
        return prev
      }
      const notices = prev.notices.filter((n) => !settled(n)).map((n) => (addsDone(n) ? { ...n, earlierDone: true } : n))
      return { ...prev, notices }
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
    () => ({
      notices: current.notices.map((n) => (n.earlierDone ? { ...n, text: withEarlierDone(n.text) } : n)),
      generation: current.generation,
      begin,
      add,
      done,
      close,
      verdictOf,
      watch,
    }),
    [current.notices, current.generation, begin, add, done, close, verdictOf, watch],
  )
  return <AwayNoticeContext.Provider value={value}>{children}</AwayNoticeContext.Provider>
}

// 枠そのもの。どの画面にも 1 つだけ置く（接続の帯の下、画面の中身の上）。知らせが 0 件なら何も出さない。
export function AwayNoticeFrame() {
  const value = useContext(AwayNoticeContext)
  const notices = value?.notices ?? []
  const frameRef = useRef<HTMLElement>(null)
  const countRef = useRef(notices.length)
  // フォーカスが枠の中（「閉じる」）にあるか。成功で知らせが消える（done）と、押していないのにボタンが消えるので、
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
