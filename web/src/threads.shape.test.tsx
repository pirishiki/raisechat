import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, renderApp } from './test/helpers.tsx'
import { T, findThreadColumn, mainItems, mainRowWith, makeThreadWorld, openThread, tmk, trange, rep } from './test/threadWorld.tsx'

// 「かたまり 8：スレッド（返信）」で Message に足された 3 つの項目（parent_id・reply_count・last_reply_at）の読み方のテスト。
// 根拠は thread-contract.md の「画面」の節：「サーバーの返事に無いとき（かたまり 8 より前の形）は、null・0・null と読む。形が違うときは返事ごと断る（今と同じ）」。
// 画面の読み取りの関数（web/src/api/messages.ts）の戻り値の形は約束にないので、画面に出る結果で確かめる。

const LIST = 'GET /api/workspaces/3/conversations/7/messages'
const LOAD_FAILED_MAIN = 'サーバーに届きません。通信を確かめて、もう一度試してください。'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

describe('3 つの項目がない返事（かたまり 8 より前の形）は、null・0・null と読む', () => {
  it('本流：項目のないメッセージは、ふつうに出る。「返信 〇〇 件」「最後の返信」は出ない（0 件と同じ）', async () => {
    makeThreadWorld({ messages: [...trange(1, 3), rep(1001, 2)], legacy: true })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))

    const row = mainRowWith('本文2')
    expect(within(row).queryByRole('button', { name: /返信 \d+ 件/ })).not.toBeInTheDocument()
    expect(row).not.toHaveTextContent('最後の返信')
    expect(screen.queryByText(LOAD_FAILED_MAIN)).not.toBeInTheDocument()
  })

  it('本流：項目のないメッセージにも「スレッドで返信」が出て、列が開く（親の項目がなくても壊れない）', async () => {
    const user = userEvent.setup()
    makeThreadWorld({ messages: trange(1, 3), legacy: true })
    renderApp('/w/3/c/7')
    await waitFor(() => expect(mainItems().length).toBeGreaterThan(0))

    await openThread(user, mainRowWith('本文2'))

    const col = await findThreadColumn()
    expect(within(col).getByText('本文2')).toBeInTheDocument()
    expect(within(col).getByRole('textbox', { name: '返信' })).toBeInTheDocument()
  })
})

describe('形が違う返事は、返事ごと断る（今と同じ）', () => {
  const bads: [string, Record<string, unknown>][] = [
    ['reply_count が文字', { reply_count: '3' }],
    ['reply_count が負', { reply_count: -1 }],
    ['reply_count が小数', { reply_count: 1.5 }],
    ['parent_id が文字', { parent_id: 'x' }],
    ['last_reply_at が数', { last_reply_at: 123 }],
  ]

  it.each(bads)('本流：%s → 「サーバーに届きません。…」と「もう一度試す」（0 件と間違えない）', async (_name, bad) => {
    const w = makeThreadWorld({ messages: trange(1, 3) })
    w.on(LIST, () => json(200, { messages: [{ ...tmk(1), ...bad }], has_older: false, has_newer: false, last_change: 0 }))
    renderApp('/w/3/c/7')

    expect(await screen.findByText(LOAD_FAILED_MAIN)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: T.RETRY })).toBeInTheDocument()
    expect(screen.queryByText(/まだメッセージがありません/)).not.toBeInTheDocument()
  })

  it('スレッド：返事に parent（親）がない → 「スレッドを読み込めませんでした。」と「もう一度試す」', async () => {
    const w = makeThreadWorld({ messages: trange(1, 3) })
    w.on('GET /api/workspaces/3/conversations/7/messages/2/replies', () =>
      json(200, { messages: [], has_older: false, has_newer: false, last_change: 0 }),
    )
    renderApp('/w/3/c/7?thread=2')

    const col = await findThreadColumn()
    expect(await within(col).findByText(T.LOAD_FAILED)).toBeInTheDocument()
    expect(within(col).getByRole('button', { name: T.RETRY })).toBeInTheDocument()
  })

  it('スレッド：返信の中の reply_count が文字 → 同じく「スレッドを読み込めませんでした。」', async () => {
    const w = makeThreadWorld({ messages: trange(1, 3) })
    w.on('GET /api/workspaces/3/conversations/7/messages/2/replies', () =>
      json(200, {
        parent: tmk(2),
        messages: [{ ...rep(1001, 2), reply_count: 'x' }],
        has_older: false,
        has_newer: false,
        last_change: 0,
      }),
    )
    renderApp('/w/3/c/7?thread=2')

    const col = await findThreadColumn()
    expect(await within(col).findByText(T.LOAD_FAILED)).toBeInTheDocument()
  })
})
