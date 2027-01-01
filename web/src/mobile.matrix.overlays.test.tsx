import { chooseLeave, findChannelDots } from './test/channelMenu.ts'
import { act, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json, pending, returnToTab, taro } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import { installBrowserStubs } from './test/attachWorld.tsx'
import {
  backToList,
  begin,
  browserBack,
  channelNav,
  connect,
  jiro,
  listLink,
  mk,
  openDmDialog,
  openWsList,
  pickButton,
  pushTo,
  push,
  routerOf,
  saburo,
  setupMobileSuite,
  settleFor,
  waitKind,
  wsItem,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（表のうち、mobile.matrix.test.tsx にないマス）。
// 根拠は、画面設計書の「4.8 組み合わせの表」（「上に重なっているもの × 出来事」「立場 × 会話の画面・設定の画面」「時間で変わるもの」）と、
// S-05・S-07・S-08、機能定義書の F-02・F-11〜F-18・A-06・C-01・C-11、要件定義書の Q-88・Q-95・Q-290〜Q-300 だけ。
// 画面の作り（web/src のテスト以外）は読んでいない。テストの名前は「行の名前 × 列の名前：マスの文」。表のマス 1 つにつき it を 1 本。
// どれも、スマホの幅（begin の既定）で動かす。「狭める」のマスだけは、PC の幅で始めてから狭める。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

// ---- 道具（このファイルの中だけで使う） ----

// ブラウザの「進む」（履歴を 1 つ進む）。
async function browserForward(): Promise<void> {
  await act(async () => {
    await routerOf().navigate(1)
  })
}

// ワークスペースの列（PC の幅の印）が、隠れていても数えて、あるか。窓が背景を隠す作りでも、幅を見分けられるようにする。
const railPresent = () => screen.queryByRole('navigation', { name: 'ワークスペース', hidden: true }) !== null

// 見出し（会話の名前）にフォーカスがある。
async function expectFocusOnHeading(name: string | RegExp) {
  await waitFor(() => expect(screen.getByRole('heading', { name })).toHaveFocus())
}

// ログインの画面が出ている。
async function expectLoginScreen() {
  await screen.findByLabelText('ユーザー ID')
  await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
}

// ログインし直す（同じ人）。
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

// 退出の画面が出て、フォーカスが見出しに移った。
async function expectExitScreen() {
  await waitKind('exit')
  await waitFor(() => expect(screen.getByRole('heading', { name: /退出になりました/ })).toHaveFocus())
}

// 偽物のサーバー：キックされたあとの、会話まわりの呼び出しは「退出になりました」（404 kicked）で断る。
// 退出の知らせ（members）は送らない（知らせが届かなかったタブ）。
function kickQuietly(mw: MobileWorld) {
  mw.kick(3)
  // サーバーは、キックされた人の会話まわりの呼び出しには、ほかの「見つかりません」と同じ 404 を返す（あることを教えない。C-02）。
  const kicked = () => json(404, { code: 'not_found', message: '見つかりません' })
  for (const id of [7, 8, 9, 20]) {
    mw.w.overrides[`GET /api/workspaces/3/conversations/${id}/messages`] = kicked
  }
  mw.sendHandler = kicked
}

// 会話の人の一覧（GET …/conversations/〇〇/members）を、決まりの形で返す。
// 会話 11（プライベート）は、入っている人 2 人と、招待できる人 1 人。ほかは、全員が入っている。
function stubMembers() {
  const previous = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const [path = ''] = String(input).split('?')
    const found = /^\/api\/workspaces\/3\/conversations\/(\d+)\/members$/.exec(path)
    if (found !== null && (init?.method ?? 'GET') === 'GET') {
      return Promise.resolve(
        found[1] === '11' ? json(200, { members: [taro, jiro], candidates: [saburo] }) : json(200, { members: [taro, jiro, saburo], candidates: [] }),
      )
    }
    return previous(input, init)
  })
}

