import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isCovered } from './lib/cover.ts'
import { openPartCount } from './lib/outsidePress.ts'
import { forgetPresses, recountFrom } from './lib/repeatPress.ts'
import { insertRange, noteFieldPressed, noteFieldUsed } from './lib/insertRange.ts'
import { ch, connect, push, settle } from './test/editWorld.tsx'
import { FakeWebSocket } from './test/fakeWebSocket.ts'
import { passTime, pressOn, stoppedPresses, unwatchPresses, watchPresses } from './test/pressWatch.ts'
import { browserBack, currentLocation, browserPush, json, renderApp, simulateLogoutInOtherTab } from './test/helpers.tsx'
import { jiroUser, mainItems, mainRowWith, makeThreadWorld, noticeOf, POST_MSGS, queryThreadColumn, rep, replyRowWith, threadColumn, tmk, type ThreadWorld, type TMsg } from './test/threadWorld.tsx'

// 名前の札・メンションの候補を重ねて出す（docs/matrix-float-card.md）。テストの名前の終わりは、一覧の「行/列」か「行」。

// 数え直し（recountFrom）は、本物のまま、呼ばれた回数だけを数える。
vi.mock('./lib/repeatPress.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/repeatPress.ts')>()
  return { ...real, recountFrom: vi.fn(real.recountFrom) }
})

type Device = { alone?: boolean; coarse?: boolean }
let device: Device = {}
const lists: Set<() => void>[] = []
const matches = (query: string) => query.split(',').some((part) => { const q = part.trim(); return (q === '(max-width: 1099px)' && device.alone === true) || (q === '(any-pointer: coarse)' && device.coarse === true) || q === '(hover: hover)' })
function installDevice(d: Device) {
  device = d
  lists.length = 0
  vi.stubGlobal('matchMedia', (query: string) => {
    const fns = new Set<() => void>()
    lists.push(fns)
    return { get matches() { return matches(query) }, media: query, addEventListener: (_: string, fn: () => void) => fns.add(fn), removeEventListener: (_: string, fn: () => void) => fns.delete(fn) }
  })
}
async function setDevice(d: Device) {
  device = d
  await act(async () => { for (const l of lists) for (const fn of [...l]) fn() })
}

const saburo = { id: 9, display_name: '高橋 三郎' }
const PEOPLE = [{ id: 1, login_id: 'taro', display_name: '山田 太郎' }, { id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }, { id: 9, login_id: 'saburo', display_name: '高橋 三郎' }]
let people = PEOPLE
let user: ReturnType<typeof userEvent.setup>
let w: ThreadWorld
let dmAnswer: (() => Promise<Response>) | null = null
let dmPosts = 0
let reacts = 0
let release: (r: Response) => void = () => {}
const wait = () => new Promise<Response>((ok) => { release = ok })

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear()
  people = PEOPLE; dmPosts = 0; reacts = 0; dmAnswer = wait
  user = userEvent.setup()
})
afterEach(() => { unwatchPresses(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear() })

async function open(thread = true, d: Device = {}, messages?: TMsg[]) {
  installDevice(d)
  w = makeThreadWorld({
    messages: messages ?? [tmk(1), rep(1101, 1), rep(1102, 1, { user: saburo }), tmk(2), tmk(3, { user: jiroUser }), tmk(4, { user: saburo })],
    channels: [ch(7, 'general', { general: true }), ch(8, 'random')], dms: [],
  })
  for (const m of w.msgs as (TMsg & { reactions?: unknown[] })[]) m.reactions = [{ emoji: '👍', count: 1, mine: false, users: [jiroUser] }]
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (/\/conversations\/\d+\/members$/.test(url)) return json(200, { members: people, candidates: [] })
    if (/\/api\/workspaces\/3\/dms$/.test(url) && init?.method === 'POST') { dmPosts++; return (dmAnswer as () => Promise<Response>)() }
    const hit = /\/messages\/(\d+)\/reactions\/(add|remove)$/.exec(url)
    if (hit !== null) { reacts++; return json(200, { message: { ...(w.find(Number(hit[1])) as TMsg), reply_count: 0, last_reply_at: null }, changed: true }) }
    return inner(input, init)
  })
  renderApp(thread ? '/w/3/c/7?thread=1' : '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  if (thread) await waitFor(() => expect(replyRowWith('返信1101')).toBeTruthy())
  await connect()
  await settle()
}

const card = () => document.querySelector<HTMLElement>('.member-card')
const cards = () => document.querySelectorAll('.member-card').length
const nameIn = (row: Element) => row.querySelector('.msg-name-button') as HTMLElement
const list = () => document.querySelector<HTMLElement>('.mention-suggest')
const options = () => [...document.querySelectorAll<HTMLElement>('.mention-option')]
const chosen = () => options().findIndex((o) => o.getAttribute('aria-selected') === 'true')
const at = () => document.activeElement as HTMLElement
const lost = () => at() === null || at() === document.body
const composer = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'メッセージ' })
const reply = () => within(threadColumn()).getByRole<HTMLTextAreaElement>('textbox', { name: '返信' })
const blank = () => document.querySelector('.ws-main .msg-body') as Element // フォーカスを取らない所は、下で行の外の見出しも使う
// 押してもフォーカスを取らない所：自分も外側も、フォーカスを受けない要素。
const heading = () => { const el = [...document.querySelectorAll('body *')].find((e) => e.children.length === 0 && e.textContent !== '' && e.closest('[tabindex], button, a, input, textarea, label, [hidden], script, style') === null); if (el === undefined) throw new Error('そういう所がない'); return el }
const idIn = (o: Element | undefined) => (o?.querySelector('.mention-option-id')?.textContent ?? '').slice(1) + ' '
const reaction = (row: Element) => row.querySelector('button[data-reaction]') as HTMLElement
const touch = (el: Element, type: 'pointerDown' | 'pointerUp' | 'pointerCancel') => fireEvent[type](el, { pointerType: 'touch', pointerId: 5, isPrimary: true, bubbles: true })
async function change(fn: () => void) { fn(); push(noticeOf(w)); await settle(150) }
async function arrive(seq: number) {
  const add = (() => { const m = Object.assign(tmk(seq, { user: jiroUser }), { reactions: [] }); w.lastChange += 1; m.change_seq = w.lastChange; w.msgs.push(m) }); add(); push({ type: 'message', workspace_id: 3, conversation_id: 7, seq }); await settle(200)
  expect(mainRowWith(`本文${seq}`)).toBeTruthy()
}
const gone = () => { expect(card()).toBeNull(); expect(list()).toBeNull(); expect(isCovered()).toBe(false); expect(openPartCount()).toBe(0) }

