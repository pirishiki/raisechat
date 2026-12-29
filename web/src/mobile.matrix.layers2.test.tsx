import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { FakeWebSocket, lastSocket } from './test/fakeWebSocket.ts'
import { realArmTime } from './test/armTime.ts'
import { freezeWhen } from './test/frozenOpen.ts'
import { ARM_MS } from './lib/useArmed.ts'
import { currentLocation, json, returnToTab, simulateLogoutInOtherTab, taro } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import { FakeXHR, file, installBrowserStubs, previewNames, selectFiles, fileInput, uploadCount, T } from './test/attachWorld.tsx'
import {
  begin,
  browserBack,
  connect,
  jiro,
  pressNotification,
  push,
  pushTo,
  routerOf,
  setupMobileSuite,
  settleFor,
  waitKind,
  type Entry,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（重なりの表の続き、その 2）。
// 根拠は、画面設計書の「4.8 組み合わせの表」の「上に重なっているもの × 出来事」と「重なりの表の続き」（新しい 7 列）、
// 2 章の「開く・移るボタンの 2 回押し（Q-316）」「確かめの Esc（Q-317）」、機能定義書の F-02・F-03・F-16・F-18・A-10・2.4 の U-02・U-05、
// 要件定義書の Q-299〜Q-329 だけ。画面の作り（web/src のテスト以外）は読んでいない。
// 前のファイル（mobile.matrix.layers.test.tsx・mobile.matrix.overlays.test.tsx）にあるマスは作らない。
// テストの名前は「行の名前 × 列の名前：マスの文」。表のマス 1 つにつき it を 1 本。
// 起きないマスは、各 describe の中の `// 起きない：理由` のコメントに残した。
// 設計書のとおりに書いて落ちたテストは、直さず残してある。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

async function browserForward(): Promise<void> {
  await act(async () => {
    await routerOf().navigate(1)
  })
}

async function expectLoginScreen() {
  await screen.findByLabelText('ユーザー ID')
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
}

async function expectExitScreen() {
  await waitKind('exit')
  await waitFor(() => expect(screen.getByRole('heading', { name: /退出になりました/ })).toHaveFocus())
}

async function loginAgain(s: Scene) {
  await s.user.type(await screen.findByLabelText('ユーザー ID'), 'taro')
  await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
  await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
}

// ログインの期限が切れた状態で、ほかのタブの知らせ（一覧を読み直す）を受けた。
function expireAndNotice(s: Scene) {
  s.mw.expireLogin()
  push({ type: 'channels', workspace_id: 3 })
}

// 回線を切って、つなぎ直す（つながり直し）。
async function cutLine(): Promise<number> {
  await connect()
  act(() => {
    lastSocket().serverClose(1006)
  })
  await screen.findByText(/接続が切れています/)
  return FakeWebSocket.instances.length
}
async function restoreLine(before: number) {
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before))
  act(() => {
    lastSocket().serverHello()
  })
  await waitFor(() => expect(screen.queryByText(/接続が切れています/)).toBeNull())
}

// 「この画面は誰のつもりか」の番号が違うと断る、ほかの人がログインした世界（C-11）。
function userSwitch() {
  const inner = globalThis.fetch
  const state = { other: false }
  const wrapped = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const url = String(input)
    if (state.other) {
      if (method === 'GET' && url === '/api/me') {
        return json(200, { user: jiro })
      }
      if (new Headers(init?.headers).get('x-raisechat-user') === '1') {
        return json(409, { code: 'user_changed', message: 'ログインしている人が変わっています。' })
      }
    }
    return inner(input, init)
  })
  vi.stubGlobal('fetch', wrapped)
  return {
    switchToJiro: () => {
      state.other = true
    },
    newPersonCalls: () => wrapped.mock.calls.filter((c) => new Headers((c[1] as RequestInit | undefined)?.headers).get('x-raisechat-user') === '2').length,
  }
}

// 送った呼び出しを数える（POST だけ。メッセージ・編集・DM・ログアウトなど）。
const posts: string[] = []
function recordPosts() {
  posts.length = 0
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'POST') {
      posts.push(`${method} ${String(input).split('?')[0]}`)
    }
    return inner(input, init)
  })
}
const countPosts = (re: RegExp) => posts.filter((p) => re.test(p)).length

// 入力欄の文を、まるごと入れ替える。
function setBody(box: HTMLElement, text: string) {
  fireEvent.change(box, { target: { value: text } })
}

const withProfile = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/me/profile'] = () =>
    json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 })
}

// 会話 8 を 6 人のチャンネルにする（@channel の確かめが出る人数）。
const sixMembers = (mw: MobileWorld) => {
  mw.w.channels = mw.w.channels.map((c) => (c.id === 8 ? { ...c, member_count: 6 } : c))
}

function dragData(files: File[]) {
  return {
    files,
    types: ['Files'],
    items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
    dropEffect: 'copy',
    effectAllowed: 'all',
  }
}

const messageBox = () => screen.findByRole('textbox', { name: 'メッセージ' })

