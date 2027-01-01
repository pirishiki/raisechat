import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { request, REQUEST_TIMEOUT_MS } from './api/client.ts'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { appRoutes } from './appRoutes.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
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

async function fillLogin(user: ReturnType<typeof userEvent.setup>, id: string, password: string) {
  await user.type(await screen.findByLabelText('ユーザー ID'), id)
  await user.type(screen.getByLabelText('パスワード'), password)
}

async function fillSignup(user: ReturnType<typeof userEvent.setup>, id: string, name: string, password: string) {
  await user.type(await screen.findByLabelText('ユーザー ID'), id)
  await user.type(screen.getByLabelText('表示名'), name)
  await user.type(screen.getByLabelText('パスワード'), password)
}

// ---- テスト ----

describe('画面の行き先（C-01）', () => {
  it('サーバーの答えを待つ間は「読み込んでいます」と出す', () => {
    stubServer({ 'GET /api/me': pending().handler })
    renderApp('/')
    expect(screen.getByRole('status')).toHaveTextContent('読み込んでいます')
  })

  it('ログインしていない人が / を開くと、ログインの画面に移る', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/')
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })

  it('ログインしていない人が中の画面を開くと、戻り先つきでログインに移り、ログインしたら元の画面に戻る（場面 21）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': loggedIn })
    renderApp('/workspaces/new?from=test')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fworkspaces%2Fnew%3Ffrom%3Dtest'))
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new?from=test'))
  })

  it('戻り先が外のサイトなら無視して、普通の行き先に移る（場面 21）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': loggedIn })
    renderApp('/login?next=https%3A%2F%2Fwarui.example%2F')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it.each(['/login', '/signup'])('ログインしている人が %s を開くと、中の画面に移る（場面 22）', async (path) => {
    stubServer({ 'GET /api/me': loggedIn })
    renderApp(path)
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('ログインしている人が、ない場所を開くと「見つかりません」と出す', async () => {
    stubServer({ 'GET /api/me': loggedIn })
    renderApp('/doko-ka')
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
  })

  it('ログインしていない人が、ない場所を開くと、ログインの画面に移る', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/doko-ka')
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
  })

  it.each([
    ['サーバーに届かない', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['サーバーの中の失敗（500）', () => json(500, { code: 'internal', message: 'x' })],
    ['あいだの仕組みのエラー（502）', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
    ['成功なのに中身が読めない', () => new Response('<html></html>', { status: 200 })],
  ] satisfies [string, Handler][])(
    '%s ときは、ログインの画面に移さず、届かないことを出す。もう一度試せる',
    async (_name, failing) => {
      const user = userEvent.setup()
      let fail = true
      stubServer({ 'GET /api/me': (body) => (fail ? failing() : loggedIn(body)) })
      renderApp('/workspaces/new')

      expect(await screen.findByRole('alert')).toHaveTextContent('サーバーに届きません')
      expect(screen.queryByRole('heading', { name: 'ログイン' })).not.toBeInTheDocument()
      await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))

      fail = false
      await user.click(screen.getByRole('button', { name: 'もう一度試す' }))
      expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    },
  )
})

