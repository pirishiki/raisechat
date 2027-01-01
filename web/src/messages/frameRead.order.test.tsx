import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useCallback, useEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AwayNoticeFrame } from '../awayNotice/AwayNoticeProvider.tsx'
import { AwayNoticeContext } from '../awayNotice/context.ts'
import { NoticeStore } from '../awayNotice/store.ts'
import { UNCOVER_MS } from '../lib/cover.ts'
import { fakeRects, forgetFakes, pass, rectOf, setFrameTop } from '../test/noticeFrameWorld.tsx'
import { seeded } from '../test/seeded.ts'
import { useNewestBehindFrame } from './useNewestBehindFrame.ts'

// 知らせの枠と既読（L-203 の K17・I10・G1〜G4。Q-1031）。枠は本物、会話の列は既読を決める所だけの小さい物で、順番を混ぜて動かす。
// 画面全体での確かめは、awayNotice.read.test.tsx。

type Row = { id: number; y: number }
let sent: { conv: number; seq: number }[] = []

function Pane({ conv, rows }: { conv: number; rows: Row[] }) {
  const listRef = useRef<HTMLDivElement>(null)
  const behindRef = useRef<() => boolean>(() => false)
  const check = useCallback(() => {
    const newest = rows.at(-1)
    if (newest !== undefined && !behindRef.current()) sent.push({ conv, seq: newest.id })
  }, [conv, rows])
  const checkRef = useRef(check)
  useEffect(() => {
    checkRef.current = check
  })
  const behind = useNewestBehindFrame(listRef, true, useCallback(() => checkRef.current(), []))
  useEffect(() => {
    behindRef.current = behind
    check()
  }, [behind, check])
  return (
    <div ref={listRef} data-y="0" data-h="600">
      {rows.map((r) => (
        <p key={r.id} data-msg-id={r.id} data-y={r.y}>行</p>
      ))}
    </div>
  )
}

function start(rows: Row[]) {
  sent = []
  const store = new NoticeStore()
  let now = { conv: 1, rows }
  const tree = () => (
    <AwayNoticeContext.Provider value={store}>
      <AwayNoticeFrame />
      <h1>画面</h1>
      <Pane key={now.conv} conv={now.conv} rows={now.rows} />
    </AwayNoticeContext.Provider>
  )
  const view = render(tree())
  const show = (next: typeof now) => {
    now = next
    view.rerender(tree())
  }
  let op = store.begin('k', '', false)
  return {
    now: () => now,
    arrive: (row: Row) => show({ ...now, rows: [...now.rows, row] }),
    move: (to: Row[]) => show({ conv: now.conv + 1, rows: to }),
    fail: (reason: string) => act(() => store.fail((op = store.begin('k', '', false)), { place: '', head: '', reason, tail: '' })),
    revise: (reason: string) => act(() => store.revise(op, reason)),
    close: () => act(() => store.close('fail k')),
    // 接続の帯の出入り：枠は描き直されないので、大きさの見張りの代わりに resize で知らせる。
    band: (y: number) => {
      setFrameTop(y)
      fireEvent(window, new Event('resize'))
    },
  }
}
const seqs = () => sent.map((s) => s.seq)
// 新しい行（y が小さいほど枠に近い）。枠の高さは 60 ＋ 文の長さ。
const TOP = { id: 1, y: 40 }
const LOW = { id: 1, y: 300 }

beforeEach(() => {
  vi.useFakeTimers()
  fakeRects()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  forgetFakes()
})

describe('1 つずつの順番', () => {
  it('[④短い会話] 枠に重なる新着は既読にせず、閉じて 1 秒見えたら既読にする', () => {
    const w = start([])
    w.fail('理由。')
    w.arrive(TOP)
    expect(seqs()).toEqual([])
    w.close()
    pass(UNCOVER_MS - 1)
    expect(seqs()).toEqual([])
    pass(1)
    expect(seqs()).toEqual([1])
  })
  it('[④一番新しい・重ならない] 枠が出ていても、重ならなければすぐ既読にする', () => {
    const w = start([])
    w.fail('理由。')
    w.arrive(LOW)
    expect(seqs()).toEqual([1])
  })
  it('[④長い] 1px だけ重なっても既読にしない。端が触れるだけなら既読にする', () => {
    const w = start([])
    w.fail('理由。') // 高さは 60 ＋「理由。閉じる」の 6 ＝ 66
    w.arrive({ id: 1, y: 65 })
    expect(seqs()).toEqual([])
    w.arrive({ id: 2, y: 66 })
    expect(seqs()).toEqual([2])
  })
  it('[G1] 新着が描かれたあとすぐ枠が出て、そのあと確かめても、既読にしない', () => {
    const w = start([])
    w.fail('理由。')
    w.arrive(TOP)
    w.arrive({ id: 2, y: 50 })
    pass(UNCOVER_MS * 3)
    expect(seqs()).toEqual([])
  })
  it('[G2] 閉じて 1 秒の内に別の会話へ移ったら、既読にしない', () => {
    const w = start([])
    w.fail('理由。')
    w.arrive(TOP)
    w.close()
    pass(UNCOVER_MS - 1)
    w.move([{ id: 9, y: 300 }])
    pass(UNCOVER_MS * 2)
    expect(sent).toEqual([{ conv: 2, seq: 9 }])
  })
  it('[G3] 文が短く差しかわって枠が縮み、見えるようになったら、1 秒あとに既読にする', () => {
    const w = start([])
    w.fail('とても長い理由。'.repeat(8))
    w.arrive({ id: 1, y: 100 })
    expect(seqs()).toEqual([])
    w.revise('理由。')
    expect(seqs()).toEqual([])
    pass(UNCOVER_MS)
    expect(seqs()).toEqual([1])
  })
  it('[G4] 閉じて 1 秒の内に 2 件目が出てまた隠れたら、待ちを取り消す', () => {
    const w = start([])
    w.fail('理由。')
    w.arrive(TOP)
    w.close()
    pass(UNCOVER_MS - 1)
    w.fail('二つ目。')
    pass(UNCOVER_MS * 2)
    expect(seqs()).toEqual([])
    w.close()
    pass(UNCOVER_MS)
    expect(seqs()).toEqual([1])
  })
  it('[⑦接続の帯] 帯で枠が下がって隠れたら既読にせず、帯が消えて見えたら 1 秒あとに既読にする', () => {
    const w = start([])
    w.fail('理由。')
    w.band(40)
    w.arrive({ id: 1, y: 80 })
    expect(seqs()).toEqual([])
    w.band(0)
    pass(UNCOVER_MS)
    expect(seqs()).toEqual([1])
  })
})

