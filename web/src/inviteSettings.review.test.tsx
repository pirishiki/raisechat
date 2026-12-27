import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, loggedIn, pending, renderApp, returnToTab, stubServer, taro, type Handler } from './test/helpers.tsx'
import { freezeNow, freezeWhen } from './test/frozenOpen.ts'

// 「かたまり 5：招待リンク」の、PR 前のレビューで見つかった穴をふさぐテスト（設定の画面の側）。
// どれも、「まれにしか起きないが、起きると困る」場面：
//   - 返事を待っている間に画面を離れた・読み込み直した（合言葉の扱い）
//   - 古い一覧の答えが、あとから届いた
//   - キーボードのフォーカスが、どこにもなくなる
//   - 「届きません」と、理由を言い間違える

// ---- 手伝いの部品 ----

const SETTINGS = '/w/3/settings'
const LIST = 'GET /api/workspaces/3/invites'
const CREATE = 'POST /api/workspaces/3/invites'
const REVOKE_1 = 'POST /api/workspaces/3/invites/1/revoke'

const TOKEN_1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE'
const TOKEN_2 = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwV'
const TOKEN_3 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V'

const CONFIRM_TEXT = 'このリンクを無効にしますか？ 渡した相手は入れなくなります。'
const UNREACHABLE = 'サーバーに届きません。通信を確かめて、もう一度試してください。'
const LOGGED_OUT = 'ログインが切れています。ログインし直してください。'
// 招待リンクのまとまりの知らせ（「チャンネルを作る」のまとまりにも、同じ書き出しの知らせがある。続きの文で分ける）。
const CANNOT_REMEMBER = /このブラウザでは、送信の控えを覚えておけません。「新しいリンクを作る」/
const EMPTY = '使えるリンクはありません。'

const team = { id: 3, name: '開発チーム' }
const generalChannel = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 }

const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))
const unauthenticated: Handler = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })
const serverError: Handler = () => json(500, { code: 'internal', message: 'サーバーで問題が起きました' })
const noContent: Handler = () => new Response(null, { status: 204 })

function inviteOf(id: number, token: string, remainingSeconds = 604800) {
  return {
    id,
    token,
    expires_at: new Date(Date.now() + remainingSeconds * 1000).toISOString(),
    remaining_seconds: remainingSeconds,
  }
}

type InviteView = ReturnType<typeof inviteOf>

function listOf(...invites: InviteView[]): Handler {
  return () => json(200, { invites })
}

function created(invite: InviteView): Response {
  return json(201, { invite })
}

// 設定の画面を開くための、いつもの偽物（オーナーの人）。
function ownerBase(extra: Record<string, Handler> = {}) {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations: [generalChannel], is_owner: true }),
    ...extra,
  }
}

// 呼ばれるたびに、順番に別の返事をする偽物。最後の返事は、そのあとも繰り返す。
function inOrder(...handlers: Handler[]): Handler {
  let n = 0
  return (body, signal) => handlers[Math.min(n++, handlers.length - 1)](body, signal)
}

function linkValues() {
  return (screen.queryAllByRole('textbox', { name: '招待リンク' }) as HTMLInputElement[]).map((input) => input.value)
}

function urlOf(token: string) {
  return `${window.location.origin}/invite/${token}`
}

function createButton() {
  return screen.getByRole('button', { name: /新しいリンクを作る|作っています…/ })
}

