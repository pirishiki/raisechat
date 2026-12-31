import { act, render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame, AwayNoticeProvider } from './awayNotice/AwayNoticeProvider.tsx'
import { useAwayOperation, type AwayOperation } from './awayNotice/useAwayFailure.ts'

// 今ログインしている人の番号（人が替わる場面で変える）。
const person = vi.hoisted(() => ({ id: 1 }))
vi.mock('./auth/context.ts', () => ({ useAuth: () => ({ state: { status: 'authenticated', user: { id: person.id } }, recheck: async () => undefined }) }))
afterEach(() => { person.id = 1 })

type Begin = (key: string, want?: string) => AwayOperation
function setup() {
  let begin: Begin | null = null
  function Grab() {
    const b = useAwayOperation()
    useEffect(() => { begin = b })
    return null
  }
  // 人が替わると、本物と同じく、中の部品ごと作り直す（key）。
  const tree = () => <AwayNoticeProvider><AwayNoticeFrame /><Grab key={person.id} /></AwayNoticeProvider>
  const view = render(tree())
  return { become: (id: number) => { person.id = id; view.rerender(tree()) }, begin: ((k, w) => (begin as Begin)(k, w)) as Begin, view }
}
const shown = () => screen.queryAllByRole('alert').map((e) => { const t = e.textContent ?? ''; return t.replace(/。.*/, '') + (t.endsWith('先に押した分はできたので、今の様子を確かめてください。') ? '＋' : '') })

// 出来事：C＝「閉じる」、B<i>＝i 番目を頼む、S<i>＝成功が届く、F<i>＝失敗が届く。
type Ev = { t: 'B' | 'S' | 'F' | 'C'; i: number }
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
// 決まりをそのまま書いた答え（作りとは別の書き方）：そこまでの出来事だけから、出ているはずの知らせを決める。
//   出るのは、届いた失敗のうち、いちばんあとに頼んだもの 1 つだけ。あとに頼んだものが成功していたら、出ない。
//   もう一度頼んだら、前の失敗は消える（L-191 の T3）。それより古い失敗があとから届いても、出さない（同じ T3・問 10）。
//   頼んだあとに、先に頼んだ同じ中身のものが成功していたら「＋」（先に押した分はできたので、…）。
//   「閉じる」の前に届いた失敗も、それより古い失敗も、もう出ない（問 10）。
function expected(evs: Ev[], wants: string[]): string[] {
  const pos = (t: string, i: number) => evs.findIndex((e) => e.t === t && e.i === i)
  const cleared = Math.max(...['C', 'B'].map((t) => evs.map((e) => e.t as string).lastIndexOf(t)))
  const ok = evs.filter((e) => e.t === 'S').map((e) => e.i)
  const f = Math.max(-1, ...evs.filter((e) => e.t === 'F').map((e) => e.i))
  if (f === -1 || pos('F', f) < cleared || ok.some((s) => s > f)) return []
  return [`失敗${f}${ok.some((s) => s < f && wants[s] === wants[f] && pos('S', s) > pos('B', f)) ? '＋' : ''}`]
}
// 出ている知らせを、どこかで 1 回閉じる順番も足す。
const withClose = (seqs: Ev[][]) => seqs.flatMap((evs) => [evs, ...evs.map((_, k) => [...evs.slice(0, k + 1), { t: 'C' as const, i: -1 }, ...evs.slice(k + 1)])])

