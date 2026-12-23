import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetOutboxInFlight } from './messages/outbox.ts'
import { ch, connect, networkDown, push, server500, settle, type Handler } from './test/editWorld.tsx'
import { browserPush, json, renderApp } from './test/helpers.tsx'
import {
  gate,
  jiroUser,
  mainItems,
  mainRowWith,
  makeThreadWorld,
  noticeOf,
  openThread,
  rep,
  replyRowWith,
  taroUser,
  threadColumn,
  tmk,
  trange,
  queryThreadColumn,
  type ThreadWorld,
  type TMsg,
} from './test/threadWorld.tsx'

// 「かたまり 10：絵文字リアクション」の画面のテスト。
// 根拠は設計書だけ：features.md の F-17・2.1、screen-design.md の S-05（リアクション・入力欄の絵文字のボタン・メッセージの操作・
// 小さい部品「絵文字を選ぶ部品」・スレッドの列の親）、requirements.md の Q-139〜Q-151。作った側のプログラムは見ていない。
// 偽物のサーバーは、threadWorld.tsx の偽物に、リアクションの付ける・取り消す（…/reactions/add・remove）を足したもの（このファイルの中）。
//
// 場面の番号（依頼書の 1〜20）は、it の名前の頭「R01」〜「R20」に対応している。

// 絵文字のデータを読めない場面（R20）のために、データの読み込みを、合図で失敗させられるようにする。
const dataFail = vi.hoisted(() => ({ on: false }))
vi.mock('./emoji/emojiData.json', async (importOriginal) => {
  if (dataFail.on) {
    throw new Error('読めない')
  }
  return importOriginal()
})

type Person = { id: number; display_name: string }
type Rx = { emoji: string; count: number; mine: boolean; users: Person[] }
type RMsg = TMsg & { reactions: Rx[] }

const ME = taroUser

function person(n: number): Person {
  return { id: 100 + n, display_name: `メンバー${n}` }
}

// 絵文字 emoji を、users が付けているリアクション（人数は users の数。自分＝太郎が入っていれば mine）。
function R(emoji: string, ...users: Person[]): Rx {
  return { emoji, count: users.length, mine: users.some((u) => u.id === ME.id), users }
}

// メッセージにリアクションを付けた形にする。
function withR(m: TMsg, ...reactions: Rx[]): TMsg {
  return Object.assign({}, m, { reactions }) as TMsg
}

// ---- 偽物のサーバーに、リアクションの道を足す ----

const REACT_URL = /^\/api\/workspaces\/3\/conversations\/(\d+)\/messages\/(\d+)\/reactions\/(add|remove)$/
const ADD = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/add$/
const REMOVE = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/remove$/
const ANY_REACT = /^POST \/api\/workspaces\/3\/conversations\/\d+\/messages\/\d+\/reactions\/(add|remove)$/
const add = (cid: number, mid: number) => `POST /api/workspaces/3/conversations/${cid}/messages/${mid}/reactions/add`
const remove = (cid: number, mid: number) => `POST /api/workspaces/3/conversations/${cid}/messages/${mid}/reactions/remove`

function rmsg(w: ThreadWorld, id: number): RMsg | undefined {
  return w.msgs.find((m) => m.id === id) as RMsg | undefined
}

// 別の人（who）が付けた・取り消した。メッセージの「変わった回数」が進む（Q-141）。知らせはテストが push する。
function mutate(w: ThreadWorld, mid: number, kind: 'add' | 'remove', emoji: string, who: Person): boolean {
  const m = rmsg(w, mid)
  if (m === undefined) {
    throw new Error(`メッセージ ${mid} がない`)
  }
  const entry = m.reactions.find((r) => r.emoji === emoji)
  const has = entry?.users.some((u) => u.id === who.id) ?? false
  if (kind === 'add') {
    if (has) {
      return false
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
      return false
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
  return true
}

function messageJson(w: ThreadWorld, m: RMsg): Record<string, unknown> {
  const live = m.parent_id === null ? w.liveReplies(m.id) : []
  const last = live.map((r) => r.created_at).sort().at(-1) ?? null
  return { ...m, user: { ...m.user }, reply_count: live.length, last_reply_at: last }
}

// 偽物の fetch の前に、リアクションの 2 つの呼び出しを受ける道を足す（ほかは、元の偽物に任せる）。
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
    const cid = Number(hit[1])
    const mid = Number(hit[2])
    const kind = hit[3] as 'add' | 'remove'
    if (w.deletedChannels.has(cid)) {
      return json(410, { code: 'channel_deleted', message: 'このチャンネルは削除されました' })
    }
    if (w.channels.find((c) => c.id === cid)?.joined === false) {
      return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
    }
    const m = rmsg(w, mid)
    if (m === undefined) {
      return json(404, { code: 'not_found', message: '見つかりません' })
    }
    if (m.deleted) {
      return json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' })
    }
    if (kind === 'add' && !m.reactions.some((r) => r.emoji === body.emoji) && m.reactions.length >= 20) {
      return json(409, { code: 'too_many_reactions', message: 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。' })
    }
    const changed = mutate(w, mid, kind, body.emoji, ME)
    return json(200, { message: messageJson(w, m), changed })
  })
}

// 外から（ほかの画面・ほかの人が）付けた・取り消した。
function reactExt(w: ThreadWorld, mid: number, emoji: string, who: Person = jiroUser): void {
  mutate(w, mid, 'add', emoji, who)
}

// ---- 画面を出す・触る ----

let scrollIntoView = vi.fn()

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  dataFail.on = false
  scrollIntoView = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: scrollIntoView })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

type User = ReturnType<typeof userEvent.setup>

async function open(opts: { messages?: TMsg[]; path?: string; cid?: number; channels?: ReturnType<typeof ch>[] } = {}) {
  const w = makeThreadWorld({ messages: opts.messages ?? trange(1, 3), cid: opts.cid, channels: opts.channels })
  installReactions(w)
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

// 行の中の、リアクションの並び（読み上げの名前「リアクション」）。
function barOf(row: HTMLElement): HTMLElement {
  return within(row).getByLabelText('リアクション')
}

function queryBarOf(row: HTMLElement): HTMLElement | null {
  return within(row).queryByLabelText('リアクション')
}

function rxButton(row: HTMLElement, name: string): HTMLElement {
  return within(barOf(row)).getByRole('button', { name })
}

function plusOf(row: HTMLElement): HTMLElement {
  return within(barOf(row)).getByRole('button', { name: 'リアクションを付ける' })
}

function isInert(el: HTMLElement): boolean {
  return el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
}

// 行の操作（マウスを乗せると出る）の「リアクションを付ける」を押して、絵文字を選ぶ部品が出るのを待つ。
// リアクションのない行でだけ使う（並びの「+」と名前が同じなので）。
async function openPickerByAction(user: User, row: HTMLElement): Promise<HTMLElement> {
  await user.hover(row)
  await user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
  return findPicker()
}

// 並びの「+」から開く。
async function openPickerByPlus(user: User, row: HTMLElement): Promise<HTMLElement> {
  await user.click(plusOf(row))
  return findPicker()
}

// 部品が出て、データを読み終わる（種類の見出しが出る）まで待つ。
async function findPicker(): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  await within(dialog).findByRole('group', { name: 'スマイリーと感情' })
  return dialog
}

