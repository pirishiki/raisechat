import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCovered } from './lib/cover.ts'
import { installEnterRepeatGuard, removeEnterRepeatGuardForTest } from './lib/enterRepeat.ts'
import { ch, connect, push, settle, type Ch } from './test/editWorld.tsx'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import { passTime, pressOn, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { browserBack, browserPush, browserReplace, json, renderApp, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { closeButton, jiroUser, mainItems, mainRowWith, makeThreadWorld, noticeOf, rep, replyRowWith, taroUser, threadColumn, tmk, type ThreadWorld, type TMsg } from './test/threadWorld.tsx'

// 行の「…」のメニュー（画面設計書 4.10）。docs/matrix-row-menu.md の全マス。テストの名前の終わりは、一覧の「行/列」か「行」。

// ---- 画面の形（matchMedia の差しかえ） ----
type Device = { narrow?: boolean; alone?: boolean; coarse?: boolean; noHover?: boolean }
let device: Device = {}
const lists: { query: string; fns: Set<() => void> }[] = []
const matches = (query: string) =>
  query.split(',').some((part) => {
    const q = part.trim()
    return (
      (q === '(max-width: 767px)' && device.narrow === true) ||
      (q === '(max-width: 1099px)' && (device.narrow === true || device.alone === true)) ||
      (q === '(any-pointer: coarse)' && device.coarse === true) ||
      (q === '(hover: none)' && device.noHover === true) ||
      (q === '(hover: hover)' && device.noHover !== true)
    )
  })
function installDevice(d: Device) {
  device = d
  lists.length = 0
  vi.stubGlobal('matchMedia', (query: string) => {
    const fns = new Set<() => void>()
    lists.push({ query, fns })
    return {
      get matches() {
        return matches(query)
      },
      media: query,
      addEventListener: (_: string, fn: () => void) => fns.add(fn),
      removeEventListener: (_: string, fn: () => void) => fns.delete(fn),
    }
  })
}
async function setDevice(d: Device) {
  device = d
  await act(async () => {
    for (const l of lists) for (const fn of [...l.fns]) fn()
  })
}

// ---- 世界 ----
const R = (emoji: string, ...users: { id: number; display_name: string }[]) => ({ emoji, count: users.length, mine: users.some((u) => u.id === taroUser.id), users })
const withR = (m: TMsg, ...reactions: ReturnType<typeof R>[]) => Object.assign({}, m, { reactions }) as TMsg
const saburo = { id: 9, display_name: '高橋 三郎' }
const base = () => [
  withR(tmk(1), R('👍', jiroUser)),
  rep(1101, 1),
  withR(rep(1102, 1), R('👍', jiroUser)),
  withR(tmk(2), R('👍', jiroUser)),
  tmk(3, { user: jiroUser }),
]
// 開いてから 0.5 秒は、続けて押した 2 回目とみなして閉じない（U-05 ②）。時計だけ進める。
let clock = 0
const pass = () => { clock += 600 }
let user: ReturnType<typeof userEvent.setup>
let writeText: ReturnType<typeof vi.fn>
let w: ThreadWorld
const reactCalls: string[] = []

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  reactCalls.length = 0
  clock = 0
  const real = Date.now.bind(Date)
  vi.spyOn(Date, 'now').mockImplementation(() => real() + clock)
  user = userEvent.setup()
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
})
afterEach(() => {
  unwatchPresses()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'clipboard')
  localStorage.clear()
  sessionStorage.clear()
})

type Open = { reply?: number; messages?: TMsg[]; path?: string; device?: Device; isOwner?: boolean; channels?: Ch[]; dms?: NonNullable<Parameters<typeof makeThreadWorld>[0]>['dms'] }
async function open(o: Open = {}) {
  installDevice(o.device ?? { coarse: true })
  w = makeThreadWorld({ messages: o.messages ?? base(), isOwner: o.isOwner, channels: o.channels, dms: o.dms })
  for (const m of w.msgs as (TMsg & { reactions?: unknown[] })[]) m.reactions ??= []
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const hit = /\/messages\/(\d+)\/reactions\/(add|remove)$/.exec(String(input))
    if (hit === null) return inner(input, init)
    reactCalls.push(`${hit[2]} ${hit[1]}`)
    const m = w.find(Number(hit[1])) as TMsg
    return json(200, { message: { ...m, reply_count: 0, last_reply_at: null }, changed: true })
  })
  renderApp(o.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  if (o.path?.includes('thread=1') === true) await waitFor(() => expect(replyRowWith(`返信${o.reply ?? 1101}`)).toBeTruthy())
  await connect()
  await settle()
}

// ---- 見る所・触る所 ----
const menu = () => document.querySelector<HTMLElement>('.row-menu')
const who = () => document.querySelector<HTMLElement>('.reactors')
const items = () => [...document.querySelectorAll('.row-menu-item:not([data-disabled])')].map((e) => e.textContent)
const dotsIn = (root: Element) => root.querySelector<HTMLElement>('.row-dots') as HTMLElement
const item = (name: string) => [...document.querySelectorAll<HTMLElement>('.row-menu-item')].find((e) => e.textContent === name) as HTMLElement
const parentRow = () => threadColumn().querySelector('.msg-thread-parent') as HTMLElement
// フォーカスが今いる所（K10 の順の、どこか）。
const where = () => {
  const el = document.activeElement as HTMLElement
  const column = el.closest('.ws-thread') !== null ? 'スレッドの' : '会話の'
  if (el.matches('.ws-messages')) return column + '枠'
  if (el.matches('.msg-thread-parent')) return '親の行'
  if (el.matches('.row-dots')) return '「…」'
  if (el.matches('[data-msg-id]')) return column + '行'
  if (el.closest('.row-menu') !== null) return 'メニュー'
  if (el.closest('.reactors') !== null) return '窓'
  return el.matches('h2') ? column + '見出し' : el.tagName
}
const focusLost = () => document.activeElement === null || document.activeElement === document.body
async function choose(name: string) {
  await user.click(item(name))
  await settle()
}
async function change(fn: () => void) {
  fn()
  push(noticeOf(w))
  await settle(150)
}
function setReactions(id: number, ...reactions: ReturnType<typeof R>[]) {
  const m = w.find(id) as TMsg & { reactions: unknown[] }
  m.reactions = reactions
  w.lastChange += 1
  m.change_seq = w.lastChange
}

// ---- 表 1：状態 × 出来事 ----
type State = 'S0' | 'S1' | 'S2' | 'S3' | 'S4'
const target: Record<State, () => Element> = {
  S0: () => mainRowWith('本文2'),
  S1: () => mainRowWith('本文2'),
  S2: () => replyRowWith('返信1102'),
  S3: () => parentRow(),
  S4: () => mainRowWith('本文2'),
}
const idOf: Record<State, number> = { S0: 2, S1: 2, S2: 1102, S3: 1, S4: 2 }
async function enter(s: State, o: Open = {}) {
  const column = s === 'S2' || s === 'S3'
  await open({ ...o, path: o.path ?? (column ? '/w/3/c/7?thread=1' : '/w/3/c/7') })
  if (s === 'S0') return
  await user.click(dotsIn(target[s]()))
  await settle()
  expect(menu()).not.toBeNull()
  pass()
  if (s === 'S4') {
    await choose('リアクションした人')
    expect(who()).not.toBeNull()
  }
}
const closed = () => {
  expect(menu()).toBeNull()
  expect(who()).toBeNull()
  expect(isCovered()).toBe(false)
}
const stillOpen = (s: State) => {
  expect(menu() !== null).toBe(s === 'S1' || s === 'S2' || s === 'S3')
  expect(who() !== null).toBe(s === 'S4')
}
const onDots = (s: State) => expect(document.activeElement).toBe(dotsIn(target[s]()))