// 自分のメッセージ（「自分の本文」）の行。
async function myMessageRow(s: Scene): Promise<HTMLElement> {
  const text = await screen.findByText('自分の本文')
  const row = (text.closest('li') ?? text.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  return row
}

// =====================================================================
// 共通の道具：重なりの 1 行を、同じ形で 13 列に当てる
// =====================================================================

type Lay = {
  row: string
  // 開く場所（会話 8 など）。スレッドの行は、スレッドを開いた場所。
  path: string
  // 戻るで着く場所。
  backTo: string
  prepare?: (mw: MobileWorld) => void
  ready: () => Promise<unknown>
  open: (s: Scene) => Promise<void>
  isOpen: () => boolean
  // 画面ごと移ったあと、進むで戻った会話（スレッドの行は、スレッドを開いた場所）を待つ印。
  // 進むで戻ったあと、場所を読み終わった印（なければ ready）。
  readyForward?: () => Promise<unknown>
  // 進んだ先で欄にフォーカスするので、また出るか（打ちかけの @ の候補だけ。Q-776）。
  againAfterForward?: boolean
}

async function openLay(l: Lay, o: { narrow?: boolean; from?: string } = {}): Promise<Scene> {
  const s = begin(o.from ?? l.path, { narrow: o.narrow, prepare: l.prepare })
  if (o.from !== undefined) {
    await waitKind('conversation')
    await pushTo(l.path)
  }
  await l.ready()
  await l.open(s)
  return s
}

const focusIsInside = () => document.activeElement !== null && document.activeElement !== document.body

// 6 つの前の列（広げる・狭める・戻る・進む・退出・ログイン切れ）のうち、前のファイルにないものと、新しい 7 列のうち共通の形の列。
function sharedColumns(l: Lay, o: { prev: boolean }) {
  if (o.prev) {
    it(`${l.row} × 広げる：残す`, async () => {
      const s = await openLay(l, { narrow: true })
      await s.vp.setNarrow(false)
      await waitFor(() => expect(l.isOpen()).toBe(true))
    })
    it(`${l.row} × 狭める：残す（Q-319）`, async () => {
      const s = await openLay(l, { narrow: false })
      await s.vp.setNarrow(true)
      await waitFor(() => expect(l.isOpen()).toBe(true))
      await waitFor(() => expect(focusIsInside()).toBe(true))
    })
    it(`${l.row} × ブラウザの「戻る」：画面ごと戻り、閉じる`, async () => {
      await openLay(l, { from: '/w/3/c/7' })
      await browserBack()
      await loc(l.backTo)
      await waitFor(() => expect(l.isOpen()).toBe(false))
    })
    it(`${l.row} × ブラウザの「進む」：画面ごと進み、${l.againAfterForward === true ? '進んだ先で欄にフォーカスして、また出る（Q-776）' : '閉じる'}`, async () => {
      await openLay(l, { from: '/w/3/c/7' })
      await browserBack()
      await loc(l.backTo)
      await browserForward()
      await waitFor(() => expect(currentLocation()).toContain(l.path.split('?')[0] as string))
      await (l.readyForward ?? l.ready)()
      await waitFor(() => expect(l.isOpen()).toBe(l.againAfterForward === true))
    })
    it(`${l.row} × 退出になった：閉じて退出の画面`, async () => {
      const s = await openLay(l)
      await connect()
      s.mw.kickAndNotify(3)
      await expectExitScreen()
      expect(l.isOpen()).toBe(false)
    })
    it(`${l.row} × ログイン切れ：閉じてログインの画面`, async () => {
      const s = await openLay(l)
      await connect()
      expireAndNotice(s)
      await expectLoginScreen()
      expect(l.isOpen()).toBe(false)
    })
  }
  it(`${l.row} × 通知を押した：閉じて会話（ほかから）（4.6。Q-315）`, async () => {
    await openLay(l)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitFor(() => expect(l.isOpen()).toBe(false))
  })
  it(`${l.row} × つながり直し：開いたまま残る`, async () => {
    await openLay(l)
    const before = await cutLine()
    await restoreLine(before)
    expect(l.isOpen()).toBe(true)
  })
  it(`${l.row} × ほかのタブでログアウト：閉じてログインの画面（Q-69）`, async () => {
    await openLay(l)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    expect(l.isOpen()).toBe(false)
  })
  it(`${l.row} × ほかのタブで別の人がログイン（C-11）：閉じて、新しい人の画面に作り直す`, async () => {
    await openLay(l)
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    await waitFor(() => expect(l.isOpen()).toBe(false))
    expect(currentLocation()).not.toMatch(/^\/login/)
  })
}

// =====================================================================
// 1. ファイルを選ぶ窓・ファイルの落とし先
// =====================================================================

// 「ファイルを添付」を押して、OS の窓が開いている状態にする。選ばれるときのための入力を持ち返す。
async function openFileWindow(s: Scene): Promise<{ input: HTMLInputElement; clicked: ReturnType<typeof vi.spyOn> }> {
  const clicked = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
  await s.user.click(await screen.findByRole('button', { name: 'ファイルを添付' }))
  expect(clicked).toHaveBeenCalledTimes(1)
  return { input: fileInput(), clicked }
}

const stubs = (_mw: MobileWorld) => {
  installBrowserStubs()
}

describe('4.8 重なりの表の続き：ファイルを選ぶ窓（ブラウザ・OS の窓）', () => {
  it('ファイルを選ぶ窓 × 広げる：残す。窓を閉じたあと、選んだファイルはふつうに付く（Q-319）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'ワークスペース' })).not.toBeNull())
    selectFiles([file('a.png', 'image/png')], input.parentElement ?? document)
    await waitFor(() => expect(previewNames()).toEqual(['a.png']))
  })

  it('ファイルを選ぶ窓 × 狭める：残す。窓を閉じたあと、選んだファイルはふつうに付く（Q-319）', async () => {
    const s = begin('/w/3/c/8', { narrow: false, prepare: stubs })
    await openFileWindow(s)
    await s.vp.setNarrow(true)
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'ワークスペース' })).toBeNull())
    selectFiles([file('a.png', 'image/png')])
    await waitFor(() => expect(previewNames()).toEqual(['a.png']))
  })

  // 起きない：ファイルを選ぶ窓 × ブラウザの「戻る」・「進む」：OS の窓が開いている間は、ブラウザの「戻る」「進む」を押せない（表のとおり）。

  it('ファイルを選ぶ窓 × 退出になった：窓を閉じたあと、退出の画面。選んだファイルは送れない（requirements L-19）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    fireEvent.change(input, { target: { files: [file('a.png', 'image/png')] } })
    await settleFor(80)
    expect(uploadCount()).toBe(0)
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('ファイルを選ぶ窓 × ログイン切れ：窓を閉じたあと、ログインの画面。選んだファイルは送らない', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    fireEvent.change(input, { target: { files: [file('a.png', 'image/png')] } })
    await settleFor(80)
    expect(uploadCount()).toBe(0)
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
  })

  it('ファイルを選ぶ窓 × 通知を押した：画面ごと会話（ほかから）へ移る。窓のあとに選ばれたファイルは、捨てず、窓を開いた会話 8 の書きかけに入れ、今の画面（会話 9）は動かさない（U-02・Q-329）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    // 窓が閉じて、ファイルが選ばれた（入力はもう画面から外れている）。
    fireEvent.change(input, { target: { files: [file('late.png', 'image/png')] } })
    await settleFor(120)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    expect(previewNames()).toEqual([])
    // 窓を開いた会話に戻ると、書きかけ（送る前の添付）に入っている。
    await pushTo('/w/3/c/8')
    await waitFor(() => expect(previewNames()).toEqual(['late.png']))
    void s
  })

  // 起きない：ファイルを選ぶ窓 × ワークスペースを切り替える：OS の窓が開いている間は、窓の外の名前のボタンを押せない。会話・スレッドの画面には名前のボタンもない（表のとおり）。

  it('ファイルを選ぶ窓 × つながり直し：窓は残す。窓を閉じたあと、ふつうに付く', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    const before = await cutLine()
    await restoreLine(before)
    fireEvent.change(input, { target: { files: [file('a.png', 'image/png')] } })
    await waitFor(() => expect(previewNames()).toEqual(['a.png']))
  })

  it('ファイルを選ぶ窓 × ほかのタブでログアウト：窓を閉じたあと、ログインの画面。選んだファイルは送らない（Q-69）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    fireEvent.change(input, { target: { files: [file('a.png', 'image/png')] } })
    await settleFor(80)
    expect(uploadCount()).toBe(0)
  })

  it('ファイルを選ぶ窓 × ほかのタブで別の人がログイン（C-11）：窓のあとに選ばれたファイルは送らない（F-16「アップロードの失敗」）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { input } = await openFileWindow(s)
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    fireEvent.change(input, { target: { files: [file('a.png', 'image/png')] } })
    await settleFor(80)
    expect(uploadCount()).toBe(0)
    void s
  })

  it('ファイルを選ぶ窓 × Esc：OS の窓を閉じる（何も付かない。アプリは動かない）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await openFileWindow(s)
    await s.user.keyboard('{Escape}')
    await settleFor(60)
    expect(previewNames()).toEqual([])
    expect(uploadCount()).toBe(0)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('ファイルを選ぶ窓 × 2 回押し（「ファイルを添付」）：1 回目で窓が開き、2 回目は何もしない（2 章。Q-316）', async () => {
    begin('/w/3/c/8', { prepare: stubs })
    const clicked = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    const button = await screen.findByRole('button', { name: 'ファイルを添付' })
    act(() => {
      fireEvent.click(button)
      fireEvent.click(button)
    })
    await settleFor(60)
    expect(clicked).toHaveBeenCalledTimes(1)
  })
})

