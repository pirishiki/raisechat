import { expect, it } from 'vitest'
import { carryOpened, NO_JUMP, opensMiddle, trackJump, type JumpTrack, type Settled } from './jumpTrack.ts'
import { nextOpenOrder, noteJumpSent } from './sentJumps.ts'

// 会話の列を作り直すかの計算（D13〜D16）。名前の終わりは、docs/matrix-direct-reads.md の場面の番号。
const ME = 1
const go = (track: JumpTrack, at: number | null, order: number | undefined, key: string, back = false, settled?: Settled) =>
  trackJump(ME, track, 'c7', at, order, key, back, settled)
const open150 = go(NO_JUMP, 150, 1, 'k1')
const settled: Settled = { track: open150, key: 'k1', closing: false }

it('自分で at を外した：列は作り直さない（同じ印）/L15', () => {
  const next = go(open150, null, undefined, 'k2', false, settled)
  expect(next).toMatchObject({ at: null, token: open150.token })
  // そのあと、同じ場所のまま描き直しても変わらない。
  expect(go(next, null, undefined, 'k2', false, settled)).toBe(next)
})

it('人が at のない場所へ移った：最新で作り直す/L14', () => {
  expect(go(open150, null, undefined, 'k2').token).toBe('latest-k2')
})

it('番号のない 1 件に、描いたあとで番号が付く・番号のない同じ途中へ移る：作り直さない/L18', () => {
  const first = go(NO_JUMP, 150, undefined, 'k1')
  const numbered = go(first, 150, 5, 'k2')
  expect(numbered).toEqual({ ...first, openedAt: 5 })
  expect(go(numbered, 150, 5, 'k2')).toBe(numbered)
  expect(go(numbered, 150, undefined, 'k3')).toBe(numbered)
  expect(go(numbered, 150, 5, 'k1', true)).toBe(numbered)
})

it.each([
  ['まだ場所が変わっていない', 'k1', true, false],
  ['もう一方の列が場所を書きかえただけ', 'k2', false, false],
  ['「閉じる」で戻った', 'k0', true, true],
])('外した印が先に描かれた時（%s）：作り直さない/L33', (_, key, back, closing) => {
  expect(go(open150, 150, 1, key, back, { ...settled, closing })).toBe(open150)
})

it('外した場所を描く前に、同じ途中の別の 1 件へ「戻る」：途中で作り直し、くり返さない/L33', () => {
  const next = go(open150, 150, 1, 'k0', true, settled)
  expect(next.token).toBe('at-k0')
  expect(go(next, 150, 1, 'k0', true, settled)).toBe(next)
})

it('「閉じる」で戻っている間に外し、描いてから、もとの途中の 1 件へ戻り終わる：作り直さない。閉じる途中でなければ途中を開く/L43', () => {
  const closing = { ...settled, closing: true }
  const latest = go(open150, null, undefined, 'k2', false, closing)
  expect(go(latest, 150, 1, 'k0', true, closing)).toBe(open150)
  expect(go(latest, 150, 1, 'k0', true, { ...closing, closing: false }).token).toBe('at-k0')
  // 別に開いた 1 件・新しく開いた時は、閉じる途中でも開き直す。
  expect(go(latest, 150, 2, 'k0', true, closing).token).toBe('at-k0')
  expect(go(latest, 151, 1, 'k0', true, closing).token).toBe('at-k0')
  expect(go(latest, 150, 1, 'k0', false, closing).token).toBe('at-k0')
})

it('外したあと、もとの 1 件へ「戻る」：前と違う印になる/L28', () => {
  const latest = go(open150, null, undefined, 'k2', false, settled)
  const back = go(latest, 150, 1, 'k1', true)
  expect(back.token).not.toBe(open150.token)
  expect(opensMiddle(back)).toBe(true)
})

it('送る前に開いた 1 件は最新、送ったあとに開いた 1 件・新しく開いた番号のない 1 件は途中/L25', () => {
  const before = nextOpenOrder(ME)
  noteJumpSent(ME, 'c7')
  const later = nextOpenOrder(ME)
  // 移り方（戻る・置き換え）では変わらない。
  for (const back of [true, false]) {
    expect(opensMiddle(go(NO_JUMP, 150, before, 'k1', back))).toBe(false)
    expect(opensMiddle(go(NO_JUMP, 150, later, 'k3', back))).toBe(true)
  }
  expect(opensMiddle(go(NO_JUMP, 150, undefined, 'k4'))).toBe(true)
  expect(opensMiddle(go(NO_JUMP, 150, undefined, 'k4', true))).toBe(false)
})

it('同じ at でも、番号が違えば別に開いた 1 件：開き直して、送る前のものなら最新/L40', () => {
  const before = nextOpenOrder(ME)
  noteJumpSent(ME, 'c7')
  const now = go(NO_JUMP, 150, nextOpenOrder(ME), 'k4')
  const back = go(now, 150, before, 'k2', true)
  expect(back.token).toBe('latest-k2')
})

it('場所を書きかえる時に、残す at の番号だけを引きつぐ/L18', () => {
  const state = { fromList: true, openedAt: { at: 3, thread_at: 4 } }
  expect(carryOpened(state, ['at'])).toEqual({ openedAt: { at: 3 } })
  expect(carryOpened(state, ['at', 'thread_at'])).toEqual({ openedAt: { at: 3, thread_at: 4 } })
  expect([null, {}, { openedAt: { thread_at: 4 } }, { openedAt: { at: 'x' } }].map((s) => carryOpened(s, ['at']))).toEqual([{}, {}, {}, {}])
})
