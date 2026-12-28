import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { currentLocation, json, pending } from './test/helpers.tsx'
import { rowAct } from './test/rowAct.ts'
import {
  begin,
  browserBack,
  backToConv,
  backToList,
  channelNav,
  connect,
  isPc,
  listLink,
  lastAction,
  mustBackToConv,
  mustBackToList,
  nowEntry,
  pickButton,
  pressNotification,
  push,
  pushTo,
  reloadWith,
  renderMobile,
  routerOf,
  setupMobileSuite,
  settleFor,
  switchButton,
  waitKind,
  wsItem,
  notFound404,
  CONV_ID,
  type Scene,
} from './test/mobileWorld.tsx'

// 「かたまり 18：スマホの幅で 1 画面ずつ進む形」の組み合わせのテスト。
// 根拠は、画面設計書の「4.8 組み合わせの表」（2 つの表と、そのあとの「立場 × 一覧の画面」「時間で変わるもの」）だけ。
// テストの名前は「行の名前 × 列の名前」。表のマス 1 つにつき it を 1 本。
// 「（なし）」「（PC の幅にはない）」「（名前のボタンがない）」のマスは、そのものが出ていないことを確かめる。

setupMobileSuite()

const loc = (path: string) => waitFor(() => expect(currentLocation()).toBe(path))

// 会話 name を、一覧の行から押して開く（「一覧から来た」の印が付く）。
async function openFromList(s: Scene, name = 'random') {
  await waitKind('list')
  await s.user.click(listLink(name))
  await loc(`/w/3/c/${CONV_ID[name]}`)
  await waitKind('conversation')
}

// 「←」を押して、「ほかから」の置き換えになったことを確かめる（履歴を戻らず、今の場所を一覧に置き換える）。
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

// 一覧の行にフォーカスが戻っている（4.2）。
async function expectFocusOnRow(name: string) {
  await waitFor(() => expect(listLink(name)).toHaveFocus())
}

// 会話の画面に出ていてはいけないもの（ワークスペースの切り替えの名前のボタン）。
function expectNoSwitchButton() {
  expect(switchButton()).toBeNull()
}

const NOTICE_8 = '#random は削除されました'

// 書きかけの文を入れて、知らせの枠（Q-66）を出せる状態にする。
async function typeDraft(s: Scene, text = '書きかけの文です') {
  await s.user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), text)
}

// 知らせの枠が、別の部品（target）より前（上）にある。
function expectAbove(notice: HTMLElement, target: HTMLElement) {
  expect(notice.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
}

// =====================================================================
// 表 1 の 1 行目：一覧
// =====================================================================

describe('4.8 表 1：一覧', () => {
  it('一覧 × 「←」：（なし）一覧の画面には「←」がない', async () => {
    begin('/w/3')
    await waitKind('list')
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
  })

  it('一覧 × ブラウザの「戻る」：前の場所へ戻る', async () => {
    begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
  })

  it('一覧 × 広げる：最後に開いていた会話（PC の形）', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await s.vp.setNarrow(false)
    await loc('/w/3/c/8')
    expect(isPc()).toBe(true)
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(channelNav()).not.toBeNull()
  })

  it('一覧 × 狭める（PC の幅の同じ場所から）：（PC の幅には一覧だけの画面がない）PC の幅の /w/3 は会話へ移る', async () => {
    begin('/w/3', { narrow: false })
    await loc('/w/3/c/7')
    expect(isPc()).toBe(true)
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(channelNav()).not.toBeNull()
  })

  it('一覧 × 開いている会話が消えた・抜けた：開いている会話はない。知らせ（Q-66）を一覧の上に', async () => {
    const s = begin('/w/3/c/8')
    await typeDraft(s)
    await s.user.click(mustBackToList())
    await loc('/w/3')
    await waitKind('list')
    await connect()
    s.mw.deleteChannelAndNotify(8)

    const notice = await screen.findByText(NOTICE_8)
    await loc('/w/3')
    await waitKind('list')
    expectAbove(notice, channelNav() as HTMLElement)
  })

  it('一覧 × 退出になった：退出の画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('一覧 × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('一覧 × 読み込み直し：一覧のまま', async () => {
    begin('/w/3')
    await waitKind('list')
    reloadWith([nowEntry()])
    await waitKind('list')
    await loc('/w/3')
  })

  it('一覧 × ワークスペースを切り替える：選んだワークスペースの一覧', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await s.user.click(await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ }))
    await s.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
    await loc('/w/4')
    await waitKind('list')
    expect(wsItem('ワークスペースを作る')).toBeNull()
  })
})

// =====================================================================
// 表 1 の 2 行目：会話（一覧から）
// =====================================================================

