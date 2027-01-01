import { chooseLeave } from './test/channelMenu.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest'
import { installTabStart, removeTabStartForTest } from './lib/tabStart.ts'
import { ch, connect, push, settle } from './test/editWorld.tsx'
import { browserBack, browserPush, browserReplace, currentLocation, holdHistoryGo, json, renderApp } from './test/helpers.tsx'
import { closeButton, jiroUser, makeThreadWorld, noticeOf, rep, taroUser, tmk, type ThreadWorld, type TMsg } from './test/threadWorld.tsx'

// 会話を移った・スレッドを閉じた・枠の中身がなくなった時に、フォーカスがなくならない（L-170）。
// docs/matrix-focus-move.md の全マス。テストの名前の終わりは、一覧の「行/列」か「行」。

type Width = 'wide' | 'mid' | 'narrow'
function installWidth(width: Width) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: (query === '(max-width: 767px)' && width === 'narrow') || (query === '(max-width: 1099px)' && width !== 'wide'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

// 会話の、読み込みの返事の形。loading は返事が来ないまま。late… は、finish() を呼ぶまで返事を待たせる。
type Conv = 'some' | 'none' | 'notJoined' | 'fail' | 'missing' | 'loading' | 'lateSome' | 'lateNone' | 'lateFail' | 'lateMissing'
const listOf = (c: number) => `GET /api/workspaces/3/conversations/${c}/messages`
let w: ThreadWorld
let user: ReturnType<typeof userEvent.setup>
let release: (() => void) | null = null

function setConv(id: number, kind: Conv, messages: TMsg[]) {
  const late = kind.startsWith('late')
  const end = late ? kind.slice(4).toLowerCase() : kind
  const wait = kind === 'loading' ? new Promise<void>(() => {}) : late ? new Promise<void>((r) => (release = r)) : null
  let first = true
  w.on(listOf(id), async () => {
    // 「見つからない」は、一覧を読み直したあとの聞き直し（L-194）も断る。
    // 待たせるのは最初の読み込みだけ。あとの取り直しは、偽物のサーバーの今の中身で答える。
    if (!first && kind !== 'loading' && end !== 'missing') return end === 'fail' ? json(500, { code: 'internal', message: 'x' }) : undefined
    first = false
    if (wait !== null) await wait
    if (end === 'fail') return json(500, { code: 'internal', message: 'x' })
    if (end === 'missing') return json(404, { code: 'not_found', message: '見つかりません' })
    if (id === w.cid) return undefined
    return json(200, { messages: end === 'some' ? messages : [], has_older: false, has_newer: false, last_change: 0 })
  })
}
async function finish() {
  await act(async () => release?.())
  await settle(80)
}
type Open = { here?: Conv; there?: Conv; width?: Width; path?: string; messages?: TMsg[]; private?: boolean; dm?: boolean }
async function open(o: Open = {}) {
  installWidth(o.width ?? 'wide')
  const empty = o.here !== undefined && !/some/i.test(o.here)
  w = makeThreadWorld({
    messages: o.messages ?? (empty ? [] : [tmk(1), rep(1101, 1), tmk(2)]),
    dms: o.dm === true ? [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }] : undefined,
    channels: [ch(5, 'general', { general: true }), { ...ch(7, 'ここ', { joined: o.here !== 'notJoined' }), is_private: o.private === true }, ch(8, '移る先', { joined: o.there !== 'notJoined' })],
  })
  if (o.here !== undefined) setConv(7, o.here, [])
  if (o.there !== undefined) setConv(8, o.there, [tmk(81), tmk(82)])
  renderApp(o.path ?? '/w/3/c/7')
  await waitFor(() => expect(document.querySelector('.ws-messages')).not.toBeNull())
  await connect()
  await settle()
}

