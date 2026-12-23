import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readMessageDraft } from './lib/messageDrafts.ts'
import { resetEditSaves } from './messages/editSaves.ts'
import { amk, file, FakeXHR, makeAttachWorld, selectFiles, waitUploads } from './test/attachWorld.tsx'
import { ch, changedNotice, connect, push, server500, settle, startEdit, T, type User } from './test/editWorld.tsx'
import { browserPush, currentLocation, renderApp } from './test/helpers.tsx'
import { goTo, mainRow, makeJumpWorld, openAt, queryMainRow, setupJumpSuite, trange as jtrange, waitMainRow } from './test/jumpWorld.tsx'
import { installViewport } from './test/mobileWorld.tsx'
import { makeWorld as makeMentionWorld, mk as mentionMk, me as mentionMe, openConversation } from './test/mentionWorld.tsx'
import { installReactions, R, withR } from './test/reactionWorld.tsx'
import { gate, jiroUser, mainItems, mainRowWith, makeThreadWorld, readonlyBoxWith, rep, threadColumn, trange, type ThreadWorld, type TMsg } from './test/threadWorld.tsx'

// 絵文字の表（docs/matrix-emoji.md の 2.5「編集の欄」と、4 節の S5〜S7、Q-542 の①の編集の欄の分）。
// 期待する結果は、文書（matrix-emoji.md・features.md の F-13・F-17、screen-design.md の S-05）から決めている。製品のコードは見ていない。
// テストの名前は「2.5 行 × 列」。編集するのはメッセージ 2（本文2）。E6 だけは、途中の 10 番を編集して行を一覧から外す。
//
//   E1 編集中・窓なし／E2 編集中・窓あり／E3 保存の返事待ち／E4 知らせが出ている／E5 @channel の確かめ／E6 行が一覧にない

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

const EDIT_URL = (id: number) => `POST /api/workspaces/3/conversations/7/messages/${id}/edit`
const EDITS = /^POST \/api\/workspaces\/3\/conversations\/7\/messages\/\d+\/edit/
const GROUP = '全員への通知の確かめ'
const SAVING = '保存しています…'
const MINE = '本文2直し'

const queryPicker = () => screen.queryByRole('dialog', { name: '絵文字を選ぶ' })
const queryConfirm = () => screen.queryByRole('group', { name: GROUP })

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

async function pick(user: User, glyph: string) {
  await user.click(glyphButton(await findPicker(), glyph))
}

function recent(): string[] {
  const raw = localStorage.getItem('raisechat:recent-emojis:1')
  return raw === null ? [] : (JSON.parse(raw) as { v: string[] }).v
}

const isInert = (el: HTMLElement) => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
const editBox = (row: HTMLElement) => within(row).queryByRole('textbox', { name: 'メッセージを編集' }) as HTMLTextAreaElement | null
const boxOf = (row: HTMLElement) => within(row).getByRole('textbox', { name: 'メッセージを編集' }) as HTMLTextAreaElement
const emoji = (row: HTMLElement) => within(row).getByRole('button', { name: '絵文字を入れる' })
const button = (row: HTMLElement, name: string) => within(row).getByRole('button', { name })
const draft = () => readMessageDraft(1, 7)
const frameRegion = () => screen.getByRole('region', { name: '会話のメッセージ' })

function select(box: HTMLTextAreaElement, from: number, to: number) {
  act(() => {
    box.setSelectionRange(from, to)
    fireEvent.select(box)
  })
}

const bigChannels = () => [{ ...ch(7, 'general', { general: true }), member_count: 6 }, ch(8, 'random')]