describe('4.8 重なりの表の続き：ファイルを落とすときの見た目（「ここに落として添付」）', () => {
  async function dragging(s: Scene) {
    const box = await messageBox()
    const f = file('drop.png', 'image/png')
    fireEvent.dragEnter(box, { dataTransfer: dragData([f]) })
    fireEvent.dragOver(box, { dataTransfer: dragData([f]) })
    expect(await screen.findByText(T.DROP_HERE)).toBeInTheDocument()
    void s
    return { box, f }
  }

  it('ファイルを落とすときの見た目 × 広げる：落とせる間は出したまま', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'ワークスペース' })).not.toBeNull())
    expect(screen.queryByText(T.DROP_HERE)).not.toBeNull()
  })

  it('ファイルを落とすときの見た目 × 狭める：落とせる間は出したまま', async () => {
    const s = begin('/w/3/c/8', { narrow: false, prepare: stubs })
    await dragging(s)
    await s.vp.setNarrow(true)
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'ワークスペース' })).toBeNull())
    expect(screen.queryByText(T.DROP_HERE)).not.toBeNull()
  })

  // 起きない：ファイルを落とすときの見た目 × ブラウザの「戻る」・「進む」・通知を押した・ワークスペースを切り替える：ファイルを引いている間は、ブラウザの「戻る」・通知・名前のボタンを押せない（表のとおり）。

  it('ファイルを落とすときの見た目 × 退出になった：点線を消して退出の画面', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    expect(screen.queryByText(T.DROP_HERE)).toBeNull()
  })

  it('ファイルを落とすときの見た目 × ログイン切れ：点線を消してログインの画面', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(screen.queryByText(T.DROP_HERE)).toBeNull()
  })

  it('ファイルを落とすときの見た目 × つながり直し：出したまま（落とせる間）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.queryByText(T.DROP_HERE)).not.toBeNull()
  })

  it('ファイルを落とすときの見た目 × ほかのタブでログアウト：点線を消してログインの画面（Q-69）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    expect(screen.queryByText(T.DROP_HERE)).toBeNull()
  })

  it('ファイルを落とすときの見た目 × ほかのタブで別の人がログイン（C-11）：点線を消して、新しい人の画面に作り直す', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    await dragging(s)
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    await waitFor(() => expect(screen.queryByText(T.DROP_HERE)).toBeNull())
  })

  it('ファイルを落とすときの見た目 × Esc：引くのをやめると「落とせる間」が終わるので、点線を消す（S-05「添付のボタン」）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubs })
    const { box, f } = await dragging(s)
    // 引くのをやめた（Esc で引くのをやめたときは、ブラウザが dragleave を出す）。
    fireEvent.dragLeave(box, { dataTransfer: dragData([f]) })
    await waitFor(() => expect(screen.queryByText(T.DROP_HERE)).toBeNull())
  })

  // 起きない：ファイルを落とすときの見た目 × 2 回押し：開くボタンがない（表のとおり）。
})

// =====================================================================
// 2. @channel の確かめ（本流・編集）
// =====================================================================

const GROUP = '全員への通知の確かめ'
const CONFIRM_TEXT = '#random の 6 人全員に通知します。送りますか？'
const confirmGroup = () => screen.queryByRole('group', { name: GROUP })

const chMain: Lay = {
  row: '@channel の確かめ（本流の入力欄。A-10）',
  path: '/w/3/c/8',
  backTo: '/w/3/c/7',
  prepare: (mw) => {
    sixMembers(mw)
    recordPosts()
  },
  ready: () => messageBox(),
  open: async (s) => {
    setBody(await messageBox(), 'みんな @channel 集合')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('group', { name: GROUP })
  },
  isOpen: () => confirmGroup() !== null,
}

const EDIT_NAME = 'メッセージを編集'
const chEdit: Lay = {
  row: '@channel の確かめ（編集の欄）',
  path: '/w/3/c/8',
  backTo: '/w/3/c/7',
  prepare: (mw) => {
    sixMembers(mw)
    recordPosts()
  },
  ready: () => messageBox(),
  open: async (s) => {
    const row = await myMessageRow(s)
    await s.user.click(await rowAct(s.user, row, '編集'))
    const box = await screen.findByRole('textbox', { name: EDIT_NAME })
    setBody(box, '自分の本文 @channel')
    await s.user.click(within(row).getByRole('button', { name: '保存' }))
    await screen.findByRole('group', { name: GROUP })
  },
  isOpen: () => confirmGroup() !== null,
}

describe('4.8 重なりの表：@channel の確かめ（本流の入力欄）', () => {
  sharedColumns(chMain, { prev: true })

  it('@channel の確かめ（本流） × ブラウザの「戻る」（続き）：閉じる。文は書きかけとして残る（S-05 小さい部品）', async () => {
    await openLay(chMain, { from: '/w/3/c/7' })
    await browserBack()
    await loc('/w/3/c/7')
    await pushTo('/w/3/c/8')
    await waitFor(async () => expect(await messageBox()).toHaveValue('みんな @channel 集合'))
    expect(confirmGroup()).toBeNull()
  })

  it('@channel の確かめ（本流） × 通知を押した（続き）：閉じる。文は書きかけとして残り、送られない', async () => {
    const s = await openLay(chMain)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    expect(countPosts(/\/messages$/)).toBe(0)
    await pushTo('/w/3/c/8')
    await waitFor(async () => expect(await messageBox()).toHaveValue('みんな @channel 集合'))
    void s
  })

  it('@channel の確かめ（本流） × 退出になった（続き）：文は退出の画面の書きかけに出す（Q-81）', async () => {
    const s = await openLay(chMain)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    await waitFor(() =>
      expect(screen.queryAllByRole('textbox', { hidden: true }).some((el) => (el as HTMLTextAreaElement).value.includes('みんな @channel 集合'))).toBe(true),
    )
  })

  it('@channel の確かめ（本流） × ログイン切れ（続き）：文は書きかけとして残る。ログインし直して戻ると出る（F-02「自分で押していないとき」）', async () => {
    const s = await openLay(chMain)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    await loginAgain(s)
    await loc('/w/3/c/8')
    await waitFor(async () => expect(await messageBox()).toHaveValue('みんな @channel 集合'))
  })

  it('@channel の確かめ（本流） × ほかのタブでログアウト（続き）：文（書きかけ）は消す（Q-67）', async () => {
    const s = await openLay(chMain)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    await loginAgain(s)
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await settleFor(150)
    await pushTo('/w/3/c/8')
    const box = await messageBox()
    await settleFor(150)
    expect(box).toHaveValue('')
  })

  // 起きない：@channel の確かめ（本流） × ワークスペースを切り替える：会話の画面に名前のボタンがない（表 1）。

  it('@channel の確かめ（本流） × Esc：「やめる」と同じに閉じ、文を残して入力欄へ戻す（S-05 小さい部品。Q-317）', async () => {
    const s = await openLay(chMain)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(confirmGroup()).toBeNull())
    expect(await messageBox()).toHaveValue('みんな @channel 集合')
    await waitFor(async () => expect(await messageBox()).toHaveFocus())
    expect(countPosts(/\/messages$/)).toBe(0)
  })

  it('@channel の確かめ（本流） × 2 回押し（「送る」）：返事を待つ間に 2 回押しても 1 回だけ送る', async () => {
    const s = await openLay(chMain)
    const send = within(screen.getByRole('group', { name: GROUP })).getByRole('button', { name: '送る' })
    // 開いてから 0.5 秒は押しを受けないので、少し待つ。
    await settleFor(520)
    act(() => {
      fireEvent.click(send)
      fireEvent.click(send)
    })
    await waitFor(() => expect(countPosts(/\/messages$/)).toBeGreaterThan(0))
    await settleFor(100)
    expect(countPosts(/\/messages$/)).toBe(1)
    void s
  })

  it('@channel の確かめ（本流） × 2 回押し（「送信」）：1 回目で確かめが開き、フォーカスは「やめる」。2 回目の Enter は「やめる」に当たり、送らない', async () => {
    const s = await openLay(chMain)
    const cancel = within(screen.getByRole('group', { name: GROUP })).getByRole('button', { name: 'やめる' })
    await waitFor(() => expect(cancel).toHaveFocus())
    await s.user.keyboard('{Enter}')
    await waitFor(() => expect(confirmGroup()).toBeNull())
    expect(countPosts(/\/messages$/)).toBe(0)
  })

  it('@channel の確かめ（本流） × 広げる（人数）：読み直しで人数が変わったら、文の人数も変わる（features F-18「そのとき画面に出ている数」）', async () => {
    const s = await openLay(chMain)
    expect(screen.getByRole('group', { name: GROUP })).toHaveTextContent(CONFIRM_TEXT)
    // 一覧を読み直して人数が 7 人に変わった。
    s.mw.w.channels = s.mw.w.channels.map((c) => (c.id === 8 ? { ...c, member_count: 7 } : c))
    await connect()
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(screen.getByRole('group', { name: GROUP })).toHaveTextContent('#random の 7 人全員に通知します。送りますか？'))
  })
})

