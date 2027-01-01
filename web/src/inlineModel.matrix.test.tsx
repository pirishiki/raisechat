import { act, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame, AwayNoticeProvider } from './awayNotice/AwayNoticeProvider.tsx'
import { AWAY_EARLIER_DONE } from './awayNotice/context.ts'
import { FailureList } from './awayNotice/FailureList.tsx'
import { useAwayOperation, type AwayOperation } from './awayNotice/useAwayFailure.ts'
import { useNotJoinedNotice } from './awayNotice/useNotJoinedNotice.ts'

// 画面の中の赤い文だけを動かし、頼む順・届く順を全部混ぜる（L-184。表は docs/matrix-inline-failure.md の段 5）。
// L-191 で、赤い文は部品ごとではなく、鍵ごとの 1 つの置き場が持つ（docs/matrix-failure-list.md の T1）。見えている場所の全部に、同じ文が出る（T9）。
const person = vi.hoisted(() => ({ id: 1 }))
vi.mock('./auth/context.ts', () => ({ useAuth: () => ({ state: { status: 'authenticated', user: { id: person.id } }, recheck: async () => undefined }) }))
afterEach(() => { person.id = 1 })

// 場所（place）は、赤い文を出す部品。本流とスレッドの列のように、同じ操作を別の場所から頼める。visible が false なら、文は枠に出る。
type Place = { begin: (key: string, want?: string) => AwayOperation; tellNotJoined: ReturnType<typeof useNotJoinedNotice> }
function setup(places: number, visible = true) {
  const at: Place[] = []
  let renders = 0
  function One({ i }: { i: number }) {
    const begin = useAwayOperation()
    const tellNotJoined = useNotJoinedNotice()
    useEffect(() => { at[i] = { begin, tellNotJoined } }, [begin, tellNotJoined, i])
    useEffect(() => { renders++ })
    return <div data-testid={`p${i}`}><FailureList match="k" visible={visible} focusAfter={() => undefined} /></div>
  }
  const tree = () => <AwayNoticeProvider><AwayNoticeFrame />{Array.from({ length: places }, (_, i) => <One key={`${person.id}-${i}`} i={i} />)}</AwayNoticeProvider>
  const view = render(tree())
  return { at, view, renders: () => renders, become: (id: number) => { person.id = id; view.rerender(tree()) } }
}
const textsAt = (i: number) => Array.from(screen.getByTestId(`p${i}`).querySelectorAll('[role="alert"]')).map((e) => e.textContent ?? '')
// 断りの理由（サーバーの文）だけを出す失敗。
const refused = (message: string) => ({ kind: 'http', status: 403, code: 'x', message }) as never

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
// 決まりをそのまま書いた答え（作りとは別の書き方）。どの場所にも出ているはずの文：
//   届いた失敗のうち、いちばんあとに頼んだもの（L-191 の T3。前は、場所ごとに最後に届いたもの）。
//   そのあとで、どこかでもう一度頼んだら（前の文は消える。T3）、なし。
//   その失敗よりあとに頼んだものが、どこかで成功していたら、なし（Y1）。
//   その失敗を頼んだあとに、先に頼んだ同じ中身のものが成功していたら、文を足す（Y3）。
function expected(evs: Ev[], wants: string): string[] {
  const pos = (t: string, i: number) => evs.findIndex((e) => e.t === t && e.i === i)
  const f = Math.max(-1, ...evs.filter((e) => e.t === 'F').map((e) => e.i))
  if (f === -1 || evs.slice(pos('F', f)).some((e) => e.t === 'B')) return []
  const ok = evs.filter((e) => e.t === 'S').map((e) => e.i)
  if (ok.some((s) => s > f)) return []
  return [`失敗${f}。${ok.some((s) => s < f && wants[s] === wants[f] && pos('S', s) > pos('B', f)) ? AWAY_EARLIER_DONE : ''}`]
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
            act(() => {
              if (e.t === 'B') ops[e.i] = (at[place[e.i] as number] as Place).begin('k', w[e.i])
              else if (e.t === 'S') ops[e.i]?.done()
              else ops[e.i]?.fail('', refused(`失敗${e.i}。`))
            })
            const want = expected(evs.slice(0, k + 1), w)
            for (let p = 0; p < 3; p++)
              if (JSON.stringify(textsAt(p)) !== JSON.stringify(want)) bad.push(`${evs.slice(0, k + 1).map((x) => x.t + x.i).join(' ')} 場所${p} 出た=${textsAt(p)} 期待=${want}`)
            // 見えている場所があるので、枠には出ない（T9）。
            if (document.querySelector('.away-notices') !== null) bad.push('枠にも出た')
          })
          view.unmount()
        }
        expect(seqs.length).toBe(n === 2 ? 12 : 120)
        expect(bad.slice(0, 5)).toEqual([])
      }, 60000)
})

