import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetSending } from './lib/sending.ts'
import { readProfileDraft, writeProfileDraft } from './lib/profileDraft.ts'
import { consumeLogoutMark } from './lib/tabMemory.ts'
import { logoutMarkKey } from './lib/tabGuard.ts'
import { resetTabStore } from './lib/tabStore.ts'
import { browserPush as goTo, currentLocation, json, loggedIn, notLoggedIn, pending, renderApp, stubServer, taro, type Handler } from './test/helpers.tsx'

// 押してから、サーバーの応答が届くまでの間に、打つ・押す・離れる・戻る・ログアウトする、をしたときのテスト
// （Q-544・Q-547・Q-548。決まりの本体は機能定義書の F-21「応答を待つ間」）。
// 「ワークスペースを作る」と「チャンネルを作る」は同じ決まりなので、同じ場面を両方に当てる。

type User = ReturnType<typeof userEvent.setup>
type Sent = { name: string; client_key: string }
type Page = {
  name: string
  path: string
  call: string
  box: () => HTMLElement
  open: () => Promise<unknown>
  made: () => Response
  madeAt: string
}

const general = { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, description: '', joined: true, member_count: 1 }
const channelA = { ...general, id: 20, name: 'a', is_general: false }

const PAGES: Page[] = [
  {
    name: 'ワークスペース',
    path: '/workspaces/new',
    call: 'POST /api/workspaces',
    box: () => screen.getByLabelText('ワークスペースの名前'),
    open: () => screen.findByLabelText('ワークスペースの名前'),
    made: () => json(201, { workspace: { id: 20, name: 'a' }, general_conversation_id: 200 }),
    madeAt: '/w/20/c/200',
  },
  {
    name: 'チャンネル',
    path: '/w/3/settings',
    call: 'POST /api/workspaces/3/channels',
    box: () => screen.getByRole('textbox', { name: /^名前/ }),
    open: () => screen.findByRole('textbox', { name: /^名前/ }),
    made: () => json(201, { conversation: channelA }),
    madeAt: '/w/3/c/20',
  },
]
const CHANNEL = PAGES[1] as Page

const makeButton = () => screen.getByRole('button', { name: '作る' })
const waitingButton = () => screen.findByRole('button', { name: '作っています…' })
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 40))))
const keyUsed = () => json(409, { code: 'client_key_used', message: '作れませんでした。もう一度「作る」を押してください' })
const broken = () => json(500, { code: 'internal', message: '' })

// 呼び出しを、押した順に止めておく。answer(順番, 返事) で応答を届ける（返事が null なら「届かない」）。
function start(call: string, over: Record<string, Handler> = {}) {
  const waits: { resolve: (r: Response) => void; reject: (e: unknown) => void }[] = []
  let owner = true
  let kicked: Response | null = null
  const server = stubServer({
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [{ id: 3, name: '開発チーム', is_owner: owner }] }),
    'GET /api/workspaces/3': () =>
      kicked?.clone() ??
      json(200, {
        workspace: { id: 3, name: '開発チーム' },
        is_owner: owner,
        conversations: [general, channelA],
        ...(owner ? { channel_count: 2, channel_limit: 100 } : {}),
      }),
    'GET /api/workspaces/20': () => json(200, { workspace: { id: 20, name: 'a' }, is_owner: true, conversations: [{ ...general, id: 200 }], channel_count: 1, channel_limit: 100 }),
    [call]: () => new Promise<Response>((resolve, reject) => waits.push({ resolve, reject })),
    ...over,
  })
  return {
    server,
    sent: () => server.calls.filter((c) => c.key === call).map((c) => c.body as Sent),
    answer: async (i: number, res: Response | null) => {
      if (res === null) {
        waits[i]?.reject(new TypeError('Failed to fetch'))
      } else {
        waits[i]?.resolve(res)
      }
      await settle()
    },
    loseOwnership: () => {
      owner = false
    },
    kick: () => {
      kicked = json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    },
  }
}

