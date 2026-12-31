import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REQUEST_TIMEOUT_MS } from './api/client.ts'
import { ch, changedNotice, connect, hangUntilAbort, networkDown, push, server500, settle, startEdit, type User } from './test/editWorld.tsx'
import { browserPush, json, renderApp, returnToTab, simulateLogoutInOtherTab, simulateLogoutWhileAway } from './test/helpers.tsx'
import { makeWorld as makeMentionWorld, openConversation } from './test/mentionWorld.tsx'
import { clearEmojiButton, emojiButton as statusEmojiButton, makeProfileWorld, profile, saveButton as profileSave, T as PT, waitLoaded } from './test/profileWorld.tsx'
import { ADD, REMOVE, ME, R, withR, add, remove, installReactions } from './test/reactionWorld.tsx'
import { findReplyBox, gate, jiro, jiroUser, mainItems, mainRowWith, makeThreadWorld, openThread, threadColumn, tmk, trange, type ThreadWorld, type TMsg } from './test/threadWorld.tsx'

// 絵文字の「最近」の表（docs/matrix-emoji.md の 2.4「使った所と、数えるか」と、4 節の S1〜S4・S8・S11・S12、Q-542 の①）。
// 期待する結果は、文書（matrix-emoji.md・features.md の F-17・F-13・F-03、screen-design.md）から決めている。製品のコードは見ていない。
// テストの名前は「2.4 行 × 列」。

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, writable: true, value: vi.fn() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  localStorage.clear()
  sessionStorage.clear()
})

// ======================================================================
// 覚え（localStorage）
// ======================================================================

const KEY = 'raisechat:recent-emojis:1'
const logoutCount = (id = 1) => Number(localStorage.getItem(`raisechat:logged-out:${id}`) ?? '0')

// 今の回数で書かれた分だけを返す（R3：回数が違えば、ないもの）。
function recent(id = 1): string[] {
  const raw = localStorage.getItem(`raisechat:recent-emojis:${id}`)
  if (raw === null) {
    return []
  }
  const data = JSON.parse(raw) as { n: number; v: string[] }
  return data.n === logoutCount(id) ? data.v : []
}

function seed(...v: string[]) {
  localStorage.setItem(KEY, JSON.stringify({ n: logoutCount(), v }))
}

// ======================================================================
// 画面を触る
// ======================================================================

const queryPicker = () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' })

async function findPicker(): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: '絵文字を選ぶ' })
  await within(dialog).findByRole('group', { name: 'スマイリーと感情' }, { timeout: 10000 })
  return dialog
}

function glyphButton(dialog: HTMLElement, glyph: string): HTMLElement {
  const found = Array.from(dialog.querySelectorAll<HTMLElement>('button')).find((b) => b.textContent === glyph)
  if (found === undefined) {
    throw new Error(`部品に ${glyph} がない`)
  }
  return found
}

// 見出し「最近使った絵文字」の並び（見出しがなければ null）。
function recentShown(dialog: HTMLElement): string[] | null {
  const group = within(dialog).queryByRole('group', { name: '最近使った絵文字' })
  return group === null ? null : Array.from(group.querySelectorAll('button')).map((b) => b.textContent ?? '')
}

async function pick(user: User, glyph: string) {
  const dialog = await findPicker()
  await user.click(glyphButton(dialog, glyph))
}

type World = ThreadWorld

