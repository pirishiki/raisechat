import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOutboxInFlight } from './messages/outbox.ts'
import {
  currentLocation,
  json,
  notLoggedIn,
  pending,
  renderApp,
  simulateLogoutInOtherTab,
  simulateLogoutWhileAway,
  stubServer,
  taro,
  type Handler,
} from './test/helpers.tsx'
import { setupJumpSuite } from './test/jumpWorld.tsx'
import { addMeetings, cards, makeSearchWorld, openSearch, topLink, waitCards } from './test/searchWorld.tsx'

// 「ログアウトで、ブラウザに覚えたものを消す」決まりのテスト（F-02「ログアウトで、ブラウザに覚えたものを消す（Q-67）」
// 「ログアウトのあとに届いた返事」「自分で押していないとき」「送れていないメッセージがあるとき（Q-68）」
// 「同じブラウザのほかのタブ（Q-69・Q-70）」、F-11「ログインが切れていた・人が変わっていた」、S-05 の「ログアウトの確かめ」）。
// 設計書と画面の約束だけを見て書いている。作りは見ていない。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
type Person = typeof taro

const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, joined: true, member_count: 1 },
]

const POST = 'POST /api/workspaces/3/conversations/7/messages'
const THIN_NAME = /^(送信中のメッセージ|送れなかったメッセージ)$/
const CONFIRM_TEXT = '送れていないメッセージがあります。ログアウトすると消えます。'

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const unauthenticated: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const validation422: Handler = () =>
  json(422, { code: 'validation', message: 'x', fields: { body: 'メッセージは 4,000 文字までにしてください' } })
const loggedOut204: Handler = () => new Response(null, { status: 204 })

type User = ReturnType<typeof userEvent.setup>

