import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { json, loggedIn, pending, renderApp, stubServer, type Handler, type Handlers } from './test/helpers.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import { REFRESH_RETRY_STEPS_MS } from './messages/useMiddleView.ts'

// 「かたまり 4：すぐ届く（WebSocket）」の画面のテスト（C-06・F-11 の「届き方」「読み方」・2.1）。
// 設計書（features.md の 2.1・F-11、screen-design.md の「いつもと違う状態」）と、画面の約束だけを見て書いている。
// 偽物の線（FakeWebSocket）は setup.ts が入れ替えるので、テストが「サーバー役」になって知らせを送る。

const BAND = '接続が切れています。つなぎ直しています…'

const taroUser = { id: 1, display_name: '山田 太郎' }
const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, joined: true, member_count: 1 },
]

const LIST = 'GET /api/workspaces/3/conversations/7/messages'
const afterKey = (seq: number) => `${LIST}?after=${seq}`

type ApiMessage = { id: number; seq: number; user: typeof taroUser; body: string; created_at: string }

const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

// 番号 seq のメッセージ。本文は「本文（seq）」、書いた人は太郎。
function msg(seq: number): ApiMessage {
  return {
    id: seq,
    seq,
    user: taroUser,
    body: `本文${seq}`,
    created_at: new Date(BASE_TIME + seq * 60_000).toISOString(),
  }
}

function page(messages: ApiMessage[], hasNewer = false): Handler {
  return () => json(200, { messages, has_older: false, has_newer: hasNewer })
}

// n 回目の呼び出しに responses[n] で答える（足りなければ最後のもの）。呼ばれた回数は server.count で見る。
function sequence(...responses: Handler[]): Handler {
  let n = 0
  return (body, signal) => {
    const handler = responses[Math.min(n, responses.length - 1)] as Handler
    n += 1
    return handler(body, signal)
  }
}

const failing500: Handler = () => json(500, { code: 'internal', message: 'x' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const notFound: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
const unauthenticated: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })

// どのテストでも要る前提の呼び出し。「?after=」の答えは、テストごとに決める（ここには広い既定を置かない）。
function base(extra: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [LIST]: page([]),
    ...extra,
  }
}

function rows(): HTMLElement[] {
  return within(screen.getByRole('list', { name: 'メッセージの一覧' }))
    .getAllByRole('listitem')
    .filter((li) => li.querySelector('time') !== null)
}

function seqsShown(): number[] {
  return rows().map((li) => Number(/本文(\d+)/.exec(li.textContent ?? '')?.[1]))
}

async function expectSeqs(expected: number[]) {
  await waitFor(() => expect(seqsShown()).toEqual(expected))
}

// 線が作られるのを待ってから、hello を届ける。
async function connect() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => {
    lastSocket().serverHello()
  })
}

function push(data: unknown) {
  act(() => {
    lastSocket().serverSend(data)
  })
}

const notice = (seq: number, conversationId = 7, workspaceId = 3) => ({
  type: 'message',
  workspace_id: workspaceId,
  conversation_id: conversationId,
  seq,
})

// 何も起きないことを見るために、少し待つ。
async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 帯 ----

describe('接続が切れた帯（C-06・2.1「切れたとき（画面）」）', () => {
  it('最初（つないでいる途中）は帯が出ない。つながったあとも出ない', async () => {
    stubServer(base({ [afterKey(0)]: page([]) }))
    renderApp('/w/3/c/7')

    await screen.findByRole('textbox', { name: 'メッセージ' })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
    expect(screen.queryByText(BAND)).not.toBeInTheDocument()

    await connect()
    await settle()
    expect(screen.queryByText(BAND)).not.toBeInTheDocument()
  })

  it('切れると帯が出る（role=status）。つなぎ直して hello が届くと消える', async () => {
    // 待ちのばらつきを 50%（500 ミリ秒）にして、テストが長くならないようにする。
    vi.spyOn(Math, 'random').mockReturnValue(0)
    stubServer(base({ [afterKey(0)]: page([]) }))
    renderApp('/w/3/c/7')
    await screen.findByRole('textbox', { name: 'メッセージ' })
    await connect()

    act(() => {
      lastSocket().serverClose(1006)
    })

    const band = await screen.findByText(BAND)
    expect(band.closest('[role="status"]')).not.toBeNull()

    // 自動でつなぎ直す（2 本目）。
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), { timeout: 3000 })
    // 2 本目がつながるまでは、帯は出たまま。
    expect(screen.getByText(BAND)).toBeInTheDocument()

    await connect()
    await waitFor(() => expect(screen.queryByText(BAND)).not.toBeInTheDocument())
  })

  it('帯が出ている間も、出ているメッセージは読める', async () => {
    stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: page([]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()

    act(() => {
      lastSocket().serverClose(1006)
    })

    await screen.findByText(BAND)
    expect(seqsShown()).toEqual([1, 2])
  })
})

