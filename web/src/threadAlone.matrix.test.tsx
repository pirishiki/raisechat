import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { currentLocation, inertLeft, json } from './test/helpers.tsx'
import { createFakeFrame, installFakeLayout, setAutoFrame } from './test/fakeFrame.ts'
import { THREAD_ALONE_QUERY } from './lib/narrow.ts'
import {
  browserBack,
  connect,
  jiro,
  lastAction,
  makeMobileWorld,
  mk,
  nowEntry,
  push,
  pushTo,
  reloadWith,
  routerOf,
  renderMobile,
  setupMobileSuite,
  settleFor,
  type Entry,
  type MobileWorld,
} from './test/mobileWorld.tsx'

// 中くらいの幅（768〜1099px）では、スレッドを会話の代わりに出す（画面設計書 4.13。L-112・Q-648）。
// 場面の一覧は docs/matrix-thread-alone.md。表の 1 マス（いまいる状態 × 起きた出来事）が、テスト 1 本。
// どのマスでも、同じ決まり（check の I1〜I6）を確かめる。最後に、出来事を混ぜて続けて、毎回同じ決まりを確かめる。

setupMobileSuite()

const NARROW = 600
const MID = 900
const WIDE = 1280

// ---- 幅（matchMedia を、px の数で答える形に差しかえる） ----
type Width = { now: number; set: (px: number) => Promise<void> }
function installWidth(px: number, order: 'made' | 'reverse' = 'made'): Width {
  const view = { now: px }
  const lists: { query: string; last: boolean; fns: Set<(e: MediaQueryListEvent) => void> }[] = []
  const matches = (query: string) => {
    const max = /^\(max-width: (\d+)px\)$/.exec(query)
    const min = /^\(min-width: (\d+)px\)$/.exec(query)
    return max !== null ? view.now <= Number(max[1]) : min !== null ? view.now >= Number(min[1]) : false
  }
  vi.stubGlobal('matchMedia', (query: string) => {
    const item = { query, last: matches(query), fns: new Set<(e: MediaQueryListEvent) => void>() }
    lists.push(item)
    return {
      get matches() {
        return matches(query)
      },
      media: query,
      addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => item.fns.add(fn),
      removeEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => item.fns.delete(fn),
    }
  })
  return {
    get now() {
      return view.now
    },
    async set(next) {
      view.now = next
      // 2 つの境目の知らせは、別々に届く（間に描き直しが入る）。本物は見張りを作った順。逆の順も試せるようにする。
      const changed = lists.filter((x) => x.last !== matches(x.query))
      if (order === 'reverse') {
        changed.reverse()
      }
      for (const item of changed) {
        item.last = matches(item.query)
        await act(async () => {
          for (const fn of [...item.fns]) {
            fn({ matches: item.last, media: item.query } as MediaQueryListEvent)
          }
        })
        checkPanes(view.now, true)
      }
      await settle()
    },
  }
}
const settle = () => act(async () => settleFor(30))

// ---- 画面の見分け方 ----
const seen = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.closest('[hidden]') === null)
const mainBox = () => document.querySelector<HTMLTextAreaElement>('.ws-main .composer textarea')
const threadBox = () => document.querySelector<HTMLTextAreaElement>('.ws-thread .composer textarea')
const threadHeading = () => screen.getByRole('heading', { name: 'スレッド' })
const back = () => screen.queryByRole('button', { name: '会話へ戻る' })
const close = () => screen.queryByRole('button', { name: 'スレッドを閉じる' })
const modal = () => screen.queryByRole('alertdialog')
const inMain = () => within(document.querySelector<HTMLElement>('.ws-main') as HTMLElement)

// I1・I2：出る列と、「←」「閉じる」。between は、2 つの境目の知らせの間（幅と、画面の知っている幅がずれる一瞬）。
function checkPanes(px: number, between = false): void {
  const at = currentLocation()
  if (!/^\/w\/3\/c\/\d+/.test(at) || screen.queryByRole('heading', { name: /退出になりました/ }) !== null) {
    return
  }
  const thread = seen('.ws-thread').length
  const main = seen('.ws-main').length
  expect(thread + main, '会話かスレッドのどちらかは、必ず出ている').toBeGreaterThan(0)
  expect(back() !== null && close() !== null, '「←」と「閉じる」が同時に出ない').toBe(false)
  if (between) {
    // 片方の境目だけが届いた一瞬でも、「スマホの幅（一覧が隠れている）なのに、並べる」にならない。
    expect(seen('.ws-list').length === 0 && thread === 1 && main === 1, 'スマホの幅で並べない').toBe(false)
    return
  }
  const open = /[?&]thread=\d/.test(at)
  expect(thread, 'スレッドの列').toBe(open ? 1 : 0)
  expect(main, '会話の列').toBe(open && px < 1100 ? 0 : 1)
  expect(seen('.ws-list').length, '一覧の列').toBe(px < 768 ? 0 : 1)
  expect([back() !== null, close() !== null], '「←」か「閉じる」').toEqual(open ? [px < 1100, px >= 1100] : [false, false])
}

// id は、始めた状態の番号（混ぜるテストでは空）。editDraft は、会話で編集中の文（編集していなければ null）。
type Scene = { id: string; conv: number; w: Width; mw: MobileWorld; user: ReturnType<typeof userEvent.setup>; mainDraft: string; replyDraft: string; editDraft: string | null; away?: { conv: number; reads: number } | null }