// 会話 8 に、画像つきのメッセージを足す。
function withImage(mw: MobileWorld) {
  installBrowserStubs()
  const msg = {
    ...mk(5, jiro),
    parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    reactions: [],
    mentions: [],
    mentions_channel: false,
    reply_mentions_me: false,
    attachments: [{ id: 101, kind: 'image', content_type: 'image/png', size_bytes: 1234, file_name: 'photo.png', width: 640, height: 360 }],
  }
  mw.w.msgs[8] = [...(mw.w.msgs[8] ?? []), msg]
}

// 入っているプライベートチャンネル（会話 11「secret」）を足す。
function withSecret(mw: MobileWorld) {
  stubMembers()
  mw.w.channels = [...mw.w.channels, { id: 11, kind: 'channel', name: 'secret', is_private: true, is_general: false, joined: true, member_count: 2 }]
}

// ---- 重なっているものの種類ごとの、開き方と、出ているかの見分け方 ----

type Spec = {
  // 表の行の名前。
  row: string
  // 開く場所と、そこの会話の名前（見出し）。
  path: string
  heading: string | RegExp
  prepare?: (mw: MobileWorld) => void
  // 場所が読み終わった印になる部品が出るまで待つ。
  ready: () => Promise<unknown>
  open: (s: Scene) => Promise<void>
  isOpen: () => boolean
  // 表の各マスの文。
  cell: { wide: string; narrow: string; back: string; forward: string; exit: string; login: string }
}

const VIEWER = /^photo\.png/
const viewerButton = () => screen.findByRole('button', { name: 'photo.png を大きく見る' })

const viewer: Spec = {
  row: '画像を大きく見る',
  path: '/w/3/c/8',
  heading: '# random',
  prepare: withImage,
  ready: viewerButton,
  open: async (s) => {
    await s.user.click(await viewerButton())
    await screen.findByRole('dialog', { name: VIEWER })
  },
  isOpen: () => screen.queryByRole('dialog', { name: VIEWER }) !== null,
  cell: { wide: '窓は残す', narrow: '窓は残す', back: '画面ごと戻り、閉じる', forward: '画面ごと進み、閉じる', exit: '閉じて退出の画面', login: '閉じてログインの画面' },
}

const MEMBERS_DIALOG = /のメンバー/
const membersButton = () => screen.findByRole('button', { name: /^メンバー \d+ 人/ })

const members: Spec = {
  row: 'メンバーの窓',
  path: '/w/3/c/11',
  heading: /secret/,
  prepare: withSecret,
  ready: membersButton,
  open: async (s) => {
    await s.user.click(await membersButton())
    await screen.findByRole('dialog', { name: MEMBERS_DIALOG })
  },
  isOpen: () => screen.queryByRole('dialog', { name: MEMBERS_DIALOG }) !== null,
  cell: { wide: '窓は残す', narrow: '窓は残す', back: '画面ごと戻り、閉じる', forward: '画面ごと進み、閉じる', exit: '閉じて退出の画面', login: '閉じてログインの画面' },
}

const LEAVE_TEXT = /から抜けますか/
const leaveButton = () => findChannelDots()

const leave: Spec = {
  row: '「チャンネルから抜ける」の確かめ',
  path: '/w/3/c/11',
  heading: /secret/,
  prepare: withSecret,
  ready: leaveButton,
  open: async (s) => {
    await chooseLeave(s.user)
    await screen.findByText(LEAVE_TEXT)
  },
  isOpen: () => screen.queryByText(LEAVE_TEXT) !== null,
  cell: { wide: '確かめは残す', narrow: '確かめは残す', back: '画面ごと戻り、閉じる', forward: '画面ごと進み、閉じる', exit: '閉じて退出の画面', login: '閉じてログインの画面' },
}

const PICKER = '絵文字を選ぶ'
const emojiButton = () => screen.findByRole('button', { name: '絵文字を入れる' })

const emoji: Spec = {
  row: '絵文字を選ぶ部品',
  path: '/w/3/c/8',
  heading: '# random',
  ready: emojiButton,
  open: async (s) => {
    await s.user.click(await emojiButton())
    await screen.findByRole('dialog', { name: PICKER })
  },
  isOpen: () => screen.queryByRole('dialog', { name: PICKER }) !== null,
  cell: {
    wide: '残し、置き場を付け直す',
    narrow: '残し、置き場を付け直す',
    back: '画面ごと戻り、閉じる',
    forward: '画面ごと進み、閉じる',
    exit: '閉じて退出の画面',
    login: '閉じてログインの画面',
  },
}