// ---- 相手の発言 ----

describe('相手の発言がすぐ出る（F-11「届き方」「読み方」・2.1「知らせを受けた画面」）', () => {
  it('hello のあと、今開いている会話の message（今より大きい seq）が届くと、?after=（続けて読めた番号）を聞いて、返ったメッセージが出る', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), page([msg(3)])) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    // hello の取り直し（1 回目）は、何も増えない。
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    push(notice(3))

    await expectSeqs([1, 2, 3])
    expect(server.count(afterKey(2))).toBe(2)
  })

  it('続けて読めた番号以下の seq の知らせでは、聞かない', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: page([]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    push(notice(2))
    push(notice(1))
    await settle()

    expect(server.count(afterKey(2))).toBe(1)
    expect(seqsShown()).toEqual([1, 2])
  })

  it('ほかの会話・ほかのワークスペースの知らせでは、聞かない。画面は変わらない', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: page([]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))
    // 未読の読み直し（F-41「数え方」。どの会話の知らせでも読み直す）と既読は、数えない。
    const notUnread = () => server.calls.filter((c) => c.key !== 'GET /api/unread' && !c.key.endsWith('/read'))
    const callsBefore = notUnread().length

    push(notice(50, 8, 3)) // ほかの会話
    push(notice(50, 7, 4)) // ほかのワークスペース（同じ会話の番号でも）
    push(notice(50, 8, 4))
    await settle()

    expect(notUnread()).toHaveLength(callsBefore)
    expect(seqsShown()).toEqual([1, 2])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('hello・resync では、開いている会話を取り直す（?after= で聞く）', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), page([msg(3)])) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])

    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    push({ type: 'resync' })

    await expectSeqs([1, 2, 3])
    expect(server.count(afterKey(2))).toBe(2)
  })

  it('形の違う知らせ・知らない種類の知らせでは、聞かず、画面も壊れない', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1)]), [afterKey(1)]: page([]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1])
    await connect()
    await waitFor(() => expect(server.count(afterKey(1))).toBe(1))
    const callsBefore = server.calls.length

    push('壊れた{')
    push({ type: 'unknown' })
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: '9' })
    push(null)
    await settle()

    expect(server.calls).toHaveLength(callsBefore)
    expect(seqsShown()).toEqual([1])
    expect(screen.queryByText(BAND)).not.toBeInTheDocument()
  })

  it('最初の読み込みの返事を待っている間に知らせが届いたら、読み込みのあとに取り直す（知らせを捨てない）', async () => {
    const slow = pending()
    const server = stubServer(
      base({ [LIST]: slow.handler, [afterKey(2)]: page([msg(3), msg(4), msg(5)]) }),
    )
    renderApp('/w/3/c/7')
    await connect()

    // 読み込みの返事はまだ。先に、seq 5 の知らせが届く。
    push(notice(5))
    await settle()
    // 読み込み中は、一覧そのものがまだ出ていない。
    expect(screen.queryByRole('list', { name: 'メッセージの一覧' })).not.toBeInTheDocument()

    slow.resolve(json(200, { messages: [msg(1), msg(2)], has_older: false, has_newer: false }))

    await expectSeqs([1, 2, 3, 4, 5])
    expect(server.count(afterKey(2))).toBeGreaterThanOrEqual(1)
  })

  it('同じメッセージが、知らせの取り直しと別の取り直しで 2 回届いても、1 つだけ出る', async () => {
    // hello の取り直し（1 回目）は何も増えない。2 回目以降は、どれも seq 3 を返す。
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), page([msg(3)])) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    // 知らせの取り直しと、タブに戻ったときの取り直しが、ほぼ同時に起きる。
    act(() => {
      lastSocket().serverSend(notice(3))
      window.dispatchEvent(new Event('focus'))
    })

    await expectSeqs([1, 2, 3])
    await settle()
    expect(screen.getAllByText('本文3')).toHaveLength(1)
    expect(server.count(afterKey(2))).toBeGreaterThanOrEqual(2)
  })
})

