import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installRepeatPress, removeRepeatPressForTest, setWorldForTest } from './lib/repeatPress.ts'
import { makeWorld, mk } from './test/editWorld.tsx'
import { browserPush, currentLocation, json, renderApp, returnToTab } from './test/helpers.tsx'
import { interruptInput } from './test/interrupt.ts'
import { connect, makeProfileWorld, nameBox, profile, push, saveButton, statusBox, T, waitLoaded } from './test/profileWorld.tsx'

// 会話の入力欄のほかの欄（設定・ログイン・プロフィール・絵文字を探す欄）が、返事と重なっても変わらないこと（L-128）。
// 割りこみは test/interrupt.ts のまね。テストの名前の終わりは、場面の一覧（docs/matrix-keep-input.md）のマスの名前。

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

const settle = (ms = 60) => act(async () => void (await new Promise((r) => setTimeout(r, ms))))
const put = (el: Element, value: string) => fireEvent.input(el, { target: { value } })
const answering = () => interruptInput(() => window.dispatchEvent(new Event('focus')))
const unauthenticated = () => json(401, { code: 'unauthenticated', message: 'ログインしてください' })

// 返事を止めておく（release で渡す）。
function held() {
  let release: (r: Response | undefined) => void = () => {}
  const wait = new Promise<Response | undefined>((r) => {
    release = r
  })
  return { handler: () => wait as Promise<Response>, release: (r?: Response) => release(r) }
}

async function openSettings() {
  const w = makeWorld({ isOwner: true })
  renderApp('/w/3/settings')
  await screen.findByRole('heading', { name: '開発チーム の設定' })
  await settle(30)
  return w
}
const channelName = () => screen.getByRole('textbox', { name: /^名前/ }) as HTMLInputElement

async function login(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('パスワード'), 'password123')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
}

