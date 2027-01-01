import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'
import {
  currentLocation,
  json,
  loggedIn,
  pending,
  renderApp,
  stubServer,
  taro,
  type Handler,
  returnToTab,
} from './test/helpers.tsx'

// 「かたまり 5：招待リンク」のうち、オーナーの側の画面のテスト（F-24・F-31・S-05 の「設定」の入り口・S-07）。
// 設計書（機能定義書の「F-24・F-31 招待」と画面設計書の S-07）の約束だけを見て書いている。

// ---- 手伝いの部品 ----

const jiro = { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }
type Me = typeof taro

const SETTINGS = '/w/3/settings'
const LIST = 'GET /api/workspaces/3/invites'
const CREATE = 'POST /api/workspaces/3/invites'
const revokeKey = (id: number) => `POST /api/workspaces/3/invites/${id}/revoke`

// 43 文字のリンクの文字。1 つ目・2 つ目・3 つ目。
const TOKEN_1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const TOKEN_2 = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwV'
const TOKEN_3 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V'

const CONFIRM_TEXT = 'このリンクを無効にしますか？ 渡した相手は入れなくなります。'
const SEND_FAILED = '『開発チーム』の招待リンク（…bCdE）を無効にできませんでした。通信を確かめて、もう一度試してください。'
// 「新しいリンクを作る」だけは、近くの「無効にする」と取りちがえないように、押すボタンの名前を入れる（L-105）。
const CREATE_SEND_FAILED = '『開発チーム』の招待リンクを作れませんでした。通信を確かめて、もう一度試してください。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const USER_CHANGED_ALERT = 'ログインしている人が変わっています。画面が切り替わらないときは、読み込み直してください。'
const LIMIT_MESSAGE = '使えるリンクは 10 個までです。古いものを無効にしてください'
const COPY_FAILED = '『開発チーム』の招待リンク（…bCdE）をコピーできませんでした。リンクを選んで、コピーしてください。'

const team = { id: 3, name: '開発チーム' }
const generalChannel = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 }

function detailOf(isOwner: boolean): Handler {
  return () => json(200, { workspace: team, conversations: [generalChannel], is_owner: isOwner })
}

const notFound: Handler = () => json(404, { code: 'not_found', message: '見つかりません' })
const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const userChanged: Handler = () => json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })

// 偽物のサーバーが持っている、リンクの表。期限は「いつまで」を持ち、返事のたびに残りの秒数を出す
// （本物のサーバーと同じように、期限が切れたものは返さない）。
type StoredInvite = { id: number; token: string; expiresAtMs: number }

function remainingOf(expiresAtMs: number): number {
  return Math.floor((expiresAtMs - Date.now()) / 1000)
}

function view(invite: StoredInvite) {
  return {
    id: invite.id,
    token: invite.token,
    expires_at: new Date(invite.expiresAtMs).toISOString(),
    remaining_seconds: remainingOf(invite.expiresAtMs),
  }
}

function stored(id: number, token: string, remainingSeconds = 604800): StoredInvite {
  return { id, token, expiresAtMs: Date.now() + remainingSeconds * 1000 }
}

// リンクの一覧・作る・無効にする、を表の上で動かす偽物。新しいものが先頭。
function inviteServer(initial: StoredInvite[]) {
  const table = { invites: [...initial] }
  const handlers = {
    [LIST]: () =>
      json(200, { invites: table.invites.filter((i) => remainingOf(i.expiresAtMs) > 0).map(view) }),
    [CREATE]: () => {
      const made = stored(table.invites.length + 10, TOKEN_2)
      table.invites.unshift(made)
      return json(201, { invite: view(made) })
    },
  }
  // 無効にする：表から外し、204 を返す（もうないものでも 204）。
  const revokeHandlers = Object.fromEntries(
    [1, 2, 3, 4, 10, 11, 12].map((id) => [
      revokeKey(id),
      () => {
        table.invites = table.invites.filter((i) => i.id !== id)
        return new Response(null, { status: 204 })
      },
    ]),
  )
  return { table, handlers: { ...handlers, ...revokeHandlers } as Record<string, () => Response> }
}

// 設定の画面を開くための、いつもの偽物（オーナーの人）。
function ownerBase(extra: Record<string, Handler> = {}) {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': detailOf(true),
    ...extra,
  }
}

