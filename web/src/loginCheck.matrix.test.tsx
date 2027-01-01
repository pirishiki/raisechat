import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame, AwayNoticeProvider } from './awayNotice/AwayNoticeProvider.tsx'
import { AWAY_EARLIER_DONE } from './awayNotice/context.ts'
import { FailureList } from './awayNotice/FailureList.tsx'
import { AWAY_AUTH_UNKNOWN, useAwayOperation, type AwayOperation } from './awayNotice/useAwayFailure.ts'
import { LOGGED_OUT_MESSAGE, USER_CHANGED_MESSAGE } from './lib/messages.ts'

// 「ログインが切れている」と断られて、本当に切れているかを確かめ直している間の、失敗の文（L-191 の問 61・Q-966）。
// 表は docs/matrix-failure-list.md の「問 61 の表」。/K2/R3 が、1 マス（中で起きたこと × 確かめた結果）。
// 画面を通すテストは loginCheck.scenes.test.tsx。

type Auth = { status: 'authenticated'; user: { id: number } } | { status: 'anonymous' }
type Result = 'authenticated' | 'anonymous' | 'unknown'
const auth = vi.hoisted(() => ({ state: { status: 'authenticated', user: { id: 1 } } as unknown, checks: [] as ((r: string) => void)[] }))
const recheck = vi.hoisted(() => () => new Promise((resolve) => { auth.checks.push(resolve) }))
vi.mock('./auth/context.ts', () => ({ useAuth: () => ({ state: auth.state, recheck }) }))
afterEach(() => {
  cleanup()
  auth.state = { status: 'authenticated', user: { id: 1 } }
  auth.checks = []
})

type Begin = (key: string, want?: string, keepOld?: boolean) => AwayOperation
function setup() {
  const at: { begin: Begin } = { begin: () => { throw new Error('まだ描いていない') } }
  let visible = true
  function Spot({ shown }: { shown: boolean }) {
    const begin = useAwayOperation()
    const heading = useRef<HTMLHeadingElement>(null)
    useEffect(() => { at.begin = begin }, [begin])
    return (
      <section aria-label="場所" hidden={!shown}>
        <h2 ref={heading} tabIndex={-1}>見出し</h2>
        <FailureList match="k" visible={shown} focusAfter={() => heading.current?.focus()} />
      </section>
    )
  }
  // 人が替わる・ログインしていなくなると、本物と同じく、中の部品ごと作り直す（key）。
  const tree = () => <AwayNoticeProvider><AwayNoticeFrame /><h1 tabIndex={-1}>画面</h1><Spot key={JSON.stringify(auth.state)} shown={visible} /></AwayNoticeProvider>
  const view = render(tree())
  // 一度でも出た文を全部覚える（一瞬だけ出て消える文を見逃さない）。
  const seen: string[] = []
  const watch = new MutationObserver(() => {
    const now = [...texts('中'), ...texts('枠')].join('｜')
    if (now !== seen.at(-1)) seen.push(now)
  })
  watch.observe(view.container, { childList: true, subtree: true, characterData: true, attributes: true })
  return {
    seen, view,
    begin: ((k, w, o) => at.begin(k, w, o)) as Begin,
    become: (state: Auth) => { auth.state = state; view.rerender(tree()) },
    leave: () => { visible = false; view.rerender(tree()) },
    back: () => { visible = true; view.rerender(tree()) },
  }
}
type World = ReturnType<typeof setup>
const texts = (where: '中' | '枠') =>
  [...document.querySelectorAll(where === '中' ? 'section[aria-label="場所"] [role="alert"]' : '.away-notices [role="alert"]')].map((p) => p.textContent ?? '')