// 窓・確かめ・部品の 4 つの行は、6 つの列とも同じ形で確かめる（行ごとに、開き方と見分け方だけが違う）。
for (const spec of [viewer, members, leave, emoji]) {
  describe(`4.8 表 2：${spec.row}`, () => {
    it(`${spec.row} × 広げる：${spec.cell.wide}`, async () => {
      const s = begin(spec.path, { prepare: spec.prepare })
      await spec.ready()
      await spec.open(s)
      expect(railPresent()).toBe(false)
      await s.vp.setNarrow(false)
      await waitFor(() => expect(railPresent()).toBe(true))
      await waitFor(() => expect(spec.isOpen()).toBe(true))
      await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    })

    it(`${spec.row} × 狭める：${spec.cell.narrow}`, async () => {
      const s = begin(spec.path, { narrow: false, prepare: spec.prepare })
      await spec.ready()
      await spec.open(s)
      expect(railPresent()).toBe(true)
      await s.vp.setNarrow(true)
      await waitFor(() => expect(railPresent()).toBe(false))
      await waitFor(() => expect(spec.isOpen()).toBe(true))
      await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    })

    it(`${spec.row} × ブラウザの「戻る」：${spec.cell.back}`, async () => {
      const s = begin('/w/3/c/7', { prepare: spec.prepare })
      await waitKind('conversation')
      await pushTo(spec.path)
      await spec.ready()
      await spec.open(s)
      await browserBack()
      await loc('/w/3/c/7')
      await waitFor(() => expect(spec.isOpen()).toBe(false))
      await expectFocusOnHeading('# general')
    })

    it(`${spec.row} × ブラウザの「進む」：${spec.cell.forward}`, async () => {
      const s = begin('/w/3/c/7', { prepare: spec.prepare })
      await waitKind('conversation')
      await pushTo(spec.path)
      await spec.ready()
      await spec.open(s)
      await browserBack()
      await loc('/w/3/c/7')
      await waitFor(() => expect(spec.isOpen()).toBe(false))
      await expectFocusOnHeading('# general')
      await browserForward()
      await loc(spec.path)
      // 場所を読み終わってから、窓が開いていないことを見る（読み込み中で出ていないだけ、にしない）。
      await spec.ready()
      expect(spec.isOpen()).toBe(false)
      await expectFocusOnHeading(spec.heading)
    })

    it(`${spec.row} × 退出になった：${spec.cell.exit}`, async () => {
      const s = begin(spec.path, { prepare: spec.prepare })
      await spec.ready()
      await spec.open(s)
      await connect()
      s.mw.kickAndNotify(3)
      await expectExitScreen()
      expect(spec.isOpen()).toBe(false)
    })

    it(`${spec.row} × ログイン切れ：${spec.cell.login}`, async () => {
      const s = begin(spec.path, { prepare: spec.prepare })
      await spec.ready()
      await spec.open(s)
      await connect()
      expireAndNotice(s)
      await expectLoginScreen()
      expect(spec.isOpen()).toBe(false)
    })
  })
}

// =====================================================================
// 編集の欄（打ちかけの文字を持つので、残るもの・戻ったときに出るものを見る）
// =====================================================================

const EDIT_NAME = 'メッセージを編集'
const TYPED = '自分の本文直した'

