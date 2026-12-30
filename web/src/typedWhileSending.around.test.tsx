import { act, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { FakeXHR, att } from './test/attachWorld.tsx'
import { POST, button, click, go, installGoneHooks, later, offline, release, setup, start, type, type Answer, type X } from './test/goneWorld.ts'
import { flush, until } from './test/heldClock.ts'
import { json } from './test/helpers.tsx'
import { BACK, CANCEL, COPY, RESEND, attachMain, composer, press, previews, stateOf, thinNow } from './test/thinStates.ts'
import { NEXT, SENT, answers, field, queryField, reload, rereadList, sending, sent, setJoined, stored, thin, thinButtons } from './test/thinWorld.ts'
import { mainRowWith, tmk } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）の「欄のまわり × 出来事」を、欄のまわり（W）ごとに同じ出来事で当てる。
// W1 絵文字の窓／W2 @ の候補／W4 編集の欄も開いている／W8 フォーカスが入力欄にない。ほかのまわりは typedWhileSending.places。

installGoneHooks()

const editBox = () => document.querySelector<HTMLTextAreaElement>('.msg-edit textarea')
const picker = () => document.querySelector('.emoji-cell') !== null
const options = () => screen.queryAllByRole('option').length > 0

type Around = { id: string; name: string; text: string; open: () => Promise<void>; isOpen: () => boolean }
const AROUND: Around[] = [
  { id: 'W1', name: '絵文字の窓', text: NEXT, isOpen: picker, open: async () => {
    await click(within(composer()).getByRole('button', { name: '絵文字を入れる' }))
    await until(() => expect(picker()).toBe(true))
  } },
  { id: 'W2', name: '@ の候補', text: '@ji', isOpen: options, open: async () => {
    act(() => field().focus())
    await type(field(), '@ji')
    act(() => field().setSelectionRange(3, 3))
    fireEvent.select(field())
    await flush(8)
    await later(300)
    await until(() => expect(options()).toBe(true))
  } },
  { id: 'W4', name: '編集の欄', text: NEXT, isOpen: () => editBox()?.value === '直しかけ', open: async () => {
    await click(button(mainRowWith('本文3'), '編集'))
    await type(editBox() as HTMLTextAreaElement, '直しかけ')
  } },
  { id: 'W8', name: 'フォーカスがほかの所', text: NEXT, isOpen: () => document.activeElement === screen.getAllByRole('link')[0], open: () => {
    act(() => (screen.getAllByRole('link')[0] as HTMLElement).focus())
    return Promise.resolve()
  } },
]
const world = () => {
  const x = setup()
  setJoined(x, true)
  x.w.on('GET /api/workspaces/3/conversations/7/members', () => json(200, { members: [{ id: 2, login_id: 'jiro', display_name: '鈴木 次郎' }], candidates: [] }))
  return x
}
// 送っている間・止まったあとに、次の文を書いて、まわりを開く。
async function around(w: Around, make: (x: X) => Promise<unknown> = (x) => sending(x)) {
  const x = world()
  await start()
  await make(x)
  await type(field(), NEXT)
  await w.open()
  expect(w.isOpen()).toBe(true)
  return x
}

describe.each(AROUND)('$name が開いている', (w) => {
  const cell = (...events: string[]) => events.map((e) => `/${e}/${w.id}`).join(' ')
  const stays = () => {
    expect(w.isOpen()).toBe(true)
    expect(field().value).toBe(w.text)
  }

  it(`ほかの人の新着・つなぎ直し・時間がたつ・アップロードが終わる、では閉じない ${cell('X7', 'X8', 'X9')}`, async () => {
    const x = world()
    await start()
    await sending(x)
    await type(field(), NEXT)
    await attachMain('running', 'b.png')
    await w.open()
    act(() => FakeXHR.instances.at(-1)?.respond(201, { attachment: att(502, 'b.png', { size_bytes: 8 }) }))
    await flush(6)
    stays()
    expect(previews()).toEqual(['b.png'])
    x.w.msgs.push(tmk(6, { body: '新着' }))
    await rereadList()
    stays()
    await later(5_000)
    stays()
    expect(thin()).not.toBeNull()
  })

  it(`自分の行が取り直しで届いて、薄いメッセージが消えても、閉じない ${cell('R11')}`, async () => {
    const x = await around(w)
    x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey ?? '' }))
    await rereadList()
    await until(() => expect(thin()).toBeNull())
    stays()
  })

  it(`覚えを書けないブラウザーでも、返事が来て閉じない ${cell('X6')}`, async () => {
    const x = world()
    await start()
    const h = await sending(x)
    await type(field(), NEXT)
    const real = Storage.prototype.setItem
    Storage.prototype.setItem = () => {
      throw new DOMException('いっぱい', 'QuotaExceededError')
    }
    try {
      await w.open()
      await release(() => h.go(answers.tooLong))
      await later(100)
      stays()
      expect(thinButtons()).toEqual([BACK, CANCEL])
    } finally {
      Storage.prototype.setItem = real
    }
  })

  it.each([
    ['もう一度送る', RESEND, 'E7'],
    ['取り消す', CANCEL, 'E8'],
    ['入力欄に戻す', BACK, 'E9'],
    ['本文をコピー', COPY, 'E10'],
  ])(`薄いメッセージの「%s」が効く。欄の文と編集の文は残る /%s /%s/${w.id}`, async (_n, name) => {
    const x = await around(w, (y) => (name === COPY ? stateOf('O3').make(y) : sent(y, answers.notFound)))
    x.hold(POST)
    x.mark()
    await press(name)
    expect(field().value).toBe(name === BACK ? `${SENT}\n${w.text}` : w.text)
    expect(x.count(POST)).toBe(name === RESEND ? 1 : 0)
    expect(thin() === null).toBe(name === BACK || name === CANCEL)
    if (w.id === 'W4') expect(editBox()?.value).toBe('直しかけ')
    if (name === BACK || name === CANCEL) expect(document.activeElement).toBe(field())
  })

  it(`会話を移って戻る・読み込み直す：窓と候補は閉じ、文は残る ${cell('E11', 'E12')}`, async () => {
    const x = await around(w, (y) => sent(y, offline))
    x.s.gate = null
    await go(8)
    expect(picker() || options()).toBe(false)
    await go(7)
    await until(() => expect(queryField()).not.toBeNull())
    expect([field().value, thinButtons()]).toEqual([w.text, [RESEND, CANCEL]])
    if (w.id === 'W4') expect(editBox()?.value).toBe('直しかけ')
    await reload()
    expect(picker() || options()).toBe(false)
    expect([field().value, thinButtons()]).toEqual([w.text, [RESEND, CANCEL]])
    if (w.id === 'W4') expect(editBox()?.value).toBe('直しかけ')
  })

  it(`外される → 入り直す：欄ごと閉じ、文は残って戻る ${cell('X2', 'X3')}`, async () => {
    const x = await around(w, (y) => sent(y, answers.tooLong))
    setJoined(x, false)
    await rereadList()
    expect(queryField()).toBeNull()
    expect(picker() || options()).toBe(false)
    expect(thinButtons()).toEqual([COPY, CANCEL])
    expect(document.activeElement).not.toBe(document.body)
    setJoined(x, true)
    await rereadList()
    expect(field().value).toBe(w.text)
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })
})