// 本物のサーバーのように「いまログインしている人」を覚えているにせもの。
// ログインを送ると、その ID の人になる。ログアウト（204）を送ると、ログインしていない人になる。
// messages：general のメッセージの一覧の読み込みの答え（決めないときは、helpers.tsx の決まりで「0 件」）。
function makeServer(opts: { me?: Person | null; workspaces?: unknown[]; logout?: Handler; post?: Handler; messages?: Handler } = {}) {
  const state = {
    me: opts.me === undefined ? (taro as Person | null) : opts.me,
    logout: opts.logout,
    post: opts.post ?? networkDown,
  }
  const people: Record<string, Person> = { taro, jiro }
  const server = stubServer({
    'GET /api/me': () => (state.me === null ? notLoggedIn(undefined) : json(200, { user: state.me })),
    'POST /api/login': (body) => {
      const person = people[(body as { login_id: string }).login_id]
      if (person === undefined) {
        return json(401, { code: 'invalid_credentials', message: 'x' })
      }
      state.me = person
      return json(200, { user: person })
    },
    'POST /api/logout': (body, signal) => {
      if (state.logout !== undefined) {
        return state.logout(body, signal)
      }
      state.me = null
      return loggedOut204(body, signal)
    },
    'GET /api/workspaces': () => json(200, { workspaces: opts.workspaces ?? [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [POST]: (body, signal) => state.post(body, signal),
    ...(opts.messages === undefined ? {} : { 'GET /api/workspaces/3/conversations/7/messages': opts.messages }),
  })
  return { state, server }
}

async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

async function typeText(user: User, text: string) {
  const box = await findBox()
  await user.type(box, text)
  return box
}

function thin() {
  return screen.getByRole('listitem', { name: THIN_NAME })
}

function queryThin() {
  return screen.queryByRole('listitem', { name: THIN_NAME })
}

async function settle(ms = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function goTo(user: User, name: 'general' | 'random') {
  await user.click(await screen.findByRole('link', { name: new RegExp(name) }))
  await screen.findByRole('heading', { name: `# ${name}` })
  await findBox()
}

// general で文を送り、送れなかった薄いメッセージを作る（入力欄には、薄いメッセージがある間も次の文を書ける。L-204）。
async function makeFailedThin(user: User, text: string) {
  await typeText(user, text)
  await user.click(screen.getByRole('button', { name: '送信' }))
  await waitFor(() => expect(within(thin()).getByRole('alert')).toBeInTheDocument())
}

async function clickLogout(user: User) {
  await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
}

async function expectLoginScreen() {
  expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
}

// ログインの画面で、ID とパスワードを入れてログインする。
async function loginAs(user: User, loginId: string) {
  await user.type(await screen.findByLabelText('ユーザー ID'), loginId)
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
}

// 「ログアウト」を押して（確かめが出たら「ログアウトする」も押して）、ログインの画面まで進む。
async function logoutNormally(user: User) {
  await clickLogout(user)
  const confirm = screen.queryByRole('button', { name: 'ログアウトする' })
  if (confirm !== null) {
    await user.click(confirm)
  }
  await expectLoginScreen()
}

// 同じタブの読み込み直し（画面を消して、もう一度出す。ページの中の覚えも消える）。
function reload(path: string) {
  cleanup()
  resetOutboxInFlight()
  renderApp(path)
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

// ---- 場面 1：ふつうの書きかけだけ ----

describe('書きかけだけのときのログアウト（Q-67・Q-68）', () => {
  it('場面 1：書きかけだけなら、確かめずにログアウトでき、同じ人でログインし直して同じ会話を開くと、入力欄は空', async () => {
    const user = userEvent.setup()
    makeServer()
    renderApp('/w/3/c/7')
    await typeText(user, 'かきかけの文')

    await clickLogout(user)

    // 確かめは出ず、そのままログインの画面に移る。
    await expectLoginScreen()
    expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument()

    await loginAs(user, 'taro')
    expect(await findBox()).toHaveValue('')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
  })
})

// ---- 場面 2・3：送れなかったメッセージがあるとき ----

describe('送れなかったメッセージがあるときのログアウト（Q-68）', () => {
  it('場面 2：確かめが出て、フォーカスが確かめの文にある', async () => {
    const user = userEvent.setup()
    const { server } = makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '届かない文')

    await clickLogout(user)

    const text = await screen.findByText(CONFIRM_TEXT)
    expect(text).toBeInTheDocument()
    expect(text).toHaveFocus()
    expect(screen.getByRole('button', { name: 'ログアウトする' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'キャンセル' })).toBeInTheDocument()
    // 確かめている間は、まだログアウトを送らない。
    expect(server.count('POST /api/logout')).toBe(0)
  })

  it('場面 2：「キャンセル」で枠が消え、ログアウトは送らず、フォーカスは「ログアウト」に戻る。薄いメッセージも残る', async () => {
    const user = userEvent.setup()
    const { server } = makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '届かない文')
    await clickLogout(user)
    await screen.findByText(CONFIRM_TEXT)

    await user.click(screen.getByRole('button', { name: 'キャンセル' }))

    expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'ログアウトする' })).not.toBeInTheDocument()
    expect(server.count('POST /api/logout')).toBe(0)
    expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus()
    expect(within(thin()).getByText('届かない文')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
  })

  it('場面 2：Esc でも、「キャンセル」と同じ（枠が消え、ログアウトは送らず、フォーカスは「ログアウト」）', async () => {
    const user = userEvent.setup()
    const { server } = makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '届かない文')
    await clickLogout(user)
    await screen.findByText(CONFIRM_TEXT)

    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument())
    expect(server.count('POST /api/logout')).toBe(0)
    expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus()
    expect(within(thin()).getByText('届かない文')).toBeInTheDocument()
  })

  it('場面 3：「ログアウトする」でログアウトし、ログインし直すと、薄いメッセージも書きかけも残っていない', async () => {
    const user = userEvent.setup()
    const { server } = makeServer()
    renderApp('/w/3/c/7')
    // general で送れなかった薄いメッセージを作り、別の会話（random）に書きかけを置く。
    await makeFailedThin(user, '消える薄い文')
    await goTo(user, 'random')
    await typeText(user, 'randomの書きかけ')

    await clickLogout(user)
    await screen.findByText(CONFIRM_TEXT)
    await user.click(screen.getByRole('button', { name: 'ログアウトする' }))
    await expectLoginScreen()
    expect(server.count('POST /api/logout')).toBe(1)

    await loginAs(user, 'taro')
    // ログインしたあとの行き先（最後に開いていた会話）は消さない。書きかけだけが空。
    expect(await findBox()).toHaveValue('')
    await goTo(user, 'random')
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
    await goTo(user, 'general')
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).not.toHaveAttribute('readonly')
    await settle()
    expect(queryThin()).not.toBeInTheDocument()
    expect(screen.queryByText('消える薄い文')).not.toBeInTheDocument()
  })
})