function searchBoxOf(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByLabelText('絵文字を探す')
}

// 部品の中の、種類ごとの絵文字のボタンを、上から順に全部。
function emojiButtons(dialog: HTMLElement): HTMLElement[] {
  return within(dialog)
    .getAllByRole('group')
    .flatMap((g) => Array.from(g.querySelectorAll<HTMLElement>('button')))
}

function queryPicker(): HTMLElement | null {
  return screen.queryByRole('dialog', { name: '絵文字を選ぶ' })
}

// 部品の中から、名前が name の絵文字を探して押す（探す欄に keyword を入れる）。
async function pickByName(user: User, dialog: HTMLElement, keyword: string, name: string) {
  await user.type(searchBoxOf(dialog), keyword)
  await user.click(await within(dialog).findByRole('button', { name }))
}

// スレッドの列の中の、親（本文 2）のリアクションの並び。列の中で一番上（返信の並びより前）にあるもの。
// 親の入れ物の役割・名前は設計書にないので、並び（読み上げの名前「リアクション」）の順で選ぶ。見つからなければ投げる（waitFor で待てるように）。
function parentBarIn(col: HTMLElement): HTMLElement {
  const first = within(col).getAllByLabelText('リアクション')[0]
  if (first === undefined) {
    throw new Error('スレッドの列に、親のリアクションの並びがない')
  }
  return first
}

// ---- R20（最初に動かす。データの読み込みの覚えが、ほかのテストに残らないため） ----

describe('R20 絵文字のデータを読めないとき', () => {
  it('R20 「絵文字を読み込めませんでした。」と「もう一度試す」が出て、押すと読み直せる', async () => {
    const user = userEvent.setup()
    await open({ messages: [tmk(1)] })
    dataFail.on = true
    const row = mainRowWith('本文1')
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: 'リアクションを付ける' }))
    const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })

    expect(await within(dialog).findByText('絵文字を読み込めませんでした。')).toBeInTheDocument()
    dataFail.on = false
    await user.click(within(dialog).getByRole('button', { name: 'もう一度試す' }))
    expect(await within(dialog).findByRole('group', { name: 'スマイリーと感情' })).toBeInTheDocument()
  })
})

// ---- 1〜3：見え方 ----

describe('R01〜R03 並びの見え方（S-05・F-17）', () => {
  it('R01 「👍 2 人」のボタン。自分が付けたものは押してある。並びの終わりに「+」', async () => {
    await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser), R('😀', jiroUser))] })
    const row = mainRowWith('本文1')
    const bar = barOf(row)

    const thumbs = within(bar).getByRole('button', { name: '👍 2 人' })
    expect(thumbs).toHaveAttribute('aria-pressed', 'true')
    const smile = within(bar).getByRole('button', { name: '😀 1 人' })
    expect(smile).toHaveAttribute('aria-pressed', 'false')
    const buttons = within(bar).getAllByRole('button')
    expect(buttons.at(-1)).toBe(plusOf(row))
    expect(buttons).toHaveLength(3)
  })

  it('R02 リアクションのないメッセージには、並びも「+」も出ない', async () => {
    await open({ messages: [tmk(1), withR(tmk(2), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')

    expect(queryBarOf(row)).toBeNull()
    // 操作の箱（「メッセージの操作」）の外に、「+」はない
    const outside = within(row)
      .queryAllByRole('button', { name: 'リアクションを付ける' })
      .filter((b) => b.closest('[aria-label="メッセージの操作"]') === null)
    expect(outside).toHaveLength(0)
    // 出ているメッセージと見比べる（並びがあるほうには出る）
    expect(queryBarOf(mainRowWith('本文2'))).not.toBeNull()
  })

  it('R03 名前の札：ボタンの説明は「A、B が付けました」。11 人以上は「…ほか 2 人が付けました」', async () => {
    const user = userEvent.setup()
    const ten = Array.from({ length: 10 }, (_, i) => person(i + 1))
    const twelve: Rx = { emoji: '🎉', count: 12, mine: false, users: ten }
    await open({ messages: [withR(tmk(1), R('👍', { id: 21, display_name: 'あきら' }, { id: 22, display_name: 'ひろし' }), twelve)] })
    const row = mainRowWith('本文1')

    const two = rxButton(row, '👍 2 人')
    await user.hover(two)
    expect(two).toHaveAccessibleDescription('あきら、ひろし が付けました')

    const many = rxButton(row, '🎉 12 人')
    await user.hover(many)
    const text = many.getAttribute('aria-describedby') === null ? '' : (many.ownerDocument.getElementById(many.getAttribute('aria-describedby') ?? '')?.textContent ?? '')
    expect(text).toContain('メンバー1、メンバー2、')
    expect(text).toContain('メンバー10')
    expect(text.endsWith('ほか 2 人が付けました')).toBe(true)
  })
})

// ---- 4〜6：付ける・取り消す ----

describe('R04〜R06 付ける・取り消す（Q-142・Q-143）', () => {
  it('R04 付いている絵文字（自分は未）を押すと add が 1 回。返事が来るまで並びは変わらず、来たら返事の形になる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const g = gate()
    w.on(add(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))

    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(w.callsTo(ADD)[0]?.body).toEqual({ emoji: '👍' })
    // 返事の前は、並びは変わらない
    await settle()
    expect(rxButton(row, '👍 1 人')).toHaveAttribute('aria-pressed', 'false')
    expect(within(barOf(row)).queryByRole('button', { name: '👍 2 人' })).not.toBeInTheDocument()

    g.open()
    const after = await within(barOf(row)).findByRole('button', { name: '👍 2 人' })
    expect(after).toHaveAttribute('aria-pressed', 'true')
    expect(w.count(ANY_REACT)).toBe(1)
  })

  it('R05 自分が付けた絵文字を押すと remove。返事の前は押せない見た目でフォーカスは残り、もう一度押しても 2 回目は送らない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')
    const button = rxButton(row, '👍 2 人')

    await user.click(button)

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    expect(w.callsTo(REMOVE)[0]?.body).toEqual({ emoji: '👍' })
    expect(isInert(button)).toBe(true)
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveFocus()
    await user.click(button)
    await settle()
    expect(w.count(REMOVE)).toBe(1)
    expect(w.count(ADD)).toBe(0)
    // 返事の前は、人数も押してある状態も変わらない
    expect(button).toHaveAccessibleName('👍 2 人')

    g.open()
    const after = await within(barOf(row)).findByRole('button', { name: '👍 1 人' })
    expect(after).toHaveAttribute('aria-pressed', 'false')
    expect(w.count(REMOVE)).toBe(1)
  })

  it('R06-a 自分の分を取り消してボタンが消えたら、フォーカスは同じ並びの次のボタンへ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME), R('😀', jiroUser), R('🎉', jiroUser))] })
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await waitFor(() => expect(within(barOf(row)).queryByRole('button', { name: '👍 1 人' })).not.toBeInTheDocument())
    await waitFor(() => expect(rxButton(row, '😀 1 人')).toHaveFocus())
  })

  it('R06-b いちばん後ろのボタンが消えたら、フォーカスは並びの中の残ったボタン（「+」か前のボタン）へ。body に落ちない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('😀', jiroUser), R('👍', ME))] })
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await waitFor(() => expect(within(barOf(row)).queryByRole('button', { name: '👍 1 人' })).not.toBeInTheDocument())
    await waitFor(() => {
      const active = document.activeElement as HTMLElement
      expect(barOf(row).contains(active)).toBe(true)
      expect(active.tagName).toBe('BUTTON')
    })
  })

  it('R06-c 並びごと消えたら（1 種類だけ）、フォーカスはそのメッセージの行（li）へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME)), tmk(2)] })
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await waitFor(() => expect(queryBarOf(mainRowWith('本文1'))).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(mainRowWith('本文1')))
    expect(mainRowWith('本文1').tagName).toBe('LI')
  })

  it('R06-d スレッドの列の親（「+」なし）で、いちばん後ろを取り消したら、前のボタンへ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(2), R('😀', jiroUser), R('👍', ME)), tmk(1), rep(1001, 2)], path: '/w/3/c/7?thread=2' })
    await screen.findByRole('heading', { name: 'スレッド' })
    const col = threadColumn()
    const parentBar = await waitFor(() => parentBarIn(col))

    await user.click(within(parentBar).getByRole('button', { name: '👍 1 人' }))

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await waitFor(() => expect(within(col).queryByRole('button', { name: '👍 1 人' })).not.toBeInTheDocument())
    await waitFor(() => expect(within(col).getByRole('button', { name: '😀 1 人' })).toHaveFocus())
  })
})

