import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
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
  taro,
  type Handler,
  returnToTab,
} from './test/helpers.tsx'

// 「かたまり 2：ワークスペースを作る」の画面のテスト（F-02・F-21・S-02・S-04・S-05）。
// 画面の約束だけを見て書いている。サーバーの返事の形も約束どおり。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
const NEW_WORKSPACE = 'POST /api/workspaces'
const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/
const NETWORK_ALERT = '送れませんでした。通信を確かめて、もう一度「作る」を押してください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const NEED_LOGIN = 'ログインが必要です。ログインすると、元の画面に戻ります。'

type Conversation = {
  id: number
  kind: string
  name: string
  is_private: boolean
  is_general: boolean
  joined: boolean
  member_count: number
}

function general(id = 7): Conversation {
  return { id, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 }
}

function channel(id: number, name: string): Conversation {
  return { id, kind: 'channel', name, is_private: false, is_general: false, joined: true, member_count: 1 }
}

function ws(id: number, name: string) {
  return { id, name }
}

const team = ws(3, '開発チーム')

// GET /api/workspaces の返事。
function listOf(...items: { id: number; name: string }[]): Handler {
  return () => json(200, { workspaces: items })
}

// GET /api/workspaces/:id の返事。
function detailOf(id: number, name: string, conversations: Conversation[] = [general()]): Handler {
  return () => json(200, { workspace: ws(id, name), conversations })
}

const notFound: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))

// 作れたときの返事。
function created(id: number, name: string, generalId: number, status = 201): Handler {
  return () => json(status, { workspace: ws(id, name), general_conversation_id: generalId })
}

// 止める合図が来るまで、返事をしないサーバー（20 秒の時間切れを見るため）。
const hangUntilAbort: Handler = (_body, signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('やめました', 'AbortError'))
    })
  })

type User = ReturnType<typeof userEvent.setup>

async function typeName(user: User, name: string) {
  const input = await screen.findByLabelText('ワークスペースの名前')
  await user.type(input, name)
  return input
}

// 作る画面で、名前を入れて「作る」を押す。
async function createWorkspace(user: User, name: string) {
  const input = await typeName(user, name)
  await user.click(screen.getByRole('button', { name: '作る' }))
  return input
}

// POST で送られた合言葉を、送られた順に並べる。
function sentKeys(server: ReturnType<typeof stubServer>): string[] {
  return server.calls.filter((c) => c.key === NEW_WORKSPACE).map((c) => (c.body as { client_key: string }).client_key)
}

function lastPlaceKey(userId: number): string {
  return `raisechat:last-place:${userId}`
}

function remember(userId: number, value: unknown) {
  localStorage.setItem(lastPlaceKey(userId), typeof value === 'string' ? value : JSON.stringify(value))
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

async function expectLocation(path: string) {
  await waitFor(() => expect(currentLocation()).toBe(path))
}

function navigation() {
  return screen.getByRole('navigation', { name: 'ワークスペース' })
}

// 名前が、画面のどこにも（文字にも、リンクの名前にも）残っていないこと。
function expectGone(name: string) {
  expect(screen.queryByText(name)).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
  expect(screen.queryByRole('heading', { name })).not.toBeInTheDocument()
  expect(screen.queryByLabelText(name)).not.toBeInTheDocument()
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

// ---- ① 作る画面（S-04）----

describe('ワークスペースを作る画面（S-04）', () => {
  it('ログインしたとき、入っているワークスペースが 0 個なら、作る画面に着いて、招待リンクの案内を出す（場面 ①）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': loggedIn, 'GET /api/workspaces': listOf() })
    renderApp('/login')

    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('heading', { name: 'ワークスペースを作る' })).toBeInTheDocument()
    await expectLocation('/workspaces/new')
    expect(await screen.findByText('招待リンクをもらった人は、そのリンクを開いてください。')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '戻る' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('ワークスペースの名前')).toBeInTheDocument()
    expect(screen.getByText('1〜50 文字。あとから変えられません。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    expect(screen.getByText(/@taro/)).toBeInTheDocument()
    expect(screen.getByText(/さんとしてログインしています。/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
  })

  it('入っているワークスペースが 1 個以上のときは、案内を出さず、リンク「戻る」を出す（場面 ①）', async () => {
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf(team) })
    renderApp('/workspaces/new')

    expect(await screen.findByRole('link', { name: '戻る' })).toHaveAttribute('href', '/')
    expect(screen.queryByText('招待リンクをもらった人は、そのリンクを開いてください。')).not.toBeInTheDocument()
  })

  it('一覧を読み込めなかったときは、案内も「戻る」も出さない。入力とボタンは使える（場面 ①）', async () => {
    const server = stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': networkDown })
    renderApp('/workspaces/new')

    expect(await screen.findByRole('heading', { name: 'ワークスペースを作る' })).toBeInTheDocument()
    await waitFor(() => expect(server.count('GET /api/workspaces')).toBe(1))
    await settle()
    expect(screen.queryByText('招待リンクをもらった人は、そのリンクを開いてください。')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '戻る' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('ワークスペースの名前')).toBeEnabled()
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
  })

  it('ログアウトのボタンで、ログインの画面に移る（場面 ①）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      'POST /api/logout': () => new Response(null, { status: 204 }),
    })
    renderApp('/workspaces/new')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })
})

// ---- ② 作る → メインの画面 ----

describe('作って、メインの画面に移る（F-21・S-05）', () => {
  it.each([201, 200])('作れたら（%d）、入力をそのまま送り、メインの画面に移る。左に頭文字の印、一覧に名前と # general が出る（場面 ②）', async (status) => {
    const user = userEvent.setup()
    // 一覧は、いつ聞いても 0 個と答える。印が出るなら、作った返事から出ている（読み込み直していない）。
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: created(3, '開発チーム', 7, status),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    await createWorkspace(user, '開発チーム')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    const body = server.calls.find((c) => c.key === NEW_WORKSPACE)?.body as { name: string; client_key: string }
    expect(body.name).toBe('開発チーム')
    expect(body.client_key).toMatch(KEY_FORMAT)

    const mark = within(navigation()).getByRole('link', { name: '開発チーム' })
    expect(mark.textContent).toBe('開')
    expect(mark).toHaveAttribute('aria-current', 'page')
    expect(mark).toHaveAttribute('href', '/w/3')
    expect(screen.getByRole('heading', { name: '開発チーム' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'チャンネル' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '# general' })).toHaveAttribute('aria-current', 'page')
    expect(await screen.findByText('まだメッセージがありません。最初のメッセージを送りましょう')).toBeInTheDocument()
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeInTheDocument()
    // 読み込み直していない。
    expect(server.count('GET /api/workspaces')).toBe(1)
  })

  it('nav の最後に、「+」のリンク「ワークスペースを作る」がある（場面 ②）', async () => {
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')

    await screen.findByRole('heading', { name: '# general' })
    const links = within(navigation()).getAllByRole('link')
    const last = links[links.length - 1]
    expect(last).toHaveAccessibleName('ワークスペースを作る')
    expect(last.textContent).toBe('+')
    expect(last).toHaveAttribute('href', '/workspaces/new')
  })

  it('入力欄は、メッセージのものと、一覧の列の検索の入力だけ（場面 ②。検索はかたまり 16 で足した。S-06）', async () => {
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')

    await screen.findByRole('heading', { name: '# general' })
    // かたまり 3 で、メッセージの入力欄ができた。かたまり 16 で、一覧の列に検索の入力を足した（S-06「場所と入り口」）。
    expect(screen.getAllByRole('textbox')).toHaveLength(2)
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'メッセージを探す' })).toBeInTheDocument()
  })

  it('作れたら、作りかけの名前は消える。もう一度作る画面を開くと空（場面 ②）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      [NEW_WORKSPACE]: created(3, '開発チーム', 7),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    const view = renderApp('/workspaces/new')
    await createWorkspace(user, '開発チーム')
    await screen.findByRole('heading', { name: '# general' })
    view.unmount()

    renderApp('/workspaces/new')
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('')
  })

  it('読み込み中は「読み込んでいます…」と出す（場面 ②）', async () => {
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': pending().handler,
    })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('status')).toHaveTextContent('読み込んでいます…')
  })
})

