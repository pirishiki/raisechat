import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import {
  json,
  loggedIn,
  pending,
  renderApp,
  stubServer,
  type Handler,
  type Handlers,
} from './test/helpers.tsx'

// 「かたまり 4：すぐ届く」で変わった、送信の新しい形のテスト（F-11「送っている間」「送れたとき」「送れなかったとき」、
// 「もう一度送る」「取り消す」、「直さないと送れない断り」、C-04・C-07・C-11）。
// 設計書と画面の約束だけを見て書いている。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const taroUser = { id: 1, display_name: '山田 太郎' }

const LIST = 'GET /api/workspaces/3/conversations/7/messages'
const POST = 'POST /api/workspaces/3/conversations/7/messages'
const afterKey = (seq: number) => `${LIST}?after=${seq}`
const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/

// 薄いメッセージの名前。送っている間と、送れなかったあとで、名前が変わる。
const THIN_NAME = /^(送信中のメッセージ|送れなかったメッセージ)$/
const SENDING = '送っています…'
const FAILED = '送れませんでした'
const FAILED_NOTICE = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'
const NOT_FOUND_ALERT = 'この会話は見つかりません。送れませんでした。'
const MISMATCH_ALERT = '送れませんでした。もう一度送ってください。'
const DRAFT_NOT_KEPT =
  'このブラウザでは、書きかけを覚えておけません。送信のあと、返事が来ないうちに画面を読み込み直して送り直すと、同じメッセージが 2 つできることがあります。'

const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, joined: true, member_count: 1 },
]

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const failing500: Handler = () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' })

// 止める合図が来るまで、返事をしないサーバー（20 秒の時間切れを見るため）。
const hangUntilAbort: Handler = (_body, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('やめました', 'AbortError'))
    })
  })

type ApiMessage = {
  id: number
  seq: number
  user: { id: number; display_name: string }
  body: string
  created_at: string
  client_key?: string
}

const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()

// 番号 seq のメッセージ（太郎が書いた）。本文は指定がなければ「本文（seq）」。
function msg(seq: number, body?: string, clientKey?: string): ApiMessage {
  return {
    id: seq,
    seq,
    user: taroUser,
    body: body ?? `本文${seq}`,
    created_at: new Date(BASE_TIME + seq * 60_000).toISOString(),
    ...(clientKey === undefined ? {} : { client_key: clientKey }),
  }
}

function page(messages: ApiMessage[]): Handler {
  return () => json(200, { messages, has_older: false, has_newer: false })
}

function sent(message: ApiMessage): Handler {
  return () => json(201, { message })
}

// n 回目の呼び出しに responses[n] で答える（足りなければ最後のもの）。
function sequence(...responses: Handler[]): Handler {
  let n = 0
  return (body, signal) => {
    const handler = responses[Math.min(n, responses.length - 1)] as Handler
    n += 1
    return handler(body, signal)
  }
}

// 「?after=（番号）」を、何件もない、と答える（送ったあとの取り直しの受け皿）。
function emptyAfter(...seqs: number[]): Handlers {
  return Object.fromEntries(seqs.map((seq) => [afterKey(seq), page([])]))
}

// どのテストでも要る前提の呼び出し。「?after=」の答えは、テストごとに決める。
function base(extra: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [LIST]: page([]),
    ...extra,
  }
}

// 本物のサーバーのように、会話の中身を覚えているにせもの。送れたあとに state.messages に入れると、
// 読み込み（LIST）も取り直し（after=0・after=1）も、そのメッセージを返す。
function chat() {
  const state = { messages: [] as ApiMessage[] }
  const after =
    (n: number): Handler =>
    () =>
      json(200, { messages: state.messages.filter((m) => m.seq > n), has_older: false, has_newer: false })
  const handlers: Handlers = {
    [LIST]: () => json(200, { messages: state.messages, has_older: false, has_newer: false }),
    [afterKey(0)]: after(0),
    [afterKey(1)]: after(1),
  }
  return { state, handlers }
}

type User = ReturnType<typeof userEvent.setup>
type Server = ReturnType<typeof stubServer>