describe('そのほか', () => {
  // 前は、枠と画面の中に同時に出る時の答えを比べていた。L-191 の T9 で同時には出なくなったので、出る場所だけを変えて比べる。
  it.each([['画面の中', true], ['枠', false]])('枠と、画面の中の文は、同じ失敗なら、いつも同じ答え（%s。Y3） /U1', (_name, visible) => {
    const { at } = setup(1, visible)
    const p = at[0] as Place
    const a = p.begin('k'); const b = p.begin('k')
    act(() => b.fail('失敗。', refused('理由。')))
    act(() => a.done())
    expect(screen.getAllByRole('alert').map((e) => e.textContent)).toEqual([`失敗。理由。${AWAY_EARLIER_DONE}`])
    expect(textsAt(0)).toHaveLength(visible ? 1 : 0)
    act(() => p.begin('k').done())
    expect(screen.queryAllByRole('alert')).toEqual([])
  })
  it('ほかの鍵の成功では変わらない・描き直しもしない /U2', () => {
    const { at, renders } = setup(1)
    const p = at[0] as Place
    const a = p.begin('k'); const b = p.begin('b')
    act(() => a.fail('', refused('失敗。')))
    const before = renders()
    act(() => { b.done(); p.begin('b').done() })
    expect([textsAt(0), renders()]).toEqual([['失敗。'], before])
  })
  // 抜ける前に頼んだ分（react:…）と、抜けたあとに押した断り（react-notjoined:…）は、鍵がちがう（L-203 の表③i）。
  it('サーバーに頼んでいない断りは、同じメッセージの頼みが成功しても・失敗しても、そのまま出る /U3', () => {
    const { at } = setup(1)
    const p = at[0] as Place
    const a = p.begin('react:7:1:👍'); const b = p.begin('react:7:1:🎉')
    act(() => p.tellNotJoined(7, 1, '#dev'))
    const told = '#dev のメッセージにリアクションを付けられませんでした。このチャンネルに入っていません'
    act(() => a.done())
    expect(screen.getAllByRole('alert').map((e) => e.textContent)).toEqual([told])
    act(() => b.fail('🎉 を付けられませんでした。', refused('このチャンネルに入っていません')))
    expect(screen.getAllByRole('alert').map((e) => e.textContent)).toEqual([told, '🎉 を付けられませんでした。このチャンネルに入っていません'])
  })
  it('「。」で終わらない理由でも、文がつながる /U4', () => {
    const { at } = setup(1)
    const p = at[0] as Place
    const a = p.begin('k'); const b = p.begin('k')
    act(() => b.fail('', refused('このチャンネルは削除されました'))); act(() => a.done())
    expect(textsAt(0)).toEqual([`このチャンネルは削除されました。${AWAY_EARLIER_DONE}`])
  })
  it('人が替わったら、前の人の成功は、新しい人の赤い文を変えない /U5', () => {
    const { at, become } = setup(1)
    const old = (at[0] as Place).begin('k')
    const old2 = (at[0] as Place).begin('k')
    become(2)
    const p = at[0] as Place
    const mine = p.begin('k')
    act(() => mine.fail('', refused('失敗。')))
    act(() => { old.done(); old2.done() })
    expect(textsAt(0)).toEqual(['失敗。'])
  })
})
