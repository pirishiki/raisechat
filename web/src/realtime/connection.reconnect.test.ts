import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from '../test/fakeWebSocket.ts'
import { SILENCE_TIMEOUT_MS, startRealtime } from './connection.ts'

// 「つなぎ直した」の印が付く合図と、付かない合図（L-89）。名前の終わりは、場面の一覧の表の行。

let stop = () => {}
function start() {
  const events: unknown[] = []
  stop = startRealtime(1, { onStatus: () => {}, onEvent: (e) => events.push(e) })
  return events
}
beforeEach(() => {
  vi.useFakeTimers()
  FakeWebSocket.instances = []
  vi.stubGlobal('WebSocket', FakeWebSocket)
})
afterEach(() => {
  stop()
  vi.useRealTimers()
})
const again = () => {
  vi.advanceTimersByTime(1000)
  lastSocket().serverHello()
}
const MARKED = { type: 'resync', reconnected: true }
const PLAIN = { type: 'resync' }

describe('hello と resync の印', () => {
  it('最初の hello：付かない/B1', () => {
    const got = start()
    lastSocket().serverHello()
    expect(got).toEqual([PLAIN])
  })
  it('最初のつなぎに失敗してからの hello：付く/B2', () => {
    const got = start()
    lastSocket().serverClose(1006)
    again()
    expect(got).toEqual([MARKED])
  })
  it.each([[1006, 'B3'], [1001, 'B4'], [1013, 'B5'], [4401, 'B6'], [4409, 'B7'], [1011, 'B13'], [1008, 'B14']])('%i で切れたあとの hello：付く/%s', (code) => {
    const got = start()
    lastSocket().serverHello()
    lastSocket().serverClose(code)
    again()
    expect(got).toEqual([PLAIN, MARKED])
  })
  // タブが多すぎて断られていた間（4429。docs/matrix-user-limits.md の N2・d2/B3）も、知らせは届いていない。
  it('最初から 4429 で断られたあとの hello：付く/N2', () => {
    const got = start()
    lastSocket().serverClose(4429)
    again()
    expect(got).toEqual([MARKED])
  })
  it('切れて、4429 で断られたあとの hello：付く/d2/B3', () => {
    const got = start()
    lastSocket().serverHello()
    lastSocket().serverClose(1006)
    vi.advanceTimersByTime(1000)
    lastSocket().serverClose(4429)
    vi.advanceTimersByTime(1000) // 2 回目の待ちは長いので、2 回に分けて進める
    again()
    expect(got).toEqual([PLAIN, MARKED])
  })
  it('25 秒の無音のあとの hello：付く/B8', () => {
    const got = start()
    lastSocket().serverHello()
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS)
    again()
    expect(got).toEqual([PLAIN, MARKED])
  })
  it('サーバーが送る resync：付かない/B9', () => {
    const got = start()
    lastSocket().serverHello()
    lastSocket().serverSend({ type: 'resync' })
    expect(got).toEqual([PLAIN, PLAIN])
  })
  it('サーバーの resync に印が書いてあっても、使わない/B10', () => {
    const got = start()
    lastSocket().serverHello()
    lastSocket().serverSend({ type: 'resync', reconnected: true })
    expect(got).toEqual([PLAIN, PLAIN])
  })
  it('つなぎ直したあとの、サーバーの resync：付かない/B11', () => {
    const got = start()
    lastSocket().serverClose(1006)
    again()
    lastSocket().serverSend({ type: 'resync' })
    expect(got.at(-1)).toEqual(PLAIN)
  })
  it('同じ線の 2 回目の hello：付かない/B12', () => {
    const got = start()
    lastSocket().serverHello()
    lastSocket().serverHello()
    expect(got).toEqual([PLAIN, PLAIN])
  })
})