describe('新規登録（S-01・F-01）', () => {
  it('決まりと、パスワードを忘れたときの知らせを出す', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/signup')
    expect(await screen.findByText('パスワードを忘れると、自分で直す方法はありません。')).toBeInTheDocument()
    expect(screen.getByText(/半角の英小文字・数字・_ で 3〜20 文字/)).toBeInTheDocument()
    expect(screen.getByText(/1〜30 文字/)).toBeInTheDocument()
    expect(screen.getByText(/8〜72 文字/)).toBeInTheDocument()
  })

  it('パスワードは最初隠れていて、ボタンで見せる・隠すを切り替えられる。押しても送らない（A-09）', async () => {
    const user = userEvent.setup()
    const server = stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/signup')

    await fillSignup(user, 'taro', '山田 太郎', 'nagai-aikotoba-1')
    const password = screen.getByLabelText('パスワード')
    expect(password).toHaveAttribute('type', 'password')

    await user.click(screen.getByRole('button', { name: 'パスワードを表示する' }))
    expect(password).toHaveAttribute('type', 'text')
    // 見せている間も、ブラウザに直させない・入力は変わらない。
    expect(password).toHaveAttribute('spellcheck', 'false')
    expect(password).toHaveAttribute('autocapitalize', 'none')
    expect(password).toHaveAttribute('autocorrect', 'off')
    // パスワード管理の機能への目印と、決まりの読み上げは、見せている間も残る。
    expect(password).toHaveAttribute('autocomplete', 'new-password')
    expect(password).toHaveAccessibleDescription(/8〜72 文字/)
    expect(password).toHaveValue('nagai-aikotoba-1')

    await user.click(screen.getByRole('button', { name: 'パスワードを隠す' }))
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveValue('nagai-aikotoba-1')
    expect(server.count('POST /api/signup')).toBe(0)
  })

  it('見せたまま送ると、送る前に隠す。断られたら、パスワードを空にして理由を出す（A-09）', async () => {
    const user = userEvent.setup()
    // サーバーに届いた時点で、入力がどちらの形だったかを覚えておく。
    let typeWhenSent: string | null = null
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/signup': () => {
        typeWhenSent = screen.getByLabelText('パスワード').getAttribute('type')
        return json(422, { code: 'validation', message: 'x', fields: { password: 'パスワードの理由' } })
      },
    })
    renderApp('/signup')

    await fillSignup(user, 'taro', '山田 太郎', 'short')
    await user.click(screen.getByRole('button', { name: 'パスワードを表示する' }))
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('登録できませんでした。パスワードの理由')).toBeInTheDocument()
    expect(typeWhenSent).toBe('password')
    const password = screen.getByLabelText('パスワード')
    expect(password).toHaveValue('')
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveAttribute('aria-invalid', 'true')
    expect(password).toHaveFocus()
    expect(screen.getByRole('button', { name: 'パスワードを表示する' })).toBeInTheDocument()
  })

  it('登録すると、入力をそのまま送り、ログインした状態で中の画面に移る（場面 1）', async () => {
    const user = userEvent.setup()
    const server = stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': () => json(201, { user: taro }) })
    renderApp('/signup')

    // パスワードの前後の空白は、画面でも取らずに送る。
    await fillSignup(user, 'Taro', '山田 太郎', ' nagai aikotoba ')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
    expect(server.calls.find((c) => c.key === 'POST /api/signup')?.body).toEqual({
      login_id: 'Taro',
      display_name: '山田 太郎',
      password: ' nagai aikotoba ',
    })
  })

  it('決まりに合わないときは、理由を全部その入力の下に出し、パスワードだけ空にする（場面 3〜7）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/signup': () =>
        json(422, {
          code: 'validation',
          message: '入力を確かめてください',
          fields: { login_id: 'ID の理由', display_name: '表示名の理由', password: 'パスワードの理由' },
        }),
    })
    renderApp('/signup')

    await fillSignup(user, 'a', 'なまえ', 'short')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    // 理由は全部、上の枠の 1 つの文に入る（欄の下には足さない。Q-1051・Q-1062）。
    const alert = await screen.findByRole('alert')
    for (const reason of ['ID の理由', '表示名の理由', 'パスワードの理由']) {
      expect(alert).toHaveTextContent(reason)
    }

    const id = screen.getByLabelText('ユーザー ID')
    expect(id).toHaveValue('a')
    expect(id).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByLabelText('表示名')).toHaveValue('なまえ')
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
    // 最初に間違っている入力に移る。
    expect(id).toHaveFocus()
    // 送り終わったら、もう一度押せる。
    expect(screen.getByRole('button', { name: '登録する' })).toBeEnabled()
  })

  it('1 つだけ間違っているときは、その入力にだけ理由を出す（場面 4）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/signup': () => json(422, { code: 'validation', message: 'x', fields: { login_id: 'この ID はもう使われています。' } }),
    })
    renderApp('/signup')

    await fillSignup(user, 'taro', 'なまえ', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('登録できませんでした。この ID はもう使われています。')).toBeInTheDocument()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByLabelText('表示名')).toHaveAttribute('aria-invalid', 'false')
  })

  it('直して送り直すと、前の理由は消える', async () => {
    const user = userEvent.setup()
    let first = true
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/signup': () => {
        if (first) {
          first = false
          return json(422, { code: 'validation', message: 'x', fields: { password: 'パスワードの理由' } })
        }
        return json(201, { user: taro })
      },
    })
    renderApp('/signup')

    await fillSignup(user, 'taro', 'なまえ', 'short')
    await user.click(screen.getByRole('button', { name: '登録する' }))
    expect(await screen.findByText('登録できませんでした。パスワードの理由')).toBeInTheDocument()

    await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: '登録する' }))
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
  })

  it('送れなかったときは、そのことを出し、入力をパスワードも含めて残す（場面 10）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': () => Promise.reject(new TypeError('Failed to fetch')) })
    renderApp('/signup')

    await fillSignup(user, 'taro', 'なまえ', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('登録できませんでした。通信を確かめて、もう一度試してください。')
    expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
    expect(screen.getByLabelText('表示名')).toHaveValue('なまえ')
    expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
    expect(screen.getByRole('button', { name: '登録する' })).toBeEnabled()
  })

  it('サーバーの中の失敗（500）のときは、枠に「登録できませんでした。少ししてから…」と出し、入力を残す', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': () => json(500, { code: 'internal', message: 'サーバーでエラーが起きました。' }) })
    renderApp('/signup')

    await fillSignup(user, 'taro', 'なまえ', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('登録できませんでした。少ししてから、もう一度試してください。')
    expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
  })

  it('2 回押しても、送るのは 1 回だけ（場面 8）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': slow.handler })
    renderApp('/signup')

    await fillSignup(user, 'taro', 'なまえ', 'nagai-aikotoba-1')
    const button = screen.getByRole('button', { name: '登録する' })
    await user.dblClick(button)
    // Enter キーでも送れない。
    await user.type(screen.getByLabelText('パスワード'), '{Enter}')

    expect(server.count('POST /api/signup')).toBe(1)
    expect(screen.getByRole('button', { name: '登録しています…' })).toHaveAttribute('aria-disabled', 'true')

    slow.resolve(json(201, { user: taro }))
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
  })

  it('別のタブでログインしていたら、登録せずに中の画面に移る（場面 12）', async () => {
    const user = userEvent.setup()
    let isLoggedIn = false
    stubServer({
      'GET /api/me': (body) => (isLoggedIn ? loggedIn(body) : notLoggedIn(body)),
      'POST /api/signup': () => json(409, { code: 'already_logged_in', message: 'もうログインしています' }),
    })
    renderApp('/signup')

    await fillSignup(user, 'jiro', 'なまえ', 'nagai-aikotoba-1')
    isLoggedIn = true
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('表示名に HTML のタグを入れても、文字のまま出る（場面 11・C-10）', async () => {
    stubServer({ 'GET /api/me': () => json(200, { user: { ...taro, display_name: '<img src=x onerror=alert(1)>' } }) })
    renderApp('/workspaces/new')
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('ログインへのリンクに、戻り先を持ちこす', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/signup?next=%2Finvite%2Fabc')
    expect(await screen.findByRole('link', { name: 'ログイン' })).toHaveAttribute('href', '/login?next=%2Finvite%2Fabc')
  })
})

describe('ログイン（S-02・F-02）', () => {
  it('パスワードを見せる・隠すを切り替えられる。見せたまま送ると、送る前に隠す。送れなかったら、入力は残す（A-09）', async () => {
    const user = userEvent.setup()
    let mode: 'wrong' | 'down' = 'down'
    const typesWhenSent: (string | null)[] = []
    const server = stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': () => {
        typesWhenSent.push(screen.getByLabelText('パスワード').getAttribute('type'))
        if (mode === 'down') {
          throw new TypeError('Failed to fetch')
        }
        return json(401, { code: 'invalid_credentials', message: 'x' })
      },
    })
    renderApp('/login')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    const password = screen.getByLabelText('パスワード')
    expect(password).toHaveAttribute('type', 'password')
    await user.click(screen.getByRole('button', { name: 'パスワードを表示する' }))
    expect(password).toHaveAttribute('type', 'text')
    expect(password).toHaveAttribute('autocomplete', 'current-password')
    expect(password).toHaveAttribute('autocorrect', 'off')
    // 切り替えのボタンでは送らない。
    expect(server.count('POST /api/login')).toBe(0)

    // 送れなかったときは、入力は残る。見せ方は、送る前に隠した状態に戻っている。
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('ログインできませんでした。通信を確かめて、もう一度試してください。')
    expect(password).toHaveValue('nagai-aikotoba-1')
    expect(password).toHaveAttribute('type', 'password')

    // もう一度見せて送る。違ったときは、空にする。
    await user.click(screen.getByRole('button', { name: 'パスワードを表示する' }))
    expect(password).toHaveValue('nagai-aikotoba-1')
    mode = 'wrong'
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(password).toHaveValue(''))
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveFocus()
    // どちらの回も、サーバーに届いた時点で、もう隠れていた。
    expect(typesWhenSent).toEqual(['password', 'password'])
  })

  it('違うときは、どちらが違うかを言わない文を出し、パスワードだけ空にする（場面 14）', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': () => json(401, { code: 'invalid_credentials', message: 'x' }),
    })
    renderApp('/login')

    await fillLogin(user, 'taro', 'chigau-aikotoba')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('ユーザー ID かパスワードが違います。')
    expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
    expect(screen.getByLabelText('パスワード')).toHaveValue('')
    expect(screen.getByLabelText('パスワード')).toHaveFocus()
    // ログインの失敗の 401 では、ログインの画面にいるまま（行ったり来たりしない）。
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })

  it.each([
    [900, 15],
    [841, 15],
    [840, 14],
    [61, 2],
    [1, 1],
  ])('止められているときは、残り %d 秒を約 %d 分と出す（場面 16）', async (seconds, minutes) => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': () => json(429, { code: 'locked', message: 'x', retry_after_seconds: seconds }),
    })
    renderApp('/login')

    await fillLogin(user, 'taro', 'chigau-aikotoba')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      `間違いが続いたため、ログインを止めています。あと約 ${minutes} 分で、また試せます。`,
    )
  })

  it('送れなかったときは、そのことを出し、入力を残す', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': () => Promise.reject(new TypeError('Failed to fetch')) })
    renderApp('/login')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('ログインできませんでした。通信を確かめて、もう一度試してください。')
    expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
    expect(screen.getByRole('button', { name: 'ログイン' })).toBeEnabled()
  })

  // かたまり 5-2 の場面 11：サーバーが間違いの数を確かめられない（Redis に届かない）ときの 503。
  it('今はログインできないとき（503 login_unavailable）は、そのことを出し、入力を残して、もう一度押せる', async () => {
    const user = userEvent.setup()
    const server = stubServer({
      'GET /api/me': notLoggedIn,
      'POST /api/login': () => json(503, { code: 'login_unavailable', message: 'x' }),
    })
    renderApp('/login')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '今はログインできません。少ししてから、もう一度「ログイン」を押してください。',
    )
    // パスワードが違ったわけではないので、どちらの入力も消さない（もう一度押すだけですむ）。
    expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
    expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
    await waitFor(() => expect(currentLocation()).toBe('/login'))

    // 止まったままにならず、もう一度押すと、もう一度送る。
    await waitFor(() => expect(screen.getByRole('button', { name: 'ログイン' })).toHaveAttribute('aria-disabled', 'false'))
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await waitFor(() => expect(server.count('POST /api/login')).toBe(2))
  })

  it('2 回押しても、送るのは 1 回だけ（場面 23）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': slow.handler })
    renderApp('/login')

    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await user.dblClick(screen.getByRole('button', { name: 'ログイン' }))
    await user.type(screen.getByLabelText('パスワード'), '{Enter}')

    expect(server.count('POST /api/login')).toBe(1)
    slow.resolve(json(200, { user: taro }))
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
  })

  it('新規登録へのリンクに、戻り先を持ちこす', async () => {
    stubServer({ 'GET /api/me': notLoggedIn })
    renderApp('/login?next=%2Finvite%2Fabc')
    expect(await screen.findByRole('link', { name: '新規登録' })).toHaveAttribute('href', '/signup?next=%2Finvite%2Fabc')
  })
})