// ---- 取り直しの失敗 ----

describe('取り直しに失敗したとき（2.1「取り直しに失敗したとき」）', () => {
  it.each<[string, Handler]>([
    ['サーバーの中の失敗（500）', failing500],
    ['届かない', networkDown],
  ])('%s → 2 秒後にもう一度聞く。成功したら止まる。出ている分は変えない', async (_name, failure) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = stubServer(
      base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), failure, page([msg(3)])) }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    // 失敗のあと、製品が 2 秒の待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      push(notice(3))
      await waitFor(() => expect(server.count(afterKey(2))).toBe(2))
    }, { timer: REFRESH_RETRY_STEPS_MS[0], site: 'MessagePane.tsx' })

    // 失敗のあいだも、出ている分は消えない・エラーも出ない。
    expect(seqsShown()).toEqual([1, 2])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 2 秒の 1ms 前は、まだ聞かない。
    await advance(clock.left(REFRESH_RETRY_STEPS_MS[0]) - 1)
    expect(server.count(afterKey(2))).toBe(2)

    // 2 秒ちょうどで、もう一度聞く。
    await advance(1)
    expect(server.count(afterKey(2))).toBe(3)
    clock.resume()
    await expectSeqs([1, 2, 3])

    // 成功したら、もう聞かない。
    await advance(120_000)
    expect(server.count(afterKey(2))).toBe(3)
  })

  it('続けて失敗すると、次は 4 秒あける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = stubServer(
      base({
        [LIST]: page([msg(1), msg(2)]),
        [afterKey(2)]: sequence(page([]), failing500, failing500, page([msg(3)])),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    // 1 回目の失敗のあと、製品が 2 秒の待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。
    const clock = await freezeWhen(async () => {
      push(notice(3))
      await waitFor(() => expect(server.count(afterKey(2))).toBe(2))
    }, { timer: REFRESH_RETRY_STEPS_MS[0], site: 'MessagePane.tsx' })
    await advance(clock.left(REFRESH_RETRY_STEPS_MS[0]))
    expect(server.count(afterKey(2))).toBe(3)

    // 2 回目の失敗のあと、4 秒の 1ms 前は聞かない。4 秒ちょうどで聞く。
    await advance(REFRESH_RETRY_STEPS_MS[1] - 1)
    expect(server.count(afterKey(2))).toBe(3)

    await advance(1)
    expect(server.count(afterKey(2))).toBe(4)
    clock.resume()
    await expectSeqs([1, 2, 3])
  })

  it.each<[string, Handler]>([
    ['404（見つかりません）', notFound],
    ['401（ログインしていません）', unauthenticated],
  ])('%s のときは、繰り返して聞かない', async (_name, failure) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = stubServer(
      base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), failure, page([msg(3)])) }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    push(notice(3))
    await waitFor(() => expect(server.count(afterKey(2))).toBe(2))

    await advance(120_000)

    expect(server.count(afterKey(2))).toBe(2)
  })
})

// ---- スクロール ----

