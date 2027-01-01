// 順番を混ぜるテストのための、種（たね）を決めた乱数。同じ種なら、いつも同じ並びになるので、落ちた種をそのまま動かし直せる。
export type Seeded = {
  // 0 以上 n 未満の整数。
  int: (n: number) => number
  pick: <T>(list: readonly T[]) => T
}

// mulberry32（32 ビットの短い作り方）。
export function seeded(seed: number): Seeded {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  return { int, pick: (list) => list[int(list.length)] as (typeof list)[number] }
}
