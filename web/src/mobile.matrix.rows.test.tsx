import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, json } from './test/helpers.tsx'
import {
  begin,
  browserBack,
  backToConv,
  backToList,
  channelNav,
  connect,
  gate,
  isPc,
  lastAction,
  listLink,
  mustBackToList,
  nowEntry,
  pickButton,
  pressNotification,
  rail,
  reloadWith,
  setupMobileSuite,
  settleFor,
  switchButton,
  waitKind,
  wsItem,
  CONV_ID,
  type MobileWorld,
  type Scene,
} from './test/mobileWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト（表 1 の後半の 7 行）。
// 根拠は、画面設計書の「4.8 組み合わせの表」の表 1（4.1〜4.7・S-05〜S-08・Q-290〜Q-300）だけ。作った側の画面のコードは読んでいない。
// 行：読み込み中のワークスペース／検索の読み込み途中／会話の確かめの途中／会話の確かめの失敗／DM の会話／ワークスペースの設定（S-07）／自分の設定（S-08）
// 列：「←」／ブラウザの「戻る」／広げる／狭める／開いている会話が消えた・抜けた／退出になった／通知を押した／読み込み直し／ワークスペースを切り替える
// 7 行 × 9 列 = 63 マス。「（起きない：…）」のマスは、テストを作らず、各 describe の中にコメントで理由を 1 行ずつ書いた。
// 「（なし）」のマスは、そのものが出ていないことを確かめる。
// テストの名前は「行の名前 × 列の名前」。表のマス 1 つにつき it を 1 本（名前に「（Q-300）」を付けたものは、マスの外の足し分）。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

const SEARCH = '/w/3/search?q=会議'
// 一覧にない会話（サーバーに確かめる会話）の場所。
const UNLISTED = '/w/3/c/50'
const MESSAGES_50 = 'GET /api/workspaces/3/conversations/50/messages'
const WS3_DETAIL = 'GET /api/workspaces/3'
const LOADING = '読み込んでいます…'
const RETRY = 'もう一度試す'

// fetch が呼ばれた回数（今までの合計）。URL が正規表現に合うものを数える。
function fetchCalls(re: RegExp): number {
  return vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => re.test(String(input))).length
}

// ワークスペース 3 の一覧の読み込みを、返事なしで止める。open() で、読めた返事（detail）か、退出の返事（kicked）を出す。
function holdWorkspace(mw: MobileWorld, outcome: 'detail' | 'kicked' = 'detail') {
  const g = gate()
  mw.w.overrides[WS3_DETAIL] = async () => {
    await g.promise
    return outcome === 'detail' ? mw.detail3() : json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
  }
  return g
}

// 一覧にない会話 50 の読み込みを止める／失敗させる。
function holdUnlisted(mw: MobileWorld) {
  return mw.holdMessages(50)
}
function failUnlisted(mw: MobileWorld) {
  mw.w.overrides[MESSAGES_50] = () => json(500, { code: 'internal', message: 'x' })
}

// 「読み込んでいます…」が出ている（ワークスペースを読んでいる間）。
async function expectLoadingWorkspace() {
  await screen.findAllByText(LOADING)
  await screen.findByRole('button', { name: 'ワークスペースを選ぶ' })
}

// 「←」を押して、「ほかから」の置き換えになったことを確かめる。
async function expectBackReplaces(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('REPLACE')
}

// 「←」を押して、履歴を 1 つ戻ったことを確かめる。
async function expectBackPops(s: Scene, listPath = '/w/3') {
  await s.user.click(mustBackToList())
  await loc(listPath)
  expect(lastAction()).toBe('POP')
}

// 会話 name を、一覧の行から押して開く（「一覧から来た」の印が付く）。
async function openFromList(s: Scene, name = 'random') {
  await waitKind('list')
  await s.user.click(listLink(name))
  await loc(`/w/3/c/${CONV_ID[name]}`)
  await waitKind('conversation')
}

// 一覧の DM の行（鈴木 次郎）。
function dmLink(): HTMLElement {
  return within(screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })).getByRole('link', { name: /鈴木 次郎/ })
}