async function open(opts: { messages?: TMsg[]; path?: string; big?: boolean; channels?: ReturnType<typeof ch>[] } = {}) {
  const w = makeThreadWorld({ messages: opts.messages ?? trange(1, 3), channels: opts.channels ?? (opts.big === true ? bigChannels() : undefined) })
  installReactions(w)
  renderApp(opts.path ?? '/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return w
}

type Scene = { user: ReturnType<typeof userEvent.setup>; w: ThreadWorld; row: HTMLElement; box: HTMLTextAreaElement }

// E1：編集中・窓なし。
async function e1(opts: Parameters<typeof open>[0] = {}): Promise<Scene> {
  const user = userEvent.setup()
  const w = await open(opts)
  await connect()
  const row = mainRowWith('本文2')
  const box = (await startEdit(user, row)) as HTMLTextAreaElement
  return { user, w, row, box }
}

// E2：窓あり。
async function e2(opts: Parameters<typeof open>[0] = {}) {
  const s = await e1(opts)
  await s.user.click(emoji(s.row))
  await findPicker()
  return s
}

// E3：保存の返事待ち。release で返事を通す。
async function e3(opts: Parameters<typeof open>[0] = {}) {
  const s = await e1(opts)
  const g = gate()
  s.w.on(EDIT_URL(2), g.handler)
  fireEvent.change(s.box, { target: { value: MINE } })
  await s.user.click(button(s.row, '保存'))
  await waitFor(() => expect(within(s.row).getByRole('button', { name: SAVING })).toBeInTheDocument())
  return { ...s, release: () => g.open() }
}

type Notice = 'conflict' | 'failed' | 'busy'
const NOTICES: Notice[] = ['conflict', 'failed', 'busy']
const NOTICE_TEXT: Record<Notice, string | RegExp> = { conflict: T.CONFLICT, failed: T.SAVE_FAILED, busy: /^編集中の文があります。/ }

// E4：知らせが出ている。
async function e4(kind: Notice = 'failed', opts: Parameters<typeof open>[0] = {}) {
  const s = await e1(opts)
  fireEvent.change(s.box, { target: { value: MINE } })
  if (kind === 'conflict') {
    s.w.editExt(2, '先に直された文')
    await s.user.click(button(s.row, '保存'))
  } else if (kind === 'failed') {
    let first = true
    s.w.on(EDIT_URL(2), () => {
      if (!first) {
        return undefined as unknown as Response
      }
      first = false
      return server500(undefined) as Response
    })
    await s.user.click(button(s.row, '保存'))
  } else {
    const other = mainRowWith('本文1')
    await s.user.hover(other)
    await s.user.click(within(other).getByRole('button', { name: '編集' }))
  }
  await within(s.row).findByText(NOTICE_TEXT[kind])
  return s
}

// E5：@channel の確かめ。
async function e5(opts: Parameters<typeof open>[0] = {}) {
  const s = await e1({ ...opts, big: true })
  fireEvent.change(s.box, { target: { value: '本文2 @channel' } })
  await s.user.click(button(s.row, '保存'))
  await screen.findByRole('group', { name: GROUP })
  return s
}

// ======================================================================
// 「—」のマス
// ======================================================================

const DASH: { cell: string; reason: string }[] = [
  { cell: '絵文字のボタンを押す × E6', reason: 'ボタンがない（下で試す）' },
  { cell: '絵文字を選ぶ × E1', reason: '窓がない' },
  { cell: '絵文字を選ぶ × E3', reason: '保存が始まると窓が閉じる（下で試す）' },
  { cell: '絵文字を選ぶ × E6', reason: '欄も窓もない' },
  { cell: '保存する × E6', reason: '欄も「保存」もない（下で試す）' },
  { cell: '保存の返事 × E1', reason: '返事は E3 か E6 でだけ受ける' },
  { cell: '保存の返事 × E2', reason: '保存が始まると窓が閉じるので、窓あり＋返事待ちはない（下の「保存する × E2」で試す）' },
  { cell: '保存の返事 × E4', reason: '知らせは返事のあとに出る' },
  { cell: '保存の返事 × E5', reason: '確かめの間は、まだ送っていない' },
  { cell: 'Esc × E6', reason: '欄がない' },
  { cell: '確かめの「やめる」 × E1', reason: '確かめがない' },
  { cell: '確かめの「やめる」 × E2', reason: '確かめがない' },
  { cell: '確かめの「やめる」 × E3', reason: '確かめがない' },
  { cell: '確かめの「やめる」 × E4', reason: '確かめがない' },
  { cell: '確かめの「やめる」 × E6', reason: '確かめがない' },
  { cell: '行が一覧から外れる × E6', reason: 'もう外れている' },
  { cell: '行が一覧に戻る × E1', reason: '外れていない' },
  { cell: '行が一覧に戻る × E2', reason: '外れていない' },
  { cell: '行が一覧に戻る × E3', reason: '外れていない' },
  { cell: '行が一覧に戻る × E4', reason: '外れていない' },
  { cell: '行が一覧に戻る × E5', reason: '外れていない' },
  { cell: '変換中にボタンを押す × E3', reason: '返事待ちの間は書き換えられず、ボタンも押せない' },
  { cell: '変換中にボタンを押す × E6', reason: 'ボタンがない' },
]

describe('2.5 「—」のマス', () => {
  it('「—」は 23 マスで、全部に理由がある', () => {
    expect(DASH).toHaveLength(23)
    expect(DASH.every((d) => d.reason !== '')).toBe(true)
  })

  it('2.5 変換中にボタンを押す × E3（—）：変換中に「保存」だけを押すと保存が始まり、絵文字のボタンは何もしない', async () => {
    const s = await e1()
    s.w.on(EDIT_URL(2), gate().handler)
    fireEvent.compositionStart(s.box)
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.click(button(s.row, '保存'))
    fireEvent.compositionEnd(s.box)
    await within(s.row).findByRole('button', { name: SAVING })
    await s.user.click(emoji(s.row))
    await settle()
    expect(queryPicker()).toBeNull()
  })

  it('2.5 絵文字を選ぶ × E3（—）：窓を開いたまま別の指で「保存」を押すと、窓が閉じてから保存される', async () => {
    const s = await e2()
    const g = gate()
    s.w.on(EDIT_URL(2), g.handler)
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.pointer({ keys: '[TouchA]', target: button(s.row, '保存') })
    await within(s.row).findByRole('button', { name: SAVING })
    expect(queryPicker()).toBeNull()
  })
})

// ======================================================================
// 絵文字のボタンを押す
// ======================================================================

describe('2.5 絵文字のボタンを押す', () => {
  it('2.5 絵文字のボタンを押す × E1：窓が開く。@ の候補は閉じる', async () => {
    const s = await e1()
    await s.user.type(s.box, ' @')
    await screen.findByRole('listbox')
    await s.user.click(emoji(s.row))
    await findPicker()
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('2.5 絵文字のボタンを押す × E2：閉じる。フォーカスはそのボタン', async () => {
    const s = await e2()
    await s.user.click(emoji(s.row))
    await waitFor(() => expect(queryPicker()).toBeNull())
    await settle()
    expect(emoji(s.row)).toHaveFocus()
  })

  it('2.5 絵文字のボタンを押す × E3：押せない見た目。何もしない', async () => {
    const s = await e3()
    expect(isInert(emoji(s.row))).toBe(true)
    await s.user.click(emoji(s.row))
    await settle()
    expect(queryPicker()).toBeNull()
    s.release()
    await settle()
  })

  it.each(NOTICES)('2.5 絵文字のボタンを押す × E4（%s）：窓が開き、知らせは残る', async (kind) => {
    const s = await e4(kind)
    await s.user.click(emoji(s.row))
    await findPicker()
    expect(within(s.row).getByText(NOTICE_TEXT[kind])).toBeInTheDocument()
  })

  it('2.5 絵文字のボタンを押す × E5：確かめは出たまま窓が開き、入れて @channel がなくなると確かめが閉じる', async () => {
    const s = await e5()
    select(s.box, '本文2 '.length, '本文2 @channel'.length)
    await s.user.click(emoji(s.row))
    await findPicker()
    expect(queryConfirm()).not.toBeNull()
    await pick(s.user, '😀')
    expect(s.box).toHaveValue('本文2 😀')
    await waitFor(() => expect(queryConfirm()).toBeNull())
    expect(s.w.count(EDITS)).toBe(0)
  })

  it('2.5 絵文字のボタンを押す × E6（—）：行が一覧にないときは、編集の欄のボタンがない', async () => {
    const user = userEvent.setup()
    const s = await toE6(user)
    expect(screen.queryAllByRole('button', { name: '絵文字を入れる' }).filter((b) => b.closest('li') !== null)).toHaveLength(0)
    expect(s.w.base.count(EDITS)).toBe(0)
  })
})

// ======================================================================
// 絵文字を選ぶ
// ======================================================================

describe('2.5 絵文字を選ぶ', () => {
  it('2.5 絵文字を選ぶ × E2：選んでいた文と置き換わり、覚え、カーソルは後ろ', async () => {
    const s = await e1()
    select(s.box, 0, 2)
    await s.user.click(emoji(s.row))
    await pick(s.user, '😀')
    expect(s.box).toHaveValue('😀2')
    await waitFor(() => expect(s.box).toHaveFocus())
    expect(s.box.selectionStart).toBe('😀'.length)
    expect(s.box.selectionEnd).toBe('😀'.length)
    expect(draft().edit?.body).toBe('😀2')
    expect(queryPicker()).toBeNull()
    expect(recent()).toEqual(['😀'])
  })

  it.each(NOTICES)('2.5 絵文字を選ぶ × E4（%s）：入る。直された知らせだけが残り、ほかは消える', async (kind) => {
    const s = await e4(kind)
    await s.user.click(emoji(s.row))
    await pick(s.user, '😀')
    expect(s.box.value).toContain('😀')
    if (kind !== 'conflict') {
      expect(within(s.row).queryByText(NOTICE_TEXT[kind])).toBeNull()
    } else {
      expect(within(s.row).getByText(T.CONFLICT)).toBeInTheDocument()
    }
  })

  it('2.5 絵文字を選ぶ × E5（@channel が残る）：入り、確かめは出たまま。フォーカスは編集の欄', async () => {
    const s = await e5()
    await s.user.click(emoji(s.row))
    await pick(s.user, '😀')
    expect(s.box.value).toContain('😀')
    expect(s.box.value).toContain('@channel')
    expect(recent()).toEqual(['😀'])
    expect(queryConfirm()).not.toBeNull()
    await waitFor(() => expect(s.box).toHaveFocus())
    // 「送る」で、入れた絵文字ごと保存される。
    await s.user.click(within(queryConfirm() as HTMLElement).getByRole('button', { name: '送る' }))
    await waitFor(() => expect(s.w.count(EDITS)).toBe(1))
    await waitFor(() => expect(s.w.find(2)?.body).toContain('😀'))
  })
})

// ======================================================================
// 保存する
// ======================================================================

describe('2.5 保存する', () => {
  it('2.5 保存する × E1（ふつう）：E3 へ', async () => {
    const s = await e3()
    expect(s.w.count(EDITS)).toBe(1)
    s.release()
    await settle()
  })

  it('2.5 保存する × E1（@channel を足した 6 人以上）：E5 へ', async () => {
    const s = await e5()
    expect(s.w.count(EDITS)).toBe(0)
  })

  it('2.5 保存する × E1（空）：何もしない', async () => {
    const s = await e1()
    await s.user.clear(s.box)
    await s.user.click(button(s.row, '保存'))
    await settle()
    expect(s.w.count(EDITS)).toBe(0)
    expect(editBox(s.row)).not.toBeNull()
  })

  it('2.5 保存する × E1（アップロード中）：何もしない', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: [amk(1, [], { body: '元の文' })] })
    renderApp('/w/3/c/7')
    const row = await waitFor(() => mainRowWith('元の文'))
    await startEdit(user, row)
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    await user.click(button(row, '保存'))
    await settle()
    expect(aw.w.count(EDITS)).toBe(0)
    expect(editBox(row)).not.toBeNull()
    FakeXHR.instances = []
  })

  it('2.5 保存する × E1（壊れた文字）：理由を出して E4 へ。送らない', async () => {
    const s = await e1()
    fireEvent.change(s.box, { target: { value: 'こわれた\ud800' } })
    await s.user.click(button(s.row, '保存'))
    expect(await within(s.row).findByRole('alert')).not.toBeEmptyDOMElement()
    expect(s.w.count(EDITS)).toBe(0)
  })

  it('2.5 保存する × E2：窓が閉じてから、左と同じ（E3 へ）', async () => {
    const s = await e2()
    s.w.on(EDIT_URL(2), gate().handler)
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.click(button(s.row, '保存'))
    await within(s.row).findByRole('button', { name: SAVING })
    expect(queryPicker()).toBeNull()
    expect(s.w.count(EDITS)).toBe(1)
  })

  it('2.5 保存する × E3：何もしない', async () => {
    const s = await e3()
    await s.user.click(button(s.row, SAVING))
    fireEvent.keyDown(s.box, { key: 'Enter' })
    await settle()
    expect(s.w.count(EDITS)).toBe(1)
    s.release()
    await settle()
  })

  it('2.5 保存する × E4：E1 と同じ（もう一度送る）', async () => {
    const s = await e4('failed')
    await s.user.click(button(s.row, '保存'))
    await waitFor(() => expect(s.w.count(EDITS)).toBe(2))
    await waitFor(() => expect(editBox(s.row)).toBeNull())
  })

  it('2.5 保存する × E5：「送る」で E3 へ', async () => {
    const s = await e5()
    s.w.on(EDIT_URL(2), gate().handler)
    await s.user.click(within(queryConfirm() as HTMLElement).getByRole('button', { name: '送る' }))
    await within(s.row).findByRole('button', { name: SAVING })
    expect(s.w.count(EDITS)).toBe(1)
  })
})