const target18 = (s: State) => [...document.querySelectorAll(`[data-msg-id="${idOf[s]}"]`)].at(s === 'S3' ? -1 : 0)
type Cell = (s: State) => Promise<void>
const ALL: State[] = ['S0', 'S1', 'S2', 'S3', 'S4']
const table: [string, string, State[], Cell][] = [
  ['E1', '外を押すと閉じるだけ。フォーカスは「…」へ', ALL, async (s) => {
    await enter(s)
    if (s === 'S4') await user.click(document.querySelector('.dialog-backdrop') as Element)
    else await user.pointer([{ keys: '[MouseLeft]', target: document.querySelector('.row-menu-back') ?? document.body }])
    await settle()
    closed()
    if (s !== 'S0') onDots(s)
    expect(reactCalls).toEqual([])
  }],
  ['E2', 'Esc で閉じ、フォーカスは「…」へ。スレッドは閉じない', ALL, async (s) => {
    await enter(s)
    if (s === 'S0') dotsIn(target[s]()).focus()
    await user.keyboard('{Escape}')
    await settle()
    closed()
    onDots(s)
    if (s === 'S2' || s === 'S3') expect(threadColumn()).toBeTruthy()
  }],
  ['E3', '同じ「…」：閉じていれば開き、開いていれば閉じる', ['S0', 'S1', 'S2', 'S3'], async (s) => {
    await enter(s)
    fireEvent.pointerDown(dotsIn(target[s]()), { pointerType: 'touch', pointerId: 1 })
    fireEvent.mouseDown(dotsIn(target[s]()))
    fireEvent.pointerUp(dotsIn(target[s]()), { pointerType: 'touch', pointerId: 1 })
    fireEvent.click(dotsIn(target[s]()), { detail: 1 })
    await settle()
    if (s === 'S0') expect(menu()).not.toBeNull()
    else closed()
  }],
  ['E4', 'その行が消えたら閉じ、フォーカスは行き先を失わない', ALL, async (s) => {
    await enter(s)
    if (s === 'S3') await change(() => { w.deleteExt(1101); w.deleteExt(1102); w.deleteExt(1) })
    else await change(() => w.deleteExt(idOf[s]))
    closed()
    expect(where()).toBe(({'S0':'BODY','S1':'会話の枠','S2':'スレッドの枠','S3':'親の行','S4':'会話の枠'} as Record<State, string>)[s])
  }],
  ['E5', '「削除されました」になる', ['S0', 'S1', 'S3', 'S4'], async (s) => {
    const messages = [withR(tmk(1), R('👍', jiroUser)), rep(1101, 1), withR(tmk(2), R('👍', jiroUser)), rep(1201, 2), tmk(3)]
    await enter(s, { messages })
    if (s === 'S1') expect(items()).toContain('編集')
    await change(() => w.deleteExt(idOf[s]))
    if (s === 'S1') expect(items()).toEqual(['スレッドで返信'])
    else closed()
    expect(where()).toBe(({'S0':'BODY','S1':'メニュー','S3':'親の行','S4':'「…」'} as Record<State, string>)[s])
  }],
  ['E6', '編集されたら、中身は今の本文になる（開いたまま）', ALL, async (s) => {
    await enter(s)
    await change(() => w.editExt(idOf[s], '新しい文'))
    if (s === 'S0') return closed()
    stillOpen(s)
    if (s === 'S1' || s === 'S2') {
      await choose('本文をコピー')
      expect(writeText).toHaveBeenCalledWith('新しい文')
    }
  }],
  ['E7', 'リアクションが全部なくなる', ALL, async (s) => {
    await enter(s)
    await change(() => setReactions(idOf[s]))
    if (s === 'S1' || s === 'S2') {
      stillOpen(s)
      expect(items()).not.toContain('リアクションした人')
    } else {
      closed()
      expect(where()).toBe(({'S0':'BODY','S3':'親の行','S4':'「…」'} as Record<State, string>)[s])
    }
  }],
  ['E8', 'リアクションが増えたら、窓の中も増える', ALL, async (s) => {
    await enter(s)
    await change(() => setReactions(idOf[s], R('👍', jiroUser), R('🎉', saburo)))
    if (s === 'S0') return closed()
    stillOpen(s)
    if (s !== 'S4') await choose('リアクションした人')
    expect(who()?.textContent).toContain('高橋 三郎')
  }],
  ['E9', '新しいメッセージが届いても、そのまま', ALL, async (s) => {
    await enter(s)
    await change(() => {
      const m = Object.assign(tmk(4, { user: jiroUser }), { reactions: [] })
      w.lastChange += 1
      m.change_seq = w.lastChange
      w.msgs.push(m)
    })
    if (s === 'S0') closed()
    else stillOpen(s)
  }],
]

