import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useRef, useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { AwayNoticeFrame } from './awayNotice/AwayNoticeProvider.tsx'
import { AWAY_EARLIER_DONE, AwayNoticeContext } from './awayNotice/context.ts'
import { FailureList } from './awayNotice/FailureList.tsx'
import { NoticeStore, type AwayOp } from './awayNotice/store.ts'

// 失敗の置き場（NoticeStore）・画面の中の並び（FailureList）・枠（AwayNoticeFrame）だけを、じかに動かすテスト（L-191）。
// 表は docs/matrix-failure-list.md の段 3。/A3/V4 が表 1（1 つの失敗：状態 × 出来事）、/F1/C3 が表 6（フォーカス）のマス。
// 画面を通すテスト（表 2・表 3）は failureList.matrix.test.tsx。
afterEach(cleanup)

type View = { store: NoticeStore; a: boolean; b: boolean; dialog: boolean }
let setView: (change: Partial<View>) => void
let drawn = 0

function Spot({ name, match, visible }: { name: string; match: string | string[]; visible: boolean }) {
  const heading = useRef<HTMLHeadingElement>(null)
  return (
    <section aria-label={name} hidden={!visible}>
      <h2 ref={heading} tabIndex={-1}>{name}の見出し</h2>
      <FailureList match={match} visible={visible} focusAfter={() => heading.current?.focus()} />
    </section>
  )
}
// 窓：閉じると、開いたボタンへフォーカスを戻す（今の窓の決まり）。
function Dialog() {
  useEffect(() => () => screen.getByRole('button', { name: '窓を開く' }).focus(), [])
  return <Spot name="窓" match="dm:" visible />
}
function World({ first }: { first: View }) {
  const [view, set] = useState(first)
  useEffect(() => void (setView = (change) => set((v) => ({ ...v, ...change }))), [])
  drawn++
  return (
    <AwayNoticeContext.Provider value={view.store}>
      <AwayNoticeFrame />
      <h1>画面</h1>
      <button type="button">窓を開く</button>
      <input aria-label="入力欄" />
      <Spot name="甲" match={['k', 'list:']} visible={view.a} />
      <Spot name="乙" match="k2" visible={view.b} />
      {view.dialog && <Dialog />}
    </AwayNoticeContext.Provider>
  )
}
function start(first: Partial<View> = {}): NoticeStore {
  const store = first.store ?? new NoticeStore()
  render(<World first={{ a: true, b: true, dialog: false, ...first, store }} />)
  return store
}
const reads = (root: ParentNode | null) => Array.from(root?.querySelectorAll('[role="alert"]') ?? []).map((p) => p.textContent)
const inFrame = () => reads(document.querySelector('.away-notices'))
const inPlace = (name = '甲') => reads(document.querySelector(`section[aria-label="${name}"]`))
const words = (reason: string) => ({ place: '場所の', head: '頭。', reason, tail: '' })
const failing = (store: NoticeStore, op: AwayOp, reason: string) => act(() => store.fail(op, words(reason)))
const starting = (store: NoticeStore, key = 'k', want = '', keepOld = false) => {
  let op!: AwayOp
  act(() => void (op = store.begin(key, want, keepOld)))
  return op
}
const closeOf = (text: string) => {
  const button = Array.from(document.querySelectorAll('.away-notice')).find((n) => n.textContent?.includes(text))?.querySelector('button')
  if (button == null) throw new Error(`「閉じる」がない: ${text}`)
  return button
}

// ---- 表 1 ----