// ---- 表 1：札 ----
type C = 'C1' | 'C2' | 'C3' | 'C4' | 'C5'
const ALL: C[] = ['C1', 'C2', 'C3', 'C4', 'C5']
const row = (c: C) => (c === 'C2' ? mainRowWith('本文2') : c === 'C5' ? replyRowWith('返信1101') : mainRowWith('本文3'))
const idOf = (c: C) => (c === 'C2' ? 2 : c === 'C5' ? 1101 : 3)
const other = (c: C) => (c === 'C5' ? replyRowWith('返信1102') : mainRowWith('本文4'))
const send = () => (card() as HTMLElement).querySelector('button.primary') as HTMLElement
// 失敗の文は、札の中ではなく、上の知らせの枠に出る（L-203 の段 13）。札は開いたまま、高さも中身も変わらない。
async function shownInFrame() {
  const frame = await screen.findByRole('region', { name: '離れたあとの知らせ' })
  expect(frame.textContent).toContain('DM を始められませんでした')
  expect(within(card() as HTMLElement).queryByRole('alert')).toBeNull()
  expect(cards()).toBe(1)
}
async function enter(c: C, d: Device = {}) {
  await open(true, d)
  await user.click(nameIn(row(c)))
  await settle()
  expect(cards()).toBe(1)
  if (c === 'C3' || c === 'C4') { await user.click(send()); await settle(); expect(card()?.textContent).toContain('開いています…') }
  if (c === 'C4') { await act(async () => release(json(500, {}))); await settle(); await shownInFrame() }
  await new Promise((r) => setTimeout(r, 520)) // 続けて押した 2 回目と見なされる間を過ごす
  expect(isCovered()).toBe(true)
}
const onName = (c: C) => expect(at()).toBe(nameIn(row(c)))
const closes = gone
// Esc だけは、返事待ち（C3）に効かない（U-05 ①）。
const escapes = (c: C) => { if (c === 'C3') expect(cards()).toBe(1); else gone() }
const stays = () => { expect(cards()).toBe(1); expect(isCovered()).toBe(true) }

