import { expect, it } from 'vitest'
import { NO_JUMP, opensMiddle, trackJump, type JumpTrack, type Settled } from './jumpTrack.ts'
import { noteFreshJump, noteJumpSent } from './sentJumps.ts'

// 会話の列を作り直すかの計算（D13・D14・D15）。名前の終わりは、docs/matrix-direct-reads.md の場面の番号。
const ME = 1
const go = (track: JumpTrack, at: number | null, key: string, back = false, settled?: Settled) => trackJump(ME, track, 'c7', at, undefined, key, back, settled)
const open150 = go(NO_JUMP, 150, 'k1')

it('自分で at を外した：列は作り直さない（同じ印）/L15', () => {
  const next = go(open150, null, 'k2', false, { track: open150, key: 'k1' })
  expect(next).toMatchObject({ at: null, token: open150.token })
  // そのあと、同じ場所のまま描き直しても変わらない。
  expect(go(next, null, 'k2', false, { track: open150, key: 'k1' })).toBe(next)
})

it('人が at のない場所へ移った：最新で作り直す/L14', () => {
  expect(go(open150, null, 'k2').token).toBe('latest-k2')
})

it.each([
  ['まだ場所が変わっていない', 'k1', true],
  ['もう一方の列が場所を書きかえただけ', 'k2', false],
])('外した印が先に描かれた時（%s）：作り直さない/L33', (_, key, back) => {
  expect(go(open150, 150, key, back, { track: open150, key: 'k1' })).toBe(open150)
})

it('外した場所を描く前に、同じ at の別の 1 件へ「戻る」：途中で作り直し、くり返さない/L33', () => {
  const settled = { track: open150, key: 'k1' }
  const next = go(open150, 150, 'k0', true, settled)
  expect(next.token).toBe('at-k0')
  expect(go(next, 150, 'k0', true, settled)).toBe(next)
})

it('外したあと、もとの 1 件へ「戻る」：前と違う印になる/L28', () => {
  const latest = go(open150, null, 'k2', false, { track: open150, key: 'k1' })
  const back = go(latest, 150, 'k1', true)
  expect(back.token).not.toBe(open150.token)
  expect(opensMiddle(back)).toBe(true)
})

it('送る前の 1 件へ「戻る」と最新。送ったあとの 1 件と、新しく開いた 1 件は途中/L25', () => {
  noteJumpSent(ME, 'c7')
  noteFreshJump(ME, 'k3', 'c7')
  expect(opensMiddle(go(NO_JUMP, 150, 'k1', true))).toBe(false)
  expect(opensMiddle(go(NO_JUMP, 150, 'k3', true))).toBe(true)
  expect(opensMiddle(go(NO_JUMP, 150, 'k4', false))).toBe(true)
})
