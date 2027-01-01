import { useLayoutEffect, useRef, useState } from 'react'
import { focusNoScroll } from './focusFrame.ts'
import { keptAfterRead, mergeKept, type Kept, type KeptPhase } from './keptRows.ts'

// 押すと消える・増える行の一覧（L-203 の K27・I15。招待リンク・メンバー・チャンネル・ワークスペース・DM の相手）。
// 押した行は、押した時から画面を開いている間、同じ場所に残す。新しく足した行は一番下に置く。画面設計書 S-07「残す行」。
// 招待の窓（channels/inviteRows.ts）は、入っている人の一覧も一緒に動くので、別に持つ。

type State<T> = {
  rows: readonly T[]
  kept: ReadonlyMap<number, Kept>
  // サーバーの一覧にいる番号（1 回も読めていない間は null）。
  listed: ReadonlySet<number> | null
  // 次に読めた時に、一番下に足す番号（自分の操作で出てくる行。上に足すと、下の行が押し下がる）。
  below: ReadonlySet<number>
}

// 行の形。ready＝ふつうの行、waiting＝返事待ち（確かめのまま）、locked＝押せない形。
export type RowShape = 'ready' | 'waiting' | 'locked'

export function useKeptRows<T extends { id: number }>() {
  const [state, setState] = useState<State<T>>({ rows: [], kept: new Map(), listed: null, below: new Set() })
  const clockRef = useRef(0)
  const phaseOf = (id: number) => state.kept.get(id)?.phase
  return {
    rows: state.rows,
    // サーバーの数：一覧にいる数から、この画面で済んで、まだ読み直せていない分を引く。
    count: [...(state.listed ?? [])].filter((id) => phaseOf(id) !== 'done').length,
    isKept: (id: number) => state.kept.has(id),
    shapeOf: (id: number): RowShape => {
      const phase = phaseOf(id)
      if (phase === 'waiting') return 'waiting'
      if (phase === 'done' || phase === 'gone') return 'locked'
      // できなかったが、一覧から消えた（本当はできていた・ほかの人が先にした）。サーバーと反対のまま押せる形にしない。
      return state.listed?.has(id) === true ? 'ready' : 'locked'
    },
    // 押せない形の行が、自分の操作で済んだ行か。false なら「〜しました」と言わず、今の様子を書く（Q-1095）：
    // 相手がもういなかった・失敗したあとで一覧から消えた（ほかの人が先にした・返事だけ届かず本当はできていた、のどちらかは分からない）。
    doneByMe: (id: number) => phaseOf(id) === 'done',
    // 相手がもういないと、サーバーが答えた行か。
    isGone: (id: number) => phaseOf(id) === 'gone',
    // 出来事の番号。読み始める時と、結果が分かった時に取る（結果より前に始めた読みで、押せる形に戻さないため）。
    tick: () => ++clockRef.current,
    read: (list: readonly T[], startedAt: number) =>
      setState((prev) => {
        const listed = new Set(list.map((row) => row.id))
        const kept = keptAfterRead(prev.kept, startedAt, (id) => listed.has(id))
        const shown = new Set(prev.rows.map((row) => row.id))
        const last = list.filter((row) => prev.below.has(row.id) && !shown.has(row.id))
        const rows = mergeKept(prev.rows, list.filter((row) => !last.includes(row)), (id) => kept.has(id))
        return { rows: [...rows, ...last], kept, listed, below: new Set([...prev.below].filter((id) => !listed.has(id))) }
      }),
    press: (id: number) => setState((prev) => ({ ...prev, kept: new Map(prev.kept).set(id, { phase: 'waiting', at: 0 }) })),
    settle: (id: number, phase: Exclude<KeptPhase, 'waiting'>, at: number) =>
      setState((prev) => ({ ...prev, kept: new Map(prev.kept).set(id, { phase, at }) })),
    // 自分が作った行。もうあれば中身だけを替える（同じ送信の返事が 2 回届いた時など）。まだ読めていなければ、読みに任せる。
    add: (row: T) =>
      setState((prev) =>
        prev.listed === null
          ? prev
          : {
              ...prev,
              rows: prev.rows.some((r) => r.id === row.id) ? prev.rows.map((r) => (r.id === row.id ? row : r)) : [...prev.rows, row],
              listed: new Set(prev.listed).add(row.id),
            },
      ),
    addBelow: (id: number) => setState((prev) => ({ ...prev, below: new Set(prev.below).add(id) })),
  }
}

// 行の確かめが閉じて、その行が押せない形になった時、行き場をなくしたフォーカスを、同じ行の押せないボタンへ置く
// （Q-1080。見出しへは移さない。画面も送らない＝K27）。ほかの場所へ自分で移っていた人のフォーカスは、動かさない。
export function useFocusLockedRow(confirmId: number | null, shapeOf: (id: number) => RowShape, buttonOf: (id: number) => HTMLElement | null | undefined): void {
  const beforeRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    const before = beforeRef.current
    beforeRef.current = confirmId
    if (before === null || before === confirmId || shapeOf(before) !== 'locked') {
      return
    }
    const active = document.activeElement
    if (active === null || active === document.body) {
      focusNoScroll(buttonOf(before), true)
    }
  })
}
