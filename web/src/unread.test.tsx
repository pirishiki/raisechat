import { act, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, pending, type Handler } from './test/helpers.tsx'
import { freezeWhen } from './test/frozenOpen.ts'
import { UNREAD_RETRY_STEPS_MS } from './unread/context.ts'
import {
  advance,
  channelNav,
  connect,
  dm,
  dmNav,
  goro,
  hanako,
  installWatch,
  jiro,
  makeWorld,
  openApp,
  push,
  railItem,
  railNav,
  removeWatch,
  rokuro,
  saburo,
  settle,
  shiro,
  uc,
  uws,
  watch,
  type World,
} from './test/unreadWorld.tsx'

// 「かたまり 12：未読」の画面のテスト（一覧・ワークスペースの列の印・タブのタイトル・読み直し・キック）。
// 根拠は設計書（features.md の F-41 と 2.1、screen-design.md の S-05、requirements.md の Q-152〜Q-162）と、
// サーバーの返事の形（依頼書）だけ。画面のコードの作りには合わせていない。
// 既読を送る・「ここから未読」の線は、unread.read.test.tsx。
//
// 場面の表（場面 N は、依頼書の番号）と、このファイルのテストの対応。
//   場面 1  一覧            L1 チャンネルの太字・（未読あり）／L2 入っていないパブリックには出ない／
//                            L3 DM の数字と読み上げ（99・100）／L4 相手がいない DM／L5 開いている会話にも出る
//   場面 2  ワークスペースの列の印  R1〜R7（点・DM の数字・99+・合計・点の代わりに数字・出ない場合）
//   場面 3  タブのタイトル  T1〜T6
//   場面 8  読み直しの引き金  E1 知らせごと／E2 hello／E3 窓に戻る・タブが見える／E4 3 つ来ても 2 回／E5 read で太字が消える
//   場面 9  読み直しの失敗  F1 前の印のまま・2 秒・4 秒
//   場面 11 キック          K1

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  installWatch()
})