type User = ReturnType<typeof userEvent.setup>

// 一覧の中の「リンクの入力」（書き換えられない入力）。上から順。
function linkInputs() {
  return screen.queryAllByRole('textbox', { name: '招待リンク' }) as HTMLInputElement[]
}

function linkValues() {
  return linkInputs().map((input) => input.value)
}

function urlOf(token: string) {
  return `${window.location.origin}/invite/${token}`
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

// 設定の画面を開き、リンクの一覧が出るのを待つ。
async function openSettings() {
  renderApp(SETTINGS)
  await screen.findByRole('heading', { name: '開発チーム の設定' })
}

// 確かめの文を含む「その行」のかたまりを探す。行の作りに頼らず、「文」と「やめる」を一緒に持つ一番内側の親を使う。
function confirmArea(): HTMLElement {
  let node: HTMLElement | null = screen.getByText(CONFIRM_TEXT)
  while (node !== null) {
    const buttons = Array.from(node.querySelectorAll('button')).filter((b) => b.textContent === 'やめる')
    if (buttons.length > 0) {
      return node
    }
    node = node.parentElement
  }
  throw new Error('確かめの行が見つかりません')
}

// 確かめの中の、「無効にする」と「やめる」のボタン（設計書の並び：「無効にする」「やめる」）。
function confirmButtons(): { revoke: HTMLElement; cancel: HTMLElement } {
  const buttons = Array.from(confirmArea().querySelectorAll('button'))
  const cancelIndex = buttons.findIndex((b) => b.textContent === 'やめる')
  return { revoke: buttons[cancelIndex - 1], cancel: buttons[cancelIndex] }
}

// 一覧の上から n 番目のリンクの「無効にする」を押して、確かめを出す。
async function openConfirm(user: User, index = 0) {
  await user.click(screen.getAllByRole('button', { name: '無効にする' })[index])
  await screen.findByText(CONFIRM_TEXT)
}

// 無効にするところまで通して押す。確かめが開いたままなら、そのまま確かめを押す（失敗したあとの、やり直し）。
async function pressRevoke(user: User, index = 0) {
  if (screen.queryByText(CONFIRM_TEXT) === null) {
    await openConfirm(user, index)
  }
  await user.click(confirmButtons().revoke)
}

// コピーの偽物。user-event は setup のときに自前の clipboard を入れるので、その「あとで」入れ替える。
function installClipboard(writeText: (text: string) => Promise<void> | undefined) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 場面 10：オーナーでない人 ----

describe('設定への入り口と、オーナーでない人（S-05・S-07・C-02・C-03）', () => {
  it('オーナーには、一覧の列に「設定」のリンクが出て、押すと設定の画面に移る（入り口）', async () => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    stubServer(ownerBase(handlers))
    renderApp('/w/3/c/7')

    const link = await screen.findByRole('link', { name: '設定' })
    expect(link).toHaveAttribute('href', '/w/3/settings')

    await user.click(link)
    expect(await screen.findByRole('heading', { name: '開発チーム の設定' })).toBeInTheDocument()
    await waitFor(() => expect(currentLocation()).toBe(SETTINGS))
  })

  it('is_owner が false の人には「設定」を出さない（場面 10）', async () => {
    stubServer({ ...ownerBase(), 'GET /api/workspaces/3': detailOf(false) })
    renderApp('/w/3/c/7')

    expect(await screen.findByRole('heading', { name: '# general' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '設定' })).not.toBeInTheDocument()
  })

  it('is_owner が false の人が設定の場所を直接開いたら「見つかりません」。リンクの呼び出しはしない（場面 10）', async () => {
    const server = stubServer({ ...ownerBase(), 'GET /api/workspaces/3': detailOf(false) })
    renderApp(SETTINGS)

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    await settle()
    expect(server.calls.filter((c) => c.key.includes('/invites'))).toHaveLength(0)
    expect(screen.queryByRole('heading', { name: '開発チーム の設定' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '新しいリンクを作る' })).not.toBeInTheDocument()
  })

  it('メンバーでないワークスペース（GET /api/workspaces/3 が 404）の設定を開いても「見つかりません」。リンクの呼び出しはしない（場面 10）', async () => {
    const server = stubServer({ ...ownerBase(), 'GET /api/workspaces/3': notFound })
    renderApp(SETTINGS)

    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    await settle()
    expect(server.calls.filter((c) => c.key.includes('/invites'))).toHaveLength(0)
  })
})