function createKeys(server: ReturnType<typeof stubServer>) {
  return server.calls.filter((c) => c.key === CREATE).map((c) => (c.body as { client_key: string }).client_key)
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

async function openSettings() {
  renderApp(SETTINGS)
  await screen.findByRole('heading', { name: '開発チーム の設定' })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 合言葉：返事を待っている間に、画面を離れた ----

describe('「作る」の返事を待っている間に設定の画面を離れたとき（C-04）', () => {
  it('離れて、また開いたあとに「作れた」返事が届いたら、作られたリンクが出て、次の「作る」は別の合言葉で送る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const table: InviteView[] = []
    const server = stubServer(
      ownerBase({
        [LIST]: () => json(200, { invites: table }),
        [CREATE]: inOrder(slow.handler, () => created(inviteOf(11, TOKEN_3))),
      }),
    )
    await openSettings()
    await screen.findByText(EMPTY)

    // 押して、返事が来る前に「戻る」で離れ、また「設定」を開く。
    await user.click(createButton())
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await user.click(await screen.findByRole('link', { name: '設定' }))
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    await screen.findByText(EMPTY)

    // 前の画面が送った「作る」の返事が、今ごろ届く（サーバーには、もうリンクがある）。
    const made = inviteOf(10, TOKEN_2)
    table.unshift(made)
    await act(async () => {
      slow.resolve(created(made))
    })

    // 今出ている画面に、作られたリンクが出る。
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))

    // 次の「作る」は、新しいリンクのつもり。使い終わった合言葉を、もう一度送らない。
    await user.click(createButton())
    await waitFor(() => expect(createKeys(server)).toHaveLength(2))
    expect(createKeys(server)[1]).not.toBe(createKeys(server)[0])
    await waitFor(() => expect(linkValues()).toContain(urlOf(TOKEN_3)))
  })

  it('離れたあとに「上限です」と断られたら、次に開いた画面の「作る」は別の合言葉で送る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(
      ownerBase({
        [LIST]: listOf(),
        [CREATE]: inOrder(slow.handler, () => created(inviteOf(11, TOKEN_3))),
      }),
    )
    await openSettings()
    await screen.findByText(EMPTY)

    await user.click(createButton())
    await user.click(screen.getByRole('link', { name: '戻る' }))
    await screen.findByRole('link', { name: '設定' })

    // 設定の画面がない間に、断りの返事が届く。
    await act(async () => {
      slow.resolve(json(409, { code: 'invite_limit', message: '使えるリンクは 10 個までです。古いものを無効にしてください' }))
    })
    await settle()

    await user.click(screen.getByRole('link', { name: '設定' }))
    await screen.findByText(EMPTY)
    await user.click(createButton())

    await waitFor(() => expect(createKeys(server)).toHaveLength(2))
    expect(createKeys(server)[1]).not.toBe(createKeys(server)[0])
  })
})

// ---- 合言葉：読み込み直した ----

describe('「作る」の結果が分からないまま、画面を読み込み直したとき（C-04）', () => {
  it.each([
    ['届かなかった', networkDown],
    ['サーバーの中の失敗（500）', serverError],
  ])('%s あとに読み込み直して押しても、同じ合言葉で送る（リンクを 2 つ作らない）', async (_name, failure) => {
    const user = userEvent.setup()
    const server = stubServer(
      ownerBase({
        [LIST]: listOf(),
        [CREATE]: inOrder(failure, () => created(inviteOf(10, TOKEN_2))),
      }),
    )
    await openSettings()
    await screen.findByText(EMPTY)
    await user.click(createButton())
    await screen.findByRole('alert')

    // 読み込み直す（画面を捨てて、作り直す。タブの中の覚え書きは残る）。
    cleanup()
    await openSettings()
    await screen.findByText(EMPTY)
    await user.click(createButton())

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    expect(createKeys(server)).toHaveLength(2)
    expect(createKeys(server)[1]).toBe(createKeys(server)[0])
  })

  it('作れたあとに読み込み直して押したら、別の合言葉で送る', async () => {
    const user = userEvent.setup()
    const server = stubServer(
      ownerBase({
        [LIST]: listOf(),
        [CREATE]: inOrder(
          () => created(inviteOf(10, TOKEN_2)),
          () => created(inviteOf(11, TOKEN_3)),
        ),
      }),
    )
    await openSettings()
    await screen.findByText(EMPTY)
    await user.click(createButton())
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))

    cleanup()
    await openSettings()
    await screen.findByText(EMPTY)
    await user.click(createButton())

    await waitFor(() => expect(createKeys(server)).toHaveLength(2))
    expect(createKeys(server)[1]).not.toBe(createKeys(server)[0])
  })
})

