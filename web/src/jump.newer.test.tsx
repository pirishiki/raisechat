import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { currentLocation, renderApp } from './test/helpers.tsx'
import {
  AFTER,
  BEFORE,
  J,
  isAbove,
  isBelow,
  LATEST_URL,
  back,
  channelDeleted410,
  down,
  expectIds,
  frame,
  highlighted,
  humanScroll,
  mainButton,
  mainIds,
  mainRow,
  makeJumpWorld,
  notFound404,
  notFoundForever,
  openAt,
  openPushed,
  pageText,
  queryMainButton,
  settleFor,
  span,
  tmk,
  uniq,
  unauthenticated401,
  userChanged409,
  setupJumpSuite,
  waitMainRow,
  waitNoParam,
} from './test/jumpWorld.tsx'
import { jiroUser } from './test/threadWorld.tsx'
import { unreadLines } from './test/unreadWorld.tsx'

// 「かたまり 16 画面①」のテスト：新しい側を読み足す（B）と「最新のメッセージへ」（C）。
// 根拠は features.md の F-19「途中を出している会話の列の細かいところ」・F-11 と、約束の形（jump-test-contract.md）だけ。
//   B 新しい側を読み足す  J20〜J28
//   C 最新のメッセージへ  J30〜J34

const ctx = setupJumpSuite()

// 同じ失敗を「途中の読み足し・最新へ」と「ふつうに開いたときの読み込み」で起こして、画面の文が同じになるかを比べる（J25・J32）。
const failures: [string, typeof notFound404][] = [
  ['会話が読めない（404）', notFoundForever],
  ['チャンネルの削除（410）', channelDeleted410],
  ['ログイン切れ（401）', unauthenticated401],
]

// plain：途中ではなく、ふつうに開いたときの読み込みが同じ理由で失敗したときの画面（比べる相手）。
async function failureScreen(pick: 'newer' | 'latest' | 'plain', handler: typeof notFound404): Promise<string> {
  const w = makeJumpWorld({ count: 300 })
  const user = userEvent.setup()
  if (pick === 'plain') {
    w.when(LATEST_URL, handler, 1)
    renderApp('/w/3/c/7')
    await settleFor(300)
    return pageText()
  }
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  if (pick === 'newer') {
    w.when(AFTER, handler, 1)
    await user.click(mainButton(J.NEWER))
  } else {
    w.when(LATEST_URL, handler, 1)
    await user.click(mainButton(J.LATEST))
  }
  await settleFor(250)
  return pageText()
}

it('J25・J32 人が変わった（409）：通信のせいにしない（「読み込めませんでした」の文を出さない）。ログインの状態を確かめ直す', async () => {
  const w = makeJumpWorld({ count: 300 })
  const user = userEvent.setup()
  await openAt('/w/3/c/7?at=150')
  await waitMainRow(150)
  w.when(AFTER, userChanged409, 1)
  w.when(LATEST_URL, userChanged409, 1)
  const meBefore = w.count(/^GET \/api\/me$/)
  await user.click(mainButton(J.NEWER))
  await settleFor(200)
  expect(screen.queryByText(J.NEWER_FAILED)).toBeNull()
  expect(w.count(/^GET \/api\/me$/)).toBeGreaterThan(meBefore)
})

// ======================================================================
// B. 新しい側を読み足す
// ======================================================================