// ======================================================================
// 保存の返事（E3・E6）
// ======================================================================

const RESULTS = ['成功', '消されていた', '直されていた', '失敗'] as const

describe('2.5 保存の返事 × E3', () => {
  it.each(RESULTS)('2.5 保存の返事 × E3（%s）：F-13 のとおり。窓は開き直さない', async (kind) => {
    const s = await e2()
    const g = gate()
    s.w.on(EDIT_URL(2), async () => {
      await g.handler(undefined)
      return kind === '失敗' ? (server500(undefined) as Response) : (undefined as unknown as Response)
    })
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.click(button(s.row, '保存'))
    await within(s.row).findByRole('button', { name: SAVING })
    if (kind === '消されていた') {
      s.w.deleteExt(2)
    } else if (kind === '直されていた') {
      s.w.editExt(2, '先に直された文')
    }
    g.open()
    if (kind === '成功') {
      await waitFor(() => expect(editBox(s.row)).toBeNull())
      expect(s.row).toHaveTextContent(MINE)
    } else if (kind === '消されていた') {
      await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
      expect(screen.getByText(T.DELETED_NOTICE)).toBeInTheDocument()
    } else {
      await within(s.row).findByText(kind === '失敗' ? T.SAVE_FAILED : T.CONFLICT)
      expect(boxOf(s.row)).toHaveValue(MINE)
    }
    await settle()
    expect(queryPicker()).toBeNull()
  })
})

// ======================================================================
// E6（行が一覧にない）の状態を作る道具
// ======================================================================

const GET10 = 'GET /api/workspaces/3/conversations/7/messages/10'
type Before = 'E1' | 'E2' | 'E3' | 'E4' | 'E5'

// 10 番を編集（before の状態）→「最新のメッセージへ」で行が外れる。探す呼び出しは lookup で決める。
// 「最新のメッセージへ」は fireEvent.click（ポインターを押さないので、「外を押した」で窓が閉じる道を通らない）。
async function toE6(user: User, before: Before = 'E1', lookup: 'fail' | 'hang' = 'fail', saveFails = false) {
  const w = makeJumpWorld({ messages: jtrange(1, 80), channels: before === 'E5' ? bigChannels() : undefined })
  await openAt('/w/3/c/7?at=10')
  await waitMainRow(10)
  await connect()
  await settle()
  const row = mainRow(10)
  const box = (await startEdit(user, row)) as HTMLTextAreaElement
  const g = gate()
  const text = before === 'E5' ? '本文10 @channel' : '十番の直し'
  fireEvent.change(box, { target: { value: text } })
  if (before === 'E2') {
    await user.click(emoji(row))
    await findPicker()
  } else if (before === 'E3') {
    w.base.on(EDIT_URL(10), async () => {
      await g.handler(undefined)
      return saveFails ? (server500(undefined) as Response) : (undefined as unknown as Response)
    })
    await user.click(button(row, '保存'))
    await within(row).findByRole('button', { name: SAVING })
  } else if (before === 'E4') {
    w.base.on(EDIT_URL(10), server500)
    await user.click(button(row, '保存'))
    await within(row).findByText(T.SAVE_FAILED)
  } else if (before === 'E5') {
    await user.click(button(row, '保存'))
    await screen.findByRole('group', { name: GROUP })
  }
  w.base.on(GET10, lookup === 'fail' ? server500 : () => new Promise<Response>(() => {}))
  fireEvent.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
  await waitFor(() => expect(queryMainRow(10)).toBeNull())
  await settle()
  return { w, text, release: () => g.open() }
}