// どのマスでも守ること。
function check(s: Scene): void {
  checkPanes(s.w.now)
  const active = document.activeElement
  // I3：フォーカスが、隠れた所・どこでもない所に残らない。
  expect(active?.closest('[hidden]') ?? null, 'フォーカスが隠れた所にない').toBeNull()
  expect(active === null || active === document.body, 'フォーカスの行き場がある').toBe(false)
  // I4：書きかけが消えない（始めた会話にいる間は、隠れた入力欄にも残っている）。
  if (currentLocation().startsWith(`/w/3/c/${s.conv}`) && mainBox() !== null) {
    expect(mainBox()?.value, '会話の書きかけ').toBe(s.mainDraft)
    expect(editBox()?.value ?? null, '編集中の文').toBe(s.editDraft)
    if (threadBox() !== null) {
      expect(threadBox()?.value, '返信の書きかけ').toBe(s.replyDraft)
    }
  }
  // I5：前に見た時から会話が隠れたままなら、その間に既読を送っていない。
  const hiddenConv = seen('.ws-main').length === 0 && seen('.ws-thread').length > 0 ? Number(/\/c\/(\d+)/.exec(currentLocation())?.[1]) : null
  const reads = hiddenConv === null ? 0 : s.mw.w.reads(hiddenConv).length
  if (hiddenConv !== null && s.away?.conv === hiddenConv) {
    expect(reads, '隠れている会話を既読にしない').toBe(s.away.reads)
  }
  s.away = hiddenConv === null ? null : { conv: hiddenConv, reads }
  // I6：窓がないのに、後ろが押せないまま残らない。
  if (modal() === null) {
    expect(inertLeft(), '押せないままの所がない').toBe(0)
  }
}

// ---- いまいる状態 ----
async function open(px: number, entries: Entry[], order?: 'made' | 'reverse'): Promise<Scene> {
  const w = installWidth(px, order)
  const mw = makeMobileWorld()
  renderMobile(entries)
  await waitFor(() => expect(document.querySelector('.ws-main .msg-body')).not.toBeNull())
  await connect()
  const place = entries.at(-1)
  const conv = Number(/\/c\/(\d+)/.exec(typeof place === 'string' ? place : (place?.pathname ?? ''))?.[1])
  return { id: '', conv, w, mw, user: userEvent.setup(), mainDraft: '', replyDraft: '', editDraft: null }
}
async function typeMain(s: Scene): Promise<void> {
  await s.user.type(mainBox() as HTMLElement, '会話の書きかけ')
  s.mainDraft = '会話の書きかけ'
}
async function typeReply(s: Scene): Promise<void> {
  await waitFor(() => expect(threadBox()).not.toBeNull())
  await s.user.type(threadBox() as HTMLElement, '返信の書きかけ')
  s.replyDraft = '返信の書きかけ'
}
async function pressReplies(s: Scene): Promise<void> {
  await s.user.click(inMain().getByRole('button', { name: /返信 2 件/ }))
  await screen.findByText('返信1')
  // 「押して開いた」の印。閉じる時に 1 つ戻るか場所を置きかえるかは、この印で決まる。
  expect(nowEntry().state, '押して開いた印が付く').not.toBeNull()
}
// 会話で書きかけを残してから、スレッドを開く。
async function withThread(px: number, order?: 'made' | 'reverse'): Promise<Scene> {
  const s = await open(px, ['/w/3/c/7', '/w/3/c/8'], order)
  await typeMain(s)
  await pressReplies(s)
  return s
}
type State = { id: string; name: string; start: (order?: 'made' | 'reverse') => Promise<Scene> }
const STATES: State[] = [
  { id: 'S1', name: '中くらい・会話だけ・書きかけ', start: async (o) => { const s = await open(MID, ['/w/3/c/7', '/w/3/c/8'], o); await typeMain(s); return s } },
  { id: 'S2', name: '中くらい・スレッド・返信を打っている', start: async (o) => { const s = await withThread(MID, o); await typeReply(s); return s } },
  { id: 'S3', name: '中くらい・スレッド・「←」にいる', start: async (o) => { const s = await withThread(MID, o); act(() => back()?.focus()); return s } },
  { id: 'S4', name: '中くらい・スレッドをリンクから開いた', start: async (o) => { const s = await open(MID, ['/w/3/c/7', '/w/3/c/8?thread=2'], o); await screen.findByText('返信1'); await typeReply(s); return s } },
  { id: 'S5', name: '中くらい・スレッド・一覧の行にいる', start: async (o) => { const s = await withThread(MID, o); act(() => document.querySelector<HTMLElement>('.ws-list a[href="/w/3/c/9"]')?.focus()); return s } },
  { id: 'S6', name: '中くらい・DM のスレッド', start: async (o) => { const s = await open(MID, ['/w/3/c/7', '/w/3/c/20?thread=2'], o); await screen.findByText('返信1'); await typeReply(s); return s } },
  { id: 'S7', name: '広い・スレッド・返信を打っている', start: async (o) => { const s = await withThread(WIDE, o); await typeReply(s); return s } },
  { id: 'S8', name: '広い・スレッド・会話の欄を打っている', start: async (o) => { const s = await withThread(WIDE, o); await typeReply(s); act(() => mainBox()?.focus()); return s } },
  { id: 'S9', name: '広い・スレッド・「閉じる」にいる', start: async (o) => { const s = await withThread(WIDE, o); act(() => close()?.focus()); return s } },
  { id: 'S10', name: '広い・スレッド・会話で編集中', start: async (o) => { const s = await withThread(WIDE, o); await s.user.click(inMain().getAllByRole('button', { name: '編集' })[0] as HTMLElement); await s.user.type(await inMain().findByRole('textbox', { name: 'メッセージを編集' }), 'を直す'); s.editDraft = '自分の本文を直す'; return s } },
  { id: 'S11', name: '広い・スレッド・会話の削除の窓', start: async (o) => { const s = await withThread(WIDE, o); await s.user.click(inMain().getAllByRole('button', { name: '削除' })[0] as HTMLElement); await screen.findByRole('alertdialog'); return s } },
  { id: 'S12', name: '広い・スレッド・会話の絵文字の部品', start: async (o) => { const s = await withThread(WIDE, o); await s.user.click(inMain().getAllByRole('button', { name: 'リアクションを付ける' })[0] as HTMLElement); await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus()); return s } },
  { id: 'S13', name: 'スマホの幅・スレッド・返信を打っている', start: async (o) => { const s = await withThread(NARROW, o); await typeReply(s); return s } },
  { id: 'S14', name: '中くらい・スレッド・狭める前は広い幅', start: async (o) => { const s = await withThread(WIDE, o); await typeReply(s); await s.w.set(MID); return s } },
]