describe('設定の画面', () => {
  it('名前を入れたあと、一時保存の画面に戻った合図（pageshow）で出し直しても、同じ文 /G8', async () => {
    await openSettings()
    answering()
    put(channelName(), '新しい名前')
    await settle()
    act(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    await settle()
    expect(channelName().value).toBe('新しい名前')
  })

  it('作れた返事を待つ間の名前の欄には打てず、返事で空になる（消える字はない） /G12', async () => {
    const w = await openSettings()
    const post = held()
    w.on('POST /api/workspaces/3/channels', post.handler)
    const user = userEvent.setup()
    answering()
    await user.type(channelName(), 'design')
    await user.click(screen.getByRole('button', { name: '作る' }))
    await waitFor(() => expect(channelName().readOnly).toBe(true))
    const inputs = vi.fn()
    window.addEventListener('input', inputs)
    await user.type(channelName(), 'xyz')
    window.removeEventListener('input', inputs)
    expect(inputs).not.toHaveBeenCalled()
    expect(channelName().value).toBe('design')
    post.release(json(201, { conversation: { id: 30, kind: 'channel', name: 'design', is_private: false, is_general: false, description: '', joined: true, member_count: 1 } }))
    await settle(200)
    // 作れた会話へ移る。設定を開き直すと、名前の欄は空。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/30'))
    await browserPush('/w/3/settings')
    await screen.findByRole('heading', { name: '開発チーム の設定' })
    await settle()
    expect(channelName().value).toBe('')
  })

  it('種類を押してすぐ、同じ場所で出た別の種類を押すと、今と同じに止まる（onClick があっても効かない） /S7', async () => {
    await openSettings()
    const publicRadio = screen.getByRole('radio', { name: /^パブリック/ }) as HTMLInputElement
    const privateRadio = screen.getByRole('radio', { name: /^プライベート/ }) as HTMLInputElement
    const stopped: unknown[] = []
    // jsdom は場所を測れないので、「その場所に見えているもの」をテストが決める。
    let shown: Element = privateRadio
    installRepeatPress((x) => stopped.push(x))
    setWorldForTest({ byHuman: () => true, shown: (e) => e.isConnected, at: () => shown, rect: () => new DOMRect(0, 0, 20, 20) })
    vi.spyOn(Event.prototype, 'timeStamp', 'get').mockImplementation(() => performance.now())
    try {
      const user = userEvent.setup()
      await user.click(privateRadio)
      expect(privateRadio.checked).toBe(true)
      shown = publicRadio
      await user.click(publicRadio)
      await settle()
      expect(stopped).toHaveLength(1)
      expect(privateRadio.checked).toBe(true)
      expect(publicRadio.checked).toBe(false)
    } finally {
      removeRepeatPressForTest()
      setWorldForTest({})
    }
  })
})

describe('ログインの画面', () => {
  async function openLogin() {
    const w = makeWorld({ me: null })
    renderApp('/login')
    await screen.findByLabelText('ユーザー ID')
    return w
  }

  it('ログインしているかの返事と同時に入れた ID は残る /P2', async () => {
    await openLogin()
    const id = screen.getByLabelText('ユーザー ID') as HTMLInputElement
    const cut = answering()
    put(id, 'taro')
    await returnToTab()
    await settle()
    expect(cut.count()).toBe(1)
    expect(id.value).toBe('taro')
  })

  it('返事を待つ間の伏せ字の欄には打てず、失敗の返事で空になる（消える字はない） /G11', async () => {
    const w = await openLogin()
    const post = held()
    w.on('POST /api/login', post.handler)
    const user = userEvent.setup()
    answering()
    await login(user)
    const password = screen.getByLabelText('パスワード') as HTMLInputElement
    await waitFor(() => expect(password.readOnly).toBe(true))
    const inputs = vi.fn()
    window.addEventListener('input', inputs)
    await user.type(password, 'xyz')
    window.removeEventListener('input', inputs)
    expect(inputs).not.toHaveBeenCalled()
    post.release(json(401, { code: 'invalid_credentials', message: 'x' }))
    await settle()
    await waitFor(() => expect(password.value).toBe(''))
    expect(screen.getByLabelText('ユーザー ID')).toHaveValue('taro')
  })
})

describe('プロフィール（S-08）', () => {
  async function openMe() {
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    await settle(30)
    return s
  }

  it('表示名を入れている間に読み直しの返事が重なっても、入れた文が残る /G6', async () => {
    const s = await openMe()
    await connect()
    await settle(60)
    const read = vi.fn(() => json(200, profile(1, 'taro', 'ほかの画面で直した名前', { status_text: 'ほかの画面で直したステータス', version: 2 })))
    s.w.on('GET /api/me/profile', read)
    // 打つのと同時に、ほかのタブで変えた知らせ（profile）が届いて、読み直す。
    const cut = interruptInput(() => push({ type: 'profile', user_id: 1 }))
    put(nameBox(), '入れた名前')
    cut.stop()
    await settle(200)
    expect(read).toHaveBeenCalledTimes(1)
    // 変えていない欄は替わり（返事が当たった）、入れた欄は残る。
    expect((statusBox() as HTMLInputElement).value).toBe('ほかの画面で直したステータス')
    expect((nameBox() as HTMLInputElement).value).toBe('入れた名前')
  })

  it('保存を待つ間に書き換えたステータスの文は、保存の返事のあとも残る /G7', async () => {
    const s = await openMe()
    const post = held()
    s.w.on('POST /api/me/profile', post.handler)
    const user = userEvent.setup()
    put(statusBox(), '送る文')
    await user.click(saveButton())
    answering()
    put(statusBox(), '書き換えた文')
    expect(saveButton()).toHaveTextContent('保存しています…')
    post.release(json(200, profile(1, 'taro', '山田 太郎', { status_text: '送る文', version: 2 })))
    await settle(200)
    // 返事が当たった：保存中が終わって、保存できた知らせが出る。
    expect(saveButton()).toHaveTextContent('保存する')
    expect(screen.getByText(T.SAVED)).toBeInTheDocument()
    expect((statusBox() as HTMLInputElement).value).toBe('書き換えた文')
  })

  it('表示名を入れるのと同時に 401 の返事が着いても、ログインし直すと欄に戻る /P7', async () => {
    const s = await openMe()
    const cut = interruptInput(() => {
      s.w.me = null
      s.w.on('GET /api/me/profile', unauthenticated)
      window.dispatchEvent(new Event('focus'))
    })
    put(nameBox(), '切れる直前の名前')
    cut.stop()
    await settle(200)
    await waitFor(() => expect(currentLocation()).toContain('/login'))
    delete s.w.overrides['GET /api/me/profile']
    await login(userEvent.setup())
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    await waitLoaded()
    expect((nameBox() as HTMLInputElement).value).toBe('切れる直前の名前')
  })
})

describe('絵文字を探す欄', () => {
  it('✕ で消すのと返事が重なっても、欄は空で、候補は絞られていない並びに戻る /M3/K1', async () => {
    makeWorld({ messages: [mk(1)] })
    renderApp('/w/3/c/7')
    fireEvent.click(await screen.findByRole('button', { name: '絵文字を入れる' }))
    await waitFor(() => expect(document.querySelectorAll('[data-cell]').length).toBeGreaterThan(0))
    const box = screen.getByLabelText('絵文字を探す') as HTMLInputElement
    const cells = () => [...within(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).queryAllByRole('button')].map((b) => b.textContent).join('')
    const all = cells()
    answering()
    put(box, 'ねこ')
    await settle()
    expect(cells()).not.toBe(all)
    // ✕ は、欄を空にして input を出す。
    fireEvent.input(box, { target: { value: '' }, inputType: 'deleteContentBackward' })
    await returnToTab()
    await settle()
    expect(box.value).toBe('')
    expect(cells()).toBe(all)
    cleanup()
  })
})