async function press(user: User, page: Page, text: string) {
  await user.clear(page.box())
  await user.type(page.box(), text)
  await user.click(makeButton())
  await waitingButton()
}
async function leave() {
  await goTo('/me')
  await screen.findByRole('heading', { name: '自分の設定' })
}
// 自分の設定の画面からログアウトし、同じ人で入り直す。
async function relogin(user: User) {
  await user.click(screen.getByRole('button', { name: 'ログアウト' }))
  await user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
  // ログインのあとは会話の画面へ自動で移る。移り終わってから、作る画面へ行く（先に行くと、あとから来た自動の移動に負ける）。
  await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
  await settle()
}
async function comeBack(page: Page) {
  await goTo(page.path)
  await page.open()
}
// 読み込み直す（タブの中の覚えだけが残る）。
async function reload(page: Page) {
  cleanup()
  resetSending()
  resetTabStore()
  renderApp(page.path)
  await page.open()
}
async function openPage(page: Page) {
  renderApp(page.path)
  await page.open()
}
function breakStorage() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('いっぱいです', 'QuotaExceededError')
  })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each(PAGES)('「$name を作る」の応答を待つ間', (page) => {
  it('その場で待つ：打てず、もう一度押せない。フォーカスは残る', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await user.type(page.box(), 'b{Enter}')
    expect(page.box()).toHaveValue('a')
    expect(page.box()).toHaveFocus()
    expect(page.box()).toHaveAttribute('aria-disabled', 'true')
    await user.click(await waitingButton())
    expect(s.sent()).toHaveLength(1)
  })

  it('その場で待つ：ブラウザの拡張などが値を入れても、変わらない（readOnly だけに頼らない）', async () => {
    const user = userEvent.setup()
    start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    fireEvent.change(page.box(), { target: { value: 'b' } })
    expect(page.box()).toHaveValue('a')
  })

  it('覚えておけないブラウザでログアウトして入り直すと、前の書きかけは出ない', async () => {
    const user = userEvent.setup()
    start(page.call, { 'POST /api/logout': () => new Response(null, { status: 204 }), 'POST /api/login': () => json(200, { user: taro }) })
    breakStorage()
    await openPage(page)
    await user.type(page.box(), 'a')
    await leave()
    await relogin(user)
    await comeBack(page)
    expect(page.box()).toHaveValue('')
  })

  it('「書いたときの回数」だけ書けないブラウザで、前にログアウトしたことがあっても、タブに戻って入力が消えない', async () => {
    const user = userEvent.setup()
    localStorage.setItem(logoutMarkKey(1), '1')
    const real = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
      if (name.startsWith('raisechat:written:')) {
        throw new DOMException('いっぱいです', 'QuotaExceededError')
      }
      real.call(this, name, value)
    })
    start(page.call)
    await openPage(page)
    await user.type(page.box(), 'a')
    // 読み込み直すと消えるので、チャンネルでは「覚えておけません」も出す（ワークスペースは、2 つできる前に聞くので出さない。Q-696）。
    expect(screen.queryAllByText(/覚えておけません/)).toHaveLength(page.call === CHANNEL.call ? 1 : 0)
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await settle()
    await leave()
    await comeBack(page)
    expect(page.box()).toHaveValue('a')
  })

  it('その場で待つ → 成功：作ったものが開く。次に作る画面を開くと空', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await s.answer(0, page.made())
    await waitFor(() => expect(currentLocation()).toBe(page.madeAt))
    await comeBack(page)
    expect(page.box()).toHaveValue('')
  })

  it('離れて戻る：「作っています…」のまま、打てず、押せない', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await comeBack(page)
    await user.type(page.box(), 'b{Enter}')
    await user.click(await waitingButton())
    expect(page.box()).toHaveValue('a')
    expect(s.sent()).toHaveLength(1)
  })

  it('離れて戻る → 成功：場所は動かず、名前は空になり、打てる。読み込み直しても空', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await comeBack(page)
    await s.answer(0, page.made())
    await waitFor(() => expect(currentLocation()).toBe(page.path))
    expect(page.box()).toHaveValue('')
    await user.type(page.box(), 'b')
    expect(page.box()).toHaveValue('b')
    await reload(page)
    expect(page.box()).toHaveValue('b')
  })

  it('離れて戻る → 断られた：名前は残り、押し直すと新しい合言葉で送る', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await comeBack(page)
    await s.answer(0, keyUsed())
    expect(page.box()).toHaveValue('a')
    await user.click(makeButton())
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).not.toBe(s.sent()[0]?.client_key)
  })

  it.each([
    ['届かない', null],
    ['サーバーの中の失敗', broken],
  ])('離れて戻る → %s：名前は残り、押し直すと同じ合言葉で送る（2 つ目を作らない）', async (_n, res) => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await comeBack(page)
    await s.answer(0, res === null ? null : res())
    expect(page.box()).toHaveValue('a')
    await user.click(makeButton())
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).toBe(s.sent()[0]?.client_key)
  })

  it('離れたまま → 成功：次に開くと空で、打てる', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await s.answer(0, page.made())
    await comeBack(page)
    expect(page.box()).toHaveValue('')
    expect(makeButton()).toHaveAttribute('aria-disabled', 'false')
  })

  it('同じ画面へもう一度移る（「+」を押した） → 成功：場所は動かず、名前は空になる', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await goTo(page.path)
    await s.answer(0, page.made())
    await waitFor(() => expect(currentLocation()).toBe(page.path))
    expect(page.box()).toHaveValue('')
  })

  it.each([
    ['成功した', () => page.made()],
    ['断られた', keyUsed],
  ])('結果の分からない a のあとに、b が%s：a の合言葉は残っている（やり直しても 2 つ目を作らない）', async (_n, res) => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await s.answer(0, broken())
    await press(user, page, 'b')
    await leave()
    await s.answer(1, res())
    await reload(page)
    await press(user, page, 'a')
    expect(s.sent()[2]?.client_key).toBe(s.sent()[0]?.client_key)
  })

  it('覚えておけないブラウザでも、離れて戻ると名前が残り、同じ合言葉で送る（2 つ目を作らない）', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    breakStorage()
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await s.answer(0, broken())
    await comeBack(page)
    expect(page.box()).toHaveValue('a')
    await user.click(makeButton())
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).toBe(s.sent()[0]?.client_key)
  })

  it('途中から書けなくなったブラウザで作れたら、読み込み直しても、もう作れた名前と合言葉は戻らない', async () => {
    const user = userEvent.setup()
    const s = start(page.call)
    await openPage(page)
    await press(user, page, 'a')
    await s.answer(0, broken())
    await press(user, page, 'b')
    const spy = breakStorage()
    await leave()
    await s.answer(1, page.made())
    spy.mockRestore()
    await reload(page)
    expect(page.box()).toHaveValue('')
    await press(user, page, 'b')
    expect(s.sent()[2]?.client_key).not.toBe(s.sent()[1]?.client_key)
  })

  it.each([
    ['作れた', () => page.made()],
    ['断られた', keyUsed],
    ['届かない', null],
  ])('待つ間にログアウトして入り直す：前の応答が届くまで打てず、押せない。応答（%s）のあとは空から打てる（Q-549）', async (_n, res) => {
    const user = userEvent.setup()
    const s = start(page.call, { 'POST /api/logout': () => new Response(null, { status: 204 }), 'POST /api/login': () => json(200, { user: taro }) })
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await relogin(user)
    await comeBack(page)
    // 前の書きかけは、ログアウトで消えている（Q-67）。
    expect(page.box()).toHaveValue('')
    await user.type(page.box(), 'a{Enter}')
    await user.click(await waitingButton())
    expect(page.box()).toHaveValue('')
    expect(s.sent()).toHaveLength(1)
    await s.answer(0, res === null ? null : res())
    await waitFor(() => expect(currentLocation()).toBe(page.path))
    expect(page.box()).toHaveValue('')
    await press(user, page, 'b')
    expect(s.sent()[1]?.name).toBe('b')
  })

  it.each([
    ['読み込み直さない', false],
    ['読み込み直す', true],
  ])('結果が分からないまま入り直して（%s）、同じ名前で押し直す：同じ合言葉で送る（2 つ目を作らない。Q-600）', async (_n, again) => {
    const user = userEvent.setup()
    const s = start(page.call, { 'POST /api/logout': () => new Response(null, { status: 204 }), 'POST /api/login': () => json(200, { user: taro }) })
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await relogin(user)
    if (again) {
      await reload(page)
    } else {
      await s.answer(0, null)
      await comeBack(page)
    }
    await press(user, page, 'a')
    expect(s.sent()[1]?.client_key).toBe(s.sent()[0]?.client_key)
    // 結果が分かったら捨てる：次に同じ名前で作るのは、別の送信。
    await s.answer(1, page.made())
    await comeBack(page)
    await press(user, page, 'a')
    expect(s.sent()[2]?.client_key).not.toBe(s.sent()[1]?.client_key)
  })

  it('待つ間に、別の人が入り直す：前の人の応答を待たずに打てる', async () => {
    const user = userEvent.setup()
    start(page.call, { 'POST /api/logout': () => new Response(null, { status: 204 }), 'POST /api/login': () => json(200, { user: { ...taro, id: 2, login_id: 'hanako' } }) })
    await openPage(page)
    await press(user, page, 'a')
    await leave()
    await relogin(user)
    await comeBack(page)
    await user.type(page.box(), 'b')
    expect(page.box()).toHaveValue('b')
  })
})