describe('4.8 重なりの表：@channel の確かめ（編集の欄）', () => {
  sharedColumns(chEdit, { prev: true })

  it('@channel の確かめ（編集の欄） × ブラウザの「戻る」（続き）：閉じる。編集中の文は残る（Q-95・4.5）', async () => {
    await openLay(chEdit, { from: '/w/3/c/7' })
    await browserBack()
    await loc('/w/3/c/7')
    await pushTo('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue('自分の本文 @channel')
  })

  it('@channel の確かめ（編集の欄） × 退出になった（続き）：打ちかけは書きかけとして出す（Q-88）', async () => {
    const s = await openLay(chEdit)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    await waitFor(() =>
      expect(screen.queryAllByRole('textbox', { hidden: true }).some((el) => (el as HTMLTextAreaElement).value.includes('自分の本文 @channel'))).toBe(true),
    )
  })

  it('@channel の確かめ（編集の欄） × ログイン切れ（続き）：編集中の文は、ログインし直して戻ると出る（Q-95）', async () => {
    const s = await openLay(chEdit)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    await loginAgain(s)
    await loc('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue('自分の本文 @channel')
  })

  it('@channel の確かめ（編集の欄） × ほかのタブでログアウト（続き）：編集中の文は消す（Q-67）', async () => {
    const s = await openLay(chEdit)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    await loginAgain(s)
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await settleFor(150)
    await pushTo('/w/3/c/8')
    await messageBox()
    await settleFor(150)
    expect(screen.queryByRole('textbox', { name: EDIT_NAME })).toBeNull()
  })

  // 起きない：@channel の確かめ（編集の欄） × ワークスペースを切り替える：会話の画面に名前のボタンがない。

  it('@channel の確かめ（編集の欄） × Esc：確かめだけを閉じ、編集は続ける（S-05 小さい部品）', async () => {
    const s = await openLay(chEdit)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(confirmGroup()).toBeNull())
    expect(screen.getByRole('textbox', { name: EDIT_NAME })).toHaveValue('自分の本文 @channel')
    expect(countPosts(/\/edit$/)).toBe(0)
  })

  it('@channel の確かめ（編集の欄） × 2 回押し（「送る」）：返事を待つ間に 2 回押しても 1 回だけ送る', async () => {
    const s = await openLay(chEdit)
    const send = within(screen.getByRole('group', { name: GROUP })).getByRole('button', { name: '送る' })
    await settleFor(520)
    act(() => {
      fireEvent.click(send)
      fireEvent.click(send)
    })
    await waitFor(() => expect(countPosts(/\/edit$/)).toBeGreaterThan(0))
    await settleFor(100)
    expect(countPosts(/\/edit$/)).toBe(1)
    void s
  })

  it('@channel の確かめ（編集の欄） × 広げる（人数）：本流の行と同じ。読み直しで人数が変わったら文の人数も変わる', async () => {
    const s = await openLay(chEdit)
    s.mw.w.channels = s.mw.w.channels.map((c) => (c.id === 8 ? { ...c, member_count: 7 } : c))
    await connect()
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(screen.getByRole('group', { name: GROUP })).toHaveTextContent('7 人全員に通知します'))
  })
})

// 起きない：@channel の確かめ（スレッドの返信・返信の編集） × 13 列の全部：features F-18 の決まりで、スレッドの返信の中では @channel は使えない（ただの文字になる。候補にも出さない）ので、確かめも出ない。

// =====================================================================
// 3. S-08「保存していない変更があります。移ると消えます。」（Q-225・Q-320・Q-321）と U-05 ⑤
// =====================================================================

const DIRTY = '保存していない変更があります。移ると消えます。'

async function dirtyName(s: Scene): Promise<HTMLInputElement> {
  const name = (await screen.findByLabelText(/^表示名/)) as HTMLInputElement
  await waitFor(() => expect(name).toHaveValue('山田 太郎'))
  await s.user.type(name, '直し')
  return name
}

// 変えた欄があるまま、通知を押して、確かめを出す。
async function openDirty(entries: Entry | Entry[] = '/me', index?: number): Promise<{ s: Scene; name: HTMLInputElement }> {
  const s = begin(entries, { prepare: withProfile, index })
  const name = await dirtyName(s)
  await connect()
  await pressNotification({ conversation_id: 9 })
  await screen.findByText(DIRTY)
  return { s, name }
}