// ---- 合言葉を覚えられないブラウザ ----

describe('タブの中に覚え書きを置けないブラウザ（C-04）', () => {
  it('覚えられるブラウザでは、知らせを出さない', async () => {
    stubServer(ownerBase({ [LIST]: listOf() }))
    await openSettings()
    await screen.findByText(EMPTY)

    expect(screen.queryByText(CANNOT_REMEMBER)).not.toBeInTheDocument()
  })

  it('覚えられないブラウザでも、招待リンクの知らせは出さない（2 つできる前に聞く。Q-696）。「作る」は、そのままできる', async () => {
    const user = userEvent.setup()
    // 書き込みが、いつも失敗するブラウザ（入れ物がいっぱい・設定で止められている）。
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('いっぱいです', 'QuotaExceededError')
    })
    stubServer(ownerBase({ [LIST]: listOf(), [CREATE]: () => created(inviteOf(10, TOKEN_2)) }))
    await openSettings()

    await user.click(createButton())
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    expect(screen.queryByText(CANNOT_REMEMBER)).not.toBeInTheDocument()
  })
})

// ---- 古い一覧の答え ----

describe('古い一覧の答えが、操作のあとに届いたとき（C-05）', () => {
  it('作ったリンクを、作る前に出した一覧の答えで消さない', async () => {
    const user = userEvent.setup()
    const staleList = pending()
    const made = inviteOf(10, TOKEN_2)
    stubServer(
      ownerBase({
        // 1 回目：開いたとき（0 個）。2 回目：タブに戻ったとき（返事が遅い）。3 回目から：作ったあとの本当の一覧。
        [LIST]: inOrder(listOf(), staleList.handler, listOf(made)),
        [CREATE]: () => created(made),
      }),
    )
    await openSettings()
    await screen.findByText(EMPTY)

    await returnToTab()
    await user.click(createButton())
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))

    // 作る前に出した一覧の答え（0 個）が、今ごろ届く。
    await act(async () => {
      staleList.resolve(json(200, { invites: [] }))
    })
    await settle()

    expect(linkValues()).toEqual([urlOf(TOKEN_2)])
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
  })

  it('無効にしたリンクを、無効にする前に出した一覧の答えで戻さない', async () => {
    const user = userEvent.setup()
    const staleList = pending()
    const first = inviteOf(1, TOKEN_1)
    stubServer(
      ownerBase({
        [LIST]: inOrder(listOf(first), staleList.handler, listOf()),
        [REVOKE_1]: noContent,
      }),
    )
    await openSettings()
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))

    await returnToTab()
    await user.click(screen.getByRole('button', { name: '無効にする' }))
    await screen.findByText(CONFIRM_TEXT)
    await user.click(screen.getByRole('button', { name: '無効にする' }))
    await screen.findByText(EMPTY)

    await act(async () => {
      staleList.resolve(json(200, { invites: [first] }))
    })
    await settle()

    expect(linkValues()).toEqual([])
    expect(screen.getByText(EMPTY)).toBeInTheDocument()
  })

  it('一覧を読めていない間（「届きません」の間）に作っても、作ったリンクが出る', async () => {
    const user = userEvent.setup()
    const made = inviteOf(10, TOKEN_2)
    stubServer(
      ownerBase({
        [LIST]: inOrder(networkDown, listOf(made)),
        [CREATE]: () => created(made),
      }),
    )
    await openSettings()
    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()

    await user.click(createButton())

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
  })
})

// ---- キーボードのフォーカス ----