// ---- 場面 4：送っている最中 ----

describe('送っている最中のログアウト（Q-67・Q-68「ログアウトのあとに届いた返事」）', () => {
  it('場面 4：送っている最中にも確かめが出る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    makeServer({ post: slow.handler })
    renderApp('/w/3/c/7')
    await typeText(user, '送っている最中の文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: THIN_NAME })

    await clickLogout(user)

    expect(await screen.findByText(CONFIRM_TEXT)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウトする' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'キャンセル' })).toBeInTheDocument()
  })

  it.each([
    ['401 unauthenticated', unauthenticated],
    ['422 validation', validation422],
  ] satisfies [string, Handler][])(
    '場面 4：ログアウトしたあと（ログインする前）に、送信の返事（%s の断り）が届いても、ログインし直した入力欄に文は戻らない',
    async (_name, refusal) => {
      const user = userEvent.setup()
      const slow = pending()
      makeServer({ post: slow.handler })
      renderApp('/w/3/c/7')
      await typeText(user, '送っている最中の文')
      await user.click(screen.getByRole('button', { name: '送信' }))
      await screen.findByRole('listitem', { name: THIN_NAME })

      await clickLogout(user)
      await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
      await expectLoginScreen()

      // ログアウトしたあとに、送信の返事が届く。
      slow.resolve(refusal(undefined) as Response)
      await settle()
      await loginAs(user, 'taro')

      const box = await findBox()
      await settle()
      expect(box).toHaveValue('')
      expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
      expect(queryThin()).not.toBeInTheDocument()
    },
  )

  it.each([
    ['401 unauthenticated', unauthenticated],
    ['422 validation', validation422],
  ] satisfies [string, Handler][])(
    '場面 4：同じ人がログインし直したあとに、ログアウトの前に出した送信の返事（%s の断り）が届いても、入力欄に文は戻らない',
    async (_name, refusal) => {
      const user = userEvent.setup()
      const slow = pending()
      makeServer({ post: slow.handler })
      renderApp('/w/3/c/7')
      await typeText(user, '送っている最中の文')
      await user.click(screen.getByRole('button', { name: '送信' }))
      await screen.findByRole('listitem', { name: THIN_NAME })

      await clickLogout(user)
      await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
      await expectLoginScreen()
      await loginAs(user, 'taro')
      const box = await findBox()

      // ログインし直したあとに、前の送信の返事が届く。
      slow.resolve(refusal(undefined) as Response)
      await settle()

      expect(box).toHaveValue('')
      expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
      expect(queryThin()).not.toBeInTheDocument()
    },
  )
})

// ---- 場面 5・6：消さないとき ----

describe('ログアウトできなかったとき・断られたときは消さない（Q-67）', () => {
  it.each([
    ['通信の失敗', networkDown],
    ['サーバーの中の失敗（500）', (() => json(500, { code: 'internal', message: 'x' })) as Handler],
  ] satisfies [string, Handler][])('場面 5：ログアウトに失敗（%s）したら、失敗の文を出し、書きかけはそのまま残る', async (_name, failing) => {
    const user = userEvent.setup()
    makeServer({ logout: failing })
    renderApp('/w/3/c/7')
    const box = await typeText(user, 'かきかけの文')

    await clickLogout(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('ログアウトできませんでした')
    // ページを作り直さずに、そのまま入力欄に残っている。
    expect(box).toHaveValue('かきかけの文')
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()

    // 画面を一度消して作り直しても、残っている。
    reload('/w/3/c/7')
    expect(await findBox()).toHaveValue('かきかけの文')
  })

  it('場面 5：薄いメッセージがあって確かめのあとログアウトに失敗したときも、薄いメッセージは消えない', async () => {
    const user = userEvent.setup()
    makeServer({ logout: networkDown })
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '届かない文')

    await clickLogout(user)
    await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))

    expect(await screen.findByText(/ログアウトできませんでした/)).toBeInTheDocument()
    expect(within(thin()).getByText('届かない文')).toBeInTheDocument()
  })

  it('場面 6：人が変わっていて断られた（409 user_changed）ときは、消さない', async () => {
    const user = userEvent.setup()
    const { server } = makeServer({
      logout: () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' }),
    })
    renderApp('/w/3/c/7')
    const box = await typeText(user, 'かきかけの文')

    await clickLogout(user)
    await waitFor(() => expect(server.count('POST /api/logout')).toBe(1))
    await settle()

    // ログアウトした扱いにはならない。
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    expect(box).toHaveValue('かきかけの文')

    reload('/w/3/c/7')
    expect(await findBox()).toHaveValue('かきかけの文')
  })
})