// ---- ③ 覚えた場所 ----

describe('/ の行き先（覚えた場所）', () => {
  const twoWorkspaces = {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': listOf(team, ws(4, 'デザイン')),
    'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    'GET /api/workspaces/4': detailOf(4, 'デザイン', [general(8), channel(9, 'random')]),
  }

  it('覚えた場所があれば、そのワークスペースと会話に着く（場面 ③）', async () => {
    stubServer(twoWorkspaces)
    remember(1, { workspaceId: 4, conversations: { '4': 9 } })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# random' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/4/c/9'))
  })

  it('覚えた場所がなければ、一覧の先頭のワークスペースの全員のチャンネルに着く（場面 ③）', async () => {
    stubServer(twoWorkspaces)
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('ワークスペースだけ覚えていて、会話を覚えていなければ、そのワークスペースの全員のチャンネルに着く（場面 ③）', async () => {
    stubServer(twoWorkspaces)
    remember(1, { workspaceId: 4, conversations: {} })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/4/c/8'))
  })

  it('メインの画面が出ると、最後に開いていた場所を、その人の id で覚える（場面 ③）', async () => {
    stubServer({ ...twoWorkspaces })
    renderApp('/w/4/c/9')

    await screen.findByRole('heading', { name: '# random' })
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(lastPlaceKey(1)) ?? 'null')).toEqual({
        workspaceId: 4,
        conversations: { '4': 9 },
      })
    })
  })

  it('一覧を待つ間は「読み込んでいます…」と出す（場面 ③）', async () => {
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': pending().handler })
    renderApp('/')

    expect(await screen.findByRole('status')).toHaveTextContent('読み込んでいます…')
  })

  it('入っているワークスペースが 0 個なら、作る画面に移る（場面 ①）', async () => {
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf() })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: 'ワークスペースを作る' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

// ---- ④ 2 つ目を作る・切り替え ----

describe('2 つ目のワークスペース（切り替え）', () => {
  it('「+」で 2 つ目を作ると、印が 2 つになり、押して切り替えられる。開いているほうに aria-current が付く（場面 ④）', async () => {
    const user = userEvent.setup()
    let all = [team]
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': () => json(200, { workspaces: all }),
      [NEW_WORKSPACE]: () => {
        all = [team, ws(5, 'デザイン')]
        return json(201, { workspace: ws(5, 'デザイン'), general_conversation_id: 12 })
      },
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      'GET /api/workspaces/5': detailOf(5, 'デザイン', [general(12)]),
    })
    renderApp('/w/3/c/7')

    await user.click(await screen.findByRole('link', { name: 'ワークスペースを作る' }))
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
    await createWorkspace(user, 'デザイン')

    await waitFor(() => expect(currentLocation()).toBe('/w/5/c/12'))
    await screen.findByRole('heading', { name: 'デザイン' })
    expect(within(navigation()).getAllByRole('link').map((l) => l.textContent)).toEqual(['開', 'デ', '+'])
    expect(within(navigation()).getByRole('link', { name: 'デザイン' })).toHaveAttribute('aria-current', 'page')
    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).not.toHaveAttribute('aria-current')

    await user.click(within(navigation()).getByRole('link', { name: '開発チーム' }))
    await screen.findByRole('heading', { name: '開発チーム' })
    // 切り替えても、左はしの列は作り直さないので、押した印にフォーカスが残る（focusScenes.test.tsx の表）。
    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toHaveFocus()
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3(\/c\/7)?$/))
    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toHaveAttribute('aria-current', 'page')
    expect(within(navigation()).getByRole('link', { name: 'デザイン' })).not.toHaveAttribute('aria-current')
  })
})

// ---- ⑤ 絵文字の印 ----

describe('印は名前の最初の 1 文字（C-09）', () => {
  const family = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467)

  it.each([
    ['家族の絵文字（つなぎの文字つき）', `${family}チーム`, family],
    ['1 つの絵文字（2 つ分の長さ）', '😀笑い', '😀'],
    ['普通の文字', 'Alpha', 'A'],
  ])('%s で始まる名前でも、印は 1 文字（場面 ⑤）', async (_label, name, mark) => {
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(ws(3, name)),
      'GET /api/workspaces/3': detailOf(3, name),
    })
    renderApp('/w/3/c/7')

    await screen.findByRole('heading', { name: '# general' })
    const link = within(navigation()).getByRole('link', { name })
    expect(link.textContent).toBe(mark)
  })
})

// ---- ⑥ 名前が決まりに合わない ----