describe('表 1', () => {
  for (const [e, what, states, run] of table)
    for (const s of states) it(`${what} /${e}/${s}`, () => run(s), 15000)

  for (const s of ALL) {
    const column = s === 'S2' || s === 'S3'
    it(`「戻る」で別の会話へ移ったら閉じる。移った先のフォーカスを取り上げない /E10/${s}`, async () => {
      await open({ path: '/w/3/c/7' })
      await browserPush('/w/3/c/8')
      await browserPush(column ? '/w/3/c/7?thread=1' : '/w/3/c/7')
      await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
      if (column) await waitFor(() => expect(replyRowWith('返信1102')).toBeTruthy())
      await settle()
      if (s !== 'S0') await user.click(dotsIn(target[s]()))
      if (s === 'S4') await choose('リアクションした人')
      await browserBack()
      await settle(200)
      closed()
      expect(where()).toBe(({'S0':'BODY','S1':'会話の見出し','S2':'会話の見出し','S3':'会話の見出し','S4':'会話の見出し'} as Record<State, string>)[s])
    }, 15000)
    it(`閉じた・開いたまま（置き換えは、移っていない） /E11/${s}`, async () => {
      await enter(s)
      await browserReplace(column ? '/w/3/c/7?thread=1' : '/w/3/c/7')
      await settle()
      if (s === 'S0') closed()
      else stillOpen(s)
    }, 15000)
    it(`マウスだけの広い画面に変わる：メニューは閉じ、箱に替わる /E12/${s}`, async () => {
      await enter(s)
      if (s === 'S0') act(() => dotsIn(target[s]()).focus())
      await setDevice({})
      await settle()
      expect(document.querySelector('.row-dots')).toBeNull()
      expect(menu()).toBeNull()
      expect(mainRowWith('本文2').querySelector('.msg-actions')).not.toBeNull()
      expect(where()).toBe({ S0: '会話の枠', S1: '会話の行', S2: 'スレッドの行', S3: '親の行', S4: '窓' }[s])
      if (s === 'S4') expect(who()).not.toBeNull()
    }, 15000)
    it(`窓を狭めて列が隠れる /E13/${s}`, async () => {
      await enter(s, { path: '/w/3/c/7?thread=1' })
      await setDevice({ coarse: true, alone: true })
      await settle(150)
      if (s === 'S0' || s === 'S1') closed()
      else stillOpen(s)
      expect(where()).toBe(({'S0':'TEXTAREA','S1':'スレッドの見出し','S2':'メニュー','S3':'メニュー','S4':'窓'} as Record<State, string>)[s])
      if (s === 'S4') {
        await user.keyboard('{Escape}')
        await settle(150)
        closed()
        expect(focusLost()).toBe(false)
        expect(document.activeElement?.closest('[hidden]')).toBeNull()
      }
    }, 15000)
    it(`会話から外される（チャンネルが消された） /E14/${s}`, async () => {
      await enter(s)
      w.removeChannel(7)
      w.lastChange += 1
      push({ type: 'channels', workspace_id: 3 })
      push(noticeOf(w))
      await settle(400)
      closed()
      expect(where()).toBe(({'S0':'会話の見出し','S1':'会話の見出し','S2':'会話の見出し','S3':'会話の見出し','S4':'会話の見出し'} as Record<State, string>)[s])
    }, 15000)
    if (s === 'S4')
      it.each(['{Enter}', '[Space]'])(`窓の「閉じる」をキー（%s）で押せる /E15/${s}`, async (key) => {
        await enter(s)
        expect(document.activeElement).toBe(within(who() as HTMLElement).getByRole('button', { name: '閉じる' }))
        await user.keyboard(key)
        await settle()
        closed()
        onDots(s)
      }, 15000)
    else
      it(`キーだけで開いて選べる（Enter で開き、矢印で動き、Enter で選ぶ） /E15/${s}`, async () => {
        await enter(s)
        if (s === 'S0') {
          dotsIn(target[s]()).focus()
          await user.keyboard('{Enter}')
          await settle()
        }
        const n = items().indexOf('リアクションした人')
        for (let i = 0; i < 12 && document.activeElement !== item('リアクションした人'); i++) await user.keyboard('{ArrowDown}')
        expect(n).toBeGreaterThanOrEqual(0)
        await user.keyboard('{Enter}')
        await settle()
        expect(who()).not.toBeNull()
        await user.keyboard('{Escape}')
        await settle()
        onDots(s)
      }, 15000)
    {
      it(`2 回続けて選んでも、動くのは 1 回 /E17/${s}`, async () => {
        await enter(s)
        if (s === 'S0') {
          // メニューの項目は、開いている間しか描かれない。
          expect(document.querySelectorAll('.row-menu-item, .row-menu-back')).toHaveLength(0)
          return
        }
        if (s === 'S4') {
          const close = within(who() as HTMLElement).getByRole('button', { name: '閉じる' })
          act(() => { close.click(); close.click() })
          await settle()
          closed()
          onDots(s)
          return
        }
        if (s === 'S3') {
          const it0 = item('リアクションした人')
          act(() => { it0.click(); it0.click() })
          await settle()
          expect(document.querySelectorAll('.reactors')).toHaveLength(1)
          return
        }
        const copy = item('本文をコピー')
        act(() => { copy.click(); copy.click() })
        await settle()
        expect(writeText).toHaveBeenCalledTimes(1)
      }, 15000)
    }
    it(`つなぎ直して読み直しても、そのまま /E18/${s}`, async () => {
      await enter(s)
      const before = FakeWebSocket.instances.length
      act(() => FakeWebSocket.instances.at(-1)?.serverClose())
      w.editExt(idOf[s], '切れている間の文')
      await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(before), { timeout: 8000 })
      await connect()
      await waitFor(() => expect(target18(s)?.textContent).toContain('切れている間の文'), { timeout: 4000 })
      await settle()
      if (s === 'S0') closed()
      else stillOpen(s)
    }, 15000)
    it(`別のタブでログアウトしたら、ログインの画面だけになる /E19/${s}`, async () => {
      await enter(s)
      w.me = null
      simulateLogoutInOtherTab(1)
      await settle(300)
      closed()
      await screen.findByRole('button', { name: 'ログイン' })
      expect(document.querySelector('[inert]')).toBeNull()
    }, 15000)
    it(`Tab：メニューは閉じ、窓は中にとどまる /E20/${s}`, async () => {
      await enter(s)
      const from = dotsIn(target[s]())
      if (s === 'S0') from.focus()
      await user.tab()
      await settle()
      if (s === 'S4') expect(who()?.contains(document.activeElement)).toBe(true)
      else {
        closed()
        expect(document.activeElement).not.toBe(from)
        expect(from.compareDocumentPosition(document.activeElement as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      }
      expect(where()).toBe(({'S0':'BUTTON','S1':'BUTTON','S2':'TEXTAREA','S3':'BUTTON','S4':'窓'} as Record<State, string>)[s])
    }, 15000)
    it(`別の窓へ移って戻っても、そのまま /E21/${s}`, async () => {
      await enter(s)
      const el = document.activeElement as HTMLElement
      fireEvent.blur(el, { relatedTarget: null })
      act(() => window.dispatchEvent(new Event('blur')))
      await settle(150)
      if (s !== 'S0') stillOpen(s)
      act(() => window.dispatchEvent(new Event('focus')))
      fireEvent.focus(el, { relatedTarget: null })
      await settle()
      expect(document.activeElement).toBe(el)
      if (s === 'S0') closed()
      else stillOpen(s)
    }, 15000)
    it(`通知から別の会話へ移ったら閉じる /E22/${s}`, async () => {
      await enter(s)
      await browserPush('/w/3/c/8')
      await settle(200)
      closed()
      expect(where()).toBe(({'S0':'BODY','S1':'会話の見出し','S2':'会話の見出し','S3':'会話の見出し','S4':'会話の見出し'} as Record<State, string>)[s])
    }, 15000)
  }
})

// ---- 表 2：画面の形 ----
describe('表 2', () => {
  const rows: [string, string, Device, boolean][] = [
    ['V1', '狭い幅・マウス', { narrow: true }, true],
    ['V2', '狭い幅・指', { narrow: true, coarse: true, noHover: true }, true],
    ['V3', '広い幅・指でもマウスでも使える', { coarse: true }, true],
    ['V4', '広い幅・乗せられない（ペンだけなど）', { noHover: true }, true],
    ['V5', '広い幅・マウスだけ', {}, false],
  ]
  for (const [id, what, d, dots] of rows)
    it(`${what}：${dots ? '「…」だけ' : '箱だけ'}を描く /${id}`, async () => {
      await open({ device: d })
      const row = mainRowWith('本文2')
      expect(row.querySelectorAll('.row-dots')).toHaveLength(dots ? 1 : 0)
      expect(row.querySelectorAll('.msg-actions')).toHaveLength(dots ? 0 : 1)
    })
  it('幅を調べる仕組みがない：箱を描く（操作が見つからない画面を作らない） /V6', async () => {
    await open()
    cleanup()
    vi.stubGlobal('matchMedia', undefined)
    renderApp('/w/3/c/7')
    await settle(300)
    expect(document.querySelectorAll('.msg-actions').length).toBeGreaterThan(0)
    expect(document.querySelectorAll('.row-dots')).toHaveLength(0)
  })
})

// ---- 表 3：誰が × どの行 ----
const LABEL = { r: 'リアクションを付ける', w: 'リアクションした人', t: 'スレッドで返信', c: '本文をコピー', e: '編集', d: '削除' } as const
const names = (keys: string) => [...keys].map((k) => LABEL[k as keyof typeof LABEL])
describe('表 3', () => {
  // m1＝リアクションあり、m2＝なし、m3＝本文が空（添付だけ）、m4＝消されて返信が残る、m5＝返信、m6＝スレッドの親。- は「…」が出ない。
  const want: Record<string, Record<string, string>> = {
    P1: { m1: 'rwtced', m2: 'rtced', m3: 'rted', m4: 't', m5: 'rwced', m6: 'w' },
    P2: { m1: 'rwtc', m2: 'rtc', m3: 'rt', m4: 't', m5: 'rwc', m6: 'w' },
    P3: { m1: 'rwtcd', m2: 'rtcd', m3: 'rtd', m4: 't', m5: 'rwcd', m6: 'w' },
    P4: { m1: 'wc', m2: 'c', m3: '-', m4: '-', m5: 'wc', m6: 'w' },
    P5: { m1: 'wced', m2: 'ced', m3: 'ed', m4: '-', m5: 'wced', m6: 'w' },
  }
  const who = { P1: '書いた本人', P2: 'ほかのメンバー', P3: 'ワークスペースのオーナー（他人の行）', P4: '入っていない人（のぞいている）', P5: '入っていない、書いた本人' } as Record<string, string>
  for (const p of Object.keys(want))
    for (const m of Object.keys(want[p]))
      it(`${who[p]} /${p}/${m}`, async () => {
        const by = p === 'P1' || p === 'P5' ? taroUser : jiroUser
        const joined = p !== 'P4' && p !== 'P5'
        const messages = [
          withR(tmk(1, { user: by }), R('👍', saburo)), withR(rep(1101, 1, { user: by }), R('👍', saburo)),
          withR(tmk(2, { user: by }), R('👍', saburo)), tmk(3, { user: by }), tmk(4, { user: by, body: '' }),
          tmk(5, { user: by, deleted: true, body: '' }), rep(1105, 5), tmk(6, { user: by }),
        ]
        const channels = [{ ...ch(7, 'general', { general: true }), joined, is_general: false }, ch(8, 'random')]
        await open({ messages, channels, isOwner: p === 'P3', path: m === 'm5' || m === 'm6' ? '/w/3/c/7?thread=1' : '/w/3/c/7' , reply: 1101 })
        const row = m === 'm5' ? replyRowWith('返信1101') : m === 'm6' ? parentRow() : document.querySelector(`[data-msg-id="${{ m1: 2, m2: 3, m3: 4, m4: 5 }[m]}"]`) as HTMLElement
        const dots = dotsIn(row)
        if (want[p][m] === '-') return expect(dots).toBeNull()
        await user.click(dots)
        await settle()
        expect(items()).toEqual(names(want[p][m]))
      }, 15000)
})

// ---- 境目・続けて・フォーカス ----
const at = { clientX: 200, clientY: 300 }
function pressAt(el: Element, type = 'touch') {
  const p = { pointerType: type, pointerId: 3, isPrimary: true, ...at }
  fireEvent.pointerDown(el, p)
  fireEvent.pointerUp(el, p)
  fireEvent.mouseDown(el, { detail: 1, ...at })
  fireEvent.mouseUp(el, { detail: 1, ...at })
  fireEvent.click(el, { detail: 1, ...at })
}
const placeText = () => document.querySelector<HTMLElement>('.row-menu-place')?.getAttribute('style')
const moveDots = (el: HTMLElement) => vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(250, 333, 44, 28))
const reaction = (row: Element) => row.querySelector('button[data-reaction]') as HTMLElement
const editBox = () => document.querySelector<HTMLTextAreaElement>('.msg-edit textarea')
const picker = () => document.querySelector<HTMLElement>('[class*="emoji-picker"]')
const button = (name: string) => screen.getByRole('button', { name })