// ---- 場面 7：自分で押していない ----

describe('自分で押していないとき（F-02「自分で押していないとき」・F-11）', () => {
  it('場面 7：ほかのタブでログアウトされた（サーバーが 401 を返すようになっただけ）なら、ログインし直すと書きかけが残っている', async () => {
    const user = userEvent.setup()
    const { state } = makeServer()
    renderApp('/w/3/c/7')
    await typeText(user, '消えない書きかけ')

    // 自分では押していない。ほかのタブでログアウトされて、サーバーが「ログインしていない」と答えるだけ。
    state.me = null
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
    await expectLoginScreen()

    await loginAs(user, 'taro')
    expect(await findBox()).toHaveValue('消えない書きかけ')
  })
})

// ---- 場面 8・9：ほかのタブ ----

describe('同じブラウザのほかのタブ（Q-69・Q-70）', () => {
  it('場面 8：ほかのタブで自分でログアウトした知らせを受けたら、戻り先なしでログインの画面に移る。ふつうの書きかけは消え、送れなかったメッセージは残る', async () => {
    const user = userEvent.setup()
    const { state } = makeServer()
    renderApp('/w/3/c/7')
    // general に送れなかった薄いメッセージ、random にふつうの書きかけ。
    await makeFailedThin(user, '送れなかった文')
    await goTo(user, 'random')
    await typeText(user, 'ふつうの書きかけ')

    // ほかのタブで、この人が自分でログアウトした。
    state.me = null
    simulateLogoutInOtherTab(1)

    await expectLoginScreen()
    await waitFor(() => expect(currentLocation()).toBe('/login'))

    await loginAs(user, 'taro')
    expect(await findBox()).toHaveValue('')
    await settle()
    // random（最後に開いていた会話）のふつうの書きかけは消えている。
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')

    // 送れなかったメッセージは、「送れなかったメッセージ」として残っている。
    await goTo(user, 'general')
    const li = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(li).getByText('送れなかった文')).toBeInTheDocument()
  })

  it('場面 9：このタブが止まっていた間にほかのタブでログアウトされていたら、次に開いたとき、ふつうの書きかけは消え、送れなかったメッセージは残る', async () => {
    const user = userEvent.setup()
    makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '送れなかった文')
    await goTo(user, 'random')
    await typeText(user, 'ふつうの書きかけ')

    // 知らせは届かない。止まっている間に、ほかのタブでログアウトして、また同じ人がログインしていた（サーバーは今もログイン中）。
    simulateLogoutWhileAway(1)
    reload('/w/3/c/8')

    expect(await findBox()).toHaveValue('')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')

    await goTo(user, 'general')
    const li = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(li).getByText('送れなかった文')).toBeInTheDocument()
  })

  it('場面 9：印より後（ログインを確かめたあと）に書いた書きかけは、次に開いても消えない', async () => {
    const user = userEvent.setup()
    makeServer()
    renderApp('/w/3/c/7')
    await findBox()
    await typeText(user, '前の書きかけ')

    simulateLogoutWhileAway(1)
    reload('/w/3/c/7')
    // 印を見て、前の書きかけが消える。
    expect(await findBox()).toHaveValue('')
    await settle()

    // 印よりあとに書いたもの。
    await typeText(user, 'あとで書いた文')
    reload('/w/3/c/7')
    expect(await findBox()).toHaveValue('あとで書いた文')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('あとで書いた文')
  })
})

