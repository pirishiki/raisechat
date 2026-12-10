import { StrictMode } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import App from './App.tsx'
import {
  currentLocation,
  json,
  notLoggedIn,
  pending,
  renderApp,
  stubServer,
  taro,
  type Handler,
} from './test/helpers.tsx'
import { LocationProbe } from './test/LocationProbe.tsx'

// 「かたまり 5：招待リンク」の、PR 前のレビューで見つかった穴をふさぐテスト（招待リンクを開く側）。
//   - 「そのまま参加する」の印が、別の人・古い印で効いてしまう
//   - 「読み込んでいます」のまま止まる
//   - 「届きません」と、理由を言い間違える

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
type Me = typeof taro

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const INVITE_PATH = `/invite/${TOKEN}`
const NEXT = encodeURIComponent(INVITE_PATH)
const GET_INVITE = `GET /api/invites/${TOKEN}`
const JOIN = `POST /api/invites/${TOKEN}/join`
// 「そのまま参加する」の印を置く場所（タブの中）。
const MARK_KEY = 'raisechat:invite-auto-join'

const ASK_JOIN = '『開発チーム』に参加しますか？'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const LOGGED_OUT = 'ログインが切れています。ログインし直してください。'

const team = { id: 3, name: '開発チーム' }
const generalChannel = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 }

const joinable: Handler = () => json(200, { workspace_name: '開発チーム', status: 'joinable' })
const memberOf: Handler = () => json(200, { workspace_name: '開発チーム', status: 'member', workspace_id: 3 })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const unauthenticated: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const joined: Handler = () => json(200, { workspace: team, general_conversation_id: 7, already_member: false })

const mainScreen = {
  'GET /api/workspaces': () => json(200, { workspaces: [team] }),
  'GET /api/workspaces/3': () => json(200, { workspace: team, conversations: [generalChannel], is_owner: false }),
}

function meOf(state: { me: Me | null }): Handler {
  return () => (state.me === null ? notLoggedIn(undefined) : json(200, { user: state.me }))
}

// 呼ばれるたびに、順番に別の返事をする偽物。最後の返事は、そのあとも繰り返す。
function inOrder(...handlers: Handler[]): Handler {
  let n = 0
  return (body, signal) => handlers[Math.min(n++, handlers.length - 1)](body, signal)
}

function putMark(userId: number, ageMs: number) {
  sessionStorage.setItem(MARK_KEY, JSON.stringify({ token: TOKEN, userId, at: Date.now() - ageMs }))
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

type User = ReturnType<typeof userEvent.setup>

async function fillSignupAndSubmit(user: User) {
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('表示名'), '山田 太郎')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: '登録する' }))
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

// ---- 「そのまま参加する」の印（Q-45） ----

describe('「そのまま参加する」の印が効くのは、そのリンクで、その人が、登録・ログインした直後だけ（Q-45）', () => {
  it('印が今の人のもので、置いたばかりなら、確かめなしで参加する', async () => {
    putMark(taro.id, 1_000)
    const server = stubServer({ 'GET /api/me': meOf({ me: taro }), [GET_INVITE]: joinable, [JOIN]: joined, ...mainScreen })
    renderApp(INVITE_PATH)

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count(JOIN)).toBe(1)
    // 印は、使ったら消す。
    expect(sessionStorage.getItem(MARK_KEY)).toBeNull()
  })

  it('印が別の人（太郎）のもので、今ログインしているのが次郎なら、参加させずに確かめる。太郎の印は消さない', async () => {
    putMark(taro.id, 1_000)
    const server = stubServer({ 'GET /api/me': meOf({ me: jiro }), [GET_INVITE]: joinable, [JOIN]: joined, ...mainScreen })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    expect(screen.getByText('鈴木 次郎')).toBeInTheDocument()
    await settle()
    expect(server.count(JOIN)).toBe(0)
    expect(sessionStorage.getItem(MARK_KEY)).not.toBeNull()
  })

  it.each([
    ['6 分前に置いた古い印', 6 * 60 * 1000],
    ['未来の時刻の印（PC の時計を戻した）', -60 * 1000],
  ])('%s では、参加させずに確かめる', async (_name, ageMs) => {
    putMark(taro.id, ageMs)
    const server = stubServer({ 'GET /api/me': meOf({ me: taro }), [GET_INVITE]: joinable, [JOIN]: joined, ...mainScreen })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    await settle()
    expect(server.count(JOIN)).toBe(0)
  })

  it('形の違う印（置いた時刻がない）では、参加させずに確かめる', async () => {
    sessionStorage.setItem(MARK_KEY, JSON.stringify({ token: TOKEN, userId: taro.id }))
    const server = stubServer({ 'GET /api/me': meOf({ me: taro }), [GET_INVITE]: joinable, [JOIN]: joined, ...mainScreen })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
    await settle()
    expect(server.count(JOIN)).toBe(0)
  })

  it('「誰の戻り先か」が別の人のもので、登録したあと招待の画面へ移らないときは、印を置かない', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: null }
    const server = stubServer({
      'GET /api/me': meOf(state),
      'POST /api/signup': () => {
        state.me = taro
        return json(201, { user: taro })
      },
      [GET_INVITE]: joinable,
      [JOIN]: joined,
    })
    // 戻り先は招待リンクだが、「次郎（2）の戻り先」という印が付いている。太郎が登録すると、最初の画面へ移る。
    renderApp(`/signup?next=${NEXT}&for=2`)

    await fillSignupAndSubmit(user)

    await waitFor(() => expect(currentLocation()).not.toContain('/signup'))
    await settle()
    expect(currentLocation()).not.toContain('/invite/')
    expect(sessionStorage.getItem(MARK_KEY)).toBeNull()
    expect(server.count(JOIN)).toBe(0)
  })

  it('React が画面の最初の計算を 2 回動かしても（開発中の動き）、登録した人は 1 回だけ、確かめなしで参加する', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: null }
    const server = stubServer({
      'GET /api/me': meOf(state),
      'POST /api/signup': () => {
        state.me = taro
        return json(201, { user: taro })
      },
      [GET_INVITE]: joinable,
      [JOIN]: joined,
      ...mainScreen,
    })
    render(
      <StrictMode>
        <MemoryRouter initialEntries={[INVITE_PATH]}>
          <App />
          <LocationProbe />
        </MemoryRouter>
      </StrictMode>,
    )
    await screen.findByRole('heading', { name: '新規登録' })

    await fillSignupAndSubmit(user)

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(currentLocation()).toBe('/w/3/c/7')
    expect(server.count(JOIN)).toBe(1)
    expect(screen.queryByText(ASK_JOIN)).not.toBeInTheDocument()
  })
})