afterEach(() => {
  removeWatch()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// 未読の読み込みが、1 回以上済むのを待つ。
async function unreadLoaded(w: World, atLeast = 1) {
  await waitFor(() => expect(w.unreadCalls()).toBeGreaterThanOrEqual(atLeast))
  await settle(30)
}

// ======================================================================
// 場面 1：一覧
// ======================================================================

describe('一覧の列（S-05「一覧の列の細かいところ」・F-41「未読の見え方」）', () => {
  it('L1 未読のチャンネルは太字（ws-unread）で、読み上げの名前の終わりが「（未読あり）」。未読のないチャンネルは何も付かない', async () => {
    watch.focus = false // 開いている会話を、既読にしない
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 2))] })
    await openApp()

    const random = await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })
    expect(random).toHaveClass('ws-unread')
    // 太さの差だけでは開いている会話（600）と見分けにくいので、右端に丸も出す（画面で確かめて足した）。
    expect(random.querySelector('.ws-channel-dot')).not.toBeNull()

    const dev = within(channelNav()).getByRole('link', { name: /dev$/ })
    expect(dev).not.toHaveClass('ws-unread')
    expect(dev.textContent).not.toContain('未読')
    expect(dev.querySelector('.ws-channel-dot')).toBeNull()
    expect(w.unreadCalls()).toBeGreaterThan(0)
  })

  it('L2 入っていないパブリックチャンネルには、何も出ない（未読の答えに入らない）', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 2))] })
    await openApp()
    await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })

    const lounge = within(channelNav()).getByRole('link', { name: /lounge$/ })
    expect(lounge).not.toHaveClass('ws-unread')
    expect(lounge.textContent).not.toContain('未読')
    expect(w.unreadCalls()).toBeGreaterThan(0)
  })

  it('L3 DM は未読の数を数字で出す。読み上げは「（未読 〇〇 件）」。99 は「99」、100 は「99+」と「（未読 99 件以上）」', async () => {
    watch.focus = false
    makeWorld({
      dms: [dm(20, jiro), dm(21, saburo), dm(24, shiro), dm(25, rokuro)],
      unread: [uws(3, uc('dm', 20, 3), uc('dm', 21, 100), uc('dm', 25, 99))],
    })
    await openApp()

    const three = await within(dmNav()).findByRole('link', { name: '鈴木 次郎（未読 3 件）' })
    expect(three).toHaveClass('ws-unread')
    expect(three.querySelector('.unread-count')?.textContent).toBe('3')

    const many = within(dmNav()).getByRole('link', { name: '佐藤 三郎（未読 99 件以上）' })
    expect(many).toHaveClass('ws-unread')
    expect(many.querySelector('.unread-count')?.textContent).toBe('99+')

    const ninetyNine = within(dmNav()).getByRole('link', { name: '中村 六郎（未読 99 件）' })
    expect(ninetyNine.querySelector('.unread-count')?.textContent).toBe('99')

    // 未読のない DM は、数字も太字もない。
    const none = within(dmNav()).getByRole('link', { name: '渡辺 四郎' })
    expect(none).not.toHaveClass('ws-unread')
    expect(none.querySelector('.unread-count')).toBeNull()
  })

  it('L4 相手がいない DM の未読：読み上げの名前は「〇〇（ワークスペースにいません・未読 〇〇 件）」。100 以上は「未読 99 件以上」', async () => {
    watch.focus = false
    makeWorld({
      dms: [dm(22, hanako, false), dm(23, goro, false)],
      unread: [uws(3, uc('dm', 22, 4), uc('dm', 23, 100))],
    })
    await openApp()

    const four = await within(dmNav()).findByRole('link', { name: '高橋 花子（ワークスペースにいません・未読 4 件）' })
    expect(four.querySelector('.unread-count')?.textContent).toBe('4')
    expect(four).toHaveClass('ws-unread')

    const many = within(dmNav()).getByRole('link', { name: '伊藤 五郎（ワークスペースにいません・未読 99 件以上）' })
    expect(many.querySelector('.unread-count')?.textContent).toBe('99+')
  })

  it('L5 今開いている会話にも、未読が残っていれば出す（見ていないときは消えない）', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(3, uc('channel', 7, 2))] })
    await openApp('/w/3/c/7')

    const general = await within(channelNav()).findByRole('link', { name: /general（未読あり）$/ })
    expect(general).toHaveClass('ws-unread')
    expect(general).toHaveAttribute('aria-current', 'page')
    // 開いている会話でも、未読の丸で見分けられる。
    expect(general.querySelector('.ws-channel-dot')).not.toBeNull()
  })
})

// ======================================================================
// 場面 2：ワークスペースの列の印
// ======================================================================

describe('ワークスペースの列の印（S-05・F-41「ワークスペースの印」）', () => {
  it('R1 開いていないワークスペースに、チャンネルの未読だけ：右上に点。読み上げの名前は「〇〇（未読あり）」', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('channel', 30, 2))] })
    await openApp()

    const item = await waitFor(() => railItem('デザイン（未読あり）'))
    expect(item.querySelector('.ws-badge-dot')).not.toBeNull()
    expect(item.querySelector('.unread-count')).toBeNull()
  })

  it('R2 DM の未読：点の代わりに数字。読み上げの名前は「〇〇（DM の未読とメンション 〇〇 件）」', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('dm', 31, 7))] })
    await openApp()

    const item = await waitFor(() => railItem('デザイン（DM の未読とメンション 7 件）'))
    expect(item.querySelector('.ws-badge-mark')?.textContent).toBe('7')
    expect(item.querySelector('.ws-badge-dot')).toBeNull()
  })

  it('R3 DM の未読が 100 以上：数字は「99+」、読み上げの名前は「〇〇（DM の未読とメンション 99 件以上）」', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('dm', 31, 100))] })
    await openApp()

    const item = await waitFor(() => railItem('デザイン（DM の未読とメンション 99 件以上）'))
    expect(item.querySelector('.ws-badge-mark')?.textContent).toBe('99+')
  })

  it('R4 同じワークスペースに DM が 2 つ：数字は DM の未読の合計（3 + 4 = 7）。99 は「99」', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('dm', 31, 3), uc('dm', 32, 4))] })
    await openApp()

    const item = await waitFor(() => railItem('デザイン（DM の未読とメンション 7 件）'))
    expect(item.querySelector('.ws-badge-mark')?.textContent).toBe('7')
  })

  it('R5 チャンネルの未読と DM の未読の両方：点の代わりに DM の数字だけを出す（点は重ねない）', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(4, uc('channel', 30, 5), uc('dm', 31, 2))] })
    await openApp()

    const item = await waitFor(() => railItem('デザイン（DM の未読とメンション 2 件）'))
    expect(item.querySelector('.ws-badge-mark')?.textContent).toBe('2')
    expect(item.querySelector('.ws-badge-dot')).toBeNull()
  })

  it('R6 未読がないワークスペースの印には、何も出ない（名前そのまま）', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 1))] })
    await openApp()
    await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })

    const item = railItem('デザイン')
    expect(item.querySelector('.ws-badge-mark')).toBeNull()
    expect(w.unreadCalls()).toBeGreaterThan(0)
  })

  it('R7 開いているワークスペースの印には出さない（一覧の列で分かるため）。そこに未読があっても、名前そのまま', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(3, uc('channel', 8, 2), uc('dm', 20, 5)), uws(4, uc('dm', 31, 1))], dms: [dm(20, jiro)] })
    await openApp()

    // ワークスペース 4 の印には出る（読み込みが済んだ目印）。
    await waitFor(() => railItem('デザイン（DM の未読とメンション 1 件）'))
    // 開いているワークスペース 3 には、未読があっても、点も数字も付かない。
    const item = railItem('開発チーム')
    expect(item.querySelector('.ws-badge-mark')).toBeNull()
    expect(within(railNav()).queryByRole('link', { name: /開発チーム（/ })).not.toBeInTheDocument()
  })
})