// ---- 見る所 ----
const mainFrame = () => document.querySelector<HTMLElement>('.ws-main .ws-messages') as HTMLElement
const threadFrame = () => document.querySelector<HTMLElement>('.ws-thread .ws-messages') as HTMLElement
const threadInput = () => document.querySelector<HTMLElement>('.ws-thread .composer textarea') as HTMLElement
const mainInput = () => document.querySelector<HTMLElement>('.ws-main .composer textarea') as HTMLElement
const link = (id: number) => document.querySelector<HTMLElement>(`.ws-list a[href="/w/3/c/${id}"]`) as HTMLElement
// 今フォーカスのある所。tabindex のない枠は、本物のブラウザーではフォーカスを置けない（jsdom は落とさない）ので「どこにもない」と読む。
function where(): string {
  const el = document.activeElement as HTMLElement | null
  if (el === null || el === document.body || el.closest('[hidden]') !== null) return 'どこにもない'
  const column = el.closest('.ws-thread') !== null ? 'スレッドの' : ''
  if (el.matches('.ws-messages')) return el.hasAttribute('tabindex') ? `${column}枠` : 'どこにもない'
  if (el.matches('.composer textarea')) return `${column}入力欄`
  // 会話の名前は、今いる会話の名前の見出しだけ。スレッドは、列の見出しだけ。
  const names: Record<string, string> = { 7: 'ここ', 8: '移る先', 20: '鈴木 次郎' }
  const here = names[/\/c\/(\d+)/.exec(currentLocation())?.[1] ?? ''] ?? '（会話でない）'
  if (el.matches('.ws-main h2, .ws-main h1') && (el.textContent ?? '').includes(here)) return '会話の名前'
  if (el.matches('.ws-thread h2') && el.textContent === 'スレッド') return 'スレッドの見出し'
  if (el.matches('.ws-list a')) return `一覧の行 ${el.getAttribute('href') ?? ''}`
  if (el.matches('section.ws-main')) return '会話の列'
  if (el.closest('[data-notice]') !== null) return '知らせの文'
  if (el.closest('[data-msg-id]') !== null) return `${column}メッセージの行`
  return `${column}${el.tagName}「${(el.textContent ?? '').slice(0, 20)}」`
}
// 不変条件 I3：読むものがない枠は、Tab で止まらず、名前も付かない。読むものがあれば、止まり、名前が付く。
function checkFrames() {
  for (const f of document.querySelectorAll<HTMLElement>('.ws-messages')) {
    const readable = f.querySelector('[data-msg-id], .msg-pending, .msg-thread-parent .msg-body') !== null
    expect(f.getAttribute('tabindex'), '枠の tabindex').toBe(readable ? '0' : '-1')
    expect(f.getAttribute('role'), '枠の役割').toBe(readable ? 'region' : null)
  }
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  user = userEvent.setup()
})
afterEach(() => {
  release = null
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

// ---- 表 1：スレッドが開いている時に、ほかの会話へ移る × 移った先の会話 ----
describe('表 1', () => {
  const cols: [string, Conv][] = [['S1', 'some'], ['S2', 'none'], ['S3', 'notJoined'], ['S4', 'fail'], ['S5', 'missing'], ['S6', 'loading'], ['S7', 'lateSome'], ['S8', 'lateNone']]
  // 先に移る先（8）を開いておき、7 のスレッドへ来てから「戻る」。
  async function viaBack(there: Conv, focus: () => HTMLElement, width: Width = 'wide') {
    await open({ there, width })
    await browserPush('/w/3/c/8')
    if (there.startsWith('late')) await finish()
    await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(threadInput()).not.toBeNull())
    await settle()
    // 戻った時の読み込みも、同じ形で答えさせる。
    setConv(8, there, [tmk(81), tmk(82)])
    act(() => focus().focus())
    await browserBack()
  }
  const rows: [string, string, string, (there: Conv) => Promise<void>][] = [
    ['E1', '返信の入力欄から「戻る」', '会話の名前', (t) => viaBack(t, threadInput)],
    ['E2', 'スレッドの枠から「戻る」', '会話の名前', (t) => viaBack(t, threadFrame)],
    ['E3', '会話の入力欄から（スレッドは開いたまま）「戻る」', '会話の名前', (t) => viaBack(t, mainInput)],
    ['E4', '中くらいの幅で、返信の入力欄から「戻る」', '会話の名前', (t) => viaBack(t, threadInput, 'mid')],
    ['E5', 'スマホの幅で、返信の入力欄から「戻る」', '会話の名前', (t) => viaBack(t, threadInput, 'narrow')],
    ['E6', '返信の入力欄にいる時に、通知から移る', '会話の名前', async (there) => {
      await open({ there, path: '/w/3/c/7?thread=1' })
      act(() => threadInput().focus())
      await browserPush('/w/3/c/8')
    }],
    ['E7', '一覧の行を押して移る', '一覧の行 /w/3/c/8', async (there) => {
      await open({ there, path: '/w/3/c/7?thread=1' })
      act(() => threadInput().focus())
      await user.click(link(8))
    }],
    ['E8', '「閉じる」を押し、戻り終わる前に通知から移る', '会話の名前', async (there) => {
      await open({ there })
      await user.click(document.querySelector('.ws-main [data-msg-id="1"] [data-action="replies"]') as Element)
      await waitFor(() => expect(threadInput()).not.toBeNull())
      await settle()
      holdHistoryGo()
      await user.click(closeButton())
      await browserPush('/w/3/c/8')
    }],
  ]
  for (const [e, what, to, run] of rows)
    for (const [s, there] of cols)
      it(`${what} /${e}/${s}`, async () => {
        await run(there)
        await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
        await settle(80)
        // 返事の前と後の両方で、同じ所にいる。
        expect(where(), '返事の前').toBe(to)
        if (there.startsWith('late')) await finish()
        expect(where()).toBe(to)
        checkFrames()
      }, 15000)
})

// ---- 表 2：同じ会話のまま、スレッドを閉じる × その会話 ----
describe('表 2', () => {
  // 押した「スレッドで返信」はない（リンクから開いた）。スレッドの親はないので、列には「見つかりません」が出る。
  const cols: [string, Conv, string][] = [
    ['T1', 'some', '枠'], ['T2', 'none', '入力欄'], ['T3', 'notJoined', '会話の名前'], ['T4', 'fail', '入力欄'], ['T5', 'missing', '会話の名前'],
    ['T6', 'loading', '入力欄'], ['T7', 'lateSome', '入力欄'], ['T8', 'lateNone', '入力欄'],
  ]
  const rows: [string, string, () => Promise<void>][] = [
    ['F1', '「閉じる」', async () => user.click(closeButton())],
    ['F2', 'Esc', async () => {
      act(() => (document.querySelector('.ws-thread h2') as HTMLElement).focus())
      await user.keyboard('{Escape}')
    }],
    ['F3', 'アプリが場所を整えて閉じる', async () => {
      act(() => (document.querySelector('.ws-thread h2') as HTMLElement).focus())
      await browserReplace('/w/3/c/7')
    }],
  ]
  for (const [f, what, run] of rows)
    for (const [t, here, to] of cols)
      it(`${what}で閉じる /${f}/${t}`, async () => {
        await open({ here, path: '/w/3/c/7?thread=999' })
        await run()
        await settle(80)
        await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
        expect(where(), '返事の前').toBe(to)
        if (here.startsWith('late')) await finish()
        expect(where()).toBe(to)
        checkFrames()
      }, 15000)
})

// ---- 表 3：枠にフォーカスがある時に、中身が変わる ----
describe('表 3', () => {
  const at = async (o: Open, frame = mainFrame) => {
    await open(o)
    act(() => frame().focus())
    if (o.here?.startsWith('late')) await finish()
  }
  const cases: [string, string, string, () => Promise<void>][] = [
    ['G1', '最後の 1 件を、ほかの人が消す', '枠', async () => {
      await at({ messages: [tmk(1, { user: jiroUser })] })
      w.deleteExt(1)
      push(noticeOf(w))
    }],
    ['G2', '読み込み中 → 0 件', '枠', () => at({ here: 'lateNone' })],
    ['G3', '読み込み中 → 読めない', '枠', () => at({ here: 'lateFail' })],
    ['G4', '読み込み中 → 見つからない', '枠', () => at({ here: 'lateMissing' })],
    ['G5', '読み込み中 → メッセージあり', '枠', () => at({ here: 'lateSome' })],
    ['G6', 'スレッドの枠：親も返信も消える', 'スレッドの枠', async () => {
      await at({ path: '/w/3/c/7?thread=1' }, threadFrame)
      w.deleteExt(1101)
      w.deleteExt(1)
      push(noticeOf(w))
    }],
    ['G7', '0 件の枠から、通知でほかの会話へ移る', '会話の名前', async () => {
      await at({ here: 'none', there: 'none' })
      await browserPush('/w/3/c/8')
    }],
    ['G8', '0 件の枠にいる時に、新しいメッセージが届く', '枠', async () => {
      await at({ here: 'none' })
      w.msgs.push(tmk(1, { user: jiroUser }))
      push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 1, message: tmk(1, { user: jiroUser }) })
    }],
    ['G9', '枠にいる時に、チャンネルを消される', '知らせの文', async () => {
      await at({})
      w.removeChannel(7)
      push({ type: 'channels', workspace_id: 3 })
    }],
  ]
  for (const [g, what, to, run] of cases)
    it(`${what} /${g}`, async () => {
      await run()
      await settle(200)
      expect(where()).toBe(to)
      if (g !== 'G9') checkFrames()
    }, 15000)
})

