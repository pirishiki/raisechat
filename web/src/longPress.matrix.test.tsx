import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useRef } from 'react'
import { flushSync } from 'react-dom'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeXHR, amk, att, makeAttachWorld } from './test/attachWorld.tsx'
import { ch, connect, mk as mkE, push, server500, settle, stubNarrowScreen, type Ch, type WMsg } from './test/editWorld.tsx'
import { makeProfileWorld } from './test/profileWorld.tsx'
import { browserPush, json, renderApp } from './test/helpers.tsx'
import { pressTargetOf } from './lib/longPress.ts'
import { openPartCount, useClosesOnOutside } from './lib/outsidePress.ts'
import {
  gate,
  jiroUser,
  mainItems,
  mainRowWith,
  makeThreadWorld,
  noticeOf,
  rep,
  replyRowWith,
  taroUser,
  threadColumn,
  tmk,
  type ThreadWorld,
  type TMsg,
} from './test/threadWorld.tsx'

// 「かたまり 18 の②：長押し」の画面のテスト。
// 根拠は設計書だけ：screen-design.md の「4.10 長押し」と S-05「メッセージの操作」、requirements.md の Q-406〜Q-412・A-11・Q-96、
// features.md の F-17「誰が付けたか」。作った側のプログラム（MessagePane.tsx など）は見ていない。
// 実装はこれから作るので、多くが落ちるのが正しい。
//
// 目印（実装との約束）：
//   操作を出している行＝その li の class に msg-active。札を出している＝絵文字のボタンを包む .reaction-wrap の data-tip-open="true"。
//   指は pointerDown / pointerMove / pointerUp / pointerCancel（pointerType: 'touch'・'pen'・'mouse'）と、離したあとの click。
//   時間は vi.useFakeTimers（画面を開き終わってから偽の時計にする）。
//
// it の名前の頭：
//   「D 状態n×出来事」＝4.10「組み合わせの表」の 1 マス。
//   「W …」＝「どこを長押ししたか」の表の行。「U …」＝「誰が長押ししたか」の表の行。
//   「P …」＝4.10 の各段落の決まり。「S …」＝スレッドの列。

// ---- 道具：メッセージの形 ----

type Person = { id: number; display_name: string }
type Rx = { emoji: string; count: number; mine: boolean; users: Person[] }
type RMsg = TMsg & { reactions: Rx[] }

const ME = taroUser

function person(n: number): Person {
  return { id: 100 + n, display_name: `メンバー${n}` }
}

function R(emoji: string, ...users: Person[]): Rx {
  return { emoji, count: users.length, mine: users.some((u) => u.id === ME.id), users }
}

function withR(m: TMsg, ...reactions: Rx[]): TMsg {
  return Object.assign({}, m, { reactions }) as TMsg
}

// 他人（次郎）のメッセージ。
function others(seq: number, opts: Partial<TMsg> = {}): TMsg {
  return tmk(seq, { user: jiroUser, ...opts })
}

// ---- 道具：偽物のサーバーに、リアクションの道を足す ----

const REACT_URL = /\/messages\/(\d+)\/reactions\/(add|remove)$/
const ANY_REACT = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/(add|remove)$/
const addKey = (mid: number) => `POST /api/workspaces/3/conversations/7/messages/${mid}/reactions/add`

function rmsg(w: ThreadWorld, id: number): RMsg {
  const m = w.msgs.find((x) => x.id === id) as RMsg | undefined
  if (m === undefined) {
    throw new Error(`メッセージ ${id} がない`)
  }
  return m
}

// 人 who が emoji を付けた・取り消した。メッセージの「変わった回数」が進む。
function mutate(w: ThreadWorld, mid: number, kind: 'add' | 'remove', emoji: string, who: Person): void {
  const m = rmsg(w, mid)
  const entry = m.reactions.find((r) => r.emoji === emoji)
  const has = entry?.users.some((u) => u.id === who.id) ?? false
  if (kind === 'add') {
    if (has) {
      return
    }
    if (entry === undefined) {
      m.reactions.push({ emoji, count: 1, mine: who.id === ME.id, users: [who] })
    } else {
      entry.users.push(who)
      entry.count += 1
      entry.mine = entry.users.some((u) => u.id === ME.id)
    }
  } else {
    if (entry === undefined || !has) {
      return
    }
    entry.users = entry.users.filter((u) => u.id !== who.id)
    entry.count -= 1
    entry.mine = entry.users.some((u) => u.id === ME.id)
    if (entry.users.length === 0) {
      m.reactions = m.reactions.filter((r) => r.emoji !== emoji)
    }
  }
  w.lastChange += 1
  m.change_seq = w.lastChange
}

function installReactions(w: ThreadWorld): void {
  for (const m of w.msgs) {
    const r = m as RMsg
    r.reactions = (r.reactions ?? []).map((x) => ({ ...x, users: [...x.users] }))
  }
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const hit = method === 'POST' ? REACT_URL.exec(url) : null
    if (hit === null) {
      return inner(input, init)
    }
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { emoji: string }) : { emoji: '' }
    w.calls.push({ method, url, path: url, body })
    const override = w.overrides[`${method} ${url}`]
    if (override !== undefined) {
      const answer = await override(body, init?.signal)
      if (answer !== undefined) {
        return answer
      }
    }
    const mid = Number(hit[1])
    const m = rmsg(w, mid)
    mutate(w, mid, hit[2] as 'add' | 'remove', body.emoji, ME)
    return json(200, { message: { ...m, user: { ...m.user }, reply_count: 0, last_reply_at: null }, changed: true })
  })
}

// 外から（ほかの人・ほかの画面が）付けた・取り消した。知らせまで送る。
async function reactExt(w: ThreadWorld, mid: number, kind: 'add' | 'remove', emoji: string, who: Person = jiroUser): Promise<void> {
  mutate(w, mid, kind, emoji, who)
  push(noticeOf(w))
  await adv(100)
}

// ---- 道具：世界を開く・時計 ----

let user: ReturnType<typeof userEvent.setup>
let writeText: ReturnType<typeof vi.fn>
let vibrate: ReturnType<typeof vi.fn>
let scrollSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  // Testing Library は、偽の時計（jest の道具）が使われているときだけ、userEvent の待ちの中で時計を進める。
  // vitest では jest がないので、同じ形の道具を置いて、偽の時計の下でも userEvent が止まらないようにする。
  vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) })
  // userEvent.setup は clipboard を自分の偽物に入れ替えるので、そのあとで、こちらの偽物を置く。
  user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })
  writeText = vi.fn(() => Promise.resolve())
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  vibrate = vi.fn(() => true)
  Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate })
  scrollSpy = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollSpy })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'clipboard')
  Reflect.deleteProperty(navigator, 'vibrate')
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  Reflect.deleteProperty(document, 'elementFromPoint')
  FakeXHR.instances = []
  localStorage.clear()
  sessionStorage.clear()
})

// 時間を進める（偽の時計。小さい仕事（返事の受け取りなど）も流す）。
async function adv(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

type OpenOpts = { messages?: TMsg[]; wide?: boolean; isOwner?: boolean; channels?: Ch[]; path?: string; dms?: typeof dmWith7 }

// 画面を開き終わってから、偽の時計にする（findBy・waitFor は偽の時計と合わないため、開く所までで使い終える）。
async function open(o: OpenOpts = {}) {
  if (o.wide !== true) {
    stubNarrowScreen()
  }
  const w = makeThreadWorld({ messages: o.messages ?? [tmk(1), tmk(2), tmk(3)], isOwner: o.isOwner, channels: o.channels, dms: o.dms })
  installReactions(w)
  renderApp(o.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await connect()
  vi.useFakeTimers()
  return w
}

const row = (text: string) => mainRowWith(text)

// ---- 道具：指の操作 ----

type Finger = { id?: number; type?: 'touch' | 'pen' | 'mouse'; x?: number; y?: number }

function ptr(f: Finger): PointerEventInit {
  const id = f.id ?? 1
  return { pointerType: f.type ?? 'touch', pointerId: id, isPrimary: id === 1, clientX: f.x ?? 100, clientY: f.y ?? 100, bubbles: true }
}

function down(el: Element, f: Finger = {}) {
  fireEvent.pointerDown(el, ptr(f))
}
function move(el: Element, dx: number, dy: number, f: Finger = {}) {
  fireEvent.pointerMove(el, ptr({ ...f, x: (f.x ?? 100) + dx, y: (f.y ?? 100) + dy }))
}
function up(el: Element, f: Finger = {}) {
  fireEvent.pointerUp(el, ptr(f))
}
function cancel(el: Element, f: Finger = {}) {
  fireEvent.pointerCancel(el, ptr(f))
}

// 指を離して click まで（本物のブラウザと同じ順）。
function release(el: Element, f: Finger = {}) {
  up(el, f)
  fireEvent.click(el, { detail: 1 })
}

// 長押し：指を置いて 0.5 秒（500ms ちょうど）待つ。離さない。
async function hold(el: Element, f: Finger = {}) {
  down(el, f)
  await adv(500)
}

// 長押しして離す（click も来る）。
async function longPress(el: Element, f: Finger = {}) {
  await hold(el, f)
  release(el, f)
}

// 短く押す（0.1 秒）。ブラウザは離したあとに、マウスの合図と click も送る。
async function tap(el: Element, f: Finger = {}) {
  down(el, f)
  await adv(100)
  up(el, f)
  fireEvent.mouseDown(el)
  fireEvent.mouseUp(el)
  fireEvent.click(el, { detail: 1 })
}

// マウスが止まっている場所に、今ある要素（テストの環境は配置を計算しないので、答えを置く）。
// 本物のブラウザでは、スクロール・新しいメッセージで、止まったマウスの下の行が替わる。
function mouseRestsOn(el: Element | null) {
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => el })
}

// ---- 道具：見る所 ----

const ACTION_BOX = '[aria-label="メッセージの操作"]'

function activeCount(): number {
  return document.querySelectorAll('.msg-active').length
}
function isActive(li: HTMLElement): boolean {
  return li.classList.contains('msg-active')
}
function nameOf(b: Element): string {
  return (b.getAttribute('aria-label') ?? b.textContent ?? '').trim()
}
// 行の操作の箱の中のボタンの名前（並べ替えて）。
function opsOf(li: HTMLElement): string[] {
  return Array.from(li.querySelectorAll(`${ACTION_BOX} button`))
    .map(nameOf)
    .sort()
}
function sorted(...names: string[]): string[] {
  return [...names].sort()
}
function opButton(li: HTMLElement, name: string): HTMLElement {
  const box = li.querySelector(ACTION_BOX)
  if (box === null) {
    throw new Error('メッセージの操作の箱がない')
  }
  return within(box as HTMLElement).getByRole('button', { name })
}

const bodyOf = (li: HTMLElement) => within(li).getByText(/本文\d+/)
const timeOf = (li: HTMLElement) => li.querySelector('time') as HTMLElement
function nameButtonOf(li: HTMLElement): HTMLElement {
  return within(li).getByRole('button', { name: /鈴木 次郎/ })
}
function rx(li: HTMLElement, name: string): HTMLElement {
  return within(within(li).getByLabelText('リアクション')).getByRole('button', { name })
}
function plusOf(li: HTMLElement): HTMLElement {
  return within(within(li).getByLabelText('リアクション')).getByRole('button', { name: 'リアクションを付ける' })
}
function wrapOf(btn: HTMLElement): HTMLElement {
  const wrap = btn.closest('.reaction-wrap')
  if (wrap === null) {
    throw new Error('.reaction-wrap がない')
  }
  return wrap as HTMLElement
}
function tipOpen(btn: HTMLElement): boolean {
  return btn.closest('.reaction-wrap')?.getAttribute('data-tip-open') === 'true'
}
function tipsOpenCount(): number {
  return document.querySelectorAll('[data-tip-open="true"]').length
}
function tipText(btn: HTMLElement): string {
  const id = btn.getAttribute('aria-describedby')
  return id === null ? '' : (document.getElementById(id)?.textContent ?? '')
}
const reactCalls = (w: ThreadWorld) => w.count(ANY_REACT)

// ブラウザの長押しメニューを止めたか（contextmenu の戻り値が false＝preventDefault 済み）。
function menuStopped(el: Element): boolean {
  return !fireEvent.contextMenu(el)
}

// 添付の中のボタンなどから、メッセージの行（いちばん外側の li）をたどる。
function outerLi(el: Element): HTMLElement {
  let cur = el.closest('li') as HTMLElement
  for (;;) {
    const up = cur.parentElement?.closest('li') as HTMLElement | null | undefined
    if (up === null || up === undefined) {
      return cur
    }
    cur = up
  }
}

// いま編集の欄が開いている行（行が作り直されても探せるよう、毎回、一覧から探す）。
function editingItem(): HTMLElement | undefined {
  return mainItems().find((x) => editBoxIn(x) !== undefined)
}

// 編集の欄（書き換えられる入力）。
function editBoxIn(li: HTMLElement): HTMLElement | undefined {
  return within(li)
    .queryAllByRole('textbox')
    .find((el) => !el.hasAttribute('readonly') && !el.hasAttribute('disabled'))
}

// キーボードで Tab を押して、その行の中へ入る。
async function keyboardInto(li: HTMLElement) {
  for (let i = 0; i < 40 && !li.contains(document.activeElement); i++) {
    await user.tab()
  }
  expect(li.contains(document.activeElement)).toBe(true)
}

// 状態 2 にする：行を長押しして離す。
async function toState2(li: HTMLElement) {
  await longPress(bodyOf(li))
  expect(isActive(li)).toBe(true)
}

// 指で行を長押し → 「本文をコピー」を指で押す（状態 7 まで。返事はすぐ resolve）。
async function copyOf(li: HTMLElement) {
  await longPress(bodyOf(li))
  await tap(opButton(li, '本文をコピー'))
  await adv(50)
}

// コピーの返事を、テストが自分で resolve／reject できるようにする（状態 6 を作る）。何回目の呼び出しの返事かは calls で分ける。
function pendingClipboard() {
  const settlers: { resolve: () => void; reject: () => void }[] = []
  writeText.mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        settlers.push({ resolve: () => resolve(), reject: () => reject(new Error('断られた')) })
      }),
  )
  return {
    resolve: async (i = 0) => {
      settlers[i]?.resolve()
      await adv(50)
    },
    reject: async (i = 0) => {
      settlers[i]?.reject()
      await adv(50)
    },
  }
}

// 状態 6 にする：行を長押しして、「本文をコピー」を指で押す（返事は待たせたまま）。
async function toState6(li: HTMLElement) {
  const pc = pendingClipboard()
  await longPress(bodyOf(li))
  await tap(opButton(li, '本文をコピー'))
  await adv(20)
  expect(writeText).toHaveBeenCalledTimes(1)
  return pc
}

// 状態 7 にする：コピーできて、知らせが出ている。
async function toState7(li: HTMLElement) {
  await copyOf(li)
  expect(within(li).getByRole('status')).toHaveTextContent('本文をコピーしました。')
}

const COPIED = '本文をコピーしました。'
const COPY_FAILED = 'コピーできませんでした。'
const statusCount = () => screen.queryAllByText(COPIED).length

// 会話のチャンネルが消された（ほかの人が消した）。
async function channelGone(w: ThreadWorld) {
  w.removeChannel(7)
  w.lastChange += 1
  push({ type: 'channels', workspace_id: 3 })
  push(noticeOf(w))
  await adv(500)
}

// スレッドの列を開く（親は本文 1）。
async function openThreadFor(messages: TMsg[], o: OpenOpts = {}) {
  const w = await open({ messages, ...o })
  await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
  await adv(300)
  return w
}

// 反応のある会話（本文 2 に 👍（次郎・メンバー1）と 😀（次郎））。
function reactMessages(): TMsg[] {
  return [tmk(1), withR(tmk(2), R('👍', jiroUser, person(1)), R('😀', jiroUser)), tmk(3)]
}

// 状態 3 にする：本文 2 の 👍 を長押しして離す（click も来る）。
async function toState3(): Promise<HTMLElement> {
  const btn = rx(row('本文2'), '👍 2 人')
  await longPress(btn)
  expect(tipOpen(btn)).toBe(true)
  return btn
}