// 自分のメッセージ（「自分の本文」）の「編集」を押して、欄に「直した」と打つ。
async function startEditing(s: Scene): Promise<HTMLElement> {
  const text = await screen.findByText('自分の本文')
  const row = (text.closest('li') ?? text.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  await s.user.click(await rowAct(s.user, row, '編集'))
  const box = await screen.findByRole('textbox', { name: EDIT_NAME })
  await s.user.type(box, '直した')
  expect(box).toHaveValue(TYPED)
  return box
}

const editBox = () => screen.queryByRole('textbox', { name: EDIT_NAME })

// 読み取り専用の入力（書きかけを出す枠）の中に、その文があるか。
function hasDraftBox(text: string): boolean {
  return screen
    .queryAllByRole('textbox', { hidden: true })
    .some((el) => (el as HTMLInputElement | HTMLTextAreaElement).value.includes(text))
}

describe('4.8 表 2：編集の欄', () => {
  it('編集の欄 × 広げる：欄は残す（打ちかけ・フォーカスも）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await waitFor(() => expect(editBox()).toHaveFocus())
    await s.vp.setNarrow(false)
    await waitFor(() => expect(railPresent()).toBe(true))
    await waitFor(() => expect(editBox()).toHaveValue(TYPED))
    await waitFor(() => expect(editBox()).toHaveFocus())
  })

  it('編集の欄 × 狭める：欄は残す（打ちかけ・フォーカスも）', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await startEditing(s)
    await waitFor(() => expect(editBox()).toHaveFocus())
    await s.vp.setNarrow(true)
    await waitFor(() => expect(railPresent()).toBe(false))
    await waitFor(() => expect(editBox()).toHaveValue(TYPED))
    await waitFor(() => expect(editBox()).toHaveFocus())
  })

  it('編集の欄 × ブラウザの「戻る」：画面ごと戻る。打ちかけは残り、会話に戻ると出る', async () => {
    const s = begin('/w/3/c/7')
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await startEditing(s)
    await browserBack()
    await loc('/w/3/c/7')
    await waitFor(() => expect(editBox()).toBeNull())
    await expectFocusOnHeading('# general')
    // 会話に戻ると、打ちかけの欄が出る。
    await pushTo('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue(TYPED)
  })

  it('編集の欄 × ブラウザの「進む」：画面ごと進む。打ちかけは残る', async () => {
    const s = begin('/w/3/c/7')
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await startEditing(s)
    await browserBack()
    await loc('/w/3/c/7')
    await expectFocusOnHeading('# general')
    await browserForward()
    await loc('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue(TYPED)
  })

  it('編集の欄 × 退出になった：退出の画面。打ちかけは書きかけとして退出の画面に出す（Q-88）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    expect(editBox()).toBeNull()
    await waitFor(() => expect(hasDraftBox(TYPED)).toBe(true))
  })

  it('編集の欄 × ログイン切れ：ログインの画面。同じ人がログインし直して戻ると出る（Q-95）', async () => {
    const s = begin('/w/3/c/8')
    await startEditing(s)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(editBox()).toBeNull()
    await loginAgain(s)
    await loc('/w/3/c/8')
    expect(await screen.findByRole('textbox', { name: EDIT_NAME })).toHaveValue(TYPED)
  })
})

// =====================================================================
// @ の候補（打ちかけの @ が書きかけとして残るかも見る）
// =====================================================================

const SUGGEST = 'メンションの候補'
const suggest = () => screen.queryByRole('listbox', { name: SUGGEST })
const messageBox = () => screen.findByRole('textbox', { name: 'メッセージ' })

async function openSuggest(s: Scene): Promise<HTMLElement> {
  const box = await messageBox()
  await s.user.type(box, '@')
  await screen.findByRole('listbox', { name: SUGGEST })
  return box
}