// ---- 表 4：確かめの窓が、同じ会話のまま画面ごと移って閉じる ----
describe('表 4', () => {
  const cases: [string, string, Conv, string][] = [
    ['H1', 'メッセージあり', 'some', '枠'], ['H2', '0 件', 'none', '入力欄'], ['H3', '読めない', 'fail', '入力欄'], ['H4', '読み込み中 → 0 件', 'lateNone', '入力欄'],
  ]
  for (const [h, what, here, to] of cases)
    it(`「チャンネルから抜ける」の確かめ：${what} /${h}`, async () => {
      await open({ here, private: true })
      await chooseLeave(user)
      expect(screen.getByRole('button', { name: 'やめる' })).toBeInTheDocument()
      await browserPush('/w/3/c/7')
      await settle(80)
      expect(screen.queryByRole('button', { name: 'やめる' })).toBeNull()
      expect(where(), '返事の前').toBe(to)
      if (here.startsWith('late')) await finish()
      expect(where()).toBe(to)
      checkFrames()
    }, 15000)
})

// ---- 表 5：移った先が、ふつうの会話ではない・何も選んでいない ----
describe('表 5', () => {
  const from = async (width: Width, first: string) => {
    await open({ there: 'none', width, path: first })
    if (first !== '/w/3/c/7?thread=1') await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(threadInput()).not.toBeNull())
    await settle()
    act(() => threadInput().focus())
  }
  const cases: [string, string, string, () => Promise<void>][] = [
    ['K1', '広い幅で、移った先でもスレッドが開いている', 'スレッドの見出し', async () => { await from('wide', '/w/3/c/7?thread=1'); await browserPush('/w/3/c/8?thread=999') }],
    ['K2', '中くらいの幅で、移った先でもスレッドが開いている', 'スレッドの見出し', async () => { await from('mid', '/w/3/c/7?thread=1'); await browserPush('/w/3/c/8?thread=999') }],
    ['K3', 'スマホの幅で、一覧の画面へ移る', '一覧の行 /w/3/c/7', async () => { await from('narrow', '/w/3/c/7?thread=1'); await browserPush('/w/3') }],
    ['K4', '余白を押して、何も選んでいない時に「戻る」', '会話の名前', async () => {
      await from('wide', '/w/3/c/7')
      await browserPush('/w/3/c/8')
      await browserPush('/w/3/c/7?thread=1')
      await waitFor(() => expect(threadInput()).not.toBeNull())
      act(() => threadInput().focus())
      act(() => (document.activeElement as HTMLElement).blur())
      await browserBack()
    }],
    ['K5', '一覧の行にいて余白を押し、何も選んでいない時に「戻る」（消えたものがないので動かさない）', 'どこにもない', async () => {
      await from('wide', '/w/3/c/7')
      await browserPush('/w/3/c/8')
      await browserPush('/w/3/c/7?thread=1')
      await waitFor(() => expect(threadInput()).not.toBeNull())
      act(() => link(7).focus())
      act(() => (document.activeElement as HTMLElement).blur())
      await browserBack()
    }],
  ]
  for (const [k, what, to, run] of cases)
    it(`${what} /${k}`, async () => {
      await run()
      await settle(200)
      expect(where()).toBe(to)
      checkFrames()
    }, 15000)
})