// ---- 場面 10：別の人の分 ----

describe('見たことのあるワークスペースの名前の控え（Q-67・F-32）', () => {
  it('場面 10-2：ワークスペースを開くと覚えた名前の控えは、自分で押したログアウトで消える', async () => {
    const user = userEvent.setup()
    makeServer()
    renderApp('/w/3/c/7')
    await findBox()
    await waitFor(() => expect(sessionStorage.getItem('raisechat:known-workspaces:1')).toContain('開発チーム'))

    await logoutNormally(user)

    expect(sessionStorage.getItem('raisechat:known-workspaces:1')).toBeNull()
  })
})

describe('別の人の分は消さない（Q-67）', () => {
  it('場面 10：次郎の書きかけは、太郎がログアウトしても消えず、次郎がログインし直すと残っている', async () => {
    const user = userEvent.setup()
    const { state } = makeServer({ me: jiro })
    renderApp('/w/3/c/7')
    await typeText(user, '次郎の書きかけ')

    // 次郎のログインが切れる（自分では押さない）。
    state.me = null
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
    await expectLoginScreen()

    // 太郎がログインして、ログアウトする（太郎の分だけ消える）。
    await loginAs(user, 'taro')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await clickLogout(user)
    await expectLoginScreen()

    // 次郎がログインし直すと、書きかけが残っている。
    await loginAs(user, 'jiro')
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(await findBox()).toHaveValue('次郎の書きかけ')
  })
})

// ---- 場面 11：ワークスペースの名前 ----

describe('ワークスペースの名前の書きかけ（Q-67）', () => {
  it('場面 11：「ワークスペースを作る」画面の名前の書きかけは、ログアウトでログインし直すと空', async () => {
    const user = userEvent.setup()
    makeServer({ workspaces: [] })
    renderApp('/workspaces/new')
    await user.type(await screen.findByLabelText('ワークスペースの名前'), '作りかけの名前')

    await logoutNormally(user)
    await loginAs(user, 'taro')

    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('')
    await settle()
    expect(screen.getByLabelText('ワークスペースの名前')).toHaveValue('')
  })

  it('場面 11：自分で押していないログイン切れなら、名前の書きかけは残る（対照）', async () => {
    const user = userEvent.setup()
    const { state } = makeServer({ workspaces: [] })
    renderApp('/workspaces/new')
    await user.type(await screen.findByLabelText('ワークスペースの名前'), '作りかけの名前')

    state.me = null
    window.dispatchEvent(new Event('raisechat:unauthenticated'))
    await expectLoginScreen()
    await loginAs(user, 'taro')

    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('作りかけの名前')
  })
})

// ---- 場面 12〜16：レビューで見つけた場面（Q-70 の返事・Q-72・Q-73・確かめを閉じる） ----

// 太郎が書いた、届いたメッセージ（送信の返事 201 の中身）。
function sentMessage(body: string) {
  return { id: 1, seq: 1, user: { id: taro.id, display_name: taro.display_name }, body, created_at: '2026-12-10T10:00:00Z' }
}

