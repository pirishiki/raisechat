import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, loggedIn, pending, renderApp, stubServer, type Handlers } from './test/helpers.tsx'

// PR 前のレビューで見つかった形のテスト（かたまり 3：メッセージを送る）。

const LIST_7 = 'GET /api/workspaces/3/conversations/7/messages'
const POST_7 = 'POST /api/workspaces/3/conversations/7/messages'
const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false },
]
const empty = () => json(200, { messages: [], has_older: false, has_newer: false })

function message(seq: number, body: string) {
  return {
    id: seq,
    seq,
    user: { id: 1, display_name: '山田 太郎' },
    body,
    created_at: new Date(2026, 11, 9, 10, seq).toISOString(),
  }
}

function base(extra: Handlers = {}): Handlers {
  return {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [team] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations }),
    [`${LIST_7}?after=0`]: empty,
    ...extra,
  }
}

async function findBox() {
  return screen.findByRole('textbox', { name: 'メッセージ' })
}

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

describe('返事を待っている間に、会話を移って戻ったとき', () => {
  it('戻って書きかえた文は、あとから届いた前の送信の返事で消えない。読みこみ直しても残る', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [POST_7]: slow.handler }))
    renderApp('/w/3/c/7')

    // 「A」を送り、返事を待つ。
    await user.type(await findBox(), 'A')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: '送っています…' })

    // 会話 8 に移り、すぐ 7 に戻る。入力欄には、覚えてあった「A」が出る。
    await user.click(screen.getByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })
    await user.click(screen.getByRole('link', { name: /general/ }))
    const box = await findBox()
    await waitFor(() => expect(box).toHaveValue('A'))

    // 「B」に書きかえる（送らない）。
    await user.clear(box)
    await user.type(box, 'B')

    // 前の「A」の返事が、いま届く。
    slow.resolve(json(201, { message: message(1, 'A') }))

    // 「A」は一覧に出る。書きかえた「B」は、入力欄に残る。
    expect(await screen.findByText('A')).toBeInTheDocument()
    expect(await findBox()).toHaveValue('B')

    // 読みこみ直しても、「B」が残っている。
    cleanup()
    stubServer(base())
    renderApp('/w/3/c/7')
    expect(await findBox()).toHaveValue('B')
    expect(server.count(POST_7)).toBe(1)
  })

  it('戻っても文を変えていなければ、前の送信の返事が届いたときに、入力欄が空になる（送れた文が残らない）', async () => {
    const user = userEvent.setup()
    const slow = pending()
    const server = stubServer(base({ [POST_7]: slow.handler }))
    renderApp('/w/3/c/7')

    await user.type(await findBox(), 'A')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('button', { name: '送っています…' })

    await user.click(screen.getByRole('link', { name: /random/ }))
    await screen.findByRole('heading', { name: '# random' })
    await user.click(screen.getByRole('link', { name: /general/ }))
    await waitFor(async () => expect(await findBox()).toHaveValue('A'))

    slow.resolve(json(201, { message: message(1, 'A') }))

    await waitFor(async () => expect(await findBox()).toHaveValue(''))
    expect(await screen.findByText('A')).toBeInTheDocument()
    // 送ったのは 1 回だけ。
    expect(server.count(POST_7)).toBe(1)
  })
})

describe('送られた内容を、サーバーが読めなかったとき', () => {
  it('400 のときは、サーバーの言う理由を出す。文は残る', async () => {
    const user = userEvent.setup()
    stubServer(
      base({
        [POST_7]: () => json(400, { code: 'bad_request', message: '送られた内容に、読めない文字が入っています' }),
      }),
    )
    renderApp('/w/3/c/7')

    const box = await findBox()
    await user.type(box, 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('送れませんでした。送られた内容に、読めない文字が入っています')
    expect(box).toHaveValue('こんにちは')
  })

  it('413 のときは、データが大きすぎることを出す。文は残る', async () => {
    const user = userEvent.setup()
    stubServer(base({ [POST_7]: () => json(413, { code: 'bad_request', message: '入力が長すぎます' }) }))
    renderApp('/w/3/c/7')

    const box = await findBox()
    await user.type(box, 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('メッセージのデータが大きすぎます。絵文字や記号を減らしてください')
    expect(box).toHaveValue('こんにちは')
  })
})