// ---- 7〜12：絵文字を選ぶ部品 ----

describe('R07〜R12 絵文字を選ぶ部品（Q-139・F-17「押したものが消えるとき」）', () => {
  it('R07 メッセージの操作の「リアクションを付ける」で部品（dialog「絵文字を選ぶ」）が開き、探す欄にフォーカス', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainRowWith('本文3'))

    await waitFor(() => expect(searchBoxOf(dialog)).toHaveFocus())
  })

  it('R08-a 種類の見出しのまとまり（group）が 9 つある', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainRowWith('本文3'))

    for (const name of ['スマイリーと感情', '人と体', '動物と自然', '飲み物・食べ物', '旅行・場所', 'アクティビティ', '物', '記号', '旗']) {
      expect(within(dialog).getByRole('group', { name })).toBeInTheDocument()
    }
  })

  it('R08-b 探す欄に「いいね」で 👍（名前「サムズアップ」）が出る', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainRowWith('本文3'))

    await user.type(searchBoxOf(dialog), 'いいね')

    const thumbs = await within(dialog).findByRole('button', { name: 'サムズアップ' })
    expect(thumbs).toHaveTextContent('👍')
    // 種類の見出しなしで並べる
    expect(within(dialog).queryByRole('group', { name: 'スマイリーと感情' })).not.toBeInTheDocument()
  })

  it('R08-c 「はーと」と「ハート」で同じ結果（ひらがなとカタカナは同じと見る）', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainRowWith('本文3'))
    const box = searchBoxOf(dialog)

    await user.type(box, 'はーと')
    await waitFor(() => expect(within(dialog).getAllByRole('button').length).toBeGreaterThan(0))
    const glyphs = () => within(dialog).getAllByRole('button').map((b) => b.textContent)
    const hira = glyphs()
    await user.clear(box)
    await user.type(box, 'ハート')
    await waitFor(() => expect(glyphs()).toEqual(hira))
    expect(hira.length).toBeGreaterThan(1)
  })

  it('R08-d 当てはまらない文字では「当てはまる絵文字はありません。」', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainRowWith('本文3'))

    await user.type(searchBoxOf(dialog), 'ぬぬぬぬぬぬぬぬ')

    expect(await within(dialog).findByText('当てはまる絵文字はありません。')).toBeInTheDocument()
  })

  it('R09 キーボード：↓で並びの最初へ、→で次、↓で 8 つ先。Tab の止まり場所は 1 つ。Enter で選ぶと閉じて add、フォーカスは「+」へ戻る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    const dialog = await openPickerByPlus(user, row)
    await waitFor(() => expect(searchBoxOf(dialog)).toHaveFocus())
    const buttons = emojiButtons(dialog)
    expect(buttons.length).toBeGreaterThan(20)

    // 日本語の変換中の ↓（候補を選ぶ）では、並びへ移らない。isComposing が付かないブラウザの印（229）も見る。
    fireEvent.keyDown(searchBoxOf(dialog), { key: 'ArrowDown', isComposing: true })
    fireEvent.keyDown(searchBoxOf(dialog), { key: 'ArrowDown', keyCode: 229 })
    expect(searchBoxOf(dialog)).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(buttons[0]).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(buttons[1]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(buttons[9]).toHaveFocus()
    // 並びの中で Tab の止まる所は 1 つ
    expect(buttons.filter((b) => b.tabIndex >= 0)).toHaveLength(1)

    const chosen = buttons[9]?.textContent ?? ''
    await user.keyboard('{Enter}')

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(w.callsTo(ADD)[0]?.body).toEqual({ emoji: chosen })
    await waitFor(() => expect(plusOf(row)).toHaveFocus())
  })

  it('R10-a Esc で部品が閉じ、フォーカスは開いたボタン（「+」）へ戻る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)

    await user.keyboard('{Escape}')

    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(plusOf(row)).toHaveFocus()
    expect(w.count(ANY_REACT)).toBe(0)
  })

  it('R10-b スレッドの列の中で Esc を押しても、部品だけが閉じ、スレッドの列は閉じない', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2)] })
    await openThread(user, mainRowWith('本文2'))
    const replyRow = await waitFor(() => replyRowWith('返信1001'))
    await openPickerByAction(user, replyRow)

    await user.keyboard('{Escape}')

    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    expect(queryThreadColumn()).not.toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('R11 部品の外を押すと閉じる', async () => {
    const user = userEvent.setup()
    await open()
    await openPickerByAction(user, mainRowWith('本文3'))

    await user.click(document.body)

    await waitFor(() => expect(queryPicker()).toBeNull())
  })

  it('R12 自分がもう付けている絵文字を部品で選んでも、取り消さない（「付ける」を 1 回送る。remove は送らない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const row = mainRowWith('本文1')
    const dialog = await openPickerByPlus(user, row)

    await pickByName(user, dialog, 'いいね', 'サムズアップ')

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await settle()
    expect(w.callsTo(ADD)[0]?.body).toEqual({ emoji: '👍' })
    expect(w.count(REMOVE)).toBe(0)
    // サーバーは何も変えない（付けたまま）。人数も押してある状態も変わらない
    expect(rxButton(row, '👍 2 人')).toHaveAttribute('aria-pressed', 'true')
  })
})