describe('名前が決まりに合わないとき（F-21）', () => {
  it('入力のすぐ下に理由を出し、入力は残る。入力が aria-invalid になり、フォーカスが移る（場面 ⑥）', async () => {
    const user = userEvent.setup()
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: () =>
        json(422, {
          code: 'validation',
          message: '入力を確かめてください',
          fields: { name: 'ワークスペースの名前を入れてください' },
        }),
    })
    renderApp('/workspaces/new')

    const input = await createWorkspace(user, '   ')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('ワークスペースの名前を入れてください')
    // 入力はそのまま送る（空白を取るのはサーバー）。
    const sent = server.calls.find((c) => c.key === NEW_WORKSPACE)
    expect(sent?.body).toMatchObject({ name: '   ' })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveValue('   ')
    expect(input).toHaveFocus()
    expect(input).toHaveAccessibleDescription(/ワークスペースの名前を入れてください/)
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

// ---- ⑦ 見つかりません ----

describe('見つからないとき（C-02）', () => {
  it.each(['/w/3', '/w/3/c/7'])('入っていない・ない番号のワークスペース %s は「見つかりません。」と「最初の画面へ」を出す（場面 ⑦）', async (path) => {
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf(), 'GET /api/workspaces/3': notFound })
    renderApp(path)

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toHaveAttribute('href', '/')
    // PC の幅の「見つかりません。」の画面にも、ワークスペースの列（レール）を出す（ほかのワークスペースへ移れる。画面設計書 4.8 表 1「PC の形（ワークスペースの列を出す）」。2026-12-17 に直した）。
    expect(screen.getByRole('navigation', { name: 'ワークスペース' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(['/w/abc', '/w/0', '/w/-1', '/w/3.5', '/w/abc/c/7', '/w/0/c/7'])(
    'ワークスペースの番号が数字でない・正しくない URL %s は、サーバーを呼ばずに「見つかりません。」を出す（場面 ⑦）',
    async (path) => {
      const server = stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf(team) })
      renderApp(path)

      expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: '最初の画面へ' })).toHaveAttribute('href', '/')
      await settle()
      expect(server.calls.filter((c) => c.key.startsWith('GET /api/workspaces/'))).toHaveLength(0)
    },
  )

  it.each(['/w/3/c/xyz', '/w/3/c/0', '/w/3/c/-1', '/w/3/c/7.5'])(
    '会話の番号が数字でない・正しくない URL %s は「見つかりません。」を出す（場面 ⑦）',
    async (path) => {
      stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': listOf(team),
        'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      })
      renderApp(path)

      expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: '最初の画面へ' })).toHaveAttribute('href', '/')
      // PC の幅の「見つかりません。」の画面にも、ワークスペースの列（レール）を出す（ほかのワークスペースへ移れる。画面設計書 4.8 表 1「PC の形（ワークスペースの列を出す）」。2026-12-17 に直した）。
      expect(screen.getByRole('navigation', { name: 'ワークスペース' })).toBeInTheDocument()
    },
  )
})

// ---- ⑧ ほかのワークスペースの会話の番号 ----

describe('会話の番号が違うとき（C-02）', () => {
  it('ほかのワークスペースの会話の番号は「見つかりません。」（あることを教えない）（場面 ⑧）', async () => {
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team, ws(4, 'デザイン')),
      // 15 番は、デザインの会話。開発チームの一覧にはない。
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/15')

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '最初の画面へ' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('heading', { name: '# general' })).not.toBeInTheDocument()
    // PC の幅の「見つかりません。」の画面にも、ワークスペースの列（レール）を出す（ほかのワークスペースへ移れる。画面設計書 4.8 表 1「PC の形（ワークスペースの列を出す）」。2026-12-17 に直した）。
    expect(screen.getByRole('navigation', { name: 'ワークスペース' })).toBeInTheDocument()
  })
})

// ---- ⑨ ログインなしで中の画面 ----

describe('ログインなしで中の画面を開いたとき（C-01・S-02）', () => {
  it('ログインの画面に移り、知らせを出し、ログインしたら元の場所に戻る（場面 ⑨）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fw%2F3%2Fc%2F7'))
    expect(screen.getByText(NEED_LOGIN)).toBeInTheDocument()

    await user.type(screen.getByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('戻り先がないログインの画面には、知らせを出さない（場面 ⑨）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/login')

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByText(NEED_LOGIN)).not.toBeInTheDocument()
  })

  it('戻り先が外のサイトのときも、知らせを出さない（場面 ⑨）', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/login?next=https%3A%2F%2Fwarui.example%2F')

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expect(screen.queryByText(NEED_LOGIN)).not.toBeInTheDocument()
  })
})

// ---- ⑩ 2 回押し・やり直しの合言葉 ----

describe('2 回押しと、やり直し（C-04）', () => {
  it('送っている間に 2 回押しても（Enter でも）、POST は 1 回だけ。ボタンは「作っています…」で押せない（場面 ⑩）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: slow.handler,
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    const input = await typeName(user, '開発チーム')
    await user.dblClick(screen.getByRole('button', { name: '作る' }))
    await user.type(input, '{Enter}')

    expect(server.count(NEW_WORKSPACE)).toBe(1)
    expect(screen.getByRole('button', { name: '作っています…' })).toHaveAttribute('aria-disabled', 'true')

    slow.resolve(json(201, { workspace: team, general_conversation_id: 7 }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count(NEW_WORKSPACE)).toBe(1)
  })

  it('返事が届かずやり直すとき、同じ名前（前後の空白は取って比べる）なら同じ合言葉で送る（場面 ⑩）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: () => (++attempt === 1 ? Promise.reject(new TypeError('Failed to fetch')) : json(201, { workspace: team, general_conversation_id: 7 })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    const input = await createWorkspace(user, '開発チーム')
    expect(await screen.findByRole('alert')).toHaveTextContent('送れませんでした')
    await user.clear(input)
    await user.type(input, ' 開発チーム ')
    await user.click(screen.getByRole('button', { name: '作る' }))

    await screen.findByRole('heading', { name: '# general' })
    const keys = sentKeys(server)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(KEY_FORMAT)
    expect(keys[1]).toBe(keys[0])
  })

  it('名前を変えたら別の合言葉。前の名前に戻したら、その名前の前の合言葉（場面 ⑩）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: () => (++attempt < 3 ? Promise.reject(new TypeError('Failed to fetch')) : json(201, { workspace: team, general_conversation_id: 7 })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    const input = await createWorkspace(user, 'チームA')
    await screen.findByRole('alert')
    await user.clear(input)
    await user.type(input, 'チームB')
    await user.click(screen.getByRole('button', { name: '作る' }))
    await waitFor(() => expect(server.count(NEW_WORKSPACE)).toBe(2))
    await waitFor(() => expect(screen.getByRole('button', { name: '作る' })).toBeEnabled())
    await user.clear(input)
    await user.type(input, 'チームA')
    await user.click(screen.getByRole('button', { name: '作る' }))

    await screen.findByRole('heading', { name: '# general' })
    const keys = sentKeys(server)
    expect(keys).toHaveLength(3)
    expect(keys[1]).not.toBe(keys[0])
    expect(keys[2]).toBe(keys[0])
  })

  it('画面を作り直しても（同じタブ・同じ人）、入力は残り、同じ名前には同じ合言葉（場面 ⑩）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: () => (++attempt === 1 ? Promise.reject(new TypeError('Failed to fetch')) : json(201, { workspace: team, general_conversation_id: 7 })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    const view = renderApp('/workspaces/new')
    await createWorkspace(user, '開発チーム')
    await screen.findByRole('alert')
    view.unmount()

    renderApp('/workspaces/new')
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('開発チーム')
    await user.click(screen.getByRole('button', { name: '作る' }))

    await screen.findByRole('heading', { name: '# general' })
    const keys = sentKeys(server)
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
  })

  it('入れかけの名前は、画面を作り直しても残る（送らなくても）（場面 ⑩）', async () => {
    const user = userEvent.setup()
    const server = stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf() })
    const view = renderApp('/workspaces/new')
    await typeName(user, '書きかけ')
    view.unmount()

    renderApp('/workspaces/new')
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('書きかけ')
    expect(server.count(NEW_WORKSPACE)).toBe(0)
  })

  it('別の人がログインしたときは、前の人の作りかけの名前は出ない（場面 ⑮）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf() })
    const view = renderApp('/workspaces/new')
    await typeName(user, '書きかけ')
    view.unmount()

    stubServer({ 'GET /api/me': () => json(200, { user: jiro }), 'GET /api/workspaces': listOf() })
    renderApp('/workspaces/new')
    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('')
  })
})