describe('キーボードのフォーカス（今どこにいるか）を、なくさない（S-07）', () => {
  it('「無効にする」で確かめを開くと、フォーカスは確かめの文へ移る', async () => {
    const user = userEvent.setup()
    stubServer(ownerBase({ [LIST]: listOf(inviteOf(1, TOKEN_1)) }))
    await openSettings()

    await user.click(await screen.findByRole('button', { name: '無効にする' }))

    expect(await screen.findByText(CONFIRM_TEXT)).toHaveFocus()
  })

  it('「やめる」で閉じると、フォーカスは、その行の「無効にする」へ戻る', async () => {
    const user = userEvent.setup()
    stubServer(ownerBase({ [LIST]: listOf(inviteOf(1, TOKEN_1), inviteOf(2, TOKEN_2)) }))
    await openSettings()
    await waitFor(() => expect(linkValues()).toHaveLength(2))

    // 2 行目の確かめを開いて、やめる。
    await user.click(screen.getAllByRole('button', { name: '無効にする' })[1])
    await screen.findByText(CONFIRM_TEXT)
    await user.click(screen.getByRole('button', { name: 'やめる' }))

    await waitFor(() => expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getAllByRole('button', { name: '無効にする' })[1]).toHaveFocus())
  })

  it('無効にして行が消えたら、フォーカスは見出し「招待リンク」へ移り、結果を知らせる', async () => {
    const user = userEvent.setup()
    stubServer(ownerBase({ [LIST]: listOf(inviteOf(1, TOKEN_1)), [REVOKE_1]: noContent }))
    await openSettings()

    await user.click(await screen.findByRole('button', { name: '無効にする' }))
    await screen.findByText(CONFIRM_TEXT)
    await user.click(screen.getByRole('button', { name: '無効にする' }))

    await screen.findByText(EMPTY)
    expect(screen.getByRole('heading', { name: '招待リンク' })).toHaveFocus()
    expect(screen.getByText('リンクを無効にしました。')).toHaveAttribute('role', 'status')
  })

  it('無効にする返事を待っている間、確かめのボタンはフォーカスを持ったまま（disabled にしない）。もう一度押しても送らない', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(ownerBase({ [LIST]: listOf(inviteOf(1, TOKEN_1)), [REVOKE_1]: slow.handler }))
    await openSettings()

    await user.click(await screen.findByRole('button', { name: '無効にする' }))
    await screen.findByText(CONFIRM_TEXT)
    await user.click(screen.getByRole('button', { name: '無効にする' }))

    const sending = await screen.findByRole('button', { name: '無効にしています…' })
    expect(sending).toHaveFocus()
    expect(sending).not.toBeDisabled()
    expect(sending).toHaveAttribute('aria-disabled', 'true')
    // 待っている間は、「やめる」も効かない（もう送っている）。
    await user.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.getByText(CONFIRM_TEXT)).toBeInTheDocument()
    await user.click(sending)
    expect(server.count(REVOKE_1)).toBe(1)

    await act(async () => {
      slow.resolve(new Response(null, { status: 204 }))
    })
    await screen.findByText(EMPTY)
  })

  it('「作る」の返事を待っている間、ボタンはフォーカスを持ったまま（disabled にしない）。作れたら、結果を知らせる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(ownerBase({ [LIST]: listOf(), [CREATE]: slow.handler }))
    await openSettings()
    await screen.findByText(EMPTY)

    await user.click(createButton())

    const sending = await screen.findByRole('button', { name: '作っています…' })
    expect(sending).toHaveFocus()
    expect(sending).not.toBeDisabled()
    expect(sending).toHaveAttribute('aria-disabled', 'true')

    await act(async () => {
      slow.resolve(created(inviteOf(10, TOKEN_2)))
    })
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_2)]))
    await waitFor(() => expect(screen.getByRole('button', { name: '新しいリンクを作る' })).toHaveFocus())
    expect(screen.getByText('リンクを作りました。')).toHaveAttribute('role', 'status')
  })

  it('行のボタンと入力は、その行の「残り」の文と結び付いている（どのリンクのボタンかが分かる）', async () => {
    stubServer(ownerBase({ [LIST]: listOf(inviteOf(1, TOKEN_1), inviteOf(2, TOKEN_2, 7200)) }))
    await openSettings()
    await waitFor(() => expect(linkValues()).toHaveLength(2))

    expect(screen.getAllByRole('button', { name: '無効にする' })[0]).toHaveAccessibleDescription('残り 7 日')
    expect(screen.getAllByRole('button', { name: '無効にする' })[1]).toHaveAccessibleDescription('残り 2 時間')
    expect(screen.getAllByRole('button', { name: 'コピー' })[1]).toHaveAccessibleDescription('残り 2 時間')
    expect(screen.getAllByRole('textbox', { name: '招待リンク' })[1]).toHaveAccessibleDescription('残り 2 時間')
  })
})