const EVENTS = ['arrive', 'arrive', 'fail', 'revise', 'close', 'band', 'move', 'time', 'time', 'time'] as const

// 決まりごとに、本当に見た回数（0 なら、混ぜたテストは何も確かめていない）。
const looked = { '重なる間、送らない': 0, '見えてから 1 秒の内、送らない': 0, '1 秒たって送った': 0 }

function play(seed: number) {
  const r = seeded(seed)
  const w = start([])
  const log: string[] = []
  let id = 0
  let clock = 0
  // 枠のせいで隠れていたのが終わった時刻（枠が変わって見えた時だけ。新着が下に足されて替わった時は待たない）。
  let uncoveredAt = -Infinity
  const row = (): Row => ({ id: ++id, y: r.pick([20, 65, 90, 130, 300]) })
  const overlap = () => {
    const frame = document.querySelector('.away-notices')
    const newest = [...document.querySelectorAll('[data-msg-id]')].at(-1)
    if (frame === null || newest === undefined) return false
    const [f, n] = [rectOf(frame), rectOf(newest)]
    return Math.min(f.bottom, n.bottom) - Math.max(f.top, n.top) >= 1
  }
  for (let i = 0; i < 30; i++) {
    const what = r.pick(EVENTS)
    log.push(what)
    const where = () => `種 ${seed}：${log.join(' → ')}`
    const was = overlap()
    const count = sent.length
    if (what === 'arrive') w.arrive(row())
    else if (what === 'fail') w.fail('理由。'.repeat(1 + r.int(20)))
    else if (what === 'revise') w.revise('別の理由。'.repeat(1 + r.int(12)))
    else if (what === 'close') w.close()
    else if (what === 'band') w.band(r.pick([0, 40]))
    else if (what === 'move') {
      w.move([row()])
      uncoveredAt = -Infinity
    } else {
      const ms = r.pick([300, 700, UNCOVER_MS])
      pass(ms)
      clock += ms
    }
    if (['fail', 'revise', 'close', 'band'].includes(what) && was && !overlap()) uncoveredAt = clock
    if (overlap()) uncoveredAt = ['fail', 'revise', 'close', 'band'].includes(what) ? -Infinity : uncoveredAt
    if (overlap()) looked['重なる間、送らない']++
    else if (clock - uncoveredAt < UNCOVER_MS) looked['見えてから 1 秒の内、送らない']++
    else if (sent.length > count && uncoveredAt > -Infinity) looked['1 秒たって送った']++
    if (sent.length > count) {
      expect(overlap(), where()).toBe(false)
      expect(clock - uncoveredAt, where()).toBeGreaterThanOrEqual(UNCOVER_MS)
    }
  }
  // 最後に枠を閉じて 1 秒見えたら、いまの会話の一番新しいメッセージは必ず既読になっている（未読のまま残り続けない）。
  w.close()
  pass(UNCOVER_MS)
  const last = w.now().rows.at(-1)
  if (last !== undefined) expect(sent.at(-1), `種 ${seed}：${log.join(' → ')}`).toEqual({ conv: w.now().conv, seq: last.id })
  cleanup()
  setFrameTop(0)
}

describe('順番を混ぜる', () => {
  it.each([0, 1, 2, 3, 4])('種 %i00 から 100 通り', (group) => {
    for (let seed = group * 100; seed < group * 100 + 100; seed++) play(seed)
  }, 20_000)
  it('どの決まりも、本当に見ている', () => expect(Object.entries(looked).filter(([, n]) => n < 50)).toEqual([]))
})