// ---- 起きた出来事 ----
const editBox = () => document.querySelector<HTMLTextAreaElement>('.ws-main textarea[aria-label="メッセージを編集"], .ws-main .msg-edit textarea')
async function toWidth(s: Scene, px: number): Promise<void> {
  const before = { at: currentLocation(), active: document.activeElement, modal: modal() !== null, edit: editBox()?.value, picker: screen.queryByLabelText('絵文字を探す') !== null, wasBack: back() !== null && document.activeElement === back(), alone: s.w.now < 1100 }
  await s.w.set(px)
  expect(currentLocation(), '幅だけでは場所が変わらない').toBe(before.at)
  expect(modal() !== null, '窓は残る').toBe(before.modal)
  expect(editBox()?.value, '編集中の文は残る').toBe(before.edit)
  const open = /thread=/.test(before.at)
  const alone = px < 1100
  if (before.picker) {
    expect(screen.queryByLabelText('絵文字を探す') !== null, '絵文字の部品は、列が隠れたら閉じる').toBe(!alone)
  }
  if (open && alone && (before.active?.closest('[hidden]') !== null || !before.active?.isConnected)) {
    expect(threadHeading(), '隠れた・消えた所にいたら、スレッドの見出しへ').toHaveFocus()
  } else if (open && before.alone && !alone && before.wasBack) {
    expect(threadHeading(), '「←」にいて広げたら、スレッドの見出しへ').toHaveFocus()
  } else if (before.active?.isConnected && before.active.closest('[hidden]') === null) {
    expect(document.activeElement, '見えている所にいたら、動かさない').toBe(before.active)
  }
}
const repliesButton = () => inMain().getByRole('button', { name: /返信 2 件/ })
async function pressClose(s: Scene, twice = false): Promise<void> {
  const at = currentLocation().replace(/[?&]thread=\d+/, '')
  const button = back() ?? close() ?? screen.queryByRole('button', { name: 'スレッドを閉じる', hidden: true })
  const press = (el: HTMLElement) => (twice ? s.user.dblClick(el) : s.user.click(el))
  if (modal() !== null) {
    // 窓が開いている間は、後ろの「閉じる」は押せない所（inert）にある。窓の「やめる」だけが押せる。
    const behind = document.querySelector('.ws-thread-header button')
    expect(behind?.closest('[inert]') ?? null, '後ろの「閉じる」は押せない').not.toBeNull()
    await press(within(modal() as HTMLElement).getByRole('button', { name: 'やめる' }))
    await settle()
    expect(modal()).toBeNull()
    expect(currentLocation(), '窓だけが閉じる').toMatch(/thread=/)
    return
  }
  if (button === null) {
    // 混ぜるテストだけ：スレッドを開いていない。
    expect(currentLocation()).not.toMatch(/thread=/)
    return
  }
  const linked = s.id === '' ? nowEntry().state === null : ['S4', 'S6'].includes(s.id)
  await press(button)
  await waitFor(() => expect(currentLocation()).toBe(at))
  await settle()
  expect(currentLocation(), 'スレッドだけが閉じる').toBe(at)
  expect(lastAction(), 'リンクから開いたら場所を置きかえ、押して開いたら 1 つ戻る').toBe(linked ? 'REPLACE' : 'POP')
  if (!linked && s.id !== '') {
    expect(repliesButton(), '押した「返信 2 件」へ戻る').toHaveFocus()
  }
}
type Event = { id: string; name: string; run: (s: Scene) => Promise<void> }
const EVENTS: Event[] = [
  { id: 'E1', name: '広い幅にする', run: (s) => toWidth(s, WIDE) },
  { id: 'E2', name: '中くらいの幅にする', run: (s) => toWidth(s, MID) },
  { id: 'E3', name: 'スマホの幅にする', run: (s) => toWidth(s, NARROW) },
  { id: 'E4', name: '「←」か「閉じる」を押す', run: (s) => pressClose(s) },
  { id: 'E5', name: '「←」か「閉じる」を続けて 2 回押す', run: (s) => pressClose(s, true) },
  { id: 'E6', name: 'Esc を押す', run: async (s) => {
    const at = currentLocation()
    const had = { modal: modal() !== null, picker: screen.queryByLabelText('絵文字を探す') !== null, edit: s.id === 'S10' || (editBox() !== null && document.activeElement === editBox()) }
    const inThread = document.activeElement?.closest('.ws-thread') != null
    // 表のマスでは、閉じるはずの状態を番号で決めておく（その時のフォーカスから作ると、フォーカスの間違いを見のがす）。
    const closes = s.id === '' ? inThread && !had.modal && !had.picker && !had.edit : ['S2', 'S3', 'S4', 'S6', 'S7', 'S9', 'S13', 'S14'].includes(s.id)
    await s.user.keyboard('{Escape}')
    await settle()
    expect(currentLocation(), 'スレッドの中で押した時だけ、スレッドが閉じる').toBe(closes ? at.replace(/[?&]thread=\d+/, '') : at)
    expect(modal(), '窓は閉じる').toBeNull()
    expect(screen.queryByLabelText('絵文字を探す'), '部品は閉じる').toBeNull()
    if (had.edit) {
      expect(editBox(), '編集をやめる').toBeNull()
      s.editDraft = null
    }
  } },
  { id: 'E7', name: 'ブラウザの「戻る」', run: async (s) => {
    const at = currentLocation()
    const opened = /thread=/.test(at) && nowEntry().state !== null
    await browserBack()
    await settle()
    if (s.id !== '') {
      await waitFor(() => expect(currentLocation()).toBe(['S1', 'S4', 'S6'].includes(s.id) ? '/w/3/c/7' : '/w/3/c/8'))
    } else if (opened) {
      await waitFor(() => expect(currentLocation()).toBe(at.replace(/[?&]thread=\d+/, '')))
    }
    expect(modal(), '窓も閉じる').toBeNull()
  } },
  { id: 'E8', name: '会話に新着が届く', run: async (s) => {
    const conv = Number(/\/c\/(\d+)/.exec(currentLocation())?.[1])
    const hidden = seen('.ws-main').length === 0
    const list = (s.mw.w.msgs[conv] ??= [])
    const next = Math.max(...list.map((m) => m.seq)) + 1
    const before = s.mw.w.reads(conv).length
    const active = document.activeElement
    list.push(mk(next, jiro))
    push({ type: 'message', workspace_id: 3, conversation_id: conv, seq: next })
    if (s.id !== '') {
      await waitFor(() => expect(document.querySelector('.ws-main')?.textContent, '新着が届く').toContain(`本文${next}`))
    } else {
      // 混ぜるテストでは、上を読んでいる時などに、新着を「新しいメッセージ ↓」の後ろに隠すことがある（L-69）。
      await waitFor(() => expect(document.querySelector('.ws-main')?.textContent, '新着か、その知らせが出る').toMatch(new RegExp(`本文${next}|新しいメッセージ ↓`)))
    }
    await settle()
    expect(document.activeElement, 'フォーカスは動かない').toBe(active)
    // I5：隠れている会話を、既読にしない。
    if (hidden) {
      expect(s.mw.w.reads(conv).length, '隠れている会話を既読にしない').toBe(before)
    } else if (s.id === 'S11' || s.id === 'S12') {
      // 確かめの窓・絵文字の部品が会話に重なっている間は、既読にしない（Q-701・Q-703。docs/matrix-cover.md）。
      expect(s.mw.w.reads(conv).length, '窓・部品を開いている間は既読にしない').toBe(before)
    } else if (s.id !== '') {
      // 見えている会話は既読になる。
      await waitFor(() => expect(s.mw.w.reads(conv), '見えている会話は既読になる').toContain(next))
    }
  } },
  { id: 'E9', name: '開いているチャンネルが消された', run: async (s) => {
    const conv = Number(/\/c\/(\d+)/.exec(currentLocation())?.[1])
    s.mw.deleteChannelAndNotify(conv)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await waitFor(() => expect(seen(`[data-notice="deleted:${conv}"]`)).toHaveLength(1))
    await settle()
  } },
  { id: 'E10', name: 'ほかの会話へ移る', run: async () => {
    await pushTo('/w/3/c/9')
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/9'))
    await waitFor(() => expect(inMain().getByRole('heading', { name: /dev/ })).toBeInTheDocument())
    await waitFor(() => expect(document.querySelector('.ws-main .msg-body')).not.toBeNull())
    await settle()
    expect(mainBox()?.value, '前の会話の書きかけが混ざらない').toBe('')
    expect(seen('.ws-thread'), 'スレッドは閉じる').toHaveLength(0)
  } },
  { id: 'E11', name: '読み込み直す', run: async (s) => {
    const entry = nowEntry()
    const at = currentLocation()
    // アプリのボタンで開いたスレッドには、1 つ前（会話）の履歴がある。リンクから開いたものには、ない。
    const fromConversation = /thread=/.test(entry.search) && entry.state !== null
    reloadWith(fromConversation ? ['/w/3/c/7', entry.pathname, entry] : ['/w/3/c/7', entry])
    await waitFor(() => expect(document.querySelector('.ws-main .msg-body')).not.toBeNull())
    if (/thread=/.test(entry.search)) {
      await screen.findByText('返信1')
      await waitFor(() => expect(threadBox(), '返信の欄にフォーカスが入る').toHaveFocus())
    } else {
      // 会話だけの時は、本物のブラウザーと同じく、どこにもフォーカスがない所から始まる。
      act(() => mainBox()?.focus())
    }
    await settle()
    await connect()
    s.user = userEvent.setup()
    await waitFor(() => expect(currentLocation()).toBe(at))
  } },
  { id: 'E12', name: '退出になる', run: async (s) => { s.mw.kickAndNotify(); await screen.findByRole('heading', { name: /退出になりました/ }); await settle(); expect(seen('.ws-thread')).toHaveLength(0) } },
]