describe('B 新しい側を読み足す', () => {
  it('J20 人が下へスクロールして一番下から 80px 以内まで来ても、?after= は読まない（新しい分はボタンを押した時だけ。Q-485）。押すと 50 件足す', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    for (const d of [81, 80, 10, 0]) {
      humanScroll(frame(), d)
      await settleFor(30)
    }
    expect(w.afterCount()).toBe(0)
    await expectIds(span(125, 174))
    await user.click(mainButton(J.NEWER))
    await expectIds(span(125, 224))
    expect(w.queries().filter((q) => q.startsWith('after='))).toEqual(['after=174'])
    expect(mainButton(J.NEWER)).toBeInTheDocument()
  })

  it('J21 開いた直後の、画面が自分で真ん中へ動かしたスクロールでは、読み足さない', async () => {
    const w = makeJumpWorld({ count: 300 })
    ctx.guard.autoScroll = true
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await settleFor(100)
    expect(w.afterCount()).toBe(0)
    await expectIds(span(125, 174))
  })

  it('J22 ボタンをキーボードで押す：名前が「読み込んでいます…」（押せない・フォーカスは残る）→ まだあれば元の名前', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(AFTER)
    const button = mainButton(J.NEWER)
    button.focus()
    await user.keyboard('{Enter}')
    const loading = await screen.findByRole('button', { name: J.LOADING })
    expect(loading).toHaveFocus()
    expect(loading.getAttribute('aria-disabled') === 'true' || loading.hasAttribute('disabled')).toBe(true)
    gate.open()
    await expectIds(span(125, 224))
    const again = mainButton(J.NEWER)
    expect(again).toHaveFocus()
  })

  it('J23 読み足して最新まで届いた：ボタン 2 つを消す・at を外す・フォーカスは枠へ・直後に 1 回取り直す・既読の範囲は届いた返事から', async () => {
    const w = makeJumpWorld({ count: 200, readSeq: 120 })
    const user = userEvent.setup()
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    const button = mainButton(J.NEWER)
    button.focus()
    await user.click(button)
    await expectIds(span(125, 200))
    expect(queryMainButton(J.NEWER)).toBeNull()
    expect(queryMainButton(J.LATEST)).toBeNull()
    await waitNoParam('at')
    expect(frame()).toHaveFocus()
    // 読み足し（after=174）のあと、直後に 1 回取り直す（届いた一番新しい 200 から）。
    await waitFor(() => expect(w.queries().filter((q) => q.startsWith('after='))).toEqual(['after=174', 'after=200']))
    // ふつうの動きに戻る：見ている条件がそろい、一番下なら、届いた返事の一番新しい番号（200）まで既読。
    humanScroll(frame(), 0)
    await waitFor(() => expect(w.readSeqs()).toContain(200))
    expect(w.readSeqs().every((s) => s === 200)).toBe(true)
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J23 読み足したあと届いた新しい発言は、知らせで取り直す。人は上を読んでいるので描かず「新しいメッセージ ↓」で知らせ、押すと足す（K10・X-4）', async () => {
    const w = makeJumpWorld({ count: 200 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(mainButton(J.NEWER))
    await expectIds(span(125, 200))
    await waitFor(() => expect(w.afterCount()).toBe(2))
    w.addNewer(201, 201)
    const { connect, push } = await import('./test/unreadWorld.tsx')
    await connect()
    push({ type: 'message', workspace_id: 3, conversation_id: 7, seq: 201 })
    const notice = await screen.findByRole('button', { name: '新しいメッセージ ↓' })
    await expectIds(span(125, 200))
    await user.click(notice)
    await expectIds(span(125, 201))
  })

  it('J24 読み足しが通信で失敗：「新しいメッセージを読み込めませんでした。」・名前は「もう一度試す」・出ている分は消さない。そのあとはスクロールでは読まない', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(AFTER, down, 1)
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(mainButton(J.NEWER))
    expect(await screen.findByText(J.NEWER_FAILED)).toBeInTheDocument()
    expect(mainButton(J.RETRY)).toBeInTheDocument()
    await expectIds(span(125, 174))
    humanScroll(frame(), 0)
    await settleFor(80)
    expect(w.afterCount()).toBe(1)
    await user.click(mainButton(J.RETRY))
    await expectIds(span(125, 224))
    expect(w.afterCount()).toBe(2)
    expect(screen.queryByText(J.NEWER_FAILED)).toBeNull()
  })

  it.each(failures)('J25 読み足しが失敗：%s は、ふつうに開いたときの読み込みが同じ理由で失敗したときと同じ出し方', async (_name, handler) => {
    const newer = await failureScreen('newer', handler)
    cleanup()
    const plain = await failureScreen('plain', handler)
    expect(newer).toBe(plain)
  })

  it('J26 スクロールと押すが同時：二重に読まない・同じ行を二重に出さない', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(AFTER)
    humanScroll(frame(), 0)
    await user.click(mainButton(/^(さらに新しいメッセージを読み込む|読み込んでいます…)$/))
    await settleFor(40)
    expect(w.afterCount()).toBe(1)
    gate.open()
    await expectIds(span(125, 224))
    expect(uniq(mainIds())).toBe(true)
    expect(w.afterCount()).toBe(1)
  })

  it('J27 古い側と新しい側を続けて読む・返事が行き違う：重なり・抜けなし', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const older = w.hold(BEFORE)
    const newer = w.hold(AFTER)
    await user.click(mainButton(J.OLDER))
    await user.click(mainButton(J.NEWER))
    // 新しい側の返事が先、古い側が後。
    newer.open()
    await expectIds(span(125, 224))
    older.open()
    await expectIds(span(75, 224))
    expect(uniq(mainIds())).toBe(true)
  })

  it('J28 読み足したつなぎ目の日付の線・同じ人の続け：古い分を足すときと同じ決まりで出し直す', async () => {
    // 1 分おき・同じ人。174 までが 12/9 の 23:57 まで、177 から 12/10。
    const minute = (seq: number) => new Date(2026, 11, 9, 23, 57 + (seq - 174)).toISOString()
    const msgs = span(1, 200).map((n) => tmk(n, { user: jiroUser, time: minute(n) }))
    makeJumpWorld({ messages: msgs })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(mainButton(J.NEWER))
    await waitMainRow(177)
    // つなぎ目（174 と 175）は同じ日・5 分以内・同じ人：175 は名前を省く。
    expect(within(mainRow(175)).queryByText('鈴木 次郎')).toBeNull()
    // 日付が変わる 177 の上に、日付の線（その 1 本だけ）。177 は名前を出し直す。
    const lines = within(frame()).getAllByRole('separator').filter((s) => s.textContent === '2026年12月10日（木）')
    expect(lines).toHaveLength(1)
    expect(isAbove(lines[0] as HTMLElement, 177)).toBe(true)
    expect(isBelow(lines[0] as HTMLElement, 176)).toBe(true)
    expect(within(mainRow(177)).getByText('鈴木 次郎')).toBeInTheDocument()
    expect(within(mainRow(178)).queryByText('鈴木 次郎')).toBeNull()
  })
})