// threadWorld ＋ リアクション。DM を使うときは cid・dms を渡す。
async function open(
  opts: {
    messages?: TMsg[]
    path?: string
    channels?: ReturnType<typeof ch>[]
    cid?: number
    dms?: { id: number; partner: { id: number; login_id: string; display_name: string; active: boolean } }[]
  } = {},
): Promise<World> {
  const w = makeThreadWorld({ messages: opts.messages ?? trange(1, 3), channels: opts.channels, cid: opts.cid, dms: opts.dms })
  installReactions(w)
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

const composer = () => screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement
// 入力欄の絵文字のボタン（本流。編集の欄のボタンは数えない）。
function composerEmoji(): HTMLElement {
  const buttons = screen.getAllByRole('button', { name: '絵文字を入れる' })
  const found = buttons.find((b) => b.closest('li') === null)
  if (found === undefined) {
    throw new Error('入力欄の絵文字のボタンがない')
  }
  return found
}

const barOf = (row: HTMLElement) => within(row).getByLabelText('リアクション')
const rxButton = (row: HTMLElement, name: string) => within(barOf(row)).getByRole('button', { name })
const plusOf = (row: HTMLElement) => within(barOf(row)).getByRole('button', { name: 'リアクションを付ける' })

async function pickByPlus(user: User, row: HTMLElement, glyph: string) {
  await user.click(plusOf(row))
  await pick(user, glyph)
}

// 本流の自分のメッセージの「編集」を始めて、欄と行を返す。
async function editRow(user: User, text = '本文2') {
  const row = mainRowWith(text)
  const box = (await startEdit(user, row)) as HTMLTextAreaElement
  return { row, box }
}
const editEmoji = (row: HTMLElement) => within(row).getByRole('button', { name: '絵文字を入れる' })

// リアクションのある 1 件（次郎の 👍）。
const oneRx = () => [withR(tmk(1), R('👍', jiroUser)), tmk(2), tmk(3)]

// ======================================================================
// 2.4 「—」のマス（起きないマス）
// ======================================================================

const DASH: { cell: string; reason: string }[] = [
  { cell: '並びのボタンで自分の分を足した × P2 入力欄', reason: '入力欄にリアクションの並びはない' },
  { cell: '並びのボタンで自分の分を足した × P3 編集の欄', reason: '編集の欄にリアクションの並びはない' },
  { cell: '並びのボタンで自分の分を足した × P4 プロフィール', reason: 'プロフィールにリアクションの並びはない' },
  { cell: '断られた・書き換えられない × P2 入力欄', reason: '入力欄はいつも書き換えられる（L-204）。送ると先に窓が閉じる（下で試す）' },
  { cell: '断られた・書き換えられない × P4 プロフィール', reason: '欄はいつも受け付ける' },
  { cell: '返事が届かない・読めない × P2', reason: '欄に入れるのは画面の中だけで、返事を待たない' },
  { cell: '返事が届かない・読めない × P3', reason: '同上' },
  { cell: '返事が届かない・読めない × P4', reason: '同上' },
  { cell: '返事待ちの同じ絵文字をもう一度選ぶ × P2', reason: '返事を待たない' },
  { cell: '返事待ちの同じ絵文字をもう一度選ぶ × P3', reason: '返事を待たない' },
  { cell: 'あとの押しで取り下げた × P2', reason: 'あとに回すのはリアクションだけ' },
  { cell: 'あとの押しで取り下げた × P3', reason: '同上' },
  { cell: 'あとの押しで取り下げた × P4', reason: '同上' },
  { cell: '列が作り直されたあとに成功 × P2', reason: '入れるのは押したその時' },
  { cell: '列が作り直されたあとに成功 × P3', reason: '同上' },
  { cell: '列が作り直されたあとに成功 × P4', reason: '同上' },
  { cell: '待つ間にログアウト・ログイン切れ・人の入れ替わり × P2', reason: '返事を待たない' },
  { cell: '待つ間にログアウト・ログイン切れ・人の入れ替わり × P3', reason: '返事を待たない' },
  { cell: '待つ間にログアウト・ログイン切れ・人の入れ替わり × P4', reason: '返事を待たない' },
  { cell: '参加していない・途中で抜けた × P4', reason: 'プロフィールは会話と関係ない' },
  { cell: 'DM の相手がやめた・キックされた × P4', reason: 'プロフィールは会話と関係ない' },
  { cell: '会話・メッセージが消えた、読めなくなった × P4', reason: 'プロフィールは会話と関係ない' },
  { cell: '入れたら長すぎた・保存で断られた × P1', reason: 'リアクションは文に入れない' },
]

describe('2.4 「—」のマス', () => {
  it('「—」は 23 マスで、全部に理由がある', () => {
    expect(DASH).toHaveLength(23)
    expect(DASH.every((d) => d.reason !== '')).toBe(true)
  })

  it('2.4 断られた・書き換えられない × P2 入力欄（—）：窓を開いたまま「送信」を押すと窓が閉じる。送っている間も、開き直して次の文に入れられる（L-204）', async () => {
    const user = userEvent.setup()
    const w = await open()
    const g = gate()
    w.on('POST /api/workspaces/3/conversations/7/messages', g.handler)
    await user.type(composer(), 'こんにちは')
    await user.click(composerEmoji())
    await findPicker()
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
    await user.click(composerEmoji())
    await pick(user, '😀')
    expect(composer()).toHaveValue('😀')
    g.open()
    await settle()
    // 前の文が届いても、入れた絵文字は残る。
    expect(composer()).toHaveValue('😀')
  })
})

// ======================================================================
// 2.4 付いた・入った
// ======================================================================

describe('2.4 付いた・入った', () => {
  it('2.4 付いた・入った × P1 リアクション：付けるの成功の返事で数える（返事の前は数えない）', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    const g = gate()
    w.on(add(7, 1), g.handler)
    await pickByPlus(user, mainRowWith('本文1'), '😀')
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await settle()
    expect(recent()).toEqual([])
    g.open()
    await waitFor(() => expect(recent()).toEqual(['😀']))
    await user.click(plusOf(mainRowWith('本文1')))
    expect(recentShown(await findPicker())).toEqual(['😀'])
  })

  it('2.4 付いた・入った × P2 入力欄：入ったら数える（送らなくても）', async () => {
    const user = userEvent.setup()
    await open()
    await user.click(composerEmoji())
    await pick(user, '😀')
    expect(composer()).toHaveValue('😀')
    expect(recent()).toEqual(['😀'])
  })

  it('2.4 付いた・入った × P2 返信の入力欄：同じく数える', async () => {
    const user = userEvent.setup()
    await open({ path: '/w/3/c/7?thread=2' })
    await screen.findByRole('heading', { name: 'スレッド' })
    const col = threadColumn()
    const box = await within(col).findByRole('textbox', { name: '返信' })
    await user.click(within(col).getByRole('button', { name: '絵文字を入れる' }))
    await pick(user, '🎉')
    expect(box).toHaveValue('🎉')
    expect(recent()).toEqual(['🎉'])
  })

  it('2.4 付いた・入った × P3 編集の欄：入ったら数える（保存しなくても）', async () => {
    const user = userEvent.setup()
    await open()
    const { row, box } = await editRow(user)
    await user.click(editEmoji(row))
    await pick(user, '😀')
    expect(box).toHaveValue('本文2😀')
    expect(recent()).toEqual(['😀'])
  })

  it('2.4 付いた・入った × P4 プロフィール：欄に入った所で数える（保存の前）', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    await user.click(statusEmojiButton())
    await pick(user, '😀')
    expect(recent()).toEqual(['😀'])
    expect(s.saves).toHaveLength(0)
  })
})