// ---- ⑬ ほかのタブで作った ----

describe('ほかのタブで作ったワークスペース（開いたままの画面に戻ったとき）', () => {
  const twoTeams = [team, ws(5, 'デザイン')]

  it.each([
    ['focus', () => window.dispatchEvent(new Event('focus'))],
    ['visibilitychange', () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('%s で一覧を読み直し、印が増える。「読み込んでいます…」にはしない（場面 ⑬）', async (_name, comeBack) => {
    let all = [team]
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': () => json(200, { workspaces: all }),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })
    // メッセージの一覧の読み込み（こちらも role=status を出す）が終わってから、タブに戻る。
    await screen.findByText('まだメッセージがありません。最初のメッセージを送りましょう')
    expect(within(navigation()).queryByRole('link', { name: 'デザイン' })).not.toBeInTheDocument()

    all = twoTeams
    // 戻ってきたの受け取りの準備（effect）が済んでから合図を出す（returnToTab と同じ理由）。
    await act(async () => {})
    comeBack()

    // 会話の列には「新しいメッセージ」の読み上げの場所（空の status）がいつもある（K10）。文の入った status がないことを見る。
    expect(screen.queryAllByRole('status').filter((e) => e.textContent !== '')).toEqual([])
    expect(await within(navigation()).findByRole('link', { name: 'デザイン' })).toHaveAttribute('href', '/w/5')
    expect(screen.queryAllByRole('status').filter((e) => e.textContent !== '')).toEqual([])
    expect(screen.getByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count('GET /api/workspaces')).toBe(2)
    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toHaveAttribute('aria-current', 'page')
  })

  it('読み直しに失敗しても、前の印は消さない（場面 ⑬）', async () => {
    let fail = false
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': (body) => (fail ? networkDown(body) : json(200, { workspaces: twoTeams })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })

    fail = true
    await returnToTab()
    await waitFor(() => expect(server.count('GET /api/workspaces')).toBe(2))
    await settle()

    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toBeInTheDocument()
    expect(within(navigation()).getByRole('link', { name: 'デザイン' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '# general' })).toBeInTheDocument()
  })
})

// ---- ⑭ 別の人・ログアウト ----

describe('ほかのタブでログアウト・別の人でログインしたとき', () => {
  it('別の人でログインしていたら、前の人のワークスペースの名前・印が残らない。新しい人として読み直し、404 なら「見つかりません。」（場面 ⑭）', async () => {
    let who: 'taro' | 'jiro' = 'taro'
    const jiroList = pending()
    const jiroDetail = pending()
    const server = stubServer({
      'GET /api/me': () => json(200, { user: who === 'taro' ? taro : jiro }),
      'GET /api/workspaces': (body, signal) => (who === 'taro' ? json(200, { workspaces: [team] }) : jiroList.handler(body, signal)),
      'GET /api/workspaces/3': (body, signal) => (who === 'taro' ? detailOf(3, '開発チーム')(body) : jiroDetail.handler(body, signal)),
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })
    expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toBeInTheDocument()

    who = 'jiro'
    await returnToTab()

    // 新しい人の答えが返る前から、前の人の名前は出ていない。
    // （読み直しの回数は目印にしない。戻ってきたときの読み直しが、人の確かめより先に 2 回目になることがあるため。）
    await waitFor(() => expectGone('開発チーム'))
    expect(server.count('GET /api/workspaces/3')).toBeGreaterThanOrEqual(2)
    expect(screen.queryByRole('heading', { name: '# general' })).not.toBeInTheDocument()

    jiroList.resolve(json(200, { workspaces: [ws(9, '別のチーム')] }))
    jiroDetail.resolve(json(404, { code: 'not_found', message: '見つかりません' }))
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expectGone('開発チーム')
    expect(server.count('GET /api/workspaces')).toBeGreaterThanOrEqual(2)
  })

  it('ログアウトされていたら、前の人のワークスペースを出さず、ログインの画面に移る（場面 ⑭）', async () => {
    let online = true
    stubServer({
      'GET /api/me': (body) => (online ? loggedIn(body) : notLoggedIn(body)),
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })

    online = false
    await returnToTab()

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    expectGone('開発チーム')
  })
})

// ---- ⑮ ログアウト後の作る画面 ----

describe('ログアウト後の古い作る画面（F-21）', () => {
  // ほかのタブでログアウトしたあと、この画面で「作る」を押すところまで進める。
  async function pressCreateAfterLogout(user: User, loginAs: typeof taro | typeof jiro) {
    let online = true
    const server = stubServer({
      'GET /api/me': (body) => (online ? loggedIn(body) : notLoggedIn(body)),
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: () => {
        online = false
        return json(401, { code: 'unauthenticated', message: 'ログインしてください' })
      },
      'POST /api/login': () => {
        online = true
        return json(200, { user: loginAs })
      },
    })
    renderApp('/workspaces/new')
    await createWorkspace(user, '開発チーム')
    return server
  }

  it('作らずに、戻り先つきでログインの画面に移り、知らせを出す（場面 ⑮）', async () => {
    const user = userEvent.setup()
    const server = await pressCreateAfterLogout(user, taro)

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await expectLocation('/login?next=%2Fworkspaces%2Fnew&for=1')
    expect(screen.getByText(NEED_LOGIN)).toBeInTheDocument()
    expect(server.count(NEW_WORKSPACE)).toBe(1)
  })

  it('同じ人がログインし直すと、作る画面に戻り、名前が残っている（場面 ⑮）', async () => {
    const user = userEvent.setup()
    await pressCreateAfterLogout(user, taro)

    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('開発チーム')
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('別の人がログインしたときは、名前は空（場面 ⑮）', async () => {
    const user = userEvent.setup()
    await pressCreateAfterLogout(user, jiro)

    await user.type(await screen.findByLabelText('ユーザー ID'), 'jiro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-2')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByLabelText('ワークスペースの名前')).toHaveValue('')
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

// ---- ⑯ 通信切れ ----

describe('送れなかったとき（C-07）', () => {
  it.each([
    ['届かない', networkDown, NETWORK_ALERT],
    ['あいだの仕組みのエラー（502）', () => new Response('<html>Bad Gateway</html>', { status: 502 }), NETWORK_ALERT],
    [
      'サーバーの中の失敗（500）',
      () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }),
      'サーバーでエラーが起きました。',
    ],
    [
      'サーバーの中の失敗（500・message が空）',
      () => json(500, { code: 'internal', message: '' }),
      '作れませんでした。少ししてから、もう一度試してください。',
    ],
  ] satisfies [string, Handler, string][])('%s ときは、知らせを出し、名前を残し、もう一度押せる。同じ合言葉で送る（場面 ⑯）', async (_name, failing, text) => {
    const user = userEvent.setup()
    let attempt = 0
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: (body, signal) => (++attempt === 1 ? failing(body, signal) : json(201, { workspace: team, general_conversation_id: 7 })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    const input = await createWorkspace(user, '開発チーム')

    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    expect(input).toHaveValue('開発チーム')
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))

    await user.click(screen.getByRole('button', { name: '作る' }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    const keys = sentKeys(server)
    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
  })

  it('20 秒返事が来ないときも、「送れませんでした…」を出し、名前を残し、もう一度押せる。同じ合言葉（場面 ⑯）', async () => {
    // 実際の時間でも進みながら、こちらからも時計を進められるようにする。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      let attempt = 0
      const server = stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': listOf(),
        // 1 回目を送った瞬間（偽のサーバーが頼みを受けた瞬間＝製品が 20 秒の待ちを置いた瞬間）に印をつけ、20 秒のちょうど前後で見る
        // （画面設計書 5・L-73・Q-563。20 秒の待ちはどの頼みも置くので、長さでは見分けず、この頼みで見分ける）。
        [NEW_WORKSPACE]: (body, signal) =>
          ++attempt === 1 ? freezing(hangUntilAbort)(body, signal) : json(201, { workspace: team, general_conversation_id: 7 }),
        'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      })
      renderApp('/workspaces/new')

      let input: HTMLElement | undefined
      const clock = await freezeWhen(async () => {
        input = await createWorkspace(user, '開発チーム')
      })
      expect(screen.getByRole('button', { name: '作っています…' })).toHaveAttribute('aria-disabled', 'true')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(clock.left(REQUEST_TIMEOUT_MS) - 1)
      })
      expect(screen.getByRole('button', { name: '作っています…' })).toHaveAttribute('aria-disabled', 'true')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      // 20 秒ちょうどで、もう送れなかった形になっている（時計を戻す前に見る）。
      expect(screen.getByRole('alert')).toHaveTextContent(NETWORK_ALERT)
      clock.resume()
      expect(input).toHaveValue('開発チーム')
      expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()

      await user.click(screen.getByRole('button', { name: '作る' }))
      expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
      const keys = sentKeys(server)
      expect(keys).toHaveLength(2)
      expect(keys[1]).toBe(keys[0])
    } finally {
      vi.useRealTimers()
    }
  })
})

// ---- ⑰ 一覧を読み込めない ----

describe('/ で一覧を読み込めないとき', () => {
  it.each([
    ['届かない', networkDown],
    ['サーバーの中の失敗（500）', () => json(500, { code: 'internal', message: 'x' })],
    ['成功なのに中身が読めない（HTML）', () => new Response('<html></html>', { status: 200 })],
    ['成功なのに形が違う', () => json(200, { workspaces: 'x' })],
  ] satisfies [string, Handler][])(
    '%s ときは、「サーバーに届きません」と「もう一度試す」を出し、作る画面には移らない。押すと読み直して進む（場面 ⑰）',
    async (_name, failing) => {
      const user = userEvent.setup()
      let fail = true
      const server = stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': (body, signal) => (fail ? failing(body, signal) : json(200, { workspaces: [team] })),
        'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      })
      renderApp('/')

      expect(await screen.findByRole('alert')).toHaveTextContent(UNREACHABLE)
      await settle()
      await waitFor(() => expect(currentLocation()).toBe('/'))
      expect(screen.queryByRole('heading', { name: 'ワークスペースを作る' })).not.toBeInTheDocument()

      fail = false
      await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

      expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
      expect(server.count('GET /api/workspaces')).toBe(2)
    },
  )
})

// ---- メインの画面の失敗 ----

describe('メインの画面の読み込みの失敗', () => {
  it.each([
    ['届かない', networkDown],
    ['サーバーの中の失敗（500）', () => json(500, { code: 'internal', message: 'x' })],
  ] satisfies [string, Handler][])('%s ときは、「サーバーに届きません」と「もう一度試す」を出す。「見つかりません。」は出さない。押すと読み直す', async (_name, failing) => {
    const user = userEvent.setup()
    let fail = true
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': (body, signal) => (fail ? failing(body, signal) : detailOf(3, '開発チーム')(body)),
    })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('alert')).toHaveTextContent(UNREACHABLE)
    expect(screen.queryByText('見つかりません。')).not.toBeInTheDocument()

    fail = false
    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(server.count('GET /api/workspaces/3')).toBe(2)
    // 押した「もう一度試す」は消えるので、フォーカスはワークスペースの名前へ（focusScenes.test.tsx の表）。
    await waitFor(() => expect(screen.getByRole('heading', { name: '開発チーム', level: 1 })).toHaveFocus())
  })

  it('一覧だけ読み込めなかったときは、nav に読み込み直すボタンを出し、メインの中身はそのまま出す。押すと一覧をもう一度呼ぶ', async () => {
    const user = userEvent.setup()
    let fail = true
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': (body) => (fail ? networkDown(body) : json(200, { workspaces: [team] })),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    const retry = await within(navigation()).findByRole('button', { name: 'ワークスペースの一覧を読み込み直す' })
    expect(await screen.findByText('まだメッセージがありません。最初のメッセージを送りましょう')).toBeInTheDocument()

    fail = false
    await user.click(retry)

    expect(await within(navigation()).findByRole('link', { name: '開発チーム' })).toBeInTheDocument()
    expect(server.count('GET /api/workspaces')).toBe(2)
    // 押したボタンは消えるので、フォーカスは開いているワークスペースの印へ（focusScenes.test.tsx の表）。
    await waitFor(() => expect(within(navigation()).getByRole('link', { name: '開発チーム' })).toHaveFocus())
    expect(screen.getByRole('heading', { name: '# general' })).toBeInTheDocument()
  })
})

// ---- ⑱ 別の人の覚えた場所 ----

describe('別の人がログインしたとき（覚えた場所）', () => {
  it('前の人の覚えた場所は使わず、その人の先頭のワークスペースに着く。前の人の記録は書き換えない（場面 ⑱）', async () => {
    const before = JSON.stringify({ workspaceId: 4, conversations: { '4': 9 } })
    remember(1, before)
    stubServer({
      'GET /api/me': () => json(200, { user: jiro }),
      'GET /api/workspaces': listOf(team, ws(4, 'デザイン')),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      'GET /api/workspaces/4': detailOf(4, 'デザイン', [general(8), channel(9, 'random')]),
    })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem(lastPlaceKey(2)) ?? 'null')).toEqual({
        workspaceId: 3,
        conversations: { '3': 7 },
      })
    })
    expect(localStorage.getItem(lastPlaceKey(1))).toBe(before)
  })
})