describe('4.8 表 2：@ の候補', () => {
  it('@ の候補 × 広げる：残す（打ちかけの @ のまま）', async () => {
    const s = begin('/w/3/c/8', { prepare: stubMembers })
    await openSuggest(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(railPresent()).toBe(true))
    await waitFor(() => expect(suggest()).not.toBeNull())
    expect(await messageBox()).toHaveValue('@')
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
  })

  it('@ の候補 × 狭める：残す', async () => {
    const s = begin('/w/3/c/8', { narrow: false, prepare: stubMembers })
    await openSuggest(s)
    await s.vp.setNarrow(true)
    await waitFor(() => expect(railPresent()).toBe(false))
    await waitFor(() => expect(suggest()).not.toBeNull())
    expect(await messageBox()).toHaveValue('@')
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
  })

  it('@ の候補 × ブラウザの「戻る」：画面ごと戻り、閉じる（打ちかけは書きかけとして残る）', async () => {
    const s = begin('/w/3/c/7', { prepare: stubMembers })
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await openSuggest(s)
    await browserBack()
    await loc('/w/3/c/7')
    await waitFor(() => expect(suggest()).toBeNull())
    await expectFocusOnHeading('# general')
    // 書きかけとして残っている（会話に戻ると、入力欄に戻る）。
    await pushTo('/w/3/c/8')
    await waitFor(async () => expect(await messageBox()).toHaveValue('@'))
  })

  it('@ の候補 × ブラウザの「進む」：画面ごと進み、閉じる', async () => {
    const s = begin('/w/3/c/7', { prepare: stubMembers })
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await openSuggest(s)
    await browserBack()
    await loc('/w/3/c/7')
    await expectFocusOnHeading('# general')
    await browserForward()
    await loc('/w/3/c/8')
    await messageBox()
    expect(suggest()).toBeNull()
    await expectFocusOnHeading('# random')
  })

  it('@ の候補 × 退出になった：閉じて退出の画面', async () => {
    const s = begin('/w/3/c/8', { prepare: stubMembers })
    await openSuggest(s)
    await connect()
    s.mw.kickAndNotify(3)
    await expectExitScreen()
    expect(suggest()).toBeNull()
  })

  it('@ の候補 × ログイン切れ：閉じてログインの画面', async () => {
    const s = begin('/w/3/c/8', { prepare: stubMembers })
    await openSuggest(s)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(suggest()).toBeNull()
  })
})

// =====================================================================
// もとからある 3 行（ワークスペースの一覧・「DM を始める」の窓・削除などの確かめの窓）の、残りの 2 列
// =====================================================================

const DELETE_HEADING = 'メッセージを削除しますか？'

// 自分のメッセージ（「自分の本文」）の「削除」を押して、確かめの窓を出す。
async function openDeleteConfirm(s: Scene) {
  const text = await screen.findByText('自分の本文')
  const row = (text.closest('li') ?? text.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  await s.user.click(await rowAct(s.user, row, '削除'))
  return screen.findByRole('heading', { name: DELETE_HEADING })
}

describe('4.8 表 2：ワークスペースの一覧（4.3）の残りの列', () => {
  it('ワークスペースの一覧 × ブラウザの「進む」：画面ごと進み、閉じる', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await openWsList(s)
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await browserForward()
    await loc('/w/3')
    await waitKind('list')
    expect(wsItem('ワークスペースを作る')).toBeNull()
  })

  it('ワークスペースの一覧 × ログイン切れ：閉じてログインの画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openWsList(s)
    expireAndNotice(s)
    await expectLoginScreen()
    expect(wsItem('ワークスペースを作る')).toBeNull()
  })
})

describe('4.8 表 2：「DM を始める」の窓の残りの列', () => {
  it('「DM を始める」の窓 × 広げる：窓は残す（中身・返事を待つ途中・フォーカスも）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const dialog = await openDmDialog(s)
    // 窓を開いたら、見出しにフォーカス。窓の中身（相手の一覧）が出ている。
    await waitFor(() => expect(within(dialog).getByRole('heading', { name: 'DM を始める' })).toHaveFocus())
    const partner = await within(dialog).findByRole('button', { name: /鈴木 次郎/ })
    expect(within(dialog).getByRole('button', { name: /佐藤 三郎/ })).toBeInTheDocument()
    // 相手を押して、返事を待つ途中にする。
    const gate = pending()
    s.mw.w.overrides['POST /api/workspaces/3/dms'] = gate.handler
    await s.user.click(partner)
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /開いています…/ })).toBeInTheDocument())
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    const focusedBefore = document.activeElement

    await s.vp.setNarrow(false)
    await waitFor(() => expect(railPresent()).toBe(true))

    // 窓は作り直されず、中身（相手の一覧）・返事を待つ途中・フォーカスがそのまま残る。
    expect(screen.getByRole('dialog', { name: 'DM を始める' })).toBe(dialog)
    expect(within(dialog).getByRole('button', { name: /開いています…/ })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: /佐藤 三郎/ })).toBeInTheDocument()
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    expect(document.activeElement).toBe(focusedBefore)
    // 返事が来たら、DM へ移る。
    act(() => gate.resolve(json(200, { conversation_id: 20 })))
    await loc('/w/3/c/20')
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('「DM を始める」の窓 × ブラウザの「進む」：画面ごと進み、閉じる', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await openDmDialog(s)
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await browserForward()
    await loc('/w/3')
    await waitKind('list')
    expect(screen.queryByRole('dialog', { name: 'DM を始める' })).toBeNull()
  })

  it('「DM を始める」の窓 × ログイン切れ：閉じてログインの画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openDmDialog(s)
    expireAndNotice(s)
    await expectLoginScreen()
    expect(screen.queryByRole('dialog', { name: 'DM を始める' })).toBeNull()
  })
})