// ======================================================================
// 2.4 もう付いていた・同じものを選び直した
// ======================================================================

describe('2.4 もう付いていた・同じものを選び直した', () => {
  it('2.4 もう付いていた × P1 リアクション：付けるの成功なので数える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME)), tmk(2)] })
    seed('🎉')
    await pickByPlus(user, mainRowWith('本文1'), '👍')
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await waitFor(() => expect(recent()).toEqual(['👍', '🎉']))
  })

  it('2.4 同じものを選び直した × P2 入力欄：文が変わらなくても数える', async () => {
    const user = userEvent.setup()
    await open()
    await user.type(composer(), '👍')
    seed('🎉')
    act(() => {
      composer().setSelectionRange(0, 2)
      fireEvent.select(composer())
    })
    await user.click(composerEmoji())
    await pick(user, '👍')
    expect(composer()).toHaveValue('👍')
    expect(recent()).toEqual(['👍', '🎉'])
  })

  it('2.4 同じものを選び直した × P3 編集の欄：文が変わらなくても数える', async () => {
    const user = userEvent.setup()
    await open({ messages: [tmk(1), tmk(2, { body: '👍' })] })
    const row = mainRowWith('👍')
    const box = (await startEdit(user, row)) as HTMLTextAreaElement
    seed('🎉')
    act(() => {
      box.setSelectionRange(0, 2)
      fireEvent.select(box)
    })
    await user.click(editEmoji(row))
    await pick(user, '👍')
    expect(box).toHaveValue('👍')
    expect(recent()).toEqual(['👍', '🎉'])
  })

  it('2.4 同じものを選び直した × P4 プロフィール：今の絵文字と同じでも数える', async () => {
    const user = userEvent.setup()
    makeProfileWorld({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '👍' }) })
    renderApp('/me')
    await waitLoaded()
    seed('🎉')
    await user.click(statusEmojiButton())
    await pick(user, '👍')
    expect(recent()).toEqual(['👍', '🎉'])
  })
})

// ======================================================================
// 2.4 並びのボタン・取り消した
// ======================================================================

describe('2.4 並びのボタンで自分の分を足した・取り消した', () => {
  it('2.4 並びのボタンで自分の分を足した × P1 リアクション：数える', async () => {
    const user = userEvent.setup()
    await open({ messages: oneRx() })
    await user.click(rxButton(mainRowWith('本文1'), '👍 1 人'))
    await waitFor(() => expect(recent()).toEqual(['👍']))
    await user.click(plusOf(mainRowWith('本文1')))
    expect(recentShown(await findPicker())).toEqual(['👍'])
  })

  it('2.4 取り消した × P1 リアクション：取り消しの成功では数えない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    seed('🎉')
    await user.click(rxButton(mainRowWith('本文1'), '👍 2 人'))
    await waitFor(() => expect(w.count(REMOVE)).toBe(1))
    await settle()
    expect(recent()).toEqual(['🎉'])
  })

  it('2.4 消した × P2 入力欄：文の絵文字を消しても数えない', async () => {
    const user = userEvent.setup()
    await open()
    await user.type(composer(), '👍')
    seed('🎉')
    await user.clear(composer())
    await settle()
    expect(recent()).toEqual(['🎉'])
  })

  it('2.4 消した × P3 編集の欄：文の絵文字を消して保存しても数えない', async () => {
    const user = userEvent.setup()
    await open({ messages: [tmk(1), tmk(2, { body: 'あ👍' })] })
    const row = mainRowWith('あ👍')
    const box = await startEdit(user, row)
    seed('🎉')
    await user.clear(box)
    await user.type(box, 'あ')
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await settle()
    expect(recent()).toEqual(['🎉'])
  })

  it('2.4 消した × P4 プロフィール：「絵文字を外す」は数えない', async () => {
    const user = userEvent.setup()
    makeProfileWorld({ me: profile(1, 'taro', '山田 太郎', { status_emoji: '👍' }) })
    renderApp('/me')
    await waitLoaded()
    seed('🎉')
    await user.click(clearEmojiButton() as HTMLElement)
    await settle()
    expect(recent()).toEqual(['🎉'])
  })
})

// ======================================================================
// 2.4 断られた・届かない
// ======================================================================