// ---- ⑲ 覚えた場所が使えない ----

describe('覚えた場所が使えないとき', () => {
  const twoWorkspaces = {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': listOf(team, ws(4, 'デザイン')),
    'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    'GET /api/workspaces/4': detailOf(4, 'デザイン', [general(8), channel(9, 'random')]),
  }

  it.each([
    ['一覧にないワークスペース', { workspaceId: 99, conversations: { '99': 5 } }, '/w/3/c/7'],
    ['会話の一覧にない会話', { workspaceId: 4, conversations: { '4': 99 } }, '/w/4/c/8'],
    ['JSON でない', 'これは JSON ではない', '/w/3/c/7'],
    ['null', 'null', '/w/3/c/7'],
    ['配列', '[4, 9]', '/w/3/c/7'],
    ['ワークスペースの番号が文字', { workspaceId: '4', conversations: { '4': 9 } }, '/w/3/c/7'],
    ['ワークスペースの番号がない', { conversations: { '4': 9 } }, '/w/3/c/7'],
    ['会話の番号が文字', { workspaceId: 4, conversations: { '4': 'random' } }, '/w/4/c/8'],
    ['会話の表の形が違う', { workspaceId: 4, conversations: 'x' }, '/w/3/c/7'],
  ])('%s のときは、使わずに、先頭のワークスペース／全員のチャンネルへ（場面 ⑲）', async (_name, saved, expected) => {
    stubServer(twoWorkspaces)
    remember(1, saved)
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe(expected))
  })

  it('localStorage が使えない（例外を投げる）ときも、覚えていないものとして先頭へ着く（場面 ⑲）', async () => {
    stubServer(twoWorkspaces)
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('使えません')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('使えません')
    })
    renderApp('/')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

// ---- レビューで見つかった形（先に、落ちるテストを足してから直した） ----

describe('レビューで見つかった形', () => {
  // 名前ごとの合言葉の表を、普通のオブジェクトで持つと、「constructor」などの名前で、
  // 表にもとからある関数が出てきて、合言葉として送られてしまう（何回押しても作れない）。
  it.each(['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__'])(
    '名前が「%s」でも、合言葉を付けて送り、作れる',
    async (name) => {
      const user = userEvent.setup()
      const server = stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': listOf(),
        [NEW_WORKSPACE]: created(3, name, 7),
        'GET /api/workspaces/3': detailOf(3, name),
      })
      renderApp('/workspaces/new')

      await createWorkspace(user, name)

      await screen.findByRole('heading', { name: '# general' })
      const keys = sentKeys(server)
      expect(keys).toHaveLength(1)
      expect(typeof keys[0]).toBe('string')
      expect(keys[0]).toMatch(KEY_FORMAT)
    },
  )

  it('読み込み直しても、名前「constructor」には同じ合言葉を使う', async () => {
    const user = userEvent.setup()
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: networkDown,
    })
    renderApp('/workspaces/new')
    await createWorkspace(user, 'constructor')
    expect(await screen.findByRole('alert')).toHaveTextContent('送れませんでした')
    cleanup()

    renderApp('/workspaces/new')
    await user.click(await screen.findByRole('button', { name: '作る' }))
    await waitFor(() => expect(sentKeys(server)).toHaveLength(2))
    const keys = sentKeys(server)
    expect(keys[0]).toMatch(KEY_FORMAT)
    expect(keys[1]).toBe(keys[0])
  })

  // 覚えた場所のワークスペースが、もう開けなくなっていた（やめた・キックされた）とき、
  // 「最初の画面へ」を押すと、同じ「見つかりません。」に戻り続けていた。
  it('覚えた場所が「見つかりません。」になったあと、「最初の画面へ」で、開けるワークスペースに着く', async () => {
    const user = userEvent.setup()
    let listCalls = 0
    stubServer({
      'GET /api/me': loggedIn,
      // 1 回目は古い一覧（もう開けない 4 が入っている）。そのあとは、今の一覧。
      'GET /api/workspaces': () =>
        json(200, { workspaces: ++listCalls === 1 ? [ws(4, 'デザイン'), team] : [team] }),
      'GET /api/workspaces/4': notFound,
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    remember(1, { workspaceId: 4, conversations: { '4': 8 } })
    renderApp('/')

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    await user.click(screen.getByRole('link', { name: '最初の画面へ' }))

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })
})