describe('「チャンネルを作る」だけの場面', () => {
  const desc = () => screen.getByRole('textbox', { name: /^説明/ })
  const leftover = () => screen.queryByRole('textbox', { name: 'チャンネルを作るの書きかけ' })

  it('待つ間は、説明と種類も変えられない', async () => {
    const user = userEvent.setup()
    start(CHANNEL.call)
    await openPage(CHANNEL)
    await press(user, CHANNEL, 'a')
    await user.type(desc(), 'あとから')
    await user.click(screen.getByRole('radio', { name: /^プライベート/ }))
    expect(desc()).toHaveValue('')
    expect(screen.getByRole('radio', { name: /^パブリック/ })).toBeChecked()
  })

  it('待つ間にオーナーでなくなる：入れた文が出る → 作れたら消え、オーナーに戻っても、入力は空', async () => {
    const user = userEvent.setup()
    const s = start(CHANNEL.call)
    await openPage(CHANNEL)
    await press(user, CHANNEL, 'a')
    s.loseOwnership()
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await screen.findByText('オーナーではなくなったため、この画面は使えません。')
    expect(leftover()).toHaveValue('a')
    // 欄をコピーしようとしている間に作れた：欄は消え、フォーカスは上の文へ（行き場をなくさない）。
    leftover()?.focus()
    await s.answer(0, CHANNEL.made())
    expect(leftover()).toBeNull()
    expect(screen.getByText('オーナーではなくなったため、この画面は使えません。')).toHaveFocus()
  })

  it('待つ間にオーナーでなくなり、欄を選んだまま別の窓へ移っている間に作れた：フォーカスは上の文へ', async () => {
    const user = userEvent.setup()
    const s = start(CHANNEL.call)
    await openPage(CHANNEL)
    await press(user, CHANNEL, 'a')
    s.loseOwnership()
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await screen.findByText('オーナーではなくなったため、この画面は使えません。')
    const box = leftover() as HTMLElement
    box.focus()
    // 別の窓へ移ると、欄は blur を受けるが、このページの中のフォーカスの場所は変わらない。
    fireEvent.blur(box)
    expect(box).toHaveFocus()
    await s.answer(0, CHANNEL.made())
    expect(screen.getByText('オーナーではなくなったため、この画面は使えません。')).toHaveFocus()
  })

  it('待つ間に退出させられる：入れた文が出て、選んでいる間に作れたら欄は消え、フォーカスは見出しへ', async () => {
    const user = userEvent.setup()
    const s = start(CHANNEL.call)
    await openPage(CHANNEL)
    await press(user, CHANNEL, 'a')
    s.kick()
    await act(async () => void window.dispatchEvent(new Event('focus')))
    const title = await screen.findByRole('heading', { name: '「開発チーム」から退出になりました' })
    leftover()?.focus()
    expect(leftover()).toHaveFocus()
    await s.answer(0, CHANNEL.made())
    expect(leftover()).toBeNull()
    expect(title).toHaveFocus()
  })

  it('覚えておけないブラウザで、オーナーでなくなる：入れた文が出る', async () => {
    const user = userEvent.setup()
    const s = start(CHANNEL.call)
    breakStorage()
    await openPage(CHANNEL)
    await user.type(CHANNEL.box(), 'a')
    await user.type(desc(), 'せつめい')
    s.loseOwnership()
    await act(async () => void window.dispatchEvent(new Event('focus')))
    await screen.findByText('オーナーではなくなったため、この画面は使えません。')
    expect(leftover()).toHaveValue('a\nせつめい')
  })
})