// ======================================================================
// C. 最新のメッセージへ
// ======================================================================

describe('C 最新のメッセージへ', () => {
  it('J30 押す：新しい 50 件・一番下・at を外す・フォーカスは枠。見つからないの文と目立たせは消える', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.base.deleteExt(150)
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(151)
    expect(screen.getByText(J.NOT_FOUND)).toBeInTheDocument()
    await user.click(mainButton(J.LATEST))
    await expectIds(span(251, 300))
    expect(w.latestCount()).toBe(1)
    await waitNoParam('at')
    expect(screen.queryByText(J.NOT_FOUND)).toBeNull()
    expect(mainIds().some((id) => highlighted(mainRow(id)))).toBe(false)
    expect(frame()).toHaveFocus()
    expect(queryMainButton(J.LATEST)).toBeNull()
    expect(queryMainButton(J.NEWER)).toBeNull()
  })

  it('J30 「ここから未読」の線は、その返事の「どこまで読んだか」で引き直す', async () => {
    const w = makeJumpWorld({ count: 300, readSeq: 130 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    expect(unreadLines()).toHaveLength(1)
    w.readSeq = 270
    await user.click(mainButton(J.LATEST))
    await expectIds(span(251, 300))
    const lines = unreadLines()
    expect(lines).toHaveLength(1)
    expect(isAbove(lines[0] as HTMLElement, 271)).toBe(true)
    expect(isBelow(lines[0] as HTMLElement, 270)).toBe(true)
  })

  it('J31 通信で失敗：途中のまま、ボタンのすぐ上に「最新のメッセージを読み込めませんでした。」。フォーカスはボタン', async () => {
    const w = makeJumpWorld({ count: 300 })
    w.when(LATEST_URL, down, 1)
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(mainButton(J.LATEST))
    const text = await screen.findByText(J.LATEST_FAILED)
    await expectIds(span(125, 174))
    const button = mainButton(J.LATEST)
    expect(button).toHaveFocus()
    expect(text.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/7?at=150'))
    // ボタンはそのまま押せる。
    await user.click(button)
    await expectIds(span(251, 300))
  })

  it.each(failures)('J32 「最新のメッセージへ」が失敗：%s は、J25 と同じ（ふつうに開いたときの読み込みが同じ理由で失敗したときと同じ出し方）', async (_name, handler) => {
    const latest = await failureScreen('latest', handler)
    cleanup()
    const plain = await failureScreen('plain', handler)
    expect(latest).toBe(plain)
  })

  it('J33 押したあと「戻る」：at の場所ではなく、その前の場所へ', async () => {
    makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openPushed('/w/3/c/8', '/w/3/c/7?at=150')
    await waitMainRow(150)
    await user.click(mainButton(J.LATEST))
    await expectIds(span(251, 300))
    await waitNoParam('at')
    await back()
    await waitFor(() => expect(currentLocation()).toBe('/w/3/c/8'))
  })

  it('J34 読み込み中にもう一度押す：二重に読まない', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(LATEST_URL)
    const button = mainButton(J.LATEST)
    await user.click(button)
    fireEvent.click(button)
    await user.click(button)
    await settleFor(40)
    expect(w.latestCount()).toBe(1)
    gate.open()
    await expectIds(span(251, 300))
    expect(uniq(mainIds())).toBe(true)
    expect(w.latestCount()).toBe(1)
  })

  it('J34 読み込み中に送る：送信は 1 回・行は二重にならない', async () => {
    const w = makeJumpWorld({ count: 300 })
    const user = userEvent.setup()
    await openAt('/w/3/c/7?at=150')
    await waitMainRow(150)
    const gate = w.hold(LATEST_URL)
    await user.click(mainButton(J.LATEST))
    await user.type(screen.getByRole('textbox', { name: 'メッセージ' }), 'こんにちは')
    await user.click(screen.getByRole('button', { name: '送信' }))
    await waitFor(() => expect(w.count(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)).toBe(1))
    gate.open()
    await waitFor(() => expect(mainIds()).toContain(301))
    expect(uniq(mainIds())).toBe(true)
    expect(w.count(/^POST \/api\/workspaces\/3\/conversations\/7\/messages$/)).toBe(1)
  })
})