describe('2.4 断られた・書き換えられない', () => {
  it.each([
    ['使えない絵文字', 422, 'bad_emoji', 'この絵文字は使えません。'],
    ['上限', 409, 'too_many_reactions', 'このメッセージには、これ以上の種類の絵文字を付けられません（20 種類まで）。'],
  ])('2.4 断られた × P1 リアクション（%s）：数えない。理由が出る', async (_n, status, code, message) => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    w.on(add(7, 1), () => json(status, { code, message }))
    await pickByPlus(user, mainRowWith('本文1'), '😀')
    expect(await within(mainRowWith('本文1')).findByRole('alert')).toHaveTextContent(message)
    expect(recent()).toEqual([])
  })

  it('2.4 断られた × P3 編集の欄：保存が始まると窓が閉じ、選べないので数えない', async () => {
    const user = userEvent.setup()
    const w = await open()
    const g = gate()
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', g.handler)
    const { row, box } = await editRow(user)
    await user.type(box, 'x')
    await user.click(editEmoji(row))
    await findPicker()
    await user.click(within(row).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
    g.open()
    await settle()
  })
})

describe('2.4 返事が届かない・読めない', () => {
  const SEND_FAIL = '😀 を付けられませんでした。通信を確かめて、もう一度試してください。'
  const ADD_FAIL = '😀 を付けられませんでした。少ししてから、もう一度試してください。'
  it.each([
    ['届かない', networkDown, SEND_FAIL],
    ['中身を読めない（JSON でない）', () => new Response('こわれた', { status: 200, headers: { 'Content-Type': 'application/json' } }), SEND_FAIL],
    ['中身を読めない（形がちがう）', () => json(200, { nani: 1 }), SEND_FAIL],
    ['サーバーの中の失敗', server500, ADD_FAIL],
  ])('2.4 返事が届かない・読めない × P1 リアクション（%s）：数えない', async (_n, handler, message) => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    w.on(add(7, 1), handler)
    await pickByPlus(user, mainRowWith('本文1'), '😀')
    const alert = await within(mainRowWith('本文1')).findByRole('alert')
    // 先に「数えない」を確かめる（文の食い違いで止まっても、数えたかは分かるように）。
    expect(recent()).toEqual([])
    expect(alert).toHaveTextContent(message)
  })

  it('2.4 返事が届かない × P1 リアクション（20 秒たった）：数えない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const w = await open({ messages: oneRx() })
    w.on(add(7, 1), hangUntilAbort)
    await pickByPlus(user, mainRowWith('本文1'), '😀')
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 100)
    })
    expect(await within(mainRowWith('本文1')).findByRole('alert')).toHaveTextContent(SEND_FAIL)
    expect(recent()).toEqual([])
  })
})

// ======================================================================
// 2.4 返事を待つ間・取り下げ・作り直し
// ======================================================================

describe('2.4 返事待ちの同じ絵文字をもう一度選ぶ', () => {
  it('2.4 返事待ちの同じ絵文字 × P1（付ける待ち）：送らず、1 回だけ数える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    const g = gate()
    w.on(add(7, 1), g.handler)
    const row = mainRowWith('本文1')
    await user.click(rxButton(row, '👍 1 人'))
    await pickByPlus(user, row, '👍')
    await settle()
    expect(recent()).toEqual([])
    g.open()
    await waitFor(() => expect(recent()).toEqual(['👍']))
    await settle()
    expect(w.count(ADD)).toBe(1)
  })

  it('2.4 返事待ちの同じ絵文字 × P1（取り消し待ち）：あとで付いたときに数える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const removing = gate()
    const adding = gate()
    w.on(remove(7, 1), removing.handler)
    w.on(add(7, 1), adding.handler)
    seed('🎉')
    const row = mainRowWith('本文1')
    await user.click(rxButton(row, '👍 2 人'))
    await pickByPlus(user, row, '👍')
    removing.open()
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await settle()
    expect(recent()).toEqual(['🎉'])
    adding.open()
    await waitFor(() => expect(recent()).toEqual(['👍', '🎉']))
  })

  it('2.4 返事待ちの同じ絵文字 × P4 プロフィール：保存の返事待ちでも選べて、数える', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    renderApp('/me')
    await waitLoaded()
    await user.click(statusEmojiButton())
    await pick(user, '😀')
    const g = gate()
    s.w.on('POST /api/me/profile', g.handler)
    await user.click(profileSave())
    await waitFor(() => expect(profileSave()).toHaveAccessibleName(PT.SAVING))
    seed('🎉', '😀')
    await user.click(statusEmojiButton())
    await pick(user, '😀')
    expect(recent()).toEqual(['😀', '🎉'])
    g.open()
    await settle()
  })
})

describe('2.4 あとに回した分を取り下げた・列が作り直された', () => {
  it('2.4 あとの押しで取り下げた × P1：もう片方の列で同じ組を押したら、送らず数えない', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser)), tmk(2)] })
    const removing = gate()
    w.on(remove(7, 1), removing.handler)
    seed('🎉')
    const row = mainRowWith('本文1')
    await openThread(user, row)
    await user.click(rxButton(row, '👍 2 人'))
    await pickByPlus(user, row, '👍')
    // スレッドの列の親の、同じ組を押す（最後に押したものに合わせる）。
    await user.click(await within(threadColumn()).findByRole('button', { name: '👍 2 人' }))
    removing.open()
    await settle(100)
    expect(w.count(ADD)).toBe(0)
    expect(recent()).toEqual(['🎉'])
  })

  it('2.4 列が作り直されたあとに成功 × P1：数える', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    const g = gate()
    w.on(add(7, 1), g.handler)
    await user.click(rxButton(mainRowWith('本文1'), '👍 1 人'))
    await browserPush('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    g.open()
    await waitFor(() => expect(recent()).toEqual(['👍']))
  })
})

