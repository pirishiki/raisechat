import { useCallback, useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import { armWaitMs } from '../lib/useArmed.ts'
import type { Notice, NoticeStore } from './store.ts'

// 枠の知らせの「閉じる」を受けない 0.5 秒（画面設計書 4.8。L-203 の K18・Q-939・Q-1072・Q-1076）。
//   fresh：新しく出た。押しは下の物へ届ける（CSS の pointer-events: none）。キーは効く。
//   held ：前からある知らせの場所が動いた・同じ場所で別の結果に替わった。押しを受けずに止める（下へは通さない：
//          見えている文の上を押して、見えない下の物が動くため）。キーは効く。
//   keys ：アプリが「閉じる」へフォーカスを移した。続けて押した Enter で、読む前に閉じないよう、キーも受けない。
//          fresh・held と重なることがあるので、別に数える。
// 窓の中の置き場（FailureTray）も使う。置き場の下には押す物がないので、新しく出た時も held（受けずに止める）にする。
type Wait = 'fresh' | 'held'
type Mark = {
  id: string
  start: number
  box: string
  frame: Element
  wait: Wait | null
  waitTimer?: ReturnType<typeof setTimeout>
  keys: boolean
  keysTimer?: ReturnType<typeof setTimeout>
}
// redraws：いま出ている枠の描き直し。
type Guard = { marks: Map<string, Mark>; redraws: Set<() => void> }

// 印は、画面の部品ではなく置き場ごとに持つ：画面を移って枠の部品が作り直されても、残った知らせを「新しく出た」と数え直さない。
const guards = new WeakMap<NoticeStore, Guard>()
const newGuard = (): Guard => ({ marks: new Map(), redraws: new Set() })
function guardOf(store: NoticeStore): Guard {
  let guard = guards.get(store)
  if (guard === undefined) {
    guard = newGuard()
    guards.set(store, guard)
  }
  return guard
}

// 「閉じる」と文の場所。拡大・キーボードで見えている範囲がずれた分も入れる。1px 未満のちがいは、動いたと数えない。
function boxOf(el: Element): string {
  const notice = el.getBoundingClientRect()
  const close = (el.lastElementChild ?? el).getBoundingClientRect()
  const top = window.visualViewport?.offsetTop ?? 0
  return [notice.top - top, close.top - top, close.left, close.width, close.height].map(Math.round).join()
}

function forget(guard: Guard, key: string, mark: Mark) {
  clearTimeout(mark.waitTimer)
  clearTimeout(mark.keysTimer)
  guard.marks.delete(key)
}

// 待つ長さが 0（ふだんのテスト）なら、待たせない。時計（setTimeout）の終わりと同時に受け始める（書き直しを待たない。useArmed と同じ）。
function hold(guard: Guard, mark: Mark, wait: Wait) {
  clearTimeout(mark.waitTimer)
  const ms = armWaitMs()
  mark.wait = ms === 0 ? null : wait
  if (ms > 0) {
    mark.waitTimer = setTimeout(() => {
      mark.wait = null
      guard.redraws.forEach((redraw) => redraw())
    }, ms)
  }
}

const classOf = (mark: Mark) => `${mark.wait === null ? '' : ` away-notice-${mark.wait}`}${mark.keys ? ' away-notice-keys' : ''}`

export type NoticeGuard = {
  // 知らせの箱に足す class（鍵ごと）。
  waiting: ReadonlyMap<string, string>
  // 場所をはかり直す。新しく見えた知らせがあれば true。
  measure: (moved: boolean) => boolean
  // アプリが、この知らせの「閉じる」へフォーカスを移した。
  holdKeys: (key: string) => void
  // この押し（byPointer：指・マウス・ペン）を、受けてよいか。
  accepts: (key: string, byPointer: boolean) => boolean
}

// where：'tray' は窓の中の置き場。印は、枠と分けてその置き場だけで持つ（窓を閉じて枠に移った文は、枠で「新しく出た」と数える）。
export function useNoticeGuard(store: NoticeStore, notices: readonly Notice[], frameRef: RefObject<HTMLElement | null>, where: 'frame' | 'tray' = 'frame'): NoticeGuard {
  const [own] = useState(newGuard)
  const guard = useMemo(() => (where === 'tray' ? own : guardOf(store)), [store, where, own])
  const [waiting, setWaiting] = useState<ReadonlyMap<string, string>>(() => new Map())
  const redraw = useCallback(() => {
    const next = new Map([...guard.marks].map(([key, mark]) => [key, classOf(mark)] as const).filter(([, name]) => name !== ''))
    setWaiting((prev) => (prev.size === next.size && [...next].every(([key, name]) => prev.get(key) === name) ? prev : next))
  }, [guard])
  useLayoutEffect(() => {
    guard.redraws.add(redraw)
    return () => void guard.redraws.delete(redraw)
  }, [guard, redraw])

  const measure = (moved: boolean): boolean => {
    const frame = frameRef.current
    for (const [key, mark] of guard.marks) {
      if (!notices.some((n) => n.op.key === key)) {
        forget(guard, key, mark)
      }
    }
    if (frame === null) {
      redraw()
      return false
    }
    // 窓の後ろにある間は、読めないので、初めての知らせの 0.5 秒を数え始めない（窓を閉じて、見えた時から数える）。
    const readable = frame.closest('[inert]') === null
    let added = false
    const boxes = frame.querySelectorAll('.away-notice')
    notices.forEach((notice, i) => {
      const el = boxes[i]
      if (el === undefined) {
        return
      }
      const key = notice.op.key
      const now = { id: notice.id, start: notice.op.start, box: boxOf(el), frame }
      const mark = guard.marks.get(key)
      if (mark === undefined) {
        if (readable) {
          const fresh: Mark = { ...now, wait: null, keys: false }
          guard.marks.set(key, fresh)
          hold(guard, fresh, where === 'tray' ? 'held' : 'fresh')
          added = true
        }
        return
      }
      const replaced = mark.id !== now.id || mark.start !== now.start
      // 画面を移って枠の部品が替わった時、素通しの途中だった知らせは、もう「新しく出た」ではないので、止めるほうに替える。
      const carried = mark.frame !== frame && mark.wait === 'fresh'
      if (replaced || carried || (moved && mark.frame === frame && mark.box !== now.box)) {
        hold(guard, mark, 'held')
      }
      Object.assign(mark, now)
    })
    redraw()
    return added
  }

  const holdKeys = (key: string) => {
    const mark = guard.marks.get(key)
    const ms = armWaitMs()
    if (mark === undefined || ms === 0) {
      return
    }
    clearTimeout(mark.keysTimer)
    mark.keys = true
    mark.keysTimer = setTimeout(() => {
      mark.keys = false
      guard.redraws.forEach((redraw) => redraw())
    }, ms)
    redraw()
  }

  const accepts = (key: string, byPointer: boolean) => {
    const mark = guard.marks.get(key)
    return mark === undefined || (byPointer ? mark.wait === null : !mark.keys)
  }

  return { waiting, measure, holdKeys, accepts }
}