describe('4.8 表 2：削除などの確かめの窓の残りの列', () => {
  it('削除などの確かめの窓 × ブラウザの「進む」：画面ごと進み、閉じる', async () => {
    const s = begin('/w/3/c/7')
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await openDeleteConfirm(s)
    await browserBack()
    await loc('/w/3/c/7')
    await waitFor(() => expect(screen.queryByRole('heading', { name: DELETE_HEADING })).toBeNull())
    await browserForward()
    await loc('/w/3/c/8')
    await screen.findByText('自分の本文')
    expect(screen.queryByRole('heading', { name: DELETE_HEADING })).toBeNull()
  })

  it('削除などの確かめの窓 × ログイン切れ：閉じてログインの画面', async () => {
    const s = begin('/w/3/c/8')
    await openDeleteConfirm(s)
    await connect()
    expireAndNotice(s)
    await expectLoginScreen()
    expect(screen.queryByRole('heading', { name: DELETE_HEADING })).toBeNull()
  })
})

// =====================================================================
// 立場 × 会話の画面・設定の画面
// =====================================================================

// 本文 text のメッセージの行を、操作が出る形（マウスを乗せる・フォーカス）にして返す。
async function actionRow(s: Scene, text: string): Promise<HTMLElement> {
  const found = await screen.findByText(text)
  const row = (found.closest('li') ?? found.parentElement) as HTMLElement
  await s.user.hover(row)
  act(() => row.focus())
  // 「…」のメニューを開く（会話に入っている人なら、必ず「スレッドで返信」がある）。メニューの箱を返す。
  await rowAct(s.user, row, 'スレッドで返信')
  return document.querySelector('.row-menu') as HTMLElement
}