// 外れた行を、一覧に戻す。
async function comeBack(w: ReturnType<typeof makeJumpWorld>) {
  w.base.on(GET10, () => undefined as unknown as Response)
  await goTo('/w/3/c/7?at=10')
  await waitMainRow(10)
  await settle()
}

describe('2.5 E6（行が一覧にない）', () => {
  setupJumpSuite()

  it.each(RESULTS)('2.5 保存の返事 × E6（%s）：返事を受けて覚えを直し、行が戻ったらその結果で出る', async (kind) => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E3', 'fail', kind === '失敗')
    if (kind === '消されていた') {
      s.w.base.deleteExt(10)
    } else if (kind === '直されていた') {
      s.w.base.editExt(10, '先に直された文')
    }
    s.release()
    await waitFor(() => {
      if (kind === '成功') {
        expect(draft().edit ?? null).toBeNull()
      } else if (kind === '消されていた') {
        expect(draft().lostEdits?.map((l) => l.body)).toEqual([s.text])
      } else if (kind === '直されていた') {
        expect(draft().edit?.conflict).toBe('先に直された文')
      } else {
        expect(draft().edit?.error).toBeDefined()
      }
    })
    if (kind !== '消されていた') {
      await comeBack(s.w)
      if (kind === '成功') {
        expect(mainRow(10)).toHaveTextContent(s.text)
        expect(editBox(mainRow(10))).toBeNull()
      } else {
        expect(within(mainRow(10)).getByText(kind === '直されていた' ? T.CONFLICT : T.SAVE_FAILED)).toBeInTheDocument()
        expect(boxOf(mainRow(10))).toHaveValue(s.text)
      }
    }
    expect(queryPicker()).toBeNull()
  })

  it('2.5 「キャンセル」のボタン × E6：知らせの枠の「編集をやめる」で、編集をやめて会話の名前へ。足しかけの添付も捨てる', async () => {
    const user = userEvent.setup()
    const aw = makeAttachWorld({ messages: Array.from({ length: 60 }, (_, k) => amk(k + 1, [], {})) })
    await openAt('/w/3/c/7')
    const row = await waitMainRow(12)
    await startEdit(user, row)
    selectFiles([file('new.png', 'image/png')], row)
    await waitUploads(1)
    const added = aw.finish(aw.xhrs()[0] as FakeXHR)
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    for (let k = 61; k <= 80; k++) {
      aw.w.msgs.push(amk(k, [], {}))
    }
    aw.w.on('GET /api/workspaces/3/conversations/7/messages/12', server500)
    await goTo('/w/3/c/7')
    await user.click(await screen.findByRole('button', { name: '編集をやめる' }))
    await waitFor(() => expect(aw.deletes).toEqual([added.id]))
    expect(draft().edit ?? null).toBeNull()
    expect(screen.queryByRole('button', { name: '編集をやめる' })).toBeNull()
    await waitFor(() => expect(document.activeElement).toHaveTextContent('# general'))
    FakeXHR.instances = []
  })

  it('2.5 「キャンセル」のボタン × E6（探している間）：やめる所はまだない。読めないと分かったら「編集をやめる」が出る', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1', 'hang')
    expect(screen.queryByRole('button', { name: '編集をやめる' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'キャンセル' })).toBeNull()
    expect(draft().edit?.body).toBe(s.text)
  })

  it('2.5 ほかの画面で直された × E6（探している間）：文は残り、行が戻って保存すると知らせる', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1', 'hang')
    s.w.base.editExt(10, '先に直された文')
    push(changedNotice(s.w.base.lastChange))
    await settle()
    expect(draft().edit?.body).toBe(s.text)
    await comeBack(s.w)
    await user.click(button(mainRow(10), '保存'))
    expect(await within(mainRow(10)).findByText(T.CONFLICT)).toBeInTheDocument()
  })

  it.each(['成功', '失敗'] as const)('2.5 保存の返事 × E6（探している間・%s）：返事を受けて覚えを直す', async (kind) => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E3', 'hang', kind === '失敗')
    s.release()
    await waitFor(() => (kind === '成功' ? expect(draft().edit ?? null).toBeNull() : expect(draft().edit?.error).toBeDefined()))
    expect(queryPicker()).toBeNull()
  })

  it.each(['E1', 'E2', 'E4', 'E5'] as const)('2.5 行が一覧に戻る × E6（探している間・外れる前 %s）：文が残り、窓は開かない', async (before) => {
    const user = userEvent.setup()
    const s = await toE6(user, before, 'hang')
    await comeBack(s.w)
    expect(boxOf(mainRow(10))).toHaveValue(s.text)
    expect(queryPicker()).toBeNull()
    expect(queryConfirm()).toBeNull()
  })

  it('2.5 ほかのメッセージの「編集」を押す × E6（探している間）：会話の上の知らせへ（読み込んでいます）', async () => {
    const user = userEvent.setup()
    await toE6(user, 'E1', 'hang')
    const other = mainRow(79)
    await user.hover(other)
    await user.click(within(other).getByRole('button', { name: '編集' }))
    const notice = await screen.findByText(/^編集中の文があります。そのメッセージを読み込んでいます。/)
    expect(editBox(other)).toBeNull()
    await waitFor(() => expect(notice).toHaveFocus())
  })

  it('2.5 別の会話へ移る・戻る × E6（探している間）：文は残る', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1', 'hang')
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    await goTo('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })
    await settle()
    expect(draft().edit?.body).toBe(s.text)
    expect(queryPicker()).toBeNull()
  })

  it.each(['fail', 'hang'] as const)('2.5 読み込み直す × E6（%s）：文は残る。行を読めたら E1、読めなければ E6 のまま', async (lookup) => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1', lookup)
    cleanup()
    resetEditSaves()
    await openAt('/w/3/c/7')
    await settle()
    expect(draft().edit?.body).toBe(s.text)
    expect(queryMainRow(10)).toBeNull()
    await comeBack(s.w)
    expect(boxOf(mainRow(10))).toHaveValue(s.text)
    expect(queryPicker()).toBeNull()
  })

  it('2.5 開いた列が隠れる × E6：文は残り、広げると知らせの枠もまた出る', async () => {
    const user = userEvent.setup()
    const vp = installViewport(false)
    const s = await toE6(user, 'E1')
    await goTo('/w/3/c/7?thread=79')
    await screen.findByRole('heading', { name: 'スレッド' })
    await settle()
    await vp.setNarrow(true)
    expect(screen.queryByRole('button', { name: '編集をやめる' })).toBeNull()
    expect(draft().edit?.body).toBe(s.text)
    await vp.setNarrow(false)
    expect(await screen.findByRole('button', { name: '編集をやめる' })).toBeInTheDocument()
    expect(queryPicker()).toBeNull()
  })

  it('2.5 ほかの画面で消された × E6：今の決まりのまま（文は知らせの枠へ）', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1', 'hang')
    s.w.base.deleteExt(10)
    push(changedNotice(s.w.base.lastChange))
    await waitFor(() => expect(readonlyBoxWith(s.text)).toBeDefined())
    expect(draft().edit ?? null).toBeNull()
  })

  it('2.5 ほかの画面で直された × E6：同左（文は残り、行が戻ったら欄が出て、保存で知らせる）', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1')
    s.w.base.editExt(10, '先に直された文')
    push(changedNotice(s.w.base.lastChange))
    await settle()
    expect(draft().edit?.body).toBe(s.text)
    await comeBack(s.w)
    expect(boxOf(mainRow(10))).toHaveValue(s.text)
    await user.click(button(mainRow(10), '保存'))
    expect(await within(mainRow(10)).findByText(T.CONFLICT)).toBeInTheDocument()
  })

  it.each(['E1', 'E2', 'E3', 'E4', 'E5'] as const)('2.5 行が一覧に戻る × E6（外れる前 %s）：元の状態に戻る。窓は開かない', async (before) => {
    const user = userEvent.setup()
    const s = await toE6(user, before)
    await comeBack(s.w)
    const row = mainRow(10)
    expect(boxOf(row)).toHaveValue(s.text)
    expect(queryPicker()).toBeNull()
    if (before === 'E3') {
      expect(within(row).getByRole('button', { name: SAVING })).toBeInTheDocument()
      s.release()
      await settle()
    } else {
      expect(button(row, '保存')).toBeInTheDocument()
      expect(queryConfirm()).toBeNull()
    }
    if (before === 'E4') {
      expect(within(row).getByText(T.SAVE_FAILED)).toBeInTheDocument()
    }
  })

  it('2.5 ほかのメッセージの「編集」を押す × E6：会話の上の知らせへ', async () => {
    const user = userEvent.setup()
    await toE6(user, 'E1')
    const other = mainRow(79)
    await user.hover(other)
    await user.click(within(other).getByRole('button', { name: '編集' }))
    const notice = await screen.findByText(/^編集中の文があります。/)
    expect(editBox(other)).toBeNull()
    await waitFor(() => expect(notice.closest('[tabindex]')?.contains(document.activeElement)).toBe(true))
  })

  it('2.5 別の会話へ移る・戻る × E6：文は残る', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E1')
    await goTo('/w/3/c/8')
    await screen.findByRole('heading', { name: '# random' })
    expect(draft().edit?.body).toBe(s.text)
    await goTo('/w/3/c/7')
    await screen.findByRole('heading', { name: '# general' })
    await settle()
    expect(draft().edit?.body).toBe(s.text)
  })

  it.each(['E1', 'E2', 'E3', 'E4', 'E5'] as const)('2.5 行が一覧から外れる × %s：E6 へ', async (before) => {
    const user = userEvent.setup()
    const s = await toE6(user, before, 'hang')
    expect(draft().edit?.body).toBe(s.text)
    expect(queryPicker()).toBeNull()
    expect(queryConfirm()).toBeNull()
    if (before === 'E2') {
      // 窓が閉じ、枠 → 入力欄 → 会話の名前へ（枠がある）。
      await waitFor(() => expect(document.activeElement).toBe(frameRegion()))
    }
    if (before === 'E3') {
      // 返事は受ける。
      s.release()
      await waitFor(() => expect(draft().edit ?? null).toBeNull())
    }
  })
})

