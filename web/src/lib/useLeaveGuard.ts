import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useBlocker, useLocation, useNavigate, type Location } from 'react-router'
import { useLiveLocation } from './liveLocation.ts'
import { canNameEntry, currentEntry, entryBefore, isReturning, moveToEntry, type HistoryEntry } from './stepBack.ts'
import { releaseAllPlaceClaims } from './useOncePerPlace.ts'

// 保存していない変更があるまま移ろうとしたら、止めて覚える部品（F-03「保存しないで離れるとき」・Q-677）。
//
// ルーターの useBlocker は「止める」だけに使う。進めるのは自分で行う：ルーターの proceed は、止めた「戻る」を
// 「今から数えて」やり直すので、人の「戻る」と重なると行きすぎる。
// 覚えるのは leave の 1 つだけ（なし・確かめ中 asked・移っている途中 going と、行き先）。印を分けると、片方だけ消し忘れる。

// 行き先：履歴の 1 件（戻る・進む）か、新しい場所（リンク・置き換え）。
type Target = { entry: HistoryEntry } | { to: Pick<Location, 'pathname' | 'search' | 'hash'> & { state?: unknown }; replace: boolean }
type Leave = { stage: 'asked' | 'going'; target: Target; from: HTMLElement | null }

export function useLeaveGuard(mustAsk: () => boolean) {
  const location = useLocation()
  const live = useLiveLocation()
  const navigate = useNavigate()
  const [leave, setLeave] = useState<Leave | null>(null)
  // 描き直しを待たずに読むための写し。
  const leaveRef = useRef<Leave | null>(null)
  const put = useCallback((next: Leave | null) => {
    leaveRef.current = next
    setLeave(next)
  }, [])

  // この画面の 1 件。
  const homeRef = useRef<HistoryEntry | null>(null)
  useLayoutEffect(() => {
    if (!isReturning(location.key)) {
      homeRef.current = currentEntry()
    }
  }, [location.key])

  // いまの popstate を止めたので、ルーターが元の 1 件へ戻す。
  const routerReturnsRef = useRef(false)
  // 元の 1 件へ名指しして戻すよう、自分で頼んである（着くまで true）。
  const homewardRef = useRef(false)
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) => {
    const pop = historyAction === 'POP'
    // ブラウザがほかの 1 件にいる間に、リンク・置き換えを通すと、ほかの 1 件をつぶす。止めて、戻り終わってから移る。
    const away = !pop && isReturning(currentLocation.key)
    const moving =
      currentLocation.pathname !== nextLocation.pathname ||
      currentLocation.search !== nextLocation.search ||
      currentLocation.hash !== nextLocation.hash
    const now = leaveRef.current
    if (pop && moving && now !== null && homewardRef.current) {
      // 前に頼んだ分で、途中のほかの 1 件に着いただけ。ここで通すと、あとから元の 1 件へ戻す頼みが動き、移ったのに戻ってくる。
      // 止めて、元の 1 件に着いてから移る。行き先は、前に覚えたまま。
      routerReturnsRef.current = true
      return true
    }
    if (!away && (!moving || now?.stage === 'going' || !mustAsk())) {
      return false
    }
    put({
      stage: now?.stage ?? 'asked',
      // 「戻る」「進む」を止めた時は、ブラウザはもう行き先の 1 件にいる。
      target: pop ? { entry: currentEntry() } : { to: nextLocation, replace: historyAction === 'REPLACE' },
      from: now?.from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    })
    routerReturnsRef.current = pop
    return true
  })
  // 止めたことは leave が覚えた。ルーターの覚えは、すぐ消す。
  useEffect(() => {
    if (blocker.state === 'blocked') {
      blocker.reset()
    }
  }, [blocker])

  const go = useCallback(() => {
    const now = leaveRef.current
    // 元の 1 件へ戻り終わっていなければ、着いた時（下の popstate）にもう一度呼ばれる。
    if (now?.stage !== 'going' || isReturning(live().key)) {
      return
    }
    const { target } = now
    if ('to' in target) {
      const { pathname, search, hash, state } = target.to
      void navigate({ pathname, search, hash }, { replace: target.replace, state })
      return
    }
    const failed = (then: () => void) => () => {
      // 待つ間に取りやめた・また変えた・行き先が替わったら、何もしない。
      if (leaveRef.current === now) {
        then()
      }
    }
    moveToEntry(target.entry, navigate, {
      gone: failed(() => void navigate('/', { replace: true })),
      // 変えた欄があれば確かめに戻り、また「移る」を押せる。なければ、この画面に残る。
      cancelled: failed(() => put(mustAsk() ? { ...now, stage: 'asked' } : null)),
    })
  }, [live, navigate, put, mustAsk])

  useEffect(() => {
    // ルーターの受け取りのあとに呼ばれる（ルーターのほうが先に登録している）。
    const onPop = () => {
      if (routerReturnsRef.current) {
        routerReturnsRef.current = false
        return
      }
      const now = live()
      if (now.pathname !== location.pathname) {
        return
      }
      if (!isReturning(now.key)) {
        homewardRef.current = false
        go()
        return
      }
      // 「戻る」が続けて来ると、ルーターは 1 つを「戻し終わった」と取りちがえ、ブラウザをほかの 1 件に残す。名指しして戻す。
      if (homeRef.current !== null) {
        const giveUp = () => {
          homewardRef.current = false
        }
        homewardRef.current = true
        moveToEntry(homeRef.current, navigate, { gone: giveUp, cancelled: giveUp })
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [go, live, navigate, location.pathname])

  // 移る。移り終わるまでは going のまま（移り終わると、画面ごと消える）。
  const proceed = useCallback(() => {
    const now = leaveRef.current
    if (now?.stage === 'asked') {
      put({ ...now, stage: 'going' })
      go()
    }
  }, [go, put])
  // 残る。移ろうとした時にフォーカスがあったものを返す。
  const stay = useCallback((): HTMLElement | null => {
    const from = leaveRef.current?.from ?? null
    put(null)
    // 止めた移動を始めた部品（戻るのリンクなど）の「押した」の覚えを、全部消す（また押せるように。U-01）。
    releaseAllPlaceClaims()
    return from
  }, [put])
  // 止めた移動を元の 1 件へ戻している途中に、画面の「戻る」を押した。もう確かめが出ていれば、それに任せる。
  // 「残る」で取りやめたあとなら、確かめを出し直す（何もしないと、押したのに何も起きない）。
  const askBack = useCallback(() => {
    if (leaveRef.current !== null || homeRef.current === null || !isReturning(live().key)) {
      return
    }
    // 古いブラウザーで変えた欄がある間は、1 つ戻らずに置き換える（Q-676）。
    const previous = canNameEntry() || !mustAsk() ? entryBefore(homeRef.current) : null
    put({
      stage: 'asked',
      target: previous === null ? { to: { pathname: '/', search: '', hash: '' }, replace: true } : { entry: previous },
      from: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    })
  }, [live, put, mustAsk])
  // 移り終わる前に、また変えた・保存した。確かめに戻る。
  const reconsider = useCallback(() => {
    const now = leaveRef.current
    if (now?.stage === 'going') {
      put({ ...now, stage: 'asked' })
    }
  }, [put])
  const isGoing = useCallback(() => leaveRef.current?.stage === 'going', [])
  return { stage: leave?.stage ?? null, proceed, stay, reconsider, isGoing, askBack }
}