async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

function sendButton() {
  return screen.getByRole('button', { name: '送信' })
}

async function typeText(user: User, text: string) {
  const box = await findBox()
  await user.type(box, text)
  return box
}

// 入力欄に文を打ち、「送信」を押す。
async function typeAndSend(user: User, text: string) {
  const box = await typeText(user, text)
  await user.click(sendButton())
  return box
}

function posts(server: Server): { body: string; client_key: string }[] {
  return server.calls.filter((c) => c.key === POST).map((c) => c.body as { body: string; client_key: string })
}

function thin() {
  return screen.getByRole('listitem', { name: THIN_NAME })
}

function queryThin() {
  return screen.queryByRole('listitem', { name: THIN_NAME })
}

async function findThin() {
  return screen.findByRole('listitem', { name: THIN_NAME })
}

// 一覧の中の、届いたメッセージ（薄いメッセージは入れない）の本文を、上から順に。
function shownBodies(): string[] {
  return within(screen.getByRole('list', { name: 'メッセージの一覧' }))
    .getAllByRole('listitem')
    .filter((li) => li.querySelector('time') !== null && !THIN_NAME.test(li.getAttribute('aria-label') ?? ''))
    .map((li) => li.textContent ?? '')
}

// 断られた文を、「入力欄に戻す」で戻す（L-204）。
async function putBack(user: User, text: string) {
  await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
  const box = await screen.findByRole('textbox', { name: 'メッセージ' })
  expect(box).toHaveValue(text)
  expect(queryThin()).not.toBeInTheDocument()
  return box
}

async function expectDelivered(count: number) {
  await waitFor(() => expect(shownBodies()).toHaveLength(count))
}

function expectBoxFree(box: HTMLElement) {
  expect(box).not.toHaveAttribute('readonly')
}

async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function goRandom(user: User) {
  await user.click(await screen.findByRole('link', { name: /random/ }))
  await screen.findByRole('heading', { name: '# random' })
}

async function goGeneral(user: User) {
  await user.click(screen.getByRole('link', { name: /general/ }))
  await findBox()
}

// 線が作られるのを待ってから、hello を届ける。
async function connect() {
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0))
  act(() => {
    lastSocket().serverHello()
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

// ---- 送っている間・送れたとき ----

describe('送っている間（F-11「送っている間」・C-04）', () => {
  it('送ると、入力欄は空になり、一覧の最後に薄いメッセージが本文つきで「送っています…」と出る。入力欄には続きを書ける（L-204）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await typeAndSend(user, 'こんにちは')

    const li = await findThin()
    expect(within(li).getByText('こんにちは')).toBeInTheDocument()
    expect(within(li).getByRole('status')).toHaveTextContent(SENDING)
    // 一覧の一番最後。
    const items = within(screen.getByRole('list', { name: 'メッセージの一覧' })).getAllByRole('listitem')
    expect(items.at(-1)).toBe(li)

    expect(box).toHaveValue('')
    // 空の間は「送信」を押せない。書けば押せて、押すと理由が出る（typedWhileSending.input.test.tsx）。
    // ボタンの名前は「送信」のまま（今までの「送っています…」には変わらない）。
    expect(sendButton()).toBeDisabled()
    expectBoxFree(box)
    await user.type(box, 'つづき')
    expect(box).toHaveValue('つづき')
    expect(screen.queryByRole('button', { name: SENDING })).not.toBeInTheDocument()
  })

  it('返事を待っている間に Enter を押しても、書き換えても、2 回送らない（POST は 1 回）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, 'ひとつだけ')
    await findThin()

    await user.type(box, '{Enter}')
    await user.type(box, 'あ{Enter}')
    await user.dblClick(sendButton())

    expect(server.count(POST)).toBe(1)
    // 書いた文は残る（L-204）。
    expect(box).toHaveValue('あ')
  })

  it('送れたら、薄いメッセージが消え、届いたメッセージが 1 つだけ出る。入力欄が使える', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, 'ゆっくり')
    await findThin()

    slow.resolve(json(201, { message: msg(1, 'ゆっくり') }))

    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    await expectDelivered(1)
    expect(shownBodies()[0]).toContain('ゆっくり')
    expectBoxFree(box)
    expect(box).toHaveValue('')
    expect(screen.queryByText(SENDING)).not.toBeInTheDocument()
  })

  it('返事より先に、取り直し（知らせ → after）で、同じ合言葉の自分のメッセージが届いたら、薄いメッセージは消えて 1 つだけ。あとから返事が届いても 1 つのまま', async () => {
    const user = userEvent.setup()
    const slow = pending()
    // 取り直しの返事には、いま送った POST の合言葉を付ける（サーバーは、自分のものにだけ付ける）。
    const state: { server?: Server } = {}
    const ownMessage = () => msg(1, 'さきに届いた', posts(state.server as Server)[0]?.client_key)
    state.server = stubServer(
      base({
        [POST]: slow.handler,
        [afterKey(0)]: () => json(200, { messages: [ownMessage()], has_older: false, has_newer: false }),
        ...emptyAfter(1),
      }),
    )
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, 'さきに届いた')
    await findThin()

    // 返事はまだ。つながって hello が届き、取り直しで自分のメッセージが先に届く。
    await connect()

    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    await expectDelivered(1)
    expectBoxFree(box)

    // あとから、返事が届く。
    slow.resolve(json(201, { message: ownMessage() }))
    await settle()

    await expectDelivered(1)
    expect(queryThin()).not.toBeInTheDocument()
    expect(state.server.count(POST)).toBe(1)
  })
})