describe('「書いたときの回数」だけ書けないとき（Q-73）', () => {
  function breakCounts() {
    const real = Storage.prototype.setItem
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
      if (name.startsWith('raisechat:written:')) {
        throw new DOMException('いっぱいです', 'QuotaExceededError')
      }
      real.call(this, name, value)
    })
  }

  it('前にログアウトしたことのある人の、プロフィールの書きかけが、確かめ直しで消えない。次のログアウトでは消える', () => {
    localStorage.setItem(logoutMarkKey(1), '1')
    breakCounts()
    writeProfileDraft(1, { displayName: 'あたらしい' })
    consumeLogoutMark(1)
    expect(readProfileDraft(1)).toEqual({ displayName: 'あたらしい' })
    localStorage.setItem(logoutMarkKey(1), '2')
    consumeLogoutMark(1)
    expect(readProfileDraft(1)).toBeNull()
  })

  it('前にログアウトしたことのある人の作りかけは、読み込み直すと残らない。残らないことを、先に知らせる', async () => {
    const user = userEvent.setup()
    localStorage.setItem(logoutMarkKey(1), '1')
    start(CHANNEL.call)
    breakCounts()
    await openPage(CHANNEL)
    await user.type(CHANNEL.box(), 'a')
    expect(screen.getByText(/覚えておけません/)).toBeInTheDocument()
    await reload(CHANNEL)
    expect(CHANNEL.box()).toHaveValue('')
  })

  it('一度もログアウトしていない人の作りかけは、読み込み直しても残る（本体は書けている）', async () => {
    const user = userEvent.setup()
    const page = CHANNEL
    start(page.call)
    breakCounts()
    await openPage(page)
    await user.type(page.box(), 'a')
    expect(screen.queryByText(/覚えておけません/)).toBeNull()
    await reload(page)
    expect(page.box()).toHaveValue('a')
  })
})

