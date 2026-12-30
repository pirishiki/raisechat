import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { json, loggedIn, renderApp, stubServer, type Handlers } from './test/helpers.tsx'

// PR 前のレビューで見つかった形のテスト（かたまり 3：メッセージを送る）。
//
// かたまり 4 で、送っている間の作りが変わった（入力欄は書き換えられず、送った文は薄いメッセージに移る）ので、
// 「返事を待つ間に会話を移って戻り、文を書き換えた」場面のテスト 2 つは、意味がなくなった。
// 同じ場面（返事を待つ間に移って戻る・返事が届く）は messages.outbox.test.tsx の
// 「送っている間に、別の会話へ移って戻る」で、新しい決まりに合わせて確かめている。

const LIST_7 = 'GET /api/workspaces/3/conversations/7/messages'
const POST_7 = 'POST /api/workspaces/3/conversations/7/messages'
const team = { id: 3, name: '開発チーム' }
const conversations = [
  { id: 7, kind: 'channel', name: 'general', is_private: false, is_general: true, joined: true, member_count: 1 },
  { id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, joined: true, member_count: 1 },
]
const empty = () => json(200, { messages: [], has_older: false, has_newer: false })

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

    await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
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

    await user.click(await screen.findByRole('button', { name: '入力欄に戻す' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('メッセージのデータが大きすぎます。絵文字や記号を減らしてください')
    expect(box).toHaveValue('こんにちは')
  })
})