// ======================================================================
// 場面 3：タブのタイトル
// ======================================================================

describe('タブのタイトル（S-05・F-41「タブのタイトル」・Q-160）', () => {
  it.each<[string, Parameters<typeof makeWorld>[0], string]>([
    ['T1 全ワークスペースの DM の未読の合計（2 + 1 = 3）', { unread: [uws(3, uc('dm', 20, 2)), uws(4, uc('dm', 31, 1))], dms: [dm(20, jiro)] }, '(3) RaiseChat'],
    ['T2 100 以上は「(99+)」（1 つの DM が 100）', { unread: [uws(3, uc('dm', 20, 100))], dms: [dm(20, jiro)] }, '(99+) RaiseChat'],
    ['T3 100 以上は「(99+)」（ワークスペースをまたいで 60 + 50）', { unread: [uws(3, uc('dm', 20, 60)), uws(4, uc('dm', 31, 50))], dms: [dm(20, jiro)] }, '(99+) RaiseChat'],
    ['T4 99 はそのまま「(99)」', { unread: [uws(3, uc('dm', 20, 99))], dms: [dm(20, jiro)] }, '(99) RaiseChat'],
  ])('%s', async (_name, opts, expected) => {
    watch.focus = false
    makeWorld(opts)
    await openApp()
    await waitFor(() => expect(document.title).toBe(expected))
  })

  it('T5 未読が 0 のときは数字を出さない「RaiseChat」', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [] })
    await openApp()
    await unreadLoaded(w)
    expect(document.title).toBe('RaiseChat')
  })

  it('T6 チャンネルの未読は数えない（チャンネルだけ未読なら「RaiseChat」）', async () => {
    watch.focus = false
    makeWorld({ unread: [uws(3, uc('channel', 8, 10)), uws(4, uc('channel', 30, 4))] })
    await openApp()
    // 太字が出た = 未読を読めた。そのうえで、タイトルに数字は付かない。
    await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })
    await settle(30)
    expect(document.title).toBe('RaiseChat')
  })

  it('T7 未読が読まれて 0 になったら、数字が消えて「RaiseChat」に戻る', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(4, uc('dm', 31, 3))] })
    await openApp()
    await waitFor(() => expect(document.title).toBe('(3) RaiseChat'))

    // ほかの端末で既読にした（read の知らせ）。サーバーの答えは 0 になる。
    w.unread = []
    await connect()
    push({ type: 'read', workspace_id: 4, conversation_id: 31, seq: 5 })
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
  })
})

// ======================================================================
// 場面 8：読み直しの引き金
// ======================================================================