// ---- 人が入れ替わった古い画面からの送信（C-11）----

// 送るときに付ける「この画面は誰のつもりか」の番号。Headers は、名前を小文字にして返す。
const EXPECTED_USER = 'x-raisechat-user'
const USER_CHANGED_ALERT = 'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。'
const userChanged: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })

function headersOf(server: ReturnType<typeof stubServer>, key: string): (string | undefined)[] {
  return server.calls.filter((c) => c.key === key).map((c) => c.headers[EXPECTED_USER])
}

describe('この画面が誰のつもりかを、サーバーに伝える（C-11）', () => {
  it('ログインしている間の呼び出しには、その人の番号を付ける', async () => {
    const user = userEvent.setup()
    const server = stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: created(3, '開発チーム', 7),
      'GET /api/workspaces/3': detailOf(3, '開発チーム'),
    })
    renderApp('/workspaces/new')

    await createWorkspace(user, '開発チーム')
    await screen.findByRole('heading', { name: '# general' })

    expect(headersOf(server, 'GET /api/workspaces')[0]).toBe('1')
    expect(headersOf(server, NEW_WORKSPACE)).toEqual(['1'])
    expect(headersOf(server, 'GET /api/workspaces/3')[0]).toBe('1')
  })

  it('ログインする前の呼び出しには、番号を付けない。ログインしたあとは付ける', async () => {
    const user = userEvent.setup()
    const server = stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': loggedIn, 'GET /api/workspaces': listOf() })
    renderApp('/login')

    await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await screen.findByLabelText('ワークスペースの名前')

    expect(headersOf(server, 'GET /api/me')).toEqual([undefined])
    expect(headersOf(server, 'POST /api/login')).toEqual([undefined])
    expect(headersOf(server, 'GET /api/workspaces')).toEqual(['1'])
  })

  it('ほかのタブで別の人がログインしたあと、古い画面で「作る」を押しても、作らない。新しい人の画面になり、前の人の名前は出ない', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' = 'taro'
    const server = stubServer({
      'GET /api/me': () => json(200, { user: who === 'taro' ? taro : jiro }),
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: userChanged,
    })
    renderApp('/workspaces/new')
    await typeName(user, '太郎の秘密の計画')

    // ほかのタブで、次郎がログインした。この画面は、まだ太郎のまま。
    who = 'jiro'
    await user.click(screen.getByRole('button', { name: '作る' }))

    // 新しい人の画面に作り直される。
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByText('山田 太郎')).not.toBeInTheDocument()
    expect(screen.getByLabelText('ワークスペースの名前')).toHaveValue('')
    expect(screen.queryByDisplayValue('太郎の秘密の計画')).not.toBeInTheDocument()
    // 送ったのは 1 回だけで、太郎の番号が付いていた（サーバーは、これを見て断った）。勝手に送り直さない。
    expect(headersOf(server, NEW_WORKSPACE)).toEqual(['1'])
    // 作り直したあとの呼び出しには、次郎の番号を付ける。
    await waitFor(() => expect(headersOf(server, 'GET /api/workspaces').at(-1)).toBe('2'))
  })

  it('断られたあと、誰がログインしているかを確かめられなかったときは、理由を出し、名前を残す', async () => {
    const user = userEvent.setup()
    let meCalls = 0
    const server = stubServer({
      'GET /api/me': (body, signal) => (++meCalls === 1 ? loggedIn(body) : networkDown(body, signal)),
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: userChanged,
    })
    renderApp('/workspaces/new')

    const input = await createWorkspace(user, '開発チーム')

    expect(await screen.findByRole('alert')).toHaveTextContent(USER_CHANGED_ALERT)
    expect(input).toHaveValue('開発チーム')
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
    expect(server.count(NEW_WORKSPACE)).toBe(1)
  })

  it('古い画面の「ログアウト」も、別の人をログアウトさせない。理由を出す', async () => {
    const user = userEvent.setup()
    let meCalls = 0
    const server = stubServer({
      'GET /api/me': (body, signal) => (++meCalls === 1 ? loggedIn(body) : networkDown(body, signal)),
      'GET /api/workspaces': listOf(),
      'POST /api/logout': userChanged,
    })
    renderApp('/workspaces/new')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(USER_CHANGED_ALERT)
    // 「ログアウトしました」の画面（ログインの画面）には移らない。
    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    expect(headersOf(server, 'POST /api/logout')).toEqual(['1'])
  })

  // ---- 差分の再レビューで見つかった形（先に、落ちるテストを足してから直した） ----

  it('「作る」の返事を待っている間に別の人に切り替わったら、返事が届いても、新しい人の画面を勝手に移さない', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' = 'taro'
    const slow = pending()
    const server = stubServer({
      'GET /api/me': () => json(200, { user: who === 'taro' ? taro : jiro }),
      'GET /api/workspaces': listOf(),
      [NEW_WORKSPACE]: slow.handler,
      'GET /api/workspaces/3': notFound,
    })
    renderApp('/workspaces/new')
    await createWorkspace(user, '開発チーム')

    // 返事が届く前に、ほかのタブで次郎がログインし、このタブに戻ってきた。
    who = 'jiro'
    await returnToTab()
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()

    // 太郎の送信の返事（太郎として作れた）が、あとから届く。
    slow.resolve(json(201, { workspace: team, general_conversation_id: 7 }))
    await settle()

    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
    expect(server.count('GET /api/workspaces/3')).toBe(0)
    // 作れたのは太郎のワークスペースなので、太郎の作りかけは片づいている（次に同じ名前で 2 つ目を作らない）。
    expect(sessionStorage.getItem('raisechat:new-workspace-draft:1')).toBeNull()
    expect(screen.queryByText('見つかりません。')).not.toBeInTheDocument()
    expect(screen.getByText('鈴木 次郎')).toBeInTheDocument()
  })

  it('「ログアウト」の返事を待っている間に別の人に切り替わったら、返事が届いても、新しい人をログインの画面に移さない', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' = 'taro'
    const slow = pending()
    stubServer({
      'GET /api/me': () => json(200, { user: who === 'taro' ? taro : jiro }),
      'GET /api/workspaces': listOf(),
      'POST /api/logout': slow.handler,
    })
    renderApp('/workspaces/new')
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    who = 'jiro'
    await returnToTab()
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()

    // 太郎のログアウトの返事（太郎の札は消えた）が、あとから届く。次郎は、ログインしたまま。
    slow.resolve(new Response(null, { status: 204 }))
    await settle()

    expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
    expect(screen.getByText('鈴木 次郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('「ログアウト」の返事より先に、確かめ直しが「ログインしていない」と気づいても、戻り先を付けない（自分でログアウトした）', async () => {
    const user = userEvent.setup()
    let online = true
    const slow = pending()
    const server = stubServer({
      'GET /api/me': (body) => (online ? loggedIn(body) : notLoggedIn(body)),
      'GET /api/workspaces': listOf(),
      'POST /api/logout': (body, signal) => {
        // サーバーは、もうログアウトさせた。返事だけが、まだ届いていない。
        online = false
        return slow.handler(body, signal)
      },
    })
    renderApp('/workspaces/new')
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    // ログアウトがサーバーに届いてから、このタブの確かめ直しを動かす。
    await waitFor(() => expect(server.count('POST /api/logout')).toBe(1))

    await returnToTab()

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
    expect(screen.queryByText(NEED_LOGIN)).not.toBeInTheDocument()

    slow.resolve(new Response(null, { status: 204 }))
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })

  it('前の人の「ログアウト」の返事を待っている間でも、新しい人のログインが切れたときは、その人の戻り先を付ける', async () => {
    const user = userEvent.setup()
    let who: 'taro' | 'jiro' | null = 'taro'
    const slow = pending()
    stubServer({
      'GET /api/me': (body) => (who === null ? notLoggedIn(body) : json(200, { user: who === 'taro' ? taro : jiro })),
      'GET /api/workspaces': listOf(),
      'POST /api/logout': slow.handler,
    })
    renderApp('/workspaces/new')
    // 太郎が「ログアウト」を押した。返事は、まだ届かない。
    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    // ほかのタブで次郎がログインし、このタブが次郎の画面になった。
    who = 'jiro'
    await returnToTab()
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()

    // 次郎のログインが切れた（次郎は、このタブで「ログアウト」を押していない）。
    who = null
    await returnToTab()

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fworkspaces%2Fnew&for=2'))
    expect(screen.getByText(NEED_LOGIN)).toBeInTheDocument()

    // 太郎の返事が、あとから届いても、変わらない。
    slow.resolve(new Response(null, { status: 204 }))
    await settle()
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fworkspaces%2Fnew&for=2'))
  })

  it('一覧の読み込みが「人が変わった」と断られ、確かめ直しても同じ人だったときは、理由を出し、もう一度試せる', async () => {
    const user = userEvent.setup()
    let listCalls = 0
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': (body) => (++listCalls === 1 ? userChanged(body) : listOf()(body)),
    })
    renderApp('/')

    expect(await screen.findByRole('alert')).toHaveTextContent(USER_CHANGED_ALERT)
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByLabelText('ワークスペースの名前')).toBeInTheDocument()
  })

  it('ワークスペースの読み込みが「人が変わった」と断られ、確かめ直しても同じ人だったときは、理由を出し、もう一度試せる', async () => {
    const user = userEvent.setup()
    let detailCalls = 0
    stubServer({
      'GET /api/me': loggedIn,
      'GET /api/workspaces': listOf(team),
      'GET /api/workspaces/3': (body) => (++detailCalls === 1 ? userChanged(body) : detailOf(3, '開発チーム')(body)),
    })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('alert')).toHaveTextContent(USER_CHANGED_ALERT)
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'もう一度試す' }))
    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
  })
})