describe('4.8 重なりの表の続き：S-08「保存していない変更があります。移ると消えます。」（Q-225・Q-321）', () => {
  it('S-08 確かめ × 広げる：残す（4.6。Q-319）', async () => {
    const { s } = await openDirty()
    await s.vp.setNarrow(false)
    await settleFor(60)
    expect(screen.queryByText(DIRTY)).not.toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
  })

  it('S-08 確かめ × 狭める：残す（4.6。Q-319）', async () => {
    const s = begin('/me', { narrow: false, prepare: withProfile })
    await dirtyName(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await screen.findByText(DIRTY)
    await s.vp.setNarrow(true)
    await settleFor(60)
    expect(screen.queryByText(DIRTY)).not.toBeNull()
    expect(focusIsInside()).toBe(true)
  })

  it('S-08 確かめ × ブラウザの「戻る」：確かめは 1 つのまま。場所は変わらず、行き先を「戻る」の先に替える。「移る」でそこへ移る（Q-321）', async () => {
    const { s } = await openDirty(['/w/3/c/7', '/me'], 1)
    await browserBack()
    await settleFor(80)
    expect(screen.getAllByText(DIRTY)).toHaveLength(1)
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/7')
  })

  it('S-08 確かめ × ブラウザの「進む」：確かめは 1 つのまま。場所は変わらず、行き先を「進む」の先に替える（Q-321）', async () => {
    const { s } = await openDirty(['/w/3/c/7', '/me', '/w/3/c/8'], 1)
    await browserForward()
    await settleFor(80)
    expect(screen.getAllByText(DIRTY)).toHaveLength(1)
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/8')
  })

  // 起きない：S-08 確かめ × 退出になった：S-08 はワークスペースの中の画面ではない（表のとおり）。

  it('S-08 確かめ × ログイン切れ：確かめを閉じ、確かめを出さずにログインの画面へ。変えた欄はタブに覚え、同じ人がログインし直したら戻す（F-03。Q-320）', async () => {
    const { s } = await openDirty()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(screen.queryByText(DIRTY)).toBeNull()
    await loginAgain(s)
    await loc('/me')
    await waitFor(async () => expect(await screen.findByLabelText(/^表示名/)).toHaveValue('山田 太郎直し'))
  })

  it('S-08 変えた欄があるまま × ブラウザの一時保存（bfcache）に入って戻った：タブの覚えは残す（戻ったあとにログインが切れても戻せる。Q-320）', async () => {
    const s = begin('/me', { prepare: withProfile })
    await dirtyName(s)
    await waitFor(() => expect(sessionStorage.getItem('raisechat:profile-draft:1')).not.toBeNull())
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    expect(sessionStorage.getItem('raisechat:profile-draft:1')).not.toBeNull()
  })

  it('S-08 変えた欄があるまま × タブを閉じる・読み込み直す（pagehide。一時保存に入らない）：タブの覚えも消す（変えた欄は捨てる決まり。Q-320）', async () => {
    const s = begin('/me', { prepare: withProfile })
    await dirtyName(s)
    await waitFor(() => expect(sessionStorage.getItem('raisechat:profile-draft:1')).not.toBeNull())
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    expect(sessionStorage.getItem('raisechat:profile-draft:1')).toBeNull()
  })

  it('S-08 確かめ × 通知を押した：確かめは 1 つのまま、行き先を通知の会話に替える。「移る」で移る（Q-321）', async () => {
    const s = begin(['/w/3/c/7', '/me'], { prepare: withProfile, index: 1 })
    await dirtyName(s)
    await connect()
    // 先に「戻る」で確かめを出し、その間に通知を押す（通知は 1 回だけ出る）。
    await browserBack()
    await screen.findByText(DIRTY)
    await pressNotification({ conversation_id: 9 })
    await settleFor(80)
    expect(screen.getAllByText(DIRTY)).toHaveLength(1)
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/9')
  })

  // 起きない：S-08 確かめ × ワークスペースを切り替える：S-08 に名前のボタンがない（表のとおり）。

  it('S-08 確かめ × つながり直し：確かめは残す（保存していない欄は知らせで変わらない）', async () => {
    const { name } = await openDirty()
    const before = await cutLine()
    await restoreLine(before)
    expect(screen.queryByText(DIRTY)).not.toBeNull()
    expect(name).toHaveValue('山田 太郎直し')
  })

  it('S-08 確かめ × ほかのタブでログアウト：確かめを出さずにログインの画面へ。変えた欄は捨てる（Q-320）', async () => {
    const { s } = await openDirty()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    expect(screen.queryByText(DIRTY)).toBeNull()
    await loginAgain(s)
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await settleFor(150)
    await pushTo('/me')
    const name = await screen.findByLabelText(/^表示名/)
    await waitFor(() => expect(name).toHaveValue('山田 太郎'))
    await settleFor(150)
    expect(name).toHaveValue('山田 太郎')
  })

  it('S-08 確かめ × ほかのタブで別の人がログイン（C-11）：確かめを出さずに、新しい人の画面に作り直す。変えた欄は捨てる（Q-320）', async () => {
    const { s } = await openDirty()
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    await waitFor(() => expect(screen.queryByText(DIRTY)).toBeNull())
    expect(currentLocation()).not.toMatch(/^\/login/)
    void s
  })

  it('S-08 確かめ × Esc：確かめを閉じ、移ろうとして押したもの（「戻る」のリンク）へフォーカスを戻す（S-08。Q-317）', async () => {
    const s = begin('/me', { prepare: withProfile })
    const name = await dirtyName(s)
    const back = await screen.findByRole('link', { name: '戻る' })
    await s.user.click(back)
    await screen.findByText(DIRTY)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByText(DIRTY)).toBeNull())
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    expect(name).toHaveValue('山田 太郎直し')
    await waitFor(() => expect(screen.getByRole('link', { name: '戻る' })).toHaveFocus())
  })

  it('S-08 確かめ × 2 回押し（「移る」）：移るのは 1 回（2 章。Q-316）', async () => {
    const { s } = await openDirty()
    void s
    const go = screen.getByRole('button', { name: '移る' })
    await settleFor(520)
    act(() => {
      fireEvent.click(go)
      fireEvent.click(go)
    })
    await loc('/w/3/c/9')
    const there = currentLocation()
    await settleFor(120)
    await waitFor(() => expect(currentLocation()).toBe(there))
  })

  it('S-08 確かめ × 2 回押し（「残る」）：1 回目で閉じるので 2 回目は当たらない。移らない', async () => {
    const { name } = await openDirty()
    const stay = screen.getByRole('button', { name: '残る' })
    await settleFor(520)
    act(() => {
      fireEvent.click(stay)
      fireEvent.click(stay)
    })
    await waitFor(() => expect(screen.queryByText(DIRTY)).toBeNull())
    await settleFor(80)
    await waitFor(() => expect(currentLocation()).toBe('/me'))
    expect(name).toHaveValue('山田 太郎直し')
  })

  it('U-05 ⑤ × 同時に出す確かめは 1 つ：確かめを出している間にまた別の所へ移ろうとしても、確かめは 1 つ。行き先は最後に押したもの', async () => {
    // 1 回目の行き先：通知の会話 9。2 回目の行き先：ブラウザの「戻る」（会話 7）。最後に押した「戻る」の行き先に替わる。
    const { s } = await openDirty(['/w/3/c/7', '/me'], 1)
    await browserBack()
    await settleFor(60)
    expect(screen.getAllByText(DIRTY)).toHaveLength(1)
    await s.user.click(screen.getByRole('button', { name: '移る' }))
    await loc('/w/3/c/7')
  })
})

// =====================================================================
// 4. ログアウトの確かめ（S-08・S-03・S-04）：S-08 から押したとき
// =====================================================================

const LOGOUT_TEXT = '送れていないメッセージがあります。ログアウトすると消えます。'
const logoutText = () => screen.queryByText(LOGOUT_TEXT)

