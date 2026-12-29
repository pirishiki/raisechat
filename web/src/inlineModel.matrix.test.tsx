import { act, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame, AwayNoticeProvider } from './awayNotice/AwayNoticeProvider.tsx'
import { AWAY_EARLIER_DONE, plainFailure, type Failure } from './awayNotice/context.ts'
import { FailureText } from './awayNotice/FailureText.tsx'
import { useAwayOperation, type AwayOperation } from './awayNotice/useAwayFailure.ts'

// 画面の中の赤い文だけを動かし、頼む順・届く順を全部混ぜる（L-184。表は docs/matrix-inline-failure.md の段 5）。
const person = vi.hoisted(() => ({ id: 1 }))
vi.mock('./auth/context.ts', () => ({ useAuth: () => ({ state: { status: 'authenticated', user: { id: person.id } }, recheck: async () => undefined }) }))
afterEach(() => { person.id = 1 })

// 場所（place）は、赤い文を 1 つずつ持つ部品。本流とスレッドの列のように、同じ操作を別の場所から頼める。
type Place = { begin: (key: string, want?: string) => AwayOperation; show: (f: Failure | null) => void }
function setup(places: number) {
  const at: Place[] = []
  let renders = 0
  function One({ i }: { i: number }) {
    const begin = useAwayOperation()
    const [failure, show] = useState<Failure | null>(null)
    useEffect(() => { at[i] = { begin, show } }, [begin, i])
    useEffect(() => { renders++ })
    return <div data-testid={`p${i}`}><FailureText failure={failure} className="alert-box" /></div>
  }
  const tree = () => <AwayNoticeProvider><AwayNoticeFrame />{Array.from({ length: places }, (_, i) => <One key={`${person.id}-${i}`} i={i} />)}</AwayNoticeProvider>
  const view = render(tree())
  return { at, view, renders: () => renders, become: (id: number) => { person.id = id; view.rerender(tree()) } }
}
const textAt = (i: number) => screen.getByTestId(`p${i}`).textContent ?? ''

// 出来事：B<i>＝i 番目を頼む、S<i>＝成功、F<i>＝失敗。
type Ev = { t: 'B' | 'S' | 'F'; i: number }
function interleavings(n: number): Ev[][] {
  const out: Ev[][] = []
  const go = (evs: Ev[], begun: number, open: number[]) => {
    if (begun === n && open.length === 0) { out.push(evs); return }
    if (begun < n) go([...evs, { t: 'B', i: begun }], begun + 1, [...open, begun])
    for (const i of open) for (const t of ['S', 'F'] as const) go([...evs, { t, i }], begun, open.filter((x) => x !== i))
  }
  go([], 0, [])
  return out
}
// 決まりをそのまま書いた答え（作りとは別の書き方）。場所 p に出ているはずの文：
//   その場所で最後に届いた失敗。ただし、その場所でもう一度頼んだら（前の文は消える）、なし。
//   その失敗よりあとに頼んだものが、どこかで成功していたら、なし（Y1）。
//   その失敗を頼んだあとに、先に頼んだ同じ中身のものが成功していたら、文を足す（Y3）。
function expected(evs: Ev[], place: number[], wants: string, p: number): string {
  const pos = (t: string, i: number) => evs.findIndex((e) => e.t === t && e.i === i)
  let f = -1
  for (const e of evs) if (place[e.i] === p && e.t !== 'S') f = e.t === 'F' ? e.i : -1
  if (f === -1) return ''
  const ok = evs.filter((e) => e.t === 'S').map((e) => e.i)
  if (ok.some((s) => s > f)) return ''
  return `失敗${f}。${ok.some((s) => s < f && wants[s] === wants[f] && pos('S', s) > pos('B', f)) ? AWAY_EARLIER_DONE : ''}`
}

