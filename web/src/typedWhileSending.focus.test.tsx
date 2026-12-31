import { act, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { POST, attach, click, installGoneHooks, later, offline, release, setup, start, type X } from './test/goneWorld.ts'
import { until } from './test/heldClock.ts'
import { SENT, answers, field, queryField, rereadList, sendBtn, sending, sent, setJoined, stored, thin, thinButton, thinButtons } from './test/thinWorld.ts'
import { tmk } from './test/threadWorld.tsx'

// L-204 の場面の一覧（docs/matrix-typed-while-sending.md）のうち、薄いメッセージのボタンが入れ替わった時のフォーカス（K14・Q-889）。
// 記号は typedWhileSending.matrix.test.tsx と同じ。

installGoneHooks()

const BACK = '入力欄に戻す'
const COPY = '本文をコピー'
const focus = (el: HTMLElement) => act(() => el.focus())
const focused = () => document.activeElement?.textContent
const list = () => document.querySelector('.ws-messages')

// 入力欄がなくなる 2 つの画面と、その戻り方。
type Ways = { x: X; away: () => Promise<void>; back: () => Promise<void> }
const screens: [string, () => Ways][] = [
  [
    '外された：/P4',
    () => {
      const x = setup()
      setJoined(x, true)
      const to = (joined: boolean) => async () => {
        setJoined(x, joined)
        await rereadList()
      }
      return { x, away: to(false), back: to(true) }
    },
  ],
  [
    '相手がいなくなった：/P5',
    () => {
      const dm = { partnerActive: true }
      const x = setup(undefined, dm)
      const to = (active: boolean) => async () => {
        dm.partnerActive = active
        await rereadList()
      }
      return { x, away: to(false), back: to(true) }
    },
  ],
]

describe.each(screens)('薄いメッセージのボタンが入れ替わったら、替わったボタンへフォーカスを移す：%s', (_name, make) => {
  it.each([
    ['直さないと送れない /X2/O5', answers.tooLong],
    ['後で送れる /X2/O4', answers.notFound],
  ])('「入力欄に戻す」⇔「本文をコピー」：%s', async (_kind, answer) => {
    const { x, away, back } = make()
    await start()
    await sent(x, answer)
    focus(thinButton(BACK))
    await away()
    expect(queryField()).toBeNull()
    expect(focused()).toBe(COPY)
    await back()
    expect(queryField()).not.toBeNull()
    expect(focused()).toBe(BACK)
  })

  it('添付だけの文は、替わるボタンがないので、メッセージの枠へ移す（「取り消す」へは移さない）', async () => {
    const { x, away } = make()
    await start()
    await attach(true, document.body)
    const h = x.hold(POST)
    await click(sendBtn())
    await release(() => h.go(answers.unavailable))
    focus(thinButton(BACK))
    await away()
    expect(thinButtons()).toEqual(['取り消す'])
    expect(document.activeElement).toBe(list())
  })

  it('ほかのボタンにある時は動かさない', async () => {
    const { x, away, back } = make()
    await start()
    await sent(x, answers.tooLong)
    focus(thinButton('取り消す'))
    await away()
    expect(focused()).toBe('取り消す')
    await back()
    expect(focused()).toBe('取り消す')
  })

  it('入力欄で打っていた時は、薄いメッセージのボタンへは移さない', async () => {
    const { x, away } = make()
    await start()
    await sent(x, answers.tooLong)
    focus(field())
    await away()
    expect(thinButtons()).toEqual([COPY, '取り消す'])
    expect([COPY, '取り消す']).not.toContain(focused())
    expect(document.activeElement).not.toBe(document.body)
  })
})

it('自分の行が届いて薄いメッセージごと消えた時は、入力欄へ移す /R11/O5', async () => {
  const x = setup()
  await start()
  await sent(x, answers.tooLong)
  focus(thinButton(BACK))
  x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey ?? '' }))
  await rereadList()
  await until(() => expect(thin()).toBeNull())
  expect(document.activeElement).toBe(field())
})

it('届いて消えるのと、入力欄がなくなるのが同じ描き直しで起きても、行き先がある（「参加する」へ） /X2/O5', async () => {
  const x = setup()
  setJoined(x, true)
  await start()
  await sent(x, answers.tooLong)
  focus(thinButton(BACK))
  x.w.msgs.push(tmk(6, { body: SENT, client_key: stored().pending?.clientKey ?? '' }))
  setJoined(x, false)
  await rereadList()
  await until(() => expect(thin()).toBeNull())
  expect(queryField()).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '参加する' }))
})

it('読めないと断られた文の「本文をコピー」は、入力欄がなくなっても同じボタンのままで、フォーカスも残る /X2/O3', async () => {
  const x = setup()
  setJoined(x, true)
  await start()
  await sent(x, offline)
  x.failOnce(POST, answers.unreadable)
  await click(thinButton('もう一度送る'))
  const copy = thinButton(COPY)
  focus(copy)
  setJoined(x, false)
  await rereadList()
  await later(100)
  expect(queryField()).toBeNull()
  expect(document.activeElement).toBe(copy)
})

it('フォーカスを移すのは消えた時だけ：送っている間・ふつうの取り直しでは動かさない /X8/O1a', async () => {
  const x = setup()
  await start()
  await sending(x)
  focus(field())
  await rereadList()
  expect(document.activeElement).toBe(field())
})