// ---- 送れなかったとき ----

describe('送れなかったとき（C-07・F-11「送れなかったとき」）', () => {
  function expectFailedForm(box: HTMLElement, body: string) {
    const li = thin()
    expect(within(li).getByText(body)).toBeInTheDocument()
    expect(within(li).getByRole('alert')).toHaveTextContent(FAILED)
    expect(within(li).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(within(li).getByRole('button', { name: '取り消す' })).toBeInTheDocument()
    expect(within(li).queryByText(SENDING)).not.toBeInTheDocument()
    expectBoxFree(box)
    // 入力欄の下の知らせ（role=status）。
    expect(screen.getByText(FAILED_NOTICE).closest('[role="status"]')).not.toBeNull()
  }

  it.each<[string, Handler]>([
    ['届かない（fetch が失敗）', networkDown],
    ['サーバーの中の失敗（500）', failing500],
  ])('%s → 薄いメッセージが残り、「送れませんでした」「もう一度送る」「取り消す」。入力欄は書き換えられないまま', async (_name, failure) => {
    const user = userEvent.setup()
    stubServer(base({ [POST]: failure }))
    renderApp('/w/3/c/7')

    const box = await typeAndSend(user, '届かない文')

    await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())
    expectFailedForm(box, '届かない文')
    expect(box).toHaveValue('')
  })

  it('20 秒返事がないときも、同じ形になる', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    // 送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
    // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
    stubServer(base({ [POST]: freezing(hangUntilAbort) }))
    renderApp('/w/3/c/7')

    let box: HTMLElement | undefined
    const clock = await freezeWhen(async () => {
      box = await typeAndSend(user, '返事がない文')
      expect(within(await findThin()).getByText(SENDING)).toBeInTheDocument()
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
    })
    expect(within(thin()).getByText(SENDING)).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    // 20 秒ちょうどで、もう送れなかった形になっている（時計を戻す前に見る）。
    expect(within(thin()).getByRole('alert')).toBeInTheDocument()
    clock.resume()
    expectFailedForm(box!, '返事がない文')
  })

  it('「もう一度送る」は、同じ合言葉・同じ本文で POST する。表示は「送っています…」に戻る。連打しても POST は 1 回', async () => {
    const user = userEvent.setup()
    const slow = pending()
    let attempt = 0
    const server = stubServer(
      base({
        [POST]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : slow.handler(body, signal)),
        ...emptyAfter(0),
      }),
    )
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, 'もういちど')
    await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())

    // 連打（2 回押し）。返事は待たせたまま。
    await user.dblClick(within(thin()).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(within(thin()).getByText(SENDING)).toBeInTheDocument())
    expect(within(thin()).queryByRole('alert')).not.toBeInTheDocument()
    expect(within(thin()).queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    expect(server.count(POST)).toBe(2)
    const [first, second] = posts(server)
    expect(second?.client_key).toBe(first?.client_key)
    expect(second?.body).toBe('もういちど')
    expect(first?.client_key).toMatch(KEY_FORMAT)

    // 送れたら、普通の表示（薄いメッセージは消え、届いたメッセージが 1 つ）。
    slow.resolve(json(200, { message: msg(1, 'もういちど') }))
    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    await expectDelivered(1)
    expectBoxFree(box)
    expect(server.count(POST)).toBe(2)
  })

  it('「もう一度送る」が、また失敗したら、また「送れませんでした」の形に戻る', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: networkDown }))
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, '何度でも')
    await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())

    await user.click(within(thin()).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(server.count(POST)).toBe(2))
    await waitFor(() => expect(within(thin()).getByRole('alert')).toHaveTextContent(FAILED))
    expect(within(thin()).getByRole('button', { name: '取り消す' })).toBeInTheDocument()
    expectBoxFree(box)
  })

  it('「取り消す」は、薄いメッセージを消す。文は入力欄に戻さず、入力欄は空のまま使える。次に送る文は、別の合言葉', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({ [POST]: sequence(networkDown, sent(msg(1, 'つぎの文'))), ...emptyAfter(0) }),
    )
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, 'まえの文')
    await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())

    await user.click(within(thin()).getByRole('button', { name: '取り消す' }))

    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    expect(box).toHaveValue('')
    expectBoxFree(box)
    expect(screen.queryByText(FAILED_NOTICE)).not.toBeInTheDocument()
    expect(server.count(POST)).toBe(1)

    await user.type(box, 'つぎの文')
    await user.click(sendButton())

    await expectDelivered(1)
    const [first, second] = posts(server)
    expect(second?.body).toBe('つぎの文')
    expect(second?.client_key).toMatch(KEY_FORMAT)
    expect(second?.client_key).not.toBe(first?.client_key)
  })

  it('取り消したあと、画面を作り直しても、薄いメッセージは戻ってこない', async () => {
    const user = userEvent.setup()
    stubServer(base({ [POST]: networkDown }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, '取り消す文')
    await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())
    await user.click(within(thin()).getByRole('button', { name: '取り消す' }))
    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    cleanup()
    // 本当の読み込み直しでは、ページの中の覚え（返事を待っている送信）も消える。
    resetOutboxInFlight()

    stubServer(base())
    renderApp('/w/3/c/7')

    const box = await findBox()
    await settle()
    expect(queryThin()).not.toBeInTheDocument()
    expect(box).toHaveValue('')
  })
})

