import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { UNAUTHENTICATED_EVENT } from '../api/client.ts'
import { FakeWebSocket, lastSocket } from '../test/fakeWebSocket.ts'
import {
  HELLO_TIMEOUT_MS,
  RECONNECT_STEPS_MS,
  SILENCE_TIMEOUT_MS,
  startRealtime,
  type RealtimeEvent,
  type RealtimeStatus,
} from './connection.ts'

// つなぎっぱなしの線（WebSocket）をつなぎ、切れたらつなぎ直す部品 startRealtime のテスト（機能定義書 2.1・C-06）。
// 約束（docs/features.md の 2.1 と、テストを書く人に渡された「画面の約束」）だけを見て書いている。
// 偽物の線（FakeWebSocket）は、画面が close() しても onclose を呼ばない（サーバーが閉じたときだけ呼ぶ）。
// なので「画面から閉じたあと」は、部品が自分でつなぎ直しに入る必要がある。

// テストの名前に出す秒数。定数から作る（値を変えたときに、名前だけ古いまま残らないように）。
const HELLO_SEC = HELLO_TIMEOUT_MS / 1000
const SILENCE_SEC = SILENCE_TIMEOUT_MS / 1000

const MESSAGE_FROM_SERVER ={ type: 'message', workspace_id: 3, conversation_id: 7, seq: 12 }

let stops: (() => void)[] = []

// 部品を始める。止める関数は、テストの終わりにまとめて呼ぶ（タイマーを残さない）。
function start(userId = 7) {
  const onStatus = vi.fn<(status: RealtimeStatus) => void>()
  const onEvent = vi.fn<(event: RealtimeEvent) => void>()
  const stop = startRealtime(userId, { onStatus, onEvent })
  stops.push(stop)
  return { onStatus, onEvent, stop }
}

// 線を、つないで hello まで進める。
function hello(socket: FakeWebSocket = lastSocket()) {
  socket.serverHello()
}

function setVisible() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  // 待つ長さのばらつきを、ほぼ 100%（0.999…）に固定する。
  vi.spyOn(Math, 'random').mockReturnValue(0.999)
  stops = []
})

afterEach(() => {
  for (const stop of stops) {
    stop()
  }
  vi.useRealTimers()
  Reflect.deleteProperty(document, 'visibilityState')
})

