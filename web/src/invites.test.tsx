import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  currentLocation,
  json,
  notLoggedIn,
  pending,
  renderApp,
  stubServer,
  taro,
  type Handler,
  returnToTab,
} from './test/helpers.tsx'

// 「かたまり 5：招待リンク」のうち、招待リンクを開く側の画面のテスト（F-24・F-31・S-01・S-02・S-03）。
// 設計書（機能定義書の「F-24・F-31 招待」と画面設計書の S-03）の約束だけを見て書いている。
// 実装の中身（クラス名・内部の関数）には頼らず、役割と名前で要素を探す。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
type Me = typeof taro

// リンクの文字は 43 文字（32 バイトを URL に使える文字にしたもの）。
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const INVITE_PATH = `/invite/${TOKEN}`
// 登録・ログインの画面に移るときの「戻り先」（next）。
const NEXT = encodeURIComponent(INVITE_PATH)
const GET_INVITE = `GET /api/invites/${TOKEN}`
const JOIN = `POST /api/invites/${TOKEN}/join`

const UNUSABLE = 'この招待リンクは使えません。オーナーに新しいリンクをもらってください。'
const ASK_JOIN = '『開発チーム』に参加しますか？'
const NOTICE_SIGNUP = '『開発チーム』に招待されています。登録すると、そのまま参加します。'
const NOTICE_LOGIN = '『開発チーム』に招待されています。ログインすると、そのまま参加します。'
const NOTICE_SIGNUP_NO_NAME = '招待リンクから来ています。登録すると、そのまま参加します。'
const NOTICE_LOGIN_NO_NAME = '招待リンクから来ています。ログインすると、そのまま参加します。'
const NEED_LOGIN = 'ログインが必要です。ログインすると、元の画面に戻ります。'
const JOIN_SEND_FAILED = '『開発チーム』に参加できませんでした。通信を確かめて、もう一度試してください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const USER_CHANGED_ALERT = 'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。'

const team = { id: 3, name: '開発チーム' }
const generalChannel = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 }

const joinable: Handler = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
const memberOf: Handler = () => json(200, { workspace_name: '開発チーム', status: 'member', workspace_id: 3 })
const unusable: Handler = () =>
  json(404, { code: 'invite_unusable', message: 'この招待リンクは使えません。オーナーに新しいリンクをもらってください' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const userChanged: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })

function joined(): Handler {
  return () => json(200, { workspace: team, general_conversation_id: 7, already_member: false })
}

// 参加したあとの移り先（メインの画面）が読むもの。
const mainScreen = {
  'GET /api/workspaces': () => json(200, { workspaces: [team] }),
  'GET /api/workspaces/3': () =>
    json(200, { workspace: team, conversations: [generalChannel], is_owner: false }),
}

// 「今ログインしている人」を、テストの途中で変えられる偽物の GET /api/me。
function meOf(state: { me: Me | null }): Handler {
  return () => (state.me === null ? notLoggedIn(undefined) : json(200, { user: state.me }))
}

type User = ReturnType<typeof userEvent.setup>

async function expectLocation(path: string) {
  await waitFor(() => expect(currentLocation()).toBe(path))
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

// 登録の画面で、3 つの入力を埋めて「登録する」を押す。
async function fillSignupAndSubmit(user: User) {
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('表示名'), '山田 太郎')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: '登録する' }))
}