// ---- 13：断られたとき ----

describe('R13 断られたとき・できなかったとき（F-17「できなかったとき」）', () => {
  const refusals: { name: string; handler: Handler; text: string }[] = [
    { name: '422 bad_emoji', handler: () => json(422, { code: 'bad_emoji', message: 'この絵文字は使えません。' }), text: 'この絵文字は使えません。' },
    {
      name: '409 too_many_reactions',
      handler: () => json(409, { code: 'too_many_reactions', message: 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。' }),
      text: 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。',
    },
    { name: '409 message_deleted', handler: () => json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' }), text: 'このメッセージは削除されました。' },
    { name: '通信の失敗', handler: networkDown, text: '送れませんでした。通信を確かめて、もう一度押してください。' },
    { name: '500', handler: server500, text: 'リアクションを付けられませんでした。少ししてから、もう一度試してください。' },
  ]

  for (const c of refusals) {
    it(`R13 付けるのが「${c.name}」：並びの下に赤い文（alert）。次に押したときに文が消える`, async () => {
      const user = userEvent.setup()
      const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
      w.on(add(7, 1), c.handler)
      const row = mainRowWith('本文1')

      await user.click(rxButton(row, '👍 1 人'))

      const alert = await within(row).findByRole('alert')
      expect(alert).toHaveTextContent(c.text)
      // 並びの下（並びのあとに出る）
      expect(barOf(row).compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      // 次に押したとき（返事が来ない間）に、文が消える
      const g = gate()
      w.on(add(7, 1), g.handler)
      await user.click(rxButton(row, '👍 1 人'))
      await waitFor(() => expect(within(row).queryByRole('alert')).not.toBeInTheDocument())
      g.open()
    })
  }

  it('R13 入っている会話なのに 403 not_joined（ほかのタブで抜けていた）：会話の一覧を読み直し、「+」と「リアクションを付ける」が消え、理由の赤い文が出る', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    expect(plusOf(row)).toBeInTheDocument()
    const listCalls = () => w.count(/^GET \/api\/workspaces\/3$/)
    const before = listCalls()
    // サーバーでは、もう抜けている（一覧を読み直すと、入っていない形で返る）
    w.on(add(7, 1), () => {
      w.channels = w.channels.map((c) => (c.id === 7 ? { ...c, joined: false } : c))
      return json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' })
    })

    await user.click(rxButton(row, '👍 1 人'))

    // 一覧を読み直す
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before))
    // 入っていない形になり、「+」も操作の「リアクションを付ける」も出ない
    await waitFor(() => expect(within(barOf(mainRowWith('本文1'))).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument())
    await user.hover(mainRowWith('本文1'))
    await settle()
    expect(within(mainRowWith('本文1')).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument()
    // 押しても何も起きない、にしない：F-17「できなかったとき」のとおり、サーバーの文を並びの下に出す（理由が見える）。
    // 並びの「+」は消えているので、「付けられるのに押せない」見た目は残らない。
    expect(within(mainRowWith('本文1')).getByRole('alert')).toHaveTextContent('このチャンネルに入っていません')
    // 入っていない会話の見え方（R14）と同じ形：付いているリアクションのボタンは残る
    expect(within(barOf(mainRowWith('本文1'))).getByRole('button', { name: '👍 1 人' })).toBeInTheDocument()
  })

  it('R13 取り消すのが 500：「リアクションを取り消せませんでした。少ししてから、もう一度試してください。」', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    w.on(remove(7, 1), server500)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))

    expect(await within(row).findByRole('alert')).toHaveTextContent('リアクションを取り消せませんでした。少ししてから、もう一度試してください。')
    // 失敗のあとは、また押せる
    await waitFor(() => expect(isInert(rxButton(row, '👍 2 人'))).toBe(false))
  })

  it('R13 取り消すのが通信の失敗：「送れませんでした。通信を確かめて、もう一度押してください。」', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    w.on(remove(7, 1), networkDown)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))

    expect(await within(row).findByRole('alert')).toHaveTextContent('送れませんでした。通信を確かめて、もう一度押してください。')
  })

  it('R13 部品から付けて断られても、並びの下に赤い文が出る（20 種類を超える場合）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    w.on(add(7, 1), () => json(409, { code: 'too_many_reactions', message: 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。' }))
    const row = mainRowWith('本文1')
    const dialog = await openPickerByPlus(user, row)

    await pickByName(user, dialog, 'ハート', '赤いハート')

    expect(await within(row).findByRole('alert')).toHaveTextContent('20 種類まで')
  })
})

// ---- 14・15：入っていないチャンネル・スレッドの列 ----