// 編集を始める（マウスで「編集」を押す）。
async function startEdit(li: HTMLElement, text?: string): Promise<HTMLElement> {
  await user.hover(li)
  await user.click(within(li).getByRole('button', { name: '編集' }))
  const box = editBoxIn(li)
  if (box === undefined) {
    throw new Error('編集の欄が出ない')
  }
  if (text !== undefined) {
    await user.clear(box)
    await user.type(box, text)
  }
  return box
}

// 本流の行がなくなる／本文が書き換わる、を相手の画面から起こす。
async function deleteExt(w: ThreadWorld, id: number) {
  w.deleteExt(id)
  push(noticeOf(w))
  await adv(100)
}
async function editExt(w: ThreadWorld, id: number, body: string) {
  w.editExt(id, body)
  push(noticeOf(w))
  await adv(100)
}

// 別の会話へ移って、戻る。
async function leave() {
  await browserPush('/w/3/c/8')
  await adv(200)
}
async function comeBack() {
  await browserPush('/w/3/c/7')
  await adv(300)
}

// 消されたが返信が残っている親＋返信。
function deletedParent(): TMsg[] {
  return [tmk(1, { deleted: true, body: '' }), rep(1001, 1)]
}

// ===========================================================================
// D. 組み合わせの表（4.10「いまの状態 × 起きた出来事」）。1 マス 1 本
// ===========================================================================

describe('D 状態0（何もない）', () => {
  it('D 状態0×指を置く（行）— 状態 1 へ：置いた直後（0.5 秒前）は出ていない。0.5 秒たって初めて出る', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    expect(isActive(li)).toBe(false)
    await adv(400)
    expect(isActive(li)).toBe(true)
  })

  it.todo('D 状態0×0.5秒たつ — 起こりえない：指を押していないので、時間を数えるものがない（1 から来る）')
  it.todo('D 状態0×10px以上動く・スクロール — 起こりえない：指を押していないので、動かす指がない（スクロールは今どおりブラウザの仕事）')

  it('D 状態0×指を離す — 短い押し：何も出さない（0.1 秒置いて離し、click まで来ても出ない）', async () => {
    await open()
    const li = row('本文2')

    await tap(bodyOf(li))

    expect(isActive(li)).toBe(false)
    expect(activeCount()).toBe(0)
  })

  it.todo('D 状態0×2本目の指 — 起こりえない：1 本目の指がないので、2 本目にならない（1 本目として扱うのは「指を置く」の列）')

  it('D 状態0×ほかの所を短く押す — 何もしない（入力欄を短く押しても何も出ない）', async () => {
    await open()
    const box = screen.getByRole('textbox', { name: 'メッセージ' })

    await tap(box)

    expect(activeCount()).toBe(0)
    expect(tipsOpenCount()).toBe(0)
  })

  it('D 状態0×その行が消される — 今の決まり：行が一覧から消え、何も出ない', async () => {
    const w = await open()
    await deleteExt(w, 2)

    expect(() => row('本文2')).toThrow()
    expect(activeCount()).toBe(0)
  })

  it('D 状態0×その行が書き換わる — 今の決まり：本文が新しくなるだけで、何も出ない', async () => {
    const w = await open()
    await editExt(w, 2, '新しい本文')

    expect(within(screen.getByRole('list', { name: 'メッセージの一覧' })).getByText(/新しい本文/)).toBeInTheDocument()
    expect(activeCount()).toBe(0)
  })

  it('D 状態0×別の会話・スレッドへ移る — 今の決まり：何も出ないまま。戻っても出ていない', async () => {
    await open()
    await leave()
    expect(activeCount()).toBe(0)
    await comeBack()

    expect(activeCount()).toBe(0)
  })

  it('D 状態0×キーボードで行に入る — 操作を出す（行に入れて、操作のボタンが行の中にある。「出す」の見た目は CSS の :focus-visible で、jsdom では測れない）', async () => {
    await open()
    const li = row('本文2')

    await keyboardInto(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー', '編集', '削除'))
  })

  it.todo('Playwright で確かめる：キーボードで行に入ったとき（:focus-visible）・マウスを乗せたとき（:hover）に操作を出す見え方（CSS だけ。マウスのない画面では :hover と押して入ったフォーカス（:focus-within）では出さない）')

  it('D 状態0×マウスを乗せる・押す — 押しても出さない（マウスの押しっぱなし 0.6 秒でも長押しにならない）。乗せたときの操作は行の中にある', async () => {
    await open()
    const li = row('本文2')
    const other = row('本文3')

    // 押す（マウス）：0.6 秒押し続けても出さない
    await hold(bodyOf(other), { type: 'mouse' })
    await adv(100)
    release(bodyOf(other), { type: 'mouse' })
    expect(isActive(other)).toBe(false)

    // 乗せる：操作が行の中にある（見せるのは CSS の :hover）
    await user.hover(li)
    expect(opsOf(li)).toContain('本文をコピー')
  })
})

describe('D 状態1（指を置いている・0.5 秒前）', () => {
  it.todo('D 状態1×指を置く — 起こりえない：指はもう置いてある（2 本目の指は「2本目の指」の列）')

  it('D 状態1×0.5秒たつ（行）— 状態 2：操作が出る', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(499)
    expect(isActive(li)).toBe(false)
    await adv(1)

    expect(isActive(li)).toBe(true)
  })

  it('D 状態1×0.5秒たつ（リアクションのボタン）— 状態 3：札が出る（行の操作は出ない）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    down(btn)
    await adv(499)
    expect(tipOpen(btn)).toBe(false)
    await adv(1)

    expect(tipOpen(btn)).toBe(true)
    expect(isActive(row('本文2'))).toBe(false)
    expect(reactCalls(w)).toBe(0)
  })

  it('D 状態1×0.5秒たつ（出る操作が 1 つもない行）— 状態 0 へ：何も出ない・色も変えない', async () => {
    // 消された親だけのスレッドの列の親は、出る操作がない（4.10「誰が長押ししたか」の最後から 2 行目）。
    await open({ messages: deletedParent() })
    await user.click(screen.getByRole('button', { name: /^返信 1 件/ }))
    await adv(300)
    const col = threadColumn()
    // 親の入れ物の役割・名前は設計書にないので、親の文そのものを押す（イベントは上へ伝わる）
    const parent = within(col).getByText(/このメッセージは削除されました/)

    await hold(parent)

    expect(activeCount()).toBe(0)
  })

  it('D 状態1×10px以上動く — 状態 0 へ：その後 0.5 秒たっても出ない（10px ちょうど）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(200)
    move(bodyOf(li), 10, 0)
    await adv(500)

    expect(isActive(li)).toBe(false)
  })

  it('D 状態1×スクロール（pointercancel）— 状態 0 へ：その後 0.5 秒たっても出ない', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(200)
    cancel(bodyOf(li))
    await adv(500)

    expect(isActive(li)).toBe(false)
  })

  it('D 状態1×指を離す — 状態 0 へ（短い押し）：その後 0.5 秒たっても出ない', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(200)
    release(bodyOf(li))
    await adv(500)

    expect(isActive(li)).toBe(false)
  })

  it('D 状態1×2本目の指 — 状態 0 へ：その後 0.5 秒たっても出ない', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(200)
    down(bodyOf(li), { id: 2, x: 150 })
    await adv(500)

    expect(isActive(li)).toBe(false)
  })

  it('D 状態1×ほかの所を短く押す（マウスもある画面で、指を置いたままマウスで押す）— 状態 1 のまま：0.5 秒たてば出る', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    await user.click(bodyOf(row('本文3')))
    await adv(400)

    expect(isActive(li)).toBe(true)
    expect(activeCount()).toBe(1)
  })

  it('D 状態1×その行が消される — 状態 0 へ：消えた行のあとも、0.5 秒たって何も出ない・壊れない', async () => {
    const w = await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    await deleteExt(w, 2)
    await adv(500)

    expect(li.isConnected).toBe(false)
    expect(activeCount()).toBe(0)
  })

  it('D 状態1×その行が書き換わる — 状態 1 のまま：本文が新しくなっても、0.5 秒たてば出る', async () => {
    const w = await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    await editExt(w, 2, '新しい本文2')
    await adv(400)

    expect(isActive(row('新しい本文2'))).toBe(true)
  })

  it('D 状態1×別の会話・スレッドへ移る — 状態 0 へ：移った先に何も出ない。戻っても出ていない', async () => {
    await open()
    down(bodyOf(row('本文2')))
    await adv(100)
    await leave()
    await adv(500)
    expect(activeCount()).toBe(0)
    await comeBack()

    expect(activeCount()).toBe(0)
  })

  it('D 状態1×キーボードで行に入る（キーボードのある端末）— 状態 1 のまま：0.5 秒たてば出る', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    await user.tab()
    await adv(400)

    expect(isActive(li)).toBe(true)
  })
  it('D 状態1×マウスを乗せる（マウスもある画面）— 状態 1 のまま：0.5 秒たてば出る（マウスでは新しく 1 にならない）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(100)
    await user.hover(bodyOf(row('本文3')))
    await adv(400)

    expect(isActive(li)).toBe(true)
    expect(isActive(row('本文3'))).toBe(false)
  })
})

describe('D 状態2（操作を出している）', () => {
  it('D 状態2×指を置く（同じ行）— 状態 1 へ：2 は見えたまま。短ければ 0 で閉じる', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    down(bodyOf(li))
    await adv(100)
    expect(isActive(li)).toBe(true)
    release(bodyOf(li))

    expect(isActive(li)).toBe(false)
  })

  it('D 状態2×指を置く（別の行）— 状態 1 へ：短ければ 0 で閉じる。0.5 秒たてば別の行で 2（元の行は閉じる）', async () => {
    await open()
    const a = row('本文2')
    const b = row('本文3')
    await toState2(a)

    // 別の行を短く押す：閉じる
    await tap(bodyOf(b))
    expect(isActive(a)).toBe(false)
    expect(isActive(b)).toBe(false)

    // 別の行を 0.5 秒：別の行で出る
    await toState2(a)
    await longPress(bodyOf(b))
    expect(isActive(a)).toBe(false)
    expect(isActive(b)).toBe(true)
  })

  it.todo('D 状態2×0.5秒たつ — 起こりえない：2 は、1 の 0.5 秒で作られたあとの状態。待っている時計がない（指を置き直すと 1 から数え直す）')

  it('D 状態2×10px以上動く・スクロール — 出たまま（指のスクロール・ポインターの取り消しでは閉じない）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    down(bodyOf(row('本文3')))
    move(bodyOf(row('本文3')), 30, 0)
    cancel(bodyOf(row('本文3')))
    fireEvent.scroll(screen.getByRole('list', { name: 'メッセージの一覧' }))
    await adv(100)

    expect(isActive(li)).toBe(true)
  })

  it('D 状態2×指を離す — 長押しのあとの離し：click を 1 回捨てる（出たまま。次の click は通る）', async () => {
    await open()
    const li = row('本文2')
    await hold(bodyOf(li))

    // 離したあとの click は捨てる＝その click で閉じない
    release(bodyOf(li))
    expect(isActive(li)).toBe(true)
  })

  it('D 状態2×2本目の指 — 出たまま', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    down(bodyOf(li), { id: 2, x: 200 })
    await adv(100)
    up(bodyOf(li), { id: 2, x: 200 })

    expect(isActive(li)).toBe(true)
  })

  it('D 状態2×ほかの所を短く押す — 閉じる：別の行・入力欄・同じ行の何もない所のどれでも', async () => {
    await open()
    const li = row('本文2')

    await toState2(li)
    await tap(bodyOf(row('本文3')))
    expect(isActive(li)).toBe(false)

    await toState2(li)
    await tap(screen.getByRole('textbox', { name: 'メッセージ' }))
    expect(isActive(li)).toBe(false)

    await toState2(li)
    await tap(li)
    expect(isActive(li)).toBe(false)
  })

  it('D 状態2×その行が消される — 一緒に消える：何も出ていない', async () => {
    const w = await open()
    await toState2(row('本文2'))

    await deleteExt(w, 2)

    expect(activeCount()).toBe(0)
  })

  it('D 状態2×その行が書き換わる — 出たまま（出る操作は今の行に合わせる：消された親になれば「スレッドで返信」だけ）', async () => {
    const w = await open({ messages: [tmk(1), tmk(2), tmk(3), rep(1001, 2)] })
    const li = row('本文2')
    await toState2(li)
    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー', '編集', '削除'))

    // 本文が書き換わっても出たまま
    await editExt(w, 2, '新しい本文2')
    expect(isActive(row('新しい本文2'))).toBe(true)

    // 消されて（返信が残る親になり）、出る操作が今の行に合う
    await deleteExt(w, 2)
    const gone = mainItems().find((x) => /このメッセージは削除されました/.test(x.textContent ?? '')) as HTMLElement
    expect(isActive(gone)).toBe(true)
    expect(opsOf(gone)).toEqual(['スレッドで返信'])
  })

  it('D 状態2×別の会話・スレッドへ移る — 閉じる：戻っても出ていない', async () => {
    await open()
    await toState2(row('本文2'))

    await leave()
    await comeBack()

    expect(activeCount()).toBe(0)
  })

  it('D 状態2×キーボードで行に入る — 出たまま', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await keyboardInto(li)

    expect(isActive(li)).toBe(true)
  })

  it('D 状態2×マウスを乗せる・押す — 出たまま（乗せて離れても閉じない）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await user.hover(li)
    await user.unhover(li)

    expect(isActive(li)).toBe(true)
  })
})

describe('D 状態3（札を出している）', () => {
  it('D 状態3×指を置く（同じボタン）— 状態 1 へ：短ければ付ける・取り消すをして、札を閉じる（0 へ）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = await toState3()
    expect(reactCalls(w)).toBe(0)

    await tap(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(1)
    expect(tipOpen(rx(row('本文2'), '👍 3 人'))).toBe(false)
    expect(tipsOpenCount()).toBe(0)
  })

  it.todo('D 状態3×0.5秒たつ — 起こりえない：3 は、1 から 0.5 秒で作られたあとの状態。待っている時計がない')

  it('D 状態3×10px以上動く・スクロール — 出たまま', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    down(bodyOf(row('本文3')))
    move(bodyOf(row('本文3')), 30, 0)
    cancel(bodyOf(row('本文3')))
    fireEvent.scroll(screen.getByRole('list', { name: 'メッセージの一覧' }))
    await adv(100)

    expect(tipOpen(btn)).toBe(true)
  })

  it('D 状態3×指を離す — 長押しのあとの離し：click を 1 回捨てる（付ける・取り消すをしない）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)
    release(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(0)
    expect(tipOpen(btn)).toBe(true)
  })

  it('D 状態3×2本目の指 — 出たまま', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    down(bodyOf(row('本文3')), { id: 2, x: 200 })
    await adv(100)
    up(bodyOf(row('本文3')), { id: 2, x: 200 })

    expect(tipOpen(btn)).toBe(true)
  })

  it('D 状態3×ほかの所を短く押す — 閉じる', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    await tap(bodyOf(row('本文3')))

    expect(tipOpen(btn)).toBe(false)
  })

  it('D 状態3×その行が消される — 閉じる', async () => {
    const w = await open({ messages: reactMessages() })
    await toState3()

    await deleteExt(w, 2)

    expect(tipsOpenCount()).toBe(0)
  })

  it('D 状態3×その行が書き換わる — 中身を今のものに。0 人になって絵文字が消えたら閉じる', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = await toState3()
    expect(tipText(btn)).toBe('鈴木 次郎、メンバー1 が付けました')

    // 付けた人が増えた：中身が今のものになる
    await reactExt(w, 2, 'add', '👍', person(2))
    expect(tipOpen(rx(row('本文2'), '👍 3 人'))).toBe(true)
    expect(tipText(rx(row('本文2'), '👍 3 人'))).toBe('鈴木 次郎、メンバー1、メンバー2 が付けました')

    // 全員が取り消した：絵文字が消えて、札も閉じる
    await reactExt(w, 2, 'remove', '👍', jiroUser)
    await reactExt(w, 2, 'remove', '👍', person(1))
    await reactExt(w, 2, 'remove', '👍', person(2))
    expect(within(row('本文2')).queryByRole('button', { name: /^👍/ })).toBeNull()
    expect(tipsOpenCount()).toBe(0)
  })

  it('D 状態3×別の会話・スレッドへ移る — 閉じる：戻っても出ていない', async () => {
    await open({ messages: reactMessages() })
    await toState3()

    await leave()
    await comeBack()

    expect(tipsOpenCount()).toBe(0)
  })

  it('D 状態3×キーボードで行に入る — 閉じる（最後に使ったものの札だけ。Q-715）', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    await keyboardInto(row('本文2'))

    expect(tipOpen(btn)).toBe(false)
  })

  it('D 状態3×マウスを乗せる・押す — 閉じる（最後に使ったものの札だけ。Q-715）', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    // 止まっているマウスの合図（場所が同じ）では閉じず、動いたら閉じる
    fireEvent.pointerOver(row('本文2'), { pointerType: 'mouse', clientX: 5, clientY: 5 })
    fireEvent.pointerMove(row('本文2'), { pointerType: 'mouse', clientX: 5, clientY: 5 })
    expect(tipOpen(btn)).toBe(true)
    fireEvent.pointerMove(row('本文2'), { pointerType: 'mouse', clientX: 6, clientY: 5 })
    expect(tipOpen(btn)).toBe(false)
  })

  it('D 状態3×マウスを動かさずに押す — 閉じる（Q-715）', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    fireEvent.pointerDown(row('本文2'), { pointerType: 'mouse', clientX: 5, clientY: 5, buttons: 1 })
    expect(tipOpen(btn)).toBe(false)
  })
})