async function fillLoginAndSubmit(user: User) {
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 場面 3：ログインなしで開く ----

describe('ログインなしで招待リンクを開く（S-03・S-01）', () => {
  it('使えるリンクなら、登録の画面に移り、招待の知らせを出す。移り先に for は付かない（場面 3）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: joinable })
    renderApp(INVITE_PATH)

    expect(await screen.findByRole('heading', { name: '新規登録' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe(`/signup?next=${NEXT}`))
    expect(screen.getByText(NOTICE_SIGNUP)).toBeInTheDocument()
  })

  it('登録の画面の「ログイン」のリンクは、戻り先を持ちこす（場面 3・5）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: joinable })
    renderApp(INVITE_PATH)

    await screen.findByRole('heading', { name: '新規登録' })
    expect(screen.getByRole('link', { name: 'ログイン' })).toHaveAttribute('href', `/login?next=${NEXT}`)
  })
})

// ---- 場面 4：そこから登録 ----

describe('招待リンクから登録した人（Q-45）', () => {
  it('登録したら、「参加しますか？」を出さず、join を 1 回だけ呼び、全員のチャンネルに移る（場面 4）', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: null }
    const slowJoin = pending()
    const server = stubServer({
      'GET /api/me': meOf(state),
      'POST /api/signup': () => {
        state.me = taro
        return json(201, { user: taro })
      },
      [GET_INVITE]: joinable,
      [JOIN]: slowJoin.handler,
      ...mainScreen,
    })
    renderApp(INVITE_PATH)
    await screen.findByRole('heading', { name: '新規登録' })

    await fillSignupAndSubmit(user)

    // join の返事を待っている間は「参加しています…」だけ。確かめも、ボタンも出ない。
    expect(await screen.findByText('参加しています…')).toBeInTheDocument()
    expect(screen.queryByText(ASK_JOIN)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参加する' })).not.toBeInTheDocument()

    slowJoin.resolve(json(200, { workspace: team, general_conversation_id: 7, already_member: false }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(server.count(JOIN)).toBe(1)
    // 登録したあとの呼び出しには、その人の番号を付ける（C-11）。
    expect(server.calls.find((c) => c.key === JOIN)?.headers['x-raisechat-user']).toBe('1')
  })
})

// ---- 場面 5：ログインに移っても知らせが出る ----

describe('登録の画面から「ログイン」に移った人', () => {
  it('ログインの画面でも招待の知らせが出る（ふだんの「ログインが必要です」の代わり）。ログインすると、そのまま参加する（場面 5）', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: null }
    const server = stubServer({
      'GET /api/me': meOf(state),
      'POST /api/login': () => {
        state.me = taro
        return json(200, { user: taro })
      },
      [GET_INVITE]: joinable,
      [JOIN]: joined(),
      ...mainScreen,
    })
    renderApp(INVITE_PATH)
    await screen.findByRole('heading', { name: '新規登録' })

    await user.click(screen.getByRole('link', { name: 'ログイン' }))

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe(`/login?next=${NEXT}`))
    expect(await screen.findByText(NOTICE_LOGIN)).toBeInTheDocument()
    expect(screen.queryByText(NEED_LOGIN)).not.toBeInTheDocument()
    // 「新規登録」へのリンクにも、戻り先を持ちこす。
    expect(screen.getByRole('link', { name: '新規登録' })).toHaveAttribute('href', `/signup?next=${NEXT}`)

    await fillLoginAndSubmit(user)

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(server.count(JOIN)).toBe(1)
  })
})

// ---- 登録・ログインの画面の上の知らせ（S-01・S-02）----