// ======================================================================
// キャンセル・Esc・確かめの「やめる」
// ======================================================================

async function expectQuit(s: Scene) {
  await waitFor(() => expect(editBox(s.row)).toBeNull())
  expect(draft().edit ?? null).toBeNull()
  expect(s.w.count(EDITS)).toBeLessThanOrEqual(1)
}

describe('2.5 「キャンセル」のボタン', () => {
  it('2.5 「キャンセル」 × E1：編集をやめ、「編集」へ', async () => {
    const s = await e1()
    await s.user.click(button(s.row, 'キャンセル'))
    await expectQuit(s)
    expect(button(s.row, '編集')).toHaveFocus()
  })

  it('2.5 「キャンセル」 × E2：窓が閉じ、編集もやめて「編集」へ', async () => {
    const s = await e2()
    await s.user.click(button(s.row, 'キャンセル'))
    await expectQuit(s)
    expect(queryPicker()).toBeNull()
    await waitFor(() => expect(button(s.row, '編集')).toHaveFocus())
  })

  it('2.5 「キャンセル」 × E3：何もしない', async () => {
    const s = await e3()
    expect(isInert(button(s.row, 'キャンセル'))).toBe(true)
    await s.user.click(button(s.row, 'キャンセル'))
    await settle()
    expect(boxOf(s.row)).toHaveValue(MINE)
    s.release()
    await settle()
  })

  it.each(NOTICES)('2.5 「キャンセル」 × E4（%s）：編集をやめる', async (kind) => {
    const s = await e4(kind)
    await s.user.click(button(s.row, 'キャンセル'))
    await expectQuit(s)
  })

  it('2.5 「キャンセル」 × E5：確かめも閉じ、編集をやめる', async () => {
    const s = await e5()
    await s.user.click(button(s.row, 'キャンセル'))
    await expectQuit(s)
    expect(queryConfirm()).toBeNull()
  })
})

describe('2.5 Esc', () => {
  it('2.5 Esc × E1：欄の中なら編集をやめる', async () => {
    const s = await e1()
    act(() => s.box.focus())
    await s.user.keyboard('{Escape}')
    await expectQuit(s)
  })

  it('2.5 Esc × E2：窓だけ閉じ、編集の欄へ', async () => {
    const s = await e2()
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(s.box).toHaveFocus())
    expect(editBox(s.row)).not.toBeNull()
  })

  it('2.5 Esc × E3：何もしない', async () => {
    const s = await e3()
    act(() => s.box.focus())
    await s.user.keyboard('{Escape}')
    await settle()
    expect(boxOf(s.row)).toHaveValue(MINE)
    expect(draft().edit?.body).toBe(MINE)
    s.release()
    await settle()
  })

  it.each(NOTICES)('2.5 Esc × E4（%s）：欄の中なら編集をやめる', async (kind) => {
    const s = await e4(kind)
    act(() => s.box.focus())
    await s.user.keyboard('{Escape}')
    await expectQuit(s)
  })

  it('2.5 Esc × E5（確かめの中）：確かめだけ閉じる', async () => {
    const s = await e5()
    act(() => within(queryConfirm() as HTMLElement).getByRole('button', { name: 'やめる' }).focus())
    await s.user.keyboard('{Escape}')
    await waitFor(() => expect(queryConfirm()).toBeNull())
    expect(editBox(s.row)).not.toBeNull()
  })

  it('2.5 Esc × E5（欄の中）：編集をやめる', async () => {
    const s = await e5()
    act(() => s.box.focus())
    await s.user.keyboard('{Escape}')
    await expectQuit(s)
    expect(queryConfirm()).toBeNull()
  })
})

describe('2.5 確かめの「やめる」', () => {
  it('2.5 確かめの「やめる」 × E5：確かめだけ閉じ、編集の欄へ', async () => {
    const s = await e5()
    await s.user.click(within(queryConfirm() as HTMLElement).getByRole('button', { name: 'やめる' }))
    expect(queryConfirm()).toBeNull()
    await waitFor(() => expect(s.box).toHaveFocus())
    expect(s.box).toHaveValue('本文2 @channel')
  })
})