describe('境目', () => {
  it('「…」を続けて 2 回押しても、開いたまま /B1', async () => {
    await open()
    pressAt(dotsIn(mainRowWith('本文2')))
    await settle()
    // 本物では、2 回目は、開いた幕に当たる。幕より先に「…」に届いた時も、同じ。
    pressAt(document.querySelector('.row-menu-back') as Element)
    await settle()
    expect(menu()).not.toBeNull()
    pressAt(dotsIn(mainRowWith('本文2')))
    await settle()
    expect(menu()).not.toBeNull()
  })
  it('項目を続けて 2 回押した 2 回目は、下のリアクションに当たっても動かない /B2', async () => {
    watchPresses()
    await enter('S1')
    await pressOn(item('本文をコピー'), at, 'touch')
    await pressOn(reaction(mainRowWith('本文2')), at, 'touch')
    await settle()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(reactCalls).toEqual([])
    // 0.5 秒を過ぎたら受ける。
    passTime(501)
    await pressOn(reaction(mainRowWith('本文2')), at, 'touch')
    await settle()
    expect(reactCalls).toHaveLength(1)
  })
  it('「リアクションした人」を続けて 2 回押しても、窓は開いたまま /B3', async () => {
    watchPresses()
    await enter('S1')
    await pressOn(item('リアクションした人'), at, 'touch')
    await pressOn(document.querySelector('.dialog-backdrop') as Element, at, 'touch')
    await settle()
    expect(who()).not.toBeNull()
  })
  it('窓の中の文字を押したあとも、Esc で閉じる /B4', async () => {
    await enter('S4')
    await user.click(within(who() as HTMLElement).getByText('リアクションした人'))
    await user.keyboard('{Escape}')
    await settle()
    closed()
    onDots('S4')
  })
  it('開いている間にリアクションが付いても、並びは変わらない /B5', async () => {
    await open()
    await user.click(dotsIn(mainRowWith('本文3')))
    await settle()
    const before = [...document.querySelectorAll('.row-menu-item')].map((e) => e.textContent)
    await change(() => setReactions(3, R('👍', saburo)))
    expect([...document.querySelectorAll('.row-menu-item')].map((e) => e.textContent)).toEqual(before)
  })
  it('できなくなった操作は、場所を残して押せなくなる /B6', async () => {
    await enter('S1')
    await change(() => setReactions(2))
    const it0 = item('リアクションした人')
    expect(it0.hasAttribute('data-disabled')).toBe(true)
    await user.click(it0)
    await settle()
    expect(who()).toBeNull()
  })
  it('編集中の行にも「…」があり、編集と削除のほかを選べる /B7', async () => {
    await enter('S1')
    await choose('編集')
    expect(document.activeElement).toBe(editBox())
    await user.click(dotsIn(mainItems().find((x) => x.querySelector('.msg-edit') !== null) as HTMLElement))
    await settle()
    expect(items()).toEqual(names('rwtc'))
  })
  it('編集をやめたら、フォーカスは「…」へ /B8', async () => {
    await enter('S1')
    await choose('編集')
    await user.click(button('キャンセル'))
    await settle()
    onDots('S1')
  })
  it('ほかの行を編集中に「編集」を選ぶと、今の編集の欄へ戻り、理由が出る /B9', async () => {
    await open({ messages: [tmk(1), tmk(2)] })
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    await choose('編集')
    pass()
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    await choose('編集')
    expect(document.activeElement).toBe(editBox())
    expect(screen.getByText(/編集中の文があります/)).toBeTruthy()
  })
  it('削除をやめたら、フォーカスは「…」へ /B10', async () => {
    await enter('S1')
    await choose('削除')
    expect(screen.getByRole('alertdialog').contains(document.activeElement)).toBe(true)
    await user.click(button('やめる'))
    await settle()
    onDots('S1')
  })
  it('削除したら、行が消え、フォーカスは行き先を失わない /B11', async () => {
    await enter('S1')
    await choose('削除')
    await settle(600)
    await user.click(button('削除する'))
    await settle(200)
    expect(screen.queryByText('本文2')).toBeNull()
    expect(focusLost()).toBe(false)
  })
  it('スレッドで返信：開いて返信の欄へ、閉じたら「…」へ /B12', async () => {
    await enter('S1')
    await choose('スレッドで返信')
    await settle(200)
    expect(document.activeElement).toBe(threadColumn().querySelector('.composer textarea'))
    await user.click(closeButton())
    await settle(200)
    onDots('S1')
  })
  it('絵文字の部品：開いたままで、Esc で閉じたら「…」へ /B13', async () => {
    await enter('S1')
    await choose('リアクションを付ける')
    expect(picker()?.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    await settle()
    expect(picker()).toBeNull()
    onDots('S1')
  })
  it('コピー：押したその場で書きこみ、札が出る。ほかを押しても残り、少しで消える /B14', async () => {
    await enter('S1')
    const el = item('本文をコピー')
    act(() => el.click())
    expect(writeText).toHaveBeenCalledWith('本文2')
    await settle()
    expect(await screen.findByText('本文をコピーしました。')).toBeTruthy()
    onDots('S1')
    await user.click(document.body)
    expect(screen.getByText('本文をコピーしました。')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('本文をコピーしました。')).toBeNull(), { timeout: 3000 })
  })
  it('コピーを断られたら、理由が出る /B15', async () => {
    writeText.mockImplementation(() => Promise.reject(new Error('x')))
    await enter('S1')
    await choose('本文をコピー')
    expect(screen.getByText(/^本文をコピーできませんでした。/)).toBeTruthy()
  })
  it('コピーの返事を待つ間にほかを押しても、できたら札が出る（できたことが分かるように） /B16', async () => {
    let ok = () => {}
    writeText.mockImplementation(() => new Promise<void>((r) => { ok = r }))
    await enter('S1')
    await choose('本文をコピー')
    await user.click(document.body)
    ok()
    expect(await screen.findByText('本文をコピーしました。')).toBeTruthy()
  })
  it('前の編集の保存の返事が来ても、開いているメニューは閉じない /B17', async () => {
    await open({ messages: [tmk(1), tmk(2)] })
    let go = () => {}
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, o?: RequestInit) => {
      if (String(i).endsWith('/1/edit')) await new Promise<void>((r) => { go = r })
      return inner(i, o)
    })
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    await choose('編集')
    await user.type(editBox() as HTMLElement, 'x')
    await user.click(button('保存'))
    await settle()
    pass()
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    expect(menu()).not.toBeNull()
    go()
    await settle(150)
    expect(menu()).not.toBeNull()
    expect(menu()?.contains(document.activeElement)).toBe(true)
  })
  it('「…」から開いた絵文字の部品は、画面の形が変わっても残り、閉じたら行の箱のボタンへ戻る /B18', async () => {
    await enter('S1')
    await choose('リアクションを付ける')
    await setDevice({})
    await settle()
    expect(picker()).not.toBeNull()
    await user.keyboard('{Escape}')
    await settle()
    expect((document.activeElement as HTMLElement).dataset.action).toBe('react')
  })
  it('箱から開いた絵文字の部品は、指の画面に変わっても残り、閉じたら「…」へ戻る /B19', async () => {
    await open({ device: {} })
    await user.click(mainRowWith('本文2').querySelector('[data-action="react"]') as HTMLElement)
    await settle()
    expect(picker()).not.toBeNull()
    await setDevice({ coarse: true })
    await settle()
    expect(picker()).not.toBeNull()
    await user.keyboard('{Escape}')
    await settle()
    onDots('S1')
  })
  it('本文を長く押して離しても、アプリは何も出さない /B20', async () => {
    await open()
    const body = mainRowWith('本文2').querySelector('.msg-body') as Element
    fireEvent.pointerDown(body, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    await settle(650)
    const asked = fireEvent.contextMenu(body)
    fireEvent.pointerUp(body, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    await settle()
    closed()
    expect(asked).toBe(true) // ブラウザーのメニューを止めない
    expect(document.querySelector('.msg-active')).toBeNull()
  })
  it('リアクションを長く押して離した時、ブラウザーが「押した」を送れば、ふつうに付く /B21', async () => {
    await open()
    const b = reaction(mainRowWith('本文2'))
    fireEvent.pointerDown(b, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    await settle(650)
    fireEvent.pointerUp(b, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    fireEvent.click(b, { detail: 1 })
    await settle()
    expect(reactCalls).toEqual(['add 2'])
  })
  it('メニューを開いている間は、会話を「見ていない」 /B22', async () => {
    await enter('S1')
    expect(isCovered()).toBe(true)
    await user.keyboard('{Escape}')
    await settle()
    expect(isCovered()).toBe(false)
  })
  it('名前の札を開いたまま「…」を押すと、札は閉じ、メニューが開く /B23', async () => {
    await open()
    await user.click(mainRowWith('本文3').querySelector('.msg-name-button') as HTMLElement)
    await settle()
    expect(document.querySelector('.member-card')).not.toBeNull()
    pressAt(dotsIn(mainRowWith('本文2')))
    await settle()
    expect(document.querySelector('.member-card')).toBeNull()
    // 閉じた物がフォーカスを戻したあと、メニューが受け取る。入ったあとは、取り返されない。
    await waitFor(() => expect(where()).toBe('メニュー'))
    await settle(200)
    expect(where()).toBe('メニュー')
    expect(menu()).not.toBeNull()
  })
  it('絵文字の部品を開いたまま、ほかの行の「…」を押すと、部品は閉じ、メニューが開く /B24', async () => {
    await enter('S1')
    await choose('リアクションを付ける')
    await settle(550)
    pressAt(dotsIn(mainRowWith('本文1')))
    await settle()
    expect(picker()).toBeNull()
    // 閉じた物がフォーカスを戻したあと、メニューが受け取る。入ったあとは、取り返されない。
    await waitFor(() => expect(where()).toBe('メニュー'))
    await settle(200)
    expect(where()).toBe('メニュー')
    expect(menu()).not.toBeNull()
  })
  it('選んだあと、編集の欄・絵文字の部品にフォーカスが入ったまま（メニューが取り返さない） /B25', async () => {
    await enter('S1')
    const el = item('編集')
    act(() => el.click())
    expect(document.activeElement).toBe(editBox())
    await settle(300)
    expect(document.activeElement).toBe(editBox())
  })
  it('行が消えて「削除されました」になったあとに、残っている「削除」を押しても動かない /B26', async () => {
    await open()
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    const el = item('削除')
    await change(() => w.deleteExt(1))
    expect(el.isConnected).toBe(true)
    act(() => el.click())
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(menu()).not.toBeNull()
  })
})

describe('一覧の見直しで足した分', () => {
  const dm = (active: boolean) => ({ channels: [ch(8, 'random')], dms: [{ id: 7, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active } }] })
  it('DM の相手の行：ワークスペースのオーナーでも、削除は出ない /B27', async () => {
    await open({ isOwner: true, ...dm(true) })
    await user.click(dotsIn(mainRowWith('本文3')))
    await settle()
    expect(items()).toEqual(names('rtc'))
  })
  it('退出した人の行：残っている人は、同じ操作ができる /B28', async () => {
    await open({ messages: [withR(tmk(1, { user: { id: 77, display_name: '退出した人' } }), R('👍', jiroUser))] })
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    expect(items()).toEqual(names('rwtc'))
  })
  it('開いている間にオーナーでなくなったら、他人の行の「削除」は押せなくなる /B29', async () => {
    await open({ isOwner: true })
    await user.click(dotsIn(mainRowWith('本文3')))
    await settle()
    expect(items()).toContain('削除')
    w.isOwner = false
    push({ type: 'channels', workspace_id: 3 })
    await settle(200)
    expect(menu()).not.toBeNull()
    expect(items()).not.toContain('削除')
  })
  it('送れなかった行に「…」は出ない。「もう一度送る」「取り消す」が見えている /B30', async () => {
    await open()
    w.overrides['POST /api/workspaces/3/conversations/7/messages'] = () => json(500, { code: 'internal', message: 'x' })
    const box = document.querySelector('.ws-main .composer textarea') as HTMLElement
    await user.type(box, 'おくれない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    const thin = await screen.findByLabelText('送れなかったメッセージ')
    expect(thin.querySelector('.row-dots')).toBeNull()
    expect(within(thin).getByRole('button', { name: 'もう一度送る' })).toBeTruthy()
    expect(within(thin).getByRole('button', { name: '取り消す' })).toBeTruthy()
  })
  it('画面の大きさが変わったら、メニューは「…」の今の場所へ付け直す。大きさが同じ間は動かない /B31', async () => {
    await enter('S1')
    const dots = dotsIn(mainRowWith('本文2'))
    const spy = moveDots(dots), before = placeText()
    push(noticeOf(w))
    await settle()
    expect(spy).not.toHaveBeenCalled()
    expect(placeText()).toBe(before)
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settle(150)
    expect(placeText()).not.toBe(before)
    stillOpen('S1')
  })
  it('iPhone のキーボードで、見えている高さだけが変わっても、付け直す /B33', async () => {
    const vv = Object.assign(new EventTarget(), { height: 600, width: 390, scale: 1 })
    vi.stubGlobal('visualViewport', vv)
    await enter('S1')
    moveDots(dotsIn(mainRowWith('本文2')))
    const before = placeText()
    act(() => { vv.dispatchEvent(new Event('resize')) })
    await settle(150)
    expect(placeText()).not.toBe(before)
    stillOpen('S1')
  })
  it('会話の列のメニューを開いたまま、「戻る」でスレッドが閉じる：メニューも閉じ、フォーカスは失わない /B34', async () => {
    await open()
    await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(replyRowWith('返信1102')).toBeTruthy())
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    expect(menu()).not.toBeNull()
    await browserBack()
    await settle(200)
    closed()
    expect(focusLost()).toBe(false)
  })
  it('スレッドの返信のメニューを開いたまま、「戻る」でスレッドが閉じる：フォーカスは会話の列へ /B35', async () => {
    await open()
    await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(replyRowWith('返信1102')).toBeTruthy())
    await user.click(dotsIn(replyRowWith('返信1102')))
    await settle()
    await browserBack()
    await settle(200)
    closed()
    expect(focusLost()).toBe(false)
  })
  it('閉じて「…」へ戻ったあと、または箱のボタンにいる間に、画面の形が変わる：フォーカスは失わない /B36', async () => {
    await enter('S1')
    await user.keyboard('{Escape}')
    await settle()
    onDots('S1')
    await setDevice({})
    await settle()
    expect(where()).toBe('会話の枠')
    act(() => (mainRowWith('本文2').querySelector('.msg-actions button') as HTMLElement).focus())
    await setDevice({ coarse: true })
    await settle()
    expect(where()).toBe('会話の枠')
  })
  it('会話の列の窓を開いたまま、「戻る」でスレッドが閉じる：窓も閉じる /B37', async () => {
    await open()
    await browserPush('/w/3/c/7?thread=1')
    await waitFor(() => expect(replyRowWith('返信1102')).toBeTruthy())
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    await choose('リアクションした人')
    expect(who()).not.toBeNull()
    await browserBack()
    await settle(200)
    closed()
    expect(focusLost()).toBe(false)
  })
  it('編集中の行がほかで消され、文が知らせの枠へ移っても、開いているメニューは閉じない /B38', async () => {
    await open({ messages: [tmk(1), tmk(2)] })
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    await choose('編集')
    await user.type(editBox() as HTMLElement, 'x')
    pass()
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    await change(() => w.deleteExt(1))
    expect(document.querySelector('[data-lost-id="1"]')).not.toBeNull()
    expect(menu()).not.toBeNull()
    expect(menu()?.contains(document.activeElement)).toBe(true)
  })
  it('「…」から戻る先：窓が開いたまま、0 件になった行は「…」へ戻る /B39', async () => {
    await enter('S4')
    await change(() => setReactions(2))
    closed()
    onDots('S4')
  })
  it.each([['編集', '.msg-edit'], ['リアクションした人', '.reactors'], ['本文をコピー', '']])('Space を押し続けて「%s」を選んでも、移った先に続きが届かない /B40', async (name, left) => {
    installEnterRepeatGuard()
    try {
      await enter('S1')
      act(() => item(name).focus())
      fireEvent.keyDown(item(name), { key: ' ', code: 'Space' })
      await settle()
      const to = document.activeElement as HTMLElement
      expect(to.closest('.row-menu')).toBeNull()
      // fireEvent は、止められたら false を返す。
      expect(fireEvent.keyDown(to, { key: ' ', code: 'Space', repeat: true })).toBe(false)
      fireEvent.keyUp(to, { key: ' ', code: 'Space' })
      await settle()
      expect(menu()).toBeNull()
      if (left !== '') expect(document.querySelector(left)).not.toBeNull()
    } finally {
      removeEnterRepeatGuardForTest()
    }
  })
  it('読み上げの道具で、もう一方の列の「…」を押す：前のメニューは閉じ、開いているのは 1 つ /B41', async () => {
    await enter('S1', { path: '/w/3/c/7?thread=1' })
    act(() => dotsIn(replyRowWith('返信1102')).click())
    await settle(150)
    expect(document.querySelectorAll('.row-menu')).toHaveLength(1)
    expect(items()).not.toContain('スレッドで返信') // 返信のほうのメニュー
    expect(menu()?.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')
    await settle()
    closed()
    expect(document.activeElement).toBe(dotsIn(replyRowWith('返信1102')))
  })
  it('読み上げの道具で、後ろのリアクションを押す：押した物が 1 回動き、メニューは閉じる /B42', async () => {
    await enter('S1')
    act(() => reaction(mainRowWith('本文1')).click())
    await settle(150)
    expect(reactCalls).toEqual(['add 1'])
    closed()
    expect(focusLost()).toBe(false)
  })
  it('「…」をマウスで押したまま項目まで動かして離しても、選ばない。次に押せば選べる /B43', async () => {
    await open()
    fireEvent.mouseDown(dotsIn(mainRowWith('本文2')), { button: 0, detail: 1 })
    await settle(300)
    expect(menu()).not.toBeNull()
    fireEvent.mouseUp(item('本文をコピー'), { button: 0, detail: 1, ...at })
    await settle()
    expect(writeText).not.toHaveBeenCalled()
    expect(menu()).not.toBeNull()
    pass()
    pressAt(item('本文をコピー'), 'mouse')
    await settle()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(await screen.findByText('本文をコピーしました。')).toBeTruthy()
  })
  it('メニューが付け直された直後の 0.5 秒は、項目を押しても動かない。キーは効く /B44', async () => {
    await enter('S1')
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settle(100)
    pressAt(item('本文をコピー'))
    await settle()
    expect(writeText).not.toHaveBeenCalled()
    stillOpen('S1')
    // キーは、その間も受ける。
    act(() => item('本文をコピー').focus())
    await user.keyboard('{Enter}')
    await settle()
    expect(writeText).toHaveBeenCalledTimes(1)
  })
  it('メニューが付け直されて 0.5 秒たてば、押しで選べる /B49', async () => {
    await enter('S1')
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settle(100)
    pass()
    pressAt(item('本文をコピー'))
    await settle()
    expect(writeText).toHaveBeenCalledTimes(1)
  })
  it('「リアクションを付ける」を続けて 2 回押しても、絵文字の部品は開いたまま。そのあとの外の押しでは閉じる /B50', async () => {
    watchPresses()
    await enter('S1')
    await pressOn(item('リアクションを付ける'), at, 'touch')
    await settle()
    expect(picker()).not.toBeNull()
    await pressOn(document.body, at, 'touch')
    await settle()
    expect(picker()).not.toBeNull()
    await settle(550)
    passTime(501)
    await pressOn(document.body, at, 'touch')
    await settle()
    expect(picker()).toBeNull()
  })
  it('送りかけの返信が「返信先は削除されました」と断られた時、親の窓は閉じ、フォーカスは失わない /B51', async () => {
    let refuse = () => {}
    await enter('S3')
    await user.keyboard('{Escape}')
    await settle()
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (i: RequestInfo | URL, o?: RequestInit) => {
      if (o?.method !== 'POST' || !String(i).endsWith('/messages')) return inner(i, o)
      await new Promise<void>((r) => { refuse = r })
      return json(409, { code: 'parent_deleted', message: '返信先のメッセージは削除されました。送れませんでした。' })
    })
    await user.type(threadColumn().querySelector('.composer textarea') as HTMLElement, '返信の文')
    await user.click(within(threadColumn()).getByRole('button', { name: '送信' }))
    pass()
    await user.click(dotsIn(parentRow()))
    await settle()
    await choose('リアクションした人')
    expect(who()).not.toBeNull()
    refuse()
    await settle(300)
    closed()
    expect(focusLost()).toBe(false)
  })
  it('読み上げの道具で、同じ列の別の行の「…」を押す：そちらのメニューに替わる /B52', async () => {
    await enter('S1')
    // 道具によっては、指と同じ形（回数 1）で届く。
    fireEvent.click(dotsIn(mainRowWith('本文3')), { detail: 1 })
    await settle(150)
    expect(document.querySelectorAll('.row-menu')).toHaveLength(1)
    expect(items()).not.toContain('編集')
    expect(menu()?.contains(document.activeElement)).toBe(true)
  })
  it.each([['外', '.row-menu-back'], ['窓の「閉じる」', '.reactors button']])('%s を続けて 2 回押した 2 回目は、下のリアクションに当たっても動かない /B53', async (_, press) => {
    watchPresses()
    await enter(press === '.row-menu-back' ? 'S1' : 'S4')
    await pressOn(document.querySelector(press) as Element, at, 'touch')
    await pressOn(reaction(mainRowWith('本文2')), at, 'touch')
    await settle()
    closed()
    expect(reactCalls).toEqual([])
  })
  it('外を押した瞬間には閉じない。離し終わってから閉じる /B54', async () => {
    await enter('S1')
    const back = document.querySelector('.row-menu-back') as Element
    fireEvent.pointerDown(back, { pointerType: 'touch', pointerId: 1, ...at })
    fireEvent.mouseDown(back, { detail: 1, ...at })
    await settle()
    expect(menu()).not.toBeNull()
    fireEvent.mouseUp(back, { detail: 1, ...at })
    fireEvent.click(back, { detail: 1, ...at })
    await settle()
    closed()
  })
  it('スレッドの親の窓を開いたまま、スレッドごと見つからなくなる：窓は閉じ、フォーカスは失わない /B45', async () => {
    await enter('S3')
    await choose('リアクションした人')
    expect(who()).not.toBeNull()
    await change(() => { w.deleteExt(1101); w.deleteExt(1102); w.deleteExt(1) })
    closed()
    expect(where()).toBe('親の行')
    expect(document.activeElement?.textContent).toContain('このメッセージは削除されました。')
  })
  it('スレッドの返信の窓を開いたまま、その返信が消える：窓は閉じ、フォーカスは失わない /B46', async () => {
    await enter('S2')
    await choose('リアクションした人')
    expect(who()).not.toBeNull()
    await change(() => w.deleteExt(1102))
    closed()
    expect(focusLost()).toBe(false)
  })
  it('「…」で ↓ を押すと、メニューが開いて最初の項目へ /B47', async () => {
    await open()
    act(() => dotsIn(mainRowWith('本文2')).focus())
    await user.keyboard('{ArrowDown}')
    await settle()
    expect(document.activeElement).toBe(item('リアクションを付ける'))
  })
  it('リアクションした人が 11 人：名前は 10 人までで「ほか 1 人」 /B48', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, display_name: `人${i}` }))
    await open({ messages: [withR(tmk(1), { ...R('👍', ...many), count: 11 })] })
    await user.click(dotsIn(mainRowWith('本文1')))
    await settle()
    await choose('リアクションした人')
    expect(who()?.textContent).toContain('人9')
    expect(who()?.textContent).toContain('ほか 1 人')
  })
  it('回して、まだ「…」の画面のまま（広い → 狭い）：メニューは開いたまま /B32', async () => {
    await enter('S1')
    await setDevice({ coarse: true, narrow: true, alone: true })
    await settle()
    stillOpen('S1')
    expect(menu()?.contains(document.activeElement)).toBe(true)
  })
})

