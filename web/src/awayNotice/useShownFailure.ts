import { useMemo, useSyncExternalStore } from 'react'
import type { Notice, NoticeStore } from './store.ts'

const NONE: readonly Notice[] = []
const watchNothing = () => () => undefined

// 置き場から、その鍵の失敗だけを読む。中身が同じなら前と同じ物を返す（ほかの鍵が変わっても、描き直さない。T10）。
export function useShownFailures(store: NoticeStore | null, patterns: readonly string[]): readonly Notice[] {
  const read = useMemo(() => {
    let last = NONE
    return () => {
      const next = store?.failures(patterns) ?? NONE
      if (next.length !== last.length || next.some((n, i) => n !== last[i])) {
        last = next
      }
      return last
    }
  }, [store, patterns])
  return useSyncExternalStore(store?.subscribe ?? watchNothing, read)
}
