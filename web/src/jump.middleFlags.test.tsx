import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import {
  CHANGED,
  J,
  LATEST_URL,
  channelDeleted410,
  down,
  makeJumpWorld,
  notFoundForever,
  openAt,
  rep,
  settleFor,
  setupJumpSuite,
  waitMainRow,
  waitReplyRow,
} from './test/jumpWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 途中を出す部分の切り出し（要件定義書の L-42）のレビューで見つけた道。
// 途中を出している間に、一覧が「削除された」「見つからない」の画面に変わったら、途中の印も下りる
// （前は印が残り、予約していた最新の読み直しが、もう読めない会話をもう一度読みにいき、チャンネルの一覧の読み直しも 2 回動いた）。
// 根拠は features.md の F-19「途中を出している会話の列」と F-11「読み込めなかったとき」。
// 前の作りでは落ちることを、印を残す形に戻して確かめた。

setupJumpSuite()

const P = 100
const REPLIES_LATEST = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/100\/replies$/
const WORKSPACE = /^GET \/api\/workspaces\/3$/

describe('途中を出している間に、一覧が読めない画面に変わった（L-42）', () => {
  it('MF-1 本流：送れたあとの最新の読み直しが失敗 → 待つ間に取り直しが 410 で削除の画面。予約した読み直しは動かない', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    w.when(LATEST_URL, down, 1)
    const user = userEvent.setup()
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '途中から送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    // 最新の読み直しは失敗し、2 秒後にもう一度読む予約が入った。
    await waitFor(() => expect(w.latestCount()).toBe(1))
    await screen.findByText(J.LATEST_FAILED)
    w.when(CHANGED, channelDeleted410)
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    await screen.findByText(J.CHANNEL_DELETED)
    // 一覧の読み直し（ほかの列のぶんもふくむ）が終わるまで待ってから数える。
    await settleFor(500)
    const workspaceReads = w.count(WORKSPACE)
    // 予約の 2 秒を過ぎるまで待つ。
    await settleFor(3000)
    expect(w.latestCount(), 'もう読めない会話を、最新の読み直しでもう一度読みにいった').toBe(1)
    expect(w.count(WORKSPACE), 'チャンネルの一覧の読み直しが、もう一度動いた').toBe(workspaceReads)
    expect(screen.getByText(J.CHANNEL_DELETED)).toBeInTheDocument()
  }, 10000)

  it('MF-2 スレッドの列：送れたあとの最新の読み直しが失敗 → 待つ間に取り直しが 404 で見つからない画面。予約した読み直しは動かない', async () => {
    const w = makeJumpWorld({ count: 130 })
    for (let i = 1; i <= 120; i++) {
      w.base.msgs.push(rep(1000 + i, P))
    }
    await openAt(`/w/3/c/7?thread=${P}&thread_at=60`)
    await waitReplyRow(1060)
    await connect()
    w.when(REPLIES_LATEST, down, 1)
    const user = userEvent.setup()
    await user.type(screen.getByRole('textbox', { name: '返信' }), '途中から返信する')
    await user.click(screen.getAllByRole('button', { name: '送信' }).at(-1) as HTMLElement)
    await waitFor(() => expect(w.count(REPLIES_LATEST)).toBe(1))
    await screen.findByText(J.LATEST_FAILED)
    // スレッドの列も、変わったものは会話の URL で聞く（本流の列も同じ返事を受ける）。
    w.when(CHANGED, notFoundForever)
    push({ type: 'message_changed', workspace_id: 3, conversation_id: 7, change: 1 })
    // スレッドの列が「この会話は見つかりません。」の画面になった（会話が読めない。メッセージが消えたのではない。L-194）。
    await screen.findByText('この会話は見つかりません。')
    // 一覧の読み直し（ほかの列のぶんもふくむ）が終わるまで待ってから数える。
    await settleFor(500)
    // 一覧を読み直したあとの聞き直し（L-194）の 1 回だけ。それも断られて、止まっている。
    expect(screen.getByText('この会話は見つかりません。')).toBeInTheDocument()
    expect(w.count(REPLIES_LATEST)).toBe(2)
    const workspaceReads = w.count(WORKSPACE)
    await settleFor(3000)
    expect(w.count(REPLIES_LATEST), 'もう読めないスレッドを、最新の読み直しでもう一度読みにいった').toBe(2)
    expect(w.count(WORKSPACE), 'チャンネルの一覧の読み直しが、もう一度動いた').toBe(workspaceReads)
  }, 10000)
})