describe('D 状態4（その行を編集中）', () => {
  it('D 状態4×指を置く（欄の中）— ブラウザの文字の選択に任せる：1 にならない・contextmenu を止めない', async () => {
    await open()
    const li = row('本文2')
    const box = await startEdit(li)
    const before = activeCount()

    await hold(box)
    release(box)

    expect(activeCount()).toBe(before)
    expect(menuStopped(box)).toBe(false)
    expect(editBoxIn(li)).toBeDefined()
  })

  it('D 状態4×指を置く（欄の外）— 1 にしない：編集の行の時刻を 0.5 秒押しても、別の行の操作は出ない', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li)
    const other = row('本文3')

    await hold(timeOf(li))
    release(timeOf(li))

    expect(isActive(other)).toBe(false)
    // 編集中のその行も、操作を出さない（Q-413）。
    expect(isActive(li)).toBe(false)
    expect(editBoxIn(li)).toBeDefined()
  })

  it.todo('D 状態4×0.5秒たつ — 起こりえない：4 では状態 1 にならないので、0.5 秒を数えない')

  it('D 状態4×10px以上動く・スクロール — 今の決まり：編集は続く', async () => {
    await open()
    const li = row('本文2')
    const box = await startEdit(li, '書きかけ')

    down(box)
    move(box, 30, 0)
    cancel(box)
    await adv(100)

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D 状態4×指を離す — 今の決まり：編集は続く', async () => {
    await open()
    const li = row('本文2')
    const box = await startEdit(li, '書きかけ')

    down(box)
    await adv(100)
    release(box)

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D 状態4×2本目の指 — 今の決まり：編集は続く', async () => {
    await open()
    const li = row('本文2')
    const box = await startEdit(li, '書きかけ')

    down(box)
    down(box, { id: 2, x: 160 })
    await adv(600)

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D 状態4×ほかの所を短く押す — 今の決まり：編集は続く（別の行は 1 にならない）', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await tap(bodyOf(row('本文3')))

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
    expect(isActive(row('本文3'))).toBe(false)
  })

  it('D 状態4×その行が消される — 今の F-13 の決まり：編集の欄は閉じて、「書いていた文がありました」と出る', async () => {
    const w = await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    expect(li.isConnected).toBe(true)
    await deleteExt(w, 2)

    expect(screen.getByText('このメッセージは削除されました。書いていた文がありました。要るときは、コピーしてください。')).toBeInTheDocument()
    expect(editingItem()).toBeUndefined()
  })

  it('D 状態4×その行が書き換わる — 今の Q-94 の決まり：「ほかの画面で、この文に直されています」と出て、編集は続く', async () => {
    const w = await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await editExt(w, 2, '別の画面の本文')
    // 保存を押すと、ほかで直されたことが分かる（Q-94）
    await user.click(within(li).getByRole('button', { name: '保存' }))
    await adv(200)

    expect(screen.getByText('ほかの画面で、この文に直されています。このまま保存すると、置き換わります。')).toBeInTheDocument()
  })

  it('D 状態4×別の会話・スレッドへ移る — 今の決まり：書きかけを覚える（戻ると、書いた文がまだある）', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await leave()
    await comeBack()

    const back = editingItem()
    expect(back).toBeDefined()
    expect((editBoxIn(back as HTMLElement) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D 状態4×キーボードで行に入る — 今の決まり：編集の欄のまま（操作を足して欄を壊さない）', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await keyboardInto(li)

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D 状態4×マウスを乗せる・押す — 今の決まり：編集の欄のまま', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await user.hover(row('本文3'))
    await user.unhover(row('本文3'))

    expect((editBoxIn(li) as HTMLTextAreaElement).value).toBe('書きかけ')
  })
})

describe('D 状態5（削除の確かめの窓・絵文字を選ぶ部品が開いている）', () => {
  async function openConfirm() {
    const w = await open()
    const li = row('本文2')
    await user.hover(li)
    await user.click(opButton(li, '削除'))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    return w
  }

  async function openPicker() {
    const w = await open({ messages: reactMessages() })
    await user.click(plusOf(row('本文2')))
    await adv(300)
    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()
    return w
  }

  it('D 状態5×指を置く — 削除の窓：幕の下は押せない（後ろの行を長押ししても 1 にならず、窓は残る）', async () => {
    await openConfirm()
    const other = row('本文3')

    await hold(bodyOf(other))
    release(bodyOf(other))

    expect(isActive(other)).toBe(false)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×指を置く — 絵文字の部品：外の指で閉じる（今どおり。後ろの行は 1 にならない）', async () => {
    await openPicker()
    const other = row('本文3')

    await tap(bodyOf(other))

    expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
    expect(isActive(other)).toBe(false)
  })

  // 部品を閉じるための指を、そのまま 0.5 秒置いても、長押しにしない（4.10「長押しと見なすとき」。部品は指を置いた時点で閉じるので、
  // 「開いていたか」は指を置いた瞬間に決める。変異（この確かめを外す）で落ちることを確かめた）。
  it('D 状態5×指を置く — 絵文字の部品：閉じるための指を 0.5 秒置いたままでも、後ろの行は長押しにならない', async () => {
    await openPicker()
    const other = row('本文3')

    await hold(bodyOf(other))
    release(bodyOf(other))

    expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
    expect(isActive(other)).toBe(false)
  })

  it.todo('D 状態5×0.5秒たつ — 起こりえない：5 では状態 1 にならないので、0.5 秒を数えない')

  it('D 状態5×10px以上動く・スクロール — 今の決まり：窓は残る', async () => {
    await openConfirm()

    down(bodyOf(row('本文3')))
    move(bodyOf(row('本文3')), 30, 0)
    cancel(bodyOf(row('本文3')))
    await adv(100)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×指を離す — 今の決まり：窓は残る', async () => {
    await openConfirm()

    down(bodyOf(row('本文3')))
    await adv(100)
    release(bodyOf(row('本文3')))

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×2本目の指 — 今の決まり：窓は残る', async () => {
    await openConfirm()

    down(bodyOf(row('本文3')))
    down(bodyOf(row('本文3')), { id: 2, x: 200 })
    await adv(600)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×ほかの所を短く押す — 絵文字の部品は閉じる（今の決まり）', async () => {
    await openPicker()

    await tap(screen.getByRole('textbox', { name: 'メッセージ' }))

    expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
  })

  it('D 状態5×ほかの所を短く押す（削除の窓）— 幕を押すと「やめる」と同じ：窓が閉じる', async () => {
    await openConfirm()
    const backdrop = screen.getByRole('alertdialog').parentElement as HTMLElement

    await tap(backdrop)

    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('D 状態5×その行が消される — 今の Q-75 の決まり：窓は出したまま', async () => {
    const w = await openConfirm()

    await deleteExt(w, 2)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×その行が書き換わる — 今の決まり：窓は残る', async () => {
    const w = await openConfirm()

    await editExt(w, 2, '新しい本文')

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×別の会話・スレッドへ移る — 今の決まり：画面ごと移ると窓は閉じる', async () => {
    await openConfirm()

    await leave()

    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('D 状態5×キーボードで行に入る — 今の決まり：窓は残る（後ろの行は止まっている）', async () => {
    await openConfirm()

    await user.tab()

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('D 状態5×マウスを乗せる・押す — 今の決まり：窓は残る', async () => {
    await openConfirm()

    await user.hover(row('本文3'))

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })
})

// ===========================================================================
// W. どこを長押ししたか（4.10 の表）
// ===========================================================================

describe('W どこを長押ししたか（Q-409）', () => {
  it('W 行の本文 — メッセージの操作を出す。ブラウザの長押しメニューは止める', async () => {
    await open()
    const li = row('本文2')

    await hold(bodyOf(li))

    expect(isActive(li)).toBe(true)
    expect(menuStopped(bodyOf(li))).toBe(true)
  })

  it('W 名前と時刻の行 — メッセージの操作を出す（時刻の上）。メニューは止める', async () => {
    await open()
    const li = row('本文2')

    await hold(timeOf(li))

    expect(isActive(li)).toBe(true)
    expect(menuStopped(timeOf(li))).toBe(true)
  })

  it('W アバター — メッセージの操作を出す。メニューは止める（アバターは読み上げない絵なので、行の中の画像・丸の最初のもの）', async () => {
    await open({ messages: [others(1), tmk(2)] })
    const li = row('本文1')
    const avatar = li.querySelector('[data-avatar-color]') ?? li.querySelector('img')
    expect(avatar).not.toBeNull()

    await hold(avatar as Element)

    expect(isActive(li)).toBe(true)
    expect(menuStopped(avatar as Element)).toBe(true)
  })

  it('W 余白（行そのもの）— メッセージの操作を出す。メニューは止める', async () => {
    await open()
    const li = row('本文2')

    await hold(li)

    expect(isActive(li)).toBe(true)
    expect(menuStopped(li)).toBe(true)
  })

  it('W リンク — ブラウザに任せる：操作は出さない・メニューは止めない', async () => {
    await open({ messages: [tmk(1, { body: '本文1 https://example.com/ です' })] })
    const li = row('本文1')
    const link = within(li).getByRole('link')

    await hold(link)
    release(link)

    expect(isActive(li)).toBe(false)
    expect(menuStopped(link)).toBe(false)
  })

  it('W 画像（大きく見るボタン）— ブラウザに任せる：操作は出さない・メニューは止めない', async () => {
    stubNarrowScreen()
    makeAttachWorld({ messages: [amk(1, [att(10, 'a.png')])] })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(screen.getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument())
    vi.useFakeTimers()
    const li = screen.getByRole('list', { name: 'メッセージの一覧' }).querySelector('li') as HTMLElement
    const big = screen.getByRole('button', { name: 'a.png を大きく見る' })

    await hold(big)
    release(big)

    expect(li.closest('.msg-active')).toBeNull()
    expect(activeCount()).toBe(0)
    expect(menuStopped(big)).toBe(false)
  })

  it('W 動画 — ブラウザに任せる：操作は出さない・メニューは止めない', async () => {
    stubNarrowScreen()
    makeAttachWorld({ messages: [amk(1, [att(12, 'v.mp4')])] })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(screen.getByLabelText('動画：v.mp4')).toBeInTheDocument())
    vi.useFakeTimers()
    const video = screen.getByLabelText('動画：v.mp4')

    await hold(video)
    release(video)

    expect(activeCount()).toBe(0)
    expect(menuStopped(video)).toBe(false)
  })

  it('W 表示名のボタン — 何もしない：操作は出さない・メニューも出さない（止める）。短く押すと札が開く（今まで）', async () => {
    await open({ messages: [others(1), tmk(2)] })
    const li = row('本文1')

    await hold(nameButtonOf(li))
    release(nameButtonOf(li))

    expect(isActive(li)).toBe(false)
    expect(menuStopped(nameButtonOf(li))).toBe(true)
  })

  it('W 「返信 〇〇 件」 — 何もしない：操作は出さない・メニューは止める。スレッドは開かない（長押しのあとの click は捨てる）', async () => {
    await open({ messages: [tmk(1), rep(1001, 1)] })
    const li = row('本文1')
    const count = within(li).getByRole('button', { name: /^返信 1 件/ })

    await hold(count)
    release(count)
    await adv(200)

    expect(isActive(li)).toBe(false)
    expect(menuStopped(count)).toBe(true)
    expect(screen.queryByRole('heading', { name: 'スレッド' })).toBeNull()
  })

  it('W 「返信 〇〇 件」 — 短く押したときは今まで（スレッドが開く）', async () => {
    await open({ messages: [tmk(1), rep(1001, 1)] })
    const li = row('本文1')

    await tap(within(li).getByRole('button', { name: /^返信 1 件/ }))
    await adv(300)

    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
  })

  it('W リアクションの絵文字のボタン — 誰が付けたかの札を出す（行の操作は出さない）。メニューは止める', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)

    expect(tipOpen(btn)).toBe(true)
    expect(isActive(row('本文2'))).toBe(false)
    expect(menuStopped(btn)).toBe(true)
  })

  it('W リアクションの絵文字のボタン（返事を待っている絵文字）— 何もしない：札を出さない', async () => {
    const w = await open({ messages: reactMessages() })
    const g = gate()
    w.on(addKey(2), g.handler)
    const btn = rx(row('本文2'), '😀 1 人')
    await tap(btn)
    await adv(50)
    expect(screen.getByText(/返事を待っています/)).toBeInTheDocument()

    await hold(rx(row('本文2'), '😀 1 人'))
    release(rx(row('本文2'), '😀 1 人'))

    expect(tipsOpenCount()).toBe(0)
    g.open()
  })

  it('W リアクションの「+」 — 何もしない：札も操作も出さない・メニューは止める', async () => {
    const w = await open({ messages: reactMessages() })
    const plus = plusOf(row('本文2'))

    await hold(plus)
    release(plus)
    await adv(100)

    expect(tipsOpenCount()).toBe(0)
    expect(isActive(row('本文2'))).toBe(false)
    expect(menuStopped(plus)).toBe(true)
    // 長押しのあとの click は、絵文字を選ぶ部品を開かない（開くのは短く押したとき）
    expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
    expect(reactCalls(w)).toBe(0)
  })

  it('W メッセージの操作のボタン — 何もしない：メニューは止める。出している操作はそのまま', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)
    const copy = opButton(li, '本文をコピー')

    await hold(copy)

    expect(menuStopped(copy)).toBe(true)
    expect(isActive(li)).toBe(true)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('W 編集の欄の中 — ブラウザに任せる：操作は出さない・メニューは止めない（文字を選べる）', async () => {
    await open()
    const li = row('本文2')
    const box = await startEdit(li)
    const before = activeCount()

    await hold(box)

    expect(activeCount()).toBe(before)
    expect(menuStopped(box)).toBe(false)
  })

  it('W 入力欄 — ブラウザに任せる：操作は出さない・メニューは止めない', async () => {
    await open()
    const box = screen.getByRole('textbox', { name: 'メッセージ' })

    await hold(box)

    expect(activeCount()).toBe(0)
    expect(menuStopped(box)).toBe(false)
  })

  it('W 送信中の行 — 何もしない：操作は出さない・色も変えない', async () => {
    const w = await open()
    const g = gate()
    w.on('POST /api/workspaces/3/conversations/7/messages', g.handler)
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '送っている文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await adv(100)
    const thin = screen.getByRole('listitem', { name: '送信中のメッセージ' })

    await hold(thin)
    release(thin)

    expect(activeCount()).toBe(0)
    g.open()
  })

  it('W 送れなかった行 — 何もしない：操作は出さない・色も変えない', async () => {
    const w = await open()
    w.on('POST /api/workspaces/3/conversations/7/messages', server500)
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '送れない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await adv(300)
    const thin = screen.getByRole('listitem', { name: '送れなかったメッセージ' })

    await hold(thin)
    release(thin)

    expect(activeCount()).toBe(0)
  })

  it('W 出る操作が 1 つもない行（スレッドの列の消された親）— 何もしない：色も変えない', async () => {
    await open({ messages: deletedParent() })
    await user.click(screen.getByRole('button', { name: /^返信 1 件/ }))
    await adv(300)
    const parent = within(threadColumn()).getByText(/このメッセージは削除されました/)

    await hold(parent)

    expect(activeCount()).toBe(0)
  })

  it('W 出る操作が 1 つもない行（スレッドの列の消された親）— 文字を選ばせず、長押しのメニューも止める（行の上の決まり）', async () => {
    await open({ messages: deletedParent() })
    await user.click(screen.getByRole('button', { name: /^返信 1 件/ }))
    await adv(300)
    const parent = within(threadColumn()).getByText(/このメッセージは削除されました/)

    await hold(parent)

    expect(activeCount()).toBe(0)
    expect(menuStopped(parent)).toBe(true)
  })
})

// ===========================================================================
// U. 誰が長押ししたか（4.10 の表）
// ===========================================================================

describe('U 誰が長押ししたか（出る操作）', () => {
  it('U 自分のメッセージ — リアクションを付ける・スレッドで返信・本文をコピー・編集・削除', async () => {
    await open()
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー', '編集', '削除'))
  })

  it('U 他人のメッセージ（会話に入っている）— リアクションを付ける・スレッドで返信・本文をコピー（編集も削除も出ない）', async () => {
    await open({ messages: [others(1), others(2)] })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー'))
  })

  it('U 他人のメッセージ（自分がチャンネルのオーナー）— 上に加えて削除', async () => {
    await open({ messages: [others(1), others(2)], isOwner: true })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー', '削除'))
  })

  it('U 抜けたパブリックチャンネルの自分のメッセージ — 本文をコピー・編集・削除（Q-96）', async () => {
    await open({ messages: [tmk(1), tmk(2)], channels: [ch(7, 'dev', { joined: false }), ch(8, 'random')] })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('本文をコピー', '編集', '削除'))
  })

  it('U 抜けたパブリックチャンネルの他人のメッセージ — 本文をコピーだけ', async () => {
    await open({ messages: [others(1), others(2)], channels: [ch(7, 'dev', { joined: false }), ch(8, 'random')] })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(['本文をコピー'])
  })

  it('U 消された親（「このメッセージは削除されました」）— スレッドで返信だけ（本流）', async () => {
    await open({ messages: deletedParent() })
    const li = mainItems().find((x) => /このメッセージは削除されました/.test(x.textContent ?? '')) as HTMLElement

    await longPress(li)

    expect(isActive(li)).toBe(true)
    expect(opsOf(li)).toEqual(['スレッドで返信'])
  })

  it('U 消された親 — スレッドの列の親なら、出る操作がない＝何もしない', async () => {
    await open({ messages: deletedParent() })
    await user.click(screen.getByRole('button', { name: /^返信 1 件/ }))
    await adv(300)
    const parent = within(threadColumn()).getByText(/このメッセージは削除されました/)

    await longPress(parent)

    expect(activeCount()).toBe(0)
  })

  it('U 本文が空のメッセージ（添付だけ）— 本文をコピーを出さない。ほかは同じ（自分：リアクション・スレッド・編集・削除）', async () => {
    stubNarrowScreen()
    makeAttachWorld({ messages: [amk(1, [att(10, 'a.png')], { body: '' })] })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(screen.getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument())
    vi.useFakeTimers()
    const li = outerLi(screen.getByRole('button', { name: 'a.png を大きく見る' }))

    // 画像の上は長押ししても出ない（ブラウザに任せる）ので、行の余白を押す
    await longPress(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '編集', '削除'))
  })
})

// ===========================================================================
// P. 4.10 の各段落の決まり
// ===========================================================================

describe('P 長押しと見なすとき（Q-406）', () => {
  it('P 0.5 秒ちょうど（500ms）で出る・499ms では出ない', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(499)
    expect(isActive(li)).toBe(false)
    await adv(1)
    expect(isActive(li)).toBe(true)
  })

  it('P 10px ちょうど動くと、やめる（横に 10px）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 10, 0)
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 10px ちょうど動くと、やめる（縦に 10px）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 0, -10)
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 9px 動いただけなら続く（0.5 秒で出る）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 9, 0)
    await adv(500)

    expect(isActive(li)).toBe(true)
  })

  it('P 10px は直線の距離：斜めに 7px ずつ（約 9.9px）動いただけなら続く', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 7, 7)
    await adv(500)

    expect(isActive(li)).toBe(true)
  })

  it('P 10px は直線の距離：横 8px・縦 6px（ちょうど 10px）ならやめる（縦横それぞれは 10px 未満でも）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 8, 6)
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 動いて元の所へ戻っても、一度 10px 以上動いたらやめたまま（スクロールのつもりの指）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    move(bodyOf(li), 12, 0)
    move(bodyOf(li), 0, 0)
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 2 本目の指が触れたら、やめる（1 本目を置いたまま 0.5 秒たっても出ない）', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(300)
    down(bodyOf(li), { id: 2, x: 140 })
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P pointercancel（ブラウザがスクロールを始めた）で、やめる', async () => {
    await open()
    const li = row('本文2')

    down(bodyOf(li))
    await adv(300)
    cancel(bodyOf(li))
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 行が一覧から消えたら、やめる（0.5 秒たっても何も出ず、壊れない）', async () => {
    const w = await open()

    down(bodyOf(row('本文2')))
    await adv(100)
    await deleteExt(w, 2)
    await adv(600)

    expect(activeCount()).toBe(0)
  })

  it('P 別の会話へ移ったら、やめる（移った先で 0.5 秒たっても何も出ない）', async () => {
    await open()

    down(bodyOf(row('本文2')))
    await adv(100)
    await leave()
    await adv(600)

    expect(activeCount()).toBe(0)
  })

  it('P 指（touch）だけでなく、ペン（pen）でも長押しになる', async () => {
    await open()
    const li = row('本文2')

    await hold(bodyOf(li), { type: 'pen' })

    expect(isActive(li)).toBe(true)
  })

  it('P 広い幅（タブレット）でも、指なら長押しで出る（Q-407）', async () => {
    await open({ wide: true })
    const li = row('本文2')

    await hold(bodyOf(li))

    expect(isActive(li)).toBe(true)
  })

  it('P 広い幅でもマウスで押しっぱなしにしただけでは出ない。乗せたときの操作は行の中にある（今のまま）', async () => {
    await open({ wide: true })
    const a = row('本文2')
    const b = row('本文3')

    await hold(bodyOf(b), { type: 'mouse' })
    release(bodyOf(b), { type: 'mouse' })
    expect(isActive(b)).toBe(false)
    await user.hover(a)

    expect(opsOf(a)).toContain('本文をコピー')
  })

  it('P 狭い幅でもマウスを押しっぱなしにしても出ない', async () => {
    await open()
    const li = row('本文2')

    await hold(bodyOf(li), { type: 'mouse' })
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 短く押しただけでは出さない（狭い幅）', async () => {
    await open()
    const li = row('本文2')

    await tap(bodyOf(li))
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 短く押しただけでは出さない（広い幅）', async () => {
    await open({ wide: true })
    const li = row('本文2')

    await tap(bodyOf(li))
    await adv(600)

    expect(isActive(li)).toBe(false)
  })

  it('P 押して行にフォーカスが入っても、出さない（キーボードで入ったときとちがう）', async () => {
    await open()
    const li = row('本文2')

    await tap(bodyOf(li))
    act(() => li.focus())
    await adv(100)

    expect(isActive(li)).toBe(false)
  })

  it('P 長押しを見張っても、ブラウザのスクロール（touchmove）は止めない', async () => {
    await open()
    const li = row('本文2')

    expect(fireEvent.pointerDown(bodyOf(li), ptr({}))).toBe(true)
    expect(fireEvent.touchStart(bodyOf(li), { touches: [{ clientX: 100, clientY: 100 }] })).toBe(true)
    expect(fireEvent.touchMove(bodyOf(li), { touches: [{ clientX: 100, clientY: 160 }] })).toBe(true)
  })

  it('P 長押しを見張っても、ほかの部品の「外を押したら閉じる」（絵文字を選ぶ部品）は止めない', async () => {
    await open({ messages: reactMessages() })
    await user.click(plusOf(row('本文2')))
    await adv(300)
    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()

    await tap(bodyOf(row('本文3')))

    expect(screen.queryByRole('dialog', { name: '絵文字を選ぶ' })).toBeNull()
  })

  it('P 長押しが効いたあとの click を 1 回だけ捨てる（2 回目の click は通る）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)
    release(btn)
    await adv(100)
    expect(reactCalls(w)).toBe(0)

    // 次のふつうの押し（短く）は通る
    await tap(rx(row('本文2'), '👍 2 人'))
    await adv(100)
    expect(reactCalls(w)).toBe(1)
  })

  it('P 捨てる印は、次に指を置いたときに消す（click が来ないブラウザで、次のふつうの押しを捨てない）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    // 長押しして離す。click は来ない
    await hold(btn)
    up(btn)
    await adv(100)

    // 次の短い押しは、click まで来て、付ける・取り消すが 1 回呼ばれる
    await tap(rx(row('本文2'), '👍 2 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('P 長押しでは震わせない（navigator.vibrate を呼ばない・Q-412）', async () => {
    await open()

    await longPress(bodyOf(row('本文2')))

    expect(vibrate).not.toHaveBeenCalled()
  })
})