// ---- 表 7：親だけのスレッド・薄いメッセージ・ほかの行き先 ----
describe('表 7', () => {
  const inThread = async (o: Open = {}) => {
    await open({ path: '/w/3/c/7?thread=1', ...o })
    await waitFor(() => expect(threadInput()).not.toBeNull())
    act(() => threadInput().focus())
  }
  const cases: [string, string, string, () => Promise<void>][] = [
    ['P1', '返信が 0 件のスレッドの枠は、親の文があるので Tab で止まる', 'スレッドの枠', async () => {
      await open({ path: '/w/3/c/7?thread=2' })
      await waitFor(() => expect(threadInput()).not.toBeNull())
      expect(threadFrame().getAttribute('tabindex')).toBe('0')
      act(() => threadFrame().focus())
    }],
    ['P2', 'スレッドの枠にいる時に、返信だけ消えて親が残る', 'スレッドの枠', async () => {
      await inThread()
      act(() => threadFrame().focus())
      w.deleteExt(1101)
      push(noticeOf(w))
      await settle(200)
      expect(threadFrame().getAttribute('tabindex')).toBe('0')
    }],
    ['P3', '送れなかった薄いメッセージだけの枠にいて、「取り消す」を押す', '入力欄', async () => {
      await open({ here: 'none' })
      w.on('POST /api/workspaces/3/conversations/7/messages', () => json(500, { code: 'internal', message: 'x' }))
      await user.type(mainInput(), '薄い文{Enter}')
      await screen.findByRole('button', { name: '取り消す' })
      expect(mainFrame().getAttribute('tabindex')).toBe('0')
      act(() => mainFrame().focus())
      expect(where()).toBe('枠')
      await user.click(screen.getByRole('button', { name: '取り消す' }))
    }],
    ['P4', '薄いメッセージだけの枠にいて、送れて本物に替わる', '枠', async () => {
      await open({ here: 'none' })
      let go: () => void = () => {}
      const wait = new Promise<void>((r) => (go = r))
      w.on('POST /api/workspaces/3/conversations/7/messages', async () => { await wait; return undefined })
      await user.type(mainInput(), '薄い文{Enter}')
      await waitFor(() => expect(document.querySelector('.msg-pending')).not.toBeNull())
      act(() => mainFrame().focus())
      await act(async () => go())
      await waitFor(() => expect(document.querySelector('.msg-pending')).toBeNull())
    }],
    ['P10', '自分が、最後の 1 件の返信を消す', 'スレッドの枠', async () => {
      await open({ path: '/w/3/c/7?thread=1', messages: [tmk(1), rep(1101, 1, { user: taroUser }), tmk(2)] })
      await waitFor(() => expect(threadInput()).not.toBeNull())
      await user.click(threadFrame().querySelector('[data-msg-id="1101"] [data-action="delete"]') as Element)
      const dialog = await screen.findByRole('alertdialog')
      await new Promise((r) => setTimeout(r, 600)) // 開いてから 0.5 秒は、押しても受けない（U-05）
      await user.click(within(dialog).getByRole('button', { name: '削除する' }))
      await waitFor(() => expect(threadFrame().querySelector('[data-msg-id="1101"]')).toBeNull())
    }],
    ['P11', '最後の 1 件の返信の行にいる時に、ほかの人がその返信を消す', 'スレッドの枠', async () => {
      await inThread()
      act(() => (threadFrame().querySelector('[data-msg-id="1101"]') as HTMLElement).focus())
      expect(where()).toBe('スレッドのメッセージの行')
      w.deleteExt(1101)
      push(noticeOf(w))
    }],
    ['P5', '0 件の DM へ移る', '会話の名前', async () => { await inThread({ dm: true }); await browserPush('/w/3/c/20') }],
    ['P6', '検索の画面へ移る', '会話の列', async () => { await inThread(); await browserPush('/w/3/search') }],
    ['P7', 'スレッドを開いたまま、そのチャンネルが消される', '知らせの文', async () => {
      await inThread()
      w.removeChannel(7)
      push({ type: 'channels', workspace_id: 3 })
    }],
    ['P8', 'メッセージの場所つき（at）の会話へ移る', 'メッセージの行', async () => { await inThread({ there: 'some' }); await browserPush('/w/3/c/8?at=81') }],
    ['P9', '見つからないチャンネルへ移る（ページごと「見つかりません」に替わる）', 'どこにもない', async () => {
      await inThread()
      await browserPush('/w/3/c/999')
      await waitFor(() => expect(document.querySelector('[data-page]')).not.toBeNull())
    }],
  ]
  for (const [p, what, to, run] of cases)
    it(`${what} /${p}`, async () => {
      await run()
      await settle(200)
      expect(where()).toBe(to)
      checkFrames()
    }, 15000)
})