describe('2.4 待つ間に、ログアウト・ログイン切れ・人の入れ替わり', () => {
  it.each(['このタブでログアウト', 'ほかのタブでログアウト', 'ログイン切れ', '別の人に替わる'])('2.4 待つ間に %s × P1：数えない', async (kind) => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    let release: () => void = () => {}
    w.on(add(7, 1), () => new Promise<Response>((resolve) => {
      release = () => resolve(json(200, { message: { ...tmk(1), reactions: [R('👍', jiroUser, ME)] }, changed: true }))
    }))
    await user.click(rxButton(mainRowWith('本文1'), '👍 1 人'))
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    if (kind === 'このタブでログアウト') {
      await user.click(screen.getByRole('button', { name: 'ログアウト' }))
      await screen.findByRole('heading', { name: 'ログイン' })
    } else if (kind === 'ほかのタブでログアウト') {
      w.me = null
      simulateLogoutInOtherTab(1)
      await screen.findByRole('heading', { name: 'ログイン' })
    } else if (kind === 'ログイン切れ') {
      w.me = null
      await returnToTab()
      await screen.findByRole('heading', { name: 'ログイン' })
    } else {
      w.me = jiro
      await returnToTab()
      await settle(100)
    }
    await act(async () => {
      release()
    })
    await settle(100)
    expect(recent(1)).toEqual([])
    expect(recent(2)).toEqual([])
  })
})

// ======================================================================
// 2.4 会話の状態
// ======================================================================

const members = { type: 'members', workspace_id: 3 }
const channelsNotice = { type: 'channels', workspace_id: 3 }
const leave = (w: World, cid: number) => {
  w.channels = w.channels.map((c) => (c.id === cid ? { ...c, joined: false } : c))
}
const teamChannels = () => [ch(9, 'general', { general: true }), ch(7, 'dev'), ch(8, 'random')]

describe('2.4 参加していない・途中で抜けた', () => {
  it('2.4 参加していない × P1 リアクション：数えない。理由が出る', async () => {
    const user = userEvent.setup()
    await open({ messages: oneRx(), channels: [ch(9, 'general', { general: true }), ch(7, 'dev', { joined: false })] })
    await user.click(rxButton(mainRowWith('本文1'), '👍 1 人'))
    expect(await within(mainRowWith('本文1')).findByText('このチャンネルに入っていません')).toBeInTheDocument()
    expect(recent()).toEqual([])
  })

  it('2.4 途中で抜けた × P2 入力欄：欄ごと消え、窓も閉じる', async () => {
    const user = userEvent.setup()
    const w = await open({ channels: teamChannels() })
    await connect()
    await user.click(composerEmoji())
    await findPicker()
    leave(w, 7)
    push(channelsNotice)
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull()
    expect(recent()).toEqual([])
  })

  it('2.4 途中で抜けた × P3 編集の欄：窓は開いたまま。数える', async () => {
    const user = userEvent.setup()
    const w = await open({ channels: teamChannels() })
    await connect()
    const { row, box } = await editRow(user)
    await user.click(editEmoji(row))
    await findPicker()
    leave(w, 7)
    push(channelsNotice)
    await screen.findByRole('button', { name: '参加する' })
    expect(queryPicker()).not.toBeNull()
    await pick(user, '😀')
    expect(box).toHaveValue('本文2😀')
    expect(recent()).toEqual(['😀'])
  })
})

const dmList = () => [{ id: 20, partner: { id: 2, login_id: 'jiro', display_name: '鈴木 次郎', active: true } }]

async function openDm(messages = oneRx()) {
  const dms = dmList()
  const w = await open({ messages, cid: 20, dms, path: '/w/3/c/20' })
  await connect()
  const partnerLeaves = async () => {
    dms[0]!.partner.active = false
    push(members)
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull())
  }
  return { w, partnerLeaves }
}

describe('2.4 DM の相手がやめた・キックされた', () => {
  it('2.4 DM の相手がやめた × P1 リアクション：付けられるので数える', async () => {
    const user = userEvent.setup()
    const { partnerLeaves } = await openDm()
    await user.click(plusOf(mainRowWith('本文1')))
    await findPicker()
    await partnerLeaves()
    expect(queryPicker()).not.toBeNull()
    await pick(user, '😀')
    await waitFor(() => expect(recent()).toEqual(['😀']))
  })

  it('2.4 DM の相手がやめた × P2 入力欄：欄が替わり、窓も閉じる', async () => {
    const user = userEvent.setup()
    const { partnerLeaves } = await openDm()
    await user.click(composerEmoji())
    await findPicker()
    await partnerLeaves()
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
  })

  it('2.4 DM の相手がやめた × P3 編集の欄：窓は開いたまま。数える', async () => {
    const user = userEvent.setup()
    const { partnerLeaves } = await openDm()
    const { row, box } = await editRow(user)
    await user.click(editEmoji(row))
    await findPicker()
    await partnerLeaves()
    expect(queryPicker()).not.toBeNull()
    await pick(user, '😀')
    expect(box).toHaveValue('本文2😀')
    expect(recent()).toEqual(['😀'])
  })
})