describe('順番を混ぜる', () => {
  for (const [n, wantSets] of [[2, ['aa', 'ab']], [3, ['aaa', 'aab', 'aba', 'abb']]] as const) for (const w of wantSets)
    it(`頼む ${n} 回（中身 ${w}）の、全部の届く順 /M${n}${w}`, () => {
      const plain = interleavings(n)
      const seqs = withClose(plain)
      const bad: string[] = []
      for (const evs of seqs) {
        const { begin, view } = setup()
        const ops: AwayOperation[] = []
        evs.forEach((e, k) => {
          act(() => {
            if (e.t === 'B') ops[e.i] = begin('k', w[e.i])
            else if (e.t === 'S') ops[e.i]?.done()
            else if (e.t === 'C') screen.queryByRole('button', { name: '閉じる' })?.click()
            else ops[e.i]?.fail(`失敗${e.i}。`, null)
          })
          const want = expected(evs.slice(0, k + 1), [...w])
          if (JSON.stringify(shown()) !== JSON.stringify(want)) bad.push(evs.slice(0, k + 1).map((x) => x.t + x.i).join(' ') + ` 出た=${shown()} 期待=${want}`)
        })
        view.unmount()
      }
      expect([plain.length, seqs.length]).toEqual(n === 2 ? [12, 60] : [120, 840])
      expect(bad.slice(0, 5)).toEqual([])
    }, 60000)
  it('ほかの鍵の成功・失敗は、混ざらない /K1', () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('b')
    act(() => b.done()); act(() => a.fail('失敗a。', null)); expect(shown()).toEqual(['失敗a'])
    act(() => begin('b').done()); expect(shown()).toEqual(['失敗a'])
  })
  it('失敗を閉じたあと、古いほうの失敗が届く：出さない（人はもう、新しいほうの答えを見て閉じた。L-191 の問 10） /K2', () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('a')
    act(() => b.fail('失敗2。', null)); act(() => screen.getByRole('button', { name: '閉じる' }).click()); expect(shown()).toEqual([])
    act(() => a.fail('失敗1。', null)); expect(shown()).toEqual([])
  })
  it('ログイン切れの確かめ直しの間に、あとから頼んだほうが成功した：出さない /K4', async () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('a')
    await act(async () => { a.fail('失敗1。', { kind: 'http', status: 401, code: 'unauthenticated', message: '' } as never); b.done() })
    expect(shown()).toEqual([])
  })
  it('失敗でない知らせが出ているところへ、先に頼んだ同じことの成功が届いても、文を足さない /K5', () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('a')
    act(() => b.tell('前に作ったものです。')); act(() => a.done())
    expect(screen.getByRole('alert').textContent).toBe('前に作ったものです。')
  })
  it('理由がない失敗（届かない・20 秒・サーバーの中の失敗）でも、文がつながる /K6', () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('a')
    act(() => b.fail('#random から抜けられませんでした。', { kind: 'network' } as never)); act(() => a.done()); act(() => a.done())
    expect(screen.getByRole('alert').textContent).toBe('#random から抜けられませんでした。通信を確かめて、もう一度試してください。先に押した分はできたので、今の様子を確かめてください。')
  })
  it('「。」で終わらないサーバーの理由でも、文がつながる /K7', () => {
    const { begin } = setup()
    const a = begin('a'); const b = begin('a')
    act(() => b.fail('#random から抜けられませんでした。', { kind: 'http', status: 410, code: 'channel_deleted', message: 'このチャンネルは削除されました' } as never)); act(() => a.done())
    expect(screen.getByRole('alert').textContent).toBe('#random から抜けられませんでした。このチャンネルは削除されました。先に押した分はできたので、今の様子を確かめてください。')
  })
  it('人が替わったら、前の人の成功は、新しい人の失敗を変えない（どちらの順でも） /K9', () => {
    const { begin, become } = setup()
    const old1 = begin('a'); const old2 = begin('a')
    become(2)
    const mine = begin('a')
    act(() => old1.done()); act(() => mine.fail('失敗。', null)); expect(shown()).toEqual(['失敗'])
    act(() => old2.done()); expect(shown()).toEqual(['失敗'])
  })
  it('失敗でない知らせは、前の成功のあとでも出る /K3', () => {
    const { begin } = setup()
    const a = begin('a'); act(() => a.done()); act(() => a.tell('前に作ったものです。')); expect(screen.getByText('前に作ったものです。')).toBeTruthy()
  })
})