// ---- 設定の画面の中身 ----

describe('設定の画面（S-07）', () => {
  it('見出し・「戻る」・「招待リンク」のまとまり・説明の文・「新しいリンクを作る」が出る', async () => {
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    stubServer(ownerBase(handlers))
    await openSettings()

    expect(screen.getByRole('link', { name: '戻る' })).toHaveAttribute('href', '/w/3')
    expect(screen.getByRole('heading', { name: '招待リンク' })).toBeInTheDocument()
    expect(
      screen.getByText('リンクを渡した人が、このワークスペースに参加できます。期限は 7 日で、何人でも使えます。使えるリンクは 10 個までです。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新しいリンクを作る' })).toBeEnabled()
  })

  it('リンクは、書き換えられない入力に、全部の形で出る。残りの文と「コピー」「無効にする」が付く', async () => {
    const { handlers } = inviteServer([stored(2, TOKEN_2, 18000), stored(1, TOKEN_1)])
    stubServer(ownerBase(handlers))
    await openSettings()

    await waitFor(() => expect(linkInputs()).toHaveLength(2))
    // 新しい順（サーバーが返した順のまま）。
    expect(linkValues()).toEqual([urlOf(TOKEN_2), urlOf(TOKEN_1)])
    linkInputs().forEach((input) => expect(input).toHaveAttribute('readonly'))
    expect(screen.getByText('残り 5 時間')).toBeInTheDocument()
    expect(screen.getByText('残り 7 日')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'コピー' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '無効にする' })).toHaveLength(2)
    expect(screen.queryByText('使えるリンクはありません。')).not.toBeInTheDocument()
  })

  it('リンクが 0 個のときは「使えるリンクはありません。」を出す', async () => {
    stubServer(ownerBase({ [LIST]: () => json(200, { invites: [] }) }))
    await openSettings()

    expect(await screen.findByText('使えるリンクはありません。')).toBeInTheDocument()
    expect(linkInputs()).toHaveLength(0)
  })

  it('リンクの呼び出しには、人の番号を付ける（C-11）', async () => {
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(ownerBase(handlers))
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    expect(server.calls.find((c) => c.key === LIST)?.headers['x-raisechat-user']).toBe('1')
  })
})

// ---- 残りの長さ ----

describe('残りの長さ（F-24）', () => {
  it.each([
    // 日と時間の端数は、切り上げる（機能定義書の F-24・F-31）。
    [604800, '残り 7 日'],
    // 作って 1 秒たっても「7 日」のまま（切り捨てだと「6 日」になってしまう）。
    [604799, '残り 7 日'],
    [518400, '残り 6 日'],
    [172800, '残り 2 日'],
    [86401, '残り 2 日'],
    // ちょうど 1 日からは、時間で出す。
    [86400, '残り 24 時間'],
    [86399, '残り 24 時間'],
    [18000, '残り 5 時間'],
    [17999, '残り 5 時間'],
    [3601, '残り 2 時間'],
    // ちょうど 1 時間からは「1 時間未満」。
    [3600, '残り 1 時間未満'],
    [3599, '残り 1 時間未満'],
    [60, '残り 1 時間未満'],
  ])('残り %d 秒は「%s」', async (seconds, text) => {
    // 読み込んでから表示するまでに数秒かかっても境目をまたがないよう、
    // 返事の中の remaining_seconds をそのまま使う（サーバーが決めた値で決める）。
    stubServer(
      ownerBase({
        [LIST]: () =>
          json(200, {
            invites: [
              {
                id: 1,
                token: TOKEN_1,
                expires_at: new Date(Date.now() + seconds * 1000).toISOString(),
                remaining_seconds: seconds,
              },
            ],
          }),
      }),
    )
    await openSettings()

    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('開いている間に 1 分たつと残りが直り、期限が切れたリンクは一覧から消える', async () => {
    // 実際の時間でも進みながら、こちらからも時計を進められるようにする（既存のテストの流儀）。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // 期限は、一覧を初めて読んだ瞬間から数える（画面設計書 5・L-73）。前は、開く前に期限を決めていたので、
    // 開くのに本物の時間がかかると、30 秒のリンクが確かめる前に消えることがあった。
    // 偽の時計は、一覧が出たあとで止める（読み込みの途中で止めると、読み込みの待ちが流れずに止まる）。
    // 止めるまでのずれが 30 秒をこえる前に、テストの時間切れが来る。
    const { table, handlers } = inviteServer([])
    const list = handlers[LIST]!
    let first = true
    stubServer(
      ownerBase({
        ...handlers,
        [LIST]: () => {
          if (first) {
            first = false
            table.invites = [stored(1, TOKEN_1, 3660), stored(2, TOKEN_2, 30)]
          }
          return list()
        },
      }),
    )
    const clock = await freezeWhen(async () => {
      await openSettings()
      await screen.findByText('残り 2 時間')
      freezeNow()
    })

    // 1 時間 1 分：時間で出る（切り上げて 2 時間）。30 秒：1 時間未満。
    expect(screen.getByText('残り 2 時間')).toBeInTheDocument()
    expect(screen.getByText('残り 1 時間未満')).toBeInTheDocument()
    expect(linkValues()).toEqual([urlOf(TOKEN_1), urlOf(TOKEN_2)])

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000)
    })
    clock.resume()

    // 1 時間 1 分から 2 分たった（59 分）ので「1 時間未満」に変わる。30 秒のものは消える。
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
    expect(screen.getByText('残り 1 時間未満')).toBeInTheDocument()
    expect(screen.queryByText('残り 2 時間')).not.toBeInTheDocument()
  })
})