describe('@channel の確かめ：前の送信の遅れた返事では、閉じず、何も変わらない', () => {
  const late: [string, Answer | undefined][] = [
    ['R2', () => json(403, { code: 'not_joined', message: '断り', delivered: true })],
    ['R4', answers.unreadable],
    ['R5', answers.notFound],
    ['R7', answers.unavailable],
    ['R9', answers.deleted],
  ]
  it.each(late)('/%s/W6', async (_r, answer) => {
    const x = setup()
    x.w.channels = [{ ...(x.w.channels[0] as (typeof x.w.channels)[number]), id: 8, name: 'general', is_general: true }, { ...(x.w.channels[1] as (typeof x.w.channels)[number]), id: 7, name: 'dev', is_private: false, is_general: false, member_count: 6 }]
    await start()
    const h = await sending(x, '前に送った文')
    x.w.msgs.push(tmk(6, { body: '前に送った文', client_key: stored().pending?.clientKey ?? '' }))
    await rereadList()
    await until(() => expect(thin()).toBeNull())
    await type(field(), '@channel 集合')
    await click(within(composer()).getByRole('button', { name: '送信' }))
    const box = () => screen.queryByRole('group', { name: '全員への通知の確かめ' })
    expect(box()).not.toBeNull()
    const before = thinNow()
    await release(() => h.go(answer))
    await later(100)
    expect(box()).not.toBeNull()
    expect(thinNow()).toEqual(before)
    expect(field().value).toBe('@channel 集合')
  })
})

describe('編集の欄と、入力欄は別々（W4）', () => {
  it('編集の保存は、薄いメッセージがあっても効く。入力欄の文は変わらない /E6/W4', async () => {
    const x = await around(AROUND[2] as Around, (y) => sent(y, answers.tooLong))
    x.mark()
    await click(button(document.querySelector('.msg-edit') as HTMLElement, '保存'))
    await flush(8)
    expect(x.s.calls.some((k) => /^(PATCH|PUT|POST) .*\/messages\/3/.test(k))).toBe(true)
    expect(x.count(POST)).toBe(0)
    expect(field().value).toBe(NEXT)
    expect(thinButtons()).toEqual([BACK, CANCEL])
  })
})