describe('4.8 表 1：会話（一覧から）', () => {
  it('会話（一覧から） × 「←」：一覧へ。フォーカスは行', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await expectBackPops(s)
    await waitKind('list')
    // フォーカスの行き先の表（focusScenes.test.tsx）が、この中身から toHaveFocus を読むため、助けの関数を使わずに書く。
    await waitFor(() => expect(listLink('random')).toHaveFocus())
  })

  it('会話（一覧から） × ブラウザの「戻る」：「←」と同じ', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await browserBack()
    await loc('/w/3')
    await waitKind('list')
    await expectFocusOnRow('random')
  })

  it('会話（一覧から） × 広げる：PC の形・同じ会話', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await s.vp.setNarrow(false)
    await loc('/w/3/c/8')
    expect(isPc()).toBe(true)
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })

  it('会話（一覧から） × 広げる：「←」にフォーカスがあったら、会話の名前へ（4.6）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    act(() => mustBackToList().focus())
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('会話（一覧から） × 狭める（PC の幅の同じ場所から）：（PC の幅に印はない）PC の幅で開いた会話は、狭めると「ほかから」になる', async () => {
    const s = begin('/w/3/c/7', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    await s.user.click(listLink('random'))
    await loc('/w/3/c/8')
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話（一覧から） × 開いている会話が消えた・抜けた：全員のチャンネル＋知らせ。印を引きつぐ', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await loc('/w/3/c/7')
    expect(await screen.findByText(NOTICE_8)).toBeInTheDocument()
    await waitKind('conversation')
    // 印を引きついでいれば、「←」は履歴を戻る（置き換えにならない）。
    await expectBackPops(s)
  })

  it('会話（一覧から） × 退出になった：退出の画面', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('会話（一覧から） × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話（一覧から） × 読み込み直し：同じ画面・印も残る', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    reloadWith([{ pathname: '/w/3' }, nowEntry()], 1)
    await waitKind('conversation')
    await loc('/w/3/c/8')
    await expectBackPops(s)
  })

  it('会話（一覧から） × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 3 行目：会話（ほかから）
// =====================================================================

describe('4.8 表 1：会話（ほかから）', () => {
  it('会話（ほかから） × 「←」：一覧に置き換え', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await expectBackReplaces(s)
    await waitKind('list')
  })

  it('会話（ほかから） × ブラウザの「戻る」：前の場所', async () => {
    begin('/w/3/c/7')
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await waitKind('conversation')
    await browserBack()
    await loc('/w/3/c/7')
  })

  it('会話（ほかから） × 広げる：PC の形・同じ会話', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await s.vp.setNarrow(false)
    await loc('/w/3/c/8')
    expect(isPc()).toBe(true)
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
  })

  it('会話（ほかから） × 狭める（PC の幅の同じ場所から）：ここに着く。フォーカスは会話の名前（4.6）', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    act(() => listLink('random').focus())
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('heading', { name: '# random' })).toHaveFocus())
  })

  it('会話（ほかから） × 開いている会話が消えた・抜けた：全員のチャンネル＋知らせ', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await loc('/w/3/c/7')
    expect(await screen.findByText(NOTICE_8)).toBeInTheDocument()
    await waitKind('conversation')
  })

  it('会話（ほかから） × 退出になった：退出の画面', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('会話（ほかから） × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('会話（ほかから） × 読み込み直し：同じ画面', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    reloadWith([nowEntry()])
    await waitKind('conversation')
    await loc('/w/3/c/8')
    // 印は付かない（「一覧から」にならない）。
    await expectBackReplaces(s)
  })

  it('会話（ほかから） × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin('/w/3/c/8')
    await waitKind('conversation')
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 4 行目：スレッド（会話から開いた）
// =====================================================================

// 会話 8 を開いて、親のメッセージの「返信 2 件」を押して、スレッドの画面を出す。
async function openThreadFromConv(s: Scene) {
  await waitKind('conversation')
  await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
  await loc('/w/3/c/8?thread=2')
  await waitKind('thread')
}

describe('4.8 表 1：スレッド（会話から開いた）', () => {
  it('スレッド（会話から開いた） × 「←」：会話へ。フォーカスは F-14 の行き先（押した「返信 2 件」）', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('button', { name: /^返信 2 件/ })).toHaveFocus())
  })

  it('スレッド（会話から開いた） × ブラウザの「戻る」：「←」と同じ', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
    await waitFor(() => expect(screen.getByRole('button', { name: /^返信 2 件/ })).toHaveFocus())
  })

  it('スレッド（会話から開いた） × 広げる：PC の形・会話＋スレッド', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    await loc('/w/3/c/8?thread=2')
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
  })

  it('スレッド（会話から開いた） × 広げる：「←」（会話へ戻る）にフォーカスがあったら、スレッドの見出しへ（4.6）', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    // 開いたときに自分で返信の入力欄へ移すのを待つ（待たないと、あとから取られる）。
    await waitFor(() => expect(screen.getByRole('textbox', { name: '返信' })).toHaveFocus())
    act(() => screen.getByRole('button', { name: '会話へ戻る' }).focus())
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'スレッド' })).toHaveFocus())
  })

  it('スレッド（会話から開いた） × 狭める（PC の幅の同じ場所から）：ここに着く。PC の幅で開いたスレッドも足した 1 件の印が付くので、「←」は 1 つ戻る', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
    await loc('/w/3/c/8?thread=2')
    await s.vp.setNarrow(true)
    await waitKind('thread')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
  })

  it('スレッド（会話から開いた） × 開いている会話が消えた・抜けた：スレッドを閉じ、全員のチャンネル＋知らせ', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await loc('/w/3/c/7')
    expect(await screen.findByText(NOTICE_8)).toBeInTheDocument()
    await waitKind('conversation')
    expect(screen.queryByRole('heading', { name: 'スレッド' })).toBeNull()
    // 足した 1 件（スレッド）ごと戻ってから置き換えるので、消えた会話は履歴に残らない。「←」は「ほかから」の置き換え。
    await expectBackReplaces(s)
  })

  it('スレッド（会話から開いた） × 開いている会話が消えた・抜けた：一覧から来た会話なら、そのあとの「←」は一覧へ 1 つ戻る（消えた会話に着かない）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    await openThreadFromConv(s)
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await loc('/w/3/c/7')
    await waitKind('conversation')
    await expectBackPops(s)
    await waitKind('list')
  })

  it('スレッド（会話から開いた） × 退出になった：退出の画面', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('スレッド（会話から開いた） × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('スレッド（会話から開いた） × 読み込み直し：同じ画面。閉じるときも 1 つ戻る（Q-295）', async () => {
    const s = begin('/w/3')
    await openFromList(s)
    const markedConv = nowEntry()
    await s.user.click(await screen.findByRole('button', { name: /^返信 2 件/ }))
    await loc('/w/3/c/8?thread=2')
    reloadWith([{ pathname: '/w/3' }, markedConv, nowEntry()], 2)
    await waitKind('thread')
    await loc('/w/3/c/8?thread=2')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('POP')
    // 戻った先は、一覧から来た印のある会話（会話の「←」は、一覧から来た会話として動く）。
    expect(nowEntry().state).toEqual(markedConv.state)
  })

  it('スレッド（会話から開いた） × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    const s = begin('/w/3/c/8')
    await openThreadFromConv(s)
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 5 行目：スレッド（URL・通知から直接）
// =====================================================================

describe('4.8 表 1：スレッド（URL・通知から直接）', () => {
  // 本流は、最新まで届くと自分で at を外す（F-19・Q-239）。外す前か後かで戻る場所が変わるので、2 つに分けて決まった形で見る
  // （前は「押す直前の場所」から期待を作っていて、外すのが押した直後だと揺れた）。
  it('スレッド（URL・通知から直接） × 「←」：会話に置き換え（本流がまだ途中なら、本流の at は残す）', async () => {
    const s = begin('/w/3/c/8?at=3&thread=2', {
      // 本流の読み込みを止めて、途中のまま（at を外さない）にする。
      prepare: (mw) => {
        mw.holdMessages(8)
      },
    })
    await waitKind('thread')
    expect(nowEntry().search).toContain('at=3')
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8?at=3')
    expect(lastAction()).toBe('REPLACE')
  })

  it('スレッド（URL・通知から直接） × 「←」：本流が at を外したあとは、at を戻さない（会話に置き換え）', async () => {
    const s = begin('/w/3/c/8?at=3&thread=2')
    await waitKind('thread')
    await waitFor(() => expect(nowEntry().search).not.toContain('at='))
    await s.user.click(mustBackToConv())
    await loc('/w/3/c/8')
    expect(lastAction()).toBe('REPLACE')
  })

  it('スレッド（URL・通知から直接） × ブラウザの「戻る」：前の場所', async () => {
    begin('/w/3')
    await waitKind('list')
    await pushTo('/w/3/c/8?thread=2')
    await waitKind('thread')
    await browserBack()
    await loc('/w/3')
    await waitKind('list')
  })

  it('スレッド（URL・通知から直接） × 広げる：PC の形・会話＋スレッド', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    await loc('/w/3/c/8?thread=2')
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
  })

  it('スレッド（URL・通知から直接） × 狭める（PC の幅の同じ場所から）：ここに着く。フォーカスはスレッドの見出し（4.6）', async () => {
    const s = begin('/w/3/c/8?thread=2', { narrow: false })
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    // スレッドの列は、開くと自分で返信の入力欄へフォーカスを移す（F-14）。済むのを待たないと、混んだときに、
    // 会話の入力欄へ置いたあとから取られ、「隠れる所にフォーカスがある」形にならない。
    await waitFor(() => expect(screen.getByRole('textbox', { name: '返信' })).toHaveFocus())
    act(() => box.focus())
    expect(box).toHaveFocus()
    await s.vp.setNarrow(true)
    await waitKind('thread')
    await waitFor(() => expect(screen.getByRole('heading', { name: 'スレッド' })).toHaveFocus())
  })

  it('スレッド（URL・通知から直接） × 開いている会話が消えた・抜けた：スレッドを閉じ、全員のチャンネル＋知らせ', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    await loc('/w/3/c/7')
    expect(await screen.findByText(NOTICE_8)).toBeInTheDocument()
    await waitKind('conversation')
  })

  it('スレッド（URL・通知から直接） × 退出になった：退出の画面', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('スレッド（URL・通知から直接） × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('スレッド（URL・通知から直接） × 読み込み直し：同じ画面', async () => {
    begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    reloadWith([nowEntry()])
    await waitKind('thread')
    await loc('/w/3/c/8?thread=2')
  })

  it('スレッド（URL・通知から直接） × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin('/w/3/c/8?thread=2')
    await waitKind('thread')
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 6 行目：検索の結果
// =====================================================================

const SEARCH = '/w/3/search?q=会議'

describe('4.8 表 1：検索の結果', () => {
  it('検索の結果 × 「←」：一覧の検索から来たら戻る', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await s.user.type(screen.getByLabelText('メッセージを探す'), '会議{Enter}')
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/search\?/))
    await waitKind('search')
    await expectBackPops(s)
    await waitKind('list')
  })

  it('検索の結果 × 「←」：ほかから来たら一覧に置き換え', async () => {
    const s = begin(SEARCH)
    await waitKind('search')
    await expectBackReplaces(s)
    await waitKind('list')
  })

  it('検索の結果 × ブラウザの「戻る」：前の場所', async () => {
    begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo(SEARCH)
    await waitKind('search')
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('検索の結果 × 広げる：PC の形の検索の画面', async () => {
    const s = begin(SEARCH)
    await waitKind('search')
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    expect(screen.getByRole('heading', { name: '検索の結果' })).toBeInTheDocument()
    expect(channelNav()).not.toBeNull()
  })

  it('検索の結果 × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin(SEARCH, { narrow: false })
    await screen.findByRole('heading', { name: '検索の結果' })
    await s.vp.setNarrow(true)
    await waitKind('search')
    expect(backToList()).not.toBeNull()
  })

  it('検索の結果 × 開いている会話が消えた・抜けた：開いている会話はない。知らせを結果の上に', async () => {
    const s = begin('/w/3/c/8')
    await typeDraft(s)
    await pushTo(SEARCH)
    await waitKind('search')
    await connect()
    s.mw.deleteChannelAndNotify(8)
    const notice = await screen.findByText(NOTICE_8)
    await waitKind('search')
    expectAbove(notice, screen.getByRole('heading', { name: '検索の結果' }))
    await waitFor(() => expect(currentLocation()).toMatch(/^\/w\/3\/search\?/))
  })

  it('検索の結果 × 退出になった：退出の画面', async () => {
    const s = begin(SEARCH)
    await waitKind('search')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('検索の結果 × 通知を押した：会話（ほかから）', async () => {
    const s = begin(SEARCH)
    await waitKind('search')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('検索の結果 × 読み込み直し：同じ結果', async () => {
    begin(SEARCH)
    await waitKind('search')
    await waitFor(() => expect(document.body.textContent).toContain('会議の件'))
    reloadWith([nowEntry()])
    await waitKind('search')
    await waitFor(() => expect(document.body.textContent).toContain('会議の件'))
  })

  it('検索の結果 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(SEARCH)
    await waitKind('search')
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 7 行目：見つからない会話・消されたチャンネルの場所
// =====================================================================

// 見つからない会話：一覧にはあるが、読み込みが 404 になる会話 9（入っているのに読み直したら見つからない）。
const NOT_FOUND = '/w/3/c/9'
const missing9 = (mw: Scene['mw']) => {
  mw.w.overrides['GET /api/workspaces/3/conversations/9/messages'] = notFound404
}
const NOT_FOUND_TEXT = /見つかりません。/

// 消されたチャンネル 11 の場所（読み込みは 410。一覧にもない）。
function deletedPlace(mw: Scene['mw']) {
  mw.w.overrides['GET /api/workspaces/3/conversations/11/messages'] = () =>
    new Response(JSON.stringify({ code: 'channel_deleted', message: 'このチャンネルは削除されました' }), { status: 410, headers: { 'Content-Type': 'application/json' } })
}

describe('4.8 表 1：見つからない会話・消されたチャンネルの場所', () => {
  it('見つからない会話・消されたチャンネルの場所 × 「←」：一覧に置き換え', async () => {
    const s = begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    expect(await screen.findAllByText(NOT_FOUND_TEXT)).not.toHaveLength(0)
    await expectBackReplaces(s)
  })

  it('見つからない会話・消されたチャンネルの場所 × 「←」：ない番号の会話（/w/3/c/999）も、一覧に置き換え', async () => {
    const s = begin('/w/3/c/999')
    await waitKind('conversation')
    expect(await screen.findAllByText(NOT_FOUND_TEXT)).not.toHaveLength(0)
    await expectBackReplaces(s)
  })

  it('見つからない会話・消されたチャンネルの場所 × 「←」：一覧から来たら戻る', async () => {
    const s = begin('/w/3', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3/conversations/9/messages'] = notFound404
      },
    })
    await waitKind('list')
    await s.user.click(listLink('dev'))
    await loc('/w/3/c/9')
    await waitKind('conversation')
    expect(await screen.findAllByText(NOT_FOUND_TEXT)).not.toHaveLength(0)
    await expectBackPops(s)
  })

  it('見つからない会話・消されたチャンネルの場所 × ブラウザの「戻る」：前の場所', async () => {
    begin('/w/3/c/8', { prepare: missing9 })
    await waitKind('conversation')
    await pushTo(NOT_FOUND)
    await waitKind('conversation')
    await browserBack()
    await loc('/w/3/c/8')
  })

  it('見つからない会話・消されたチャンネルの場所 × 広げる：PC の形', async () => {
    const s = begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    await s.vp.setNarrow(false)
    expect(isPc()).toBe(true)
    expect((await screen.findAllByText(NOT_FOUND_TEXT)).length).toBeGreaterThan(0)
    expect(channelNav()).not.toBeNull()
  })

  it('見つからない会話・消されたチャンネルの場所 × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin(NOT_FOUND, { narrow: false, prepare: missing9 })
    expect((await screen.findAllByText(NOT_FOUND_TEXT)).length).toBeGreaterThan(0)
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    expect(backToList()).not.toBeNull()
  })

  it('見つからない会話・消されたチャンネルの場所 × 開いている会話が消えた・抜けた：（なし）知らせも移りも出ない', async () => {
    const s = begin('/w/3/c/11', { prepare: deletedPlace })
    await waitKind('conversation')
    expect(await screen.findByText('このチャンネルは削除されました。')).toBeInTheDocument()
    await connect()
    push({ type: 'channels', workspace_id: 3 })
    await settleFor(80)
    expect(screen.queryByText(/^#.+ は削除されました$/)).toBeNull()
    await loc('/w/3/c/11')
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3$/)).toBeGreaterThan(0)
  })

  it('見つからない会話・消されたチャンネルの場所 × 退出になった：退出の画面', async () => {
    const s = begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('見つからない会話・消されたチャンネルの場所 × 通知を押した：会話（ほかから）', async () => {
    const s = begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    await connect()
    await pressNotification({ conversation_id: 9 })
    await loc('/w/3/c/9')
    await waitKind('conversation')
    await expectBackReplaces(s)
  })

  it('見つからない会話・消されたチャンネルの場所 × 読み込み直し：同じ画面', async () => {
    begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    reloadWith([nowEntry()])
    await waitKind('conversation')
    await loc(NOT_FOUND)
    expect((await screen.findAllByText(NOT_FOUND_TEXT)).length).toBeGreaterThan(0)
  })

  it('見つからない会話・消されたチャンネルの場所 × ワークスペースを切り替える：（名前のボタンがない）', async () => {
    begin(NOT_FOUND, { prepare: missing9 })
    await waitKind('conversation')
    expectNoSwitchButton()
  })
})

// =====================================================================
// 表 1 の 8 行目：退出・読み込めない・見つからないワークスペース
// =====================================================================

describe('4.8 表 1：退出・読み込めない・見つからないワークスペース', () => {
  const kickedAtStart = (mw: Scene['mw']) => mw.kick(3)

  it('退出・読み込めない・見つからないワークスペース × 「←」：（なし）3 つの画面のどれにも「←」はなく、上に「ワークスペースを選ぶ」', async () => {
    // 退出。
    begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    expect(backToList()).toBeNull()
    expect(backToConv()).toBeNull()
    expect(pickButton()).not.toBeNull()
    cleanup()
    // 読み込めない。
    begin('/w/3/c/7', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/3'] = () => new Response(JSON.stringify({ code: 'internal', message: 'x' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
      },
    })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(backToList()).toBeNull()
    expect(pickButton()).not.toBeNull()
    cleanup()
    // 見つからない。
    begin('/w/99', {
      prepare: (mw) => {
        mw.w.overrides['GET /api/workspaces/99'] = notFound404
      },
    })
    expect(await screen.findByText('見つかりません。')).toBeInTheDocument()
    expect(backToList()).toBeNull()
    expect(pickButton()).not.toBeNull()
  })

  it('退出・読み込めない・見つからないワークスペース × ブラウザの「戻る」：前の場所', async () => {
    begin('/w/3', { prepare: kickedAtStart })
    await waitKind('exit')
    await pushTo('/w/3/c/7')
    await waitKind('exit')
    await browserBack()
    await loc('/w/3')
    await waitKind('exit')
  })

  it('退出・読み込めない・見つからないワークスペース × 広げる：PC の形（ワークスペースの列を出す）', async () => {
    const s = begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('退出・読み込めない・見つからないワークスペース × 狭める（PC の幅の同じ場所から）：ここに着く', async () => {
    const s = begin('/w/3/c/7', { narrow: false, prepare: kickedAtStart })
    await screen.findByRole('heading', { name: /退出になりました/ })
    await s.vp.setNarrow(true)
    await waitKind('exit')
    expect(pickButton()).not.toBeNull()
  })

  it('退出・読み込めない・見つからないワークスペース × 開いている会話が消えた・抜けた：（なし）退出の画面のまま、知らせは出ない', async () => {
    const s = begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    await connect()
    s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== 8)
    push({ type: 'channels', workspace_id: 3 })
    await settleFor(80)
    await waitKind('exit')
    expect(screen.queryByText(/^#.+ は削除されました$/)).toBeNull()
  })

  it('退出・読み込めない・見つからないワークスペース × 退出になった：（もう退出の画面）退出の画面のまま。見出しは 1 つ', async () => {
    const s = begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    await connect()
    push({ type: 'members', workspace_id: 3 })
    await settleFor(80)
    await waitKind('exit')
    expect(screen.getAllByRole('heading', { name: /退出になりました/ })).toHaveLength(1)
    expect(s.mw.w.count(/^GET \/api\/workspaces\/3$/)).toBeGreaterThan(0)
  })

  it('退出・読み込めない・見つからないワークスペース × 通知を押した：会話（ほかから）', async () => {
    const s = begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    await connect()
    await pressNotification({ workspace_id: 4, conversation_id: 30, conversation_name: 'general' })
    await loc('/w/4/c/30')
    await waitKind('conversation')
    // ワークスペースが替わって、フォーカスのあった退出の画面の見出しが消えた。移った会話の名前へ移す（画面設計書 4.3）。
    await waitFor(() => expect(screen.getByRole('heading', { name: '# general' })).toHaveFocus())
    await expectBackReplaces(s, '/w/4')
  })

  it('退出・読み込めない・見つからないワークスペース × 読み込み直し：同じ画面', async () => {
    begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    reloadWith([nowEntry()])
    await waitKind('exit')
    await loc('/w/3/c/7')
  })

  it('退出・読み込めない・見つからないワークスペース × ワークスペースを切り替える：選んだワークスペースの一覧', async () => {
    const s = begin('/w/3/c/7', { prepare: kickedAtStart })
    await waitKind('exit')
    const pick = pickButton()
    expect(pick).not.toBeNull()
    await s.user.click(pick as HTMLElement)
    await s.user.click(await waitFor(() => wsItem(/^デザイン/) ?? Promise.reject(new Error('一覧にデザインがない'))))
    await loc('/w/4')
    await waitKind('list')
  })
})

// =====================================================================
// 表 2：上に重なっているもの × 出来事
// =====================================================================

// ワークスペースの一覧（4.3）を開く。
async function openWsList(s: Scene) {
  await s.user.click(await screen.findByRole('button', { name: /（ワークスペースを切り替える）/ }))
  await waitFor(() => expect(wsItem('ワークスペースを作る')).not.toBeNull())
}

// 「DM を始める」の窓を開く。
async function openDmDialog(s: Scene) {
  await s.user.click(await screen.findByRole('button', { name: 'DM を始める' }))
  return screen.findByRole('dialog', { name: 'DM を始める' })
}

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

describe('4.8 表 2：ワークスペースの一覧（4.3）', () => {
  it('ワークスペースの一覧 × 広げる：閉じる。フォーカスはワークスペースの列の今の印', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openWsList(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(switchButton()).toBeNull()
    await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'ワークスペース' })).getByRole('link', { name: /^開発チーム/ })).toHaveFocus())
  })

  it('ワークスペースの一覧 × 狭める：（PC の幅にはない）PC の幅には、名前のボタンも一覧もない', async () => {
    begin('/w/3/c/7', { narrow: false })
    await screen.findByRole('textbox', { name: 'メッセージ' })
    expect(switchButton()).toBeNull()
  })

  it('ワークスペースの一覧 × ブラウザの「戻る」：画面ごと戻り、閉じる', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await openWsList(s)
    await browserBack()
    await loc('/w/3/c/8')
    await waitKind('conversation')
    expect(wsItem('ワークスペースを作る')).toBeNull()
  })

  it('ワークスペースの一覧 × 退出になった：閉じて退出の画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openWsList(s)
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    expect(wsItem('ワークスペースを作る')).toBeNull()
  })
})