// ---- 直さないと送れない断り ----

describe('直さないと送れない断り（F-11「直さないと送れない断り」）', () => {
  const REJECTIONS: [string, Handler, string][] = [
    [
      '422（fields.body）',
      () =>
        json(422, {
          code: 'validation',
          message: '入力を確かめてください',
          fields: { body: 'メッセージは 4,000 文字までにしてください' },
        }),
      'メッセージは 4,000 文字までにしてください',
    ],
    [
      '413（データが大きすぎる）',
      () => json(413, { code: 'bad_request', message: '入力が長すぎます' }),
      'メッセージのデータが大きすぎます。絵文字や記号を減らしてください',
    ],
    ['404 not_found（会話が見つからない）', () => json(404, { code: 'not_found', message: '見つかりません' }), NOT_FOUND_ALERT],
    [
      '409 client_key_mismatch（同じ合言葉で本文か会話が違う）',
      () => json(409, { code: 'client_key_mismatch', message: '合言葉が合いません' }),
      MISMATCH_ALERT,
    ],
    [
      '400 bad_request（サーバーが読めなかった）',
      () => json(400, { code: 'bad_request', message: '送られた内容に、読めない文字が入っています' }),
      '送れませんでした。送られた内容に、読めない文字が入っています',
    ],
  ]

  it.each(REJECTIONS)('%s → 薄いメッセージに残る。「入力欄に戻す」で戻すと、入力欄の下に理由が出る。直して送ると、別の合言葉', async (_name, rejection, reason) => {
    const user = userEvent.setup()
    // 「見つかりません」と断られたあとの一覧は読めない（読めて、まだ入っていると分かれば、この理由は消える。L-140）。
    let refused = false
    const world = base({ [POST]: sequence(rejection, sent(msg(1, 'なおした文'))), ...emptyAfter(0) })
    const post = world[POST]
    const workspace = world['GET /api/workspaces/3']
    world[POST] = (...args) => {
      refused = true
      return post(...args)
    }
    world['GET /api/workspaces/3'] = (...args) =>
      refused && reason === NOT_FOUND_ALERT ? json(500, { code: 'internal', message: 'x' }) : workspace(...args)
    const server = stubServer(world)
    renderApp('/w/3/c/7')

    const box = await typeAndSend(user, 'なおす前の文')
    await within(await findThin()).findByRole('button', { name: '入力欄に戻す' })
    expect(box).toHaveValue('')
    expect(screen.getByText(FAILED_NOTICE)).toBeInTheDocument()
    await putBack(user, 'なおす前の文')

    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expectBoxFree(box)
    expect(screen.queryByRole('button', { name: 'もう一度送る' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取り消す' })).not.toBeInTheDocument()
    expect(screen.queryByText(FAILED_NOTICE)).not.toBeInTheDocument()
    expect(sendButton()).toBeEnabled()

    // 直して送る。
    await user.clear(box)
    await user.type(box, 'なおした文')
    await user.click(sendButton())

    await expectDelivered(1)
    const [first, second] = posts(server)
    expect(second?.body).toBe('なおした文')
    expect(second?.client_key).toMatch(KEY_FORMAT)
    expect(second?.client_key).not.toBe(first?.client_key)
  })

  it('戻して、直さずにそのまま送っても、別の合言葉で送る（前の合言葉は捨てている）', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({
        [POST]: sequence(() => json(409, { code: 'client_key_mismatch', message: 'x' }), sent(msg(1, 'ずれた文'))),
        ...emptyAfter(0),
      }),
    )
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'ずれた文')
    await putBack(user, 'ずれた文')

    await user.click(sendButton())

    await expectDelivered(1)
    const [first, second] = posts(server)
    expect(second?.client_key).not.toBe(first?.client_key)
  })

  it('人が変わっていた（user_changed）ときは、薄いメッセージに理由つきで残り、もう一度送ることも、入力欄に戻すこともできる', async () => {
    const user = userEvent.setup()
    let meDown = false
    stubServer(
      base({
        'GET /api/me': (body, signal) => (meDown ? networkDown(body, signal) : loggedIn(body)),
        [POST]: () => {
          meDown = true
          return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
        },
      }),
    )
    renderApp('/w/3/c/7')

    const box = await typeAndSend(user, '2 人目に入った')

    expect(await screen.findByText(/別の人がログインしていたため、送れませんでした/)).toBeInTheDocument()
    expect(within(thin()).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(box).toHaveValue('')
    await putBack(user, '2 人目に入った')
  })
})

// ---- 壊れた文字 ----

describe('壊れた文字（F-11「できないとき（入力）」）', () => {
  it('壊れた文字（サロゲートの片方）が入った文は、送らず（POST は 0 回）、薄いメッセージにもならず、文は入力欄のまま。理由を出す', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')
    const box = await findBox()
    // 見えない・壊れた文字は、ソースに直接書かず、番号から作る。
    const broken = `あ${String.fromCharCode(0xd83d)}い`
    fireEvent.change(box, { target: { value: broken } })
    expect(box).toHaveValue(broken)

    await user.click(sendButton())

    expect(await screen.findByRole('alert')).toHaveTextContent('メッセージに、使えない文字が入っています')
    expect(server.count(POST)).toBe(0)
    expect(queryThin()).not.toBeInTheDocument()
    expect(box).toHaveValue(broken)
    expectBoxFree(box)
  })
})