// ---- 「読み込んでいます」のまま止まらない ----

describe('ログインしていないつもりの画面に、「もうメンバー」と返ってきたとき（S-03）', () => {
  it('ログインの確かめ直しが届かなくても、「読み込んでいます」のまま止まらず、「もう一度試す」でやり直せる', async () => {
    const user = userEvent.setup()
    const state: { me: Me | null } = { me: taro }
    stubServer({
      // 1 回目：開いたとき（ログインしていない）。2 回目：確かめ直し（届かない）。3 回目から：太郎。
      'GET /api/me': inOrder(notLoggedIn, networkDown, meOf(state)),
      [GET_INVITE]: memberOf,
      ...mainScreen,
    })
    renderApp(INVITE_PATH)

    const retry = await screen.findByRole('button', { name: 'もう一度試す' })
    expect(screen.queryByText('読み込んでいます…')).not.toBeInTheDocument()

    await user.click(retry)

    // やり直すと、今度は確かめ直しが届き、ログインしている人として、ワークスペースへ移る。
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
  })

  it('確かめ直したら「ログインしていない」だったとき（その間に切れた）は、通信のせいにしない', async () => {
    stubServer({ 'GET /api/me': notLoggedIn, [GET_INVITE]: memberOf })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(LOGGED_OUT)).toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'もう一度試す' })).toBeInTheDocument()
  })
})

// ---- 読めなかった理由と、読み直し ----

describe('招待リンクの確かめができなかったとき（C-07）', () => {
  it('ログインが切れていて 401 のときは、「届きません」ではなく「ログインが切れています」と出す', async () => {
    stubServer({
      // 開いたときはログインしている。そのあとの確かめ直しは届かない
      // （届けば、外側がログインしていない人の画面に作り直す。届かないときに、何と出すかを見る）。
      'GET /api/me': inOrder(() => json(200, { user: taro }), networkDown),
      [GET_INVITE]: unauthenticated,
    })
    renderApp(INVITE_PATH)

    expect(await screen.findByText(LOGGED_OUT)).toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
  })

  it('届かなかったあと、タブに戻ってきたら、「もう一度試す」を押さなくても確かめ直す', async () => {
    stubServer({
      'GET /api/me': meOf({ me: taro }),
      [GET_INVITE]: inOrder(networkDown, joinable),
    })
    renderApp(INVITE_PATH)
    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()

    window.dispatchEvent(new Event('focus'))

    expect(await screen.findByText(ASK_JOIN)).toBeInTheDocument()
  })
})

// ---- フォーカスと、ログアウトのあと ----

describe('「参加しますか？」の画面（S-03）', () => {
  it('参加の返事を待っている間、「参加する」はフォーカスを持ったまま（disabled にしない）。もう一度押しても送らない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({ 'GET /api/me': meOf({ me: taro }), [GET_INVITE]: joinable, [JOIN]: slow.handler, ...mainScreen })
    renderApp(INVITE_PATH)

    await user.click(await screen.findByRole('button', { name: '参加する' }))

    const sending = await screen.findByRole('button', { name: '参加しています…' })
    expect(sending).toHaveFocus()
    expect(sending).not.toBeDisabled()
    expect(sending).toHaveAttribute('aria-disabled', 'true')
    await user.click(sending)
    expect(server.count(JOIN)).toBe(1)

    await act(async () => {
      slow.resolve(json(200, { workspace: team, general_conversation_id: 7, already_member: false }))
    })
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
  })

  it('「ログアウト」を押すと、ログインしていない人と同じく、登録の画面へ移る（戻り先は、このリンク）', async () => {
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

    expect(await screen.findByRole('heading', { name: '新規登録' })).toBeInTheDocument()
    expect(currentLocation()).toBe(`/signup?next=${NEXT}`)
    expect(server.count(JOIN)).toBe(0)
  })
})