// ======================================================================
// ほかの画面で消された・直された
// ======================================================================

async function deleted(s: Scene, id = 2) {
  s.w.deleteExt(id)
  push(changedNotice(s.w.lastChange))
}

describe('2.5 ほかの画面で消された・スレッドの親が消えた', () => {
  it('2.5 ほかの画面で消された × E1：文は知らせの枠へ', async () => {
    const s = await e1()
    fireEvent.change(s.box, { target: { value: MINE } })
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    expect(screen.getByText(T.DELETED_NOTICE)).toBeInTheDocument()
  })

  it('2.5 ほかの画面で消された × E2：窓も閉じ、文は知らせの枠へ。フォーカスもその枠へ', async () => {
    const s = await e2()
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith('本文2')).toBeDefined())
    expect(queryPicker()).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText(T.DELETED_NOTICE)))
  })

  it('2.5 スレッドの親が消えた × E2（返信を編集中）：窓も閉じ、文は知らせの枠へ', async () => {
    const user = userEvent.setup()
    const w = await open({ messages: [...trange(1, 3), rep(1001, 2, { user: { id: 1, display_name: '山田 太郎' } })], path: '/w/3/c/7?thread=2' })
    await connect()
    await screen.findByRole('heading', { name: 'スレッド' })
    const row = await waitFor(() => {
      const li = within(threadColumn()).getByText('返信1001').closest('li')
      if (li === null) {
        throw new Error('返信の行がない')
      }
      return li
    })
    await startEdit(user, row)
    await user.click(emoji(row))
    await findPicker()
    w.deleteExt(1001)
    w.deleteExt(2)
    push(changedNotice(w.lastChange))
    await waitFor(() => expect(readonlyBoxWith('返信1001')).toBeDefined())
    expect(queryPicker()).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
  })

  it('2.5 ほかの画面で消された × E3：すぐ文が知らせの枠へ。あとから届いた返事は覚えに触らない', async () => {
    const s = await e3()
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    const before = JSON.stringify(draft())
    s.release()
    await settle()
    expect(JSON.stringify(draft())).toBe(before)
  })

  it.each(NOTICES)('2.5 ほかの画面で消された × E4（%s）：文は知らせの枠へ', async (kind) => {
    const s = await e4(kind)
    const text = s.box.value
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith(text)).toBeDefined())
  })

  it('2.5 ほかの画面で消された × E5：確かめも消える', async () => {
    const s = await e5()
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith('本文2 @channel')).toBeDefined())
    expect(queryConfirm()).toBeNull()
  })
})

async function editedElsewhere(s: Scene) {
  s.w.editExt(2, '先に直された文')
  push(changedNotice(s.w.lastChange))
  await settle()
}

describe('2.5 ほかの画面で直された', () => {
  it('2.5 ほかの画面で直された × E1：変わらない（保存のときに知らせる）', async () => {
    const s = await e1()
    await editedElsewhere(s)
    expect(boxOf(s.row)).toHaveValue('本文2')
    expect(within(s.row).queryByText(T.CONFLICT)).toBeNull()
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.click(button(s.row, '保存'))
    expect(await within(s.row).findByText(T.CONFLICT)).toBeInTheDocument()
  })

  it('2.5 ほかの画面で直された × E2：同左。窓も残る', async () => {
    const s = await e2()
    await editedElsewhere(s)
    expect(queryPicker()).not.toBeNull()
    expect(boxOf(s.row)).toHaveValue('本文2')
    expect(within(s.row).queryByText(T.CONFLICT)).toBeNull()
  })

  it('2.5 ほかの画面で直された × E3：返事に任せる', async () => {
    const s = await e3()
    await editedElsewhere(s)
    expect(within(s.row).getByRole('button', { name: SAVING })).toBeInTheDocument()
    s.release()
    expect(await within(s.row).findByText(T.CONFLICT)).toBeInTheDocument()
  })

  it.each(NOTICES)('2.5 ほかの画面で直された × E4（%s）：同左（欄と知らせは変わらない）', async (kind) => {
    const s = await e4(kind)
    const value = s.box.value
    await editedElsewhere(s)
    expect(boxOf(s.row)).toHaveValue(value)
    expect(within(s.row).getByText(NOTICE_TEXT[kind])).toBeInTheDocument()
  })

  it('2.5 ほかの画面で直された × E5：同左（確かめは残る）', async () => {
    const s = await e5()
    await editedElsewhere(s)
    expect(queryConfirm()).not.toBeNull()
    expect(boxOf(s.row)).toHaveValue('本文2 @channel')
  })
})

// ======================================================================
// ほかのメッセージの「編集」・別の会話
// ======================================================================

async function pressOtherEdit(s: Scene) {
  const other = mainRowWith('本文1')
  await s.user.hover(other)
  await s.user.click(within(other).getByRole('button', { name: '編集' }))
  return other
}

async function expectBusy(s: Scene, other: HTMLElement) {
  expect(await within(s.row).findByText(/^編集中の文があります。/)).toBeInTheDocument()
  expect(editBox(other)).toBeNull()
  await waitFor(() => expect(s.box).toHaveFocus())
}

describe('2.5 ほかのメッセージの「編集」を押す', () => {
  it('2.5 ほかの「編集」 × E1：知らせを出し、今の欄へ', async () => {
    const s = await e1()
    await expectBusy(s, await pressOtherEdit(s))
  })

  it('2.5 ほかの「編集」 × E2：窓が閉じてから同左', async () => {
    const s = await e2()
    const other = await pressOtherEdit(s)
    expect(queryPicker()).toBeNull()
    await expectBusy(s, other)
  })

  it('2.5 ほかの「編集」 × E3：同左', async () => {
    const s = await e3()
    await expectBusy(s, await pressOtherEdit(s))
    s.release()
    await settle()
  })

  it.each(NOTICES)('2.5 ほかの「編集」 × E4（%s）：同左', async (kind) => {
    const s = await e4(kind)
    await expectBusy(s, await pressOtherEdit(s))
  })

  it('2.5 ほかの「編集」 × E5：同左', async () => {
    const s = await e5()
    await expectBusy(s, await pressOtherEdit(s))
  })
})

async function awayAndBack() {
  await browserPush('/w/3/c/8')
  await screen.findByRole('heading', { name: '# random' })
  await browserPush('/w/3/c/7')
  await screen.findByRole('heading', { name: '# general' })
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  return waitFor(() => {
    const row = mainItems().find((li) => li.getAttribute('data-msg-id') === '2')
    if (row === undefined) {
      throw new Error('2 番の行がない')
    }
    return row
  })
}