// ---- 別の場所へ移って戻る ----

describe('送っている間に、別の会話へ移って戻る（F-11「薄いメッセージが残っている間に、会話を移った・読み込み直した」）', () => {
  it('返事を待っている間に戻ると、薄いメッセージが「送っています…」で出ている。そのあと返事が届くと、普通の表示になる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { state, handlers } = chat()
    const server = stubServer(base({ ...handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'いどうする')
    await findThin()

    await goRandom(user)
    await goGeneral(user)

    expect(within(await findThin()).getByText('いどうする')).toBeInTheDocument()
    expect(within(thin()).getByText(SENDING)).toBeInTheDocument()
    expectBoxFree(await findBox())

    const message = msg(1, 'いどうする')
    state.messages = [message]
    slow.resolve(json(201, { message }))

    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    await expectDelivered(1)
    expectBoxFree(await findBox())
    expect(server.count(POST)).toBe(1)
  })

  it('戻ったあとに失敗の返事（500）が届くと、「送れませんでした」の形になる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ ...chat().handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'しっぱいする')
    await findThin()
    await goRandom(user)
    await goGeneral(user)
    await findThin()

    slow.resolve(json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }))

    await waitFor(() => expect(within(thin()).getByRole('alert')).toHaveTextContent(FAILED))
    expect(within(thin()).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(screen.getByText(FAILED_NOTICE)).toBeInTheDocument()
  })

  it('戻ったあとに、直さないと送れない断り（422）が届くと、薄いメッセージの下に理由と「入力欄に戻す」が出る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ ...chat().handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'ながすぎる文')
    await findThin()
    await goRandom(user)
    await goGeneral(user)
    await findThin()

    slow.resolve(json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } }))

    expect(await within(thin()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
    expect(await findBox()).toHaveValue('')
    await putBack(user, 'ながすぎる文')
    expect(await screen.findByRole('alert')).toHaveTextContent('メッセージは 4,000 文字までにしてください')
  })

  it('別の会話にいる間に返事（成功）が届いても、戻ったときの画面に反映されている（薄いメッセージは出ず、届いたメッセージが 1 つ）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { state, handlers } = chat()
    stubServer(base({ ...handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'るすのまに届く')
    await findThin()
    await goRandom(user)

    const message = msg(1, 'るすのまに届く')
    state.messages = [message]
    slow.resolve(json(201, { message }))
    await settle()
    await goGeneral(user)

    await expectDelivered(1)
    expect(shownBodies()[0]).toContain('るすのまに届く')
    expect(queryThin()).not.toBeInTheDocument()
    expectBoxFree(await findBox())
  })

  it('別の会話にいる間に失敗の返事（500）が届いたら、戻ったときに「送れませんでした」の形で出る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ ...chat().handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'るすのまに失敗')
    await findThin()
    await goRandom(user)

    slow.resolve(json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }))
    await settle()
    await goGeneral(user)

    await waitFor(() => expect(within(thin()).getByRole('alert')).toHaveTextContent(FAILED))
    expect(within(thin()).getByText('るすのまに失敗')).toBeInTheDocument()
  })

  it('別の会話にいる間に直さないと送れない断り（422）が届いたら、文は、その会話の薄いメッセージとして残る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ ...chat().handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'るすのまに断られる')
    await findThin()
    await goRandom(user)

    slow.resolve(json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } }))
    await settle()
    // いまいる会話 8 の入力欄には、出ない。
    expect(await findBox()).toHaveValue('')
    await goGeneral(user)

    expect(await findBox()).toHaveValue('')
    await putBack(user, 'るすのまに断られる')
  })

  it('sessionStorage に書けないときも、送る → 別の会話へ移る → 戻る で、薄いメッセージが残っている。「書きかけを覚えておけません」の知らせも出る', async () => {
    const original = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (this === window.sessionStorage) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      original.call(this, key, value)
    })
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ ...chat().handlers, [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'おぼえられない')
    await findThin()
    expect(await screen.findByText(DRAFT_NOT_KEPT)).toBeInTheDocument()

    await goRandom(user)
    await goGeneral(user)

    expect(within(await findThin()).getByText('おぼえられない')).toBeInTheDocument()
    expect(within(thin()).getByText(SENDING)).toBeInTheDocument()
    expect(screen.getByText(DRAFT_NOT_KEPT)).toBeInTheDocument()
  })
})