type State = 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5'
type Event = 'V1' | 'V2' | 'V3' | 'V4' | 'V5' | 'V6' | 'V7' | 'V8'
const STATE: Record<State, string> = {
  A0: '文なし・待ちなし', A1: '待ち・場所が見える', A2: '待ち・場所が見えない', A3: '文が場所にある', A4: '文が枠にある', A5: '文があり、次を待つ',
}
const EVENT: Record<Event, string> = {
  V1: '頼む', V2: 'できた', V3: '失敗した', V4: '場所が見えなくなる', V5: '場所がまた見える', V6: '「閉じる」', V7: '先に頼んだ同じことができた', V8: '別の人に替わる',
}
// 出ている文。場所にあるか（中）、枠にあるか（枠）。どちらもなければ null。
type Shown = `中 ${string}` | `枠 ${string}` | null
const TWIN = ` ${AWAY_EARLIER_DONE}`
// マスごとの結果：[出来事のすぐあと, そのあと待っている頼みが「あと」で失敗した時（待ちがなければ書かない）]
const TABLE1: Record<State, Partial<Record<Event, [Shown, Shown?]>>> = {
  A0: { V1: [null, '中 あと'], V4: [null], V5: [null], V8: [null] },
  A1: { V1: [null, '中 あと'], V2: [null], V3: ['中 次'], V4: [null, '枠 あと'], V5: [null, '中 あと'], V7: [null, `中 あと${TWIN}`], V8: [null, null] },
  A2: { V1: [null, '枠 あと'], V2: [null], V3: ['枠 次'], V4: [null, '枠 あと'], V5: [null, '中 あと'], V7: [null, `枠 あと${TWIN}`], V8: [null, null] },
  A3: { V1: [null, '中 あと'], V3: ['中 前'], V4: ['枠 前'], V5: ['中 前'], V6: [null], V7: [`中 前${TWIN}`], V8: [null] },
  A4: { V1: [null, '枠 あと'], V3: ['枠 前'], V4: ['枠 前'], V5: ['中 前'], V6: [null], V7: [`枠 前${TWIN}`], V8: [null] },
  A5: { V1: [null, '中 あと'], V2: [null], V3: ['中 次'], V4: ['枠 前', '枠 あと'], V5: ['中 前', '中 あと'], V6: [null, '中 あと'], V7: [`中 前${TWIN}`, `中 あと${TWIN}`], V8: [null, null] },
}
const NEVER: [State, Event][] = [['A0', 'V2'], ['A0', 'V3'], ['A0', 'V6'], ['A0', 'V7'], ['A1', 'V6'], ['A2', 'V6'], ['A3', 'V2'], ['A4', 'V2']]

const shownNow = (): Shown => {
  const [place, frame] = [inPlace(), inFrame()]
  expect(place.length + frame.length, '同じ文が 2 か所に出ない（T9）').toBeLessThan(2)
  const tidy = (text: string) => text.replace('頭。', '').replace(AWAY_EARLIER_DONE, TWIN).replace('。 ', ' ')
  if (place.length === 1) return `中 ${tidy(place[0] as string)}`
  return frame.length === 1 ? `枠 ${tidy((frame[0] as string).replace('場所の', ''))}` : null
}

describe('表 1 1 つの失敗：状態 × 出来事', () => {
  it('表に、書いていないマスがない（「起きない」は 8 マス）', () => {
    const missing = Object.entries(TABLE1).flatMap(([a, row]) => Object.keys(EVENT).filter((v) => !(v in row)).map((v) => `${a}/${v}`))
    expect(missing).toEqual(NEVER.map(([a, v]) => `${a}/${v}`))
  })
  const cells = Object.entries(TABLE1).flatMap(([a, row]) => Object.entries(row).map(([v, want]) => [a, v, want] as [State, Event, [Shown, Shown?]]))
  it.each(cells.map(([a, v, want]) => [`${STATE[a]} × ${EVENT[v]} /${a}/${v}`, a, v, want] as const))('%s', async (_name, a, v, want) => {
    const store = start({ a: a !== 'A2' && a !== 'A4' })
    // zero は、先に頼んで、まだ返事のない同じこと。
    const zero = a !== 'A0' && (v === 'V3' || v === 'V7') ? starting(store) : null
    let waiting: AwayOp | null = null
    if (a === 'A1' || a === 'A2') waiting = starting(store)
    if (a === 'A3' || a === 'A4') failing(store, starting(store), '前')
    if (a === 'A5') {
      const one = starting(store)
      waiting = starting(store)
      failing(store, one, '前')
    }
    if (v === 'V1') waiting = starting(store)
    if (v === 'V2') { act(() => store.done(waiting as AwayOp)); waiting = null }
    if (v === 'V3') { failing(store, waiting ?? (zero as AwayOp), '次'); waiting = null }
    if (v === 'V4') act(() => setView({ a: false }))
    if (v === 'V5') act(() => setView({ a: true }))
    if (v === 'V6') await userEvent.setup().click(closeOf('前'))
    if (v === 'V7') act(() => store.done(zero as AwayOp))
    if (v === 'V8') act(() => setView({ store: new NoticeStore() }))
    expect(shownNow()).toBe(want[0])
    expect(waiting !== null, '待っている頼みがあるマスには、2 つ目の結果を書く').toBe(want.length === 2)
    if (waiting !== null) {
      failing(store, waiting, 'あと')
      expect(shownNow()).toBe(want[1])
    }
  })
})