const shown = () => ({ 中: texts('中'), 枠: texts('枠') })
const in中 = (...list: string[]) => ({ 中: list, 枠: [] as string[] })
const in枠 = (...list: string[]) => ({ 中: [] as string[], 枠: list })
const NONE = in中()
const EXPIRED = { kind: 'http', status: 401, code: 'unauthenticated', message: 'ログインしてください' } as const
const CHANGED = { kind: 'http', status: 409, code: 'user_changed', message: 'ログインしている人が変わっています。' } as const
const refused = (message: string) => ({ kind: 'http', status: 403, code: 'x', message }) as const
const NOW = `頭。${LOGGED_OUT_MESSAGE}`
const LOST = `頭。${AWAY_AUTH_UNKNOWN}`
const closeButton = () => screen.getByRole<HTMLButtonElement>('button', { name: '閉じる' })
// k 番目の確かめ直しの結果が届く。
const answer = async (result: Result, k = 0) => { await act(async () => { auth.checks[k]?.(result) }) }

// ---- 確かめた結果（列） ----

type Col = 'R1' | 'R2' | 'R3' | 'R4'
const RESULTS: Record<Col, [string, (w: World) => Promise<void>]> = {
  R1: ['切れていた', async (w) => { act(() => w.become({ status: 'anonymous' })); await answer('anonymous') }],
  R2: ['切れていなかった', () => answer('authenticated')],
  R3: ['別の人だった', async (w) => { act(() => w.become({ status: 'authenticated', user: { id: 2 } })); await answer('authenticated') }],
  R4: ['確かめられなかった', () => answer('unknown')],
}
// ---- 確かめ直している間に起きたこと（行） ----
// during：起きたこと。mid：その直後に出ているはずの文。kept：人が替わらない結果（R2・R4）のあとに出ているはずの文。

type Ops = { op: AwayOperation; before: AwayOperation; again?: AwayOperation; editing: boolean }
// keepOld：始めても前の文を消さない操作（プロフィール画像が「使えなくなりました」だけ。Q-1082）。ここでは文を枠に出す。
type Row = { id: string; name: string; keepOld?: true; during: (w: World, o: Ops) => void; mid: ReturnType<typeof shown>; kept: ReturnType<typeof shown> }
// NOW は、すぐ出る文。LOST は、結果のあとの文（別の人〔409〕の時は、どちらも同じ文）。
const rowsOf = (NOW: string, LOST: string): Row[] => [
  { id: 'K0', name: '何も起きない', during: () => undefined, mid: in中(NOW), kept: in中(LOST) },
  { id: 'K1', name: '「閉じる」：結果が出ても戻ってこない', during: () => act(() => closeButton().click()), mid: NONE, kept: NONE },
  { id: 'K2', name: 'もう一度押した（返事はまだ）：前の頼みの結果は出さない', during: (w, o) => act(() => { o.again = w.begin('k') }), mid: NONE, kept: NONE },
  {
    id: 'K2b', name: 'もう一度押した（返事はまだ。前の文を消さない操作）：前の文が残り、結果で差しかわる', keepOld: true,
    during: (w, o) => act(() => { o.again = w.begin('k', '', true) }), mid: in枠(NOW), kept: in枠(LOST),
  },
  {
    id: 'K3', name: 'もう一度押して、新しいほうが先に失敗：新しい文を書きかえない',
    during: (w, o) => { act(() => { o.again = w.begin('k') }); act(() => o.again?.fail('頭。', refused('新しい理由。'))) },
    mid: in中('頭。新しい理由。'), kept: in中('頭。新しい理由。'),
  },
  {
    id: 'K4', name: 'もう一度押して、新しいほうが先にできた：何も出さない',
    during: (w, o) => { act(() => { o.again = w.begin('k') }); act(() => o.again?.done()) }, mid: NONE, kept: NONE,
  },
  { id: 'K5', name: '離れた：枠に移り、枠の中で差しかわる', during: (w) => act(() => w.leave()), mid: in枠(NOW), kept: in枠(LOST) },
  {
    id: 'K6', name: '先に頼んだ同じことが、あとから成功：足した文は、差しかえても残る',
    during: (_, o) => act(() => o.before.done()), mid: in中(NOW + AWAY_EARLIER_DONE), kept: in中(LOST + AWAY_EARLIER_DONE),
  },
  { id: 'K7', name: 'もう当てはまらなくなった（stillTrue が false になった）：結果で消す', during: (_, o) => { o.editing = false }, mid: in中(NOW), kept: NONE },
]