describe('2.5 別の会話へ移る・戻る', () => {
  it('2.5 別の会話へ × E1：文は残り、戻ると E1', async () => {
    const s = await e1()
    fireEvent.change(s.box, { target: { value: MINE } })
    const row = await awayAndBack()
    expect(boxOf(row)).toHaveValue(MINE)
  })

  it('2.5 別の会話へ × E2：窓は閉じる。戻ると E1', async () => {
    await e2()
    const row = await awayAndBack()
    expect(queryPicker()).toBeNull()
    expect(boxOf(row)).toHaveValue('本文2')
  })

  it('2.5 別の会話へ × E3：今の決まりのまま（戻っても「保存しています…」）', async () => {
    const s = await e3()
    const row = await awayAndBack()
    expect(boxOf(row)).toHaveValue(MINE)
    expect(within(row).getByRole('button', { name: SAVING })).toBeInTheDocument()
    s.release()
    await settle()
  })

  it.each(NOTICES)('2.5 別の会話へ × E4（%s）：保存で出た知らせは戻っても出る。「編集中の文があります」は消える', async (kind) => {
    await e4(kind)
    const row = await awayAndBack()
    if (kind === 'busy') {
      expect(within(row).queryByText(NOTICE_TEXT[kind])).toBeNull()
    } else {
      expect(within(row).getByText(NOTICE_TEXT[kind])).toBeInTheDocument()
    }
    expect(boxOf(row)).toHaveValue(MINE)
  })

  it('2.5 別の会話へ × E5：確かめは閉じる', async () => {
    await e5()
    const row = await awayAndBack()
    expect(queryConfirm()).toBeNull()
    expect(boxOf(row)).toHaveValue('本文2 @channel')
  })
})

// 同じタブの読み込み直し（画面とページの中の覚えを消して、もう一度出す。タブの覚え＝sessionStorage は残る）。
async function reload() {
  cleanup()
  resetEditSaves()
  renderApp('/w/3/c/7')
  await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))
  await settle()
  expect(queryPicker()).toBeNull()
  expect(queryConfirm()).toBeNull()
  return mainItems().find((li) => li.getAttribute('data-msg-id') === '2') as HTMLElement
}

describe('2.5 読み込み直す（覚えてある編集が開き直る）', () => {
  it('2.5 読み込み直す × E1：同じ文で開き直り、絵文字は文の最後に入る', async () => {
    const s = await e1()
    fireEvent.change(s.box, { target: { value: MINE } })
    const row = await reload()
    expect(boxOf(row)).toHaveValue(MINE)
    // 本物のブラウザと同じ「カーソルは先頭」にする（jsdom は末尾にする）。
    act(() => boxOf(row).setSelectionRange(0, 0))
    await s.user.click(emoji(row))
    await pick(s.user, '😀')
    expect(boxOf(row)).toHaveValue(MINE + '😀')
  })

  it('2.5 読み込み直す × E2：窓は開き直さない。文は残る', async () => {
    const s = await e2()
    fireEvent.change(s.box, { target: { value: MINE } })
    expect(boxOf(await reload())).toHaveValue(MINE)
  })

  it('2.5 読み込み直す × E3：書いた文で開き、もう一度「保存」できる', async () => {
    const s = await e3()
    const row = await reload()
    expect(boxOf(row)).toHaveValue(MINE)
    expect(within(row).queryByRole('button', { name: SAVING })).toBeNull()
    s.w.on(EDIT_URL(2), () => undefined as unknown as Response)
    await s.user.click(button(row, '保存'))
    await waitFor(() => expect(editBox(row)).toBeNull())
    expect(row).toHaveTextContent(MINE)
  })

  it.each(NOTICES)('2.5 読み込み直す × E4（%s）：保存で出た知らせは残り、「編集中の文があります」は消える', async (kind) => {
    await e4(kind)
    const row = await reload()
    expect(boxOf(row)).toHaveValue(MINE)
    if (kind === 'busy') {
      expect(within(row).queryByText(NOTICE_TEXT[kind])).toBeNull()
    } else {
      expect(within(row).getByText(NOTICE_TEXT[kind])).toBeInTheDocument()
    }
  })

  it('2.5 読み込み直す × E5：確かめは閉じ、文は残る。送っていない', async () => {
    const s = await e5()
    expect(boxOf(await reload())).toHaveValue('本文2 @channel')
    expect(s.w.count(EDITS)).toBe(0)
  })
})

// スレッドを開いた広い幅で編集し、狭めて本流の列を隠す → 広げる。
describe('2.5 開いた列が隠れる（幅を狭める）', () => {
  const withThread = { messages: [...trange(1, 3), rep(1001, 1)], path: '/w/3/c/7?thread=1' }
  async function hideAndShow(vp: ReturnType<typeof installViewport>, s: Scene, hidden: () => void | Promise<void> = () => {}) {
    await screen.findByRole('heading', { name: 'スレッド' })
    await vp.setNarrow(true)
    expect(s.box.closest('[hidden]')).not.toBeNull()
    expect(queryPicker()).toBeNull()
    expect(queryConfirm()).toBeNull()
    await waitFor(() => expect(screen.getByRole('heading', { name: 'スレッド' })).toHaveFocus())
    await hidden()
    await vp.setNarrow(false)
    await settle()
    expect(s.box.closest('[hidden]')).toBeNull()
    expect(queryPicker()).toBeNull()
  }

  it('2.5 開いた列が隠れる × E1：欄も一緒に隠れ、広げると同じ文で出る', async () => {
    const vp = installViewport(false)
    const s = await e1(withThread)
    fireEvent.change(s.box, { target: { value: MINE } })
    act(() => s.box.focus())
    await hideAndShow(vp, s)
    expect(boxOf(s.row)).toHaveValue(MINE)
  })

  it('2.5 開いた列が隠れる × E2：窓が閉じ、広げても開かない。文は残る', async () => {
    const vp = installViewport(false)
    const s = await e2(withThread)
    await hideAndShow(vp, s)
    expect(boxOf(s.row)).toHaveValue('本文2')
  })

  it('2.5 開いた列が隠れる × E3：隠れている間の返事も受け、広げると直した文が出ている', async () => {
    const vp = installViewport(false)
    const s = await e3(withThread)
    act(() => s.box.focus())
    await hideAndShow(vp, s, async () => {
      s.release()
      await waitFor(() => expect(draft().edit ?? null).toBeNull())
    })
    expect(editBox(s.row)).toBeNull()
    expect(s.row).toHaveTextContent(MINE)
  })

  it.each(NOTICES)('2.5 開いた列が隠れる × E4（%s）：広げると、知らせも残っている', async (kind) => {
    const vp = installViewport(false)
    const s = await e4(kind, withThread)
    act(() => s.box.focus())
    await hideAndShow(vp, s)
    expect(within(s.row).getByText(NOTICE_TEXT[kind])).toBeInTheDocument()
    expect(boxOf(s.row)).toHaveValue(MINE)
  })

  it('2.5 開いた列が隠れる × E5：確かめも一緒に隠れ、広げるとまた出る', async () => {
    const vp = installViewport(false)
    const s = await e5(withThread)
    await hideAndShow(vp, s)
    expect(queryConfirm()).not.toBeNull()
    expect(s.w.count(EDITS)).toBe(0)
  })
})

