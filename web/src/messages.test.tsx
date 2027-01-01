import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { freezeWhen, freezing } from './test/frozenOpen.ts'
import {
  currentLocation,
  json,
  loggedIn,
  notLoggedIn,
  pending,
  renderApp,
  stubServer,
  type Handler,
  type Handlers,
  returnToTab,
} from './test/helpers.tsx'

// 「かたまり 3：メッセージを送る」の画面のテスト（F-11・C-04・C-05・C-07・C-10・C-11・S-05）。
// 画面の約束だけを見て書いている。サーバーの返事の形も約束どおり。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const taroUser = { id: 1, display_name: '山田 太郎' }
const jiroUser = { id: 2, display_name: '鈴木 次郎' }

const LIST = 'GET /api/workspaces/3/conversations/7/messages'
const LIST_8 = 'GET /api/workspaces/3/conversations/8/messages'
const POST = 'POST /api/workspaces/3/conversations/7/messages'
const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/

// 送れなかったときの形（かたまり 4 で変更）：薄いメッセージに「送れませんでした」と「もう一度送る」「取り消す」。
// 入力欄の下の「通信を確かめて、もう一度送ってください。」は、もうない。
const FAILED = '送れませんでした'
// 薄いメッセージの名前。送っている間と、送れなかったあとで、名前が変わる。
const THIN_NAME = /^(送信中のメッセージ|送れなかったメッセージ)$/
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const OLDER_FAILED = /^#\S+ の古いメッセージを読み込めませんでした。/
const EMPTY_TEXT = 'まだメッセージがありません。最初のメッセージを送りましょう'
const NOT_FOUND_ALERT = 'この会話は見つかりません。送れませんでした。'
const MISMATCH_ALERT = '送れませんでした。もう一度送ってください。'
const LOGIN_EXPIRED = 'ログインが切れていたため、送れませんでした。ログインし直して、もう一度送ってください。'
const USER_CHANGED_ALERT = '別の人がログインしていたため、送れませんでした。画面が切り替わらないときは、読み込み直してください。'
const DRAFT_NOT_KEPT =
  'このブラウザでは、書きかけを覚えておけません。送信のあと、返事が来ないうちに画面を読み込み直して送り直すと、同じメッセージが 2 つできることがあります。'

type Conversation = {
  id: number
  kind: string
  name: string
  is_private: boolean
  is_general: boolean
  joined: boolean
  member_count: number
}

function conv(id: number, name: string, isGeneral: boolean): Conversation {
  return { id, kind: 'channel', name, is_private: false, is_general: isGeneral, joined: true, member_count: 1 }
}

const team = { id: 3, name: '開発チーム' }
const conversations = [conv(7, 'general', true), conv(8, 'random', false)]

const notFound: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const userChanged: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })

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
}

// 2026年12月9日 10:00（手元の時計）から minutes 分あとの時刻。
const BASE_TIME = new Date(2026, 11, 9, 10, 0).getTime()
function at(minutes: number): string {
  return new Date(BASE_TIME + minutes * 60_000).toISOString()
}

// 番号 seq のメッセージ。本文は「本文（seq）」、時刻は 10:00 の seq 分あと、書いた人は太郎。
function msg(seq: number, opts: { body?: string; user?: { id: number; display_name: string }; time?: string } = {}): ApiMessage {
  return {
    id: seq,
    seq,
    user: opts.user ?? taroUser,
    body: opts.body ?? `本文${seq}`,
    created_at: opts.time ?? at(seq),
  }
}

function seqRange(from: number, to: number): ApiMessage[] {
  const out: ApiMessage[] = []
  for (let seq = from; seq <= to; seq++) {
    out.push(msg(seq))
  }
  return out
}

// メッセージの読み込みの返事。
function page(messages: ApiMessage[], opts: { hasOlder?: boolean; hasNewer?: boolean } = {}): Handler {
  return () => json(200, { messages, has_older: opts.hasOlder ?? false, has_newer: opts.hasNewer ?? false })
}

// 送れたときの返事。
function sent(message: ApiMessage, status = 201): Handler {
  return () => json(status, { message })
}

const afterKey = (seq: number) => `${LIST}?after=${seq}`
const beforeKey = (seq: number) => `${LIST}?before=${seq}`

// 「?after=（番号）」を、何件もない、と答えるサーバーの返事（送ったあとの取り直しの受け皿）。
function emptyAfter(...seqs: number[]): Handlers {
  return Object.fromEntries(seqs.map((seq) => [afterKey(seq), page([])]))
}

// どのテストでも要る前提の呼び出し。extra で、そのテストに要るものを足す・差し替える。
function base(extra: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [LIST]: page([]),
    [LIST_8]: page([]),
    ...extra,
  }
}

type User = ReturnType<typeof userEvent.setup>
type Server = ReturnType<typeof stubServer>

async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

function sendButton() {
  return screen.getByRole('button', { name: '送信' })
}

// 入力欄に文を打つ（送らない）。
async function typeText(user: User, text: string) {
  const box = await findBox()
  await user.type(box, text)
  return box
}

// 入力欄に文を打ち、「送信」ボタンを押す。
async function typeAndClick(user: User, text: string) {
  const box = await typeText(user, text)
  await user.click(sendButton())
  return box
}

// 断られた文を、「入力欄に戻す」で戻す（L-204）。
async function putBack(user: User, text: string) {
  await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
  const box = await findBox()
  expect(box).toHaveValue(text)
  expect(screen.queryByRole('listitem', { name: THIN_NAME })).not.toBeInTheDocument()
  return box
}

function posts(server: Server): { body: string; client_key: string }[] {
  return server.calls.filter((c) => c.key === POST).map((c) => c.body as { body: string; client_key: string })
}