describe('登録・ログインの画面の上の知らせ（S-01・S-02）', () => {
  it('ワークスペースの名前を読めなかったときは、名前なしの文を出す（登録・ログイン）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: networkDown })
    renderApp(`/signup?next=${NEXT}`)
    expect(await screen.findByText(NOTICE_SIGNUP_NO_NAME)).toBeInTheDocument()
    cleanup()

    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: networkDown })
    renderApp(`/login?next=${NEXT}`)
    expect(await screen.findByText(NOTICE_LOGIN_NO_NAME)).toBeInTheDocument()
    expect(screen.queryByText(NEED_LOGIN)).not.toBeInTheDocument()
  })

  it('画面を開いたあとでリンクが使えなくなっていたときは、知らせを出さない。ログインの画面にふだんの文も出さない（登録・ログイン）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: unusable })
    renderApp(`/signup?next=${NEXT}`)
    await screen.findByRole('heading', { name: '新規登録' })
    await settle()
    expect(screen.queryByText(NOTICE_SIGNUP)).not.toBeInTheDocument()
    expect(screen.queryByText(NOTICE_SIGNUP_NO_NAME)).not.toBeInTheDocument()
    cleanup()

    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: unusable })
    renderApp(`/login?next=${NEXT}`)
    await screen.findByRole('heading', { name: 'ログイン' })
    await settle()
    expect(screen.queryByText(NOTICE_LOGIN)).not.toBeInTheDocument()
    expect(screen.queryByText(NOTICE_LOGIN_NO_NAME)).not.toBeInTheDocument()
  })

  it('招待と関係のない戻り先のときは、招待の知らせを出さず、招待リンクの確かめも呼ばない', async () => {
    const server = stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/signup?next=%2Fw%2F3%2Fc%2F7')

    await screen.findByRole('heading', { name: '新規登録' })
    await settle()
    expect(screen.queryByText(/招待/)).not.toBeInTheDocument()
    expect(server.calls.filter((c) => c.key.startsWith('GET /api/invites/'))).toHaveLength(0)
  })
})

// ---- 場面 6・7：ログインしている人 ----

describe('ログインしている人が招待リンクを開く（S-03）', () => {
  it('まだメンバーでなければ「参加しますか？」を出し、押すまで join を呼ばない。誰としてログインしているかと「ログアウト」も出す（場面 6）', async () => {
    stubServer({ 'GET /api/me': () => json(200, { user: taro }), [GET_INVITE]: joinable })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    expect(screen.getByText(/@taro/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe(INVITE_PATH))
  })

  it('「参加する」を押すと join を呼び、全員のチャンネルに移る。人の番号を付けて送る（場面 6）', async () => {
    const user = userEvent.setup()
    const server = stubServer({
      'GET /api/me': () => json(200, { user: taro }),
      [GET_INVITE]: joinable,
      [JOIN]: joined(),
      ...mainScreen,
    })
    renderApp(INVITE_PATH)

    expect(server.count(JOIN)).toBe(0)
    await user.click(await screen.findByRole('button', { name: '参加する' }))

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(server.count(JOIN)).toBe(1)
    expect(server.calls.find((c) => c.key === JOIN)?.headers['x-raisechat-user']).toBe('1')
  })

  it('もうメンバーなら、join を呼ばずに、そのワークスペースに移る。「参加しますか？」は出さない（場面 7）', async () => {
    const server = stubServer({
      'GET /api/me': () => json(200, { user: taro }),
      [GET_INVITE]: memberOf,
      ...mainScreen,
    })
    renderApp(INVITE_PATH)

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3(\/c\/7)?$/))
    expect(server.count(JOIN)).toBe(0)
    expect(screen.queryByText(ASK_JOIN)).not.toBeInTheDocument()
  })

  it('「ログアウト」を押すとログアウトして、登録の画面に移る（別の人として参加したいとき）', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: taro }
    const server = stubServer({
      'GET /api/me': meOf(state),
      [GET_INVITE]: joinable,
      'POST /api/logout': () => {
        state.me = null
        return new Response(null, { status: 204 })
      },
    })
    renderApp(INVITE_PATH)

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    await waitFor(() => expect(server.count('POST /api/logout')).toBe(1))
    // ログインしていない人が招待リンクを開いたときと同じ行き先（登録の画面）。
    expect(await screen.findByRole('heading', { name: '新規登録' })).toBeInTheDocument()
    expect(server.count(JOIN)).toBe(0)
  })
})

// ---- 場面 12：使えないリンク ----