describe('P 操作を出したとき・閉じるとき（Q-407・Q-411・Q-412）', () => {
  it('P 出せるのは 1 行だけ：別の行を長押ししたら、そちらへ移る', async () => {
    await open()
    const a = row('本文2')
    const b = row('本文3')

    await longPress(bodyOf(a))
    await longPress(bodyOf(b))

    expect(isActive(a)).toBe(false)
    expect(isActive(b)).toBe(true)
    expect(activeCount()).toBe(1)
  })

  it('P フォーカスは動かさない（長押しの前後で document.activeElement が同じ）', async () => {
    await open()
    const box = screen.getByRole('textbox', { name: 'メッセージ' })
    act(() => box.focus())
    expect(document.activeElement).toBe(box)

    await longPress(bodyOf(row('本文2')))

    expect(document.activeElement).toBe(box)
  })

  it('P 閉じる：別の行を短く押したとき', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(bodyOf(row('本文3')))

    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：入力欄を短く押したとき', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(screen.getByRole('textbox', { name: 'メッセージ' }))

    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：何もない所（行の余白）を短く押したとき', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(screen.getByRole('list', { name: 'メッセージの一覧' }))

    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：別の会話へ移ったとき', async () => {
    await open()
    await toState2(row('本文2'))

    await leave()
    await comeBack()

    expect(activeCount()).toBe(0)
  })

  it('P 閉じる：操作のボタン「編集」を押したとき（指で押す）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(opButton(li, '編集'))
    await adv(100)

    expect(editBoxIn(li)).toBeDefined()
    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：操作のボタン「削除」を押したとき（確かめの窓が出て、操作は閉じる）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(opButton(li, '削除'))
    await adv(100)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：操作のボタン「リアクションを付ける」を押したとき（絵文字を選ぶ部品が出て、操作は閉じる）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(opButton(li, 'リアクションを付ける'))
    await adv(300)

    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()
    expect(isActive(li)).toBe(false)
  })

  it('P 閉じる：操作のボタン「スレッドで返信」を押したとき（スレッドの列が開き、操作は閉じる）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)

    await tap(opButton(li, 'スレッドで返信'))
    await adv(300)

    expect(screen.getByRole('heading', { name: 'スレッド' })).toBeInTheDocument()
    expect(activeCount()).toBe(0)
  })

  it('P 閉じる：その行が消されたとき', async () => {
    const w = await open()
    await toState2(row('本文2'))

    await deleteExt(w, 2)

    expect(activeCount()).toBe(0)
  })

  it('P スクロールでは閉じない（list の scroll・指のスクロール）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)
    const list = screen.getByRole('list', { name: 'メッセージの一覧' })

    fireEvent.scroll(list)
    fireEvent.scroll(window)
    await adv(300)

    expect(isActive(li)).toBe(true)
  })

  it('P 出した操作が画面の外になるときのために、操作の箱の scrollIntoView({ block: "nearest" }) を呼ぶ', async () => {
    await open()
    const li = row('本文2')
    scrollSpy.mockClear()

    await longPress(bodyOf(li))

    const box = li.querySelector(ACTION_BOX)
    const at = scrollSpy.mock.contexts.findIndex((c) => c === box)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(scrollSpy.mock.calls[at]).toEqual([{ block: 'nearest' }])
  })
  // 札↔操作の長押し（操作を出している行で絵文字を長押し・札を出している間に行を長押し・別の絵文字を長押し）は、下の「D2」の表にある。
})