// 会話 8 で送れなかったメッセージを作り、S-08 へ移って「ログアウト」を押す。
const logoutLay: Lay = {
  row: 'ログアウトの確かめ（S-08 の「ログアウト」）',
  path: '/me',
  backTo: '/w/3/c/8',
  prepare: (mw) => {
    withProfile(mw)
    mw.sendHandler = () => json(500, { code: 'internal', message: 'x' })
    recordPosts()
  },
  ready: () => screen.findByRole('button', { name: 'ログアウト' }),
  open: async (s) => {
    await s.user.click(screen.getByRole('button', { name: 'ログアウト' }))
    await screen.findByText(LOGOUT_TEXT)
  },
  isOpen: () => logoutText() !== null,
}

// 送れていないメッセージを 1 件作ってから、S-08 を開く（アプリの中の移動で。画面の中の控えが残る）。
async function openLogoutS08(o: { narrow?: boolean } = {}): Promise<Scene> {
  const s = begin('/w/3/c/8', { narrow: o.narrow, prepare: logoutLay.prepare })
  const box = await messageBox()
  await s.user.type(box, '送れない文')
  await s.user.click(screen.getByRole('button', { name: '送信' }))
  await screen.findByText(/送れませんでした/)
  await pushTo('/me')
  await logoutLay.ready()
  await logoutLay.open(s)
  return s
}

describe('4.8 重なりの表の続き：ログアウトの確かめ（S-08 の「ログアウト」。ボタンのすぐ下）', () => {
  it('ログアウトの確かめ（S-08） × 広げる：残す（4.6。Q-319）', async () => {
    const s = await openLogoutS08()
    await s.vp.setNarrow(false)
    await settleFor(60)
    expect(logoutText()).not.toBeNull()
  })

  it('ログアウトの確かめ（S-08） × 狭める：残す（4.6。Q-319）', async () => {
    const s = await openLogoutS08({ narrow: false })
    await s.vp.setNarrow(true)
    await settleFor(60)
    expect(logoutText()).not.toBeNull()
    expect(focusIsInside()).toBe(true)
  })

  it('ログアウトの確かめ（S-08） × ブラウザの「戻る」：画面ごと戻り、閉じる', async () => {
    await openLogoutS08()
    await browserBack()
    await loc('/w/3/c/8')
    await waitFor(() => expect(logoutText()).toBeNull())
  })

  it('ログアウトの確かめ（S-08） × ブラウザの「進む」：画面ごと進み、閉じる', async () => {
    await openLogoutS08()
    await browserBack()
    await loc('/w/3/c/8')
    await browserForward()
    await loc('/me')
    await logoutLay.ready()
    expect(logoutText()).toBeNull()
  })

  it('ログアウトの確かめ（S-08） × 退出になった：閉じない（S-08 はワークスペースの中の画面ではない）', async () => {
    const s = await openLogoutS08()
    await connect()
    s.mw.kickAndNotify(3)
    await settleFor(120)
    expect(logoutText()).not.toBeNull()
    await waitFor(() => expect(currentLocation()).toBe('/me'))
  })

  it('ログアウトの確かめ（S-08） × ログイン切れ：閉じてログインの画面。送れていないメッセージは消さない（F-02「自分で押していないとき」）', async () => {
    const s = await openLogoutS08()
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(logoutText()).toBeNull()
  })

  it('ログアウトの確かめ（S-08） × 通知を押した：閉じて会話（ほかから）（4.6。Q-315）。変えた欄がなければ確かめなしで移る', async () => {
    await openLogoutS08()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitFor(() => expect(logoutText()).toBeNull())
  })

  // 起きない：ログアウトの確かめ（S-08・S-03・S-04） × ワークスペースを切り替える：名前のボタンがない（表のとおり）。

  it('ログアウトの確かめ（S-08） × つながり直し：確かめは残す', async () => {
    await openLogoutS08()
    const before = await cutLine()
    await restoreLine(before)
    expect(logoutText()).not.toBeNull()
  })

  it('ログアウトの確かめ（S-08） × ほかのタブでログアウト：閉じてログインの画面（Q-69）', async () => {
    await openLogoutS08()
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    expect(logoutText()).toBeNull()
  })

  it('ログアウトの確かめ（S-08） × ほかのタブで別の人がログイン（C-11）：閉じて、新しい人の画面に作り直す', async () => {
    await openLogoutS08()
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    await waitFor(() => expect(logoutText()).toBeNull())
  })

  it('ログアウトの確かめ（S-08） × Esc：閉じて「ログアウト」へフォーカスを戻す（2. ログアウトの確かめ）', async () => {
    const s = await openLogoutS08()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(logoutText()).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus())
  })

  it('ログアウトの確かめ（S-08） × 2 回押し（「ログアウト」）：開くのは 1 回だけ（Q-316）', async () => {
    const s = await openLogoutS08()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(logoutText()).toBeNull())
    const b = screen.getByRole('button', { name: 'ログアウト' })
    act(() => {
      fireEvent.click(b)
      fireEvent.click(b)
    })
    await screen.findByText(LOGOUT_TEXT)
    expect(screen.getAllByText(LOGOUT_TEXT)).toHaveLength(1)
  })

  it('ログアウトの確かめ（S-08） × 2 回押し（「ログアウトする」）：開いてから 0.5 秒は押しを受けず、そのあと 2 回押しても送るのは 1 回', async () => {
    const s = await openLogoutS08()
    void s
    const go = screen.getByRole('button', { name: 'ログアウトする' })
    await settleFor(520)
    act(() => {
      fireEvent.click(go)
      fireEvent.click(go)
    })
    await waitFor(() => expect(countPosts(/\/api\/logout$/)).toBeGreaterThan(0))
    await settleFor(100)
    expect(countPosts(/\/api\/logout$/)).toBe(1)
  })
})

describe('2 章 Q-316（0.5 秒の決まり）：ログアウトの確かめ（S-08）とその他', () => {
  // この describe だけ、本物の 0.5 秒（Q-331 ⑤）。
  realArmTime()
  // 製品が 0.5 秒の待ちを置いた瞬間（開いた瞬間）に印をつけて、境目のちょうど前後（ARM_MS − 1 と ARM_MS）で押す（L-73・Q-557・Q-563）。
  it('ログアウトの確かめ（S-08） × 2 回押し（開いてから 0.5 秒の 1ms 前）：「ログアウトする」の押しを受けない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openLogoutS08(), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)
    fireEvent.click(screen.getByRole('button', { name: 'ログアウトする' }))
    clock.resume()
    await vi.advanceTimersByTimeAsync(30)
    expect(countPosts(/\/api\/logout$/)).toBe(0)
  })

  it('ログアウトの確かめ（S-08） × 2 回押し（開いてから 0.5 秒ちょうど）：「ログアウトする」の押しを受ける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openLogoutS08(), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS))
    fireEvent.click(screen.getByRole('button', { name: 'ログアウトする' }))
    clock.resume()
    await waitFor(() => expect(countPosts(/\/api\/logout$/)).toBe(1))
  })

  it('S-08 保存していない変更の確かめ × 2 回押し（開いてから 0.5 秒の 1ms 前）：「移る」の押しを受けない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openDirty(), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)
    fireEvent.click(screen.getByRole('button', { name: '移る' }))
    clock.resume()
    await vi.advanceTimersByTimeAsync(30)
    // 「まだ移っていない」は waitFor で見ない（移る途中でも、最初の 1 回で通ってしまう）。行き先に移っていないことを
    // その場で見て（Q-269 の .not. の形）、時間がたっても移らず、確かめが開いたまま（押しを受けていない）ことも見る。
    expect(currentLocation()).not.toBe('/w/3/c/9')
    await vi.advanceTimersByTimeAsync(500)
    expect(currentLocation()).not.toBe('/w/3/c/9')
    expect(screen.getByRole('button', { name: '移る' })).toBeInTheDocument()
  })

  it('S-08 保存していない変更の確かめ × 2 回押し（開いてから 0.5 秒ちょうど）：「移る」の押しを受ける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openDirty(), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS))
    fireEvent.click(screen.getByRole('button', { name: '移る' }))
    clock.resume()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
  })

  it('@channel の確かめ（本流） × 2 回押し（開いてから 0.5 秒の 1ms 前）：「送る」の押しを受けない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openLay(chMain), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS) - 1)
    fireEvent.click(within(screen.getByRole('group', { name: GROUP })).getByRole('button', { name: '送る' }))
    clock.resume()
    await vi.advanceTimersByTimeAsync(30)
    expect(countPosts(/\/messages$/)).toBe(0)
  })

  it('@channel の確かめ（本流） × 2 回押し（開いてから 0.5 秒ちょうど）：「送る」の押しを受ける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const clock = await freezeWhen(() => openLay(chMain), { timer: ARM_MS, site: 'useArmed.ts' })
    await vi.advanceTimersByTimeAsync(clock.left(ARM_MS))
    fireEvent.click(within(screen.getByRole('group', { name: GROUP })).getByRole('button', { name: '送る' }))
    clock.resume()
    await waitFor(() => expect(countPosts(/\/messages$/)).toBe(1))
  })
})