// 起きないマスと、その理由。
const sameWidth = '起きない：もうその幅にいる'
const noButton = '起きない：スレッドを開いていないので、ボタンがない'
const NEVER: Record<string, string> = {
  ...Object.fromEntries(['S7', 'S8', 'S9', 'S10', 'S11', 'S12'].map((x) => [`E1/${x}`, sameWidth])),
  ...Object.fromEntries(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S14'].map((x) => [`E2/${x}`, sameWidth])),
  'E3/S13': sameWidth,
  'E4/S1': noButton,
  'E5/S1': noButton,
  'E9/S6': '起きない：DM は消せない（消す操作がない）',
}

describe('いまいる状態 × 起きた出来事（docs/matrix-thread-alone.md の表 1）', () => {
  for (const e of EVENTS) {
    for (const st of STATES) {
      if (NEVER[`${e.id}/${st.id}`] !== undefined) {
        continue
      }
      it(`${e.name} × ${st.name}：表/${e.id}/${st.id}`, async () => {
        const s = await st.start()
        s.id = st.id
        check(s)
        await e.run(s)
        check(s)
        if (['E4', 'E5', 'E6', 'E7'].includes(e.id) && s.replyDraft !== '' && threadBox() === null) {
          // 閉じただけでは、返信の書きかけは消えない。開き直すと残っている。
          await pushTo(`/w/3/c/${s.conv}?thread=2`)
          await waitFor(() => expect(threadBox()?.value, '開き直しても、返信の書きかけが残っている').toBe('返信の書きかけ'))
        }
      })
    }
  }
})

describe('境目（表 2）', () => {
  it.each([
    [1100, false, 'B1'],
    [1099, true, 'B2'],
    [768, true, 'B3'],
    [767, true, 'B4'],
  ] as const)('窓の幅 %ipx は、スレッドだけか＝%s：境目/%s', async (px, alone, _id) => {
    const s = await withThread(px)
    check(s)
    expect(back() !== null).toBe(alone)
  })
  it('幅を調べる仕組みがないブラウザーは、並べて出す：境目/B5', async () => {
    vi.stubGlobal('matchMedia', undefined)
    makeMobileWorld()
    renderMobile(['/w/3/c/8?thread=2'])
    await screen.findByText('返信1')
    expect([seen('.ws-main').length, seen('.ws-thread').length, close() !== null]).toEqual([1, 1, true])
  })
  it('検索の結果の画面は、中くらいの幅でも今までどおり（スレッドは出さない）：境目/B6', async () => {
    const w = installWidth(MID)
    makeMobileWorld()
    renderMobile(['/w/3/c/8', '/w/3/search?q=会議'])
    await screen.findByRole('heading', { name: '検索の結果' })
    for (const px of [WIDE, MID]) {
      await w.set(px)
      expect([seen('.ws-search-main').length, seen('.ws-thread').length, seen('.ws-list').length]).toEqual([1, 0, 1])
    }
  })
  it('知らせの枠は、中くらいの幅では、今出ているスレッドの上に出る：境目/B7', async () => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/9'])
    s.mw.deleteChannelAndNotify(9)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await waitFor(() => expect(seen('[data-notice="deleted:9"]')).toHaveLength(1))
    await pushTo('/w/3/c/8?thread=2')
    await screen.findByText('返信1')
    const place = () => seen('[data-notice="deleted:9"]').map((el) => el.closest('.ws-thread, .ws-main')?.classList[0])
    expect(place()).toEqual(['ws-thread'])
    // 隠れた会話の列には、同じ枠を二重に作らない。
    expect(document.querySelectorAll('[data-notice="deleted:9"]')).toHaveLength(1)
    await s.w.set(WIDE)
    expect(place()).toEqual(['ws-main'])
  })
})