function sentKeys(server: Server): string[] {
  return posts(server).map((p) => p.client_key)
}

// 一覧の最後の「薄いメッセージ」（送っている間・送れなかったときに出る）。
async function findThinMessage() {
  return screen.findByRole('listitem', { name: THIN_NAME })
}

// 薄いメッセージが「送れませんでした」の形になるのを待つ。
async function findFailedThin() {
  const thin = await findThinMessage()
  await waitFor(() => expect(within(thin).getAllByRole('alert')[0]).toHaveTextContent(FAILED))
  return thin
}

function messageList() {
  return screen.getByRole('list', { name: 'メッセージの一覧' })
}

// 一覧の中の、メッセージ 1 つ分の行（時刻を含むもの）。日付の線は、含まれない。
function rows(): HTMLElement[] {
  return within(messageList())
    .getAllByRole('listitem')
    .filter((li) => li.querySelector('time') !== null)
}

// 行に出ている「本文（番号）」の番号を、上から順に。
function seqsShown(): number[] {
  return rows().map((li) => Number(/本文(\d+)/.exec(li.textContent ?? '')?.[1]))
}

async function expectSeqs(expected: number[]) {
  await waitFor(() => expect(seqsShown()).toEqual(expected))
}

function hasName(li: HTMLElement, name: string): boolean {
  return within(li).queryByText(name) !== null
}

// 画面の幅が狭い（768px より小さい）ことにする。
function stubNarrowScreen() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.split(', ').includes('(max-width: 767px)'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
}

