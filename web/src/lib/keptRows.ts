// 一覧で押した行を、一覧から外れても同じ場所に残す（L-203 の K6・K27・I15）。
// 一覧はサーバーの返事で丸ごと替わるので、残す行を、読んだ結果に重ねて並びを作る。

// 返事を待っている／できた／相手がもういない／できなかった。
export type KeptPhase = 'waiting' | 'done' | 'gone' | 'failed'
// at：その結果が分かった時の番号。これより後に始めた読みだけが、「今はまた押せる」と言える（前に始めた読みは、結果の前の様子かもしれない）。
export type Kept = { phase: KeptPhase; at: number }

// prev：今出ている行。next：読んだ一覧。keeps：残す行か。
// 今出ている行の順を先に当て、新しく増えた行だけを、読んだ一覧で 1 つ前にある行の後ろ（なければ一番上）に入れる。
// 読んだ一覧の順に残す行を差しこむ形にすると、残した行の前後が出入りした時に、前からある行どうしが入れ替わる（I15）。
export function mergeKept<T extends { id: number }>(prev: readonly T[], next: readonly T[], keeps: (id: number) => boolean): T[] {
  const latest = new Map(next.map((row) => [row.id, row]))
  const rows = prev.filter((row) => latest.has(row.id) || keeps(row.id)).map((row) => latest.get(row.id) ?? row)
  next.forEach((row, i) => {
    if (!rows.some((r) => r.id === row.id)) {
      // 1 つ前の行は、もう入っている（上から順に入れるため）。
      const above = i === 0 ? -1 : rows.findIndex((r) => r.id === next[i - 1].id)
      rows.splice(above + 1, 0, row)
    }
  })
  return rows
}

// 一覧を読めた後も、残しておくもの。できた・いないの行は、その後に始めた読みで一覧にまたいたら、ふつうの行に戻す（K6・？11）。
export function keptAfterRead(kept: ReadonlyMap<number, Kept>, startedAt: number, listed: (id: number) => boolean): Map<number, Kept> {
  return new Map([...kept].filter(([id, k]) => !((k.phase === 'done' || k.phase === 'gone') && startedAt > k.at && listed(id))))
}