// ---- 場面 1：作る ----

describe('新しいリンクを作る（F-24）', () => {
  it.each([201, 200])('作れたら（%d）、一覧の一番下に出る。合言葉（client_key）を付けて送る（場面 1）', async (status) => {
    const user = userEvent.setup()
    const { table, handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(
      ownerBase({
        ...handlers,
        [CREATE]: () => {
          const made = stored(10, TOKEN_2)
          table.invites.unshift(made)
          return json(status, { invite: view(made) })
        },
      }),
    )
    await openSettings()
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1), urlOf(TOKEN_2)]))
    expect(server.count(CREATE)).toBe(1)
    const body = server.calls.find((c) => c.key === CREATE)?.body as { client_key: string }
    expect(typeof body.client_key).toBe('string')
    expect(body.client_key).not.toBe('')
    // 失敗の文は出ない（作れた知らせだけが、上の枠に出る）。
    expect(document.querySelectorAll('.alert-box')).toHaveLength(0)
  })

  it('0 個のときに作ると、「使えるリンクはありません。」が消えて、リンクが出る（場面 1）', async () => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([])
    stubServer(ownerBase(handlers))
    await openSettings()
    await screen.findByText('使えるリンクはありません。')

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    expect(screen.queryByText('使えるリンクはありません。')).not.toBeInTheDocument()
  })

  it('11 個目で 409 invite_limit のときは、サーバーの文を出す。一覧は変えない（場面 イ）', async () => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    stubServer(
      ownerBase({ ...handlers, [CREATE]: () => json(409, { code: 'invite_limit', message: LIMIT_MESSAGE }) }),
    )
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(LIMIT_MESSAGE)
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
    expect(screen.getByRole('button', { name: '新しいリンクを作る' })).toBeEnabled()
  })
})

// ---- 場面 15：2 回押しと合言葉 ----