// ---- 表 8：文を押したあとの Tab（L-171） ----
// 先頭へ飛ぶのは Firefox だけで、jsdom では測れない。ここでは、Tab の直前に選択を外すか・残すかを見る
// （どこへ進むかは 3 つのブラウザーで測った。docs/matrix-focus-move.md の表 6）。
describe('表 8', () => {
  beforeEach(() => installTabStart())
  afterEach(() => removeTabStartForTest())
  // 文を押した（focus はフォーカスを受けるもの、text は選択の位置が残る所）。chars は選んだ文字の数（0 は押しただけ）。
  const pressText = (focus: HTMLElement, text: Element, chars = 0, end: Element = text) =>
    act(() => {
      focus.focus()
      const range = document.createRange()
      range.setStart(text, 0)
      range.setEnd(end, chars === 0 ? 0 : end.childNodes.length)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(range)
    })
  // user-event の tab() は、移ったあとに自分で選択を作り直すので使わない。キーが押された瞬間だけを起こす。
  const key = (name: string, init: object = {}) => fireEvent.keyDown(document.activeElement as Element, { key: name, ...init })
  const left = () => (getSelection()?.rangeCount ?? 0) > 0
  const heading = () => document.querySelector<HTMLElement>('.ws-main h2') as HTMLElement
  // 中に押せるものがある入れ物（窓・人の一覧と同じ形）。at の文を押し（to があれば、そこまでなぞり）、Tab を押して、選択が残るかを見る。
  const inBox = async (html: string, at: string, init: object = {}, to = at, stop = -1) => {
    const box = document.createElement('div')
    box.tabIndex = stop
    box.innerHTML = html
    document.body.append(box)
    onTestFinished(() => box.remove())
    pressText(box, box.querySelector(at) as Element, to === at ? 0 : 1, box.querySelector(to) as Element)
    key('Tab', init)
  }
  const people = '<p id="p0">文0</p><button>1</button><p id="p1">文1</p><button>2</button><p id="p2">文2</p>'
  const cases: [string, string, boolean, () => Promise<void>][] = [
    ['N1', '会話の名前を押して Tab：外す', false, async () => { await open(); pressText(heading(), heading()); key('Tab') }],
    ['N2', 'Shift+Tab：外す', false, async () => { await open(); pressText(heading(), heading()); key('Tab', { shiftKey: true }) }],
    ['N3', '0 件の枠の文を押して Tab：外す', false, async () => { await open({ here: 'none' }); pressText(mainFrame(), mainFrame().querySelector('p') as Element); key('Tab') }],
    ['N4', 'スレッドの親の文を押して Tab：外す', false, async () => {
      await open({ path: '/w/3/c/7?thread=2' })
      await waitFor(() => expect(document.querySelector('.msg-thread-parent')).not.toBeNull())
      const parent = document.querySelector<HTMLElement>('.msg-thread-parent') as HTMLElement
      pressText(parent, parent.querySelector('.msg-body') as Element)
      key('Tab')
    }],
    ['N5', '文字を選んで Tab：外す', false, async () => { await open(); pressText(heading(), heading(), 1); key('Tab') }],
    ['N6', '文字を選んで Ctrl+Tab（ブラウザーのタブの切り替え）：残す', true, async () => {
      await open()
      pressText(heading(), heading(), 1)
      key('Tab', { ctrlKey: true })
    }],
    ['N7', '一覧の見出しにフォーカスがあり、選んだ文字は会話の名前：残す', true, async () => { await open(); pressText(document.querySelector<HTMLElement>('.ws-list nav h2') as HTMLElement, heading(), 1); key('Tab') }],
    ['N8', 'Tab で止まる物（tabindex が 0）にフォーカスがあり、中に進む先がない：残す', true, () => inBox('<p>文</p>', 'p', {}, 'p', 0)],
    ['N9', 'ほかのキー（下の矢印）：残す', true, async () => { await open(); pressText(heading(), heading(), 1); key('ArrowDown') }],
    ['N11', '会話の名前から、下の文までなぞって選んで Tab：外す', false, async () => { await open(); pressText(heading(), heading(), 1, mainFrame()); key('Tab') }],
    ['N12', '会話の名前から、上の一覧の見出しまで逆向きになぞって選ぶ：残す', true, async () => { await open(); pressText(heading(), document.querySelector('.ws-list nav h2') as Element, 1, heading()); key('Tab') }],
    ['N13', '文字を選んで Alt+Tab（アプリの切り替え）：残す', true, async () => { await open(); pressText(heading(), heading(), 1); key('Tab', { altKey: true }) }],
    ['N14', '文字を選んで Command+Tab（Mac のアプリの切り替え）：残す', true, async () => { await open(); pressText(heading(), heading(), 1); key('Tab', { metaKey: true }) }],
    ['N15', '人の一覧の途中の文を押して Tab：残す（すぐ次のボタンへ進む）', true, () => inBox(people, '#p1')],
    ['N16', '人の一覧の途中の文を押して Shift+Tab：残す（すぐ前のボタンへ戻る）', true, () => inBox(people, '#p1', { shiftKey: true })],
    ['N17', '最後の文を押して Tab：外す', false, () => inBox(people, '#p2')],
    ['N18', '最初の文を押して Shift+Tab：外す', false, () => inBox(people, '#p0', { shiftKey: true })],
    ['N19', '後ろのボタンが押せない（disabled）時に Tab：外す', false, () => inBox('<p>文</p><button disabled>1</button>', 'p')],
    ['N21', '途中の文から最後の文までなぞって Tab：残す（始まりのすぐ次のボタンへ進む）', true, () => inBox(people, '#p1', {}, '#p2')],
    ['N20', '後ろのボタンが隠れている時に Tab：外す', false, async () => {
      // jsdom に checkVisibility はないので、隠れている物だけ false を返す代わりを置く。
      const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'checkVisibility')
      Object.defineProperty(HTMLElement.prototype, 'checkVisibility', { configurable: true, value(this: HTMLElement) { return this.closest('[hidden]') === null } })
      onTestFinished(() => {
        if (own) Object.defineProperty(HTMLElement.prototype, 'checkVisibility', own)
        else Reflect.deleteProperty(HTMLElement.prototype, 'checkVisibility')
      })
      await inBox('<p>文</p><button hidden>1</button>', 'p')
    }],
  ]
  for (const [n, what, stays, run] of cases)
    it(`${what} /${n}`, async () => {
      await run()
      expect(left()).toBe(stays)
    }, 15000)
  it('アプリの入口で、このしくみを入れている /N10', () => {
    expect(readFileSync(resolve(import.meta.dirname, 'main.tsx'), 'utf8')).toMatch(/^installTabStart\(\)$/m)
  })
})