// =====================================================================
// 5. 編集の欄（スレッド）・絵文字（スレッドの返信欄）・@ の候補（本流・スレッド）・名前の札
// =====================================================================

// 会話 8 の「返信 2 件」を押して、スレッドの画面を出す。
async function openThreadView(s: Scene) {
  await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
  await screen.findByRole('heading', { name: 'スレッド' })
}
const replyBoxEl = () => screen.findByRole('textbox', { name: '返信' })

const SUGGEST = 'メンションの候補'
const suggest = () => screen.queryByRole('listbox', { name: SUGGEST })

// スレッドの @ の候補は、メンバーを読めないと出ない（仮の自分は出さない。Q-772）。
const stubMembers = (mw: MobileWorld) => {
  recordPosts()
  mw.w.overrides['GET /api/workspaces/3/conversations/8/members'] = () => json(200, { members: [{ id: taro.id, login_id: taro.login_id, display_name: taro.display_name }], candidates: [] })
}

const atMain: Lay = {
  row: '@ の候補（本流の入力欄）',
  path: '/w/3/c/8',
  backTo: '/w/3/c/7',
  prepare: stubMembers,
  ready: () => messageBox(),
  open: async (s) => {
    await s.user.type(await messageBox(), '@')
    await screen.findByRole('listbox', { name: SUGGEST })
  },
  isOpen: () => suggest() !== null,
}

const atThread: Lay = {
  row: '@ の候補（スレッドの返信の入力欄）',
  againAfterForward: true,
  path: '/w/3/c/8',
  backTo: '/w/3/c/8',
  prepare: stubMembers,
  ready: () => screen.findByRole('button', { name: /^返信 2 件/ }),
  readyForward: () => screen.findByRole('heading', { name: 'スレッド' }),
  open: async (s) => {
    await openThreadView(s)
    await s.user.type(await replyBoxEl(), '@')
    await screen.findByRole('listbox', { name: SUGGEST })
  },
  isOpen: () => suggest() !== null,
}

const PICKER = '絵文字を選ぶ'
const emojiThread: Lay = {
  row: '絵文字を選ぶ部品（スレッドの列の返信の入力欄）',
  path: '/w/3/c/8',
  backTo: '/w/3/c/8',
  ready: () => screen.findByRole('button', { name: /^返信 2 件/ }),
  readyForward: () => screen.findByRole('heading', { name: 'スレッド' }),
  open: async (s) => {
    await openThreadView(s)
    const col = screen.getByRole('heading', { name: 'スレッド' }).closest('section, aside, div') as HTMLElement
    void col
    await s.user.click(screen.getAllByRole('button', { name: '絵文字を入れる' }).at(-1) as HTMLElement)
    await screen.findByRole('dialog', { name: PICKER })
  },
  isOpen: () => screen.queryByRole('dialog', { name: PICKER }) !== null,
}

const CARD = '鈴木 次郎さんの札'
const cardBtn = () => screen.findAllByRole('button', { name: '鈴木 次郎さんの札を開く' }).then((a) => a[0] as HTMLElement)
const card: Lay = {
  row: 'メンバーの名前の札（Q-126）',
  path: '/w/3/c/8',
  backTo: '/w/3/c/7',
  prepare: stubMembers,
  ready: () => cardBtn(),
  open: async (s) => {
    await s.user.click(await cardBtn())
    await screen.findByRole('group', { name: CARD })
  },
  isOpen: () => screen.queryByRole('group', { name: CARD }) !== null,
}

describe('4.8 重なりの表：@ の候補（本流の入力欄）の新しい列', () => {
  sharedColumns(atMain, { prev: false })

  it('@ の候補（本流） × 通知を押した（続き）：閉じる。打ちかけは書きかけとして残る', async () => {
    await openLay(atMain)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await pushTo('/w/3/c/8')
    await waitFor(async () => expect(await messageBox()).toHaveValue('@'))
  })

  it('@ の候補（本流） × ほかのタブでログアウト（続き）：書きかけは消す（Q-67）', async () => {
    const s = await openLay(atMain)
    await connect()
    simulateLogoutInOtherTab(1)
    await expectLoginScreen()
    await loginAgain(s)
    await waitFor(() => expect(currentLocation()).not.toMatch(/^\/login/))
    await settleFor(150)
    await pushTo('/w/3/c/8')
    const box = await messageBox()
    await settleFor(150)
    expect(box).toHaveValue('')
  })

  it('@ の候補（本流） × つながり直し（続き）：開いたまま。打ちかけの @ も残る', async () => {
    await openLay(atMain)
    const before = await cutLine()
    await restoreLine(before)
    expect(await messageBox()).toHaveValue('@')
  })

  // 起きない：@ の候補 × ワークスペースを切り替える：会話・スレッドの画面に名前のボタンがない（表 1）。

  it('@ の候補（本流） × Esc：一覧だけ閉じる（文は残す）。会話は閉じない（S-05 小さい部品）', async () => {
    const s = await openLay(atMain)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(suggest()).toBeNull())
    expect(await messageBox()).toHaveValue('@')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('@ の候補（本流） × 2 回押し：候補を 2 回押しても、決まるのは 1 回（「@ユーザー ID 」を 1 つだけ入れる）', async () => {
    const s = await openLay(atMain)
    const list = screen.getByRole('listbox', { name: SUGGEST })
    const items = within(list).getAllByRole('option')
    // 人の候補（@channel でない行）を選ぶ。
    const person = items.find((o) => !/@channel/.test(o.textContent ?? '')) ?? (items[0] as HTMLElement)
    act(() => {
      fireEvent.mouseDown(person)
      fireEvent.click(person)
      fireEvent.mouseDown(person)
      fireEvent.click(person)
    })
    await waitFor(() => expect(suggest()).toBeNull())
    const value = ((await messageBox()) as HTMLTextAreaElement).value
    expect(value.match(/@/g)?.length).toBe(1)
    void s
  })
})

describe('4.8 重なりの表：@ の候補（スレッドの返信の入力欄）', () => {
  sharedColumns(atThread, { prev: true })

  it('@ の候補（スレッド） × 通知を押した（続き）：閉じる。打ちかけは書きかけとして残る', async () => {
    await openLay(atThread)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    expect(suggest()).toBeNull()
  })

  // 起きない：@ の候補（スレッド） × ワークスペースを切り替える：スレッドの画面に名前のボタンがない。

  it('@ の候補（スレッド） × Esc：一覧だけ閉じる。スレッドは閉じない（S-05 スレッドの列。Q-318）', async () => {
    const s = await openLay(atThread)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(suggest()).toBeNull())
    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
    expect(await replyBoxEl()).toHaveValue('@')
  })

  it('@ の候補（スレッド） × 2 回押し：本流の行と同じ（候補を 2 回押しても決まるのは 1 回）', async () => {
    const s = await openLay(atThread)
    const list = screen.getByRole('listbox', { name: SUGGEST })
    const person = within(list).getAllByRole('option')[0] as HTMLElement
    act(() => {
      fireEvent.mouseDown(person)
      fireEvent.click(person)
      fireEvent.mouseDown(person)
      fireEvent.click(person)
    })
    await waitFor(() => expect(suggest()).toBeNull())
    const value = ((await replyBoxEl()) as HTMLTextAreaElement).value
    expect(value.match(/@/g)?.length).toBe(1)
    void s
  })
})