describe('4.8 表 2：「DM を始める」の窓', () => {
  it('「DM を始める」の窓 × 広げる：窓は残す', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await openDmDialog(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('dialog', { name: 'DM を始める' })).toBeInTheDocument()
  })

  it('「DM を始める」の窓 × 広げる：相手を押して返事を待っている途中に広げても、返事が来たら DM へ移る（窓を作り直さない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const dialog = await openDmDialog(s)
    const gate = pending()
    s.mw.w.overrides['POST /api/workspaces/3/dms'] = gate.handler
    await s.user.click(await within(dialog).findByRole('button', { name: /鈴木 次郎/ }))
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('dialog', { name: 'DM を始める' })).toBe(dialog)
    act(() => gate.resolve(json(200, { conversation_id: 20 })))
    await loc('/w/3/c/20')
  })

  it('一覧 × 広げる：一覧の検索の入力に打ちかけた文字は消えない（一覧の列を作り直さない）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    const input = screen.getByLabelText('メッセージを探す')
    await s.user.type(input, '打ちかけ')
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByLabelText('メッセージを探す')).toBe(input)
    expect(input).toHaveValue('打ちかけ')
  })

  it('一覧 × 広げて会話に置き換わった 1 件に、狭めてから「戻る」で着いたら、一覧の画面に戻す（4.6）', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await s.vp.setNarrow(false)
    await loc('/w/3/c/7')
    await s.user.click(await waitFor(() => channelNav()?.querySelector('a[href="/w/3/c/8"]') as HTMLElement))
    await loc('/w/3/c/8')
    await s.vp.setNarrow(true)
    await browserBack()
    await loc('/w/3')
    await waitKind('list')
  })

  it('「DM を始める」の窓 × 狭める：窓は残す・フォーカスも窓の中', async () => {
    const s = begin('/w/3/c/7', { narrow: false })
    const dialog = await openDmDialog(s)
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement))
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    const after = screen.getByRole('dialog', { name: 'DM を始める' })
    expect(after).toBeInTheDocument()
    expect(after).toContainElement(document.activeElement as HTMLElement)
  })

  it('「DM を始める」の窓 × ブラウザの「戻る」：画面ごと戻り、閉じる', async () => {
    const s = begin('/w/3/c/8')
    await waitKind('conversation')
    await pushTo('/w/3')
    await waitKind('list')
    await openDmDialog(s)
    await browserBack()
    await loc('/w/3/c/8')
    expect(screen.queryByRole('dialog', { name: 'DM を始める' })).toBeNull()
  })

  it('「DM を始める」の窓 × 退出になった：閉じて退出の画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    await openDmDialog(s)
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    expect(screen.queryByRole('dialog', { name: 'DM を始める' })).toBeNull()
  })
})