const T1: [string, string, (c: C) => Promise<void>, Device?][] = [
  ['E1a', 'フォーカスを取らない所を押す', async (c) => {
    await user.click(heading()); await settle(); closes(); onName(c)
  }],
  ['E1b', 'フォーカスを取る所（入力欄）を押す', async () => { await user.click(composer()); await settle(); closes(); expect(at()).toBe(composer()) }],
  ['E2', '外のリアクションを押す：1 回で動く', async () => { await user.click(reaction(mainRowWith('本文1'))); await settle(); closes(); expect(reacts).toBe(1); expect(lost()).toBe(false) }],
  ['E3', '同じ列の別の表示名を押す：そちらの札に替わる', async (c) => {
    await user.click(nameIn(other(c))); await settle(); stays()
    expect(other(c).contains(card())).toBe(true)
  }],
  ['E4', '開いた表示名をもう一度押す', async (c) => { await user.click(nameIn(row(c))); await settle(); closes(); expect(lost()).toBe(false) }],
  ['E5', '札の中（名前の所）を押す：閉じない', async () => { await user.click((card() as HTMLElement).querySelector('.member-card-head') as Element); await settle(); stays() }],
  ['E6', '外を長く押す（離す前）：置いた瞬間に閉じる', async () => { touch(blank(), 'pointerDown'); await act(async () => {}); closes(); touch(blank(), 'pointerUp') }],
  ['E7', '外から指でスクロール：閉じ、表示名へ戻る', async (c) => { const el = blank(); touch(el, 'pointerDown'); touch(el, 'pointerCancel'); fireEvent.touchEnd(el); await settle(); closes(); onName(c) }],
  ['E8', '外を右クリック', async () => { await user.pointer({ keys: '[MouseRight]', target: blank() }); await settle(); closes(); expect(lost()).toBe(false) }],
  ['E9', '指を外に置いたまま、マウスで外を押す：最初の指で閉じる', async () => { touch(blank(), 'pointerDown'); await act(async () => {}); closes(); await user.click(reaction(mainRowWith('本文1'))); await settle(); expect(reacts).toBe(1); touch(blank(), 'pointerUp'); closes(); expect(lost()).toBe(false) }],
  ['E10', '離した合図が届かない：閉じる', async () => { fireEvent.pointerDown(blank(), { pointerType: 'mouse', isPrimary: true }); await settle(); closes() }],
  ['E12', '「メッセージを送る」を続けて 2 回押す：頼みは 1 回', async (c) => {
    const before = dmPosts
    if (c === 'C2') { expect((card() as HTMLElement).querySelector('button')).toBeNull(); return }
    await user.dblClick(send()); await settle()
    expect(dmPosts - before).toBe(c === 'C3' ? 0 : 1); stays()
  }],
  ['E13', '札の中で Esc：札だけ閉じ、表示名へ。スレッドは開いたまま', async (c) => { if (c === 'C2') (card() as HTMLElement).focus(); else send().focus(); await user.keyboard('{Escape}'); await settle(); escapes(c); if (c !== 'C3') onName(c); expect(queryThreadColumn()).not.toBeNull() }],
  ['E54', '表示名の上で Esc：札だけ閉じる', async (c) => { nameIn(row(c)).focus(); await user.keyboard('{Escape}'); await settle(); escapes(c); onName(c); expect(queryThreadColumn()).not.toBeNull() }],
  ['E14', '札から Tab で外へ：閉じ、移った先のフォーカスを取り上げない', async (c) => { if (c === 'C2') (card() as HTMLElement).focus(); else send().focus(); await user.tab(); await settle(); closes(); expect(lost()).toBe(false); expect(at()).not.toBe(nameIn(row(c))) }],
  ['E53', '表示名から Shift+Tab で外へ：閉じる', async (c) => { nameIn(row(c)).focus(); await user.tab({ shift: true }); await settle(); closes(); expect(lost()).toBe(false); expect(at()).not.toBe(nameIn(row(c))) }],
  ['E55', 'アプリがフォーカスを移す：閉じない', async () => { act(() => composer().focus()); await settle(); stays(); expect(at()).toBe(composer()) }],
  ['E18', '新着が届く：開いたまま。フォーカスも動かない', async () => { const f = at(); await arrive(5); stays(); expect(at()).toBe(f) }],
  ['E24', '元のメッセージが消される：札も消え、フォーカスは一覧の枠へ', async (c) => { await change(() => w.deleteExt(idOf(c))); gone(); expect(at().className).toContain('ws-messages'); if (c === 'C3') { await act(async () => release(json(200, { conversation_id: 8 }))); await settle(200); expect(currentLocation()).not.toContain('/c/8') } }],
  ['E22', '窓を狭めて本流の列が隠れ、また広げる', async (c) => {
    await setDevice({ alone: true }); await settle()
    expect(cards()).toBe(1); expect(card()?.closest('[hidden]') !== null).toBe(c !== 'C5'); expect(lost()).toBe(false)
    await setDevice({}); await settle(); stays(); expect(card()?.closest('[hidden]')).toBeNull()
  }],
  ['E29', '札を開いたまま「戻る」：閉じ、フォーカスを失わない', async (c) => {
    await browserPush('/w/3/c/8'); await settle(150); await browserPush('/w/3/c/7?thread=1'); await settle(150); await waitFor(() => expect(row(c)).toBeTruthy())
    await user.click(nameIn(row(c))); await settle()
    if (c === 'C3' || c === 'C4') { await user.click(send()); await settle() }
    if (c === 'C4') { await act(async () => release(json(500, {}))); await settle() }
    stays(); await browserBack(); await settle(200); gone(); expect(lost()).toBe(false)
  }],
  ['E30', 'ほかの会話へ移る：閉じる', async () => { await browserPush('/w/3/c/8'); await settle(200); gone(); expect(lost()).toBe(false) }],
  ['E31', 'チャンネルが消される：閉じる', async () => { w.removeChannel(7); w.lastChange += 1; push({ type: 'channels', workspace_id: 3 }); push(noticeOf(w)); await settle(400); gone(); expect(lost()).toBe(false) }],
  ['E32', 'ほかのタブでログアウト：ログインの画面だけになる', async () => { w.me = null; simulateLogoutInOtherTab(1); await settle(300); gone(); await screen.findByRole('button', { name: 'ログイン' }) }],
  ['E33', '窓を離れて戻る：開いたまま', async () => { act(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')) }); await settle(); stays() }],
  ['E35', '入力欄の絵文字のボタンを押す：札は閉じ、部品が開く', async () => { await user.click(screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement); await screen.findByRole('dialog', { name: '絵文字を選ぶ' }); await settle(); expect(cards()).toBe(0) }],
  ['E36', '別の行の「…」を押す：札は閉じ、メニューが開く', async () => { await user.click(mainRowWith('本文1').querySelector('.row-dots') as HTMLElement); await settle(); expect(document.querySelector('.row-menu')).not.toBeNull(); expect(cards()).toBe(0) }, { coarse: true }],
  ['E38', 'もう一方の列の表示名を押す：そちらの札が開き、こちらは閉じる', async (c) => { await user.click(nameIn(c === 'C5' ? mainRowWith('本文3') : replyRowWith('返信1101'))); await settle(); expect(cards()).toBe(1); expect(threadColumn().querySelector('.member-card') !== null).toBe(c !== 'C5') }],
  ['E52', 'つなぎ直す：開いたまま', async () => {
    const n = FakeWebSocket.instances.length
    act(() => FakeWebSocket.instances.at(-1)?.serverClose())
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(n), { timeout: 8000 })
    await connect(); await settle(150); stays()
  }],
]
describe('表 1：札', () => {
  for (const [e, what, run, d] of T1) for (const c of ALL) it(`${what} /${e}/${c}`, async () => { await enter(c, d); await run(c) }, 15000)
})

// ---- 表 2：メンションの候補 ----
type M = 'M1' | 'M2' | 'M3'
const box = (m: M) => (m === 'M1' ? composer() : m === 'M2' ? reply() : (document.querySelector('.msg-edit textarea') as HTMLTextAreaElement))
const START: Record<M, string> = { M1: '', M2: '', M3: '本文2 ' }
// moved：ほかの会話から移ってきた形にする（「戻る」の行き先を作る）。
async function enterM(m: M, d: Device = {}, moved = false) {
  await open(true, d)
  if (moved) { await browserPush('/w/3/c/8'); await settle(150); await browserPush('/w/3/c/7?thread=1'); await settle(150); await waitFor(() => expect(mainRowWith('本文2')).toBeTruthy()) }
  if (m === 'M3' && d.coarse === true) { await user.click(mainRowWith('本文2').querySelector('.row-dots') as HTMLElement); await settle(); await user.click(screen.getByRole('menuitem', { name: '編集' })); await settle(); await new Promise((r) => setTimeout(r, 520)) } else if (m === 'M3') { const r = mainRowWith('本文2'); await user.hover(r); await user.click(within(r).getByRole('button', { name: '編集' })); await settle() }
  await user.click(box(m))
  await user.type(box(m), m === 'M3' ? ' @' : '@')
  await settle()
  expect(options().length).toBe(m === 'M2' ? 3 : 4)
  expect(isCovered()).toBe(true)
}
const text = (m: M, more = '') => expect(box(m).value).toBe(START[m] + '@' + more)
const T2: [string, string, (m: M) => Promise<void>, Device?][] = [
  ['E1', '外の何もない所を押す：閉じ、文は残る', async (m) => { await user.click(heading()); await settle(); gone(); text(m) }],
  ['E2', '外のリアクションを押す：1 回で動く', async (m) => { await user.click(reaction(mainRowWith('本文1'))); await settle(); gone(); expect(reacts).toBe(1); text(m) }],
  ['E3', '表示名を押す：候補は閉じ、札が開く', async (m) => { await user.click(nameIn(mainRowWith('本文3'))); await settle(); expect(list()).toBeNull(); expect(cards()).toBe(1); text(m) }],
  ['E4', '入力欄を押す：閉じない', async (m) => { await user.click(box(m)); await settle(); expect(list()).not.toBeNull(); text(m) }],
  ['E5a', '候補を押す：入り、フォーカスは入力欄', async (m) => { const o = options().at(-1) as HTMLElement, id = idIn(o); await user.click(o); await settle(); gone(); text(m, id); expect(at()).toBe(box(m)) }],
  ['E5b', '一覧の行でない所（スクロールバー）を押す：閉じず、フォーカスも動かない', async (m) => { await user.pointer({ keys: '[MouseLeft]', target: list() as HTMLElement }); await settle(); expect(list()).not.toBeNull(); expect(at()).toBe(box(m)) }],
  ['E6', '外を長く押す・離した合図が届かない：置いた瞬間に閉じる', async (m) => { touch(blank(), 'pointerDown'); await act(async () => {}); gone(); text(m) }],
  ['E7', '外から指でスクロール：閉じ、文と入力欄のフォーカスは残る', async (m) => { touch(blank(), 'pointerDown'); touch(blank(), 'pointerCancel'); await settle(); gone(); text(m); expect(at()).toBe(box(m)) }],
  ['E8', '外を右クリック：閉じ、文は残る', async (m) => { await user.pointer({ keys: '[MouseRight]', target: blank() }); await settle(); gone(); text(m) }],
  ['E9', '指を外に置いたまま、マウスで外を押す：最初の指で閉じ、押した物は動く', async () => { touch(blank(), 'pointerDown'); await act(async () => {}); gone(); await user.click(reaction(mainRowWith('本文1'))); await settle(); expect(reacts).toBe(1) }],
  ['E12', '候補を続けて 2 回押す：2 回目は下の物に届かない', async (m) => {
    const o = options().at(-1) as HTMLElement, id = idIn(o)
    watchPresses()
    await pressOn(o, { clientX: 50, clientY: 60 })
    await pressOn(reaction(mainRowWith('本文1')), { clientX: 50, clientY: 60 })
    await settle(); expect(reacts).toBe(0); text(m, id)
  }],
  ['E13', 'Esc：候補だけ閉じる。続けて打っても開かない', async (m) => { await user.keyboard('{Escape}'); await settle(); gone(); text(m); expect(queryThreadColumn()).not.toBeNull(); await user.keyboard('j'); await settle(); expect(list()).toBeNull(); text(m, 'j') }],
  ['E14a', 'Tab：選んでいる候補に決まる', async (m) => { await user.keyboard('{ArrowUp}'); const id = idIn(options()[chosen()]); await user.keyboard('{Tab}'); await settle(); gone(); text(m, id); expect(at()).toBe(box(m)) }],
  ['E14b', 'Shift+Tab：入力欄を離れて閉じる', async (m) => { await user.tab({ shift: true }); await settle(); gone(); text(m); expect(lost()).toBe(false) }],
  ['E15', 'Enter：決まる。送らない', async (m) => { await user.keyboard('{ArrowUp}'); const id = idIn(options()[chosen()]); await user.keyboard('{Enter}'); await settle(); gone(); text(m, id); expect(w.count(POST_MSGS)).toBe(0); expect(w.count(/\/edit$/)).toBe(0) }],
  ['E16', '上下：行ったり来たりし、端で回る', async () => { const n = options().length; while (chosen() > 0) await user.keyboard('{ArrowUp}'); await user.keyboard('{ArrowUp}'); expect(chosen()).toBe(n - 1); await user.keyboard('{ArrowDown}'); expect(chosen()).toBe(0); await user.keyboard('{ArrowDown}'); expect(chosen()).toBe(1) }],
  ['E17', '打つ：絞られ、0 人で閉じ、消すとまた出る', async (m) => { await user.keyboard('sab'); await settle(); expect(options()).toHaveLength(1); await user.keyboard('x'); await settle(); gone(); await user.keyboard('{Backspace}'); await settle(); expect(options()).toHaveLength(1); text(m, 'sab') }],
  ['E18', '新着が届く：開いたまま', async (m) => { await arrive(5); expect(list()).not.toBeNull(); expect(isCovered()).toBe(true); expect(at()).toBe(box(m)); text(m) }],
  ['E22', '窓を狭めて本流の列が隠れる：画面に残らない', async (m) => { await setDevice({ alone: true }); await settle(); if (m === 'M2') { expect(list()).not.toBeNull(); expect(list()?.closest('[hidden]')).toBeNull() } else gone(); expect(lost()).toBe(false) }],
  ['E24', '編集中・ほかのメッセージが消される', async (m) => { await change(() => w.deleteExt(2)); if (m === 'M3') { gone(); expect(lost()).toBe(false) } else { expect(list()).not.toBeNull(); text(m) } }],
  ['E27', '候補の人が増える：選んでいる人は変わらない', async () => { await user.keyboard('{ArrowUp}'); const was = options()[chosen()]?.textContent, n = options().length; people = [...PEOPLE, { id: 8, login_id: 'aaa', display_name: 'あ' }]; push({ type: 'channels', workspace_id: 3 }); push({ type: 'members', workspace_id: 3 }); await settle(900); expect(options()).toHaveLength(n + 1); expect(options()[chosen()]?.textContent).toBe(was) }],
  ['E29', '「戻る」で移る：閉じる', async () => { expect(list()).not.toBeNull(); await browserBack(); await settle(200); gone(); expect(lost()).toBe(false) }],
  ['E30', 'ほかの会話へ移る：閉じる', async () => { await browserPush('/w/3/c/8'); await settle(200); gone(); expect(lost()).toBe(false) }],
  ['E31', 'チャンネルが消される：閉じる', async () => { w.removeChannel(7); w.lastChange += 1; push({ type: 'channels', workspace_id: 3 }); push(noticeOf(w)); await settle(400); gone(); expect(lost()).toBe(false) }],
  ['E32', 'ほかのタブでログアウト：ログインの画面だけになる', async () => { w.me = null; simulateLogoutInOtherTab(1); await settle(300); gone(); await screen.findByRole('button', { name: 'ログイン' }) }],
  ['E33', '窓を離れる：閉じ、文は残る。続きを打つとまた出る', async (m) => { fireEvent.blur(box(m), { relatedTarget: null }); act(() => window.dispatchEvent(new Event('blur'))); await settle(); gone(); text(m); await user.keyboard('j'); await settle(); expect(options()).toHaveLength(1) }],
  ['E35', '入力欄の絵文字のボタンを押す：候補は閉じ、部品が開く', async (m) => { await user.click(screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement); await screen.findByRole('dialog', { name: '絵文字を選ぶ' }); await settle(); expect(list()).toBeNull(); text(m) }],
  ['E36', '別の行の「…」を押す：候補は閉じ、メニューが開く', async (m) => { await user.click(mainRowWith('本文1').querySelector('.row-dots') as HTMLElement); await settle(); expect(document.querySelector('.row-menu')).not.toBeNull(); expect(list()).toBeNull(); text(m) }, { coarse: true }],
  ['E45', 'カーソルが言葉の外へ動く：閉じる', async (m) => { box(m).setSelectionRange(0, 0); fireEvent.select(box(m)); fireEvent.keyUp(box(m), { key: 'Home' }); fireEvent.click(box(m)); await settle(); gone(); text(m) }],
  ['E52', 'つなぎ直す：開いたまま', async (m) => {
    const n = FakeWebSocket.instances.length
    act(() => FakeWebSocket.instances.at(-1)?.serverClose())
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(n), { timeout: 8000 })
    await connect(); await settle(150); expect(list()).not.toBeNull(); text(m)
  }],
]
describe('表 2：メンションの候補', () => {
  for (const [e, what, run, d] of T2) for (const m of ['M1', 'M2', 'M3'] as M[]) it(`${what} /${e}/${m}`, async () => { await enterM(m, d, e === 'E29'); await run(m) }, 15000)
})

// jsdom は箱の高さを計算しないので、書いてある決まりを見る（実物の高さは、本物のブラウザーで測った）。
describe('高さの上限（L-191 の問 58）', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replaceAll('\r\n', '\n').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }))
  const values = (name: string, prop: string) =>
    rules.filter((r) => r.selector.split(',').some((s) => s.trim().split(/[\s:]/)[0] === name && !/\s/.test(s.trim()))).flatMap((r) => [...r.body.matchAll(new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+);`, 'g'))].map((m) => m[1]))

  it('札は 360px、候補は 280px。どちらも、使える高さ（--room）がそれより低ければ低くなる', () => {
    expect(values('.float-box', 'max-height')).toEqual(['min(var(--tall, 280px), var(--room, var(--tall, 280px)))'])
    expect(values('.member-card', '--tall')).toEqual(['360px'])
    expect(values('.mention-suggest', '--tall')).toEqual([])
    // 自分の max-height を持つと、上の決まりが効かなくなる。
    expect([...values('.member-card', 'max-height'), ...values('.mention-suggest', 'max-height')]).toEqual([])
  })
})

// ---- 表 3：境目・返事・入力欄の覚え ----
const outsideBlur = (type: string, target: EventTarget, init: Record<string, unknown> = {}) => target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), init))
function field() { const t = document.createElement('textarea'); t.value = 'あいう'; document.body.append(t); t.setSelectionRange(0, 0); return t }
describe('表 3', () => {
  it('返事が成功：札は閉じ、DM へ移る /B1', async () => { await enter('C3'); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(200); gone(); expect(dmPosts).toBe(1); await waitFor(() => expect(currentLocation()).toContain('/c/8')) })
  it('返事待ちに外の入力欄へ打つ → 返事が成功 → 続けて打って送る：移らず、元の会話に全部入る /B2', async () => { await enter('C3'); await user.click(composer()); await user.keyboard('abc'); const reads = w.count(/GET .*workspaces\/3$/); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(300); expect(currentLocation()).not.toContain('/c/8'); expect(w.count(/GET .*workspaces\/3$/)).toBeGreaterThan(reads); await user.keyboard('def{Enter}'); await settle(200); expect(w.posts().map((p) => p.body)).toEqual(['abcdef']); expect(w.callsTo(/POST .*conversations\/8\/messages/)).toHaveLength(0) })
  it('返事待ちに外の入力欄へ打つ → 返事が失敗：離れたあとの知らせに理由が出て、打った文は残る /B17', async () => { await enter('C3'); await user.click(composer()); await user.keyboard('abc'); await act(async () => release(json(500, {}))); await settle(200); expect(screen.getByText(/鈴木 次郎さんとの DM を始められませんでした.+/)).toBeTruthy(); expect(composer().value).toBe('abc') })
  it('返事待ちに元のメッセージが消え、次の札でも送る → 1 つ目の返事が届く：2 つ目は返事待ちのまま、頼みは増えない /B18', async () => { await enter('C3'); const first = release; await change(() => w.deleteExt(3)); await user.click(nameIn(mainRowWith('本文4'))); await settle(); await user.click(send()); await settle(); const n = dmPosts; await act(async () => first(json(500, {}))); await settle(); expect(card()?.textContent).toContain('開いています…'); expect(screen.getByText(/鈴木 次郎さんとの DM を始められませんでした/)).toBeTruthy(); await user.click(send()); await settle(); expect(dmPosts).toBe(n) })
  it('すぐ失敗して、0.5 秒以内に同じ場所を押し直す：もう一度頼む /B19', async () => { await open(); await user.click(nameIn(mainRowWith('本文3'))); await settle(); dmAnswer = () => Promise.resolve(json(500, {})); const co = { clientX: 40, clientY: 40 }; await user.pointer({ keys: '[MouseLeft]', target: send(), coords: co }); await settle(); await user.pointer({ keys: '[MouseLeft]', target: send(), coords: co }); await settle(); expect(dmPosts).toBe(2) })
  it('成功して札が消えた 0.5 秒以内に、同じ場所をもう一度押す：下の物に届かない /B20', async () => { watchPresses(); await open(); await user.click(nameIn(mainRowWith('本文3'))); await settle(); const co = { clientX: 40, clientY: 40 }; await pressOn(send(), co); await act(async () => release(json(200, { conversation_id: 8 }))); let hit = 0; document.body.addEventListener('click', () => { hit++ }, { once: true }); await pressOn(document.querySelector('.ws-main') as Element, co); expect(hit).toBe(0) })
  it('返事待ちに削除の確かめを開く → 返事が成功：窓は残り、移らない /B21', async () => { await enter('C3'); const r = mainRowWith('本文2'); await user.hover(r); await user.click(within(r).getByRole('button', { name: '削除' })); await settle(); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(300); expect(document.body.textContent).toMatch(/削除しますか/); expect(currentLocation()).not.toContain('/c/8') })
  it('返事待ちにほかの会話へ移る → 返事が成功：連れ戻さない /B3', async () => { await enter('C3'); await browserPush('/w/3/c/8'); await settle(150); gone(); await act(async () => release(json(200, { conversation_id: 7 }))); await settle(200); expect(document.querySelector('.ws-main')?.textContent).toContain('random') })
  it('返事待ちに元のメッセージが消される → 次の札は開ける /B4', async () => { await enter('C3'); await change(() => w.deleteExt(3)); gone(); await user.click(nameIn(mainRowWith('本文4'))); await settle(); expect(cards()).toBe(1) })
  it('失敗のあと、もう一度押せる /B5', async () => { await enter('C4'); await user.click(send()); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(200); gone(); expect(dmPosts).toBe(2) })
  it('札を開いて 1 回も触らずに外の表示名を続けて押しても、札は 1 つだけ /B6', async () => { await open(); for (const t of ['本文3', '本文4', '本文3']) { await user.click(nameIn(mainRowWith(t))); await settle() } expect(cards()).toBe(1); expect(mainRowWith('本文3').contains(card())).toBe(true) })
  it('入力欄を押して離した合図が届かない → 別の所を押す → Tab で入る：文の最後 /B7', () => { const t = field(); noteFieldPressed(t); outsideBlur('pointerdown', document.body, { isPrimary: true }); noteFieldUsed(t); expect(t.selectionStart).toBe(3); t.remove() })
  it('同じく → キーを押して入る：文の最後 /B8', () => { const t = field(); noteFieldPressed(t); outsideBlur('keydown', document.body); noteFieldUsed(t); expect(t.selectionStart).toBe(3); t.remove() })
  it('同じく → 窓を離れて戻って入る：文の最後 /B9', () => { const t = field(); noteFieldPressed(t); window.dispatchEvent(new Event('blur')); noteFieldUsed(t); expect(insertRange(t)).toEqual({ start: 3, end: 3 }); t.remove() })
  it('同じく → タブを離れて戻って入る：文の最後 /B10', () => { const t = field(); noteFieldPressed(t); document.dispatchEvent(new Event('visibilitychange', { bubbles: true })); noteFieldUsed(t); expect(t.selectionStart).toBe(3); t.remove() })
  it('ふつうに押して入る（前の欄のフォーカスが外れる・まねの mousedown が続く）：カーソルを動かさない /B11', () => { const t = field(), other2 = field(); noteFieldPressed(t); outsideBlur('pointerdown', t, { isPrimary: true }); outsideBlur('pointerup', t, { isPrimary: true }); noteFieldPressed(t); other2.dispatchEvent(new FocusEvent('blur')); noteFieldUsed(t); expect(t.selectionStart).toBe(0); t.remove(); other2.remove() })
  it('2 本目の指が別の所に触れても、押して入った扱いのまま /B12', () => { const t = field(); noteFieldPressed(t); outsideBlur('pointerdown', document.body, { isPrimary: false }); noteFieldUsed(t); expect(t.selectionStart).toBe(0); t.remove() })
  it('札と編集の候補は一覧の中身に付けて重ね、入力欄の候補は画面に固定する。DOM の場所は変えない /B13', async () => { await enterM('M3'); expect(list()?.style.position).toBe('absolute'); expect(mainRowWith('本文2').contains(list())).toBe(true); await user.click(nameIn(mainRowWith('本文3'))); await settle(); expect(card()?.style.position).toBe('absolute'); expect(mainRowWith('本文3').contains(card())).toBe(true); await user.click(reply()); await user.type(reply(), '@'); await settle(); expect(list()?.style.position).toBe('fixed') })
  it('入力欄と返信の欄の両方で @ を打っても、出ている候補は 1 つ /B14', async () => { await enterM('M1'); await user.click(reply()); await user.type(reply(), '@'); await settle(); expect(document.querySelectorAll('.mention-suggest')).toHaveLength(1) })
  it('間の行が消えて前の行とまとまり、表示名が出なくなる：札も消え、フォーカスは一覧の枠へ /B16', async () => {
    const T0 = Date.UTC(2026, 11, 9, 3, 0), t = (k: number) => new Date(T0 + k * 1000).toISOString()
    await open(false, {}, [tmk(1, { user: jiroUser, time: t(0) }), tmk(2, { user: saburo, time: t(10) }), tmk(3, { user: jiroUser, time: t(20) })])
    await user.click(nameIn(mainRowWith('本文3'))); await settle(); expect(cards()).toBe(1)
    await change(() => w.deleteExt(2)); expect(mainRowWith('本文3').querySelector('.msg-name-button')).toBeNull(); gone(); expect(at().className).toContain('ws-messages')
  })
  it('元のメッセージが直される：開いたまま /B15', async () => { await enter('C1'); await change(() => w.editExt(3, '直した文')); expect(mainRowWith('直した文').contains(card())).toBe(true); stays() })
  it('出来事を混ぜた 300 回：重なりの届け・名簿・出ている物の数がいつも合い、打った文が変わらない /B22', async () => {
    await open(); dmAnswer = wait
    let seed = 20261229, typed = '', next = 5, fourGone = false
    const rnd = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    const steps: [string, () => Promise<void> | void][] = [
      ['名前 3', () => user.click(nameIn(mainRowWith('本文3')))], ['名前 4', () => user.click(nameIn(mainRowWith(fourGone ? '本文3' : '本文4')))], ['返信の名前', () => user.click(nameIn(replyRowWith('返信1101')))],
      ['何もない所', () => user.click(heading())], ['リアクション', () => user.click(reaction(mainRowWith('本文1')))], ['Esc', async () => { if (at().closest('.member-card, .msg-name-button[aria-expanded="true"], .ws-main .composer') !== null) await user.keyboard('{Escape}') }],
      ['Tab', async () => { if (at() !== composer()) await user.tab() }], ['Shift+Tab', () => user.tab({ shift: true })],
      ['@ を打つ', async () => { await user.click(composer()); composer().setSelectionRange(typed.length, typed.length); await user.keyboard(' @'); typed += ' @' }],
      ['指を置くだけ', () => { touch(blank(), 'pointerDown') }], ['スクロールになった', () => { touch(blank(), 'pointerCancel'); fireEvent.touchEnd(blank()) }], ['新着', async () => { if (next < 9) await arrive(next++) }],
      ['送る', async () => { const b = card()?.querySelector('button'); if (b != null) await user.click(b) }], ['返事が失敗', () => act(async () => release(json(500, {})))], ['返事が成功（離れたあと）', async () => { if (card() === null) await act(async () => release(json(200, { conversation_id: 8 }))) }], ['前のメッセージが消える', async () => { if (next === 9) { next++; await change(() => w.deleteExt(4)); fourGone = true } }], ['窓を離れて戻る', () => { act(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')) }) }],
    ]
    const log: string[] = [], seen = { card: 0, list: 0, wait: 0 }
    for (let k = 0; k < 300; k++) {
      const [name, run] = steps[rnd(steps.length)] as (typeof steps)[number]
      log.push(name); const had = cards() > 0, before = reacts; await run(); await settle(5)
      const shown = cards() + document.querySelectorAll('.mention-suggest').length, why = log.slice(-8).join(' → ')
      expect(shown, why).toBeLessThanOrEqual(1); expect(isCovered(), why).toBe(shown > 0); expect(openPartCount(), why).toBe(shown); expect(composer().value, why).toBe(typed); expect(currentLocation(), why).not.toContain('/c/8'); if (name === '何もない所' || name === 'リアクション') { expect(shown, why).toBe(0); if (name === 'リアクション') expect(reacts, why).toBe(before + 1) }; if (had && name !== '指を置くだけ' && name !== 'Tab' && name !== 'Shift+Tab') expect(lost(), why).toBe(false)
      if (cards() > 0) { seen.card++; if (card()?.textContent?.includes('開いています…') === true) seen.wait++ } else if (shown > 0) seen.list++
    }
    expect(Math.min(seen.card, seen.list, seen.wait), JSON.stringify(seen)).toBeGreaterThan(5)
  }, 60000)
  it('指を外に置いたまま、フォーカスを取らない所をマウスで押す：札は閉じ、フォーカスは表示名へ /B23', async () => { await enter('C1'); touch(blank(), 'pointerDown'); await settle(5); await user.click(heading()); await settle(); touch(blank(), 'pointerUp'); await settle(); gone(); expect(at()).toBe(nameIn(mainRowWith('本文3'))) })
  it('札が開いたまま、返事待ちに入力欄へフォーカスが移って打つ → 返事が成功：移らず、元の会話に全部入る /B24', async () => { await enter('C3'); act(() => composer().focus()); await user.keyboard('abc'); const reads = w.count(/GET .*workspaces\/3$/); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(300); gone(); expect(w.count(/GET .*workspaces\/3$/)).toBeGreaterThan(reads); expect(currentLocation()).not.toContain('/c/8'); expect(at()).toBe(composer()); await user.keyboard('def'); expect(composer().value).toBe('abcdef') })
  it('返事待ちに窓を狭めて札の列が隠れ、返信の欄で打つ → 返事が成功：移らず、文は残る /B25', async () => { await enter('C3'); await setDevice({ alone: true }); await settle(); act(() => reply().focus()); await user.keyboard('abc'); await act(async () => release(json(200, { conversation_id: 8 }))); await settle(300); expect(currentLocation()).not.toContain('/c/8'); await user.keyboard('def'); expect(reply().value).toBe('abcdef') })
  it('札の中と表示名の間を Tab・Shift+Tab で行き来する：閉じない /B26', async () => { await enter('C1'); send().focus(); await user.tab({ shift: true }); await settle(); stays(); expect(at()).toBe(nameIn(mainRowWith('本文3'))); await user.tab(); await settle(); stays(); expect(card()?.contains(at())).toBe(true) })
  it('Tab のフォーカスの移動が、キーの合図より遅れて来ても閉じる。離したあとの、アプリの移動では閉じない（E14・E55）', async () => {
    await enter('C1'); send().focus(); fireEvent.keyDown(send(), { key: 'Tab' }); fireEvent.keyUp(send(), { key: 'Tab' }); act(() => composer().focus()); await settle(); stays()
    act(() => send().focus()); fireEvent.keyDown(send(), { key: 'Tab' }); fireEvent.blur(window); act(() => composer().focus()); await settle(); stays()
    act(() => send().focus()); fireEvent.keyDown(send(), { key: 'Tab' }); await settle(20); act(() => composer().focus()); await settle(); gone(); expect(at()).toBe(composer())
  })
  it('外を押したすぐあとに、窓を狭めて列が隠れる：隠れた表示名へは戻さない /B27', async () => { await enter('C1'); touch(blank(), 'pointerDown'); await settle(5); const spy = vi.spyOn(nameIn(mainRowWith('本文3')), 'focus'); act(() => at().blur()); await setDevice({ alone: true }); touch(blank(), 'pointerCancel'); fireEvent.touchEnd(blank()); await settle(); gone(); expect(spy).not.toHaveBeenCalled() })
  it('日本語の変換中の Enter では決めない：候補は出たまま、文も変わらない /B28', async () => { await enterM('M1'); fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true, keyCode: 229 }); await settle(); expect(list()).not.toBeNull(); text('M1') })
  it('返事待ちにログインが切れる：ログインの画面だけになる /B29', async () => { await enter('C3'); w.me = null; await act(async () => release(json(401, { code: 'unauthenticated', message: 'ログインしてください' }))); await settle(400); gone(); await screen.findByRole('button', { name: 'ログイン' }) })
  it('指で外を押して離した合図が届かず、しばらくして別の所を指で触る：古い表示名へ戻さない /B30', async () => { await enter('C1'); touch(blank(), 'pointerDown'); await settle(5); act(() => at().blur()); await settle(); touch(heading(), 'pointerDown'); touch(heading(), 'pointerUp'); fireEvent.click(heading(), { detail: 1, pointerType: 'touch' }); await settle(1100); expect(at()).not.toBe(nameIn(mainRowWith('本文3'))) }, 15000)
})

// ---- 数え直し（docs/matrix-double-press.md の K9）：「メッセージを送る」の返事のあとに札が消えたら、消えた時から 0.5 秒を数える ----
describe('続けて押した 2 回目：名前の札が消えた所（L-189 の K9）', () => {
  const PLACE = { clientX: 40, clientY: 40 }
  // 札の下から出てくるもの（入力欄の絵文字のボタン）。2 回目が届けば、部品が開く。
  const below = () => screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement
  const pickerOpen = () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' }) !== null
  const answer = async (r: Response) => { await act(async () => release(r)); await settle(200) }
  const lateOk = () => json(200, { conversation_id: 8 })
  const refused = () => json(500, {})
  async function openCard(text = '本文3') {
    watchPresses()
    vi.mocked(recountFrom).mockClear()
    await open()
    await user.click(nameIn(mainRowWith(text)))
    await settle()
    expect(cards()).toBe(1)
  }
  const sendAt = async () => { await pressOn(send(), PLACE); expect(dmPosts).toBeGreaterThan(0) }

  it.each([0, 450, 700])('返事が %i ミリ秒後：札が消えて 0.1 秒後に同じ場所を押しても、下のものに届かない', async (ms) => {
    await openCard(); await sendAt()
    passTime(ms)
    await answer(lateOk()); gone()
    passTime(100)
    await pressOn(below(), PLACE); await settle()
    expect(pickerOpen()).toBe(false)
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
  })
  it('札が消えて 0.5 秒を過ぎてから押せば、下のものに届く', async () => {
    await openCard(); await sendAt()
    passTime(700)
    await answer(lateOk()); gone()
    passTime(501)
    await pressOn(below(), PLACE); await settle()
    expect(pickerOpen()).toBe(true)
    expect(stoppedPresses()).toEqual([])
  })

  // 人が自分で閉じた時は、数え直さない。数え直すと、「送る」から 0.5 秒を過ぎた正しい押しを捨てる（I5）。
  it('送っている途中に、外を押して閉じる：数え直さない', async () => {
    await openCard(); await sendAt()
    passTime(600)
    await pressOn(heading(), { clientX: 400, clientY: 400 }); await settle(); gone()
    await answer(lateOk())
    expect(recountFrom).not.toHaveBeenCalled()
  })
  it('送っている途中に、Tab で外へ出て閉じる：数え直さず、同じ場所の次の押しが届く', async () => {
    await openCard(); await sendAt()
    passTime(600)
    act(() => send().focus()); await user.tab(); await settle(); gone()
    expect(recountFrom).not.toHaveBeenCalled()
    await pressOn(below(), PLACE); await settle()
    expect(pickerOpen()).toBe(true)
  })
  it('送っている途中の Esc は効かない（U-05 ①）。失敗したあとに Esc で閉じる：数え直さず、同じ場所の次の押しが届く', async () => {
    await openCard(); await sendAt()
    act(() => send().focus()); await user.keyboard('{Escape}'); await settle(); stays()
    passTime(600)
    await answer(refused()); stays()
    await user.keyboard('{Escape}'); await settle(); gone()
    expect(recountFrom).not.toHaveBeenCalled()
    await pressOn(below(), PLACE); await settle()
    expect(pickerOpen()).toBe(true)
  })

  it('失敗して札が残る間は、数え直さない。そのあとログイン切れで札ごと消える時に 1 回数え直し、ログインの画面の同じ場所を止める', async () => {
    await openCard(); await sendAt()
    await answer(refused()); stays()
    expect(recountFrom).not.toHaveBeenCalled()
    passTime(600)
    await sendAt()
    passTime(700)
    w.me = null
    await answer(json(401, { code: 'unauthenticated', message: 'ログインしてください' }))
    const login = await screen.findByRole('button', { name: 'ログイン' })
    gone()
    expect(recountFrom).toHaveBeenCalledTimes(1)
    passTime(100)
    await pressOn(login, PLACE)
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
  })

  it.each<[string, () => Promise<unknown>]>([
    ['Esc', async () => { act(() => (card() as HTMLElement).focus()); await user.keyboard('{Escape}') }],
    ['外を押す', () => pressOn(heading(), { clientX: 400, clientY: 400 })],
    ['メッセージが消される', () => change(() => w.deleteExt(2))],
  ])('自分の札（「メッセージを送る」がない）が閉じる（%s）：エラーにならず、数え直さない', async (_, close) => {
    const failed = vi.spyOn(console, 'error')
    await openCard('本文2')
    expect((card() as HTMLElement).querySelector('button')).toBeNull()
    await close(); await settle(); gone()
    expect(recountFrom).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
  })
  it('送らずに札が消える（元のメッセージが消される）：数え直さない', async () => {
    await openCard()
    await change(() => w.deleteExt(3)); gone()
    expect(recountFrom).not.toHaveBeenCalled()
  })

  it('返事を待つ間に Esc を打つ（効かない）→ 返事で札が消える：数え直して、同じ場所の 2 回目は届かない', async () => {
    await openCard(); await sendAt()
    passTime(600)
    act(() => (card() as HTMLElement).focus()); await user.keyboard('{Escape}'); await settle()
    expect(cards()).toBe(1)
    await act(async () => release(json(200, { conversation_id: 8 }))); await settle(200)
    expect(card()).toBeNull()
    passTime(100)
    await pressOn(below(), PLACE); await settle()
    expect(stoppedPresses().map((s) => s.why)).toEqual(['again'])
  })

  // 人が閉じた時は、どの閉じ方でも数え直さない。
  it.each<[string, () => Promise<unknown>]>([
    ['開いた表示名を Enter で押して閉じる', async () => { act(() => nameIn(mainRowWith('本文3')).focus()); await user.keyboard('{Enter}') }],
    ['開いた表示名を読み上げの道具で押して閉じる', async () => { fireEvent.click(nameIn(mainRowWith('本文3')), { detail: 0 }) }],
    ['別の表示名を読み上げの道具で押して、札を替える', async () => { fireEvent.click(nameIn(mainRowWith('本文4')), { detail: 0 }) }],
    ['スレッドの中の札を、返信の欄からの Esc で、スレッドごと閉じる', async () => { act(() => reply().focus()); await user.keyboard('{Escape}'); await waitFor(() => expect(queryThreadColumn()).toBeNull()) }],
    // 本物の「戻る」では、画面が変わるより先に popstate が来る（テストの履歴は出さないので、ここで出す）
    ['ブラウザーの「戻る」で移る', () => { window.dispatchEvent(new PopStateEvent('popstate')); return browserBack() }],
    ['ブラウザーの「進む」で移る', () => { window.dispatchEvent(new PopStateEvent('popstate')); return browserPush('/w/3/c/8') }],
    // 通知（OS の知らせ）を押すと、popstate も押しも来ずに移る。押した時に忘れるのは BrowserNotifier（notify.test.tsx が見る）
    ['ブラウザーの通知を押して移る', () => { forgetPresses(); return browserPush('/w/3/c/8') }],
  ])('送っている途中に、人が札を閉じる（%s）：数え直さず、同じ場所の次の押しが届く', async (how, close) => {
    await openCard()
    if (how.includes('戻る')) { await browserPush('/w/3/c/8'); await settle(150); await browserPush('/w/3/c/7'); await settle(150); await waitFor(() => expect(mainRowWith('本文3')).toBeTruthy()); await user.click(nameIn(mainRowWith('本文3'))); await settle() }
    if (how.includes('スレッドの中')) { await user.click(nameIn(replyRowWith('返信1101'))); await settle(); expect(threadColumn().contains(card())).toBe(true) }
    await sendAt()
    passTime(600)
    const before = card()
    await close(); await settle(200)
    expect(before?.isConnected).toBe(false)
    await pressOn(below(), PLACE); await settle()
    expect(stoppedPresses().map((s) => s.why)).toEqual([])
  })
})