describe('未読の読み直し（F-41「数え方」・Q-155・2.1）', () => {
  // 別のワークスペース（4）の知らせ。開いている会話の中身には関わらず、未読の読み直しだけが起きる。
  const events: [string, Record<string, unknown>][] = [
    ['message', { type: 'message', workspace_id: 4, conversation_id: 30, seq: 3 }],
    ['message_changed', { type: 'message_changed', workspace_id: 4, conversation_id: 30, change: 1 }],
    ['read', { type: 'read', workspace_id: 4, conversation_id: 30, seq: 3 }],
    ['channels', { type: 'channels', workspace_id: 4 }],
    ['members', { type: 'members', workspace_id: 4 }],
    ['resync', { type: 'resync' }],
  ]

  it.each(events)('E1 知らせ %s を受けたら、GET /api/unread をもう 1 回聞く', async (_type, event) => {
    watch.focus = false
    const w = makeWorld()
    await openApp()
    await connect()
    await settle(80)
    const base = w.unreadCalls()

    push(event)
    await waitFor(() => expect(w.unreadCalls()).toBe(base + 1))
    await settle(60)
    expect(w.unreadCalls()).toBe(base + 1)
  })

  it('E2 つながった（hello）ときも読み直す', async () => {
    watch.focus = false
    const w = makeWorld()
    await openApp()
    await unreadLoaded(w)
    const base = w.unreadCalls()

    await connect()
    await waitFor(() => expect(w.unreadCalls()).toBe(base + 1))
  })

  it('E3 窓にフォーカスが戻った・タブが見えるようになったときも読み直す。タブが隠れたときは読み直さない', async () => {
    watch.focus = false
    const w = makeWorld()
    await openApp()
    await unreadLoaded(w)

    // タブが隠れた：読み直さない。
    const base = w.unreadCalls()
    watch.visible = false
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await settle(60)
    expect(w.unreadCalls()).toBe(base)

    // タブが見えるようになった：読み直す。
    watch.visible = true
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(w.unreadCalls()).toBe(base + 1))

    // 窓にフォーカスが戻った：読み直す。
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => expect(w.unreadCalls()).toBe(base + 2))
  })

  it('E4 読み直しの途中に知らせが 3 つ来ても、呼び出しは重ならず、答えのあとにもう 1 回だけ聞く（全部で 2 回）', async () => {
    watch.focus = false
    const w = makeWorld()
    const first = pending()
    let calls = 0
    // 1 回目（最初の読み込み）だけ、返事を止めておく。
    w.unreadHandler = (body, signal) => {
      calls += 1
      return calls === 1 ? first.handler(body, signal) : json(200, { workspaces: [] })
    }
    await openApp()
    await connect()
    await waitFor(() => expect(w.unreadCalls()).toBe(1))

    push({ type: 'message', workspace_id: 4, conversation_id: 30, seq: 1 })
    push({ type: 'message', workspace_id: 4, conversation_id: 30, seq: 2 })
    push({ type: 'channels', workspace_id: 4 })
    await settle(80)
    // 出している間は、重ねて聞かない。
    expect(w.unreadCalls()).toBe(1)

    first.resolve(json(200, { workspaces: [] }))
    await waitFor(() => expect(w.unreadCalls()).toBe(2))
    await settle(100)
    // 答えのあとに聞くのは、1 回だけ（hello・3 つの知らせは、まとめて 1 回）。
    expect(w.unreadCalls()).toBe(2)
  })

  it('E5 ほかのタブで既読にした（read の知らせ）→ 読み直して、太字が消える', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 2))] })
    await openApp()
    const random = await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })
    expect(random).toHaveClass('ws-unread')
    await connect()
    await settle(60)

    w.unread = []
    push({ type: 'read', workspace_id: 3, conversation_id: 8, seq: 5 })
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /random$/ })).not.toHaveClass('ws-unread'))
  })
})

// ======================================================================
// 場面 9：読み直しの失敗
// ======================================================================