describe('境目（表 2）の続き', () => {
  it('会話の欄を打っている時に、ブラウザの「進む」でスレッドへ：フォーカスが隠れた欄に残らない：境目/B8', async () => {
    const s = await withThread(MID)
    await browserBack()
    await settle()
    check(s)
    act(() => mainBox()?.focus())
    await act(async () => {
      await routerOf().navigate(1)
    })
    await screen.findByText('返信1')
    await settle()
    check(s)
  })
  it('返信を読み込んでいる間に、ブラウザの「進む」でスレッドへ：打った字が、隠れた会話の欄に入らない：境目/B10', async () => {
    const s = await withThread(MID)
    await browserBack()
    await settle()
    act(() => mainBox()?.focus())
    let release = () => {}
    const wait = new Promise<void>((resolve) => (release = resolve))
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/replies')) {
        await wait
      }
      return inner(input, init)
    })
    await act(async () => {
      await routerOf().navigate(1)
    })
    await settle()
    expect(screen.queryByText('返信1')).toBeNull()
    check(s)
    await s.user.keyboard('x')
    expect(mainBox()?.value).toBe(s.mainDraft)
    await act(async () => release())
    await screen.findByText('返信1')
    await settle()
    s.replyDraft = threadBox()?.value ?? ''
    check(s)
  })
  it('検索の結果などから返信へ移り、読み込んでいる間：打った字が、隠れた会話の欄に入らない：境目/B19', async () => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8'])
    await typeMain(s)
    let release = () => {}
    const wait = new Promise<void>((resolve) => (release = resolve))
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/replies')) {
        await wait
      }
      return inner(input, init)
    })
    await pushTo('/w/3/c/8?thread=2&thread_at=2')
    await settle()
    expect(screen.queryByText('返信1')).toBeNull()
    check(s)
    await s.user.keyboard('x')
    expect(mainBox()?.value).toBe(s.mainDraft)
    await act(async () => release())
    await screen.findByText('返信1')
    await settle()
    s.replyDraft = threadBox()?.value ?? ''
    check(s)
  })
  it.each([
    ['チャンネル', 8, 'B11'],
    ['DM', 20, 'B12'],
  ] as const)('%s（会話 %i）：隠れている間の新着は未読のまま、「←」で会話が見えたら既読になる：境目/%s', async (_name, conv, _id) => {
    const s = await open(MID, ['/w/3/c/7', `/w/3/c/${conv}?thread=2`])
    await screen.findByText('返信1')
    await settle()
    const list = s.mw.w.msgs[conv] ?? []
    const next = Math.max(...list.map((m) => m.seq)) + 1
    list.push(mk(next, jiro))
    push({ type: 'message', workspace_id: 3, conversation_id: conv, seq: next })
    await waitFor(() => expect(document.querySelector('.ws-main')?.textContent).toContain(`本文${next}`))
    await settle()
    expect(s.mw.w.reads(conv)).toEqual([])
    await s.user.click(back() as HTMLElement)
    await waitFor(() => expect(s.mw.w.reads(conv)).toContain(next))
  })
  it('DM で絵文字の部品を開いたまま、中くらいの幅にする：閉じて、スレッドの見出しへ：境目/B13', async () => {
    const s = await open(WIDE, ['/w/3/c/7', '/w/3/c/20?thread=2'])
    await screen.findByText('返信1')
    await s.user.click(inMain().getAllByRole('button', { name: 'リアクションを付ける' })[0] as HTMLElement)
    await waitFor(() => expect(screen.getByLabelText('絵文字を探す')).toHaveFocus())
    await s.w.set(MID)
    expect(screen.queryByLabelText('絵文字を探す')).toBeNull()
    await waitFor(() => expect(threadHeading()).toHaveFocus())
    check(s)
  })
  it.each([['マウス', 'B14'], ['Enter', 'B15']] as const)('%s で「返信 2 件」を押して開く：会話が隠れ、返信の欄にフォーカスが移る：境目/%s', async (how, _id) => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8'])
    await typeMain(s)
    const button = inMain().getByRole('button', { name: /返信 2 件/ })
    if (how === 'マウス') {
      await s.user.click(button)
    } else {
      act(() => button.focus())
      await s.user.keyboard('{Enter}')
    }
    await screen.findByText('返信1')
    await settle()
    expect(threadBox()).toHaveFocus()
    check(s)
  })
  it('一覧の、今の会話の行を押す：スレッドが閉じて会話が出る。「戻る」で、またスレッドが出る：境目/B16', async () => {
    const s = await withThread(MID)
    await typeReply(s)
    await s.user.click(document.querySelector('.ws-list a[href="/w/3/c/8"]') as HTMLElement)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    await settle()
    check(s)
    await browserBack()
    await screen.findByText('返信1')
    await settle()
    expect(threadBox()?.value).toBe(s.replyDraft)
    check(s)
  })
  it('返信を読めなかった：理由と「もう一度試す」がスレッドに出て、「←」で会話へ戻れる：境目/B17', async () => {
    const w = installWidth(MID)
    const mw = makeMobileWorld()
    mw.w.overrides['GET /api/workspaces/3/conversations/8/messages/2/replies'] = () => new Response('{}', { status: 500 })
    renderMobile(['/w/3/c/7', '/w/3/c/8?thread=2'])
    const s: Scene = { id: '', conv: 8, w, mw, user: userEvent.setup(), mainDraft: '', replyDraft: '', editDraft: null }
    await screen.findByRole('button', { name: 'もう一度試す' })
    expect(screen.getByRole('button', { name: 'もう一度試す' }).closest('.ws-thread')).not.toBeNull()
    expect(document.querySelector('.ws-thread [role="alert"]')?.textContent ?? '', '理由').not.toBe('')
    checkPanes(MID)
    await s.user.click(back() as HTMLElement)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    await settle()
    check(s)
  })
  it('検索の結果から返信へ移って開いた（thread_at）：スレッドだけが出て、「←」で会話へ戻れる：境目/B18', async () => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8?thread=2&thread_at=2'])
    await screen.findByText('返信2')
    await settle()
    checkPanes(MID)
    expect(document.activeElement?.closest('[hidden]') ?? null).toBeNull()
    await s.user.click(back() as HTMLElement)
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
    await settle()
    check(s)
  })
  it('見た目（index.css）の境目が、lib/narrow.ts と同じ：境目/B9', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replaceAll('\r\n', '\n')
    expect(css).toContain(`@media ${THREAD_ALONE_QUERY} {\n  .ws-thread {`)
  })
})