describe('ログアウト（F-02）', () => {
  it('ログアウトすると、戻り先なしでログインの画面に移る（場面 24）', async () => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': loggedIn, 'POST /api/logout': () => new Response(null, { status: 204 }) })
    renderApp('/workspaces/new')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })

  it('ログアウトのあと、同じ画面でログインし直せる', async () => {
    const user = userEvent.setup()
    stubServer({
      'GET /api/me': loggedIn,
      'POST /api/logout': () => new Response(null, { status: 204 }),
      'POST /api/login': loggedIn,
    })
    renderApp('/workspaces/new')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))
    await fillLogin(user, 'taro', 'nagai-aikotoba-1')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it.each([
    ['送れなかった', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['サーバーの中の失敗（500）', () => json(500, { code: 'internal', message: 'x' })],
  ] satisfies [string, Handler][])('%s ときは、ログアウトしたと見せず、そのことを出す', async (_name, failing) => {
    const user = userEvent.setup()
    stubServer({ 'GET /api/me': loggedIn, 'POST /api/logout': failing })
    renderApp('/workspaces/new')

    await user.click(await screen.findByRole('button', { name: 'ログアウト' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('ログアウトできませんでした')
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ログアウト' })).toBeEnabled()
  })

  it('2 回押しても、送るのは 1 回だけ（場面 26）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer({ 'GET /api/me': loggedIn, 'POST /api/logout': slow.handler })
    renderApp('/workspaces/new')

    await user.dblClick(await screen.findByRole('button', { name: 'ログアウト' }))
    expect(server.count('POST /api/logout')).toBe(1)

    slow.resolve(new Response(null, { status: 204 }))
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
  })

  it('どこかの呼び出しに「ログインしていない」と返ってきたら、確かめ直して、戻り先つきでログインの画面に移る（場面 25）', async () => {
    let isLoggedIn = true
    stubServer({ 'GET /api/me': (body) => (isLoggedIn ? loggedIn(body) : notLoggedIn(body)) })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    // ほかのタブでログアウトしたあと、この画面で何かを呼んだときに届く合図。
    isLoggedIn = false
    window.dispatchEvent(new Event('raisechat:unauthenticated'))

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login?next=%2Fworkspaces%2Fnew&for=1'))
  })

  it('「ログインしていない」の合図が古い呼び出しのもので、本当はログインしているなら、何も変えない', async () => {
    const server = stubServer({ 'GET /api/me': loggedIn })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    window.dispatchEvent(new Event('raisechat:unauthenticated'))

    await waitFor(() => expect(server.count('GET /api/me')).toBe(2))
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

describe('開いたままの画面（ほかのタブでの変化）', () => {
  const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }

  it('タブに戻ったとき、ほかのタブでログアウトしていたら、ログインの画面に移る', async () => {
    let isLoggedIn = true
    stubServer({ 'GET /api/me': (body) => (isLoggedIn ? loggedIn(body) : notLoggedIn(body)) })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    isLoggedIn = false
    await returnToTab()

    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
  })

  it('タブに戻ったとき、ほかのタブで別の人としてログインし直していたら、その人の表示に変わる', async () => {
    let current = taro
    stubServer({ 'GET /api/me': () => json(200, { user: current }) })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    current = jiro
    document.dispatchEvent(new Event('visibilitychange'))

    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()
    expect(screen.queryByText('山田 太郎')).not.toBeInTheDocument()
  })

  it('ログインの画面を開いたままのタブに戻ったとき、ほかのタブでログインしていたら、中の画面に移る', async () => {
    let isLoggedIn = false
    stubServer({ 'GET /api/me': (body) => (isLoggedIn ? loggedIn(body) : notLoggedIn(body)) })
    renderApp('/login')
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()

    isLoggedIn = true
    await returnToTab()

    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('タブに戻ったときの確かめ直しが失敗しても（通信が切れているだけ）、画面は変えない', async () => {
    let fail = false
    const server = stubServer({
      'GET /api/me': (body) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : loggedIn(body)),
    })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    fail = true
    await returnToTab()

    await waitFor(() => expect(server.count('GET /api/me')).toBe(2))
    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('ログインの直前に出した確かめ直しの古い答え（ログインしていない）が、ログインのあとに届いても、ログインしたままにする', async () => {
    const user = userEvent.setup()
    const slowMe = pending()
    let meCalls = 0
    stubServer({
      // 1 回目（最初の読み込み）はすぐ答える。2 回目（確かめ直し）は、あとで答える。
      'GET /api/me': (body) => (++meCalls === 1 ? notLoggedIn(body) : slowMe.handler(body)),
      'POST /api/login': loggedIn,
    })
    renderApp('/login')
    await fillLogin(user, 'taro', 'nagai-aikotoba-1')

    // 確かめ直しが出たあと、その答えが返る前にログインする。
    await returnToTab()
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    // 古い答えが、今ごろ届く。
    slowMe.resolve(json(401, { code: 'unauthenticated', message: 'x' }))
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(screen.getByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })

  it('ログインの画面を開いたままの別のタブからログインを送ったら、ログインし直さず、中の画面に移る', async () => {
    const user = userEvent.setup()
    let isLoggedIn = false
    stubServer({
      'GET /api/me': (body) => (isLoggedIn ? loggedIn(body) : notLoggedIn(body)),
      'POST /api/login': () => json(409, { code: 'already_logged_in', message: 'もうログインしています' }),
    })
    renderApp('/login')

    await fillLogin(user, 'jiro', 'nagai-aikotoba-1')
    isLoggedIn = true
    await user.click(screen.getByRole('button', { name: 'ログイン' }))

    // ログインしているのは、先にログインしていた人。
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
  })
})

describe('確かめ直しの細かい場面', () => {
  it.each([
    ['その間にログアウトされていた', notLoggedIn],
    ['確かめ直しが届かなかった', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] satisfies [string, Handler][])(
    'ログイン済みと言われて確かめ直したら %s ときは、入力を残して、もう一度押してもらう（ログイン）',
    async (_name, secondMe) => {
      const user = userEvent.setup()
      let meCalls = 0
      stubServer({
        'GET /api/me': (body) => (++meCalls === 1 ? notLoggedIn(body) : secondMe(body)),
        'POST /api/login': () => json(409, { code: 'already_logged_in', message: 'もうログインしています' }),
      })
      renderApp('/login')

      await fillLogin(user, 'taro', 'nagai-aikotoba-1')
      await user.click(screen.getByRole('button', { name: 'ログイン' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('もう一度「ログイン」を押してください')
      // 「読み込んでいます」や「サーバーに届きません」の画面に切り替えず、入力をそのまま残す。
      expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
      expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
      expect(screen.getByRole('button', { name: 'ログイン' })).toBeEnabled()
    },
  )

  it.each([
    ['その間にログアウトされていた', notLoggedIn],
    ['確かめ直しが届かなかった', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] satisfies [string, Handler][])(
    'ログイン済みと言われて確かめ直したら %s ときは、入力を残して、もう一度押してもらう（登録）',
    async (_name, secondMe) => {
      const user = userEvent.setup()
      let meCalls = 0
      stubServer({
        'GET /api/me': (body) => (++meCalls === 1 ? notLoggedIn(body) : secondMe(body)),
        'POST /api/signup': () => json(409, { code: 'already_logged_in', message: 'もうログインしています' }),
      })
      renderApp('/signup')

      await fillSignup(user, 'taro', 'なまえ', 'nagai-aikotoba-1')
      await user.click(screen.getByRole('button', { name: '登録する' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('もう一度「登録する」を押してください')
      expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
      expect(screen.getByLabelText('表示名')).toHaveValue('なまえ')
      expect(screen.getByLabelText('パスワード')).toHaveValue('nagai-aikotoba-1')
    },
  )

  it('/api/me の「ログインしていない」では合図を出さない（確かめ直しが、自分の答えでまた動いて回り続けない）', async () => {
    const server = stubServer({ 'GET /api/me': notLoggedIn })
    const dispatched = vi.spyOn(window, 'dispatchEvent')
    renderApp('/login')
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()

    await returnToTab()
    await waitFor(() => expect(server.count('GET /api/me')).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 最初の読み込み＋ focus の 1 回だけ。
    expect(server.count('GET /api/me')).toBe(2)
    expect(dispatched.mock.calls.filter(([event]) => event.type === 'raisechat:unauthenticated')).toHaveLength(0)
  })

  it('ほかの呼び出しの「ログインしていない」では、合図を出す', async () => {
    const dispatched = vi.spyOn(window, 'dispatchEvent')
    stubServer({ 'POST /api/somewhere': notLoggedIn })
    const result = await request('POST', '/api/somewhere', {})
    expect(result.ok).toBe(false)
    expect(dispatched.mock.calls.filter(([event]) => event.type === 'raisechat:unauthenticated')).toHaveLength(1)
  })

  it('「サーバーに届きません」の表示中にタブに戻っても、表示を勝手に変えない', async () => {
    let fail = true
    const server = stubServer({
      'GET /api/me': (body) => (fail ? Promise.reject(new TypeError('Failed to fetch')) : loggedIn(body)),
    })
    renderApp('/workspaces/new')
    expect(await screen.findByRole('alert')).toHaveTextContent('サーバーに届きません')

    fail = false
    await returnToTab()
    await waitFor(() => expect(server.count('GET /api/me')).toBe(2))
    await new Promise((resolve) => setTimeout(resolve, 50))

    // 自分で「もう一度試す」を押すまで、そのまま。
    expect(screen.getByRole('alert')).toHaveTextContent('サーバーに届きません')
  })

  it('最初の読み込み中にタブに戻っても、最初の読み込みの答えで画面が決まる', async () => {
    const first = pending()
    let meCalls = 0
    stubServer({ 'GET /api/me': (body) => (++meCalls === 1 ? first.handler(body) : notLoggedIn(body)) })
    renderApp('/workspaces/new')
    expect(screen.getByRole('status')).toHaveTextContent('読み込んでいます')

    // 確かめ直し（2 回目の呼び出し）は「ログインしていない」と答えるが、読み込み中なので何も変えない。
    await returnToTab()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.getByRole('status')).toHaveTextContent('読み込んでいます')

    first.resolve(json(200, { user: taro }))
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
  })

  it('確かめ直しが 2 つ続けて出たら、あとのほうの答えだけを使う', async () => {
    const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
    const slow = pending()
    let meCalls = 0
    stubServer({
      'GET /api/me': (body) => {
        meCalls++
        if (meCalls === 1) return loggedIn(body)
        if (meCalls === 2) return slow.handler(body)
        return json(200, { user: jiro })
      },
    })
    renderApp('/workspaces/new')
    expect(await screen.findByText('山田 太郎')).toBeInTheDocument()

    await returnToTab() // 1 つ目（遅い）
    await returnToTab() // 2 つ目（すぐ答える）
    expect(await screen.findByText('鈴木 次郎')).toBeInTheDocument()

    // 1 つ目の古い答え（ログインしていない）が、あとから届く。
    slow.resolve(json(401, { code: 'unauthenticated', message: 'x' }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.getByText('鈴木 次郎')).toBeInTheDocument()
  })

  it('ログアウトの直前に出した確かめ直しの古い答え（ログインしている）が、ログアウトのあとに届いても、ログアウトしたままにする', async () => {
    const user = userEvent.setup()
    const slow = pending()
    let meCalls = 0
    stubServer({
      'GET /api/me': (body) => (++meCalls === 1 ? loggedIn(body) : slow.handler(body)),
      'POST /api/logout': () => new Response(null, { status: 204 }),
    })
    renderApp('/workspaces/new')
    const button = await screen.findByRole('button', { name: 'ログアウト' })

    await returnToTab()
    await user.click(button)
    expect(await screen.findByRole('heading', { name: 'ログイン' })).toBeInTheDocument()

    slow.resolve(json(200, { user: taro }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.getByRole('heading', { name: 'ログイン' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe('/login'))
  })
})

describe('返事が来ないとき', () => {
  // 止める合図が来るまで、返事をしないサーバー。
  function hangingFetch() {
    return vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('やめました', 'AbortError'))
          })
        }),
    )
  }

  it('時間切れになったら、届かなかったときと同じ結果を返す（いつまでも待たない）', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('fetch', hangingFetch())
      const promise = request('POST', '/api/login', {})
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1)
      let settled = false
      void promise.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await expect(promise).resolves.toEqual({ ok: false, error: { kind: 'network' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('呼ぶ側がやめたときは、時間切れとは分けて、やめたことをそのまま知らせる', async () => {
    vi.stubGlobal('fetch', hangingFetch())
    const controller = new AbortController()
    const promise = request('GET', '/api/me', undefined, controller.signal)
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('もうやめてある合図を渡されたら、すぐにやめる', async () => {
    vi.stubGlobal('fetch', hangingFetch())
    const controller = new AbortController()
    controller.abort()
    // fetch は、もう止まっている合図を受け取ると、すぐ失敗する。偽物でも同じ動きにする。
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
        init?.signal?.aborted === true
          ? Promise.reject(new DOMException('やめました', 'AbortError'))
          : new Promise<Response>(() => {}),
      ),
    )
    await expect(request('GET', '/api/me', undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('思わぬ失敗の受け止め', () => {
  it('画面の部品が失敗しても、真っ白にせず、最初の画面へのリンクを出す', () => {
    // React が失敗をブラウザの記録に書くので、テストの出力をよごさないように止める。
    vi.spyOn(console, 'error').mockImplementation(() => {})
    function Broken(): never {
      throw new Error('わざと失敗')
    }
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    )
    expect(screen.getByRole('alert')).toHaveTextContent('画面の表示に失敗しました')
    expect(screen.getByRole('link', { name: '最初の画面を開く' })).toHaveAttribute('href', '/')
  })

  it('データのルーターの中で失敗しても、ルーターの失敗の画面ではなく、同じ ErrorBoundary の画面を出す（Q-226）', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    function Broken(): never {
      throw new Error('わざと失敗')
    }
    // 本物（main.tsx）と同じ行き先の組み立て（appRoutes）を使う。
    const router = createMemoryRouter(appRoutes(<Broken />), { initialEntries: ['/w/1'] })
    render(<RouterProvider router={router} />)
    expect(screen.getByRole('alert')).toHaveTextContent('画面の表示に失敗しました')
    expect(screen.getByRole('link', { name: '最初の画面を開く' })).toHaveAttribute('href', '/')
  })

  it.each(['/.//warui.example', '/%2e//warui.example', '//warui.example', 'https://warui.example/'])(
    'ログインしている人が、わなの戻り先 %s つきのログインの画面を開いても、中の画面に移るだけ',
    async (next) => {
      stubServer({ 'GET /api/me': loggedIn })
      renderApp(`/login?next=${encodeURIComponent(next)}`)
      expect(await screen.findByText('山田 太郎')).toBeInTheDocument()
      await waitFor(() => expect(currentLocation()).toBe('/workspaces/new'))
    },
  )
})