describe('同じ形のほかの画面（Q-548）', () => {
  it('ログイン：待つ間は打てない。「違います」のあとは、パスワードを入れ直せる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/login': slow.handler })
    renderApp('/login')
    const id = await screen.findByLabelText('ユーザー ID')
    const password = screen.getByLabelText('パスワード')
    await user.type(id, 'taro')
    await user.type(password, 'machigai')
    await user.click(screen.getByRole('button', { name: 'ログイン' }))
    await user.type(id, 'x')
    await user.type(password, 'x')
    fireEvent.change(password, { target: { value: 'kakuchou' } })
    expect(id).toHaveValue('taro')
    expect(password).toHaveValue('machigai')
    slow.resolve(json(401, { code: 'invalid_credentials', message: 'ユーザー ID かパスワードが違います' }))
    await waitFor(() => expect(password).toHaveValue(''))
    await user.type(password, 'tadashii')
    expect(password).toHaveValue('tadashii')
  })

  it('新規登録：待つ間は、どの入力も打てない。断られたあとは打てる', async () => {
    const user = userEvent.setup()
    const slow = pending()
    stubServer({ 'GET /api/me': notLoggedIn, 'POST /api/signup': slow.handler })
    renderApp('/signup')
    const id = await screen.findByLabelText('ユーザー ID')
    const name = screen.getByLabelText('表示名')
    const password = screen.getByLabelText('パスワード')
    await user.type(id, 'taro')
    await user.type(name, 'たろう')
    await user.type(password, 'nagai-aikotoba')
    await user.click(screen.getByRole('button', { name: '登録する' }))
    for (const [box, value] of [[id, 'taro'], [name, 'たろう'], [password, 'nagai-aikotoba']] as const) {
      await user.type(box, 'x')
      fireEvent.change(box, { target: { value: 'kakuchou' } })
      expect(box).toHaveValue(value)
    }
    slow.resolve(json(422, { code: 'validation', message: '入力を確かめてください', fields: { login_id: 'このユーザー ID は使われています' } }))
    await screen.findByText(/このユーザー ID は使われています/)
    await user.type(id, '2')
    expect(id).toHaveValue('taro2')
  })

  it('招待リンク：覚えられなくなっても、「覚えておけません」は出さない（2 つできる前に聞く。Q-696）', async () => {
    const user = userEvent.setup()
    start('POST /api/workspaces/3/invites', { 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }) })
    await openPage(CHANNEL)
    const invites = () => within(screen.getByRole('region', { name: '招待リンク' }))
    breakStorage()
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await settle()
    expect(invites().queryByText(/覚えておけません/)).toBeNull()
  })

  it('招待リンク：結果が分からないまま入り直して押し直しても、同じ合言葉で送る（2 本作らない。Q-600）', async () => {
    const user = userEvent.setup()
    const s = start('POST /api/workspaces/3/invites', {
      'GET /api/workspaces/3/invites': () => json(200, { invites: [] }),
      'POST /api/logout': () => new Response(null, { status: 204 }),
      'POST /api/login': () => json(200, { user: taro }),
    })
    await openPage(CHANNEL)
    const invites = () => within(screen.getByRole('region', { name: '招待リンク' }))
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await leave()
    await relogin(user)
    await s.answer(0, null)
    await comeBack(CHANNEL)
    await user.click(await invites().findByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).toBe(s.sent()[0]?.client_key)
  })

  // 前に作ったものが返ったとき（サーバーは 200。新しく作ったときは 201）。Q-601
  const inviteBody = { invite: { id: 1, token: 'A'.repeat(43), remaining_seconds: 604800 } }
  const REPLAYED_LINK = '前に作ったリンクです。新しくは作っていません。もう 1 つ作るときは、もう一度「新しいリンクを作る」を押してください。'
  it('招待リンク：前に作ったものが返ったら、そう知らせる。もう一度押して新しくできたら「新しいリンクは一覧の下に足しました。」（Q-601）', async () => {
    const user = userEvent.setup()
    const s = start('POST /api/workspaces/3/invites', { 'GET /api/workspaces/3/invites': () => json(200, { invites: [inviteBody.invite] }) })
    await openPage(CHANNEL)
    const invites = () => within(screen.getByRole('region', { name: '招待リンク' }))
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await s.answer(0, json(200, inviteBody))
    // 上の知らせの枠に出す（画面の中に足すと、行と「作る」が下がる。L-203）。
    expect(screen.getByText(REPLAYED_LINK)).toHaveAttribute('role', 'alert')
    expect(invites().queryByText(REPLAYED_LINK)).toBeNull()
    expect(screen.queryByText('新しいリンクは一覧の下に足しました。')).toBeNull()
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await s.answer(1, json(201, { invite: { ...inviteBody.invite, id: 2, token: 'B'.repeat(43) } }))
    expect(screen.getByText('新しいリンクは一覧の下に足しました。')).toBeInTheDocument()
    expect(screen.queryByText(REPLAYED_LINK)).toBeNull()
    expect(s.sent()[1]?.client_key).not.toBe(s.sent()[0]?.client_key)
  })

  it.each([
    ['前に作ったもの（200）', 200, true],
    ['新しく作った（201）', 201, false],
  ])('招待リンク：離れたあとに届いた応答が、%s：前のものだったときだけ枠に出す（Q-601）', async (_n, status, shown) => {
    const user = userEvent.setup()
    const s = start('POST /api/workspaces/3/invites', { 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }) })
    await openPage(CHANNEL)
    await user.click(within(screen.getByRole('region', { name: '招待リンク' })).getByRole('button', { name: '新しいリンクを作る' }))
    await leave()
    await s.answer(0, json(status, inviteBody))
    const notes = screen.queryAllByText('『開発チーム』の招待リンクは、前に作ったものです。新しくは作っていません。')
    expect(notes).toHaveLength(shown ? 1 : 0)
    // 失敗ではないので、赤い枠にしない。
    expect(notes.filter((n) => n.parentElement?.classList.contains('alert-box'))).toHaveLength(0)
  })

  describe('ワークスペース：前に作ったものが返ったとき（Q-601）', () => {
    const PAGE = PAGES[0] as Page
    const NOTE = '『a』は、前に作ったものです。新しくは作っていません。もう 1 つ作るときは、もう一度、ワークスペースを作る画面で作ってください。'
    const made = (status: number) => json(status, { workspace: { id: 20, name: 'a' }, general_conversation_id: 200 })

    it('開いたうえで、赤くない枠で知らせる。新しくできたら、その知らせは消える', async () => {
      const user = userEvent.setup()
      const s = start(PAGE.call)
      await openPage(PAGE)
      await press(user, PAGE, 'a')
      await s.answer(0, made(200))
      await waitFor(() => expect(currentLocation()).toBe(PAGE.madeAt))
      const frame = screen.getByText(NOTE).parentElement
      expect(frame).toHaveClass('info-box')
      expect(frame).not.toHaveClass('alert-box')
      await comeBack(PAGE)
      await press(user, PAGE, 'a')
      await s.answer(1, made(201))
      await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull())
    })

    it('離れたあとに届いたら、画面は動かさず、枠で知らせる', async () => {
      const user = userEvent.setup()
      const s = start(PAGE.call)
      await openPage(PAGE)
      await press(user, PAGE, 'a')
      await leave()
      await s.answer(0, made(200))
      expect(screen.getByText(NOTE)).toBeInTheDocument()
      await settle()
      await waitFor(() => expect(currentLocation()).toBe('/me'))
    })

    it('離れたあとに失敗した赤い知らせが残っているとき：やり直して前のものが返ったら、赤くない知らせに差しかわる', async () => {
      const user = userEvent.setup()
      const s = start(PAGE.call)
      await openPage(PAGE)
      await press(user, PAGE, 'a')
      await leave()
      await s.answer(0, null)
      expect(screen.getByText(/^『a』を作れませんでした。/).parentElement).toHaveClass('alert-box')
      await comeBack(PAGE)
      await press(user, PAGE, 'a')
      await s.answer(1, made(200))
      expect(await screen.findByText(NOTE)).toBeInTheDocument()
      expect(screen.getByText(NOTE).parentElement).not.toHaveClass('alert-box')
      expect(screen.queryByText(/^『a』を作れませんでした。/)).toBeNull()
    })

    it('新しくできたとき（201）は、何も知らせない', async () => {
      const user = userEvent.setup()
      const s = start(PAGE.call)
      await openPage(PAGE)
      await press(user, PAGE, 'a')
      await s.answer(0, made(201))
      await waitFor(() => expect(currentLocation()).toBe(PAGE.madeAt))
      expect(screen.queryByText(/前に作ったもの/)).toBeNull()
    })
  })

  it('チャンネル：前に作ったものが返っても、何も知らせずに開く（同じ名前は 2 つ作れない）', async () => {
    const user = userEvent.setup()
    const s = start(CHANNEL.call)
    await openPage(CHANNEL)
    await press(user, CHANNEL, 'a')
    await s.answer(0, json(200, { conversation: channelA }))
    await waitFor(() => expect(currentLocation()).toBe(CHANNEL.madeAt))
    expect(screen.queryByText(/前に作ったもの/)).toBeNull()
  })

  it('招待リンク：離れて戻ったあとに作れたら、一覧を読み直し、次は新しい合言葉で送る', async () => {
    const user = userEvent.setup()
    const s = start('POST /api/workspaces/3/invites', { 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }) })
    await openPage(CHANNEL)
    const invites = () => within(screen.getByRole('region', { name: '招待リンク' }))
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await leave()
    await comeBack(CHANNEL)
    await invites().findByRole('button', { name: '作っています…' })
    const reads = () => s.server.calls.filter((c) => c.key === 'GET /api/workspaces/3/invites').length
    const before = reads()
    await s.answer(0, json(201, { invite: { id: 1, token: 'A'.repeat(43), remaining_seconds: 604800 } }))
    await waitFor(() => expect(reads()).toBe(before + 1))
    await user.click(await invites().findByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).not.toBe(s.sent()[0]?.client_key)
  })

  it('招待リンク：離れて戻っても「作っています…」で押せず、結果が分からなければ、同じ合言葉で送る（2 本作らない）', async () => {
    const user = userEvent.setup()
    const s = start('POST /api/workspaces/3/invites', { 'GET /api/workspaces/3/invites': () => json(200, { invites: [] }) })
    await openPage(CHANNEL)
    const invites = () => within(screen.getByRole('region', { name: '招待リンク' }))
    await user.click(invites().getByRole('button', { name: '新しいリンクを作る' }))
    await leave()
    await comeBack(CHANNEL)
    await user.click(await invites().findByRole('button', { name: '作っています…' }))
    expect(s.sent()).toHaveLength(1)
    await s.answer(0, broken())
    await user.click(await invites().findByRole('button', { name: '新しいリンクを作る' }))
    await waitFor(() => expect(s.sent()).toHaveLength(2))
    expect(s.sent()[1]?.client_key).toBe(s.sent()[0]?.client_key)
  })
})