// タブに戻ってきたことにする。
function showTab() {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 1・4・8 開く・並び・表示 ----

describe('メッセージの画面を開く（F-11・S-05）', () => {
  it('入力欄と「送信」ボタンが出る（場面 1）', async () => {
    stubServer(base())
    renderApp('/w/3/c/7')

    expect(await findBox()).toBeInTheDocument()
    expect(sendButton()).toBeInTheDocument()
  })

  it('1 件もないときは、「まだメッセージがありません。最初のメッセージを送りましょう」を出す（場面 1）', async () => {
    stubServer(base({ [LIST]: page([]) }))
    renderApp('/w/3/c/7')

    expect(await screen.findByText(EMPTY_TEXT)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })).not.toBeInTheDocument()
  })

  it('メッセージがあるときは、0 件の文を出さない', async () => {
    stubServer(base({ [LIST]: page([msg(1)]) }))
    renderApp('/w/3/c/7')

    await expectSeqs([1])
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument()
  })

  it('メッセージの枠は、キーボードだけで移れて（Tab）、名前が付いている（矢印キーでスクロールして読める）', async () => {
    // 自分のメッセージには「編集」「削除」が付き、Tab の止まり場所が増える（かたまり 7）。
    // ここでは枠そのものを見たいので、ほかの人のメッセージにする。
    // ほかの人のメッセージにも「スレッドで返信」は付く（会話に入っている人。かたまり 8）。止まり場所は、それ 1 つ。
    const user = userEvent.setup()
    stubServer(base({ [LIST]: page([msg(1, { user: jiroUser })]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1])

    const region = screen.getByRole('region', { name: '会話のメッセージ' })
    expect(region).toHaveAttribute('tabindex', '0')
    expect(region).toContainElement(messageList())

    // 入力欄から Shift+Tab で戻ると、メッセージの「本文をコピー」（A-11）→「スレッドで返信」→「リアクションを付ける」（かたまり 10）→
    // 表示名のボタン（押すと札が出る。かたまり 11）→ メッセージの枠の順に移る。
    const box = await findBox()
    box.focus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: '本文をコピー' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'スレッドで返信' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'リアクションを付ける' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(region).toHaveFocus()
  })

  it('「さらに古いメッセージを読み込む」があるときは、Tab で、枠 → そのボタン → 表示名 → メッセージの「リアクションを付ける」→「スレッドで返信」→「本文をコピー」→ 入力欄の順に移る', async () => {
    const user = userEvent.setup()
    stubServer(base({ [LIST]: page([msg(1, { user: jiroUser })], { hasOlder: true }) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1])

    const region = screen.getByRole('region', { name: '会話のメッセージ' })
    region.focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' })).toHaveFocus()
    // メッセージの表示名のボタン（押すと札が出る。かたまり 11）。
    await user.tab()
    expect(screen.getByRole('button', { name: '鈴木 次郎さんの札を開く' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'リアクションを付ける' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'スレッドで返信' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: '本文をコピー' })).toHaveFocus()
    await user.tab()
    expect(await findBox()).toHaveFocus()
  })

  // 読み進めるものがないときは、何もできない Tab の止まり場所を作らない。
  it.each<[string, Handler, string]>([
    ['0 件', page([]), EMPTY_TEXT],
    ['読み込めなかった', () => json(500, { code: 'internal', message: 'x' }), UNREACHABLE],
    ['見つかりません', notFound, 'この会話は見つかりません。'],
  ])('%s のときは、メッセージの枠に Tab で止まらず、枠としての名前も付けない', async (_name, list, text) => {
    stubServer(base({ [LIST]: list }))
    renderApp('/w/3/c/7')

    await screen.findByText(text)
    expect(screen.queryByRole('region', { name: '会話のメッセージ' })).not.toBeInTheDocument()
    // -1 は、Tab で止まらないが、フォーカスは置ける印（枠にいる間に中身がなくなっても、フォーカスが落ちない。L-170）。
    // 「見つかりません」の文は、枠の外（すぐ上）に出る。一覧を見て 1 回読み直すと作り直されるので、今出ているものを待つ（L-194）。
    await waitFor(() => {
      expect(screen.getByText(text)).toBeInTheDocument()
      expect(document.querySelector('.ws-messages')).toHaveAttribute('tabindex', '-1')
    })
  })

  it('古いものが上、新しいものが下に並ぶ（場面 4）', async () => {
    stubServer(base({ [LIST]: page([msg(1), msg(2), msg(3)]) }))
    renderApp('/w/3/c/7')

    await expectSeqs([1, 2, 3])
  })

  it('1 件に、表示名・時刻（「10:05」の形・dateTime は元の ISO）・本文が出る（場面 4）', async () => {
    const created = at(5)
    stubServer(base({ [LIST]: page([msg(1, { body: '最初の文', time: created })]) }))
    renderApp('/w/3/c/7')

    await waitFor(() => expect(rows()).toHaveLength(1))
    const row = rows()[0] as HTMLElement
    expect(within(row).getByText('山田 太郎')).toBeInTheDocument()
    expect(within(row).getByText('最初の文')).toBeInTheDocument()
    const time = row.querySelector('time') as HTMLTimeElement
    expect(time.textContent).toBe('10:05')
    expect(time.getAttribute('datetime')).toBe(created)
  })

  it('本文の HTML は、タグとして動かさず、文字のまま出す（C-10・場面 8）', async () => {
    stubServer(base({ [LIST]: page([msg(1, { body: '<b>太字</b>' })]) }))
    renderApp('/w/3/c/7')

    expect(await screen.findByText('<b>太字</b>')).toBeInTheDocument()
    expect(messageList().querySelector('b')).toBeNull()
  })

  it('本文の改行は、そのまま出す（場面 8）', async () => {
    stubServer(base({ [LIST]: page([msg(1, { body: '一行目\n二行目' })]) }))
    renderApp('/w/3/c/7')

    await waitFor(() => expect(rows()).toHaveLength(1))
    const row = rows()[0] as HTMLElement
    // 改行の文字のまま出す作りでも、<br> に直す作りでも、2 行に見えること。
    const keepsNewline = (row.textContent ?? '').includes('一行目\n二行目')
    const hasBreak = row.querySelector('br') !== null
    expect(keepsNewline || hasBreak).toBe(true)
    expect(row.textContent).toContain('一行目')
    expect(row.textContent).toContain('二行目')
  })
})

describe('まとめ表示と日付の線（場面 6）', () => {
  it('同じ人の 5 分以内（ちょうど 5 分も含む）は名前を省き、5 分をこえるか人が違えば出す。日付が変わるところに線を入れる', async () => {
    const nextDay = new Date(2026, 11, 10, 0, 1).toISOString()
    stubServer(
      base({
        [LIST]: page([
          msg(1, { time: at(0) }),
          msg(2, { time: at(5) }),
          msg(3, { time: at(11) }),
          msg(4, { time: at(12), user: jiroUser }),
          msg(5, { time: at(13) }),
          msg(6, { time: nextDay }),
        ]),
      }),
    )
    renderApp('/w/3/c/7')

    await expectSeqs([1, 2, 3, 4, 5, 6])
    const shown = rows()
    expect(shown.map((li) => hasName(li, '山田 太郎') || hasName(li, '鈴木 次郎'))).toEqual([true, false, true, true, true, true])
    expect(hasName(shown[3] as HTMLElement, '鈴木 次郎')).toBe(true)
    expect(screen.getAllByRole('separator').map((s) => s.textContent)).toEqual(['2026年12月9日（水）', '2026年12月10日（木）'])
  })

  it('同じ日だけなら、日付の線は 1 本', async () => {
    stubServer(base({ [LIST]: page([msg(1), msg(2), msg(3)]) }))
    renderApp('/w/3/c/7')

    await expectSeqs([1, 2, 3])
    expect(screen.getAllByRole('separator')).toHaveLength(1)
  })
})

// ---- 2・3・9 送る ----

describe('送る（F-11）', () => {
  it('打って Enter で送ると、本文のまま・合言葉つきで POST し、一番下に出て、入力欄は空になる（場面 2）', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({
        [LIST]: page([msg(1), msg(2)]),
        [POST]: sent(msg(3, { body: '本文3 こんにちは' })),
        ...emptyAfter(2),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])

    const box = await typeText(user, 'こんにちは{Enter}')

    await expectSeqs([1, 2, 3])
    expect(posts(server)).toHaveLength(1)
    expect(posts(server)[0]?.body).toBe('こんにちは')
    expect(posts(server)[0]?.client_key).toMatch(KEY_FORMAT)
    expect(box).toHaveValue('')
  })

  it('「送信」ボタンでも送れる。前後の空白や改行は、入れたまま送る（直すのはサーバー）（場面 2）', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    await typeAndClick(user, '  あ  ')

    await expectSeqs([1])
    expect(posts(server)[0]?.body).toBe('  あ  ')
  })

  it('送れたあとは、書きかけが消える。画面を作り直しても、入力欄は空（Q-30）', async () => {
    const user = userEvent.setup()
    stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0), [afterKey(1)]: page([msg(1)]) }))
    renderApp('/w/3/c/7')
    await typeAndClick(user, 'ひとつ')
    await expectSeqs([1])

    cleanup()
    stubServer(base({ [LIST]: page([msg(1)]) }))
    renderApp('/w/3/c/7')

    expect(await findBox()).toHaveValue('')
  })

  it('Shift+Enter は送らず、改行になる（場面 3）', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await typeText(user, 'あ{Shift>}{Enter}{/Shift}い')

    expect(box).toHaveValue('あ\nい')
    expect(server.count(POST)).toBe(0)
  })

  it('日本語の変換中の Enter では送らない。変換が終われば、Enter で送れる（場面 3）', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await typeText(user, 'へんかんちゅう')
    fireEvent.keyDown(box, { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true })
    expect(server.count(POST)).toBe(0)

    await user.type(box, '{Enter}')
    await waitFor(() => expect(server.count(POST)).toBe(1))
  })

  it('狭い画面（768px より小さい）では、Enter は改行になり、送らない。「送信」ボタンで送る（場面 3）', async () => {
    stubNarrowScreen()
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await typeText(user, 'あ{Enter}い')
    expect(box).toHaveValue('あ\nい')
    expect(server.count(POST)).toBe(0)

    await user.click(sendButton())
    await waitFor(() => expect(server.count(POST)).toBe(1))
  })

  it('広い画面（768px 以上）と答える matchMedia でも、Enter で送る（場面 3）', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }))
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    await typeText(user, 'あ{Enter}')

    await waitFor(() => expect(server.count(POST)).toBe(1))
  })

  it('空・空白だけのときは、「送信」を押せず、Enter でも何も起きない（場面 9）', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await findBox()
    expect(sendButton()).toBeDisabled()

    await user.type(box, '   {Enter}')
    expect(sendButton()).toBeDisabled()
    await user.type(box, '{Shift>}{Enter}{/Shift}　')
    expect(sendButton()).toBeDisabled()

    expect(server.count(POST)).toBe(0)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 文字を足せば、押せるようになる。
    await user.type(box, 'あ')
    expect(sendButton()).toBeEnabled()
  })

  // かたまり 4 で変わった：送っている間、ボタンの名前は「送信」のまま（disabled）。「送っています…」は薄いメッセージに出る。
  // 入力欄に文は残らず、空になる（送った文は薄いメッセージに移る）。くわしい形は messages.outbox.test.tsx。
  it('送っている間は、入力欄が空になり、続きを書ける（空の間は「送信」を押せない。名前は変わらない）。薄いメッセージに「送っています…」が出る。送れたら元に戻る（Q-29・Q-38）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    const box = await typeAndClick(user, 'ゆっくり')

    const thin = await findThinMessage()
    expect(within(thin).getByText('ゆっくり')).toBeInTheDocument()
    expect(within(thin).getByRole('status')).toHaveTextContent('送っています…')
    expect(box).not.toHaveAttribute('readonly')
    expect(box).toHaveValue('')
    expect(sendButton()).toBeDisabled()
    expect(screen.queryByRole('button', { name: '送っています…' })).not.toBeInTheDocument()

    slow.resolve(json(201, { message: msg(1) }))

    await expectSeqs([1])
    expect(box).not.toHaveAttribute('readonly')
    expect(box).toHaveValue('')
    expect(screen.queryByRole('listitem', { name: THIN_NAME })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '送信' })).toBeInTheDocument()
  })
})

