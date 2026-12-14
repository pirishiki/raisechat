import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation } from './test/helpers.tsx'
import { json } from './test/helpers.tsx'
import {
  DETAIL_URL,
  DM_JIRO,
  RANDOM,
  S,
  addMeetings,
  cards,
  down,
  makeSearchWorld,
  openApp,
  openSearch,
  searchPath,
  setupSearchSuite,
  settle,
  sidebarBox,
  waitCards,
} from './test/searchWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 「かたまり 16 画面②：検索の画面（S-06）」のテスト（ほかの画面とのつながり）。
// 根拠は、画面設計書の S-06「ほかの画面とのつながり」と、S-05・2.「ログアウトの確かめ」、場面の一覧（s06-scenes.md）だけ。
// 場面の番号：K1〜K4。

setupSearchSuite()

const UNREAD_URL = /^GET \/api\/unread$/
const POST_MESSAGE = /^POST \/api\/workspaces\/3\/conversations\/7\/messages$/
const CONFIRM_TEXT = '送れていないメッセージがあります。ログアウトすると消えます。'

describe('K 検索の画面にいる間', () => {
  it('S06-K1 未読・メンションの印・タブのタイトルは動く。どの会話も既読にしない（read の呼び出しが飛ばない）', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await connect()
    await settle(80)
    w.when(UNREAD_URL, () =>
      json(200, {
        workspaces: [
          {
            workspace_id: 3,
            conversations: [
              { conversation_id: RANDOM, kind: 'channel', count: 2, read_seq: 0, last_seq: 2 },
              { conversation_id: DM_JIRO, kind: 'dm', count: 3, read_seq: 0, last_seq: 3 },
            ],
          },
        ],
      }),
    )
    push({ type: 'message', workspace_id: 3, conversation_id: RANDOM, seq: 2 })
    const nav = await screen.findByRole('navigation', { name: 'チャンネル' })
    await waitFor(() => expect(within(nav).getByRole('link', { name: /random/ }).textContent).toContain('random'))
    await waitFor(() => expect(within(nav).getByRole('link', { name: /random.*（未読あり）/ })).toBeInTheDocument())
    const dms = screen.getByRole('navigation', { name: 'ダイレクトメッセージ' })
    expect(within(dms).getByRole('link', { name: /未読 3 件/ })).toBeInTheDocument()
    await waitFor(() => expect(document.title).toMatch(/^\(3\) /))
    // 検索の画面では、どの会話も既読にしない。
    await settle(150)
    expect(w.readCalls()).toBe(0)
    expect(w.count(/^POST .*\/read$/)).toBe(0)
  })

  it('S06-K2 会話で書いている途中に検索の画面へ移る：ほかの会話へ移ったときと同じ（書きかけは残り、会話に戻れば出る）', async () => {
    const user = userEvent.setup()
    makeSearchWorld()
    await openApp('/w/3/c/7')
    await user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '書きかけの文')
    await user.type(sidebarBox(), '会議{Enter}')
    await screen.findByLabelText(S.WORDS)
    await waitFor(() => expect(currentLocation()).toContain('/w/3/search'))
    await user.click(within(screen.getByRole('navigation', { name: 'チャンネル' })).getByRole('link', { name: /general/ }))
    expect(await screen.findByRole('textbox', { name: 'メッセージ' })).toHaveValue('書きかけの文')
  })

  it('S06-K2 送れなかったメッセージがあるまま検索の画面へ移っても、会話に戻れば残っている', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.when(POST_MESSAGE, down)
    await openApp('/w/3/c/7')
    await user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '届かない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    await user.type(sidebarBox(), '会議{Enter}')
    await screen.findByLabelText(S.WORDS)
    await user.click(within(screen.getByRole('navigation', { name: 'チャンネル' })).getByRole('link', { name: /general/ }))
    expect(await screen.findByRole('listitem', { name: '送れなかったメッセージ' })).toBeInTheDocument()
  })

  it('S06-K3 検索の画面で「ログアウト」：送れていないメッセージがあれば、確かめを出す（Q-68）。フォーカスは確かめの文', async () => {
    const user = userEvent.setup()
    const w = makeSearchWorld()
    w.when(POST_MESSAGE, down)
    await openApp('/w/3/c/7')
    await user.type(await screen.findByRole('textbox', { name: 'メッセージ' }), '届かない文')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await screen.findByRole('listitem', { name: '送れなかったメッセージ' })
    await user.type(sidebarBox(), '会議{Enter}')
    await screen.findByLabelText(S.WORDS)
    await user.click(screen.getByRole('button', { name: 'ログアウト' }))
    const text = await screen.findByText(CONFIRM_TEXT)
    expect(text).toHaveFocus()
    expect(screen.getByRole('button', { name: 'ログアウトする' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'キャンセル' })).toBeInTheDocument()
  })

  it('S06-K4 検索の画面にいる間にキックされた・やめた：S-05 と同じ出し方（退出の画面）', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await connect()
    await settle(80)
    w.when(DETAIL_URL, () => json(404, { code: 'kicked', message: 'このワークスペースから退出になりました' }))
    push({ type: 'members', workspace_id: 3 })
    expect(await screen.findByRole('heading', { name: /退出になりました/ })).toBeInTheDocument()
    expect(cards()).toHaveLength(0)
  })

  it('S06-K4 やめたときの文は「このワークスペースをやめました」', async () => {
    const w = makeSearchWorld()
    addMeetings(w, 2)
    await openSearch(searchPath({ q: '会議' }))
    await waitCards(2)
    await connect()
    await settle(80)
    w.when(DETAIL_URL, () => json(404, { code: 'left', message: 'このワークスペースをやめました' }))
    push({ type: 'members', workspace_id: 3 })
    expect(await screen.findByRole('heading', { name: /やめました/ })).toBeInTheDocument()
  })
})