// ======================================================================
// 変換中にボタンを押す
// ======================================================================

// 本物のブラウザーの順：ポインターを下ろす → 欄からフォーカスが移って変換が決まる → 上げる（click）。
async function pressWhileComposing(user: User, box: HTMLTextAreaElement, value: string, target: HTMLElement) {
  act(() => box.focus())
  fireEvent.compositionStart(box)
  fireEvent.change(box, { target: { value } })
  await user.pointer({ keys: '[MouseLeft>]', target })
  fireEvent.compositionEnd(box)
  await user.pointer({ keys: '[/MouseLeft]', target })
}

describe('2.5 変換中にボタンを押す', () => {
  it('2.5 変換中に押す × E1：変換が決まってから開く。打った文は消えない', async () => {
    const s = await e1()
    await pressWhileComposing(s.user, s.box, '本文2にほん', emoji(s.row))
    await findPicker()
    expect(s.box).toHaveValue('本文2にほん')
    await pick(s.user, '😀')
    expect(s.box).toHaveValue('本文2にほん😀')
  })

  it('2.5 変換中に押す × E2（窓の探す欄で変換中）：窓が閉じ、打ちかけは捨てる。編集の文は変わらない', async () => {
    const s = await e2()
    const search = within(await findPicker()).getByLabelText('絵文字を探す') as HTMLInputElement
    act(() => search.focus())
    fireEvent.compositionStart(search)
    fireEvent.change(search, { target: { value: 'にほ' } })
    await s.user.click(emoji(s.row))
    await waitFor(() => expect(queryPicker()).toBeNull())
    expect(s.box).toHaveValue('本文2')
    await s.user.click(emoji(s.row))
    expect(within(await findPicker()).getByLabelText('絵文字を探す')).toHaveValue('')
  })

  it('2.5 変換中に押す × E4：E1 と同じ', async () => {
    const s = await e4('failed')
    await pressWhileComposing(s.user, s.box, '本文2にほん', emoji(s.row))
    await findPicker()
    expect(s.box).toHaveValue('本文2にほん')
  })

  it('2.5 変換中に押す × E5：E1 と同じ。確かめは残る', async () => {
    const s = await e5()
    await pressWhileComposing(s.user, s.box, '本文2 @channel にほん', emoji(s.row))
    await findPicker()
    expect(s.box).toHaveValue('本文2 @channel にほん')
    expect(queryConfirm()).not.toBeNull()
  })
})

// ======================================================================
// 4 節の S5〜S7
// ======================================================================

describe('4 節の順番（S5〜S7）', () => {
  setupJumpSuite()

  it('S5 リアクションの窓を開く → そのメッセージが一覧から外れる → 戻る：開き直さず、フォーカスは迷子にならない', async () => {
    const user = userEvent.setup()
    const w = makeJumpWorld({ messages: jtrange(1, 80).map((m) => (m.id === 10 ? (withR(m, R('👍', jiroUser)) as TMsg) : m)) })
    installReactions(w.base)
    await openAt('/w/3/c/7?at=10')
    await waitMainRow(10)
    await user.click(within(within(mainRow(10)).getByLabelText('リアクション')).getByRole('button', { name: 'リアクションを付ける' }))
    await findPicker()
    fireEvent.click(screen.getByRole('button', { name: '最新のメッセージへ' }))
    await waitFor(() => expect(queryMainRow(10)).toBeNull())
    await waitFor(() => expect(queryPicker()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(frameRegion()))
    // 場所から at が外れるのを待つ（外れる前に同じ場所へ移っても、移ったことにならない。検索の結果は毎回ちがう印を付けるので、待たなくてよい）。
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7'))
    await goTo('/w/3/c/7?at=10')
    await waitMainRow(10)
    await settle()
    expect(queryPicker()).toBeNull()
  })

  it('S5 編集の窓を開く → そのメッセージが一覧から外れる → 戻る：開き直さず、フォーカスは迷子にならない', async () => {
    const user = userEvent.setup()
    const s = await toE6(user, 'E2')
    expect(queryPicker()).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(frameRegion()))
    await comeBack(s.w)
    expect(queryPicker()).toBeNull()
    expect(boxOf(mainRow(10))).toHaveValue(s.text)
  })
})

describe('4 節の順番（S6・S7）', () => {
  it('S6 編集の窓を開く → ほかの画面で消される：文は知らせの枠、フォーカスもそこ。何も入らない', async () => {
    const s = await e2()
    fireEvent.change(s.box, { target: { value: MINE } })
    await deleted(s)
    await waitFor(() => expect(readonlyBoxWith(MINE)).toBeDefined())
    expect(queryPicker()).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText(T.DELETED_NOTICE)))
    expect(recent()).toEqual([])
  })

  it('S7 編集の窓を開く → 保存を始める → 失敗：窓は開き直さず、フォーカスは迷子にならない', async () => {
    const s = await e2()
    s.w.on(EDIT_URL(2), server500)
    fireEvent.change(s.box, { target: { value: MINE } })
    await s.user.click(button(s.row, '保存'))
    await within(s.row).findByText(T.SAVE_FAILED)
    await settle()
    expect(queryPicker()).toBeNull()
    expect(document.activeElement).not.toBe(document.body)
    expect(boxOf(s.row)).toHaveValue(MINE)
  })
})

// ======================================================================
// Q-542 ①：部品・候補を Enter で選んだあとの、押したままの Enter（編集の欄）
// ======================================================================

describe('Q-542 ① 押したままの Enter で保存しない（編集の欄）', () => {
  it('部品で Enter を押して選ぶ → 押したままの Enter では保存しない → ふつうの Enter では保存する', async () => {
    const s = await e2()
    const b = glyphButton(await findPicker(), '😀')
    act(() => b.focus())
    await s.user.keyboard('{Enter}')
    await waitFor(() => expect(s.box).toHaveValue('本文2😀'))
    await waitFor(() => expect(s.box).toHaveFocus())
    fireEvent.keyDown(s.box, { key: 'Enter', repeat: true })
    await settle()
    expect(s.w.count(EDITS)).toBe(0)
    expect(boxOf(s.row)).toHaveValue('本文2😀')
    await s.user.keyboard('{Enter}')
    await waitFor(() => expect(s.w.count(EDITS)).toBe(1))
  })

  it('@ の候補を Enter で選ぶ → 押したままの Enter では保存しない → ふつうの Enter では保存する', async () => {
    const user = userEvent.setup()
    const w = makeMentionWorld({ msgs: { 7: [mentionMk(1, mentionMe, { body: '集合です' })] } })
    await openConversation()
    const row = await waitFor(() => mainRowWith('集合です'))
    const box = (await startEdit(user, row)) as HTMLTextAreaElement
    await user.type(box, ' @jir')
    await screen.findByRole('listbox')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(box.value).toBe('集合です @jiro '))
    fireEvent.keyDown(box, { key: 'Enter', repeat: true })
    await settle()
    expect(w.edits()).toHaveLength(0)
    await user.keyboard('{Enter}')
    await waitFor(() => expect(w.edits()).toHaveLength(1))
  })
})