// ---- 5 古い分 ----

describe('古い分を読む（F-11）', () => {
  it('has_older が true の間だけ「さらに古いメッセージを読み込む」を出す。押すと、一番古い番号より前を聞き、上に足す。一番古いところまで出たら、ボタンを消す（場面 5）', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({
        [LIST]: page(seqRange(11, 15), { hasOlder: true }),
        [beforeKey(11)]: page(seqRange(6, 10)),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([11, 12, 13, 14, 15])

    await user.click(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' }))

    await expectSeqs([6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    expect(server.count(beforeKey(11))).toBe(1)
    expect(screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })).not.toBeInTheDocument()
  })

  it('has_older が false のときは、ボタンを出さず、読みにいかない（場面 5）', async () => {
    const server = stubServer(base({ [LIST]: page(seqRange(1, 3)) }))
    renderApp('/w/3/c/7')

    await expectSeqs([1, 2, 3])
    expect(screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })).not.toBeInTheDocument()
    expect(server.calls.filter((c) => c.key.includes('?before='))).toHaveLength(0)
  })

  it('さらに古い分がまだあるときは、読んだあともボタンが残り、続けて読める（場面 5）', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({
        [LIST]: page(seqRange(21, 22), { hasOlder: true }),
        [beforeKey(21)]: page(seqRange(11, 20), { hasOlder: true }),
        [beforeKey(11)]: page(seqRange(1, 10)),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([21, 22])

    await user.click(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' }))
    await expectSeqs([...seqRange(11, 22).map((m) => m.seq)])
    await user.click(await screen.findByRole('button', { name: 'さらに古いメッセージを読み込む' }))

    await expectSeqs([...seqRange(1, 22).map((m) => m.seq)])
    expect(server.count(beforeKey(11))).toBe(1)
    expect(screen.queryByRole('button', { name: 'さらに古いメッセージを読み込む' })).not.toBeInTheDocument()
  })

  it('読み込み中の 2 回押しでも、呼び出しは 1 回。読み込み中はボタンが押せない（場面 5）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [LIST]: page(seqRange(11, 12), { hasOlder: true }), [beforeKey(11)]: slow.handler }))
    renderApp('/w/3/c/7')
    await expectSeqs([11, 12])

    const button = screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' })
    await user.dblClick(button)

    // 読み込み中は、aria-disabled で「押せない」と伝える（disabled にすると、押した人のフォーカスが外れる）。
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
    expect(server.count(beforeKey(11))).toBe(1)

    slow.resolve(json(200, { messages: seqRange(9, 10), has_older: false, has_newer: false }))
    await expectSeqs([9, 10, 11, 12])
    expect(server.count(beforeKey(11))).toBe(1)
  })

  it('読み込んだ分に、既に出ているメッセージがまじっていても、二重に出ない（場面 5）', async () => {
    const user = userEvent.setup()
    stubServer(base({ [LIST]: page(seqRange(11, 13), { hasOlder: true }), [beforeKey(11)]: page(seqRange(9, 11)) }))
    renderApp('/w/3/c/7')
    await expectSeqs([11, 12, 13])

    await user.click(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' }))

    await expectSeqs([9, 10, 11, 12, 13])
    expect(screen.getAllByText('本文11')).toHaveLength(1)
  })
})

// ---- 7 書きかけ ----

describe('書きかけ（F-11・Q-30）', () => {
  it('ほかの会話に移って戻っても、書きかけが残る。ほかの会話の入力欄には出ない（場面 7）', async () => {
    const user = userEvent.setup()
    stubServer(base())
    renderApp('/w/3/c/7')
    await typeText(user, '書きかけの文')

    await user.click(await screen.findByRole('link', { name: /random/ }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    expect(await findBox()).toHaveValue('')

    await user.click(await screen.findByRole('link', { name: /general/ }))
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(await findBox()).toHaveValue('書きかけの文')
  })

  it('画面を作り直しても（同じタブ・同じ人）、書きかけが残る。送ってはいない（場面 7）', async () => {
    const user = userEvent.setup()
    stubServer(base())
    renderApp('/w/3/c/7')
    await typeText(user, '作り直しても残る')
    cleanup()

    const server = stubServer(base())
    renderApp('/w/3/c/7')

    expect(await findBox()).toHaveValue('作り直しても残る')
    expect(server.count(POST)).toBe(0)
  })

  it('別の会話の書きかけは、会話ごとに別々に覚える（場面 7）', async () => {
    const user = userEvent.setup()
    stubServer(base())
    renderApp('/w/3/c/7')
    await typeText(user, 'ななばん')
    cleanup()

    stubServer(base())
    renderApp('/w/3/c/8')
    expect(await findBox()).toHaveValue('')
    await typeText(user, 'はちばん')
    cleanup()

    stubServer(base())
    renderApp('/w/3/c/7')
    expect(await findBox()).toHaveValue('ななばん')
  })

  it('別の人がログインしたときは、前の人の書きかけは出ない（場面 19）', async () => {
    const user = userEvent.setup()
    stubServer(base())
    renderApp('/w/3/c/7')
    await typeText(user, '太郎の書きかけ')
    cleanup()

    stubServer(base({ 'GET /api/me': () => json(200, { user: jiro }) }))
    renderApp('/w/3/c/7')

    expect(await findBox()).toHaveValue('')
    expect(screen.queryByDisplayValue('太郎の書きかけ')).not.toBeInTheDocument()
  })

  it('書きかけを覚えられない（sessionStorage に書けない）ときは、「覚えておけません」の知らせを出す（Q-30）', async () => {
    const user = userEvent.setup()
    stubServer(base())
    const original = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (this === window.sessionStorage) {
        throw new DOMException('いっぱい', 'QuotaExceededError')
      }
      original.call(this, key, value)
    })
    renderApp('/w/3/c/7')

    await typeText(user, 'あ')

    // 会話の列には空の status（K10 の読み上げの場所）もあるので、この文の入った status を探す。
    await waitFor(() => expect(screen.getAllByRole('status').some((e) => e.textContent?.includes(DRAFT_NOT_KEPT))).toBe(true))
  })

  it('覚えられるときは、その知らせを出さない', async () => {
    const user = userEvent.setup()
    stubServer(base())
    renderApp('/w/3/c/7')

    await typeText(user, 'あ')

    expect(screen.queryByText(DRAFT_NOT_KEPT)).not.toBeInTheDocument()
  })
})

// ---- 10・11 断られたとき ----

describe('サーバーに断られたとき（F-11）', () => {
  it('422 のときは、薄いメッセージの下に理由を出し、文は残る。入力欄に戻せる（場面 10）', async () => {
    const user = userEvent.setup()
    stubServer(
      base({
        [POST]: () =>
          json(422, {
            code: 'validation',
            message: '入力を確かめてください',
            fields: { body: 'メッセージは 4,000 文字までにしてください' },
          }),
      }),
    )
    renderApp('/w/3/c/7')

    await typeAndClick(user, 'ながすぎる文')

    expect(await within(await findFailedThin()).findByText('メッセージは 4,000 文字までにしてください')).toBeInTheDocument()
    await putBack(user, 'ながすぎる文')
    expect(await screen.findByRole('alert')).toHaveTextContent('メッセージは 4,000 文字までにしてください')
    expect(sendButton()).toBeEnabled()
    expect(screen.queryByText(EMPTY_TEXT)).toBeInTheDocument()
  })

  it('入力欄は、エラーが出ている間だけ、エラーの文を説明として指す（ない要素を指さない）', async () => {
    const user = userEvent.setup()
    stubServer(
      base({
        [POST]: () =>
          json(422, {
            code: 'validation',
            message: '入力を確かめてください',
            fields: { body: 'メッセージは 4,000 文字までにしてください' },
          }),
      }),
    )
    renderApp('/w/3/c/7')

    // エラーがないうちは、指す先（id）の要素がまだないので、何も指さない。
    expect(await findBox()).not.toHaveAttribute('aria-describedby')

    await typeAndClick(user, 'ながすぎる文')
    const box = await putBack(user, 'ながすぎる文')
    const alert = await screen.findByRole('alert')

    expect(box).toHaveAttribute('aria-describedby', alert.id)
    expect(box).toHaveAccessibleDescription('メッセージは 4,000 文字までにしてください')

    // 文を書き換えてエラーが消えたら、また何も指さない。
    await user.type(box, 'a')
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(box).not.toHaveAttribute('aria-describedby')
  })

  it('404 のときは、「この会話は見つかりません。送れませんでした。」を出し、文は残る（場面 11）', async () => {
    const user = userEvent.setup()
    // 断られたあとの一覧は読めない（読めて、まだ入っていると分かれば、この理由は消える。L-140）。
    let refused = false
    const workspace = () => (refused ? json(500, { code: 'internal', message: 'x' }) : json(200, { workspace: team, conversations }))
    const refuse: Handlers[string] = (...args) => {
      refused = true
      return notFound(...args)
    }
    stubServer(base({ [POST]: refuse, 'GET /api/workspaces/3': workspace }))
    renderApp('/w/3/c/7')

    await typeAndClick(user, '消えた会話への文')
    await putBack(user, '消えた会話への文')
    expect(await screen.findByRole('alert')).toHaveTextContent(NOT_FOUND_ALERT)
    expect(screen.queryByRole('alert')).not.toHaveTextContent('通信を確かめて')
  })
})

// ---- 13・14 2 回押しと合言葉 ----

describe('2 回押しと、合言葉（C-04）', () => {
  it('Enter を続けて 2 回押しても、POST は 1 回だけ（場面 13）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    await typeText(user, 'ひとつだけ{Enter}{Enter}')
    expect(server.count(POST)).toBe(1)

    slow.resolve(json(201, { message: msg(1) }))
    await expectSeqs([1])
    expect(server.count(POST)).toBe(1)
  })

  it('ボタンを 2 回押しても、POST は 1 回だけ（場面 13）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [POST]: slow.handler, ...emptyAfter(0) }))
    renderApp('/w/3/c/7')
    await typeText(user, 'ひとつだけ')

    await user.dblClick(sendButton())

    expect(server.count(POST)).toBe(1)
    slow.resolve(json(201, { message: msg(1) }))
    await expectSeqs([1])
    expect(server.count(POST)).toBe(1)
  })

  // かたまり 4 で変わった：届かなかったあと、送れなかった文は薄いメッセージに残り、「もう一度送る」で同じ合言葉で送り直す。
  it('届かなかったあと、「もう一度送る」を押すと、同じ合言葉・同じ本文で送る（場面 13）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer(
      base({ [POST]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : json(200, { message: msg(1) })), ...emptyAfter(0) }),
    )
    renderApp('/w/3/c/7')
    await typeAndClick(user, 'もういちど')
    const thin = await findFailedThin()

    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await expectSeqs([1])
    const keys = sentKeys(server)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(KEY_FORMAT)
    expect(keys[1]).toBe(keys[0])
    expect(posts(server)[1]?.body).toBe('もういちど')
  })

  it('届かなかったあと、画面を作り直しても、薄いメッセージは「送れませんでした」の形で残り、「もう一度送る」は同じ合言葉で送る（場面 13）', async () => {
    const user = userEvent.setup()
    const first = stubServer(base({ [POST]: networkDown }))
    renderApp('/w/3/c/7')
    await typeAndClick(user, '作り直しても同じ')
    await findFailedThin()
    cleanup()

    const second = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')
    const box = await findBox()
    // 文は入力欄ではなく、薄いメッセージに残っている。
    expect(box).toHaveValue('')
    const thin = await findFailedThin()
    expect(within(thin).getByText('作り直しても同じ')).toBeInTheDocument()
    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await expectSeqs([1])
    const firstKeys = sentKeys(first)
    const secondKeys = sentKeys(second)
    expect(firstKeys).toHaveLength(1)
    expect(secondKeys).toHaveLength(1)
    expect(secondKeys[0]).toBe(firstKeys[0])
  })

  // 「届かなかったあと、入力欄の文を書き換えて送ると、違う合言葉」は、送った文を入力欄に残さなくなったので意味がなくなった。
  // 同じ場面は、messages.outbox.test.tsx の「取り消す」（次に送る文は別の合言葉）と「直さないと送れない断り」で確かめる。

  it('同じ合言葉で本文が違うと断られたら（409 client_key_mismatch）、「送れませんでした。もう一度送ってください。」を出し、文は残る。戻して送ると違う合言葉（場面 14）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer(
      base({
        [POST]: () =>
          ++attempt === 1
            ? json(409, { code: 'client_key_mismatch', message: '合言葉が合いません' })
            : json(201, { message: msg(1) }),
        ...emptyAfter(0),
      }),
    )
    renderApp('/w/3/c/7')

    await typeAndClick(user, 'ずれた文')
    await putBack(user, 'ずれた文')
    expect(await screen.findByRole('alert')).toHaveTextContent(MISMATCH_ALERT)

    await user.click(sendButton())

    await expectSeqs([1])
    const keys = sentKeys(server)
    expect(keys).toHaveLength(2)
    expect(keys[1]).not.toBe(keys[0])
    expect(keys[1]).toMatch(KEY_FORMAT)
  })
})