async function failing(w: World, error: typeof EXPIRED | typeof CHANGED = EXPIRED, keepOld = false): Promise<Ops> {
  const o = { editing: true } as Ops
  if (keepOld) act(() => w.leave())
  act(() => { o.before = w.begin('k', '', keepOld) })
  act(() => { o.op = w.begin('k', '', keepOld) })
  await act(async () => o.op.fail('頭。', error, '', () => o.editing))
  return o
}

describe('問 61 の表 確かめ直している間に起きたこと × 確かめた結果', () => {
  const CHANGED_TEXT = `頭。${USER_CHANGED_MESSAGE}`
  const KINDS = [
    { kind: '', error: EXPIRED, now: NOW, rows: rowsOf(NOW, LOST) },
    { kind: '/409', error: CHANGED, now: CHANGED_TEXT, rows: rowsOf(CHANGED_TEXT, CHANGED_TEXT) },
  ] as const
  for (const { kind, error, now, rows } of KINDS)
  for (const row of rows)
    for (const [col, [resultName, finish]] of Object.entries(RESULTS) as [Col, (typeof RESULTS)[Col]][])
      it(`${row.name} × ${resultName} /${row.id}/${col}${kind}`, async () => {
        const w = setup()
        const o = await failing(w, error, row.keepOld)
        expect(shown(), 'すぐに出る').toEqual(row.keepOld ? in枠(now) : in中(now))
        row.during(w, o)
        expect(shown(), '確かめの途中').toEqual(row.mid)
        await finish(w)
        const replaced = col === 'R1' || col === 'R3'
        expect(shown(), '結果のあと').toEqual(replaced ? NONE : row.kept)
        // 人が替わった・切れていた時に、「確かめられませんでした」が一瞬でも出ない。
        if (replaced) expect(w.seen.join('｜')).not.toContain(AWAY_AUTH_UNKNOWN)
        // もう一度押した分の返事が、結果のあとに届いても、ふつうに出る（前の人の分は出ない）。
        if (row.id === 'K2' || row.id === 'K2b') {
          act(() => o.again?.fail('頭。', refused('新しい理由。')))
          expect(shown()).toEqual(replaced ? NONE : (row.keepOld ? in枠 : in中)('頭。新しい理由。'))
        }
      })

  it('切れていた：画面が替わる前に結果だけが届いても、「確かめられませんでした」に差しかえない /K0/R1', async () => {
    const w = setup()
    await failing(w)
    await answer('anonymous')
    expect(shown()).toEqual(in中(NOW))
    act(() => w.become({ status: 'anonymous' }))
    expect(shown()).toEqual(NONE)
  })
})

describe('問 61 の表 確かめ終わったあと（「確かめられませんでした」が出ている） × 起きたこと', () => {
  const ended = async () => {
    const w = setup()
    const o = await failing(w)
    await answer('unknown')
    expect(shown()).toEqual(in中(LOST))
    return { w, o }
  }
  it('「閉じる」：消える /E1', async () => { await ended(); act(() => closeButton().click()); expect(shown()).toEqual(NONE) })
  it('もう一度押した：消える /E2', async () => { const { w } = await ended(); act(() => void w.begin('k')); expect(shown()).toEqual(NONE) })
  it('もう一度押して、また切れていると断られた：今の文がすぐ出て、2 つ並ばない /E3', async () => {
    const { w } = await ended()
    const again = { op: null as AwayOperation | null }
    act(() => { again.op = w.begin('k') })
    await act(async () => again.op?.fail('頭。', EXPIRED))
    expect(shown()).toEqual(in中(NOW))
    await answer('unknown', 1)
    expect(shown()).toEqual(in中(LOST))
  })
  it('離れる・戻る：枠へ移り、また場所に戻る /E4', async () => {
    const { w } = await ended()
    act(() => w.leave()); expect(shown()).toEqual(in枠(LOST))
    act(() => w.back()); expect(shown()).toEqual(in中(LOST))
  })
  it('先に頼んだ同じことが、あとから成功：文を足す /E5', async () => { const { o } = await ended(); act(() => o.before.done()); expect(shown()).toEqual(in中(LOST + AWAY_EARLIER_DONE)) })
  it('あとの確かめで、本当に切れていた：消える /E6', async () => { const { w } = await ended(); act(() => w.become({ status: 'anonymous' })); expect(shown()).toEqual(NONE) })
  it('あとの確かめで、別の人だった：消える /E7', async () => { const { w } = await ended(); act(() => w.become({ status: 'authenticated', user: { id: 2 } })); expect(shown()).toEqual(NONE) })
})