// ---- 続けて起きる順番 ----
function rng(seed: number): () => number {
  let x = seed * 7919 + 17
  return () => ((x = (x * 48271) % 2147483647) / 2147483647)
}
const SEEDS = Number(process.env.THREAD_ALONE_SEEDS ?? 40)
const FROM = Number(process.env.THREAD_ALONE_FROM ?? 1)
// 一覧を閉じたあとに見つかった場面（表 3）。中くらいの幅で、スマホの幅と同じになること。
describe('閉じたあとに見つかった場面（表 3）', () => {
  // ほかの会話から移ってスレッドを開き、返信を書きかけておく。
  async function openThread(conv: number): Promise<Scene> {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8'])
    if (conv === 10) {
      s.mw.w.msgs[10] = (s.mw.w.msgs[8] ?? []).map((m) => ({ ...m }))
    }
    s.conv = conv
    await pushTo(`/w/3/c/${conv}?thread=2`)
    await screen.findByText('返信1')
    await settle()
    if (threadBox() !== null) {
      await typeReply(s)
    }
    return s
  }
  const goBack = async (s: Scene, at: string) => {
    await s.user.click(back() as HTMLElement)
    await waitFor(() => expect(currentLocation()).toBe(at))
    await settle()
    check(s)
  }
  // 変わった分の読み込み（changed_after）に、消された親を返す。
  const parentGone = (s: Scene, replies: number) => {
    const gone = { ...(s.mw.w.msgs[8]?.[1] ?? mk(2, jiro)), deleted: true, body: '', change_seq: 5, reply_count: replies }
    s.mw.w.on('GET /api/workspaces/3/conversations/8/messages?changed_after=0', () => json(200, { messages: [gone], has_more: false, last_change: 5, last_seq: 4 }))
    return gone
  }

  it('スレッドの親がほかの人に消され、返信は残る：「削除されました」に変わり、返信の書きかけは残る：境目/B20', async () => {
    const s = await openThread(8)
    const gone = parentGone(s, 2)
    if (s.mw.w.thread !== null) {
      s.mw.w.thread.parent = gone
    }
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 5 })
    await waitFor(() => expect(document.querySelector('.ws-thread')?.textContent).toContain('このメッセージは削除されました'))
    check(s)
    expect(threadBox()).toHaveFocus()
    await goBack(s, '/w/3/c/8')
  })

  it('スレッドごとなくなる：書きかけを写せる知らせがスレッドに出て、「←」のあとは会話に出る：境目/B21', async () => {
    const s = await openThread(8)
    parentGone(s, 0)
    s.mw.w.msgs[8] = (s.mw.w.msgs[8] ?? []).filter((m) => m.id !== 2)
    s.mw.w.thread = null
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 5 })
    await waitFor(() => expect(threadBox()).toBeNull())
    await settle()
    expect(seen('.ws-thread')[0]?.textContent, '書きかけを写せる').toContain('返信の書きかけ')
    check(s)
    await goBack(s, '/w/3/c/8')
    expect(seen('.ws-main')[0]?.textContent, '会話に移っても写せる').toContain('返信の書きかけ')
  })

  it('入っていないパブリックチャンネルのスレッド：欄の代わりに「参加する」が 1 つだけ見える：境目/B22', async () => {
    const s = await openThread(10)
    expect(threadBox()).toBeNull()
    expect(screen.getAllByRole('button', { name: '参加する' })).toHaveLength(1)
    check(s)
    await goBack(s, '/w/3/c/10')
    expect(screen.getAllByRole('button', { name: '参加する' })).toHaveLength(1)
  })

  it('DM の相手がいなくなる：欄の代わりに知らせが出て、書きかけは見えたまま：境目/B23', async () => {
    const s = await openThread(20)
    const partner = s.mw.w.dms[0]?.partner
    if (partner !== undefined) {
      partner.active = false
    }
    push({ type: 'members', workspace_id: 3 })
    await waitFor(() => expect(seen('.ws-thread')[0]?.textContent).toContain('この人はワークスペースにいません'))
    await settle()
    expect(seen('.ws-thread')[0]?.textContent, '書きかけ').toContain('返信の書きかけ')
    expect(document.querySelector('.ws-thread .dm-gone'), '欄の代わりの知らせ').not.toBeNull()
    expect(within(document.querySelector<HTMLElement>('.ws-thread') as HTMLElement).queryByRole('button', { name: '送信' }), '送れない').toBeNull()
    checkPanes(s.w.now)
    expect(threadHeading()).toHaveFocus()
    await goBack(s, '/w/3/c/20')
  })

  it('「スレッドで返信」（返信 0 件）から開く：返信の欄へ。「←」で押したボタンへ戻る：境目/B24', async () => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8'])
    await typeMain(s)
    s.mw.w.thread = { parent: { ...(s.mw.w.msgs[8]?.[0] ?? mk(1, jiro)) }, replies: [], lastSeq: 0 }
    const button = inMain().getAllByRole('button', { name: /スレッドで返信/ })[0] as HTMLElement
    await s.user.click(button)
    await waitFor(() => expect(threadBox()).toHaveFocus())
    check(s)
    await goBack(s, '/w/3/c/8')
    expect(button).toHaveFocus()
  })
})