describe('P 誰が付けたかの札（Q-410）', () => {
  // 札が、一覧の端で切れないように（4.10「誰が付けたかの札」。並びが一覧の上へはみ出している時など）。
  it('P 長押しで出した札が切れるときのために、札の scrollIntoView({ block: "nearest" }) を呼ぶ', async () => {
    await open({ messages: reactMessages() })
    const li = row('本文2')
    scrollSpy.mockClear()

    await longPress(rx(li, '👍 2 人'))

    const tipBox = li.querySelector('.reaction-wrap[data-tip-open] .reaction-tip')
    expect(tipBox).not.toBeNull()
    const at = scrollSpy.mock.contexts.findIndex((c) => c === tipBox)
    expect(at).toBeGreaterThanOrEqual(0)
    expect(scrollSpy.mock.calls[at]).toEqual([{ block: 'nearest' }])
  })

  it('P 指を離しても札は出したまま（離す・click のあとも）', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)
    expect(tipOpen(btn)).toBe(true)
    release(btn)
    await adv(500)

    expect(tipOpen(btn)).toBe(true)
  })

  it('P 札の中身は F-17 と同じ（「〇〇、〇〇 が付けました」）', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)

    expect(tipText(btn)).toBe('鈴木 次郎、メンバー1 が付けました')
    expect(btn).toHaveAccessibleDescription('鈴木 次郎、メンバー1 が付けました')
  })

  it('P 札の置き場は、F-17 と同じ（並びのすぐ上。.reaction-wrap の中に札の要素がある）', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)

    expect(wrapOf(btn).textContent).toContain('鈴木 次郎、メンバー1 が付けました')
  })

  it('P 長押しのあとの離しでは、付ける・取り消すをしない（POST 0 回。そのあと短く押すと 1 回）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)
    release(btn)
    await adv(100)
    expect(reactCalls(w)).toBe(0)

    await tap(rx(row('本文2'), '👍 2 人'))
    await adv(100)
    expect(reactCalls(w)).toBe(1)
  })

  it('P 短く押したとき（付ける）は、札を出さない', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '😀 1 人')

    await tap(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(1)
    expect(tipsOpenCount()).toBe(0)
  })

  it('P 短く押したとき（取り消す）も、札を出さない', async () => {
    const w = await open({ messages: [tmk(1), withR(tmk(2), R('👍', ME, jiroUser)), tmk(3)] })
    const btn = rx(row('本文2'), '👍 2 人')

    await tap(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(1)
    expect(tipsOpenCount()).toBe(0)
  })

  it('P 札が出ている絵文字を短く押すと、付ける・取り消すをして、札は閉じる', async () => {
    const w = await open({ messages: reactMessages() })
    await toState3()

    await tap(rx(row('本文2'), '👍 2 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(1)
    expect(tipsOpenCount()).toBe(0)
  })

  it('P ほかの所を短く押すと閉じる', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    await tap(screen.getByRole('textbox', { name: 'メッセージ' }))

    expect(tipOpen(btn)).toBe(false)
  })

  it('P 出せる札は 1 つだけ（同じ行の別の絵文字を長押しすると、そちらへ移る）', async () => {
    await open({ messages: reactMessages() })
    const a = rx(row('本文2'), '👍 2 人')
    const b = rx(row('本文2'), '😀 1 人')

    await longPress(a)
    await longPress(b)

    expect(tipOpen(a)).toBe(false)
    expect(tipOpen(b)).toBe(true)
    expect(tipsOpenCount()).toBe(1)
  })

  it('P 出せる札は 1 つだけ（別の行の絵文字を長押しすると、そちらへ移る）', async () => {
    await open({ messages: [withR(tmk(1), R('👍', jiroUser)), withR(tmk(2), R('😀', jiroUser)), tmk(3)] })
    const a = rx(row('本文1'), '👍 1 人')
    const b = rx(row('本文2'), '😀 1 人')

    await longPress(a)
    await longPress(b)

    expect(tipOpen(a)).toBe(false)
    expect(tipOpen(b)).toBe(true)
    expect(tipsOpenCount()).toBe(1)
  })

  it('P 返事を待っている絵文字は、長押ししても札を出さない（人数と名前が、返事でこれから変わるため）', async () => {
    const w = await open({ messages: reactMessages() })
    const g = gate()
    w.on(addKey(2), g.handler)
    await tap(rx(row('本文2'), '😀 1 人'))
    await adv(50)

    await longPress(rx(row('本文2'), '😀 1 人'))

    expect(tipsOpenCount()).toBe(0)
    g.open()
  })

  it('P 別の会話へ移ったら閉じる', async () => {
    await open({ messages: reactMessages() })
    await toState3()

    await leave()
    await comeBack()

    expect(tipsOpenCount()).toBe(0)
  })

  it('P 絵文字が 0 人になって消えたら閉じる', async () => {
    const w = await open({ messages: [tmk(1), withR(tmk(2), R('😀', jiroUser)), tmk(3)] })
    await longPress(rx(row('本文2'), '😀 1 人'))
    expect(tipsOpenCount()).toBe(1)

    await reactExt(w, 2, 'remove', '😀', jiroUser)

    expect(tipsOpenCount()).toBe(0)
  })

  it('P その行が消されたら閉じる', async () => {
    const w = await open({ messages: reactMessages() })
    await toState3()

    await deleteExt(w, 2)

    expect(tipsOpenCount()).toBe(0)
  })

  it('P 出している間に付けた人・名前が変わったら、札の中身も今のものにする（付けた人が増える）', async () => {
    const w = await open({ messages: reactMessages() })
    await toState3()

    await reactExt(w, 2, 'add', '👍', person(5))

    expect(tipText(rx(row('本文2'), '👍 3 人'))).toBe('鈴木 次郎、メンバー1、メンバー5 が付けました')
  })

  it('P 札を出している間に付けた人の表示名が変わったら、札の中身も新しい名前になる（マウスの札と同じ名簿）', async () => {
    stubNarrowScreen()
    const s = makeProfileWorld({
      messages: [
        {
          ...mkE(1),
          reactions: [{ emoji: '👍', count: 1, mine: false, users: [{ id: 2, display_name: '鈴木 次郎' }] }],
          parent_id: null,
          reply_count: 0,
          last_reply_at: null,
        } as WMsg,
      ],
    })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    await connect()
    await settle()
    vi.useFakeTimers()
    const btn = rx(mainItems()[0] as HTMLElement, '👍 1 人')
    await longPress(btn)
    expect(tipText(btn)).toBe('鈴木 次郎 が付けました')

    s.changeExt(2, { display_name: '次郎改' })
    push({ type: 'profile', user_id: 2 })
    await adv(300)

    const now = rx(mainItems()[0] as HTMLElement, '👍 1 人')
    expect(tipOpen(now)).toBe(true)
    expect(tipText(now)).toBe('次郎改 が付けました')
  })

  it('P 札は、マウスを乗せたときも出る（今のまま：hover でボタンの説明が付く）', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await user.hover(btn)

    expect(btn).toHaveAccessibleDescription('鈴木 次郎、メンバー1 が付けました')
  })
})

describe('P 本文をコピー（A-11・Q-408）', () => {
  // 指で行を長押し → 「本文をコピー」を指で押す。
  async function copyByFinger(li: HTMLElement) {
    await longPress(bodyOf(li))
    await tap(opButton(li, '本文をコピー'))
    await adv(50)
  }

  it('P メッセージの操作に「本文をコピー」が出る（マウスを乗せても出る）', async () => {
    await open()
    const li = row('本文2')

    await user.hover(li)

    expect(opsOf(li)).toContain('本文をコピー')
  })

  it('P 押すと、書いた本文のまま writeText に渡す（マークダウンの記号・@ユーザー ID もそのまま）', async () => {
    await open({ messages: [tmk(1, { body: '**本文1** と @jiro と `コード`\n2 行目' })] })
    const li = mainItems()[0] as HTMLElement

    await copyByFinger(li)

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('**本文1** と @jiro と `コード`\n2 行目')
  })

  it('P 押した時点で画面に出ている本文（ほかの画面で直されて届いていれば、新しい本文）をコピーする', async () => {
    const w = await open()
    await longPress(bodyOf(row('本文2')))
    await editExt(w, 2, '直された本文2')

    await tap(opButton(row('直された本文2'), '本文をコピー'))
    await adv(50)

    expect(writeText).toHaveBeenCalledWith('直された本文2')
  })

  it('P コピーできたら、操作を閉じ、行の中に「本文をコピーしました。」（role="status"）を出す', async () => {
    await open()
    const li = row('本文2')

    await copyByFinger(li)

    expect(within(li).getByRole('status')).toHaveTextContent('本文をコピーしました。')
    expect(isActive(li)).toBe(false)
  })

  it('P ブラウザが断ったら、行の中に「コピーできませんでした。」（role="alert"）を出す', async () => {
    await open()
    const li = row('本文2')
    writeText.mockImplementation(() => Promise.reject(new Error('断られた')))

    await copyByFinger(li)

    expect(within(li).getByRole('alert')).toHaveTextContent('コピーできませんでした。')
    expect(within(li).queryByText('本文をコピーしました。')).toBeNull()
  })

  it('P クリップボードの仕組みがない（http の画面など）ときも、「コピーできませんでした。」を出す', async () => {
    await open()
    const li = row('本文2')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })

    await copyOf(li)

    expect(within(li).getByRole('alert')).toHaveTextContent('コピーできませんでした。')
    expect(within(li).queryByText('本文をコピーしました。')).toBeNull()
  })

  it('P 知らせは、ほかの所を押したときに消す', async () => {
    await open()
    const li = row('本文2')
    await copyByFinger(li)
    expect(within(li).getByRole('status')).toBeInTheDocument()

    await tap(bodyOf(row('本文3')))

    expect(within(li).queryByRole('status')).toBeNull()
  })

  it('P 知らせは、別の会話へ移ったときに消す', async () => {
    await open()
    await copyByFinger(row('本文2'))

    await leave()
    await comeBack()

    expect(screen.queryByRole('status', { name: '' })?.textContent ?? '').not.toContain('本文をコピーしました。')
    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
  })

  it('P 知らせは、その行が消えたときに消す', async () => {
    const w = await open()
    await copyByFinger(row('本文2'))

    await deleteExt(w, 2)

    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
  })

  it('P 出せる知らせは 1 つだけ：2 回押しても知らせは 1 つ', async () => {
    await open()
    const li = row('本文2')

    await copyByFinger(li)
    await copyByFinger(li)

    expect(screen.getAllByText('本文をコピーしました。')).toHaveLength(1)
  })

  it('P 出せる知らせは 1 つだけ：別の行でコピーしたら、前の行の知らせは消える', async () => {
    await open()
    const a = row('本文2')
    const b = row('本文3')

    await copyByFinger(a)
    await copyByFinger(b)

    expect(within(a).queryByText('本文をコピーしました。')).toBeNull()
    expect(within(b).getByText('本文をコピーしました。')).toBeInTheDocument()
    expect(screen.getAllByText('本文をコピーしました。')).toHaveLength(1)
  })

  it('P 「できなかった」の知らせも 1 つだけ（成功の知らせと同時に 2 つ出ない）', async () => {
    await open()
    const a = row('本文2')
    const b = row('本文3')

    await copyByFinger(a)
    writeText.mockImplementation(() => Promise.reject(new Error('断られた')))
    await copyByFinger(b)

    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
    expect(screen.getAllByText('コピーできませんでした。')).toHaveLength(1)
  })

  it('P 指で「本文をコピー」を押したときは、操作が閉じる（押して入ったフォーカスなので）', async () => {
    await open()
    const li = row('本文2')

    await copyByFinger(li)

    expect(isActive(li)).toBe(false)
  })

  it('P キーボードで押したときは、フォーカスは「本文をコピー」に残り、操作は出たまま', async () => {
    await open()
    const li = row('本文2')
    await keyboardInto(li)
    // 操作の箱の「本文をコピー」へ Tab で進む
    const copy = opButton(li, '本文をコピー')
    act(() => copy.focus())

    await user.keyboard('{Enter}')
    await adv(50)

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(copy)
    expect(within(li).getByRole('status')).toHaveTextContent('本文をコピーしました。')
    // 操作が出たままか（キーボードで入ったときの「出す」は CSS の :focus-visible）は、行の中にコピーのボタンが残っていることで見る
    expect(copy.isConnected).toBe(true)
  })

  it('P コピーの返事を待つ間に行が消えたら、知らせを出さない', async () => {
    const w = await open()
    const li = row('本文2')
    let settle: () => void = () => {}
    writeText.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve
        }),
    )
    await longPress(bodyOf(li))
    await tap(opButton(li, '本文をコピー'))
    await deleteExt(w, 2)

    settle()
    await adv(100)

    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
    expect(screen.queryByText('コピーできませんでした。')).toBeNull()
  })

  it('P コピーの返事を待つ間に別の会話へ移ったら、知らせを出さない（戻っても出ていない）', async () => {
    await open()
    const li = row('本文2')
    let settle: () => void = () => {}
    writeText.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve
        }),
    )
    await longPress(bodyOf(li))
    await tap(opButton(li, '本文をコピー'))
    await leave()

    settle()
    await adv(100)
    await comeBack()

    expect(screen.queryByText('本文をコピーしました。')).toBeNull()
  })

  it('P 本文が空のメッセージ（添付だけ）には、本文をコピーを出さない（マウスを乗せても）', async () => {
    stubNarrowScreen()
    makeAttachWorld({ messages: [amk(1, [att(10, 'a.png')], { body: '' })] })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(screen.getByRole('button', { name: 'a.png を大きく見る' })).toBeInTheDocument())
    vi.useFakeTimers()
    const li = outerLi(screen.getByRole('button', { name: 'a.png を大きく見る' }))

    await user.hover(li)

    expect(opsOf(li)).not.toContain('本文をコピー')
  })

  it('P 消されたメッセージ（消された親）には、本文をコピーを出さない（マウスを乗せても）', async () => {
    await open({ messages: deletedParent() })
    const li = mainItems().find((x) => /このメッセージは削除されました/.test(x.textContent ?? '')) as HTMLElement

    await user.hover(li)

    expect(opsOf(li)).not.toContain('本文をコピー')
  })

  it('P キーボードで行に入ったときも、本文をコピーが出る', async () => {
    await open()
    const li = row('本文2')

    await keyboardInto(li)

    expect(opsOf(li)).toContain('本文をコピー')
  })

  it.todo('Playwright で確かめる：行の上の長押しで文字を選ばせない CSS（user-select: none・-webkit-touch-callout: none。マウスのない画面は行にいつも、マウスもある画面は指で押している間だけ）')

})

describe('P 長押しを広い幅で（Q-407）', () => {
  it('P 広い幅でも、リンクの上の長押しは操作を出さない（ブラウザのメニューに任せる）', async () => {
    await open({ wide: true, messages: [tmk(1, { body: '本文1 https://example.com/ です' })] })
    const li = row('本文1')
    const link = within(li).getByRole('link')

    await hold(link)

    expect(isActive(li)).toBe(false)
    expect(menuStopped(link)).toBe(false)
  })

  it('P 広い幅でも、絵文字のボタンの長押しで札が出る', async () => {
    await open({ wide: true, messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')

    await hold(btn)

    expect(tipOpen(btn)).toBe(true)
  })

  it('P 広い幅でも、長押しで出る操作は同じ（自分のメッセージ）', async () => {
    await open({ wide: true })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー', '編集', '削除'))
  })
})

// ===========================================================================
// S. スレッドの列（返信）でも、同じ長押し
// ===========================================================================

describe('S スレッドの列でも同じ長押し', () => {
  async function openThreadWith(messages: TMsg[], o: { wide?: boolean } = {}) {
    const w = await open({ messages, wide: o.wide })
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    return w
  }

  it('S 返信の行を長押しすると、操作が出る（他人の返信：リアクションを付ける・本文をコピー。スレッドで返信は出ない）', async () => {
    await openThreadWith([tmk(1), rep(1001, 1)])
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(isActive(li)).toBe(true)
    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', '本文をコピー'))
  })

  it('S 自分の返信を長押しすると、編集・削除も出る', async () => {
    await openThreadWith([tmk(1), rep(1001, 1, { user: taroUser })])
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', '本文をコピー', '編集', '削除'))
  })

  it('S 広い幅のスレッドの列でも、指なら長押しで出る', async () => {
    await openThreadWith([tmk(1), rep(1001, 1)], { wide: true })
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(isActive(li)).toBe(true)
  })

  it('S 親を長押しすると、何もしない（操作を出さない・色も変えない）。文字を選ばせず、メニューは止める（Q-119）', async () => {
    await openThreadWith([tmk(1), rep(1001, 1)])
    const text = within(threadColumn()).getByText('本文1')

    await hold(text)
    release(text)

    expect(activeCount()).toBe(0)
    expect(threadColumn().querySelector(ACTION_BOX + ' button[data-action="edit"]')).toBeNull()
    expect(menuStopped(text)).toBe(true)
  })

  it('S 親のリアクションの絵文字のボタンを長押しすると、札を出す（Q-119・Q-410）', async () => {
    const w = await openThreadWith([withR(tmk(1), R('👍', jiroUser)), rep(1001, 1)])
    const btn = within(threadColumn()).getByRole('button', { name: '👍 1 人' })

    await longPress(btn)
    await adv(100)

    expect(tipOpen(btn)).toBe(true)
    expect(reactCalls(w)).toBe(0)
  })

  it('S 返信の行の「本文をコピー」で、返信の本文をコピーする', async () => {
    await openThreadWith([tmk(1), rep(1001, 1, { body: '返信1001 **太字**' })])
    const li = replyRowWith('返信1001')

    await longPress(li)
    await tap(opButton(li, '本文をコピー'))
    await adv(50)

    expect(writeText).toHaveBeenCalledWith('返信1001 **太字**')
    expect(within(li).getByRole('status')).toHaveTextContent('本文をコピーしました。')
  })

  it('S スレッドの列の絵文字のボタンを長押しすると、札が出る。離しても付ける・取り消すをしない', async () => {
    const w = await openThreadWith([tmk(1), withR(rep(1001, 1), R('👍', jiroUser))])
    const li = replyRowWith('返信1001')
    const btn = rx(li, '👍 1 人')

    await longPress(btn)
    await adv(100)

    expect(tipOpen(btn)).toBe(true)
    expect(reactCalls(w)).toBe(0)
  })

  it('S スレッドの列で操作を出したあと、別の会話へ移ると閉じる', async () => {
    await openThreadWith([tmk(1), rep(1001, 1)])
    await longPress(replyRowWith('返信1001'))

    await leave()

    expect(activeCount()).toBe(0)
  })

  it('S 本流で操作を出している間に、スレッドの列の行を長押しすると、そちらへ移る（出せるのは 1 行だけ）', async () => {
    await openThreadWith([tmk(1), tmk(2), rep(1001, 1)], { wide: true })
    const main = row('本文2')
    await longPress(bodyOf(main))
    expect(isActive(main)).toBe(true)

    const reply = replyRowWith('返信1001')
    await longPress(reply)

    expect(isActive(main)).toBe(false)
    expect(isActive(reply)).toBe(true)
    expect(activeCount()).toBe(1)
  })
})

// ===========================================================================
// D 状態 6・7（コピーの返事を待っている・コピーの知らせを出している）
// ===========================================================================

describe('D 状態6（コピーの返事を待っている）', () => {
  it('D 状態6×指を置く（行）— 1 へ：返事は待ったまま（コピーはやり直さず、知らせもまだ出ない）', async () => {
    await open()
    await toState6(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    await adv(100)

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(isActive(other)).toBe(false)
    expect(statusCount()).toBe(0)
  })

  it.todo('D 状態6×0.5秒たつ — 起こりえない：1 から来る（6 の中に、指を置いたまま数えている時計はない）')

  it('D 状態6×10px以上動く・スクロール — 待ったまま：返事が来たら知らせを出す', async () => {
    await open()
    const pc = await toState6(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    move(bodyOf(other), 30, 0)
    cancel(bodyOf(other))
    await adv(600)
    await pc.resolve()

    expect(isActive(other)).toBe(false)
    expect(statusCount()).toBe(1)
  })

  it('D 状態6×指を離す — 待ったまま：返事が来たら知らせを出す', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    up(bodyOf(row('本文3')))
    await pc.resolve()

    expect(statusCount()).toBe(1)
  })

  it('D 状態6×2本目の指 — 待ったまま：返事が来たら知らせを出す', async () => {
    await open()
    const pc = await toState6(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    down(bodyOf(other), { id: 2, x: 160 })
    await adv(600)
    await pc.resolve()

    expect(isActive(other)).toBe(false)
    expect(statusCount()).toBe(1)
  })

  it('D 状態6×ほかの所を短く押す — 返事が来ても知らせを出さない → 0', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    await tap(bodyOf(row('本文3')))
    await pc.resolve()

    expect(statusCount()).toBe(0)
    expect(screen.queryByText(COPY_FAILED)).toBeNull()
  })

  it('D 状態6×その行が消される — 知らせを出さない → 0（断られたときの赤い文も出さない）', async () => {
    const w = await open()
    const pc = await toState6(row('本文2'))

    await deleteExt(w, 2)
    await pc.resolve()

    expect(statusCount()).toBe(0)
    expect(screen.queryByText(COPY_FAILED)).toBeNull()
  })

  it('D 状態6×その行が書き換わる — 待ったまま：コピーしたのは押した時点の本文。返事が来たら知らせを出す', async () => {
    const w = await open()
    const pc = await toState6(row('本文2'))

    await editExt(w, 2, '直された本文2')
    await pc.resolve()

    expect(writeText).toHaveBeenCalledWith('本文2')
    expect(statusCount()).toBe(1)
  })

  it('D 状態6×別の会話・スレッドへ移る — 知らせを出さない → 0（戻っても出ていない）', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    await leave()
    await pc.resolve()
    await comeBack()

    expect(statusCount()).toBe(0)
  })

  it('D 状態6×キーボードで行に入る — 待ったまま：返事が来たら知らせを出す', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    await keyboardInto(row('本文3'))
    await pc.resolve()

    expect(statusCount()).toBe(1)
  })

  it('D 状態6×マウスを乗せる・押す — マウスで押す：ほかの所なら、返事が来ても知らせを出さない → 0', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    await user.click(bodyOf(row('本文3')))
    await pc.resolve()

    expect(statusCount()).toBe(0)
  })
})