describe('2.4 会話・メッセージが消えた、読めなくなった', () => {
  it.each(['メッセージが消えた', '会話が消えた'])('2.4 %s × P1 リアクション：窓が閉じ、数えない', async (kind) => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx(), channels: teamChannels() })
    await connect()
    await user.click(plusOf(mainRowWith('本文1')))
    await findPicker()
    if (kind === 'メッセージが消えた') {
      w.deleteExt(1)
      push(changedNotice(w.lastChange))
    } else {
      w.removeChannel(7)
      push(channelsNotice)
    }
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
    expect(w.count(ADD)).toBe(0)
  })

  it('2.4 会話が消えた × P2 入力欄：窓が閉じる', async () => {
    const user = userEvent.setup()
    const w = await open({ channels: teamChannels() })
    await connect()
    await user.click(composerEmoji())
    await findPicker()
    w.removeChannel(7)
    push(channelsNotice)
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
  })

  it.each(['メッセージが消えた', '会話が消えた'])('2.4 %s × P3 編集の欄：窓が閉じる', async (kind) => {
    const user = userEvent.setup()
    const w = await open({ channels: teamChannels() })
    await connect()
    const { row } = await editRow(user)
    await user.click(editEmoji(row))
    await findPicker()
    if (kind === 'メッセージが消えた') {
      w.deleteExt(2)
      push(changedNotice(w.lastChange))
    } else {
      w.removeChannel(7)
      push(channelsNotice)
    }
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(recent()).toEqual([])
  })
})

// ======================================================================
// 2.4 入れたら長すぎた・保存で断られた
// ======================================================================

const TOO_LONG = 'メッセージは 4,000 文字までにしてください'

describe('2.4 入れたら長すぎた・保存で断られた', () => {
  it('2.4 入れたら長すぎた × P2 入力欄：数える。送るときに今の理由が出る', async () => {
    const user = userEvent.setup()
    await open()
    fireEvent.change(composer(), { target: { value: 'あ'.repeat(4000) } })
    await user.click(composerEmoji())
    await pick(user, '😀')
    expect(recent()).toEqual(['😀'])
    await user.click(screen.getByRole('button', { name: '送信' }))
    expect(await screen.findByText(TOO_LONG)).toBeInTheDocument()
  })

  it('2.4 入れたら長すぎた × P3 編集の欄：数える。保存のときに今の理由が出る', async () => {
    const user = userEvent.setup()
    const w = await open()
    // threadWorld の編集は長さを調べないので、本物のサーバーの断り（F-13「本文の決まり」）を足す。
    w.on('POST /api/workspaces/3/conversations/7/messages/2/edit', () => json(422, { code: 'validation', message: 'x', fields: { body: TOO_LONG } }))
    const { row, box } = await editRow(user)
    fireEvent.change(box, { target: { value: 'あ'.repeat(4000) } })
    await user.click(editEmoji(row))
    await pick(user, '😀')
    expect(recent()).toEqual(['😀'])
    await user.click(within(row).getByRole('button', { name: '保存' }))
    expect(await within(row).findByText(TOO_LONG)).toBeInTheDocument()
  })

  it('2.4 保存で断られた × P4 プロフィール：数える。保存のときに今の理由が出る', async () => {
    const user = userEvent.setup()
    const s = makeProfileWorld()
    s.w.on('POST /api/me/profile', server500)
    renderApp('/me')
    await waitLoaded()
    await user.click(statusEmojiButton())
    await pick(user, '😀')
    expect(recent()).toEqual(['😀'])
    await user.click(profileSave())
    expect(await screen.findByText(PT.SAVE_SERVER)).toBeInTheDocument()
    expect(recent()).toEqual(['😀'])
  })
})

// ======================================================================
// 4 節の順番
// ======================================================================

async function logoutAndLogin(user: User) {
  await user.click(screen.getByRole('button', { name: 'ログアウト' }))
  await screen.findByRole('heading', { name: 'ログイン' })
  await user.type(screen.getByLabelText('ユーザー ID'), 'taro')
  await user.type(screen.getByLabelText('パスワード'), 'nagai-aikotoba-1')
  await user.click(screen.getByRole('button', { name: 'ログイン' }))
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'ログイン' })).toBeNull())
}