describe('守ること', () => {
  it('差しかえてもフォーカスは「閉じる」のまま。文の要素も同じで、出た文は 2 つだけ（読み上げは 2 回まで）', async () => {
    const w = setup()
    await failing(w)
    const button = closeButton()
    const text = screen.getByRole('alert')
    act(() => button.focus())
    await answer('unknown')
    expect(closeButton()).toBe(button)
    expect(document.activeElement).toBe(button)
    expect(screen.getByRole('alert')).toBe(text)
    expect(w.seen).toEqual([NOW, LOST])
  })
  it('別の人のログインで断られた（409）時もすぐに出て、結果が出ても同じ文なので、読み上げは 1 回だけ', async () => {
    const w = setup()
    await failing(w, CHANGED)
    expect(shown()).toEqual(in中(`頭。${USER_CHANGED_MESSAGE}`))
    await answer('unknown')
    expect(w.seen).toEqual([`頭。${USER_CHANGED_MESSAGE}`])
  })
  it('頼み直しても前の文を消さない操作（keepOld）：前の頼みの結果は、新しい頼みの文を書きかえない', async () => {
    const w = setup()
    act(() => w.leave())
    const one = { op: null as AwayOperation | null, two: null as AwayOperation | null }
    act(() => { one.op = w.begin('k', '', true) })
    await act(async () => one.op?.fail('頭。', EXPIRED))
    act(() => { one.two = w.begin('k', '', true) })
    expect(shown()).toEqual(in枠(NOW))
    act(() => one.two?.fail('頭。', refused('新しい理由。')))
    await answer('unknown')
    expect(shown()).toEqual(in枠('頭。新しい理由。'))
  })
  it('ちがう 2 つのことが、続けて切れていると断られる：2 つ並び、1 つずつ差しかわる（先のほうは、確かめが打ち切られる）', async () => {
    const w = setup()
    const o = { a: null as AwayOperation | null, b: null as AwayOperation | null }
    act(() => { o.a = w.begin('k'); o.b = w.begin('ほか') })
    await act(async () => o.a?.fail('甲。', EXPIRED))
    await act(async () => o.b?.fail('乙。', EXPIRED))
    expect(shown()).toEqual({ 中: [`甲。${LOGGED_OUT_MESSAGE}`], 枠: [`乙。${LOGGED_OUT_MESSAGE}`] })
    await answer('unknown', 0)
    expect(shown()).toEqual({ 中: [`甲。${AWAY_AUTH_UNKNOWN}`], 枠: [`乙。${LOGGED_OUT_MESSAGE}`] })
    await answer('authenticated', 1)
    expect(shown()).toEqual({ 中: [`甲。${AWAY_AUTH_UNKNOWN}`], 枠: [`乙。${AWAY_AUTH_UNKNOWN}`] })
  })
})

// ---- 順番を混ぜる ----

