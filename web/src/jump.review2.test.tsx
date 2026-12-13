import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import { stubNarrowScreen } from './test/editWorld.tsx'
import {
  AFTER,
  AROUND,
  BEFORE,
  J,
  LATEST_URL,
  PANE,
  down,
  expectIds,
  goTo,
  frame,
  mainButton,
  mainIds,
  mainRow,
  makeJumpWorld,
  openAt,
  rep,
  settleFor,
  setupJumpSuite,
  span,
  unauthenticated401,
  waitMainRow,
  waitNoParam,
  waitReplyRow,
} from './test/jumpWorld.tsx'
import { closeButton } from './test/threadWorld.tsx'
import { connect, push } from './test/unreadWorld.tsx'

// 「かたまり 16 ②-1」の差分の再レビュー（1 回目）で見つけた道。直す前に落ちることを確かめてから直した。
// 根拠は features.md の F-19「途中を出している会話の列の細かいところ」（読み込みの返事を待つ間に起きたこと・
// 返事でフォーカスを移すとき・既読・部品が自分で at を外した印）と F-11。

const ctx = setupJumpSuite()

const P = 100
const REPLIES = /^GET \/api\/workspaces\/3\/conversations\/7\/messages\/100\/replies/

// 本流は 1〜count（親は 100）。親 100 に返信が replies 件。
function threadWorld(count = 130, replies = 120) {
  const w = makeJumpWorld({ count })
  for (let i = 1; i <= replies; i++) {
    w.base.msgs.push(rep(1000 + i, P))
  }
  return w
}