describe('ほかのタブで残した、送っている最中のメッセージ（F-02「ログアウトのあとに届いた返事」・Q-70）', () => {
  it('場面 12：ログインし直したあとに断り（422）が届いたら、「送れなかったメッセージ」になる。「送っています…」のまま止まらず、入力欄にも戻らない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { state } = makeServer({ post: slow.handler })
    renderApp('/w/3/c/7')
    await typeText(user, '送っている最中の文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: THIN_NAME })

    // ほかのタブで、この人が自分でログアウトした（このタブの送っている最中の文は、Q-70 で残す）。
    state.me = null
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    await loginAs(user, 'taro')
    const box = await findBox()

    // ログインし直したあとに、前の送信の断りが届く。
    slow.resolve(validation422(undefined) as Response)

    const li = await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    expect(within(li).getByText('送っている最中の文')).toBeInTheDocument()
    await settle()
    expect(screen.queryByRole('listitem', { name: '送信中のメッセージ' })).not.toBeInTheDocument()
    expect(box).toHaveValue('')
  })

  it('場面 12：ログインし直したあとに「送れた」（201）が届いたら、薄いメッセージは消えて、ふつうのメッセージになる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    // 本物のサーバーと同じく、送れたあとの一覧の読み込みには、その文が入っている
    // （一覧がまだ読み込み中に「送れた」が届くと、画面は一覧を読み込み直して出すため）。
    let delivered = false
    const { state } = makeServer({
      post: slow.handler,
      messages: () =>
        json(200, { messages: delivered ? [sentMessage('届いていた文')] : [], has_older: false, has_newer: false }),
    })
    renderApp('/w/3/c/7')
    await typeText(user, '届いていた文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: THIN_NAME })

    state.me = null
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    await loginAs(user, 'taro')
    await findBox()

    delivered = true
    slow.resolve(json(201, { message: sentMessage('届いていた文') }))

    // 薄いメッセージが消えて、同じ文がふつうのメッセージとして出ている（薄いメッセージにも同じ文があるので、両方を一緒に待つ）。
    await waitFor(() => {
      expect(queryThin()).not.toBeInTheDocument()
      expect(screen.getByText('届いていた文')).toBeInTheDocument()
    })
  })
})

describe('ログアウトを待っている間（Q-72）', () => {
  it('場面 13：返事を待っている間は「送信」を押せず、理由が入力欄の説明として出る。Enter でも送らない。失敗したら元に戻る', async () => {
    const user = userEvent.setup()
    const slowLogout = pending()
    const { server } = makeServer({ logout: slowLogout.handler })
    renderApp('/w/3/c/7')
    const box = await typeText(user, '待っている間の文')

    // 書きかけだけなので、確かめは出ずにログアウトを送る。返事はまだ来ない。
    await clickLogout(user)
    await waitFor(() => expect(server.count('POST /api/logout')).toBe(1))

    const reason = await screen.findByText('ログアウトしています。この間は、メッセージを送れません。')
    expect(screen.getByRole('button', { name: '送信' })).toBeDisabled()
    expect(box.getAttribute('aria-describedby') ?? '').toContain(reason.id)

    await user.click(box)
    await user.keyboard('{Enter}')
    await settle()
    expect(server.count(POST)).toBe(0)
    expect(box).toHaveValue('待っている間の文')

    // ログアウトに失敗したら、また送れる。
    slowLogout.resolve(json(500, { code: 'internal', message: 'x' }))
    expect(await screen.findByText(/ログアウトできませんでした/)).toBeInTheDocument()
    expect(screen.queryByText('ログアウトしています。この間は、メッセージを送れません。')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '送信' })).toBeEnabled()
  })

  it('場面 13：送れなかったメッセージの「もう一度送る」も、待っている間は押せない（押しても送らない）', async () => {
    const user = userEvent.setup()
    const slowLogout = pending()
    const { server } = makeServer({ logout: slowLogout.handler })
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '届かない文')
    expect(server.count(POST)).toBe(1)

    await clickLogout(user)
    await user.click(await screen.findByRole('button', { name: 'ログアウトする' }))
    await waitFor(() => expect(server.count('POST /api/logout')).toBe(1))

    const resend = within(thin()).getByRole('button', { name: 'もう一度送る' })
    await waitFor(() => expect(resend).toHaveAttribute('aria-disabled', 'true'))
    await user.click(resend)
    await settle()
    expect(server.count(POST)).toBe(1)

    // ログアウトに失敗したら、待っている間だけの印は残らない（押せる・理由は入力欄の説明から外れる）。
    slowLogout.resolve(json(500, { code: 'internal', message: 'x' }))
    expect(await screen.findByText(/ログアウトできませんでした/)).toBeInTheDocument()
    await waitFor(() => expect(within(thin()).getByRole('button', { name: 'もう一度送る' })).not.toHaveAttribute('aria-disabled'))
    expect(screen.getByRole('textbox', { name: 'メッセージ' }).getAttribute('aria-describedby') ?? '').not.toContain(
      'composer-logging-out',
    )
  })
})