// ---- PR の前のレビューで見つかった分 ----
const COPIED = '本文をコピーしました。'
// 「押した」（click）が来ない押し方。
const noClick: [string, (el: Element) => void][] = [
  ['なぞる（スクロールになった）', (el) => {
    fireEvent.pointerDown(el, { pointerType: 'touch', pointerId: 4, isPrimary: true, ...at })
    fireEvent.pointerCancel(el, { pointerType: 'touch', pointerId: 4, isPrimary: true, ...at })
  }],
  ['マウスの右クリック', (el) => {
    fireEvent.pointerDown(el, { pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 2, ...at })
    fireEvent.mouseDown(el, { button: 2, ...at })
    fireEvent.pointerUp(el, { pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 2, ...at })
    fireEvent.contextMenu(el, { button: 2, ...at })
  }],
  ['長く押して離す', (el) => {
    fireEvent.pointerDown(el, { pointerType: 'touch', pointerId: 4, isPrimary: true, ...at })
    fireEvent.contextMenu(el, at)
    fireEvent.pointerUp(el, { pointerType: 'touch', pointerId: 4, isPrimary: true, ...at })
  }],
]
describe('レビューで足した分', () => {
  it.each(noClick)('外を%s：「押した」が来なくても、メニューは閉じて「…」へ戻る /B55', async (_, press) => {
    await enter('S1')
    press(document.querySelector('.row-menu-back') as Element)
    await settle(600)
    closed()
    onDots('S1')
    expect(reactCalls).toEqual([])
  })
  it.each(noClick)('開いてすぐ、外を%s：続けて押した 2 回目とみなして閉じない。次の押しでは閉じる /B56', async (_, press) => {
    await open()
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    press(document.querySelector('.row-menu-back') as Element)
    await settle(600)
    expect(menu()).not.toBeNull()
    pass()
    press(document.querySelector('.row-menu-back') as Element)
    await settle(600)
    closed()
  })
  it('「押した」だけが来る道具で、幕を押す：閉じて「…」へ戻る /B66', async () => {
    await enter('S1')
    act(() => (document.querySelector('.row-menu-back') as HTMLElement).click())
    await settle()
    closed()
    onDots('S1')
  })
  it('右クリックのすぐあとに外を押す：押した瞬間には幕が消えず、離してから閉じる /B68', async () => {
    await enter('S1')
    const back = document.querySelector('.row-menu-back') as Element
    noClick[1][1](back)
    await settle(100)
    fireEvent.pointerDown(back, { pointerType: 'touch', pointerId: 5, isPrimary: true, ...at })
    await settle(600)
    // 前の押しの待ちは、次の押しが始まった時にやめている。まだ離していない。
    expect(menu()).not.toBeNull()
    fireEvent.pointerUp(back, { pointerType: 'touch', pointerId: 5, isPrimary: true, ...at })
    fireEvent.click(back, { detail: 1, ...at })
    await settle()
    closed()
    onDots('S1')
  })
  it('外を押している間の 2 本目の指では閉じない。1 本目を離してから閉じる /B69', async () => {
    await enter('S1')
    const back = document.querySelector('.row-menu-back') as Element
    const first = { pointerType: 'touch', pointerId: 5, isPrimary: true, ...at }
    const second = { pointerType: 'touch', pointerId: 6, isPrimary: false, clientX: 100, clientY: 100 }
    fireEvent.pointerDown(back, first)
    fireEvent.pointerDown(back, second)
    fireEvent.pointerUp(back, second)
    await settle(600)
    expect(menu()).not.toBeNull()
    fireEvent.pointerUp(back, first)
    await settle(600)
    closed()
  })
  it('「…」のメニューを閉じてすぐ別の「…」を開く：前の押しの待ちが、新しいメニューを閉じない /B70', async () => {
    await enter('S1')
    noClick[1][1](document.querySelector('.row-menu-back') as Element)
    await user.keyboard('{Escape}')
    await settle()
    closed()
    await user.click(dotsIn(mainRowWith('本文3')))
    pass()
    await settle(700)
    expect(menu()).not.toBeNull()
  })
  it('「+」から開いた絵文字の部品：開いている間に並びが消えたら、閉じたあとはその行へ（F-17） /B71', async () => {
    await open()
    const row = mainRowWith('本文2')
    await user.click(row.querySelector('[data-reaction-add]') as HTMLElement)
    await settle()
    expect(picker()).not.toBeNull()
    await change(() => setReactions(2))
    await user.keyboard('{Escape}')
    await settle()
    expect(picker()).toBeNull()
    expect(where()).toBe('会話の行')
  })
  it.each([['離した', fireEvent.pointerUp], ['やめになった', fireEvent.pointerCancel]] as const)('マウスで「…」を押した瞬間に開き、%s合図だけが幕に届く：外の押しと数えず、開いたまま /B72', async (_, end) => {
    await open()
    const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true, ...at }
    const dots = dotsIn(mainRowWith('本文2'))
    fireEvent.pointerDown(dots, mouse)
    fireEvent.mouseDown(dots, { button: 0, detail: 1, ...at })
    await settle()
    expect(menu()).not.toBeNull()
    pass()
    end(document.querySelector('.row-menu-back') as Element, mouse)
    await settle(700)
    expect(menu()).not.toBeNull()
  })
  // 本文1 は、その日の最初の行（日付の線が付く）で、返信がある。
  const firstRow = () => document.querySelector('.ws-main [data-msg-id="1"]') as HTMLElement
  it('日付の線が付いた行のメニューを開いたまま「削除されました」になる：「…」とのつながりは切れない /B57', async () => {
    await open()
    expect(firstRow().querySelector('.msg-date')).not.toBeNull()
    await user.click(dotsIn(firstRow()))
    await settle()
    pass()
    await change(() => w.deleteExt(1))
    expect(menu()).not.toBeNull()
    expect(dotsIn(firstRow()).getAttribute('aria-expanded')).toBe('true')
    moveDots(dotsIn(firstRow()))
    const before = placeText()
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settle(150)
    expect(placeText()).not.toBe(before)
    await user.keyboard('{Escape}')
    await settle()
    closed()
    expect(document.activeElement).toBe(dotsIn(firstRow()))
  })
  it('日付の線が付いた行の窓を開いたまま「削除されました」になる：フォーカスは「…」へ /B58', async () => {
    await open()
    await user.click(dotsIn(firstRow()))
    await settle()
    await choose('リアクションした人')
    await change(() => w.deleteExt(1))
    closed()
    expect(document.activeElement).toBe(dotsIn(firstRow()))
  })
  it('窓を開いたまま、マウスだけの画面になり、また指の画面に戻る：閉じたら、新しい「…」へ /B59', async () => {
    await enter('S4')
    await setDevice({})
    await setDevice({ coarse: true })
    await settle()
    expect(who()).not.toBeNull()
    await user.keyboard('{Escape}')
    await settle()
    closed()
    onDots('S4')
  })
  it('「返信 〇〇 件」を長く押したあとの「押した」を、アプリが捨てない：スレッドが開く /B60', async () => {
    await open()
    const b = within(firstRow()).getByRole('button', { name: /^返信 \d+ 件/ })
    fireEvent.pointerDown(b, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    await settle(650)
    fireEvent.pointerUp(b, { pointerType: 'touch', pointerId: 1, isPrimary: true })
    fireEvent.click(b, { detail: 1 })
    await waitFor(() => expect(replyRowWith('返信1101')).toBeTruthy())
  })

  // コピーの知らせ（K12）
  const leaves: [string, () => Promise<void>][] = [
    ['別の会話へ移る', async () => { await browserPush('/w/3/c/8') }],
    ['その行が消える', async () => { await change(() => w.deleteExt(2)) }],
    ['戻る・進む', async () => { act(() => { window.dispatchEvent(new PopStateEvent('popstate')) }) }],
  ]
  it.each(leaves)('コピーの知らせは、%s と消える（別の会話から戻っても出ない） /B61', async (what, leave) => {
    await enter('S1')
    await choose('本文をコピー')
    expect(await screen.findByText(COPIED)).toBeTruthy()
    await leave()
    await settle(200)
    expect(screen.queryByText(COPIED)).toBeNull()
    if (what === '別の会話へ移る') {
      await browserBack()
      await waitFor(() => expect(mainRowWith('本文2')).toBeTruthy())
      expect(screen.queryByText(COPIED)).toBeNull()
    }
  })
  it.each(leaves)('コピーの返事を待つ間に、%s：あとから知らせを出さない /B62', async (_, leave) => {
    let ok = () => {}
    writeText.mockImplementation(() => new Promise<void>((r) => { ok = r }))
    await enter('S1')
    await choose('本文をコピー')
    await leave()
    await settle(200)
    ok()
    // 札の文は 0.1 秒あとに入るので、それより長く待って、出ないことを見る。
    await settle(300)
    expect(screen.queryByText(COPIED)).toBeNull()
    expect(document.querySelector('.copy-note')).toBeNull()
  })
  it('同じ行で 2 回コピーすると、知らせは 1 つで、作り直される（読み上げの道具が読み直す） /B63', async () => {
    await enter('S1')
    await choose('本文をコピー')
    const first = await screen.findByText(COPIED)
    pass()
    await user.click(dotsIn(mainRowWith('本文2')))
    await settle()
    pass()
    await choose('本文をコピー')
    await waitFor(() => expect(screen.getAllByText(COPIED)).toHaveLength(1))
    expect(screen.getByText(COPIED)).not.toBe(first)
    expect(document.querySelectorAll('.copy-note')).toHaveLength(1)
  })
  it.each([['別の行', () => mainRowWith('本文3')], ['もう一方の列の行', () => replyRowWith('返信1102')]] as [string, () => HTMLElement][])('%sでコピーすると、前の行の知らせは消え、新しい知らせ 1 つだけ /B64', async (_, other) => {
    await enter('S1', { path: '/w/3/c/7?thread=1' })
    await choose('本文をコピー')
    const first = await screen.findByText(COPIED)
    // 札は、行の中に場所を取らない。
    expect(mainRowWith('本文2').contains(first)).toBe(false)
    pass()
    await user.click(dotsIn(other()))
    await settle()
    pass()
    await choose('本文をコピー')
    await waitFor(() => expect(screen.getAllByText(COPIED)).toHaveLength(1))
    expect(screen.getByText(COPIED)).not.toBe(first)
    expect(document.querySelectorAll('.copy-note')).toHaveLength(1)
  })
  it('編集中の行でコピーすると、書きかけではなく、保存してある文 /B67', async () => {
    await enter('S1')
    await choose('編集')
    await user.type(editBox() as HTMLElement, ' 書きかけ')
    pass()
    await user.click(dotsIn(mainItems().find((x) => x.querySelector('.msg-edit') !== null) as HTMLElement))
    await settle()
    pass()
    await choose('本文をコピー')
    expect(writeText).toHaveBeenCalledWith('本文2')
    expect(editBox()?.value).toBe('本文2 書きかけ')
  })
  it('コピーするのは、書いたままの文（記号もそのまま） /B65', async () => {
    const body = '**太字** と `印`\n- 1 つ目'
    await open({ messages: [tmk(1, { body })] })
    await user.click(dotsIn(firstRow()))
    await settle()
    await choose('本文をコピー')
    expect(writeText).toHaveBeenCalledWith(body)
  })
})