describe('再レビュー 1 回目', () => {
  it('RV-A 「最新のメッセージへ」で枠へ移したあと、人が別の行へ移った。画面が描き直されても、フォーカスを取り上げない', async () => {
    makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await connect()
    await userEvent.setup().click(mainButton(J.LATEST))
    await waitNoParam('at')
    await waitFor(() => expect(frame()).toHaveFocus())
    // 人が、出ている別の行へ移った（枠の中・文字を打つ所ではない）。
    const row = mainRow(290)
    row.focus()
    expect(row).toHaveFocus()
    // 外側（ワークスペースの画面）が描き直される出来事：チャンネルの一覧の知らせ。
    push({ type: 'channels', workspace_id: 3 })
    await settleFor(150)
    expect(row, '描き直しで、フォーカスが取り上げられた').toHaveFocus()
  })

  it('RV-B 本流とスレッドを両方 at で開き、どちらもすぐ最新まで届いた：at も thread_at も外れ、列は作り直さない', async () => {
    const w = threadWorld(130, 120)
    // 本流 120 のまわり（95〜130）・スレッド 110 のまわり（85〜120）。どちらも新しい側がない。
    const mainHold = w.hold(AROUND)
    const threadHold = w.hold(REPLIES)
    renderApp(`/w/3/c/7?at=120&thread=${P}&thread_at=110`)
    await waitFor(() => expect(mainHold.held.count).toBe(1))
    await waitFor(() => expect(threadHold.held.count).toBe(1))
    // 2 つの返事を、同じ瞬間に放す（描き直しを挟まない）。
    mainHold.open()
    threadHold.open()
    await waitMainRow(120)
    await waitReplyRow(1110)
    await settleFor(150)
    const loc = currentLocation()
    expect(loc, `場所に at が残っている（${loc}）`).not.toMatch(/[?&]at=/)
    expect(loc, `場所に thread_at が残っている（${loc}）`).not.toContain('thread_at=')
    expect(loc).toContain(`thread=${P}`)
    // 本流は、まわりを 1 回読んだだけ（作り直して最新を読み直していない）。
    expect(w.queries().filter((q) => q === '' || q.startsWith('around=')), '本流の列が作り直された').toEqual(['around=120'])
    expect(w.replyQueries(P).filter((q) => q === '' || q.startsWith('around=')), 'スレッドの列が作り直された').toEqual(['around=110'])
  })

  it('RV-C 読み込めなかった画面で入力欄に打っている間に、つながり直して読めた：入力欄のフォーカスを取り上げない', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(AROUND, down, 1)
    // 読み込めなかった画面には、メッセージの枠が出ない（openAt は枠を待つので使わない）。
    renderApp('/w/3/c/7?at=150')
    await screen.findByRole('button', { name: J.RETRY })
    const box = screen.getByRole('textbox', { name: 'メッセージ' })
    const user = userEvent.setup()
    await user.click(box)
    await user.type(box, '打っている途中')
    expect(box).toHaveFocus()
    await connect()
    await waitMainRow(150)
    await settleFor(80)
    expect(box, '打っている入力欄から、フォーカスが取り上げられた').toHaveFocus()
    expect((box as HTMLTextAreaElement).value).toBe('打っている途中')
  })

  it('RV-C2 両方 at で開き、スレッドの返事が先・本流の返事があと：フォーカスはスレッドの移った行のまま', async () => {
    const w = threadWorld(300, 120)
    const mainHold = w.hold(AROUND)
    renderApp(`/w/3/c/7?at=150&thread=${P}&thread_at=60`)
    const reply = await waitReplyRow(1060)
    await waitFor(() => expect(reply).toHaveFocus())
    mainHold.open()
    await waitMainRow(150)
    await settleFor(80)
    expect(reply, 'あとから来た本流の返事が、スレッドの行からフォーカスを取り上げた').toHaveFocus()
  })

  it('RV-D 古い分を待つ間に、読み足しがログイン切れ →「もう一度試す」で読み直した。あとから来た古い分の返事は使わない', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const older = w.hold(BEFORE)
    const user = userEvent.setup()
    await user.click(mainButton(J.OLDER))
    await waitFor(() => expect(older.held.count).toBe(1))
    w.when(AFTER, unauthenticated401, 1)
    await user.click(mainButton(J.NEWER))
    const retry = await screen.findByRole('button', { name: J.RETRY })
    await user.click(retry)
    await waitMainRow(150)
    await expectIds(span(125, 174))
    older.open()
    await settleFor(120)
    await expectIds(span(125, 174))
  })

  it('RV-F 古い分を待つ間に「最新のメッセージへ」で読み直した：古い分のボタンは、すぐ押せる（押すと読みにいく）', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const older = w.hold(BEFORE)
    const user = userEvent.setup()
    await user.click(mainButton(J.OLDER))
    await waitFor(() => expect(older.held.count).toBe(1))
    await user.click(mainButton(J.LATEST))
    await waitNoParam('at')
    await expectIds(span(251, 300))
    const before = w.queries().filter((q) => q.startsWith('before=')).length
    await user.click(mainButton(J.OLDER))
    await waitFor(() =>
      expect(w.queries().filter((q) => q.startsWith('before=')).length, '押しても読みにいかない').toBe(before + 1),
    )
    older.open()
    await settleFor(80)
  })

  it('RV-J スマホの幅で、本流が隠れている間に最新まで出た。スレッドを閉じて本流が出ても、一番下が見えていなければ既読にしない', async () => {
    stubNarrowScreen()
    // 本物のブラウザーでは、隠れている（hidden の中の）列は大きさが 0。テストの仮の大きさも、隠れている間は 0 にする
    // （仮の大きさのままだと、隠れている間に「一番下」と計り違える道を見られない）。片づけは setupJumpSuite が戻す。
    for (const name of ['scrollHeight', 'clientHeight'] as const) {
      Object.defineProperty(Element.prototype, name, {
        configurable: true,
        get(this: Element) {
          return this.closest('[hidden]') !== null ? 0 : PANE[name]
        },
      })
    }
    const w = threadWorld(300, 10)
    // 本流 280 のまわり（255〜300）は最新まで届く。隠れている間に読めた。
    renderApp(`/w/3/c/7?at=280&thread=${P}`)
    await waitReplyRow(1010)
    await settleFor(80)
    expect(w.readSeqs()).toEqual([])
    await userEvent.setup().click(closeButton())
    await waitMainRow(280)
    await settleFor(120)
    // 移った先（280）を真ん中に出している。一番下（300）までは見えていない。
    expect(ctx.guard.centered(mainRow(280))).toBe(true)
    expect(w.readSeqs(), '一番下が見えていないのに既読にした').toEqual([])
    expect(mainIds().at(-1)).toBe(300)
  })

  it('RV-L 途中で送れたあと、最新の読み直しが通信の失敗：間を空けて自動でもう一度読み、押さなくても送った文が出る（2・4・8…秒）', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    w.when(LATEST_URL, down, 1)
    const user = userEvent.setup()
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '途中から送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    // 1 回目の読み直しは失敗した。
    await waitFor(() => expect(w.latestCount()).toBe(1))
    await screen.findByText('最新のメッセージを読み込めませんでした。')
    // 押さずに待つ（取り直しと同じ、最初は 2 秒）。
    await waitFor(() => expect(w.latestCount()).toBe(2), { timeout: 4000 })
    await waitFor(() => expect(mainRow(301).textContent).toContain('途中から送る'))
    await waitNoParam('at')
    expect(screen.queryByText('最新のメッセージを読み込めませんでした。')).toBeNull()
  }, 10000)

  it('RV-L2 人が押した「最新のメッセージへ」の読み込み中に送れて、その読み込みが通信の失敗：自動でもう一度読み、送った文が出る', async () => {
    const w = makeJumpWorld({ count: 300 })
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    let release: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    w.when(
      LATEST_URL,
      async () => {
        await wait
        throw new TypeError('Failed to fetch')
      },
      1,
    )
    const user = userEvent.setup()
    await user.click(mainButton(J.LATEST))
    await waitFor(() => expect(w.latestCount()).toBe(1))
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), '押した間に送る')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.base.posts().length).toBe(1))
    await settleFor(40)
    release()
    await screen.findByText('最新のメッセージを読み込めませんでした。')
    await waitFor(() => expect(w.latestCount()).toBe(2), { timeout: 4000 })
    await waitFor(() => expect(mainRow(301).textContent).toContain('押した間に送る'))
  }, 10000)

  it('RV-C3 スレッドの列が開いていて、本流の入力欄で打っている間に、スレッドの返信へ移った：本流の入力欄のフォーカスを取り上げない', async () => {
    threadWorld(130, 120)
    renderApp(`/w/3/c/7?thread=${P}`)
    await waitReplyRow(1120)
    const box = screen.getByRole('textbox', { name: 'メッセージ' })
    const user = userEvent.setup()
    await user.click(box)
    await user.type(box, '本流で打っている')
    await goTo(`/w/3/c/7?thread=${P}&thread_at=60`)
    await waitReplyRow(1060)
    await settleFor(80)
    expect(box, 'スレッドの列が、本流の入力欄からフォーカスを取り上げた').toHaveFocus()
  })
})
