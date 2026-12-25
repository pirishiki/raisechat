import { useCallback, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { useLiveLocation } from './liveLocation.ts'
import { releaseAllPlaceClaims } from './useOncePerPlace.ts'

// 履歴の 1 件を名指しして移る（「今から数えて 1 つ戻る」は、人の「戻る」と重なると足し算になる。Q-671）。
// 古いブラウザー（Chrome 101・Firefox 146・Safari 26.1 以前）にはない（Q-672）。
const historyEntries = () => window.navigation as Navigation | undefined

type RouterMark = { key?: string; idx?: number } | null
const browserMark = () => window.history.state as RouterMark

// 履歴の 1 件。key：ブラウザが付けた名前（置き換えても変わらない。名指しできないブラウザーでは null）。
// idx：ルーターが付けた順番の番号（アプリを開いた 1 件が 0）。
export type HistoryEntry = { key: string | null; idx: number }

export function currentEntry(): HistoryEntry {
  return { key: historyEntries()?.currentEntry?.key ?? null, idx: browserMark()?.idx ?? 0 }
}

const sameEntry = (a: HistoryEntry, b: HistoryEntry) => a.key === b.key && a.idx === b.idx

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

// ブラウザの 1 件と、ルーターの場所が食いちがっているか（移動を止めたルーターが、元の 1 件へ戻している途中など）。
export function isReturning(routerKey: string): boolean {
  return (browserMark()?.key ?? 'default') !== routerKey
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
  if (entries === undefined || to.key === null) {
    if (to.idx !== here.idx) {
      void navigate(to.idx - here.idx)
    }
    return
  }
  const moving = entries.traverseTo(to.key)
  moving.committed?.catch((error: unknown) => {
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
  moving.finished?.catch(() => {})
}

// 履歴を 1 つ戻る（「戻る」「閉じる」「←」。U-01）。1 つ前がなければ・捨てられていたら、otherwise（置き換え）を呼ぶ。
export function useStepBack(): (otherwise: () => void, cancelled?: () => void) => void {
  const navigate = useNavigate()
  return useCallback(
    (otherwise, cancelled) => {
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
    },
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
    return live().pathname !== location.pathname || (drawn !== null && !sameEntry(drawn, currentEntry()))
  }, [live, location.pathname])
}