describe('4.8 立場 × 会話・設定', () => {
  it('オーナー × 会話の画面：ほかの人のメッセージにも「削除」を出す（チャンネルだけ。DM は出さない）', async () => {
    const s = begin('/w/3/c/8', { world: { owner: true } })
    const other = await actionRow(s, '本文1')
    expect(within(other).getByRole('menuitem', { name: '削除' })).toBeInTheDocument()
    // DM では、オーナーでも、ほかの人のメッセージの「削除」は出さない。
    await pushTo('/w/3/c/20')
    await waitFor(() => expect(screen.getByRole('heading', { name: /鈴木 次郎/ })).toBeInTheDocument())
    const dmRow = await actionRow(s, '本文1')
    expect(within(dmRow).queryByRole('menuitem', { name: '削除' })).toBeNull()
  })

  it('メンバー × 会話の画面：自分のメッセージにだけ「削除」', async () => {
    const s = begin('/w/3/c/8', { world: { owner: false } })
    const other = await actionRow(s, '本文1')
    expect(within(other).queryByRole('menuitem', { name: '削除' })).toBeNull()
    await s.user.keyboard('{Escape}')
    const mine = await actionRow(s, '自分の本文')
    expect(within(mine).getByRole('menuitem', { name: '削除' })).toBeInTheDocument()
  })

  it('ログインしていない人 × 会話の画面：ログインの画面へ。ログインのあと、その会話へ戻る', async () => {
    const s = begin('/w/3/c/8', { world: { loggedIn: false } })
    await expectLoginScreen()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    await loginAgain(s)
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('やめた・キックされた人 × 会話の画面：退出の画面', async () => {
    begin('/w/3/c/8', { prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
  })

  it('オーナー × ワークスペースの設定：開ける。上の「戻る」で一覧の画面へ', async () => {
    const s = begin('/w/3/settings', { world: { owner: true } })
    const back = await screen.findByRole('link', { name: '戻る' })
    expect(screen.queryByText(/見つかりません/)).toBeNull()
    await s.user.click(back)
    await loc('/w/3')
    await waitKind('list')
  })

  it('メンバー × ワークスペースの設定：「見つかりません」（「←」はない。上に「ワークスペースを選ぶ」はない）', async () => {
    begin('/w/3/settings', { world: { owner: false } })
    expect((await screen.findAllByText(/見つかりません/)).length).toBeGreaterThan(0)
    expect(backToList()).toBeNull()
    expect(pickButton()).toBeNull()
    expect(screen.queryByRole('link', { name: '戻る' })).toBeNull()
  })

  it('ログインしていない人 × ワークスペースの設定：ログインの画面へ。ログインのあと、その設定へ戻る', async () => {
    const s = begin('/w/3/settings', { world: { loggedIn: false, owner: true } })
    await expectLoginScreen()
    await loginAgain(s)
    await loc('/w/3/settings')
    expect(await screen.findByRole('link', { name: '戻る' })).toBeInTheDocument()
  })

  // 2026-12-17 に Q-311 に合わせて直した（前は「見つかりません」。画面設計書 4.8「やめた・キックされた人」の行は退出の画面）。
  it('やめた・キックされた人 × ワークスペースの設定：退出の画面（Q-311）', async () => {
    begin('/w/3/settings', { world: { owner: true }, prepare: (mw) => mw.kick(3) })
    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })
})

// =====================================================================
// 時間で変わるもの
// =====================================================================

describe('4.8 時間で変わるもの', () => {
  it('時間（ログインの期限ちょうどに押した）：切れていれば、ログインの画面へ（半端な画面を出さない）。ログインのあと、押す前の場所へ', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    // 押した瞬間に、サーバーの時計で期限が切れていた。
    s.mw.expireLogin()
    await s.user.click(listLink('random'))
    await expectLoginScreen()
    // 半端な画面（会話の入力欄・一覧）を、ログインの画面と一緒に出さない。
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    expect(channelNav()).toBeNull()
    await loginAgain(s)
    // 戻る先は、押す前の一覧（押したことは通らなかったため。Q-303）。
    await loc('/w/3')
    await waitKind('list')
  })

  it('時間（ログインの期限ちょうどに押した）：切れていなければ、そのまま（ログインの画面を出さない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await settleFor(80)
    expect(screen.queryByLabelText('ユーザー ID')).toBeNull()
    await loc('/w/3/c/8')
  })

  it('時間（キックされたあと、ほかのタブで開いたままの古い画面）：その画面で一覧の行を押したとき、返事で気づいて、退出の画面へ', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    // 知らせは届かない（connect しない・members を送らない）。
    kickQuietly(s.mw)
    await s.user.click(listLink('random'))
    await expectExitScreen()
  })

  it('時間（キックされたあと、ほかのタブで開いたままの古い画面）：その画面でメッセージを送ったとき、返事で気づいて、退出の画面へ', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    // 開いたときの読み込みが終わってからキックする（会話の画面は読み込み中から出るので、waitKind だけでは足りない）。
    // 終わる前にキックすると、開いたときの読み込みの返事（404）で先に退出の画面になり、「送信」を押す前に画面が替わる
    // （PR #59 の CI で 1 回落ちた）。この場面で確かめたいのは「送ったときの返事で気づく」こと。
    await screen.findByText('自分の本文')
    kickQuietly(s.mw)
    await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), 'おくる文')
    await s.user.click(screen.getByRole('button', { name: '送信' }))
    await expectExitScreen()
  })

  it('時間（キックされたあと、ほかのタブで開いたままの古い画面）：タブに戻ってきたとき、退出の画面へ（知らせが届かなくても）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    kickQuietly(s.mw)
    await returnToTab()
    await expectExitScreen()
  })
})