describe('R14〜R15 付けられない場所・付けられる場所（Q-148・Q-149）', () => {
  it('R14 入っていないパブリックチャンネル：並びは見え、「+」と操作の「リアクションを付ける」は出ない。押すと「このチャンネルに入っていません」、サーバーは呼ばれない', async () => {
    const user = userEvent.setup()
    const w = await open({
      messages: [withR(tmk(1), R('👍', jiroUser))],
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })
    const row = mainRowWith('本文1')

    const bar = barOf(row)
    expect(within(bar).getByRole('button', { name: '👍 1 人' })).toBeInTheDocument()
    expect(within(bar).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument()
    await user.hover(row)
    await settle()
    expect(within(row).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument()

    await user.click(within(bar).getByRole('button', { name: '👍 1 人' }))

    expect(await screen.findByText('このチャンネルに入っていません')).toBeInTheDocument()
    await settle()
    expect(w.count(ANY_REACT)).toBe(0)
  })

  it('R15 スレッドの列の親：並びのボタンは押せる・「+」は出ない。返信にも並びと操作の「リアクションを付ける」がある', async () => {
    const user = userEvent.setup()
    const w = await open({
      messages: [withR(tmk(2), R('😀', jiroUser)), tmk(1), withR(rep(1001, 2), R('🎉', jiroUser))],
      path: '/w/3/c/7?thread=2',
    })
    await screen.findByRole('heading', { name: 'スレッド' })
    const col = threadColumn()
    const parentBar = await waitFor(() => parentBarIn(col))

    expect(within(parentBar).queryByRole('button', { name: 'リアクションを付ける' })).not.toBeInTheDocument()
    const button = within(parentBar).getByRole('button', { name: '😀 1 人' })
    expect(isInert(button)).toBe(false)
    await user.click(button)
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(w.callsTo(ADD)[0]?.body).toEqual({ emoji: '😀' })

    // 返信：並びがあり、「+」もある
    const reply = await waitFor(() => replyRowWith('返信1001'))
    expect(within(barOf(reply)).getByRole('button', { name: '🎉 1 人' })).toBeInTheDocument()
    expect(plusOf(reply)).toBeInTheDocument()
  })

  it('R15 スレッドの列の返信に、メッセージの操作の「リアクションを付ける」が出る（リアクションがない返信でも）', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2)], path: '/w/3/c/7?thread=2' })
    await screen.findByRole('heading', { name: 'スレッド' })
    const reply = await waitFor(() => replyRowWith('返信1001'))

    await user.hover(reply)

    expect(await within(reply).findByRole('button', { name: 'リアクションを付ける' })).toBeInTheDocument()
  })
})

// ---- 16・17：ほかの画面からの知らせ ----

describe('R16〜R17 ほかの画面で変わったとき（message_changed・Q-141）', () => {
  it('R16 ほかの画面で付いた（知らせ → ?changed_after の返事）：並びに出る', async () => {
    const w = await open()
    await connect()
    await settle()
    const row = mainRowWith('本文3')
    expect(queryBarOf(row)).toBeNull()

    reactExt(w, 3, '🎉')
    push(noticeOf(w))

    expect(await within(mainRowWith('本文3')).findByRole('button', { name: '🎉 1 人' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('R16 ほかの画面で、自分が付けたものが取り消された：並びから消える', async () => {
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    await connect()
    await settle()

    mutate(w, 1, 'remove', '👍', ME)
    push(noticeOf(w))

    const row = mainRowWith('本文1')
    await waitFor(() => expect(rxButton(row, '👍 1 人')).toHaveAttribute('aria-pressed', 'false'))
  })

  it('R17 部品を開いている間にそのメッセージが消された：部品が閉じ、フォーカスは body に落ちない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await connect()
    await settle()
    await openPickerByAction(user, mainRowWith('本文2'))

    w.deleteExt(2)
    push(noticeOf(w))

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(() => mainRowWith('本文2')).toThrow())
    await waitFor(() => {
      const active = document.activeElement as HTMLElement
      expect(active).not.toBe(document.body)
      // メッセージの枠（会話のメッセージの入れ物。F-13・F-14 の「メッセージの枠」）・入力欄・会話の名前のどれか。
      // 枠があるときは、順のとおり枠へ移る。
      const frame = screen.getByRole('region', { name: '会話のメッセージ' })
      expect(active).toBe(frame)
      const ok = active === frame || active === screen.getByRole('textbox', { name: 'メッセージ' }) || /general/.test(active.textContent ?? '')
      expect(ok, `フォーカスの場所：${active.tagName} ${active.getAttribute("aria-label") ?? ""} ${(active.textContent ?? "").slice(0, 30)}`).toBe(true)
    })
  })
})

// ---- 18・19：入力欄の絵文字のボタン ----

describe('R18〜R19 入力欄の「絵文字を入れる」（Q-147）', () => {
  async function composer() {
    const box = (await screen.findByRole('textbox', { name: 'メッセージ' })) as HTMLTextAreaElement
    return box
  }

  it('R18-a 文の途中にカーソルを置いて選ぶと、その位置に入る。入力欄へフォーカス、カーソルは絵文字の後ろ', async () => {
    const user = userEvent.setup()
    await open()
    const box = await composer()
    await user.type(box, 'あいうえお')
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}')
    expect(box.selectionStart).toBe(2)

    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()
    await waitFor(() => expect(searchBoxOf(dialog)).toHaveFocus())
    await user.type(searchBoxOf(dialog), 'いいね')
    await user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))

    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(box).toHaveValue('あい👍うえお')
    await waitFor(() => expect(box).toHaveFocus())
    expect(box.selectionStart).toBe('あい👍'.length)
    expect(box.selectionEnd).toBe('あい👍'.length)
  })

  it('R18-b 文を選んでいたら、その文と置き換える', async () => {
    const user = userEvent.setup()
    await open()
    const box = await composer()
    await user.type(box, 'あいうえお')
    // 「い」「う」（1〜3 番目の間）を選ぶ
    act(() => {
      box.setSelectionRange(1, 3)
      fireEvent.select(box)
    })
    expect([box.selectionStart, box.selectionEnd]).toEqual([1, 3])

    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()
    await user.type(searchBoxOf(dialog), 'いいね')
    await user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))

    await waitFor(() => expect(box).toHaveValue('あ👍えお'))
    await waitFor(() => expect(box).toHaveFocus())
    expect(box.selectionStart).toBe('あ👍'.length)
  })

  it('R18-c 入れた文は書きかけとして覚える（読み込み直しても残る）', async () => {
    const user = userEvent.setup()
    await open()
    const box = await composer()
    await user.type(box, 'こんにちは')
    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()
    await user.type(searchBoxOf(dialog), 'いいね')
    await user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))
    await waitFor(() => expect(box).toHaveValue('こんにちは👍'))

    // 読み込み直し（画面を消して出し直す。sessionStorage は残る）
    cleanup()
    resetOutboxInFlight()
    renderApp('/w/3/c/7')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))

    await waitFor(async () => expect(await composer()).toHaveValue('こんにちは👍'))
  })

  it('R18-d Esc で閉じても入力欄へフォーカスが戻る。もう一度押すと閉じる', async () => {
    const user = userEvent.setup()
    await open()
    const box = await composer()
    const button = screen.getByRole('button', { name: '絵文字を入れる' })

    await user.click(button)
    await findPicker()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(box).toHaveFocus())

    await user.click(button)
    await findPicker()
    await user.click(button)
    await waitFor(() => expect(queryPicker()).toBeNull())
  })

  it('R18-e 部品の外の、フォーカスを取らない所（body）を押して閉じたら、入力欄へ戻る。入力した文は残る', async () => {
    const user = userEvent.setup()
    await open()
    const box = await composer()
    await user.type(box, 'あいう')
    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    await findPicker()
    await user.click(document.body)

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(box).toHaveFocus())
    expect(box).toHaveValue('あいう')
  })

  it('R19 返信の入力欄にも「絵文字を入れる」があり、選ぶと返信の入力欄に入る', async () => {
    const user = userEvent.setup()
    await open({ messages: [...trange(1, 3), rep(1001, 2)], path: '/w/3/c/7?thread=2' })
    await screen.findByRole('heading', { name: 'スレッド' })
    const col = threadColumn()
    const replyBox = (await within(col).findByRole('textbox', { name: '返信' })) as HTMLTextAreaElement

    await user.click(within(col).getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()
    await user.type(searchBoxOf(dialog), 'いいね')
    await user.click(await within(dialog).findByRole('button', { name: 'サムズアップ' }))

    await waitFor(() => expect(replyBox).toHaveValue('👍'))
    await waitFor(() => expect(replyBox).toHaveFocus())
  })
})