describe('つなぎ始め', () => {
  it('始めると、線を 1 本作る。場所は ws://（今の host）/ws?user=（人の番号）', () => {
    start(7)

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(lastSocket().url).toBe(`ws://${location.host}/ws?user=7`)
  })

  it('人の番号が違えば、URL の番号も違う', () => {
    start(42)

    expect(lastSocket().url).toBe(`ws://${location.host}/ws?user=42`)
  })

  it('最初の「つないでいる途中（connecting）」では、onStatus を呼ばない', () => {
    const { onStatus, onEvent } = start()

    expect(onStatus).not.toHaveBeenCalled()
    expect(onEvent).not.toHaveBeenCalled()
    // つながっただけ（hello はまだ）でも、状態は変わらない。
    lastSocket().serverOpen()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it(`約束の定数は、設計書どおり（1・2・4・8・16・30 秒、hello は ${HELLO_SEC} 秒、無音は ${SILENCE_SEC} 秒）`, () => {
    expect(RECONNECT_STEPS_MS).toEqual([1000, 2000, 4000, 8000, 16000, 30000])
    expect(HELLO_TIMEOUT_MS).toBe(20_000)
    expect(SILENCE_TIMEOUT_MS).toBe(25_000)
  })
})

describe('hello と知らせ', () => {
  it('hello が届くと、onStatus("open") と、onEvent({ type: "resync" }) を呼ぶ', () => {
    const { onStatus, onEvent } = start()

    hello()

    expect(onStatus.mock.calls).toEqual([['open']])
    expect(onEvent.mock.calls).toEqual([[{ type: 'resync' }]])
  })

  it('hello の前に届いた message は、使わない', () => {
    const { onEvent } = start()
    const socket = lastSocket()
    socket.serverOpen()

    socket.serverSend(MESSAGE_FROM_SERVER)
    expect(onEvent).not.toHaveBeenCalled()

    // hello が届いたあとは、使う。
    socket.serverSend({ type: 'hello' })
    expect(onEvent.mock.calls).toEqual([[{ type: 'resync' }]])
    socket.serverSend(MESSAGE_FROM_SERVER)
    expect(onEvent).toHaveBeenCalledTimes(2)
  })

  it('message の知らせは、{ type, workspaceId, conversationId, seq } の形に直して渡す', () => {
    const { onEvent } = start()
    hello()
    onEvent.mockClear()

    lastSocket().serverSend(MESSAGE_FROM_SERVER)

    expect(onEvent.mock.calls).toEqual([[{ type: 'message', workspaceId: 3, conversationId: 7, seq: 12 }]])
  })

  it('resync は { type: "resync" } を渡す', () => {
    const { onEvent } = start()
    hello()
    onEvent.mockClear()

    lastSocket().serverSend({ type: 'resync' })

    expect(onEvent.mock.calls).toEqual([[{ type: 'resync' }]])
  })

  it('ping では、onEvent を呼ばない', () => {
    const { onEvent } = start()
    hello()
    onEvent.mockClear()

    lastSocket().serverSend({ type: 'ping' })

    expect(onEvent).not.toHaveBeenCalled()
  })

  // 形の違う知らせは、使わず、例外も出さない（画面を壊さない）。
  const malformed: [string, unknown][] = [
    ['JSON でない文字', 'これは JSON ではない{'],
    ['空の文字', ''],
    ['type がない', { workspace_id: 3, conversation_id: 7, seq: 12 }],
    ['type が文字でない', { type: 5, workspace_id: 3, conversation_id: 7, seq: 12 }],
    ['番号が文字（seq）', { type: 'message', workspace_id: 3, conversation_id: 7, seq: '12' }],
    ['番号が文字（workspace_id）', { type: 'message', workspace_id: '3', conversation_id: 7, seq: 12 }],
    ['番号が文字（conversation_id）', { type: 'message', workspace_id: 3, conversation_id: '7', seq: 12 }],
    ['seq が 0', { type: 'message', workspace_id: 3, conversation_id: 7, seq: 0 }],
    ['seq が小数', { type: 'message', workspace_id: 3, conversation_id: 7, seq: 1.5 }],
    ['seq が負', { type: 'message', workspace_id: 3, conversation_id: 7, seq: -1 }],
    ['workspace_id が 0', { type: 'message', workspace_id: 0, conversation_id: 7, seq: 12 }],
    ['conversation_id が小数', { type: 'message', workspace_id: 3, conversation_id: 7.5, seq: 12 }],
    ['番号がない', { type: 'message' }],
    ['知らない type', { type: 'unknown', workspace_id: 3, conversation_id: 7, seq: 12 }],
    ['null', null],
    ['配列', []],
    ['数', 123],
  ]

  it.each(malformed)('形が違う知らせ（%s）は、使わず、例外も出さない', (_name, data) => {
    const { onEvent, onStatus } = start()
    hello()
    onEvent.mockClear()
    onStatus.mockClear()

    expect(() => lastSocket().serverSend(data)).not.toThrow()

    expect(onEvent).not.toHaveBeenCalled()
    // 線も閉じない（形の違う知らせ 1 つで、つなぎ直しに入らない）。
    expect(onStatus).not.toHaveBeenCalled()
    expect(lastSocket().closedByPage).toBe(false)
  })

  it('形の違う知らせのあとでも、正しい知らせは使える', () => {
    const { onEvent } = start()
    hello()
    onEvent.mockClear()

    lastSocket().serverSend('壊れた{')
    lastSocket().serverSend(null)
    lastSocket().serverSend(MESSAGE_FROM_SERVER)

    expect(onEvent.mock.calls).toEqual([[{ type: 'message', workspaceId: 3, conversationId: 7, seq: 12 }]])
  })
})

describe('切れたとき・つなぎ直す待ち時間', () => {
  it('切れる（1006）と、onStatus("reconnecting") を呼ぶ。つながる前に切れたときも同じ', () => {
    const a = start()
    hello()
    lastSocket().serverClose(1006)
    expect(a.onStatus.mock.calls).toEqual([['open'], ['reconnecting']])

    const b = start()
    lastSocket().serverClose(1006)
    expect(b.onStatus.mock.calls).toEqual([['reconnecting']])
  })

  it('目安 1 秒 ×（0.5 ＋ 乱数 × 0.5）。乱数が 0 なら 500 ミリ秒で、2 本目を作る', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    start()
    hello()
    lastSocket().serverClose(1006)

    vi.advanceTimersByTime(499)
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('乱数がほぼ 1（0.999…）なら、ほぼ 1000 ミリ秒まで待つ', () => {
    start()
    hello()
    lastSocket().serverClose(1006)

    vi.advanceTimersByTime(990)
    expect(FakeWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(11)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('続けて失敗すると、待ちが 2・4・8・16・30・30 秒と延びる（30 秒が上限）', () => {
    start()
    lastSocket().serverClose(1006)

    let expected = 1
    for (const step of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      // 乱数 0.999 なので、待ちは目安の 99.95%。目安の 99% では、まだ作らない。
      vi.advanceTimersByTime(step * 0.99)
      expect(FakeWebSocket.instances, `${step} ミリ秒の待ち：まだ作らない`).toHaveLength(expected)
      vi.advanceTimersByTime(step * 0.01 + 1)
      expected += 1
      expect(FakeWebSocket.instances, `${step} ミリ秒の待ち：もう作った`).toHaveLength(expected)
      // 作った線が、つながる前に、また切れる。
      lastSocket().serverClose(1006)
    }
  })

  it('hello が届くと、待ちの目安が 1 秒に戻る', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    start()
    lastSocket().serverClose(1006) // 1 秒の目安の待ち
    vi.advanceTimersByTime(500)
    lastSocket().serverClose(1006) // 2 秒の目安の待ち
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(3)

    // 3 本目はつながる。
    hello()
    lastSocket().serverClose(1006)

    // 目安が 1 秒に戻っているので、乱数 0 なら 500 ミリ秒（戻っていなければ 4 秒の目安 → 2000 ミリ秒）。
    vi.advanceTimersByTime(500)
    expect(FakeWebSocket.instances).toHaveLength(4)
  })

  it('つなぎ直した線が hello まで届けば、onStatus("open") になる', () => {
    const { onStatus } = start()
    hello()
    lastSocket().serverClose(1006)
    vi.advanceTimersByTime(1000)

    hello()

    expect(onStatus.mock.calls.at(-1)).toEqual(['open'])
  })

  it('つなぎ直して hello が届くと、「つなぎ直した」印つきの resync を渡す（切れていた間の分を取り直すため。Q-654）', () => {
    const { onEvent } = start()
    hello()
    lastSocket().serverClose(1006)
    vi.advanceTimersByTime(1000)
    onEvent.mockClear()

    hello()

    expect(onEvent.mock.calls).toEqual([[{ type: 'resync', reconnected: true }]])
  })
})

describe('生きているかの確かめ', () => {
  it('つなぎ始めて 20 秒 hello が来なければ、その線を閉じ、つなぎ直しに入る', () => {
    const { onStatus } = start()
    const first = lastSocket()

    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1)
    expect(first.closedByPage).toBe(false)
    vi.advanceTimersByTime(1)

    expect(first.closedByPage).toBe(true)
    expect(onStatus.mock.calls).toEqual([['reconnecting']])
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('つながった（open）だけで hello が来ないときも、つなぎ始めから 20 秒で閉じる', () => {
    start()
    const first = lastSocket()
    first.serverOpen()

    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1)
    expect(first.closedByPage).toBe(false)
    vi.advanceTimersByTime(1)

    expect(first.closedByPage).toBe(true)
  })

  it(`hello が届けば、${HELLO_SEC} 秒たっても閉じない（無音の ${SILENCE_SEC} 秒までは待つ）`, () => {
    start()
    const first = lastSocket()
    hello(first)

    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1)

    expect(first.closedByPage).toBe(false)
  })

  it(`hello のあと ${SILENCE_SEC} 秒何も来なければ、閉じて、つなぎ直す`, () => {
    const { onStatus } = start()
    const first = lastSocket()
    hello(first)

    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS)

    expect(first.closedByPage).toBe(true)
    expect(onStatus.mock.calls).toEqual([['open'], ['reconnecting']])
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it(`${SILENCE_SEC - 1} 秒目に ping が来れば、そこからまた ${SILENCE_SEC} 秒待つ`, () => {
    start()
    const first = lastSocket()
    hello(first)

    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1000)
    first.serverSend({ type: 'ping' })

    // 無音の長さ（最初の hello から数えて）を過ぎても閉じない。
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1)
    expect(first.closedByPage).toBe(false)
    vi.advanceTimersByTime(1)
    expect(first.closedByPage).toBe(true)
  })
})

describe('4401・4409 で閉じられたとき', () => {
  let listener: Mock<() => void>

  beforeEach(() => {
    listener = vi.fn<() => void>()
    window.addEventListener(UNAUTHENTICATED_EVENT, listener)
  })

  afterEach(() => {
    window.removeEventListener(UNAUTHENTICATED_EVENT, listener)
  })

  it.each([4401, 4409])('%i で閉じられると、window に UNAUTHENTICATED_EVENT を出し、つなぎ直しもする', (code) => {
    start()
    hello()

    lastSocket().serverClose(code)

    expect(listener).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it.each([4401, 4409])('つながった直後（hello の前）に %i で閉じられても、同じ', (code) => {
    start()
    lastSocket().serverOpen()

    lastSocket().serverClose(code)

    expect(listener).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it.each([1006, 1001, 1013, 1000, 1011])('%i で閉じられても、その合図は出さない。つなぎ直しはする', (code) => {
    start()
    hello()

    lastSocket().serverClose(code)

    expect(listener).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })
})

describe('通信が戻った・タブに戻ったとき（待たずにすぐつなぐ）', () => {
  it('待っている間に online が来ると、すぐつなぐ。待ちのタイマーは捨てる（あとで二重につながない）', () => {
    start()
    hello()
    lastSocket().serverClose(1006)
    expect(FakeWebSocket.instances).toHaveLength(1)

    window.dispatchEvent(new Event('online'))

    expect(FakeWebSocket.instances).toHaveLength(2)
    hello()
    // もともとの待ち（最大 1 秒）がたっても、3 本目は作らない。
    vi.advanceTimersByTime(5000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('待っている間に visibilitychange（visible）が来ても、すぐつなぎ、二重につながない', () => {
    start()
    hello()
    lastSocket().serverClose(1006)

    setVisible()

    expect(FakeWebSocket.instances).toHaveLength(2)
    hello()
    vi.advanceTimersByTime(5000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('長い待ち（30 秒）の途中でも、online ですぐつなぐ', () => {
    start()
    // 6 回続けて失敗して、待ちを 30 秒にする。
    lastSocket().serverClose(1006)
    for (const step of [1000, 2000, 4000, 8000, 16000]) {
      vi.advanceTimersByTime(step)
      lastSocket().serverClose(1006)
    }
    const before = FakeWebSocket.instances.length

    window.dispatchEvent(new Event('online'))

    expect(FakeWebSocket.instances).toHaveLength(before + 1)
  })

  it('つながっているとき（hello のあと）は、online・visibilitychange でも、新しい線を作らない', () => {
    start()
    hello()

    window.dispatchEvent(new Event('online'))
    setVisible()

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(lastSocket().closedByPage).toBe(false)
  })

  it('つないでいる途中（hello の前）は、online・visibilitychange でも、新しい線を作らない', () => {
    start()

    window.dispatchEvent(new Event('online'))
    setVisible()

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(lastSocket().closedByPage).toBe(false)
  })
})

describe('止める関数', () => {
  it('呼ぶと線を閉じ、そのあと時間を進めても新しい線を作らない', () => {
    const { stop } = start()
    const first = lastSocket()
    hello(first)

    stop()

    expect(first.closedByPage).toBe(true)
    vi.advanceTimersByTime(10 * 60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('止めたあとは、onStatus・onEvent も呼ばれない', () => {
    const { stop, onStatus, onEvent } = start()
    hello()
    stop()
    onStatus.mockClear()
    onEvent.mockClear()

    vi.advanceTimersByTime(10 * 60_000)

    expect(onStatus).not.toHaveBeenCalled()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('止めたあとに、古い線から届いた知らせ・閉じた合図は使わない', () => {
    const { stop, onStatus, onEvent } = start()
    const socket = lastSocket()
    hello(socket)
    stop()
    onStatus.mockClear()
    onEvent.mockClear()

    socket.serverSend(MESSAGE_FROM_SERVER)
    socket.serverSend({ type: 'resync' })
    socket.serverSend({ type: 'hello' })
    socket.serverClose(1006)
    vi.advanceTimersByTime(60_000)

    expect(onEvent).not.toHaveBeenCalled()
    expect(onStatus).not.toHaveBeenCalled()
    // 閉じた合図で、つなぎ直しに入らない。
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('止めたあとの 4401 では、UNAUTHENTICATED_EVENT を出さない', () => {
    const listener = vi.fn()
    window.addEventListener(UNAUTHENTICATED_EVENT, listener)
    try {
      const { stop } = start()
      const socket = lastSocket()
      hello(socket)
      stop()

      socket.serverClose(4401)

      expect(listener).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(UNAUTHENTICATED_EVENT, listener)
    }
  })

  it('つなぎ直しを待っている間に止めたら、待ちを捨てて、新しい線を作らない', () => {
    const { stop } = start()
    hello()
    lastSocket().serverClose(1006)

    stop()
    vi.advanceTimersByTime(60_000)

    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('止めたあとの online・visibilitychange では、新しい線を作らない', () => {
    const { stop } = start()
    hello()
    lastSocket().serverClose(1006)
    stop()

    window.dispatchEvent(new Event('online'))
    setVisible()

    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('つないでいる途中（hello の前）に止めても、線を閉じ、20 秒の時間切れでつなぎ直さない', () => {
    const { stop, onStatus } = start()
    const first = lastSocket()

    stop()
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS + 60_000)

    expect(first.closedByPage).toBe(true)
    expect(onStatus).not.toHaveBeenCalled()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('2 回呼んでも、例外は出ない', () => {
    const { stop } = start()

    expect(() => {
      stop()
      stop()
    }).not.toThrow()
  })
})

describe('つなぎ直したあとの、前の線', () => {
  it('前の線から遅れて届いた知らせ・hello は使わない', () => {
    const { onEvent } = start()
    const first = lastSocket()
    hello(first)
    first.serverClose(1006)
    vi.advanceTimersByTime(1000)
    const second = lastSocket()
    hello(second)
    onEvent.mockClear()

    first.serverSend(MESSAGE_FROM_SERVER)
    first.serverSend({ type: 'resync' })
    first.serverSend({ type: 'hello' })

    expect(onEvent).not.toHaveBeenCalled()
    // 今の線の知らせは使う。
    second.serverSend(MESSAGE_FROM_SERVER)
    expect(onEvent).toHaveBeenCalledTimes(1)
  })

  it('前の線から遅れて届いた「閉じた」合図では、状態を変えず、つなぎ直しにも入らない', () => {
    const { onStatus } = start()
    const first = lastSocket()
    hello(first)
    first.serverClose(1006)
    vi.advanceTimersByTime(1000)
    hello(lastSocket())
    onStatus.mockClear()

    // 前の線が、もう一度「閉じた」と言ってくる。
    first.serverClose(1006)
    vi.advanceTimersByTime(SILENCE_TIMEOUT_MS - 1)

    expect(onStatus).not.toHaveBeenCalled()
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('前の線の 4401 の合図では、UNAUTHENTICATED_EVENT を出さない', () => {
    const listener = vi.fn()
    window.addEventListener(UNAUTHENTICATED_EVENT, listener)
    try {
      start()
      const first = lastSocket()
      hello(first)
      first.serverClose(1006)
      vi.advanceTimersByTime(1000)
      hello(lastSocket())

      first.serverClose(4401)

      expect(listener).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(UNAUTHENTICATED_EVENT, listener)
    }
  })

  it('20 秒の時間切れで閉じた線が、あとから hello や知らせを送ってきても、使わない', () => {
    const { onEvent } = start()
    const first = lastSocket()
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS)
    expect(first.closedByPage).toBe(true)

    first.serverSend({ type: 'hello' })
    first.serverSend(MESSAGE_FROM_SERVER)

    expect(onEvent).not.toHaveBeenCalled()
  })
})