describe('「新しいリンクを作る」の 2 回押しと合言葉（C-04）', () => {
  it('続けて 2 回押しても、POST は 1 回だけ（場面 15）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { handlers } = inviteServer([])
    const server = stubServer(ownerBase({ ...handlers, [CREATE]: slow.handler }))
    await openSettings()
    await screen.findByText('使えるリンクはありません。')

    await user.dblClick(screen.getByRole('button', { name: '新しいリンクを作る' }))
    expect(server.count(CREATE)).toBe(1)

    slow.resolve(json(201, { invite: view(stored(10, TOKEN_2)) }))
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    expect(server.count(CREATE)).toBe(1)
  })

  it('届かなかったあとにもう一度押すと同じ合言葉。成功したあとに押すと別の合言葉（場面 15・27）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const { handlers } = inviteServer([])
    const server = stubServer(
      ownerBase({
        ...handlers,
        [CREATE]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : handlers[CREATE]()),
      }),
    )
    await openSettings()
    await screen.findByText('使えるリンクはありません。')
    const keys = () => server.calls.filter((c) => c.key === CREATE).map((c) => (c.body as { client_key: string }).client_key)

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(CREATE_SEND_FAILED)
    expect(screen.getByRole('button', { name: '新しいリンクを作る' })).toBeEnabled()
    expect(linkInputs()).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(linkInputs()).toHaveLength(1))
    expect(keys()).toHaveLength(2)
    expect(keys()[1]).toBe(keys()[0])

    // 成功したあとの「作る」は、新しいリンクのつもり。別の合言葉で送る。
    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(keys()).toHaveLength(3))
    expect(keys()[2]).not.toBe(keys()[0])
  })

  it('409 client_key_used のときは、理由を出し、次に押したら別の合言葉で送る（場面 15）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const { handlers } = inviteServer([])
    const server = stubServer(
      ownerBase({
        ...handlers,
        [CREATE]: () =>
          ++attempt === 1
            ? json(409, { code: 'client_key_used', message: 'この操作はもう使われています。もう一度押してください。' })
            : json(201, { invite: view(stored(10, TOKEN_2)) }),
      }),
    )
    await openSettings()
    await screen.findByText('使えるリンクはありません。')

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))

    await waitFor(() => expect(linkInputs()).toHaveLength(1))
    const keys = server.calls.filter((c) => c.key === CREATE).map((c) => (c.body as { client_key: string }).client_key)
    expect(keys).toHaveLength(2)
    expect(keys[1]).not.toBe(keys[0])
  })
})

// ---- 場面 2：コピー ----

describe('コピー（S-07）', () => {
  it('「コピー」を押すと、そのリンクの全体を clipboard に書き、「コピーしました」を 1 つだけ出す（場面 2）', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn(() => Promise.resolve())
    const { handlers } = inviteServer([stored(2, TOKEN_2), stored(1, TOKEN_1)])
    stubServer(ownerBase(handlers))
    installClipboard(writeText)
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(2))

    await user.click(screen.getAllByRole('button', { name: 'コピー' })[1])

    expect(await screen.findByText('コピーしました')).toBeInTheDocument()
    expect(screen.getAllByText('コピーしました')).toHaveLength(1)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(urlOf(TOKEN_1))
    expect(screen.queryByText(COPY_FAILED)).not.toBeInTheDocument()
  })

  it.each([
    ['書き込みが断られた', () => installClipboard(() => Promise.reject(new DOMException('断られました', 'NotAllowedError')))],
    ['コピーの仕組みがない', () => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })],
  ])('コピーできない（%s）ときは、リンクを選んでコピーしてもらう文を出す。「コピーしました」は出さない（場面 2）', async (_name, breakClipboard) => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    stubServer(ownerBase(handlers))
    breakClipboard()
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    await user.click(screen.getByRole('button', { name: 'コピー' }))

    expect(await screen.findByText(COPY_FAILED)).toBeInTheDocument()
    expect(screen.queryByText('コピーしました')).not.toBeInTheDocument()
  })
})

// ---- 場面 17：無効にする ----

describe('リンクを無効にする（Q-44）', () => {
  it('「無効にする」を押すと、その行で確かめる。「やめる」で元に戻り、POST は送らない（場面 17）', async () => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([stored(2, TOKEN_2), stored(1, TOKEN_1)])
    const server = stubServer(ownerBase(handlers))
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(2))

    await openConfirm(user, 0)
    expect(screen.getAllByText(CONFIRM_TEXT)).toHaveLength(1)

    await user.click(confirmButtons().cancel)

    expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument()
    expect(linkValues()).toEqual([urlOf(TOKEN_2), urlOf(TOKEN_1)])
    expect(screen.getAllByRole('button', { name: '無効にする' })).toHaveLength(2)
    expect(server.count(revokeKey(2))).toBe(0)
    expect(server.count(revokeKey(1))).toBe(0)
  })

  it('確かめの「無効にする」で POST を 1 回送り（本文なし）、そのリンクが「無効にしました」になる（場面 17）', async () => {
    const user = userEvent.setup()
    const { handlers } = inviteServer([stored(2, TOKEN_2), stored(1, TOKEN_1)])
    const server = stubServer(ownerBase(handlers))
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(2))

    await pressRevoke(user, 0)

    await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
    expect(linkValues()).toEqual([urlOf(TOKEN_2), urlOf(TOKEN_1)])
    expect(server.count(revokeKey(2))).toBe(1)
    expect(server.calls.find((c) => c.key === revokeKey(2))?.body).toBeUndefined()
    expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('確かめの「無効にする」を続けて 2 回押しても、POST は 1 回だけ（場面 17）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(ownerBase({ ...handlers, [revokeKey(1)]: slow.handler }))
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))
    await openConfirm(user, 0)

    await user.dblClick(confirmButtons().revoke)
    expect(server.count(revokeKey(1))).toBe(1)

    slow.resolve(new Response(null, { status: 204 }))
    await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
    expect(server.count(revokeKey(1))).toBe(1)
  })
})