// ---- 読めなかった理由を、言い間違えない ----

describe('ログインが切れていて読めなかったとき（C-07 と分ける）', () => {
  // GET /api/me：開いたときはログインしている。そのあとの確かめ直しは届かない
  // （届けば、外側がログインの画面へ移す。届かないときに、この画面が何と出すかを見る）。
  const meThenDown = () => inOrder(() => json(200, { user: taro }), networkDown)

  it('一覧が 401 のときは、「届きません」ではなく「ログインが切れています」と出す', async () => {
    stubServer(ownerBase({ 'GET /api/me': meThenDown(), [LIST]: unauthenticated }))
    await openSettings()

    expect(await screen.findByText(LOGGED_OUT)).toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
    // 「0 個」とも出さない。
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
  })

  it('ワークスペースの読み込みが 401 のときも、「ログインが切れています」と出す', async () => {
    stubServer(ownerBase({ 'GET /api/me': meThenDown(), 'GET /api/workspaces/3': unauthenticated }))
    renderApp(SETTINGS)

    expect(await screen.findByText(LOGGED_OUT)).toBeInTheDocument()
    expect(screen.queryByText(UNREACHABLE)).not.toBeInTheDocument()
  })
})

describe('設定の画面を読めなかったあと（C-07）', () => {
  it('タブに戻ってきたら、「もう一度試す」を押さなくても読み直す', async () => {
    stubServer(
      ownerBase({
        'GET /api/workspaces/3': inOrder(networkDown, () =>
          json(200, { workspace: team, conversations: [generalChannel], is_owner: true }),
        ),
        [LIST]: listOf(inviteOf(1, TOKEN_1)),
      }),
    )
    renderApp(SETTINGS)
    expect(await screen.findByText(UNREACHABLE)).toBeInTheDocument()

    await returnToTab()

    expect(await screen.findByRole('heading', { name: '開発チーム の設定' })).toBeInTheDocument()
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
  })
})

// ---- 期限が切れた瞬間 ----

describe('残りの長さの時計（F-24）', () => {
  it('期限が切れたリンクは、1 分ごとの直しを待たずに、切れたときに一覧から消える', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    // 本物のサーバーと同じように、聞かれたときの残りを答え、切れたものは返さない。
    // 20 秒は、一覧を初めて読んだ瞬間から数える（画面設計書 5・L-73）。前は、開く前に数え始めていたので、
    // 開くのに本物の時間がかかると、確かめる前に切れることがあった。偽の時計は、一覧が出たあとで止める
    // （読み込みの途中で止めると、読み込みの待ちが流れずに止まる。止めるまでのずれが 20 秒をこえる前に、テストの時間切れが来る）。
    let start: number | null = null
    stubServer(
      ownerBase({
        [LIST]: () => {
          if (start === null) {
            start = Date.now()
          }
          const left = 20 - Math.floor((Date.now() - start) / 1000)
          return json(200, { invites: [inviteOf(1, TOKEN_1), ...(left > 0 ? [inviteOf(2, TOKEN_2, left)] : [])] })
        },
      }),
    )
    const clock = await freezeWhen(async () => {
      await openSettings()
      await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1), urlOf(TOKEN_2)]))
      freezeNow()
    })

    // 21 秒だけ進める（1 分ごとの直しは、まだ来ない）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000)
    })

    // 時計を戻す前に見る（戻したあとに待つと、本物の時間で 1 分ごとの直しが来て、それで消えたのを見てしまう）。
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
    clock.resume()
  })
})