describe('D 状態7（コピーの知らせを出している）', () => {
  it('D 状態7×指を置く（行）— 1 へ：知らせは出たまま。0.5 秒たって長押しが効いたら消す', async () => {
    await open()
    await toState7(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    await adv(100)
    expect(statusCount()).toBe(1)
    await adv(400)

    expect(statusCount()).toBe(0)
    expect(isActive(other)).toBe(true)
  })

  it.todo('D 状態7×0.5秒たつ — 起こりえない：1 から来る（7 の中に、指を置いたまま数えている時計はない）')

  it('D 状態7×10px以上動く・スクロール — 出たまま', async () => {
    await open()
    await toState7(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    move(bodyOf(other), 30, 0)
    cancel(bodyOf(other))
    await adv(600)

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×指を離す — 出たまま（押し始めのない離しだけでは消えない）', async () => {
    await open()
    await toState7(row('本文2'))

    up(bodyOf(row('本文3')))
    await adv(100)

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×2本目の指 — 出たまま', async () => {
    await open()
    await toState7(row('本文2'))
    const other = row('本文3')

    down(bodyOf(other))
    down(bodyOf(other), { id: 2, x: 160 })
    await adv(600)

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×ほかの所を短く押す — 消す → 0', async () => {
    await open()
    await toState7(row('本文2'))

    await tap(bodyOf(row('本文3')))

    expect(statusCount()).toBe(0)
  })

  it('D 状態7×ほかの所を短く押す — そのあと、もう一度「本文をコピー」を押したときは、新しい知らせ 1 つ', async () => {
    await open()
    await toState7(row('本文2'))
    await tap(bodyOf(row('本文3')))

    await copyOf(row('本文2'))

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×その行が消される — 消す → 0', async () => {
    const w = await open()
    await toState7(row('本文2'))

    await deleteExt(w, 2)

    expect(statusCount()).toBe(0)
  })

  it('D 状態7×その行が書き換わる — 出たまま', async () => {
    const w = await open()
    await toState7(row('本文2'))

    await editExt(w, 2, '直された本文2')

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×別の会話・スレッドへ移る — 消す → 0', async () => {
    await open()
    await toState7(row('本文2'))

    await leave()
    await comeBack()

    expect(statusCount()).toBe(0)
  })

  it('D 状態7×キーボードで行に入る — 出たまま', async () => {
    await open()
    await toState7(row('本文2'))

    await keyboardInto(row('本文3'))

    expect(statusCount()).toBe(1)
  })

  it('D 状態7×マウスを乗せる・押す — マウスで押す：ほかの所なら消す → 0', async () => {
    await open()
    await toState7(row('本文2'))

    await user.click(bodyOf(row('本文3')))

    expect(statusCount()).toBe(0)
  })
})

// ===========================================================================
// D2. 足した出来事の表（別の行を長押し・絵文字を長押し・操作のボタンを押す・click が来ない・チャンネルが消える）
// ===========================================================================

function reactMessages2(): TMsg[] {
  return [withR(tmk(1), R('🎉', jiroUser)), withR(tmk(2), R('👍', jiroUser, person(1)), R('😀', jiroUser)), tmk(3)]
}

describe('D2 状態0（何もない）', () => {
  it('D2 状態0×別の行の本文を長押し — 2 へ：その行で操作が出る', async () => {
    await open()
    await longPress(bodyOf(row('本文3')))

    expect(isActive(row('本文3'))).toBe(true)
  })

  it('D2 状態0×絵文字を長押し — 3 へ：札が出る', async () => {
    await open({ messages: reactMessages2() })
    const btn = rx(row('本文2'), '👍 2 人')

    await longPress(btn)

    expect(tipOpen(btn)).toBe(true)
  })

  it('D2 状態0×操作のボタンを押す — 今の決まり：マウスで出ている操作の「リアクションを付ける」で絵文字の部品が開く', async () => {
    await open()
    const li = row('本文2')

    await user.hover(li)
    await user.click(opButton(li, 'リアクションを付ける'))
    await adv(300)

    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()
  })

  it.todo('D2 状態0×長押しのあとの click が来ない — 起こりえない：長押しをしていないので、捨てる click も印もない')

  it('D2 状態0×ログアウト・会話から抜ける・チャンネルが消える — 今の決まり：何も出ない・壊れない（チャンネルが消える場合）', async () => {
    const w = await open()

    await channelGone(w)

    expect(activeCount()).toBe(0)
    expect(tipsOpenCount()).toBe(0)
  })
})

describe('D2 状態1（指を置いている・0.5 秒前）', () => {
  it.todo('D2 状態1×別の行の本文を長押し — 起こりえない：指は 1 本で、今の指の 0.5 秒が先に来る')
  it.todo('D2 状態1×絵文字を長押し — 起こりえない：同じ（指は 1 本で、今の指の 0.5 秒が先に来る）')
  it.todo('D2 状態1×操作のボタンを押す — 起こりえない：指で押している間は、ほかのボタンを押せない')
  it.todo('D2 状態1×長押しのあとの click が来ない — 起こりえない：まだ長押しになっていないので、捨てる click がない')

  it('D2 状態1×ログアウト・会話から抜ける・チャンネルが消える — 0 へ：部品が外れて、0.5 秒たっても何も出ない', async () => {
    const w = await open()
    down(bodyOf(row('本文2')))
    await adv(100)

    await channelGone(w)
    await adv(600)

    expect(activeCount()).toBe(0)
  })
})

describe('D2 状態2（操作を出している）', () => {
  it('D2 状態2×別の行の本文を長押し — 別の行へ移す（2 のまま）', async () => {
    await open()
    await toState2(row('本文2'))

    await longPress(bodyOf(row('本文3')))

    expect(isActive(row('本文2'))).toBe(false)
    expect(isActive(row('本文3'))).toBe(true)
    expect(activeCount()).toBe(1)
  })

  it('D2 状態2×絵文字を長押し — 操作を閉じて札 → 3（同じ行・別の行のどちらも）', async () => {
    await open({ messages: reactMessages2() })
    // 同じ行
    await toState2(row('本文2'))
    const same = rx(row('本文2'), '👍 2 人')
    await longPress(same)
    expect(isActive(row('本文2'))).toBe(false)
    expect(tipOpen(same)).toBe(true)

    // 別の行
    await tap(bodyOf(row('本文3')))
    await toState2(row('本文3'))
    const other = rx(row('本文1'), '🎉 1 人')
    await longPress(other)
    expect(isActive(row('本文3'))).toBe(false)
    expect(tipOpen(other)).toBe(true)
    expect(tipsOpenCount()).toBe(1)
  })

  it('D2 状態2×操作のボタンを押す — 閉じる → 0（本文をコピーは → 6：返事を待っていて、操作は閉じる）', async () => {
    await open()
    const li = row('本文2')
    await toState2(li)
    await tap(opButton(li, '編集'))
    await adv(50)
    expect(isActive(li)).toBe(false)

    const pc = await toState6(row('本文3'))
    expect(isActive(row('本文3'))).toBe(false)
    await pc.resolve()
  })

  it('D2 状態2×長押しのあとの click が来ない — 2 のまま。次に指を置いた短い押しは捨てられず、ふつうに閉じる', async () => {
    await open()
    const li = row('本文2')
    await hold(bodyOf(li))
    up(bodyOf(li))
    expect(isActive(li)).toBe(true)

    await tap(bodyOf(li))

    expect(isActive(li)).toBe(false)
  })

  it('D2 状態2×ログアウト・会話から抜ける・チャンネルが消える — 消える → 0', async () => {
    const w = await open()
    await toState2(row('本文2'))

    await channelGone(w)

    expect(activeCount()).toBe(0)
  })
})

describe('D2 状態3（札を出している）', () => {
  it('D2 状態3×別の行の本文を長押し — 札を閉じて操作 → 2', async () => {
    await open({ messages: reactMessages() })
    const btn = await toState3()

    await longPress(bodyOf(row('本文3')))

    expect(tipOpen(btn)).toBe(false)
    expect(isActive(row('本文3'))).toBe(true)
    expect(tipsOpenCount()).toBe(0)
  })

  it('D2 状態3×絵文字を長押し — 札を移す → 3（出せるのは全部で 1 つ）', async () => {
    await open({ messages: reactMessages2() })
    const first = await toState3()
    const second = rx(row('本文2'), '😀 1 人')

    await longPress(second)

    expect(tipOpen(first)).toBe(false)
    expect(tipOpen(second)).toBe(true)
    expect(tipsOpenCount()).toBe(1)
    expect(activeCount()).toBe(0)
  })

  it.todo('D2 状態3×操作のボタンを押す — 起こりえない：札を出している間、長押しの操作は出ていない（マウス・キーボードで出ている操作を押すと、今の決まりで札は閉じる）')

  it('D2 状態3×長押しのあとの click が来ない — 3 のまま。次に指を置いたときに印を消すので、次の短い押しは付ける・取り消すが通る', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)
    expect(tipOpen(btn)).toBe(true)
    expect(reactCalls(w)).toBe(0)

    await tap(rx(row('本文2'), '👍 2 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('D2 状態3×ログアウト・会話から抜ける・チャンネルが消える — 消える → 0', async () => {
    const w = await open({ messages: reactMessages() })
    await toState3()

    await channelGone(w)

    expect(tipsOpenCount()).toBe(0)
  })
})

describe('D2 状態4（その行を編集中）', () => {
  it('D2 状態4×別の行の本文を長押し — その行に出る操作があれば → 2。編集は続く', async () => {
    await open()
    await startEdit(row('本文2'), '書きかけ')

    await longPress(bodyOf(row('本文3')))

    expect(isActive(row('本文3'))).toBe(true)
    expect((editBoxIn(editingItem() as HTMLElement) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D2 状態4×絵文字を長押し — 3。編集は続く', async () => {
    await open({ messages: reactMessages2() })
    await startEdit(row('本文3'), '書きかけ')
    const btn = rx(row('本文2'), '😀 1 人')

    await longPress(btn)

    expect(tipOpen(btn)).toBe(true)
    expect((editBoxIn(editingItem() as HTMLElement) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D2 状態4×操作のボタンを押す — 今の決まり：編集中の行の「本文をコピー」は、保存してある本文をコピーする', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li, '書きかけ')

    await user.click(opButton(li, '本文をコピー'))
    await adv(50)

    expect(writeText).toHaveBeenCalledWith('本文2')
  })

  it('D2 状態4×長押しのあとの click が来ない — 4 のまま：編集は続く', async () => {
    await open()
    await startEdit(row('本文2'), '書きかけ')
    const other = row('本文3')

    await hold(bodyOf(other))
    up(bodyOf(other))

    expect((editBoxIn(editingItem() as HTMLElement) as HTMLTextAreaElement).value).toBe('書きかけ')
  })

  it('D2 状態4×ログアウト・会話から抜ける・チャンネルが消える — 今の決まり：操作は出ない（書きかけは覚える）', async () => {
    const w = await open()
    await startEdit(row('本文2'), '書きかけ')

    await channelGone(w)

    expect(activeCount()).toBe(0)
  })
})

describe('D2 状態5（削除の確かめの窓・絵文字を選ぶ部品が開いている）', () => {
  it.todo('D2 状態5×別の行の本文を長押し — 起こりえない：窓・部品が開いている間に置いた指は長押しにしない（4.10 の決まり）')
  it.todo('D2 状態5×絵文字を長押し — 起こりえない：同じ（長押しにしない）')

  it('D2 状態5×操作のボタンを押す — 今の決まり：窓の後ろのボタンは押せない（本文をコピーが動かない）', async () => {
    await open()
    await user.hover(row('本文2'))
    await user.click(opButton(row('本文2'), '削除'))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()

    await user.click(opButton(row('本文3'), '本文をコピー'))
    await adv(50)

    expect(writeText).not.toHaveBeenCalled()
  })

  it.todo('D2 状態5×長押しのあとの click が来ない — 起こりえない：長押しにならないので、捨てる click がない')

  it('D2 状態5×ログアウト・会話から抜ける・チャンネルが消える — 今の決まり：操作・札は出ない', async () => {
    const w = await open()
    await user.hover(row('本文2'))
    await user.click(opButton(row('本文2'), '削除'))

    await channelGone(w)

    expect(activeCount()).toBe(0)
    expect(tipsOpenCount()).toBe(0)
  })
})

describe('D2 状態6（コピーの返事を待っている）', () => {
  it('D2 状態6×別の行の本文を長押し — 2 へ。知らせは出さない', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    await longPress(bodyOf(row('本文3')))
    await pc.resolve()

    expect(isActive(row('本文3'))).toBe(true)
    expect(statusCount()).toBe(0)
  })

  it('D2 状態6×絵文字を長押し — 3 へ。知らせは出さない', async () => {
    await open({ messages: reactMessages2() })
    const pc = await toState6(row('本文3'))
    const btn = rx(row('本文2'), '😀 1 人')

    await longPress(btn)
    await pc.resolve()

    expect(tipOpen(btn)).toBe(true)
    expect(statusCount()).toBe(0)
  })

  it('D2 状態6×操作のボタンを押す — 本文をコピー：新しいほうの知らせだけ出す（1 回目の返事が遅れて届いても、知らせは 1 つ）', async () => {
    await open()
    const li = row('本文2')
    const pc = await toState6(li)
    await user.hover(li)
    await user.click(opButton(li, '本文をコピー'))
    await adv(20)
    expect(writeText).toHaveBeenCalledTimes(2)

    await pc.resolve(1)
    expect(statusCount()).toBe(1)
    await pc.resolve(0)

    expect(statusCount()).toBe(1)
  })

  it('D2 状態6×操作のボタンを押す — ほかの操作（スレッドで返信）：知らせを出さない', async () => {
    await open()
    const li = row('本文2')
    const pc = await toState6(li)
    await user.hover(li)
    await user.click(opButton(li, 'スレッドで返信'))
    await adv(300)

    await pc.resolve()

    expect(statusCount()).toBe(0)
  })

  it.todo('D2 状態6×長押しのあとの click が来ない — 起こりえない：長押しが効いた時点で 2・3 へ移る（設計書の表の同じ行の左の 2 列）')

  it('D2 状態6×ログアウト・会話から抜ける・チャンネルが消える — 知らせを出さない → 0', async () => {
    const w = await open()
    const pc = await toState6(row('本文2'))

    await channelGone(w)
    await pc.resolve()

    expect(statusCount()).toBe(0)
    expect(screen.queryByText(COPY_FAILED)).toBeNull()
  })
})

describe('D2 状態7（コピーの知らせを出している）', () => {
  it('D2 状態7×別の行の本文を長押し — 2 へ。知らせは消す', async () => {
    await open()
    await toState7(row('本文2'))

    await longPress(bodyOf(row('本文3')))

    expect(isActive(row('本文3'))).toBe(true)
    expect(statusCount()).toBe(0)
  })

  it('D2 状態7×絵文字を長押し — 3 へ。知らせは消す', async () => {
    await open({ messages: reactMessages2() })
    await toState7(row('本文3'))
    const btn = rx(row('本文2'), '😀 1 人')

    await longPress(btn)

    expect(tipOpen(btn)).toBe(true)
    expect(statusCount()).toBe(0)
  })

  it('D2 状態7×操作のボタンを押す — 本文をコピー：新しい知らせ 1 つ', async () => {
    await open()
    const li = row('本文2')
    await toState7(li)

    await copyOf(li)

    expect(statusCount()).toBe(1)
  })

  it('D2 状態7×操作のボタンを押す — ほかの操作（編集）：知らせを消す', async () => {
    await open()
    const li = row('本文2')
    await toState7(li)
    await user.hover(li)

    await user.click(opButton(li, '編集'))

    expect(statusCount()).toBe(0)
  })

  it.todo('D2 状態7×長押しのあとの click が来ない — 起こりえない：長押しが効いた時点で 2・3 へ移る（設計書の表の同じ行の左の 2 列）')

  it('D2 状態7×ログアウト・会話から抜ける・チャンネルが消える — 消える → 0', async () => {
    const w = await open()
    await toState7(row('本文2'))

    await channelGone(w)

    expect(statusCount()).toBe(0)
  })
})

// ===========================================================================
// U. 誰が長押ししたか（足した行）
// ===========================================================================

// DM は、ワークスペースの返事の dms に届く（チャンネルの一覧には入らない）。会話 7 を DM にする。
const dmWith7 = [{ id: 7, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }]

describe('U 誰が長押ししたか（足した行）', () => {
  it('U DM の相手のメッセージ — リアクションを付ける・スレッドで返信・本文をコピー（オーナーでも削除は出ない）', async () => {
    await open({ messages: [others(1), others(2)], channels: [ch(8, 'random', { general: true })], dms: dmWith7, isOwner: true })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', 'スレッドで返信', '本文をコピー'))
  })

  it('U スレッドの列の返信（自分）— リアクションを付ける・本文をコピー・編集・削除', async () => {
    await openThreadFor([tmk(1), rep(1001, 1, { user: taroUser })])
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', '本文をコピー', '編集', '削除'))
  })

  it('U スレッドの列の返信（他人）— リアクションを付ける・本文をコピー', async () => {
    await openThreadFor([tmk(1), rep(1001, 1)])
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', '本文をコピー'))
  })

  it('U スレッドの列の返信（他人。自分がワークスペースのオーナーでチャンネルの中）— 削除も出る', async () => {
    await openThreadFor([tmk(1), rep(1001, 1)], { isOwner: true })
    const li = replyRowWith('返信1001')

    await longPress(li)

    expect(opsOf(li)).toEqual(sorted('リアクションを付ける', '本文をコピー', '削除'))
  })

  it('U スレッドの列の親（消されていない）— 出る操作がない＝何もしない（色も変えない）', async () => {
    await openThreadFor([tmk(1), rep(1001, 1)])

    await longPress(within(threadColumn()).getByText('本文1'))

    expect(activeCount()).toBe(0)
  })

  it('U ワークスペースのオーナー（チャンネルの中）の、他人のメッセージ — 削除が足される（本流）', async () => {
    await open({ messages: [others(1), others(2)], isOwner: true })
    const li = row('本文2')

    await longPress(bodyOf(li))

    expect(opsOf(li)).toContain('削除')
    expect(opsOf(li)).not.toContain('編集')
  })
})

// ===========================================================================
// R PR 前のレビュー（2026-12-18）で見つけた場面。Q-413〜Q-416 と、捨てる印・出せるのは全部で 1 つ・部品が開いている、など
// ===========================================================================

describe('R 長押しのあとの click を捨てる印（4.10。捨てるのは離しの click だけ）', () => {
  it('R click が来なかったあと、キーボードの Enter で押したボタンは動く（捨てない）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)

    btn.focus()
    await user.keyboard('{Enter}')
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('R click が来なかったあと、マウスで押したボタンは動く（捨てない）', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)

    await user.click(rx(row('本文2'), '👍 2 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('R click が来なかったあと、一覧の外（入力欄の絵文字のボタン）を指で押すと、ふつうに動く', async () => {
    await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)

    await tap(screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement)
    await adv(300)

    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()
  })

  it('R 指を離してから 1 秒より後に来た click は、捨てない', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)
    await adv(1100)

    fireEvent.click(rx(row('本文2'), '👍 2 人'), { detail: 1 })
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('R 本流で長押しして click が来なかったあと、スレッドの列のボタンを指で押すと動く（印は列ごとでなく 1 つ）', async () => {
    const w = await open({
      messages: [tmk(1), withR(tmk(2), R('👍', jiroUser)), withR(rep(1001, 1), R('😀', jiroUser))],
      wide: true,
    })
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    const mainBtn = rx(row('本文2'), '👍 1 人')
    await hold(mainBtn)
    up(mainBtn)

    await tap(rx(replyRowWith('返信1001'), '😀 1 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })

  it('R 押している間に行が消えても、0.5 秒押していたら、離しの click は、ずれて来た別の行のボタンに当たっても捨てる（Q-416）', async () => {
    const w = await open({ messages: [tmk(1), tmk(2), withR(tmk(3), R('👍', jiroUser))] })
    down(bodyOf(row('本文2')))
    await adv(200)
    await deleteExt(w, 2)
    await adv(300)
    const btn = rx(row('本文3'), '👍 1 人')

    release(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(0)
    expect(activeCount()).toBe(0)
    // 次の短い押しは、ふつうに動く
    await tap(rx(row('本文3'), '👍 1 人'))
    await adv(100)
    expect(reactCalls(w)).toBe(1)
  })

  it('R 指を離してから 1 秒ちょうどに来た click は、まだ捨てる', async () => {
    const w = await open({ messages: reactMessages() })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    up(btn)
    await adv(1000)

    fireEvent.click(rx(row('本文2'), '👍 2 人'), { detail: 1 })
    await adv(100)

    expect(reactCalls(w)).toBe(0)
  })

  it('R 指で長押ししたまま、マウス（同じ番号 1）で押して離しても、指の印はさわらない（指の離しの click を捨てる）', async () => {
    const w = await open({ messages: reactMessages(), wide: true })
    const btn = rx(row('本文2'), '👍 2 人')
    await hold(btn)
    expect(tipOpen(btn)).toBe(true)

    await user.click(bodyOf(row('本文3')))
    await adv(100)
    release(rx(row('本文2'), '👍 2 人'))
    await adv(100)

    expect(reactCalls(w)).toBe(0)
  })

  it('R 押している間に行が消えて、0.5 秒より前に離したときは、ふつうの押しとして通す（Q-416）', async () => {
    const w = await open({ messages: [tmk(1), tmk(2), withR(tmk(3), R('👍', jiroUser))] })
    down(bodyOf(row('本文2')))
    await adv(100)
    await deleteExt(w, 2)
    const btn = rx(row('本文3'), '👍 1 人')

    release(btn)
    await adv(100)

    expect(reactCalls(w)).toBe(1)
  })
})

describe('R ブラウザのメニュー（contextmenu）を止めるのは指のときだけ（4.10。マウスは今までどおり）', () => {
  it('R 指で触ったあとでも、マウスで押したあとの右クリックのメニューは止めない', async () => {
    await open()
    const body = bodyOf(row('本文2'))
    await tap(bodyOf(row('本文3')))

    down(body, { type: 'mouse' })
    up(body, { type: 'mouse' })

    expect(menuStopped(body)).toBe(false)
  })

  it('R 指で触ったあとでも、キーボードのメニューキーで出すメニューは止めない', async () => {
    await open()
    const body = bodyOf(row('本文2'))
    await tap(body)

    fireEvent.keyDown(body, { key: 'ContextMenu' })

    expect(menuStopped(body)).toBe(false)
  })

  it('R 指の長押しのメニューは止める（同じ行・同じ所で、指とマウスを比べる）', async () => {
    await open()
    const body = bodyOf(row('本文2'))
    await hold(body)

    expect(menuStopped(body)).toBe(true)
  })
})

describe('R 出せるのは全部で 1 つ（本流とスレッドの列をまたぐ。4.10）', () => {
  async function openWide() {
    const w = await open({ messages: [tmk(1), tmk(2), rep(1001, 1)], wide: true })
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    return w
  }

  it('R 本流で長押しして click が来ないまま、スレッドの列で長押しすると、本流の操作は閉じる', async () => {
    await openWide()
    const main = row('本文2')
    await hold(bodyOf(main))
    up(bodyOf(main))
    expect(isActive(main)).toBe(true)

    const reply = replyRowWith('返信1001')
    await hold(reply)
    up(reply)

    expect(isActive(main)).toBe(false)
    expect(isActive(reply)).toBe(true)
    expect(activeCount()).toBe(1)
  })

  it('R 本流でコピーの知らせを出したまま、スレッドの列で「本文をコピー」を押すと、知らせはスレッドの列の 1 つだけ', async () => {
    await openWide()
    await toState7(row('本文2'))

    const reply = replyRowWith('返信1001')
    await longPress(reply)
    await tap(opButton(reply, '本文をコピー'))
    await adv(50)

    expect(within(row('本文2')).queryByText(COPIED)).toBeNull()
    expect(within(replyRowWith('返信1001')).getByText(COPIED)).toBeInTheDocument()
    expect(statusCount()).toBe(1)
  })

  it('R 本流でコピーの知らせを出したまま、スレッドの列の「本文をコピー」をマウスで押すと（長押しなし）、本流の知らせは消える', async () => {
    await openWide()
    await toState7(row('本文2'))

    const reply = replyRowWith('返信1001')
    await user.hover(reply)
    await user.click(opButton(reply, '本文をコピー'))
    await adv(50)

    expect(within(row('本文2')).queryByText(COPIED)).toBeNull()
    expect(statusCount()).toBe(1)
  })

  it('R 本流のコピーが返事待ちのまま、スレッドの列で「本文をコピー」を押すと、本流の返事が来ても知らせは出さない', async () => {
    await openWide()
    const pc = await toState6(row('本文2'))

    const reply = replyRowWith('返信1001')
    await longPress(reply)
    await tap(opButton(reply, '本文をコピー'))
    await pc.resolve(0)
    await pc.resolve(1)

    expect(within(row('本文2')).queryByText(COPIED)).toBeNull()
    expect(statusCount()).toBe(1)
  })

  it('R スレッドの列で札を出したまま、本流で長押しすると、札は閉じる', async () => {
    const w = await open({ messages: [tmk(1), tmk(2), withR(rep(1001, 1), R('😀', jiroUser))], wide: true })
    void w
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    const btn = rx(replyRowWith('返信1001'), '😀 1 人')
    await hold(btn)
    up(btn)
    expect(tipOpen(btn)).toBe(true)

    await hold(bodyOf(row('本文2')))
    up(bodyOf(row('本文2')))

    expect(tipsOpenCount()).toBe(0)
    expect(isActive(row('本文2'))).toBe(true)
  })
})

describe('R ブラウザの戻る・進む（同じ会話のまま）', () => {
  it('R コピーの返事待ちのまま戻る・進むをすると、返事が来ても知らせは出さない', async () => {
    await open()
    const pc = await toState6(row('本文2'))

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await pc.resolve()

    expect(statusCount()).toBe(0)
  })
})

describe('R 部品が開いている間に置いた指は、長押しにしない（4.10 の表の状態 5）', () => {
  it('R 入力欄の絵文字の部品が開いている間に、行を長押ししても操作は出ない', async () => {
    await open()
    await user.click(screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement)
    await adv(300)
    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()

    await hold(bodyOf(row('本文2')))
    up(bodyOf(row('本文2')))

    expect(activeCount()).toBe(0)
  })

  it('R スレッドの列の入力欄の絵文字の部品が開いている間に、本流の行を長押ししても操作は出ない', async () => {
    await open({ messages: [tmk(1), tmk(2), rep(1001, 1)], wide: true })
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    await user.click(within(threadColumn()).getByRole('button', { name: '絵文字を入れる' }))
    await adv(300)
    expect(screen.getByRole('dialog', { name: '絵文字を選ぶ' })).toBeInTheDocument()

    await hold(bodyOf(row('本文2')))
    up(bodyOf(row('本文2')))

    expect(activeCount()).toBe(0)
  })

  it('R 部品が、一覧の見張りより先に閉じても（本物のブラウザの順）、指を置いた瞬間に開いていたら長押しにしない', async () => {
    await open()
    await user.click(screen.getAllByRole('button', { name: '絵文字を入れる' })[0] as HTMLElement)
    await adv(300)
    const picker = screen.getByRole('dialog', { name: '絵文字を選ぶ' })
    // 本物のブラウザでは、部品が閉じたあと、一覧の見張りが動く前に、描き直しで部品が消える（名簿からも外れる）ことがある。
    // それを、一覧の見張りより先に（document の capture で）、すぐに描き直して（flushSync）再現する。
    let closedEarly = false
    const closeEarly = () => {
      flushSync(() => {
        fireEvent.keyDown(picker, { key: 'Escape' })
      })
      closedEarly = !picker.isConnected && openPartCount() === 0
    }
    document.addEventListener('pointerdown', closeEarly, { capture: true, once: true })

    await hold(bodyOf(row('本文2')))
    up(bodyOf(row('本文2')))

    // 再現できたこと（一覧の見張りの前に、部品は消え、名簿も空だった）を確かめてから、長押しにならないことを見る。
    expect(closedEarly).toBe(true)
    expect(activeCount()).toBe(0)
  })

  it('R 名前の札が開いている間に、行を長押ししても操作は出ない', async () => {
    await open({ messages: [tmk(1), others(2), tmk(3)] })
    await user.click(nameButtonOf(row('本文2')))
    await adv(300)
    expect(document.querySelector('.member-card')).not.toBeNull()

    await hold(bodyOf(row('本文3')))
    // 押している間は閉じない（札は流れの中に場所を取るので、押し終わりに閉じる。Q-419）。
    expect(document.querySelector('.member-card')).not.toBeNull()
    up(bodyOf(row('本文3')))
    // 長押しのあと click が来ない（Android）ときも、離して 0.5 秒で閉じる（前は mousedown を待って閉じず、何も起きなかった）。
    await adv(600)
    expect(document.querySelector('.member-card')).toBeNull()

    expect(activeCount()).toBe(0)
    expect(openPartCount()).toBe(0)
  })
})

describe('R 外を押すと閉じる部品が開く（足した出来事の表の「部品が開く」の列・状態 5 の行。Q-419）', () => {
  const composer = () => screen.getAllByRole('textbox', { name: 'メッセージ' })[0] as HTMLElement
  const suggestList = () => screen.queryByRole('listbox', { name: 'メンションの候補' })

  it('R 状態 1：指を置いたあとにキーで部品が開いても、置いた瞬間には開いていなかったので、0.5 秒たてば長押しは効く（部品は開いたまま）', async () => {
    await open()
    down(bodyOf(row('本文2')))
    act(() => composer().focus())
    await user.keyboard('@')
    expect(suggestList()).not.toBeNull()
    await adv(600)
    expect(isActive(row('本文2'))).toBe(true)
    expect(suggestList()).not.toBeNull()
    up(bodyOf(row('本文2')))
  })

  it('R 状態 2：操作を出したままキーで部品が開くと重なる。次の外の押しで、部品と操作の両方を閉じる', async () => {
    await open()
    await longPress(bodyOf(row('本文2')))
    act(() => composer().focus())
    await user.keyboard('@')
    expect(isActive(row('本文2'))).toBe(true)
    expect(suggestList()).not.toBeNull()

    await tap(bodyOf(row('本文1')))
    await adv(600)
    expect(activeCount()).toBe(0)
    expect(suggestList()).toBeNull()
  })

  it('R 状態 4：編集の欄でメンションの候補が開いている間に欄の外を押すと、候補は押し終わりに閉じ、編集は続く', async () => {
    await open()
    const li = row('本文1')
    const box = await startEdit(li)
    await user.type(box, ' @')
    await adv(300)
    expect(suggestList()).not.toBeNull()

    const outside = bodyOf(row('本文3'))
    down(outside)
    expect(suggestList()).not.toBeNull()
    up(outside)
    fireEvent.click(outside, { detail: 1 })
    await adv(10)
    expect(suggestList()).toBeNull()
    expect(editBoxIn(row('本文1'))).toBeDefined()
  })

  it('R 状態 5 × 2 本目の指：1 本目の押しで閉じる分（名前の札）を、2 本目が触れた瞬間に閉じる。どちらも長押しにしない', async () => {
    await open({ messages: [tmk(1), others(2), tmk(3)] })
    await user.click(nameButtonOf(row('本文2')))
    await adv(300)
    expect(document.querySelector('.member-card')).not.toBeNull()

    down(bodyOf(row('本文3')), { id: 1 })
    expect(document.querySelector('.member-card')).not.toBeNull()
    down(bodyOf(row('本文1')), { id: 2 })
    await adv(10)
    expect(document.querySelector('.member-card')).toBeNull()
    await adv(600)
    expect(activeCount()).toBe(0)
  })

  it('R 状態 5 × スクロール：名前の札は、指がスクロールになった瞬間に閉じる', async () => {
    await open({ messages: [tmk(1), others(2), tmk(3)] })
    await user.click(nameButtonOf(row('本文2')))
    await adv(300)
    down(bodyOf(row('本文3')))
    cancel(bodyOf(row('本文3')))
    await adv(10)
    expect(document.querySelector('.member-card')).toBeNull()
  })
})

describe('R 2 本目の指は、1 本目が一覧の外でも数える（Q-406）', () => {
  it('R 1 本目の指が入力欄の上、2 本目が行の上のときは、長押しにしない', async () => {
    await open()
    const composer = screen.getAllByRole('textbox')[0] as HTMLElement
    down(composer, { id: 1 })
    down(bodyOf(row('本文2')), { id: 2 })
    await adv(600)

    expect(activeCount()).toBe(0)
  })
})

describe('R 編集中の行・日付の線（Q-413・Q-415）', () => {
  it('R 日付の線を長押ししても何もしない（線はそのメッセージのものではない）。メニューは止める', async () => {
    await open()
    const sep = within(row('本文1')).getAllByRole('separator')[0] as HTMLElement

    await hold(sep)
    release(sep)

    expect(activeCount()).toBe(0)
    expect(menuStopped(sep)).toBe(true)
  })

  it('R 「ここから未読」の線・日付の線は、何もしない所（quiet）と見る', () => {
    const li = document.createElement('li')
    li.dataset.msgId = '5'
    li.innerHTML = '<div class="msg-unread-line"><span>ここから未読</span></div><div class="msg-date"><span>日付</span></div><p>本文</p>'
    expect(pressTargetOf(li.querySelector('.msg-unread-line span') as Element)).toEqual({ kind: 'quiet' })
    expect(pressTargetOf(li.querySelector('.msg-date span') as Element)).toEqual({ kind: 'quiet' })
    expect(pressTargetOf(li.querySelector('p') as Element)?.kind).toBe('row')
  })

  it('R 編集中の行の本文の外（名前・時刻・アバター）を長押ししても、その行の操作は出ない', async () => {
    await open()
    const li = row('本文2')
    await startEdit(li)

    await hold(timeOf(li))
    release(timeOf(li))

    expect(isActive(li)).toBe(false)
    expect(activeCount()).toBe(0)
  })
})

describe('R マウスもある画面（タッチの画面のノート PC。Q-414）', () => {
  it('R 指で触ると data-input="touch"、マウスを動かすと "mouse" に戻る（CSS の「乗せると出す」の切りかえ）', async () => {
    await open({ wide: true })
    const body = bodyOf(row('本文2'))

    await tap(body)
    expect(document.documentElement.dataset.input).toBe('touch')

    await user.hover(bodyOf(row('本文3')))
    expect(document.documentElement.dataset.input).toBe('mouse')
  })

  it('R マウスを乗せて見えている操作のボタンを、指で押すと動く（見えていたので捨てない）。指の印は、その押しの click のあとに付ける', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    const btn = opButton(row('本文2'), '削除')

    // 押している間は、まだマウスの印（付けると CSS が箱を消して、click が下の本文へ当たるため）
    down(btn)
    expect(document.documentElement.dataset.input).toBe('mouse')
    await adv(100)
    up(btn)
    fireEvent.click(btn, { detail: 1 })
    await adv(10)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(document.documentElement.dataset.input).toBe('touch')
  })

  it('R マウスを乗せたまま、スクロールなどで下の行が替わったら、前の行の操作のボタンを指で押しても動かない（行を覚えない）', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    // マウスはそのまま、下の行だけが替わった（:hover も本文3 へ移り、本文2 の操作は消えている）。
    mouseRestsOn(bodyOf(row('本文3')))

    await tap(opButton(row('本文2'), '削除'))
    await adv(100)

    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('R マウスが窓の外へ出たら、乗せていた行の操作のボタンを指で押しても動かない', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    fireEvent.pointerOut(bodyOf(row('本文2')), { pointerType: 'mouse', relatedTarget: null })

    await tap(opButton(row('本文2'), '削除'))
    await adv(100)

    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('R マウスが行から行へ動いただけ（行き先がある）なら、マウスの場所は忘れない', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    fireEvent.pointerOut(bodyOf(row('本文2')), { pointerType: 'mouse', relatedTarget: row('本文2') })

    await tap(opButton(row('本文2'), '削除'))
    await adv(100)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('R 見えていたボタンを指で押して click が来ないとき（動かして離した）、指の印は 1 秒で付く', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    const btn = opButton(row('本文2'), '削除')

    down(btn)
    up(btn)
    await adv(900)
    expect(document.documentElement.dataset.input).toBe('mouse')
    await adv(200)
    expect(document.documentElement.dataset.input).toBe('touch')
  })

  it('R 指の印を待つ間にマウスを動かしたら、指の印は付けない（マウスに戻った）', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    const btn = opButton(row('本文2'), '削除')

    down(btn)
    up(btn)
    fireEvent.pointerMove(bodyOf(row('本文2')), { pointerType: 'mouse', clientX: 5, clientY: 5 })
    await adv(1100)
    expect(document.documentElement.dataset.input).toBe('mouse')
  })

  it('R 指の印を待つ間に、その指がスクロールになったら（pointercancel）、指の印はすぐ付く', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    mouseRestsOn(bodyOf(row('本文2')))
    const btn = opButton(row('本文2'), '削除')

    down(btn)
    expect(document.documentElement.dataset.input).toBe('mouse')
    cancel(btn)
    expect(document.documentElement.dataset.input).toBe('touch')
  })

  it('R マウスで押して中にフォーカスがあり見えている操作のボタンを、マウスを別の行へ動かしたあと指で押すと動く', async () => {
    await open({ wide: true })
    await user.click(bodyOf(row('本文2')))
    await user.hover(bodyOf(row('本文3')))

    await tap(opButton(row('本文2'), '削除'))
    await adv(100)

    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })

  it('R マウスを乗せていた行でも、そのあと指で触ったら（指の印）、その行の見えない操作のボタンを指で押しても動かない', async () => {
    await open({ wide: true })
    await user.hover(bodyOf(row('本文2')))
    await tap(bodyOf(row('本文3')))
    await adv(100)

    await tap(opButton(row('本文2'), '削除'))
    await adv(100)

    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('R 出ていない（見えない）操作のボタンを指で押しても動かない。長押しで出したあとは動く', async () => {
    await open({ wide: true })
    const li = row('本文2')

    await tap(opButton(li, '削除'))
    await adv(100)
    expect(screen.queryByRole('alertdialog')).toBeNull()

    await longPress(bodyOf(li))
    await tap(opButton(row('本文2'), '削除'))
    await adv(100)
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
  })
})

describe('R 同じものをもう一度（Q-411・読み上げ）', () => {
  it('R 操作を出している同じ行をもう一度長押しすると、もう一度、見えるところまで動かす', async () => {
    await open()
    const li = row('本文2')
    await longPress(bodyOf(li))
    const first = scrollSpy.mock.calls.length
    expect(first).toBeGreaterThan(0)

    await longPress(bodyOf(row('本文2')))

    expect(scrollSpy.mock.calls.length).toBeGreaterThan(first)
  })

  it('R 同じ行で続けて 2 回コピーすると（マウスで、知らせを出したまま）、知らせを作り直す（読み上げの道具が読み直すように）', async () => {
    await open({ wide: true })
    await user.hover(row('本文2'))
    await user.click(opButton(row('本文2'), '本文をコピー'))
    await adv(50)
    const before = within(row('本文2')).getByRole('status')

    await user.click(opButton(row('本文2'), '本文をコピー'))
    await adv(50)

    const after = within(row('本文2')).getByRole('status')
    expect(after).toHaveTextContent(COPIED)
    expect(after).not.toBe(before)
  })
})

// 名前のない「外を押したら閉じる部品」（共通の部品を使う）。開いている間、閉じた回数を数える。
function NamelessPart({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useClosesOnOutside(true, () => [ref.current], onClose)
  return <div ref={ref}>名前のない部品</div>
}

describe('R 外を押すと閉じる部品は、共通の部品の名簿で見る（状態 5。ワークスペースの一覧・メンションの候補も）', () => {
  it('R 何も開いていないときは、名簿は空（いつも出ている要素で、全部の長押しが止まらない）', async () => {
    await open()
    expect(openPartCount()).toBe(0)
    await longPress(bodyOf(row('本文2')))
    expect(isActive(row('本文2'))).toBe(true)
  })

  it('R 共通の部品を使う部品が開いていれば、どの部品でも、行を長押ししても操作は出ず、部品は閉じる（部品の名前は見ない）', async () => {
    await open()
    // ワークスペースの一覧は、スマホの幅の一覧の画面だけに出て、メッセージの一覧と同時には出ない。
    // 名簿の仕組みそのものを、名前のない部品で確かめる（新しい部品も、共通の部品を使えば入る）。
    const onClose = vi.fn()
    const part = render(<NamelessPart onClose={onClose} />)
    expect(openPartCount()).toBe(1)

    await hold(bodyOf(row('本文2')))
    up(bodyOf(row('本文2')))
    expect(activeCount()).toBe(0)
    expect(onClose).toHaveBeenCalledTimes(1)

    part.unmount()
    expect(openPartCount()).toBe(0)
    await longPress(bodyOf(row('本文2')))
    expect(isActive(row('本文2'))).toBe(true)
  })

  it('R メンションの候補が開いている間に、行を長押ししても操作は出ない', async () => {
    await open()
    const box = screen.getAllByRole('textbox', { name: 'メッセージ' })[0] as HTMLElement
    await user.type(box, '@')
    await adv(300)
    expect(screen.getByRole('listbox', { name: 'メンションの候補' })).toBeInTheDocument()

    await hold(bodyOf(row('本文2')))
    // 押している間は閉じない（一覧は流れの中に場所を取るので、押し終わりに閉じる。Q-419）。
    expect(screen.getByRole('listbox', { name: 'メンションの候補' })).toBeInTheDocument()
    up(bodyOf(row('本文2')))
    // 長押しのあと click が来なくても、離して 0.5 秒で閉じる（前は blur だけで閉じず、何も起きなかった）。
    await adv(600)
    expect(screen.queryByRole('listbox', { name: 'メンションの候補' })).toBeNull()

    expect(activeCount()).toBe(0)
    // 閉じたあとの長押しは、ふつうに効く。
    await longPress(bodyOf(row('本文2')))
    expect(isActive(row('本文2'))).toBe(true)
  })

  it('R マウスで何もない所を押して入力欄からフォーカスが外れても、メンションの候補を閉じるのは押し終わり（押した物がずれないように。Q-419）', async () => {
    await open()
    const box = screen.getAllByRole('textbox', { name: 'メッセージ' })[0] as HTMLElement
    await user.type(box, '@')
    await adv(300)
    const outside = bodyOf(row('本文1'))

    fireEvent.pointerDown(outside, { pointerType: 'mouse' })
    fireEvent.mouseDown(outside)
    act(() => box.blur())
    await adv(10)
    expect(screen.getByRole('listbox', { name: 'メンションの候補' })).toBeInTheDocument()

    fireEvent.pointerUp(outside, { pointerType: 'mouse' })
    fireEvent.mouseUp(outside)
    fireEvent.click(outside, { detail: 1 })
    await adv(10)
    expect(screen.queryByRole('listbox', { name: 'メンションの候補' })).toBeNull()
  })

  it('R Tab で入力欄を離れたら、メンションの候補はすぐ閉じる（押していないので待たない）', async () => {
    await open()
    const box = screen.getAllByRole('textbox', { name: 'メッセージ' })[0] as HTMLElement
    await user.type(box, '@')
    await adv(300)

    act(() => box.blur())
    expect(screen.queryByRole('listbox', { name: 'メンションの候補' })).toBeNull()
  })
})

describe('R 何も出さなかった長押しは、どの列でも何も閉じない（4.10）', () => {
  it('R 同じ列：操作を出したまま、返事を待っている絵文字を長押ししても、操作はそのまま', async () => {
    const w = await open({ messages: reactMessages() })
    const g = gate()
    w.on(addKey(2), g.handler)
    await tap(rx(row('本文2'), '😀 1 人'))
    await adv(50)
    await toState2(row('本文3'))

    await longPress(rx(row('本文2'), '😀 1 人'))

    expect(isActive(row('本文3'))).toBe(true)
    expect(tipsOpenCount()).toBe(0)
    g.open()
  })

  it('R 同じ列：コピーの知らせを出したまま、返事を待っている絵文字を長押ししても、知らせはそのまま', async () => {
    const w = await open({ messages: reactMessages() })
    const g = gate()
    w.on(addKey(2), g.handler)
    await tap(rx(row('本文2'), '😀 1 人'))
    await adv(50)
    await toState7(row('本文3'))

    await longPress(rx(row('本文2'), '😀 1 人'))

    expect(within(row('本文3')).getByText(COPIED)).toBeInTheDocument()
    g.open()
  })

  it('R 列をまたぐ：本流で操作を出したまま、スレッドの列の返事を待っている絵文字を長押ししても、本流の操作はそのまま', async () => {
    const w = await open({ messages: [tmk(1), tmk(2), withR(rep(1001, 1), R('😀', jiroUser))], wide: true })
    await user.click(within(row('本文1')).getByRole('button', { name: /^返信 \d+ 件/ }))
    await adv(300)
    const g = gate()
    w.on(addKey(1001), g.handler)
    await tap(rx(replyRowWith('返信1001'), '😀 1 人'))
    await adv(50)
    await toState2(row('本文2'))

    await longPress(rx(replyRowWith('返信1001'), '😀 1 人'))

    expect(isActive(row('本文2'))).toBe(true)
    expect(tipsOpenCount()).toBe(0)
    g.open()
  })
})