describe('使えないリンク（S-03）', () => {
  it('ログインしていない人には、登録の画面に移さずに文を出す。「ログイン」のリンクを出す（場面 12）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: unusable })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '最初の画面へ' })).not.toBeInTheDocument()
    await settle()
    await waitFor(() => expect(currentLocation()).toBe(INVITE_PATH))
    expect(screen.queryByRole('heading', { name: '新規登録' })).not.toBeInTheDocument()
  })

  it('ログインしている人にも文を出す。「最初の画面へ」のリンクを出し、「参加する」は出さない（場面 12）', async () => {
    const server = stubServer({ 'GET /api/me': () => json(200, { user: taro }), [GET_INVITE]: unusable })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'ログイン' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参加する' })).not.toBeInTheDocument()
    expect(server.count(JOIN)).toBe(0)
  })
})

// ---- 場面 16：2 回押し ----

describe('「参加する」の 2 回押し（C-04）', () => {
  it('続けて 2 回押しても、POST は 1 回だけ（場面 16）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({
      'GET /api/me': () => json(200, { user: taro }),
      [GET_INVITE]: joinable,
      [JOIN]: slow.handler,
      ...mainScreen,
    })
    renderApp(INVITE_PATH)

    await user.dblClick(await screen.findByRole('button', { name: '参加する' }))
    expect(server.count(JOIN)).toBe(1)

    slow.resolve(json(200, { workspace: team, general_conversation_id: 7, already_member: false }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count(JOIN)).toBe(1)
  })
})

// ---- 場面 21・22：開いたままの画面が古くなっていた ----

describe('開いたままの画面が古くなっていたとき（C-05）', () => {
  it('「参加しますか？」を開いている間にリンクが使えなくなったら、「参加する」で使えない文を出す（場面 21）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': () => json(200, { user: taro }),
      [GET_INVITE]: joinable,
      [JOIN]: unusable,
    })
    renderApp(INVITE_PATH)

    await user.click(await screen.findByRole('button', { name: '参加する' }))

    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '参加する' })).not.toBeInTheDocument()
  })

  it('登録の画面を開いたあとでリンクが無効になっても、登録はでき、そのあと使えない文と「最初の画面へ」を出す（場面 22）', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: null }
    let valid = true
    const server = stubServer({
      'GET /api/me': meOf(state),
      'POST /api/signup': () => {
        state.me = taro
        return json(201, { user: taro })
      },
      [GET_INVITE]: (body, signal) => (valid ? joinable(body, signal) : unusable(body, signal)),
      [JOIN]: (body, signal) => (valid ? joined()(body, signal) : unusable(body, signal)),
      ...mainScreen,
    })
    renderApp(INVITE_PATH)
    await screen.findByRole('heading', { name: '新規登録' })
    expect(screen.getByText(NOTICE_SIGNUP)).toBeInTheDocument()

    // 登録の画面を開いている間に、オーナーがリンクを無効にした。
    valid = false
    await fillSignupAndSubmit(user)

    expect(await screen.findByText(UNUSABLE)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toBeInTheDocument()
    // 登録は済んでいる。
    expect(server.count('POST /api/signup')).toBe(1)
    expect(screen.queryByRole('heading', { name: '# general' })).not.toBeInTheDocument()
  })
})

// ---- 場面 24・25：別の人がログインしていた（C-11）----