// 入り直したあと、会話を開いて部品の見出しが出ないことを確かめる。
async function expectNoRecent(user: User) {
  expect(recent()).toEqual([])
  await browserPush('/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await user.click(composerEmoji())
  expect(recentShown(await findPicker())).toBeNull()
}

describe('4 節の順番（S1〜S4・S8・S11・S12）', () => {
  it('S1 👍 を付ける → 返事の前にログアウト → 入り直す → 成功の返事：「最近」は 0 個のまま', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: oneRx() })
    const g = gate()
    w.on(add(7, 1), g.handler)
    await user.click(rxButton(mainRowWith('本文1'), '👍 1 人'))
    await waitFor(() => expect(w.count(ADD)).toBe(1))
    await logoutAndLogin(user)
    g.open()
    await settle(100)
    await expectNoRecent(user)
  })

  it('S2 取り消し待ち → 窓で同じ絵文字を選ぶ → ログアウト → 入り直す → 返事：「最近」は 0 個のまま', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', ME, jiroUser))] })
    const g = gate()
    w.on(remove(7, 1), g.handler)
    const row = mainRowWith('本文1')
    await user.click(rxButton(row, '👍 2 人'))
    await pickByPlus(user, row, '👍')
    await logoutAndLogin(user)
    g.open()
    await settle(150)
    await expectNoRecent(user)
  })

  it('S3 A が窓を開いたまま、ほかのタブで B に替わる（知らせより先に押す）→ 選ぶ：どちらの「最近」にも入らない', async () => {
    const user = userEvent.setup()
    const w = await open()
    await user.click(composerEmoji())
    await findPicker()
    simulateLogoutWhileAway(1)
    w.me = jiro
    await pick(user, '😀')
    expect(recent(1)).toEqual([])
    expect(localStorage.getItem('raisechat:recent-emojis:2')).toBeNull()
    await returnToTab()
    await settle(100)
    expect(recent(2)).toEqual([])
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    await user.click(composerEmoji())
    expect(recentShown(await findPicker())).toBeNull()
  })

  it('S3 A が窓を開いたまま、B に替わったことに画面が気づく：窓は B の画面に残らず、A の覚えは B に出ない', async () => {
    const user = userEvent.setup()
    const w = await open()
    seed('🎉')
    await user.click(composerEmoji())
    await findPicker()
    w.me = jiro
    simulateLogoutInOtherTab(1)
    await waitFor(() => expect(queryPicker()).toBeNull())
    await returnToTab()
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
    await user.click(composerEmoji())
    expect(recentShown(await findPicker())).toBeNull()
  })

  it('S4 窓を開く → ほかのタブで 3 個使う → 窓の「最近」から選ぶ → 開き直す：窓の並びは動かず、3 個も残る', async () => {
    const user = userEvent.setup()
    await open()
    seed('🎉')
    await user.click(composerEmoji())
    const dialog = await findPicker()
    expect(recentShown(dialog)).toEqual(['🎉'])
    seed('😂', '😮', '😢', '🎉')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: KEY, storageArea: localStorage, newValue: localStorage.getItem(KEY) }))
    })
    await settle()
    expect(recentShown(dialog)).toEqual(['🎉'])
    await user.click(within(within(dialog).getByRole('group', { name: '最近使った絵文字' })).getAllByRole('button')[0]!)
    expect(recent()).toEqual(['🎉', '😂', '😮', '😢'])
    await user.click(composerEmoji())
    expect(recentShown(await findPicker())).toEqual(['🎉', '😂', '😮', '😢'])
  })

  it.each(['リアクション', '入力欄', '編集の欄'])('S8 2 回続けて選ぶ（%s）：1 回だけ入る', async (place) => {
    const user = userEvent.setup()
    const w = await open({ messages: [withR(tmk(1), R('👍', jiroUser)), tmk(2)] })
    let target: HTMLTextAreaElement | null = null
    if (place === 'リアクション') {
      await user.click(plusOf(mainRowWith('本文1')))
    } else if (place === '入力欄') {
      target = composer()
      await user.click(composerEmoji())
    } else {
      const e = await editRow(user)
      target = e.box
      await user.click(editEmoji(e.row))
    }
    const button = glyphButton(await findPicker(), '😀')
    await user.dblClick(button)
    fireEvent.click(button)
    await settle()
    if (target === null) {
      expect(w.count(ADD)).toBe(1)
    } else {
      expect(target.value).toBe(place === '入力欄' ? '😀' : '本文2😀')
    }
    expect(recent()).toEqual(['😀'])
  })

  it.each(['DM の相手が抜ける', 'チャンネルから外される'])('S11 入力欄の窓を開く → %s：窓が閉じ、何も入らず、フォーカスは行き先へ。戻っても開かない', async (kind) => {
    const user = userEvent.setup()
    let back: () => void
    if (kind === 'DM の相手が抜ける') {
      const dms = dmList()
      await open({ cid: 20, dms, path: '/w/3/c/20' })
      await connect()
      back = () => {
        dms[0]!.partner.active = true
        push(members)
      }
      await user.click(composerEmoji())
      await findPicker()
      dms[0]!.partner.active = false
      push(members)
    } else {
      const w = await open({ channels: teamChannels() })
      await connect()
      back = () => {
        w.channels = w.channels.map((c) => ({ ...c, joined: true }))
        push(channelsNotice)
      }
      await user.click(composerEmoji())
      await findPicker()
      leave(w, 7)
      push(channelsNotice)
    }
    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'メッセージ' })).toBeNull())
    await waitFor(() => expect(document.activeElement).not.toBe(document.body))
    if (kind === 'チャンネルから外される') {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: '参加する' }))
    }
    expect(recent()).toEqual([])
    back()
    await screen.findByRole('textbox', { name: 'メッセージ' })
    await settle()
    expect(queryPicker()).toBeNull()
    expect(composer()).toHaveValue('')
  })

  // 指でスクロールして閉じたときは、欄ではなく開いたボタンへ（欄だと、画面のキーボードが出て一覧を隠す。Q-608）。
  it.each(['P1', 'P2', 'P2 返信', 'P3', 'P4'])('S12 %s の窓の外を指でスクロールする：閉じて、離したあとに開いたボタンへ', async (place) => {
    const user = userEvent.setup()
    let opener: HTMLElement
    if (place === 'P4') {
      makeProfileWorld()
      renderApp('/me')
      await waitLoaded()
      opener = statusEmojiButton()
    } else {
      await open({ messages: oneRx(), path: place === 'P2 返信' ? '/w/3/c/7?thread=1' : undefined })
      if (place === 'P1') {
        opener = plusOf(mainRowWith('本文1'))
      } else if (place === 'P2') {
        opener = composerEmoji()
      } else if (place === 'P2 返信') {
        opener = within((await findReplyBox()).closest('form') as HTMLElement).getByRole('button', { name: '絵文字を入れる' })
      } else {
        opener = editEmoji((await editRow(user)).row)
      }
    }
    await user.click(opener)
    await findPicker()
    const touch = { pointerType: 'touch', pointerId: 5, isPrimary: true, bubbles: true }
    fireEvent.pointerDown(document.body, touch)
    await waitFor(() => expect(queryPicker()).toBeNull())
    fireEvent.pointerCancel(document.body, touch)
    await settle()
    expect(document.activeElement).toBe(document.body)
    fireEvent.touchEnd(document.body)
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  const outside = ['P1', 'P2', 'P3'].flatMap((place) =>
    ['マウス', '指'].flatMap((pointer) => ['取らない', '取る'].map((focus) => [place, pointer, focus] as const)),
  )
  it.each(outside)('S12 %s の窓の外を %s で押す（押した所がフォーカスを%s）：閉じて、行き先は 1 つ', async (place, pointer, focus) => {
    const user = userEvent.setup()
    await open({ messages: oneRx() })
    const taker = document.createElement('input')
    taker.setAttribute('aria-label', 'そとの欄')
    document.body.appendChild(taker)
    const plain = document.createElement('div')
    document.body.appendChild(plain)
    try {
      let expected: () => HTMLElement
      if (place === 'P1') {
        await user.click(plusOf(mainRowWith('本文1')))
        expected = () => plusOf(mainRowWith('本文1'))
      } else if (place === 'P2') {
        await user.click(composerEmoji())
        expected = composer
      } else {
        const e = await editRow(user)
        await user.click(editEmoji(e.row))
        expected = () => e.box
      }
      await findPicker()
      const target = focus === '取る' ? taker : plain
      if (pointer === 'マウス') {
        await user.click(target)
      } else {
        await user.pointer({ keys: '[TouchA]', target })
      }
      await waitFor(() => expect(queryPicker()).toBeNull())
      await settle()
      expect(document.activeElement).toBe(focus === '取る' ? taker : expected())
    } finally {
      // 次の見張りに残らないように、足した要素は片づける（フォーカスを先に外す）。
      taker.blur()
      taker.remove()
      plain.remove()
    }
  })
})