// 戻った時に、押したボタンの所まで枠が上がり、新着がまだ見えていない形（Q-518）。枠の高さをまねて確かめる。
describe('戻った時に見えていない新着（表 3 の続き）', () => {
  it.each([
    ['中くらいの幅・「←」', 'B25', MID, 'button', 8],
    ['スマホの幅・「←」', 'B26', NARROW, 'button', 8],
    ['中くらいの幅・Esc', 'B27', MID, 'esc', 8],
    ['中くらいの幅・ブラウザの「戻る」', 'B28', MID, 'browser', 8],
    ['中くらいの幅・DM・「←」', 'B29', MID, 'button', 20],
  ] as const)('一番下から開き、新着が 6 通届いて戻る（%s）：見えていない新着は未読のまま。一番下まで見たら既読：境目/%s', async (_name, _id, px, how, conv) => {
    const undo = installFakeLayout()
    try {
      setAutoFrame({ clientHeight: 500, defaultLeaf: 30 })
      const s = await open(px, ['/w/3/c/7'])
      s.conv = conv
      // 4 番まで読んである（線は「どこまで読んだか」から決まる）。DM にも、返信のある親を置く。
      s.mw.w.readSeq[conv] = 4
      s.mw.w.msgs[20] = (s.mw.w.msgs[8] ?? []).map((m) => ({ ...m }))
      await pushTo(`/w/3/c/${conv}`)
      await waitFor(() => expect(repliesButton()).toBeInTheDocument())
      await settle()
      const frame = document.querySelector<HTMLElement>('.ws-main .ws-messages') as HTMLElement
      const f = createFakeFrame({ adopt: frame, clientHeight: 500, defaultLeaf: 30 })
      // 列が隠れている間は、枠の高さは 0（本物と同じ）。
      Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => (frame.closest('[hidden]') !== null ? 0 : 500) })
      await pressReplies(s)
      await settle()
      const list = s.mw.w.msgs[conv] ?? []
      for (let n = 5; n <= 10; n += 1) {
        list.push(mk(n, jiro))
      }
      push({ type: 'message', workspace_id: 3, conversation_id: conv, seq: 10 })
      await waitFor(() => expect(document.querySelector('.ws-main')?.textContent).toContain('本文10'))
      await settle()
      if (how === 'button') {
        await s.user.click(back() as HTMLElement)
      } else if (how === 'esc') {
        await s.user.keyboard('{Escape}')
      } else {
        await browserBack()
      }
      await waitFor(() => expect(currentLocation()).toBe(`/w/3/c/${conv}`))
      await settle()
      expect(repliesButton()).toHaveFocus()
      expect(f.fromBottom(), '準備：最新の行は、まだ下に隠れている').toBeGreaterThan(40)
      expect(Math.max(0, ...s.mw.w.reads(conv)), '見えていない新着を既読にしない').toBeLessThanOrEqual(4)
      await waitFor(() => expect(within(frame).getAllByRole('separator').filter((x) => x.textContent === 'ここから未読'), '「ここから未読」の線').toHaveLength(1))
      act(() => {
        frame.scrollTop = 0
        frame.dispatchEvent(new Event('scroll'))
      })
      await waitFor(() => expect(s.mw.w.reads(conv)).toContain(10))
    } finally {
      setAutoFrame(null)
      undo()
    }
  })
})

