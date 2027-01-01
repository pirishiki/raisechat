// 今、画面に開いている編集の欄の、入れ物の名前（lib/attachmentUploads.ts の editSlot）。
// 「参加する」の枠の手がかりは、欄に見えている書きかけを数えない（R7）。枠は本流とスレッドの列に 1 つずつ出て、
// どちらもチャンネル全体の書きかけを見るが、もう片方の列で欄が開いているかは、列の中からは分からない。そのため、ここに集める。

import { useLayoutEffect, useSyncExternalStore } from 'react'

// 描き直しのたびに同じ物を返せるように、変わる時だけ作り直す。
let open: readonly string[] = []
const listeners = new Set<() => void>()

function change(next: readonly string[]): void {
  open = next
  for (const l of listeners) {
    l()
  }
}

// 編集の欄を出している間、その入れ物の名前を載せる。出していなければ null。
export function useMarkEditOpen(slot: string | null): void {
  useLayoutEffect(() => {
    if (slot === null) {
      return
    }
    change([...open, slot])
    return () => {
      // 1 つだけ外す（列の作り直しで、新しい列が先に同じ名前を載せることがある）。
      const i = open.indexOf(slot)
      change(open.filter((_, k) => k !== i))
    }
  }, [slot])
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useOpenEdits(): readonly string[] {
  return useSyncExternalStore(subscribe, () => open)
}