// ---- 戻り先は、誰のものか（F-02）----

describe('ログインが切れた画面の戻り先は、同じ人にだけ使う（F-02）', () => {
  // 太郎が /w/3/c/7 を開いている間に、ほかのタブでログアウトされ、このタブがログインの画面に移るところまで進める。
  async function loggedOutAtTaroPlace(loginAs: typeof taro | typeof jiro) {
    let who: 'taro' | 'jiro' | null = 'taro'
    const server = stubServer({
      'GET /api/me': (body) => (who === null ? notLoggedIn(body) : json(200, { user: who === 'taro' ? taro : jiro })),
      'GET /api/workspaces': () => json(200, { workspaces: who === 'jiro' ? [ws(9, '別のチーム')] : [team] }),
      'GET /api/workspaces/3': (body) => (who === 'jiro' ? notFound(body) : detailOf(3, '開発チーム')(body)),
      'GET /api/workspaces/9': detailOf(9, '別のチーム', [general(11)]),
      'POST /api/login': () => {
        who = loginAs === taro ? 'taro' : 'jiro'
        return json(200, { user: loginAs })
      },
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })

    who = null
    await returnToTab()
    await screen.findByRole('heading', { name: 'ログイン' })
    return server
  }

  async function login(user: User, loginId: string) {
    await user.type(screen.getByLabelText('ユーザー ID'), loginId)
    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
  }

  it('ログインの画面に移るとき、戻り先に「誰のものか」を付ける。登録の画面へのリンクにも持ちこす', async () => {
    await loggedOutAtTaroPlace(taro)

    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fw%2F3%2Fc%2F7&for=1'))
    expect(screen.getByText(NEED_LOGIN)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '新規登録' })).toHaveAttribute('href', '/signup?next=%2Fw%2F3%2Fc%2F7&for=1')
  })

  it('同じ人がログインし直すと、元の場所に戻る', async () => {
    const user = userEvent.setup()
    await loggedOutAtTaroPlace(taro)

    await login(user, 'taro')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  })

  it('別の人がログインしたら、前の人の場所には行かず、その人の最初の画面に着く', async () => {
    const user = userEvent.setup()
    const server = await loggedOutAtTaroPlace(jiro)
    const before = server.count('GET /api/workspaces/3')

    await login(user, 'jiro')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/w/9/c/11'))
    // 前の人のワークスペースを、新しい人として開こうとしない（「見つかりません。」も出さない）。
    expect(server.count('GET /api/workspaces/3')).toBe(before)
    expect(screen.queryByText('見つかりません。')).not.toBeInTheDocument()
    expectGone('開発チーム')
  })

  it('ログインの画面を開いたままにしている間に、ほかのタブで別の人がログインしたときも、前の人の場所には行かない', async () => {
    let who: 'taro' | 'jiro' | null = 'taro'
    const server = stubServer({
      'GET /api/me': (body) => (who === null ? notLoggedIn(body) : json(200, { user: who === 'taro' ? taro : jiro })),
      'GET /api/workspaces': () => json(200, { workspaces: who === 'jiro' ? [ws(9, '別のチーム')] : [team] }),
      'GET /api/workspaces/3': (body) => (who === 'jiro' ? notFound(body) : detailOf(3, '開発チーム')(body)),
      'GET /api/workspaces/9': detailOf(9, '別のチーム', [general(11)]),
    })
    renderApp('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })
    who = null
    await returnToTab()
    await screen.findByRole('heading', { name: 'ログイン' })
    const before = server.count('GET /api/workspaces/3')

    who = 'jiro'
    await returnToTab()

    await expectLocation('/w/9/c/11')
    expect(server.count('GET /api/workspaces/3')).toBe(before)
  })

  it('自分で開いた場所（人の印がない戻り先）は、誰がログインしても使う', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': () => json(200, { user: jiro }),
      'GET /api/workspaces': listOf(ws(9, '別のチーム')),
      'GET /api/workspaces/9': detailOf(9, '別のチーム', [general(11), channel(12, 'zatsudan')]),
    })
    renderApp('/w/9/c/12')
    await screen.findByRole('heading', { name: 'ログイン' })
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fw%2F9%2Fc%2F12'))

    await login(user, 'jiro')

    await expectLocation('/w/9/c/12')
  })
})