// ---- 差分の再レビューで足したもの ----

describe('押していないのに、フォーカスのある所が消えるとき（S-07）', () => {
  it('一覧を読めなかったときの「もう一度試す」を押すと、フォーカスは見出しへ移る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer(ownerBase({ [LIST]: inOrder(networkDown, slow.handler) }))
    await openSettings()

    await user.click(await screen.findByRole('button', { name: 'もう一度試す' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'もう一度試す' })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('heading', { name: '招待リンク' })).toHaveFocus())
  })

  it('フォーカスのある行が、読み直しで一覧から消えたら（ほかのタブで無効にされた）、フォーカスは見出しへ移る', async () => {
    const first = inviteOf(1, TOKEN_1)
    stubServer(ownerBase({ [LIST]: inOrder(listOf(first, inviteOf(2, TOKEN_2)), listOf(first)) }))
    await openSettings()
    await waitFor(() => expect(linkValues()).toHaveLength(2))

    // 2 行目の「コピー」にフォーカスを置いて、タブに戻る（読み直すと、2 行目はもうない）。
    const copy = screen.getAllByRole('button', { name: 'コピー' })[1]
    act(() => copy.focus())
    expect(copy).toHaveFocus()
    await returnToTab()

    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
    // フォーカスを移すのは、描画のあと（useEffect）。一覧が変わった直後には、まだ移っていないことがあるので待つ。
    await waitFor(() => expect(screen.getByRole('heading', { name: '招待リンク' })).toHaveFocus())
  })

  it('確かめを出していた行が消えて、あとで同じ行が一覧に戻っても、確かめは開かない', async () => {
    const user = userEvent.setup()
    const first = inviteOf(1, TOKEN_1)
    stubServer(ownerBase({ [LIST]: inOrder(listOf(first), listOf(), listOf(first)) }))
    await openSettings()

    await user.click(await screen.findByRole('button', { name: '無効にする' }))
    await screen.findByText(CONFIRM_TEXT)

    await returnToTab()
    await screen.findByText(EMPTY)
    expect(screen.getByRole('heading', { name: '招待リンク' })).toHaveFocus()

    await returnToTab()
    await waitFor(() => expect(linkValues()).toEqual([urlOf(TOKEN_1)]))
    expect(screen.queryByText(CONFIRM_TEXT)).not.toBeInTheDocument()
  })
})

describe('PC の時計を直したとき（F-24）', () => {
  it('時計を 1 時間進めても、使えるリンクを一覧から消さない。読み直せない間は「残りを確かめ直しています…」と出す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = stubServer(ownerBase({ [LIST]: inOrder(listOf(inviteOf(1, TOKEN_1, 1800)), networkDown) }))
    await openSettings()
    expect(await screen.findByText('残り 1 時間未満')).toBeInTheDocument()

    // PC の時計だけが、1 時間進む（残り 30 分のリンクは、PC の時計だけで見ると、切れたように見える）。
    vi.setSystemTime(Date.now() + 3_600_000)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    await waitFor(() => expect(server.count(LIST)).toBeGreaterThanOrEqual(2))
    expect(linkValues()).toEqual([urlOf(TOKEN_1)])
    expect(screen.getByText('残りを確かめ直しています…')).toBeInTheDocument()
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument()
  })

  it('時計を進めたあと、読み直せたら、サーバーの数えた残りに合わせ直す', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    stubServer(ownerBase({ [LIST]: inOrder(listOf(inviteOf(1, TOKEN_1, 1800)), listOf(inviteOf(1, TOKEN_1, 7000))) }))
    await openSettings()
    expect(await screen.findByText('残り 1 時間未満')).toBeInTheDocument()

    vi.setSystemTime(Date.now() + 3_600_000)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(await screen.findByText('残り 2 時間')).toBeInTheDocument()
    expect(screen.queryByText('残りを確かめ直しています…')).not.toBeInTheDocument()
  })
})