// B＝頼む、S＝できた、F＝切れていると断られた、R＝確かめの結果（変わらず）、C＝「閉じる」。
type Ev = { t: 'B' | 'S' | 'F' | 'R' | 'C'; i: number }
function interleavings(n: number): Ev[][] {
  const out: Ev[][] = []
  const go = (evs: Ev[], begun: number, open: number[], checking: number[]) => {
    if (begun === n && open.length === 0 && checking.length === 0) { out.push(evs); return }
    if (begun < n) go([...evs, { t: 'B', i: begun }], begun + 1, [...open, begun], checking)
    for (const i of open) {
      go([...evs, { t: 'S', i }], begun, open.filter((x) => x !== i), checking)
      go([...evs, { t: 'F', i }], begun, open.filter((x) => x !== i), [...checking, i])
    }
    for (const i of checking) go([...evs, { t: 'R', i }], begun, open, checking.filter((x) => x !== i))
  }
  go([], 0, [], [])
  return out
}
// 決まりをそのまま書いた答え：断られたうち、いちばんあとに頼んだもの 1 つだけ。そのあとで頼んだ・閉じた・もっとあとの頼みができた、なら出ない。
// 理由は、その頼みの確かめの結果が届いていれば「確かめられませんでした」、まだなら「切れています」。
function expected(evs: Ev[]): string[] {
  const pos = (t: string, i: number) => evs.findIndex((e) => e.t === t && e.i === i)
  const f = Math.max(-1, ...evs.filter((e) => e.t === 'F').map((e) => e.i))
  if (f === -1 || evs.slice(pos('F', f)).some((e) => e.t === 'B' || e.t === 'C')) return []
  const ok = evs.filter((e) => e.t === 'S').map((e) => e.i)
  if (ok.some((s) => s > f)) return []
  const earlier = ok.some((s) => s < f && pos('S', s) > pos('B', f)) ? AWAY_EARLIER_DONE : ''
  return [`頭${f}。${pos('R', f) === -1 ? LOGGED_OUT_MESSAGE : AWAY_AUTH_UNKNOWN}${earlier}`]
}
describe('順番を混ぜる', () => {
  for (const n of [2, 3]) it(`頼む ${n} 回の、全部の届く順${n === 2 ? '（どこかで 1 回「閉じる」もふくむ）' : ''} /M${n}`, async () => {
    const plain = interleavings(n)
    const seqs = n === 2 ? plain.flatMap((evs) => [evs, ...evs.map((_, k) => [...evs.slice(0, k + 1), { t: 'C' as const, i: -1 }, ...evs.slice(k + 1)])]) : plain
    const bad: string[] = []
    for (const evs of seqs) {
      const w = setup()
      auth.checks = []
      const ops: AwayOperation[] = []
      const check: number[] = []
      for (const [k, e] of evs.entries()) {
        await act(async () => {
          if (e.t === 'B') ops[e.i] = w.begin('k')
          else if (e.t === 'S') ops[e.i]?.done()
          else if (e.t === 'C') screen.queryByRole('button', { name: '閉じる' })?.click()
          else if (e.t === 'F') { check[e.i] = auth.checks.length; ops[e.i]?.fail(`頭${e.i}。`, EXPIRED) }
          else auth.checks[check[e.i] as number]?.('unknown')
        })
        const want = expected(evs.slice(0, k + 1))
        if (JSON.stringify(shown().中) !== JSON.stringify(want)) bad.push(`${evs.slice(0, k + 1).map((x) => x.t + x.i).join(' ')} 出た=${shown().中} 期待=${want}`)
      }
      w.view.unmount()
    }
    expect(plain.length).toBeGreaterThan(n === 2 ? 20 : 500)
    expect(bad.slice(0, 5)).toEqual([])
  }, 120000)
})

it('検査の検査：偽物の確かめ直しは、結果を渡すまで終わらない', async () => {
  const w = setup()
  await failing(w)
  await waitFor(() => expect(auth.checks).toHaveLength(1))
  expect(texts('中').join()).not.toContain(AWAY_AUTH_UNKNOWN)
})