// ---- 17・18 取り直し ----

describe('新しい分の取り直し（F-11「取り直しで抜けを作らない」）', () => {
  it('送信の返事が seq 10、手元が seq 7 まで → 「?after=7」を聞き、8・9 も出て、7・8・9・10 の順。「?after=10」は聞かない（場面 17）', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      base({
        [LIST]: page([msg(6), msg(7)]),
        [POST]: sent(msg(10)),
        [afterKey(7)]: page([msg(8), msg(9), msg(10)]),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([6, 7])

    await typeText(user, 'ほかのタブの発言を挟む{Enter}')

    await expectSeqs([6, 7, 8, 9, 10])
    expect(server.count(afterKey(7))).toBe(1)
    expect(server.count(afterKey(10))).toBe(0)
    expect(screen.getAllByText('本文10')).toHaveLength(1)
  })

  it('0 件から始めて送ったときは、「?after=0」を聞く（場面 2）', async () => {
    const user = userEvent.setup()
    const server = stubServer(base({ [POST]: sent(msg(1)), ...emptyAfter(0) }))
    renderApp('/w/3/c/7')

    await typeText(user, '最初{Enter}')

    await expectSeqs([1])
    await waitFor(() => expect(server.count(afterKey(0))).toBe(1))
  })

  it('タブに戻ったとき（window の focus）、「?after=」を聞き、新しい分が出る（場面 18）', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: page([msg(3)]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])

    await returnToTab()

    await expectSeqs([1, 2, 3])
    expect(server.count(afterKey(2))).toBe(1)
  })

  it('タブに戻ったとき（visibilitychange で visible）も、「?after=」を聞く（場面 18）', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1), msg(2)]), [afterKey(2)]: page([msg(3)]) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])

    showTab()

    await expectSeqs([1, 2, 3])
    expect(server.count(afterKey(2))).toBe(1)
  })

  it('取り直しが失敗しても、出ている分は消えず、エラーも出ない。次の機会に、同じところからもう一度聞く（場面 18）', async () => {
    let fail = true
    const server = stubServer(
      base({
        [LIST]: page([msg(1), msg(2)]),
        [afterKey(2)]: (body, signal) => (fail ? networkDown(body, signal) : json(200, { messages: [msg(3)], has_older: false, has_newer: false })),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([1, 2])

    await returnToTab()
    await waitFor(() => expect(server.count(afterKey(2))).toBe(1))

    expect(seqsShown()).toEqual([1, 2])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()

    fail = false
    await returnToTab()

    await expectSeqs([1, 2, 3])
    expect(server.count(afterKey(2))).toBe(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('新しい分が 0 件のときは、何も変わらない', async () => {
    const server = stubServer(base({ [LIST]: page([msg(1)]), ...emptyAfter(1) }))
    renderApp('/w/3/c/7')
    await expectSeqs([1])

    await returnToTab()
    await waitFor(() => expect(server.count(afterKey(1))).toBe(1))

    expect(seqsShown()).toEqual([1])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

// ---- 19・20 人が変わった・ログインが切れた ----

describe('ログインが切れたとき・人が変わったとき（C-01・C-11）', () => {
  it('送信が 409 user_changed で、誰がログインしているかを確かめられなかったときは、理由を出し、文は残る（場面 19）', async () => {
    const user = userEvent.setup()
    let meDown = false
    const server = stubServer(
      base({
        'GET /api/me': (body, signal) => (meDown ? networkDown(body, signal) : loggedIn(body)),
        [POST]: (body, signal) => {
          meDown = true
          return userChanged(body, signal)
        },
      }),
    )
    renderApp('/w/3/c/7')

    await typeAndClick(user, '2 人目に入った')

    expect(await screen.findByText(USER_CHANGED_ALERT)).toBeInTheDocument()
    // 薄いメッセージに残る。もう一度送ることも、入力欄に戻すこともできる。
    expect(within(await findFailedThin()).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    await putBack(user, '2 人目に入った')
    expect(server.count(POST)).toBe(1)
  })

  it('送信が 409 user_changed で、別の人（次郎）に変わっていたときは、次郎の画面に作り直され、太郎の文は出ない。太郎に戻ると、薄いメッセージが残っている（場面 19）', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' = 'taro'
    const server = stubServer(
      base({
        'GET /api/me': () => json(200, { user: who === 'taro' ? { id: 1, login_id: 'taro', display_name: '山田 太郎' } : jiro }),
        [POST]: (body, signal) => {
          who = 'jiro'
          return userChanged(body, signal)
        },
      }),
    )
    renderApp('/w/3/c/7')

    await typeAndClick(user, '太郎の秘密の文')

    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('太郎の秘密の文')).not.toBeInTheDocument()
    expect(screen.queryByText('太郎の秘密の文')).not.toBeInTheDocument()
    expect(await findBox()).toHaveValue('')
    // 勝手に送り直さない。
    expect(server.count(POST)).toBe(1)

    cleanup()
    who = 'taro'
    renderApp('/w/3/c/7')
    await putBack(user, '太郎の秘密の文')
  })

  it('送信が 401 のときは、送らずに、「ログインが切れています…」を出すか、ログインの画面に移る。同じ人がログインし直すと、薄いメッセージが残っている（場面 20）', async () => {
    const user = userEvent.setup()
    let online = true
    const server = stubServer(
      base({
        'GET /api/me': (body) => (online ? loggedIn(body) : notLoggedIn(body)),
        [POST]: () => {
          online = false
          return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
        },
        'POST /api/login': () => {
          online = true
          return json(200, { user: { id: 1, login_id: 'taro', display_name: '山田 太郎' } })
        },
      }),
    )
    renderApp('/w/3/c/7')
    await typeAndClick(user, '切れる前に書いた文')

    // どちらかが出る（出る形は、実装が決める）。
    await waitFor(() => {
      const onLoginScreen = screen.queryByRole('heading', { name: 'ログイン' }) !== null
      const showsExpired = screen.queryByText(LOGIN_EXPIRED) !== null
      expect(onLoginScreen || showsExpired).toBe(true)
    })
    expect(server.count(POST)).toBe(1)

    if (screen.queryByRole('heading', { name: 'ログイン' }) !== null) {
      await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
      await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
      await user.click(screen.getByRole('button', { name: 'ログイン' }))
    } else {
      // 画面にとどまる形のときは、ログインし直したあとの画面を作り直す。
      cleanup()
      online = true
      renderApp('/w/3/c/7')
    }

    await putBack(user, '切れる前に書いた文')
  })
})

// ---- 21 通信 ----

describe('届かなかったとき（C-07）', () => {
  // かたまり 4 で変わった：入力欄の下の赤い文ではなく、薄いメッセージに「送れませんでした」と「もう一度送る」「取り消す」。
  // 送れなかった文は、入力欄に戻さず、薄いメッセージに残す。入力欄には次の文を書ける（L-204）。
  const FAILED_NOTICE = '送れなかったメッセージがあります。片づけると、次のメッセージを送れます。'

  it('fetch が投げるときは、薄いメッセージに「送れませんでした」と「もう一度送る」「取り消す」を出す。入力欄には次の文を書ける。もう一度送れる（場面 21）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer(
      base({ [POST]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : json(201, { message: msg(1) })), ...emptyAfter(0) }),
    )
    renderApp('/w/3/c/7')

    const box = await typeAndClick(user, '届かない文')

    const thin = await findFailedThin()
    expect(within(thin).getByText('届かない文')).toBeInTheDocument()
    expect(within(thin).getByRole('button', { name: '取り消す' })).toBeInTheDocument()
    expect(box).toHaveValue('')
    expect(box).not.toHaveAttribute('readonly')
    expect(sendButton()).toBeDisabled()
    expect(screen.getByText(FAILED_NOTICE)).toBeInTheDocument()
    // 昔の「通信を確かめて、もう一度送ってください。」は、出さない。
    expect(screen.queryByText(/通信を確かめて、もう一度送ってください/)).not.toBeInTheDocument()

    await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))

    await expectSeqs([1])
    expect(server.count(POST)).toBe(2)
    expect(box).toHaveValue('')
    expect(box).not.toHaveAttribute('readonly')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(FAILED_NOTICE)).not.toBeInTheDocument()
  })

  it('サーバーの中の失敗（500）のときも、送れなかったものとして、薄いメッセージに文を残す（場面 21）', async () => {
    const user = userEvent.setup()
    stubServer(base({ [POST]: () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }) }))
    renderApp('/w/3/c/7')

    const box = await typeAndClick(user, '中の失敗')

    const thin = await findFailedThin()
    expect(within(thin).getByText('中の失敗')).toBeInTheDocument()
    expect(within(thin).getByRole('button', { name: 'もう一度送る' })).toBeInTheDocument()
    expect(box).not.toHaveAttribute('readonly')
  })

  it('20 秒返事が来ないときも、同じ形を出し、もう一度送れる（場面 21）', async () => {
    // 実際の時間でも進みながら、こちらからも時計を進められるようにする。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      let attempt = 0
      const server = stubServer(
        // 1 回目を送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
        // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
        base({ [POST]: (body, signal) => (++attempt === 1 ? freezing(hangUntilAbort)(body, signal) : json(201, { message: msg(1) })), ...emptyAfter(0) }),
      )
      renderApp('/w/3/c/7')

      let box: HTMLElement | undefined
      let waiting: HTMLElement | undefined
      const clock = await freezeWhen(async () => {
        box = await typeAndClick(user, '返事がない文')
        waiting = await findThinMessage()
      })
      expect(within(waiting!).getByText('送っています…')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
      })
      expect(within(waiting!).getByText('送っています…')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      // 20 秒ちょうどで、もう「送っています…」ではない（時計を戻す前に見る）。
      expect(screen.queryByText('送っています…')).toBeNull()
      clock.resume()

      const thin = await findFailedThin()
      expect(within(thin).getByText('返事がない文')).toBeInTheDocument()
      expect(box).not.toHaveAttribute('readonly')

      await user.click(within(thin).getByRole('button', { name: 'もう一度送る' }))
      await expectSeqs([1])
      const keys = sentKeys(server)
      expect(keys).toHaveLength(2)
      expect(keys[1]).toBe(keys[0])
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---- 22・23 読み込みの失敗 ----

describe('読み込めなかったとき（F-11）', () => {
  it('開いたときの読み込みが失敗したら、「サーバーに届きません…」と「もう一度試す」を出す。0 件の文は出さない。押すと読める（場面 22）', async () => {
    const user = userEvent.setup()
    let fail = true
    const server = stubServer(base({ [LIST]: (body, signal) => (fail ? networkDown(body, signal) : json(200, { messages: [msg(1)], has_older: false, has_newer: false })) }))
    renderApp('/w/3/c/7')

    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument()

    fail = false
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    await expectSeqs([1])
    expect(server.count(LIST)).toBe(2)
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
  })

  it('サーバーの中の失敗（500）でも、0 件の文は出さず、「もう一度試す」を出す（場面 22）', async () => {
    stubServer(base({ [LIST]: () => json(500, { code: 'internal', message: 'x' }) }))
    renderApp('/w/3/c/7')

    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument()
  })

  it('古い分の読み込みが失敗したら、「古いメッセージを読み込めませんでした。」と「もう一度試す」を出す。出ている分は残る。やり直しても二重に出ない（場面 23）', async () => {
    const user = userEvent.setup()
    let fail = true
    const server = stubServer(
      base({
        [LIST]: page(seqRange(11, 15), { hasOlder: true }),
        [beforeKey(11)]: (body, signal) => (fail ? networkDown(body, signal) : json(200, { messages: seqRange(6, 10), has_older: false, has_newer: false })),
      }),
    )
    renderApp('/w/3/c/7')
    await expectSeqs([11, 12, 13, 14, 15])

    await user.click(screen.getByRole('button', { name: 'さらに古いメッセージを読み込む' }))

    expect(await screen.findByText(OLDER_FAILED)).toBeInTheDocument()
    expect(seqsShown()).toEqual([11, 12, 13, 14, 15])

    fail = false
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    await expectSeqs([6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    expect(server.count(beforeKey(11))).toBe(2)
    expect(screen.queryByText(OLDER_FAILED)).not.toBeInTheDocument()
    expect(screen.getAllByText('本文11')).toHaveLength(1)
  })
})