async function openDmFromList(s: Scene) {
  await waitKind('list')
  await s.user.click(dmLink())
  await loc('/w/3/c/20')
  await waitKind('conversation')
}

// 一覧の検索から検索の結果へ進み、そのときの場所（「一覧の検索から来た」の印つき）を返す。
async function searchFromList(s: Scene) {
  await waitKind('list')
  await s.user.type(screen.getByLabelText('メッセージを探す'), '会議{Enter}')
  await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/search\?/))
  await waitKind('search')
  return nowEntry()
}

// 一覧から来た印を持つ場所（会話 random を一覧から開いたときの印）を作って返す。
async function markedByList() {
  const s = begin('/w/3')
  await openFromList(s)
  const marked = nowEntry()
  cleanup()
  return { s, state: marked.state }
}

// =====================================================================
// 行：読み込み中のワークスペース
// =====================================================================

describe('4.8 表 1：読み込み中のワークスペース', () => {
  it('読み込み中のワークスペース × 「←」：（なし。上に「ワークスペースを選ぶ」）', async () => {
    begin('/w/3', { prepare: (mw) => holdWorkspace(mw) })
    await expectLoadingWorkspace()
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    expect(pickButton()).not.toBeNull()
  })

  it('読み込み中のワークスペース × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', '/w/3'], { index: 1, prepare: (mw) => holdWorkspace(mw) })
    await expectLoadingWorkspace()
    await browserBack()
    await loc('/w/3/c/8')
    await expectLoadingWorkspace()
  })

  it('読み込み中のワークスペース × 広げる：PC の形（一覧の列はまだ出ない）', async () => {
    const s = begin('/w/3', { prepare: (mw) => holdWorkspace(mw) })
    await expectLoadingWorkspace()
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(channelNav()).toBeNull()
    expect(screen.getAllByText(LOADING).length).toBeGreaterThan(0)
  })

  it('読み込み中のワークスペース × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin('/w/3/c/8', { narrow: false, prepare: (mw) => holdWorkspace(mw) })
    await screen.findAllByText(LOADING)
    await s.vp.setNarrow(true)
    await expectLoadingWorkspace()
    expect(rail()).toBeNull()
    await loc('/w/3/c/8')
  })

  // 読み込み中のワークスペース × 開いている会話が消えた・抜けた：（起きない：一覧をまだ持っていないので、消えたことに気づく元がない）

  it('読み込み中のワークスペース × 退出になった：読めた返事が退出なら、退出の画面', async () => {
    let g = gate()
    begin('/w/3', {
      prepare: (mw) => {
        g = holdWorkspace(mw, 'kicked')
      },
    })
    await expectLoadingWorkspace()
    g.open()
    await waitKind('exit')
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('読み込み中のワークスペース × 通知を押した：会話（ほかから）', async () => {
    let g = gate()
    const s = begin('/w/3', {
      prepare: (mw) => {
        g = holdWorkspace(mw)
      },
    })
    await expectLoadingWorkspace()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    g.open()
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('読み込み中のワークスペース × 読み込み直し：同じ画面（読み直す）', async () => {
    begin('/w/3', { prepare: (mw) => holdWorkspace(mw) })
    await expectLoadingWorkspace()
    const before = fetchCalls(/\/api\/workspaces\/3$/)
    reloadWith([nowEntry()])
    await expectLoadingWorkspace()
    await loc('/w/3')
    await waitFor(() => expect(fetchCalls(/\/api\/workspaces\/3$/)).toBeGreaterThan(before))
  })

  it('読み込み中のワークスペース × ワークスペースを切り替える：選んだワークスペースの一覧', async () => {
    const s = begin('/w/3', { prepare: (mw) => holdWorkspace(mw) })
    await expectLoadingWorkspace()
    await s.user.click(pickButton() as HTMLElement)
    await s.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
    await loc('/w/4')
    await waitKind('list')
  })
})

// =====================================================================
// 行：検索の読み込み途中（一覧を待っている）
// =====================================================================

describe('4.8 表 1：検索の読み込み途中', () => {
  it('検索の読み込み途中 × 「←」：検索の結果と同じ（ほかから来たら一覧に置き換え。一覧の検索から来たら戻る）', async () => {
    // ほかから来た（場所を直接開いた）。
    const s = begin(SEARCH, { prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    await expectBackReplaces(s)
    cleanup()
    // 一覧の検索から来た。読み込み直しのまねで、一覧を読み込んでいる途中にする（印は残る）。
    const s2 = begin('/w/3')
    const marked = await searchFromList(s2)
    cleanup()
    holdWorkspace(s2.mw)
    reloadWith([{ pathname: '/w/3' }, marked], 1)
    await screen.findByRole('heading', { name: '検索の結果' })
    await expectBackPops(s2)
  })

  it('検索の読み込み途中 × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', SEARCH], { index: 1, prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('検索の読み込み途中 × 広げる：PC の形の検索の画面（一覧の列に「読み込んでいます…」。探し直さない）', async () => {
    const s = begin(SEARCH, { prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    await waitFor(() => expect(document.body.textContent).toContain('会議の件'))
    const before = fetchCalls(/\/search\?/)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('heading', { name: '検索の結果' })).toBeInTheDocument()
    expect(screen.getAllByText(LOADING).length).toBeGreaterThan(0)
    await settleFor(80)
    expect(fetchCalls(/\/search\?/)).toBe(before)
  })

  it('検索の読み込み途中 × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin(SEARCH, { narrow: false, prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    await s.vp.setNarrow(true)
    await waitFor(() => expect(backToList()).not.toBeNull())
    expect(rail()).toBeNull()
    expect(screen.getByRole('heading', { name: '検索の結果' })).toBeInTheDocument()
  })

  // 検索の読み込み途中 × 開いている会話が消えた・抜けた：（起きない：一覧をまだ持っていない）

  it('検索の読み込み途中 × 退出になった：退出の画面', async () => {
    let g = gate()
    begin(SEARCH, {
      prepare: (mw) => {
        g = holdWorkspace(mw, 'kicked')
      },
    })
    await screen.findByRole('heading', { name: '検索の結果' })
    g.open()
    await waitKind('exit')
  })

  it('検索の読み込み途中 × 通知を押した：会話（ほかから）', async () => {
    let g = gate()
    const s = begin(SEARCH, {
      prepare: (mw) => {
        g = holdWorkspace(mw)
      },
    })
    await screen.findByRole('heading', { name: '検索の結果' })
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    g.open()
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('検索の読み込み途中 × 読み込み直し：同じ画面', async () => {
    begin(SEARCH, { prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    reloadWith([nowEntry()])
    await screen.findByRole('heading', { name: '検索の結果' })
    await loc(SEARCH)
    await waitFor(() => expect(document.body.textContent).toContain('会議の件'))
  })

  it('検索の読み込み途中 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(SEARCH, { prepare: (mw) => holdWorkspace(mw) })
    await screen.findByRole('heading', { name: '検索の結果' })
    await waitFor(() => expect(backToList()).not.toBeNull())
    expect(switchButton()).toBeNull()
  })
})

// =====================================================================
// 行：会話の確かめの途中（一覧にない会話をサーバーに確かめている）
// =====================================================================

describe('4.8 表 1：会話の確かめの途中', () => {
  async function expectChecking() {
    await waitFor(() => expect(backToList()).not.toBeNull())
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull()
    expect(screen.queryByText(/見つかりません/)).toBeNull()
  }

  it('会話の確かめの途中 × 「←」：一覧に置き換え（一覧から来たら戻る）', async () => {
    // ほかから来た。
    const s = begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    await expectBackReplaces(s)
    cleanup()
    // 一覧から来た印を持つ場所。
    const m = await markedByList()
    holdUnlisted(m.s.mw)
    reloadWith([{ pathname: '/w/3' }, { pathname: '/w/3/c/50', state: m.state }], 1)
    await expectChecking()
    await expectBackPops(m.s)
  })

  it('会話の確かめの途中 × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', UNLISTED], { index: 1, prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('会話の確かめの途中 × 広げる：PC の形の確かめの途中', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    await waitFor(() => expect(channelNav()).not.toBeNull())
    await loc(UNLISTED)
    expect(screen.queryByText(/見つかりません/)).toBeNull()
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull()
  })

  it('会話の確かめの途中 × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin(UNLISTED, { narrow: false, prepare: (mw) => holdUnlisted(mw) })
    await waitFor(() => expect(channelNav()).not.toBeNull())
    await s.vp.setNarrow(true)
    await expectChecking()
    expect(rail()).toBeNull()
    await loc(UNLISTED)
  })

  // 会話の確かめの途中 × 開いている会話が消えた・抜けた：（起きない：開いている会話は一覧にない。確かめの結果が「削除された」なら、消されたチャンネルの場所の行へ）

  it('会話の確かめの途中 × 退出になった：退出の画面', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('会話の確かめの途中 × 通知を押した：会話（ほかから）', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話の確かめの途中 × 読み込み直し：同じ画面（確かめ直す）', async () => {
    begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    const before = fetchCalls(/\/conversations\/50\/messages/)
    reloadWith([nowEntry()])
    await expectChecking()
    await loc(UNLISTED)
    await waitFor(() => expect(fetchCalls(/\/conversations\/50\/messages/)).toBeGreaterThan(before))
  })

  it('会話の確かめの途中 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(UNLISTED, { prepare: (mw) => holdUnlisted(mw) })
    await expectChecking()
    expect(switchButton()).toBeNull()
  })
})

// =====================================================================
// 行：会話の確かめの失敗
// =====================================================================

describe('4.8 表 1：会話の確かめの失敗', () => {
  async function expectFailed() {
    await waitFor(() => expect(screen.getAllByRole('button', { name: RETRY }).length).toBeGreaterThan(0))
    expect(backToList()).not.toBeNull()
  }

  it('会話の確かめの失敗 × 「←」：確かめの途中と同じ（一覧に置き換え。一覧から来たら戻る）', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    await expectBackReplaces(s)
    cleanup()
    const m = await markedByList()
    failUnlisted(m.s.mw)
    reloadWith([{ pathname: '/w/3' }, { pathname: '/w/3/c/50', state: m.state }], 1)
    await expectFailed()
    await expectBackPops(m.s)
  })

  it('会話の確かめの失敗 × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', UNLISTED], { index: 1, prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('会話の確かめの失敗 × 広げる：PC の形の確かめの失敗', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    await waitFor(() => expect(channelNav()).not.toBeNull())
    await loc(UNLISTED)
    await waitFor(() => expect(screen.getAllByRole('button', { name: RETRY }).length).toBeGreaterThan(0))
  })

  it('会話の確かめの失敗 × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin(UNLISTED, { narrow: false, prepare: (mw) => failUnlisted(mw) })
    await waitFor(() => expect(screen.getAllByRole('button', { name: RETRY }).length).toBeGreaterThan(0))
    await s.vp.setNarrow(true)
    await expectFailed()
    expect(rail()).toBeNull()
    await loc(UNLISTED)
  })

  // 会話の確かめの失敗 × 開いている会話が消えた・抜けた：（起きない：確かめの途中と同じ。開いている会話は一覧にない）

  it('会話の確かめの失敗 × 退出になった：退出の画面', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('会話の確かめの失敗 × 通知を押した：会話（ほかから）', async () => {
    const s = begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話の確かめの失敗 × 読み込み直し：同じ画面（確かめ直す）', async () => {
    begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    const before = fetchCalls(/\/conversations\/50\/messages/)
    reloadWith([nowEntry()])
    await expectFailed()
    await loc(UNLISTED)
    await waitFor(() => expect(fetchCalls(/\/conversations\/50\/messages/)).toBeGreaterThan(before))
  })

  it('会話の確かめの失敗 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(UNLISTED, { prepare: (mw) => failUnlisted(mw) })
    await expectFailed()
    expect(switchButton()).toBeNull()
  })
})

// =====================================================================
// 行：DM の会話（一覧から・ほかから）
// =====================================================================

describe('4.8 表 1：DM の会話', () => {
  it('DM の会話 × 「←」：会話（一覧から）・会話（ほかから）と同じ', async () => {
    // ほかから：一覧に置き換え。
    const s = begin('/w/3/c/20')
    await waitKind('conversation')
    await expectBackReplaces(s)
    await waitKind('list')
    cleanup()
    // 一覧から：履歴を戻り、フォーカスは一覧の行。
    const s2 = begin('/w/3')
    await openDmFromList(s2)
    await expectBackPops(s2)
    await waitKind('list')
    await waitFor(() => expect(dmLink()).toHaveFocus())
  })

  it('DM の会話 × ブラウザの「戻る」：会話の行と同じ', async () => {
    // 一覧から：「←」と同じ（一覧へ。フォーカスは行）。
    const s = begin('/w/3')
    await openDmFromList(s)
    await browserBack()
    await loc('/w/3')
    await waitKind('list')
    await waitFor(() => expect(dmLink()).toHaveFocus())
    cleanup()
    // ほかから：前の場所。
    begin(['/w/3/c/8', '/w/3/c/20'], { index: 1 })
    await waitKind('conversation')
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('DM の会話 × 広げる：PC の形・同じ DM', async () => {
    const s = begin('/w/3')
    await openDmFromList(s)
    await s.vp.setNarrow(false)
    await loc('/w/3/c/20')
    expect(isPc()).toBe(true)
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /鈴木 次郎/ })).toBeInTheDocument()
  })

  it('DM の会話 × 狭める（PC の幅の同じ場所から）：会話（ほかから）と同じ。ここに着く。フォーカスは会話の名前（4.6）', async () => {
    const s = begin('/w/3/c/20', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    act(() => dmLink().focus())
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('heading', { name: /鈴木 次郎/ })).toHaveFocus())
    await expectBackReplaces(s)
  })

  // DM の会話 × 開いている会話が消えた・抜けた：（起きない：DM は消せず、抜けられない。相手がいなくなったら「この人はワークスペースにいません」で、画面は変わらない）

  it('DM の会話 × 退出になった：退出の画面', async () => {
    const s = begin('/w/3/c/20')
    await waitKind('conversation')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('DM の会話 × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3/c/20')
    await waitKind('conversation')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('DM の会話 × 読み込み直し：同じ画面（一覧から来た印も残る）', async () => {
    const s = begin('/w/3')
    await openDmFromList(s)
    reloadWith([{ pathname: '/w/3' }, nowEntry()], 1)
    await waitKind('conversation')
    await loc('/w/3/c/20')
    // 印が残っていれば、「←」は履歴を戻る（置き換えにならない）。
    await expectBackPops(s)
    await waitKind('list')
  })

  it('DM の会話 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin('/w/3/c/20')
    await waitKind('conversation')
    expect(switchButton()).toBeNull()
  })
})

// =====================================================================
// 行：ワークスペースの設定（S-07）
// =====================================================================

const SETTINGS = '/w/3/settings'
const settingsHeading = () => screen.findByRole('heading', { name: /開発チーム.*の設定/ })
const channelNameInput = () => screen.findByLabelText(/^名前（1〜50 文字/)

describe('4.8 表 1：ワークスペースの設定（S-07）', () => {
  it('ワークスペースの設定（S-07） × 「←」：（なし。上の「戻る」で一覧の画面へ）', async () => {
    const s = begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    await waitKind('list')
  })

  it('ワークスペースの設定（S-07） × 「←」の足し分：上の「戻る」は、直接開いたなら置き換える（Q-300）', async () => {
    const s = begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    expect(lastAction()).toBe('REPLACE')
    await waitKind('list')
  })

  it('ワークスペースの設定（S-07） × 「←」の足し分：上の「戻る」は、一覧から来たなら履歴を 1 つ戻る（Q-300）', async () => {
    const s = begin('/w/3', { world: { owner: true } })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
    await loc(SETTINGS)
    await settingsHeading()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('ワークスペースの設定（S-07） × 「←」の足し分：チャンネルの「+」から来ても、上の「戻る」は履歴を 1 つ戻る（Q-300）', async () => {
    const s = begin('/w/3', { world: { owner: true } })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: 'チャンネルを作る' }))
    await loc(SETTINGS)
    await settingsHeading()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('ワークスペースの設定（S-07） × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', SETTINGS], { index: 1, world: { owner: true } })
    await settingsHeading()
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('ワークスペースの設定（S-07） × 広げる：同じ画面（並びだけ変わる。打ちかけの文字は残す）', async () => {
    const s = begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    const input = await channelNameInput()
    await s.user.type(input, '打ちかけ')
    await s.vp.setNarrow(false)
    await settleFor(80)
    await loc(SETTINGS)
    expect(await channelNameInput()).toBe(input)
    expect(input).toHaveValue('打ちかけ')
  })

  it('ワークスペースの設定（S-07） × 狭める（PC の幅の同じ場所から）：同じ画面', async () => {
    const s = begin(SETTINGS, { narrow: false, world: { owner: true } })
    await settingsHeading()
    const input = await channelNameInput()
    await s.user.type(input, '打ちかけ')
    await s.vp.setNarrow(true)
    await settleFor(80)
    await loc(SETTINGS)
    expect(await channelNameInput()).toBe(input)
    expect(input).toHaveValue('打ちかけ')
    expect(screen.getByRole('heading', { name: /開発チーム.*の設定/ })).toBeInTheDocument()
  })

  // ワークスペースの設定（S-07） × 開いている会話が消えた・抜けた：（起きない：開いている会話がない。チャンネルの一覧がその場で変わる）

  // 注：12-16 に設計書は「新しいオーナーにキックされたら退出の画面」（Q-311・U-09）に変わった。
  // このテストは今の作り（Q-87 の文）を確かめている。作りをそろえる次の PR（要件定義書 L-50）で、退出の画面を確かめる形に直す。
  // 2026-12-17 に Q-311 に合わせて直した（前は「オーナーではなくなった」。退出になった人には退出の画面）。
  it('ワークスペースの設定（S-07） × 退出になった：退出の画面（Q-311）', async () => {
    const s = begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    await connect()
    // 本物のサーバーは、メンバーでなくなった人には、メンバーの一覧の読み込みも断る（偽物は 200 で返すので、ここで合わせる）。
    s.mw.w.overrides['GET /api/workspaces/3/members'] = () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' })
    s.mw.kickAndNotify(3)
    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(screen.queryByText('オーナーではなくなったため、この画面は使えません。')).toBeNull()
    // 設定の中身（チャンネルを作る欄）は消える。
    expect(screen.queryByLabelText(/^名前（1〜50 文字/)).toBeNull()
  })

  it('ワークスペースの設定（S-07） × 「戻る」の 2 回押し：動くのは 1 回だけ（Q-300）', async () => {
    // ワークスペースの画面から来た（1 つ戻る）。2 回目で、さらに前（会話）へ戻ってはいけない。
    const s = begin(['/w/3/c/8', '/w/3'], { index: 1, world: { owner: true } })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: /^設定/ }))
    await settingsHeading()
    const back = await screen.findByRole('link', { name: '戻る' })
    // 画面が変わる前に、続けて 2 回押す。
    act(() => {
      back.click()
      back.click()
    })
    await loc('/w/3')
    await settleFor(80)
    await loc('/w/3')
    await waitKind('list')
  })

  it('ワークスペースの設定（S-07） × 通知を押した：会話（ほかから）', async () => {
    const s = begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('ワークスペースの設定（S-07） × 読み込み直し：同じ画面', async () => {
    begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    reloadWith([nowEntry()])
    await settingsHeading()
    await loc(SETTINGS)
  })

  it('ワークスペースの設定（S-07） × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(SETTINGS, { world: { owner: true } })
    await settingsHeading()
    expect(switchButton()).toBeNull()
  })
})

// =====================================================================
// 行：自分の設定（S-08）
// =====================================================================

const ME = '/me'
const meHeading = () => screen.findByRole('heading', { name: '自分の設定' })
const withProfile = (mw: MobileWorld) => {
  mw.w.overrides['GET /api/me/profile'] = () =>
    json(200, { id: 1, login_id: 'taro', display_name: '山田 太郎', avatar_url: null, status_emoji: '', status_text: '', version: 1 })
}
const displayNameInput = () => screen.findByLabelText(/^表示名/)

describe('4.8 表 1：自分の設定（S-08）', () => {
  it('自分の設定（S-08） × 「←」：（なし。上の「戻る」で前の場所へ。アプリの外から来たときは「/」）', async () => {
    // アプリの外から来た（履歴の最初の 1 件）。「/」へ（「/」は一覧の画面に着く）。
    const s = begin(ME, { prepare: withProfile })
    await meHeading()
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/(w\/3)?$/))
    await waitKind('list')
    cleanup()
    // アプリの中から来た：前の場所へ。
    const s2 = begin(['/w/3/c/8', ME], { index: 1, prepare: withProfile })
    await meHeading()
    await s2.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('自分の設定（S-08） × 「←」の足し分：上の「戻る」は、一覧から来たなら履歴を 1 つ戻る（Q-300）', async () => {
    const s = begin('/w/3', { prepare: withProfile })
    await waitKind('list')
    await s.user.click(await screen.findByRole('link', { name: '自分の設定（山田 太郎）' }))
    await loc(ME)
    await meHeading()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3')
    expect(lastAction()).toBe('POP')
    await waitKind('list')
  })

  it('自分の設定（S-08） × 「←」の足し分：上の「戻る」は、ほかから来ても前の場所へ戻る（S-08 の決まりのまま。Q-300）', async () => {
    const s = begin(['/w/3/c/8', ME], { index: 1, prepare: withProfile })
    await meHeading()
    await s.user.click(await screen.findByRole('link', { name: '戻る' }))
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
  })

  it('自分の設定（S-08） × 「戻る」の 2 回押し：動くのは 1 回だけ（Q-300）', async () => {
    // 2 回目で、さらに前（一覧）へ戻ってはいけない。
    begin(['/w/3', '/w/3/c/8', ME], { index: 2, prepare: withProfile })
    await meHeading()
    const back = await screen.findByRole('link', { name: '戻る' })
    act(() => {
      back.click()
      back.click()
    })
    await loc('/w/3/c/8')
    await settleFor(80)
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('自分の設定（S-08） × ブラウザの「戻る」：前の場所', async () => {
    begin(['/w/3/c/8', ME], { index: 1, prepare: withProfile })
    await meHeading()
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('自分の設定（S-08） × 広げる：同じ画面（並びだけ変わる。打ちかけの文字は残す）', async () => {
    const s = begin(ME, { prepare: withProfile })
    await meHeading()
    const input = await displayNameInput()
    await waitFor(() => expect(input).toHaveValue('山田 太郎'))
    await s.user.type(input, '打ちかけ')
    await s.vp.setNarrow(false)
    await settleFor(80)
    await loc(ME)
    expect(await displayNameInput()).toBe(input)
    expect(input).toHaveValue('山田 太郎打ちかけ')
  })

  it('自分の設定（S-08） × 狭める（PC の幅の同じ場所から）：同じ画面', async () => {
    const s = begin(ME, { narrow: false, prepare: withProfile })
    await meHeading()
    const input = await displayNameInput()
    await waitFor(() => expect(input).toHaveValue('山田 太郎'))
    await s.user.type(input, '打ちかけ')
    await s.vp.setNarrow(true)
    await settleFor(80)
    await loc(ME)
    expect(await displayNameInput()).toBe(input)
    expect(input).toHaveValue('山田 太郎打ちかけ')
    expect(screen.getByRole('heading', { name: '自分の設定' })).toBeInTheDocument()
  })

  // 自分の設定（S-08） × 開いている会話が消えた・抜けた：（起きない：ワークスペースの中の画面ではない）

  // 自分の設定（S-08） × 退出になった：（起きない：ワークスペースの中の画面ではない。「やめる」の一覧がその場で変わる）

  it('自分の設定（S-08） × 通知を押した：会話（ほかから）', async () => {
    const s = begin(ME, { prepare: withProfile })
    await meHeading()
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('自分の設定（S-08） × 読み込み直し：同じ画面', async () => {
    begin(ME, { prepare: withProfile })
    await meHeading()
    reloadWith([nowEntry()])
    await meHeading()
    await loc(ME)
  })

  it('自分の設定（S-08） × ワークスペースを切り替える：（なし）名前のボタンも「ワークスペースを選ぶ」もない', async () => {
    begin(ME, { prepare: withProfile })
    await meHeading()
    expect(switchButton()).toBeNull()
    expect(pickButton()).toBeNull()
  })
})