describe('ほかのタブで別の人がログインしていたとき（C-11）', () => {
  it('「参加する」を押すと、参加させない。新しい人の名前で画面を作り直し、勝手に送り直さない（場面 25）', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: taro }
    const server = stubServer({
      'GET /api/me': meOf(state),
      [GET_INVITE]: joinable,
      [JOIN]: userChanged,
    })
    renderApp(INVITE_PATH)
    await screen.findByText(ASK_JOIN)

    // ほかのタブで、次郎がログインした。この画面は、まだ太郎のまま。
    state.me = jiro
    await user.click(screen.getByRole('button', { name: '参加する' }))

    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByText('山田 太郎')).not.toBeInTheDocument()
    expect(server.count(JOIN)).toBe(1)
    // 太郎の番号を付けて送った（サーバーは、これを見て断った）。
    expect(server.calls.find((c) => c.key === JOIN)?.headers['x-raisechat-user']).toBe('1')
  })

  it('断られたあと、誰がログインしているかを確かめられなかったときは、設計書の文を出し、もう一度押せる（場面 25）', async () => {
    const user = userEvent.setup()
    let meCalls = 0
    stubServer({
      'GET /api/me': (body, signal) => (++meCalls === 1 ? json(200, { user: taro }) : networkDown(body, signal)),
      [GET_INVITE]: joinable,
      [JOIN]: userChanged,
    })
    renderApp(INVITE_PATH)

    await user.click(await screen.findByRole('button', { name: '参加する' }))

    expect(await screen.findByText(`『開発チーム』に参加できませんでした。${USER_CHANGED_ALERT}`)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()
  })
})

// ---- 場面 26：自分では送信していないログイン ----

describe('招待から登録の画面に移ったあと、自分では送信せずにログインした状態になったとき（Q-45）', () => {
  it('自動では join せず、「参加しますか？」と確かめる（場面 26）', async () => {
    const state: { me: Me | null } = { me: null }
    const server = stubServer({ 'GET /api/me': meOf(state), [GET_INVITE]: joinable, [JOIN]: joined(), ...mainScreen })
    renderApp(INVITE_PATH)
    await screen.findByRole('heading', { name: '新規登録' })

    // ほかのタブでログインした。このタブは、登録の画面を出したまま。タブに戻る（focus）と確かめ直す。
    state.me = taro
    await returnToTab()

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()
    await settle()
    expect(server.count(JOIN)).toBe(0)
    expect(screen.queryByText('参加しています…')).not.toBeInTheDocument()
  })
})

// ---- 場面 27・29：届かない ----

describe('通信が届かないとき（C-07）', () => {
  it('「参加する」が届かなかったら、「送れませんでした…」を出し、もう一度押せる（場面 27）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer({
      'GET /api/me': () => json(200, { user: taro }),
      [GET_INVITE]: joinable,
      [JOIN]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : joined()(body, signal)),
      ...mainScreen,
    })
    renderApp(INVITE_PATH)

    await user.click(await screen.findByRole('button', { name: '参加する' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(JOIN_SEND_FAILED)
    expect(screen.getByRole('button', { name: '参加する' })).toBeEnabled()
    await waitFor(() => expect(currentLocation()).toBe(INVITE_PATH))

    await user.click(screen.getByRole('button', { name: '参加する' }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count(JOIN)).toBe(2)
  })

  it.each([
    ['ログインしている', { me: taro as Me | null }],
    ['ログインしていない', { me: null as Me | null }],
  ])('招待リンクの確かめが届かなかったとき（%s人）、「サーバーに届きません…」と「もう一度試す」を出す。使えない文は出さない（場面 29）', async (_label, state) => {
    const user = userEvent.setup()
    let fail = true
    stubServer({
      'GET /api/me': meOf(state),
      [GET_INVITE]: (body, signal) => (fail ? networkDown(body, signal) : joinable(body, signal)),
    })
    renderApp(INVITE_PATH)

    expect(await screen.findByRole('alert')).toHaveTextContent(UNREACHABLE)
    expect(screen.queryByText(UNUSABLE)).not.toBeInTheDocument()
    await settle()
    await waitFor(() => expect(currentLocation()).toBe(INVITE_PATH))

    fail = false
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    // 読み直せたので、ふつうの流れに進む（ログインしている人は確かめ、していない人は登録の画面へ）。
    if (state.me !== null) {
      expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    } else {
      expect(await screen.findByRole('heading', { name: '新規登録' })).toBeInTheDocument()
      await expectLocation(`/signup?next=${NEXT}`)
    }
  })
})