// ---- 段 5：順番を混ぜて、毎回 I1（フォーカスがなくならない）と I3（枠の形）を確かめる ----
describe('順番を混ぜる', () => {
  for (let seed = 1; seed <= 12; seed++)
    it(`混ぜる ${seed} /M${seed}`, async () => {
      let x = seed * 7919
      const pick = (n: number) => ((x = (x * 48271) % 2147483647), x % n)
      await open({ there: 'none', dm: true, width: (['wide', 'mid', 'narrow'] as const)[seed % 3] })
      act(() => link(7)?.focus())
      if (seed % 3 === 2) act(() => mainInput().focus())
      const log: string[] = []
      let id = 10
      const steps: [string, () => Promise<void> | void][] = [
        ['7 へ', () => browserPush('/w/3/c/7')],
        ['7 のスレッドへ', () => browserPush('/w/3/c/7?thread=1')],
        ['8 へ', () => browserPush('/w/3/c/8')],
        ['8 のないスレッドへ', () => browserPush('/w/3/c/8?thread=999')],
        ['7 の親だけのスレッドへ', () => browserPush('/w/3/c/7?thread=2')],
        ['DM へ', () => browserPush('/w/3/c/20')],
        ['検索へ', () => browserPush('/w/3/search')],
        ['返信が消える', () => { if (w.find(1101)?.deleted === false) w.deleteExt(1101); push(noticeOf(w)) }],
        ['戻る', () => browserBack()],
        ['閉じる', async () => { const b = document.querySelector<HTMLElement>('.ws-thread-header button'); if (b !== null) await user.click(b) }],
        ['枠を押す', () => act(() => { if (mainFrame()?.closest('[hidden]') === null) mainFrame().focus() })],
        ['スレッドの枠を押す', () => act(() => threadFrame()?.focus())],
        ['入力欄へ', () => act(() => { if (mainInput()?.closest('[hidden]') === null) mainInput().focus() })],
        ['全部消える', () => { for (const m of w.msgs) if (!m.deleted) w.deleteExt(m.id); push(noticeOf(w)) }],
        ['1 件届く', () => {
          const m = tmk(++id, { user: jiroUser })
          w.msgs.push(m)
          push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: id, message: m })
        }],
      ]
      for (let i = 0; i < 25; i++) {
        const [name, run] = steps[pick(steps.length)] as (typeof steps)[number]
        log.push(name)
        await run()
        // 半分は、返事を待たずに次へ（重なり）。
        if (pick(2) === 0) { await settle(60); checkFrames() }
        expect(where(), log.join(' → ')).not.toBe('どこにもない')
      }
    }, 30000)
})