describe('「前に覚えたもの」は、時刻ではなく回数で決める（Q-73）', () => {
  it('場面 14：書いたあとに時計が戻っていても、知らせを受けられなかったログアウトより前に書いたものは消える', async () => {
    const user = userEvent.setup()
    makeServer()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    renderApp('/w/3/c/7')
    await typeText(user, '未来の時計で書いた文')

    // 時計が戻ってから、ほかのタブでログアウトされた。
    vi.setSystemTime(new Date('2020-01-01T00:00:00Z'))
    simulateLogoutWhileAway(1)
    reload('/w/3/c/7')

    expect(await findBox()).toHaveValue('')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('')
  })

  it('場面 14：ログアウトのあとで時計が戻ってから書いたものは、次に開いても消えない', async () => {
    const user = userEvent.setup()
    makeServer()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'))
    renderApp('/w/3/c/7')
    await findBox()
    simulateLogoutWhileAway(1)
    reload('/w/3/c/7')
    expect(await findBox()).toHaveValue('')
    await settle()

    // 時計が戻ってから書く。
    vi.setSystemTime(new Date('2020-01-01T00:00:00Z'))
    await typeText(user, '戻った時計で書いた文')
    reload('/w/3/c/7')

    expect(await findBox()).toHaveValue('戻った時計で書いた文')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('戻った時計で書いた文')
  })

  it('場面 15：ほかのタブでログアウトされたあと（このタブはまだ知らない）に書いたものは、次に開いても消えない', async () => {
    const user = userEvent.setup()
    makeServer()
    renderApp('/w/3/c/7')
    await findBox()

    // 知らせは届かないまま、ほかのタブでログアウトされた。そのあと、このタブで random に書く。
    simulateLogoutWhileAway(1)
    await goTo(user, 'random')
    await typeText(user, 'ログアウトのあとの文')
    reload('/w/3/c/8')

    expect(await findBox()).toHaveValue('ログアウトのあとの文')
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveValue('ログアウトのあとの文')
  })
})

describe('確かめを出している間に、送れていないメッセージがなくなったとき（S-05「ログアウトの確かめ」）', () => {
  it('場面 16：送っている最中の文が送れたら、確かめを閉じて、フォーカスを「ログアウト」へ戻す。ログアウトは送らない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { server } = makeServer({ post: slow.handler })
    renderApp('/w/3/c/7')
    await typeText(user, '送っている最中の文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: THIN_NAME })
    await clickLogout(user)
    expect(await screen.findByText(CONFIRM_TEXT)).toHaveFocus()

    slow.resolve(json(201, { message: sentMessage('送っている最中の文') }))

    await waitFor(() => expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus())
    expect(server.count('POST /api/logout')).toBe(0)
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
  })

  it('場面 16：送れなかった文を「取り消す」で取り消したら、確かめを閉じる。フォーカスは「取り消す」の行き先（入力欄）のまま、「ログアウト」へ取り上げない', async () => {
    const user = userEvent.setup()
    const { server } = makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '取り消す文')
    await clickLogout(user)
    await screen.findByText(CONFIRM_TEXT)

    await user.click(within(thin()).getByRole('button', { name: '取り消す' }))

    await waitFor(() => expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument())
    await settle()
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus()
    expect(server.count('POST /api/logout')).toBe(0)
  })

  it('場面 16：「もう一度送る」で送り直している間は、まだ送れていないので、確かめは閉じない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { state } = makeServer()
    renderApp('/w/3/c/7')
    await makeFailedThin(user, '送り直す文')
    state.post = slow.handler
    await clickLogout(user)
    await screen.findByText(CONFIRM_TEXT)

    await user.click(within(thin()).getByRole('button', { name: 'もう一度送る' }))
    await screen.findByRole('listitem', { name: '送信中のメッセージ' })
    await settle()

    expect(screen.getByText(CONFIRM_TEXT)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウトする' })).toBeInTheDocument()
  })
})