describe('未読の読み直しが失敗したとき（F-41「数え方」）', () => {
  const failing500: Handler = () => json(500, { code: 'internal', message: 'x' })
  const networkDown: Handler = () => Promise.reject(new TypeError('Failed to fetch'))

  it.each<[string, Handler]>([
    ['サーバーの中の失敗（500）', failing500],
    ['届かない', networkDown],
  ])('F1 %s → 前の印（太字・数字）はそのまま。2 秒・4 秒と間を空けて聞き直す。直ったら止まる', async (_name, failure) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    watch.focus = false
    const w = makeWorld({ unread: [uws(3, uc('channel', 8, 2), uc('dm', 20, 3))], dms: [dm(20, jiro)] })
    await openApp()
    await connect()
    await within(channelNav()).findByRole('link', { name: /random（未読あり）$/ })
    await settle(30)
    await waitFor(() => expect(document.title).toBe('(3) RaiseChat'))
    const base = w.unreadCalls()

    // ここから、サーバーが失敗し続ける。最初の失敗で製品が 2 秒の待ちを置いた瞬間に印をつける（画面設計書 5・L-73・Q-563）。
    w.unreadHandler = failure
    const clock = await freezeWhen(async () => {
      push({ type: 'message', workspace_id: 4, conversation_id: 30, seq: 1 })
      await waitFor(() => expect(w.unreadCalls()).toBe(base + 1))
    }, { timer: UNREAD_RETRY_STEPS_MS[0], site: 'UnreadProvider.tsx' })

    // 失敗のあいだも、前の印はそのまま。
    expect(within(channelNav()).getByRole('link', { name: /random（未読あり）$/ })).toHaveClass('ws-unread')
    expect(within(dmNav()).getByRole('link', { name: '鈴木 次郎（未読 3 件）' })).toBeInTheDocument()
    expect(document.title).toBe('(3) RaiseChat')

    // 2 秒の 1ms 前は、まだ聞かない。2 秒ちょうどで、もう一度聞く。
    await advance(clock.left(UNREAD_RETRY_STEPS_MS[0]) - 1)
    expect(w.unreadCalls()).toBe(base + 1)
    await advance(1)
    expect(w.unreadCalls()).toBe(base + 2)

    // 続けて失敗すると、次は 4 秒あける。
    await advance(UNREAD_RETRY_STEPS_MS[1] - 1)
    expect(w.unreadCalls()).toBe(base + 2)
    await advance(1)
    expect(w.unreadCalls()).toBe(base + 3)
    clock.resume()
    expect(within(channelNav()).getByRole('link', { name: /random（未読あり）$/ })).toHaveClass('ws-unread')

    // 直ったら、今の中身に替わり、もう聞かない。
    w.unreadHandler = null
    w.unread = []
    await advance(8500)
    await waitFor(() => expect(w.unreadCalls()).toBe(base + 4))
    await waitFor(() => expect(within(channelNav()).getByRole('link', { name: /random$/ })).not.toHaveClass('ws-unread'))
    expect(document.title).toBe('RaiseChat')
    await advance(120_000)
    expect(w.unreadCalls()).toBe(base + 4)
  })
})

// ======================================================================
// 場面 11：キック・やめたあと
// ======================================================================

describe('キックされた・やめたワークスペース（F-41「キック・やめたあと」・Q-161）', () => {
  it('K1 入っているワークスペースの一覧から消えたワークスペースの印は出ない（未読の答えにも入らない）。タイトルの数からも外れる', async () => {
    watch.focus = false
    const w = makeWorld({ unread: [uws(4, uc('dm', 31, 5))] })
    await openApp()
    await waitFor(() => railItem('デザイン（DM の未読とメンション 5 件）'))
    await waitFor(() => expect(document.title).toBe('(5) RaiseChat'))
    await connect()
    await settle(60)

    // ワークスペース 4 からキックされた：一覧からも、未読の答えからも消える。
    w.workspaces = w.workspaces.filter((x) => x.id !== 4)
    w.unread = []
    push({ type: 'members', workspace_id: 4 })

    await waitFor(() => expect(within(railNav()).queryByRole('link', { name: /^デザイン/ })).not.toBeInTheDocument())
    await waitFor(() => expect(document.title).toBe('RaiseChat'))
    expect(railNav().querySelector('.ws-badge-mark')).toBeNull()
    // 残っているワークスペースの印は、そのまま。
    expect(within(railNav()).getByRole('link', { name: '開発チーム' })).toBeInTheDocument()
  })
})
