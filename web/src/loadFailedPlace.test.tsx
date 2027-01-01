import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { json, loggedIn, renderApp, stubServer, type Handlers } from './test/helpers.tsx'

// L-244・K22・Q-1034：会話を読めない間の理由と「もう一度試す」は、一覧の枠（.ws-messages）の外、すぐ上に置く
// （画面設計書 S-05「読み込めない」）。低い画面で、薄いメッセージなどに押し出されないように。見える割合は
// 本物のブラウザーで測る（try/l203-unread-pane.mjs）。表⑨の行のうち、ここは置き場所とフォーカス。
// 薄いメッセージ・編集中の文がある行は、typedWhileSending.places・messageGone.pane.matrix が見る。

const team = { id: 3, name: '開発チーム' }
const channel = (joined: boolean) => ({
  id: 8, kind: 'channel', name: 'random', is_private: false, is_general: false, description: '', joined, member_count: 2,
})
const MESSAGES = 'GET /api/workspaces/3/conversations/8/messages'
const REASON = '通信を確かめて、もう一度試してください。'

function open(path: string, { joined = true, fail = 1 } = {}) {
  let left = fail
  const parent = {
    id: 1, user_id: 1, user_display_name: '山田 太郎', body: '親の文', parent_id: null, created_at: '2027-01-01T00:00:00Z', edited_at: null, deleted_at: null,
    reply_count: 0, last_reply_at: null, attachments: [], reactions: [],
  }
  const load = (answer: () => Response) => () => {
    if (left > 0) {
      left -= 1
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    return answer()
  }
  const handlers: Handlers = {
    'GET /api/me': loggedIn,
    'GET /api/workspaces': () => json(200, { workspaces: [{ ...team, is_owner: false }] }),
    'GET /api/workspaces/3': () => json(200, { workspace: team, conversations: [channel(joined)], is_owner: false }),
    [MESSAGES]: load(() => json(200, { messages: [], has_older: false, has_newer: false })),
    [`${MESSAGES}?after=0`]: () => json(200, { messages: [], has_older: false, has_newer: false }),
    [`${MESSAGES}/1/replies`]: load(() => json(200, { parent, replies: [], has_older: false, has_newer: false })),
  }
  stubServer(handlers)
  renderApp(path)
  return userEvent.setup()
}

const retry = () => screen.findByRole('button', { name: 'もう一度試す' })

function expectOutside(button: HTMLElement, column: Element) {
  const pane = column.querySelector('.ws-messages') as HTMLElement
  const box = button.closest('.load-failed') as HTMLElement
  expect(button.closest('.ws-messages')).toBeNull()
  // 枠のすぐ前の兄弟の側にある（上に出る）。
  expect(box.parentElement).toBe(pane.parentElement)
  expect(box.compareDocumentPosition(pane) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(box.querySelector('[role="alert"]')).not.toBeNull()
}

describe('⑨ 読めない列の理由と「もう一度試す」の置き場所（L-244）', () => {
  it.each([
    ['入っている', true],
    ['下が「参加する」の欄', false],
  ] as const)('%s：一覧の枠の外（すぐ上）。枠の中には何も残らず、Tab で止まらない', async (_name, joined) => {
    open('/w/3/c/8', { joined })
    const button = await retry()
    const column = document.querySelector('.ws-main') as Element
    expectOutside(button, column)
    const pane = column.querySelector('.ws-messages') as HTMLElement
    expect(pane.textContent).not.toContain(REASON)
    expect(pane.tabIndex).toBe(-1)
  })

  it('「もう一度試す」で読めたら理由は消えて、フォーカスは入力欄へ', async () => {
    const user = open('/w/3/c/8')
    await user.click(await retry())
    await waitFor(() => expect(screen.queryByRole('button', { name: 'もう一度試す' })).toBeNull())
    expect(document.querySelector('.load-failed')).toBeNull()
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'メッセージ' })).toHaveFocus())
  })

  it('スレッドの列でも、理由は枠の外', async () => {
    open('/w/3/c/8?thread=1', { fail: 2 })
    await waitFor(() => expect(document.querySelectorAll('.load-failed')).toHaveLength(2))
    const column = document.querySelector('.ws-thread') as Element
    const button = column.querySelector('.load-failed button') as HTMLElement
    expect(column.querySelector('.load-failed')?.textContent).toContain('スレッドを読み込めませんでした。')
    expectOutside(button, column)
  })
})