// ---- 検索の画面（S-06）の覚え（N6）----

// 検索の覚え（探した条件・出ていた札・続きの印・スクロール）が入った sessionStorage の鍵を、中身で探す（鍵の名前は作りに任せる）。
function searchMemoryKeys(text: string): string[] {
  const out: string[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (key !== null && (sessionStorage.getItem(key) ?? '').includes(text)) {
      out.push(key)
    }
  }
  return out
}

describe('検索の画面の覚えは、ログアウトで消す（Q-67・S-06「戻ったとき」）', () => {
  setupJumpSuite()

  // 会議の結果を出し、先頭の札を押して会話へ移る（検索の画面の覚えが残る）。
  async function leaveSearch(user: User) {
    const w = makeSearchWorld()
    addMeetings(w, 3)
    document.addEventListener('click', stopNav)
    await openSearch('/w/3/search?q=会議')
    await waitCards(3)
    await user.click(topLink(cards()[0] as HTMLElement))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/c\/\d+(\?at=\d+)?$/))
    return w
  }
  function stopNav(e: Event) {
    e.preventDefault()
  }
  afterEach(() => {
    document.removeEventListener('click', stopNav)
  })

  it('N6 自分で押したログアウト：検索の覚えが全部消える。ログインし直しても出ない', async () => {
    const user = userEvent.setup()
    await leaveSearch(user)
    // 会議の札の本文が、覚えの中にある（鍵の名前は問わない）。
    expect(searchMemoryKeys('会議').length).toBeGreaterThan(0)

    await logoutNormally(user)

    expect(searchMemoryKeys('会議')).toEqual([])
    expect(searchMemoryKeys('会議の')).toEqual([])
  })

  it('N6 ほかのタブでのログアウトの知らせ：検索の覚えが消える', async () => {
    const user = userEvent.setup()
    await leaveSearch(user)
    expect(searchMemoryKeys('会議').length).toBeGreaterThan(0)

    simulateLogoutInOtherTab(1)

    await expectLoginScreen()
    expect(searchMemoryKeys('会議')).toEqual([])
  })

  it('N6 止まっている間にほかのタブでログアウトされていた：次に開いたとき、前の検索の覚えは使わない', async () => {
    const user = userEvent.setup()
    await leaveSearch(user)
    expect(searchMemoryKeys('会議').length).toBeGreaterThan(0)

    simulateLogoutWhileAway(1)
    cleanup()
    resetOutboxInFlight()
    await openSearch('/w/3/search?q=会議')
    await waitCards(3)
    await settle(80)

    // 前の覚え（押した札・スクロール・続きの印）は残っていない。覚えはあったとしても、新しく探した分だけ。
    expect(searchMemoryKeys('会議').every((k) => !k.includes('logged-out'))).toBe(true)
  })

  it('N6 別の人の検索の覚えは、ログアウトで消さない', async () => {
    const user = userEvent.setup()
    await leaveSearch(user)
    // 別の人（番号 2）の覚えを、同じ形の鍵で置く（種類は、いま実際にできている覚えの鍵から借りる）。
    const mine = searchMemoryKeys('会議')
    expect(mine.length).toBeGreaterThan(0)
    const other = mine
      .filter((k) => /:1(:|$)/.test(k))
      .map((k) => [k.replace(/:1(:|$)/, ':2$1'), sessionStorage.getItem(k) ?? ''] as const)
    for (const [k, v] of other) {
      sessionStorage.setItem(k, v)
    }

    await logoutNormally(user)

    for (const [k] of other) {
      expect(sessionStorage.getItem(k), `${k}（別の人の分）`).not.toBeNull()
    }
  })
})