// ---- 場面 23：開いたままの画面が古くなっていた ----

describe('タブに戻ったときと、古い一覧（C-05）', () => {
  it('タブに戻った（focus）ら一覧を読み直し、ほかのタブで作ったリンクが出る（場面 23）', async () => {
    const { table, handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(ownerBase(handlers))
    await openSettings()
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
    const before = server.count(LIST)

    table.invites.unshift(stored(3, TOKEN_3))
    await returnToTab()

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_3), urlOf(TOKEN_1)]))
    expect(server.count(LIST)).toBe(before + 1)
  })

  it('読み直しに失敗しても、前の一覧は消さない（場面 23）', async () => {
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    let fail = false
    const server = stubServer(
      ownerBase({ ...handlers, [LIST]: (body, signal) => (fail ? networkDown(body, signal) : handlers[LIST]()) }),
    )
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))
    const before = server.count(LIST)

    fail = true
    await returnToTab()
    await waitFor(() => expect(server.count(LIST)).toBe(before + 1))
    await settle()

    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
    expect(screen.queryByText('使えるリンクはありません。')).not.toBeInTheDocument()
  })

  // もう無効・期限切れのリンクには、サーバーは 204 を返す（server/internal/invite/service.go の Revoke）。
  // 「見つかりません」はオーナーでなくなった時だけなので、inviteGone.matrix.test.tsx で見る（Q-823）。
  it(
    '古い一覧のリンクを無効にして 204（もう無効）が返っても、エラーの画面にならず、そのリンクは「無効にしました」で残る（場面 23）',
    async () => {
      const user = userEvent.setup()
      const { table, handlers } = inviteServer([stored(1, TOKEN_1)])
      stubServer(
        ownerBase({
          ...handlers,
          [revokeKey(1)]: () => {
            // ほかのタブで、もう無効にされていた。
            table.invites = []
            return new Response(null, { status: 204 })
          },
        }),
      )
      await openSettings()
      await waitFor(() => expect(linkInputs()).toHaveLength(1))

      await pressRevoke(user, 0)

      await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
      expect(screen.getByRole('heading', { name: '招待リンク' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: '開発チーム の設定' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.queryByText('見つかりません。')).not.toBeInTheDocument()
    },
  )
})

// ---- 場面 24・25：別の人がログインしていた（C-11）----