describe('4.8 表 2：削除などの確かめの窓・画像を大きく見る（確かめの窓で代表させる）', () => {
  it('削除などの確かめの窓・画像を大きく見る × 広げる：窓は残す', async () => {
    const s = begin('/w/3/c/8')
    await openDeleteConfirm(s)
    await s.vp.setNarrow(false)
    await waitFor(() => expect(isPc()).toBe(true))
    expect(screen.getByRole('heading', { name: DELETE_HEADING })).toBeInTheDocument()
  })

  it('削除などの確かめの窓・画像を大きく見る × 狭める：窓は残す', async () => {
    const s = begin('/w/3/c/8', { narrow: false })
    await openDeleteConfirm(s)
    await s.vp.setNarrow(true)
    await waitKind('conversation')
    expect(screen.getByRole('heading', { name: DELETE_HEADING })).toBeInTheDocument()
  })

  it('削除などの確かめの窓・画像を大きく見る × ブラウザの「戻る」：画面ごと戻り、閉じる', async () => {
    const s = begin('/w/3/c/7')
    await waitKind('conversation')
    await pushTo('/w/3/c/8')
    await openDeleteConfirm(s)
    await browserBack()
    await loc('/w/3/c/7')
    expect(screen.queryByRole('heading', { name: DELETE_HEADING })).toBeNull()
  })

  it('削除などの確かめの窓・画像を大きく見る × 退出になった：閉じて退出の画面', async () => {
    const s = begin('/w/3/c/8')
    await openDeleteConfirm(s)
    await connect()
    s.mw.kickAndNotify(3)
    await waitKind('exit')
    expect(screen.queryByRole('heading', { name: DELETE_HEADING })).toBeNull()
  })
})