// ---- 21〜27：レビューの直しを確かめる（F-17「返事を待つ間」「押したものが消えるとき」ほか） ----

describe('R21 返事を待つ間に部品で選んだ（F-17「返事を待つ間」）', () => {
  it('R21-a 取り消しの返事を待つ間に、部品で同じ絵文字を選ぶ：捨てずに、返事のあとに add が 1 回続けて送られる（remove → add の順）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    const dialog = await openPickerByPlus(user, row)
    await pickByName(user, dialog, 'いいね', 'サムズアップ')
    await waitFor(() => expect(queryPicker()).toBeNull())

    // 返事の前は、まだ送らない（同じ絵文字の返事を待っているため）
    await settle()
    expect(w.count(ADD)).toBe(0)

    g.open()
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(w.callsTo(ANY_REACT).map((c) => c.method + ' ' + c.url.split('/').at(-1))).toEqual(['POST remove', 'POST add'])
    expect(w.callsTo(ADD)[0]?.body).toEqual({ emoji: '👍' })
    // 付け直されて、自分が付けた形に戻る
    await waitFor(() => expect(rxButton(row, '👍 2 人')).toHaveAttribute('aria-pressed', 'true'))
    await settle()
    expect(w.count(ANY_REACT)).toBe(2)
  })

  it('R21-b 返事を待っていない別の絵文字を部品で選んだときは、すぐ add が送られる（待たせない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    const dialog = await openPickerByPlus(user, row)
    await pickByName(user, dialog, 'ハート', '赤いハート')

    // 👍 の返事がまだなのに、別の絵文字の add は送られる
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(w.callsTo(ADD)[0]?.body).not.toEqual({ emoji: '👍' })
    g.open()
    await settle()
    expect(w.count(ADD)).toBe(1)
    expect(w.count(REMOVE)).toBe(1)
  })
})

describe('R22 返事のあとのフォーカス（F-17「押したものが消えるとき」）', () => {
  it('R22-a 待つ間に同じ行の別の絵文字のボタンへフォーカスを移したら、返事のあとも取り上げない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser), R('😀', jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    const other = rxButton(row, '😀 1 人')
    act(() => other.focus())
    expect(other).toHaveFocus()

    g.open()
    await within(barOf(row)).findByRole('button', { name: '👍 1 人' })
    await settle()
    expect(rxButton(row, '😀 1 人')).toHaveFocus()
  })

  it('R22-b 待つ間に同じ行の編集の欄へ移したら、返事のあとも編集の欄にいる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await user.hover(row)
    await user.click(await within(row).findByRole('button', { name: '編集' }))
    const input = await screen.findByRole('textbox', { name: 'メッセージを編集' })
    await waitFor(() => expect(input).toHaveFocus())

    g.open()
    await within(input.closest('li') as HTMLElement).findByRole('button', { name: '👍 1 人' })
    await settle()
    expect(input).toHaveFocus()
  })

  it('R22-c 押したボタンにいたままなら、返事のあと（ボタンが残るとき）もそのボタンにいる', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const g = gate()
    w.on(add(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    expect(rxButton(row, '👍 1 人')).toHaveFocus()

    g.open()
    await within(barOf(row)).findByRole('button', { name: '👍 2 人' })
    await waitFor(() => expect(rxButton(row, '👍 2 人')).toHaveFocus())
  })

  it('R22-d 押したボタンが消えて（自分の取り消し）フォーカスもどこにもないときは、次のボタンへ（待つ間に何も動かさなかった場合）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME), R('😀', jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    g.open()

    await waitFor(() => expect(within(barOf(row)).queryByRole('button', { name: '👍 1 人' })).not.toBeInTheDocument())
    await waitFor(() => expect(rxButton(row, '😀 1 人')).toHaveFocus())
  })
})

describe('R23 返事を待っています…（F-17「返事を待つ間」）', () => {
  it('R23 待つ間は、並びの下に role="status" の「返事を待っています…」が出て、待つボタンの説明に結び付く。返事が来たら文が消える（知らせの場所は、いつも置いておく）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser), R('😀', jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')
    // 知らせの場所（role="status"）は、待つ前から空で置いてある（後から場所ごと出すと、読まれないことがあるため）
    expect(within(row).getByRole('status')).toHaveTextContent(/^$/)

    await user.click(rxButton(row, '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))

    const status = within(row).getByRole('status')
    expect(status).toHaveTextContent('返事を待っています…')
    // 待つ間は、誰が付けたかの札を出さない印（札が「返事を待っています…」を隠さないように。CSS の .reactions-box-waiting）
    expect(row.querySelector('.reactions-box')).toHaveClass('reactions-box-waiting')
    // 並びの下
    expect(barOf(row).compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 待っているボタンにだけ結び付く（aria-describedby に、この文の id が入っている）
    const waiting = rxButton(row, '👍 2 人')
    expect((waiting.getAttribute('aria-describedby') ?? '').split(' ')).toContain(status.id)
    expect(waiting).toHaveAccessibleDescription(/返事を待っています…/)
    expect((rxButton(row, '😀 1 人').getAttribute('aria-describedby') ?? '').split(' ')).not.toContain(status.id)

    g.open()
    await within(barOf(row)).findByRole('button', { name: '👍 1 人' })
    await waitFor(() => expect(within(row).getByRole('status')).toHaveTextContent(/^$/))
    expect(row.querySelector('.reactions-box')).not.toHaveClass('reactions-box-waiting')
    expect(rxButton(row, '👍 1 人').getAttribute('aria-describedby') ?? '').not.toContain(status.id)
  })
})

describe('R24〜R25 部品を閉じたあとのフォーカス（F-17「押したものが消えるとき」）', () => {
  it('R24 Tab でフォーカスが部品と開いたボタンの外へ出ると部品が閉じ、フォーカスは移った先のまま（開いたボタンへ戻らない）', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    const dialog = await openPickerByPlus(user, row)
    await waitFor(() => expect(searchBoxOf(dialog)).toHaveFocus())

    // Shift+Tab：探す欄から、部品の外（画面の前のほう）へ出る
    await user.tab({ shift: true })

    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    const active = document.activeElement as HTMLElement
    expect(active).not.toBe(document.body)
    expect(active).not.toBe(plusOf(row))
  })

  // pointerdown の時点で戻すと、続く mousedown（押した場所がフォーカスを取らないとき、今のフォーカスを外す）で、また外れる。
  // 本体は、押す操作が終わってから見る（pickerClose.ts の refocusAfterOutsidePress）。
  it('R25-a 部品の外の、フォーカスを取らない所（body）を押して閉じたら、開いたボタンへ戻る', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)
    await user.click(document.body)
    await settle()

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(plusOf(row)).toHaveFocus())
  })

  it('R25-b 部品の外の、フォーカスを取る所（入力欄）を押したら、そこにいる（開いたボタンへ戻さない）', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)
    const box = screen.getByRole('textbox', { name: 'メッセージ' })

    await user.click(box)

    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    expect(box).toHaveFocus()
    expect(plusOf(row)).not.toHaveFocus()
  })

  it('R25-c 部品の外の、別のボタンを押したら、そこにいる（開いたボタンへ戻さない）', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser), R('😀', jiroUser))] })
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)
    const other = rxButton(row, '😀 1 人')

    await user.click(other)

    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    expect(other).toHaveFocus()
    expect(plusOf(row)).not.toHaveFocus()
  })
})

