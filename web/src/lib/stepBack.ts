import { useCallback, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { useLiveLocation } from './liveLocation.ts'
import { beginMove, currentEntry, isReturning, isStuck, placeEntry, sameEntry, traverse, whenInPlace, type HistoryEntry } from './moveOrder.ts'
import { releaseAllPlaceClaims } from './useOncePerPlace.ts'

export { currentEntry } from './moveOrder.ts'

// 履歴の 1 件を名指しして移る（「今から数えて 1 つ戻る」は、人の「戻る」と重なると足し算になる。Q-671）。
// 古いブラウザー（Chrome 101・Firefox 146・Safari 26.1 以前）にはない（Q-672）。
const historyEntries = () => window.navigation as Navigation | undefined

// 1 つ前も、このアプリの画面か。
export function hasPreviousInApp(): boolean {
  return currentEntry().idx > 0
}

// その 1 件の 1 つ前（アプリの中にあり、捨てられていなければ）。
export function entryBefore(entry: HistoryEntry): HistoryEntry | null {
  if (entry.idx === 0) {
    return null
  }
  const list = historyEntries()?.entries()
  if (list === undefined) {
    return { key: null, idx: entry.idx - 1 }
  }
  const previous = list[list.findIndex((e) => e.key === entry.key) - 1]
  return previous === undefined ? null : { key: previous.key, idx: entry.idx - 1 }
}

// 行き先を名指しできるブラウザーか。
export function canNameEntry(): boolean {
  return historyEntries() !== undefined
}

type Failure = {
  // その 1 件が、履歴の上限で捨てられていた（Firefox は、名指しして初めて分かる）。
  gone: () => void
  // ほかの理由で取り消された。
  cancelled?: () => void
}

// 履歴の 1 件へ移る。失敗の知らせは、まだ頼んだ時の 1 件にいる時だけ伝える（待つ間に人が移っていたら、移った先をつぶさない）。
export function moveToEntry(to: HistoryEntry, navigate: NavigateFunction, failure: Failure): void {
  const here = currentEntry()
  const entries = historyEntries()
  if (entries === undefined || to.key === null || isStuck(to.key)) {
    if (to.idx !== here.idx) {
      void navigate(to.idx - here.idx)
    }
    return
  }
  // もうその 1 件にいるなら、着く知らせは来ない。
  const failed = to.key === here.key ? () => {} : beginMove(to.key)
  traverse(entries, to.key).committed?.catch((error: unknown) => {
    failed()
    if (!sameEntry(here, currentEntry())) {
      return
    }
    releaseAllPlaceClaims()
    if (error instanceof DOMException && error.name === 'InvalidStateError') {
      failure.gone()
    } else {
      failure.cancelled?.()
    }
  })
}

// 履歴を 1 つ戻る（「戻る」「閉じる」「←」。U-01）。1 つ前がなければ・捨てられていたら、otherwise（置き換え）を呼ぶ。
export function useStepBack(): (otherwise: () => void, cancelled?: () => void) => void {
  const navigate = useNavigate()
  return useCallback(
    (otherwise, cancelled) =>
      whenInPlace(() => {
        const entries = historyEntries()
        if (entries === undefined || entries.currentEntry === null) {
          void navigate(-1)
          return
        }
        const previous = entries.entries()[entries.currentEntry.index - 1]
        if (previous === undefined) {
          otherwise()
          return
        }
        moveToEntry({ key: previous.key, idx: currentEntry().idx - 1 }, navigate, { gone: otherwise, cancelled })
      }),
    [navigate],
  )
}

// この画面を描いた 1 件から、もう移っているか（画面は描き直しの前・止めた移動を元へ戻している途中）。
// 移っていたら、「戻る」「←」は何もしない：もう移ったか、止めた移動の確かめが出る。
// アプリの書きかえ（同じ 1 件の置き換え）は、移ったと数えない。場所の札で比べると、押したのに何も起きない。
export function usePlaceLeft(): () => boolean {
  const location = useLocation()
  const live = useLiveLocation()
  const drawnRef = useRef<HistoryEntry | null>(null)
  useLayoutEffect(() => {
    if (!isReturning(location.key)) {
      drawnRef.current = currentEntry()
    }
  }, [location.key])
  return useCallback(() => {
    const drawn = drawnRef.current
    return live().pathname !== location.pathname || (drawn !== null && !sameEntry(drawn, placeEntry()))
  }, [live, location.pathname])
}