// =====================================================================
// 立場 × 一覧の画面
// =====================================================================

// 一覧の列のチャンネルの見出しの横の「+」（リンクかボタン。文字が「+」のもの）。
function plusNearChannels(): HTMLElement | undefined {
  const nav = channelNav()
  if (nav === null) {
    return undefined
  }
  return [...within(nav).queryAllByRole('link'), ...within(nav).queryAllByRole('button')].find((el) => (el.textContent ?? '').trim() === '+')
}

describe('4.8 立場 × 一覧の画面', () => {
  it('オーナー × 一覧の画面：名前のボタンの横に「設定」、チャンネルの見出しの横に「+」', async () => {
    begin('/w/3', { world: { owner: true } })
    await waitKind('list')
    await waitFor(() => expect(plusNearChannels()).toBeDefined())
    const setting = [...screen.queryAllByRole('link'), ...screen.queryAllByRole('button')].find((el) => /^設定/.test(el.textContent ?? ''))
    expect(setting).toBeDefined()
    expect(switchButton()).not.toBeNull()
  })

  it('メンバー × 一覧の画面：「設定」と「+」は出さない', async () => {
    begin('/w/3', { world: { owner: false } })
    await waitKind('list')
    await screen.findByRole('link', { name: /random/ })
    expect(plusNearChannels()).toBeUndefined()
    expect([...screen.queryAllByRole('link'), ...screen.queryAllByRole('button')].find((el) => /^設定/.test(el.textContent ?? ''))).toBeUndefined()
  })

  it('ログインしていない人 × 一覧の画面：/w/:id を開くとログインの画面へ。ログインのあと、その一覧の画面へ戻る', async () => {
    const s = begin('/w/3', { world: { loggedIn: false } })
    const id = await screen.findByLabelText('ユーザー ID')
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await s.user.type(id, 'taro')
    await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await loc('/w/3')
    await waitKind('list')
  })

  it('やめた・キックされた人 × 一覧の画面：退出の画面', async () => {
    begin('/w/3', { prepare: (mw) => mw.kick(3) })
    await waitKind('exit')
    expect(screen.getByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
  })

  it('形の違う URL を開いた人 × 一覧の画面：/w/:id?thread=… のように会話のない thread は使わず、一覧の画面を出す', async () => {
    begin('/w/3?thread=2')
    await waitKind('list')
    expect(screen.queryByRole('heading', { name: 'スレッド' })).toBeNull()
  })
})

// =====================================================================
// 時間で変わるもの
// =====================================================================

describe('4.8 時間で変わるもの', () => {
  it('時間（一覧を開いたまま、ほかのタブでチャンネルが作られた・消された・ワークスペースをやめた）：その場で一覧が変わる。やめたときは退出の画面', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    // ほかのタブでチャンネルが作られた。
    s.mw.w.channels = [...s.mw.w.channels, { id: 12, kind: 'channel', name: 'newroom', is_private: false, is_general: false, joined: true, member_count: 2 }]
    push({ type: 'channels', workspace_id: 3 })
    expect(await screen.findByRole('link', { name: /newroom/ })).toBeInTheDocument()
    // ほかのタブで消された。
    s.mw.w.channels = s.mw.w.channels.filter((c) => c.id !== 9)
    push({ type: 'channels', workspace_id: 3 })
    await waitFor(() => expect(screen.queryByRole('link', { name: /dev/ })).toBeNull())
    // ほかのタブでワークスペースをやめた。
    s.mw.kickAndNotify(3)
    await waitKind('exit')
  })

  it('時間（ほかのタブで「最後に開いていた会話」が変わったあとに広げた）：変わったあとの会話へ移る', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    // ほかのタブ：同じブラウザ（同じ localStorage・sessionStorage）で、会話 9 を開いた。
    const other = renderMobile('/w/3/c/9', undefined)
    await screen.findByRole('textbox', { name: 'メッセージ' })
    other.unmount()
    await s.vp.setNarrow(false)
    await waitFor(() => expect(routerOf().state.location.pathname).toBe('/w/3/c/9'))
  })

  it('時間（ログインの期限が切れたまま、一覧の画面を使った）：ログインの画面へ。ログインのあと、元の場所へ', async () => {
    const s = begin('/w/3')
    await waitKind('list')
    await connect()
    s.mw.expireLogin()
    // 期限が切れたまま、一覧の画面を使う（ほかのタブの知らせで、一覧を読み直そうとする）。
    push({ type: 'channels', workspace_id: 3 })
    const id = await screen.findByLabelText('ユーザー ID')
    await waitFor(() => expect(currentLocation()).toMatch(/^\/login/))
    await s.user.type(id, 'taro')
    await s.user.type(screen.getByLabelText('パスワード'), 'password1234')
    await s.user.click(screen.getByRole('button', { name: 'ログイン' }))
    await loc('/w/3')
    await waitKind('list')
  })
})