describe('順番を混ぜる', () => {
  // 場所の割り当て：全部同じ・1 つずつ別・2 つの場所を行き来する。
  for (const [n, wantSets, placeSets] of [[2, ['aa', 'ab'], ['00', '01']], [3, ['aaa', 'aab', 'aba', 'abb'], ['000', '010', '011', '001', '012']]] as const)
    for (const w of wantSets) for (const ps of placeSets)
      it(`頼む ${n} 回（中身 ${w}・場所 ${ps}）の、全部の届く順 /R${n}${w}${ps}`, () => {
        const place = [...ps].map(Number)
        const seqs = interleavings(n)
        const bad: string[] = []
        for (const evs of seqs) {
          const { at, view } = setup(3)
          const ops: AwayOperation[] = []
          evs.forEach((e, k) => {
            const here = at[place[e.i] as number] as Place
            act(() => {
              if (e.t === 'B') { here.show(null); ops[e.i] = here.begin('k', w[e.i]) }
              else if (e.t === 'S') ops[e.i]?.done()
              else here.show((ops[e.i] as AwayOperation).here(`失敗${e.i}。`))
            })
            for (let p = 0; p < 3; p++) {
              const want = expected(evs.slice(0, k + 1), place, w, p)
              if (textAt(p) !== want) bad.push(`${evs.slice(0, k + 1).map((x) => x.t + x.i).join(' ')} 場所${p} 出た=${textAt(p)} 期待=${want}`)
            }
          })
          view.unmount()
        }
        expect(seqs.length).toBe(n === 2 ? 12 : 120)
        expect(bad.slice(0, 5)).toEqual([])
      }, 60000)
})

describe('そのほか', () => {
  it('枠と、画面の中の文は、同じ失敗なら、いつも同じ答え（両方に出る時。Y3） /U1', () => {
    const { at } = setup(1)
    const p = at[0] as Place
    const a = p.begin('k'); const b = p.begin('k')
    act(() => { b.fail('失敗。', { kind: 'http', status: 403, code: 'x', message: '理由。' } as never); p.show(b.here('失敗。理由。')) })
    act(() => a.done())
    expect(screen.getAllByRole('alert').map((e) => e.textContent)).toEqual([`失敗。理由。${AWAY_EARLIER_DONE}`, `失敗。理由。${AWAY_EARLIER_DONE}`])
    act(() => p.begin('k').done())
    expect(screen.queryAllByRole('alert')).toEqual([])
  })
  it('ほかの鍵の成功では変わらない・描き直しもしない /U2', () => {
    const { at, renders } = setup(1)
    const p = at[0] as Place
    const a = p.begin('a'); const b = p.begin('b')
    act(() => p.show(a.here('失敗。')))
    const before = renders()
    act(() => { b.done(); p.begin('b').done() })
    expect([textAt(0), renders()]).toEqual(['失敗。', before])
  })
  it('サーバーに頼んでいない断りは、成功が届いても、そのまま出る /U3', () => {
    const { at } = setup(1)
    const p = at[0] as Place
    act(() => p.show(plainFailure('このチャンネルに入っていません')))
    act(() => p.begin('k').done())
    expect(textAt(0)).toBe('このチャンネルに入っていません')
  })
  it('「。」で終わらない理由でも、文がつながる /U4', () => {
    const { at } = setup(1)
    const p = at[0] as Place
    const a = p.begin('k'); const b = p.begin('k')
    act(() => p.show(b.here('このチャンネルは削除されました'))); act(() => a.done())
    expect(textAt(0)).toBe(`このチャンネルは削除されました。${AWAY_EARLIER_DONE}`)
  })
  it('人が替わったら、前の人の成功は、新しい人の赤い文を変えない /U5', () => {
    const { at, become } = setup(1)
    const old = (at[0] as Place).begin('k')
    const old2 = (at[0] as Place).begin('k')
    become(2)
    const p = at[0] as Place
    const mine = p.begin('k')
    act(() => p.show(mine.here('失敗。')))
    act(() => { old.done(); old2.done() })
    expect(textAt(0)).toBe('失敗。')
  })
})