describe('ほかのタブで別の人がログインしていたとき（C-11）', () => {
  // 設定の画面を開いたまま、ほかのタブで次郎がログインした状態を作る。
  function openAsTaroThenSwitchTo(state: { who: Me }, extra: Record<string, Handler>) {
    return stubServer({
      'GET /api/me': () => json(200, { user: state.who }),
      'GET /api/workspaces': () => json(200, { workspaces: state.who.id === 1 ? [team] : [] }),
      // 次郎はこのワークスペースのメンバーではない。
      'GET /api/workspaces/3': (body, signal) => (state.who.id === 1 ? detailOf(true)(body, signal) : notFound(body, signal)),
      ...extra,
    })
  }

  it.each([
    ['作る', async (user: User) => user.click(screen.getByRole('button', { name: '新しいリンクを作る' })), CREATE],
    ['無効にする', async (user: User) => pressRevoke(user, 0), revokeKey(1)],
  ])('「%s」を押すと、断られる。新しい人の画面に作り直し、勝手に送り直さない（場面 24）', async (_name, press, key) => {
    const user = userEvent.setup()
    const state = { who: taro as Me }
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = openAsTaroThenSwitchTo(state, {
      [LIST]: handlers[LIST],
      [CREATE]: userChanged,
      [revokeKey(1)]: userChanged,
    })
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    state.who = jiro
    await press(user)

    // 新しい人（メンバーでない）の画面になり、前の人のリンクは残らない。
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(linkInputs()).toHaveLength(0)
    expect(server.count(key)).toBe(1)
    expect(server.calls.find((c) => c.key === key)?.headers['x-raisechat-user']).toBe('1')
  })

  it.each([
    ['作る', async (user: User) => user.click(screen.getByRole('button', { name: '新しいリンクを作る' })), '『開発チーム』の招待リンクを作れませんでした。'],
    ['無効にする', async (user: User) => pressRevoke(user, 0), '『開発チーム』の招待リンク（…bCdE）を無効にできませんでした。'],
  ])('「%s」が断られたあと、誰がログインしているかを確かめられなかったときは、設計書の文を出す（場面 24）', async (_name, press, head) => {
    const user = userEvent.setup()
    let meCalls = 0
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    stubServer(
      ownerBase({
        ...handlers,
        'GET /api/me': (body, signal) => (++meCalls === 1 ? loggedIn(body) : networkDown(body, signal)),
        [CREATE]: userChanged,
        [revokeKey(1)]: userChanged,
      }),
    )
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    await press(user)

    expect(await screen.findByText(`${head}${USER_CHANGED_ALERT}`)).toBeInTheDocument()
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
  })
})

// ---- 場面 27：届かない ----

describe('通信が届かないとき（C-07）', () => {
  it('作るが届かなかったら「送れませんでした…」を出し、一覧は変えず、もう一度押せる（場面 27）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(
      ownerBase({
        ...handlers,
        [CREATE]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : handlers[CREATE]()),
      }),
    )
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(CREATE_SEND_FAILED)
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
    await user.click(screen.getByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1), urlOf(TOKEN_2)]))
    expect(server.count(CREATE)).toBe(2)
  })

  it('無効にするが届かなかったら「送れませんでした…」を出し、リンクは残り、もう一度押せる（場面 27）', async () => {
    const user = userEvent.setup()
    let attempt = 0
    const { handlers } = inviteServer([stored(1, TOKEN_1)])
    const server = stubServer(
      ownerBase({
        ...handlers,
        [revokeKey(1)]: (body, signal) => (++attempt === 1 ? networkDown(body, signal) : handlers[revokeKey(1)]()),
      }),
    )
    await openSettings()
    await waitFor(() => expect(linkInputs()).toHaveLength(1))

    await pressRevoke(user, 0)

    expect(await screen.findByRole('alert')).toHaveTextContent(SEND_FAILED)
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])

    await pressRevoke(user, 0)
    await waitFor(() => expect(screen.getByRole('button', { name: '無効にしました' })).toHaveAttribute('aria-disabled', 'true'))
    expect(server.count(revokeKey(1))).toBe(2)
  })
})

// ---- 場面 28：一覧が読めない ----

describe('一覧を読み込めないとき（S-07）', () => {
  it.each([
    ['届かない', networkDown],
    ['サーバーの中の失敗（500）', () => json(500, { code: 'internal', message: 'x' })],
  ] satisfies [string, Handler][])(
    '%s ときは、「サーバーに届きません…」と「もう一度試す」を出す。「使えるリンクはありません。」は出さない。押すと読み直す（場面 28）',
    async (_name, failing) => {
      const user = userEvent.setup()
      let fail = true
      const { handlers } = inviteServer([stored(1, TOKEN_1)])
      const server = stubServer(
        ownerBase({ ...handlers, [LIST]: (body, signal) => (fail ? failing(body, signal) : handlers[LIST]()) }),
      )
      await openSettings()

      expect(await screen.findByRole('alert')).toHaveTextContent(UNREACHABLE)
      expect(screen.queryByText('使えるリンクはありません。')).not.toBeInTheDocument()

      fail = false
      await user.click(screen.getByRole('button', { name: 'もう一度試す' }))

      await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
      expect(server.count(LIST)).toBe(2)
      expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
    },
  )
})
