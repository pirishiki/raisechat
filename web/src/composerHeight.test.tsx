import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeWorld, range, rowWith, rows, startEdit } from './test/editWorld.tsx'
import { renderApp } from './test/helpers.tsx'

// 「入力欄・編集欄の高さ」（かたまり 18 ③ PR ① の 1 つ目・K7・Q-434）の、画面のテスト。
// 根拠は spec-k7.md だけ（作った側のプログラムは見ていない）。
//   - textarea は包み（grid の箱）の中にあり、包みの data-value はいつも「今の文」と同じ。
//   - JS は textarea の高さ（style.height）を書かない（高さは CSS が決める）。
// 高さそのもの（CSS の効き目）は jsdom では測れないので、CSS の決まりは src/test/composerCss.test.ts が文字として読む。

// 仕様にない名前なので、ここで決める（composerCss.test.ts と同じ名前）。
const WRAP = 'grow-wrap'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

type Box = HTMLTextAreaElement

// 包み（data-value を持つ要素）を、textarea から探す。
function wrapOf(box: Box): HTMLElement | null {
  return box.closest(`.${WRAP}`)
}

// 「包みの中にある」「data-value が今の文と同じ」「JS が高さを書いていない」を、まとめて確かめる。
function expectMirrored(box: Box, expectedText?: string) {
  const wrap = wrapOf(box)
  expect(wrap, 'textarea が .grow-wrap の中にない').not.toBeNull()
  expect(wrap?.contains(box)).toBe(true)
  // 包みの data-value は、textarea の今の値と、一字一句同じ（前後の空白・末尾の改行も欠けない）。
  expect(wrap?.getAttribute('data-value')).toBe(box.value)
  if (expectedText !== undefined) {
    expect(box.value).toBe(expectedText)
    expect(wrap?.getAttribute('data-value')).toBe(expectedText)
  }
  // JS は高さを書かない。
  expect(box.style.height).toBe('')
}

// 文をまるごと入れ替える（改行・絵文字・長い文も、そのまま入れられる）。
function setText(box: Box, text: string) {
  fireEvent.change(box, { target: { value: text } })
}

// spec「試してほしい入力」の全部。
const THIRTY_LINES = Array.from({ length: 30 }, (_, i) => `行${i + 1}`).join('\n')
const INPUTS: [string, string][] = [
  ['空', ''],
  ['1 文字', 'あ'],
  ['改行だけ', '\n'],
  ['改行で 3 行', 'いち\nに\nさん'],
  ['上限を超える 30 行', THIRTY_LINES],
  ['とても長い 1 行（折り返し）', 'あ'.repeat(600)],
  ['絵文字', '👨‍👩‍👧‍👦🎉😀'],
  ['前後の空白', '   前後に空白   '],
  ['末尾が改行', 'あいう\n'],
  ['末尾が改行 2 つ', 'あいう\n\n'],
]

// ---- 入力欄（会話の下の送る欄） ----

describe('入力欄：包みと data-value（K7）', () => {
  async function openComposer() {
    makeWorld({ messages: range(1, 3) })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    return (await screen.findByRole('textbox', { name: 'メッセージ' })) as Box
  }

  it('開いた直後（空）：textarea は包みの中にあり、data-value は空', async () => {
    const box = await openComposer()
    expectMirrored(box, '')
  })

  it.each(INPUTS)('文が変わるたび、data-value も同じになる：%s', async (_name, text) => {
    const box = await openComposer()
    setText(box, text)
    expectMirrored(box, text)
  })

  it('1 文字ずつ打っていくと、打つたびに data-value が追いつく（日本語・改行入り）', async () => {
    const user = userEvent.setup()
    const box = await openComposer()
    await user.type(box, 'あ')
    expectMirrored(box, 'あ')
    await user.type(box, 'い')
    expectMirrored(box, 'あい')
    await user.type(box, '{Shift>}{Enter}{/Shift}う')
    expectMirrored(box, 'あい\nう')
  })

  it('消して空に戻すと、data-value も空に戻る', async () => {
    const user = userEvent.setup()
    const box = await openComposer()
    await user.type(box, 'こんにちは')
    expectMirrored(box, 'こんにちは')
    await user.clear(box)
    expectMirrored(box, '')
  })

  it('長い文から短い文に縮めると、data-value も縮む（広がったまま残らない）', async () => {
    const box = await openComposer()
    setText(box, THIRTY_LINES)
    expectMirrored(box, THIRTY_LINES)
    setText(box, 'あ')
    expectMirrored(box, 'あ')
  })

  it('送ったあと入力欄が空になった時、data-value も空になる', async () => {
    const user = userEvent.setup()
    const box = await openComposer()
    await user.type(box, '送るよ{Enter}')
    await waitFor(() => expect(box).toHaveValue(''))
    await waitFor(() => expectMirrored(box, ''))
  })

  it('打ったあとも、JS は textarea の高さを書かない（style.height が空のまま）', async () => {
    const user = userEvent.setup()
    const box = await openComposer()
    await user.type(box, 'あ{Shift>}{Enter}{/Shift}い{Shift>}{Enter}{/Shift}う')
    expect(box.style.height).toBe('')
    expect(box.getAttribute('style') ?? '').not.toMatch(/height/)
  })
})

// ---- 編集欄（自分のメッセージを直す欄） ----

describe('編集欄：包みと data-value（K7）', () => {
  async function openEdit(user: ReturnType<typeof userEvent.setup>) {
    makeWorld({ messages: range(1, 3) })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    return (await startEdit(user, rowWith('本文2'))) as Box
  }

  it('編集欄を開いた時、今の本文が data-value にも入っている', async () => {
    const user = userEvent.setup()
    const box = await openEdit(user)
    expectMirrored(box, '本文2')
  })

  it.each(INPUTS)('文が変わるたび、data-value も同じになる：%s', async (_name, text) => {
    const user = userEvent.setup()
    const box = await openEdit(user)
    setText(box, text)
    expectMirrored(box, text)
  })

  it('打つ・消すと、data-value も追いつく。空に戻すと空に戻る', async () => {
    const user = userEvent.setup()
    const box = await openEdit(user)
    await user.type(box, 'あ')
    expectMirrored(box, '本文2あ')
    await user.type(box, '{Shift>}{Enter}{/Shift}い')
    expectMirrored(box, '本文2あ\nい')
    await user.clear(box)
    expectMirrored(box, '')
  })

  it('打ったあとも、JS は textarea の高さを書かない（style.height が空のまま）', async () => {
    const user = userEvent.setup()
    const box = await openEdit(user)
    await user.type(box, '{Shift>}{Enter}{/Shift}い{Shift>}{Enter}{/Shift}う')
    expect(box.style.height).toBe('')
    expect(box.getAttribute('style') ?? '').not.toMatch(/height/)
  })

  it('入力欄と編集欄の包みは別々で、それぞれ自分の textarea の文だけを写す', async () => {
    const user = userEvent.setup()
    const edit = await openEdit(user)
    const composer = (await screen.findByRole('textbox', { name: 'メッセージ' })) as Box
    setText(composer, '下の欄の文')
    setText(edit, '直している文')
    expectMirrored(composer, '下の欄の文')
    expectMirrored(edit, '直している文')
    expect(wrapOf(composer)).not.toBe(wrapOf(edit))
  })
})