// ---- 読み込み直し ----

describe('読み込み直したとき（F-11「薄いメッセージが残っている間に…読み込み直した」「自分のメッセージの合言葉」）', () => {
  it('送っている途中で画面を読み込み直すと、薄いメッセージが「送れませんでした」の形で出る。「もう一度送る」は、同じ合言葉・同じ本文で送る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const first = stubServer(base({ [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, '読み込み直す前に送った')
    await findThin()
    cleanup()
    // 本当の読み込み直しでは、ページの中の覚え（返事を待っている送信）も消える。
    resetOutboxInFlight()

    const second = stubServer(base({ [POST]: sent(msg(1, '読み込み直す前に送った')), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const li = await findThin()
    expect(within(li).getByText('読み込み直す前に送った')).toBeInTheDocument()
    await waitFor(() => expect(within(thin()).getByRole('alert')).toHaveTextContent(FAILED))
    expect(within(thin()).queryByText(SENDING)).not.toBeInTheDocument()
    expectBoxFree(await findBox())
    expect(second.count(POST)).toBe(0)

    await user.click(within(thin()).getByRole('button', { name: 'もう一度送る' }))

    await waitFor(() => expect(second.count(POST)).toBe(1))
    expect(posts(second)[0]?.client_key).toBe(posts(first)[0]?.client_key)
    expect(posts(second)[0]?.body).toBe('読み込み直す前に送った')
    await waitFor(() => expect(queryThin()).not.toBeInTheDocument())
    await expectDelivered(1)
  })

  it('最初の読み込みの一覧に、同じ合言葉の自分のメッセージがあれば、薄いメッセージは出ない（1 つだけ）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const first = stubServer(base({ [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    const box = await typeAndSend(user, '実は届いていた')
    await findThin()
    const key = posts(first)[0]?.client_key
    cleanup()
    // 本当の読み込み直しでは、ページの中の覚え（返事を待っている送信）も消える。
    resetOutboxInFlight()

    const second = stubServer(base({ [LIST]: page([msg(1, '実は届いていた', key)]), ...emptyAfter(1) }))
    renderApp('/w/3/c/7')

    await expectDelivered(1)
    await settle()
    expect(shownBodies()[0]).toContain('実は届いていた')
    expect(queryThin()).not.toBeInTheDocument()
    const newBox = await findBox()
    expectBoxFree(newBox)
    expect(newBox).toHaveValue('')
    expect(second.count(POST)).toBe(0)
    expect(box).not.toBe(newBox)
  })

  it('合言葉の付いていない一覧（同じ本文でも、別の人・別の送信のもの）では、薄いメッセージは消えない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, 'おなじ本文')
    await findThin()
    cleanup()
    // 本当の読み込み直しでは、ページの中の覚え（返事を待っている送信）も消える。
    resetOutboxInFlight()

    stubServer(base({ [LIST]: page([msg(1, 'おなじ本文')]) }))
    renderApp('/w/3/c/7')

    await expectDelivered(1)
    expect(await findThin()).toBeInTheDocument()
  })

  it('別の人でログインし直した画面には、前の人の薄いメッセージが出ない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler }))
    renderApp('/w/3/c/7')
    await typeAndSend(user, '太郎が送った文')
    await findThin()
    cleanup()
    // 本当の読み込み直しでは、ページの中の覚え（返事を待っている送信）も消える。
    resetOutboxInFlight()

    stubServer(base({ 'GET /api/me': () => json(200, { user: jiro }) }))
    renderApp('/w/3/c/7')

    const box = await findBox()
    await settle()
    expect(queryThin()).not.toBeInTheDocument()
    expect(screen.queryByText('太郎が送った文')).not.toBeInTheDocument()
    expect(box).toHaveValue('')
    expectBoxFree(box)
  })
})