describe('R26 部品の ↑↓（画面設計書「絵文字を選ぶ部品」）', () => {
  // 細かい境目（種類をまたぐ・行が短い）は、emoji/pickerNav.test.ts の単体テストで確かめる。ここでは画面のつながりを 1 つ。
  it('R26 ↓で 8 つ先（見た目の同じ列）、↑で元の列に戻り、一番上の行の↑で探す欄へ戻る。種類の境目では、となりの種類の同じ列へ', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const dialog = await openPickerByPlus(user, mainRowWith('本文1'))
    const search = searchBoxOf(dialog)
    await waitFor(() => expect(search).toHaveFocus())
    const groups = within(dialog).getAllByRole('group')
    const cells = (g: HTMLElement) => Array.from(g.querySelectorAll<HTMLElement>('button'))
    const first = cells(groups[0] as HTMLElement)
    const second = cells(groups[1] as HTMLElement)
    expect(first.length).toBeGreaterThan(16)

    // 1 つ目の種類の、最後の行の同じ列まで ↓ で進む → 次の ↓ で、となりの種類の最初の行の同じ列
    await user.keyboard('{ArrowDown}')
    expect(first[0]).toHaveFocus()
    await user.keyboard('{ArrowRight}{ArrowRight}') // 列 2
    expect(first[2]).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(first[10]).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(first[2]).toHaveFocus()
    // 一番上の行の ↑ は、探す欄へ
    await user.keyboard('{ArrowUp}')
    expect(search).toHaveFocus()

    // 種類の境目：1 つ目の種類の最後の行の中の、ある列から ↓ すると、2 つ目の種類の最初の行の同じ列
    const lastRowStart = Math.floor((first.length - 1) / 8) * 8
    const col = Math.min(3, first.length - 1 - lastRowStart)
    act(() => (first[lastRowStart + col] as HTMLElement).focus())
    await user.keyboard('{ArrowDown}')
    expect(second[Math.min(col, second.length - 1)]).toHaveFocus()
    // ↑ で戻ると、1 つ目の種類の最後の行の同じ列
    await user.keyboard('{ArrowUp}')
    expect(first[lastRowStart + col]).toHaveFocus()
  })
})

describe('R27 「+」の aria-expanded', () => {
  it('R27 部品が開いている間は true、閉じたら false', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    expect(plusOf(row)).toHaveAttribute('aria-expanded', 'false')

    await openPickerByPlus(user, row)
    expect(plusOf(row)).toHaveAttribute('aria-expanded', 'true')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(plusOf(row)).toHaveAttribute('aria-expanded', 'false')
  })
})

// ---- 再レビューの直しを確かめる（R28〜R34） ----

// 部品の中の、種類の見出し（飾りの文字。読み上げからは隠れている）。
function groupTitleOf(dialog: HTMLElement): HTMLElement {
  const title = dialog.querySelector<HTMLElement>('.emoji-group-title')
  if (title === null) {
    throw new Error('種類の見出しがない')
  }
  return title
}

describe('R28 「このチャンネルに入っていません」の赤い文（F-17「できなかったとき」）', () => {
  it('R28-a 入っている会話で付けるが 403 not_joined。読み直した一覧がまだ「入っている」なら、赤い文は出続ける（隠れない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    const listCalls = () => w.count(/^GET \/api\/workspaces\/3$/)
    const before = listCalls()
    // 一覧の答えは変えない（joined: true のまま）
    w.on(add(7, 1), () => json(403, { code: 'not_joined', message: 'このチャンネルに入っていません' }))

    await user.click(rxButton(row, '👍 1 人'))

    // 一覧を読み直す。読み直しても「入っている」のまま
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before))
    await settle()
    expect(w.channels.find((c) => c.id === 7)?.joined).toBe(true)
    expect(within(mainRowWith('本文1')).getByRole('alert')).toHaveTextContent('このチャンネルに入っていません')
    // 「+」も残っている（入っているままなので）
    expect(plusOf(mainRowWith('本文1'))).toBeInTheDocument()
  })

  it('R28-b 入っていないパブリックで押して「このチャンネルに入っていません」が出たあと、参加して入ったら、その文は消える', async () => {
    const user = userEvent.setup()
    const w = await open({
      messages: [withR(tmk(1), R('👍', jiroUser))],
      cid: 8,
      path: '/w/3/c/8',
      channels: [ch(7, 'general', { general: true }), ch(8, 'random', { joined: false })],
    })
    // 参加の呼び出し：入った形にして、中身のない返事
    w.on('POST /api/workspaces/3/conversations/8/join', () => {
      w.channels = w.channels.map((c) => (c.id === 8 ? { ...c, joined: true } : c))
      return new Response(null, { status: 204 })
    })
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))
    expect(await screen.findByText('このチャンネルに入っていません')).toBeInTheDocument()
    expect(w.count(ANY_REACT)).toBe(0)

    await user.click(await screen.findByRole('button', { name: '参加する' }))

    await waitFor(() => expect(screen.queryByText('このチャンネルに入っていません')).not.toBeInTheDocument())
    // 入ったので「+」が出る
    await waitFor(() => expect(plusOf(mainRowWith('本文1'))).toBeInTheDocument())
  })
})