// ======================================================================
// Q-542 ①：部品・候補を Enter で選んだあとの、押したままの Enter
// ======================================================================

const POSTS = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/

describe('Q-542 ① 押したままの Enter で送らない（入力欄）', () => {
  it('部品で Enter を押して選ぶ → 押したままの Enter（repeat）では送らない → ふつうの Enter では送る', async () => {
    const user = userEvent.setup()
    const w = await open()
    await user.type(composer(), 'こんにちは')
    await user.click(composerEmoji())
    const dialog = await findPicker()
    const button = glyphButton(dialog, '😀')
    act(() => {
      button.focus()
    })
    await user.keyboard('{Enter}')
    await waitFor(() => expect(composer()).toHaveValue('こんにちは😀'))
    await waitFor(() => expect(composer()).toHaveFocus())
    fireEvent.keyDown(composer(), { key: 'Enter', repeat: true })
    await settle()
    expect(w.count(POSTS)).toBe(0)
    expect(composer()).toHaveValue('こんにちは😀')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.count(POSTS)).toBe(1))
  })

  it('@ の候補を Enter で選ぶ → 押したままの Enter では送らない → ふつうの Enter では送る', async () => {
    const user = userEvent.setup()
    const w = makeMentionWorld()
    await openConversation()
    const box = screen.getByRole('textbox', { name: 'メッセージ' }) as HTMLTextAreaElement
    await user.type(box, '@jir')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(box.value).toBe('@jiro '))
    fireEvent.keyDown(box, { key: 'Enter', repeat: true })
    await settle()
    expect(w.posts()).toHaveLength(0)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.posts()).toHaveLength(1))
  })
})