describe('届いたメッセージとスクロール（F-11「届き方」）', () => {
  // jsdom は、大きさもスクロールも計算しない。スクロールする枠（会話のメッセージ）の大きさと位置を、テストが決める。
  const SCROLL_HEIGHT = 1000
  const CLIENT_HEIGHT = 200
  // 枠は column-reverse なので、一番下は scrollTop 0。
  const BOTTOM = 0

  let scrollIntoView: ReturnType<typeof vi.fn>

  beforeEach(() => {
    scrollIntoView = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
  })

  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  })

  // スクロールの枠を、決めた大きさ・位置にする。scrollTo が呼ばれたら、その位置にする。書いた値はすべて覚える。
  function stubScroller(top: number) {
    const region = screen.getByRole('region', { name: '会話のメッセージ' })
    let scrollTop = top
    const writes: number[] = []
    const scrollTo = vi.fn((arg?: ScrollToOptions | number) => {
      scrollTop = typeof arg === 'object' && arg !== null ? (arg.top ?? scrollTop) : scrollTop
    })
    Object.defineProperty(region, 'scrollHeight', { configurable: true, get: () => SCROLL_HEIGHT })
    Object.defineProperty(region, 'clientHeight', { configurable: true, get: () => CLIENT_HEIGHT })
    Object.defineProperty(region, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        writes.push(value)
        scrollTop = value
      },
    })
    Object.defineProperty(region, 'scrollTo', { configurable: true, value: scrollTo })
    // 本物のブラウザでは、スクロールすると合図（scroll）が出る。画面は、それで「今どこを見ているか」を知る。
    // 枠はまず一番下で見えるようになる（jsdom の大きさ 0＝隠れている、から出た）。そのあと人が top まで動かす（ホイール → 位置 → 合図）。
    scrollTop = 0
    fireEvent.scroll(region)
    if (top !== 0) {
      fireEvent.wheel(region, { deltaY: -100 })
      scrollTop = top
      fireEvent.scroll(region)
    }
    writes.length = 0
    scrollTo.mockClear()
    scrollIntoView.mockClear()
    return {
      top: () => scrollTop,
      touched: () => scrollTop !== top || writes.length > 0 || scrollTo.mock.calls.length > 0 || scrollIntoView.mock.calls.length > 0,
      // 一番下（v）以外へ動かしたか。
      wroteOtherThan: (v: number) => writes.some((w) => w !== v) || scrollTo.mock.calls.length > 0 || scrollIntoView.mock.calls.length > 0,
    }
  }

  async function setup() {
    const server = stubServer(
      base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: sequence(page([]), page([msg(3)])) }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])
    await connect()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))
    return server
  }

  it('古いところを読んでいる人（一番下でない）は、新しいメッセージが届いても、位置が動かない', async () => {
    await setup()
    // 枠は column-reverse（K0）：一番下が 0、上へ行くほど負。一番下から 100px 上を読んでいる。
    const scroller = stubScroller(-100)

    push(notice(3))
    await expectSeqs([1, 2, 3])
    await settle()

    expect(scroller.touched()).toBe(false)
    expect(scroller.top()).toBe(-100)
  })

  it('一番下を見ている人は、新しいメッセージが届いても一番下のまま（上へ戻さない）', async () => {
    await setup()
    const scroller = stubScroller(BOTTOM)

    push(notice(3))
    await expectSeqs([1, 2, 3])
    await settle()

    // 一番下についていくのは column-reverse の起点の働き（アプリは書かなくてよい）。書いたとしても 0（一番下）だけ。
    expect(scroller.top()).toBe(BOTTOM)
    expect(scroller.wroteOtherThan(BOTTOM)).toBe(false)
  })
})

// ---- 人が変わる ----

describe('人が変わったとき（C-11・2.1「つなぐ線」）', () => {
  it('ログアウトすると、前の人の線を閉じる。別の人（次郎）でログインし直すと、次郎の番号で線を作り直す', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' = 'taro'
    stubServer(
      base({
        'GET /api/me': () => json(200, { user: who === 'taro' ? { id: 1, login_id: 'taro', display_name: '山田 太郎' } : jiro }),
        'POST /api/logout': () => new Response(null, { status: 204 }),
        'POST /api/login': () => {
          who = 'jiro'
          return json(200, { user: jiro })
        },
        [afterKey(0)]: page([]),
      }),
    )
    renderApp('/w/3/c/7')
    await connect()
    const first = lastSocket()
    expect(first.url).toMatch(/\/ws\?user=1$/)

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    // 前の人の線は、画面から閉じる。
    await waitFor(() => expect(first.closedByPage).toBe(true))

    await user.type(await screen.findByLabelText('ユーザー ID'), 'jiro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    await waitFor(() => expect(lastSocket().url).toMatch(/\/ws\?user=2$/))
    expect(lastSocket()).not.toBe(first)
    // 前の人の線は、つなぎ直されない（古い線が増えない）。
    expect(FakeWebSocket.instances.filter((s) => s.url.endsWith('user=1') && !s.closedByPage)).toHaveLength(0)
  })
})