// ---- 作りかけを覚えられないブラウザ（F-21）----

describe('作りかけを覚えられないとき（F-21）', () => {
  const CANNOT_REMEMBER = /このブラウザでは、作りかけを覚えておけません。/

  // タブの中の入れ物（sessionStorage）に書こうとすると、失敗するようにする。
  function breakStorage() {
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })
  }

  it('覚えられるときは、知らせを出さない', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf() })
    renderApp('/workspaces/new')

    await typeName(user, '開発チーム')

    expect(screen.queryByText(CANNOT_REMEMBER)).not.toBeInTheDocument()
  })

  it('開いたときから覚えられないなら、押す前から知らせを出す。それでも作れる', async () => {
    const user = userEvent.setup()
    const spy = breakStorage()
    try {
      const server = stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': listOf(),
        [NEW_WORKSPACE]: created(3, '開発チーム', 7),
        'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      })
      renderApp('/workspaces/new')

      await screen.findByLabelText('ワークスペースの名前')
      expect(screen.getByText(CANNOT_REMEMBER)).toBeInTheDocument()

      await createWorkspace(user, '開発チーム')
      expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
      expect(sentKeys(server)[0]).toMatch(KEY_FORMAT)
    } finally {
      spy.mockRestore()
    }
  })

  it('覚えられなくても、開いている間のやり直しは、同じ合言葉で送る', async () => {
    const user = userEvent.setup()
    const spy = breakStorage()
    try {
      let attempt = 0
      const server = stubServer({
        'GET /api/me': loggedIn,
        'GET /api/workspaces': listOf(),
        [NEW_WORKSPACE]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : created(3, '開発チーム', 7)(body)),
        'GET /api/workspaces/3': detailOf(3, '開発チーム'),
      })
      renderApp('/workspaces/new')

      await createWorkspace(user, '開発チーム')
      expect(await screen.findByRole('alert')).toHaveTextContent('送れませんでした')
      await user.click(screen.getByRole('button', { name: '作る' }))

      await screen.findByRole('heading', { name: '# general' })
      const keys = sentKeys(server)
      expect(keys).toHaveLength(2)
      expect(keys[1]).toBe(keys[0])
    } finally {
      spy.mockRestore()
    }
  })

  it('途中から覚えられなくなったら、そのときに知らせを出す', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': loggedIn, 'GET /api/workspaces': listOf() })
    renderApp('/workspaces/new')
    await typeName(user, '開発')
    expect(screen.queryByText(CANNOT_REMEMBER)).not.toBeInTheDocument()

    const spy = breakStorage()
    try {
      await user.type(screen.getByLabelText('ワークスペースの名前'), 'チーム')
      // 入力の途中で出る知らせなので、読み上げにも伝わる形（status）で出す。
      expect(await screen.findByRole('status')).toHaveTextContent(CANNOT_REMEMBER)
    } finally {
      spy.mockRestore()
    }

    // また覚えられるようになったら、次に入力したときに、知らせを消す。
    await user.type(screen.getByLabelText('ワークスペースの名前'), '2')
    await waitFor(() => expect(screen.queryByText(CANNOT_REMEMBER)).not.toBeInTheDocument())
    expect(sessionStorage.getItem('raisechat:new-workspace-draft:1')).toContain('開発チーム2')
  })
})