// PR の前のレビューで見つかった場面（表 4）。
describe('レビューで見つかった場面（表 4）', () => {
  it('スレッドを開いている間に返信が届く：会話が見えるまで未読のまま。「←」で一番下が見えたら既読：境目/B30', async () => {
    const s = await open(MID, ['/w/3/c/7', '/w/3/c/8?thread=2'])
    await screen.findByText('返信1')
    await settle()
    s.mw.w.thread?.replies.push({ ...mk(5, jiro), id: 1005, parent_id: 2, body: '返信5' })
    if (s.mw.w.thread !== null) {
      s.mw.w.thread.lastSeq = 5
    }
    // 返信が入った時の知らせは「変わった」だけ。会話の通し番号は 5 まで進む（本流に新しい行はない）。
    // スレッドの列は、親が変わった（返信の数が増えた）ことを見て、返信の新しい分を取り直す。
    const parent = { ...(s.mw.w.msgs[8]?.[1] ?? mk(2, jiro)), change_seq: 1, reply_count: 3 }
    s.mw.w.on('GET /api/workspaces/3/conversations/8/messages?changed_after=0', () => json(200, { messages: [parent], has_more: false, last_change: 1, last_seq: 5 }))
    s.mw.w.lastSeqAfter = 5
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 8, change: 1 })
    await waitFor(() => expect(seen('.ws-thread')[0]?.textContent).toContain('返信5'))
    await settle()
    check(s)
    expect(s.mw.w.reads(8), '返信を読んだだけでは既読にしない（Q-154）').toEqual([])
    await s.user.click(back() as HTMLElement)
    await waitFor(() => expect(s.mw.w.reads(8)).toContain(5))
  })

  it('会話の上のほうを読んでいてスレッドを開き、新着が届いて「←」で戻る：既読にしない：境目/B31', async () => {
    const undo = installFakeLayout()
    try {
      setAutoFrame({ clientHeight: 200, defaultLeaf: 30 })
      const s = await open(MID, ['/w/3/c/7'])
      s.conv = 8
      s.mw.w.readSeq[8] = 4
      await pushTo('/w/3/c/8')
      await waitFor(() => expect(repliesButton()).toBeInTheDocument())
      await settle()
      const frame = document.querySelector<HTMLElement>('.ws-main .ws-messages') as HTMLElement
      const f = createFakeFrame({ adopt: frame, clientHeight: 200, defaultLeaf: 30 })
      Object.defineProperty(frame, 'clientHeight', { configurable: true, get: () => (frame.closest('[hidden]') !== null ? 0 : 200) })
      act(() => {
        frame.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }))
        frame.scrollTop = -120
        frame.dispatchEvent(new Event('scroll'))
      })
      await settle()
      expect(f.fromBottom(), '準備：上のほうを読んでいる').toBeGreaterThan(40)
      await pressReplies(s)
      await settle()
      const list = s.mw.w.msgs[8] ?? []
      list.push(mk(5, jiro))
      push({ type: 'message', workspace_id: 3, conversation_id: 8, seq: 5 })
      await settle()
      await s.user.click(back() as HTMLElement)
      await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
      await settle()
      expect(f.fromBottom(), '準備：まだ上のほうにいる').toBeGreaterThan(40)
      expect(Math.max(0, ...s.mw.w.reads(8)), '見えていない新着を既読にしない').toBeLessThanOrEqual(4)
    } finally {
      setAutoFrame(null)
      undo()
    }
  })

  const image = { ...mk(5, jiro), parent_id: null, reply_count: 0, last_reply_at: null, reactions: [], mentions: [], mentions_channel: false, reply_mentions_me: false, attachments: [{ id: 101, kind: 'image', content_type: 'image/png', size_bytes: 1234, file_name: 'photo.png', width: 640, height: 360 }] }
  it.each([
    ['メンバーの窓', 'B32', '/w/3/c/11', /^メンバー \d+ 人/, /のメンバー/],
    ['画像を大きく見る', 'B33', '/w/3/c/8', 'photo.png を大きく見る', /^photo\.png/],
    ['「DM を始める」の窓', 'B34', '/w/3/c/8', 'DM を始める', 'DM を始める'],
  ] as const)('%s を中くらいの幅で開いて Esc：閉じて、開いたボタンへ戻る：境目/%s', async (_name, _id, at, opener, dialog) => {
    const w = installWidth(MID)
    const mw = makeMobileWorld()
    mw.w.channels = [...mw.w.channels, { id: 11, kind: 'channel', name: 'secret', is_private: true, is_general: false, joined: true, member_count: 2 }]
    mw.w.msgs[8] = [...(mw.w.msgs[8] ?? []), image]
    renderMobile(['/w/3/c/7', at])
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: opener })
    await user.click(button)
    await screen.findByRole('dialog', { name: dialog })
    expect(document.activeElement?.closest('[role="dialog"]') ?? null, 'フォーカスは窓の中').not.toBeNull()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settle()
    expect(screen.getByRole('button', { name: opener })).toHaveFocus()
    checkPanes(w.now)
    expect(inertLeft()).toBe(0)
  })
})

describe('出来事を混ぜて続ける（段 5）', () => {
  for (let seed = FROM; seed < FROM + SEEDS; seed += 1) {
    it(`種 ${seed}`, async () => {
      const rand = rng(seed)
      const pick = <T,>(list: T[]): T => list[Math.floor(rand() * list.length)] as T
      const st = pick(STATES)
      const s = await st.start(rand() < 0.5 ? 'made' : 'reverse')
      const log = [st.name]
      for (let i = 0; i < 8; i += 1) {
        const at = currentLocation()
        // 退出は、そのあとに続くものがないので混ぜない。会話を離れた・DM を消す形も、ここでは混ぜない。
        const e = pick(EVENTS.filter((x) => x.id !== 'E12' && x.id !== 'E9' && (x.id !== 'E7' || /thread=/.test(at)) && (x.id !== 'E11' || modal() === null)))
        log.push(e.name)
        try {
          await e.run(s)
          check(s)
        } catch (error) {
          throw new Error(`${log.join(' → ')}\n${String(error)}`, { cause: error })
        }
        if (!/^\/w\/3\/c\/8/.test(currentLocation()) && rand() < 0.7) {
          await pushTo('/w/3/c/8')
          await waitFor(() => expect(inMain().getByRole('button', { name: /返信 2 件/ })).toBeInTheDocument())
          await settle()
          log.push('会話 8 へ戻る')
          check(s)
        }
        if (/^\/w\/3\/c\/8$/.test(currentLocation()) && rand() < 0.6 && modal() === null && editBox() === null) {
          await pressReplies(s)
          log.push('スレッドを開く')
          check(s)
        }
      }
    }, 20_000)
  }
})