// ---- 表 6 ----

const FOCUS = { F1: '消える文の「閉じる」', F2: '別の文の「閉じる」', F3: '入力欄', F4: 'どこにもない' } as const
const CAUSE = { C1: '「閉じる」を押した', C2: 'できて文が消えた', C3: '場所がなくなって枠へ移った', C4: '枠から場所へ戻った' } as const
const at = () => {
  const el = document.activeElement as HTMLElement
  return el === document.body ? 'body' : (el.getAttribute('aria-label') ?? el.closest('.away-notice')?.querySelector('p')?.textContent ?? el.textContent)
}
// 甲に「一」（鍵 list:1）と「三」（鍵 list:3）、乙に「二」。a が false なら、甲の 2 つは枠にある。
function three(a = true) {
  const store = start({ a })
  const one = starting(store, 'list:1')
  const again = starting(store, 'list:1')
  failing(store, one, '一')
  failing(store, starting(store, 'k2'), '二')
  failing(store, starting(store, 'list:3'), '三')
  return { store, again }
}
function focusOn(f: keyof typeof FOCUS, other = '二') {
  act(() => {
    if (f === 'F1') closeOf('一').focus()
    if (f === 'F2') closeOf(other).focus()
    if (f === 'F3') screen.getByRole('textbox').focus()
    if (f === 'F4') (document.activeElement as HTMLElement | null)?.blur()
  })
}

describe('表 6 文が消えた時のフォーカス', () => {
  describe.each(Object.keys(FOCUS) as (keyof typeof FOCUS)[])('%s', (f) => {
    it(`${FOCUS[f]} × ${CAUSE.C1} /${f}/C1`, async () => {
      three()
      focusOn(f)
      await userEvent.setup().click(closeOf('一'))
      expect(at()).toBe('甲の見出し')
    })
    // WebKit（Safari の中身）は、押してもボタンにフォーカスを入れず、どこにもなくする（trial-browser-1230.md で測った形のまね）。
    it(`${FOCUS[f]} × ${CAUSE.C1}（WebKit の形）/${f}/C1`, () => {
      three()
      focusOn(f)
      act(() => (document.activeElement as HTMLElement).blur())
      fireEvent.click(closeOf('一'))
      expect(at()).toBe('甲の見出し')
    })
    it(`${FOCUS[f]} × ${CAUSE.C1}（枠の中）/${f}/C1`, async () => {
      three(false)
      focusOn(f)
      await userEvent.setup().click(closeOf('一'))
      expect(at()).toBe('画面')
    })
    it(`${FOCUS[f]} × ${CAUSE.C2} /${f}/C2`, () => {
      const { store, again } = three()
      focusOn(f)
      act(() => store.done(again))
      expect(inPlace()).toEqual(['頭。三'])
      expect(at()).toBe({ F1: '甲の見出し', F2: '頭。二', F3: '入力欄', F4: 'body' }[f])
    })
    it(`${FOCUS[f]} × ${CAUSE.C3} /${f}/C3`, () => {
      three()
      focusOn(f)
      act(() => setView({ a: false }))
      expect(inFrame()).toEqual(['場所の頭。一', '場所の頭。三'])
      expect(at()).toBe({ F1: '画面', F2: '頭。二', F3: '入力欄', F4: 'body' }[f])
    })
    it(`${FOCUS[f]} × ${CAUSE.C4} /${f}/C4`, () => {
      const { store } = three(false)
      failing(store, starting(store, 'x'), '四')
      focusOn(f, '四')
      act(() => setView({ a: true }))
      expect(inPlace()).toEqual(['頭。一', '頭。三'])
      expect(at()).toBe({ F1: '画面', F2: '場所の頭。四', F3: '入力欄', F4: 'body' }[f])
    })
  })
  it('別の文の「閉じる」でも、同じ場所の文なら一緒に移るので F1 と同じ /F2/C3・/F2/C4', () => {
    three()
    focusOn('F2', '三')
    act(() => setView({ a: false }))
    expect(at()).toBe('画面')
    act(() => closeOf('三').focus())
    act(() => setView({ a: true }))
    expect(at()).toBe('画面')
  })
  it('窓が閉じて枠へ移った時は、窓の決まり（開いたボタンへ戻す）が先 /F1/C3', () => {
    const store = start({ dialog: true })
    failing(store, starting(store, 'dm:2'), '窓の文')
    act(() => closeOf('窓の文').focus())
    act(() => setView({ dialog: false }))
    expect(inFrame()).toEqual(['場所の頭。窓の文'])
    expect(at()).toBe('窓を開く')
  })
})