describe('R29 部品の中の余白・見出しを押したあとの Esc（F-17「押したものが消えるとき」）', () => {
  it('R29-a メッセージの「+」：見出しを押したあと Esc で部品が閉じ、フォーカスは「+」へ戻る', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    const dialog = await openPickerByPlus(user, row)

    await user.click(groupTitleOf(dialog))
    // 見出しを押しても、窓の中にフォーカスが残る（body に落ちない）
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(plusOf(row)).toHaveFocus())
  })

  it('R29-b 入力欄の「絵文字を入れる」：見出しを押したあと Esc で部品が閉じ、フォーカスは入力欄へ戻る（画面設計書：Esc で閉じたときも入力欄へ）', async () => {
    const user = userEvent.setup()
    await open()
    const box = await screen.findByRole('textbox', { name: 'メッセージ' })
    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()

    await user.click(groupTitleOf(dialog))
    expect(dialog.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Escape}')

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(box).toHaveFocus())
  })
})

describe('R30 「+」から部品を開いている間に並びが空になった（F-17「押したものが消えるとき」）', () => {
  it('R30 ほかの人の取り消しで並びが空になっても「+」は残り aria-expanded=true。body を押して閉じたら、フォーカスは「+」かメッセージの枠（body ではない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser)), tmk(2)] })
    await connect()
    await settle()
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)

    mutate(w, 1, 'remove', '👍', jiroUser)
    push(noticeOf(w))

    // 絵文字のボタンは消えるが、「+」は部品を閉じるまで残る
    await waitFor(() => expect(within(barOf(mainRowWith('本文1'))).queryByRole('button', { name: '👍 1 人' })).not.toBeInTheDocument())
    expect(plusOf(mainRowWith('本文1'))).toHaveAttribute('aria-expanded', 'true')
    expect(queryPicker()).not.toBeNull()

    await user.click(document.body)

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => {
      const active = document.activeElement as HTMLElement
      expect(active).not.toBe(document.body)
      const frame = mainRowWith('本文1')
      const bar = queryBarOf(frame)
      const plus = bar === null ? null : within(bar).queryByRole('button', { name: 'リアクションを付ける' })
      // 並びがまだ出ていれば「+」、もう出ていなければメッセージの枠
      expect(plus === null ? active === frame : active === plus).toBe(true)
    })
  })
})

describe('R31 「+」・入力欄の絵文字のボタンをもう一度押して閉じる（F-17・画面設計書）', () => {
  // フォーカスを動かさない click で押す（押してもフォーカスを取らないブラウザと同じ。部品の中にあったフォーカスの行き先を、本体が決める）。
  it('R31-a 「+」をもう一度押すと閉じ、フォーカスは「+」', async () => {
    const user = userEvent.setup()
    await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const row = mainRowWith('本文1')
    await openPickerByPlus(user, row)
    await waitFor(() => expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull())

    fireEvent.click(plusOf(row))

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(plusOf(row)).toHaveFocus())
  })

  it('R31-b 入力欄の「絵文字を入れる」をもう一度押すと閉じ、フォーカスはそのボタン', async () => {
    const user = userEvent.setup()
    await open()
    const button = screen.getByRole('button', { name: '絵文字を入れる' })
    await user.click(button)
    await findPicker()
    await waitFor(() => expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull())

    fireEvent.click(button)

    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(button).toHaveFocus())
  })
})

describe('R32 「付ける」の返事を待つ間に、部品で同じ絵文字を選んだ（F-17「返事を待つ間」）', () => {
  it('R32 待っているのが「付ける」なら、同じ結果になるので、add は 1 回だけ（返事のあとにも 2 回目を送らない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser))] })
    const g = gate()
    w.on(add(7, 1), g.handler)
    const row = mainRowWith('本文1')

    await user.click(rxButton(row, '👍 1 人'))
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    const dialog = await openPickerByPlus(user, row)
    await pickByName(user, dialog, 'いいね', 'サムズアップ')
    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    expect(w.count(ADD)).toBe(1)

    g.open()
    await within(barOf(row)).findByRole('button', { name: '👍 2 人' })
    await settle()
    expect(w.count(ADD)).toBe(1)
    expect(w.count(REMOVE)).toBe(0)
  })
})

describe('R33 自分の取り消しが「削除されました」で断られた（F-17「押したものが消えるとき」）', () => {
  it('R33 取り直しで行が消えたら、フォーカスはメッセージの枠 → 入力欄 → 会話の名前の順の行き先へ（body にならない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME)), tmk(2), tmk(3)] })
    const row = mainRowWith('本文1')
    // 取り消しを送った時点で、もう消されていた（サーバーは 409 を返し、取り直すと削除済みで返る）
    w.on(remove(7, 1), () => {
      w.deleteExt(1)
      return json(409, { code: 'message_deleted', message: 'このメッセージは削除されました。' })
    })

    await user.click(rxButton(row, '👍 1 人'))

    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await waitFor(() => expect(() => mainRowWith('本文1')).toThrow())
    await waitFor(() => {
      const active = document.activeElement as HTMLElement
      expect(active).not.toBe(document.body)
      // 枠があるときは、順のとおり枠へ移る
      expect(active).toBe(screen.getByRole('region', { name: '会話のメッセージ' }))
    })
  })
})

// 同じ会話のまま画面ごと移った（通知を押した・戻る）。会話の列は作り直されないので、部品が自分で閉じる（U-05 ④）。
// 部品の中にあったフォーカスは、行き場をなくさない（Q-335）。
describe('R34 部品を開いたまま、同じ会話のまま画面ごと移った（U-05 ④・Q-335）', () => {
  it('R34-a 行の「リアクションを付ける」から開いた部品：閉じて、フォーカスはメッセージの枠へ', async () => {
    const user = userEvent.setup()
    await open()
    const dialog = await openPickerByAction(user, mainItems()[0] as HTMLElement)
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))

    await browserPush('/w/3/c/7')

    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(document.activeElement).toBe(screen.getByRole('region', { name: '会話のメッセージ' }))
  })

  it('R34-b 入力欄の「絵文字を入れる」から開いた部品：閉じて、フォーカスは入力欄へ', async () => {
    const user = userEvent.setup()
    await open()
    await user.click(screen.getByRole('button', { name: '絵文字を入れる' }))
    const dialog = await findPicker()
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))

    await browserPush('/w/3/c/7')

    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus()
  })
})