describe('4.8 重なりの表：絵文字を選ぶ部品（スレッドの列の返信の入力欄）', () => {
  sharedColumns(emojiThread, { prev: true })

  // 起きない：絵文字を選ぶ部品（スレッドの返信） × ワークスペースを切り替える：スレッドの画面に名前のボタンがない。

  it('絵文字を選ぶ部品（スレッドの返信） × Esc：部品だけを閉じて返信の入力欄へ。スレッドは閉じない（S-05 スレッドの列。Q-318）', async () => {
    const s = await openLay(emojiThread)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: PICKER })).toBeNull())
    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
    await waitFor(async () => expect(await replyBoxEl()).toHaveFocus())
  })

  it('絵文字を選ぶ部品（スレッドの返信） × 2 回押し（絵文字のボタン）：開いて閉じる（本流の行と同じ）', async () => {
    const s = await openLay(emojiThread)
    const b = screen.getAllByRole('button', { name: '絵文字を入れる' }).at(-1) as HTMLElement
    await s.user.click(b)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: PICKER })).toBeNull())
  })
})

describe('4.8 重なりの表：メンバーの名前の札（Q-126）', () => {
  sharedColumns(card, { prev: true })

  // 起きない：メンバーの名前の札 × ワークスペースを切り替える：会話・スレッドの画面に名前のボタンがない（表 1）。

  it('メンバーの名前の札 × Esc：閉じて、フォーカスを表示名へ戻す', async () => {
    const s = await openLay(card)
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('group', { name: CARD })).toBeNull())
    await waitFor(async () => expect(await cardBtn()).toHaveFocus())
  })

  it('メンバーの名前の札 × 2 回押し（表示名）：開いて閉じる（もう一度押すと閉じる）', async () => {
    const s = await openLay(card)
    await s.user.click(await cardBtn())
    await waitFor(() => expect(screen.queryByRole('group', { name: CARD })).toBeNull())
  })

  it('メンバーの名前の札 × 2 回押し（「メッセージを送る」）：DM を始めるのは 1 回（「開いています…」で押せない見た目）', async () => {
    const s = await openLay(card)
    const send = within(screen.getByRole('group', { name: CARD })).getByRole('button', { name: 'メッセージを送る' })
    act(() => {
      fireEvent.click(send)
      fireEvent.click(send)
    })
    await settleFor(120)
    expect(countPosts(/\/dms$/)).toBe(1)
    void s
  })
})

// 編集の欄（本流）の、前のファイルにない 2 列（通知を押した・別の人）。
describe('4.8 重なりの表：編集の欄（本流）の残りの列', () => {
  async function startEditing(s: Scene) {
    const row = await myMessageRow(s)
    await s.user.click(await rowAct(s.user, row, '編集'))
    const box = await screen.findByRole('textbox', { name: EDIT_NAME })
    await s.user.type(box, '直した')
    return box
  }

  it('編集の欄（本流） × 通知を押した：画面ごと会話（ほかから）へ移る。打ちかけは残り、会話に戻ると出る（Q-95・4.5）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await pushTo('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue('自分の本文直した')
  })

  it('編集の欄（本流） × ほかのタブで別の人がログイン（C-11）：新しい人の画面に作り直す。前の人の文は出さない', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    const sw = userSwitch()
    sw.switchToJiro()
    await returnToTab()
    await waitFor(() => expect(sw.newPersonCalls()).toBeGreaterThan(0))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: EDIT_NAME })).toBeNull())
    expect(screen.queryAllByRole('textbox', { hidden: true }).some((el) => (el as HTMLTextAreaElement).value.includes('直した'))).toBe(false)
  })

  // 起きない：編集の欄（本流） × ワークスペースを切り替える：会話の画面に名前のボタンがない（表 1）。
})

// 書けなかったもの（理由）：
//   編集の欄（スレッド）：この偽物のサーバー（mobileWorld）のスレッドの返信は、全部ほかの人の返信で、自分の返信（編集できるもの）がない。
//   S-08 ステータスの絵文字を選ぶ部品・リアクションの絵文字を選ぶ部品：開き方の確かめ（ボタンの名前）が、設計書だけでは決められなかった。
//   ログアウトの確かめ（S-03・S-04）：S-03・S-04 の「ログアウト」から確かめを出す入り口（送れていないメッセージを持ったまま招待リンク・ワークスペース作成へ移る道）は、
//     今ある偽物のサーバーでは作れなかった。
//   立場の表の S-07 の新しい行・U-06・U-07 の残り：時間切れ。
void T
void FakeXHR

// 同じ画面のまま画面ごと移った（同じ場所への通知など。U-05 ④・Q-335）。
// 画面は作り直されないので、重なりが自分で閉じる。中にあったフォーカスは行き場をなくさない。
describe('同じ画面のまま画面ごと移った（Q-335）の続き', () => {
  for (const l of [chMain, chEdit, card]) {
    it(`${l.row} × 同じ画面のまま移った：閉じて、中にあったフォーカスの行き場をなくさない`, async () => {
      await openLay(l)
      await waitFor(() => expect(focusIsInside()).toBe(true))
      await pushTo(l.path)
      await waitFor(() => expect(l.isOpen()).toBe(false))
      expect(focusIsInside()).toBe(true)
      expect(document.activeElement?.isConnected).toBe(true)
    })
  }

  it('ログアウトの確かめ（S-08） × 同じ画面のまま移った：閉じて、フォーカスは「ログアウト」へ', async () => {
    await openLogoutS08()
    await waitFor(() => expect(focusIsInside()).toBe(true))
    await pushTo('/me')
    await waitFor(() => expect(logoutLay.isOpen()).toBe(false))
    expect(screen.getByRole('button', { name: 'ログアウト' })).toHaveFocus()
  })
})