// ---- 部品 × 観点と、守る決まり ----

describe('置き場と、出す部品の決まり', () => {
  it('境目：0 個では箱も描かない。1 つ・2 つ・20 個は、届いた順に全部出る（T7・決 6）', () => {
    const store = start()
    expect(document.querySelector('.failure-list, .away-notices')).toBeNull()
    for (let i = 1; i <= 20; i++) {
      failing(store, starting(store, `list:${i}`), `${i}`)
      if (i <= 2 || i === 20) expect(inPlace()).toEqual(Array.from({ length: i }, (_, n) => `頭。${n + 1}`))
    }
    expect(inFrame()).toEqual([])
  })
  it('文は 1 つずつ role=alert の新しい要素。頼み直してまた失敗したら、別の要素（T7）。鍵の印は画面の中だけ', () => {
    const store = start()
    failing(store, starting(store), '前')
    const before = screen.getByRole('alert')
    expect(before.getAttribute('data-failure')).toBe('k')
    expect(closeOf('前').getAttribute('aria-describedby')).toBe(before.id)
    // 前の文を残したまま（重ねて頼んだ 2 つ目の失敗・枠の keepOld）でも、別の要素にする。
    failing(store, starting(store, 'k', '', true), '前')
    expect(screen.getByRole('alert')).not.toBe(before)
    act(() => setView({ a: false }))
    expect(screen.getByRole('alert').hasAttribute('data-failure')).toBe(false)
  })
  it('同じ鍵の場所が 2 つ見えていれば両方に出て、枠には出ない。どちらの「閉じる」でも両方消える（T9・M11）', () => {
    const store = new NoticeStore()
    render(<><World first={{ store, a: true, b: true, dialog: false }} /><AwayNoticeContext.Provider value={store}><Spot name="丙" match="k" visible /></AwayNoticeContext.Provider></>)
    failing(store, starting(store), '文')
    expect([inPlace('甲'), inPlace('丙'), inFrame()]).toEqual([['頭。文'], ['頭。文'], []])
    act(() => setView({ a: false }))
    expect([inPlace('甲'), inPlace('丙'), inFrame()]).toEqual([[], ['頭。文'], []])
    act(() => setView({ a: true }))
    fireEvent.click(closeOf('文'))
    expect(reads(document)).toEqual([])
  })
  it('「:」で終わらない鍵は、ちょうど同じ物だけ（k は k9 を引き受けない）', () => {
    const store = start()
    failing(store, starting(store, 'k9'), '文')
    expect([inPlace(), inFrame()]).toEqual([[], ['場所の頭。文']])
  })
  it('頼み直しの失敗は終わりに足す。keepOld（画像が「使えなくなりました」だけ）は、前の文を残し、並びを変えずに差しかえる（T3・Q-1082）', () => {
    const store = start()
    failing(store, starting(store, 'list:1'), '一')
    failing(store, starting(store, 'list:2'), '二')
    failing(store, starting(store, 'list:1'), '一の 2')
    expect(inPlace()).toEqual(['頭。二', '頭。一の 2'])
    const op = starting(store, 'list:2', '', true)
    expect(inPlace()).toEqual(['頭。二', '頭。一の 2'])
    failing(store, op, '二の 2')
    expect(inPlace()).toEqual(['頭。二の 2', '頭。一の 2'])
  })
  it('「閉じる」のあとでも、それより古い頼みの失敗は出さない（問 10）', () => {
    const store = start()
    const old = starting(store)
    failing(store, starting(store), '新しい')
    fireEvent.click(closeOf('新しい'))
    failing(store, old, '古い')
    expect(reads(document)).toEqual([])
  })
  it('同じ鍵の「失敗」と「知らせ」は並ばない。あとの結果に差しかわり、頼み直すと知らせも消える（T3・Q-1082・L-203 の A15）', () => {
    const store = start()
    failing(store, starting(store), '失敗')
    act(() => store.tell(starting(store, 'k', '', true), '知らせ'))
    expect([inPlace(), inFrame()]).toEqual([[], ['知らせ']])
    failing(store, starting(store, 'k', '', true), '失敗 2')
    expect([inPlace(), inFrame()]).toEqual([['頭。失敗 2'], []])
    act(() => store.tell(starting(store), '知らせ 2'))
    starting(store)
    expect([inPlace(), inFrame()]).toEqual([[], []])
  })
  it('中身が反対の頼み（付ける・外す）の成功では「先に押した分は」を足さない。あとの成功なら消える', () => {
    const store = start()
    const add = starting(store, 'k', 'add')
    const remove = starting(store, 'k', 'remove')
    failing(store, remove, '文')
    act(() => store.done(add))
    expect(inPlace()).toEqual(['頭。文'])
    act(() => store.done(starting(store, 'k', 'add', true)))
    expect(inPlace()).toEqual([])
  })
  it('描き直すのは出している部品だけ。まわりの画面は描き直さない（T10）', () => {
    const store = start()
    const before = drawn
    // 枠は、中身（枠に出す文）が変わらない間は、同じ物を受け取り続ける＝描き直されない。
    const frame = store.frame()
    failing(store, starting(store), '文')
    expect(inPlace()).toEqual(['頭。文'])
    expect(store.frame()).toBe(frame)
    fireEvent.click(closeOf('文'))
    expect(store.frame()).toBe(frame)
    expect(drawn).toBe(before)
  })
})