// ---- 段 5：順番を混ぜて、守る決まり（I1〜I6）を毎回確かめる ----
describe('順番を混ぜる', () => {
  // 決まった数から順番を作る（同じ番号なら、いつも同じ順番）。
  const dice = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  for (let seed = 1; seed <= 12; seed++)
    it(`${seed} 番の順番 /Z${seed}`, async () => {
      const roll = dice(seed * 7919)
      const pick = <T,>(list: T[]): T => list[Math.floor(roll() * list.length)]
      await open({ path: '/w/3/c/7?thread=1', messages: [withR(tmk(1), R('👍', jiroUser)), withR(rep(1101, 1), R('👍', jiroUser)), rep(1102, 1), withR(tmk(2), R('👍', jiroUser)), withR(tmk(3, { user: jiroUser }), R('👍', jiroUser)), tmk(4), tmk(5)] })
      const done: string[] = []
      let next = 10
      const shownDots = () => [...document.querySelectorAll<HTMLElement>('.row-dots')].filter((e) => e.closest('[hidden]') === null)
      const alive = () => w.msgs.filter((m) => !m.deleted && m.parent_id == null)
      const steps: [string, () => Promise<void>][] = [
        ['開く', async () => {
          const all = shownDots()
          if (all.length > 0 && !isCovered()) { await user.click(pick(all)); await settle() }
        }],
        ['選ぶ', async () => {
          const all = [...document.querySelectorAll<HTMLElement>('.row-menu-item:not([data-disabled])')]
          if (menu() !== null && all.length > 0) { await user.click(pick(all)); await settle() }
        }],
        ['道具で「…」', async () => {
          // 読み上げの道具は、メニューが開いていても、後ろの「…」を押せる（窓が開いている間は、後ろは操作できない）。
          const all = shownDots()
          if (all.length > 0 && who() === null && document.querySelector('[role=alertdialog]') === null) { const el = pick(all); act(() => el.click()); await settle() }
        }],
        ['外を押す', async () => {
          const back = document.querySelector('.row-menu-back') ?? document.querySelector('.dialog-backdrop')
          if (back !== null) { await user.click(back); await settle() }
        }],
        ['Esc', async () => { await user.keyboard('{Escape}'); await settle() }],
        ['行が消える', async () => { if (alive().length > 1) await change(() => w.deleteExt(pick(alive()).id)) }],
        ['リアクションが変わる', async () => { const m = pick(alive()); await change(() => (roll() < 0.5 ? setReactions(m.id) : setReactions(m.id, R('🎉', saburo)))) }],
        ['新着', async () => {
          await change(() => {
            const m = Object.assign(tmk(next++, { user: jiroUser }), { reactions: [] })
            w.lastChange += 1
            m.change_seq = w.lastChange
            w.msgs.push(m)
          })
        }],
        ['画面の形が変わる', async () => { await setDevice(pick([{ coarse: true }, {}, { coarse: true, narrow: true }])); await settle() }],
        ['時間がたつ', async () => { pass() }],
      ]
      for (let i = 0; i < 16; i++) {
        const [name, run] = pick(steps)
        done.push(name)
        const before = menu() !== null || who() !== null
        const calls = reactCalls.length
        await run()
        const why = done.join(' → ')
        const open1 = document.querySelectorAll('.row-menu').length + document.querySelectorAll('.reactors').length
        expect(open1, why).toBeLessThanOrEqual(1) // I4
        const other = document.querySelector('[role=alertdialog]') !== null
        if (open1 === 0 && !other) {
          expect(isCovered(), why).toBe(false)
          expect(document.querySelector('[inert]'), why).toBeNull()
        }
        if (before && open1 === 0) expect(focusLost(), why).toBe(false) // I5
        if (name !== '選ぶ') expect(reactCalls.length, why).toBe(calls) // I2
        for (const m of alive()) { // I6：どの行にも、操作の入口がちょうど 1 つある
          const row = document.querySelector(`.ws-main [data-msg-id="${m.id}"]`)
          if (row !== null) expect(row.querySelectorAll('.row-dots, .msg-actions').length, why).toBe(1)
        }
        for (const row of document.querySelectorAll('.ws-thread .msg-list [data-msg-id]')) expect(row.querySelectorAll('.row-dots, .msg-actions').length, why).toBe(1)
      }
    }, 30000)
})