// ---- 段 5：順番を混ぜて、守る決まりを毎回確かめる ----

describe('順番を混ぜる', () => {
  // 種を決めた乱数（落ちた時に、同じ順番をもう一度作れる）。
  const random = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
  it('失敗は、消してよい 3 つ（頼み直し・「閉じる」・あとの成功）のほかでは消えず、出る場所はいつも 1 種類', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed)
      const pick = <T,>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] as T
      const store = start()
      const view = { a: true, b: true }
      type Ask = { key: string; no: number; op: AwayOp }
      const waiting: Ask[] = []
      // 見本：鍵ごとに、いま出ているはずの頼みの番号（終わりに足した順）と、消した成功・失敗のいちばん新しい番号。
      let live: { key: string; no: number }[] = []
      const lastDone: Record<string, number> = {}
      const lastFail: Record<string, number> = {}
      const log: string[] = []
      for (let step = 1; step <= 30; step++) {
        const event = pick(['頼む', '頼む', '失敗', '失敗', 'できた', '甲', '乙', '閉じる'])
        if (event === '頼む') {
          const key = pick(['k', 'list:1', 'list:2', 'k2'])
          waiting.push({ key, no: step, op: starting(store, key, `${step}`) })
          live = live.filter((n) => n.key !== key)
          log.push(`頼む ${key} ${step}`)
        } else if (event === '失敗' || event === 'できた') {
          if (waiting.length === 0) continue
          const [ask] = waiting.splice(Math.floor(next() * waiting.length), 1) as [Ask]
          log.push(`${event} ${ask.key} ${ask.no}`)
          if (event === '失敗') {
            failing(store, ask.op, `<${ask.no}>`)
            if (ask.no > (lastDone[ask.key] ?? 0) && ask.no > (lastFail[ask.key] ?? 0)) {
              lastFail[ask.key] = ask.no
              const same = live.find((n) => n.key === ask.key)
              if (same === undefined) live.push(ask)
              else live = live.map((n) => (n === same ? ask : n))
            }
          } else {
            act(() => store.done(ask.op))
            lastDone[ask.key] = Math.max(lastDone[ask.key] ?? 0, ask.no)
            live = live.filter((n) => n.key !== ask.key || n.no > ask.no)
          }
        } else if (event === '閉じる') {
          if (live.length === 0) continue
          const target = pick(live)
          log.push(`閉じる ${target.key}`)
          fireEvent.click(closeOf(`<${target.no}>`))
          live = live.filter((n) => n !== target)
        } else {
          const side = event === '甲' ? 'a' : 'b'
          view[side] = !view[side]
          act(() => setView({ ...view }))
          log.push(`${event} ${view[side]}`)
        }
        const placeOf = (key: string) => (key === 'k2' ? (view.b ? '乙' : '枠') : view.a ? '甲' : '枠')
        const want = (where: string) => live.filter((n) => placeOf(n.key) === where).map((n) => `頭。<${n.no}>`)
        expect({ 甲: inPlace('甲'), 乙: inPlace('乙'), 枠: inFrame() }, `種 ${seed}：${log.join(' → ')}`)
          .toEqual({ 甲: want('甲'), 乙: want('乙'), 枠: want('枠').map((t) => `場所の${t}`) })
      }
      cleanup()
    }
  })
})
